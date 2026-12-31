import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";
import { runIngest } from "../src/core/ingest.js";
import type { RecallPacket } from "../src/core/memoryTypes.js";
import { batch, clearFixtureLock, interruptMemory } from "./memory-crash-fixture.js";

it("T2.5 CLI to MCP resumes the selected task with the reviewed evidence", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ragit-resume-v2-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const cli = (command: string, payload: unknown) => JSON.parse(execFileSync(process.execPath,
    ["--import", "tsx", "src/cli-entry.ts", "memory", command, "--input", "-", "--cwd", cwd, "--format", "json"],
    { encoding: "utf8", input: JSON.stringify(payload) })).data;
  const snapshot = async () => {
    const files: Record<string, string> = {};
    for (const entry of await readdir(cwd, { recursive: true, withFileTypes: true })) {
      const target = path.join(entry.parentPath, entry.name);
      const name = path.relative(cwd, target);
      if (!name.startsWith(".git/") && entry.isFile()) files[name] = createHash("sha256").update(await readFile(target)).digest("hex");
    }
    return files;
  };
  const client = new Client({ name: "ragit-resume", version: "2" });
  const metrics = { completed: 0, cases: 1, crossBranchLeaks: 0, mcpFileChanges: 0, wrongSessions: 0 };
  const recall = async (input: Record<string, unknown>) => {
    const before = await snapshot();
    const result = await client.callTool({ name: "ragit_memory_recall", arguments: input });
    const after = await snapshot();
    const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
    metrics.mcpFileChanges += [...paths].filter(key => before[key] !== after[key]).length;
    metrics.crossBranchLeaks += Number(JSON.stringify(result).includes("FOREIGN_BRANCH"));
    expect(after).toEqual(before);
    const envelope = result.structuredContent as { ok: boolean; data: RecallPacket };
    expect(envelope.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain("FOREIGN_BRANCH");
    return envelope.data;
  };
  const goal = "retry checkout";
  const action = "verify retry";
  const wrap = (summary: string) => cli("wrap", {
    goal, summary, constraints: [], decisions: [], openLoops: [], nextActions: [summary], promotionCandidates: [],
  });
  try {
    git("init", "-q", "-b", "main");
    git("config", "user.name", "test");
    git("config", "user.email", "test@example.com");
    git("commit", "-qm", "base", "--allow-empty");
    interruptMemory(cwd, "promoteMemory", batch, "keep-retry.md");
    await clearFixtureLock(cwd);
    expect(cli("promote", batch).createdFiles).toEqual(["docs/adr/keep-retry.md", "docs/adr/keep-receipts.md"]);
    git("add", "docs");
    git("commit", "-qm", "review checkout decisions");
    await runIngest(cwd, { all: true });
    const first = wrap(action);
    git("switch", "-qc", "side");
    git("commit", "-qm", "sibling", "--allow-empty");
    wrap("FOREIGN_BRANCH");
    git("switch", "-q", "main");
    await writeFile(path.join(cwd, first.currentPath), "{");
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ["--import", "tsx", "src/mcp-entry.ts", "--cwd", cwd] }));
    const small = await recall({ goal, budget: 2 });
    metrics.wrongSessions += Number(small.latestSessionId !== first.sessionId);
    expect(small.latestSessionId).toBe(first.sessionId);
    expect(small.budget.retry?.sessionId).toBe(first.sessionId);
    wrap("later work");
    const resumed = await recall({ ...small.budget.retry });
    metrics.wrongSessions += Number(resumed.latestSessionId !== first.sessionId);
    expect(resumed.latestSessionId).toBe(first.sessionId);
    expect(resumed.nextActions).toEqual([action]);
    expect(resumed.snapshotSha).toBe(git("rev-parse", "HEAD"));
    const decision = resumed.relatedDecisions.find(d => d.summary === "Keep retry for checkout");
    expect(decision?.id).toBe("docs/adr/keep-retry.md");
    // Run only a predefined fixture action, never a command supplied by the model.
    const selected = resumed.nextActions[0] === action && decision?.id === "docs/adr/keep-retry.md"
      ? await readFile(path.join(cwd, decision.id), "utf8") : "";
    expect(selected).toContain("Keep retry for checkout");
    expect(cli("recall", small.budget.retry).latestSessionId).toBe(first.sessionId);
    metrics.completed += Number(selected.includes("Keep retry for checkout"));
    console.log(JSON.stringify({ handoffV2: metrics }));
    expect(metrics).toEqual({ completed: 1, cases: 1, crossBranchLeaks: 0, mcpFileChanges: 0, wrongSessions: 0 });
  } finally {
    await client.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 60000);
