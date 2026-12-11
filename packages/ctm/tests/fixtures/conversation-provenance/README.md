# conversation-provenance fixtures

Synthetic fixtures (three Claude Code session JSONLs, two Codex rollout
JSONLs), used by `tests/conversation-provenance.test.js` to
pin `packages/shared/conversation-provenance.js`'s classifier output.

Derivation: a small generator script (not committed) emits each row with the
`origin`/`promptSource`/`isMeta`/`isSidechain`/`isCompactSummary` flags the
classifier reads plus invented prompt text of the same shape, and rewrites
paths under `/Users/example`, emails to `user@example.com`, and session ids to
`claude-fixture-a/b/c` and `codex-fixture-parent/child`.

`expected.json` holds the per-file, per-provenance counts produced by running
`classifyUserProvenance` over these fixture files once; it is the golden file
`conversation-provenance.test.js` compares against.
