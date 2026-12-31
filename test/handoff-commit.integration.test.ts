import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";
import { runIngest } from "../src/core/ingest.js";
import type { RecallPacket } from "../src/core/memoryTypes.js";

it("T3.5 verifies the cited commit and withholds stale or corrupted actions", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ragit-commit-"));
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
  const client = new Client({ name: "handoff-v3", version: "3" });
  const goal = "checkout retry";
  const adr = "docs/adr/payment.md";
  const document = (body: string) => writeFile(path.join(cwd, adr), "---\ntype: adr\nid: checkout\n---\n# Checkout\n## Decision\n" + body + "\n");
  const request = async (args: Record<string, unknown>) => {
    const before = await snapshot();
    const result = await client.callTool({ name: "ragit_memory_recall", arguments: args });
    expect(await snapshot()).toEqual(before);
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
    const { sessionId, sessionPath } = JSON.parse(cli("wrap", { goal, summary: "policy A",
      constraints: [], decisions: [], openLoops: [], nextActions: ["verify one retry"] }).stdout).data;
    const input = { goal, sessionId };
    const resume = (packet: RecallPacket) => packet.sessionIntegrity === "verified" &&
      packet.decisionReview.status === "unchanged" ? packet.nextActions : [];
    git("switch", "-qc", "side");
    git("commit", "-qm", "other branch", "--allow-empty");
    const foreign = JSON.parse(cli("wrap", { goal, summary: "other", constraints: [], decisions: [], openLoops: [],
      nextActions: ["FOREIGN_ACTION"] }).stdout).data;
    git("switch", "-q", "main");
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ["--import", "tsx", "src/mcp-entry.ts", "--cwd", cwd] }));
    await document("Never retry checkout");
    expect((await request({ goal, sessionId: foreign.sessionId })).error?.code).toBe("MEMORY_SESSION_INCOMPATIBLE");
    const first = (await request({ goal })).data;
    expect(first.latestSessionId).toBe(sessionId);
    expect(JSON.stringify(first)).not.toContain("FOREIGN_ACTION");
    expect((await request({ ...input, maxBytes: 1 })).error?.code).toBe("MCP_INVALID_INPUT");
    const bounded = (await request({ ...input, maxBytes: 4096 })).data;
    expect(bounded.serializedBytes).toBe(Buffer.byteLength(JSON.stringify(bounded)));
    expect(bounded.serializedBytes).toBeLessThanOrEqual(4096);
    const decision = first.relatedDecisions.find(d => d.id === "checkout");
    expect(decision?.source?.path).toBe(adr);
    expect(decision?.source?.snapshotSha).toBe(git("rev-parse", "HEAD").trim());
    const blob = git("show", first.snapshotSha + ":" + adr);
    expect(createHash("sha256").update(blob).digest("hex")).toBe(decision?.source?.hash);
    expect(blob).toContain("Retry checkout once");
    expect(resume(first)).toEqual(["verify one retry"]);
    expect(first.decisionReview.status).toBe("unchanged");
    const retry = (await request({ ...input, budget: 2 })).data.budget.retry!;
    git("add", "docs");
    git("commit", "-qm", "policy B");
    const unavailable = (await request(input)).data;
    expect(unavailable.decisionReview.status).toBe("unavailable");
    expect(resume(unavailable)).toEqual([]);
    await runIngest(cwd, { all: true });
    const after = (await request({ ...retry })).data;
    expect(after.evidence.changes).toContain("head");
    expect(after.decisionReview.status).toBe("changed");
    expect(resume(after)).toEqual([]);
    expect(after.latestSessionId).toBe(sessionId);
    const session = path.join(cwd, sessionPath);
    const record = JSON.parse(await readFile(session, "utf8"));
    let invalidRejected = 0;
    for (const key of ["summary", "nextActions", "constraints", "artifactRefs"]) {
      const value = key === "summary" ? "edited action" : ["edited action"];
      await writeFile(session, JSON.stringify({ ...record, [key]: value }));
      expect((await request(input)).error?.code).toBe("MEMORY_SESSION_INVALID");
      const invalid = cli("recall", input);
      expect(invalid.status).toBe(4);
      expect(invalid.stdout + invalid.stderr).not.toContain("edited action");
      invalidRejected++;
    }
    console.log(JSON.stringify({ handoffV3: { verified: 1, reviewRequired: 1, unavailableHeld: 1, invalidRejected } }));
  } finally {
    await client.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 60000);
