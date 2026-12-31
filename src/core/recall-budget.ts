import { countContextTokens, selectContextHits } from "./context-selection.js";
import type { RecallPacket } from "./memoryTypes.js";
import type { RetrievalHit } from "./types.js";

export const DEFAULT_RECALL_BUDGET = 1200;

type Field = "summary" | "constraints" | "openLoops" | "nextActions" | "relatedDecisions" | "retrievedHits";
export interface RecallBudget {
  limit: number;
  used: number;
  required: number;
  omitted: Partial<Record<Field, number>>;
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

export const budgetRecall = (packet: Omit<RecallPacket, "budget">, limit: number, sessionId?: string): RecallPacket => {
  const goalUnits = countContextTokens(packet.goal);
  const budget: RecallBudget = { limit, used: goalUnits, required: goalUnits, omitted: {} };
  const take = (field: Field, value: unknown) => {
    const cost = units(value);
    budget.required += cost;
    if (budget.used + cost <= limit) {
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
  const relatedDecisions = packet.relatedDecisions.filter(value => {
    const { source, ...content } = value;
    return take("relatedDecisions", content);
  });

  const hitUnits = (hit: RetrievalHit) => countContextTokens(hit.text) + countContextTokens(hit.sectionTitle);
  const select = (hits: RetrievalHit[]) => {
    budget.required += hits.reduce((sum, hit) => sum + hitUnits(hit), 0);
    if (budget.used >= limit) return [];
    const selected = selectContextHits(hits, limit - budget.used, hitUnits);
    budget.used += selected.usedTokens;
    return selected.hits;
  };
  const unique = new Map<string, RetrievalHit>();
  for (const hit of packet.retrievedHits) {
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
    const selected = sessionId ?? packet.latestSessionId;
    const { scope, headSha, fingerprint } = packet.evidence;
    budget.retry = { goal: packet.goal, ...(selected ? { sessionId: selected } : {}),
      budget: budget.required, evidence: { scope, headSha, fingerprint } };
    const selection = selected ? `--session-id ${selected} ` : "";
    warnings.push(`Recall 예산으로 생략한 항목(${missing})을 보려면 같은 목표로 ${selection}--budget ${budget.required} --view full 옵션을 사용하세요.`);
  }
  return { ...packet, summary, constraints, openLoops, nextActions, relatedDecisions, retrievedHits, budget, warnings };
};
