'use strict';
// Acceptance: the
// batch window must be filled from the runnable backlog, not merely grown one PASS at a time.
//
// `effectiveWindow` is PURE — no fs, no state file — so these are arithmetic tests plus the two
// escape hatches: an explicit `fill: false` and `LAND_FILL_WINDOW=0` read through lib/env-flags.js.
//
// The second half of this file is the impact-aware fill: the fill is IMPACT-AWARE. Those
// cases use the scaffold `tests/landing-proven-first.test.js` established — a scratch landing root, jobs
// written through the real `queue.enqueue`, and the real `queue.takeNextBatch`.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');

const landingWindow = require('../lib/landing/window');
const queue = require('../lib/landing/queue');
const queueBatches = require('../lib/landing/queue-batches');
const warmLib = require('../lib/landing/warm');
const batchRunner = require('../lib/landing/batch-runner');
const path = require('path');
const { createWorldRegistry } = require('./helpers/landing-world');

const FLAG = 'LAND_FILL_WINDOW';

describe('effectiveWindow — fill the window from the runnable backlog', () => {
  test('persisted 1, max 8, runnable 6 → 6 (the backlog is gated in one train)', () => {
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 1, max: 8, runnableCount: 6 }),
      6,
    );
  });

  test('runnable 1 → the persisted window, never a fill of one', () => {
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 3, max: 8, runnableCount: 1 }),
      3,
    );
  });

  test('clamped: runnable 1 with persisted above max → max', () => {
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 5, max: 4, runnableCount: 1 }),
      4,
    );
  });

  test('runnable 20 → max 8, the fill never exceeds the ceiling', () => {
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 1, max: 8, runnableCount: 20 }),
      8,
    );
  });

  test('the persisted counter is a floor, not the value: persisted 5, runnable 3 → 5', () => {
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 5, max: 8, runnableCount: 3 }),
      5,
    );
  });

  test('fill: false restores the earlier clamp min(persisted, max)', () => {
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 1, max: 8, runnableCount: 6, fill: false }),
      1,
    );
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 5, max: 4, runnableCount: 6, fill: false }),
      4,
    );
  });

  test('every numeric input is clamped to an integer ≥ 1 (a malformed value reads as the serial 1)', () => {
    // persisted malformed → 1, so the fill still engages on a real backlog…
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 0, max: 8, runnableCount: 6 }),
      6,
    );
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: '4', max: 8, runnableCount: 6 }),
      6,
    );
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 2.5, max: 8, runnableCount: 6 }),
      6,
    );
    // …but a malformed runnableCount (or one below 2) means no company, so no fill.
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 2, max: 8, runnableCount: 2.5 }),
      2,
    );
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 2, max: 8, runnableCount: 0 }),
      2,
    );
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 2, max: 8, runnableCount: undefined }),
      2,
    );
    // max malformed → 1: the ceiling is the serial one, and it wins over the fill.
    assert.strictEqual(
      landingWindow.effectiveWindow({ persisted: 1, max: 0, runnableCount: 6 }),
      1,
    );
  });

  describe('LAND_FILL_WINDOW (read via lib/env-flags.js when `fill` is undefined)', () => {
    let saved;

    before(() => {
      saved = process.env[FLAG];
    });

    after(() => {
      if (saved === undefined) delete process.env[FLAG];
      else process.env[FLAG] = saved;
    });

    test('the flag defaults ON: omitted `fill` fills (via the flag path)', () => {
      delete process.env[FLAG];
      assert.strictEqual(
        landingWindow.effectiveWindow({ persisted: 1, max: 8, runnableCount: 6 }),
        6,
      );
    });

    test('LAND_FILL_WINDOW=0 with `fill` undefined → no fill, min(persisted, max)', () => {
      process.env[FLAG] = '0';
      assert.strictEqual(
        landingWindow.effectiveWindow({ persisted: 1, max: 8, runnableCount: 6 }),
        1,
      );
      process.env[FLAG] = 'false';
      assert.strictEqual(
        landingWindow.effectiveWindow({ persisted: 2, max: 8, runnableCount: 6 }),
        2,
      );
      process.env[FLAG] = '1';
      assert.strictEqual(
        landingWindow.effectiveWindow({ persisted: 1, max: 8, runnableCount: 6 }),
        6,
      );
    });

    test('an explicit `fill` argument overrides the environment both ways', () => {
      process.env[FLAG] = '0';
      assert.strictEqual(
        landingWindow.effectiveWindow({ persisted: 1, max: 8, runnableCount: 6, fill: true }),
        6,
      );
      delete process.env[FLAG];
      assert.strictEqual(
        landingWindow.effectiveWindow({ persisted: 1, max: 8, runnableCount: 6, fill: false }),
        1,
      );
    });
  });
});

// ================================================================================================
// The impact-aware fill
// ================================================================================================
//
// When a window (or a proven-first draw) has more runnable candidates than slots, a candidate
// whose affected-test intersection with the members already drawn exceeds `LAND_WARM_MAX_TESTS` is
// PASSED OVER for that draw — at most `LAND_FILL_SKIP_MAX` consecutive draws, after which it is drawn
// in order. The head of a draw is always taken, and a candidate with no warm record (or one bound to
// another tip) is never passed over.

const world = createWorldRegistry();
const { mkTmp, cleanup, mkWorld, landingDir, seedWindow, commitFile } = world;

// Every scratch root this file creates is torn down with it.
after(async () => {
  await cleanup();
});

function mkRoot() {
  return mkTmp('landing-window-fill-');
}

// A queued job through the REAL enqueue path, so `sortOrder` sees the canonical order: zero-padded,
// increasing ids (arrival order), and `priority` as the one lever a case uses to put a fresh job AHEAD
// of the candidate under test. `warm` is the record a sweep writes and reads.
function seedJob(root, index, { tip = `tip${index}`, priority = 'normal', warm = undefined } = {}) {
  const id = String(index).padStart(6, '0');
  queue.enqueue(root, {
    id,
    branch: `b${index}`,
    tip,
    state: 'queued',
    title: `b${index}`,
    priority,
    submittedBy: { session: 'window-fill', kind: 'window-fill' },
    timestamps: { queued: queue.nowIso() },
    ...(warm === undefined ? {} : { warm }),
  });
  return id;
}

// The impact fields of the record warm.js writes, bound to the job's tip — the exact shape
// `defaultImpactOf` reads back.
const impactFor = (tip, files) => ({ jobTip: tip, impact: { all: false, files }, at: 'now' });
const allImpactFor = (tip) => ({ jobTip: tip, impact: { all: true, files: null }, at: 'now' });

const ids = (members) => members.map((member) => member.id);

// A switch is read from the environment on every call, so a case saves and restores it itself —
// never the module top level, where a sibling file in the same process would inherit it.
function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

function finish(root, member) {
  queue.finishJob(root, member.id, {
    state: 'landed', reason: null, timestamps: { ...(member.timestamps || {}), landed: queue.nowIso() },
  });
}

// The fixture: A ∩ B is 3 files (over a budget of 2), A ∩ C is empty.
const A_FILES = ['tests/a1.test.js', 'tests/a2.test.js', 'tests/a3.test.js'];
const B_FILES = ['tests/a1.test.js', 'tests/a2.test.js', 'tests/a3.test.js', 'tests/b1.test.js'];
const C_FILES = ['tests/c1.test.js'];

function overlappingThree(root) {
  return {
    a: seedJob(root, 1, { tip: 'tipA', warm: impactFor('tipA', A_FILES) }),
    b: seedJob(root, 2, { tip: 'tipB', warm: impactFor('tipB', B_FILES) }),
    c: seedJob(root, 3, { tip: 'tipC', warm: impactFor('tipC', C_FILES) }),
  };
}

describe('the impact-aware window fill', () => {
  test('a candidate that overlaps the drawn head is passed over for this draw', () => {
    const root = mkRoot();
    const { a, b, c } = overlappingThree(root);
    withEnv('LAND_WARM_MAX_TESTS', '2', () => {
      assert.deepStrictEqual(ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 2 })), [a, c],
        'A is the head, B overlaps it over budget, C is disjoint');
    });
    assert.strictEqual(queue.readJob(root, b).state, 'queued', 'B was passed over, not taken');
    assert.deepStrictEqual(queue.readJob(root, b).fillSkips, { tip: 'tipB', count: 1 });
    assert.strictEqual(queue.readJob(root, a).fillSkips, undefined, 'the head never gains a counter');
    assert.strictEqual(queue.readJob(root, c).fillSkips, undefined, 'a drawn job never gains one');
  });

  test('a job that overlaps the head on every draw is taken on the third draw at the latest', () => {
    const root = mkRoot();
    const common = ['tests/c1.test.js', 'tests/c2.test.js', 'tests/c3.test.js'];
    const short = (tip) => impactFor(tip, ['tests/d1.test.js']);
    // Every draw is [head, B, D] — three runnable jobs for two slots, so the rule is active (needs
    // MORE candidates than slots) and B, which overlaps the head on every draw, is the one passed over.
    const h1 = seedJob(root, 1, { tip: 'tipH1', warm: impactFor('tipH1', common) });
    const b = seedJob(root, 2, { tip: 'tipB', warm: impactFor('tipB', [...common, 'tests/b1.test.js']) });
    const d1 = seedJob(root, 3, { tip: 'tipD1', warm: short('tipD1') });
    withEnv('LAND_WARM_MAX_TESTS', '2', () => withEnv('LAND_FILL_SKIP_MAX', '2', () => {
      const first = queue.takeNextBatch(root, { targetTip: 'main-tip', window: 2 });
      assert.deepStrictEqual(ids(first), [h1, d1], 'B overlaps the head and is passed over');
      assert.strictEqual(queue.readJob(root, b).fillSkips.count, 1);
      for (const member of first) finish(root, member);
      // Draw 2: a FRESH higher-priority head, so B is not the head again.
      const h2 = seedJob(root, 4, { tip: 'tipH2', priority: 'high', warm: impactFor('tipH2', common) });
      const d2 = seedJob(root, 5, { tip: 'tipD2', warm: short('tipD2') });
      const second = queue.takeNextBatch(root, { targetTip: 'main-tip', window: 2 });
      assert.deepStrictEqual(ids(second), [h2, d2]);
      assert.strictEqual(queue.readJob(root, b).fillSkips.count, 2);
      for (const member of second) finish(root, member);
      // Draw 3: the counter is spent, so B is drawn in order behind the head.
      const h3 = seedJob(root, 6, { tip: 'tipH3', priority: 'high', warm: impactFor('tipH3', common) });
      const d3 = seedJob(root, 7, { tip: 'tipD3', warm: short('tipD3') });
      const third = queue.takeNextBatch(root, { targetTip: 'main-tip', window: 2 });
      assert.deepStrictEqual(ids(third), [h3, b], 'never starves a job: the third draw takes it');
      assert.strictEqual(queue.readJob(root, b).fillSkips, undefined, 'taking the job spends the counter');
      assert.ok(d3);
    }));
  });

  test('no warm record, or a record bound to another tip, is never passed over', () => {
    const root = mkRoot();
    // Four runnable jobs for three slots, so the rule IS active: Z, whose impact is known and overlaps the
    // head, is passed over — and the two candidates next to it are drawn anyway, because their impact
    // is UNKNOWN (X has no warm record at all, Y's record is bound to a tip the job has left).
    const a = seedJob(root, 1, { tip: 'tipA', warm: impactFor('tipA', A_FILES) });
    const known = seedJob(root, 2, { tip: 'tipZ', warm: impactFor('tipZ', A_FILES) });
    const noRecord = seedJob(root, 3, { tip: 'tipX' });
    const stale = seedJob(root, 4, { tip: 'tipY', warm: impactFor('tipY-before-retip', B_FILES) });
    withEnv('LAND_WARM_MAX_TESTS', '2', () => {
      assert.deepStrictEqual(ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 3 })), [a, noRecord, stale],
        'an unknown impact is never passed over');
    });
    assert.strictEqual(queue.readJob(root, known).fillSkips.count, 1, 'the known overlap IS passed over');
    for (const id of [a, noRecord, stale]) {
      assert.strictEqual(queue.readJob(root, id).fillSkips, undefined, `${id} must not carry a counter`);
    }
  });

  test('LAND_FILL_BY_IMPACT=0 is base order, with no counter written anywhere', () => {
    const root = mkRoot();
    const { a, b, c } = overlappingThree(root);
    // The SAME records as the overlap case — only the flag is off; the overlap DOES exceed the budget.
    withEnv('LAND_WARM_MAX_TESTS', '2', () => withEnv('LAND_FILL_BY_IMPACT', '0', () => {
      assert.deepStrictEqual(ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 2 })), [a, b]);
    }));
    for (const id of [a, b, c]) assert.strictEqual(queue.readJob(root, id).fillSkips, undefined);
  });

  test('the fill is inert when a draw has as many slots as candidates (window)', () => {
    // Applies "when a window... has more runnable candidates than slots". Two candidates and two
    // slots: A and B overlap over the budget, and B is still taken — passing it over could only shrink
    // the batch, never make it better.
    const root = mkRoot();
    const a = seedJob(root, 1, { tip: 'tipA', warm: impactFor('tipA', A_FILES) });
    const b = seedJob(root, 2, { tip: 'tipB', warm: impactFor('tipB', B_FILES) });
    withEnv('LAND_WARM_MAX_TESTS', '2', () => {
      assert.deepStrictEqual(ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 2 })), [a, b]);
    });
    assert.strictEqual(queue.readJob(root, b).fillSkips, undefined, 'no pass-over, so no counter');
  });

  test('the fill is inert when a draw has as many slots as candidates (provenFirstDraw)', () => {
    const root = mkRoot();
    const a = seedJob(root, 1, { tip: 'tipA', warm: impactFor('tipA', A_FILES) });
    const b = seedJob(root, 2, { tip: 'tipB', warm: impactFor('tipB', B_FILES) });
    withEnv('LAND_WARM_MAX_TESTS', '2', () => {
      const drawn = queue.takeNextBatch(root, {
        targetTip: 'main-tip', window: 8, provable: () => true, admitMax: 2,
      });
      assert.deepStrictEqual(ids(drawn), [a, b], 'two provable candidates, two slots');
    });
    assert.strictEqual(queue.readJob(root, b).fillSkips, undefined);
  });

  test('the surplus probe is LAZY: a draw that fills early never walks the whole queue', () => {
    // Twenty provable jobs, a two-slot draw: the rule is active (more candidates than slots), but its probe
    // stops as soon as `cap + 1` admittable jobs are known, and the overlapping scan stops when the draw
    // fills — so `isProvable` is called a handful of times, never once per queued job.
    const root = mkRoot();
    const all = [];
    for (let index = 1; index <= 20; index += 1) {
      all.push(seedJob(root, index, { tip: `tip${index}`, warm: impactFor(`tip${index}`, [`tests/${index}.test.js`]) }));
    }
    const calls = [];
    withEnv('LAND_WARM_MAX_TESTS', '2', () => {
      const drawn = queue.takeNextBatch(root, {
        targetTip: 'main-tip', window: 8, provable: (job) => { calls.push(job.id); return true; }, admitMax: 2,
      });
      assert.deepStrictEqual(ids(drawn), all.slice(0, 2), 'disjoint impacts: nobody is passed over');
    });
    assert.ok(calls.length > 0 && calls.length <= 5, `isProvable ran ${calls.length} times for a 20-job queue`);
  });

  test('the rule applies inside provenFirstDraw too', () => {
    const root = mkRoot();
    const { a, b, c } = overlappingThree(root);
    withEnv('LAND_WARM_MAX_TESTS', '2', () => {
      const drawn = queue.takeNextBatch(root, {
        targetTip: 'main-tip', window: 8, provable: () => true, admitMax: 2,
      });
      assert.deepStrictEqual(ids(drawn), [a, c], 'the first provable id is the head; B is passed over');
    });
    assert.strictEqual(queue.readJob(root, b).fillSkips.count, 1);
  });

  test('an `all` impact on the head passes over a later candidate wider than the budget', () => {
    const root = mkRoot();
    const head = seedJob(root, 1, { tip: 'tipH', warm: allImpactFor('tipH') });
    const wide = seedJob(root, 2, { tip: 'tipW', warm: impactFor('tipW', ['t/1.js', 't/2.js', 't/3.js']) });
    const small = seedJob(root, 3, { tip: 'tipS', warm: impactFor('tipS', ['t/1.js']) });
    withEnv('LAND_WARM_MAX_TESTS', '2', () => {
      assert.deepStrictEqual(ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 2 })), [head, small]);
    });
    assert.strictEqual(queue.readJob(root, wide).fillSkips.count, 1);
  });

  test('an `all` candidate is passed over only when the drawn head exceeds the budget', () => {
    // A one-file head does not cover an `all` candidate. The third job keeps the rule active (three
    // candidates, two slots) so this is the overlap rule's own verdict, not the surplus test's.
    const root = mkRoot();
    const smallHead = seedJob(root, 1, { tip: 'tipS', warm: impactFor('tipS', ['t/1.js']) });
    const all = seedJob(root, 2, { tip: 'tipA', warm: allImpactFor('tipA') });
    const spare = seedJob(root, 3, { tip: 'tipZ', warm: impactFor('tipZ', ['t/9.js']) });
    withEnv('LAND_WARM_MAX_TESTS', '2', () => {
      assert.deepStrictEqual(ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 2 })), [smallHead, all],
        'a one-file head overlaps an `all` candidate by one, which is not over the budget');
    });
    assert.strictEqual(queue.readJob(root, all).fillSkips, undefined);
    assert.ok(spare);

    // …a three-file head does.
    const wideRoot = mkRoot();
    const wideHead = seedJob(wideRoot, 1, { tip: 'tipW', warm: impactFor('tipW', ['t/1.js', 't/2.js', 't/3.js']) });
    const all2 = seedJob(wideRoot, 2, { tip: 'tipA2', warm: allImpactFor('tipA2') });
    const spare2 = seedJob(wideRoot, 3, { tip: 'tipZ2', warm: impactFor('tipZ2', ['t/9.js']) });
    withEnv('LAND_WARM_MAX_TESTS', '2', () => {
      assert.deepStrictEqual(ids(queue.takeNextBatch(wideRoot, { targetTip: 'main-tip', window: 2 })), [wideHead, spare2]);
    });
    assert.strictEqual(queue.readJob(wideRoot, all2).fillSkips.count, 1);
  });
});

describe('the switches, the injected reader and the pure helpers', () => {
  test('FILL_BUDGET_DEFAULT is warm.js’s WARM_MAX_TESTS_DEFAULT', () => {
    assert.strictEqual(queueBatches.FILL_BUDGET_DEFAULT, warmLib.WARM_MAX_TESTS_DEFAULT);
    assert.strictEqual(queueBatches.FILL_BUDGET_DEFAULT, 200);
  });

  test('a malformed or out-of-range switch value reads as its default', () => {
    for (const raw of ['0', '-1', '2.5', 'abc', '', null]) {
      withEnv('LAND_WARM_MAX_TESTS', raw, () => assert.strictEqual(queueBatches.fillBudget(), 200, `LAND_WARM_MAX_TESTS=${JSON.stringify(raw)}`));
    }
    withEnv('LAND_WARM_MAX_TESTS', '7', () => assert.strictEqual(queueBatches.fillBudget(), 7));
    for (const raw of ['-1', '1.5', 'x', null]) {
      withEnv('LAND_FILL_SKIP_MAX', raw, () => assert.strictEqual(queueBatches.fillSkipMax(), 2, `LAND_FILL_SKIP_MAX=${JSON.stringify(raw)}`));
    }
    withEnv('LAND_FILL_SKIP_MAX', '0', () => assert.strictEqual(queueBatches.fillSkipMax(), 0));
    withEnv('LAND_FILL_SKIP_MAX', '5', () => assert.strictEqual(queueBatches.fillSkipMax(), 5));
    withEnv('LAND_FILL_BY_IMPACT', '0', () => assert.strictEqual(queueBatches.fillByImpact(), false));
    withEnv('LAND_FILL_BY_IMPACT', null, () => assert.strictEqual(queueBatches.fillByImpact(), true));
  });

  test('defaultImpactOf and overlap read the record exactly as the rule does', () => {
    assert.strictEqual(queueBatches.defaultImpactOf({ tip: 't' }), null, 'no record is unknown');
    assert.strictEqual(queueBatches.defaultImpactOf({ tip: 't', warm: { jobTip: 't' } }), null, 'no impact is unknown');
    assert.strictEqual(queueBatches.defaultImpactOf({ tip: 't', warm: { skipped: 'conflict', jobTip: 't' } }), null,
      'a skipped prediction measured nothing');
    assert.strictEqual(queueBatches.defaultImpactOf({ tip: 't', warm: { jobTip: 'other', impact: { all: true } } }), null,
      'a record bound to another tip is stale');
    assert.deepStrictEqual(queueBatches.defaultImpactOf({ tip: 't', warm: { jobTip: 't', impact: { all: true } } }), { all: true });
    const known = queueBatches.defaultImpactOf({ tip: 't', warm: { jobTip: 't', impact: { all: false, files: ['a', 'b'] } } });
    assert.strictEqual(known.all, false);
    assert.deepStrictEqual([...known.files], ['a', 'b']);
    assert.strictEqual(queueBatches.overlap(null, { all: true }), 0, 'unknown never overlaps');
    assert.strictEqual(queueBatches.overlap({ all: true }, null), 0);
    assert.strictEqual(queueBatches.overlap({ all: true }, { all: true }), Infinity);
    assert.strictEqual(queueBatches.overlap({ all: true }, { all: false, files: new Set(['a']) }), 1);
    assert.strictEqual(queueBatches.overlap({ all: false, files: new Set(['a', 'b']) }, { all: false, files: new Set(['b', 'c']) }), 1);
  });

  test('an injected impactOf is used even with the flag off; an explicit null disables the rule', () => {
    const sameImpact = () => ({ all: false, files: new Set(['t/x.js', 't/y.js']) });
    const root = mkRoot();
    const a = seedJob(root, 1);
    seedJob(root, 2);
    seedJob(root, 3);
    withEnv('LAND_FILL_BY_IMPACT', '0', () => withEnv('LAND_WARM_MAX_TESTS', '1', () => {
      assert.deepStrictEqual(ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 2, impactOf: sameImpact })), [a],
        'the injected reader wins over the flag');
    }));

    const plain = mkRoot();
    const first = seedJob(plain, 1);
    const second = seedJob(plain, 2);
    withEnv('LAND_WARM_MAX_TESTS', '1', () => {
      assert.deepStrictEqual(ids(queue.takeNextBatch(plain, { targetTip: 'main-tip', window: 2, impactOf: null })), [first, second]);
    });
  });
});

// ================================================================================================
// A QUARANTINE job lands ALONE
// ================================================================================================
//
// `chooseWindow` decides the draw's width before anything is marked `in_progress`. A quarantine commit
// is a one-row ledger change, so a quarantine head
// forces the window to 1, and a quarantine job that would otherwise be a NON-head member stops the
// window just before it, so it is the next draw's head and lands alone then.

describe('a quarantine job is never a batch member', () => {
  // A queued job through the real enqueue path. `kind: 'quarantine'` + `priority: 'urgent'` is exactly
  // what `buildQuarantineRecord` writes, so `sortOrder` puts it at the head.
  function enqueueJob(root, id, { kind, priority = 'normal', tip }) {
    queue.enqueue(root, {
      id, branch: `b-${id}`, tip, state: 'queued', title: `b-${id}`, priority, kind,
      submittedBy: { session: 'window-fill', kind: 'window-fill' },
      timestamps: { queued: queue.nowIso() },
    });
    return id;
  }

  function realCtx(w) {
    batchRunner.configure({ progress: () => {}, branchRef: (target) => `refs/heads/${target}`, delay: async () => {} });
    return { root: landingDir(w), common: path.join(w.repo, '.git'), cwd: w.repo };
  }

  test('a quarantine HEAD forces the window to 1 (it lands alone, never a batch member)', async () => {
    const w = mkWorld();
    const root = landingDir(w);
    const ctx = realCtx(w);
    seedWindow(w, 8); // a wide window, so the fill would otherwise draw a batch
    // Real tips, so the proven/cached fast-path probe can ask git about them if it is ever reached.
    const t1 = commitFile(w.repo, 'q1.txt', 'one\n', 'q1');
    const t2 = commitFile(w.repo, 'q2.txt', 'two\n', 'q2');
    enqueueJob(root, '000001', { kind: 'quarantine', priority: 'urgent', tip: t1 });
    enqueueJob(root, '000002', { tip: t2 }); // a normal job behind it
    assert.strictEqual(await batchRunner.chooseWindow(ctx, w.base), 1);
  });

  test('a quarantine job behind a normal head stops the window just before it', async () => {
    const w = mkWorld();
    const root = landingDir(w);
    const ctx = realCtx(w);
    seedWindow(w, 8);
    const t1 = commitFile(w.repo, 'q1.txt', 'one\n', 'q1');
    const t2 = commitFile(w.repo, 'q2.txt', 'two\n', 'q2');
    // `priority: 'high'` outranks the normal job, so the non-quarantine head is drawn first…
    enqueueJob(root, '000001', { kind: 'job', priority: 'high', tip: t1 });
    // …and the quarantine (normal rank here) sits at runnable[1]: the window must not reach it.
    enqueueJob(root, '000002', { kind: 'quarantine', tip: t2 });
    assert.strictEqual(await batchRunner.chooseWindow(ctx, w.base), 1);
  });

  test('with no quarantine in the draw the window still fills', async () => {
    const w = mkWorld();
    const root = landingDir(w);
    const ctx = realCtx(w);
    seedWindow(w, 8);
    const t1 = commitFile(w.repo, 'n1.txt', 'one\n', 'n1');
    const t2 = commitFile(w.repo, 'n2.txt', 'two\n', 'n2');
    enqueueJob(root, '000001', { kind: 'job', tip: t1 });
    enqueueJob(root, '000002', { kind: 'job', tip: t2 });
    assert.ok(await batchRunner.chooseWindow(ctx, w.base) > 1, 'no quarantine: the window is untouched');
  });
});
