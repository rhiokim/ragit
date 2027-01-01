# Handoff v7

Run `pnpm benchmark:handoff:verify` offline. The [receiver](../../../test/handoff-resume-sequence.integration.test.ts) uses fixed UTC times, a disposable Git store, a fresh CLI process and a separate read-only stdio MCP server. It checks each response independently before comparing budgets. It never executes returned actions.

| Reads per interface | Expected result |
| --- | --- |
| 1–4 | Select stop on a normal replacement, keep direct inspection compatible and hold the pinned retry. |
| 5–8 | Keep the stop saved one second across midnight under review. Hold the earlier retry, including after a goal switch. |
| 9–12 | Carry resume intent through a small budget. Ignore exact action duplicates and summary-only edits. |
| 13–14 | Cite the complete required rule with and without direct prose under its parent heading. |
| 15–16 | Exclude the sibling branch, preserve an idempotent replay and check a historical ID on the first resume read. |

A wrong action, session, freshness, status, citation, byte count, foreign action, or changed non-Git regular file during a paired MCP call fails the scenario. Additional probes cover CLI flags, mixed inputs and invalid MCP intent. [Core tests](../../../test/handoff-resume-order.integration.test.ts) cover old writers, interruption, damaged ledger lines, ordered lists, nested evidence, fenced examples and both retry budgets.
