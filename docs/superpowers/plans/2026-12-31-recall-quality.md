# Recall quality implementation plan

Follow roadmap item 10 (recall budget and handoff quality), then item 11 (decision validity). Keep P0 snapshot isolation and P1 evidence, validation and write guarantees. Use temporary local Git repositories and the offline embedding provider.

## Regression gate

- [x] Run `pnpm test test/recall-quality.integration.test.ts test/handoff-evaluation.integration.test.ts --testTimeout=30000` before production edits. Inspect the failures for the budget, handoff and conflict scenarios. Keep all expectations for the post-change runs.

## P2-1 · Bound the handoff

- [x] Exercise oversized working state, full and minimal projections, exact boundaries, invalid and repeated CLI budgets and omitted evidence. Verify the same selections in text and JSON.
- [x] Wire `--budget` through `src/cli.ts`, `commands/memory.ts`, `core/commandRegistry.ts` and `core/memory.ts`. Use 1,200 whitespace-delimited content units by default. Select after masking and validity checks and before view projection.
- [x] Keep the goal intact. Prefer summary, constraints, active loops and actions, then decisions, durable evidence and local observations. Preserve whole items, deduplicate citations and prefer diverse sources. Report used and available content sizes, omissions by field and a larger budget for a full retry. Leave diagnostics and structural metadata outside content accounting.

## P2-2 · Evaluate resumability

- [x] Build a fixed offline fixture and a runnable verification command under `benchmarks/handoff/v1`. Compare expected goal, summary, constraints, loops, decisions and actions for multiple handoffs. Include unrelated goals, a sibling branch, an unreviewed failure and a deliberately small budget.
- [x] Check historical retrieval before and after indexing changes and compare full and incremental document contents at the same commit. Require zero drift, contamination, isolation errors, unreviewed decisions and indexing mismatches. Require exact handoffs with less context than an unconstrained run. Document units and offline scope.

## P2-3 · Resolve explicit decision conflicts

- [x] Reproduce replacement across working memory and committed ADRs, invalidation, missing dependencies, cycles, duplicate IDs, expired and future decisions and dirty worktree edits. Include a suppressor outside the retrieved top K.
- [x] Validate and preserve decision IDs, `supersedes`, `invalidates`, `dependsOn`, `validFrom` and `validUntil` in working decisions, promoted ADRs and the indexed document metadata. Retain compatibility with existing manifests. Use only the selected snapshot and compatible working state.
- [x] Resolve explicit edges and half-open UTC windows before budgeting. Exclude ambiguous or inactive content from decisions and recall hits, give reasons and keep historical query results intact. Avoid inference from free text.

## Decision and budget boundaries

- The goal must fit in full. Other items are indivisible. If the summary cannot fit, `budget.omitted.summary` distinguishes omission from missing state. A retry covers the original top-K candidate set when inputs and current validity are unchanged.
- ADR frontmatter uses flat scalar values with comma-separated IDs or inline lists. A missing ADR ID falls back to the document path. The indexed ADR takes precedence over a local copy with the same ID. Repeated IDs within a source, cycles, missing dependencies and invalid windows fail closed. Dates use UTC midnight. Zoned timestamps are compared as instants.
- Existing manifests remain readable. A full ingest at the intended commit captures relationship metadata for pre-existing ADRs. The resolver uses explicit relationships and leaves the original files and historical query results intact. Unlinked contradictions in prose require a reviewer.
- Only reviewed artifact replacements that pass the goal and Git ancestry checks can suppress earlier evidence. No lifecycle state is changed during recall.

## Verification

- [x] Run the same regression files, handoff benchmark, full suite, build and build verification, English and Korean command checks, baseline TypeScript comparison and diff checks. Record limitations and results.

- The original eight regressions failed before production edits. Two additional checks reproduced a revived decision in a replacement chain, ambiguous frontmatter and stale reviewed evidence. All ten now pass, along with sixteen prior memory tests.
- The offline benchmark restored both handoffs and all five error counts were zero. The two brief packets used a combined 47 units versus 305 for the larger packets. These results apply to the two fixtures only.
- Manual checks covered both sides of the inclusive and exclusive UTC boundaries and three insertion orders for a three-decision replacement chain.
- The build and build contract passed. Both documentation checks passed for 35 commands and 72 locale pairs. The compiled CLI accepted the six English and Korean examples for wrap, recall and promote.
- The full run of `pnpm test --testTimeout=30000` passed 440 tests and hit sandbox IPC restrictions in 12 cases. The three affected CLI suites passed separately with local pipe creation allowed (15 of 15, including all 12 affected cases). Together the runs cover all 452 tests across 67 files.
- `git diff --check` passed. The final `pnpm exec tsc --noEmit` diagnostics matched the pre-P2 output byte for byte. The 13 existing errors remain in `src/core/ingest-recovery.ts`, `src/core/repair.ts` and `test/retrieval-evaluation.test.ts`.
