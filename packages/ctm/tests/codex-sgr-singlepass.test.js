'use strict';

// The composer semantic-token path must keep SGR foreground state as it walks
// a redraw. These tests execute the helpers extracted from the production
// attachment runtime so the contract cannot drift behind copied algorithms.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const ATTACHMENT_PATH = path.join(__dirname, '../lib/session-create/attachment.js');

function loadSgrHelpers() {
  const source = fs.readFileSync(ATTACHMENT_PATH, 'utf8');
  const build = extractFunctionSource(source, '_buildSgrBoundaries', {
    kind: 'function', sourcePath: ATTACHMENT_PATH,
  }).text;
  const stateAt = extractFunctionSource(source, '_sgrStateFromBoundaries', {
    kind: 'function', sourcePath: ATTACHMENT_PATH,
  }).text;
  const context = { Number, String, RegExp };
  vm.runInNewContext(
    build + '\n' + stateAt + '\nthis.helpers = { _buildSgrBoundaries, _sgrStateFromBoundaries };',
    context,
    { filename: ATTACHMENT_PATH },
  );
  return context.helpers;
}

function normalize(value) {
  return JSON.parse(JSON.stringify(value));
}

function stateAt(raw, marker) {
  const { _buildSgrBoundaries, _sgrStateFromBoundaries } = loadSgrHelpers();
  return normalize(_sgrStateFromBoundaries(_buildSgrBoundaries(raw), raw.indexOf(marker)));
}

test('production SGR helpers preserve basic, indexed, truecolor, and reset state', () => {
  const { _buildSgrBoundaries } = loadSgrHelpers();
  const raw = '\x1b[31mred \x1b[38;5;208mindexed \x1b[38;2;10;20;30mrgb \x1b[39mplain';
  assert.deepEqual(normalize(_buildSgrBoundaries(raw)), [
    { matchIndex: 0, fg: 31, fgSgr: '31' },
    { matchIndex: raw.indexOf('\x1b[38;5;208m'), fg: 208, fgSgr: '38;5;208' },
    { matchIndex: raw.indexOf('\x1b[38;2;10;20;30m'), fg: '10;20;30', fgSgr: '38;2;10;20;30' },
    { matchIndex: raw.indexOf('\x1b[39m'), fg: null, fgSgr: null },
  ]);
  assert.deepEqual(stateAt(raw, 'red'), { fg: 31, fgSgr: '31' });
  assert.deepEqual(stateAt(raw, 'indexed'), { fg: 208, fgSgr: '38;5;208' });
  assert.deepEqual(stateAt(raw, 'rgb'), { fg: '10;20;30', fgSgr: '38;2;10;20;30' });
  assert.deepEqual(stateAt(raw, 'plain'), { fg: null, fgSgr: null });
});

test('production SGR lookup applies an escape once the raw index passes its start', () => {
  const { _buildSgrBoundaries, _sgrStateFromBoundaries } = loadSgrHelpers();
  const raw = 'before\x1b[31mafter';
  const boundaries = _buildSgrBoundaries(raw);
  const escapeAt = raw.indexOf('\x1b[31m');
  assert.deepEqual(normalize(_sgrStateFromBoundaries(boundaries, escapeAt)), { fg: null, fgSgr: null });
  assert.deepEqual(normalize(_sgrStateFromBoundaries(boundaries, escapeAt + 1)), { fg: 31, fgSgr: '31' });
});

test('production SGR helpers handle empty, compound, bright, and reset escapes', () => {
  const { _buildSgrBoundaries } = loadSgrHelpers();
  assert.deepEqual(normalize(_buildSgrBoundaries('plain')), []);
  const raw = '\x1b[mreset \x1b[1;96mbright \x1b[22;39mdefault';
  assert.deepEqual(stateAt(raw, 'reset'), { fg: null, fgSgr: null });
  assert.deepEqual(stateAt(raw, 'bright'), { fg: 96, fgSgr: '96' });
  assert.deepEqual(stateAt(raw, 'default'), { fg: null, fgSgr: null });
});

test('production SGR helpers retain the latest foreground across a realistic token batch', () => {
  const raw = '\x1b[96m$skill \x1b[38;5;220m[Image #1] \x1b[0m/plain';
  assert.deepEqual(stateAt(raw, '$skill'), { fg: 96, fgSgr: '96' });
  assert.deepEqual(stateAt(raw, '[Image #1]'), { fg: 220, fgSgr: '38;5;220' });
  assert.deepEqual(stateAt(raw, '/plain'), { fg: null, fgSgr: null });
});
