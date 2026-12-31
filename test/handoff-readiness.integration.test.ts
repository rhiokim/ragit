import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { interruptMemory } from "./memory-crash-fixture.js";
import { eventLedgerFilePath } from "../src/core/event-ledger.js";
import { normalizeSessionWrapInput, recallMemory, runMemoryWrap } from "../src/core/memory.js";

const watchWholeReads = () => {
  const reads = vi.spyOn(fs, "readFile");
  syncBuiltinESMExports();
  return () => reads.mock.calls.map(args => String(args[0]));
};

const goal = "restore checkout";
let cwd: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const input = (extra: object = {}) => normalizeSessionWrapInput({
  goal, summary: "ready", constraints: [], openLoops: [], decisions: [], nextActions: ["retry"], ...extra,
});
const wrap = (extra?: object) => runMemoryWrap(cwd, input(extra));
const recall = async (args?: Parameters<typeof recallMemory>[2]) => (await recallMemory(cwd, goal, args)).packet;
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
