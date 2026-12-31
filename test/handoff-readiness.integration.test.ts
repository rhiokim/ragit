import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { interruptMemory } from "./memory-crash-fixture.js";
import { runIngest } from "../src/core/ingest.js";
import { reviewArtifacts, sessionMaterialize } from "../src/core/artifacts.js";
import { eventLedgerFilePath } from "../src/core/event-ledger.js";
import { normalizeSessionWrapInput, recallMemory, runMemoryWrap } from "../src/core/memory.js";
import { resolveRagitPaths } from "../src/core/project.js";

const watchWholeReads = () => {
  const reads = vi.spyOn(fs, "readFile");
  syncBuiltinESMExports();
  return () => reads.mock.calls.map(args => String(args[0]));
};

const goal = "restore checkout";
let cwd: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const doc = async (id: string, body = "Checkout once", policy = "") => {
  const dir = path.join(cwd, "docs/adr");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, id + ".md"), "---\ntype: adr\nid: " + id + "\n" + policy +
    "---\n# " + id + "\n## Decision\n" + body + "\n");
};
const index = async () => {
  git("add", "docs");
  git("commit", "-qm", "policy");
  await runIngest(cwd, { all: true });
};
const input = (extra: object = {}) => normalizeSessionWrapInput({
  goal, summary: "ready", constraints: [], openLoops: [], decisions: [], nextActions: ["retry"], ...extra,
});
const wrap = (extra?: object) => runMemoryWrap(cwd, input(extra));
const recall = async (args?: Parameters<typeof recallMemory>[2]) => (await recallMemory(cwd, goal, args)).packet;
const capture = async (title = "checkout failure") => {
  const createdAt = "2026-10-01T01:00:00Z";
  const { artifactIds: [id] } = await sessionMaterialize(cwd, { goal, createdAt, turns: [],
    toolTraces: [{ traceId: title, title, command: "test", error: "Error: " + title, createdAt }] });
  const file = path.join(resolveRagitPaths(cwd).sessionArtifactsDir, id + ".json");
  return { id, file, raw: JSON.parse(await readFile(file, "utf8")) };
};

beforeEach(async () => {
  cwd = await mkdtemp(path.join(tmpdir(), "ragit-readiness-"));
  git("init", "-qb", "main");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.org");
  git("commit", "-qm", "base", "--allow-empty");
});
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await rm(cwd, { recursive: true, force: true });
});

it("T4.1 distinguishes budget omissions, policy changes and unavailable snapshots", async () => {
  await doc("checkout");
  await index();
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-01"));
  const { sessionId } = await wrap({ constraints: ["check the first charge before retrying"],
    openLoops: [{ title: "Inspect receipt", nextAction: "check amount" }],
    decisions: [{ id: "temporary", title: "Limit", summary: "One retry", validUntil: "2026-10-02" }] });
  const small = await recall({ sessionId, budget: 4 });
  expect(small.nextActions).toEqual(["retry"]);
  expect(small.handoff.status).toBe("retry");
  expect(small.handoff.reasons).toEqual(expect.arrayContaining(["omitted.constraints", "omitted.openLoops"]));
  expect((await recall(small.budget.retry)).handoff).toEqual({ status: "ready", reasons: [] });
  now.mockReturnValue(Date.parse("2026-10-03"));
  const expired = await recall({ sessionId, budget: 4 });
  expect(expired.handoff.status).toBe("review");
  expect((await recall(expired.budget.retry)).handoff.reasons).toContain("working.expired");
  git("commit", "-qm", "no snapshot", "--allow-empty");
  expect((await recall()).handoff.reasons).toContain("adr.unavailable");
}, 30000);

it("T4.1 distinguishes invalidation of a saved working decision", async () => {
  await doc("checkout");
  await index();
  await wrap({ decisions: [{ id: "temporary", title: "Limit", summary: "One retry" }] });
  await doc("replacement", "Stop", "invalidates: temporary\n");
  await index();
  expect((await recall()).handoff.reasons).toContain("working.invalidates");
}, 30000);

it.each(["title", "text", "version", "missing", "incompatible", "malformed"])("T4.2 withholds %s on first recall and replay", async field => {
  const { id, file, raw } = await capture();
  const { sessionId, sessionPath } = await wrap({ artifactRefs: [id, id] });
  expect(await readFile(path.join(cwd, sessionPath), "utf8")).not.toContain("checkout failure");
  const small = await recall({ sessionId, budget: 2 });
  if (field === "missing") await rm(file);
  else if (field === "malformed") await writeFile(file, "PRIVATE_FIXTURE");
  else {
    if (field === "version") raw.provenance.contentHash = "wrong";
    else if (field === "incompatible") raw.boundHeadSha = "a".repeat(40);
    else raw[field] = "PRIVATE_FIXTURE";
    await writeFile(file, JSON.stringify(raw));
  }
  for (const args of [undefined, { sessionId }, small.budget.retry]) {
    const packet = await recall(args);
    expect(packet.sessionIntegrity).toBe("verified");
    expect(packet.retrievedHits.some(hit => hit.artifactId === id)).toBe(false);
    expect(JSON.stringify(packet)).not.toContain("PRIVATE_FIXTURE");
    const reason = field === "missing" || field === "incompatible" ? field : "changed";
    expect(packet.evidence.links).toEqual({ [reason]: 1 });
    expect(packet.handoff.reasons).toContain("link." + reason);
  }
});

it("T4.2 separates legitimate review, unrelated observation and supersession", async () => {
  const first = await capture();
  await wrap({ artifactRefs: [first.id] });
  const other = await capture("another checkout failure");
  expect((await recall()).evidence.links).toEqual({ verified: 1 });
  await reviewArtifacts(cwd, { updates: [{ artifactId: first.id, nextStatus: "reviewed" }] });
  const reviewed = await recall();
  expect(reviewed.evidence.links).toEqual({ reviewed: 1 });
  expect(reviewed.retrievedHits.map(h => h.artifactId)).toEqual([first.id]);
  await reviewArtifacts(cwd, { updates: [{ artifactId: other.id, nextStatus: "reviewed", supersedes: [first.id] }] });
  const replaced = await recall();
  expect(replaced.evidence.links).toEqual({ superseded: 1 });
  expect(replaced.retrievedHits).toEqual([]);
});

it("T4.3 scopes review to explicit relationships and bounds global churn", async () => {
  await doc("base");
  await doc("middle", "Requirement", "dependsOn: base\n");
  await doc("checkout", "Checkout once", "dependsOn: middle\n");
  await index();
  const all = await wrap();
  const { sessionId } = await wrap({ decisionIds: ["checkout"] });
  for (let n = 0; n < 64; n++) await doc("office-printer-color-selection-rule-" + n, "Use recycled paper");
  await index();
  const args = { maxBytes: 4096, budget: 8 };
  const linked = await recall({ sessionId, ...args });
  expect(linked.decisionReview).toMatchObject({ status: "unchanged", scope: "linked", total: 64 });
  expect(linked.decisionReview.omitted).toBeGreaterThan(0);
  expect(linked.serializedBytes).toBeLessThanOrEqual(4096);
  const global = await recall({ sessionId: all.sessionId, ...args });
  expect(global.decisionReview).toMatchObject({ status: "changed", scope: "repository" });
  await doc("base", "Updated requirement");
  await index();
  const changed = await recall({ sessionId, ...args, budget: 2 });
  expect(changed.decisionReview.changed).toContain("base");
  expect(changed.handoff.reasons).toContain("adr.changed");
  await doc("zzreplacement", "Stop", "supersedes: base\n");
  await index();
  const retired = await recall({ sessionId, ...args, budget: 2 });
  expect(retired.decisionReview.retired).toContain("checkout");
  expect(retired.decisionReview.changed[0]).toBe("zzreplacement");
  expect(retired.handoff.reasons).toContain("adr.changed");
}, 60000);

it("T4.3 rejects ambiguous input and never grants a missing decision a clean review", async () => {
  for (const decisionIds of [null, [""], "a", ["a", " a "]]) expect(() => input({ decisionIds })).toThrow();
  await doc("checkout");
  await index();
  await wrap({ decisionIds: ["missing"] });
  expect((await recall()).handoff.status).toBe("review");
}, 30000);

it("T4.4 streams full records, rechecks same-size changes and ignores incomplete tails", async () => {
  const createdAt = "2026-10-01T01:00:00Z";
  const { sessionId } = await wrap({ createdAt });
  const file = eventLedgerFilePath(cwd, createdAt);
  const event = await readFile(file, "utf8");
  const pad = JSON.stringify({ text: "가".repeat(21830) }) + "\n";
  await writeFile(file, pad.repeat(64) + event + event.trim());
  const wholeLedgerReads = watchWholeReads();
  expect((await recall({ sessionId })).sessionIntegrity).toBe("verified");
  expect(wholeLedgerReads()).not.toContain(file);
  await writeFile(file, event.replace("retry", "xxxxx"));
  await expect(recall({ sessionId })).rejects.toMatchObject({ code: "MEMORY_SESSION_INVALID" });
  await writeFile(file, event);
  const duplicate = eventLedgerFilePath(cwd, "2026-10-02");
  await writeFile(duplicate, event);
  await expect(recall({ sessionId })).rejects.toMatchObject({ code: "MEMORY_SESSION_INVALID" });
  await rm(duplicate);
  expect((await recall({ sessionId })).sessionIntegrity).toBe("verified");
  await rm(file);
  await expect(recall({ sessionId })).rejects.toMatchObject({ code: "MEMORY_SESSION_INVALID" });
});

it("audit: validates the version and provenance of a captured-to-reviewed link", async () => {
  const { id, file } = await capture();
  const { sessionId } = await wrap({ artifactRefs: [id] });
  await reviewArtifacts(cwd, { updates: [{ artifactId: id, nextStatus: "reviewed" }] });
  const reviewed = JSON.parse(await readFile(file, "utf8"));
  for (const change of [{ contentHash: "wrong" }, { inputRefs: [] }, { outputRefs: [] }, { evidenceRefs: ["unrelated"] }]) {
    await writeFile(file, JSON.stringify({ ...reviewed, provenance: { ...reviewed.provenance, ...change } }));
    for (const args of [{}, { sessionId }]) {
      const p = await recall(args);
      expect(p.evidence.links).toEqual({ changed: 1 });
      expect(p.retrievedHits).toEqual([]);
    }
  }
});

it("audit: editing a replacement must not revive a retired link", async () => {
  const a = await capture();
  const b = await capture("replacement");
  await reviewArtifacts(cwd, { updates: [
    { artifactId: a.id, nextStatus: "reviewed" },
    { artifactId: b.id, nextStatus: "reviewed", supersedes: [a.id] },
  ] });
  await wrap({ artifactRefs: [a.id, b.id] });
  expect((await recall()).evidence.links).toEqual({ verified: 1, superseded: 1 });
  const record = JSON.parse(await readFile(b.file, "utf8"));
  for (const edit of [{ supersedes: [] }, { confidence: {} }]) {
    await writeFile(b.file, JSON.stringify({ ...record, ...edit }));
    const packet = await recall();
    expect(packet.evidence.links).toEqual({ changed: 1, superseded: 1 });
    expect(packet.retrievedHits).toEqual([]);
  }
});

it("audit: a local observation cannot associate itself with an exact handoff", async () => {
  const a = await capture();
  const b = await capture("another observation");
  for (const artifactRefs of [[a.id], []]) {
    const { sessionId } = await wrap({ artifactRefs });
    await writeFile(b.file, JSON.stringify({ ...b.raw, sourceSessionId: sessionId }));
    expect((await recall({ sessionId })).retrievedHits.map(hit => hit.artifactId)).toEqual(artifactRefs);
    if (artifactRefs.length) expect((await recall()).retrievedHits.map(hit => hit.artifactId)).toEqual(artifactRefs);
  }
});

it("audit: appending and inspecting a committed journal never buffer the entire day", async () => {
  const createdAt = "2026-10-01T01:00:00Z";
  const first = await wrap({ createdAt });
  const ledger = eventLedgerFilePath(cwd, createdAt);
  const original = await readFile(ledger, "utf8");
  await writeFile(ledger, original + (JSON.stringify({ notes: "a".repeat(4090) }) + "\r\n").repeat(1024));
  const wholeLedgerReads = watchWholeReads();
  await wrap({ createdAt, summary: "middle" });
  const payload = input({ createdAt, summary: "second" });
  interruptMemory(cwd, "runMemoryWrap", payload, "ledger");
  expect((await recall()).summary).toBe("second");
  expect((await recall({ sessionId: first.sessionId })).summary).toBe("ready");
  expect(wholeLedgerReads()).not.toContain(ledger);
}, 30000);

it("audit: omitting optional ADRs does not block a complete linked action", async () => {
  await doc("checkout", "Checkout only once");
  await index();
  const { sessionId } = await wrap({ decisionIds: ["checkout"] });
  const args = { sessionId, budget: 9 };
  expect((await recall(args)).handoff.status).toBe("ready");
  for (let n = 0; n < 4; n++) await doc("printer" + n, "Print on recycled paper");
  await index();
  const packet = await recall(args);
  expect(packet.relatedDecisions.map(r => r.id)).toContain("checkout");
  expect(packet.budget.omitted.relatedDecisions).toBeGreaterThan(0);
  expect(packet.handoff).toEqual({ status: "ready", reasons: [] });
  expect((await recall({ sessionId, budget: 4 })).handoff.reasons).toContain("omitted.relatedDecisions");
}, 30000);

it("audit: a post-wrap review cannot lose its recorded replacement relationship", async () => {
  const a = await capture();
  const b = await capture("replacement");
  await wrap({ artifactRefs: [a.id, b.id] });
  await reviewArtifacts(cwd, { updates: [
    { artifactId: a.id, nextStatus: "reviewed" },
    { artifactId: b.id, nextStatus: "reviewed", supersedes: [a.id] },
  ] });
  expect((await recall()).evidence.links).toEqual({ reviewed: 1, superseded: 1 });
  const record = JSON.parse(await readFile(b.file, "utf8"));
  await writeFile(b.file, JSON.stringify({ ...record, supersedes: [] }));
  const packet = await recall();
  expect(packet.evidence.links).toEqual({ changed: 1, superseded: 1 });
  expect(packet.retrievedHits).toEqual([]);
});

it("audit: use the last recorded review even when a linked file reverts to captured", async () => {
  const a = await capture();
  const b = await capture("replacement");
  await wrap({ artifactRefs: [a.id, b.id] });
  await reviewArtifacts(cwd, { updates: [
    { artifactId: a.id, nextStatus: "reviewed" },
    { artifactId: b.id, nextStatus: "reviewed", supersedes: [a.id] },
  ] });
  const reviewed = JSON.parse(await readFile(b.file, "utf8"));
  for (const edit of [b.raw, { ...reviewed, sourceSessionId: "other" }, { ...reviewed, status: "captured" }]) {
    await writeFile(b.file, JSON.stringify(edit));
    const packet = await recall();
    expect(packet.evidence.links).toEqual({ changed: 1, superseded: 1 });
    expect(packet.retrievedHits).toEqual([]);
  }
  await writeFile(b.file, JSON.stringify(reviewed));
  await reviewArtifacts(cwd, { updates: [{ artifactId: b.id, nextStatus: "retracted" }] });
  expect((await recall()).evidence.links).toEqual({ reviewed: 1, inactive: 1 });
  await writeFile(b.file, JSON.stringify(reviewed));
  const packet = await recall();
  expect(packet.handoff.status).toBe("review");
  expect(packet.retrievedHits.some(hit => hit.artifactId === b.id)).toBe(false);
});

it.each(["archived", "superseded", "retracted"] as const)("audit: a previously reviewed file cannot undo %s", async nextStatus => {
  const { id, file } = await capture();
  await reviewArtifacts(cwd, { updates: [{ artifactId: id, nextStatus: "reviewed" }] });
  const reviewed = await readFile(file);
  const { sessionId } = await wrap({ artifactRefs: [id] });
  expect((await recall({ sessionId })).evidence.links).toEqual({ verified: 1 });
  await reviewArtifacts(cwd, { updates: [{ artifactId: id, nextStatus }] });
  await writeFile(file, reviewed);
  const packet = await recall({ sessionId });
  expect(packet.handoff.reasons).toContain("link.changed");
  expect(packet.retrievedHits).toEqual([]);
});
