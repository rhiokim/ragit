import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveRagitPaths } from "../src/core/project.js";
import { runIngest } from "../src/core/ingest.js";
import { reviewArtifacts, sessionMaterialize } from "../src/core/artifacts.js";
import { eventLedgerFilePath, readLedgerEvents } from "../src/core/event-ledger.js";
import { formatRecallPacket, recallMemory, runMemoryWrap } from "../src/core/memory.js";
import { normalizeMcpMemoryRecallInput } from "../src/mcp/contracts.js";

const goal = "restore checkout";
const input = (summary: string) => ({ goal, summary, constraints: ["keep receipts"], decisions: [],
  nextActions: ["retry"], openLoops: [], promotionCandidates: [] });
let cwd: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const file = (name: string) => path.join(cwd, name);
const wrap = (summary: string) => runMemoryWrap(cwd, input(summary));
const recall = async (options?: Parameters<typeof recallMemory>[2]) => (await recallMemory(cwd, goal, options)).packet;
const capture = (day: number) => {
  const createdAt = "2026-10-0" + day + "T01:00:00Z";
  return sessionMaterialize(cwd, { goal, createdAt, turns: [], toolTraces: [
    { traceId: "f" + day, command: "check", title: "checkout failure " + day, error: "Error: checkout failure " + day, createdAt },
  ] });
};

beforeEach(async () => {
  cwd = await mkdtemp(path.join(tmpdir(), "ragit-t3-"));
  git("init", "-qb", "main");
  git("config", "user.name", "fixture");
  git("config", "user.email", "test@example.org");
  git("commit", "-qm", "base", "--allow-empty");
});
afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });

it.each(["summary", "constraints", "nextActions", "artifactRefs"])("T3.1 rejects edited %s even with valid JSON", async field => {
  const older = await wrap("earlier");
  const latest = await wrap("intended");
  const target = file(latest.sessionPath);
  const saved = JSON.parse(await readFile(target, "utf8"));
  saved[field] = field === "summary" ? "private edit" : ["private edit"];
  await writeFile(target, JSON.stringify(saved, null, 2) + "\n");
  await expect(recall({ sessionId: latest.sessionId })).rejects.toMatchObject({ code: "MEMORY_SESSION_INVALID" });
  const auto = await recall();
  expect(auto.latestSessionId).toBe(older.sessionId);
  expect(auto.warnings.join(" ")).toMatch(/무결성|손상/);
  expect(JSON.stringify(auto)).not.toContain("private edit");
});

it("T3.1 verifies masked bytes, refuses missing evidence and reads legacy records", async () => {
  const token = "sk-abcdefghijklmnopqrstuvwxyz123456";
  const payload = { ...input("resume token=" + token), createdAt: "2026-10-01T01:00:00Z" };
  const result = await runMemoryWrap(cwd, payload);
  const bytes = await readFile(file(result.sessionPath));
  const hash = createHash("sha256").update(bytes).digest("hex");
  expect(result.sessionDigest).toBe(hash);
  expect((await readLedgerEvents(cwd)).find(e => e.eventType === "memory.wrap")?.provenance.contentHash).toBe(hash);
  const packet = await recall();
  expect(packet.sessionIntegrity).toBe("verified");
  expect(bytes.toString() + JSON.stringify(packet)).not.toContain(token);
  await rm(eventLedgerFilePath(cwd, payload.createdAt));
  await expect(recall({ sessionId: result.sessionId })).rejects.toMatchObject({ code: "MEMORY_SESSION_INVALID" });
  await expect(runMemoryWrap(cwd, payload)).rejects.toThrow();
  const sessionId = "20260901T010000Z-000-00000001-0123456789abcdef01234567";
  await writeFile(path.join(path.dirname(file(result.sessionPath)), sessionId + ".json"),
    JSON.stringify({ ...JSON.parse(bytes.toString()), sessionId }));
  expect((await recall({ sessionId })).sessionIntegrity).toBe("legacy");
});

it("T3.2 keeps linked evidence across automatic and explicit retries", async () => {
  const first = await capture(1);
  const a = await runMemoryWrap(cwd, { ...input("checkpoint"), artifactRefs: first.artifactIds });
  const second = await capture(2);
  const full = await recall();
  expect(full.retrievedHits.map(h => h.artifactId)).toEqual(first.artifactIds);
  expect(full.evidence.scope).toBe("session");
  const limited = await recall({ budget: 2 });
  expect(limited.budget.retry?.evidence?.headSha).toBe(git("rev-parse", "HEAD"));
  const retry = await recall(limited.budget.retry);
  expect(retry.retrievedHits.map(h => h.citation)).toEqual(full.retrievedHits.map(h => h.citation));
  expect(retry.retrievedHits.some(h => second.artifactIds.includes(h.artifactId!))).toBe(false);
  git("commit", "-qm", "advance", "--allow-empty");
  const moved = await recall(limited.budget.retry);
  expect(moved.latestSessionId).toBe(a.sessionId);
  expect(moved.evidence.changes).toContain("head");
});

it("T3.3 compares ADR versions before applying the content budget", async () => {
  await mkdir(file("docs/adr"), { recursive: true });
  const index = async (message: string, decision?: string, extra = "") => {
    if (decision) await writeFile(file("docs/adr/rule.md"), "---\ntype: adr\nid: checkout\n" + extra +
      "---\n# Checkout\n## Decision\n" + decision + "\n");
    git("add", "docs");
    git("commit", "-qm", message, "--allow-empty");
    await runIngest(cwd, { all: true });
  };
  await index("before", "Retry checkout once");
  const a = await wrap("prepare checkout");
  await index("code only");
  expect((await recall()).decisionReview.status).toBe("unchanged");
  await index("after", "Do not retry checkout");
  const limited = await recall({ sessionId: a.sessionId, budget: 2 });
  expect(limited.relatedDecisions).toEqual([]);
  expect(limited.decisionReview).toMatchObject({ status: "changed", changed: ["checkout"] });
  expect(limited.warnings.join(" ")).toMatch(/재검토/);
  const full = await recall();
  expect(full.relatedDecisions[0].source).toMatchObject({ path: "docs/adr/rule.md", snapshotSha: git("rev-parse", "HEAD") });
  await index("retire", "Do not retry checkout", "validUntil: 2000-01-01\n");
  expect((await recall()).decisionReview.retired).toContain("checkout");
  git("commit", "-qm", "not indexed", "--allow-empty");
  expect((await recall()).decisionReview.status).toBe("unavailable");
}, 60000);

it.each(["가".repeat(50000), "const_x=".repeat(3000), '"\\'.repeat(10000)])("T3.4 bounds compact JSON without splitting items %#", async text => {
  await wrap(text);
  const p = await recall({ maxBytes: 4096 });
  expect(p.summary === null).toBe(true);
  expect(p.nextActions).toEqual(["retry"]);
  expect(p.budget.omitted.summary).toBe(1);
  for (const view of ["minimal", "default", "full"] as const) {
    const projected = JSON.parse(formatRecallPacket(p, view).json);
    expect(projected.serializedBytes).toBe(Buffer.byteLength(JSON.stringify(projected)));
    expect(projected.serializedBytes).toBeLessThanOrEqual(4096);
  }
});

it.each([31999, 32000, 32001])("T3.4 only advertises usable MCP retries at %s", async size => {
  await wrap("word ".repeat(size - 5));
  const packet = await recall({ budget: 2 });
  expect(packet.budget.required).toBe(size);
  expect(packet.budget.retry?.budget).toBe(Math.min(size, 32000));
  expect(() => normalizeMcpMemoryRecallInput(packet.budget.retry)).not.toThrow();
  if (size > 32000) expect(packet.budget.cliRetry?.budget).toBe(size);
});

it.each([1, 2])("T3.1 refuses to recreate a lost checkpoint before day %i", async day => {
  const payload = { ...input("first"), createdAt: "2026-10-01T01:00:00Z" };
  const a = await runMemoryWrap(cwd, payload);
  const b = await runMemoryWrap(cwd, { ...payload, summary: "second", createdAt: "2026-10-0" + day + "T01:00:00Z" });
  await rm(file(a.sessionPath));
  await expect(runMemoryWrap(cwd, payload)).rejects.toThrow();
  expect((await recall()).latestSessionId).toBe(b.sessionId);
  expect((await readLedgerEvents(cwd)).filter(e => e.eventType === "memory.wrap")).toHaveLength(2);
});

it("T3.1 checks wrap provenance and duplicate IDs across days", async () => {
  const payload = { ...input("save"), createdAt: "2026-10-01T01:00:00Z" };
  const { sessionId } = await runMemoryWrap(cwd, payload);
  const ledger = eventLedgerFilePath(cwd, payload.createdAt);
  const original = await readFile(ledger, "utf8");
  const event = (await readLedgerEvents(cwd)).find(e => e.eventType === "memory.wrap")!;
  for (const edit of [{ sourceHeadSha: null }, { recordedAt: "2026-10-01T02:00:00Z" }, { nextActions: ["other"] },
    { provenance: { ...event.provenance, outputRefs: [] } }, { provenance: { ...event.provenance, operation: "other" } }]) {
    await writeFile(ledger, JSON.stringify({ ...event, ...edit }) + "\n");
    await expect(recall({ sessionId })).rejects.toMatchObject({ code: "MEMORY_SESSION_INVALID" });
  }
  await writeFile(ledger, original);
  await writeFile(eventLedgerFilePath(cwd, "2026-10-02"), original);
  await expect(recall({ sessionId })).rejects.toMatchObject({ code: "MEMORY_SESSION_INVALID" });
  await expect(runMemoryWrap(cwd, payload)).rejects.toThrow();
});

it("T3.1 hashes actual legacy bytes and keeps corrupt retry errors private", async () => {
  const payload = { ...input("save"), createdAt: "2026-10-01T01:00:00Z" };
  const result = await runMemoryWrap(cwd, payload);
  const session = file(result.sessionPath);
  const { decisionRefs, ...raw } = JSON.parse(await readFile(session, "utf8"));
  await writeFile(session, "PRIVATE_FIXTURE");
  for (const dry of [true, false]) await expect(runMemoryWrap(cwd, payload, dry)).rejects.toThrow(/무결성/);
  await rm(session);
  await rm(eventLedgerFilePath(cwd, payload.createdAt));
  const bytes = JSON.stringify({ ...raw, sessionId: raw.sessionId.replace("-v3-", "-") });
  await writeFile(session.replace("-v3-", "-"), bytes);
  expect((await runMemoryWrap(cwd, payload)).sessionDigest).toBe(createHash("sha256").update(bytes).digest("hex"));
});

it("T3.2 detects a review change before budgeting", async () => {
  const { artifactIds } = await capture(1);
  await runMemoryWrap(cwd, { ...input("save"), artifactRefs: artifactIds });
  const limited = await recall({ budget: 2 });
  await reviewArtifacts(cwd, { updates: [{ artifactId: artifactIds[0], nextStatus: "reviewed" }] });
  expect((await recall(limited.budget.retry)).evidence.changes).toEqual(["candidates"]);
});

it("T3.4 rejects impossible or malformed caps and avoids repeating a capped retry", async () => {
  for (const maxBytes of [null, false, "", "1", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => normalizeMcpMemoryRecallInput({ goal, maxBytes })).toThrow();
  }
  await expect(recall({ maxBytes: 1 })).rejects.toThrow(/maxBytes/);
  await wrap("word ".repeat(32005));
  const capped = await recall({ budget: 32000 });
  expect(capped.budget.retry).toBeUndefined();
  expect(capped.budget.cliRetry?.budget).toBe(capped.budget.required);
});

it("T3.2 detects a changed observation even when the stored source version is unchanged", async () => {
  const { artifactIds } = await capture(1);
  await runMemoryWrap(cwd, { ...input("save"), artifactRefs: artifactIds });
  const limited = await recall({ budget: 2 });
  const artifact = path.join(resolveRagitPaths(cwd).sessionArtifactsDir, artifactIds[0] + ".json");
  const raw = JSON.parse(await readFile(artifact, "utf8"));
  await writeFile(artifact, JSON.stringify({ ...raw, text: "checkout failure with a different explanation" }));
  expect((await recall(limited.budget.retry)).evidence.changes).toContain("candidates");
});

it("T3.2 labels goal observations and narrows a pinned retry without widening explicit scope", async () => {
  const { sessionId } = await wrap("start");
  await capture(1);
  const auto = await recall();
  expect(auto.evidence.scope).toBe("goal");
  expect(auto.retrievedHits.length).toBeGreaterThan(0);
  const limited = await recall({ budget: 2 });
  const retry = await recall(limited.budget.retry);
  expect(retry.latestSessionId).toBe(sessionId);
  expect(retry.evidence.scope).toBe("session");
  expect(retry.evidence.changes).toContain("scope");
  expect(retry.retrievedHits).toEqual([]);
});

it("T3.3 respects CRLF policy without normalizing the committed bytes", async () => {
  await mkdir(file("docs/adr"), { recursive: true });
  git("config", "core.autocrlf", "false");
  const doc = "---\r\ntype: adr\r\nid: windows\r\n---\r\n# Checkout\r\n## Decision\r\nRetry checkout\r\n";
  await writeFile(file("docs/adr/rule.md"), doc);
  await writeFile(file("docs/adr/expired.md"), doc.replace("windows", "expired\r\nvalidUntil: 2000-01-01"));
  git("add", "docs");
  git("commit", "-qm", "CRLF policies");
  await runIngest(cwd, { all: true });
  await wrap("policies");
  const packet = await recall();
  expect(packet.relatedDecisions.map(d => d.id)).toEqual(["windows"]);
  expect(packet.relatedDecisions[0].source?.hash).toBe(createHash("sha256").update(doc).digest("hex"));
}, 30000);

it("T3.4 retains small actions when the complete packet exceeds the cap by just one byte", async () => {
  await wrap("x".repeat(2800));
  const full = await recall({ maxBytes: 8000 });
  for (const delta of [1, 200]) {
    const bounded = await recall({ maxBytes: full.serializedBytes - delta });
    expect(bounded.summary).toBeNull();
    expect(bounded.constraints).toEqual(["keep receipts"]);
    expect(bounded.nextActions).toEqual(["retry"]);
    expect(bounded.serializedBytes).toBeLessThanOrEqual(full.serializedBytes - delta);
  }
});

it("T3.4 spends freed units on smaller citations after a byte rejection", async () => {
  await mkdir(file("docs/spec"), { recursive: true });
  await writeFile(file("docs/spec/large.md"), "# checkout\ncheckout " + "x".repeat(6000));
  await writeFile(file("docs/spec/small.md"), "# test\nquick checkout\n");
  git("add", "docs");
  git("commit", "-qm", "unit and byte limits");
  await runIngest(cwd, { all: true });
  const { packet } = await recallMemory(cwd, "checkout", { budget: 4, maxBytes: 2900 });
  expect(packet.retrievedHits.map(hit => hit.path)).toEqual(["docs/spec/small.md"]);
  expect(packet.budget.used).toBe(4);
  expect(packet.serializedBytes).toBeLessThanOrEqual(2900);
}, 30000);

it("T3.4 keeps the small fields when retry metadata makes the summary unaffordable", async () => {
  const goal = "resume checkout";
  await runMemoryWrap(cwd, { ...input("x".repeat(570)), goal, constraints: ["stable"] });
  for (const maxBytes of [1848, 1849, 1863]) {
    const { packet } = await recallMemory(cwd, goal, { maxBytes });
    expect(packet.constraints).toEqual(["stable"]);
    expect(packet.nextActions).toEqual(["retry"]);
    expect(packet.serializedBytes).toBeLessThanOrEqual(maxBytes);
  }
});

it("T3.2 flags an expired working decision on retry even at the same HEAD", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-01T01:00:00Z"));
  try {
    const { sessionId } = await runMemoryWrap(cwd, { ...input("save"), decisions: [
      { id: "policy", title: "Checkout", summary: "One attempt", validUntil: "2026-10-02" },
    ] });
    const small = await recall({ budget: 2, sessionId });
    now.mockReturnValue(Date.parse("2026-10-03T01:00:00Z"));
    const repeated = await recall(small.budget.retry);
    expect(repeated.relatedDecisions).toEqual([]);
    expect(repeated.evidence.changes).toEqual(["candidates"]);
  } finally {
    now.mockRestore();
  }
});
