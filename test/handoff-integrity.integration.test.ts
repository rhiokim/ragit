import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { eventLedgerFilePath, readLedgerEvents } from "../src/core/event-ledger.js";
import { recallMemory, runMemoryWrap } from "../src/core/memory.js";

const goal = "restore checkout";
const input = (summary: string) => ({ goal, summary, constraints: ["keep receipts"], decisions: [],
  nextActions: ["retry"], openLoops: [], promotionCandidates: [] });
let cwd: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const file = (name: string) => path.join(cwd, name);
const wrap = (summary: string) => runMemoryWrap(cwd, input(summary));
const recall = async (options?: Parameters<typeof recallMemory>[2]) => (await recallMemory(cwd, goal, options)).packet;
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
  const raw = JSON.parse(await readFile(session, "utf8"));
  await writeFile(session, "PRIVATE_FIXTURE");
  for (const dry of [true, false]) await expect(runMemoryWrap(cwd, payload, dry)).rejects.toThrow(/무결성/);
  await rm(session);
  await rm(eventLedgerFilePath(cwd, payload.createdAt));
  const bytes = JSON.stringify({ ...raw, sessionId: raw.sessionId.replace("-v3-", "-") });
  await writeFile(session.replace("-v3-", "-"), bytes);
  expect((await runMemoryWrap(cwd, payload)).sessionDigest).toBe(createHash("sha256").update(bytes).digest("hex"));
});
