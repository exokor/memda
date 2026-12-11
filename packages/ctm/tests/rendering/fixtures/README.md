# Provider-Shaped Rendering Fixtures

These `.bin` files are raw PTY-byte streams shaped like the Claude Code and Codex TUIs —
synchronized-update CSI, 24-bit truecolor, cursor-forward overwrite, DSR/DA queries. They
drive the `synthetic-*` scenario specs in `tests/rendering/scenarios/`. The mocks under
`helpers/mock-programs/` are hand-rolled approximations and miss whole classes of escape
sequences; these byte streams keep them.

Every fixture here is **synthetic**: it is emitted from a small script, never captured from a
real session. Nothing in this directory is a recording, and no fixture carries session text,
paths, user names or provider transcripts. Each directory ships the generator that produced it.

Replay a fixture via the `replay-fixture.js` mock:

```js
const sessionId = await createSession(page, 'node', [
  path.join('helpers', 'mock-programs', 'replay-fixture.js'),
  path.join('synthetic-cc', 'startup.ansi'),  // resolved relative to fixtures/
]);
```

## Inventory

### `synthetic-cc/`

| File | Bytes | Description |
|------|-------|-------------|
| `truecolor-output.bin` | 5 009 | A CC startup — the truecolor logo banner. Best for testing 24-bit color rendering. |
| `startup.bin` | 5 009 | Banner + welcome panel. Tests bracketed-paste / focus markers, OSC 0 title, sync updates. |
| `tool-turn.bin` | 89 572 | Mid-conversation Bash tool turn — Ink sticky block, fold indicators (`⎿`), cursor-forward layout. |
| `make-fixtures.js` | | Generator: `node fixtures/synthetic-cc/make-fixtures.js <outdir>` rewrites the three `.ansi` files from scratch. |

### `synthetic-codex/`

| File | Bytes | Description |
|------|-------|-------------|
| `dsr-query.bin` | 40 | The startup query exchange a ratatui TUI writes — `\x1b[?2004h`, `\x1b[>7u`, `\x1b[?1004h`, `\x1b[6n`, `\x1b[?u`, `\x1b[c`, `\x1b]10;?\x1b\\` — for the response-handling test. |
| `make-fixtures.js` | | Generator: `node fixtures/synthetic-codex/make-fixtures.js <outdir>` rewrites `dsr-query.bin` from scratch. |

## Regenerating

Each `synthetic-*/` directory owns its generator; run it after the provider's escape sequences
change:

```bash
node tests/rendering/fixtures/synthetic-cc/make-fixtures.js tests/rendering/fixtures/synthetic-cc
node tests/rendering/fixtures/synthetic-codex/make-fixtures.js tests/rendering/fixtures/synthetic-codex
```

The generators are deterministic: a rerun with no source change reproduces the committed bytes.

## Constraints

- Each committed fixture is **≤ 100 KB**. Anything larger lives out-of-tree under
  `~/.memda/rendering-fixtures/` and is referenced by an absolute path in a local-only spec
  (gitignored).
- A fixture must be reproducible from its generator. If a scenario needs a byte shape the
  generator cannot emit, extend the generator — do not commit a capture.
- Don't replace the hand-rolled mocks until a provider-shaped scenario covering the same
  invariants has been green for a release cycle.
