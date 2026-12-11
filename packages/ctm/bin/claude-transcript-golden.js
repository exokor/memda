#!/usr/bin/env node
'use strict';

// Golden fixtures for lib/claude-transcript-terminal-renderer.js
//
//   node bin/claude-transcript-golden.js [--check|--write] [name]
//
// --check (default): render every tests/golden/claude-transcript/<name>.jsonl
//   fixture and diff against its checked-in <name>.rows file.
// --write: regenerate every <name>.rows file from the current renderer. This
//   IS the regen path tools/regen-golden.sh documents (that script's TARGETS
//   map is a hand-maintained case statement, not table-driven -- see its own
//   header comment -- so it was not extended here; run this script directly
//   to regenerate):
//     node bin/claude-transcript-golden.js --write
// --capture <sessionId>: NOT implemented —
//   capturing a REAL rendered screen needs a logged-in Claude Code CLI to
//   compare against, out of scope here.

const fs = require('node:fs');
const path = require('node:path');
const { parseClaudeTranscript, renderClaudeTranscriptAnsi } = require('../lib/claude-transcript-terminal-renderer');

const GOLDEN_DIR = path.join(__dirname, '..', 'tests', 'golden', 'claude-transcript');
const COLS = 80;

function _fixtureNames() {
  if (!fs.existsSync(GOLDEN_DIR)) return [];
  return fs.readdirSync(GOLDEN_DIR)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => f.slice(0, -'.jsonl'.length))
    .sort();
}

function _renderFixture(name) {
  const jsonlPath = path.join(GOLDEN_DIR, `${name}.jsonl`);
  const content = fs.readFileSync(jsonlPath, 'utf8');
  const records = content.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const turns = parseClaudeTranscript(records);
  // Fixed at UTC (tzOffsetMinutes: 0) -- the footer renders in the caller's zone, and
  // a golden fixture checked into git must render identically regardless of which machine/CI
  // timezone regenerates or checks it, so this can never default to the host's own offset.
  const { rows } = renderClaudeTranscriptAnsi(turns, { cols: COLS, tzOffsetMinutes: 0 });
  // Escapes written literally as \u001b so the checked-in .rows file is diffable text, not
  // raw control bytes in a code review / git diff.
  return rows.map((row) => row.replace(/\x1b/g, '\\u001b')).join('\n') + (rows.length ? '\n' : '');
}

function writeAll(names = _fixtureNames()) {
  for (const name of names) {
    fs.writeFileSync(path.join(GOLDEN_DIR, `${name}.rows`), _renderFixture(name));
  }
  return names;
}

function checkAll(names = _fixtureNames()) {
  const mismatches = [];
  for (const name of names) {
    const expectedPath = path.join(GOLDEN_DIR, `${name}.rows`);
    const expected = fs.existsSync(expectedPath) ? fs.readFileSync(expectedPath, 'utf8') : null;
    const actual = _renderFixture(name);
    if (actual !== expected) {
      mismatches.push({ name, diff: `--- expected (${name}.rows)\n${expected}\n--- actual\n${actual}` });
    }
  }
  return { checked: names.length, mismatches };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const mode = args.includes('--write') ? 'write' : 'check';
  if (args.includes('--capture')) {
    throw new Error('not implemented: real-screen capture needs a logged-in Claude Code CLI');
  }
  if (mode === 'write') {
    const written = writeAll();
    console.log(`[claude-transcript-golden] wrote ${written.length} .rows file(s): ${written.join(', ')}`);
  } else {
    const { checked, mismatches } = checkAll();
    if (mismatches.length) {
      for (const m of mismatches) console.error(m.diff);
      console.error(`[claude-transcript-golden] ${mismatches.length}/${checked} fixture(s) mismatched`);
      process.exit(1);
    }
    console.log(`[claude-transcript-golden] ${checked} fixture(s) match`);
  }
}

module.exports = { GOLDEN_DIR, checkAll, writeAll };
