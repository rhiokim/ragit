import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, toNamespacedPath } from "node:path";

if (process.platform !== "win32") throw new Error("Windows-only probe");
const evidence = process.argv[2];
if (!evidence) throw new Error("Missing evidence directory");
mkdirSync(evidence, { recursive: true });
const report = {
  sha: process.env.GITHUB_SHA, run: process.env.GITHUB_RUN_ID, node: process.version,
  cases: [], environment: {},
};
function probe(file, args, options = {}) {
  const r = spawnSync(file, args, { encoding: "utf8", timeout: 30000, ...options });
  return { status: r.status, error: r.error?.message, stdout: r.stdout?.trim(), stderr: r.stderr?.trim() };
}
report.environment.git = probe("git", ["--version"]);
report.environment.policy = probe("reg.exe", ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem", "/v", "LongPathsEnabled"]);
const bases = [join(process.env.USERPROFILE, "AppData", "Local", "Temp"), process.env.RUNNER_TEMP];
try {
  for (const base of bases) {
    if (!base || !existsSync(base)) throw new Error("Missing drive base: " + base);
    const parent = mkdtempSync(join(base, "ragit-gitprobe-"));
    try {
      const config = join(parent, "gitconfig");
      writeFileSync(config, "[core]\n\tlongpaths = true\n");
      for (const size of [180, 250, 310]) {
        for (const variant of ["plain", "cli", "global", "global-extended", "explicit", "explicit-extended", "separate", "separate-extended"]) {
          const stem = join(parent, "space 한글", variant + "-" + size);
          let dir = stem;
          while (dir.length + 60 < size) dir = join(dir, "segment-" + "x".repeat(42));
          dir = join(dir, "x".repeat(Math.max(1, size - dir.length - 1)));
          mkdirSync(dir, { recursive: true });
          const useGlobal = variant.startsWith("global") || variant.startsWith("explicit") || variant.startsWith("separate");
          const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: useGlobal ? config : join(parent, "missing-config") };
          const path = variant.endsWith("-extended") ? toNamespacedPath(dir) : dir;
          const args = variant.startsWith("explicit") || variant.startsWith("separate")
            ? ["--git-dir", variant.startsWith("separate") ? join(parent, "meta-" + size + "-" + variant) : join(path, ".git"), "--work-tree", path]
            : [...(variant === "cli" ? ["-c", "core.longpaths=true"] : []), "-C", path];
          const init = probe("git", [...args, "init", "-b", "main"], { cwd: parent, env });
          const verify = init.status === 0 ? probe("git", [...args, "rev-parse", "--show-toplevel"], { cwd: parent, env }) : null;
          const status = verify?.status === 0 ? probe("git", [...args, "status", "--porcelain"], { cwd: parent, env }) : null;
          report.cases.push({ drive: base[0].toUpperCase(), length: dir.length, dir, variant, init, verify, status });
        }
      }
    } finally {
      try { rmSync(parent, { recursive: true, force: true }); }
      catch (error) { report.cases.push({ drive: base[0].toUpperCase(), cleanupError: String(error) }); }
    }
  }
} catch (error) {
  report.error = String(error);
  process.exitCode = 1;
} finally {
  writeFileSync(join(evidence, "git-long-path-probe.json"), JSON.stringify(report, null, 2) + "\n");
}
