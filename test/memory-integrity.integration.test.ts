import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, beforeEach, describe, expect, it } from "vitest";
import { listArtifactRecords, reviewArtifacts, sessionMaterialize } from "../src/core/artifacts.js";
import { defaultConfig, writeConfig } from "../src/core/config.js";
import { eventLedgerFilePath, readLedgerEvents } from "../src/core/event-ledger.js";
import { runIngest } from "../src/core/ingest.js";
import {
  formatRecallPacket, loadLatestSessionWrap, loadWorkingMemoryState,
  normalizePromotionBatchInput, normalizeSessionWrapInput, promoteMemory, recallMemory, runMemoryWrap,
} from "../src/core/memory.js";
import type { SessionWrapInput } from "../src/core/memoryTypes.js";
import { withMemoryWrite } from "../src/core/memory-write.js";
import { ensureRagitStructure, resolveRagitPaths } from "../src/core/project.js";

const goal = "restore payments";
const createdAt = "2026-08-10T12:00:00.123Z";
const wrap = (summary: string): SessionWrapInput => ({
  goal, summary, createdAt, constraints: [], decisions: [], openLoops: [], nextActions: [], promotionCandidates: [],
});
const decision = { kind: "decision" as const, title: "Keep retry", summary: "Retry once" };
let cwd: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const files = async (dir: string) => (await readdir(dir).catch((error) => {
  if (error.code === "ENOENT") return [];
  throw error;
})).sort();
const capture = async () => {
  await sessionMaterialize(cwd, {
    goal, createdAt,
    turns: [{ role: "user", turnId: "t1", content: "Please keep answers concise for payments.", createdAt }],
    toolTraces: [{ traceId: "t2", title: "Payments failed", command: "test", error: "Error: payments regression", createdAt }],
  });
  const records = await listArtifactRecords(cwd);
  const feedback = records.find((record) => record.kind === "feedback")!;
  const failure = records.find((record) => record.kind === "failure")!;
  await reviewArtifacts(cwd, { updates: [{ artifactId: feedback.artifactId, nextStatus: "reviewed" }] });
  return { feedbackId: feedback.artifactId, failureId: failure.artifactId };
};

const capturedEvidence = ({ feedbackId, failureId }: Awaited<ReturnType<typeof capture>>) =>
  expect.arrayContaining([
    expect.objectContaining({ artifactId: feedbackId, artifactKind: "feedback", artifactStatus: "reviewed" }),
    expect.objectContaining({ artifactId: failureId, artifactKind: "failure", artifactStatus: "captured" }),
  ]);

describe("memory integrity", () => {
  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), "ragit-memory-integrity-"));
    git("init", "-b", "main");
    git("config", "user.name", "test");
    git("config", "user.email", "test@example.com");
  });
  afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });

  it("P1-1 keeps captured failures and reviewed feedback as evidence during degraded recall", async () => {
    const evidence = await capture();
    const { packet } = await recallMemory(cwd, goal);
    for (const view of ["minimal", "default", "full"] as const) {
      const { json, markdown } = formatRecallPacket(packet, view);
      expect(JSON.parse(json).retrievedHits).toEqual(capturedEvidence(evidence));
      expect(markdown).toContain("[feedback/reviewed]");
      expect(markdown).toContain("[failure/captured]");
    }
    expect(packet.relatedDecisions).toEqual([]);
  });

  it("P1-1 selects only real ADR decisions, preserving explicit working decisions", async () => {
    const adr = path.join(cwd, "docs/adr");
    await mkdir(adr, { recursive: true });
    await writeFile(path.join(adr, "README.md"), "---\ntype: adr\n---\n## Decision\nHow to write an ADR.");
    await writeFile(path.join(adr, "retry.md"), "---\ntype: adr\n---\n# Retry\n## Context\nPayments time out.\n## Decision\nRetry payments once.\n## Consequences\nMore traffic.");
    await writeFile(path.join(adr, "other.md"), "---\ntype: spec\n---\n## Decision\nSpec only.");
    git("add", "docs");
    git("commit", "-qm", "seed");
    await runIngest(cwd, { all: true });
    const evidence = await capture();
    await runMemoryWrap(cwd, { ...wrap("reviewed"), decisions: [{ id: "w", title: "Working", summary: "Keep receipts." }] });
    const { packet } = await recallMemory(cwd, goal);
    expect(packet.retrievedHits).toEqual(capturedEvidence(evidence));
    expect(packet.relatedDecisions).toMatchObject([
      { id: "w", summary: "Keep receipts." },
      { id: "docs/adr/retry.md", summary: "Retry payments once." },
    ]);
    expect(packet.retrievedHits.some((hit) => hit.path.endsWith("README.md"))).toBe(true);
  }, 20_000);

  it("P1-2 exposes only the selected, masked progress in every view", async () => {
    const selected = await runMemoryWrap(cwd, wrap("Adapter complete. token=sk-abcdefghijklmnopqrstuvwxyz123456"));
    await runMemoryWrap(cwd, { ...wrap("Other work"), goal: "unrelated", createdAt: "2026-08-11T00:00:00Z" });
    const { packet } = await recallMemory(cwd, goal);
    expect(packet.latestSessionId).toBe(selected.sessionId);
    for (const view of ["minimal", "default", "full"] as const) {
      const { json, markdown } = formatRecallPacket(packet, view);
      expect(JSON.parse(json).summary).toContain("Adapter complete.");
      expect(markdown).toContain("Adapter complete.");
      expect(json + markdown).not.toMatch(/Other work|abcdefghijklmnopqrstuvwxyz123456/);
    }
    expect((await recallMemory(cwd, "missing")).packet).toMatchObject({ summary: null });
  });

  it("P1-3 preserves same-second and same-timestamp wraps and makes retries harmless", async () => {
    const first = await runMemoryWrap(cwd, wrap("first"));
    const second = await runMemoryWrap(cwd, { ...wrap("second"), createdAt: "2026-08-10T12:00:00.987Z" });
    const third = await runMemoryWrap(cwd, { ...wrap("third"), createdAt: "2026-08-10T12:00:00.987Z" });
    expect(new Set([first.sessionId, second.sessionId, third.sessionId]).size).toBe(3);
    expect(JSON.parse(await readFile(path.join(cwd, first.sessionPath), "utf8")).summary).toBe("first");
    expect((await runMemoryWrap(cwd, wrap("first"))).sessionId).toBe(first.sessionId);
    expect((await loadWorkingMemoryState(cwd))?.summary).toBe("third");
    expect((await loadLatestSessionWrap(cwd))?.sessionId).toBe(third.sessionId);
    expect((await readLedgerEvents(cwd)).filter((event) => event.eventType === "memory.wrap")).toHaveLength(3);
  });

  it("P1-3 rejects omitted or malformed state before writing and permits explicit clearing", async () => {
    const payload = wrap("start");
    const { constraints: _omitted, ...missing } = payload;
    for (const invalid of [
      missing, { ...payload, constraints: "bad" }, { ...payload, nextActions: ["ok", 1] },
      { ...payload, openLoops: null }, { ...payload, decisions: {} }, { ...payload, promotionCandidates: false },
      { ...payload, createdAt: "" }, { ...payload, createdAt: "not-a-date" },
      { ...payload, openLoops: [{ title: "x", nextAction: "y", status: "typo" }] },
    ]) expect.soft(() => normalizeSessionWrapInput(invalid)).toThrow();
    expect(normalizeSessionWrapInput(payload).constraints).toEqual([]);
    await expect(runMemoryWrap(cwd, { ...payload, createdAt: "bad" })).rejects.toThrow();
    expect(await files(cwd)).toEqual([".git"]);
  });

  it("P1-3 previews without bootstrapping and clears fields only on explicit apply", async () => {
    const input = { ...wrap("started"), constraints: ["active"], nextActions: ["continue"] };
    const preview = await runMemoryWrap(cwd, input, true);
    expect(await files(cwd)).toEqual([".git"]);
    expect((await runMemoryWrap(cwd, input)).sessionPath).toBe(preview.sessionPath);
    await expect(runMemoryWrap(cwd, { ...input, createdAt: "2026-02-31T00:00:00Z" })).rejects.toThrow();
    expect((await loadWorkingMemoryState(cwd))?.constraints).toEqual(["active"]);
    await runMemoryWrap(cwd, wrap("cleared"));
    expect(await loadWorkingMemoryState(cwd)).toMatchObject({ constraints: [], nextActions: [] });
  });

  it("P1-3 leaves prior session, current state and ledger intact on projection failure", async () => {
    const paths = resolveRagitPaths(cwd);
    await runMemoryWrap(cwd, wrap("before"));
    const previous = await files(paths.memorySessionsDir);
    const events = await readLedgerEvents(cwd);
    const registry = path.join(paths.memoryWorkingDir, "open-loops.json");
    await rm(registry);
    await mkdir(registry);
    await expect(runMemoryWrap(cwd, { ...wrap("after"), createdAt: "2026-08-11T12:00:00Z" })).rejects.toThrow();
    expect.soft(await files(paths.memorySessionsDir)).toEqual(previous);
    expect.soft((await loadWorkingMemoryState(cwd))?.summary).toBe("before");
    expect(await readLedgerEvents(cwd)).toEqual(events);
  });

  it.each([
    { group: "P1-3", command: "memory-wrap", first: "session.json", edited: "current.json" },
    { group: "P1-4", command: "memory-promote", first: "first.md", edited: "second.md" },
  ] as const)("$group preserves external edits, reports both failures and continues rollback", async ({
    command, first, edited,
  }) => {
    const firstPath = path.join(cwd, first);
    const editedPath = path.join(cwd, edited);
    const failure = new Error("operation failed after publishing");
    // Both byte sequences decode to U+FFFD. Rollback must compare the bytes on disk.
    const published = "\uFFFD";
    const external = Buffer.from([0xff]);
    if (command === "memory-wrap") await writeFile(editedPath, "previous");

    const error = await withMemoryWrite(cwd, command, async (write) => {
      await write.create(firstPath, "first");
      if (command === "memory-wrap") await write.replace(editedPath, published);
      else await write.create(editedPath, published);
      await writeFile(editedPath, external);
      throw failure;
    }).catch((cause: unknown) => cause);

    expect(await readFile(editedPath)).toEqual(external);
    assert(error instanceof AggregateError);
    expect(error.errors[0]).toBe(failure);
    expect(error.errors[1].message).toContain(editedPath);
    await expect(readFile(firstPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("P1-3 restores the exact previous bytes when a replacement rolls back", async () => {
    const target = path.join(cwd, "current.json");
    const original = Buffer.from([0xff, 0x0a]);
    await writeFile(target, original);
    const failure = new Error("abort replacement");
    await expect(withMemoryWrite(cwd, "memory-wrap", async (write) => {
      await write.replace(target, "updated");
      throw failure;
    })).rejects.toBe(failure);
    expect(await readFile(target)).toEqual(original);
  });

  it("P1-4 rejects a blocked second candidate without creating the first document", async () => {
    await ensureRagitStructure(cwd);
    const input = { promotionCandidates: [decision, {
      ...decision, title: "Blocked", consequences: ["-----BEGIN PRIVATE KEY-----", "AWS_SECRET_ACCESS_KEY=super-secret-value"],
    }] };
    for (const dry of [true, false]) await expect(promoteMemory(cwd, input, dry)).rejects.toThrow(/차단/);
    expect(await files(path.join(cwd, "docs/adr"))).toEqual([]);
    expect(await readLedgerEvents(cwd)).toEqual([]);
  });

  it("P1-4 reserves existing and duplicate titles identically for preview and apply", async () => {
    const adr = path.join(cwd, "docs/adr");
    await mkdir(adr, { recursive: true });
    await writeFile(path.join(adr, "keep-retry.md"), "original");
    const input = { promotionCandidates: [decision, { ...decision, summary: "Retry twice" }] };
    const preview = await promoteMemory(cwd, input, true);
    expect.soft(await files(cwd)).toEqual([".git", "docs"]);
    expect(preview.createdFiles).toEqual([]);
    const result = await promoteMemory(cwd, input);
    expect(result.createdFiles).toEqual(["docs/adr/keep-retry-2.md", "docs/adr/keep-retry-3.md"]);
    expect(preview.plannedFiles).toEqual(result.createdFiles);
    expect(await readFile(path.join(adr, "keep-retry.md"), "utf8")).toBe("original");
  });

  it("P1-4 rolls back new documents on a later filesystem error", async () => {
    await ensureRagitStructure(cwd);
    await mkdir(path.join(cwd, "docs"));
    await writeFile(path.join(cwd, "docs/plan"), "existing file");
    await expect(promoteMemory(cwd, { promotionCandidates: [decision, { ...decision, kind: "plan" }] })).rejects.toThrow();
    expect(await files(path.join(cwd, "docs/adr"))).toEqual([]);
    expect(await readFile(path.join(cwd, "docs/plan"), "utf8")).toBe("existing file");
    expect(await readLedgerEvents(cwd)).toEqual([]);
  });

  it("P1-4 restores the previous index if recording the promotion fails", async () => {
    await ensureRagitStructure(cwd);
    const { docsIndexPath } = resolveRagitPaths(cwd);
    await writeFile(docsIndexPath, '{"version":1,"entries":[]}\n');
    const before = await readFile(docsIndexPath, "utf8");
    await mkdir(eventLedgerFilePath(cwd, new Date().toISOString()), { recursive: true });
    await expect(promoteMemory(cwd, { promotionCandidates: [decision] })).rejects.toThrow(/EISDIR/);
    expect(await readFile(docsIndexPath, "utf8")).toBe(before);
    expect(await files(path.join(cwd, "docs/adr"))).toEqual([]);
  });

  it("P1-5 respects the configured root and normalizes the session alias consistently", async () => {
    await ensureRagitStructure(cwd);
    const config = defaultConfig();
    config.docs_authority.canonical_root = "knowledge";
    config.ingest.include.push("knowledge/**");
    await writeConfig(cwd, config);
    const input = { sessionId: "source", promotionCandidates: [decision] };
    expect(() => normalizePromotionBatchInput({ ...input, sourceSessionId: "other" })).toThrow();
    const result = await promoteMemory(cwd, normalizePromotionBatchInput(input));
    expect(result.createdFiles).toEqual(["knowledge/adr/keep-retry.md"]);
    expect(await readFile(path.join(cwd, result.createdFiles[0]), "utf8")).toMatch(/^source_session: "?source"?$/m);
    expect((await recallMemory(cwd, "retry")).packet.relatedDecisions).toEqual([]);
    git("add", "knowledge");
    git("commit", "-qm", "review retry");
    await runIngest(cwd, { all: true });
    const { packet } = await recallMemory(cwd, "retry");
    expect(packet.relatedDecisions).toMatchObject([
      { id: "knowledge/adr/keep-retry.md", summary: "Retry once" },
    ]);
  }, 20_000);

  it("P1-5 defers observations and reviewed references while promoting only typed documents", async () => {
    const { feedbackId: artifactId } = await capture();
    const observations = (["feedback", "failure", "insight", "constraint"] as const).map((kind) => ({ ...decision, kind }));
    const input = normalizePromotionBatchInput({ promotionCandidates: observations, artifactRefs: [artifactId] });
    const preview = await promoteMemory(cwd, input, true);
    expect.soft(preview.plannedFiles).toEqual([]);
    expect.soft(preview.warnings.join(" ")).toContain("PBD");
    const before = await readLedgerEvents(cwd);
    expect((await promoteMemory(cwd, input)).createdFiles).toEqual([]);
    expect(await readLedgerEvents(cwd)).toEqual(before);
    const result = await promoteMemory(cwd, { ...input, promotionCandidates: [
      ...observations, decision, { ...decision, kind: "glossary" }, { ...decision, kind: "plan" },
    ] });
    expect(result.createdFiles).toEqual(["docs/adr/keep-retry.md", "docs/glossary/keep-retry.md", "docs/plan/keep-retry.md"]);
    expect(await files(path.join(cwd, "docs/pbd"))).toEqual([]);
    expect((await listArtifactRecords(cwd)).find((record) => record.artifactId === artifactId)?.status).toBe("reviewed");
    const event = (await readLedgerEvents(cwd)).find((entry) => entry.eventType === "memory.promote");
    expect(event?.artifactIds).toEqual([artifactId]);
  });
});
