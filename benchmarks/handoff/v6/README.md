# Handoff v6

Run `pnpm benchmark:handoff:verify` offline to run v1–v6. The [receiver](../../../test/handoff-sequence.integration.test.ts) uses one disposable Git repository, a separate stdio MCP server and a fresh CLI process per read. It checks both responses against fixture expectations before comparing retry inputs. It never executes returned actions.

| Reads per interface | Intervening change | Expected result |
| --- | --- | --- |
| 1–4 | Save a stop instruction after a small read | The pinned retry requires review. Automatic recall selects stop. Looking up the earlier ID marks it historical. |
| 5–9 | Corrupt the stop record, switch goals, retry, delete and restore the record | Keep the fallback on hold until restoration. |
| 10 | Save another instruction on a sibling branch | Keep the compatible stop instruction. |
| 11–13 | Block a retry, request approval and close the loop | Hold the blocked action, allow the approval request and release the hold after closure. |
| 14 | Set a 120-unit budget | Deliver the complete decision once with no retry. |

Each read checks session identity, freshness, integrity, actions, budget use and compact JSON bytes. Ready packets must carry the expected decision, hash and source commit. A foreign action or a change to the paths or hashes of non-Git regular files during any MCP read fails the test. [Core regressions](../../../test/handoff-currency.integration.test.ts) cover damaged proofs, per-millisecond ordering, action positions, nested sections, multiple chunks and the CLI retry above the MCP limit.
