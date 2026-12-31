# Handoff v2

Run `pnpm benchmark:handoff:verify` to execute the [v1 packet evaluation](../v1/README.md) and the [v2 task fixture](../../../test/handoff-resume.integration.test.ts). They produce separate reports in disposable repositories and use local embeddings.

The CLI retries a promotion interrupted after the first decision file. The fixture reviews the expected paths, commits both ADRs and indexes the commit. It saves a checkout task, creates a conflicting branch session, returns to the original branch and damages the current projection. A separate stdio MCP process requests a small packet. After the CLI saves a later checkpoint, MCP uses the returned retry input to recover the original action and identify the reviewed ADR at the receiving HEAD.

The fixture runs one predefined action. It opens the expected ADR only after the action and decision ID match the allowlist, then verifies the decision text. It never executes model-supplied commands. Both the CLI and MCP must select the original session. Each MCP call compares regular file paths and byte hashes outside `.git` before and after.

A passing report requires `completed === cases === 1`, `wrongSessions === 0`, `crossBranchLeaks === 0` and `mcpFileChanges === 0`. These checks measure one deterministic workflow. They do not estimate general agent performance, model tokens or power-loss safety.
