import { countContextTokens, selectContextHits } from "./context-selection.js";
import type { RecallPacket } from "./memoryTypes.js";
import type { RetrievalHit } from "./types.js";

export const DEFAULT_RECALL_BUDGET = 1200;
export const MAX_MCP_BUDGET = 32_000;
export class RecallSizeError extends Error {}

export const measurePacket = <T extends { serializedBytes: number }>(packet: T): T => {
  // The byte count includes its own decimal representation.
  const result = { ...packet, serializedBytes: 0 };
  const base = Buffer.byteLength(JSON.stringify(result)) - 1;
  let size = base + 1;
  while (size !== result.serializedBytes) {
    result.serializedBytes = size;
    size = base + String(size).length;
  }
  return result;
};

type Field = "summary" | "constraints" | "openLoops" | "nextActions" | "relatedDecisions" | "retrievedHits";
export interface RecallBudget {
  limit: number;
  used: number;
  required: number;
  omitted: Partial<Record<Field, number>>;
  maxBytes?: number;
  cliRetry?: RecallBudget["retry"];
  retry?: import("./commandInputs.js").RecallCommandInput & { budget: number };
}

export const validateRecallBudget = (goal: string, limit: number): void => {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("recall budget은 양의 안전한 정수여야 합니다.");
  const minimum = countContextTokens(goal);
  if (limit < minimum) throw new Error(`목표를 유지하려면 --budget ${minimum} 이상이 필요합니다.`);
};

// Count every user-supplied string in a loop or decision, including nested lists.
const units = (item: unknown): number => {
  if (typeof item === "string") return countContextTokens(item);
  if (!item || typeof item !== "object") return 0;
  return Object.values(item).reduce((sum, entry) => sum + units(entry), 0);
};

type Candidates = Omit<RecallPacket, "budget" | "serializedBytes">;

const selectRecall = (packet: Candidates, limit: number, maxBytes: number | undefined, allowance: number,
  blocked: Set<string>, coverage: Map<RetrievalHit, string>, linked?: Set<string>, intent?: "resume") => {
  let contentBytes = 0;
  let largest = 0;
  const goalUnits = countContextTokens(packet.goal);
  const budget: RecallBudget = { limit, used: goalUnits, required: goalUnits, omitted: {} };
  if (maxBytes !== undefined) budget.maxBytes = maxBytes;
  const fits = (value: unknown) => {
    if (value === null || maxBytes === undefined) return true;
    const bytes = Buffer.byteLength(JSON.stringify(value));
    if (contentBytes + bytes > allowance) return false;
    contentBytes += bytes;
    largest = Math.max(largest, bytes);
    return true;
  };
  const take = (field: Field, value: unknown, cost = units(value)) => {
    budget.required += cost;
    if (budget.used + cost <= limit && fits(value)) {
      budget.used += cost;
      return true;
    }
    budget.omitted[field] = (budget.omitted[field] ?? 0) + 1;
    return false;
  };
  const summary = take("summary", packet.summary) ? packet.summary : null;
  const constraints = packet.constraints.filter((value) => take("constraints", value));
  const openLoops = packet.openLoops.filter((value) => take("openLoops", value));
  const nextActions = packet.nextActions.filter((value) => take("nextActions", value));
  let requiredDecisionMissing = false;
  const required = (item: RecallPacket["relatedDecisions"][number]) =>
    !linked || !item.source || linked.has(item.id);
  const ordered = linked ? [...packet.relatedDecisions].sort((a, b) => Number(required(b)) - Number(required(a)))
    : packet.relatedDecisions;
  const relatedDecisions = ordered.filter(value => {
    const { source, ...content } = value;
    const kept = take("relatedDecisions", value, units(content));
    if (!kept && required(value)) requiredDecisionMissing = true;
    return kept;
  });

  const hitUnits = (hit: RetrievalHit) => countContextTokens(hit.text) + countContextTokens(hit.sectionTitle);
  const select = (hits: RetrievalHit[]) => {
    // A full retry includes the decision even if this pass only fits a partial hit.
    budget.required += hits.reduce((sum, hit) => sum + (coverage.has(hit) ? 0 : hitUnits(hit)), 0);
    if (budget.used >= limit) return [];
    const selected = selectContextHits(hits, limit - budget.used, hitUnits, fits);
    budget.used += selected.usedTokens;
    return selected.hits;
  };
  const delivered = new Set(relatedDecisions.map(item => item.source?.citation.sourceVersion));
  const unique = new Map<string, RetrievalHit>();
  for (const hit of packet.retrievedHits) {
    const version = coverage.get(hit);
    if (version && delivered.has(version)) continue;
    if (!unique.has(hit.citation.id)) unique.set(hit.citation.id, hit);
  }
  const hits = [...unique.values()];
  const retrievedHits = [
    ...select(hits.filter((hit) => hit.originType !== "artifact")),
    ...select(hits.filter((hit) => hit.originType === "artifact")),
  ];
  const skipped = hits.length - retrievedHits.length;
  if (skipped) budget.omitted.retrievedHits = skipped;
  const warnings = [...packet.warnings];
  if (Object.keys(budget.omitted).length) {
    const missing = Object.entries(budget.omitted).map(([field, count]) => `${field}=${count}`).join(", ");
    const selected = packet.latestSessionId;
    const { scope, headSha, fingerprint } = packet.evidence;
    const fallback = packet.handoff.reasons.includes("session.fallback");
    const retry = { goal: packet.goal, ...(intent ? { intent } : {}), ...(selected ? { sessionId: selected } : {}),
      budget: budget.required, evidence: { scope, headSha, fingerprint, ...(fallback ? { fallback: true as const } : {}) } };
    if (budget.required > MAX_MCP_BUDGET) {
      budget.cliRetry = retry;
      if (limit < MAX_MCP_BUDGET && goalUnits <= MAX_MCP_BUDGET) budget.retry = { ...retry, budget: MAX_MCP_BUDGET };
    } else {
      budget.retry = retry;
    }
    if (budget.cliRetry) warnings.push("MCP 상한은 32000입니다. 전체 조회에는 CLI의 budget.cliRetry를 사용하세요.");
    const input = budget.cliRetry ? "budget.cliRetry" : "budget.retry";
    // Do not repeat long IDs or omission details under a byte cap.
    if (maxBytes !== undefined) {
      warnings.push(`바이트 제한 없이 재시도: ${input} JSON → --input - --view full`);
    } else {
      const historical = selected && !fallback ? `\n과거 조회: --session-id ${selected}` : "";
      warnings.push(`예산 생략(${missing}, --budget ${budget.required}). ${input} JSON으로 재시도: ragit memory recall --input - --view full${historical}`);
    }
  }
  const omissions = Object.keys(budget.omitted)
    .filter(field => field !== "retrievedHits" && (field !== "relatedDecisions" || requiredDecisionMissing))
    .map(field => "omitted." + field);
  // Index the delivered list, but never lose a hold when a loop or action is omitted.
  const blockedActionIndexes = nextActions.flatMap((action, i) => blocked.has(action) ? [i] : []);
  const handoff: RecallPacket["handoff"] = {
    status: blocked.size ? "review" : packet.handoff.status === "ready" && omissions.length ? "retry" : packet.handoff.status,
    reasons: [...packet.handoff.reasons, ...(blocked.size ? ["action.blocked"] : []), ...omissions],
    ...(blockedActionIndexes.length ? { blockedActionIndexes } : {}),
  };
  const result = measurePacket({ ...packet, handoff, summary, constraints, openLoops, nextActions, relatedDecisions, retrievedHits,
    budget, warnings, serializedBytes: 0 });
  return { result, contentBytes, largest };
};

export const budgetRecall = (packet: Candidates, limit: number, maxBytes: number | undefined,
  projectedSize: (value: RecallPacket) => number, linkedDecisionIds?: string[],
  coveredChunks?: ReadonlyMap<string, string>, intent?: "resume"): RecallPacket => {
  const linked = linkedDecisionIds ? new Set(linkedDecisionIds) : undefined;
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)) {
    throw new RecallSizeError("maxBytes는 양의 안전한 정수여야 합니다.");
  }
  const coverage = new Map<RetrievalHit, string>();
  if (coveredChunks?.size) {
    const decisions = new Map(packet.relatedDecisions.map(item => [item.source?.citation.sourceVersion, item]));
    for (const hit of packet.retrievedHits) {
      const version = coveredChunks.get(hit.chunkId);
      if (!version || hit.originType !== "document" || hit.citation.sourceId !== hit.chunkId ||
          hit.citation.sourceVersion !== version) continue;
      const item = decisions.get(version);
      if (item?.source?.path === hit.path && item.summary.includes(hit.text)) coverage.set(hit, version);
    }
  }
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  const restrictions = new Set(packet.openLoops.filter(loop => loop.status === "blocked").map(loop => normalize(loop.nextAction)));
  const blocked = new Set(packet.nextActions.filter(action => restrictions.has(normalize(action))));
  let allowance = maxBytes ?? Infinity;
  // Measure the complete result including warnings, retry metadata and view-specific fields.
  // Each pass strictly reduces the bytes of selected content, even for a one-byte excess.
  while (true) {
    const { result, contentBytes, largest } = selectRecall(packet, limit, maxBytes, allowance, blocked, coverage, linked, intent);
    if (maxBytes === undefined) return result;
    const excess = Math.max(result.serializedBytes, projectedSize(result)) - maxBytes;
    if (excess <= 0) return result;
    if (contentBytes === 0) throw new RecallSizeError("maxBytes가 목표와 필수 메타데이터를 담기에 부족합니다.");
    // New omission metadata can cost more than the remaining allowance.
    // Try dropping the largest item before discarding smaller actions with it.
    allowance = Math.max(largest - 1, contentBytes - excess);
  }
};
