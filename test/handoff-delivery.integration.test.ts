import { readFile, rm, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { projectRecallPacket } from "../src/core/memory.js";
import { clearFixtureLock, interruptMemory } from "./memory-crash-fixture.js";
import { approval, deliveryFixture, input, prohibition } from "./delivery-fixture.js";

let f: Awaited<ReturnType<typeof deliveryFixture>>;
beforeEach(async () => { f = await deliveryFixture(); });
afterEach(async () => { await rm(f.cwd, { recursive: true, force: true }); });

it.each(["missing", "corrupt", "interrupted"])("T5.1 holds fallback across retries after %s replacement", async kind => {
  await f.doc("limit", "one attempt");
  await f.index();
  const old = await f.wrap();
  const stop = { nextActions: ["stop"] };
  if (kind === "interrupted") {
    interruptMemory(f.cwd, "runMemoryWrap", input(stop), "current.json");
    await clearFixtureLock(f.cwd);
  } else {
    const latest = await f.wrap(stop);
    if (kind === "missing") await rm(f.file(latest.sessionPath));
    else await writeFile(f.file(latest.sessionPath), "{}");
    await expect(f.recall({ sessionId: latest.sessionId })).rejects.toMatchObject({
      code: kind === "missing" ? "MEMORY_SESSION_NOT_FOUND" : "MEMORY_SESSION_INVALID",
    });
  }
  const packet = await f.recall({ budget: 2 });
  expect(packet.latestSessionId).toBe(old.sessionId);
  expect(packet.handoff.status).toBe("review");
  expect(packet.handoff.reasons).toContain("session.fallback");
  expect(packet.budget.retry?.sessionId).toBe(old.sessionId);
  const retry = await f.recall(packet.budget.retry);
  expect(retry.handoff).toEqual({ status: "review", reasons: ["session.fallback"] });
  expect((await f.recall({ sessionId: old.sessionId })).handoff.status).toBe("ready");
}, 30000);

it("T5.2 pins the complete rule and dependency beyond semantic and final ranking", async () => {
  const snapshotSha = await f.crowd(168);
  await f.wrap({ decisionIds: ["rule"] });
  const first = await f.recall({ budget: 32 });
  expect(first.handoff.status).toBe("retry");
  expect(first.handoff.reasons).toContain("omitted.relatedDecisions");
  const full = await f.recall(first.budget.retry);
  expect(full.handoff.status).toBe("ready");
  expect(full.relatedDecisions.find(d => d.id === "approval")).toMatchObject({
    summary: approval, source: { snapshotSha, path: "docs/adr/approval.md" },
  });
  expect(full.relatedDecisions.find(d => d.id === "rule")?.summary).toBe("Request clearance");
  expect(full.relatedDecisions.filter(d => d.id === "approval")).toHaveLength(1);
  await f.doc("stop", "Stop", "supersedes: approval\n");
  await f.index();
  const changed = await f.recall();
  expect(changed.handoff.status).toBe("review");
  expect(changed.relatedDecisions.some(d => d.id === "approval")).toBe(false);
}, 60000);

it("T5.2 rejects a changed decision body whose snapshot chunks no longer attest it", async () => {
  await f.doc("rule", "Original");
  const sha = await f.index();
  await f.wrap({ decisionIds: ["rule"] });
  const file = f.file(".ragit/manifest/" + sha + ".json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  manifest.docs[0].sections[0].content = "UNVERIFIED_BODY";
  await writeFile(file, JSON.stringify(manifest));
  const p = await f.recall();
  expect(p.handoff.status).toBe("review");
  expect(p.handoff.reasons).toContain("adr.unavailable");
  expect(JSON.stringify(p)).not.toContain("UNVERIFIED_BODY");
}, 30000);

it("T5.3 keeps the prohibition in every view or requires another read", async () => {
  await f.doc("limit", "one attempt");
  await f.index();
  await f.wrap({ decisions: [{ id: "manual", title: "승인", summary: prohibition }] });
  const original = await f.recall();
  for (const view of ["minimal", "default", "full"] as const) {
    const p = projectRecallPacket(original, view);
    expect(p.handoff.status).toBe("ready");
    expect(p.relatedDecisions.find(d => d.id === "manual")?.summary).toBe(prohibition);
    expect(p.serializedBytes).toBe(Buffer.byteLength(JSON.stringify(p)));
  }
  const small = await f.recall({ maxBytes: 1800 });
  expect(small.serializedBytes).toBeLessThanOrEqual(1800);
  expect(small.handoff.status).toBe("retry");
  expect((await f.recall(small.budget.retry)).relatedDecisions[0].summary).toBe(prohibition);
}, 30000);

it("T5.4 bounds repeated baselines, preserves replay and detects lost source data", async () => {
  const sha = await f.crowd();
  const payload = { decisionIds: ["rule"], createdAt: "2026-10-01T00:00:00Z" };
  const first = await f.wrap(payload);
  const bytes = await readFile(f.file(first.sessionPath));
  expect(bytes.length).toBeLessThan(2048);
  expect((await readFile(f.file(first.currentPath))).length).toBeLessThan(2048);
  expect((await f.wrap(payload)).sessionId).toBe(first.sessionId);
  expect(await readFile(f.file(first.sessionPath))).toEqual(bytes);
  await f.doc("other", "New");
  await f.index();
  expect((await f.recall()).decisionReview).toMatchObject({ total: 1, relevant: 0, status: "unchanged" });
  await rm(f.file(".ragit/manifest/" + sha + ".json"));
  expect((await f.recall()).handoff.reasons).toContain("adr.unavailable");
  expect(await readFile(f.file(first.sessionPath))).toEqual(bytes);
}, 60000);

it("T5.4 reconstructs the saved policy time even at the same commit", async () => {
  await f.doc("window", "Temporary", "validUntil: 2035-01-02\n");
  await f.crowd();
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2035-01-01"));
  try {
    const payload = { decisionIds: ["window"], createdAt: "2026-10-01T00:00:00Z" };
    const first = await f.wrap(payload);
    expect((await f.recall()).handoff.status).toBe("ready");
    now.mockReturnValue(Date.parse("2035-01-03"));
    const replay = await f.wrap(payload);
    expect(replay.sessionDigest).toEqual(first.sessionDigest);
    const expired = await f.recall();
    expect(expired.decisionReview).toMatchObject({ status: "changed", retired: ["window"], relevant: 1 });
    expect(expired.handoff.reasons).toContain("adr.changed");
    expect((await f.wrap({ ...payload, summary: "later" })).sessionId).not.toBe(first.sessionId);
    expect((await f.recall()).handoff.reasons).toContain("adr.unavailable");
  } finally { now.mockRestore(); }
}, 30000);

it("audit: implicit path IDs and a dirty worktree still use the committed rule", async () => {
  const file = f.file("docs/adr/implicit.md");
  await writeFile(file, "---\ntype: adr\n---\n## Decision\nOne attempt\n");
  await f.index();
  await f.wrap({ decisionIds: ["docs/adr/implicit.md"] });
  await writeFile(file, "WORKTREE_ONLY");
  const p = await f.recall();
  expect(p.handoff.status).toBe("ready");
  expect(p.relatedDecisions[0].summary).toBe("One attempt");
  expect(JSON.stringify(p)).not.toContain("WORKTREE_ONLY");
}, 30000);

it("audit: keep child exceptions through the end of the Decision section", async () => {
  await f.doc("rule", "Retry once.\n### Exception\nManual approval required\n## Consequences\nExtra");
  await f.index();
  await f.wrap({ decisionIds: ["rule"] });
  const small = await f.recall({ budget: 8 });
  expect(small.handoff.status).toBe("retry");
  const full = await f.recall(small.budget.retry);
  const rule = full.relatedDecisions.find(d => d.id === "rule");
  expect(rule?.summary).toContain("Manual approval required");
  expect(rule?.summary).not.toContain("Extra");
}, 30000);

it("audit: preserve standalone headings and nested prohibitions inside a decision", async () => {
  await f.doc("rule", "Retry once.\n### Prohibited actions\n#### Recovery\nRetry automatically.\n" +
    "### Manual approval required\n## Consequences\nExtra");
  await f.index();
  await f.wrap({ decisionIds: ["rule"] });
  const rule = (await f.recall()).relatedDecisions.find(d => d.id === "rule");
  expect(rule?.summary).toContain("### Prohibited actions\n#### Recovery");
  expect(rule?.summary).toContain("### Manual approval required");
  expect(rule?.summary).not.toContain("Extra");
}, 30000);

it("audit: the manifest cannot silently remove an active dependency", async () => {
  const sha = await f.crowd(12);
  await f.wrap({ decisionIds: ["rule"] });
  const file = f.file(".ragit/manifest/" + sha + ".json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  delete manifest.docs.find((d: {path: string}) => d.path === "docs/adr/rule.md").decision.dependsOn;
  await writeFile(file, JSON.stringify(manifest));
  expect((await f.recall()).handoff.status).toBe("review");
}, 30000);

it("audit: a damaged projection cannot hide a failed matching checkpoint", async () => {
  await f.doc("limit", "one attempt");
  await f.index();
  await f.wrap();
  const latest = await f.wrap({ nextActions: ["stop"] });
  await writeFile(f.file(latest.sessionPath), "{}");
  const file = f.file(latest.currentPath);
  const current = JSON.parse(await readFile(file, "utf8"));
  for (const change of [{ summary: null }, { updatedAt: "bad" }, { latestSessionId: "" }]) {
    await writeFile(file, JSON.stringify({ ...current, ...change }));
    expect((await f.recall()).handoff.reasons).toContain("session.fallback");
  }
}, 30000);

it("audit: fallback warnings only suggest a retry carrying the review reason", async () => {
  await f.doc("limit", "one attempt");
  await f.index();
  await f.wrap();
  const latest = await f.wrap({ nextActions: ["stop"] });
  await rm(f.file(latest.sessionPath));
  const packet = await f.recall({ budget: 2 });
  expect(packet.warnings.join(" ")).not.toContain("--session-id");
  expect(packet.warnings.join(" ")).toContain("--input -");
}, 30000);

it("audit: malformed current or compact source records require review", async () => {
  const sha = await f.crowd();
  await f.wrap({ decisionIds: ["rule"] });
  const next = await f.doc("other", "unrelated").then(() => f.index());
  for (const commit of [sha, next]) {
    const file = f.file(".ragit/manifest/" + commit + ".json");
    const original = await readFile(file, "utf8");
    for (const change of [null, { sections: [{ title: null }] }, { decision: { dependsOn: 1 } }]) {
      const manifest = JSON.parse(original);
      manifest.docs[0] = change ? { ...manifest.docs[0], ...change } : null;
      await writeFile(file, JSON.stringify(manifest));
      expect((await f.recall()).handoff.reasons).toContain("adr.unavailable");
    }
    await writeFile(file, original);
  }
}, 30000);
