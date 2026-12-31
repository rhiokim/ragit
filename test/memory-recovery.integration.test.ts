import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { eventLedgerFilePath, readLedgerEvents } from "../src/core/event-ledger.js";
import { promoteMemory, recallMemory, runMemoryWrap } from "../src/core/memory.js";
import { resolveRagitPaths } from "../src/core/project.js";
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
