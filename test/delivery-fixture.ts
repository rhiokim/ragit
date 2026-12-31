import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runIngest } from "../src/core/ingest.js";
import { normalizeSessionWrapInput, recallMemory, runMemoryWrap } from "../src/core/memory.js";

export const goal = "checkout retry";
export const prohibition = "확인 🧾 ".repeat(70) + "승인 전 재시도 금지";
export const approval = "Inspect bank ledger. ".repeat(64) + "Manual approval required";
export const input = (extra: object = {}) => normalizeSessionWrapInput({
  goal, summary: "resume", constraints: [], openLoops: [], decisions: [], nextActions: ["inspect"], ...extra,
});

export const deliveryFixture = async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ragit-delivery-"));
  const file = (name: string) => path.join(cwd, name);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const doc = (id: string, text: string, policy = "") => writeFile(file("docs/adr/" + id + ".md"),
    "---\ntype: adr\nid: " + id + "\n" + policy + "---\n# " + id + "\n## Decision\n" + text + "\n");
  const index = async () => {
    git("add", "docs");
    git("commit", "-qm", "policy");
    await runIngest(cwd, { all: true });
    return git("rev-parse", "HEAD");
  };
  const crowd = async (count = 64) => {
    await doc("approval", approval);
    await doc("rule", "Request clearance", "dependsOn: approval\n");
    for (let i = 0; i < count; i++) await doc("topic-" + i, "checkout retry checkout retry " + i);
    return index();
  };
  git("init", "-qb", "main");
  git("config", "user.name", "fixture");
  git("config", "user.email", "test@example.org");
  await mkdir(file("docs/adr"), { recursive: true });
  const wrap = (extra?: object) => runMemoryWrap(cwd, input(extra));
  const recall = async (args?: Parameters<typeof recallMemory>[2]) => (await recallMemory(cwd, goal, args)).packet;
  return { cwd, file, git, doc, index, wrap, recall, crowd };
};
