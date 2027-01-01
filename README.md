# RAGit

RAGit is a **zvec + git bound RAG CLI** that runs inside your project repository.  
It collects, analyzes, and retrieves documents produced during AI agent workflows, then version-controls snapshots bound to commit SHAs.

## Product Purpose

RAGit is a local-first RAG CLI that turns AI agent project documents and context into commit-bound, reusable knowledge inside the repository.

RAGit is not a giant transcript archive. It is an agent-first collaboration memory system that preserves the smallest reusable state needed to resume work at a given commit: goal, constraints, stable decisions, open loops, and next actions. By separating active working memory from durable searchable memory, it helps the next agent recover momentum without replaying the entire past.

## Runtime Structure

The runtime structure below shows how the full `ragit` CLI and fixed-repository `ragit-mcp` read adapter connect to the command layer, core services, git-bound snapshots, and local storage.

```text
                               ┌────────────┐
                               │User / Agent│
                               ├────────────┤
                               └────────────┘
                                      |
                                      |
                         ┌───────────────────────┐
                         │ragit CLI / MCP reads  │
                         ├───────────────────────┤
                         └───────────────────────┘
                                      |
                       ┌────────────────────────────┐
                       │Command Layer               │
                       ├────────────────────────────┤
                       │init                        │
                       │ingest                      │
                       │query                       │
                       │context pack                │
                       │memory                      │
                       │session / artifact / harness│
                       └────────────────────────────┘
                                      |

                            ┌───────────────────┐
                            │Core Services      │
 ┌─────────────────┐        ├───────────────────┤
 │Git commit / HEAD│        │doc authority      │
 ├─────────────────┤        │manifest           │
 │snapshot binding │        │retrieval          │
 └─────────────────┘        │memory             │
           |                │artifacts / harness│
           |                └───────────────────┘
           |
┌────────────────────┐                               ┌─────────────┐
│.ragit control plane│              ┌────────────┐   │Outputs      │
├────────────────────┤  ┌───────┐   │.ragit/store│   ├─────────────┤
│config              │  │docs/**│   ├────────────┤   │query hits   │
│manifest            │  ├───────┤   │documents   │   │context pack │
│memory              │  └───────┘   │chunks      │   │recall packet│
│artifacts           │              └────────────┘   └─────────────┘
└────────────────────┘
```

- `ragit` is the full command entrypoint. `ragit-mcp` is a separate stdio entrypoint limited to fixed-repository `status`, `query`, `context pack`, and `memory recall` reads.
- `Git commit / HEAD` binds manifest selection, so retrieval and recall stay reproducible at a specific repository state.
- `.ragit control plane` stores configuration and tracked knowledge state, while `.ragit/store` holds the local vector index for `documents` and `chunks`.
- User-facing outputs are produced from the same runtime core: `query hits`, `context pack`, and `recall packet`.

## Git vs RAGit

Git version-controls source code states. RAGit version-controls AI-working knowledge states bound to the same commit history.

```mermaid
sequenceDiagram
    participant Developer
    participant Git
    participant Repository
    participant RAGit
    participant Store as ".ragit Store"
    participant Agent

    Developer->>Git: stage and commit code/docs
    Git->>Repository: write commit snapshot
    Note over Git,Repository: Git manages code and file history
    Git-->>RAGit: trigger post-commit / post-merge hook
    RAGit->>Repository: detect changed documents since SHA
    RAGit->>Store: chunk, index, and write manifest bound to commit SHA
    Note over RAGit,Store: RAGit manages document knowledge and agent context history
    Agent->>RAGit: query or context pack at HEAD / specific SHA
    RAGit->>Store: load snapshot + retrieval data
    RAGit-->>Agent: return commit-bound knowledge/context
```

- Git answers: "What did the repository look like at this commit?"
- RAGit answers: "What knowledge and context should an agent use at this commit?"
- Together they make code state and AI context state reproducible.

## Core Value

- Preserve project context across AI agent work
- Reproduce knowledge at a specific commit state
- Turn structured docs into agent-ready inputs
- Automate indexing without adding workflow friction

## Security Model

RAGit protects `knowledge state`, not just files.

- Write paths sanitize before persistence, so transcripts, memory state, artifacts, harness runs, and durable docs do not keep raw-looking secrets by default.
- Admission control runs before persistence on knowledge-writing paths. In `security.admission_mode=enforce`, high-risk payloads are blocked or replaced with a sentinel before they can become persisted knowledge state; legacy repos without this key fall back to `report-only`.
- Retrieval-facing commands re-mask again before printing or JSON projection, so `query`, `context pack`, `memory recall`, `log`, `timeline`, and `harness pack` do not echo raw secret material back to the user.
- Remote embedding egress is policy-controlled. `security.remote_embedding_policy=allow-sanitized` allows only sanitized query text and durable-doc ingest text to leave the repository; `local-only` blocks remote egress entirely.
- `ragit security audit` inspects control-plane/store/docs/provider posture and admission findings, while `ragit security purge` sanitizes or clears local state without rewriting repo-tracked documents.

## MVP Document Types (v0.1)

- `Architecture Decision (ADR)`: durable decision record with rationale and consequences
- `Product Requirement (PRD)`: product problem, users, goals, and success criteria
- `Software Requirements (SRS)`: system-level functional and non-functional requirements
- `Implementation Specification (SPEC)`: implementation-level functional requirements and interface contracts
- `Plan`: execution sequencing, milestones, and work breakdown
- `Domain-Driven Design (DDD)`: bounded contexts, aggregates, and domain structure
- `Glossary`: shared vocabulary for stable project terms
- `Phase and Binding Documents (PBD)`: phase and binding topology for understanding implementation structure and coupling

## SAD/HLD/LLD Compatibility Layer

RAGit does not add `SAD`, `HLD`, or `LLD` as new canonical document types.
Instead, it treats them as external architecture views layered on top of the existing document system.

- `SAD`: repository or system-wide architecture explanation, usually read across architecture overviews plus related `ADR` documents
- `HLD`: higher-level module boundaries, data flow, and topology, usually expressed with `SRS`, `DDD`, and `PBD`
- `LLD`: implementation-unit contracts, interfaces, and state details, usually expressed with `SPEC`

When authors want to make that view explicit, they can add an optional frontmatter hint:

```yaml
---
type: spec
architecture_view: lld
---
```

`architecture_view` is advisory only.
RAGit still classifies, validates, ingests, and retrieves documents by canonical `type`.

## Installation

Requirements:

- Node.js `22.14.0` or newer
- Repository-local development: pnpm `11.22.0` (pinned in `packageManager`)
- Linux requires `libaio` (`sudo apt-get install libaio-dev` on Debian/Ubuntu)

RAGit `2.0.0` is a major compatibility boundary: it raises the Node.js floor from `20.19.0` and declares only the native targets proved by the packed-package matrix. Stores created by registry `ragit@1.1.2` are covered by the candidate reopen-and-query gate without manifest or store-metadata rewrites.

Supported production runtime matrix for RAGit `2.0.0`:

| OS | Architecture | Node.js |
| --- | --- | --- |
| macOS | ARM64 | `>=22.14.0` (Node 24 compatible) |
| Linux | ARM64 | `>=22.14.0` (Node 24 compatible) |

Linux x64 and Windows x64 are not supported by the pinned `@zvec/zvec@0.2.1` runtime. RAGit rejects unsupported targets before loading the native binding and reports the supported matrix. Support for either target requires a separate zvec compatibility and store-reopen gate.

For repository-local development:

```bash
pnpm install
pnpm ragit --help
```

Inside this repository checkout, run CLI commands with `pnpm ragit <command>`.

For the published package:

```bash
npm install -g ragit
pnpm add -g ragit
bun add -g ragit
npx ragit --help
```

When the package is installed globally, use `ragit <command>` for the full CLI or `ragit-mcp` for the read-only MCP server.

`pnpm build` is optional for repository-local usage.
Run it only when you need to generate `dist/` artifacts or verify the packaged CLI entrypoint.

```bash
pnpm build
```

## Read-only MCP

Start one stdio process for one repository:

```bash
ragit-mcp --cwd /absolute/path/to/repository
```

A representative MCP client configuration is:

```json
{
  "mcpServers": {
    "ragit": {
      "command": "ragit-mcp",
      "args": ["--cwd", "/absolute/path/to/repository"]
    }
  }
}
```

The process exposes `ragit_status`, `ragit_query`, `ragit_context_pack`, and `ragit_memory_recall`. The repository is resolved once at startup; tool inputs cannot switch it. Transport is stdio only, with no HTTP listener, auto-ingest, or write-capable tool.

Every tool call preserves repository-owned files, including `.ragit`. Local-placeholder and loopback Ollama may compute a missing embedding without caching it. MCP sends no OpenAI or non-loopback Ollama requests on a cache miss. Query and context pack then return `MCP_REMOTE_EMBEDDING_CACHE_MISS`. Memory recall can still return saved work and keyword matches for local evidence, with warnings explaining missing snapshot results.

`ragit-mcp` inherits the same Node.js and native-platform matrix listed above. See the [English](https://rhiokim.github.io/ragit/en/docs/mcp-readonly/) or [Korean](https://rhiokim.github.io/ragit/ko/docs/mcp-readonly/) workflow guide for bounded inputs and recovery behavior.

## Documentation (Fumadocs + GitHub Pages)

- Primary URL (English): `https://rhiokim.github.io/ragit/en/`
- Korean URL: `https://rhiokim.github.io/ragit/ko/`
- English is the source of truth, and Korean is provided in the same structure.
- New project onboarding starts at `https://rhiokim.github.io/ragit/en/docs/getting-started/` and `https://rhiokim.github.io/ragit/ko/docs/getting-started/`.

Run locally:

```bash
pnpm docs:dev
```

Build static output and preview:

```bash
pnpm docs:check:i18n
pnpm docs:build
pnpm docs:serve
```

Deployment:

- GitHub Actions deploys automatically to `gh-pages` when `main` is pushed.
- For manual redeploy, run `docs-gh-pages` via `workflow_dispatch`.
- In Repository Settings > Pages, set Source to `GitHub Actions`.

## Package Publishing

- `publish.yml` validates tags against `package.json.version` and publishes only on `vX.Y.Z` tag pushes.
- `workflow_dispatch` runs the same release checks without publishing, so you can rehearse the pipeline before the first release.
- Before enabling automatic publish, configure npm Trusted Publishing for `rhiokim/ragit` and the GitHub Actions workflow.

Release validation flow:

```bash
pnpm release:check
VERSION=$(node -p 'require("./package.json").version')
git tag "v${VERSION}"
git push origin --tags
```

## Retrieval Evaluation Benchmark

RAGit recognizes these embedding profiles: `openai/text-embedding-3-small` (1536), `openai/text-embedding-3-large` (3072), `ollama/nomic-embed-text` (768), and `ollama/mxbai-embed-large` (1024). Recognition is not production support. A profile becomes evidence-backed only after its reproducible live report passes that profile's precommitted threshold.

For this release, production support is intentionally limited to loopback Ollama `nomic-embed-text`. The OpenAI profiles remain recognized, fail-closed, mock-contract-tested, and opt-in, but are not production-supported because no authorized live evidence was collected.

`local-placeholder/placeholder-v1` (64) is deterministic offline development and regression coverage only. Its reports set `developmentOnly: true` and are never production retrieval-quality evidence.

Run the bundled offline regression gate with an explicit untracked output path:

```bash
pnpm benchmark:retrieval:verify --output /tmp/ragit-retrieval-local.json
```

The initial live commands are opt-in. Ollama requires a loopback server with the exact model already available; OpenAI requires a locally supplied `OPENAI_API_KEY` and paid-use authorization, which the command never prints:

```bash
pnpm benchmark:retrieval:ollama:verify --output /tmp/ragit-retrieval-ollama.json
pnpm benchmark:retrieval:openai:verify --output /tmp/ragit-retrieval-openai.json
```

The loopback Ollama `nomic-embed-text` target is evidence-backed by a reproducible live report that passed its precommitted gates. OpenAI `text-embedding-3-small` is deferred from this release's production-support scope and remains available only as a recognized integration target until a future authorized live gate passes. The opt-in commands, fixed gates, credential-safe report handling, endpoint classes, and evidence record are in the [retrieval benchmark evidence guide](./benchmarks/retrieval/v1/README.md). Do not commit raw live reports or credentials.

## Canonical Workflows

The README shows the canonical first-use workflow for RAGit.
Use [Getting Started](https://rhiokim.github.io/ragit/en/docs/getting-started/) for project onboarding, [Commands](https://rhiokim.github.io/ragit/en/docs/commands/) for the full command map, and [Agent CLI Contract](https://rhiokim.github.io/ragit/en/docs/agent-cli/) for machine-safe integration rules.

### Happy Path

`init` prepares the repository, but it does not make the repo search-ready.
Retrieval starts only after the intended foundational documents are reviewed, committed, and indexed as snapshot-backed knowledge state.

```bash
pnpm ragit init
git add AGENTS.md docs .ragit/config.toml .gitignore
git commit -m "initialize ragit knowledge"
pnpm ragit ingest --all
pnpm ragit status --format json
pnpm ragit query "project goal" --view minimal --format json
```

If the selected init policy ignores `.ragit/config.toml`, stage only the repository files that policy keeps trackable. Do not force-add ignored runtime state.

### Choose the Retrieval Command

`query` returns raw retrieval hits from indexed knowledge at a snapshot.

```bash
pnpm ragit query "DDD bounded context principles" --view minimal --format both
```

`context pack` turns retrieval hits into a content-unit-budgeted handoff packet for the next agent step.

```bash
pnpm ragit context pack "Implementation plan for this sprint" --budget 1200 --view minimal --format both
```

### Context Pack Selection

- The flag-free default selector is `citation-diverse-v2`. It uses incoming retrieval rank as the stable scan order within each pass and does not rescore or alter the existing `topK: 30` candidate limit or upstream ranking.
- Exact duplicate `citation.id` values keep only their first occurrence. Source families are `document:<path>`, `artifact:<artifactId ?? citation.sourceId>`, and `evidence:<artifactId ?? citation.sourceId>`.
- First, the diversity pass selects each source family's first complete hit that fits in original rank order. Then the fill pass considers remaining unique hits in original rank order. Returned hits place diversity representatives before fill hits.
- The default budget is `1200`; `--budget` and JSON `budget` must be positive safe integers. They measure deterministic whitespace-delimited content units in full hit text, not provider tokenizer tokens or serialized output size. Hits are indivisible, including the first hit, so `usedTokens <= budget`.
- If retrieval produced candidates but no complete hit fits, the packet is empty and warnings include exactly `context pack budget admitted no complete hit`.
- JSON adds `selection.strategy`, `selection.candidateHits`, `selection.uniqueCitations`, `selection.selectedSources`, `selection.duplicateCitationsSkipped`, and `selection.budgetRejectedHits`. The counters satisfy `uniqueCitations = selectedHits + budgetRejectedHits` and `candidateHits = uniqueCitations + duplicateCitationsSkipped`.
- Text exposes the same summary as `selection_strategy`, `candidate_hits`, `unique_citations`, `selected_sources`, `duplicate_citations_skipped`, and `budget_rejected_hits` header lines.
- Snapshot selection, `--scope`, masking, and `--view` contracts are unchanged. Context Pack keeps citations on hits and does not expose score breakdowns.

`memory recall` rebuilds a resume packet by layering working state on top of retrieval.

```bash
pnpm ragit memory recall "resume auth flow" --budget 600 --view minimal --format both
```

The default budget is 1,200 whitespace-delimited content units. Recall reserves the goal and then fits complete items in priority order, starting with progress and constraints, followed by open loops, next actions, decisions, document hits and local observations. Check `budget.omitted` before continuing work. If content was omitted, pass `budget.retry` to `memory recall --input - --view full` or to `ragit_memory_recall`. It pins the selected session when available. For budgets above the MCP limit of 32,000 units, pass `budget.cliRetry` to the CLI. A capped MCP retry may recover only some items. Metadata and formatting are outside the count.

Use `--max-bytes` or JSON `maxBytes` to cap compact UTF-8 JSON `data`, including metadata. Check `serializedBytes` for the selected view. The cap excludes indentation and transport framing. Retry inputs omit the byte cap.

New wraps return `sessionDigest` for the masked file. Check `sessionIntegrity` before acting. Older records remain readable as `legacy`. Inspect `evidence.scope` and `evidence.changes` on retries. Review next actions when `decisionReview.status` is `changed` or `unavailable`. For indexed ADRs, resolve `relatedDecisions[].source` with `git show <snapshotSha>:<path>`.

Check `handoff.status` before using `nextActions`. A `retry` means essential content did not fit. A `review` requires checking `handoff.reasons` even if a retry is available. A `ready` packet passed the local checks and still requires the receiver's normal authorization. A `none` packet has no selected session. Recall never runs an action.

If automatic recall falls back from a broken matching checkpoint, `session.fallback` requires review even on retry. This also applies after switching goals. Send the complete `budget.retry` or `budget.cliRetry` input. If a newer instruction conflicts, the retry keeps the original ID and reports `session.superseded`. A direct lookup by ID can return `ready` with `sessionFreshness: historical`. For a handoff, pass `--intent resume` or JSON `"intent": "resume"` on the first read. A conflicting ID then requires review even without a retry baseline. The complete retry input keeps that intent.

New wraps record completion order under the local write lock. When that order conflicts with the recorded time, `session.order` holds automatic and resume reads for review, including after a goal switch. Confirm the intended instruction and save a fresh wrap with the corrected time. A damaged or duplicate completion record can require restoring the local ledger and matching session from a trusted backup.

A blocked loop matching a proposed action after whitespace normalization triggers `action.blocked`. Matching is case-sensitive. `handoff.blockedActionIndexes` lists zero-based positions in the returned actions when present. The review remains in force if the budget hides the conflict.

A required decision and the same fully covered search chunks share a single budget charge. Read its citation in `relatedDecisions[].source`. A decision with text only in a subsection cites the first verified prose there. Decision summaries keep their complete text in each view. Required indexed decisions and dependencies are selected independently of search rank.

Use optional `decisionIds` in the wrap input to identify the indexed ADRs needed by this task. Without explicit links, recall compares repository-wide decisions. `artifactRefs` pins local evidence. Check `evidence.links` for changed, missing or retired records before relying on a citation.

Working decisions and indexed ADRs can declare `supersedes`, `invalidates`, `dependsOn`, `validFrom` and `validUntil`. Use stable IDs to connect decisions. Recall resolves these fields against the selected working state and exact snapshot at the current time. Re-ingest older snapshots with `ragit ingest --all` at their commits to capture ADR metadata.

For an exact handoff in a shared checkout, give the receiving agent the goal and the `sessionId` returned by `memory wrap`. The receiver can use `memory recall <goal> --session-id <id> --intent resume --format json`, send the same fields to `memory recall --input -`, or call `ragit_memory_recall` with `goal`, `sessionId`, `intent: "resume"` and an optional `budget`. A missing session or a goal or commit mismatch produces a structured error. The snapshot evidence still follows the receiver’s HEAD.

Automatic recall skips malformed records with a warning and keeps the goal and ancestry checks. If there is no compatible checkpoint, inspect the warnings and snapshot evidence before resuming. A named session request never silently switches to another checkpoint.

Run `pnpm benchmark:handoff:verify` to check [handoff accuracy, isolation and context size](benchmarks/handoff/v1/README.md), [CLI-to-MCP task completion](benchmarks/handoff/v2/README.md), [commit-bound evidence](benchmarks/handoff/v3/README.md), [receiver outcomes](benchmarks/handoff/v4/README.md), [multi-session delivery](benchmarks/handoff/v5/README.md), [instruction changes between reads](benchmarks/handoff/v6/README.md) and [resume order](benchmarks/handoff/v7/README.md) offline.

### Recovering an interrupted memory write

A process interruption can leave a writer lock and a private journal in `.ragit/runtime/`. Keep this directory local. A journal can contain the previous working files and index. Read-only calls skip unfinished sessions and never remove the lock.

1. On `STORE_WRITE_LOCK_STALE`, inspect `.ragit/runtime/store-write.lock`. Only clear that lock once you have verified the same-host writer has exited and there is no active replacement. Leave active or unknown locks alone.
2. Retry the original `memory wrap` or `memory promote` with the same input and source commit. Preserve an explicit `createdAt` for repeatable wraps. The next memory write checks the final ledger event under the writer lock. It rolls back incomplete publications before planning new paths. An interrupted promotion already recorded in the ledger can return the verified paths once without duplicating documents. A dry run never repairs files or consumes this retry.
3. If you see `MEMORY_RECOVERY_REQUIRED`, preserve the affected files, journal and ledger. Inspect any external edits or damaged records before retrying. Ingest waits until the pending write is resolved. Review and commit promoted documents before ingest.

Recovery covers process termination. Concurrent editors outside the writer lock can still race a final file replacement or deletion. Power-loss durability is not guaranteed.

### Optional Agent / Automation

Use `describe` as the first step when wiring RAGit into an agent workflow.
Install managed hooks only after the first successful ingest if you want automatic post-commit or post-merge indexing.

```bash
pnpm ragit describe query --format json
pnpm ragit hooks install --dry-run --format json
```

### Observe / Recover

Use these commands after the happy path when you need history, trust checks, recovery views, or safe remediation planning.

```bash
pnpm ragit log --max-count 5 --view default --format both
pnpm ragit narrative --format both
pnpm ragit drift --scope all --view default --format both
pnpm ragit repair --scope all --format json
pnpm ragit security audit --format json
```

`narrative` writes a self-contained HTML recovery report from snapshots, artifacts, and events.
Use `--emit-model` only when you want the isolated OpenTUI explorer under `tools/narrative-tui`; the HTML report remains the canonical artifact.
For Recovery View details, freshness and validation axes, and viewer boundaries, see the [narrative command docs](https://rhiokim.github.io/ragit/en/docs/commands/narrative/).

### Admin / Migration

These commands are not part of the first-use path.
Use them for configuration, deeper diagnosis, purge/remediation work, or legacy store migration.

```bash
pnpm ragit config set retrieval.top_k 8
pnpm ragit doctor --format json
pnpm ragit security purge --target control-plane --dry-run --format json
pnpm ragit migrate from-json-store --dry-run
pnpm ragit migrate from-sqlitevss --dry-run
```

## How Ingest Works

The flow below shows how `ragit ingest` turns repository documents and bound artifacts into a searchable snapshot.

```text
        ┌─┐                                                                                                                                                       
        ║"│                                                                                                                                                       
        └┬┘                                                                                                                                                       
        ┌┼┐                                                                                            ┌─────────┐                                                
         │                        ┌─────┐                 ┌──────┐                     ┌────┐          │Session /│          ┌───────┐                             
        ┌┴┐                       │ragit│                 │run   │                     │Repo│          │Harness  │          │.ragit/│          ┌────────┐         
      User /                      │CLI  │                 │Ingest│                     │docs│          │artifacts│          │store  │          │Manifest│         
      Agent                       └──┬──┘                 └──┬───┘                     └─┬──┘          └────┬────┘          └───┬───┘          └───┬────┘         
        │      ragit ingest ...      │                       │                           │                  │                   │                  │              
        │ ───────────────────────────>                       │                           │                  │                   │                  │              
        │                            │                       │                           │                  │                   │                  │              
        │                            │    parse mode         │                           │                  │                   │                  │              
        │                            │    + source options   │                           │                  │                   │                  │              
        │                            │ ──────────────────────>                           │                  │                   │                  │              
        │                            │                       │                           │                  │                   │                  │              
        │                            │                       │────┐                      │                  │                   │                  │              
        │                            │                       │    │ ensure .ragit        │                  │                   │                  │              
        │                            │                       │<───┘ load config          │                  │                   │                  │              
        │                            │                       │      check HEAD           │                  │                   │                  │              
        │                            │                       │                           │                  │                   │                  │              
        │                            │                       │                           │                  │                   │                  │              
        │                            │                       │     resolve candidates    │                  │                   │                  │              
        │                            │                       │ ──────────────────────────>                  │                   │                  │              
        │                            │                       │                           │                  │                   │                  │              
        │                            │                       │                           │                  │                   │                  │              
        │                            │          ╔═══════╤════╪═══════════════════════════╪════════════╗     │                   │                  │              
        │                            │          ║ LOOP  │  each supported doc            │            ║     │                   │                  │              
        │                            │          ╟───────┘    │                           │            ║     │                   │                  │              
        │                            │          ║            │ hash -> mask -> detect    │            ║     │                   │                  │              
        │                            │          ║            │ validate -> chunk -> embed│            ║     │                   │                  │              
        │                            │          ║            │ ──────────────────────────>            ║     │                   │                  │              
        │                            │          ╚════════════╪═══════════════════════════╪════════════╝     │                   │                  │              
        │                            │                       │                           │                  │                   │                  │              
        │                            │                       │                           │                  │                   │                  │              
        │               ╔══════╤═════╪═══════════════════════╪═══════════════════════════╪══════════════════╪═══════════════════╪══════════════════╪═════════════╗
        │               ║ ALT  │  --dry-run                  │                           │                  │                   │                  │             ║
        │               ╟──────┘     │                       │                           │                  │                   │                  │             ║
        │               ║            │ return planned summary│                           │                  │                   │                  │             ║
        │               ║            │ <─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─                            │                  │                   │                  │             ║
        │               ╠════════════╪═══════════════════════╪═══════════════════════════╪══════════════════╪═══════════════════╪══════════════════╪═════════════╣
        │               ║ [apply]    │                       │                           │                  │                   │                  │             ║
        │               ║            │                       │           bind pending artifacts             │                   │                  │             ║
        │               ║            │                       │           + build artifact chunks            │                   │                  │             ║
        │               ║            │                       │ ────────────────────────────────────────────>│                   │                  │             ║
        │               ║            │                       │                           │                  │                   │                  │             ║
        │               ║            │                       │                       write docs + chunks    │                   │                  │             ║
        │               ║            │                       │ ────────────────────────────────────────────────────────────────>│                  │             ║
        │               ║            │                       │                           │                  │                   │                  │             ║
        │               ║            │                       │                           │    build + write snapshot            │                  │             ║
        │               ║            │                       │ ────────────────────────────────────────────────────────────────────────────────────>             ║
        │               ║            │                       │                           │                  │                   │                  │             ║
        │               ║            │                       │                        ingest summary        │                   │                  │             ║
        │               ║            │ <─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─              ║
        │               ╚════════════╪═══════════════════════╪═══════════════════════════╪══════════════════╪═══════════════════╪══════════════════╪═════════════╝
        │                            │                       │                           │                  │                   │                  │              
        │ searchable snapshot summary│                       │                           │                  │                   │                  │              
        │ <─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─                       │                           │                  │                   │                  │              
        │                            │                       │                           │                  │                   │                  │              
        │                            │                       │                           │                  │                   │                  │              
```

- Candidate resolution changes by mode: explicit `--path`, glob-style `--files`, incremental `--since`, or the default full-snapshot scan.
- The no-selector form is a full ingest. `--since` requires the exact indexed base commit and proves that it is an ancestor of the current HEAD; partial path/glob ingest requires the exact HEAD manifest or, when absent, the exact parent manifest.
- Apply mode rejects relevant modified, deleted, or untracked document candidates before reading content, embedding, binding artifacts, or writing the store, manifest, or ledger. Commit the intended document state before retrying.
- `--dry-run` stops before persistent writes and reports all blocking `dirtyCandidates` with `wouldFail: true` instead of failing the process.
- The apply path is where pending artifact binding, artifact chunk construction, and store/manifest writes actually happen.
- The final searchable truth comes from the manifest snapshot, not from raw files or chunks alone.

## Storage Layout

```text
.ragit/
  config.toml
  docs/index.json
  guide/guide-index.json
  guide/templates/
  log/
  manifest/<commit-sha>.json
  reports/
  security/
  memory/sessions/
  memory/working/
  artifacts/session/
  artifacts/harness/
  store/meta.json
  store/documents/
  store/chunks/
  cache/
  hooks/
docs/
  adr/
  glossary/
  plan/
```

Git tracking policy:

| Category | Paths | Default |
| --- | --- | --- |
| Project contract | `.ragit/config.toml`, `.ragit/guide/**`, `.ragit/docs/index.json`, `AGENTS.md`, `RAGIT.md`, durable docs under `docs/**` | Track |
| Local runtime state | `.ragit/store/**`, `.ragit/cache/**`, `.ragit/log/**`, `.ragit/reports/**`, `.ragit/security/**`, `.ragit/memory/sessions/**`, `.ragit/memory/working/**`, `.ragit/artifacts/session/**` | Ignore |
| Optional snapshot history | `.ragit/manifest/**` | Ignore in `safe`; track in `snapshot-history` or `dogfood` |
| Optional reviewed harness assets | `.ragit/artifacts/harness/**` | Ignore in `safe` and `snapshot-history`; track in `dogfood` |

For a normal product repository, accept the `safe` policy. For a repository that reviews RAGit snapshot history, keep manifests tracked. For a dogfooding/testbed repository, keep both manifests and reviewed harness artifacts tracked.

## Memory OS MVP

- `memory wrap` saves a session in `.ragit/memory/sessions/` and refreshes `.ragit/memory/working/`. Supply `constraints`, `decisions`, `openLoops` and `nextActions` as arrays. Use `[]` to clear a field. For repeatable retries, supply the same `createdAt`, commit and payload.
- `memory recall` selects one working state for the requested goal. It checks the current state first, then saved sessions from newest to oldest. The source commit must be HEAD or an ancestor. Unbound work can resume before the first commit. A warning identifies an incompatible current state without exposing its contents.
- Recall adds relevant local artifacts for the same goal and commit history. If the snapshot is unavailable, it reports degraded retrieval and uses keyword matching for artifacts.
- Recall returns the selected progress in `summary`, or `null` without matching work. `relatedDecisions` combines explicit working decisions with retrieved ADR decision sections. Artifacts remain evidence in `retrievedHits`.
- `memory promote` writes decisions, glossary entries and plans to `docs/adr/`, `docs/glossary/` and `docs/plan/` by default. Set `docs_authority.canonical_root` to change the root. Review `plannedFiles` with `--dry-run`. Observations and artifact references alone produce warnings and no documents.
- Review and commit the generated documents before ingesting them. Session history in `.ragit/memory/**` stays local.

## Agent CLI Contract

- Prefer `--format json` for machine consumers.
- Use `ragit describe <command> --format json` before integrating a command for the first time.
- Prefer `--view minimal` for `query`, `context pack`, and `memory recall`.
- Prefer `--input <path|->` for structured agent payloads.
- Run mutating commands with `--dry-run` first: `ingest`, `hooks install`, `hooks uninstall`, `memory wrap`, `memory promote`.
- Successful `query` and `context pack` JSON results retain `snapshotSha` and add a `snapshot` block that identifies the requested ref, exact resolved SHA, selection mode, readiness, branch, detached state, and dirty-worktree state.
- Operational JSON failures use the same envelope with `ok: false`, `data: null`, and an `error` payload. Exit `2` means invalid input, `3` means not ready or transient repository state, and `4` means corrupt or incompatible snapshot state.
- JSON failures go to stdout, text failures go to stderr, and `both` emits one on each stream with the same exit status.

## Canonical Agent Skill

- Repository-managed source: [`skills/use-ragit`](./skills/use-ragit)
- Codex install target: `${CODEX_HOME:-$HOME/.codex}/skills/use-ragit` via copy or symlink
- Shared agent-neutral references for Claude and Gemini: [`skills/use-ragit/references/`](./skills/use-ragit/references/)

## Discover-First `init`

`pnpm ragit init` is now a discover-first bootstrap command.
It still prepares `.ragit/**`, `AGENTS.md`, guide assets, and the local zvec store, but it does that only after it inspects the repository and decides what knowledge already exists.

Default flow:

1. Check Git environment (and optionally run `git init`)
2. Scan repository code/docs/build files
3. Select `empty`, `existing`, `docs-heavy`, or `monorepo`
4. Compute documentation coverage, maturity, and knowledge-slot mapping
5. Reuse existing repository docs first and plan missing foundational docs
6. Write stage-1 draft docs plus `.ragit/**`
7. Choose the `.gitignore` policy for RAGit runtime data
8. Bootstrap the zvec canonical store
9. Print the final summary and next actions

What `init` prepares:

- Git-aware repository normalization
- Existing-doc discovery and coverage evaluation
- Stage-1 foundational drafts when missing:
  - `RAGIT.md`
  - `docs/workspace-map.md`
  - `docs/ragit/ingestion-policy.md`
  - `docs/known-gaps.md`
  - `docs/adr/README.md`
- `.ragit/config.toml`, `.ragit/guide/templates/*`, and `.ragit/guide/guide-index.json`
- `.gitignore` entries for local-only RAGit runtime state, with interactive choices for manifest and harness artifact tracking
- Empty zvec collections under `.ragit/store/`
- Next-action guidance for `hooks install` and `ingest`

What `init` does not prepare:

- No searchable corpus, chunk records, or manifests
- No zvec document/chunk upsert
- No query-ready knowledge state during `init`

In other words, `init` makes the repository **diagnosed**, **foundation-ready**, and **zvec-store-ready**, not **search-ready**.
`storage.backend = "zvec"` still means the canonical backend, and searchable knowledge still begins only after `pnpm ragit ingest ...` runs.

Supported options:

```bash
pnpm ragit init --mode auto --strategy balanced --merge-existing
pnpm ragit init --yes              # non-interactive with defaults
pnpm ragit init --non-interactive  # alias of --yes
pnpm ragit init --git-init         # allow git init in non-interactive mode
pnpm ragit init --dry-run --output json
pnpm ragit init --output json      # JSON summary output
```

- `--cwd` may point to the repository root or any nested path inside the worktree; `init` normalizes to the Git root before writing `.ragit` or `AGENTS.md`.
- `--mode` overrides repository-mode detection.
- `--strategy` controls how aggressively stage-1 draft docs are generated.
- `--dry-run` computes the full analysis report without writing files or bootstrapping storage.
- zvec bootstrap supports `darwin/arm64` and `linux/arm64`; other targets fail before native binding load with the supported matrix.

Recommended flow after `init`:

```bash
pnpm ragit migrate from-json-store   # only if summary says migrationRequired=true
git add AGENTS.md docs .ragit/config.toml .gitignore
git commit -m "initialize ragit knowledge"
pnpm ragit ingest --all
pnpm ragit status --format json
pnpm ragit query "project goal" --format json
pnpm ragit hooks install              # optional, after the first successful ingest
```

Review the generated foundational drafts before committing them. If the selected init policy ignores `.ragit/config.toml`, stage only the repository files that remain trackable under that policy.

## Hook Strategy

- `post-commit`: resolves `HEAD^` to a full base SHA and requests exact incremental ingest.
- `post-merge`: resolves `ORIG_HEAD` to a full base SHA and requests exact incremental ingest.
- If a base cannot be resolved, the managed hook skips ingest. Ingest failures remain warning-only, recommend `ragit ingest --all`, and do not block completed commit/merge flows.

## Retrieval Strategy

- An omitted `--at` selects only the exact current HEAD manifest. `--at` accepts `HEAD`, a full commit SHA, or a unique hexadecimal commit prefix and still loads only that exact commit.
- A nearest indexed ancestor is recovery guidance, never an automatic retrieval result.
- Dirty worktree reads stay pinned to the committed snapshot, exclude uncommitted content, and return a warning.
- `query` and `context pack` use only the selected manifest's chunk IDs and matching versions. To include session, harness and evidence records, run `ragit ingest --all --scope all` at the intended commit. Later reviews affect subsequent ingests. Use `memory recall` for active local work.
- If embedding policy excludes artifact or evidence vectors, new all-scope snapshots keep their keyword-searchable text locally. Older snapshots without this text require re-ingest to include it.
- Incremental ingest invalidates both sides of a rename and removes prior document versions when replacements are blocked or unsupported. Rebuild any affected historical snapshot at its commit with `ragit ingest --all` and the desired scope.
- 1st pass: zvec vector search scoped to the snapshot manifest
- 2nd pass: keyword score
- Retrieval subtotal in hybrid mode: `alpha * vector + (1-alpha) * keyword` (default `alpha=0.7`)
- Artifact/evidence fallback without candidate embeddings: `1.0 * keyword`
- Final score: `0.80 * retrieval + 0.15 * authority + 0.05 * recency`
- Exact score ties: deterministic repository path, section, citation, then chunk ordering
- Every hit includes a version-aware citation; `query --explain` adds the score breakdown without changing ranking

```bash
pnpm ragit query "restore auth context" --explain --view minimal --format json
```

These integrity guarantees do not by themselves establish practical production readiness. Exclusive ingest locking, crash recovery, retrieval evaluation, and the full distribution matrix remain separate workstreams.

## Security Defaults

- Secret masking is enabled by default during ingestion (`security.secret_masking=true`)
- OpenAI/GitHub/AWS keys and `api_key/token/secret` patterns are masked.

## License

RAGit is licensed under Apache-2.0.
The root [LICENSE](./LICENSE) file is the single source of truth for license terms across this repository.

## Test

```bash
pnpm test
```
