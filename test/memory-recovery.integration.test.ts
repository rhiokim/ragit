import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { eventLedgerFilePath, readLedgerEvents } from "../src/core/event-ledger.js";
import { loadLatestSessionWrap, loadWorkingMemoryState, loadOpenLoopRegistry, promoteMemory, recallMemory, runMemoryWrap } from "../src/core/memory.js";
import { resolveRagitPaths } from "../src/core/project.js";
import { withStoreWriteLock } from "../src/core/store-write-lock.js";
import { batch, clearFixtureLock, interruptMemory } from "./memory-crash-fixture.js";

const goal = "resume checkout";
const wrap = (day: number, task = goal) => ({
  goal: task, summary: "checkpoint " + day, nextActions: ["check " + day],
  constraints: [], decisions: [], openLoops: [], promotionCandidates: [],
  createdAt: "2026-01-0" + day + "T00:00:00.000Z",
});
let cwd: string;
const file = (target: string) => path.resolve(cwd, target);
const json = async (target: string) => JSON.parse(await readFile(file(target), "utf8"));
const events = async (type: string) => (await readLedgerEvents(cwd)).filter(event => event.eventType === type);
beforeEach(async () => {
  cwd = await mkdtemp(path.join(tmpdir(), "ragit-t2-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd });
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "base"], { cwd });
});
afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });

it.each(["session", "open-loops.json", "current.json", "ledger"])("T2.1 retries a wrap interrupted at %s", async boundary => {
  const first = await runMemoryWrap(cwd, wrap(1));
  const preview = await runMemoryWrap(cwd, wrap(2), true);
  interruptMemory(cwd, "runMemoryWrap", wrap(2), boundary === "session" ? path.basename(preview.sessionPath) : boundary);
  const { sessionId } = preview;
  const auto = (await recallMemory(cwd, goal)).packet;
  if (boundary !== "ledger") {
    expect(auto.latestSessionId).toBe(first.sessionId);
    await expect(recallMemory(cwd, goal, { sessionId })).rejects.toMatchObject({ code: "MEMORY_SESSION_NOT_FOUND" });
  } else expect(auto.latestSessionId).toBe(sessionId);
  await expect(runMemoryWrap(cwd, wrap(2))).rejects.toMatchObject({ code: "STORE_WRITE_LOCK_STALE" });
  await clearFixtureLock(cwd);
  const retry = await runMemoryWrap(cwd, wrap(2));
  expect(retry.sessionId).toBe(sessionId);
  expect((await json(retry.currentPath)).latestSessionId).toBe(sessionId);
  expect((await json(retry.openLoopsPath)).latestSessionId).toBe(sessionId);
  for (const options of [{}, { sessionId }]) expect((await recallMemory(cwd, goal, options)).packet.summary).toBe("checkpoint 2");
  const later = await runMemoryWrap(cwd, wrap(3));
  await runMemoryWrap(cwd, wrap(2));
  expect((await json(retry.currentPath)).latestSessionId).toBe(later.sessionId);
  expect((await events("memory.wrap")).filter(e => e.sessionId === sessionId)).toHaveLength(1);
  expect((await readdir(cwd, { recursive: true })).filter(p => p.endsWith(".tmp"))).toEqual([]);
}, 20000);

it.each(["keep-retry.md", "keep-receipts.md", "index.json", "ledger"])("T2.2 recovers promotion at %s", async boundary => {
  interruptMemory(cwd, "promoteMemory", batch, boundary);
  await clearFixtureLock(cwd);
  const retry = await promoteMemory(cwd, batch);
  expect(retry.createdFiles).toEqual(["docs/adr/keep-retry.md", "docs/adr/keep-receipts.md"]);
  expect((await readdir(file("docs/adr"))).sort()).toEqual(["keep-receipts.md", "keep-retry.md"]);
  expect((await json(resolveRagitPaths(cwd).docsIndexPath)).entries).toHaveLength(2);
  expect(await events("memory.promote")).toHaveLength(1);
  expect((await recallMemory(cwd, goal)).packet.relatedDecisions).toEqual([]);
}, 20000);

it("T2.2 refuses to overwrite edits or replan on top of a conflict", async () => {
  interruptMemory(cwd, "promoteMemory", batch, "index.json");
  await clearFixtureLock(cwd);
  const target = file("docs/adr/keep-retry.md");
  await writeFile(target, "external");
  await expect(promoteMemory(cwd, batch)).rejects.toThrow();
  expect(await readFile(target, "utf8")).toBe("external");
  expect((await readdir(file("docs/adr"))).some(f => f.includes("-2.md"))).toBe(false);
});

it.each(["current", "unrelated", "shape"])("T2.3 isolates invalid %s while retaining explicit errors", async which => {
  const one = await runMemoryWrap(cwd, wrap(1));
  const other = await runMemoryWrap(cwd, wrap(2, "other"));
  const target = file(which === "current" ? one.currentPath : other.sessionPath);
  const invalid = which === "shape" ? '{"goal":42}' : '{"private-fixture"';
  await writeFile(target, invalid);
  const { packet } = await recallMemory(cwd, goal);
  expect(packet.latestSessionId).toBe(one.sessionId);
  expect(packet.warnings.join(" ")).toMatch(/손상|형식/);
  expect(JSON.stringify(packet)).not.toContain("private-fixture");
  expect(await readFile(target, "utf8")).toBe(invalid);
  await writeFile(file(one.sessionPath), invalid);
  await expect(recallMemory(cwd, goal, { sessionId: one.sessionId })).rejects.toMatchObject({ code: "MEMORY_SESSION_INVALID" });
  expect((await recallMemory(cwd, goal)).packet.latestSessionId).toBeNull();
});

it("T2.3 propagates I/O failures", async () => {
  const a = await runMemoryWrap(cwd, wrap(1));
  await rm(file(a.currentPath));
  await mkdir(file(a.currentPath));
  await expect(recallMemory(cwd, goal)).rejects.toMatchObject({ code: "EISDIR" });
});

it("T2.4 pins the automatic budget retry across a newer wrap", async () => {
  const first = await runMemoryWrap(cwd, wrap(1));
  const { packet } = await recallMemory(cwd, goal, { budget: 2 });
  const retry = packet.budget.retry;
  expect(retry).toEqual({ goal, sessionId: first.sessionId, budget: packet.budget.required,
    evidence: { scope: packet.evidence.scope, headSha: first.sourceHeadSha, fingerprint: packet.evidence.fingerprint } });
  expect(packet.warnings.join(" ")).toContain("--session-id " + first.sessionId);
  await runMemoryWrap(cwd, wrap(2));
  expect((await recallMemory(cwd, goal)).packet.summary).toBe("checkpoint 2");
  expect((await recallMemory(cwd, goal, retry)).packet.summary).toBe("checkpoint 1");
  expect((await recallMemory(cwd, goal)).packet.budget.retry).toBeUndefined();
});

it("audit: excludes unfinished projections from the recovery view and blocks ingest", async () => {
  await runMemoryWrap(cwd, wrap(1));
  const preview = await runMemoryWrap(cwd, wrap(2), true);
  interruptMemory(cwd, "runMemoryWrap", wrap(2), "current.json");
  await clearFixtureLock(cwd);
  expect((await loadWorkingMemoryState(cwd))?.latestSessionId).not.toBe(preview.sessionId);
  expect((await loadLatestSessionWrap(cwd))?.sessionId).not.toBe(preview.sessionId);
  expect((await loadOpenLoopRegistry(cwd))?.latestSessionId).not.toBe(preview.sessionId);
  await expect(withStoreWriteLock(cwd, { command: "ingest" }, async () => true))
    .rejects.toMatchObject({ code: "MEMORY_RECOVERY_REQUIRED" });
  await runMemoryWrap(cwd, wrap(2));
});

it("audit: refuses to acknowledge a partial ledger line", async () => {
  interruptMemory(cwd, "runMemoryWrap", wrap(1), "ledger");
  await clearFixtureLock(cwd);
  const ledger = eventLedgerFilePath(cwd, wrap(1).createdAt);
  const complete = await readFile(ledger);
  await writeFile(ledger, complete.subarray(0, 86));
  await expect(runMemoryWrap(cwd, wrap(1))).rejects.toMatchObject({ code: "MEMORY_RECOVERY_REQUIRED" });
  expect(await readFile(ledger)).toEqual(complete.subarray(0, 86));
  expect(await readFile(resolveRagitPaths(cwd).memoryJournalPath, "utf8")).toBeTruthy();
  await writeFile(ledger, complete);
  await runMemoryWrap(cwd, wrap(1));
  expect(await events("memory.wrap")).toHaveLength(1);
});

it.each([true,false])("audit: replays promotion with equivalent explicit HEAD after intervening wrap=%s", async intervening => {
  interruptMemory(cwd, "promoteMemory", batch, "ledger");
  await clearFixtureLock(cwd);
  if (intervening) await runMemoryWrap(cwd, wrap(1));
  const sourceHeadSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
  const result = await promoteMemory(cwd, { ...batch, sourceHeadSha });
  expect(result.createdFiles).toEqual(["docs/adr/keep-retry.md", "docs/adr/keep-receipts.md"]);
  expect(await events("memory.promote")).toHaveLength(1);
});

it("audit: a crash during staging recovers only its own temporary file", async () => {
  await mkdir(file("docs/adr"), { recursive: true });
  await writeFile(file("docs/adr/unrelated.tmp"), "keep");
  interruptMemory(cwd, "promoteMemory", batch, "staging");
  await clearFixtureLock(cwd);
  await promoteMemory(cwd, batch);
  expect((await readdir(file("docs/adr"))).sort()).toEqual(["keep-receipts.md", "keep-retry.md", "unrelated.tmp"]);
});

it("audit: never returns unvalidated nested fields or suggests an unreadable session", async () => {
  const prior = await runMemoryWrap(cwd, wrap(1));
  const current = await runMemoryWrap(cwd, { ...wrap(2), decisions: [{ id: "d", title: "Keep", summary: "Safe" }] });
  const invalid = await json(current.currentPath);
  invalid.decisions[0].rationale = { raw: "PRIVATE_FIXTURE" };
  await writeFile(file(current.currentPath), JSON.stringify(invalid));
  const result = await recallMemory(cwd, goal);
  expect(result.json).not.toContain("PRIVATE_FIXTURE");
  expect(result.packet.warnings.join(" ")).toMatch(/손상|형식/);
  delete invalid.decisions[0].rationale;
  await writeFile(file(current.currentPath), JSON.stringify(invalid));
  await writeFile(file(current.sessionPath), "{");
  const limited = await recallMemory(cwd, goal, { budget: 2 });
  expect(limited.packet.budget.retry?.sessionId).toBe(prior.sessionId);
});

it("audit: an uncommitted session is hidden while a recovery rolls it back", async () => {
  const prior = await runMemoryWrap(cwd, wrap(1));
  const next = await runMemoryWrap(cwd, wrap(2), true);
  interruptMemory(cwd, "runMemoryWrap", wrap(2), "current.json");
  await clearFixtureLock(cwd);
  const fs = await import("node:fs/promises");
  const original = fs.default.readFile;
  const { syncBuiltinESMExports } = await import("node:module");
  let raced = false;
  try {
    fs.default.readFile = (async (...args: Parameters<typeof original>) => {
      const data = await original(...args);
      if (!raced && args[0] === file(next.sessionPath)) {
        raced = true;
        await promoteMemory(cwd, batch);
      }
      return data;
    }) as typeof original;
    syncBuiltinESMExports();
    await expect(recallMemory(cwd, goal, { sessionId: next.sessionId })).rejects.toMatchObject({ code: "MEMORY_SESSION_NOT_FOUND" });
  } finally {
    fs.default.readFile = original;
    syncBuiltinESMExports();
  }
  expect(raced).toBe(true);
  expect((await recallMemory(cwd, goal)).packet.latestSessionId).toBe(prior.sessionId);
});

it.each(["event","backup"])("audit: corrupt journal %s must not trigger destructive recovery", async kind => {
  await runMemoryWrap(cwd, wrap(1));
  if (kind === "event") interruptMemory(cwd, "promoteMemory", batch, "ledger");
  else interruptMemory(cwd, "runMemoryWrap", wrap(2), "current.json");
  await clearFixtureLock(cwd);
  const paths = resolveRagitPaths(cwd);
  const j = await json(paths.memoryJournalPath);
  if (kind === "event") j.event.digest = "oops";
  else j.changes.at(-1).previous = "%%";
  await writeFile(paths.memoryJournalPath, JSON.stringify(j));
  const target = kind === "event" ? file("docs/adr/keep-retry.md") : path.join(paths.memoryWorkingDir, "current.json");
  const bytes = await readFile(target);
  await expect(runMemoryWrap(cwd, wrap(3))).rejects.toMatchObject({ code: "MEMORY_RECOVERY_REQUIRED" });
  expect(await readFile(target)).toEqual(bytes);
});

it("audit: refuses a fresh append to an unterminated ledger and rolls back the new session", async () => {
  const first = await runMemoryWrap(cwd, wrap(1));
  const next = { ...wrap(2), createdAt: wrap(1).createdAt };
  const ledger = eventLedgerFilePath(cwd, next.createdAt);
  const partial = await readFile(ledger, "utf8") + '{"eventId":"incomplete"';
  await writeFile(ledger, partial);
  await expect(runMemoryWrap(cwd, next)).rejects.toThrow();
  expect((await json(first.currentPath)).latestSessionId).toBe(first.sessionId);
  expect(await readFile(ledger, "utf8")).toBe(partial);
});

it("audit: a changed ledger is not evidence that published documents can be deleted", async () => {
  interruptMemory(cwd, "promoteMemory", batch, "ledger");
  await clearFixtureLock(cwd);
  const dir = resolveRagitPaths(cwd).eventDir;
  const ledger = path.join(dir, (await readdir(dir))[0]);
  await writeFile(ledger, '{"external":true}\n');
  await expect(runMemoryWrap(cwd, wrap(1))).rejects.toMatchObject({ code: "MEMORY_RECOVERY_REQUIRED" });
  expect(await readFile(file("docs/adr/keep-retry.md"), "utf8")).toContain("Keep retry");
});

it("audit: consumes a committed promotion replay once and previews it without mutation", async () => {
  interruptMemory(cwd, "promoteMemory", batch, "ledger");
  await clearFixtureLock(cwd);
  const journal = resolveRagitPaths(cwd).memoryJournalPath;
  const bytes = await readFile(journal);
  const planned = ["docs/adr/keep-retry.md", "docs/adr/keep-receipts.md"];
  expect((await promoteMemory(cwd, batch, true)).plannedFiles).toEqual(planned);
  expect(await readFile(journal)).toEqual(bytes);
  await runMemoryWrap(cwd, wrap(1));
  expect((await promoteMemory(cwd, batch, true)).plannedFiles).toEqual(planned);
  expect((await promoteMemory(cwd, batch)).createdFiles).toEqual(planned);
  const next = await promoteMemory(cwd, batch, true);
  expect(next.plannedFiles[0]).toBe("docs/adr/keep-retry-2.md");
  expect((await promoteMemory(cwd, batch)).createdFiles).toEqual(next.plannedFiles);
});

it("audit: a CRLF ledger retains a completed wrap", async () => {
  const first = await runMemoryWrap(cwd, wrap(1), true);
  interruptMemory(cwd, "runMemoryWrap", wrap(1), "ledger");
  await clearFixtureLock(cwd);
  const ledger = eventLedgerFilePath(cwd, wrap(1).createdAt);
  await writeFile(ledger, (await readFile(ledger, "utf8")).replaceAll("\n", "\r\n"));
  await promoteMemory(cwd, batch);
  expect((await json(first.sessionPath)).sessionId).toBe(first.sessionId);
});

it("audit: rechecks the projection after staging its rollback", async () => {
  const prior = await runMemoryWrap(cwd, wrap(1));
  interruptMemory(cwd, "runMemoryWrap", wrap(2), "current.json");
  await clearFixtureLock(cwd);
  const fs = await import("node:fs/promises");
  const original = fs.default.writeFile;
  const { syncBuiltinESMExports } = await import("node:module");
  let raced = false;
  try {
    fs.default.writeFile = async (...args: Parameters<typeof original>) => {
      await original(...args);
      if (!raced && String(args[0]).endsWith(".tmp")) {
        raced = true;
        await original(file(prior.currentPath), "concurrent edit");
      }
    };
    syncBuiltinESMExports();
    await expect(promoteMemory(cwd, batch)).rejects.toMatchObject({ code: "MEMORY_RECOVERY_REQUIRED" });
  } finally {
    fs.default.writeFile = original;
    syncBuiltinESMExports();
  }
  expect(raced).toBe(true);
  expect(await readFile(file(prior.currentPath), "utf8")).toBe("concurrent edit");
});

it("audit: refuses replay when the published index no longer covers the documents", async () => {
  interruptMemory(cwd, "promoteMemory", batch, "ledger");
  await clearFixtureLock(cwd);
  const target = resolveRagitPaths(cwd).docsIndexPath;
  const before = await readFile(target);
  const edited = '{"entries":[]}';
  await writeFile(target, edited);
  await expect(promoteMemory(cwd, batch)).rejects.toMatchObject({ code: "MEMORY_RECOVERY_REQUIRED" });
  expect(await readFile(target, "utf8")).toBe(edited);
  await writeFile(target, before);
  expect((await promoteMemory(cwd, batch)).createdFiles).toHaveLength(2);
  expect(await events("memory.promote")).toHaveLength(1);
});
