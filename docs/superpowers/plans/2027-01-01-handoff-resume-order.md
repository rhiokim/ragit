# T7 · Resume the intended instruction

Base 74b3178. First pin the four failures and the v7 receiver on disposable Git stores with fixed timestamps. Run each red test against main, then implement in priority order.

| Task | Reproduction | Change and acceptance |
| --- | --- | --- |
| T7.1 P0 | Save retry, take a tiny read, then save stop dated a second earlier. Switch goals and try both reads again. | Store a monotonic local completion order in the existing event metadata under the write lock. A sequence works across dates and independent goals without resolving predecessor chains through missing files. Filter by goal and commit compatibility before selecting. Keep historical IDs pinned, hold unresolved order conflicts and reject ambiguous proofs. Preserve old sessions, exact replays, recovery and single-pass streaming. |
| T7.2 P1 | Give a receiver a superseded ID without retry evidence. | Add optional `intent: "resume"` to CLI, JSON and MCP. Compare instructions on the first read. Keep direct inspection and old evidence retries compatible. Reject mixed, duplicate and empty input. Forward intent through token and byte retries including the CLI above the MCP ceiling. |
| T7.3 P1 | Index a required Decision with prose only under Guard. | Cite the first verified chunk inside the actual decision range. Preserve nested restrictions in every view, exclude code examples and siblings, hold an empty or damaged decision. |
| T7.4 P1 | Repeat an identical action or constraint. | Apply the same stable, exact deduplication before comparison and delivery. Keep order, case, internal whitespace, blocked states and omitted changes significant. |
| T7.5 P2 | Replay the above transitions across a CLI process and a read-only MCP server. | Compare each response against explicit expectations before checking parity. Include midnight, sibling branches, replay and small budgets. Fail on foreign content, wrong decisions or any change in non-Git regular files on MCP reads. Retain v1–v6. |

Audit after integration, reproduce findings before correction and recheck. Verify type checking, full tests, the offline benchmark, build, runtime, package install and upgrade, English and Korean docs. No external task service, automatic actions, repository migration or reindexing.

## Implementation and review

The initial eight core cases and the CLI/MCP sequence all failed on 74b3178. A wrap now writes its local completion order inside the existing verified event. No session payload, ID, index, or snapshot format changes. The receiver still filters by goal and Git lineage. It uses recorded time and ordinal for old events. If the clock disagrees with the completed order, automatic reads, retries and explicit resumes require review. A later confirmed wrap with a corrected time resolves that conflict. A direct ID read without intent or evidence remains available for inspection.

Independent audit and follow-up checks added seven regression cases across legacy writers, malformed projections, code examples and duplicate inputs.

- Pre-sequence writers could replace the current pointer with a backdated instruction. A subsequent wrap now preserves that prior ID as a hold hint. Only the ID is needed, even if the copied summary is malformed. Duplicating or damaging the switching event cannot turn the hint into approval.
- A code example longer than one chunk could capture the citation. Source offsets now select a chunk containing actual prose. Supplementary decisions also respect verified decision boundaries and retain the enclosing Markdown when an example shares a chunk with real instructions.
- CLI recall checks the raw JSON for repeated keys after syntax validation, including escaped spellings. MCP receives parsed objects from its transport and validates those fields.

Rechecking the old chunker against the new one produced identical chunk data for 147 combinations, with 2,163 offsets checked. The final independent review passed the reported legacy, input and citation cases. An isolated store built with the actual 74b3178 sources reopened with the same session ID, digest, bytes and snapshot manifest. The new reader held the backdated instruction across a goal switch and accepted an explicitly confirmed successor.

If older writers already removed all evidence of an ordering conflict, timestamps alone cannot recover that information. Damaged completion records can continue to require review until the original records are restored. Reads never repair them.

## Final verification

On macOS ARM64 and Node.js 22.22.3, a fresh Vitest run passed 593 tests in 81 files with three fork workers and a 30-second default timeout. The offline v1–v7 benchmark independently passed all 96 tests in 12 files. The v7 receiver exercised 16 paired reads plus CLI and MCP input checks. TypeScript, package build, runtime and build contracts, the 18-file package check, installed CLI/MCP and registry upgrade smoke tests (1.1.2 to 2.0.1) passed. Documentation validation covered 35 commands, 72 English/Korean page pairs, 120 exported HTML files and both search indexes.
