import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { eventLedgerFilePath } from "../src/core/event-ledger.js";
import { deliveryFixture } from "./delivery-fixture.js";

let f: Awaited<ReturnType<typeof deliveryFixture>>;
const createdAt = "2026-10-01T00:00:00Z";
beforeEach(async () => { f = await deliveryFixture(); });
afterEach(async () => { await rm(f.cwd, { recursive: true, force: true }); });
const seed = async () => {
  await f.doc("rule", "Checkout only once");
  await f.index();
  return f.wrap({ createdAt });
};

it("T6.1 holds a damaged or deleted newer checkpoint after switching goals", async () => {
  const a = await seed();
  const b = await f.wrap({ createdAt, nextActions: ["stop"] });
  await f.wrap({ createdAt, goal: "other" });
  const file = f.file(b.sessionPath);
  const original = await readFile(file);
  for (const damage of [true, false]) {
    if (damage) await writeFile(file, "{}");
    else await rm(file);
    const packet = await f.recall({ budget: 3 });
    expect(packet.latestSessionId).toBe(a.sessionId);
    expect(packet.handoff.reasons).toContain("session.fallback");
    expect((await f.recall(packet.budget.retry)).handoff.status).toBe("review");
  }
  await writeFile(file, original);
  const restored = await f.recall();
  expect(restored.latestSessionId).toBe(b.sessionId);
  expect(restored.handoff.status).toBe("ready");
}, 30000);

it("T6.1 reserves the ordinal of a deleted completed session", async () => {
  await seed();
  const b = await f.wrap({ createdAt, nextActions: ["hold"] });
  await rm(f.file(b.sessionPath));
  const c = await f.wrap({ createdAt, nextActions: ["recovered"] });
  expect(c.sessionId.split("-")[2]).toBe("00000003");
  expect((await f.recall()).handoff.status).toBe("ready");
}, 30000);

it("T6.1 ignores newer unrelated goals and siblings, even with missing files", async () => {
  const a = await seed();
  f.git("switch", "-qc", "side");
  f.git("commit", "--allow-empty", "-qm", "side");
  const side = await f.wrap({ createdAt, nextActions: ["FOREIGN"] });
  await rm(f.file(side.sessionPath));
  f.git("switch", "-q", "main");
  await f.wrap({ goal: "another goal", createdAt });
  const p = await f.recall();
  expect(p.latestSessionId).toBe(a.sessionId);
  expect(p.handoff.status).toBe("ready");
  expect(p).toMatchObject({ sessionFreshness: "current" });
  expect(JSON.stringify(p)).not.toContain("FOREIGN");
}, 30000);

it("audit: an unreadable replacement does not break an exact historical read", async () => {
  const a = await seed();
  const retry = (await f.recall({ budget: 2 })).budget.retry!;
  const b = await f.wrap({ createdAt, nextActions: ["stop"] });
  await f.wrap({ createdAt, goal: "other" });
  await rm(f.file(b.sessionPath));
  await mkdir(f.file(b.sessionPath));
  for (const args of [undefined, retry]) {
    expect((await f.recall(args)).handoff.reasons).toContain("session.fallback");
  }
  expect(await f.recall({ sessionId: a.sessionId })).toMatchObject({
    sessionFreshness: "unavailable", nextActions: ["inspect"],
  });
  await expect(f.recall({ sessionId: b.sessionId })).rejects.toMatchObject({ code: "MEMORY_SESSION_INVALID" });
}, 30000);

it("audit: missing, changed or duplicated completion proof cannot clear a hold", async () => {
  const a = await seed();
  const retry = (await f.recall({ budget: 2 })).budget.retry!;
  const b = await f.wrap({ createdAt, nextActions: ["stop"] });
  await f.wrap({ createdAt, goal: "another" });
  const file = eventLedgerFilePath(f.cwd, createdAt);
  const original = await readFile(file, "utf8");
  const line = original.split("\n").find(row => row.includes(b.sessionId))! + "\n";
  for (const replacement of ["", line.replace("stop", "halt"), line + line]) {
    await writeFile(file, original.replace(line, replacement));
    for (const args of [undefined, retry]) {
      const p = await f.recall(args);
      expect(p.latestSessionId).toBe(a.sessionId);
      expect(p.sessionFreshness).toBe("unavailable");
      expect(p.handoff.reasons).toContain("session.fallback");
    }
  }
  await rm(f.file(b.sessionPath));
  const incomplete = JSON.stringify({ sessionId: b.sessionId, eventType: "memory.wrap", sourceHeadSha: null }) + "\n";
  for (const replacement of [incomplete + line, line + incomplete, line + line, line.replace("stop", "halt")]) {
    await writeFile(file, original.replace(line, replacement));
    for (const args of [undefined, retry]) {
      expect((await f.recall(args)).handoff.reasons).toContain("session.fallback");
    }
  }
}, 30000);
