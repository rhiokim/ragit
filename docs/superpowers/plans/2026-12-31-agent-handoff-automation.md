# Agent handoff and automation implementation plan

## Current behavior

`memory wrap` returns an immutable session ID. `memory recall` selects the newest compatible state for a goal. A receiving agent cannot request the exact session that the sender selected. A later session for the same goal can change the handoff, and local artifacts can come from a later session. The stdio MCP server can query snapshots and build context packs, but it cannot recover actionable working state. Recall also initializes repository directories and uses the CLI embedding path, which conflicts with the MCP read-only contract.

## Scope

Use the existing session record as the handoff between agents sharing a checkout. Keep the goal and Git ancestry checks, decision validity, masking and content budget. Published artifacts still follow the existing review and promotion workflow. The handoff uses the receiver's current snapshot when available. Session files and artifacts stay local. Automation receives structured state and controls any subsequent actions.

## Priority 1 · Resume an exact session

- [x] Add a regression in `test/agent-handoff.integration.test.ts` that wraps two states for the same goal and requests the first by ID. Verify its progress, constraints, actions and linked evidence, and verify the default recall still uses the latest state.
- [x] Exercise a missing ID, an invalid filename, a conflicting goal, an unrelated branch and a malformed record. An explicit request must return a structured failure without selecting a different session.
- [x] Add `RecallCommandInput` to `src/core/commandInputs.ts` and implement exact selection in `src/core/memory.ts`. Check the saved ID, goal, source commit and session schema. For exact recall, include local evidence only when it is linked by a session ID or an explicit artifact reference. Keep HEAD snapshot retrieval.
- [x] Add `--session-id` and `--input <path|->` in `src/cli.ts`. Both use the same normalized input and output. Reject mixed JSON and domain options and repeated input, selector and budget options. Keep the session selector in the retry guidance when the budget omits content. Expose the contract through `describe memory recall`.

## Priority 2 · Automate handoff through the existing read-only MCP server

- [x] Extend stdio and tool tests to exercise `ragit_memory_recall`, CLI JSON parity, schema errors and repository-byte preservation on initialized and plain repositories. Reproduce remote embedding cache misses with a mocked provider and verify zero calls during read-only recall.
- [x] Route the tool through the shared recall command executor using `READ_ONLY_RETRIEVAL_POLICY`. Keep the fixed repository and existing MCP tool protections. Reject unknown fields and budgets above the MCP limit.
- [x] Read work state without bootstrap writes. Reuse the read-only retrieval store and embedding cache policy. On a remote query cache miss, return local handoff state with unavailable snapshot metadata. On a remote artifact cache miss, use keyword evidence. Include explicit warnings.
- [x] Update English and Korean command and MCP guides, the repository skill and the packaged MCP smoke test.

## Verification

- [x] Confirm the targeted regressions fail before production edits. Rerun each priority after implementation.
- [x] Run full type checking, regression suite, build and build contract, documentation contracts and the handoff benchmark.

- The initial test run reproduced eight failures. These covered selecting the wrong session, accepting unavailable sessions, missing CLI and MCP entry points, and losing local state on a remote cache miss.
- Three follow-up assertions reproduced an incomplete retry hint, duplicate JSON inputs and an unclassified MCP budget error. The final targeted run passed all 37 tests in five suites.
- The source protocol tests and the offline package smoke test covered a saved session ID through the stdio tool and checked that the repository bytes were preserved.
- The final `pnpm test --testTimeout=30000` run passed all 461 tests across 68 files. A previous run overlapped the retry regression and evaluated it with an earlier loaded module. The fresh run loaded the final sources.
- `pnpm exec tsc --noEmit`, `pnpm build`, `pnpm build:verify`, the English and Korean documentation checks, offline `pnpm pack:smoke` and `git diff --check` passed. The handoff benchmark recovered 2 of 2 cases with no snapshot, branch, goal, decision or indexing errors.
