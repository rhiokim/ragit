import { readFile, rm, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { chunkSections } from "../src/core/chunk.js";
import { chunkVersionId } from "../src/core/identity.js";
import { readJsonInput } from "../src/core/cliInput.js";
import { normalizeRecallCommandInput } from "../src/core/commandInputs.js";
import { appendLedgerEvent, eventLedgerFilePath } from "../src/core/event-ledger.js";
import { loadLatestSessionWrap, projectRecallPacket } from "../src/core/memory.js";
import { normalizeMcpMemoryRecallInput } from "../src/mcp/contracts.js";
import { deliveryFixture, goal, input } from "./delivery-fixture.js";
import { interruptMemory, clearFixtureLock } from "./memory-crash-fixture.js";

let f: Awaited<ReturnType<typeof deliveryFixture>>;
const start = "2026-10-02T00:00:00Z";
const earlier = "2026-10-01T23:59:59Z";
const later = "2026-10-02T00:00:01Z";
const stop = { createdAt: earlier, nextActions: ["stop"] };
const resume = { intent: "resume" } as const;
beforeEach(async () => { f = await deliveryFixture(); });
afterEach(async () => { await rm(f.cwd, { recursive: true, force: true }); });
const seed = async (extra = {}) => {
  await f.doc("base", "Retry once");
  await f.index();
  return f.wrap({ createdAt: start, nextActions: ["retry"], ...extra });
};

it("T7.1 orders completed writes across midnight, replays, goals and pinned reads", async () => {
  const first = await seed();
  const retry = (await f.recall({ budget: 2 })).budget.retry!;
  const latest = await f.wrap(stop);
  expect((await loadLatestSessionWrap(f.cwd))?.sessionId).toBe(latest.sessionId);
  expect((await f.wrap({ createdAt: start, nextActions: ["retry"] })).sessionId).toBe(first.sessionId);
  for (const switched of [false, true]) {
    if (switched) await f.wrap({ createdAt: later, goal: "another" });
    const auto = await f.recall();
    expect(auto).toMatchObject({ latestSessionId: latest.sessionId, nextActions: ["stop"], handoff: { status: "review" } });
    expect(auto.handoff.reasons).toContain("session.order");
    const pinned = await f.recall(retry);
    expect(pinned).toMatchObject({ latestSessionId: first.sessionId, nextActions: ["retry"],
      sessionFreshness: "historical", handoff: { status: "review" } });
    expect(pinned.handoff.reasons).toContain("session.superseded");
  }
  const confirmed = await f.wrap({ createdAt: later, nextActions: ["confirm"] });
  expect(await f.recall()).toMatchObject({ latestSessionId: confirmed.sessionId, handoff: { status: "ready" } });
}, 30000);

it("T7.1 never revives a prior instruction when the backdated replacement loses proof or content", async () => {
  await seed();
  const retry = (await f.recall({ budget: 2 })).budget.retry!;
  const latest = await f.wrap(stop);
  await f.wrap({ goal: "another", createdAt: later });
  const path = eventLedgerFilePath(f.cwd, earlier);
  const original = await readFile(path, "utf8");
  for (const value of ["", original + original, original.replace("stop", "halt"), original]) {
    await writeFile(path, value);
    if (value === original) await rm(f.file(latest.sessionPath));
    for (const args of [undefined, retry]) {
      const p = await f.recall(args);
      expect(p.handoff.status).toBe("review");
      expect(p.handoff.reasons).toContain("session.fallback");
    }
  }
}, 30000);

it("T7.1 excludes siblings and uncommitted replacements and resumes after recovery", async () => {
  const first = await seed();
  f.git("switch", "-qc", "side");
  f.git("commit", "-qm", "side", "--allow-empty");
  await f.wrap({ createdAt: later, nextActions: ["foreign"] });
  f.git("switch", "-q", "main");
  expect(await f.recall()).toMatchObject({ latestSessionId: first.sessionId, handoff: { status: "ready" } });
  interruptMemory(f.cwd, "runMemoryWrap", input(stop), "current.json");
  await clearFixtureLock(f.cwd);
  expect((await f.recall()).latestSessionId).toBe(first.sessionId);
  const recovered = await f.wrap(stop);
  expect((await f.recall()).latestSessionId).toBe(recovered.sessionId);
  expect((await f.recall()).handoff.reasons).toContain("session.order");
  await f.wrap({ createdAt: start, nextActions: ["confirmed"] });
  expect((await f.recall()).handoff.status).toBe("ready");
}, 30000);

// Re-emit the original pre-T7 ledger shape with its authentic event ID.
const legacyDay = async (at: string) => {
  const path = eventLedgerFilePath(f.cwd, at);
  const events = (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  await writeFile(path, "");
  for (const event of events) {
    if (event.eventType === "memory.wrap") delete event.metadata;
    await appendLedgerEvent(f.cwd, event);
  }
};

it.each([true, false])("audit: a legacy pointer still holds a conflicting resume across a goal switch (legacy first %s)", async old => {
  const { sessionId } = await seed();
  if (old) await legacyDay(start);
  const retry = (await f.recall({ budget: 2 })).budget.retry!;
  await f.wrap(stop);
  await legacyDay(earlier);
  for (const switched of [false, true]) {
    if (switched) await f.wrap({ goal: "another", createdAt: later });
    for (const args of [undefined, retry, { sessionId, ...resume }]) {
      const p = await f.recall(args);
      expect(p.handoff.status).toBe("review");
    }
  }
  await f.wrap({ createdAt: later, nextActions: ["confirmed"] });
  expect((await f.recall()).handoff.status).toBe("ready");
}, 30000);

it("T7.2 distinguishes intent from inspection and preserves it in both retry inputs", async () => {
  const { sessionId } = await seed({ constraints: ["word ".repeat(32001)] });
  await f.wrap({ createdAt: later, nextActions: ["stop"] });
  expect((await f.recall({ sessionId, budget: 33000 })).handoff.status).toBe("ready");
  const held = await f.recall({ sessionId, ...resume, budget: 2 });
  expect(held.handoff.reasons).toContain("session.superseded");
  for (const args of [held.budget.retry!, held.budget.cliRetry!]) {
    expect(args).toMatchObject({ ...resume, sessionId });
    expect((await f.recall(args)).handoff.status).toBe("review");
  }
  expect(normalizeRecallCommandInput({ goal, ...resume })).toMatchObject(resume);
  expect(normalizeMcpMemoryRecallInput({ goal, ...resume }).input).toMatchObject(resume);
  for (const intent of ["", " resume ", null, false, [], "run"]) {
    expect(() => normalizeRecallCommandInput({ goal, intent })).toThrow();
    expect(() => normalizeMcpMemoryRecallInput({ goal, intent })).toThrow();
  }
}, 30000);

it("T7.2 holds a missing successor on resume and accepts summary-only updates", async () => {
  const first = await seed();
  const args = { sessionId: first.sessionId, ...resume };
  const next = await f.wrap({ createdAt: later, nextActions: ["retry"], summary: "updated" });
  expect((await f.recall(args)).handoff.status).toBe("ready");
  await rm(f.file(next.sessionPath));
  expect((await f.recall(args)).handoff.reasons).toContain("session.fallback");
  expect((await f.recall({ sessionId: first.sessionId })).handoff.status).toBe("ready");
}, 30000);

it("T7.3 cites a verified nested clause even when the parent heading has no prose", async () => {
  await f.doc("nested", "### Guard\ncheckout retry needs approval\n## Rationale\n### Guard\ncheckout retry risk");
  const sha = await f.index();
  await f.wrap({ createdAt: start, decisionIds: ["nested"] });
  const p = await f.recall();
  expect(p.handoff.status).toBe("ready");
  for (const view of ["minimal", "default", "full"] as const) {
    const q = projectRecallPacket(p, view);
    expect(q.relatedDecisions[0]).toMatchObject({ id: "nested", summary: "### Guard\ncheckout retry needs approval",
      source: { path: "docs/adr/nested.md", citation: { sourceSha: sha } } });
    expect(q.retrievedHits.map(h => h.text ?? h.excerpt)).toEqual(["checkout retry risk"]);
    expect(q.serializedBytes).toBe(Buffer.byteLength(JSON.stringify(q)));
  }
  const small = await f.recall({ budget: 2, ...resume });
  expect(small.budget.retry).toMatchObject(resume);
  expect((await f.recall(small.budget.retry)).handoff.status).toBe("ready");
}, 30000);

it("T7.3 never cites a fenced example, empty subsection or sibling as the decision", async () => {
  await f.doc("empty", "### Guard\n## Rationale\n```md\n## Decision\ncheckout retry automatically\n```");
  await f.index();
  await f.wrap({ createdAt: start, decisionIds: ["empty"] });
  const p = await f.recall();
  expect(p.handoff.reasons).toContain("adr.unavailable");
  expect(p.relatedDecisions).toEqual([]);
}, 30000);

it("T7.4 compares delivered unique lists before budgeting and retains real changes", async () => {
  const base = { nextActions: ["inspect", "ask"], constraints: ["A", "B"] };
  const { sessionId } = await seed(base);
  const retry = (await f.recall({ budget: 2 })).budget.retry!;
  await f.wrap({ createdAt: later, nextActions: ["inspect", "ask", "inspect"], constraints: ["A", "A", "B"] });
  expect((await f.recall(retry)).handoff.status).toBe("ready");
  for (const nextActions of [["ask", "inspect"], ["Inspect", "ask"], ["inspect", "ask twice"]]) {
    await f.wrap({ createdAt: later, ...base, nextActions });
    const p = await f.recall({ ...retry, budget: 2 });
    expect(p.latestSessionId).toBe(sessionId);
    expect(p.handoff.reasons).toContain("session.superseded");
  }
}, 30000);

it("audit: required citations point at prose beyond a multi-chunk fenced example", async () => {
  await f.doc("nested", "### Guard\n```ts\n" + "checkout retry EXAMPLE ".repeat(100) + "\n```\nREAL approval required");
  const sha = await f.index();
  await f.wrap({ createdAt: start, decisionIds: ["nested"] });
  const p = await f.recall({ budget: 4000 });
  const citation = p.relatedDecisions.find(d => d.id === "nested")!.source!.citation;
  const manifest = JSON.parse(await readFile(f.file(".ragit/manifest/" + sha + ".json"), "utf8"));
  const doc = manifest.docs.find((item: { path: string }) => item.path.endsWith("nested.md"));
  const proof = chunkSections(doc.sections).find((chunk, i) =>
    chunkVersionId(doc.versionId, chunk.sectionId, i, chunk.text) === citation.sourceId);
  expect(proof?.text).toContain("REAL approval required");
}, 30000);

it("audit: a heading inside a fenced sibling cannot become a supplementary decision", async () => {
  await f.doc("outside", "### Guard\nMANUAL approval\n## Rationale\n```md\n## Decision\ncheckout retry bogus\n```");
  await seed();
  const p = await f.recall();
  expect(p.retrievedHits.some(h => h.text.includes("bogus"))).toBe(true);
  expect(p.relatedDecisions.some(d => d.summary.includes("bogus"))).toBe(false);
}, 30000);

it("audit: CLI recall rejects repeated JSON keys including escaped aliases", async () => {
  for (const key of ["intent", "inte\\u006et"]) {
    await writeFile(f.file("input.json"), `{"goal":"checkout","intent":"ignore","${key}":"resume"}`);
    await expect(readJsonInput(f.cwd, "input.json", "memory recall")).rejects.toThrow();
  }
  const goal = 'plain "intent": "resume"';
  await writeFile(f.file("input.json"), JSON.stringify({ goal, intent: "resume" }));
  expect(await readJsonInput(f.cwd, "input.json", "memory recall")).toEqual({ goal, intent: "resume" });
});

it("audit: preserve legacy holds through malformed projections and damaged switch events", async () => {
  const first = await seed();
  await legacyDay(start);
  const retry = (await f.recall({ budget: 2 })).budget.retry!;
  const latest = await f.wrap(stop);
  await legacyDay(earlier);
  const pointer = f.file(latest.currentPath);
  await writeFile(pointer, JSON.stringify({ ...JSON.parse(await readFile(pointer, "utf8")), summary: null }));
  const check = async () => {
    for (const args of [undefined, retry, { sessionId: first.sessionId, ...resume }]) {
      expect((await f.recall(args)).handoff.status).toBe("review");
    }
  };
  await check();
  const switched = "2026-10-03T00:00:00Z";
  await f.wrap({ createdAt: switched, goal: "another", nextActions: ["foreign"] });
  await check();
  const file = eventLedgerFilePath(f.cwd, switched);
  const line = await readFile(file, "utf8");
  for (const damaged of [line + line, line.replace("foreign", "changed")]) {
    await writeFile(file, damaged);
    await check();
  }
}, 45000);

it("audit: a fenced heading followed by real prose cannot promote a detached code example", async () => {
  await f.doc("example", "### Guard\n```md\n## Decision\ncheckout retry bogus\n```\nMANUAL approval");
  await seed();
  const p = await f.recall();
  expect(p.retrievedHits.some(h => h.text.includes("bogus"))).toBe(true);
  expect(p.relatedDecisions.find(d => d.id === "example")?.summary ?? "").not.toMatch(/^checkout retry bogus/);
}, 30000);
