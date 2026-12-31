import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listArtifactRecords, reviewArtifacts, sessionMaterialize } from "../src/core/artifacts.js";
import { defaultConfig, writeConfig } from "../src/core/config.js";
import { runIngest } from "../src/core/ingest.js";
import { formatRecallPacket, normalizeSessionWrapInput, promoteMemory, recallMemory, runMemoryWrap } from "../src/core/memory.js";
import type { SessionWrapInput } from "../src/core/memoryTypes.js";
import { ensureRagitStructure } from "../src/core/project.js";

const goal = "redis migration";
const work = { id: "redis-v1", title: "Original", summary: "Keep redis" };
const wrap: SessionWrapInput = {
  goal, summary: "Adapter ready", constraints: ["Stay offline"], decisions: [work],
  openLoops: [], nextActions: ["Check tests"], promotionCandidates: [],
};
let cwd: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const adr = async (id: string, metadata: string, body: string) => {
  await mkdir(path.join(cwd, "docs/adr"), { recursive: true });
  await writeFile(path.join(cwd, "docs/adr", id + ".md"),
    ["---", "type: adr", "id: " + id, metadata, "---", "## Decision", body].join("\n"));
};
const index = async () => {
  git("add", "docs");
  git("commit", "-qm", "index decisions");
  await runIngest(cwd, { all: true });
};

describe("recall quality", () => {
  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), "ragit-recall-quality-"));
    git("init", "-b", "main");
    git("config", "user.name", "test");
    git("config", "user.email", "test@example.com");
  });
  afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });

  it("P2-1 budgets the masked handoff across views with a complete retry", async () => {
    await runMemoryWrap(cwd, wrap);
    const { packet } = await recallMemory(cwd, goal, { budget: 8 });
    expect(packet.relatedDecisions).toEqual([]);
    expect(packet.nextActions).toEqual(["Check tests"]);
    expect(packet.budget).toMatchObject({ limit: 8, used: 8, omitted: { relatedDecisions: 1 } });
    for (const view of ["minimal", "default", "full"] as const) {
      const result = formatRecallPacket(packet, view);
      expect(JSON.parse(result.json).budget).toEqual(packet.budget);
      expect(result.markdown).toContain("--budget " + packet.budget.required);
      expect(result.json + result.markdown).not.toContain("Keep redis");
    }
    const retry = await recallMemory(cwd, goal, { budget: packet.budget.required });
    expect(retry.packet.relatedDecisions[0]).toMatchObject(work);
    expect(retry.packet.budget.used).toBe(packet.budget.required);
    expect(retry.packet.budget.omitted).toEqual({});
  });

  it("P2-1 bounds oversized summaries by default without cutting items or losing the next action", async () => {
    await runMemoryWrap(cwd, { ...wrap, summary: "progress ".repeat(1300) });
    const { packet } = await recallMemory(cwd, goal);
    expect(packet.summary).toBeNull();
    expect(packet.nextActions).toEqual(wrap.nextActions);
    expect(packet.budget).toMatchObject({ limit: 1200, omitted: { summary: 1 } });
    expect(packet.budget.used).toBeLessThanOrEqual(1200);
  });

  it("P2-1 rejects invalid budgets before any writes and exposes the CLI option", async () => {
    for (const budget of [0, 1, -1, 1.1, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(recallMemory(cwd, goal, { budget })).rejects.toThrow(/budget/);
    }
    await expect(readFile(path.join(cwd, ".ragit/config.toml"))).rejects.toMatchObject({ code: "ENOENT" });
    const cli = (...args: string[]) => spawnSync(process.execPath,
      ["--import", "tsx", "src/cli-entry.ts", "memory", "recall", goal, "--cwd", cwd, "--format", "json", ...args],
      { encoding: "utf8" });
    for (const args of [["--budget", ""], ["--budget", "bad", "--budget", "8"], ["--budget", "8", "--budget", "8"]]) {
      expect(cli(...args).status).not.toBe(0);
    }
    const result = cli("--budget", "8");
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).data.budget.limit).toBe(8);
  }, 20_000);

  it("P2-3 resolves indexed replacements, invalidations and dependencies before selection", async () => {
    await adr("redis-v1", "", "Keep redis");
    await adr("redis-v2", "supersedes: redis-v1\ninvalidates: cache", "Remove redis");
    await adr("cache", "", "Use cache");
    await adr("dependent", "dependsOn: cache", "Cache dependent");
    await adr("next", "dependsOn: [redis-v2]", "Adopt replacement");
    await index();
    await runMemoryWrap(cwd, wrap);
    await adr("redis-v2", "", "Uncommitted reversal");
    const { packet } = await recallMemory(cwd, goal);
    expect(packet.relatedDecisions.map((item) => item.summary).sort()).toEqual(["Adopt replacement", "Remove redis"]);
    expect(packet.retrievedHits.map((hit) => hit.path).sort()).toEqual(["docs/adr/next.md", "docs/adr/redis-v2.md"]);
    expect(packet.warnings.join(" ")).toMatch(/supersed/);
    expect(packet.warnings.join(" ")).toMatch(/invalidat/);
    expect(packet.warnings.join(" ")).toMatch(/depend/);
  }, 30_000);

  it("P2-3 applies decisions outside top K and ignores expired or malformed overrides", async () => {
    await ensureRagitStructure(cwd);
    const config = defaultConfig();
    config.memory.recall_top_k = 1;
    await writeConfig(cwd, config);
    await adr("redis-v1", "", goal);
    await adr("remove", "supersedes: redis-v1", "New policy");
    await adr("expired", "invalidates: remove\nvalidUntil: 2001-01-01", "Expired");
    await adr("broken", "supersedes: remove\nvalidFrom: 2030-02-31", "Broken");
    await index();
    await runMemoryWrap(cwd, wrap);
    const { packet } = await recallMemory(cwd, goal);
    expect(packet.relatedDecisions.map((item) => item.id)).not.toContain("redis-v1");
    expect(packet.retrievedHits.some((hit) => hit.path.endsWith("redis-v1.md"))).toBe(false);
    expect(packet.warnings.join(" ")).toMatch(/supersed/);
  }, 30_000);

  it("P2-3 handles future, expired, cyclic, missing and ambiguous working decisions in degraded recall", async () => {
    const decisions = [
      work, { ...work, id: "future", validFrom: "2999-01-01", invalidates: [work.id] },
      { ...work, id: "expired", validUntil: "2000-01-01T00:00:00Z" },
      { ...work, id: "a", dependsOn: ["b"] }, { ...work, id: "b", dependsOn: ["a"] },
      { ...work, id: "missing", dependsOn: ["absent"] },
      { ...work, id: "dup" }, { ...work, id: "dup", summary: "Conflicting" },
    ];
    await runMemoryWrap(cwd, { ...wrap, decisions });
    const { packet } = await recallMemory(cwd, goal);
    expect(packet.relatedDecisions.map((item) => item.id)).toEqual([work.id]);
    expect(packet.warnings.join(" ")).toMatch(/cycle/);
    expect(packet.warnings.join(" ")).toMatch(/duplicate/);
    for (const fields of [{ validFrom: "" }, { validUntil: "2020-02-31" },
      { validFrom: "2025-01-01", validUntil: "2024-01-01" }, { supersedes: ["ok", ""] }, { dependsOn: "x" }]) {
      expect(() => normalizeSessionWrapInput({ ...wrap, decisions: [{ ...work, ...fields }] })).toThrow();
    }
  });

  it("P2-3 keeps replacements transitive and rejects empty or repeated ADR boundaries", async () => {
    await adr("first", "", "Prior");
    await adr("middle", "supersedes: first", "Interim");
    await adr("latest", "supersedes: middle", "Final");
    await adr("empty", "validUntil:", "Ambiguous");
    await adr("repeated", "validFrom: 2999-01-01\nvalidFrom: 2000-01-01", "Ambiguous");
    await index();
    const { packet } = await recallMemory(cwd, goal);
    expect(packet.relatedDecisions.map((item) => item.id)).toEqual(["latest"]);
    expect(packet.warnings.join(" ")).toMatch(/invalid-metadata/);
  }, 30_000);

  it("P2-3 respects supersedes on reviewed evidence without mutating artifact history", async () => {
    const createdAt = "2026-09-01T10:00:00Z";
    await sessionMaterialize(cwd, { goal, createdAt,
      turns: [{ role: "user", turnId: "u", content: "Please keep answers concise for redis.", createdAt }],
      toolTraces: [{ traceId: "t", title: "Redis failed", command: "test", error: "Error: redis failed", createdAt }],
    });
    const artifacts = await listArtifactRecords(cwd);
    const prior = artifacts.find((item) => item.kind === "failure")!.artifactId;
    const newer = artifacts.find((item) => item.kind === "feedback")!.artifactId;
    await reviewArtifacts(cwd, { updates: [
      { artifactId: prior, nextStatus: "reviewed" },
      { artifactId: newer, nextStatus: "reviewed", supersedes: [prior] },
    ] });
    const { packet } = await recallMemory(cwd, goal);
    expect(packet.retrievedHits.map((item) => item.artifactId)).toEqual([newer]);
    expect((await listArtifactRecords(cwd)).find((item) => item.artifactId === prior)?.status).toBe("reviewed");
  });

  it("P2-3 carries explicit decision relationships through promotion and ingest", async () => {
    const candidate = { kind: "decision" as const, id: "replacement", title: "Replace", summary: "Remove redis",
      supersedes: ["redis-v1"], invalidates: ["cache"], dependsOn: ["foundation"], validFrom: "2001-01-01" };
    const result = await promoteMemory(cwd, { promotionCandidates: [candidate] });
    expect(await readFile(path.join(cwd, result.createdFiles[0]), "utf8")).toContain("supersedes: redis-v1");
    await adr("foundation", "", "Base");
    await index();
    await runMemoryWrap(cwd, wrap);
    const { packet } = await recallMemory(cwd, goal);
    expect(packet.relatedDecisions.map((item) => item.id).sort()).toEqual(["foundation", "replacement"]);
  }, 30_000);
});
