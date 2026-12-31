# Snapshot and Recall Integrity Implementation Plan

> **For agentic workers:** Use the executing-plans workflow to implement this plan task by task. Track each step with a checkbox.

**Goal:** Keep historical retrieval stable and restrict handoffs to the requested work.

**Architecture:** The selected manifest determines the searchable versions and artifact membership. Git ancestry constrains what may enter a snapshot or a local handoff. Recall chooses one compatible state without merging unrelated sessions.

**Tech Stack:** TypeScript, Node.js >=22.14.0, pnpm 10.13.1, Git, zvec 0.2.1, Vitest.

**Spec:** [Snapshot selection integrity](../specs/2026-07-14-snapshot-selection-integrity-design.md), [memory model](../../../apps/docs/content/docs/en/%28workflows%29/memory-model.mdx) and the four P0 reproductions against 5d0604e.

## Global constraints

Keep existing CLI arguments, exact snapshot failures, masking, local-only artifact handling, degraded recall, store layout and old manifests readable. Use isolated local repositories and the default local embedding fixture. Do not rebuild existing user stores. A previously stale manifest may require a full ingest.

## Review focus

- A competing version can exhaust a one-chunk snapshot's entire candidate budget.
- Live artifacts may change after indexing. Their historical content and membership must stay pinned.
- Session and evidence chunks may share a version. One scope must never admit another scope's chunks.
- A rename and a newly blocked file can leave two obsolete records in a single incremental update.
- Identical goals on divergent branches and different goals on the same commit require independent checks.

## Test gate

- [x] Create `test/snapshot-recall-integrity.integration.test.ts` with disposable Git repositories. Before any production edit, run `pnpm test test/snapshot-recall-integrity.integration.test.ts` and inspect each failure. Repeat with `-t P0-N` for each implementation below.

## P0-1 · Version selection before ranking

- [x] Compare `searchKnowledge` and `packContext` on A before and after indexing a closer version at the same path in B. Both must preserve A's original hit and citation.
- [x] In `src/core/retrieval.ts` batch immutable chunk IDs from the manifest and verify their document versions. Require the returned chunk ID and version to match the selected scope. Keep the existing scoring formula. Resolve short or foreign zvec candidate sets by fetching that batch of primary keys and scoring the stored vectors.
- [x] Run P0-1 and the retrieval selection tests.

## P0-2 · Artifact membership

- [x] Query A after capturing and reviewing an artifact on B. Cover session, evidence, all, context packs, re-ingest on A and a positive B result after the live record changes.
- [x] In `src/core/artifacts.ts`, `git.ts` and `ingest.ts`, limit indexed artifacts to bound ancestors or the selected commit. Discard inherited artifact chunks when regenerating scopes.
- [x] In `src/core/retrieval.ts` read immutable scoped chunks and metadata. Preserve local keyword fallback when embedding policy excludes artifact vectors. Keep local recall separate from snapshot-only reads.
- [x] Run P0-2, artifact, embedding and store recovery tests.

## P0-3 · Incremental invalidation

- [x] Rename one document and replace a second with a blocked fixture. Compare incremental and full manifest paths, content and chunk membership. Verify the original snapshot remains readable.
- [x] In `src/core/git.ts` expose both sides of renames. In `src/core/ingest.ts` invalidate touched document IDs before adding replacements, including skipped candidates. Preserve unrelated versions.
- [x] Run P0-3 and ingest tests.

## P0-4 · Compatible working state

- [x] Wrap payments on a side branch and recall login on main. Also check same-goal divergence, older matching sessions, ancestor continuity and recall without a snapshot.
- [x] In `src/core/memory.ts` use one matching current or saved state. Match normalized goals and require the same or an ancestor SHA. Permit unbound state only before the first commit. Warn when excluding incompatible state. Use the requested goal alone for search.
- [x] Apply the same goal and ancestry constraints to reviewed and recent captured artifacts in `src/core/artifacts.ts` and `retrieval.ts`.
- [x] Run P0-4 and memory tests.

## Completion

- [x] Run the combined regression file, full `pnpm test`, `pnpm exec tsc --noEmit`, and `git diff --check`. Document the user-visible selection rules and review the final diff.

## Verification record

- Before the implementation, all five initial regression cases failed on the four reported behaviors. The additional mocked-provider case also failed after live review status changed. The final regression file includes two more cases for batches and pre-commit work.
- `pnpm test` passed 429 tests in 64 files. `pnpm build`, `pnpm build:verify` and `git diff --check` passed.
- `pnpm benchmark:retrieval:verify` passed all local-placeholder gates on 108 queries in isolation. Recall@5 was 0.7269, MRR@10 was 0.5727, nDCG@10 was 0.6333 and p95 was 244.8 ms. With the test suite running concurrently, p95 was 303.1 ms against the 250 ms limit.
- `pnpm exec tsc --noEmit` reported the same 13 diagnostics before and after the implementation in `src/core/ingest-recovery.ts`, `src/core/repair.ts` and `test/retrieval-evaluation.test.ts`.
