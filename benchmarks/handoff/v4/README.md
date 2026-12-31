# Handoff v4

Run `pnpm benchmark:handoff:verify` for v1 through v4. [The receiver](../../../test/handoff-outcomes.integration.test.ts) compares the CLI and a separate read-only stdio MCP process against an allowlist containing only the fixture's retry action. It never runs returned text.

| Expected outcome | Cases |
| --- | --- |
| Proceed | Valid automatic session, expanded packet, unrelated ADR change, confirmed review |
| Retry | Essential constraint omitted at four units |
| Review | Edited or missing local evidence |
| Reject | Sibling branch, changed completion event, invalid checkpoint |

The test checks the expected reasons and exact evidence versions independently of CLI/MCP agreement. Wrong actions, unnecessary holds, stale versions, foreign branch text and MCP file changes must each be zero. The file comparison covers regular files outside Git metadata.

[The readiness regressions](../../../test/handoff-readiness.integration.test.ts) add working decision expiration, supersession, indirect dependencies, bounded change details, partial ledger records and interrupted writes. These controlled cases measure receiver behavior in the fixture only.
