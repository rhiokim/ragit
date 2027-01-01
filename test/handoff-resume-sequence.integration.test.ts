import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";
import type { RecallPacket } from "../src/core/memoryTypes.js";
import { deliveryFixture, goal } from "./delivery-fixture.js";

it("T7.5 checks completion order and resume intent independently on CLI and MCP", async () => {
  const { cwd, git, wrap, doc, index } = await deliveryFixture();
  const snapshot = async () => {
    const hashes: Record<string, string> = {};
    for (const item of await readdir(cwd, { recursive: true, withFileTypes: true })) {
      const file = path.join(item.parentPath, item.name);
      const name = path.relative(cwd, file);
      if (!name.startsWith(".git/") && item.isFile()) hashes[name] = createHash("sha256").update(await readFile(file)).digest("hex");
    }
    return hashes;
  };
  const client = new Client({ name: "handoff-v7", version: "7" });
  try {
    await doc("base", "Checkout retry once");
    await index();
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ["--import", "tsx", "src/mcp-entry.ts", "--cwd", cwd] }));
    const cliArgs = ["--import", "tsx", "src/cli-entry.ts", "memory", "recall", "--cwd", cwd, "--view", "full", "--format", "json"];
    const save = async (at: string, action: string, extra = {}) =>
      (await wrap({ createdAt: "2026-10-" + at + "Z", nextActions: [action], ...extra })).sessionId;
    const check = async (id: string, action: string | null, status: string, args: object = { goal },
      reason?: string, historical = false, nested?: string) => {
      const before = await snapshot();
      const result = await client.callTool({ name: "ragit_memory_recall", arguments: { ...args, view: "full" } });
      expect(await snapshot()).toEqual(before);
      const mcp = result.structuredContent as { ok: boolean; data: RecallPacket };
      const cli = JSON.parse(execFileSync(process.execPath, [...cliArgs, "--input", "-"],
        { input: JSON.stringify(args), encoding: "utf8" })) as typeof mcp;
      for (const response of [mcp, cli]) {
        expect(response.ok).toBe(true);
        const p = response.data;
        expect(JSON.stringify(p)).not.toContain("FOREIGN");
        expect(p.latestSessionId).toBe(id);
        expect(p.nextActions).toEqual(action ? [action] : []);
        expect(p.handoff.status).toBe(status);
        if (reason) expect(p.handoff.reasons).toContain(reason);
        expect(p.sessionFreshness).toBe(historical ? "historical" : "current");
        expect(p.serializedBytes).toBe(Buffer.byteLength(JSON.stringify(p)));
        if (nested) expect(p.relatedDecisions.find(d => d.id === "nested")).toMatchObject({
          summary: expect.stringContaining("checkout retry needs approval"), source: {
            path: "docs/adr/nested.md", citation: { sourceSha: nested } },
        });
      }
      expect(mcp.data.budget).toEqual(cli.data.budget);
      return mcp.data.budget.retry!;
    };
    const a = await save("01T00:00:00", "retry");
    const retry = await check(a, null, "retry", { goal, budget: 2 });
    const b = await save("01T00:00:01", "stop");
    await check(b, "stop", "ready");
    await check(a, "retry", "ready", { goal, sessionId: a }, undefined, true);
    await check(a, "retry", "review", retry, "session.superseded", true);
    const c = await save("03T00:00:00", "retry");
    const pinned = await check(c, null, "retry", { goal, budget: 2 });
    const d = await save("02T23:59:59", "stop");
    await check(d, "stop", "review", { goal }, "session.order");
    await check(c, "retry", "review", pinned, "session.superseded", true);
    await save("03T00:00:01", "FOREIGN", { goal: "other" });
    await check(d, "stop", "review", { goal }, "session.order");
    const e = await save("04T00:00:00", "inspect");
    const base = await check(e, null, "retry", { goal, budget: 2, intent: "resume" });
    expect(base).toHaveProperty("intent", "resume");
    const f = await save("04T00:00:01", "inspect", { nextActions: ["inspect", "inspect"] });
    await check(f, "inspect", "ready");
    await check(e, "inspect", "ready", base, undefined, true);
    await save("04T00:00:02", "inspect", { summary: "updated" });
    await check(e, "inspect", "ready", base, undefined, true);
    let confirmed = "";
    for (const lead of ["", "Policy\n"]) {
      await doc("nested", lead + "### Guard\ncheckout retry needs approval\n## Rationale\ncheckout retry risk");
      const sha = await index();
      const id = await save(lead ? "05T00:00:01" : "05T00:00:00", "inspect", { decisionIds: ["nested"] });
      confirmed = id;
      await check(id, "inspect", "ready", { goal }, undefined, false, sha);
    }
    git("switch", "-qc", "side");
    git("commit", "--allow-empty", "-qm", "side");
    await save("06T00:00:00", "FOREIGN");
    git("switch", "-q", "main");
    expect(await save("05T00:00:01", "inspect", { decisionIds: ["nested"] })).toBe(confirmed);
    await check(confirmed, "inspect", "ready");
    await check(a, "retry", "review", { goal, sessionId: a, intent: "resume" }, "session.superseded", true);
    const direct = JSON.parse(execFileSync(process.execPath, [...cliArgs, goal, "--session-id", a, "--intent", "resume"],
      { encoding: "utf8" }));
    expect(direct.data.handoff.reasons).toContain("session.superseded");
    for (const flags of [[goal, "--intent", ""], [goal, "--intent", "resume", "--intent", "resume"],
      ["--input", "-", "--intent", "resume"], ["--input", "-", "--intent", ""]]) {
      expect(spawnSync(process.execPath, [...cliArgs, ...flags], { input: JSON.stringify({ goal }) }).status).toBe(1);
    }
    expect((await client.callTool({ name: "ragit_memory_recall", arguments: { goal, intent: "" } })).isError).toBe(true);
  } finally {
    await client.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 90000);
