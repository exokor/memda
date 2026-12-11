'use strict';

// decodeProjectEntry:
// It used to re-run its fs-backtracking search on EVERY call, even for the same entry decoded
// a moment ago (439,403 existsSync calls in 88 min on the live primary). session-utils.js now
// memoizes it (module-level Map, 10-minute TTL); this gate proves
// a hit costs zero fs calls and never changes the decoded path.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');

const {
  makeTmpCorpusRoot,
  buildFixtureCorpus,
  withCorpusEnv,
  CLAUDE_PROJECT_ENTRIES,
  UNITS,
} = require('./helpers/main-sync-io-units');

let tmpDir;
let corpus;
let census;
let perfTracker;
let sessionUtils;

before(() => {
  census = require('../lib/sync-io-census');
  perfTracker = require('../lib/perf-tracker');
  // Explicit arming (lib/sync-io-census.js `_shouldArm({ census: true })` -> 'explicit'),
  // the same seam the gate uses -- no env vars set/restored here at all.
  census.arm({ census: true });
  assert.ok(census.isEnabled(), 'sync-io census must arm via arm({ census: true })');
  sessionUtils = require('../session-utils');

  tmpDir = makeTmpCorpusRoot();
  corpus = buildFixtureCorpus(tmpDir);
});

after(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

function existsSyncCount(context) {
  const row = census.getTripwireTop({ limit: 256 }).top.find((r) => r.fn === 'existsSync' && r.context === context);
  return row ? row.count : 0;
}

test('decodeProjectEntry: 500 repeated decodes of the same 3 entries cost exactly one cold decode', async () => {
  const entries = CLAUDE_PROJECT_ENTRIES.map((e) => e.entry);

  await withCorpusEnv(corpus, async () => {
    // Cold decode: memo freshly reset, one pass over the 3 entries -- the true first-visit cost.
    sessionUtils.resetDecodeProjectEntryMemo();
    const coldBefore = existsSyncCount('unit:decode-cold');
    await perfTracker.wrapAsync('unit:decode-cold', async () => {
      for (const entry of entries) sessionUtils.decodeProjectEntry(entry);
    })();
    const coldCost = existsSyncCount('unit:decode-cold') - coldBefore;
    assert.ok(coldCost > 0, 'expected the cold decode of 3 entries to cost at least one existsSync call');

    // Reset again, then decode the SAME 3 entries 500x in a row under one context. Every
    // decode after the first of each entry must be a memoized hit with zero fs calls, so
    // the total cost of 500 passes must equal the cost of exactly one cold pass.
    sessionUtils.resetDecodeProjectEntryMemo();
    const repeatedBefore = existsSyncCount('unit:decode-500x');
    await perfTracker.wrapAsync('unit:decode-500x', async () => {
      for (let i = 0; i < 500; i++) {
        for (const entry of entries) sessionUtils.decodeProjectEntry(entry);
      }
    })();
    const repeatedCost = existsSyncCount('unit:decode-500x') - repeatedBefore;

    assert.strictEqual(
      repeatedCost, coldCost,
      '500 repeated decodes of the same 3 entries must cost exactly the first-visit (cold) count',
    );
  });
});

test('decodeProjectEntry: the hidden-segment entry decodes to the same path before and after memoization', async () => {
  const hidden = CLAUDE_PROJECT_ENTRIES.find((e) => e.entry.includes('--'));
  assert.ok(hidden, 'fixture must include a hidden-segment entry');

  await withCorpusEnv(corpus, async () => {
    sessionUtils.resetDecodeProjectEntryMemo();
    const beforeMemo = sessionUtils.decodeProjectEntry(hidden.entry);
    const afterMemo = sessionUtils.decodeProjectEntry(hidden.entry); // now a memoized hit
    assert.strictEqual(beforeMemo, hidden.cwd);
    assert.strictEqual(afterMemo, hidden.cwd);
    assert.strictEqual(afterMemo, beforeMemo);
  });
});

test('walk-async-second-pass: a second full walk in the same process costs 0 existsSync', async () => {
  const walkAsync = UNITS.find((u) => u.name === 'walk-async');
  const walkAsyncSecondPass = UNITS.find((u) => u.name === 'walk-async-second-pass');
  assert.ok(walkAsync && walkAsyncSecondPass, 'fixture must wire both walk-async units');

  await withCorpusEnv(corpus, async () => {
    sessionUtils.resetDecodeProjectEntryMemo();
    await perfTracker.wrapAsync('unit:walk-async', walkAsync.run)();
    const before = existsSyncCount('unit:walk-async-second-pass');
    await perfTracker.wrapAsync('unit:walk-async-second-pass', walkAsyncSecondPass.run)();
    const secondPassCost = existsSyncCount('unit:walk-async-second-pass') - before;
    assert.strictEqual(secondPassCost, 0,
      'a second walk right after the first must cost 0 existsSync -- a successful decode is ' +
      'cached for the process lifetime, not a 10-minute TTL a caller\'s own interval can line up with');
  });
});

test('decodeProjectEntry explicit DB bypasses memo and reaches the authoritative prefix reader', (t) => {
  const decoder = require('../lib/decode-project-entry');
  const source = require('../lib/transcript-source');
  const entry = '-unavailable-many-deep-authoritative-segments-a-b-c-d-e-f-g-h';
  const firstDb = {};
  const secondDb = {};
  const reads = [];
  decoder.resetDecodeProjectEntryMemo();
  t.mock.method(fs, 'readdirSync', () => ['header.jsonl', 'later.jsonl']);
  t.mock.method(source, 'readTranscriptRangeSync', (filePath, start, end, options) => {
    reads.push({ filePath, start, end, db: options?.db });
    const cwd = options?.db === firstDb ? '/authoritative/first.project' : '/authoritative/second.project';
    return Buffer.from(JSON.stringify({ cwd }) + '\n');
  });
  assert.strictEqual(decoder.decodeProjectEntry(entry, { db: firstDb }), '/authoritative/first.project');
  assert.strictEqual(decoder.decodeProjectEntry(entry, { db: secondDb }), '/authoritative/second.project');
  assert.strictEqual(reads.length, 2, 'explicit DB is an injected dependency, never a shared memo key');
  assert.strictEqual(reads[0].db, firstDb);
  assert.strictEqual(reads[1].db, secondDb);
  assert.ok(reads.every(read => read.filePath.endsWith('/header.jsonl') && read.start === 0 && read.end === 64 * 1024));
  decoder.resetDecodeProjectEntryMemo();
});
