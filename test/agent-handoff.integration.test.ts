import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionMaterialize } from "../src/core/artifacts.js";
import { formatRecallPacket, recallMemory, runMemoryWrap } from "../src/core/memory.js";

const goal = "restore checkout";
const wrap = (summary: string, artifactRefs: string[] = [], selectedGoal = goal) => ({
  goal: selectedGoal,
  summary,
  constraints: ["Keep receipts"],
  decisions: [],
  openLoops: [],
  nextActions: [summary],
  promotionCandidates: [],
  artifactRefs,
});

describe("agent handoff", () => {
  let cwd: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const cli = (args: string[], input?: string) => spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli-entry.ts", "memory", "recall", ...args, "--cwd", cwd, "--format", "json"],
    { input, encoding: "utf8" },
  );

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), "ragit-agent-handoff-"));
    git("init", "-b", "main");
    git("config", "user.name", "test");
    git("config", "user.email", "test@example.com");
    git("commit", "--allow-empty", "-qm", "shared base");
  });
  afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });

  it("P1 restores the named session and its local evidence after another agent wraps the same goal", async () => {
    const capture = (message: string, createdAt: string) => sessionMaterialize(cwd, {
      goal, createdAt, turns: [],
      toolTraces: [{ traceId: message, title: message, command: "test", error: "Error: " + message, createdAt }],
    });
    const before = await capture("checkout old failure", "2026-10-01T01:00:00Z");
    const first = await runMemoryWrap(cwd, wrap("First checkpoint", before.artifactIds));
    const after = await capture("checkout later failure", "2026-10-02T01:00:00Z");
    const second = await runMemoryWrap(cwd, wrap("Later checkpoint", after.artifactIds));

    const exact = await recallMemory(cwd, goal, { sessionId: first.sessionId });
    expect(exact.packet).toMatchObject({
      latestSessionId: first.sessionId, summary: "First checkpoint", nextActions: ["First checkpoint"],
    });
    expect(exact.packet.retrievedHits.map(({ artifactId }) => artifactId)).toEqual(before.artifactIds);
    expect((await recallMemory(cwd, goal)).packet.latestSessionId).toBe(second.sessionId);

    const limited = (await recallMemory(cwd, goal, { sessionId: first.sessionId, budget: 2 })).packet;
    expect(limited.budget.omitted.summary).toBe(1);
    expect(limited.warnings.join(" ")).toContain("--session-id " + first.sessionId);
    const retry = await recallMemory(cwd, goal, { sessionId: first.sessionId, budget: limited.budget.required });
    expect(retry.packet.latestSessionId).toBe(first.sessionId);
    expect(retry.packet.summary).toBe("First checkpoint");
  });

  it("P1 masks the requested session in every view after a newer wrap of the same goal", async () => {
    const token = "sk-abcdefghijklmnopqrstuvwxyz123456";
    const first = await runMemoryWrap(cwd, wrap(`First checkpoint token=${token}`));
    await runMemoryWrap(cwd, wrap("Later checkpoint"));

    const { packet } = await recallMemory(cwd, goal, { sessionId: first.sessionId });
    expect(packet.latestSessionId).toBe(first.sessionId);
    for (const view of ["minimal", "default", "full"] as const) {
      const { json, markdown } = formatRecallPacket(packet, view);
      expect(JSON.parse(json).summary).toContain("First checkpoint");
      expect(markdown).toContain("First checkpoint");
      expect(json + markdown).not.toContain(token);
      expect(json + markdown).not.toContain("Later checkpoint");
    }
  });

  it("P1 rejects missing, malformed, foreign-goal and sibling-branch sessions without falling back", async () => {
    const current = await runMemoryWrap(cwd, wrap("Main checkpoint"));
    const other = await runMemoryWrap(cwd, wrap("Other task", [], "signin"));
    git("switch", "-qc", "side");
    git("commit", "--allow-empty", "-qm", "side change");
    const branch = await runMemoryWrap(cwd, wrap("Side checkpoint"));
    git("switch", "-q", "main");
    const cases = [
      ["missing-session", "MEMORY_SESSION_NOT_FOUND"],
      [other.sessionId, "MEMORY_SESSION_INCOMPATIBLE"],
      [branch.sessionId, "MEMORY_SESSION_INCOMPATIBLE"],
    ];
    for (const [sessionId, code] of cases) {
      await expect(recallMemory(cwd, goal, { sessionId })).rejects.toMatchObject({ code });
    }
    await expect(recallMemory(cwd, goal, { sessionId: "../working/current" })).rejects.toThrow(/sessionId/);
    await writeFile(path.join(cwd, current.sessionPath), "{}");
    await expect(recallMemory(cwd, goal, { sessionId: current.sessionId }))
      .rejects.toMatchObject({ code: "MEMORY_SESSION_INVALID" });
  });

  it("P1 has equivalent positional and JSON automation inputs and rejects mixed or repeated selectors", async () => {
    const first = await runMemoryWrap(cwd, wrap("First checkpoint"));
    await runMemoryWrap(cwd, wrap("Later checkpoint"));
    const input = { goal, sessionId: first.sessionId, budget: 100, maxBytes: 4096 };
    for (const result of [
      cli([goal, "--session-id", first.sessionId, "--budget", "100", "--max-bytes", "4096"]),
      cli(["--input", "-"], JSON.stringify(input)),
    ]) {
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).data).toMatchObject({
        latestSessionId: first.sessionId, summary: "First checkpoint", budget: { limit: 100, maxBytes: 4096 },
      });
    }
    for (const args of [
      [goal, "--input", "-"],
      [goal, "--max-bytes", ""],
      [goal, "--max-bytes", "4096", "--max-bytes", "4096"],
      ["--input", "-", "--max-bytes", "4096"],
      ["--input", "-", "--session-id", first.sessionId],
      ["--input", "-", "--input", "-"],
      [goal, "--session-id", first.sessionId, "--session-id", first.sessionId],
    ]) expect(cli(args, JSON.stringify(input)).status).not.toBe(0);

    const missing = cli([goal, "--session-id", "missing-session"]);
    expect(missing.status).toBe(3);
    expect(JSON.parse(missing.stdout)).toMatchObject({
      ok: false, data: null, error: { code: "MEMORY_SESSION_NOT_FOUND" },
    });
  }, 20_000);
});
