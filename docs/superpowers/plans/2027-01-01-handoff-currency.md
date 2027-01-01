# T6 · Is the restored instruction still current?

Base: main 8c39636. Use disposable Git repositories with local embeddings. Freeze all five regressions before changing production code. Keep exact session selection, branch isolation, masking, read-only MCP, compact JSON byte limits and existing stores.

| Priority | Failure to reproduce | Implementation and acceptance |
| --- | --- | --- |
| T6.1 P0 | Save A1, then A2 at the same instant. Damage or delete A2 and switch to B. A1 becomes ready. | Retain goal identity in the existing wrap verification pass. Compare compatible completed checkpoints by timestamp and ordinal, including missing files. Keep fallback review across goal switches and retries. Exclude siblings and unfinished writes. Test restoration and avoid extra ledger scans. |
| T6.2 P0 | Save a stop instruction between an automatic small read and its pinned retry. | Preserve the requested ID. Report session freshness separately. On retry compare actions, constraints, active loops, decisions and linked evidence against the latest matching checkpoint. Review conflicts without exposing its content. Keep summary-only updates and other goals usable. Test repeated retries and the CLI budget above the MCP ceiling. |
| T6.3 P1 | A blocked loop and an offered action name the same operation. | Match exact case-sensitive text after whitespace normalization before budgeting. Hold the packet and mark matching indexes in the returned action list. Cover mixed, repeated, omitted and empty actions, unrelated approval work and closed loops. |
| T6.4 P1 | A complete required decision consumes budget twice as a document hit. | Use verified chunk identity and document version to exclude covered text only when the decision is delivered. Keep citations and the pre-budget fingerprint. Preserve other sections, versions, and sources. Recalculate used and retry budgets, exercise all views and byte limits. |
| T6.5 P2 | Compare independent expected results for interleaved CLI and stdio MCP requests. | Add an offline v6 sequence to v1–v5. Check IDs, holds, current instructions, evidence, sizes, branch isolation and file hashes. Never run returned text. |

After each fix run its focused cases. Independently audit the integrated changes and reproduce each finding before correction. Verify the full suite, combined benchmark, type check, build, runtime, package and bilingual documentation. No external task service, automatic command execution or store migration.

## Implementation and audit record

The first seven core tests and the 14-step receiver failed against the original implementation. An additional same-millisecond deletion test reproduced ordinal reuse. Session IDs now reserve completed ordinals even when files are gone.

Independent review reproduced three more failure modes. The follow-up checks also combined file loss with damaged or reordered event lines.

- A damaged, duplicate or missing event could hide a newer instruction. Keep matching goal and lineage information separate from the proof needed to read a session. An unattested session can trigger review only. A duplicate permanently invalidates its proof regardless of ordering.
- Replacing a session file with a directory could break a different, valid lookup. Exclude the unreadable candidate and preserve the typed error when that exact ID is requested.
- Nested decision sections could be charged twice. Track the sections included in the decision, preserve sibling citations and check coverage against the delivered text and source version.

Compact retry warnings keep the existing 1,800-byte and 1,848-byte cases usable. On a disposable repository spanning multiple event dates, each daily ledger was streamed once per automatic, pinned retry or direct read, both before and after deleting the newest matching file.

The built CLI and stdio MCP agreed on 14 paired checks with zero non-Git regular file changes during MCP reads. With a 108-unit decision, full output fell from 223 to 114 units and from 3,790 to 2,524 compact UTF-8 bytes. At 120 units the receiver obtained the complete rule without a retry. These sizes describe this fixture only.

The chronology uses the recorded UTC timestamp and ordinal. A direct historical lookup may be ready for inspection. The receiver should retain the complete retry input when resuming. If both the session and all identifying traces of its completion disappear, a local reader cannot establish that it ever existed.

## Verification

The full suite caught a compatibility regression in candidate error handling. Reading a directory in place of the current pointer must still report the I/O error. Only unreadable session candidates are skipped. Both cases passed together before the final run.

On macOS ARM64 with Node.js 22.22.3, the final Vitest run passed all 577 tests across 79 files using three fork workers and a 30-second default timeout. This includes all 80 tests from the 10-file offline handoff benchmark. Type checking, build and runtime contracts, the 18-file package contract, installed CLI and MCP checks and the upgrade smoke test from 1.1.2 passed. Bilingual checks covered 35 commands, 72 locale pairs, 120 exported pages and the search index.
