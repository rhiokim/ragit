import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { assertAllowedKeys, assertRepoRelativePathArray } from "./cliInput.js";
import { CliView } from "./cliContract.js";
import { loadArtifactRecord } from "./artifacts.js";
import { loadConfig } from "./config.js";
import { createDoc, reconcileDocs } from "./doc-authority.js";
import { appendLedgerEvent } from "./event-ledger.js";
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
import { ensureRagitStructure } from "./project.js";
import { runUnifiedRetrieval } from "./retrieval.js";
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
  corpusDir: string;
  decisionsDir: string;
  glossaryDir: string;
  plansDir: string;
  sessionDir: string;
  workingDir: string;
  currentPath: string;
  openLoopsPath: string;
}

const fileExists = async (target: string): Promise<boolean> => {
  try {
    await access(target, constants.F_OK);
    return true;
  } catch {
    return false;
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

const asStringArray = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter(Boolean);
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
  assertAllowedKeys(raw, ["id", "title", "summary", "rationale", "alternatives", "consequences", "relatedFiles"], "decisions[]");
  const title = asString(raw.title, "decisions[].title");
  const summary = asString(raw.summary, "decisions[].summary");
  return {
    id: asOptionalString(raw.id) ?? stableId(title, summary),
    title,
    summary,
    rationale: asOptionalString(raw.rationale),
    alternatives: asStringArray(raw.alternatives),
    consequences: asStringArray(raw.consequences),
    relatedFiles: assertRepoRelativePathArray(asStringArray(raw.relatedFiles), "decisions[].relatedFiles"),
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
  const status = asOptionalString(raw.status);
  const normalizedStatus =
    status === "blocked" || status === "in_progress" || status === "closed" ? status : "open";
  return {
    id: asOptionalString(raw.id) ?? stableId(title, nextAction),
    title,
    status: normalizedStatus,
    nextAction,
    blockingConditions: asStringArray(raw.blockingConditions),
    relatedFiles: assertRepoRelativePathArray(asStringArray(raw.relatedFiles), "openLoops[].relatedFiles"),
    sourceSessionId: asOptionalString(raw.sourceSessionId),
  };
};

const normalizePromotionCandidate = (value: unknown): PromotionCandidate => {
  if (!value || typeof value !== "object") {
    throw new Error("memory payload의 promotionCandidates 항목은 객체여야 합니다.");
  }
  const raw = value as Record<string, unknown>;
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
    ],
    "promotionCandidates[]",
  );
  const kind = asString(raw.kind, "promotionCandidates[].kind");
  const title = asString(raw.title, "promotionCandidates[].title");
  const summary = asString(raw.summary, "promotionCandidates[].summary");
  const base = {
    id: asOptionalString(raw.id),
    title,
    summary,
    tags: asStringArray(raw.tags),
  };
  if (kind === "decision") {
    return {
      ...base,
      kind,
      context: asOptionalString(raw.context),
      decision: asOptionalString(raw.decision),
      consequences: asStringArray(raw.consequences),
      alternatives: asStringArray(raw.alternatives),
    };
  }
  if (kind === "glossary") {
    return {
      ...base,
      kind,
      term: asOptionalString(raw.term),
      definition: asOptionalString(raw.definition),
      aliases: asStringArray(raw.aliases),
    };
  }
  if (kind === "plan") {
    return {
      ...base,
      kind,
      milestones: asStringArray(raw.milestones),
      workBreakdown: asStringArray(raw.workBreakdown),
    };
  }
  if (kind === "constraint" || kind === "feedback" || kind === "failure" || kind === "insight") {
    return {
      ...base,
      kind,
      details: asStringArray(raw.details),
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
    ["goal", "summary", "constraints", "decisions", "openLoops", "nextActions", "promotionCandidates", "episode", "artifactRefs", "sourceHeadSha", "createdAt"],
    "memory wrap",
  );
  const episodeRaw = raw.episode;
  return {
    goal: asString(raw.goal, "goal"),
    summary: asString(raw.summary, "summary"),
    constraints: asStringArray(raw.constraints),
    decisions: Array.isArray(raw.decisions) ? raw.decisions.map(normalizeDecision) : [],
    openLoops: Array.isArray(raw.openLoops) ? raw.openLoops.map(normalizeOpenLoop) : [],
    nextActions: asStringArray(raw.nextActions),
    promotionCandidates: Array.isArray(raw.promotionCandidates)
      ? raw.promotionCandidates.map(normalizePromotionCandidate)
      : [],
    episode:
      episodeRaw && typeof episodeRaw === "object" && !Array.isArray(episodeRaw)
        ? {
            id: asString((episodeRaw as Record<string, unknown>).id, "episode.id"),
            title: asOptionalString((episodeRaw as Record<string, unknown>).title),
          }
        : undefined,
    artifactRefs: asStringArray(raw.artifactRefs),
    sourceHeadSha: raw.sourceHeadSha === null ? null : asOptionalString(raw.sourceHeadSha),
    createdAt: asOptionalString(raw.createdAt),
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
  return {
    promotionCandidates: Array.isArray(raw.promotionCandidates)
      ? raw.promotionCandidates.map(normalizePromotionCandidate)
      : [],
    sourceSessionId: raw.sourceSessionId === null ? null : asOptionalString(raw.sourceSessionId),
    sourceHeadSha: raw.sourceHeadSha === null ? null : asOptionalString(raw.sourceHeadSha),
    artifactRefs: Array.isArray(raw.artifactRefs) ? raw.artifactRefs.map((entry) => asString(entry, "memory promote.artifactRefs[]")) : [],
  };
};

const resolveMemoryPaths = (cwd: string, config: RagitConfig): ResolvedMemoryPaths => {
  const corpusDir = path.resolve(cwd, config.memory.corpus_dir);
  const sessionDir = path.resolve(cwd, config.memory.session_dir);
  const workingDir = path.resolve(cwd, config.memory.working_dir);
  return {
    corpusDir,
    decisionsDir: path.join(corpusDir, "decisions"),
    glossaryDir: path.join(corpusDir, "glossary"),
    plansDir: path.join(corpusDir, "plans"),
    sessionDir,
    workingDir,
    currentPath: path.join(workingDir, "current.json"),
    openLoopsPath: path.join(workingDir, "open-loops.json"),
  };
};

const ensureMemoryLayout = async (
  paths: ResolvedMemoryPaths,
  options: { includeCorpus?: boolean } = {},
): Promise<void> => {
  await mkdir(paths.sessionDir, { recursive: true });
  await mkdir(paths.workingDir, { recursive: true });
  if (options.includeCorpus ?? true) {
    await mkdir(paths.decisionsDir, { recursive: true });
    await mkdir(paths.glossaryDir, { recursive: true });
    await mkdir(paths.plansDir, { recursive: true });
  }
};

const readJsonIfExists = async <T>(target: string): Promise<T | null> => {
  if (!(await fileExists(target))) return null;
  const content = await readFile(target, "utf8");
  return JSON.parse(content) as T;
};

const writeJson = async (target: string, payload: unknown): Promise<void> => {
  await writeFile(target, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
};

const safeHeadSha = async (cwd: string): Promise<string | null> => {
  try {
    return await getHeadSha(cwd);
  } catch {
    return null;
  }
};

const toSessionTimestamp = (isoString: string): string => isoString.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");

const createSessionId = (createdAt: string, goal: string): string => {
  const seed = createHash("sha1").update(goal).digest("hex").slice(0, 8);
  return `${toSessionTimestamp(createdAt)}-${seed}`;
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

const compactText = (text: string, max = 200): string => {
  const normalized = normalizeWhitespace(text);
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, max)}...`;
};

const fallbackDecisionTitle = (targetPath: string): string => {
  const base = path.basename(targetPath, path.extname(targetPath));
  return base
    .split(/[-_]/g)
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(" ");
};

const hitToDecision = (hit: RetrievalHit): MemoryDecision => ({
  id: hit.chunkId,
  title: fallbackDecisionTitle(hit.path),
  summary: compactText(hit.text),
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
    ...items.flatMap((item) => [`- ${item.title}`, `  ${compactText(item.summary, 240)}`]),
    "",
  ];
};

const renderRetrievedHits = (hits: RetrievalHit[], view: CliView): string[] => {
  if (hits.length === 0) return ["## Retrieved Hits", "- 없음", ""];
  return [
    "## Retrieved Hits",
    ...projectRetrievalHits(hits, view).flatMap((hit, index) => [
      `${index + 1}. [${hit.citation.id}] \`${hit.path}\` · ${hit.sectionTitle} · score=${hit.scoreFinal.toFixed(4)}`,
      `   - ${hit.text ?? hit.excerpt ?? ""}`,
    ]),
    "",
  ];
};

const projectDecision = (item: MemoryDecision, view: CliView): MemoryDecision => {
  if (view === "full") return item;
  return {
    ...item,
    summary: compactText(item.summary, view === "minimal" ? 120 : 240),
    rationale: view === "minimal" ? undefined : item.rationale,
    alternatives: view === "minimal" ? undefined : item.alternatives,
    consequences: view === "minimal" ? undefined : item.consequences,
  };
};

export const projectRecallPacket = (packet: RecallPacket, view: CliView): Omit<RecallPacket, "retrievedHits" | "relatedDecisions"> & {
  retrievedHits: ReturnType<typeof projectRetrievalHits>;
  relatedDecisions: MemoryDecision[];
} => ({
  ...packet,
  retrievedHits: projectRetrievalHits(packet.retrievedHits, view),
  relatedDecisions: packet.relatedDecisions.map((item) => projectDecision(item, view)),
});

export const formatRecallPacket = (packet: RecallPacket, view: CliView = "default"): { markdown: string; json: string } => {
  const projected = projectRecallPacket(packet, view);
  const markdown = [
    "# ragit memory recall",
    `- goal: ${projected.goal}`,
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
  await ensureMemoryLayout(paths, { includeCorpus: false });
  return readJsonIfExists<WorkingMemoryState>(paths.currentPath);
};

export const loadOpenLoopRegistry = async (cwd: string): Promise<OpenLoopRegistry | null> => {
  await ensureRagitStructure(cwd);
  const config = await loadConfig(cwd);
  const paths = resolveMemoryPaths(cwd, config);
  await ensureMemoryLayout(paths, { includeCorpus: false });
  return readJsonIfExists<OpenLoopRegistry>(paths.openLoopsPath);
};

const sessionFilesNewestFirst = async (directory: string): Promise<string[]> => {
  const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return files.filter((name) => name.endsWith(".json"))
    .sort((left, right) => right.localeCompare(left));
};

const selectWorkingState = async (
  cwd: string,
  paths: ResolvedMemoryPaths,
  goal: string,
  head: string | null,
  warnings: string[],
): Promise<WorkingMemoryState | null> => {
  const compatible = commitCompatibility(cwd, head);
  const matches = async (state: WorkingMemoryState | SessionWrapRecord) =>
    normalizeWhitespace(state.goal) === normalizeWhitespace(goal) && compatible(state.sourceHeadSha);
  const current = await readJsonIfExists<WorkingMemoryState>(paths.currentPath);
  if (current && await matches(current)) return current;
  if (current) {
    warnings.push("요청한 목표 또는 현재 커밋 계보와 일치하지 않는 working memory를 제외했습니다.");
  }

  // A different task can own current.json. Restore one complete wrap, so
  // cleared constraints and closed loops cannot reappear from another wrap.
  for (const name of await sessionFilesNewestFirst(paths.sessionDir)) {
    const record = await readJsonIfExists<SessionWrapRecord>(path.join(paths.sessionDir, name));
    if (record && await matches(record)) return toWorkingState(record);
  }
  return null;
};

export const loadLatestSessionWrap = async (cwd: string): Promise<SessionWrapRecord | null> => {
  await ensureRagitStructure(cwd);
  const config = await loadConfig(cwd);
  const paths = resolveMemoryPaths(cwd, config);
  await ensureMemoryLayout(paths, { includeCorpus: false });
  const files = (await readdir(paths.sessionDir))
    .filter((name) => name.endsWith(".json"))
    .sort((left, right) => right.localeCompare(left));
  const latest = files[0];
  if (!latest) return null;
  return readJsonIfExists<SessionWrapRecord>(path.join(paths.sessionDir, latest));
};

export const runMemoryWrap = async (cwd: string, payload: SessionWrapInput, dryRun = false): Promise<MemoryWrapResult> => {
  await ensureRagitStructure(cwd);
  const config = await loadConfig(cwd);
  assertKnowledgeWriteSecurity(config, "memory.wrap", dryRun);
  const paths = resolveMemoryPaths(cwd, config);
  await ensureMemoryLayout(paths, { includeCorpus: false });

  const createdAt = payload.createdAt ?? new Date().toISOString();
  const currentHeadSha = await safeHeadSha(cwd);
  const sourceHeadSha = payload.sourceHeadSha ?? currentHeadSha;
  const sessionId = createSessionId(createdAt, payload.goal);
  const sessionPath = path.join(paths.sessionDir, `${sessionId}.json`);

  const rawRecord: SessionWrapRecord = {
    sessionId,
    goal: payload.goal,
    summary: payload.summary,
    constraints: payload.constraints,
    decisions: payload.decisions,
    openLoops: payload.openLoops,
    nextActions: payload.nextActions,
    promotionCandidates: payload.promotionCandidates,
    episode: payload.episode,
    artifactRefs: payload.artifactRefs ?? [],
    sourceHeadSha,
    createdAt,
  };

  const admittedRecord = evaluateAdmissionStructuredValue(
    rawRecord,
    "memory.wrap",
    toRepoPath(cwd, sessionPath),
    "memory.wrap",
    config.security.admission_mode,
  );
  const sanitizedRecord = sanitizeStructuredValue(admittedRecord.value, "memory.wrap");
  const working = toWorkingState(sanitizedRecord.value);
  const sanitizedWorking = sanitizeStructuredValue(working, "memory.wrap");
  const registry: OpenLoopRegistry = {
    latestSessionId: sessionId,
    updatedAt: createdAt,
    items: sanitizedWorking.value.openLoops,
  };
  const sanitizedRegistry = sanitizeStructuredValue(registry, "memory.wrap");

  if (!dryRun) {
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
    await writeJson(sessionPath, sanitizedRecord.value);
    await writeJson(paths.currentPath, sanitizedWorking.value);
    await writeJson(paths.openLoopsPath, sanitizedRegistry.value);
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
      goalId: createGoalId(payload.goal),
      episodeId: payload.episode?.id ?? null,
      sessionId,
      sourceHeadSha,
      summary: `Wrapped session state for ${payload.goal}`,
      artifactIds: payload.artifactRefs ?? [],
      openLoops: sanitizedWorking.value.openLoops.map((item) => item.id),
      nextActions: payload.nextActions,
      provenance: {
        actor: "assistant",
        producer: "ragit",
        producerVersion: RAGIT_VERSION,
        operation: "memory.wrap",
        inputRefs: [],
        outputRefs: [toRepoPath(cwd, sessionPath), toRepoPath(cwd, paths.currentPath), toRepoPath(cwd, paths.openLoopsPath)],
        evidenceRefs: [],
        contentHash: stableId(sessionId, payload.goal, createdAt),
      },
    });
  }

  const warnings = currentHeadSha ? [] : ["HEAD commit이 없어 sourceHeadSha를 null로 저장했습니다."];
  return {
    sessionId,
    sessionPath: toRepoPath(cwd, sessionPath),
    currentPath: toRepoPath(cwd, paths.currentPath),
    openLoopsPath: toRepoPath(cwd, paths.openLoopsPath),
    sourceHeadSha,
    dryRun,
    admission: admittedRecord.admission,
    warnings,
  };
};

export const recallMemory = async (cwd: string, goal: string): Promise<{ packet: RecallPacket; markdown: string; json: string }> => {
  const sanitizedGoal = sanitizeKnowledgeText(goal, "memory.recall", "goal");
  await ensureRagitStructure(cwd);
  const config = await loadConfig(cwd);
  const paths = resolveMemoryPaths(cwd, config);
  await ensureMemoryLayout(paths, { includeCorpus: false });

  const search = await runUnifiedRetrieval(cwd, {
    query: sanitizedGoal.text,
    topK: config.memory.recall_top_k,
    includeSnapshot: true,
    scope: "durable",
    artifactOptions: {
      mode: "recall",
      goal,
    },
  });
  const retrievedHits = search.hits;
  const warnings = [...search.warnings];
  const working = await selectWorkingState(cwd, paths, sanitizedGoal.text, search.snapshot.resolvedSha, warnings);
  const canonicalRoot = (config.docs_authority.canonical_root || "docs").replaceAll("\\", "/").replace(/\/+$/, "");
  const canonicalDecisionPrefix = `${canonicalRoot}/adr/`;
  const legacyDecisionPrefix = `${config.memory.corpus_dir.replace(/\\/g, "/")}/decisions/`;
  const decisionHits = retrievedHits
    .filter((hit) => hit.path.startsWith(canonicalDecisionPrefix) || hit.path.startsWith(legacyDecisionPrefix))
    .map(hitToDecision);
  const recallArtifactDecisions = retrievedHits
    .filter((hit) => hit.originType === "artifact" && hit.artifactId)
    .map((hit) => ({
      id: hit.artifactId ?? hit.chunkId,
      title: hit.sectionTitle,
      summary: compactText(hit.text),
    }));

  const openLoops = working?.openLoops ?? [];
  const relatedDecisions = uniqueBy([...(working?.decisions ?? []), ...decisionHits, ...recallArtifactDecisions], (item) => item.id);
  const packet: RecallPacket = {
    goal: sanitizedGoal.text,
    constraints: uniqueBy(working?.constraints ?? [], (item) => item),
    openLoops,
    relatedDecisions,
    retrievedHits,
    nextActions: uniqueBy(working?.nextActions ?? [], (item) => item),
    latestSessionId: working?.latestSessionId ?? null,
    sourceHeadSha: working?.sourceHeadSha ?? null,
    snapshotSha: search.snapshotSha,
    snapshot: search.snapshot,
    createdAt: new Date().toISOString(),
    warnings,
  };
  const sanitizedPacket = sanitizeStructuredValue(packet, "memory.recall");
  const finalPacket = {
    ...sanitizedPacket.value,
    redactionSummary: mergeRedactionSummaries(sanitizedGoal.summary, search.redactionSummary, sanitizedPacket.summary),
  };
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
source_session: "${quoteFrontmatter(sourceSessionId ?? "")}"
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

const renderPbdDoc = (candidate: Extract<PromotionCandidate, { kind: "constraint" | "feedback" | "failure" | "insight" }>, promotedAt: string, sourceSessionId?: string | null): string => {
  const notes = candidate.details && candidate.details.length > 0 ? candidate.details.map((item) => `- ${item}`).join("\n") : `- ${candidate.summary}`;
  return `---
type: pbd
source_session: "${quoteFrontmatter(sourceSessionId ?? "")}"
promoted_at: "${promotedAt}"
---
# PBD: ${candidate.title}

## Implementation Scope
${candidate.summary}

## Phase Topology
## [B1] ${candidate.kind}
- ${candidate.title}

## Binding Map
${notes}

## Interaction Paths
- Promoted from session artifact

## Failure and Drift Points
- Review source session before changing this guidance.

## Observability Notes
- source_session: ${sourceSessionId ?? "none"}
`;
};

const renderPromotionDocument = (candidate: PromotionCandidate, promotedAt: string, sourceSessionId?: string | null): string => {
  if (candidate.kind === "decision") return renderDecisionDoc(candidate, promotedAt, sourceSessionId);
  if (candidate.kind === "glossary") return renderGlossaryDoc(candidate, promotedAt, sourceSessionId);
  if (candidate.kind === "plan") return renderPlanDoc(candidate, promotedAt, sourceSessionId);
  if (candidate.kind === "constraint" || candidate.kind === "feedback" || candidate.kind === "failure" || candidate.kind === "insight") {
    return renderPbdDoc(candidate, promotedAt, sourceSessionId);
  }
  throw new Error(`지원하지 않는 promotion candidate kind 입니다: ${String((candidate as { kind?: unknown }).kind)}`);
};

const promotionCandidateFromArtifact = (artifact: Awaited<ReturnType<typeof loadArtifactRecord>>): PromotionCandidate | null => {
  if (!artifact || artifact.artifactScope !== "session" || artifact.status !== "reviewed") return null;
  if (artifact.kind === "feedback" || artifact.kind === "constraint" || artifact.kind === "failure" || artifact.kind === "insight") {
    return {
      kind: artifact.kind,
      title: artifact.title,
      summary: artifact.summary,
      details: artifact.evidenceRefs.map((entry) => entry.excerpt),
    };
  }
  return null;
};

export const promoteMemory = async (cwd: string, input: PromotionBatchInput, dryRun = false): Promise<MemoryPromoteResult> => {
  await ensureRagitStructure(cwd);
  const config = await loadConfig(cwd);
  assertKnowledgeWriteSecurity(config, "memory.promote", dryRun);
  const paths = resolveMemoryPaths(cwd, config);
  await ensureMemoryLayout(paths, { includeCorpus: false });

  const promotedAt = new Date().toISOString();
  const plannedFiles: string[] = [];
  const createdFiles: string[] = [];
  const admission = createAdmissionSummary(config.security.admission_mode);
  const candidates: PromotionCandidate[] = [...input.promotionCandidates];
  for (const artifactRef of input.artifactRefs ?? []) {
    const artifact = await loadArtifactRecord(cwd, artifactRef);
    const candidate = promotionCandidateFromArtifact(artifact);
    if (candidate) {
      candidates.push(candidate);
    }
  }
  for (const candidate of candidates) {
    const targetDoc = renderPromotionDocument(candidate, promotedAt, input.sourceSessionId);
    const admittedDoc = evaluateAdmissionStructuredValue(
      { content: targetDoc },
      "memory.promote",
      `memory.promote:${candidate.title}`,
      "memory.promote",
      config.security.admission_mode,
    );
    const sanitizedDoc = sanitizeStructuredValue(admittedDoc.value, "memory.promote");
    const mergedAdmission = mergeAdmissionSummaries(admission, admittedDoc.admission);
    admission.allowed = mergedAdmission.allowed;
    admission.quarantined = mergedAdmission.quarantined;
    admission.blocked = mergedAdmission.blocked;
    admission.items = mergedAdmission.items;
    if (config.security.admission_mode === "enforce" && admittedDoc.admission.blocked > 0) {
      throw new Error(`admission control이 memory promote 문서를 차단했습니다: ${candidate.title}`);
    }
    const docType =
      candidate.kind === "decision"
        ? "adr"
        : candidate.kind === "glossary"
          ? "glossary"
          : candidate.kind === "plan"
            ? "plan"
            : "pbd";
    const created = await createDoc(
      cwd,
      {
        docType,
        title: candidate.title,
        content: sanitizedDoc.value.content,
      },
      dryRun,
    );
    plannedFiles.push(created.path);
    if (!dryRun) {
      createdFiles.push(created.path);
      await persistQuarantineSummary(cwd, config, {
        surface: "memory.promote",
        sourceRef: created.path,
        summary: sanitizedDoc.summary,
        previewBySource: sanitizedDoc.previewBySource,
        operation: "memory.promote",
        recordedAt: promotedAt,
      });
    }
  }

  const currentHeadSha = await safeHeadSha(cwd);
  const sourceHeadSha = input.sourceHeadSha ?? currentHeadSha;
  const warnings: string[] = [];

  if (plannedFiles.length === 0) {
    warnings.push("promotionCandidates가 비어 있어 생성된 문서가 없습니다.");
  }
  const ingested = false;
  if (!dryRun && createdFiles.length > 0) {
    warnings.push(
      "생성된 promotion 문서를 commit한 뒤 첫 snapshot은 ragit ingest --all, 이후에는 지원되는 증분 ingest 명령을 실행하세요.",
    );
  }

  if (!dryRun) {
    await appendAdmissionRecord(cwd, admission, promotedAt);
    await appendMemoryAdmissionEvent(
      cwd,
      "memory promote",
      admission,
      promotedAt,
      sourceHeadSha,
      input.sourceSessionId ?? null,
      plannedFiles,
      "memory.promote",
    );
  }
  if (!dryRun && (plannedFiles.length > 0 || createdFiles.length > 0)) {
    await reconcileDocs(cwd, { dryRun: false, config, ensureStructure: false });
  }

  if (!dryRun && createdFiles.length > 0) {
    await appendLedgerEvent(cwd, {
      eventType: "memory.promote",
      recordedAt: promotedAt,
      goalId: null,
      episodeId: null,
      sessionId: input.sourceSessionId ?? null,
      sourceHeadSha,
      summary: `Promoted ${createdFiles.length} memory document${createdFiles.length === 1 ? "" : "s"}`,
      artifactIds: input.artifactRefs ?? [],
      relatedPaths: createdFiles,
      provenance: {
        actor: "assistant",
        producer: "ragit",
        producerVersion: RAGIT_VERSION,
        operation: "memory.promote",
        inputRefs: input.artifactRefs ?? [],
        outputRefs: createdFiles,
        evidenceRefs: [],
        contentHash: stableId(sourceHeadSha ?? "none", promotedAt, ...createdFiles, ...(input.artifactRefs ?? [])),
      },
    });
  }

  return {
    createdFiles,
    plannedFiles,
    sourceHeadSha,
    ingested,
    dryRun,
    admission,
    warnings,
  };
};
