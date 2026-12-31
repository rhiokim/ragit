# Handoff v3

Run `pnpm benchmark:handoff:verify` to run v1, v2 and the two v3 test files. The fixtures use temporary Git repositories, local embeddings and a separate stdio MCP receiver.

## Commit-bound handoff

[The receiver test](../../../test/handoff-commit.integration.test.ts) saves an action through the CLI, creates unrelated work on a sibling branch and edits the ADR in the checkout. It resolves the cited document using Git and checks its SHA-256 against the returned source. The decision's stable ID differs from its path. Every MCP read compares file hashes before and after the request outside Git's own metadata.

The fixture accepts one action while evidence matches. It holds the action once with no receiver snapshot and once after indexing a changed decision. Both CLI and MCP must reject independent edits to the summary, action, constraints and artifact references. A wrong action, mismatched version, cross-branch leak or changed file fails the run. The decision to hold an action belongs to this test receiver. Recall provides review signals and leaves execution to callers.

## Additional regressions

[The integrity tests](../../../test/handoff-integrity.integration.test.ts) cover conflicting events, replay of missing checkpoints, actual legacy bytes, observation changes, decision retirement, CRLF metadata, joint content and byte limits, and the 32,000-unit MCP boundary. The CLI selector tests also cover malformed or duplicate byte options.
