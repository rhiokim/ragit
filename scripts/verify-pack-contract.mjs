import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";

const rootDir = process.cwd();
const requiredFiles = new Set([
  "LICENSE",
  "README.md",
  "dist/cli.d.ts",
  "dist/cli.js",
  "dist/index.d.ts",
  "dist/index.js",
  "dist/mcp.d.ts",
  "dist/mcp.js",
  "package.json",
]);
const forbiddenPrefixes = [".github/", ".ragit/", "apps/", "docs/", "src/", "test/", "testbed/"];

const output = execFileSync("npm", ["pack", "--dry-run", "--json"], {
  cwd: rootDir,
  encoding: "utf8",
});

const [packSummary] = JSON.parse(output);
if (!packSummary || !Array.isArray(packSummary.files)) {
  throw new Error("npm pack --dry-run 결과를 해석하지 못했습니다.");
}

const packageJson = JSON.parse(await readFile(path.join(rootDir, "package.json"), "utf8"));
if (packageJson.optionalDependencies?.["@zvec/zvec"] !== "0.2.1" || Object.hasOwn(packageJson.dependencies ?? {}, "@zvec/zvec")) {
  throw new Error("The package must pin optional @zvec/zvec to 0.2.1.");
}
if (packageJson.bin?.["ragit-mcp"] !== "dist/mcp.js") {
  throw new Error("package.json must map ragit-mcp to dist/mcp.js.");
}

const filePaths = packSummary.files.map((entry) => entry.path);
for (const requiredFile of requiredFiles) {
  if (!filePaths.includes(requiredFile)) {
    throw new Error(`pack 결과에 필수 파일이 없습니다: ${requiredFile}`);
  }
}

for (const filePath of filePaths) {
  if (forbiddenPrefixes.some((prefix) => filePath.startsWith(prefix))) {
    throw new Error(`pack 결과에 금지된 경로가 포함되었습니다: ${filePath}`);
  }

  const isAllowed =
    filePath === "package.json" ||
    filePath === "README.md" ||
    filePath === "LICENSE" ||
    (filePath.startsWith("dist/") && (filePath.endsWith(".js") || filePath.endsWith(".d.ts")));

  if (!isAllowed) {
    throw new Error(`pack 결과에 허용되지 않은 파일이 포함되었습니다: ${filePath}`);
  }
}

console.log(`pack contract verified (${filePaths.length} files)`);
