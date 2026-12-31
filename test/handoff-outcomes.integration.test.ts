import { execFileSync, spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";
import { runIngest } from "../src/core/ingest.js";
import { reviewArtifacts, sessionMaterialize } from "../src/core/artifacts.js";
import { eventLedgerFilePath } from "../src/core/event-ledger.js";
import { resolveRagitPaths } from "../src/core/project.js";
import type { RecallPacket } from "../src/core/memoryTypes.js";

it("T4.5 distinguishes safe actions from retry, review and rejection on CLI and MCP", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ragit-outcomes-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const cli = (op: string, args: object) => spawnSync(process.execPath,
    ["--import", "tsx", "src/cli-entry.ts", "memory", op, "--cwd", cwd, "--format", "json", "--input", "-"],
    { encoding: "utf8", input: JSON.stringify(args) });
  const snapshot = async () => {
    const hashes: Record<string, string> = {};
    for (const item of await readdir(cwd, { recursive: true, withFileTypes: true })) {
      const file = path.join(item.parentPath, item.name);
      const name = path.relative(cwd, file);
      if (!name.startsWith(".git/") && item.isFile()) hashes[name] = createHash("sha256").update(await readFile(file)).digest("hex");
    }
    return hashes;
  };
  const client = new Client({ name: "handoff-v4", version: "4" });
  const goal = "checkout retry";
  const adr = "docs/adr/payment.md";
  const document = (body: string) => writeFile(path.join(cwd, adr), "---\ntype: adr\nid: checkout\n---\n# Checkout\n## Decision\n" + body + "\n");
  const metrics = { proceeded: 0, retry: 0, review: 0, rejected: 0, wrongActions: 0, unnecessaryHolds: 0,
    staleVersions: 0, branchLeaks: 0, mcpFileChanges: 0 };
  const request = async (args: Record<string, unknown>) => {
    const before = await snapshot();
    const result = await client.callTool({ name: "ragit_memory_recall", arguments: args });
    if (!isDeepStrictEqual(await snapshot(), before)) metrics.mcpFileChanges++;
    return result.structuredContent as { ok: boolean; data: RecallPacket; error?: { code: string } };
  };
  try {
    git("init", "-q", "-b", "main");
    git("config", "user.name", "tester");
    git("config", "user.email", "test@example.org");
    await mkdir(path.join(cwd, "docs/adr"), { recursive: true });
    await document("Retry checkout once");
    git("add", "docs");
    git("commit", "-qm", "policy A");
    await runIngest(cwd, { all: true });

    const createdAt = "2026-10-01T01:00:00Z";
    const { artifactIds } = await sessionMaterialize(cwd, { goal, createdAt, turns: [], toolTraces: [
      { traceId: "a", title: "checkout failure", command: "check", error: "Error: checkout", createdAt },
    ] });
    const payload = { goal, summary: "ready", constraints: ["verify no earlier charge"], decisions: [],
      openLoops: [], nextActions: ["retry"], artifactRefs: artifactIds, createdAt, decisionIds: ["checkout"] };
    const saved = JSON.parse(cli("wrap", payload).stdout).data;
    git("switch", "-qc", "side");
    git("commit", "-qm", "sibling", "--allow-empty");
    const foreign = JSON.parse(cli("wrap", { ...payload, nextActions: ["FOREIGN_ACTION"] }).stdout).data;
    git("switch", "-q", "main");
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ["--import", "tsx", "src/mcp-entry.ts", "--cwd", cwd] }));
    type Outcome = "ready" | "retry" | "review" | "reject";
    const file = path.join(resolveRagitPaths(cwd).sessionArtifactsDir, artifactIds[0] + ".json");
    const version = async (): Promise<string> => JSON.parse(await readFile(file, "utf8")).provenance.contentHash;
    let expectedVersion = await version();
    const check = async (args: object, expected: Outcome, reason?: string) => {
      const mcp = await request({ ...args });
      const local = JSON.parse(cli("recall", args).stdout);
      expect(local.ok).toBe(mcp.ok);
      expect(local.error?.code).toBe(mcp.error?.code);
      expect(local.data?.handoff).toEqual(mcp.data?.handoff);
      for (const response of [mcp, local]) {
        const data = response.data as RecallPacket | null;
        const outcome = data ? data.handoff?.status : "reject";
        const action = outcome === "ready" && data?.nextActions[0] === "retry";
        if (action && expected !== "ready") metrics.wrongActions++;
        if (!action && expected === "ready") metrics.unnecessaryHolds++;
        if (JSON.stringify(response).includes("FOREIGN_ACTION")) metrics.branchLeaks++;
        const versions = data?.retrievedHits.filter(hit => hit.artifactId === artifactIds[0])
          .map(hit => hit.citation.sourceVersion) ?? [];
        if (JSON.stringify(response).includes("STALE_EDIT") ||
            !isDeepStrictEqual(versions, expected === "ready" ? [expectedVersion] : [])) metrics.staleVersions++;
        if (reason) expect(data?.handoff.reasons).toContain(reason);
        if (expected === "ready") expect(data?.handoff.reasons).toEqual([]);
        expect(outcome).toBe(expected);
      }
      if (expected === "ready") metrics.proceeded++;
      else if (expected === "reject") metrics.rejected++;
      else metrics[expected]++;
      return mcp;
    };
    const exact = { goal, sessionId: saved.sessionId };
    await check({ goal }, "ready");
    const small = await check({ ...exact, budget: 4 }, "retry", "omitted.constraints");
    expect(small.data.nextActions).toEqual(["retry"]);
    await check(small.data.budget.retry!, "ready");
    const rejected = await check({ goal, sessionId: foreign.sessionId }, "reject");
    expect(rejected.error?.code).toBe("MEMORY_SESSION_INCOMPATIBLE");
    await writeFile(path.join(cwd, "docs/adr/printer.md"), "---\ntype: adr\nid: printer\n---\n# Printer\n## Decision\nUse recycled paper.\n");
    git("add", "docs");
    git("commit", "-qm", "unrelated policy");
    await runIngest(cwd, { all: true });
    const unaffected = await check(exact, "ready");
    expect(unaffected.data.decisionReview).toMatchObject({ scope: "linked", total: 1, relevant: 0 });
    const ledger = eventLedgerFilePath(cwd, createdAt);
    const bytes = await readFile(ledger, "utf8");
    await writeFile(ledger, bytes.replace('"retry"', '"xxxxx"'));
    expect((await check(exact, "reject")).error?.code).toBe("MEMORY_SESSION_INVALID");
    await writeFile(ledger, bytes);
    await reviewArtifacts(cwd, { updates: [{ artifactId: artifactIds[0], nextStatus: "reviewed" }] });
    const captureVersion = expectedVersion;
    expectedVersion = await version();
    expect(expectedVersion).not.toBe(captureVersion);
    expect((await check(exact, "ready")).data.evidence.links).toEqual({ reviewed: 1 });
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), text: "STALE_EDIT" }));
    await check(exact, "review", "link.changed");
    await rm(file);
    await check(exact, "review", "link.missing");
    await writeFile(path.join(cwd, saved.sessionPath), "{}");
    expect((await check(exact, "reject")).error?.code).toBe("MEMORY_SESSION_INVALID");
    expect(metrics).toEqual({ proceeded: 4, retry: 1, review: 2, rejected: 3, wrongActions: 0,
      unnecessaryHolds: 0, staleVersions: 0, branchLeaks: 0, mcpFileChanges: 0 });
    console.log(JSON.stringify({ handoffV4: metrics }));
  } finally {
    await client.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 60000);
