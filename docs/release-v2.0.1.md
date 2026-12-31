# RAGit 2.0.1

RAGit 2.0.1 improves snapshot and memory integrity and adds read-only agent handoffs. Install [ragit@2.0.1 on npm](https://www.npmjs.com/package/ragit/v/2.0.1). [Compare changes](https://github.com/rhiokim/ragit/compare/v2.0.0...v2.0.1) · [#49](https://github.com/rhiokim/ragit/pull/49) · [#50](https://github.com/rhiokim/ragit/pull/50)

## Snapshot and memory integrity

- `query` and `context pack` retrieve only the document versions and artifact or evidence chunks recorded in the selected commit's manifest. Indexing other commits or reviewing local artifacts leaves the saved snapshot's membership intact. Incremental ingest removes obsolete chunks when a document moves, becomes unsupported, or fails admission. [#49](https://github.com/rhiokim/ragit/pull/49)
- Goal-based `memory recall` restores one working state that matches the goal and the current Git ancestry. The packet includes the saved progress summary and separates confirmed decisions from feedback and failures. With no usable snapshot, recall can still return compatible working state and keyword matches from local evidence. [#49](https://github.com/rhiokim/ragit/pull/49)
- `memory wrap` preserves distinct sessions recorded at the same time. A retry with the same payload, explicit `createdAt` and source commit returns the saved session without replacing newer working state. `memory promote` validates an entire batch and reserves its output paths before writing. If a write fails and the process can handle the error, it rolls back the affected files and index. [#49](https://github.com/rhiokim/ragit/pull/49)
- `memory recall --budget` defaults to 1,200 whitespace-delimited content units and reports omitted items and a budget for retrying. Recall also applies explicit ADR replacement, invalidation, dependencies and validity dates before ranking. [#49](https://github.com/rhiokim/ragit/pull/49)

## Agent handoffs

- Pass the goal and the `sessionId` returned by `memory wrap` to another agent in the same checkout. The receiving agent can restore that exact session with `memory recall --session-id` or JSON input through `--input`. An explicit request returns a structured error when the session is missing, unreadable or incompatible with the goal or Git ancestry. Recall uses the receiving checkout's current `HEAD` for snapshot evidence. [#50](https://github.com/rhiokim/ragit/pull/50)
- The new read-only MCP tool `ragit_memory_recall` accepts the same goal and session ID and returns the same packet as the CLI. A remote query embedding cache miss yields an unavailable snapshot warning while preserving the local handoff. A remote artifact embedding cache miss falls back to keyword evidence. Both paths preserve repository files and avoid remote provider calls. [#50](https://github.com/rhiokim/ragit/pull/50)

## Upgrade notes

1. **Update `memory wrap` callers before upgrading.** Supply `constraints`, `decisions`, `openLoops` and `nextActions` as arrays, including `[]` for intentionally empty fields. Omitted or malformed arrays are rejected.
2. **Review promotion inputs.** `memory promote` writes explicit decision, glossary and plan candidates to `docs/adr/`, `docs/glossary/` and `docs/plan/` by default. Feedback, constraints, failures and insights stay as observations. Reviewed artifact references can support an explicit candidate, and PBD documents can be authored with `ragit doc create`. Review and commit promoted documents before ingesting them.
3. **Re-index snapshots that need the new metadata.** Existing snapshots remain readable. At the intended commit, run `ragit ingest --all` to index ADR relationships and validity dates. Use `ragit ingest --all --scope all` when snapshot-scoped queries also need session records, harness records or evidence, including keyword-only evidence omitted by older snapshots.
4. **Update automated clients.** MCP clients that validate the tool list should allow `ragit_memory_recall`. Recall clients that need the full candidate set can use `budget.required` and retry with the original goal and session selector.

Install the release with `npm install -g ragit@2.0.1` and verify it with `ragit --version`.

The runtime still requires Node.js 22.14.0 or newer on Linux ARM64 or macOS ARM64, with `libaio` on Linux. Keep a pre-upgrade backup of `.ragit` if rollback matters, especially for local sessions and artifacts. The session and promotion rollback handles errors caught by a running process. Recovery after forced termination is outside that guarantee.

## Runtime and maintenance

- Load zvec only after runtime checks. The packaged CLI and MCP server distinguish unsupported targets from missing or incompatible native dependencies. [Runtime fix](https://github.com/rhiokim/ragit/commit/5d0604e)
- Resolve 13 TypeScript diagnostics in ingest recovery, repair planning and retrieval evaluation fixtures. Standardize repository development on pnpm 11.22.0 and update `tsx` for Node 26 loader warnings. The runtime CI matrix covers Node 22.14 and Node 24. [#49](https://github.com/rhiokim/ragit/pull/49) · [pnpm update](https://github.com/rhiokim/ragit/commit/6fcd935) · [tsx update](https://github.com/rhiokim/ragit/commit/2845719)

## Verification

- Both PRs passed all four runtime matrix jobs, covering Node 22.14 and Node 24 on Linux ARM64 and macOS ARM64. In the #50 matrix, the Node 22.14 macOS job recorded 464 passing tests across 69 files, passed the installed CLI and MCP smoke checks, and reopened a registry `1.1.2` store with the pre-release build. [#49 CI](https://github.com/rhiokim/ragit/actions/runs/52878618901) · [#50 CI](https://github.com/rhiokim/ragit/actions/runs/52883864469) · [Node 22.14 macOS job](https://github.com/rhiokim/ragit/actions/runs/52883864469/job/163718942960)
- After rebasing #50 onto the updated `main`, the local TypeScript check and 37 focused handoff, MCP and read-only tests passed. The docs deployment workflow passed on the merged `main` revision. [#50 verification](https://github.com/rhiokim/ragit/pull/50) · [Docs workflow](https://github.com/rhiokim/ragit/actions/runs/52916366292)
- The offline handoff benchmark restored the expected state in both the English and Korean fixtures. It recorded zero snapshot drift, branch or goal contamination, decision errors, and full versus incremental indexing mismatches. The compact packets used 47 content units across the two fixtures, down from 305. [Benchmark](https://github.com/rhiokim/ragit/tree/e09a311/benchmarks/handoff/v1)

### Clean npm install and 2.0.0 upgrade verification

- **Environment and scope.** On macOS ARM64 with Node.js 22.22.3, we installed the published 2.0.0 and 2.0.1 packages from npm into separate temporary directories with fresh npm caches. On a new repository, the installed 2.0.1 CLI initialized and indexed the repository, queried its snapshot, built a context pack and restored a saved session. The installed MCP server connected over stdio and successfully served all four tools.
- **Existing 2.0.0 repository.** We initialized and indexed a separate repository and saved a session using 2.0.0. The installed 2.0.1 CLI and MCP server reopened the existing snapshot, queried the committed document at the same HEAD and restored the exact saved session without re-ingesting. The manifest, store metadata and saved session file retained identical bytes.
- **File changes.** The 2.0.1 CLI reads updated the embedding cache and zvec internal store files. The MCP calls preserved the bytes of every regular repository file outside `.git`, including the embedding cache and internal store files.
