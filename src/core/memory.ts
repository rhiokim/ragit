import { access, mkdir, readFile, readdir } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { assertAllowedKeys, assertRepoRelativePathArray } from "./cliInput.js";
import { CliView } from "./cliContract.js";
import { captureArtifactLinks, loadArtifactRecord } from "./artifacts.js";
import { normalizeEvidence, normalizeRecallIntent, type EvidenceBaseline, validateRecallSessionId } from "./commandInputs.js";
import { loadConfig, loadConfigOrDefault } from "./config.js";
import { decisionFrontmatter, decisionIdentifier, isDecisionSection, normalizeDecisionPolicy, policyKeys } from "./decision-policy.js";
import { planCanonicalDoc, reconcileDocs } from "./doc-authority.js";
import { appendLedgerEvent, readWrapEvents, type ReviewIndex } from "./event-ledger.js";
import { activeRefs, decisionBaseline, fallbackDecisionTitle, restoreDecisionRefs, reviewDecisions, workingReview } from "./handoff-decisions.js";
import { RagitOperationalError } from "./errors.js";
import { toRepoPath } from "./identity.js";
import {
  MemoryDecision,
  MemoryOpenLoop,
  MemoryPromoteResult,
  MemoryWrapResult,
  OpenLoopRegistry,
  PlanPromotionCandidate,
  PromotionBatchInput,
  PromotionCandidate,
  RecallPacket,
  SessionWrapInput,
  SessionWrapRecord,
  WorkingMemoryState,
} from "./memoryTypes.js";
import { pendingSession, previewPromotionReplay, withMemoryWrite, type MemoryWrite } from "./memory-write.js";
import { ensureRagitStructure } from "./project.js";
import { budgetRecall, DEFAULT_RECALL_BUDGET, measurePacket, validateRecallBudget } from "./recall-budget.js";
import { runUnifiedRetrieval, type RetrievalExecutionPolicy } from "./retrieval.js";
import { projectRetrievalHits } from "./output.js";
import { RagitConfig, RetrievalHit } from "./types.js";
import { RAGIT_VERSION } from "./version.js";
import { commitCompatibility, getHeadSha } from "./git.js";
import {
  assertKnowledgeWriteSecurity,
  appendAdmissionRecord,
  createAdmissionSummary,
  evaluateAdmissionStructuredValue,
  mergeAdmissionSummaries,
  mergeRedactionSummaries,
  persistQuarantineSummary,
  sanitizeKnowledgeText,
  sanitizeStructuredValue,
} from "./security.js";

interface ResolvedMemoryPaths {
  sessionDir: string;
  workingDir: string;
  currentPath: string;
  openLoopsPath: string;
}

const fileExists = async (target: string): Promise<boolean> => {
  try {
    await access(target, constants.F_OK);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
};

const normalizeWhitespace = (value: string): string => value.replace(/\s+/g, " ").trim();

const asString = (value: unknown, label: string): string => {
  if (typeof value !== "string") {
    throw new Error(`memory payload의 ${label} 값은 문자열이어야 합니다.`);
  }
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(`memory payload의 ${label} 값은 비어 있을 수 없습니다.`);
  }
  return normalized;
};

const asOptionalString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
};

const asArray = (value: unknown, label: string, optional = false): unknown[] => {
  if (value === undefined && optional) return [];
  if (!Array.isArray(value)) throw new Error(`memory payload의 ${label} 값은 배열이어야 합니다.`);
  return value;
};

const asStringArray = (value: unknown, label: string, optional = true): string[] =>
  asArray(value, label, optional).map((entry, index) => asString(entry, `${label}[${index}]`));

const normalizeTimestamp = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  const timestamp = asString(value, "createdAt");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp) ||
      !Number.isFinite(Date.parse(timestamp)) ||
      new Date(timestamp.slice(0, 10)).toISOString().slice(0, 10) !== timestamp.slice(0, 10)) {
    throw new Error("createdAt 값은 시간대가 포함된 ISO 8601 시각이어야 합니다.");
  }
  return new Date(timestamp).toISOString();
};

const stableId = (...parts: string[]): string => createHash("sha1").update(parts.join(":")).digest("hex");
const createGoalId = (goal: string): string => `goal_${stableId(goal).slice(0, 12)}`;

const appendMemoryAdmissionEvent = async (
  cwd: string,
  commandPath: "memory wrap" | "memory promote",
  admission: MemoryWrapResult["admission"] | MemoryPromoteResult["admission"],
  recordedAt: string,
  sourceHeadSha: string | null,
  sessionId: string | null,
  sourceRefs: string[],
  surface: "memory.wrap" | "memory.promote",
): Promise<void> => {
  if (admission.items.length === 0) return;
  await appendLedgerEvent(cwd, {
    eventType: "security.admission",
    recordedAt,
    goalId: null,
    episodeId: null,
    sessionId,
    sourceHeadSha,
    summary: `Admission control flagged ${admission.blocked} blocked and ${admission.quarantined} quarantined ${commandPath} input(s)`,
    relatedPaths: sourceRefs,
    metadata: {
      commandPath,
      mode: admission.mode,
      surface,
      decisionCounts: {
        allowed: admission.allowed,
        quarantined: admission.quarantined,
        blocked: admission.blocked,
      },
      sourceRefs,
      contentHashes: admission.items.map((item) => `${item.operation}:${item.sourceRef}`),
      reasonCodes: Array.from(new Set(admission.items.flatMap((item) => item.reasonCodes))),
    },
    provenance: {
      actor: "assistant",
      producer: "ragit",
      producerVersion: RAGIT_VERSION,
      operation: "security.admission",
      inputRefs: sourceRefs,
      outputRefs: [],
      evidenceRefs: [],
      contentHash: stableId(commandPath, recordedAt, sourceRefs.join(",")),
    },
  });
};

const normalizeDecision = (value: unknown): MemoryDecision => {
  if (!value || typeof value !== "object") {
    throw new Error("memory payload의 decisions 항목은 객체여야 합니다.");
  }
  const raw = value as Record<string, unknown>;
  assertAllowedKeys(raw, ["id", "title", "summary", "rationale", "alternatives", "consequences", "relatedFiles", ...policyKeys], "decisions[]");
  const title = asString(raw.title, "decisions[].title");
  const summary = asString(raw.summary, "decisions[].summary");
  return {
    ...normalizeDecisionPolicy(raw),
    id: raw.id === undefined ? stableId(title, summary) : decisionIdentifier(raw.id),
    title,
    summary,
    rationale: asOptionalString(raw.rationale),
    alternatives: asStringArray(raw.alternatives, "alternatives"),
    consequences: asStringArray(raw.consequences, "consequences"),
    relatedFiles: assertRepoRelativePathArray(asStringArray(raw.relatedFiles, "relatedFiles"), "decisions[].relatedFiles"),
  };
};

const normalizeOpenLoop = (value: unknown): MemoryOpenLoop => {
  if (!value || typeof value !== "object") {
    throw new Error("memory payload의 openLoops 항목은 객체여야 합니다.");
  }
  const raw = value as Record<string, unknown>;
  assertAllowedKeys(raw, ["id", "title", "status", "nextAction", "blockingConditions", "relatedFiles", "sourceSessionId"], "openLoops[]");
  const title = asString(raw.title, "openLoops[].title");
  const nextAction = asString(raw.nextAction, "openLoops[].nextAction");
  const status = raw.status === undefined ? "open" : asString(raw.status, "openLoops[].status");
  if (status !== "open" && status !== "blocked" && status !== "in_progress" && status !== "closed") {
    throw new Error("openLoops[].status 값이 올바르지 않습니다.");
  }
  return {
    id: asOptionalString(raw.id) ?? stableId(title, nextAction),
    title,
    status,
    nextAction,
    blockingConditions: asStringArray(raw.blockingConditions, "blockingConditions"),
    relatedFiles: assertRepoRelativePathArray(asStringArray(raw.relatedFiles, "relatedFiles"), "openLoops[].relatedFiles"),
    sourceSessionId: asOptionalString(raw.sourceSessionId),
  };
};

const normalizePromotionCandidate = (value: unknown): PromotionCandidate => {
  if (!value || typeof value !== "object") {
    throw new Error("memory payload의 promotionCandidates 항목은 객체여야 합니다.");
  }
  const raw = value as Record<string, unknown>;
  const kind = asString(raw.kind, "promotionCandidates[].kind");
  assertAllowedKeys(
    raw,
    [
      "id",
      "kind",
      "title",
      "summary",
      "tags",
      "context",
      "decision",
      "consequences",
      "alternatives",
      "term",
      "definition",
      "aliases",
      "milestones",
      "workBreakdown",
      "details",
      ...(kind === "decision" ? policyKeys : []),
    ],
    "promotionCandidates[]",
  );
  const title = asString(raw.title, "promotionCandidates[].title");
  const summary = asString(raw.summary, "promotionCandidates[].summary");
  const base = {
    id: kind === "decision" && raw.id !== undefined ? decisionIdentifier(raw.id) : asOptionalString(raw.id),
    title,
    summary,
    tags: asStringArray(raw.tags, "tags"),
  };
  if (kind === "decision") {
    return {
      ...base,
      kind,
      ...normalizeDecisionPolicy(raw),
      context: asOptionalString(raw.context),
      decision: asOptionalString(raw.decision),
      consequences: asStringArray(raw.consequences, "consequences"),
      alternatives: asStringArray(raw.alternatives, "alternatives"),
    };
  }
  if (kind === "glossary") {
    return {
      ...base,
      kind,
      term: asOptionalString(raw.term),
      definition: asOptionalString(raw.definition),
      aliases: asStringArray(raw.aliases, "aliases"),
    };
  }
  if (kind === "plan") {
    return {
      ...base,
      kind,
      milestones: asStringArray(raw.milestones, "milestones"),
      workBreakdown: asStringArray(raw.workBreakdown, "workBreakdown"),
    };
  }
  if (kind === "constraint" || kind === "feedback" || kind === "failure" || kind === "insight") {
    return {
      ...base,
      kind,
      details: asStringArray(raw.details, "details"),
    };
  }
  throw new Error(`지원하지 않는 promotionCandidates[].kind 값입니다: ${kind}`);
};

export const normalizeSessionWrapInput = (value: unknown): SessionWrapInput => {
  if (!value || typeof value !== "object") {
    throw new Error("memory wrap 입력은 JSON 객체여야 합니다.");
  }
  const raw = value as Record<string, unknown>;
  assertAllowedKeys(
    raw,
    ["goal", "summary", "constraints", "decisions", "openLoops", "nextActions", "promotionCandidates", "episode", "artifactRefs", "decisionIds", "sourceHeadSha", "createdAt"],
    "memory wrap",
  );
  const decisionIds = raw.decisionIds === undefined ? undefined : asArray(raw.decisionIds, "decisionIds").map(decisionIdentifier);
  if (decisionIds && new Set(decisionIds).size !== decisionIds.length) throw new Error("decisionIds 중복은 허용되지 않습니다.");
  const episodeRaw = raw.episode;
  if (episodeRaw !== undefined) {
    if (!episodeRaw || typeof episodeRaw !== "object" || Array.isArray(episodeRaw)) throw new Error("episode 값은 객체여야 합니다.");
    assertAllowedKeys(episodeRaw as Record<string, unknown>, ["id", "title"], "episode");
  }
  return {
    goal: asString(raw.goal, "goal"),
    summary: asString(raw.summary, "summary"),
    constraints: asStringArray(raw.constraints, "constraints", false),
    decisionIds,
    decisions: asArray(raw.decisions, "decisions").map(normalizeDecision),
    openLoops: asArray(raw.openLoops, "openLoops").map(normalizeOpenLoop),
    nextActions: asStringArray(raw.nextActions, "nextActions", false),
    promotionCandidates: asArray(raw.promotionCandidates, "promotionCandidates", true).map(normalizePromotionCandidate),
    episode:
      episodeRaw && typeof episodeRaw === "object" && !Array.isArray(episodeRaw)
        ? {
            id: asString((episodeRaw as Record<string, unknown>).id, "episode.id"),
            title: asOptionalString((episodeRaw as Record<string, unknown>).title),
          }
        : undefined,
    artifactRefs: asStringArray(raw.artifactRefs, "artifactRefs"),
    sourceHeadSha: raw.sourceHeadSha == null ? raw.sourceHeadSha : asString(raw.sourceHeadSha, "sourceHeadSha"),
    createdAt: normalizeTimestamp(raw.createdAt),
  };
};

export const normalizePromotionBatchInput = (value: unknown): PromotionBatchInput => {
  if (Array.isArray(value)) {
    return {
      promotionCandidates: value.map(normalizePromotionCandidate),
    };
  }
  if (!value || typeof value !== "object") {
    throw new Error("memory promote 입력은 JSON 객체 또는 배열이어야 합니다.");
  }
  const raw = value as Record<string, unknown>;
  assertAllowedKeys(raw, ["promotionCandidates", "sourceSessionId", "sourceHeadSha", "sessionId", "artifactRefs"], "memory promote");
  const source = raw.sourceSessionId == null ? raw.sourceSessionId : asString(raw.sourceSessionId, "sourceSessionId");
  const alias = raw.sessionId == null ? raw.sessionId : asString(raw.sessionId, "sessionId");
  if (source && alias && source !== alias) throw new Error("sourceSessionId와 sessionId가 일치해야 합니다.");
  return {
    promotionCandidates: asArray(raw.promotionCandidates, "promotionCandidates", true).map(normalizePromotionCandidate),
    sourceSessionId: source ?? alias ?? null,
    sourceHeadSha: raw.sourceHeadSha == null ? raw.sourceHeadSha : asString(raw.sourceHeadSha, "sourceHeadSha"),
    artifactRefs: asStringArray(raw.artifactRefs, "artifactRefs"),
  };
};

const resolveMemoryPaths = (cwd: string, config: RagitConfig): ResolvedMemoryPaths => {
  const sessionDir = path.resolve(cwd, config.memory.session_dir);
  const workingDir = path.resolve(cwd, config.memory.working_dir);
  return {
    sessionDir,
    workingDir,
    currentPath: path.join(workingDir, "current.json"),
    openLoopsPath: path.join(workingDir, "open-loops.json"),
  };
};

const ensureMemoryLayout = async (paths: ResolvedMemoryPaths): Promise<void> => {
  await mkdir(paths.sessionDir, { recursive: true });
  await mkdir(paths.workingDir, { recursive: true });
};

const readJsonIfExists = async <T>(target: string): Promise<T | null> => {
  if (!(await fileExists(target))) return null;
  const content = await readFile(target, "utf8");
  return JSON.parse(content) as T;
};

const jsonFile = (payload: unknown): string => JSON.stringify(payload, null, 2) + "\n";

const safeHeadSha = async (cwd: string): Promise<string | null> => {
  try {
    return await getHeadSha(cwd);
  } catch {
    return null;
  }
};

const createSessionId = async (
  events: WrapEvents,
  directory: string,
  createdAt: string,
  payload: SessionWrapInput,
  sourceHeadSha: string | null,
): Promise<string> => {
  const timestamp = createdAt.replace(/[-:]/g, "").replace(/\.(\d{3})Z$/, "Z-$1");
  const digest = createHash("sha256")
    .update(JSON.stringify({ ...payload, createdAt, sourceHeadSha }))
    .digest("hex").slice(0, 24);
  const existing = (await sessionFilesNewestFirst(directory)).filter((name) => name.startsWith(`${timestamp}-`) && /^\d{8,}-(?:v3-)?[a-f0-9]{24}\.json$/.test(name.slice(timestamp.length + 1)));
  let last = existing.length ? Number(existing[0].split("-")[2]) : 0;
  for (const id of events.keys()) {
    if (!id.startsWith(timestamp + "-")) continue;
    if (verifiedId.test(id)) last = Math.max(last, Number(id.split("-")[2]));
    if (id.endsWith("-" + digest) && !existing.includes(id + ".json")) {
      throw new Error("완료된 세션 파일이 없어 재시도할 수 없습니다.");
    }
  }
  const retry = existing.find((name) => name.endsWith(`-${digest}.json`));
  if (retry) return retry.slice(0, -5);
  const ordinal = last + 1;
  if (!Number.isSafeInteger(ordinal)) throw new Error("세션 순번 범위를 초과했습니다.");
  return `${timestamp}-${String(ordinal).padStart(8, "0")}-v3-${digest}`;
};

// Keep the input-based retry ID separate from the post-redaction file digest.
const sessionDigest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const verifiedId = /^(\d{4})(\d\d)(\d\d)T\d{6}Z-\d{3}-\d{8,}-v3-[a-f0-9]{24}$/;

type WrapEvents = Awaited<ReturnType<typeof readWrapEvents>>;

interface SessionLedger {
  events?: WrapEvents;
  files?: string[];
  reviews?: ReviewIndex;
}

const sessionVerifier = (cwd: string, ledger: SessionLedger = {}) => {
  return async (id: string, bytes: Buffer, file: string) => {
    if (!verifiedId.test(id)) return !id.includes("-v3-");
    ledger.events ??= await readWrapEvents(cwd, ledger.reviews);
    const event = ledger.events.get(id);
    if (!event?.proof || event.proof.contentHash !== sessionDigest(bytes)) return false;
    try {
      const record: SessionWrapRecord = JSON.parse(bytes.toString("utf8"));
      return record.createdAt === event.proof.recordedAt && record.sourceHeadSha === event.proof.sourceHeadSha &&
        event.proof.output === toRepoPath(cwd, file) &&
        sessionDigest(JSON.stringify([...new Set(record.nextActions)])) === event.proof.actionsHash;
    } catch { return false; }
  };
};

const activeOpenLoops = (items: MemoryOpenLoop[]): MemoryOpenLoop[] => items.filter((item) => item.status !== "closed");

const uniqueBy = <T>(items: T[], keyOf: (item: T) => string): T[] => {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
};

const hitToDecision = (hit: RetrievalHit, id: string, hash: string, snapshotSha: string, summary = hit.text): MemoryDecision => ({
  id,
  source: { path: hit.path, hash, snapshotSha, citation: hit.citation },
  title: fallbackDecisionTitle(hit.path),
  summary,
});

const renderStringList = (title: string, items: string[]): string[] => {
  if (items.length === 0) return [`## ${title}`, "- 없음", ""];
  return [`## ${title}`, ...items.map((item) => `- ${item}`), ""];
};

const renderOpenLoops = (items: MemoryOpenLoop[]): string[] => {
  if (items.length === 0) return ["## Open Loops", "- 없음", ""];
  return [
    "## Open Loops",
    ...items.flatMap((item) => [
      `- [${item.status}] ${item.title}`,
      `  next: ${item.nextAction}`,
      ...(item.blockingConditions && item.blockingConditions.length > 0 ? [`  blockers: ${item.blockingConditions.join("; ")}`] : []),
    ]),
    "",
  ];
};

const renderDecisions = (items: MemoryDecision[]): string[] => {
  if (items.length === 0) return ["## Related Decisions", "- 없음", ""];
  return [
    "## Related Decisions",
    ...items.flatMap((item) => [`- ${item.title}`, `  ${item.summary}`]),
    "",
  ];
};

const renderRetrievedHits = (hits: RetrievalHit[], view: CliView): string[] => {
  if (hits.length === 0) return ["## Retrieved Hits", "- 없음", ""];
  return [
    "## Retrieved Hits",
    ...projectRetrievalHits(hits, view).flatMap((hit, index) => [
      `${index + 1}. [${hit.citation.id}] \`${hit.path}\` · ${hit.sectionTitle} · score=${hit.scoreFinal.toFixed(4)}`,
      ...(hit.artifactKind && hit.artifactStatus ? [`   - [${hit.artifactKind}/${hit.artifactStatus}]`] : []),
      `   - ${hit.text ?? hit.excerpt ?? ""}`,
    ]),
    "",
  ];
};

const projectDecision = (item: MemoryDecision, view: CliView): MemoryDecision => {
  if (view === "full") return item;
  return {
    ...item,
    // A decision summary may end with an exception or a prohibition.
    rationale: view === "minimal" ? undefined : item.rationale,
    alternatives: view === "minimal" ? undefined : item.alternatives,
    consequences: view === "minimal" ? undefined : item.consequences,
  };
};

export const projectRecallPacket = (packet: RecallPacket, view: CliView): Omit<RecallPacket, "retrievedHits" | "relatedDecisions"> & {
  retrievedHits: ReturnType<typeof projectRetrievalHits>;
  relatedDecisions: MemoryDecision[];
} => measurePacket({
  ...packet,
  retrievedHits: projectRetrievalHits(packet.retrievedHits, view),
  relatedDecisions: packet.relatedDecisions.map((item) => projectDecision(item, view)),
});

export const formatRecallPacket = (packet: RecallPacket, view: CliView = "default"): { markdown: string; json: string } => {
  const projected = projectRecallPacket(packet, view);
  const markdown = [
    "# ragit memory recall",
    `- goal: ${projected.goal}`,
    `- budget: ${projected.budget.used}/${projected.budget.limit}`,
    `- serialized_bytes: ${projected.serializedBytes}`,
    `- evidence_scope: ${projected.evidence.scope}`,
    `- decision_review: ${projected.decisionReview.status}`,
    `- handoff: ${projected.handoff.status} ${projected.handoff.reasons.join(", ")}`.trimEnd(),
    ...(projected.handoff.blockedActionIndexes
      ? [`- blocked_action_indexes: ${projected.handoff.blockedActionIndexes.join(", ")}`] : []),
    `- session_freshness: ${projected.sessionFreshness}`,
    `- session_integrity: ${projected.sessionIntegrity}`,
    `- latest_session: ${projected.latestSessionId ?? "none"}`,
    `- snapshot_status: ${projected.snapshot.status}`,
    `- snapshot_sha: ${projected.snapshotSha ?? "none"}`,
    `- branch: ${projected.snapshot.branch ?? "none"}`,
    `- detached: ${projected.snapshot.detached}`,
    `- worktree_dirty: ${projected.snapshot.worktreeDirty}`,
    `- source_head: ${projected.sourceHeadSha ?? "none"}`,
    `- view: ${view}`,
    `- redaction_applied: ${projected.redactionSummary?.applied ?? false}`,
    `- masked_count: ${projected.redactionSummary?.maskedCount ?? 0}`,
    "",
    "## Progress",
    projected.summary ?? "없음",
    "",
    ...renderStringList("Constraints", projected.constraints),
    ...renderOpenLoops(projected.openLoops),
    ...renderDecisions(projected.relatedDecisions),
    ...renderRetrievedHits(packet.retrievedHits, view),
    ...renderStringList("Next Actions", projected.nextActions),
    ...renderStringList("Warnings", projected.warnings),
  ].join("\n");
  return {
    markdown,
    json: JSON.stringify(projected, null, 2),
  };
};

const toWorkingState = (record: SessionWrapRecord): WorkingMemoryState => ({
  decisionIds: record.decisionIds,
  linkedDecisionIds: record.linkedDecisionIds,
  decisionRefs: record.decisionRefs,
  decisionBaseline: record.decisionBaseline,
  workingDecisionIds: record.workingDecisionIds,
  artifactLinks: record.artifactLinks,
  goal: record.goal,
  summary: record.summary,
  constraints: record.constraints,
  decisions: record.decisions,
  openLoops: activeOpenLoops(record.openLoops).map((item) => ({
    ...item,
    sourceSessionId: item.sourceSessionId ?? record.sessionId,
  })),
  nextActions: record.nextActions,
  latestSessionId: record.sessionId,
  episode: record.episode,
  artifactRefs: record.artifactRefs,
  sourceHeadSha: record.sourceHeadSha,
  updatedAt: record.createdAt,
});

export const loadWorkingMemoryState = async (cwd: string): Promise<WorkingMemoryState | null> => {
  await ensureRagitStructure(cwd);
  const config = await loadConfig(cwd);
  const paths = resolveMemoryPaths(cwd, config);
  await ensureMemoryLayout(paths);
  const before = await pendingSession(cwd);
  const state = await readCandidate("current", paths.currentPath, decodeCurrent);
  const id = state?.latestSessionId;
  if (!id) return state;
  if (id === before) return null;
  const record = await readSaved(paths, id, sessionVerifier(cwd));
  return record && id !== await pendingSession(cwd) ? toWorkingState(record) : null;
};

export const loadOpenLoopRegistry = async (cwd: string): Promise<OpenLoopRegistry | null> => {
  await ensureRagitStructure(cwd);
  const config = await loadConfig(cwd);
  const paths = resolveMemoryPaths(cwd, config);
  await ensureMemoryLayout(paths);
  const before = await pendingSession(cwd);
  const registry = await readJsonIfExists<OpenLoopRegistry>(paths.openLoopsPath);
  const id = registry?.latestSessionId;
  if (!id) return registry;
  if (id === before) return null;
  const record = await readSaved(paths, id, sessionVerifier(cwd));
  return record && id !== await pendingSession(cwd)
    ? { latestSessionId: id, updatedAt: record.createdAt, items: toWorkingState(record).openLoops } : null;
};

const compareSessions = (a: string, b: string) => {
  const [timeA, msA = "", numberA] = a.split("-");
  const [timeB, msB = "", numberB] = b.split("-");
  return timeA.localeCompare(timeB) || msA.localeCompare(msB) ||
    (Number(numberA) - Number(numberB)) || a.localeCompare(b);
};

const sessionFiles = async (directory: string): Promise<string[]> => {
  const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return files.filter(name => name.endsWith(".json"));
};

const sessionFilesNewestFirst = async (directory: string, events?: WrapEvents): Promise<string[]> => {
  // Legacy names had second precision and a goal hash only.
  const sortKey = (name: string) => name.replace(/Z-([0-9a-f]{8}\.json)$/, "Z-000-00000000-$1");
  return (await sessionFiles(directory)).sort((left, right) => {
    if (events) return compareCompleted(events, sortKey(right).slice(0, -5), sortKey(left).slice(0, -5));
    return compareSessions(sortKey(right), sortKey(left));
  });
};

// Do not pass malformed nested objects from disk through to a caller.
const validateSavedFields = (value: Pick<SessionWrapRecord, "decisions" | "openLoops" | "episode">) => {
  for (const decision of value.decisions) {
    if (decision.rationale !== undefined) asString(decision.rationale, "rationale");
  }
  for (const loop of value.openLoops) {
    if (loop.id !== undefined) asString(loop.id, "id");
    if (loop.sourceSessionId !== undefined) asString(loop.sourceSessionId, "sourceSessionId");
  }
  if (value.episode?.title !== undefined) asString(value.episode.title, "episode.title");
};

const decodeSession = (value: SessionWrapRecord, sessionId: string): SessionWrapRecord => {
  validateRecallSessionId(sessionId);
  const { sessionId: storedId, decisionRefs, decisionBaseline, workingDecisionIds, artifactLinks, linkedDecisionIds, ...saved } = value;
  if (storedId !== sessionId || saved.sourceHeadSha === undefined) throw new Error("Invalid session metadata");
  const input = normalizeSessionWrapInput(saved);
  validateSavedFields(saved);
  if (!input.createdAt) throw new Error("Invalid session timestamp");
  return { ...input, sessionId, ...(verifiedId.test(sessionId) ? { decisionRefs, decisionBaseline, workingDecisionIds, artifactLinks, linkedDecisionIds } : {}), artifactRefs: input.artifactRefs ?? [],
    createdAt: input.createdAt, sourceHeadSha: input.sourceHeadSha ?? null };
};

const decodeCurrent = (value: WorkingMemoryState): WorkingMemoryState => {
  const { latestSessionId, updatedAt, decisionRefs: _refs, workingDecisionIds: _ids, artifactLinks: _links, linkedDecisionIds: _linkedIds, ...saved } = value;
  if (latestSessionId !== null) validateRecallSessionId(latestSessionId);
  if (saved.sourceHeadSha === undefined || !normalizeTimestamp(updatedAt)) throw new Error("Invalid checkpoint");
  const input = normalizeSessionWrapInput(saved);
  validateSavedFields(saved);
  return {
    goal: input.goal, summary: input.summary, constraints: input.constraints,
    openLoops: input.openLoops, nextActions: input.nextActions, decisions: input.decisions,
    episode: input.episode, artifactRefs: input.artifactRefs ?? [],
    sourceHeadSha: input.sourceHeadSha ?? null, latestSessionId, updatedAt,
  };
};

const readCandidate = async <T>(kind: "current" | "session", file: string, decode: (value: T) => T, warnings?: string[],
  verify?: (bytes: Buffer) => Promise<boolean>) => {
  const text = await readFile(file).catch(error => {
    if (error.code === "ENOENT") return null;
    if (kind === "session" && ["EISDIR", "ELOOP", "EACCES", "EPERM"].includes(error.code)) {
      const warning = "읽을 수 없는 작업 기록을 제외했습니다.";
      if (warnings && !warnings.includes(warning)) warnings.push(warning);
      return null;
    }
    throw error;
  });
  if (text === null) return null;
  if (verify && !await verify(text)) {
    const warning = "무결성을 확인할 수 없는 손상된 세션을 제외했습니다.";
    if (warnings && !warnings.includes(warning)) warnings.push(warning);
    return null;
  }
  try {
    return decode(JSON.parse(text.toString("utf8")));
  } catch {
    const warning = "형식이 손상된 작업 기록을 제외했습니다.";
    if (warnings && !warnings.includes(warning)) warnings.push(warning);
    return null;
  }
};

const readSaved = (paths: ResolvedMemoryPaths, id: string, verify: ReturnType<typeof sessionVerifier>, warnings?: string[]) => {
  try { validateRecallSessionId(id); } catch { return null; }
  const file = path.join(paths.sessionDir, id + ".json");
  return readCandidate<SessionWrapRecord>("session", file, raw => decodeSession(raw, id), warnings, bytes => verify(id, bytes, file));
};

// The event ID covers wrapOrder. Legacy stores have only timestamp and ordinal.
// Keep order independent of the day file enumeration and the caller's clock.
const compareCompleted = (events: WrapEvents, a: string, b: string) => {
  const left = events.get(a)?.proof?.wrapOrder ?? 0;
  const right = events.get(b)?.proof?.wrapOrder ?? 0;
  return left - right || compareSessions(a, b);
};

const nextWrapOrder = (events: WrapEvents) => {
  let last = 0;
  for (const event of events.values()) last = Math.max(last, event.proof?.wrapOrder ?? 0);
  if (!Number.isSafeInteger(last + 1)) throw new Error("완료 순번 범위를 초과했습니다.");
  return last + 1;
};

// A pre-sequence writer can still be the last writer. Preserve its pointer
// across a goal switch as a reason for review, never as proof of recency.
const unorderedPointer = async (paths: ResolvedMemoryPaths, events: WrapEvents) => {
  // Only the ID matters for a hold. A corrupt copied summary is irrelevant.
  const current = await readCandidate<WorkingMemoryState>("session", paths.currentPath, raw => {
    validateRecallSessionId(raw.latestSessionId);
    return raw;
  });
  const id = current?.latestSessionId;
  const proof = id && events.get(id)?.proof;
  return id && proof && !proof.wrapOrder ? id : undefined;
};

interface CheckpointStatus {
  freshness: RecallPacket["sessionFreshness"];
  newer?: WorkingMemoryState;
  orderConflict?: boolean;
}

const checkpointStatus = async (cwd: string, paths: ResolvedMemoryPaths, head: string | null,
  selected: WorkingMemoryState, ledger: SessionLedger, verify: ReturnType<typeof sessionVerifier>): Promise<CheckpointStatus> => {
  const id = selected.latestSessionId;
  const events = ledger.events;
  const unavailable = { freshness: "unavailable" } as const;
  if (!id || !verifiedId.test(id) || !events || selected.fallback) return unavailable;
  const compatible = commitCompatibility(cwd, head);
  const goal = normalizeWhitespace(selected.goal);
  const goalId = createGoalId(goal);
  const originalId = createGoalId(selected.goal);
  const unordered = new Set<string>();
  if (!events.get(id)?.proof?.wrapOrder) unordered.add(id);
  let latest = id;
  let clockLatest = id;
  let tied = false;
  for (const [candidate, event] of events) {
    if (candidate === id || !verifiedId.test(candidate)) continue;
    for (const route of event.routes) {
      if (route.normalizedGoalId !== goalId && route.goalId !== goalId && route.goalId !== originalId) continue;
      if (!await compatible(route.sourceHeadSha)) continue;
      // A damaged entry cannot attest either its content or its completion order.
      if (!event.proof) return unavailable;
      if (compareSessions(candidate, clockLatest) > 0) clockLatest = candidate;
      const order = event.proof.wrapOrder;
      if (!order) unordered.add(candidate);
      if (order && order === events.get(latest)?.proof?.wrapOrder) tied = true;
      else if (compareCompleted(events, candidate, latest) > 0) {
        latest = candidate;
        tied = false;
      }
      break;
    }
  }
  // Losing a completion line must not make a backdated file invisible.
  // Unattested files can only withhold approval, never supply instructions.
  const files = ledger.files ?? await sessionFiles(paths.sessionDir);
  for (const file of files) {
    const candidate = file.slice(0, -5);
    if (events.get(candidate)?.proof || !verifiedId.test(candidate)) continue;
    if (candidate === await pendingSession(cwd)) continue;
    const hint = await readCandidate<SessionWrapRecord>("session", path.join(paths.sessionDir, file),
      raw => decodeSession(raw, candidate));
    if (hint && normalizeWhitespace(hint.goal) === goal && await compatible(hint.sourceHeadSha)) return unavailable;
  }
  if (tied) return unavailable;
  let orderConflict = latest !== clockLatest;
  if (unordered.size) {
    const current = await unorderedPointer(paths, events);
    if (current && current !== latest && unordered.has(current)) orderConflict = true;
    const lastOrder = events.get(latest)?.proof?.wrapOrder ?? 0;
    for (const { proof, previousUnordered } of events.values()) {
      if (!previousUnordered || (proof?.wrapOrder && proof.wrapOrder <= lastOrder)) continue;
      for (const previous of previousUnordered) {
        if (previous !== latest && unordered.has(previous)) orderConflict = true;
      }
    }
  }
  if (latest === id) return { freshness: "current", orderConflict };
  const record = await readSaved(paths, latest, verify);
  if (!record || normalizeWhitespace(record.goal) !== goal || latest === await pendingSession(cwd)) return unavailable;
  return { freshness: "historical", newer: toWorkingState(record), orderConflict };
};

// Only exact repeats are redundant. Preserve first occurrence, ordering and
// internal whitespace, including commands omitted from a small packet.
const deliveredStrings = (values?: string[]) => [...new Set(values)];

// Ignore narration, wrap timestamps and the generated provenance of active loops.
const instructions = (state: WorkingMemoryState) => JSON.stringify({
  nextActions: deliveredStrings(state.nextActions),
  constraints: deliveredStrings(state.constraints),
  openLoops: state.openLoops.map(({ sourceSessionId, ...loop }) => loop),
  decisions: state.decisions,
  decisionIds: state.decisionIds ?? [],
  artifactRefs: state.artifactRefs,
  artifactLinks: state.artifactLinks ?? [],
});

const selectWorkingState = async (
  cwd: string,
  paths: ResolvedMemoryPaths,
  goal: string,
  head: string | null,
  warnings: string[],
  verify: ReturnType<typeof sessionVerifier>,
  ledger: SessionLedger,
): Promise<WorkingMemoryState | null> => {
  const compatible = commitCompatibility(cwd, head);
  const matches = async (state: Pick<WorkingMemoryState, "goal" | "sourceHeadSha">) =>
    normalizeWhitespace(state.goal) === normalizeWhitespace(goal) && compatible(state.sourceHeadSha);
  const pending = await pendingSession(cwd);
  if (pending) warnings.push("완료되지 않은 세션을 제외했습니다. 중단된 메모리 쓰기를 확인하세요.");
  // The goal and lineage can still identify a failed pointer when the
  // projection's copied payload is malformed. Never use that payload as state.
  let damagedPointer: Pick<WorkingMemoryState, "goal" | "sourceHeadSha"> | undefined;
  const current = await readCandidate<WorkingMemoryState>("current", paths.currentPath, raw => {
    if (typeof raw?.goal === "string" && (raw.sourceHeadSha === null || typeof raw.sourceHeadSha === "string")) {
      damagedPointer = { goal: raw.goal, sourceHeadSha: raw.sourceHeadSha };
    }
    const decoded = decodeCurrent(raw);
    damagedPointer = undefined;
    return decoded;
  }, warnings);
  const choose = async (id: string) => {
    if (id === pending) return null;
    const record = await readSaved(paths, id, verify, warnings);
    if (!record || id === await pendingSession(cwd) || !await matches(record)) return null;
    return toWorkingState(record);
  };
  const matchingPointer = current && await matches(current);
  const fallback = matchingPointer || (damagedPointer && await matches(damagedPointer));
  if (matchingPointer) {
    if (current.latestSessionId === null) return current;
    // Use the same immutable checkpoint as an explicit retry, even if the
    // projection or its backing record was independently changed on disk.
    const selected = await choose(current.latestSessionId);
    if (selected) return selected;
    warnings.push("현재 작업에 연결된 완료 세션을 확인할 수 없습니다.");
  } else if (current) {
    warnings.push("요청한 목표 또는 현재 커밋 계보와 일치하지 않는 working memory를 제외했습니다.");
  }
  ledger.events ??= await readWrapEvents(cwd, ledger.reviews);
  ledger.files = await sessionFilesNewestFirst(paths.sessionDir, ledger.events);
  for (const name of ledger.files) {
    const selected = await choose(path.basename(name, ".json"));
    if (selected) return fallback ? { ...selected, fallback: true } : selected;
  }
  return null;
};

const selectRequestedSession = async (
  cwd: string,
  paths: ResolvedMemoryPaths,
  goal: string,
  head: string | null,
  sessionId: string,
  verify: ReturnType<typeof sessionVerifier>,
): Promise<WorkingMemoryState> => {
  const errorOptions = {
    details: { sessionId },
    recovery: { command: "ragit describe memory recall" },
  };
  const before = await pendingSession(cwd);
  let content: Buffer;
  try {
    content = await readFile(path.join(paths.sessionDir, `${sessionId}.json`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new RagitOperationalError("MEMORY_SESSION_NOT_FOUND", "요청한 세션을 찾을 수 없습니다.", errorOptions);
    }
    throw new RagitOperationalError("MEMORY_SESSION_INVALID", "요청한 세션을 읽을 수 없습니다.", errorOptions);
  }

  if (sessionId === before || sessionId === await pendingSession(cwd)) {
    throw new RagitOperationalError("MEMORY_SESSION_NOT_FOUND", "아직 완료되지 않은 세션입니다.", errorOptions);
  }
  let record: SessionWrapRecord;
  try {
    if (!await verify(sessionId, content, path.join(paths.sessionDir, sessionId + ".json"))) throw new Error("Invalid session digest");
    record = decodeSession(JSON.parse(content.toString("utf8")), sessionId);
  } catch {
    throw new RagitOperationalError("MEMORY_SESSION_INVALID", "요청한 세션의 형식이 올바르지 않습니다.", errorOptions);
  }
  if (normalizeWhitespace(record.goal) !== normalizeWhitespace(goal) ||
      !(await commitCompatibility(cwd, head)(record.sourceHeadSha))) {
    throw new RagitOperationalError(
      "MEMORY_SESSION_INCOMPATIBLE",
      "요청한 세션이 목표 또는 현재 커밋 계보와 일치하지 않습니다.",
      errorOptions,
    );
  }
  return toWorkingState(record);
};

export const loadLatestSessionWrap = async (cwd: string): Promise<SessionWrapRecord | null> => {
  await ensureRagitStructure(cwd);
  const config = await loadConfig(cwd);
  const paths = resolveMemoryPaths(cwd, config);
  await ensureMemoryLayout(paths);
  const pending = await pendingSession(cwd);
  const events = await readWrapEvents(cwd);
  const verify = sessionVerifier(cwd, { events });
  for (const name of await sessionFilesNewestFirst(paths.sessionDir, events)) {
    const id = path.basename(name, ".json");
    if (id === pending) continue;
    const record = await readSaved(paths, id, verify);
    if (record && id !== await pendingSession(cwd)) return record;
  }
  return null;
};

export const runMemoryWrap = async (cwd: string, input: SessionWrapInput, dryRun = false): Promise<MemoryWrapResult> => {
  const payload = normalizeSessionWrapInput(input);
  const config = await loadConfigOrDefault(cwd);
  assertKnowledgeWriteSecurity(config, "memory.wrap", dryRun);
  const execute = (write?: MemoryWrite) => wrapSession(cwd, config, payload, write);
  return dryRun ? execute() : withMemoryWrite(cwd, "memory-wrap", execute);
};

const wrapSession = async (
  cwd: string,
  config: RagitConfig,
  payload: SessionWrapInput,
  write?: MemoryWrite,
): Promise<MemoryWrapResult> => {
  const paths = resolveMemoryPaths(cwd, config);
  const createdAt = payload.createdAt ?? new Date().toISOString();
  const currentHeadSha = await safeHeadSha(cwd);
  const sourceHeadSha = payload.sourceHeadSha === "HEAD" ? currentHeadSha : payload.sourceHeadSha ?? currentHeadSha;
  const events = await readWrapEvents(cwd);
  const sessionId = await createSessionId(events, paths.sessionDir, createdAt, payload, sourceHeadSha);
  const sessionPath = path.join(paths.sessionDir, `${sessionId}.json`);

  const existingBytes = await readFile(sessionPath).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  let existing: SessionWrapRecord | undefined;
  if (existingBytes) {
    try {
      if (!await sessionVerifier(cwd, { events })(sessionId, existingBytes, sessionPath)) throw new Error();
      existing = JSON.parse(existingBytes.toString("utf8"));
      if (!existing) throw new Error();
    } catch {
      throw new Error("기존 세션 무결성을 확인할 수 없습니다.");
    }
  }
  const rawRecord: SessionWrapRecord = {
    sessionId,
    goal: payload.goal,
    summary: payload.summary,
    constraints: payload.constraints,
    decisionIds: payload.decisionIds,
    decisions: payload.decisions,
    openLoops: payload.openLoops,
    nextActions: payload.nextActions,
    promotionCandidates: payload.promotionCandidates,
    episode: payload.episode,
    artifactRefs: payload.artifactRefs ?? [],
    sourceHeadSha,
    createdAt,
  };

  if (verifiedId.test(sessionId)) {
    const baseline = existing ?? await decisionBaseline(cwd, config, rawRecord);
    rawRecord.decisionRefs = baseline.decisionRefs;
    rawRecord.decisionBaseline = baseline.decisionBaseline;
    rawRecord.linkedDecisionIds = baseline.linkedDecisionIds;
    rawRecord.workingDecisionIds = baseline.workingDecisionIds;
    rawRecord.artifactLinks = existing ? existing.artifactLinks
      : await captureArtifactLinks(cwd, payload.goal, sourceHeadSha, rawRecord.artifactRefs);
  }
  const admittedRecord = evaluateAdmissionStructuredValue(
    rawRecord,
    "memory.wrap",
    toRepoPath(cwd, sessionPath),
    "memory.wrap",
    config.security.admission_mode,
  );
  const sanitizedRecord = sanitizeStructuredValue(admittedRecord.value, "memory.wrap");
  // current.json is only a projection. The immutable session owns the comparison data.
  const { decisionRefs: _refs, decisionBaseline: _baseline, linkedDecisionIds: _linked,
    workingDecisionIds: _working, artifactLinks: _links, ...working } = toWorkingState(sanitizedRecord.value);
  const sanitizedWorking = sanitizeStructuredValue(working, "memory.wrap");
  const registry: OpenLoopRegistry = {
    latestSessionId: sessionId,
    updatedAt: createdAt,
    items: sanitizedWorking.value.openLoops,
  };
  const sanitizedRegistry = sanitizeStructuredValue(registry, "memory.wrap");

  const bytes = jsonFile(sanitizedRecord.value);
  if (existing && JSON.stringify(existing) !== JSON.stringify(sanitizedRecord.value)) {
    throw new Error("동일한 ID의 세션 내용이 달라 기존 기록을 보존했습니다.");
  }
  if (write && !existing) {
    const previousUnordered = await unorderedPointer(paths, events);
    await write.create(sessionPath, bytes);
    await write.replace(paths.openLoopsPath, jsonFile(sanitizedRegistry.value));
    await write.replace(paths.currentPath, jsonFile(sanitizedWorking.value));
    await appendAdmissionRecord(cwd, admittedRecord.admission, createdAt);
    await appendMemoryAdmissionEvent(
      cwd,
      "memory wrap",
      admittedRecord.admission,
      createdAt,
      sourceHeadSha,
      sessionId,
      [toRepoPath(cwd, sessionPath)],
      "memory.wrap",
    );
    await persistQuarantineSummary(cwd, config, {
      surface: "memory.wrap",
      sourceRef: toRepoPath(cwd, sessionPath),
      summary: sanitizedRecord.summary,
      previewBySource: sanitizedRecord.previewBySource,
      operation: "memory.wrap",
      recordedAt: createdAt,
    });
    await persistQuarantineSummary(cwd, config, {
      surface: "memory.wrap",
      sourceRef: toRepoPath(cwd, paths.currentPath),
      summary: sanitizedWorking.summary,
      previewBySource: sanitizedWorking.previewBySource,
      operation: "memory.wrap",
      recordedAt: createdAt,
    });
    await persistQuarantineSummary(cwd, config, {
      surface: "memory.wrap",
      sourceRef: toRepoPath(cwd, paths.openLoopsPath),
      summary: sanitizedRegistry.summary,
      previewBySource: sanitizedRegistry.previewBySource,
      operation: "memory.wrap",
      recordedAt: createdAt,
    });
    await appendLedgerEvent(cwd, {
      eventType: "memory.wrap",
      recordedAt: createdAt,
      // The existing write lock serializes wraps. Exact replays never append an event.
      metadata: { wrapOrder: nextWrapOrder(events), ...(previousUnordered ? { previousUnordered } : {}) },
      goalId: createGoalId(payload.goal),
      episodeId: payload.episode?.id ?? null,
      sessionId,
      sourceHeadSha,
      summary: `Wrapped session state for ${working.goal}`,
      artifactIds: working.artifactRefs,
      openLoops: sanitizedWorking.value.openLoops.map((item) => item.id),
      nextActions: working.nextActions,
      provenance: {
        actor: "assistant",
        producer: "ragit",
        producerVersion: RAGIT_VERSION,
        operation: "memory.wrap",
        inputRefs: [],
        outputRefs: [toRepoPath(cwd, sessionPath), toRepoPath(cwd, paths.currentPath), toRepoPath(cwd, paths.openLoopsPath)],
        evidenceRefs: [],
        contentHash: sessionDigest(bytes),
      },
    }, false, write.beforeCommit);
  }

  const warnings = currentHeadSha ? [] : ["HEAD commit이 없어 sourceHeadSha를 null로 저장했습니다."];
  return {
    sessionId,
    sessionDigest: sessionDigest(existingBytes ?? bytes),
    sessionPath: toRepoPath(cwd, sessionPath),
    currentPath: toRepoPath(cwd, paths.currentPath),
    openLoopsPath: toRepoPath(cwd, paths.openLoopsPath),
    sourceHeadSha,
    dryRun: !write,
    admission: admittedRecord.admission,
    warnings,
  };
};

export const recallMemory = async (
  cwd: string,
  goal: string,
  { budget = DEFAULT_RECALL_BUDGET, sessionId, intent, executionPolicy, evidence, maxBytes }: {
    intent?: "resume";
    maxBytes?: number;
    evidence?: EvidenceBaseline;
    budget?: number;
    sessionId?: string;
    executionPolicy?: RetrievalExecutionPolicy;
  } = {},
): Promise<{ packet: RecallPacket; markdown: string; json: string }> => {
  const baseline = normalizeEvidence(evidence);
  const resume = normalizeRecallIntent(intent);
  const sanitizedGoal = sanitizeKnowledgeText(goal, "memory.recall", "goal");
  validateRecallBudget(sanitizedGoal.text, budget);
  if (sessionId !== undefined) validateRecallSessionId(sessionId);
  const config = await loadConfigOrDefault(cwd);
  const paths = resolveMemoryPaths(cwd, config);

  const reviews: ReviewIndex = new Map();
  const ledger: SessionLedger = { reviews };
  const verify = sessionVerifier(cwd, ledger);
  const search = await runUnifiedRetrieval(cwd, {
    query: sanitizedGoal.text,
    topK: config.memory.recall_top_k,
    includeSnapshot: true,
    scope: "durable",
    executionPolicy,
    artifactOptions: {
      mode: "recall",
      reviews,
      goal,
      sessionId,
      loadWorkingState: (head, warnings) => sessionId === undefined
        ? selectWorkingState(cwd, paths, sanitizedGoal.text, head, warnings, verify, ledger)
        : selectRequestedSession(cwd, paths, sanitizedGoal.text, head, sessionId, verify),
    },
  });
  const { warnings, hits: retrievedHits } = search;
  if (!search.recall) throw new Error("Recall 상태를 준비하지 못했습니다.");
  const { working, decisions, scope, links, required } = search.recall;
  const headSha = search.snapshot.resolvedSha;
  const checkpoint: CheckpointStatus = working
    ? await checkpointStatus(cwd, paths, headSha, working, ledger, verify) : { freshness: "none" };
  const { freshness: sessionFreshness, newer } = checkpoint;
  const currentRefs = search.snapshotSha ? activeRefs(decisions) : null;
  if (working?.decisionBaseline && currentRefs) working.decisionRefs = await restoreDecisionRefs(cwd, config, working);
  const decisionReview = reviewDecisions(working, currentRefs, decisions);
  if (required && required.paths.size !== required.items.length) decisionReview.status = "unavailable";
  if (decisionReview.status === "changed") warnings.push("저장 시점과 적용 가능한 ADR이 달라졌습니다. 다음 행동을 재검토하세요.");
  if (decisionReview.status === "unavailable") warnings.push("ADR 비교 불가. 행동을 재검토하세요.");
  const fingerprint = createHash("sha256").update(JSON.stringify([
    retrievedHits.map(hit => [hit.citation.id, hit.citation.sourceVersion, hit.artifactStatus, hit.sectionTitle, hit.text]).sort(),
    currentRefs?.map(ref => [ref.id, ref.path, ref.hash]).sort(),
    decisions.working.map(decision => decision.id).sort(),
  ])).digest("hex");
  const changes: RecallPacket["evidence"]["changes"] = [];
  if (baseline) {
    if (baseline.headSha !== headSha) changes.push("head");
    if (baseline.scope !== scope) changes.push("scope");
    if (baseline.fingerprint !== fingerprint) changes.push("candidates");
    if (changes.length) warnings.push("재시도 기준과 조회 근거가 달라졌습니다 (" + changes.join(", ") + ").");
  }
  const decisionHits = retrievedHits.flatMap((hit) => {
    if (required?.paths.has(hit.path)) return [];
    if (hit.originType !== "document" || hit.docType !== "adr" || !isDecisionSection(hit.sectionTitle)) return [];
    const body = decisions.verified.get(hit.path);
    if (body && !body.citations.has(hit.chunkId)) return [];
    const node = decisions.indexed.get(hit.path);
    return node?.hash && search.snapshotSha && !decisions.excluded.has(hit.path)
      // Ambiguous Markdown must retain its enclosing headings and fences.
      ? [hitToDecision(hit, node.id, node.hash, search.snapshotSha, body?.summary)] : [];
  });
  const openLoops = working?.openLoops ?? [];
  const relatedDecisions = uniqueBy([...decisions.working, ...required?.items ?? [], ...decisionHits], (item) => item.id);
  const reasons = workingReview(working, decisions);
  const resuming = sessionId === undefined || !!baseline || resume === "resume";
  if (working && (working.fallback || baseline?.fallback || (sessionId === undefined && newer) ||
      (resuming && sessionFreshness === "unavailable" && verifiedId.test(working.latestSessionId ?? "")))) {
    reasons.push("session.fallback");
  }
  if (resuming && checkpoint.orderConflict) reasons.push("session.order");
  if (working && (baseline || resume) && newer && instructions(working) !== instructions(newer)) {
    reasons.push("session.superseded");
  }
  for (const state of Object.keys(links ?? {})) {
    if (state !== "verified" && state !== "reviewed") reasons.push("link." + state);
  }
  if (decisionReview.status === "changed" || decisionReview.status === "unavailable") reasons.push("adr." + decisionReview.status);
  if (working && !verifiedId.test(working.latestSessionId ?? "")) reasons.push("session.legacy");
  const packet: Omit<RecallPacket, "budget" | "serializedBytes"> = {
    handoff: { status: !working ? "none" : reasons.length ? "review" : "ready", reasons },
    decisionReview,
    evidence: { scope, headSha, fingerprint, changes, links },
    sessionFreshness,
    sessionIntegrity: !working ? "none" : verifiedId.test(working.latestSessionId ?? "") ? "verified" : "legacy",
    goal: sanitizedGoal.text,
    summary: working?.summary ?? null,
    constraints: deliveredStrings(working?.constraints),
    openLoops,
    relatedDecisions,
    retrievedHits,
    nextActions: deliveredStrings(working?.nextActions),
    latestSessionId: working?.latestSessionId ?? null,
    sourceHeadSha: working?.sourceHeadSha ?? null,
    snapshotSha: search.snapshotSha,
    snapshot: search.snapshot,
    createdAt: new Date().toISOString(),
    warnings,
  };
  const sanitizedPacket = sanitizeStructuredValue(packet, "memory.recall");
  const finalPacket = budgetRecall({
    ...sanitizedPacket.value,
    redactionSummary: mergeRedactionSummaries(sanitizedGoal.summary, search.redactionSummary, sanitizedPacket.summary),
  }, budget, maxBytes, value => Math.max(...(["minimal", "default", "full"] as const)
    .map(view => projectRecallPacket(value, view).serializedBytes)), working?.linkedDecisionIds ? required?.items.map(d => d.id) : undefined,
    required?.coveredChunks, resume);
  const formatted = formatRecallPacket(finalPacket);
  return {
    packet: finalPacket,
    markdown: formatted.markdown,
    json: formatted.json,
  };
};

const quoteFrontmatter = (value: string): string => value.replaceAll('"', '\\"');

const renderDecisionDoc = (candidate: Extract<PromotionCandidate, { kind: "decision" }>, promotedAt: string, sourceSessionId?: string | null): string => {
  const consequences = uniqueBy(
    [...(candidate.consequences ?? []), ...(candidate.alternatives ?? []).map((item) => `Alternative considered: ${item}`)],
    (item) => item,
  );
  const consequenceLines = consequences.length > 0 ? consequences.map((item) => `- ${item}`).join("\n") : "- No recorded consequences yet.";
  return `---
type: adr
${decisionFrontmatter(candidate)}source_session: "${quoteFrontmatter(sourceSessionId ?? "")}"
promoted_at: "${promotedAt}"
---
# ADR: ${candidate.title}

## Context
${candidate.context ?? candidate.summary}

## Decision
${candidate.decision ?? candidate.summary}

## Consequences
${consequenceLines}
`;
};

const renderGlossaryDoc = (candidate: Extract<PromotionCandidate, { kind: "glossary" }>, promotedAt: string, sourceSessionId?: string | null): string => {
  const term = candidate.term ?? candidate.title;
  const aliases = candidate.aliases ?? [];
  const aliasLines = aliases.length > 0 ? `\n- **Aliases**: ${aliases.join(", ")}` : "";
  return `---
type: glossary
source_session: "${quoteFrontmatter(sourceSessionId ?? "")}"
promoted_at: "${promotedAt}"
---
# Glossary: ${candidate.title}

## Terms
- **${term}**: ${candidate.definition ?? candidate.summary}${aliasLines}
`;
};

const renderPlanDoc = (candidate: PlanPromotionCandidate, promotedAt: string, sourceSessionId?: string | null): string => {
  const milestones = candidate.milestones && candidate.milestones.length > 0 ? candidate.milestones : [candidate.summary];
  const tasks = candidate.workBreakdown && candidate.workBreakdown.length > 0 ? candidate.workBreakdown : [candidate.summary];
  return `---
type: plan
source_session: "${quoteFrontmatter(sourceSessionId ?? "")}"
promoted_at: "${promotedAt}"
---
# Plan: ${candidate.title}

## Milestones
${milestones.map((item) => `- ${item}`).join("\n")}

## Work Breakdown
${tasks.map((item) => `- ${item}`).join("\n")}
`;
};

export const promoteMemory = async (cwd: string, payload: PromotionBatchInput, dryRun = false): Promise<MemoryPromoteResult> => {
  const input = normalizePromotionBatchInput(payload);
  const config = await loadConfigOrDefault(cwd);
  assertKnowledgeWriteSecurity(config, "memory.promote", dryRun);
  const sourceHeadSha = input.sourceHeadSha ?? await safeHeadSha(cwd);
  const key = JSON.stringify([input.promotionCandidates, input.sourceSessionId ?? null, input.artifactRefs ?? [],
    sourceHeadSha, config.docs_authority.canonical_root]);
  if (dryRun || !input.promotionCandidates.some(candidate => ["decision", "glossary", "plan"].includes(candidate.kind))) {
    const replay = dryRun ? await previewPromotionReplay(cwd, key) : undefined;
    return publishPromotion(cwd, input, config, sourceHeadSha, dryRun, replay);
  }
  return withMemoryWrite(cwd, "memory-promote",
    write => publishPromotion(cwd, input, config, sourceHeadSha, false, write.replay, write), key);
};

const publishPromotion = async (
  cwd: string, input: PromotionBatchInput, config: RagitConfig, sourceHeadSha: string | null,
  dryRun: boolean, replay?: string[], write?: MemoryWrite,
): Promise<MemoryPromoteResult> => {
  const promotedAt = new Date().toISOString();
  const reserved = new Set<string>();
  const plans: Array<{
    document: Awaited<ReturnType<typeof planCanonicalDoc>>;
    summary: ReturnType<typeof sanitizeStructuredValue>["summary"];
    previewBySource: Record<string, string>;
  }> = [];
  let admission = createAdmissionSummary(config.security.admission_mode);
  const warnings: string[] = [];
  const references: string[] = [];
  for (const id of new Set(input.artifactRefs)) {
    const artifact = /^[a-zA-Z0-9_-]+$/.test(id) ? await loadArtifactRecord(cwd, id) : null;
    if (artifact?.artifactId === id && artifact.artifactScope === "session" && artifact.status === "reviewed") references.push(id);
    else warnings.push("검토된 세션 기록을 찾을 수 없어 해당 참조를 제외했습니다.");
  }
  if (references.length) {
    warnings.push("검토한 기록은 출처로만 연결합니다. PBD가 필요한 경우 doc create로 구조와 결속 관계를 작성하세요.");
  }
  for (const candidate of input.promotionCandidates) {
    let docType: "adr" | "glossary" | "plan";
    let targetDoc: string;
    switch (candidate.kind) {
      case "decision":
        docType = "adr";
        targetDoc = renderDecisionDoc(candidate, promotedAt, input.sourceSessionId);
        break;
      case "glossary":
        docType = "glossary";
        targetDoc = renderGlossaryDoc(candidate, promotedAt, input.sourceSessionId);
        break;
      case "plan":
        docType = "plan";
        targetDoc = renderPlanDoc(candidate, promotedAt, input.sourceSessionId);
        break;
      default:
        warnings.push(`${candidate.kind} 기록의 승격을 보류했습니다. PBD 자동 생성 없이 결정·용어·계획으로 정리한 뒤 승격하세요.`);
        continue;
    }
    const admittedDoc = evaluateAdmissionStructuredValue(
      { content: targetDoc },
      "memory.promote",
      `memory.promote:${sanitizeKnowledgeText(candidate.title, "memory.promote", "title").text}`,
      "memory.promote",
      config.security.admission_mode,
    );
    const sanitizedDoc = sanitizeStructuredValue(admittedDoc.value, "memory.promote");
    admission = mergeAdmissionSummaries(admission, admittedDoc.admission);
    if (config.security.admission_mode === "enforce" && admittedDoc.admission.blocked > 0) {
      throw new Error(`admission control이 memory promote 문서를 차단했습니다: ${candidate.kind}`);
    }
    const document = await planCanonicalDoc(cwd, config, {
      docType,
      title: sanitizeKnowledgeText(candidate.title, "memory.promote", "title").text,
      content: sanitizedDoc.value.content,
    }, reserved);
    plans.push({ document, summary: sanitizedDoc.summary, previewBySource: sanitizedDoc.previewBySource });
  }

  const plannedFiles = replay ?? plans.map(({ document }) => document.repoPath);
  const result: MemoryPromoteResult = {
    createdFiles: [], plannedFiles, sourceHeadSha, dryRun, ingested: false, admission, warnings,
  };
  if (!plans.length && !warnings.length) warnings.push("promotionCandidates가 비어 있어 생성된 문서가 없습니다.");
  if (dryRun && replay) warnings.push("이미 완료된 승격입니다. 재시도하면 기존 경로를 반환합니다.");
  if (dryRun || !plans.length) return result;

  if (!write) throw new Error("승격 쓰기 잠금이 필요합니다.");
  if (replay) {
    warnings.push("이미 완료된 승격을 확인했습니다. 생성한 문서를 검토하고 커밋하세요.");
    return { ...result, createdFiles: [...plannedFiles] };
  }
  for (const { document } of plans) {
    await write.create(document.target, document.content);
  }
  await reconcileDocs(cwd, { config, ensureStructure: false, writeIndex: write.replace });
  for (const { document, summary, previewBySource } of plans) {
    await persistQuarantineSummary(cwd, config, {
      surface: "memory.promote",
      sourceRef: document.repoPath,
      summary,
      previewBySource,
      operation: "memory.promote",
      recordedAt: promotedAt,
    });
  }
  await appendAdmissionRecord(cwd, admission, promotedAt);
  await appendMemoryAdmissionEvent(
    cwd, "memory promote", admission, promotedAt, sourceHeadSha,
    input.sourceSessionId ?? null, plannedFiles, "memory.promote",
  );
  await appendLedgerEvent(cwd, {
    eventType: "memory.promote",
    recordedAt: promotedAt,
    goalId: null,
    episodeId: null,
    sessionId: input.sourceSessionId ?? null,
    sourceHeadSha,
    summary: `Promoted ${plannedFiles.length} memory document${plannedFiles.length === 1 ? "" : "s"}`,
    artifactIds: references,
    relatedPaths: plannedFiles,
    provenance: {
      actor: "assistant",
      producer: "ragit",
      producerVersion: RAGIT_VERSION,
      operation: "memory.promote",
      inputRefs: references,
      outputRefs: plannedFiles,
      evidenceRefs: [],
      contentHash: stableId(sourceHeadSha ?? "none", promotedAt, ...plannedFiles, ...references),
    },
  }, false, write.beforeCommit);
  warnings.push("생성한 문서를 검토하고 git commit 후 ragit ingest --all 또는 증분 ingest를 실행하세요.");
  return { ...result, createdFiles: [...plannedFiles] };
};
