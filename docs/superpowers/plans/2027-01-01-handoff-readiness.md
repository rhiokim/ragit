# T4 · Decide when to resume a handoff

Start at main 1b1c774. Use disposable Git repositories and local embeddings, with no external task service. Reproduce all five failures before editing production code. Preserve the T3 file digest, legacy reads, explicit session isolation, byte budgets and read-only MCP.

## T4.1 · P0 · Distinguish retry from review

- Reproduce the four-unit packet retaining an action while losing a constraint. Exercise omitted open loops, decision expiry at a fixed HEAD and missing manifests.
- In memory and recall-budget, compare active working IDs at wrap and recall, and compute a structured handoff status after each selection pass. Preserve actions for inspection. Missing essential content permits a retry. Policy changes and unavailable evidence require review even with unlimited content. CLI and MCP must agree across views.

## T4.2 · P0 · Check linked evidence before retrieval

- Edit the title and text, delete a linked file, review it, replace it, invalidate its lineage, and repeat the read without a retry baseline.
- Save ID, masked content digest, status and source version for explicit links inside the immutable checkpoint. Compare the same records used for retrieval before scoring or embedding. Distinguish normal transitions from changed, missing, replaced, incompatible and unverified links. Never emit edited text with the old citation. Keep legacy links explicitly unverified. No transcript copies or additional writes on recall.

## T4.3 · P1 · Separate linked ADRs from global churn

- Add 64 unrelated ADRs, then change a transitive dependency or retire a linked decision. Check a four KiB cap and a near-empty content budget.
- Accept optional decisionIds on wrap. Resolve their dependency and replacement relationships from the indexed source and receiver policies. Keep full repository review for unscoped or ambiguous work. Prioritize related IDs in bounded details and include totals and omitted counts. Never use retrieval rank as the scope.

## T4.4 · P1 · Bound ledger memory

- Measure a large synthetic ledger before and after. Test chunk splits, incomplete final records, duplicates across days, same-size edits and deletion.
- Stream complete lines from each local ledger, retaining only verification data. Avoid metadata caches that cannot reliably detect same-size edits. Record memory and timing, retain crash recovery and MCP read-only behavior.

## T4.5 · P2 · Test the receiver

- A separate stdio MCP client and CLI compare allowlisted fixture actions and reasons for proceed, retry, review and rejection. Include branch isolation and file hashes. Measure wrong actions, unnecessary holds, stale versions, cross-branch leaks and writes independently. Never execute returned commands.
- Keep v1 through v3, add v4 to the common benchmark, update agent and bilingual documentation. Independently audit, reproduce findings and rerun focused tests, full tests, types, build, runtime, pack and docs checks.

## Implementation and audit record

The first twelve core cases and the receiver fixture failed before production edits. Separate regression cases cover the independent findings.

- T4.1 now exposes `handoff.status` and `handoff.reasons` on every view. The statuses are `none`, `ready`, `retry` and `review`. A rejected exact request remains a structured error. Review takes precedence over retry. Working decisions are compared with active IDs at wrap. Budget omissions are evaluated on every byte-selection pass.
- T4.2 verifies explicit local references against the masked baseline and the current committed review history before embedding or scoring. The audit found that a changed review version, removal of replacement edges, an observation claiming a session ID, or restoration of an earlier record could revive stale evidence. Validation now checks the originating references and latest review state, preserves known replacements and ignores self-asserted links. Invalid files are withheld without echoing their contents. Independent replay confirmed that a file restored after replacement, retraction or archival cannot authorize the action.
- T4.3 follows explicit `decisionIds` through both policies, including inactive receiver roots. Reference resolution and comparison precede ranking. The audit found unnecessary retries for omitted unrelated decisions and an absent replacement in the bounded list. Linked decisions now get priority and only required omissions block the action. Global totals remain available with up to eight IDs within 512 bytes. In a local four KiB test with 64 unrelated changes, the packet took 2,132 bytes, with 0 relevant and 56 omitted IDs. An eight-unit budget still required a retry for the applicable decision.
- T4.4 uses the same streaming scan for completed events, append preparation and interrupted-write checks. The latter was a separate whole-file read found in audit. Original byte hashes, CRLF handling and prior-state comparisons remain in effect. The scan reads every day to catch cross-day duplicates. Memory still depends on the longest individual record and the number of verification entries.
- T4.5 exercises four successful resumes, one budget retry, two review cases and three rejected reads across both surfaces. The fixture checks expected reasons, exact versions, an allowlisted action ID, branch isolation and file hashes.

### Local ledger measurement

On macOS ARM64, Node 22.22.3, each fresh process read the same 34,209,792-byte UTF-8 JSONL fixture three times using `readWrapEvents`. The file comprised 65,536 unrelated events with a 490-character text field. Process high-water RSS from `process.resourceUsage().maxRSS` was 319,664 KiB before streaming and 118,896 KiB afterwards. Elapsed wall times were 53 and 44 ms. This single comparison validates the memory direction on that input. It sets no latency guarantee and makes no claim of reduced I/O.

### Compatibility

Automatic and exact reads with the built CLI preserved session bytes for v2.0.0, v2.0.1 and 1b1c774 source fixtures using workspace dependencies. Built CLI and stdio MCP checks agreed on ready, omitted constraints, modified links and missing links. The Korean replay, invalid-session and fallback smoke check preserved non-Git files across all four MCP calls.

### Verification gates

- The isolated full suite passed 549 tests across 75 files. The combined v1–v4 handoff benchmark passed 52 tests across six files, including 22 readiness regressions. Wrong actions, unnecessary holds, stale versions, foreign branch leaks and MCP file changes were all zero in v4.
- Type checking, build, runtime, build contract and package content checks passed. The local tarball installed cleanly and passed CLI and stdio MCP smoke tests. The upgrade smoke test reopened a store written by the npm 1.1.2 baseline. The package version was left at 2.0.1 and nothing was published.
- The static site built successfully. English and Korean docs passed 35 command checks, 72 translation pairs, internal link checks for 120 HTML pages and search index verification.
- During development a global filesystem mock interfered with an existing recovery test in the shared process. The replacement instruments individual reads for the duration of the test only. The combined test now covers the rollback race, commit recovery and ledger read behavior.
- A serial run started before the final review-state fix failed the four new file-restoration cases. A fresh `pnpm test --testTimeout=30000` run after the fix passed all 549 tests across 75 files, matching the isolated run. Final whitespace checks passed.
