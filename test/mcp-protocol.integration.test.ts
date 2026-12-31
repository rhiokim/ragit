import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { defaultConfig, writeConfig } from "../src/core/config.js";
import { runIngest } from "../src/core/ingest.js";
import { runMemoryWrap } from "../src/core/memory.js";
import { ensureRagitStructure } from "../src/core/project.js";
import {
  MCP_HELP_TEXT,
  parseMcpStartupArgs,
} from "../src/mcp/startup.js";

const REPO_ROOT = process.cwd();
const MCP_ENTRY = path.join(REPO_ROOT, "src", "mcp-entry.ts");
const tempDirs: string[] = [];
const activeClients: Array<{ client: Client; transport: StdioClientTransport }> = [];

const git = (cwd: string, args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const makeTempDir = async (prefix: string): Promise<string> => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(cwd);
  return cwd;
};

const snapshotTree = async (cwd: string, relative = ""): Promise<Record<string, string>> => {
  const result: Record<string, string> = {};
  const directory = path.join(cwd, relative);
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!relative && entry.name === ".git") continue;
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      Object.assign(result, await snapshotTree(cwd, child));
    } else if (entry.isFile()) {
      result[child] = createHash("sha256").update(await readFile(path.join(cwd, child))).digest("hex");
    }
  }
  return result;
};

const createIndexedRepository = async (): Promise<string> => {
  const cwd = await makeTempDir("ragit-mcp-protocol-");
  git(cwd, ["init", "-b", "main"]);
  git(cwd, ["config", "user.email", "ragit@example.com"]);
  git(cwd, ["config", "user.name", "ragit-test"]);
  await mkdir(path.join(cwd, "docs"), { recursive: true });
  await writeFile(
    path.join(cwd, "docs", "mcp.spec.md"),
    "---\ntype: spec\narchitecture_view: lld\n---\n# MCP\nRead-only MCP retrieval preserves every repository byte.\n",
    "utf8",
  );
  git(cwd, ["add", "--", "docs/mcp.spec.md"]);
  git(cwd, ["commit", "-m", "seed MCP document"]);
  await ensureRagitStructure(cwd);
  await writeConfig(cwd, defaultConfig());
  await runIngest(cwd, { all: true });
  return cwd;
};

const createPlainGitRepository = async (): Promise<string> => {
  const cwd = await makeTempDir("ragit-mcp-plain-git-");
  git(cwd, ["init", "-b", "main"]);
  await writeFile(path.join(cwd, "README.md"), "# Plain Git repository\n", "utf8");
  return cwd;
};

const openStdioClient = async (cwd: string) => {
  const stderrChunks: string[] = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", MCP_ENTRY, "--cwd", cwd],
    cwd: REPO_ROOT,
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => stderrChunks.push(String(chunk)));
  const client = new Client({ name: "ragit-protocol-test", version: "1.0.0" });
  await client.connect(transport);
  activeClients.push({ client, transport });
  return {
    client,
    transport,
    stderr: () => stderrChunks.join(""),
  };
};

const callPreservingBytes = async <T>(cwd: string, call: () => Promise<T>): Promise<T> => {
  const before = await snapshotTree(cwd);
  const result = await call();
  expect(await snapshotTree(cwd)).toEqual(before);
  return result;
};

const envelopeFor = (rawResult: unknown): Record<string, unknown> => {
  const result = CallToolResultSchema.parse(rawResult);
  const content = result.content[0];
  if (!content || content.type !== "text") throw new Error("expected MCP text content");
  const envelope = JSON.parse(content.text) as Record<string, unknown>;
  expect(envelope).toEqual(result.structuredContent);
  return envelope;
};

afterEach(async () => {
  await Promise.all(
    activeClients.splice(0).map(({ client }) => client.close().catch(() => undefined)),
  );
  await Promise.all(tempDirs.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

describe("ragit-mcp startup parser", () => {
  it("parses omitted, separate, inline, and help arguments", () => {
    expect(parseMcpStartupArgs([])).toEqual({ cwd: undefined, help: false });
    expect(parseMcpStartupArgs(["--cwd", "./repo"])).toEqual({ cwd: "./repo", help: false });
    expect(parseMcpStartupArgs(["--cwd=./repo"])).toEqual({ cwd: "./repo", help: false });
    expect(parseMcpStartupArgs(["--help"])).toEqual({ cwd: undefined, help: true });
    expect(MCP_HELP_TEXT).toContain("ragit-mcp [--cwd");
  });

  it("rejects missing, duplicate, and unknown arguments", () => {
    expect(() => parseMcpStartupArgs(["--cwd"])).toThrow(/requires a non-empty path/);
    expect(() => parseMcpStartupArgs(["--cwd="])).toThrow(/requires a non-empty path/);
    expect(() => parseMcpStartupArgs(["--cwd", "one", "--cwd=two"])).toThrow(/only once/);
    expect(() => parseMcpStartupArgs(["--listen", "8080"])).toThrow(/unsupported ragit-mcp argument/);
  });
});

describe("ragit-mcp stdio protocol", () => {
  it(
    "serves all tools and failures without changing repository bytes",
    async () => {
      const cwd = await createIndexedRepository();
      const repositoryRoot = git(cwd, ["rev-parse", "--show-toplevel"]);
      const beforeStartup = await snapshotTree(cwd);
      const { client, transport, stderr } = await openStdioClient(cwd);
      expect(await snapshotTree(cwd)).toEqual(beforeStartup);

      const listed = await callPreservingBytes(cwd, () => client.listTools());
      expect(listed.tools.map((tool) => tool.name)).toEqual([
        "ragit_status",
        "ragit_query",
        "ragit_context_pack",
        "ragit_memory_recall",
      ]);

      const status = envelopeFor(await callPreservingBytes(cwd, () =>
        client.callTool({ name: "ragit_status", arguments: {} })));
      expect(status).toMatchObject({ ok: true, tool: "ragit_status", cwd: repositoryRoot });

      const query = envelopeFor(await callPreservingBytes(cwd, () =>
        client.callTool({
          name: "ragit_query",
          arguments: { question: "repository byte preservation", topK: 3, view: "minimal" },
        })));
      expect(query).toMatchObject({ ok: true, tool: "ragit_query", cwd: repositoryRoot });

      const context = envelopeFor(await callPreservingBytes(cwd, () =>
        client.callTool({
          name: "ragit_context_pack",
          arguments: { goal: "repository byte preservation", budget: 120, view: "minimal" },
        })));
      expect(context).toMatchObject({ ok: true, tool: "ragit_context_pack", cwd: repositoryRoot });

      const invalidResult = await callPreservingBytes(cwd, () =>
        client.callTool({ name: "ragit_query", arguments: { question: "auth", extra: true } }));
      expect(invalidResult.isError).toBe(true);
      expect(envelopeFor(invalidResult).error).toMatchObject({ code: "MCP_INVALID_INPUT" });

      const operationalResult = await callPreservingBytes(cwd, () =>
        client.callTool({ name: "ragit_query", arguments: { question: "auth", at: "missing-ref" } }));
      expect(operationalResult.isError).toBe(true);
      expect(envelopeFor(operationalResult).error).toMatchObject({ code: "SNAPSHOT_REF_INVALID" });

      expect(stderr()).toBe("");
      await client.close();
      expect(transport.pid).toBeNull();
      expect(stderr()).toBe("");
    },
    30_000,
  );

  it("P2 restores a named handoff over stdio with the same output as CLI JSON", async () => {
    const cwd = await createIndexedRepository();
    const goal = "restore MCP handoff";
    const payload = { goal, summary: "Migration ready", constraints: ["Preserve every byte"],
      decisions: [], openLoops: [], nextActions: ["Check tests"], promotionCandidates: [] };
    const first = await runMemoryWrap(cwd, payload);
    await runMemoryWrap(cwd, { ...payload, summary: "Later work" });
    const input = { goal, sessionId: first.sessionId, budget: 90 };
    const { client } = await openStdioClient(cwd);
    const output = execFileSync(process.execPath,
      ["--import", "tsx", "src/cli-entry.ts", "memory", "recall", "--input", "-", "--cwd", cwd, "--format", "json"],
      { encoding: "utf8", input: JSON.stringify(input) });
    const cli = JSON.parse(output);
    const result = envelopeFor(await callPreservingBytes(cwd, () =>
      client.callTool({ name: "ragit_memory_recall", arguments: input })));
    expect(result).toMatchObject({
      ok: true, data: { latestSessionId: first.sessionId, summary: "Migration ready" },
    });
    expect({ ...result.data as object, createdAt: null }).toEqual({ ...cli.data, createdAt: null });
    for (const arguments_ of [{}, { ...input, budget: 32001 }, { ...input, budget: 1 }, { ...input, cwd: "/tmp" },
      { ...input, sessionId: "../current" }]) {
      const invalid = envelopeFor(await callPreservingBytes(cwd, () =>
        client.callTool({ name: "ragit_memory_recall", arguments: arguments_ })));
      expect(invalid.error).toMatchObject({ code: "MCP_INVALID_INPUT" });
    }
    const missing = envelopeFor(await callPreservingBytes(cwd, () =>
      client.callTool({ name: "ragit_memory_recall", arguments: { goal, sessionId: "missing-session" } })));
    expect(missing.error).toMatchObject({ code: "MEMORY_SESSION_NOT_FOUND" });
  }, 30_000);

  it("P2 returns an empty degraded recall without initializing a plain repository", async () => {
    const cwd = await createPlainGitRepository();
    const { client } = await openStdioClient(cwd);
    const result = envelopeFor(await callPreservingBytes(cwd, () =>
      client.callTool({ name: "ragit_memory_recall", arguments: { goal: "new task" } })));
    expect(result).toMatchObject({
      ok: true, data: { goal: "new task", latestSessionId: null, snapshot: { status: "unavailable" } },
    });
    await expect(access(path.join(cwd, ".ragit"))).rejects.toThrow();
  });

  it("does not create .ragit while reporting status for a plain Git repository", async () => {
    const cwd = await createPlainGitRepository();
    const repositoryRoot = git(cwd, ["rev-parse", "--show-toplevel"]);
    const { client, stderr } = await openStdioClient(cwd);

    const status = envelopeFor(await callPreservingBytes(cwd, () =>
      client.callTool({ name: "ragit_status", arguments: {} })));

    expect(status).toMatchObject({ ok: true, tool: "ragit_status", cwd: repositoryRoot });
    await expect(access(path.join(cwd, ".ragit"))).rejects.toThrow();
    expect(stderr()).toBe("");
  });
});
