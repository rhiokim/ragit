# T3 · Verifiable handoffs and evidence

Start at main 91f3044. Use disposable Git repositories, local embeddings and the existing CLI and stdio MCP tools. Reproduce all five cases before implementing them. Keep read-only calls side-effect free and never serialize unsanitized session content for verification.

## T3.1 · P0 · Verify saved checkpoints

- Change a valid session's summary, action, constraints or references while retaining its ID and schema. Cover missing and conflicting ledger evidence, masked text and older records.
- Version new IDs. Return the digest of the exact masked file and record it in the final wrap event. Check matching evidence on every read and repeat wrap. Auto selection skips invalid candidates with a generic warning. Explicit selection returns MEMORY_SESSION_INVALID and never falls back. Mark older sessions as unverified.
- Keep T2 journal and stale lock semantics. Local consistency checks cannot authenticate an editor with control of both records.

## T3.2 · P1 · Keep the evidence selection intelligible

- Attach failure A to a checkpoint, capture B separately and compare automatic, pinned and replayed citation IDs and versions. Test a review change and a receiver HEAD change.
- Prefer a linked checkpoint's evidence on auto recall. Distinguish goal observations from session evidence. Retry with a compact reference to scope, HEAD and candidate versions. Notify the receiver when the evidence has changed. A retry must never broaden an explicit session's access.

## T3.3 · P1 · Compare the decision baseline

- At wrap capture active ADR identities and document hashes from the exact source manifest. Compare with the receiver manifest and policy before budget selection. Preserve decision ID, path, citation and snapshot separately. Cover unrelated commits, changed bodies, retirement and unavailable snapshots.
- Retain a structured review signal and warnings even when the new decision text is omitted. Never infer a semantic conflict from prose.

## T3.4 · P1 · Bound the serialized packet

- Keep the existing whitespace budget. Add an optional UTF-8 cap on compact JSON data, including metadata. Count whole items and report actual bytes. Reject invalid, repeated and mixed inputs. Cover Korean, code, escaping and MCP limits at 31999, 32000 and 32001 units.
- Provide a CLI alternative when the full retry exceeds the MCP ceiling. Never advertise a same-tool retry above its limit.

## T3.5 · P2 · Exercise commit-bound evidence

- Keep v1 and v2. Add a separate CLI-to-MCP fixture with a stable ID unrelated to its path, a dirty checkout and a changed commit. Resolve the cited blob from Git, verify its version, and withhold the fixture action when review is needed.
- Run independent review, add reproductions for findings and rerun targeted, full, type, build, package, runtime and bilingual documentation checks.

## Implementation and verification record

- Before the implementation, the initial fixtures had 12 failures and two passing controls. They showed that valid JSON edits were accepted, linked observations diverged, decision sources were missing, and size and retry limits were unenforced.
- Independent review reproduced stale replay after deletion, conflicting ledger provenance, parse errors exposing content and a legacy digest computed from reserialized JSON. Wrap now reserves completed IDs, checks the original bytes and refuses inconsistent retries. A legacy checkpoint can still be read without proof.
- The audit also found stale observation versions and CRLF decision metadata. Retry comparison includes the masked hit content and active decisions. Parsing preserves the original document bytes. An additional clock-controlled regression covers expiry of a working decision at the same HEAD.
- Boundary tests cover a one-byte overflow, varying omission metadata and a large document blocking a smaller eligible citation. The final independent check confirmed that 1,848, 1,849 and 1,863 byte caps all retained the action. Four content units and 2,900 bytes retained the small document.
- The v3 receiver rejected four session edits on both surfaces, checked the committed ADR on a dirty branch and deferred action for changed and unavailable evidence. The `benchmark:handoff:verify` command passed 29 tests including v1 and v2.
- The built CLI read sessions written using the v2.0.0 and v2.0.1 tag sources through automatic and explicit lookup, without changing session bytes. The built stdio MCP receiver preserved file contents across a Korean retry, fallback and invalid-session checks. These are local compatibility tests using the workspace dependencies.

## Scope and trade-offs

Every verified lookup reads local wrap events across days once per operation so a duplicate in another ledger cannot pass. Cost scales with local ledger size. The baseline covers all active indexed ADRs and can flag changes outside the immediate task. Missing source or receiver snapshots require review. Byte limits cover compact JSON data, including metadata, with a conservative check across all views. Retry inputs leave the byte cap unset.

## Final checks

- Both the serial `pnpm test --testTimeout=30000` run and an isolated, two-worker Vitest run passed all 526 tests in 73 files.
- TypeScript, build, runtime, build contract, package contents (18 files) and whitespace checks passed.
- The documentation build, command coverage (35), translation pairing (72), rendered internal links (120 HTML files) and search index checks passed.
