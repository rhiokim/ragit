import { spawnSync } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { resolveRagitPaths } from "../src/core/project.js";
import { inspectStoreWriteLock } from "../src/core/store-write-lock.js";

// Only patch the disposable child. Exiting here bypasses catch and finally.
const child = `
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const [cwd, method, boundary, json] = process.argv.slice(1);
for (const name of ["link", "rename", "appendFile", "writeFile"]) {
  const original = fs[name];
  fs[name] = async (...args) => {
    const result = await original(...args);
    if (name === "writeFile") {
      if (boundary === "staging" && typeof args[0] !== "string") process.exit(77);
      return result;
    }
    if (name === "appendFile"
      ? boundary === "ledger" && String(args[1]).includes('"eventType":"memory.')
      : args[1].endsWith("/" + boundary)) process.exit(77);
    return result;
  };
}
syncBuiltinESMExports();
const memory = await import("./src/core/memory.ts");
await memory[method](cwd, JSON.parse(json));
`;

export const interruptMemory = (cwd: string, method: "runMemoryWrap" | "promoteMemory", input: unknown, boundary: string) => {
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", child,
    cwd, method, boundary, JSON.stringify(input)], { encoding: "utf8", timeout: 15000 });
  if (result.status !== 77) throw new Error("Boundary not reached: " + boundary + " " + result.stderr);
};

export const clearFixtureLock = async (cwd: string) => {
  const { storeWriteLockPath } = resolveRagitPaths(cwd);
  const lock = await inspectStoreWriteLock(cwd);
  if (lock.state !== "stale" || lock.owner?.token !== JSON.parse(await readFile(storeWriteLockPath, "utf8")).token) {
    throw new Error("Expected a dead fixture owner");
  }
  await rm(storeWriteLockPath);
};

export const batch = { promotionCandidates: ["Keep retry", "Keep receipts"].map((title) =>
  ({ kind: "decision" as const, title, summary: title + " for checkout" })) };
