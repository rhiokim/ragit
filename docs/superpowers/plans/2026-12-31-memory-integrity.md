# Memory Integrity Implementation Plan

The five changes below follow the review order. Reproduce all five before editing production code.

Restore the correct work and decisions, preserve prior sessions and publish reviewed knowledge in predictable batches.

Keep P0 goal and ancestry selection. Use indexed document metadata to identify decision sections. Write immutable session records and reversible projections. Prepare the entire promotion batch before publishing any files.

Use TypeScript, Node.js >=22.14.0, pnpm 10.13.1, Git, zvec 0.2.1 and Vitest.

Follow the [memory model](../../../apps/docs/content/docs/en/%28workflows%29/memory-model.mdx), [P0 isolation rules](2026-12-31-snapshot-and-recall-integrity.md) and the five P1 review findings.

## Global constraints

Retain the CLI command names, masking and admission rules, old session and ADR reads, configured canonical root, explicit review and commit before ingest, and the existing P0 changes. Use disposable repositories only. Do not rewrite user documents or existing history.

## Review focus

- A README or a non-decision section can rank above a real ADR.
- A summary must follow the selected session, including degraded and empty recall.
- Missing, empty, invalid and repeated input must have distinct outcomes.
- A blocked later candidate, a collision and a filesystem failure must leave prior state intact.
- A reviewed artifact can support an explicit document without being a document itself.

## Regression gate

- [x] Create `test/memory-integrity.integration.test.ts` and run `pnpm test test/memory-integrity.integration.test.ts` before production edits. Inspect failures for each P1 category. Use the same file with `-t P1-N` after each change.

## P1-1 · Separate evidence and decisions

- [x] Reproduce a captured failure, reviewed feedback, an ADR guide, and an ADR with separate context and decision sections. Keep the actual decision and explicit working decisions.
- [x] In `src/core/types.ts`, `retrieval.ts` and `memory.ts`, carry the indexed document type and select ADR decision sections only. Keep evidence in typed retrieval hits, expose artifact status in `output.ts` and preserve citations.
- [x] Run P1-1 and artifact tests.

## P1-2 · Restore progress

- [x] Verify the selected summary, empty state, masking and all text/JSON views.
- [x] Add nullable `summary` to `RecallPacket` in `memoryTypes.ts`. Populate it from the selected state in `memory.ts` and expose it in `commandRegistry.ts`.
- [x] Run P1-2 and recall tests.

## P1-3 · Preserve session history

- [x] Exercise same-second writes, a shared timestamp, exact retries, invalid fields, intentional clearing, dry-run and a failed projection.
- [x] Validate state arrays before writing. Use canonical timestamps and content identity, read prior names, and prevent overwrites. A repeated timestamped payload must leave newer work intact.
- [x] In `src/core/memory.ts` and a shared memory write helper, serialize writers, publish complete files and undo this operation's writes after a handled failure.
- [x] Run P1-3 and memory, security and timeline tests.

## P1-4 · Publish promotion batches together

- [x] Reproduce an allowed candidate followed by a blocked one, repeated titles, existing files, and a failure after the first document.
- [x] In `src/core/doc-authority.ts` and `memory.ts`, reserve canonical paths for all candidates in order. Validate and sanitize every candidate first. Use the same plan for preview and apply, create exclusively, reconcile once and roll back files on failure.
- [x] Run P1-4 and document authority tests.

## P1-5 · Preserve document meaning

- [x] Exercise direct observations, reviewed artifact references and mixed batches. Keep feedback, constraints, failures and insights out of PBD documents.
- [x] In `memory.ts` and `memoryTypes.ts`, allow durable decisions, glossary entries and plans. Defer observations with warnings. Retain reviewed session references for provenance. Normalize the session alias consistently and reject conflicting IDs. Keep explicit PBD authoring available through `doc create`.
- [x] Align README, CLI descriptions, English and Korean guides, and the repository agent skill with the active paths and validation rules. Run P1-5 and CLI tests.

## Final checks

- [x] Run all tests, build, build verification and diff checks. Compare TypeScript diagnostics with the P0 baseline. Document limitations of rollback and retry semantics.

## Retry and recovery boundaries

- Supply an explicit zoned `createdAt` and reuse the normalized input and source commit for retries. The session ID includes milliseconds, an ordinal for ties and a payload digest. An exact retry reuses the saved session without replacing a newer projection.
- The store lock serializes cooperating writers. Exclusive file creation prevents an intervening file from being overwritten. Preview paths assume unchanged inputs and filesystem state.
- On a handled error, reverse this operation’s file changes in order from last to first. Remove new documents and session files and restore replaced projections or the document index. Skip any file changed externally and report a rollback error. Empty directories and append-only audit records may remain. There is no crash recovery journal for these operations.

## Verification results

- Before implementation, all 10 original regressions failed. The final 13 tests also cover explicit clearing, restoration of a previous index after a failed event write and a custom-root promotion through commit, ingest and recall.
- The first full run overlapped edits and other test processes. Eleven tests timed out at five seconds and two used earlier module versions. A fresh `pnpm test --testTimeout=30000` passed all 442 tests in 65 files. Repository timeout settings are unchanged.
- `pnpm build`, `pnpm build:verify`, `pnpm docs:check:commands`, `pnpm docs:check:i18n` and `git diff --check` passed. Both locales’ wrap and promote examples passed CLI dry-runs.
- `pnpm exec tsc --noEmit` still reports the same 13 diagnostics as the pre-P1 run. Eleven are in `src/core/ingest-recovery.ts`, one in `src/core/repair.ts` and one in `test/retrieval-evaluation.test.ts`.
