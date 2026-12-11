'use strict';

// Table-layout golden samples.
//
// Every file under tests/golden/claude-transcript/synthetic-tables/ is an invented table sample of
// the shape the terminal paints: `{ name, claudeVersion, cols, form, branch, reason, partial,
// markdown, rows }`. `rows` are the SGR-stripped, right-trimmed rows the emitter produces for
// `markdown` at `cols`; `partial` is true when only the first `rows.length` emitted rows are
// asserted.
//
// This is the oracle: the rows CTM re-draws from a transcript must stay byte-stable, in BOTH
// forms (bordered box and stacked key-value cards). Layout drift from the ported algorithm fails
// here with the first differing row printed.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { emitMarkdownRows } = require('../lib/claude-markdown-ansi');
const { CLAUDE_STYLE } = require('../lib/claude-transcript-terminal-renderer');

const CAPTURE_DIR = path.join(__dirname, 'golden', 'claude-transcript', 'synthetic-tables');

// Mirrors lib/claude-transcript-terminal-renderer.js's own MARKDOWN_STYLE (not exported there).
// Only the open/off pairs matter to the emitted bytes; every comparison below strips SGR.
const MD_STYLE = Object.freeze({
  bold: CLAUDE_STYLE.bold, boldOff: [22],
  italic: [3], italicOff: [23],
  del: [9], delOff: [29],
  code: CLAUDE_STYLE.code, codeOff: [39],
  dim: CLAUDE_STYLE.dim,
});

const SGR_RE = /\x1b\[[0-9;?]*[ -\/]*[@-~]/g;

// Render one Markdown block and normalise it the same way the capture was normalised: SGR
// stripped, each row right-trimmed, leading/trailing blank rows dropped.
function emitRows(markdown, cols) {
  const rows = emitMarkdownRows(markdown, cols, { markdown: require('marked'), style: MD_STYLE });
  const out = rows.map((row) => String(row).replace(SGR_RE, '').replace(/\s+$/, ''));
  while (out.length && !out[0].trim()) out.shift();
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out;
}

const captures = fs.readdirSync(CAPTURE_DIR).filter((file) => file.endsWith('.json')).sort();

test('the synthetic-tables directory holds the sample captures', () => {
  assert.deepEqual(captures, ['inject-ways-196.json', 'tasks-steps-171.json']);
});

for (const file of captures) {
  const fixture = JSON.parse(fs.readFileSync(path.join(CAPTURE_DIR, file), 'utf8'));
  test(`${fixture.name} matches Claude ${fixture.claudeVersion}'s painted rows at cols ${fixture.cols}`, () => {
    const emitted = emitRows(fixture.markdown, fixture.cols);
    const got = emitted.slice(0, fixture.rows.length);
    for (let i = 0; i < fixture.rows.length; i += 1) {
      assert.equal(got[i], fixture.rows[i],
        `${fixture.name}: row ${i} differs from the capture\n  want ${JSON.stringify(fixture.rows[i])}\n  got  ${JSON.stringify(got[i])}`);
    }
    assert.deepEqual(got, fixture.rows, `${fixture.name}: emitted rows differ from the capture`);
    if (!fixture.partial) {
      assert.equal(emitted.length, fixture.rows.length,
        `${fixture.name}: emitted ${emitted.length} rows, the capture holds ${fixture.rows.length}`);
    }
  });
}
