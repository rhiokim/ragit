// Issue 45: prepare and test a disposable candidate. Never run init in the checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, toNamespacedPath } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const [mode, directory] = process.argv.slice(2);
const work = realpathSync(resolve(directory));
const build = join(work, "build");
const evidence = join(work, "evidence");
const install = join(work, "install");
const target = process.platform + "/" + process.arch;
const version = "0.5.0";
const wrapper = "@zvec/zvec";
const native = "@zvec/bindings-" + process.platform + "-" + process.arch;
const read = (file) => readFileSync(file, "utf8");
const json = (file) => JSON.parse(read(file));
const save = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
const hash = (file, algorithm = "sha256", encoding = "hex") =>
  createHash(algorithm).update(readFileSync(file)).digest(encoding);
const reportPath = join(evidence, "report.json");

function prepare() {
  mkdirSync(build);
  mkdirSync(evidence);
  if (process.env.GITHUB_ACTIONS) {
    assert.equal(target, process.env.EXPECTED_TARGET);
    assert.equal(process.versions.node, process.env.EXPECTED_NODE);
  }
  for (const file of ["package.json", "pnpm-lock.yaml", "tsconfig.json", "tsdown.config.ts", "README.md", "LICENSE", "src"]) {
    cpSync(join(root, file), join(build, file), { recursive: true });
  }
  const manifest = json(join(build, "package.json"));
  assert.equal(manifest.optionalDependencies[wrapper], "0.2.1");
  manifest.optionalDependencies[wrapper] = version;
  save(join(build, "package.json"), manifest);
  function replace(file, before, after) {
    const dest = join(build, file);
    const source = read(dest);
    assert.equal(source.split(before).length, 2, "unexpected candidate input " + file);
    writeFileSync(dest, source.replace(before, after));
  }
  if (target === "win32/x64") replace("src/core/runtime.ts", '"linux/arm64"] as const', '"linux/arm64", "win32/x64"] as const');
  save(reportPath, {
    sha: process.env.GITHUB_SHA, run: process.env.GITHUB_RUN_ID, target, node: process.versions.node,
    baseLockSha256: hash(join(root, "pnpm-lock.yaml")), checks: [],
    windowsEnvironment: target === "win32/x64" ? {
      longPathsPolicy: run(root, "reg.exe", ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem", "/v", "LongPathsEnabled"]),
      gitVersion: run(root, "git", ["--version"]),
    } : undefined,
    scope: "V0 experimental 0.5.0; win32 allowlist only in disposable candidate; no product promotion.",
  });
}

if (mode === "prepare") prepare();
else {
  const report = json(reportPath);
  try {
    await verify(report);
  } catch (error) {
    report.error = [error.stack, error.stdout, error.stderr].filter(Boolean).join("\n");
    throw error;
  } finally {
    save(reportPath, report);
  }
}

function identity(from, name) {
  const entry = createRequire(from).resolve(name);
  let dir = dirname(entry);
  while (dir !== dirname(dir)) {
    const file = join(dir, "package.json");
    if (readdirSync(dir).includes("package.json")) {
      const pkg = json(file);
      if (pkg.name === name) {
        assert.equal(pkg.version, version, name);
        if (name === wrapper) assert.equal(pkg.optionalDependencies[native], version);
        return { name, entry, file, version: pkg.version };
      }
    }
    dir = dirname(dir);
  }
  throw new Error("Missing package metadata for " + entry);
}

function inspect(dir) {
  const file = join(dir, "package.json");
  assert.equal(json(file).optionalDependencies[wrapper], version);
  const js = identity(file, wrapper);
  return { wrapper: js, native: identity(js.entry, native) };
}

function run(cwd, file, args) {
  return execFileSync(file, args, { cwd, encoding: "utf8", timeout: 120000, stdio: "pipe" }).trim();
}

async function verify(report) {
  const lock = join(build, "pnpm-lock.yaml");
  if (mode === "prebuild") {
    assert.match(read(lock), /'@zvec\/zvec':\s+specifier: 0\.5\.0\s+version: 0\.5\.0\b/);
    report.lockSha256 = hash(lock);
    copyFileSync(lock, join(evidence, "pnpm-lock.yaml"));
    report.build = inspect(build);
    report.checks.push("exact 0.5.0 before build");
    return;
  }
  assert.equal(mode, "verify");
  assert.deepEqual(report.build, inspect(build));
  assert.equal(hash(lock), report.lockSha256);
  const dist = join(build, "dist");
  const code = readdirSync(dist, { recursive: true }).filter(f => f.endsWith(".js"))
    .map(f => read(join(dist, f))).join("\n");
  assert.match(code, /\brequireZvec\(["']@zvec\/zvec["']\)/);
  assert.doesNotMatch(code, /Collection\.prototype\.querySync\s*=|_internalQuery|bundledJiebaDictDir|createRequire\(import\.meta\.url\)\(["'].\/index\.js["']\)/);
  report.checks.push("external import, no bundled wrapper or querySync shim");

  const npm = (args) => process.platform === "win32"
    ? run(build, process.execPath, [join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"), ...args])
    : run(build, "npm", args);
  const [{ filename, integrity }] = JSON.parse(npm(["pack", "--json"]));
  const tarball = join(build, filename);
  assert.equal("sha512-" + hash(tarball, "sha512", "base64"), integrity);
  report.tarball = { filename, integrity };
  mkdirSync(install);
  npm(["install", "--prefix", install, "--no-audit", "--no-fund", tarball]);
  const ragit = join(install, "node_modules/ragit");
  report.packed = inspect(ragit);
  const packages = json(join(install, "package-lock.json")).packages;
  assert.equal(packages["node_modules/ragit"].integrity, integrity);
  for (const pkg of Object.values(report.packed)) {
    const key = "node_modules/" + pkg.name;
    assert.deepEqual(Object.keys(packages).filter(k => k.endsWith(key)), [key]);
    assert.equal(pkg.file, join(install, key, "package.json"));
    pkg.integrity = packages[key].integrity;
    assert.ok(pkg.integrity && read(lock).includes(pkg.integrity));
  }
  report.checks.push("packed exact versions and integrity");
  const probe = run(ragit, process.execPath, ["--input-type=module", "-e", [
    'import { createRequire } from "node:module";',
    'const r = createRequire(import.meta.url);',
    'const esm = await import("@zvec/zvec");',
    'const cjs = r("@zvec/zvec");',
    'if (esm.ZVecOpen !== cjs.ZVecOpen || esm.ZVecLogLevel.ERROR !== 3) throw Error("wrapper mismatch");',
    'console.log(JSON.stringify({esm: import.meta.resolve("@zvec/zvec"), addons: Object.keys(r.cache).filter(k=>k.endsWith(".node"))}));',
  ].join("\n")]);
  report.imports = JSON.parse(probe);
  assert.ok(report.imports.addons.includes(report.packed.native.entry));
  report.checks.push("CJS and ESM load the expected native addon");
  await smoke(join(ragit, "dist"), report, join(work, "fixture"));
  if (process.platform === "win32") {
    const bases = [join(process.env.USERPROFILE, "AppData", "Local", "Temp"), process.env.RUNNER_TEMP];
    assert.equal(bases[0][0].toUpperCase(), "C", "C: fixture base");
    assert.equal(bases[1][0].toUpperCase(), "D", "D: fixture base");
    report.windowsPaths = [];
    for (const base of bases) {
      const result = { drive: base[0].toUpperCase() + ":", status: "NOT TESTED" };
      report.windowsPaths.push(result);
      let parent;
      try {
        assert.ok(existsSync(base), "fixture drive missing: " + base);
        parent = mkdtempSync(join(base, "ragit-v0-"));
        const repo = join(parent, "space 한글", ...Array(4).fill("long-path-" + "x".repeat(45)), "fixture");
        mkdirSync(repo, { recursive: true });
        assert.ok(repo.length > 260, "long path fixture");
        await smoke(join(ragit, "dist"), report, repo);
        renameSync(repo, repo + "-renamed");
        rmSync(parent, { recursive: true });
        parent = undefined;
        result.status = "PASS";
      } catch (error) {
        result.status = "FAIL";
        result.error = String(error);
      } finally {
        if (parent) {
          try { rmSync(parent, { recursive: true, force: true }); }
          catch (error) { result.cleanupError = String(error); }
        }
      }
    }
    assert.ok(report.windowsPaths.every(result => result.status === "PASS"), "Windows path checks failed");
  }
}

async function smoke(dist, report, repo) {
  mkdirSync(repo, { recursive: true });
  const gitPath = process.platform === "win32" && repo.length > 260 ? toNamespacedPath(repo) : repo;
  const git = (...args) => run(work, "git", ["-c", "core.longpaths=true", "-C", gitPath, ...args]);
  const cli = (...args) => {
    const result = JSON.parse(run(work, process.execPath, [join(dist, "cli.js"), ...args, "--cwd", repo]));
    assert.equal(result.ok, true);
    report.checks.push("CLI " + args[0]);
    return result.data;
  };
  git("init", "-b", "main");
  if (process.platform === "win32") git("config", "--local", "core.longpaths", "true");
  cli("init", "--yes", "--output", "json");
  const question = "Zvec Windows E0 packaging";
  const doc = "docs/e0.plan.md";
  writeFileSync(join(repo, doc), "---\ntype: plan\n---\n# E0\n" + question + " checks a fresh installation.\n");
  git("add", "-A");
  git("-c", "user.name=E0", "-c", "user.email=e0@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "fixture");
  report.head = git("rev-parse", "HEAD");
  assert.equal(cli("ingest", "--all", "--format", "json").commitSha, report.head);
  assert.equal(cli("status", "--format", "json").zvec.searchReady, true);
  const query = cli("query", question, "--format", "json");
  assert.equal(query.snapshotSha, report.head);
  report.citation = query.hits.find(hit => hit.path === doc)?.citation?.id;
  assert.ok(report.citation);
  report.selected = cli("context", "pack", question, "--format", "json").selectedHits;
  assert.ok(report.selected > 0);

  const sdk = createRequire(join(build, "package.json"));
  const { Client } = sdk("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = sdk("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name: "e0", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(dist, "mcp.js"), "--cwd", repo], cwd: work, stderr: "pipe",
  });
  report.mcpStderr = "";
  transport.stderr.on("data", chunk => { report.mcpStderr += chunk; });
  try {
    await client.connect(transport);
    report.tools = (await client.listTools()).tools.map(t => t.name);
    const calls = { ragit_status: {}, ragit_query: { question }, ragit_context_pack: { goal: question } };
    assert.deepEqual(report.tools, Object.keys(calls));
    for (const [name, args] of Object.entries(calls)) {
      const result = await client.callTool({ name, arguments: args });
      const out = result.structuredContent;
      assert.ok(!result.isError && out?.ok && out.tool === name, JSON.stringify(out));
      if (name === "ragit_query") assert.ok(out.data.hits.some(hit => hit.citation.id === report.citation));
      if (name === "ragit_context_pack") assert.ok(out.data.selectedHits > 0);
      report.checks.push("MCP " + name);
    }
  } finally {
    await client.close();
  }
  assert.equal(report.mcpStderr, "");
  console.log(JSON.stringify(report, null, 2));
}
