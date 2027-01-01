import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";
import type { RecallPacket } from "../src/core/memoryTypes.js";
import { deliveryFixture, goal } from "./delivery-fixture.js";

it("T6.5 checks handoff actions across intervening wraps and goal switches", async () => {
  const { cwd, git, file, wrap, doc, index } = await deliveryFixture();
  const snapshot = async () => {
    const hashes: Record<string, string> = {};
    for (const item of await readdir(cwd, { recursive: true, withFileTypes: true })) {
      const file = path.join(item.parentPath, item.name);
      const name = path.relative(cwd, file);
      if (!name.startsWith(".git/") && item.isFile()) hashes[name] = createHash("sha256").update(await readFile(file)).digest("hex");
    }
    return hashes;
  };
  const client = new Client({ name: "handoff-v6", version: "6" });
  try {
    const body = "checkout retry ".repeat(54).trim();
    await doc("rule", body);
    const head = await index();
    const hash = createHash("sha256").update(await readFile(file("docs/adr/rule.md"))).digest("hex");
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ["--import", "tsx", "src/mcp-entry.ts", "--cwd", cwd] }));
    const save = (action: string, extra = {}) => wrap({ decisionIds: ["rule"], nextActions: [action], ...extra });
    const check = async (id: string, action: string | null, status: string, args: object = { goal }, reason?: string,
      freshness: RecallPacket["sessionFreshness"] = reason === "session.fallback" ? "unavailable" : "current") => {
      const before = await snapshot();
      const result = await client.callTool({ name: "ragit_memory_recall", arguments: { ...args, view: "full" } });
      expect(await snapshot()).toEqual(before);
      const mcp = result.structuredContent as { ok: boolean; data: RecallPacket };
      const cli = JSON.parse(execFileSync(process.execPath,
        ["--import", "tsx", "src/cli-entry.ts", "memory", "recall", "--cwd", cwd, "--view", "full",
          "--format", "json", "--input", "-"], { input: JSON.stringify(args), encoding: "utf8" })) as typeof mcp;
      for (const response of [mcp, cli]) {
        expect(response.ok).toBe(true);
        const p = response.data;
        expect(JSON.stringify(response)).not.toMatch(/FOREIGN_ACTION|OTHER_ACTION/);
        expect(p.latestSessionId).toBe(id);
        expect(p.handoff.status).toBe(status);
        expect(p.sessionFreshness).toBe(freshness);
        expect(p.sessionIntegrity).toBe("verified");
        expect(p.serializedBytes).toBe(Buffer.byteLength(JSON.stringify(p)));
        expect(p.budget.used).toBeLessThanOrEqual(p.budget.limit);
        expect(p.handoff.blockedActionIndexes).toEqual(reason === "action.blocked" ? [0] : undefined);
        expect(p.nextActions).toEqual(action ? [action] : []);
        if (reason) expect(p.handoff.reasons).toContain(reason);
        if (status === "ready") {
          expect(p.relatedDecisions[0]).toMatchObject({ summary: body, source: { path: "docs/adr/rule.md", snapshotSha: head,
            hash, citation: { sourceType: "document", sourceSha: head, sourceId: expect.any(String) } } });
          expect(p.retrievedHits.some(hit => hit.text === body)).toBe(false);
          expect(p.budget.retry).toBeUndefined();
        }
      }
      expect(mcp.data.budget.retry).toEqual(cli.data.budget.retry);
      return mcp.data.budget.retry!;
    };
    const a = await save("retry");
    const retry = await check(a.sessionId, null, "retry", { goal, budget: 3 });
    const stop = await save("stop");
    await check(a.sessionId, "retry", "review", retry, "session.superseded", "historical");
    await check(stop.sessionId, "stop", "ready");
    await check(a.sessionId, "retry", "ready", { goal, sessionId: a.sessionId }, undefined, "historical");
    const bytes = await readFile(file(stop.sessionPath));
    await writeFile(file(stop.sessionPath), "{}");
    await check(a.sessionId, "retry", "review", { goal }, "session.fallback");
    await wrap({ goal: "other", nextActions: ["OTHER_ACTION"] });
    const fallback = await check(a.sessionId, null, "review", { goal, budget: 3 }, "session.fallback");
    await check(a.sessionId, "retry", "review", fallback, "session.fallback");
    await rm(file(stop.sessionPath));
    await check(a.sessionId, "retry", "review", { goal }, "session.fallback");
    await writeFile(file(stop.sessionPath), bytes);
    await check(stop.sessionId, "stop", "ready");
    git("switch", "-qc", "side");
    git("commit", "-qm", "side", "--allow-empty");
    await save("FOREIGN_ACTION");
    git("switch", "-q", "main");
    await check(stop.sessionId, "stop", "ready");
    const loop = { title: "charge", status: "blocked", nextAction: "retry", blockingConditions: ["approval missing"] };
    const blocked = await save("retry", { openLoops: [loop] });
    await check(blocked.sessionId, "retry", "review", { goal }, "action.blocked");
    const approval = await save("collect approval", { openLoops: [loop] });
    await check(approval.sessionId, "collect approval", "ready");
    const done = await save("retry", { openLoops: [{ ...loop, status: "closed" }] });
    await check(done.sessionId, "retry", "ready");
    await check(done.sessionId, "retry", "ready", { goal, budget: 120 });
  } finally {
    await client.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 90000);
