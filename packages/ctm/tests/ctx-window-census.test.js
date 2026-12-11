'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { tallyCtxWindowCensus, formatCtxWindowCensus, CTX_WINDOW_CENSUS_SOURCES } = require('../lib/ctx-window-census');

test('tallyCtxWindowCensus counts each known source, unknown, and pending (null/undefined) separately', () => {
  const t = tallyCtxWindowCensus([
    'compact-boundary', 'prompt-evidence', 'prompt-evidence', 'model-selected-1m',
    'model-facts', 'in-band', 'unknown', null, undefined, 'bogus-source',
  ]);
  assert.equal(t.batch, 10);
  assert.equal(t.known, 6);
  assert.equal(t.unknown, 2, "'unknown' and 'bogus-source' are resolved summaries with an unrecognized source");
  assert.equal(t.pending, 2, 'null/undefined means no token summary yet — never folded into unknown');
  assert.deepEqual(t.sourceCounts, {
    'compact-boundary': 1,
    'prompt-evidence': 2,
    'model-selected-1m': 1,
    'model-facts': 1,
    'in-band': 1,
    'session-token-db': 0,
    'runtime-context-truth': 0,
  });
});

test('tallyCtxWindowCensus on an empty list is all-zero, not a crash', () => {
  const t = tallyCtxWindowCensus([]);
  assert.equal(t.batch, 0);
  assert.equal(t.known, 0);
  assert.equal(t.unknown, 0);
  assert.equal(t.pending, 0);
});

test('tallyCtxWindowCensus: an all-pending batch (no session seeded yet) is pending, not unknown', () => {
  const t = tallyCtxWindowCensus([null, null, undefined]);
  assert.equal(t.batch, 3);
  assert.equal(t.known, 0);
  assert.equal(t.unknown, 0);
  assert.equal(t.pending, 3);
});

test('formatCtxWindowCensus prints every source in order, even when unknown/pending are 0', () => {
  const line = formatCtxWindowCensus({
    batch: 3,
    known: 3,
    unknown: 0,
    pending: 0,
    sourceCounts: {
      'compact-boundary': 1, 'prompt-evidence': 1, 'model-selected-1m': 0, 'model-facts': 1, 'in-band': 0,
      'session-token-db': 0, 'runtime-context-truth': 0,
    },
  });
  assert.equal(
    line,
    '[ctx-window] batch=3 known=3 unknown=0 pending=0 (sources: compact-boundary 1, prompt-evidence 1, model-selected-1m 0, model-facts 1, in-band 0, session-token-db 0, runtime-context-truth 0)',
  );
});

test('formatCtxWindowCensus tolerates a missing/malformed census object', () => {
  assert.equal(
    formatCtxWindowCensus(),
    '[ctx-window] batch=0 known=0 unknown=0 pending=0 (sources: compact-boundary 0, prompt-evidence 0, model-selected-1m 0, model-facts 0, in-band 0, session-token-db 0, runtime-context-truth 0)',
  );
});

test('every windowSource literal emitted by session-token-usage.js / server.js is in CTX_WINDOW_CENSUS_SOURCES', () => {
  // Red-first (before these two additions): 'session-token-db' is emitted
  // by server.js (the DB-row token-summary path) but was absent from
  // CTX_WINDOW_CENSUS_SOURCES, so it tallied into `unknown` -- undercounting
  // a real, known source. This is a coarse literal grep, not a parser: for
  // every line containing "windowSource" in the two files, pull every
  // single-quoted string on that line and require it to be a recognized
  // census source (excluding the literal 'unknown', which is the
  // deliberate "resolved but unrecognized" bucket, never a census source).
  const { readLogicalSource } = require('./helpers/source-slice');
  const serverEntry = path.join(__dirname, '..', 'server.js');
  const files = [
    path.join(__dirname, '..', 'lib', 'session-token-usage.js'),
    serverEntry,
  ];
  const found = new Set();
  for (const file of files) {
    // server.js is a split loader: the literal census is over the logical program it
    // composes, not the 82-line loader.
    const lines = (file === serverEntry
      ? readLogicalSource('packages/ctm/server.js')
      : fs.readFileSync(file, 'utf8')).split('\n');
    for (const line of lines) {
      if (!line.includes('windowSource')) continue;
      const matches = line.match(/'[a-zA-Z0-9_-]+'/g) || [];
      for (const m of matches) found.add(m.slice(1, -1));
    }
  }
  found.delete('unknown');
  const missing = [...found].filter((literal) => !CTX_WINDOW_CENSUS_SOURCES.includes(literal));
  assert.deepEqual(missing, [], `windowSource literal(s) not in CTX_WINDOW_CENSUS_SOURCES: ${missing.join(', ')}`);
  assert.ok(found.has('session-token-db'), 'fixture sanity: session-token-db must actually be found by the scan');
});
