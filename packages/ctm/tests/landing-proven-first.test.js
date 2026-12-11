'use strict';
// Acceptance: PROVEN FIRST — the PURE half. No runner, no gate, no train: a scratch landing root, jobs
// written through `queue.enqueue`, and the real `takeNextBatch` with the injected `provable`/`admitMax`
// options the drain loop builds in `lib/landing/batch-runner.js#takeOptions`.
//
// The contract this file pins, in its own words:
//   * with a predicate, the draw is EVERY runnable job the predicate names, in queue order, up to
//     `LAND_ADMIT_MAX` — the window does not bound it (a provable job behind an unproven head is drawn
//     FIRST, which is the stall the fix removes);
//   * with none drawn, the take is today's window take — head first, conflict-path previews skipped,
//     `kind: 'sync'` still at the head — and never a provable job (the window branch is reached only
//     when the provable set is empty);
//   * with no predicate injected at all (the flag off), nothing above exists and every line is the
//     earlier take.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const queue = require('../lib/landing/queue');
const proof = require('../lib/landing/proof');
const { loadTargetLandingConfig, gatesHash } = require('../lib/landing/config');
const batchRunner = require('../lib/landing/batch-runner');
const { createWorldRegistry } = require('./helpers/landing-world');

const { mkTmp, initRepo, runOk, cleanup, killChildren } = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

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

function mkRoot() {
  return mkTmp('landing-proven-first-');
}

// A queued job written through the real enqueue path (so the order is the canonical one). The id is
// zero-padded and increasing: arrival order to `sortOrder`.
function seedJob(root, index, { branch = `b${index}`, tip = `tip${index}`, ...extra } = {}) {
  const id = String(index).padStart(6, '0');
  queue.enqueue(root, {
    id,
    branch,
    tip,
    state: 'queued',
    title: branch,
    priority: 'normal',
    submittedBy: { session: 'proven-first', kind: 'proven-first' },
    timestamps: { queued: queue.nowIso() },
    ...extra,
  });
  return id;
}

const ids = (members) => members.map((member) => member.id);

// ================================================================================================
// The draw itself
// ================================================================================================

describe('the proven-first draw', () => {
  test('the draw is every provable job in the WHOLE queue, in queue order, ignoring the window', () => {
    const root = mkRoot();
    const all = [1, 2, 3, 4, 5].map((index) => seedJob(root, index));
    // Only the two jobs BEHIND the head are provable: today a window of 1 or 2 parks them behind the
    // head's gate — and, as a batch member, gates them with it.
    const provable = (job) => Boolean(job) && (job.id === all[3] || job.id === all[4]);
    assert.deepStrictEqual(ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1, provable, admitMax: 16 })), [all[3], all[4]]);
    // The two drawn members are the ones taken, and the unproven three are untouched in the queue.
    for (const id of all.slice(0, 3)) assert.strictEqual(queue.readJob(root, id).state, 'queued', id);
    for (const id of all.slice(3)) assert.strictEqual(queue.readJob(root, id).state, 'in_progress', id);
  });

  test('the draw is capped at LAND_ADMIT_MAX, and the cap is per take', () => {
    const root = mkRoot();
    const all = [1, 2, 3, 4, 5].map((index) => seedJob(root, index));
    const provable = () => true;
    const first = queue.takeNextBatch(root, { targetTip: 'main-tip', window: 8, provable, admitMax: 3 });
    assert.deepStrictEqual(ids(first), all.slice(0, 3), 'the first three, in queue order');
    for (const member of first) {
      queue.finishJob(root, member.id, {
        state: 'landed', reason: null, timestamps: { ...(member.timestamps || {}), landed: queue.nowIso() },
      });
    }
    assert.deepStrictEqual(ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 8, provable, admitMax: 3 })), all.slice(3), 'the rest on the next take');
  });

  test('a provable job whose precheck already knows its merge conflicts is never drawn', () => {
    const root = mkRoot();
    const all = [1, 2, 3].map((index) => seedJob(root, index, index === 2 ? { conflictPreview: { paths: ['count.txt'] } } : {}));
    const drawn = queue.takeNextBatch(root, {
      targetTip: 'main-tip', window: 8, provable: () => true, admitMax: 16,
    });
    assert.deepStrictEqual(ids(drawn), [all[0], all[2]], 'the conflicted job is skipped, never drawn to be admitted');
  });

  test('a draw of several members carries the batch record; a draw of one does not', () => {
    const root = mkRoot();
    const all = [1, 2].map((index) => seedJob(root, index));
    const two = queue.takeNextBatch(root, { targetTip: 'main-tip', window: 8, provable: () => true, admitMax: 16 });
    assert.strictEqual(two.length, 2);
    assert.ok(two[0].batch && typeof two[0].batch.id === 'string', 'a batch id, exactly as a window batch writes it');
    assert.deepStrictEqual(two[0].batch.members, all);
    assert.strictEqual(two[1].batch.id, two[0].batch.id, 'ONE batch for the draw');
    for (const member of two) {
      queue.finishJob(root, member.id, {
        state: 'landed', reason: null, timestamps: { ...(member.timestamps || {}), landed: queue.nowIso() },
      });
    }

    seedJob(root, 3);
    const single = queue.takeNextBatch(root, { targetTip: 'main-tip', window: 8, provable: () => true, admitMax: 16 });
    assert.strictEqual(single.length, 1);
    assert.strictEqual(single[0].batch, undefined, 'a singleton draw is today’s serial take, byte for byte');
  });
});

// ================================================================================================
// The fallback: no provable job means today's window take
// ================================================================================================

describe('with nothing provable, today’s window take', () => {
  test('an empty provable set draws the head, and the window beyond it', () => {
    const root = mkRoot();
    const all = [1, 2, 3].map((index) => seedJob(root, index));
    const none = () => false;
    const head = queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1, provable: none, admitMax: 16 });
    assert.deepStrictEqual(ids(head), [all[0]]);
    queue.finishJob(root, head[0].id, {
      state: 'landed', reason: null, timestamps: { ...(head[0].timestamps || {}), landed: queue.nowIso() },
    });
    assert.deepStrictEqual(ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 2, provable: none, admitMax: 16 })), [all[1], all[2]]);
  });

  test('the window still skips a member whose precheck knows its merge conflicts', () => {
    const root = mkRoot();
    const all = [1, 2, 3].map((index) => seedJob(root, index, index === 2 ? { conflictPreview: { paths: ['count.txt'] } } : {}));
    assert.deepStrictEqual(
      ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 2, provable: () => false, admitMax: 16 })),
      [all[0], all[2]],
    );
  });

  test('a `kind: \'sync\'` publish job keeps the head of the queue, drawn or not', () => {
    const root = mkRoot();
    const sync = seedJob(root, 1, { kind: 'sync', branch: 'origin-main', tip: 'publish-tip' });
    const all = [2, 3].map((index) => seedJob(root, index));
    // Nothing provable: the sync job is the head, exactly as `sortOrder` puts it.
    assert.strictEqual(ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1, provable: () => false, admitMax: 16 }))[0], sync);
    // And when a member job IS provable, the draw is that job alone — a publish job proves nothing, so
    // even a predicate that would say yes to it by kind cannot put it in an admission draw.
    const drawn = queue.takeNextBatch(root, {
      targetTip: 'main-tip', window: 1, provable: (job) => Boolean(job) && job.id === all[0], admitMax: 16,
    });
    assert.deepStrictEqual(ids(drawn), [all[0]], 'the publish job is not the draw');
  });

  test('no predicate injected is the earlier take, byte for byte', () => {
    const root = mkRoot();
    const all = [1, 2].map((index) => seedJob(root, index));
    const drawn = queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 });
    assert.deepStrictEqual(ids(drawn), [all[0]], 'the head, and only the head, with no predicate');
    assert.strictEqual(drawn[0].batch, undefined, 'no predicate: nothing about this take changed');
    assert.deepStrictEqual(ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 2 })), all, 'and the window still fills beyond it');
  });

  test('a window or ceiling that is not a positive integer never widens the draw past one', () => {
    const root = mkRoot();
    const all = [1, 2].map((index) => seedJob(root, index));
    for (const admitMax of [0, -3, 1.5, 'x', undefined, null]) {
      assert.strictEqual(queue.takeNextBatch(root, {
        targetTip: 'main-tip', window: 8, provable: () => true, admitMax,
      }).length, 1, `admitMax=${JSON.stringify(admitMax)}`);
    }
    assert.ok(all.length);
  });
});

// ================================================================================================
// The flag and the ceiling, as the drain loop builds them
// ================================================================================================

describe('the flag, the ceiling and the cheap predicate', () => {
  test('LAND_ADMIT_MAX is a positive integer, or the default 16', () => {
    for (const [raw, expected] of [['3', 3], ['1', 1], ['64', 64], ['0', 16], ['-2', 16], ['2.5', 16], ['abc', 16], ['', 16], [null, 16]]) {
      withEnv('LAND_ADMIT_MAX', raw, () => assert.strictEqual(batchRunner.admitMax(), expected, `LAND_ADMIT_MAX=${JSON.stringify(raw)}`));
    }
  });

  test('takeOptions is EMPTY with the flag off — today’s take, byte for byte', () => {
    // No repository is needed: the flag is read before any policy is, which is the point — with
    // `LAND_PROVEN_FIRST=0` the takeover reads no `.ctm.json` and injects nothing.
    const ctx = { root: mkRoot(), cwd: '/nonexistent' };
    withEnv('LAND_PROVEN_FIRST', '0', () => {
      assert.deepStrictEqual(batchRunner.takeOptions(ctx), {});
    });
    withEnv('LAND_PROVEN_FIRST', null, () => {
      assert.deepStrictEqual(batchRunner.takeOptions(ctx), {}, 'an unreadable policy injects nothing either');
    });
  });

  test('with the flag on, the predicate says yes only to a tip the proof store can vouch for', () => {
    const repo = mkTmp('landing-proven-first-repo-');
    initRepo(repo);
    fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
    fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({ landing: { target: 'main', mode: 'serial', guard: false } }, null, 2)}\n`);
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'base']);
    runOk(repo, ['checkout', '-q', '-b', 'b1']);
    fs.writeFileSync(path.join(repo, 'one.txt'), 'one\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'b1: one']);
    const tip = runOk(repo, ['rev-parse', 'HEAD']).trim();
    const parent = runOk(repo, ['rev-parse', 'HEAD^']).trim();
    runOk(repo, ['checkout', '-q', 'main']);
    runOk(repo, ['checkout', '-q', '-b', 'b2']);
    fs.writeFileSync(path.join(repo, 'two.txt'), 'two\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'b2: two']);
    const unproven = runOk(repo, ['rev-parse', 'HEAD']).trim();
    runOk(repo, ['checkout', '-q', 'main']);

    const root = mkRoot();
    const config = loadTargetLandingConfig(repo);
    // The proof the author's own commit gate writes: the tip's tree against its first parent's.
    proof.recordProof(root, {
      tree: runOk(repo, ['rev-parse', `${tip}^{tree}`]).trim(),
      planBaseTree: runOk(repo, ['rev-parse', `${parent}^{tree}`]).trim(),
      gatesHash: gatesHash(config.gates),
      verdict: 'PASS',
      commit: tip,
      source: 'commit',
      seconds: 1,
      at: new Date().toISOString(),
      logPath: path.join(root, 'pass.log'),
      selection: null,
    });

    // `LAND_FIRST=0`: this case pins the PROOF-gated predicate, and under land-first an unproven tip
    // is provable (its own file, tests/landing-land-first.test.js, covers that side).
    withEnv('LAND_FIRST', '0', () => withEnv('LAND_PROVEN_FIRST', null, () => {
      // `deps.branchRef` is the drain loop's own wiring (bin/land.js configures it); the predicate reads
      // the target ref through it.
      batchRunner.configure({ branchRef: (target) => `refs/heads/${target}` });
      const options = batchRunner.takeOptions({ root, cwd: repo });
      assert.strictEqual(options.admitMax, 16, 'the default ceiling');
      assert.strictEqual(typeof options.provable, 'function');
      assert.strictEqual(options.provable({ id: 'a', tip, kind: 'job' }), true, 'a proved tip IS provable');
      assert.strictEqual(options.provable({ id: 'b', tip: unproven, kind: 'job' }), false, 'a tip nobody proved is not');
      assert.strictEqual(options.provable({ id: 'c', tip, kind: 'sync' }), false, 'a publish job proves nothing');
      assert.strictEqual(options.provable({ id: 'd', kind: 'job' }), false, 'no tip, no proof');
      assert.strictEqual(options.provable(null), false, 'a job that vanished is not provable');
      assert.strictEqual(options.provable({ id: 'e', tip, kind: 'job', lintInconclusive: 2 }), false,
        'a proved tip whose admission lint was inconclusive twice goes to the gate-first window, not the draw');
    }));
  });
});
