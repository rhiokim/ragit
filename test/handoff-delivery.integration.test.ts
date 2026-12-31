import { readFile, rm, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { clearFixtureLock, interruptMemory } from "./memory-crash-fixture.js";
import { deliveryFixture, input } from "./delivery-fixture.js";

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
