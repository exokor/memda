'use strict';

// The hermetic gate.
// Runs the SAME maintenance-job code the live primary runs against a deterministic
// fixture corpus, measures synchronous fs calls per unit via the sync-io-census
// tripwire, and fails on any increase over lint/main-sync-io-baseline.json.
// Moving the underlying sync calls off the main thread will burn this baseline down;
// this gate only forbids it going UP.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const {
  makeTmpCorpusRoot,
  buildFixtureCorpus,
  withCorpusEnv,
  measureUnits,
  compareToBaseline,
} = require('./helpers/main-sync-io-units');

const BASELINE_PATH = path.join(__dirname, '..', 'lint', 'main-sync-io-baseline.json');

let tmpDir;
let corpus;
let census;
let perfTracker;

before(() => {
  census = require('../lib/sync-io-census');
  perfTracker = require('../lib/perf-tracker');
  // Explicit arming (lib/sync-io-census.js `_shouldArm({ census: true })` → 'explicit') —
  // no env vars set/restored here at all. Same option the tool
  // (bin/main-sync-io-baseline.js) uses, so both consumers arm the census identically.
  census.arm({ census: true });
  assert.ok(census.isEnabled(), 'sync-io census must arm via arm({ census: true })');

  tmpDir = makeTmpCorpusRoot();
  corpus = buildFixtureCorpus(tmpDir);
});

after(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

function loadBaseline() {
  try {
    return JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function formatTable(measured, baseline) {
  const units = Object.keys(measured).sort();
  const lines = ['unit\tfn\tbaseline\tmeasured'];
  for (const unit of units) {
    const fns = Object.keys(measured[unit] || {}).sort();
    for (const fn of fns) {
      const b = (baseline[unit] && baseline[unit][fn]) || 0;
      lines.push(`${unit}\t${fn}\t${b}\t${measured[unit][fn]}`);
    }
  }
  return lines.join('\n');
}

test('gate: no unit exceeds the sync-io ratchet baseline (fixture corpus)', async () => {
  const baseline = loadBaseline();
  const { measured } = await withCorpusEnv(corpus, () => measureUnits({ census, perfTracker }));
  const result = compareToBaseline(measured, baseline);
  if (!result.ok) {
    console.error('[main-sync-io-budget] measured table:\n' + formatTable(measured, baseline));
    console.error('[main-sync-io-budget] increases:', JSON.stringify(result.increases, null, 2));
    if (result.newKeys.length) console.error('[main-sync-io-budget] new keys:', result.newKeys.join(', '));
    console.error('node packages/ctm/bin/main-sync-io-baseline.js --write (commit the baseline ALONE)');
  }
  assert.ok(result.ok, `synchronous fs call count increased over lint/main-sync-io-baseline.json (see stderr table above)`);
});

test('compareToBaseline: meta', () => {
  const increase = compareToBaseline({ 'walk-sync': { statSync: 1 } }, { 'walk-sync': { statSync: 0 } });
  assert.strictEqual(increase.ok, false);
  assert.strictEqual(increase.increases.length, 1);
  assert.deepStrictEqual(increase.increases[0], { unit: 'walk-sync', fn: 'statSync', baseline: 0, measured: 1 });

  const newKey = compareToBaseline({ x: { readFileSync: 2 } }, {});
  assert.ok(newKey.newKeys.includes('x/readFileSync'));
});

test('census sees a sync call under an ALS context', async () => {
  const before = census.getTripwireTop({ limit: 256 }).top
    .find((r) => r.fn === 'statSync' && r.context === 'unit:probe');
  const beforeCount = before ? before.count : 0;

  const probeFile = corpus.files.claude[0];
  await perfTracker.wrapAsync('unit:probe', async () => {
    fs.statSync(probeFile);
  })();

  const after = census.getTripwireTop({ limit: 256 }).top
    .find((r) => r.fn === 'statSync' && r.context === 'unit:probe');
  assert.ok(after, 'expected a unit:probe/statSync tripwire entry');
  assert.strictEqual(after.count - beforeCount, 1);
});

// ---------------------------------------------------------------------------------------
// The primary-safe tripwire names the CALLER of every fn × context key via
// owner/ownerAt — captured on the key's first call and at most once per 60 s after. Every
// assertion here is a mechanism assertion (injected clock, injected capture, injected env),
// never an elapsed-time one.
// ---------------------------------------------------------------------------------------

function tripwireRow(fn, context) {
  return census.getTripwireTop({ limit: 256 }).top
    .find((r) => r.fn === fn && r.context === context) || null;
}

test('a wrapped readFileSync from this test file yields owner = this file:line', async () => {
  const probe = corpus.files.claude[0];
  await perfTracker.wrapAsync('wp0:owner-basic', async () => {
    fs.readFileSync(probe, 'utf8');
  })();
  const row = tripwireRow('readFileSync', 'wp0:owner-basic');
  assert.ok(row, 'expected a readFileSync/wp0:owner-basic tripwire row');
  assert.equal(typeof row.owner, 'string', `owner must be a string, got ${JSON.stringify(row.owner)}`);
  assert.match(row.owner, /main-sync-io-budget\.test\.js:\d+:\d+$/,
    `owner must name this test file with a line:col, got ${row.owner}`);
  assert.equal(typeof row.ownerAt, 'number', 'ownerAt must be a number');
  assert.ok(row.ownerAt > 0, 'ownerAt must be a real ms timestamp');
});

test('10,000 calls on one key capture once; +60 s captures once more', async () => {
  const probe = corpus.files.claude[0];
  const base = 1_700_000_000_000;
  let clock = base;
  // statSync (unlike readFileSync, which fans out into openSync/readSync/closeSync) maps to
  // exactly one fn × context key, so the capture counter measures one key's cadence.
  census._internal.setNow(() => clock);
  try {
    await perfTracker.wrapAsync('wp0:owner-refresh', async () => {
      census._internal.resetTripwireOwnerCaptureCount();
      for (let i = 0; i < 10000; i++) fs.statSync(probe);
      assert.equal(census._internal.tripwireOwnerCaptureCount(), 1,
        '10,000 calls within the refresh window must capture the owner exactly once');
      clock = base + census._internal.OWNER_REFRESH_MS + 1;
      fs.statSync(probe);
      assert.equal(census._internal.tripwireOwnerCaptureCount(), 2,
        'one call after the refresh boundary must capture the owner once more');
    })();
  } finally {
    census._internal.resetNow();
  }
  const row = tripwireRow('statSync', 'wp0:owner-refresh');
  assert.ok(row && row.count >= 10001, 'the refresh key must have counted every call');
});

test('a throwing capture leaves owner null and the wrapped call returns its result', async () => {
  const probe = corpus.files.claude[0];
  const expected = fs.readFileSync(probe, 'utf8');
  census._internal.setTripwireOwnerCapture(() => { throw new Error('owner capture failed'); });
  try {
    let result;
    await perfTracker.wrapAsync('wp0:owner-throwing', async () => {
      assert.doesNotThrow(() => { result = fs.readFileSync(probe, 'utf8'); },
        'a throwing owner capture must not surface to the wrapped call');
    })();
    assert.equal(result, expected, 'the wrapped call must return its normal result');
    const row = tripwireRow('readFileSync', 'wp0:owner-throwing');
    assert.ok(row, 'the key must still be recorded despite the capture failing');
    assert.strictEqual(row.owner, null, 'a throwing capture leaves owner null');
    assert.equal(typeof row.ownerAt, 'number', 'ownerAt is still stamped on a failed capture');
  } finally {
    census._internal.setTripwireOwnerCapture(null);
  }
});

test('the call-site census gate is unchanged (needs DEV_CTM_PORT + CTM_FS_CENSUS=1)', () => {
  const keys = ['DEV_CTM_PORT', 'CTM_FS_CENSUS'];
  const prev = {};
  for (const k of keys) prev[k] = process.env[k];
  try {
    delete process.env.DEV_CTM_PORT;
    delete process.env.CTM_FS_CENSUS;
    assert.equal(census._internal.shouldArm(), '', 'primary env-shape must not arm the census');
    process.env.DEV_CTM_PORT = '4999';
    assert.equal(census._internal.shouldArm(), '', 'DEV_CTM_PORT alone must not arm the census');
    process.env.CTM_FS_CENSUS = '1';
    assert.equal(census._internal.shouldArm(), 'env', 'DEV_CTM_PORT + CTM_FS_CENSUS=1 arms it');
    assert.equal(census._internal.shouldArm({ census: true }), 'explicit', 'the explicit seam still arms');
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
});
