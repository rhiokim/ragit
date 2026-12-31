# T2 · Interrupted writes and reliable handoffs

Use disposable Git repositories, offline embeddings and the existing store writer lock. Start each case with a failing regression. Keep the v1 baseline and previously released session readers. Never run a recovery write from a read-only caller.

## T2.1 · P0 · Recover interrupted wraps

- Stop a child writer after publishing the session, open loops, current state and final event. Check automatic and exact recall before retry. Reject stale or unknown owners until the lock has been inspected. Recover under the next explicit memory write, before checking for an existing session.
- Journal each publication in the ignored runtime directory before making it visible. Keep byte backups of replaced projections, identities of staged files, and a reference to the final ledger event. That event is the commit point. Roll back uncommitted writes in reverse order. Preserve changed files and fail on ambiguity. Do not expose unfinished sessions or let ingest index a pending batch.
- Require one wrap event, consistent IDs, no abandoned staging files, and an unchanged newer checkpoint after retrying an older completed wrap.

## T2.2 · P0 · Recover interrupted promotions

- Repeat at the first and last ADR, index replacement and final event. Recover before reserving paths. Recognize a committed interrupted request by its normalized request and source, without deduplicating ordinary requests by title.
- Expect exactly two ADRs, an aligned index and one event. Exercise conflicts, custom roots and preservation of independent edits. Keep manual review, Git commit and ingest separate.

## T2.3 · P1 · Isolate broken records

- Break current.json and unrelated session JSON independently. Test malformed shapes as well as syntax. Validate candidates individually, filter by goal and ancestry, and warn without returning raw contents. Preserve operational I/O errors and strict explicit-session errors. If none qualify, return empty working state.

## T2.4 · P1 · Pin a budget retry

- Limit the first automatic recall, wrap a later checkpoint and replay the suggested input through CLI and MCP. Supply a structured retry only for omitted content. Pin the selected session when present and retain the receiver's HEAD for evidence. Keep unpinned fresh requests unchanged.

## T2.5 · P2 · Exercise the next action

- Keep the bilingual v1 benchmark separate. Use a CLI sender, stdio MCP receiver and a deterministic next action on a fixture. Exercise an interrupted promotion, conflicting branch, corrupt file and intervening wrap. Verify the chosen evidence, outcome, zero branch leaks and byte-identical repository files across each MCP call.
- Review the resulting patch independently. Reproduce audit findings before fixing, rerun targeted tests, the benchmark, full Vitest suite, type check, build and documentation checks.

## Verification and independent review

- The first 15 cases produced 13 failures on the unchanged main tree. The existing I/O error case and a wrap interrupted just after a complete event already passed.
- The recovery suite now includes 15 audit regressions. These cover truncated and externally edited ledgers, CRLF, damaged journal metadata, interrupted staging, reader and writer races, nested malformed fields, missing backing sessions, equivalent promotion requests, receipt consumption, and index drift.
- A completed event is recognized only by its complete record. A recovery write that cannot establish ownership stops with `MEMORY_RECOVERY_REQUIRED`. The reader checks pending session identity around disk reads. The final check and filesystem rename or unlink are separate operations, so an uncooperative external writer can still race them. This design covers process interruption and does not guarantee durability across power loss.
- The interrupted promotion receipt survives intervening wraps. Preview checks it without mutation. A successful retry consumes it after verifying the event, document hashes and corresponding index entries. Later normal promotions still follow existing name reservation rules.
- The independent reviewer reran the 15 audit cases and confirmed closure. Recheck with `pnpm test test/memory-recovery.integration.test.ts` and `pnpm benchmark:handoff:verify`.
- In temporary repositories, wraps produced by the tagged v2.0.0 and v2.0.1 sources were readable through both automatic and explicit selection by the built CLI. The session file bytes did not change. This check reused local dependencies.

## Final local checks

- `pnpm test --testTimeout=30000` passed 499 tests in 71 files. TypeScript, runtime guard, build, build contract, pack contract, command documentation and locale alignment checks passed.
- The v1 benchmark passed both cases with 47 budgeted units and 305 baseline units. The v2 fixture completed its action with zero wrong sessions, branch leaks or MCP file changes.
- The compiled CLI and MCP server also passed a Korean handoff, a pinned retry, automatic fallback and explicit rejection of a malformed session. All four MCP calls preserved regular repository files outside Git metadata.
