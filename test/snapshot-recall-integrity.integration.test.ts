import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listArtifactRecords, reviewArtifacts, sessionMaterialize } from "../src/core/artifacts.js";
import { packContext } from "../src/core/context.js";
import { runIngest } from "../src/core/ingest.js";
import { loadSnapshotManifest } from "../src/core/manifest.js";
import { recallMemory, runMemoryWrap } from "../src/core/memory.js";
import { searchKnowledge } from "../src/core/retrieval.js";

describe("snapshot and recall integrity", () => {
  let cwd: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const doc = (name: string, body: string) =>
    writeFile(path.join(cwd, "docs", name), `---\ntype: spec\n---\n# Snapshot Selection\n${body}\n`);
  const commit = (message: string) => {
    git("add", "--", "docs");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  const capture = async (goal: string) => {
    const createdAt = "2026-04-10T10:00:00.000Z";
    await sessionMaterialize(cwd, {
      goal, createdAt,
      turns: [{ turnId: "t1", role: "user", content: "Please keep answers concise for payments.", createdAt }],
      toolTraces: [{ traceId: "t2", title: "payments failed", command: "test", error: "Error: payments regression", createdAt }],
    });
    const feedback = (await listArtifactRecords(cwd)).find((record) => record.kind === "feedback")!;
    await reviewArtifacts(cwd, { updates: [{ artifactId: feedback.artifactId, nextStatus: "reviewed" }] });
    return feedback.artifactId;
  };
  const wrap = (goal: string, action: string, createdAt: string) => runMemoryWrap(cwd, {
    goal, createdAt, summary: action, constraints: [action], nextActions: [action],
    decisions: [{ id: action, title: action, summary: action }],
    openLoops: [{ id: action, title: action, status: "open", nextAction: action }],
    promotionCandidates: [],
  });

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), "ragit-integrity-"));
    git("init", "-b", "main");
    git("config", "user.name", "test");
    git("config", "user.email", "test@example.com");
    await mkdir(path.join(cwd, "docs"));
    await doc("base.spec.md", "Original kiwi snapshot.");
  });
  afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });

  it("P0-1 keeps a one-chunk snapshot searchable after a better matching version is indexed", async () => {
    const a = commit("base");
    await runIngest(cwd, { all: true });
    const query = "zebra update";
    const before = await searchKnowledge(cwd, query, { at: a });
    expect(before.hits).toHaveLength(1);
    await doc("base.spec.md", query);
    commit("replace");
    await runIngest(cwd, { since: a });
    expect((await searchKnowledge(cwd, query, {})).hits[0]?.text).toBe(query);
    expect.soft((await searchKnowledge(cwd, query, { at: a })).hits).toEqual(before.hits);
    expect((await packContext(cwd, query, { at: a })).hits).toEqual(before.hits);
  }, 30_000);

  it("P0-1 keeps the same ranked citations across multiple batches of chunk IDs", async () => {
    const body = Array.from({ length: 215 }, (_, index) => `## Part ${index}\nkiwi item ${index}`).join("\n");
    await doc("base.spec.md", body);
    const a = commit("many sections");
    await runIngest(cwd, { all: true });
    const query = () => searchKnowledge(cwd, "kiwi item 109", { at: a, topK: 3 });
    const before = await query();
    expect(before.hits[0]?.text).toBe("kiwi item 109");
    await doc("base.spec.md", body.replaceAll("kiwi", "zebra"));
    commit("change all sections");
    await runIngest(cwd, { since: a });
    expect((await query()).hits).toEqual(before.hits);
  }, 30_000);

  it("P0-2 pins session and evidence to indexed membership across branch switches and reviews", async () => {
    const a = commit("base");
    await runIngest(cwd, { all: true, scope: "all" });
    git("switch", "-qc", "payments");
    await doc("side.spec.md", "branch update");
    const b = commit("side");
    const id = await capture("payments");
    await runIngest(cwd, { all: true });
    expect((await searchKnowledge(cwd, "payments", { scope: "session" })).hits).toEqual([]);
    await runIngest(cwd, { all: true, scope: "all" });
    const session = async (at: string) => (await searchKnowledge(cwd, "payments", { scope: "session", at })).hits;
    const indexed = await session(b);
    expect(indexed.map((hit) => hit.artifactId)).toContain(id);
    expect(indexed.every((hit) => hit.scope === "session")).toBe(true);
    expect((await searchKnowledge(cwd, "payments", { at: b, scope: "evidence" })).hits.length).toBeGreaterThan(0);
    await doc("side.spec.md", "next version");
    const c = commit("durable only");
    await runIngest(cwd, { since: b });
    const durable = await loadSnapshotManifest(cwd, c);
    expect(durable.chunks.every((chunk) => durable.docs.some((d) => d.id === chunk.documentId))).toBe(true);
    expect(await session(c)).toEqual([]);
    git("switch", "-q", "main");
    expect.soft(await session(a)).toHaveLength(0);
    expect.soft((await searchKnowledge(cwd, "payments", { scope: "evidence", at: a })).hits).toHaveLength(0);
    expect.soft((await packContext(cwd, "payments", { scope: "all", at: a })).hits.some((hit) => hit.artifactId)).toBe(false);
    await runIngest(cwd, { all: true, scope: "all" });
    expect.soft((await loadSnapshotManifest(cwd, a)).artifactEntries).toEqual([]);
    expect.soft(await session(a)).toHaveLength(0);
    await reviewArtifacts(cwd, { updates: [{ artifactId: id, nextStatus: "retracted", reason: "later review" }] });
    expect((await session(b)).map((hit) => hit.citation)).toEqual(indexed.map((hit) => hit.citation));
  }, 30_000);

  it("P0-3 removes both a renamed path and the previous version of a blocked document", async () => {
    await doc("old.spec.md", "Rename me.");
    await doc("unchanged.spec.md", "Preserved text.");
    const a = commit("base");
    await runIngest(cwd, { all: true });
    git("mv", "docs/old.spec.md", "docs/renamed.spec.md");
    await doc("base.spec.md", "API_TOKEN=super-secret-value\nPRIVATE_KEY=-----BEGIN PRIVATE KEY-----");
    const b = commit("rename and block");
    const result = await runIngest(cwd, { since: a });
    expect(result.admission.blocked).toBe(1);
    const incremental = await loadSnapshotManifest(cwd, b);
    const paths = incremental.docs.map((entry) => entry.path);
    expect.soft(paths).toEqual(["docs/renamed.spec.md", "docs/unchanged.spec.md"]);
    expect.soft(incremental.chunkScopes?.durable).toHaveLength(2);
    expect.soft(incremental.chunks).toHaveLength(2);
    await runIngest(cwd, { all: true });
    const full = await loadSnapshotManifest(cwd, b);
    expect.soft(incremental.docs.map(({ path, hash }) => ({ path, hash })))
      .toEqual(full.docs.map(({ path, hash }) => ({ path, hash })));
    expect((await searchKnowledge(cwd, "kiwi", { at: a })).hits.some((hit) => hit.path === "docs/base.spec.md")).toBe(true);
  }, 30_000);

  it("P0-4 excludes foreign working state and both reviewed and captured artifacts", async () => {
    commit("base");
    await runIngest(cwd, { all: true });
    git("switch", "-qc", "payments");
    await doc("side.spec.md", "branch update");
    commit("side");
    await wrap("payments", "ship-payments", "2026-04-01T00:00:00.000Z");
    await capture("payments");
    const different = await recallMemory(cwd, "login");
    expect.soft(different.packet.nextActions).toEqual([]);
    expect.soft(different.packet.retrievedHits.filter((hit) => hit.artifactId)).toHaveLength(0);
    const same = await recallMemory(cwd, "payments");
    expect(same.packet.nextActions).toEqual(["ship-payments"]);
    expect(same.packet.retrievedHits.some((hit) => hit.artifactKind === "feedback")).toBe(true);
    git("switch", "-q", "main");
    for (const goal of ["login", "payments"]) {
      const { packet } = await recallMemory(cwd, goal);
      expect.soft(packet).toMatchObject({
        goal, constraints: [], nextActions: [], openLoops: [], relatedDecisions: [],
        sourceHeadSha: null, latestSessionId: null,
      });
      expect.soft(packet.retrievedHits.filter((hit) => hit.artifactId)).toHaveLength(0);
      expect.soft(packet.warnings.some((warning) => warning.includes("working memory"))).toBe(true);
    }
  }, 30_000);

  it("P0-4 keeps an unbound wrap local to an unborn repository", async () => {
    await wrap("login", "before-commit", "2026-04-01T00:00:00.000Z");
    expect((await recallMemory(cwd, "login")).packet.nextActions).toEqual(["before-commit"]);
    commit("first");
    expect((await recallMemory(cwd, "login")).packet.nextActions).toEqual([]);
  }, 30_000);

  it("P0-4 resumes one older compatible session without mixing in the latest goal", async () => {
    const a = commit("base");
    const first = await wrap("login", "check-login", "2026-04-01T00:00:00.000Z");
    await doc("new.spec.md", "unrelated changes");
    commit("advance");
    await wrap("payments", "ship-payments", "2026-04-02T00:00:00.000Z");
    const { packet } = await recallMemory(cwd, "login");
    expect(packet).toMatchObject({
      snapshotSha: null, sourceHeadSha: a, latestSessionId: first.sessionId,
      constraints: ["check-login"], nextActions: ["check-login"],
      openLoops: [{ title: "check-login" }], relatedDecisions: [{ title: "check-login" }],
    });
  }, 30_000);
});
