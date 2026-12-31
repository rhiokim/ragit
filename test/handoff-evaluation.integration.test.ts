import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import scenarios from "../benchmarks/handoff/v1/scenarios.json";
import { sessionMaterialize } from "../src/core/artifacts.js";
import { runIngest } from "../src/core/ingest.js";
import { loadSnapshotManifest } from "../src/core/manifest.js";
import { recallMemory, runMemoryWrap } from "../src/core/memory.js";
import { searchKnowledge } from "../src/core/retrieval.js";

it("P2-2 handoff v1 preserves task accuracy and isolation while reducing context", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "ragit-handoff-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const doc = (name: string, body: string) => writeFile(path.join(cwd, "docs", name + ".md"), "---\ntype: spec\n---\n## Guide\n" + body);
  const content = async (sha: string) => (await loadSnapshotManifest(cwd, sha)).docs
    .map(({ path, docType, hash, sections }) => ({ path, docType, hash, sections }));
  const commit = (message: string) => {
    git("add", "docs");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  const metrics = { snapshotDrift: 0, crossBranchLeaks: 0, goalLeaks: 0, decisionErrors: 0,
    incrementalMismatches: 0, correct: 0, cases: scenarios.length, budgetedUnits: 0, baselineUnits: 0 };
  try {
    git("init", "-b", "main");
    git("config", "user.name", "test");
    git("config", "user.email", "test@example.com");
    await mkdir(path.join(cwd, "docs"));
    await doc("guide", "original");
    await doc("stable", "shared guidance");
    const base = commit("base");
    await runIngest(cwd, { all: true });
    const historical = async () => (await searchKnowledge(cwd, "checkout", { at: base })).hits;
    const before = await historical();
    expect(before.length).toBeGreaterThan(0);
    for (const item of scenarios) {
      await runMemoryWrap(cwd, {
        goal: item.goal, summary: item.summary, createdAt: item.createdAt, constraints: [item.constraint],
        nextActions: [item.action], decisions: [{ id: "d", title: "Confirmed", summary: item.decision }],
        openLoops: [{ id: "o", title: item.loop, status: "open", nextAction: item.action }], promotionCandidates: [],
      });
    }
    const goal = scenarios[0].goal;
    git("switch", "-qc", "side");
    await doc("side", "FOREIGN_BRANCH");
    commit("side");
    await runMemoryWrap(cwd, { goal, summary: "FOREIGN_BRANCH", constraints: [], decisions: [], openLoops: [],
      nextActions: ["FOREIGN_BRANCH"], promotionCandidates: [], createdAt: "2026-08-02T00:00:00Z" });
    git("switch", "-q", "main");
    await doc("guide", "checkout 로그인 ".repeat(60));
    const head = commit("update");
    await runIngest(cwd, { since: base });
    const incremental = await content(head);
    expect(incremental).toHaveLength(2);
    await runIngest(cwd, { all: true });
    metrics.incrementalMismatches += Number(!isDeepStrictEqual(incremental, await content(head)));
    metrics.snapshotDrift += Number(!isDeepStrictEqual(before, await historical()));
    const createdAt = "2026-08-03T00:00:00Z";
    await sessionMaterialize(cwd, { goal, createdAt, turns: [], toolTraces: [
      { traceId: "t", title: "Checkout failed", command: "test", error: "Error: checkout failed", createdAt },
    ] });
    for (const item of scenarios) {
      const full = (await recallMemory(cwd, item.goal, { budget: 10000 })).packet;
      const brief = (await recallMemory(cwd, item.goal, { budget: 25 })).packet;
      if (item.goal === goal) expect(full.retrievedHits.some((hit) => hit.artifactKind === "failure")).toBe(true);
      for (const packet of [brief, full]) {
        const body = JSON.stringify(packet);
        metrics.crossBranchLeaks += Number(body.includes("FOREIGN_BRANCH"));
        metrics.goalLeaks += Number(scenarios.some((other) => other !== item &&
          [other.action, other.constraint, other.summary].some((field) => body.includes(field))));
        metrics.decisionErrors += Number(!isDeepStrictEqual(packet.relatedDecisions.map((d) => d.summary), [item.decision]));
      }
      const correct = [brief, full].every((packet) =>
        packet.goal === item.goal && packet.summary === item.summary &&
        isDeepStrictEqual(packet.constraints, [item.constraint]) && isDeepStrictEqual(packet.nextActions, [item.action]) &&
        isDeepStrictEqual(packet.openLoops.map((loop) => [loop.title, loop.nextAction]), [[item.loop, item.action]]));
      metrics.correct += Number(correct);
      expect(brief.budget).toBeDefined();
      expect(brief.budget.used).toBeLessThanOrEqual(25);
      metrics.budgetedUnits += brief.budget.used;
      metrics.baselineUnits += full.budget.used;
    }
    console.log(JSON.stringify({ handoffV1: metrics }));
    expect(metrics).toMatchObject({ snapshotDrift: 0, crossBranchLeaks: 0, goalLeaks: 0, decisionErrors: 0,
      incrementalMismatches: 0, correct: scenarios.length });
    expect(metrics.budgetedUnits).toBeLessThan(metrics.baselineUnits);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 90_000);
