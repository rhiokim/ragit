import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadConfigOrDefault } from "./config.js";
import { canonicalDirectory, readDocAuthorityIndex } from "./doc-authority.js";
import { RagitOperationalError } from "./errors.js";
import { eventLedgerFilePath, scanLedger, type LedgerScan } from "./event-ledger.js";
import { resolveRagitPaths } from "./project.js";
import { withStoreWriteLock } from "./store-write-lock.js";
import type { RagitEventRecord } from "./types.js";

type Command = "memory-wrap" | "memory-promote";
interface Change {
  file: string;
  stage: string;
  exclusive: boolean;
  previous: string | null;
  digest: string;
  identity?: string;
}
interface Journal {
  version: 1;
  command: Command;
  request?: string;
  changes: Change[];
  event?: { day: string; digest: string; prior: string | null };
}

export interface MemoryWrite {
  create(target: string, content: string): Promise<void>;
  replace(target: string, content: string): Promise<void>;
  beforeCommit(event: RagitEventRecord, existing: LedgerScan | null): Promise<void>;
  replay?: string[];
}

const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const optional = async <T>(result: Promise<T>) => result.catch(error => {
  if (missing(error)) return null;
  throw error;
});
const conflict = (file: string) => new RagitOperationalError(
  "MEMORY_RECOVERY_REQUIRED", "복구 중 외부 변경을 감지했습니다: " + file,
  { details: { file }, recovery: { command: "inspect .ragit/runtime/memory-write.json before retrying" } },
);

const save = async (target: string, journal: Journal) => {
  const temp = target + ".next";
  const checksum = hash(JSON.stringify(journal));
  await writeFile(temp, JSON.stringify({ ...journal, checksum }), { flag: "wx", mode: 0o600 });
  await rename(temp, target);
};

const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const readJournal = async (cwd: string, target = resolveRagitPaths(cwd).memoryJournalPath): Promise<Journal | null> => {
  const data = await optional(readFile(target, "utf8"));
  if (data === null) return null;
  try {
    const { checksum, ...j }: Journal & { checksum: string } = JSON.parse(data);
    if (checksum !== hash(JSON.stringify(j)) || j.version !== 1 ||
        !["memory-wrap", "memory-promote"].includes(j.command) ||
        (j.request !== undefined && !digest(j.request)) ||
        !Array.isArray(j.changes) || !j.changes.length ||
        (j.event !== undefined && (!digest(j.event.digest) || (j.event.prior !== null && !digest(j.event.prior)) || !/^\d{4}-\d\d-\d\d$/.test(j.event.day)))) {
      throw conflict(target);
    }
    for (const c of j.changes) {
      if (typeof c.file !== "string" || path.relative(cwd, path.resolve(cwd, c.file)) !== c.file ||
          typeof c.exclusive !== "boolean" || !digest(c.digest) ||
          (c.previous !== null && (c.exclusive || typeof c.previous !== "string" ||
            Buffer.from(c.previous, "base64").toString("base64") !== c.previous)) ||
          (c.identity !== undefined && !/^\d+:\d+$/.test(c.identity)) ||
          !/^\.ragit-[a-f0-9-]{36}\.tmp$/.test(c.stage)) throw conflict(target);
    }
    return j;
  } catch {
    throw conflict(target);
  }
};

// The final memory event is the commit point. Security observations are not commits.
const committed = async (cwd: string, j: Journal) => {
  const event = j.event;
  if (!event) return false;
  const ledger = eventLedgerFilePath(cwd, event.day);
  await checkPath(cwd, ledger);
  let found = false;
  const scan = await scanLedger(ledger, line => {
    if (!found && hash(line) === event.digest) found = true;
  });
  if (scan && !scan.complete) throw conflict(ledger);
  if (found) return true;
  if ((scan?.digest ?? null) !== event.prior) throw conflict(ledger);
  return false;
};

export const pendingSession = async (cwd: string) => {
  const j = await readJournal(cwd);
  if (j?.command !== "memory-wrap" || await committed(cwd, j)) return null;
  return path.basename(j.changes[0].file, ".json");
};

// Never replay arbitrary filesystem paths from a checkout. Only projections can
// have backups. New documents and immutable session files can only be unlinked.
const validateRecovery = async (cwd: string, j: Journal) => {
  const config = await loadConfigOrDefault(cwd);
  const dirs = (["adr", "glossary", "plan"] as const).map(kind =>
    path.resolve(cwd, canonicalDirectory(config, kind)));
  const working = path.resolve(cwd, config.memory.working_dir);
  for (const c of j.changes) {
    const file = path.resolve(cwd, c.file);
    const name = path.basename(file);
    const allowed = j.command === "memory-wrap"
      ? c.exclusive
        ? path.dirname(file) === path.resolve(cwd, config.memory.session_dir) && /^[A-Za-z0-9_-]{1,128}\.json$/.test(name)
        : path.dirname(file) === working && ["current.json", "open-loops.json"].includes(name)
      : c.exclusive
        ? dirs.includes(path.dirname(file)) && /^[\w-]+\.md$/.test(name)
        : file === resolveRagitPaths(cwd).docsIndexPath;
    if (!allowed) throw conflict(file);
    await checkPath(cwd, file);
  }
};

const checkPath = async (cwd: string, file: string) => {
  const parts = path.relative(cwd, file).split(path.sep);
  if (!parts[0] || parts[0] === ".." || parts[0] === ".git") throw conflict(file);
  let current = cwd;
  for (const part of parts) {
    current = path.join(current, part);
    if ((await optional(lstat(current)))?.isSymbolicLink()) throw conflict(current);
  }
};
const identity = async (file: string) => {
  const info = await optional(lstat(file, { bigint: true }));
  return info && info.isFile() ? info.dev + ":" + info.ino : null;
};

const undo = async (cwd: string, c: Change) => {
  const target = path.join(cwd, c.file);
  const stage = path.join(path.dirname(target), c.stage);
  const current = await optional(readFile(target));
  const previous = c.previous === null ? null : Buffer.from(c.previous, "base64");
  const original = current === null ? previous === null : previous?.equals(current);
  if (!original) {
    if (!current || hash(current) !== c.digest || !c.identity || await identity(target) !== c.identity) {
      throw conflict(target);
    }
    if (previous === null) await rm(target);
    else {
      const restored = await optional(readFile(stage));
      if (restored === null) await writeFile(stage, previous, { flag: "wx" });
      else if (!restored.equals(previous)) throw conflict(stage);
      const latest = await optional(readFile(target));
      if (!latest?.equals(current) || await identity(target) !== c.identity) {
        if (restored === null && (await optional(readFile(stage)))?.equals(previous)) await rm(stage);
        throw conflict(target);
      }
      await rename(stage, target);
    }
  }
  if (await optional(lstat(stage))) {
    if (await identity(stage) !== c.identity || hash(await readFile(stage)) !== c.digest) throw conflict(stage);
    await rm(stage);
  }
};

const rollback = async (cwd: string, changes: Change[]) => {
  const failures: unknown[] = [];
  for (const change of [...changes].reverse()) {
    try { await undo(cwd, change); } catch (error) { failures.push(error); }
  }
  return failures;
};

// Keep only published paths and their fingerprints for interrupted, committed
// promotions. A subsequent wrap must not consume the previous sender's retry.
const receiptPath = (cwd: string, key: string) =>
  path.join(resolveRagitPaths(cwd).runtimeDir, "promotion-" + key + ".json");

const recover = async (cwd: string, journalPath: string) => {
  const previous = await readJournal(cwd);
  if (!previous) return;
  await validateRecovery(cwd, previous);
  if (await committed(cwd, previous)) {
    if (previous.command === "memory-promote" && previous.request) {
      const target = receiptPath(cwd, previous.request);
      await rm(target + ".next", { force: true });
      await save(target, { ...previous, changes: previous.changes.filter(change => change.exclusive) });
    }
  } else {
    const failures = await rollback(cwd, previous.changes);
    if (failures.length) throw failures[0];
  }
  await rm(journalPath);
};

const replayPromotion = async (cwd: string, request: string, pending?: Journal) => {
  const target = receiptPath(cwd, request);
  const receipt = pending ?? await readJournal(cwd, target);
  if (!receipt) return;
  if (receipt.command !== "memory-promote" || receipt.request !== request || !await committed(cwd, receipt)) {
    throw conflict(target);
  }
  await validateRecovery(cwd, receipt);
  const indexPath = resolveRagitPaths(cwd).docsIndexPath;
  await checkPath(cwd, indexPath);
  const index = await readDocAuthorityIndex(cwd);
  if (!Array.isArray(index?.entries)) throw conflict(indexPath);
  for (const change of receipt.changes) {
    if (!index.entries.some(entry => entry?.sourcePath === change.file && entry.hash === change.digest)) {
      throw conflict(indexPath);
    }
    const file = path.join(cwd, change.file);
    const current = await optional(readFile(file));
    if (!change.exclusive || !current || hash(current) !== change.digest) throw conflict(file);
  }
  return receipt.changes.map(c => c.file);
};

export const previewPromotionReplay = async (cwd: string, requestKey: string) => {
  const request = hash(requestKey);
  const prior = await readJournal(cwd);
  if (prior?.command === "memory-promote" && prior.request === request) {
    if (!await committed(cwd, prior)) throw conflict(resolveRagitPaths(cwd).memoryJournalPath);
    return replayPromotion(cwd, request, { ...prior, changes: prior.changes.filter(c => c.exclusive) });
  }
  return replayPromotion(cwd, request);
};

// Only a writer holding the shared lock may recover. Keep snapshots private
// and outside the indexed documents. Readers never remove locks or journals.
export const withMemoryWrite = <T>(
  cwd: string,
  command: Command,
  operation: (write: MemoryWrite) => Promise<T>,
  requestKey?: string,
): Promise<T> => withStoreWriteLock(cwd, { command }, async () => {
  const target = resolveRagitPaths(cwd).memoryJournalPath;
  await checkPath(cwd, target);
  await rm(target + ".next", { force: true });
  const j: Journal = { version: 1, command, request: requestKey && hash(requestKey), changes: [] };
  await recover(cwd, target);
  const replay = j.request ? await replayPromotion(cwd, j.request) : undefined;
  const write = async (file: string, content: string, exclusive: boolean) => {
    await checkPath(cwd, file);
    const previous = exclusive ? null : await optional(readFile(file));
    const bytes = Buffer.from(content);
    const c: Change = {
      file: path.relative(cwd, file), stage: ".ragit-" + randomUUID() + ".tmp", exclusive,
      previous: previous?.toString("base64") ?? null, digest: hash(bytes),
    };
    await mkdir(path.dirname(file), { recursive: true });
    const stage = path.join(path.dirname(file), c.stage);
    j.changes.push(c);
    await save(target, j);
    const handle = await open(stage, "wx");
    try {
      const info = await handle.stat({ bigint: true });
      c.identity = info.dev + ":" + info.ino;
      await save(target, j);
      await writeFile(handle, bytes);
      if (await identity(stage) !== c.identity) throw conflict(stage);
      if (exclusive) await link(stage, file);
      else {
        const latest = await optional(readFile(file));
        if (previous === null ? latest !== null : !latest?.equals(previous)) throw conflict(file);
        await rename(stage, file);
      }
    } finally {
      await handle.close();
      if (await identity(stage) === c.identity) await rm(stage);
    }
  };
  let result: T;
  try {
    result = await operation({
      replay,
      create: (file, content) => write(file, content, true),
      replace: (file, content) => write(file, content, false),
      beforeCommit: async (event, existing) => {
        const ledger = eventLedgerFilePath(cwd, event.recordedAt);
        await checkPath(cwd, ledger);
        if (existing && !existing.complete) throw conflict(ledger);
        j.event = {
          day: event.recordedAt.slice(0, 10), digest: hash(JSON.stringify(event)),
          prior: existing?.digest ?? null,
        };
        await save(target, j);
      },
    });
  } catch (error) {
    if (!j.changes.length || await committed(cwd, j)) throw error;
    const failures = await rollback(cwd, j.changes);
    if (failures.length) throw new AggregateError([error, ...failures], "메모리 쓰기 실패 후 일부 파일을 복구하지 못했습니다.");
    await rm(target, { force: true });
    throw error;
  }
  if (j.event && !await committed(cwd, j)) throw conflict(target);
  if (j.changes.length) await rm(target);
  if (replay && j.request) await rm(receiptPath(cwd, j.request));
  return result;
});
