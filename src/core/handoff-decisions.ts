import { resolveDecisions } from "./decision-policy.js";
import { isRagitOperationalError } from "./errors.js";
import { loadSnapshotManifestIfExists } from "./manifest.js";
import type { DecisionRef, RecallPacket, SessionWrapRecord, WorkingMemoryState } from "./memoryTypes.js";
import type { RagitConfig } from "./types.js";

type Decisions = ReturnType<typeof resolveDecisions>;

export const activeRefs = (decisions: Decisions): DecisionRef[] =>
  [...decisions.indexed].flatMap(([path, node]) =>
    node.hash && !decisions.excluded.has(path) ? [{ id: node.id, path, hash: node.hash }] : []);

export const decisionBaseline = async (cwd: string, config: RagitConfig, record: SessionWrapRecord) => {
  const sha = record.sourceHeadSha;
  let manifest = null;
  try {
    if (sha && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) manifest = await loadSnapshotManifestIfExists(cwd, sha);
  } catch (error) {
    if (!isRagitOperationalError(error)) throw error;
  }
  const resolved = resolveDecisions(config, manifest?.docs ?? [], record.decisions, Date.now());
  return {
    linkedDecisionIds: manifest ? linkedDecisions(record.decisionIds, resolved) : undefined,
    decisionRefs: manifest ? activeRefs(resolved) : null,
    workingDecisionIds: record.decisions.length ? resolved.working.map(d => d.id) : undefined,
  };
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
