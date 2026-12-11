'use strict';
// The batch window fills to the backlog only after a PASS, and its ceiling is the
// measured optimum when one is supplied.
//
// Pure state: `window.js` reads and writes one integer (plus the verdict that moved it) and computes
// one transition. No git, no gate, no runner — so every rule below is arithmetic over a scratch root.
// The legacy shapes are asserted here too: `readWindow` still returns exactly `{ size }` and
// `bumpWindow` exactly `{ size, before }`, so no existing reader changed contract.

const { test, describe, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const landingWindow = require('../lib/landing/window');
const state = require('../lib/landing/state');

const FILL_AFTER_PASS = 'LAND_FILL_AFTER_PASS';

const tmpDirs = [];

function mkRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'land-window-'));
  tmpDirs.push(dir);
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

describe('bumpWindow records the verdict that moved the window', () => {
  test('a PASS and a FAIL are both persisted, and the size transition is unchanged', () => {
    const root = mkRoot();
    assert.strictEqual(landingWindow.readWindowVerdict(root), null, 'nothing recorded yet');

    assert.deepStrictEqual(landingWindow.bumpWindow(root, 'PASS', 8), { size: 2, before: 1 });
    assert.strictEqual(landingWindow.readWindowVerdict(root), 'PASS');
    assert.strictEqual(landingWindow.readWindow(root).size, 2);

    assert.deepStrictEqual(landingWindow.bumpWindow(root, 'FAIL', 8), { size: 1, before: 2 });
    assert.strictEqual(landingWindow.readWindowVerdict(root), 'FAIL');
    assert.strictEqual(landingWindow.readWindow(root).size, 1);
  });

  test('an unreadable or malformed record reads as "no verdict", never as a PASS', () => {
    const root = mkRoot();
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'window.json'), '{ not json');
    assert.strictEqual(landingWindow.readWindowVerdict(root), null);

    state.writeJsonAtomic(landingWindow.windowFile(root), { contract: state.CONTRACT, size: 4, lastVerdict: 'flaky' });
    assert.strictEqual(landingWindow.readWindowVerdict(root), null);
    assert.strictEqual(landingWindow.readWindow(root).size, 4, 'the size still reads');
  });
});

describe('the fill is conditional on the last verdict', () => {
  test('after a FAIL the next window is the persisted (shrunk) size, not the backlog', () => {
    const root = mkRoot();
    // A wide window that FAILs, with eight runnable jobs waiting.
    state.writeJsonAtomic(landingWindow.windowFile(root), { contract: state.CONTRACT, size: 8, lastVerdict: 'PASS' });
    const shrunk = landingWindow.bumpWindow(root, 'FAIL', 8).size;
    assert.strictEqual(shrunk, 4);
    const verdict = landingWindow.readWindowVerdict(root);
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: shrunk, max: 8, runnableCount: 8, lastVerdict: verdict }),
      4,
      'eight waiting jobs do not re-widen a train that just FAILed',
    );
    // …and it keeps halving on each further FAIL, down to the serial 1.
    const again = landingWindow.bumpWindow(root, 'FAIL', 8).size;
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: again, max: 8, runnableCount: 8, lastVerdict: landingWindow.readWindowVerdict(root) }),
      2,
    );
  });

  test('after a PASS the fill is exactly the legacy rule (floor = persisted, ceiling = max)', () => {
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 2, max: 8, runnableCount: 6, lastVerdict: 'PASS' }),
      6,
    );
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 5, max: 8, runnableCount: 3, lastVerdict: 'PASS' }),
      5,
    );
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 1, max: 8, runnableCount: 20, lastVerdict: 'PASS' }),
      8,
    );
  });

  test('no recorded verdict keeps the permissive behaviour (a repository that never gated)', () => {
    for (const lastVerdict of [null, undefined]) {
      assert.strictEqual(
        landingWindow.effectiveWindow({ persisted: 1, max: 8, runnableCount: 6, lastVerdict }),
        6,
        `lastVerdict=${String(lastVerdict)} fills, exactly as before this change`,
      );
    }
  });

  test('a FAIL never fills, however many jobs are waiting', () => {
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 3, max: 8, runnableCount: 40, lastVerdict: 'FAIL' }),
      3,
    );
    // …and the clamp still applies to the persisted counter.
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 9, max: 8, runnableCount: 40, lastVerdict: 'FAIL' }),
      8,
    );
  });

  test('LAND_FILL_AFTER_PASS=0 restores the legacy fill (verdict ignored)', () => {
    process.env[FILL_AFTER_PASS] = '0';
    try {
      assert.strictEqual(
        landingWindow.effectiveWindow({ persisted: 2, max: 8, runnableCount: 6, lastVerdict: 'FAIL' }),
        6,
        'the fill re-widens to the backlog again, which is the behaviour this rule bounds',
      );
    } finally {
      delete process.env[FILL_AFTER_PASS];
    }
  });

  test('an explicit fillAfterPass argument overrides the environment both ways', () => {
    process.env[FILL_AFTER_PASS] = '0';
    try {
      assert.strictEqual(
        landingWindow.effectiveWindow({ persisted: 2, max: 8, runnableCount: 6, lastVerdict: 'FAIL', fillAfterPass: true }),
        2,
      );
    } finally {
      delete process.env[FILL_AFTER_PASS];
    }
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 2, max: 8, runnableCount: 6, lastVerdict: 'FAIL', fillAfterPass: false }),
      6,
    );
  });

  test('LAND_FILL_WINDOW=0 still wins over everything (the fill is off entirely)', () => {
    process.env.LAND_FILL_WINDOW = '0';
    try {
      assert.strictEqual(
        landingWindow.effectiveWindow({ persisted: 2, max: 8, runnableCount: 6, lastVerdict: 'PASS' }),
        2,
      );
    } finally {
      delete process.env.LAND_FILL_WINDOW;
    }
  });
});

describe('the ceiling is min(max, kStar)', () => {
  test('kStar defaults to `max`, so nothing changes without one', () => {
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 1, max: 8, runnableCount: 20, lastVerdict: 'PASS', kStar: null }),
      8,
    );
  });

  test('a kStar below max caps the fill and the persisted floor alike', () => {
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 8, max: 8, runnableCount: 20, lastVerdict: 'PASS', kStar: 3 }),
      3,
    );
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 1, max: 8, runnableCount: 20, lastVerdict: 'PASS', kStar: 4 }),
      4,
    );
    // A kStar above max cannot widen the window: `max` is still the operator's ceiling.
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 1, max: 2, runnableCount: 20, lastVerdict: 'PASS', kStar: 8 }),
      2,
    );
  });

  test('a malformed kStar is the serial 1, never a silent batch', () => {
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 1, max: 8, runnableCount: 20, lastVerdict: 'PASS', kStar: 0 }),
      1,
    );
  });
});

describe('the flag registry stays honest', () => {
  let saved;

  beforeEach(() => {
    saved = process.env[FILL_AFTER_PASS];
  });

  afterEach(() => {
    if (saved === undefined) delete process.env[FILL_AFTER_PASS];
    else process.env[FILL_AFTER_PASS] = saved;
  });

  test('the flag is ON in source: an unset environment fills after a PASS', () => {
    delete process.env[FILL_AFTER_PASS];
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 1, max: 8, runnableCount: 6, lastVerdict: 'PASS' }),
      6,
    );
  });
});
