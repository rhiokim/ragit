import path from "node:path";
import { canonicalDirectory } from "./doc-authority.js";
import type { MemoryDecision } from "./memoryTypes.js";
import type { DocumentRecord, RagitConfig } from "./types.js";

const relations = ["supersedes", "invalidates", "dependsOn"] as const;
export const policyKeys = [...relations, "validFrom", "validUntil"] as const;
export interface DecisionPolicy {
  supersedes?: string[];
  invalidates?: string[];
  dependsOn?: string[];
  validFrom?: string;
  validUntil?: string;
}

export interface IndexedDecision extends DecisionPolicy {
  id?: string;
  inactive?: "invalid-metadata" | "inactive-status";
}

export const decisionIdentifier = (raw: unknown): string => {
  if (typeof raw !== "string" || !raw.trim() || /[,\[\]"\r\n]/.test(raw)) {
    throw new Error("결정 참조에는 비어 있지 않은 단일 ID가 필요합니다.");
  }
  return raw.trim();
};

const timestamp = (raw: unknown): string => {
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(raw) ||
      !Number.isFinite(Date.parse(raw)) || new Date(raw.slice(0, 10)).toISOString().slice(0, 10) !== raw.slice(0, 10)) {
    throw new Error("validFrom과 validUntil은 날짜 또는 시간대가 있는 ISO 시각이어야 합니다.");
  }
  return raw;
};

export const normalizeDecisionPolicy = (raw: Record<string, unknown>): DecisionPolicy => {
  const result: DecisionPolicy = {};
  for (const key of relations) {
    const refs = raw[key];
    if (refs === undefined) continue;
    if (!Array.isArray(refs)) throw new Error(key + " 값은 결정 ID 배열이어야 합니다.");
    result[key] = [...new Set(refs.map(decisionIdentifier))];
  }
  if (raw.validFrom !== undefined) result.validFrom = timestamp(raw.validFrom);
  if (raw.validUntil !== undefined) result.validUntil = timestamp(raw.validUntil);
  if (result.validFrom && result.validUntil && Date.parse(result.validFrom) >= Date.parse(result.validUntil)) {
    throw new Error("validFrom은 validUntil보다 앞서야 합니다.");
  }
  return result;
};

export const decisionFrontmatter = (candidate: DecisionPolicy & { id?: string }): string => {
  const lines: string[] = [];
  if (candidate.id !== undefined) lines.push("id: " + decisionIdentifier(candidate.id));
  for (const key of policyKeys) {
    const value = candidate[key];
    if (value?.length) lines.push(key + ": " + (Array.isArray(value) ? value.join(", ") : value));
  }
  return lines.length ? lines.join("\n") + "\n" : "";
};

// Both ingest and handoff verification use masked frontmatter. Recall only reads committed blobs.
export const indexDecision = (attributes: Record<string, string>, source: string): IndexedDecision => {
  let id: string | undefined;
  try {
    if (attributes.id !== undefined) id = decisionIdentifier(attributes.id);
    // The shared scalar parser skips empty keys and takes the last duplicate.
    // A decision must not silently become unbounded under either condition.
    const seen = new Set<string>();
    const header = source.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
    for (const line of header.split(/\r?\n/)) {
      const key = line.match(/^([a-zA-Z]+)\s*:/)?.[1];
      if (!key || !["id", "status", ...policyKeys].includes(key)) continue;
      if (seen.has(key) || !attributes[key]?.trim()) return { id, inactive: "invalid-metadata" };
      seen.add(key);
    }
    const raw: Record<string, unknown> = { ...attributes };
    for (const key of relations) {
      const value = attributes[key];
      if (value === undefined) continue;
      const list = value.replace(/^\[(.*)\]$/, "$1").trim();
      raw[key] = list === "" && value === "[]" ? [] : list.split(",").map((item) => item.trim().replace(/^"(.*)"$/, "$1"));
    }
    const policy = normalizeDecisionPolicy(raw);
    if (/^(draft|proposed|rejected|retracted|superseded|archived|deprecated|withdrawn)$/i.test(attributes.status ?? "")) {
      return { id, inactive: "inactive-status" };
    }
    return { id, ...policy };
  } catch {
    return { id, inactive: "invalid-metadata" };
  }
};

export const isDecisionSection = (title: string): boolean => /^(decision|결정|의사결정)$/i.test(title.trim());

interface Node extends IndexedDecision {
  id: string;
  path?: string;
  hash?: string;
  working?: MemoryDecision;
}

export const resolveDecisions = (
  config: RagitConfig,
  docs: DocumentRecord[],
  working: MemoryDecision[],
  now: number,
  eligible?: ReadonlySet<string>,
) => {
  const prefixes = [canonicalDirectory(config, "adr") + "/", config.memory.corpus_dir.replace(/\\/g, "/") + "/decisions/"];
  const nodes = new Map<string, Node>();
  const blocked = new Map<string, string>();
  const indexed = new Map<string, Node>();
  for (const doc of docs) {
    if (doc.docType !== "adr" || !prefixes.some((prefix) => doc.path.startsWith(prefix)) ||
        /^(readme|index|template)\.mdx?$/i.test(path.basename(doc.path)) ||
        !(eligible?.has(doc.path) ?? doc.sections.some((section) => isDecisionSection(section.title)))) continue;
    const node = { ...doc.decision, id: doc.decision?.id ?? doc.path, path: doc.path, hash: doc.hash };
    indexed.set(doc.path, node);
    if (nodes.has(node.id)) blocked.set(node.id, "duplicate");
    nodes.set(node.id, node);
  }
  for (const item of working) {
    // An indexed decision with the same ID is authoritative over a local copy.
    if (nodes.get(item.id)?.path) continue;
    if (nodes.has(item.id)) blocked.set(item.id, "duplicate");
    nodes.set(item.id, { ...item, working: item });
  }

  const overrides = new Map<string, Array<{ source: string; reason: string }>>();
  for (const node of nodes.values()) {
    if (node.inactive) blocked.set(node.id, node.inactive);
    if (node.validFrom && now < Date.parse(node.validFrom)) blocked.set(node.id, "future");
    if (node.validUntil && now >= Date.parse(node.validUntil)) blocked.set(node.id, "expired");
    for (const key of ["supersedes", "invalidates"] as const) {
      for (const target of node[key] ?? []) {
        const incoming = overrides.get(target) ?? [];
        incoming.push({ source: node.id, reason: key });
        overrides.set(target, incoming);
      }
    }
  }

  // Follow dependencies and incoming overrides together. A cycle cannot justify itself.
  const active = new Set<string>();
  const visiting = new Set<string>();
  const valid = (id: string): boolean => {
    const node = nodes.get(id);
    if (!node || blocked.has(id)) return false;
    if (active.has(id)) return true;
    if (visiting.has(id)) {
      let member = false;
      for (const key of visiting) {
        if (key === id) member = true;
        if (member) blocked.set(key, "cycle");
      }
      return false;
    }
    visiting.add(id);
    if (node.dependsOn?.some((ref) => !valid(ref))) {
      if (!blocked.has(id)) blocked.set(id, "dependency");
    } else {
      // A -> B -> C keeps A retired when C supersedes B. An expired,
      // ambiguous or invalidated source cannot itself override anything.
      const replacement = overrides.get(id)?.find(({ source, reason }) =>
        valid(source) || (reason === "supersedes" && blocked.get(source) === "supersedes"),
      );
      if (replacement) blocked.set(id, replacement.reason);
    }
    visiting.delete(id);
    if (!blocked.has(id)) active.add(id);
    return active.has(id);
  };
  for (const id of nodes.keys()) valid(id);

  const excluded = new Set<string>();
  for (const [file, node] of indexed) if (!active.has(node.id)) excluded.add(file);
  const reasons = new Map<string, number>();
  for (const reason of blocked.values()) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  return {
    excluded,
    blocked,
    indexed,
    working: working.filter((item) => nodes.get(item.id)?.working === item && active.has(item.id)),
    warnings: [...reasons].map(([reason, count]) => "적용할 수 없는 결정을 제외했습니다 (" + reason + "=" + count + ")."),
  };
};
