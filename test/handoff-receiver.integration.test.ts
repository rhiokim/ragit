import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";
import type { RecallPacket } from "../src/core/memoryTypes.js";
import { approval, deliveryFixture, goal, prohibition } from "./delivery-fixture.js";

it("T5.5 checks the receiver's session, action and complete rules independently across views", async () => {
  const { cwd, git, file, wrap, crowd } = await deliveryFixture();
  const snapshot = async () => {
    const hashes: Record<string, string> = {};
    for (const item of await readdir(cwd, { recursive: true, withFileTypes: true })) {
      const file = path.join(item.parentPath, item.name);
      const name = path.relative(cwd, file);
      if (!name.startsWith(".git/") && item.isFile()) hashes[name] = createHash("sha256").update(await readFile(file)).digest("hex");
    }
    return hashes;
  };
  const client = new Client({ name: "handoff-v5", version: "5" });
  try {
    const head = await crowd(12);
    const manifest = JSON.parse(await readFile(file(".ragit/manifest/" + head + ".json"), "utf8"));
    const expected = ["approval", "rule"].map(id => {
      const path = "docs/adr/" + id + ".md";
      const hash = createHash("sha256").update(execFileSync("git", ["show", head + ":" + path], { cwd })).digest("hex");
      const doc = manifest.docs.find((item: { path: string }) => item.path === path);
      const chunks = manifest.chunks.filter((item: { documentVersionId: string }) => item.documentVersionId === doc.versionId);
      return { id, path, hash, version: doc.versionId, chunks: chunks.map((c: { id: string }) => c.id) };
    });
    const original = await wrap({ decisionIds: ["rule"],
      decisions: [{ id: "manual", title: "승인", summary: prohibition }] });
    await wrap({ goal: "another task", nextActions: ["OTHER_ACTION"] });
    git("switch", "-qc", "side");
    git("commit", "-qm", "side", "--allow-empty");
    await wrap({ nextActions: ["FOREIGN_ACTION"] });
    git("switch", "-q", "main");
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ["--import", "tsx", "src/mcp-entry.ts", "--cwd", cwd] }));
    const check = async (args: object, status: string, view = "default", id = original.sessionId) => {
      const before = await snapshot();
      const result = await client.callTool({ name: "ragit_memory_recall", arguments: { ...args, view } });
      expect(await snapshot()).toEqual(before);
      const mcp = result.structuredContent as { ok: boolean; data: RecallPacket };
      const cli = JSON.parse(execFileSync(process.execPath,
        ["--import", "tsx", "src/cli-entry.ts", "memory", "recall", "--cwd", cwd, "--view", view,
          "--format", "json", "--input", "-"], { input: JSON.stringify(args), encoding: "utf8" })) as typeof mcp;
      for (const response of [mcp, cli]) {
        expect(response.ok).toBe(true);
        expect(JSON.stringify(response)).not.toMatch(/FOREIGN_ACTION|OTHER_ACTION/);
        const p = response.data;
        expect(p.latestSessionId).toBe(id);
        expect(p.handoff.status).toBe(status);
        if (status === "retry") expect(p.handoff.reasons).toContain("omitted.relatedDecisions");
        if (status === "review") expect(p.handoff.reasons).toContain("session.fallback");
        if (status !== "ready") continue;
        if (id !== original.sessionId) {
          expect(p.nextActions).toEqual(["stop"]);
          continue;
        }
        expect(p.nextActions).toEqual(["inspect"]);
        expect(p.relatedDecisions.find(d => d.id === "manual")?.summary).toBe(prohibition);
        expect(p.relatedDecisions.find(d => d.id === "rule")?.summary).toBe("Request clearance");
        expect(p.relatedDecisions.find(d => d.id === "approval")?.summary).toBe(approval);
        for (const rule of expected) {
          const source = p.relatedDecisions.find(d => d.id === rule.id)?.source;
          expect(source).toMatchObject({ path: rule.path, snapshotSha: head, hash: rule.hash,
            citation: { sourceType: "document", sourceVersion: rule.version, sourceSha: head } });
          expect(rule.chunks).toContain(source?.citation.sourceId);
        }
      }
      expect(mcp.data.budget.retry).toEqual(cli.data.budget.retry);
      return mcp.data.budget.retry!;
    };
    for (const view of ["minimal", "default", "full"]) await check({ goal }, "ready", view);
    await check(await check({ goal, budget: 4 }, "retry"), "ready", "full");
    const latest = await wrap({ nextActions: ["stop"] });
    await check({ goal }, "ready", "default", latest.sessionId);
    await writeFile(file(latest.sessionPath), "{}");
    await check(await check({ goal, budget: 4 }, "review"), "review", "full");
  } finally {
    await client.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 60000);
