# Handoff v1

Run `pnpm benchmark:handoff:verify` from the repository root. This offline regression uses the local placeholder model in a disposable Git repository. It needs no credentials. The command prints one JSON report and exits with a failure if a gate fails.

[Two fixed scenarios](scenarios.json) simulate an English checkout task and a Korean authentication task. The evaluator saves both handoffs, creates a conflicting session on a sibling branch, returns to the original branch, updates one document, and captures a failure. It then resumes each task under 25 and 10,000 content units. Each case is checked against the fixture rather than against the other run.

| Field | Passing result |
| --- | --- |
| `snapshotDrift` | Zero changes to ordered historical hits including citations after subsequent indexing |
| `crossBranchLeaks` | Zero packets containing the sibling session marker |
| `goalLeaks` | Zero packets containing another goal's summary, constraint or action |
| `decisionErrors` | Zero packets with missing or extra decision summaries, including unreviewed failures |
| `incrementalMismatches` | Zero differences in document paths, types, hashes and sections after incremental and full ingest at the same commit |
| `correct / cases` | Both budgets exactly match the expected goal, progress, constraints, open loops and next actions in every case |
| `budgetedUnits / baselineUnits` | The smaller packets stay within 25 units each and use fewer total units while passing every accuracy gate |

Units are whitespace-delimited strings in selected content before view formatting. The benchmark measures the returned packet. It does not predict a particular model's token count or measure whether an agent successfully executes the next action. See [the evaluator](../../../test/handoff-evaluation.integration.test.ts) for the full procedure.
