# `tests/golden/clean-copy` — fixtures for terminal clean copy

Consumed by
[`tests/terminal-clean-copy.test.js`](../../terminal-clean-copy.test.js) (the clean-copy and the
meta-test).

Each fixture is `{ cols, rows: [string], source: string, note }`:

| field | meaning |
|---|---|
| `cols` | the terminal width the rows were painted at (for the renderer fixtures: the `cols` passed to the renderer) |
| `rows` | the painted screen rows, **ANSI stripped**, verbatim — this is what a selection over them looks like one-row-per-line |
| `source` | the reply's own text in the conversation store: raw Markdown for the renderer fixtures, plain text for the blockquote sample |
| `note` | how the fixture was produced (`ctm-renderer`, `synthetic-sample-blockquote`) |
| `file` | the fixture's own name (added by the test loader, not stored in the file) |

## How each fixture was produced

### `synthetic-sample-cn.json` — hand-written blockquote sample

Synthetic Chinese text in the shape Claude Code paints a blockquoted reply: four rows, each with
the `  ▎ ` gutter (a gutter-only second row), a mid-sentence hard wrap at the widest row, and a
short tail row. `source` is the intended clean text. `cols: 186` equals the widest row, so that row
is the wrap edge.

### `synthetic-command.ansi` — hand-written ANSI screen

A synthetic 202-column screen with SGR colour runs and padding: status lines, a prose paragraph,
a long shell one-liner hard-wrapped into three rows (196 / 197 / 16 cells), and a box-drawn table.
The one-liner's three rows rejoin to one line for cols in [197, 202].

### `*-{100,140}.json` — renderer-generated (8 files)

Produced by rendering a source through CTM's **own** Claude-TUI re-draw,
`lib/claude-transcript-terminal-renderer.js` → `renderClaudeHistoryMessages([{ role, text: source }], { cols })`,
splitting `ansi` on `\r\n` and stripping SGR/CSI (`/\x1b\[[0-9;?]*[ -/]*[@-~]/g`). The four sources
are: a long English paragraph, a long Chinese paragraph, a Chinese blockquote reply (with a blank
quoted line), and a Chinese ordered list with wrapped items — the four source names, at both
widths.

This is the fallback: the screen-recording path
(`bin/claude-live-fidelity-capture.js`) drives a **running `/ctm-dev` instance** and refuses to run
without `--ctm-url` (it never starts or stops the instance itself), so it is operator-run and
outside this sub-task's scope. It was therefore **not run**; no live screenshot rows are recorded
here. The sandbox *does* have Claude auth (`node tools/sandbox-cli.js run --require-claude-auth -- claude --version`
→ `2.1.327 (Claude Code)`), so this is a scope/dependency limit, not a login limit — re-run the
capture on a dev instance to replace these with live rows.

Every fixture here is synthetic: no private data, no real paths, no credentials.

## Measured wrap edge per fixture

Wrap edge = the largest 0-based `lastCol` over the fixture's rows, i.e. the painted width minus one
(the `edge`). It is what proves a row pair really wrapped rather than ended a line.

| fixture | `cols` | rows | widest row (cells) | wrap edge | wrapped? |
|---|---|---|---|---|---|
| `en-paragraph-100.json` | 100 | 4 | 98 | 97 | yes |
| `en-paragraph-140.json` | 140 | 3 | 137 | 136 | yes |
| `cn-paragraph-100.json` | 100 | 4 | 100 | 99 | yes |
| `cn-paragraph-140.json` | 140 | 3 | 140 | 139 | yes |
| `cn-blockquote-100.json` | 100 | 6 | 102 | 101 | yes |
| `cn-blockquote-140.json` | 140 | 4 | 120 | 119 | yes |
| `cn-list-100.json` | 100 | 4 | 65 | 64 | yes |
| `cn-list-140.json` | 140 | 4 | 65 | 64 | yes |
| `synthetic-sample-cn.json` | 186 | 4 | 186 | 185 | yes |

Notes on the numbers:

* The renderer fixtures' `cols` is NOT the wrap edge. `renderClaudeHistoryMessages` prepends the
  assistant bullet (`⏺ `, 2 cells) to the message's first row only and wraps the rest at its own
  budget, so the painted width differs from `cols` while the wrap edge is genuinely the widest row
  minus one — e.g. `cn-blockquote-100` rows measure 102 / 14 / 1 / 100 / 24 / 0 cells (widths as
  `rowsFromStrings` counts them), `en-paragraph-100` 96 / 98 / 57 / 0. `edge` is the max `lastCol` over the whole block
  (not `cols`), which is why this is safe.
* `cn-list-*` is the "ordered list with wrapped items" fixture. CTM's renderer draws an item whose
  content is one unbreakable CJK run as a **marker row** (`⏺ 1.`) followed by the content at the
  hanging indent (5), so the widest row is only 65 cells at both widths. That is why the wrap test
  in `clean-copy.js` keeps a second, hanging-indent proof of a wrap next to the greedy-fit one.
* `synthetic-sample-cn.json`: rows are 135 / 3 / 186 / 34 cells wide. Row 3 (186) is the wrap
  edge; row 1 (135) is simply where paragraph 1 ends.

## Where the blockquote bar sits

**Answer:** Claude Code draws the blockquote bar `▎` (U+258E) at **column 2**, one space after it,
text from **column 4**; the blockquote sample (`synthetic-sample-cn.json`) has that shape,
`␠␠▎␠明天…`, with a gutter-only line `␠␠▎`.

CTM's own re-draw differs: `lib/claude-markdown-ansi.js` paints `│ ` (U+2502) at **column 0** on
every continuation row, and at **column 2** on the message's first row (after the `⏺ ` bullet,
which is what pushes it right). Measured bar columns: `2/0` for the blockquote fixtures, `2` for
the blockquote sample.

The dedent is written to survive both: it removes the block's common left indent first, then strips a
gutter (`▎ `, `│ `, `| `, `⎿ `, `└ `) shared by every row of a run, then repeats — so the bar may
sit at any column and the markdown nesting indent behind it is removed on the following pass.

## Refreshing these fixtures

When the Claude/Codex TUI changes its glyphs or wrap, re-render with the same four sources at the
same two widths (the script is re-runnable), or replace the renderer fixtures with
live captures from `bin/claude-live-fidelity-capture.js` on a `/ctm-dev` instance (never on
3456/3457), marking the `note` as `live-claude-<version>`. Never edit a fixture by hand to make a
test pass; a changed glyph is a design revision.
