import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { withStoreWriteLock } from "./store-write-lock.js";

export interface MemoryWrite {
  create(target: string, content: string): Promise<void>;
  replace(target: string, content: string): Promise<void>;
}

const publish = async (target: string, content: Buffer, exclusive: boolean): Promise<void> => {
  const directory = path.dirname(target);
  await mkdir(directory, { recursive: true });
  const staged = path.join(directory, `.ragit-${randomUUID()}.tmp`);
  try {
    await writeFile(staged, content, { flag: "wx" });
    // Linking a complete file fails if a document appeared after planning.
    if (exclusive) await link(staged, target);
    else await rename(staged, target);
  } finally {
    await rm(staged, { force: true });
  }
};

// Serialize with ingest so a partially published batch cannot be indexed.
// Undo only files written by this operation, retaining external edits.
export const withMemoryWrite = <T>(
  cwd: string,
  command: "memory-wrap" | "memory-promote",
  operation: (write: MemoryWrite) => Promise<T>,
): Promise<T> => withStoreWriteLock(cwd, { command }, async () => {
  const undo: Array<() => Promise<void>> = [];
  const write = async (target: string, content: string, exclusive: boolean) => {
    const previous = exclusive ? null : await readFile(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const published = Buffer.from(content);
    await publish(target, published, exclusive);
    undo.push(async () => {
      const current = await readFile(target);
      if (!current.equals(published)) throw new Error(`복구 중 외부 변경을 감지했습니다: ${target}`);
      if (previous === null) await rm(target);
      else await publish(target, previous, false);
    });
  };
  try {
    return await operation({
      create: (target, content) => write(target, content, true),
      replace: (target, content) => write(target, content, false),
    });
  } catch (error) {
    const failures: unknown[] = [];
    for (const revert of undo.reverse()) {
      try { await revert(); } catch (cause) { failures.push(cause); }
    }
    if (failures.length) throw new AggregateError([error, ...failures], "메모리 쓰기 실패 후 일부 파일을 복구하지 못했습니다.");
    throw error;
  }
});
