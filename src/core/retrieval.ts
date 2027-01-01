import { constants } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadRecallArtifacts, pathForArtifact } from "./artifacts.js";
import type { ReviewIndex } from "./event-ledger.js";
import { requiredDecisions, resolveSnapshotDecisions } from "./handoff-decisions.js";
import type { LinkSummary, WorkingMemoryState } from "./memoryTypes.js";
import { loadConfig, loadConfigOrDefault } from "./config.js";
import { isRagitOperationalError, RagitOperationalError, type RagitErrorCode } from "./errors.js";
import {
  bootstrapCanonicalStoreAtPath,
  closeCanonicalStore,
  ensureZvecRuntime,
  openCanonicalStoreWithContract,
  type CanonicalStore,
} from "./store.js";
import {
  resolveRepositoryContext,
  selectSnapshot,
  snapshotMetadataForUnavailable,
  type SnapshotMetadata,
  type SnapshotSelection,
} from "./snapshot.js";
import {
  ArtifactAuthority,
  ArtifactRecord,
  ArtifactManifestEntry,
  ChunkRecord,
  RedactionSummary,
  RetrievalHit,
  RetrievalScope,
  SnapshotManifest,
  type EmbeddingProfile,
} from "./types.js";
import {
  cosineSimilarity,
  embedText,
  embedTexts,
  EmbeddingCacheMissError,
  resolveEmbeddingProfile,
  toEmbeddingContract,
  type EmbeddingCacheMode,
  type EmbeddingExecutionOptions,
  type EmbeddingProviderOnCacheMiss,
} from "./embedding.js";
import { commitCompatibility } from "./git.js";
import { toRepoPath } from "./identity.js";
import { resolveRagitPaths } from "./project.js";
import {
  canUseRemoteEmbedding,
  classifyEmbeddingEgress,
  mergeRedactionSummaries,
  sanitizeKnowledgeText,
  sanitizeStructuredValue,
} from "./security.js";
import {
  buildRetrievalCitation,
  buildRetrievalScoreBreakdown,
  calculateHybridScore,
  compareRetrievalHits,
} from "./retrieval-explanation.js";

export { calculateHybridScore };

const normalizeText = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

const tokenize = (text: string): string[] => normalizeText(text).split(" ").filter(Boolean);

const keywordScore = (query: string, target: string): number => {
  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) return 0;
  const targetTokens = tokenize(target);
  if (targetTokens.length === 0) return 0;
  const targetSet = new Set(targetTokens);
  let matched = 0;
  for (const token of queryTokens) {
    if (targetSet.has(token)) matched += 1;
  }
  return matched / queryTokens.length;
};

export interface QueryOptions {
  topK?: number;
  at?: string;
  scope?: RetrievalScope;
  executionPolicy?: RetrievalExecutionPolicy;
}

export interface QueryResult {
  snapshotSha: string;
  snapshot: SnapshotMetadata;
  hits: RetrievalHit[];
  warnings: string[];
  redactionSummary: RedactionSummary;
}

export interface UnifiedArtifactRetrievalOptions {
  reviews?: ReviewIndex;
  loadWorkingState?: (head: string | null, warnings: string[]) => Promise<WorkingMemoryState | null>;
  mode: "recall";
  goal?: string;
  sessionId?: string;
}

export interface UnifiedRetrievalRequest {
  query: string;
  topK?: number;
  at?: string;
  scope?: RetrievalScope;
  includeSnapshot?: boolean;
  artifactOptions?: UnifiedArtifactRetrievalOptions;
  executionPolicy?: RetrievalExecutionPolicy;
}

export interface RetrievalExecutionPolicy {
  embeddingCacheMode?: EmbeddingCacheMode;
  remoteProviderOnCacheMiss?: EmbeddingProviderOnCacheMiss;
}

export const READ_ONLY_RETRIEVAL_POLICY: Readonly<RetrievalExecutionPolicy> = {
  embeddingCacheMode: "readonly",
  remoteProviderOnCacheMiss: "deny",
};

export interface UnifiedRetrievalResult {
  recall?: {
    links?: LinkSummary;
    scope: "session" | "goal";
    working: WorkingMemoryState | null;
    decisions: Awaited<ReturnType<typeof resolveSnapshotDecisions>>;
    required?: Awaited<ReturnType<typeof requiredDecisions>>;
  };
  snapshotSha: string | null;
  snapshot: SnapshotMetadata;
  hits: RetrievalHit[];
  warnings: string[];
  redactionSummary: RedactionSummary;
}

interface ArtifactSemanticContext {
  queryEmbedding: number[];
  embeddingProfile: ReturnType<typeof resolveEmbeddingProfile>;
  embeddingOptions: EmbeddingExecutionOptions;
  config: Awaited<ReturnType<typeof loadConfig>>;
}

const embeddingOptionsForRetrieval = (
  cwd: string,
  profile: EmbeddingProfile,
  policy?: RetrievalExecutionPolicy,
): EmbeddingExecutionOptions => ({
  cwd,
  cacheMode: policy?.embeddingCacheMode,
  providerOnCacheMiss:
    policy?.remoteProviderOnCacheMiss === "deny" && classifyEmbeddingEgress(profile) === "remote"
      ? "deny"
      : "allow",
});

const openStoreForRetrieval = async (
  cwd: string,
  profile: EmbeddingProfile,
  policy?: RetrievalExecutionPolicy,
): Promise<{ store: CanonicalStore; isolatedRoot: string | null }> => {
  const contract = toEmbeddingContract(profile);
  if (policy?.embeddingCacheMode !== "readonly") {
    return {
      store: await openCanonicalStoreWithContract(cwd, contract, true),
      isolatedRoot: null,
    };
  }

  // zvec 0.2.1 can rotate RocksDB metadata even when opened read-only, so query a
  // copy-on-write clone to keep every repository-owned byte unchanged.
  const isolatedRoot = await mkdtemp(path.join(os.tmpdir(), "ragit-readonly-store-"));
  const isolatedStoreDir = path.join(isolatedRoot, "store");
  try {
    await cp(resolveRagitPaths(cwd).storeDir, isolatedStoreDir, {
      recursive: true,
      mode: constants.COPYFILE_FICLONE,
    });
    return {
      store: await bootstrapCanonicalStoreAtPath(cwd, contract, true, isolatedStoreDir),
      isolatedRoot,
    };
  } catch (error) {
    await rm(isolatedRoot, { recursive: true, force: true });
    throw error;
  }
};

const DEGRADABLE_RECALL_CODES = new Set<RagitErrorCode>([
  "SNAPSHOT_NOT_INDEXED",
  "SNAPSHOT_MANIFEST_INVALID",
  "SNAPSHOT_SCHEMA_UNSUPPORTED",
  "SNAPSHOT_STORE_UNAVAILABLE",
  "REPOSITORY_STATE_CHANGED",
]);

type ArtifactCandidate = {
  artifact: ArtifactRecord;
  text: string;
  sectionTitle: string;
  path: string;
  scopeValue: "session" | "harness" | "evidence";
};

const escapeFilterLiteral = (value: string): string => value.replaceAll("'", "''");

const buildSnapshotChunkFilter = (ids: string[]): string =>
  `id IN (${ids.map((entry) => `'${escapeFilterLiteral(entry)}'`).join(",")})`;

const hydrateChunk = (raw: { id: string; fields: Record<string, unknown> }): ChunkRecord => ({
  id: raw.id,
  documentId: String(raw.fields.documentId),
  documentVersionId: String(raw.fields.documentVersionId),
  sectionId: String(raw.fields.sectionId),
  sectionTitle: String(raw.fields.sectionTitle),
  path: String(raw.fields.path),
  docType: String(raw.fields.docType) as ChunkRecord["docType"],
  commitSha: String(raw.fields.commitSha),
  text: String(raw.fields.text),
  tokenCount: Number(raw.fields.tokenCount),
  embedding: [],
  authority: (raw.fields.authority || null) as ChunkRecord["authority"],
  confidence: typeof raw.fields.confidence === "number" && raw.fields.confidence >= 0 ? raw.fields.confidence : null,
});

const buildSnapshotHit = (
  chunk: Omit<ChunkRecord, "embedding">,
  similarity: number | null,
  query: string,
  alpha: number,
  hitScope: RetrievalScope,
  artifactEntry: ArtifactManifestEntry | undefined,
  indexedAt: string,
): RetrievalHit => {
  const scoreVector = similarity ?? 0;
  const scoreKeyword = keywordScore(query, chunk.text);
  const authority = authorityWeightForScope(hitScope, chunk.authority);
  const recency = recencyWeight(artifactEntry?.updatedAt, Date.parse(indexedAt));
  const scoreBreakdown = buildRetrievalScoreBreakdown({
    mode: similarity === null ? "keyword" : "hybrid",
    scoreVector,
    scoreKeyword,
    alpha,
    authority,
    recency,
  });
  const sourceType = artifactEntry
    ? hitScope === "evidence" ? "evidence" : "artifact"
    : "document";
  const citation = buildRetrievalCitation({
    sourceType,
    sourceId: chunk.id,
    sourceVersion: chunk.documentVersionId,
    sourceSha: chunk.commitSha,
  });
  return {
    chunkId: chunk.id,
    docType: artifactEntry ? undefined : chunk.docType,
    path: chunk.path,
    sectionTitle: chunk.sectionTitle,
    scoreVector,
    scoreKeyword,
    scoreFinal: scoreBreakdown.final,
    scoreBreakdown,
    citation,
    text: chunk.text,
    scope: hitScope,
    originType: artifactEntry ? "artifact" : "document",
    artifactId: artifactEntry?.artifactId ?? null,
    artifactKind: artifactEntry?.kind ?? null,
    artifactStatus: artifactEntry?.status,
    authority: chunk.authority ?? (hitScope === "durable" ? "promoted_durable" : null),
    confidence: chunk.confidence ?? null,
  };
};

const resolveChunkIdsForScope = (snapshot: SnapshotManifest, scope: RetrievalScope): { ids: string[]; scopeById: Map<string, RetrievalScope> } => {
  const scopes = snapshot.chunkScopes ?? {
    durable: snapshot.chunks.map((entry) => entry.id),
    session: [],
    harness: [],
    evidence: [],
  };
  const scopeById = new Map<string, RetrievalScope>();
  const collect = (items: string[], label: RetrievalScope): void => {
    for (const item of items) {
      if (!scopeById.has(item)) scopeById.set(item, label);
    }
  };
  if (scope === "all") {
    collect(scopes.durable, "durable");
    collect(scopes.session, "session");
    collect(scopes.harness, "harness");
    collect(scopes.evidence, "evidence");
  } else {
    const target =
      scope === "durable"
        ? scopes.durable
        : scope === "session"
          ? scopes.session
          : scope === "harness"
            ? scopes.harness
            : scopes.evidence;
    collect(target, scope);
  }
  return {
    ids: Array.from(scopeById.keys()),
    scopeById,
  };
};

const authorityWeightForScope = (scope: RetrievalScope, authority?: ArtifactAuthority | null): number => {
  if (authority === "promoted_durable" || scope === "durable") return 1;
  if (authority === "reviewed_harness" || scope === "harness") return 0.9;
  if (scope === "session") return 0.8;
  if (scope === "evidence") return 0.4;
  return 0.6;
};

const authorityWeightForArtifact = (
  artifact: ArtifactRecord,
  scopeValue: "session" | "harness" | "evidence",
): number => {
  if (artifact.tier === "durable" || artifact.status === "promoted") return 1;
  return authorityWeightForScope(scopeValue, artifact.authority);
};

const recencyWeight = (updatedAt?: string | null, asOf = Date.now()): number => {
  if (!updatedAt) return 1;
  const ageDays = Math.max(0, (asOf - new Date(updatedAt).getTime()) / (1000 * 60 * 60 * 24));
  return Math.max(0.2, 1 - Math.min(ageDays / 30, 0.8));
};

const buildRecallArtifactCandidates = async (
  cwd: string,
  goal: string,
  head: string | null,
  session?: Parameters<typeof loadRecallArtifacts>[3],
) => {
  const { artifacts, links } = await loadRecallArtifacts(cwd, goal, head, session);
  const candidates: ArtifactCandidate[] = artifacts.map((artifact) => ({
    artifact,
    text: artifact.text,
    sectionTitle: artifact.title,
    path: pathForArtifact(cwd, artifact),
    scopeValue: artifact.searchPolicy === "evidence" ? "evidence" : artifact.artifactScope,
  }));
  return { candidates, links };
};

const sourceShaForArtifact = (artifact: ArtifactRecord): string | null =>
  artifact.boundHeadSha ?? artifact.sourceHeadSha ?? artifact.captureHeadSha;

const buildArtifactHits = async (
  cwd: string,
  query: string,
  alpha: number,
  candidates: ArtifactCandidate[],
  semanticContext: ArtifactSemanticContext | null,
): Promise<RetrievalHit[]> => {
  if (candidates.length === 0) return [];
  const payloadClass = candidates.some((candidate) => candidate.scopeValue === "evidence") ? "evidence" : "artifact";
  const canEmbedCandidates =
    semanticContext !== null &&
    canUseRemoteEmbedding(semanticContext.config, semanticContext.embeddingProfile, payloadClass);
  const candidateEmbeddings = canEmbedCandidates
    ? await embedTexts(
        candidates.map((candidate) => candidate.text),
        semanticContext.embeddingProfile,
        semanticContext.embeddingOptions,
      )
    : [];
  return candidates.map((candidate, index) => {
    const semantic = canEmbedCandidates
      ? cosineSimilarity(semanticContext.queryEmbedding, candidateEmbeddings[index] ?? [])
      : 0;
    const keyword = keywordScore(query, candidate.text);
    const scoreBreakdown = buildRetrievalScoreBreakdown({
      mode: canEmbedCandidates ? "hybrid" : "keyword",
      scoreVector: semantic,
      scoreKeyword: keyword,
      alpha,
      authority: authorityWeightForArtifact(candidate.artifact, candidate.scopeValue),
      recency: recencyWeight(candidate.artifact.updatedAt),
    });
    const citation = buildRetrievalCitation({
      sourceType: "artifact",
      sourceId: candidate.artifact.artifactId,
      sourceVersion: candidate.artifact.provenance.contentHash,
      sourceSha: sourceShaForArtifact(candidate.artifact),
    });
    return {
      chunkId:
        candidate.scopeValue === "evidence"
          ? `${candidate.artifact.artifactId}:${escapeFilterLiteral(candidate.path)}`
          : candidate.artifact.artifactId,
      path: toRepoPath(cwd, candidate.path.replace(/#.*$/, "")),
      sectionTitle: candidate.sectionTitle,
      scoreVector: semantic,
      scoreKeyword: keyword,
      scoreFinal: scoreBreakdown.final,
      scoreBreakdown,
      citation,
      text: candidate.text,
      scope: candidate.scopeValue,
      originType: "artifact" as const,
      artifactId: candidate.artifact.artifactId,
      artifactKind: candidate.artifact.kind,
      artifactStatus: candidate.artifact.status,
      authority: candidate.artifact.authority,
      confidence: candidate.artifact.confidence,
    };
  });
};

const rankSnapshotBatch = (
  store: CanonicalStore,
  batch: string[],
  references: ReadonlyMap<string, SnapshotManifest["chunks"][number]>,
  queryEmbedding: number[],
  limit: number,
) => {
  const ids = new Set(batch);
  const matches = (row: { id: string; fields: Record<string, unknown> }) =>
    ids.has(row.id) && references.get(row.id)?.documentVersionId === row.fields.documentVersionId;

  let fetchIds = batch;
  if (batch.length > limit) {
    // Some zvec segments can return rows outside a filter. Reject incomplete
    // shortlists and resolve ties at the cutoff by scoring the bounded batch.
    const rows = store.chunks.querySync({
      fieldName: "embedding",
      vector: queryEmbedding,
      topk: limit + 1,
      filter: buildSnapshotChunkFilter(batch),
      outputFields: ["documentVersionId"],
    });
    if (rows.length > limit && rows.every(matches) && rows[limit - 1].score !== rows[limit].score) {
      const selected = new Set(rows.slice(0, limit).map((row) => row.id));
      if (selected.size === limit) fetchIds = [...selected];
    }
  }

  // Rank stored vectors consistently on both the normal and fallback paths.
  return Object.values(store.chunks.fetchSync(fetchIds))
    .filter(matches)
    .map((row) => ({
      chunk: hydrateChunk(row),
      similarity: cosineSimilarity(queryEmbedding, Array.from(row.vectors.embedding as ArrayLike<number>)),
    }))
    .sort((a, b) => b.similarity - a.similarity || a.chunk.id.localeCompare(b.chunk.id))
    .slice(0, limit);
};

const buildSnapshotHits = async (
  cwd: string,
  store: CanonicalStore,
  snapshot: SnapshotManifest,
  query: string,
  queryEmbedding: number[],
  alpha: number,
  topK: number,
  scope: RetrievalScope,
  excluded?: ReadonlySet<string>,
): Promise<RetrievalHit[]> => {
  const { ids: manifestChunkIds, scopeById } = resolveChunkIdsForScope(snapshot, scope);
  const compatible = commitCompatibility(cwd, snapshot.commitSha);
  const candidates = new Map<string, RetrievalHit>();
  const artifactEntryByChunkId = new Map<string, ArtifactManifestEntry>();
  if (scope !== "durable") {
    for (const entry of snapshot.artifactEntries ?? []) {
      if (entry.bindingStatus !== "bound" || (entry.sourceHeadSha && !(await compatible(entry.sourceHeadSha)))) continue;
      for (const id of entry.chunkIds) artifactEntryByChunkId.set(id, entry);
      for (const chunk of entry.keywordChunks ?? []) {
        const target = chunk.sectionId === "artifact" ? entry.artifactScope : "evidence";
        if ((scope !== "all" && target !== scope) || !(await compatible(chunk.commitSha))) continue;
        candidates.set(chunk.id, buildSnapshotHit(chunk, null, query, alpha, target, entry, snapshot.createdAt));
      }
    }
  }
  // Filter before top-K. Other versions of a path (or other scopes in one
  // version) must never take a slot from a chunk in this snapshot.
  const references = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk]));
  const documentVersions = new Set(snapshot.docs.filter((doc) => !excluded?.has(doc.path)).map((doc) => doc.versionId));
  const scopedIds = manifestChunkIds.filter((id) => {
    const reference = references.get(id);
    if (!reference) return false;
    return scopeById.get(id) === "durable"
      ? documentVersions.has(reference.documentVersionId)
      : artifactEntryByChunkId.has(id);
  });

  const batchSize = 200;
  const candidateLimit = Math.max(topK * 20, 100);

  for (let cursor = 0; cursor < scopedIds.length; cursor += batchSize) {
    const batch = scopedIds.slice(cursor, cursor + batchSize);
    for (const { chunk, similarity } of rankSnapshotBatch(store, batch, references, queryEmbedding, candidateLimit)) {
      const entry = artifactEntryByChunkId.get(chunk.id);
      if (entry && !(await compatible(chunk.commitSha))) continue;
      const hit = buildSnapshotHit(chunk, similarity, query, alpha, scopeById.get(chunk.id)!, entry, snapshot.createdAt);
      const existing = candidates.get(hit.chunkId);
      if (existing && existing.scoreFinal >= hit.scoreFinal) continue;
      candidates.set(hit.chunkId, hit);
    }
  }

  return Array.from(candidates.values());
};

const retrievalIdentity = (hit: RetrievalHit): string =>
  hit.originType === "artifact" && hit.scope !== "evidence" && hit.artifactId ? hit.artifactId : hit.chunkId;

const finalizeHits = (hits: RetrievalHit[], topK: number): RetrievalHit[] => {
  const deduped = new Map<string, RetrievalHit>();
  for (const hit of hits) {
    const key = retrievalIdentity(hit);
    const existing = deduped.get(key);
    if (!existing || compareRetrievalHits(hit, existing) < 0) {
      deduped.set(key, hit);
    }
  }
  return Array.from(deduped.values())
    .sort(compareRetrievalHits)
    .slice(0, topK);
};

const unavailableSnapshotMetadata = (at?: string): SnapshotMetadata => ({
  requestedRef: at ?? "HEAD",
  resolvedSha: null,
  selection: at === undefined ? "head-exact" : "explicit-exact",
  status: "unavailable",
  branch: null,
  detached: false,
  worktreeDirty: false,
});

const snapshotStoreUnavailable = (
  selection: SnapshotSelection,
  error: unknown,
): RagitOperationalError =>
  new RagitOperationalError(
    "SNAPSHOT_STORE_UNAVAILABLE",
    `snapshot의 canonical store를 열 수 없습니다: ${selection.snapshotSha}`,
    {
      details: {
        resolvedSha: selection.snapshotSha,
        reason: error instanceof Error ? error.message : String(error),
      },
      recovery: { command: "ragit ingest --all" },
      cause: error,
    },
  );

const isDegradableRecallError = (
  error: unknown,
  recallMode: boolean,
): error is RagitOperationalError =>
  recallMode &&
  isRagitOperationalError(error) &&
  DEGRADABLE_RECALL_CODES.has(error.code);

const recallDegradationWarning = (error: RagitOperationalError): string =>
  `[${error.code}] snapshot을 사용할 수 없어 working memory와 artifact-derived content만 사용했습니다: ${error.message}`;

export const runUnifiedRetrieval = async (cwd: string, request: UnifiedRetrievalRequest): Promise<UnifiedRetrievalResult> => {
  const warnings: string[] = [];
  const recallMode = request.artifactOptions?.mode === "recall";
  let retrievalRoot = cwd;
  let selection: SnapshotSelection | null = null;
  let store: CanonicalStore | null = null;
  let isolatedStoreRoot: string | null = null;
  let snapshotSha: string | null = null;
  let snapshot = unavailableSnapshotMetadata(request.at);
  let degradedError: RagitOperationalError | null = null;

  if (request.includeSnapshot !== false) {
    try {
      selection = await selectSnapshot(cwd, request.at);
      retrievalRoot = selection.context.gitRoot;
      snapshot = selection.snapshot;
      warnings.push(...selection.warnings);
    } catch (error) {
      if (!isDegradableRecallError(error, recallMode)) throw error;
      degradedError = error;
      const context = await resolveRepositoryContext(cwd);
      retrievalRoot = context.gitRoot;
      snapshot = snapshotMetadataForUnavailable(context, request.at);
      warnings.push(recallDegradationWarning(error));
    }
  }

  const config = await (recallMode ? loadConfigOrDefault(retrievalRoot) : loadConfig(retrievalRoot));
  let recall: UnifiedRetrievalResult["recall"];
  if (request.artifactOptions?.loadWorkingState) {
    const working = await request.artifactOptions.loadWorkingState(snapshot.resolvedSha, warnings);
    const decisions = await resolveSnapshotDecisions(retrievalRoot, config, selection?.manifest, working?.decisions ?? [], Date.now());
    warnings.push(...decisions.warnings);
    // Explicit selection is always isolated. Automatic selection follows the
    // linked session when present and otherwise retains goal-level observations.
    const linked = request.artifactOptions.sessionId !== undefined || Boolean(working?.artifactRefs.length);
    recall = { working, decisions, scope: linked ? "session" : "goal" };
  }
  let embeddingProfile: ReturnType<typeof resolveEmbeddingProfile> | null = null;

  if (degradedError === null) {
    embeddingProfile = resolveEmbeddingProfile(config);
    if (!canUseRemoteEmbedding(config, embeddingProfile, "query")) {
      throw new Error("현재 embedding provider는 remote egress가 필요하지만 security.remote_embedding_policy=local-only 입니다.");
    }
  }

  if (selection !== null && embeddingProfile !== null) {
    ensureZvecRuntime();
    try {
      const opened = await openStoreForRetrieval(retrievalRoot, embeddingProfile, request.executionPolicy);
      store = opened.store;
      isolatedStoreRoot = opened.isolatedRoot;
      snapshotSha = selection.snapshotSha;
    } catch (error) {
      const mapped = snapshotStoreUnavailable(selection, error);
      if (!isDegradableRecallError(mapped, recallMode)) throw mapped;
      degradedError = mapped;
      snapshotSha = null;
      snapshot = { ...selection.snapshot, status: "unavailable" };
      warnings.push(recallDegradationWarning(mapped));
    }
  }

  try {
    const topK = request.topK ?? config.retrieval.top_k;
    const sanitizedQuery = sanitizeKnowledgeText(request.query, "retrieval.query", "query");
    let semanticContext: ArtifactSemanticContext | null = null;
    if (degradedError === null && embeddingProfile !== null) {
      const embeddingOptions = embeddingOptionsForRetrieval(
        retrievalRoot,
        embeddingProfile,
        request.executionPolicy,
      );
      try {
        semanticContext = {
          queryEmbedding: await embedText(sanitizedQuery.text, embeddingProfile, embeddingOptions),
          embeddingProfile,
          embeddingOptions,
          config,
        };
      } catch (error) {
        if (!recallMode || !(error instanceof EmbeddingCacheMissError)) throw error;
        snapshotSha = null;
        snapshot = { ...snapshot, status: "unavailable" };
        warnings.push("[EMBEDDING_CACHE_MISS] 검색 임베딩 cache가 없어 작업 기억과 로컬 근거만 복원했습니다.");
      }
    }
    const hits: RetrievalHit[] = [];

    if (selection !== null && store !== null && semanticContext !== null) {
      hits.push(
        ...(await buildSnapshotHits(
          retrievalRoot,
          store,
          selection.manifest,
          sanitizedQuery.text,
          semanticContext.queryEmbedding,
          config.retrieval.alpha,
          topK,
          request.scope ?? "durable",
          recall?.decisions.excluded,
        )),
      );
    }

    if (hits.some((hit) => hit.scoreBreakdown?.mode === "keyword")) {
      warnings.push("스냅샷의 artifact/evidence 임베딩 정책에 따라 키워드로만 검색한 기록이 있습니다.");
    }

    if (request.artifactOptions?.mode === "recall") {
      const sessionId = request.artifactOptions.sessionId ??
        (recall?.scope === "session" ? recall.working?.latestSessionId ?? undefined : undefined);
      const { candidates, links } = await buildRecallArtifactCandidates(
        retrievalRoot,
        request.artifactOptions.goal ?? sanitizedQuery.text,
        snapshot.resolvedSha,
        sessionId === undefined ? undefined : {
          reviews: request.artifactOptions.reviews, artifactRefs: recall?.working?.artifactRefs ?? [], artifactLinks: recall?.working?.artifactLinks,
        },
      );
      if (recall) recall.links = links;
      const allowsArtifactEmbedding = semanticContext !== null &&
        canUseRemoteEmbedding(config, semanticContext.embeddingProfile, "artifact");
      if (semanticContext !== null && !allowsArtifactEmbedding && candidates.length > 0) {
        warnings.push("security policy 때문에 artifact/evidence semantic embedding을 건너뛰고 keyword fallback으로 검색했습니다.");
      }
      const artifactHits = await buildArtifactHits(
        retrievalRoot, sanitizedQuery.text, config.retrieval.alpha, candidates, semanticContext,
      ).catch((error: unknown) => {
        if (!(error instanceof EmbeddingCacheMissError)) throw error;
        warnings.push("[EMBEDDING_CACHE_MISS] 기록 임베딩 cache가 없어 키워드로 로컬 근거를 조회했습니다.");
        return buildArtifactHits(retrievalRoot, sanitizedQuery.text, config.retrieval.alpha, candidates, null);
      });
      hits.push(...artifactHits);
    }

    if (recall?.working && snapshotSha && selection) {
      recall.required = await requiredDecisions(retrievalRoot, recall.working, recall.decisions, selection.manifest);
    }
    const finalizedHits = finalizeHits(hits, topK);
    const sanitizedHits = sanitizeStructuredValue(finalizedHits, "retrieval.hit", "hits");

    return {
      snapshotSha,
      snapshot,
      recall,
      hits: sanitizedHits.value,
      warnings,
      redactionSummary: mergeRedactionSummaries(sanitizedQuery.summary, sanitizedHits.summary),
    };
  } finally {
    try {
      if (store !== null) closeCanonicalStore(store);
    } finally {
      if (isolatedStoreRoot !== null) {
        await rm(isolatedStoreRoot, { recursive: true, force: true });
      }
    }
  }
};

export const searchKnowledge = async (cwd: string, query: string, options: QueryOptions): Promise<QueryResult> => {
  const result = await runUnifiedRetrieval(cwd, {
    query,
    topK: options.topK,
    at: options.at,
    scope: options.scope,
    includeSnapshot: true,
    executionPolicy: options.executionPolicy,
  });
  if (!result.snapshotSha) {
    throw new Error("사용 가능한 snapshot이 없습니다.");
  }
  return {
    snapshotSha: result.snapshotSha,
    snapshot: result.snapshot,
    hits: result.hits,
    warnings: result.warnings,
    redactionSummary: result.redactionSummary,
  };
};
