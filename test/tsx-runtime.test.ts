import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

describe("tsx runtime loader", () => {
  it("loads TypeScript support without writing warnings to stderr", () => {
    const result = spawnSync(process.execPath, [
      "--import", "tsx",
      "--eval", "process.stdout.write('ready')",
    ], { cwd: process.cwd(), encoding: "utf8" });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("ready");
    expect(result.stderr).toBe("");
  });

  it("does not suppress unrelated runtime warnings", () => {
    const result = spawnSync(process.execPath, [
      "--import", "tsx",
      "--eval", "process.emitWarning('regression sentinel', { code: 'RAGIT_TEST_WARNING' })",
    ], { cwd: process.cwd(), encoding: "utf8" });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("[RAGIT_TEST_WARNING]");
    expect(result.stderr).toContain("regression sentinel");
    expect(result.stderr).not.toContain("[DEP0205]");
  });
});
