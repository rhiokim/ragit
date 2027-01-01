import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { detectDocType } from "./docType.js";
import { readCommittedDocument } from "./git.js";
import { sanitizeKnowledgeText } from "./security.js";
import { chunkSectionWithOffsets, parseSections } from "./chunk.js";
import { chunkVersionId, documentIdFromPath, documentVersionId } from "./identity.js";
import { buildRetrievalCitation } from "./retrieval-explanation.js";
import { indexDecision, isDecisionSection, resolveDecisions } from "./decision-policy.js";
import { isRagitOperationalError } from "./errors.js";
import { loadSnapshotManifestIfExists } from "./manifest.js";
import type { DecisionRef, MemoryDecision, RecallPacket, SessionWrapRecord, WorkingMemoryState } from "./memoryTypes.js";
import type { DocumentRecord, RagitConfig, SnapshotManifest } from "./types.js";

type Decisions = ReturnType<typeof resolveDecisions> & {
  verified: Map<string, VerifiedBody>;
};

export const activeRefs = (decisions: Decisions): DecisionRef[] =>
  [...decisions.indexed].flatMap(([path, node]) =>
    node.hash && !decisions.excluded.has(path) ? [{ id: node.id, path, hash: node.hash }] : []);

const referenceDigest = (refs: DecisionRef[]) =>
  createHash("sha256").update(JSON.stringify(refs)).digest("hex");

type SourceState = Pick<SessionWrapRecord, "sourceHeadSha" | "decisions">;

const sourceDecisions = async (cwd: string, config: RagitConfig, record: SourceState, evaluatedAt: number) => {
  const sha = record.sourceHeadSha;
  let manifest = null;
  try {
    if (sha && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) manifest = await loadSnapshotManifestIfExists(cwd, sha);
  } catch (error) {
    if (!isRagitOperationalError(error)) throw error;
  }
  const resolved = await resolveSnapshotDecisions(cwd, config, manifest, record.decisions, evaluatedAt);
  return { resolved, refs: manifest ? activeRefs(resolved) : null };
};

export const decisionBaseline = async (cwd: string, config: RagitConfig, record: SessionWrapRecord) => {
  const evaluatedAt = Date.now();
  const { resolved, refs } = await sourceDecisions(cwd, config, record, evaluatedAt);
  // Small checkpoints remain self-contained. Reuse the existing immutable
  // snapshot for larger sets without introducing another store or write.
  const compact = refs && Buffer.byteLength(JSON.stringify(refs)) > 4096;
  return {
    linkedDecisionIds: refs ? linkedDecisions(record.decisionIds, resolved) : undefined,
    decisionRefs: compact ? undefined : refs,
    decisionBaseline: compact ? { evaluatedAt, digest: referenceDigest(refs) } : undefined,
    workingDecisionIds: record.decisions.length ? resolved.working.map(d => d.id) : undefined,
  };
};

export const restoreDecisionRefs = async (cwd: string, config: RagitConfig, working: WorkingMemoryState) => {
  const baseline = working.decisionBaseline;
  if (!baseline) return working.decisionRefs;
  const { refs } = await sourceDecisions(cwd, config, working, baseline.evaluatedAt);
  return refs && referenceDigest(refs) === baseline.digest ? refs : null;
};

export const workingReview = (working: WorkingMemoryState | null, decisions: Decisions): string[] => {
  if (!working?.decisions.length) return [];
  if (!working.workingDecisionIds) return ["working.unverified"];
  const active = new Set(decisions.working.map(d => d.id));
  const reasons = new Set<string>();
  for (const id of working.workingDecisionIds) {
    if (!active.delete(id)) reasons.add("working." + (decisions.blocked.get(id) ?? "replaced"));
  }
  if (active.size) reasons.add("working.activated");
  return [...reasons];
};

// Only explicit, resolvable roots can narrow repository-wide review. Keep the
// source closure even after the receiver policy has removed a dependency.
const linkedDecisions = (ids: string[] | undefined, decisions: Decisions, requireActive = true): string[] | undefined => {
  if (!ids?.length) return;
  const graph = new Map<string, Set<string>>();
  const indexed = new Set<string>();
  const edge = (from: string, to: string) => {
    const next = graph.get(from) ?? new Set<string>();
    next.add(to);
    graph.set(from, next);
  };
  for (const [path, node] of decisions.indexed) {
    if (!decisions.excluded.has(path)) indexed.add(node.id);
    for (const ref of node.dependsOn ?? []) edge(node.id, ref);
    for (const ref of [...node.invalidates ?? [], ...node.supersedes ?? []]) {
      edge(node.id, ref);
      edge(ref, node.id);
    }
  }
  if (requireActive && ids.some(id => !indexed.has(id))) return;
  const related = new Set(ids);
  for (const item of decisions.working) {
    for (const id of [...item.dependsOn ?? [], ...item.invalidates ?? [], ...item.supersedes ?? []]) related.add(id);
  }
  for (const id of related) for (const next of graph.get(id) ?? []) related.add(next);
  return [...related];
};

export const reviewDecisions = (working: WorkingMemoryState | null, current: DecisionRef[] | null,
  decisions: Decisions): RecallPacket["decisionReview"] => {
  const changed: string[] = [];
  const retired: string[] = [];
  if (!working) return { status: "none", changed, retired };
  if (!working.decisionRefs || !current) return { status: "unavailable", changed, retired };

  const linked = working.linkedDecisionIds;
  const missingRoot = working.decisionIds?.length && !linked;
  const related = linked ? new Set([...linked, ...(linkedDecisions(working.decisionIds, decisions, false) ?? [])]) : null;
  const remaining = new Map(current.map(ref => [ref.id, ref]));
  const updates: { id: string; retired: boolean; related: boolean }[] = [];
  const record = (id: string, retired: boolean) =>
    updates.push({ id, retired, related: !related || related.has(id) });
  for (const prior of working.decisionRefs) {
    const next = remaining.get(prior.id);
    if (!next) record(prior.id, true);
    else if (prior.hash !== next.hash || prior.path !== next.path) record(prior.id, false);
    remaining.delete(prior.id);
  }
  for (const id of remaining.keys()) record(id, false);

  // Include all changes in the counts even when their IDs do not fit.
  const relevant = updates.filter(item => item.related).length;
  let bytes = 512;
  for (const update of updates.sort((a, b) => Number(b.related) - Number(a.related))) {
    if (changed.length + retired.length >= 8) break;
    const cost = Buffer.byteLength(JSON.stringify(update.id)) + 1;
    if (cost > bytes) continue;
    bytes -= cost;
    (update.retired ? retired : changed).push(update.id);
  }
  return {
    status: missingRoot ? "unavailable" : relevant ? "changed" : "unchanged",
    scope: related ? "linked" : "repository",
    changed, retired, total: updates.length, relevant,
    omitted: updates.length - changed.length - retired.length,
  };
};

export const fallbackDecisionTitle = (targetPath: string): string => {
  const base = path.basename(targetPath, path.extname(targetPath));
  return base
    .split(/[-_]/g)
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(" ");
};

// The index skips headings with no direct prose. Preserve such headings
// (for example "Prohibited actions") and the Markdown nested under them.
const decisionText = (body: string) => {
  const lines: string[] = [];
  // parseSections numbers nonempty sections, including headings in code fences.
  const covered = new Set<number>();
  const prose = new Map<number, number>();
  let offset = 0;
  let section = -1;
  let hasContent = false;
  let level = 0;
  let fence = "";
  for (const line of body.split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && line.trim() === marker) fence = "";
    }
    const rawHeading = line.match(/^(#{1,6})\s+(.+)$/);
    if (rawHeading) hasContent = false;
    else if (hasContent || line.trim()) {
      const indent = line.length - line.trimStart().length;
      if (!hasContent) {
        hasContent = true;
        section++;
        offset = -indent;
        if (level) covered.add(section);
      }
      if (level && !marker && !fence && line.trim() && !prose.has(section)) prose.set(section, offset + indent);
      offset += line.length + 1;
    }
    const heading = !fence && rawHeading;
    if (heading && (!level || heading[1].length <= level)) {
      level = isDecisionSection(heading[2]) ? heading[1].length : 0;
      if (level && lines.length) lines.push("");
    } else if (level) lines.push(line);
  }
  return { summary: lines.join("\n").trim(), covered, prose };
};

const verifiedDecisionBody = async (cwd: string, sha: string, doc: DocumentRecord) => {
  const raw = await readCommittedDocument(cwd, sha, doc.path);
  if (raw === null || createHash("sha256").update(raw).digest("hex") !== doc.hash) return;
  const masked = sanitizeKnowledgeText(raw, "ingest.document", doc.path);
  const detected = detectDocType(path.resolve(cwd, doc.path), masked.text, cwd);
  const policy = indexDecision(detected.frontmatter, masked.text);
  if (!isDeepStrictEqual(parseSections(detected.body), doc.sections) ||
      !isDeepStrictEqual(policy, { id: undefined, ...doc.decision })) return;
  const { summary, covered, prose } = decisionText(detected.body);
  if (!prose.size) return;
  const chunks = doc.sections.flatMap((section, i) => {
    const offset = prose.get(i);
    return chunkSectionWithOffsets(section).map(chunk => ({
      ...chunk, covered: covered.has(i),
      citesProse: offset !== undefined && offset >= chunk.start && offset < chunk.start + chunk.text.length,
    }));
  });
  const keys = chunks.map((chunk, i) => chunkVersionId(doc.versionId, chunk.sectionId, i, chunk.text));
  const citations = new Set(keys.filter((_, i) => chunks[i].citesProse));
  if (!citations.size) return;
  return { summary, chunks, keys, citations };
};

type VerifiedBody = NonNullable<Awaited<ReturnType<typeof verifiedDecisionBody>>>;

// The section index omits empty headings and can parse fenced examples as
// headings. Resolve ambiguous ADRs against the same immutable blob at both
// baseline capture and recall. Reuse that verification for required decisions.
export const resolveSnapshotDecisions = async (cwd: string, config: RagitConfig,
  snapshot: SnapshotManifest | null | undefined, working: MemoryDecision[], now: number): Promise<Decisions> => {
  const eligible = new Set<string>();
  const verified = new Map<string, VerifiedBody>();
  if (snapshot) for (const doc of snapshot.docs) {
    if (doc.docType !== "adr") continue;
    const direct = doc.sections.some(section => isDecisionSection(section.title));
    if (direct && !doc.sections.some(section => /^ {0,3}(?:```|~~~)/m.test(section.content))) {
      eligible.add(doc.path);
      continue;
    }
    if (!direct && !doc.sections.some(section => section.level > 1)) continue;
    const body = await verifiedDecisionBody(cwd, snapshot.commitSha, doc);
    if (body) {
      eligible.add(doc.path);
      verified.set(doc.path, body);
    }
  }
  return { ...resolveDecisions(config, snapshot?.docs ?? [], working, now, eligible), verified };
};

// Ranking is only for supplementary hits. A required decision can span many
// overlapping chunks, so reconstruct it from the indexed sections in order.
export const requiredDecisions = async (cwd: string, working: WorkingMemoryState, decisions: Decisions, snapshot: SnapshotManifest) => {
  const roots = new Set(working.decisionIds);
  for (const item of decisions.working) for (const id of item.dependsOn ?? []) roots.add(id);
  const byId = new Map([...decisions.indexed.values()].map(node => [node.id, node]));
  const paths = new Set<string>();
  for (const id of roots) {
    const node = byId.get(id);
    if (!node?.path || decisions.excluded.has(node.path)) continue;
    paths.add(node.path);
    for (const dependency of node.dependsOn ?? []) roots.add(dependency);
  }
  const items: MemoryDecision[] = [];
  const coveredChunks = new Map<string, string>();
  if (!paths.size) return { paths, items, coveredChunks };
  const durable = snapshot.chunkScopes && new Set(snapshot.chunkScopes.durable);
  const versions = new Map<string, Set<string>>();
  for (const chunk of snapshot.chunks) {
    if (durable && !durable.has(chunk.id)) continue;
    const ids = versions.get(chunk.documentVersionId) ?? new Set<string>();
    ids.add(chunk.id);
    versions.set(chunk.documentVersionId, ids);
  }
  for (const doc of snapshot.docs) {
    if (!paths.has(doc.path)) continue;
    const ids = versions.get(doc.versionId);
    if (!ids || doc.id !== documentIdFromPath(doc.path) ||
        doc.versionId !== documentVersionId(doc.id, doc.commitSha, doc.hash)) continue;
    // Recheck policy and hierarchy against the receiver commit. A manifest
    // edit must not be able to drop dependencies or demote an exception.
    const body = decisions.verified.get(doc.path) ?? await verifiedDecisionBody(cwd, snapshot.commitSha, doc);
    if (!body) continue;
    const { summary, chunks, keys } = body;
    if (keys.length !== ids.size || !keys.every(id => ids.has(id))) continue;
    const first = chunks.findIndex(chunk => chunk.citesProse);
    if (first < 0) continue;
    chunks.forEach((chunk, i) => {
      if (chunk.covered) coveredChunks.set(keys[i], doc.versionId);
    });
    const citation = buildRetrievalCitation({ sourceType: "document", sourceId: keys[first],
      sourceVersion: doc.versionId, sourceSha: doc.commitSha });
    items.push({
      id: decisions.indexed.get(doc.path)!.id,
      title: fallbackDecisionTitle(doc.path),
      summary,
      source: { path: doc.path, hash: doc.hash, snapshotSha: snapshot.commitSha, citation },
    });
  }
  return { paths, items, coveredChunks };
};
