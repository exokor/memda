'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const { readLogicalSource } = require('../tests/helpers/source-slice');

const ROOT = path.join(__dirname, '..');

// After the split each of these entries is a thin loader that keeps no statements
// of its own, so the budget scans below read the RECONSTRUCTED pre-split program through the one
// canonical reader (tests/helpers/source-slice.js). Every other path keeps its plain physical read.
const SPLIT_ENTRIES = new Set(['server.js', 'lib/transcript-store.js']);

function read(relative) {
  const absolute = path.join(ROOT, relative);
  return SPLIT_ENTRIES.has(relative) ? readLogicalSource(absolute) : fs.readFileSync(absolute, 'utf8');
}

test('import scheduler targets 20-25ms and clamps every requested slice at 50ms', () => {
  const server = read('server.js');
  const declaration = server.match(/CTM_CONVERSATION_IMPORT_SLICE_MS\s*=\s*([^;]+);/);
  assert.ok(declaration, 'missing CTM_CONVERSATION_IMPORT_SLICE_MS scheduler budget');
  assert.match(declaration[1], /Math\.min\(50,/, 'import scheduler must hard-clamp requested slices at 50ms');
  const target = declaration[1].match(/\|\|\s*(\d+)/);
  assert.ok(target, 'import scheduler must declare a numeric default target');
  assert.ok(Number(target[1]) >= 20 && Number(target[1]) <= 25,
    `import scheduler target must be 20-25ms, found ${target[1]}ms`);
});

test('DB-owner transaction paths retain a 50ms hard hold ceiling', () => {
  const store = read('lib/transcript-store.js');
  const holds = [...store.matchAll(/(?:const|let)\s+MAX_HOLD_MS\s*=\s*[^;]*\?\?\s*(\d+)/g)].map(match => Number(match[1]));
  assert.ok(holds.length >= 2, 'expected bounded FTS and transcript-ingest transaction hold controls');
  for (const limit of holds) {
    assert.ok(limit > 0 && limit <= 50, `DB-owner transaction hard ceiling must be <=50ms, found ${limit}ms`);
  }
  assert.match(store, /holdStart\s*=\s*Date\.now\(\)/, 'transaction hold time must be measured around each chunk');
  assert.match(store, /_adaptFtsChunkIds\(/, 'slow transaction chunks must shrink rather than continue at the same width');
});
