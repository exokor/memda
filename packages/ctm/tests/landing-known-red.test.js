'use strict';

// Acceptance: a member whose CURRENT tip has already failed, on identities that are not main's own
// debt, is not DRAWN into a train again.
//
// The rule is PURE (`lib/landing/known-red.js`): one job record and one base-red set in, one verdict
// out — so every branch is asserted here without a repository, a gate, a clock or a queue. The
// evidence shapes are the real ones: `job.lastFailure` as `queue-batches.js` writes it (the start
// cap's `{ reason, at, gateLog, failingFiles }`) and as a caller that stamps identities writes it
// (`identities`, persisted identityKeys), plus the `starts = { tip, count }` counter the take writes
// and `retipQueuedJob` resets.
//
// Tier: unit. No repo, no gate, no runner, no port.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');

const knownRedLib = require('../lib/landing/known-red');
const failureIdentity = require('../lib/landing/failure-identity');

const TIP = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const RED_FILE = 'tests/landing-known-red.test.js';
const OTHER_FILE = 'tests/landing-queue.test.js';

// The two spellings a record carries, both real: an identityKey + a bare path.
const keyOf = (file, kind = 'test', phase = 'ctm-unit') => failureIdentity.identityKey({ kind, phase, key: file });
const KEY_RED = keyOf(RED_FILE);

// A job record with only the fields the rule reads: the tip it is on, its start counter, its last
// failure. `starts` defaults to "this tip, started once", which is what a take leaves behind.
function jobRecord({ tip = TIP, starts = { tip, count: 1 }, lastFailure = null } = {}) {
  return { id: 'job-known-red', branch: 'known-red', tip, state: 'queued', starts, lastFailure };
}

function lastFailureOf({ failingFiles = [], identities = null, tip = undefined } = {}) {
  return {
    reason: 'retry_exhausted',
    at: '2026-11-14T00:00:00.000Z',
    gateLog: null,
    ...(identities === null ? {} : { identities }),
    failingFiles,
    ...(tip === undefined ? {} : { tip }),
  };
}

describe('knownRed: a failure on the current tip names the member', () => {
  test('a same-tip lastFailure on a file main is NOT red on is known red', () => {
    const job = jobRecord({ lastFailure: lastFailureOf({ failingFiles: [RED_FILE] }) });
    assert.deepStrictEqual(knownRedLib.knownRed(job, new Set()), { red: true, identities: [RED_FILE] });
  });

  test('an identityKey and the same file as a bare path are one name, not two', () => {
    const job = jobRecord({ lastFailure: lastFailureOf({ failingFiles: [RED_FILE], identities: [KEY_RED] }) });
    assert.deepStrictEqual(knownRedLib.knownRed(job, new Set()), { red: true, identities: [KEY_RED] });
  });

  test('every name in base-red is main’s own debt — not red, and nothing to hold', () => {
    const job = jobRecord({ lastFailure: lastFailureOf({ failingFiles: [RED_FILE, OTHER_FILE] }) });
    const baseRed = new Set([KEY_RED, keyOf(OTHER_FILE, 'lint', 'ctm-lint')]);
    assert.deepStrictEqual(knownRedLib.knownRed(job, baseRed), { red: false, identities: [] });
  });

  test('only the names OUTSIDE base-red are returned — the rest is main’s', () => {
    const job = jobRecord({ lastFailure: lastFailureOf({ failingFiles: [RED_FILE, OTHER_FILE] }) });
    const verdict = knownRedLib.knownRed(job, new Set([KEY_RED]));
    assert.deepStrictEqual(verdict, { red: true, identities: [OTHER_FILE] });
  });

  test('the base-red comparison is on the FILE, not the phase the file failed under', () => {
    const job = jobRecord({ lastFailure: lastFailureOf({ failingFiles: [RED_FILE] }) });
    const otherPhase = new Set([keyOf(RED_FILE, 'test', 'memda-integration')]);
    assert.deepStrictEqual(knownRedLib.knownRed(job, otherPhase), { red: false, identities: [] });
  });
});

describe('knownRed: what is NOT known red', () => {
  test('no lastFailure at all (a fresh job) is never red', () => {
    assert.deepStrictEqual(knownRedLib.knownRed(jobRecord(), new Set()), { red: false, identities: [] });
    assert.deepStrictEqual(knownRedLib.knownRed(jobRecord({ starts: null }), new Set()), { red: false, identities: [] });
  });

  test('a lastFailure from a tip the member has MOVED OFF is not red', () => {
    // The counter names the old tip: the take has not started the new one yet, so the record is
    // evidence about code that is no longer there.
    const job = jobRecord({ starts: { tip: OLD, count: 3 }, lastFailure: lastFailureOf({ failingFiles: [RED_FILE] }) });
    assert.deepStrictEqual(knownRedLib.knownRed(job, new Set()), { red: false, identities: [] });
  });

  test('a RE-TIP (starts reset to the new tip at count 0) is not red, whatever the stale record says', () => {
    // `retipQueuedJob` writes `starts = { tip: newTip, count: 0 }` and releases the hold; the stale
    // lastFailure must not re-hold the job the re-tip just released.
    const job = jobRecord({ starts: { tip: TIP, count: 0 }, lastFailure: lastFailureOf({ failingFiles: [RED_FILE] }) });
    assert.deepStrictEqual(knownRedLib.knownRed(job, new Set()), { red: false, identities: [] });
  });

  test('a record that stamps its OWN tip is the authority — a mismatched stamp wins over the counter', () => {
    const stale = jobRecord({ lastFailure: lastFailureOf({ failingFiles: [RED_FILE], tip: OLD }) });
    assert.deepStrictEqual(knownRedLib.knownRed(stale, new Set()), { red: false, identities: [] });
    const current = jobRecord({ starts: null, lastFailure: lastFailureOf({ failingFiles: [RED_FILE], tip: TIP }) });
    assert.deepStrictEqual(knownRedLib.knownRed(current, new Set()), { red: true, identities: [RED_FILE] });
  });

  test('a failure that names nothing (an empty failingFiles list) never holds a member', () => {
    const job = jobRecord({ lastFailure: lastFailureOf({ failingFiles: [] }) });
    assert.deepStrictEqual(knownRedLib.knownRed(job, new Set()), { red: false, identities: [] });
    const nulls = jobRecord({ lastFailure: lastFailureOf({ failingFiles: [null, '', '  '] }) });
    assert.deepStrictEqual(knownRedLib.knownRed(nulls, new Set()), { red: false, identities: [] });
  });

  test('a job with no tip, and a base-red set that is not a set, are both handled', () => {
    const job = jobRecord({ lastFailure: lastFailureOf({ failingFiles: [RED_FILE] }) });
    assert.deepStrictEqual(knownRedLib.knownRed({ ...job, tip: null }, new Set()), { red: false, identities: [] });
    // A caller that measured nothing subtracts nothing: the member is still held (null is "no debt of
    // main's known", and the caller reports the unreadable evidence itself).
    assert.deepStrictEqual(knownRedLib.knownRed(job, null), { red: true, identities: [RED_FILE] });
  });
});

describe('the LAND_KNOWN_RED_HOLD switch', () => {
  test('is ON in source', () => {
    assert.strictEqual(knownRedLib.knownRedEnabled(), true);
  });

  describe('with LAND_KNOWN_RED_HOLD=0', () => {
    let saved = null;
    before(() => {
      saved = Object.prototype.hasOwnProperty.call(process.env, 'LAND_KNOWN_RED_HOLD') ? process.env.LAND_KNOWN_RED_HOLD : null;
      process.env.LAND_KNOWN_RED_HOLD = '0';
    });
    after(() => {
      if (saved === null) delete process.env.LAND_KNOWN_RED_HOLD; else process.env.LAND_KNOWN_RED_HOLD = saved;
    });

    test('the switch reads OFF per call (the rule itself is unchanged)', () => {
      assert.strictEqual(knownRedLib.knownRedEnabled(), false);
      const job = jobRecord({ lastFailure: lastFailureOf({ failingFiles: [RED_FILE] }) });
      assert.deepStrictEqual(knownRedLib.knownRed(job, new Set()), { red: true, identities: [RED_FILE] },
        'the pure rule answers the same question; the CALLER is what restores today’s draw');
    });
  });
});

describe('the known_red hold sentence (queue-holds.js holdText)', () => {
  test('a known_red hold names the files and says main is not red on them', () => {
    const { holdText } = require('../lib/landing/queue-holds');
    const text = holdText({ reason: 'known_red', id: 'J1', branch: 'feature-x', pos: 2, failing: ['count.txt'] });
    assert.match(text.detail, /the batch gate already failed on count\.txt at this tip and main is not red on them/);
    assert.match(text.next_step, /fix forward on feature-x/);
  });
  test('the conflict default is unchanged', () => {
    const { holdText } = require('../lib/landing/queue-holds');
    const text = holdText({ reason: 'conflict', id: 'J1', branch: 'b', pos: 1, target: 'main', paths: ['a.js'], base: 'abcdef0123' });
    assert.match(text.detail, /it conflicts with main at abcdef0123 on a\.js/);
  });
});
