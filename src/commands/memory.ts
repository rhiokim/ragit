import { buildCliEnvelope, CliFormat, CliView, emitCliOutput } from "../core/cliContract.js";
import { readJsonInput } from "../core/cliInput.js";
import {
  formatRecallPacket,
  normalizePromotionBatchInput,
  normalizeSessionWrapInput,
  promoteMemory,
  runMemoryWrap,
} from "../core/memory.js";
import { readCommandExecutor } from "../core/readCommands.js";

export const runMemoryWrapCommand = async (
  cwd: string,
  input: string,
  format: CliFormat,
  dryRun = false,
): Promise<void> => {
  const payload = normalizeSessionWrapInput(await readJsonInput(cwd, input, "memory wrap"));
  const result = await runMemoryWrap(cwd, payload, dryRun);
  const envelope = buildCliEnvelope("memory wrap", cwd, result, result.warnings);
  const text = [
    "# ragit memory wrap",
    `- session_id: ${result.sessionId}`,
    `- session_digest: ${result.sessionDigest}`,
    `- session_path: ${result.sessionPath}`,
    `- current_path: ${result.currentPath}`,
    `- open_loops_path: ${result.openLoopsPath}`,
    `- source_head: ${result.sourceHeadSha ?? "none"}`,
    `- admission_mode: ${result.admission.mode}`,
    `- admission_quarantined: ${result.admission.quarantined}`,
    `- admission_blocked: ${result.admission.blocked}`,
    `- dry_run: ${result.dryRun}`,
  ].join("\n");
  emitCliOutput({ envelope, format, text });
};

export const runMemoryRecallCommand = async (
  cwd: string,
  value: unknown,
  format: CliFormat = "both",
  view: CliView = "default",
): Promise<void> => {
  const executed = await readCommandExecutor.memoryRecall(cwd, value, { view });
  const formatted = formatRecallPacket(executed.packet, executed.view);
  const envelope = buildCliEnvelope("memory recall", cwd, executed.data, executed.warnings);
  emitCliOutput({ envelope, format, text: formatted.markdown });
};

export const runMemoryPromoteCommand = async (
  cwd: string,
  input: string,
  format: CliFormat,
  dryRun = false,
): Promise<void> => {
  const normalized = normalizePromotionBatchInput(await readJsonInput(cwd, input, "memory promote"));
  const result = await promoteMemory(cwd, normalized, dryRun);
  const envelope = buildCliEnvelope("memory promote", cwd, result, result.warnings);
  const text = [
    "# ragit memory promote",
    `- dry_run: ${result.dryRun}`,
    `- planned_files: ${result.plannedFiles.length}`,
    `- created_files: ${result.createdFiles.length}`,
    ...result.plannedFiles.map((file) => `- path: ${file}`),
    ...result.warnings.map((warning) => `- warning: ${warning}`),
    `- ingested: ${result.ingested}`,
    `- source_head: ${result.sourceHeadSha ?? "none"}`,
    `- admission_mode: ${result.admission.mode}`,
    `- admission_quarantined: ${result.admission.quarantined}`,
    `- admission_blocked: ${result.admission.blocked}`,
  ].join("\n");
  emitCliOutput({ envelope, format, text });
};
