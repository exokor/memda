'use strict';
// The tool runs as a CHILD process, so the static require graph cannot see it: declare it, or a
// changed tool would keep serving a stale cached PASS.
// @test-inputs: ../bin/claude-table-parity.js

// The census
// tool must be exercised as the real binary -- a synthetic painted-row store plus a synthetic
// transcript per form, run through `--painted`/`--projects`/`--json` under `process.execPath`.
//
// The painted rows are not written by hand: they are what the SHIPPED renderer
// (lib/claude-markdown-ansi emitMarkdownRows -> lib/claude-table-layout) emits for the fixture
// markdown at the fixture width, so the store is exactly what the live screen would have painted.
// One store holds a small fitting table (bordered at cols 80), the other a six-column table that
// the layout sends to the stacked cards at cols 40, and the tool has to report one of each, agree
// with both predictions and reproduce both drawings byte-for-byte.

const { test, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const marked = require('marked');
const { emitMarkdownRows } = require('../lib/claude-markdown-ansi');

const BIN = path.join(__dirname, '..', 'bin', 'claude-table-parity.js');

// The renderer's own style object (lib/claude-transcript-terminal-renderer.js MARKDOWN_STYLE, as
// its test copies it) -- the tool carries the same literal.
const MD_STYLE = Object.freeze({
  bold: [1], boldOff: [22],
  italic: [3], italicOff: [23],
  del: [9], delOff: [29],
  code: [38, 5, 180], codeOff: [39],
  dim: [2],
});

const BORDERED_ID = '11111111-1111-4111-8111-111111111111';
const CARDS_ID = '22222222-2222-4222-8222-222222222222';
// A table that fits: natural branch at cols 80, a box whose first body cell is the probe.
const BORDERED_MD = '| Component | Owner |\n| --- | --- |\n| terminal-cell-width | reader |\n';
// Six one-cell columns at cols 40: the layout's hard branch overflows `cols - 4` and folds to the
// stacked `Header: value` cards (the shape the incident was about).
const CARDS_MD = '| alpha-one | b | c | d | e | f |\n'
  + '| --- | --- | --- | --- | --- | --- |\n'
  + '| alpha-001 | 2 | 3 | 4 | 5 | 6 |\n';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-table-parity-'));
const PAINTED = path.join(ROOT, 'painted');
const PROJECTS = path.join(ROOT, 'projects');

after(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

// One `<id>.jsonl` transcript with a single assistant text block holding the fixture table.
function writeTranscript(project, sessionId, markdown) {
  const dir = path.join(PROJECTS, project);
  fs.mkdirSync(dir, { recursive: true });
  const record = {
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text: markdown }] },
  };
  fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), `${JSON.stringify(record)}\n`);
}

// One store: the stretch header (which carries `cols`, the width the live terminal had) followed by
// the renderer's own rows for `markdown` at that width. The CRC column is never verified by the
// tool, so a zero stands in.
function writeStore(sessionId, cols, markdown) {
  const dir = path.join(PAINTED, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const rows = emitMarkdownRows(markdown, cols, { markdown: marked, style: MD_STYLE });
  const lines = [JSON.stringify({
    v: 1, sid: sessionId, stretch: 1, cols, epoch: 1, startedAt: 0, base: 0,
  }) + '\t00000000'];
  rows.forEach((text, index) => {
    lines.push(`${JSON.stringify({ r: index, a: text, d: '', t: 0, v: 1 })}\t00000000`);
  });
  fs.writeFileSync(path.join(dir, 'stretch-1.jsonl'), `${lines.join('\n')}\n`);
  return rows;
}

// Every path under the temp root, relative and sorted -- the tool must not create or change one.
function snapshot(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      out.push(path.relative(dir, full) + (entry.isDirectory() ? '/' : `:${fs.statSync(full).size}`));
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out;
}

const borderedRows = writeStore(BORDERED_ID, 80, BORDERED_MD);
const cardsRows = writeStore(CARDS_ID, 40, CARDS_MD);
writeTranscript('project-a', BORDERED_ID, BORDERED_MD);
writeTranscript('project-b', CARDS_ID, CARDS_MD);

const before = snapshot(ROOT);
const run = spawnSync(process.execPath, [
  BIN, '--painted', PAINTED, '--projects', PROJECTS, '--json',
], { encoding: 'utf8' });

test('the fixtures really are one bordered drawing and one cards drawing', () => {
  assert.ok(borderedRows.some((row) => row.includes('│')), 'the cols-80 fixture must be a box');
  assert.ok(!cardsRows.some((row) => row.includes('│')), 'the cols-40 fixture must be cards');
});

test('the tool runs as a child process, exits 0 and prints one JSON object', () => {
  assert.strictEqual(run.status, 0, `exit ${run.status}: ${run.stderr}`);
  assert.doesNotThrow(() => JSON.parse(run.stdout));
});

test('it finds both sessions, both stores and both drawings', () => {
  const summary = JSON.parse(run.stdout);
  assert.strictEqual(summary.sessionsWithStore, 2);
  assert.strictEqual(summary.sessionsPaired, 2);
  assert.strictEqual(summary.tables, 2);
  assert.strictEqual(summary.drawings, 2);
  assert.strictEqual(summary.observed.bordered, 1);
  assert.strictEqual(summary.observed.cards, 1);
  assert.strictEqual(summary.observed.other, 0);
  assert.strictEqual(summary.observed.notfound, 0);
});

test('it predicts both drawings and reproduces both byte-for-byte', () => {
  const summary = JSON.parse(run.stdout);
  assert.strictEqual(summary.predictedAgree, 2);
  assert.strictEqual(summary.predictedDisagree, 0);
  assert.strictEqual(summary.byteIdentical, 2);
  assert.strictEqual(summary.within2, 2);
});

test('it is read-only: the store and transcript trees are untouched', () => {
  assert.deepStrictEqual(snapshot(ROOT), before);
});
