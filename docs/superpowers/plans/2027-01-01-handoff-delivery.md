# T5 · Deliver the decisions the receiver needs

Start from main 0f23618. Use temporary Git repositories, local embeddings and independent fixture expectations. Write and run the five regression groups before editing production code. Keep exact-session errors, compatibility with previous checkpoints, commit isolation, masking, byte limits and read-only MCP.

| Order | Reproduce first | Implementation and acceptance |
| --- | --- | --- |
| T5.1 P0 | Save a replacement instruction, break the current checkpoint, then retry the automatically selected older packet. Interrupt a wrap after replacing current.json. | Distinguish failure of a matching pointer from ordinary goal and branch selection. Carry a review reason through retries. Exact requests still fail closed on corrupt data. |
| T5.2 P0 | Crowd a linked approval rule and its dependency out of the top eight. Use long multi-chunk sections and a tight budget. | Resolve active explicit roots and dependencies from the receiver snapshot independently of ranking. Deliver complete decision text with verified source references, request more budget for omissions and review unavailable sources. Never restore a retired rule. |
| T5.3 P0 | Put a Korean prohibition and emoji after the compact view cutoff. | Preserve decision summaries in all views. Test UTF-8 limits, retries and review precedence. |
| T5.4 P1 | Measure 100 wraps at the same commit with 66 active ADRs. Check current and session sizes, unavailable source data, and identical replay. | Eliminate duplicate comparison data in the current projection. For large baselines reuse the immutable snapshot, pin the active set by digest and original evaluation time, and fail closed if reconstruction differs. Keep small inline baselines and old files readable. Compare total storage and read time. |
| T5.5 P2 | Run a multi-session receiver against both built-in interfaces and assert the expected session, full rule, source, instruction and outcome independently. | Add v5 to the v1–v4 gate. Include legitimate goal switches, branch exclusion, failures, retries, all views and file hashes. Never execute returned text. |

Perform a separate audit after implementation. Reproduce findings, fix them and run the relevant gates again. Check the full suite, TypeScript, build, package and bilingual documentation.

## Implementation and audit record

The seven initial core cases and the independent CLI/stdio receiver fixture failed on 0f23618 before production changes. The fixture had a truncated prohibition even though both interfaces agreed. Each failure was checked again after the corresponding change.

- A matching broken pointer sets `session.fallback`. Automatic retries preserve it in the evidence object, including CLI retries above the MCP limit. A fresh exact-ID request still reads the explicitly chosen checkpoint. A goal or branch switch alone does not set the fallback reason.
- The receiver checks the committed blob and masked decision policy, reconstructs the full decision with its subordinate headings and validates chunk references without consulting dirty worktree content. A required document outside the general top K still contributes a decision and source citation. Missing or conflicting sources require review. Budgeting may drop the whole decision and request another read. All views preserve the summary.
- Lists above 4,096 bytes of compact JSON use the existing source snapshot, the actual policy evaluation time and a digest of the active references. The threshold avoids coupling small sessions to the original manifest. The current projection omits comparison data. No extra files or indexes are created. A missing source manifest, malformed ADR or mismatched digest requires review. Same-commit expiry and replay are tested separately.
- The v5 fixture exercises eight requests per interface. Each side is checked against fixture actions, session IDs, status, required text and citation data. It also checks the file set before and after each MCP call.

### Independent review

The reviewer reproduced five additional failures. Nested exceptions were missing, an edited manifest could remove a dependency, damaged copied fields could hide a broken pointer, the text retry suggestion dropped the review reason and malformed manifests could interrupt recall. Each failed a new regression before repair. Rechecking uncovered a sixth case where a heading without prose lost its prohibition. Both nested and standalone headings were independently verified after switching to the masked Markdown range. A separate path-ID regression covers ADRs that omit a frontmatter ID.

Four sessions from 0f23618 (explicit ADR, linked artifact, working decision and large inline list) retained IDs and digests during independent replay. The built CLI and stdio MCP also agreed on all seven original probes, including the corruption and ranking examples. No non-Git regular file changed during the seven MCP calls.

### Local measurements

On macOS ARM64 with Node 22.22.3, use the delivery fixture with 64 competing documents and two linked decisions. Save 100 identical tasks with timestamps one second apart on the same commit. Count the 100 session files and one current projection, excluding the ledger, index, and other working files.

| Measurement | 0f23618 | T5 |
| --- | ---: | ---: |
| Sessions (bytes) | 1,076,800 | 62,000 |
| Current projection (bytes) | 10,745 | 396 |
| Combined (bytes) | 1,087,545 | 62,396 |
| Five sequential recalls (ms) | 1,098 | 1,200 |

The measured files shrank by 94.3%. The timing samples are single runs with differing background test load. The final code also verifies required ADRs through local Git. These samples do not establish a latency improvement.

### Final verification

- A parallel run started before the final Markdown fix reported one failure in the standalone heading case. The final fresh `pnpm test --testTimeout=30000` run passed all 565 tests in 77 files. `pnpm benchmark:handoff:verify` passed 68 tests in eight files, including 15 delivery regressions and the v5 receiver test.
- TypeScript, build, build contract, runtime guard and package contents (18 files) passed. The packed CLI and stdio MCP smoke tests passed and the locally installed candidate reopened the npm 1.1.2 store.
- The static site built successfully. Documentation checks passed for 35 commands, 72 translation pairs, links across 120 exported HTML files and the search index.
- No package version change or publication was performed.
