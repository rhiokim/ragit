# Handoff v5

Run `pnpm benchmark:handoff:verify` for the offline v1–v5 suite. [The receiver](../../../test/handoff-receiver.integration.test.ts) calls the CLI and a separate read-only stdio MCP server in the same disposable Git repository. It checks both responses against fixture expectations before comparing retry inputs. No returned text is executed.

| Receiver scenario | Expected outcome |
| --- | --- |
| Another goal and a sibling branch, three views | Select the original session and preserve the approval requirement and Korean prohibition |
| Small budget, then retry | Request a larger packet, then deliver the complete decisions from the same session |
| New instruction | Select the replacement and stop |
| Corrupt replacement, then retry | Hold the prior instruction for review on both reads |

A wrong session, action, source commit, required text, status, foreign action, or changed non-Git regular file during an MCP call fails the test. [Core tests](../../../test/handoff-delivery.integration.test.ts) exercise incomplete writes, broken evidence, storage and projection boundaries.
