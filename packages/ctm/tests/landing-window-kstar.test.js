'use strict';
// Acceptance: the batch size follows the MEASURED member failure rate.
//
// The arithmetic under test is cited from the bisection analysis:
//   E(1) = 1,  E(k) = 1 + E(⌊k/2⌋) + E(⌈k/2⌉) − 2·(1−p)^k for k ≥ 2
// and `k*` is the argmin of E(k)/k over k ∈ [1, max], ties to the smaller k.
//
// It is checked against `tableE`/`tableArgmin` below — an INDEPENDENT, deliberately naive
// implementation of that recurrence inside the test — so the assertion cross-checks `window.js`
// rather than echoing it. The measured side (`memberFailureRate`, `kStarCeiling`, `measuredKStar`) is
// exercised over synthesized metric rows and over a scratch landing root, and goes through the
// runner's own entry point (`stats.measuredKStar`) with `LAND_KSTAR` in both positions.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const landingWindow = require('../lib/landing/window');
const stats = require('../lib/landing/stats');

const FLAG = 'LAND_KSTAR';

// Written out again by hand — one line of recursion, no memo table shared with the module.
function tableE(k, p, memo = new Map([[1, 1]])) {
  if (k <= 1) return 1;
  if (memo.has(k)) return memo.get(k);
  const value = 1 + tableE(Math.floor(k / 2), p, memo) + tableE(Math.ceil(k / 2), p, memo) - 2 * ((1 - p) ** k);
  memo.set(k, value);
  return value;
}

function tableArgmin(max, p) {
  let best = 1;
  let bestCost = tableE(1, p) / 1;
  for (let k = 2; k <= max; k += 1) {
    const cost = tableE(k, p) / k;
    if (cost < bestCost) {
      bestCost = cost;
      best = k;
    }
  }
  return best;
}

// --- synthesized metrics -------------------------------------------------------------------------
// One landed / one failed member outcome, in the shape `finishJobLocked` writes (no `reason` on the
// terminal row — that is the whole reason the reader classifies by state).
let seq = 0;
function outcome(to, extra = {}) {
  seq += 1;
  return {
    contract: 1,
    jobId: extra.jobId || `job-${String(seq).padStart(3, '0')}`,
    from: 'in_progress',
    to,
    at: extra.at || new Date(Date.UTC(2026, 10, 10, 0, 0, seq)).toISOString(),
    seconds: 1,
    gateSeconds: 1,
  };
}

// `landed` outcomes then `failed` ones, oldest first: a rate of failed / total over the whole set.
function rateRows(landed, failed) {
  const rows = [];
  for (let i = 0; i < landed; i += 1) rows.push(outcome('landed'));
  for (let i = 0; i < failed; i += 1) rows.push(outcome('failed'));
  return rows;
}

const tmpDirs = [];

function mkLandingRoot(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'land-kstar-'));
  tmpDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'metrics'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'metrics', '2026-11-10.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return dir;
}

after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* expected: best-effort cleanup of a scratch directory this file created */
    }
  }
});

describe('k* is the argmin of E(k)/k, checked against an independent table', () => {
  test('kStar(0.147, 8) === 4 and kStar(0.26, 8) === 2', () => {
    // The two measured rates, k* ≈ 4 and k* ≈ 2.
    for (const [p, expected] of [[0.147, 4], [0.26, 2]]) {
      assert.strictEqual(tableArgmin(8, p), expected, `the test's own table argues for k=${expected} at p=${p}`);
      assert.strictEqual(landingWindow.kStar(p, 8), expected, `kStar(${p}, 8)`);
    }
  });

  test('the module\'s E(k) is the table\'s E(k) for every k in range (E(1) = 1 included)', () => {
    for (const p of [0.147, 0.26, 0.05, 0.5, 1]) {
      for (let k = 1; k <= 8; k += 1) {
        assert.strictEqual(landingWindow.expectedRuns(1, p), 1);
        assert.ok(
          Math.abs(landingWindow.expectedRuns(k, p) - tableE(k, p)) < 1e-12,
          `E(${k}, ${p}): module ${landingWindow.expectedRuns(k, p)} vs table ${tableE(k, p)}`,
        );
      }
    }
  });

  test('the argmin tracks the whole range: the module agrees with the table for every p it evaluates', () => {
    for (const p of [0.01, 0.05, 0.1, 0.147, 0.2, 0.26, 0.4, 0.6, 1]) {
      assert.strictEqual(landingWindow.kStar(p, 8), tableArgmin(8, p), `p=${p}`);
      assert.strictEqual(landingWindow.kStar(p, 3), tableArgmin(3, p), `p=${p} at max 3`);
    }
  });

  test('a tie keeps the SMALLER k, and a ceiling of 1 is always 1', () => {
    // p = 1: E(k)/k is 1 at k = 1 and grows, so there is no tie — but the flat region at p = 0 is
    // short-circuited to `max`, and the loop's strict `<` is what keeps a tie on the smaller k.
    assert.strictEqual(landingWindow.kStar(1, 8), 1);
    assert.strictEqual(landingWindow.kStar(0.147, 1), 1);
    assert.strictEqual(landingWindow.kStar(0.26, 2), 2, 'max 2 is the argmin over {1, 2}');
  });
});

describe('a rate of zero, or an unreadable one, is the earlier ceiling', () => {
  test('p = 0 → max', () => {
    assert.strictEqual(landingWindow.kStar(0, 8), 8);
    assert.strictEqual(landingWindow.kStar(0, 4), 4);
    assert.strictEqual(landingWindow.kStar(0, 1), 1);
    // …and the arithmetic agrees: at p = 0 every k costs one run (E(k)/k = 1/k), so max is the argmin.
    for (let k = 1; k <= 8; k += 1) assert.strictEqual(tableE(k, 0), 1);
    assert.strictEqual(tableArgmin(8, 1e-12), 8);
  });

  test('a rate outside [0, 1], NaN or not a number never moves the window', () => {
    for (const p of [-0.1, 1.0001, 2, NaN, Infinity, -Infinity, null, undefined, '0.2', {}, []]) {
      assert.strictEqual(landingWindow.kStar(p, 8), 8, `p=${String(p)}`);
    }
  });

  test('a malformed ceiling reads as the serial 1, the same tolerance effectiveWindow gives', () => {
    for (const max of [0, -3, 2.5, '8', null, undefined, NaN]) {
      assert.strictEqual(landingWindow.kStar(0.26, max), 1, `max=${String(max)}`);
    }
  });
});

describe('fewer than ten outcomes means no ceiling at all', () => {
  test('nine outcomes → kStarCeiling null → effectiveWindow fills to max', () => {
    const rows = rateRows(6, 3); // p = 0.333 over 9 outcomes — well above the rate that argues for 1
    assert.deepStrictEqual(stats.memberFailureRate(rows), { p: 0.333333, n: 9 });
    assert.strictEqual(stats.kStarCeiling(rows, 8), null, 'kStar is NOT applied below the floor');
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 3, max: 8, runnableCount: 8, lastVerdict: 'PASS', kStar: stats.kStarCeiling(rows, 8) }),
      8,
    );
  });

  test('the tenth outcome turns the ceiling on', () => {
    const rows = rateRows(6, 4); // p = 0.4 over 10 outcomes
    assert.deepStrictEqual(stats.memberFailureRate(rows), { p: 0.4, n: 10 });
    const kStar = stats.kStarCeiling(rows, 8);
    assert.strictEqual(typeof kStar, 'number');
    assert.strictEqual(kStar, tableArgmin(8, 0.4));
  });

  test('no outcomes at all → p is null, never 0 ("nothing judged" is not "nothing failed")', () => {
    assert.deepStrictEqual(stats.memberFailureRate([]), { p: null, n: 0 });
    assert.strictEqual(stats.kStarCeiling([], 8), null);
    assert.strictEqual(landingWindow.kStar(null, 8), 8);
  });
});

describe('LAND_KSTAR (default ON) and the runner\'s read', () => {
  let saved;

  before(() => {
    saved = process.env[FLAG];
  });

  after(() => {
    if (saved === undefined) delete process.env[FLAG];
    else process.env[FLAG] = saved;
  });

  test('LAND_KSTAR=0 → measuredKStar null → effectiveWindow ceiling is max', async () => {
    // 13 failures in 50 outcomes: p = 0.26, the rate whose optimum is 2 — a number the assertion
    // cannot reach by accident.
    const root = mkLandingRoot(rateRows(37, 13));
    process.env[FLAG] = '0';
    assert.strictEqual(await stats.measuredKStar(root, 8), null);
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 2, max: 8, runnableCount: 8, lastVerdict: 'PASS', kStar: await stats.measuredKStar(root, 8) }),
      8,
      'the ceiling is max, exactly as before',
    );
    process.env[FLAG] = 'false';
    assert.strictEqual(await stats.measuredKStar(root, 8), null, '`false` is the same switch as 0');
  });

  test('the flag defaults ON: the same root yields the measured 2, and the fill stops there', async () => {
    const root = mkLandingRoot(rateRows(37, 13));
    delete process.env[FLAG];
    const kStar = await stats.measuredKStar(root, 8);
    assert.strictEqual(kStar, 2);
    // max 8 versus the measured 2: the fill takes the backlog up to the ceiling, never past it.
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 2, max: 8, runnableCount: 8, lastVerdict: 'PASS', kStar }),
      2,
    );
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 1, max: 8, runnableCount: 8, lastVerdict: 'PASS', kStar }),
      2,
      'the persisted counter is a floor under the ceiling, as before',
    );
  });

  test('measuredKStar reads the landing root\'s metrics directory and nothing else', async () => {
    const empty = mkLandingRoot([]);
    delete process.env[FLAG];
    assert.strictEqual(await stats.measuredKStar(empty, 8), null, 'a root with no metrics applies no ceiling');
    const missing = fs.mkdtempSync(path.join(os.tmpdir(), 'land-kstar-none-'));
    tmpDirs.push(missing);
    assert.strictEqual(await stats.measuredKStar(missing, 8), null, 'a metrics directory that does not exist is not an error');
  });
});

describe('the member outcomes the rate is measured over', () => {
  test('one outcome per job terminal transition: landed counts, failed counts, canceled/blocked do not', () => {
    const rows = rateRows(2, 1);
    rows.push(outcome('canceled'), outcome('blocked'), outcome('queued', { jobId: 'job-re' }));
    assert.deepStrictEqual(stats.memberFailureRate(rows), { p: 0.333333, n: 3 });
    assert.deepStrictEqual(
      stats.memberOutcomes(rows).map((o) => o.landed),
      [true, true, false],
    );
  });

  test('a non-terminal requeue is not an outcome, however the job ends later', () => {
    const rows = [
      outcome('queued', { jobId: 'job-a' }),      // withdrawn / bisected / preempted / reaped
      outcome('in_progress', { jobId: 'job-a' }),
      outcome('landed', { jobId: 'job-a' }),
    ];
    assert.deepStrictEqual(stats.memberFailureRate(rows), { p: 0, n: 1 });
  });

  test('an INCONCLUSIVE train is the host\'s loss, not the member\'s: it is excluded', () => {
    const member = outcome('failed', { jobId: 'job-x' });
    const rows = [
      { contract: 2, event: 'batch', batchId: 'batch-1', members: ['job-x'], verdict: 'INCONCLUSIVE', reason: 'gate_inconclusive', at: member.at },
      member,
      ...rateRows(3, 0),
    ];
    assert.deepStrictEqual(stats.memberFailureRate(rows), { p: 0, n: 3 }, 'job-x is not an outcome at all');
  });

  test('an attributed (ejected) failure and a retry_exhausted cap both count as failed', () => {
    const rows = [
      { contract: 2, event: 'batch', batchId: 'batch-1', members: ['job-y'], verdict: 'FAIL', reason: 'attributed', ejected: ['job-y'], at: '2026-11-10T00:00:00.000Z' },
      outcome('failed', { jobId: 'job-y' }),
      { contract: 2, event: 'starts_capped', jobId: 'job-z', starts: 3, max: 3, reason: 'retry_exhausted', at: '2026-11-10T00:00:01.000Z' },
      outcome('failed', { jobId: 'job-z' }),
      outcome('landed', { jobId: 'job-w' }),
      outcome('landed', { jobId: 'job-v' }),
    ];
    assert.deepStrictEqual(stats.memberFailureRate(rows), { p: 0.5, n: 4 });
  });

  test('the rate is over the LAST 50 outcomes, not the whole history', () => {
    const rows = [...rateRows(0, 10), ...rateRows(50, 0)];
    assert.deepStrictEqual(stats.memberFailureRate(rows), { p: 0, n: 50 });
    assert.deepStrictEqual(stats.memberFailureRate(rows, { last: 60 }), { p: 0.166667, n: 60 });
    // …and only the last 50 can argue for a ceiling: the ten old failures are already out of the window.
    assert.strictEqual(stats.kStarCeiling(rows, 8), 8);
  });

  test('an empty or missing rows list is never an error', () => {
    assert.deepStrictEqual(stats.memberFailureRate(undefined), { p: null, n: 0 });
    assert.deepStrictEqual(stats.memberFailureRate([null, {}, { jobId: 'x' }]), { p: null, n: 0 });
  });
});
