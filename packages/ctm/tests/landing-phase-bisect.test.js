'use strict';
// C7b (rule: main stays green): the phase-bisect
// module's acceptance story. Two halves, exactly as `lib/landing/phase-bisect.js` splits them:
//   * the PURE search (`planNext`/`decide`) as a table;
//   * the SWEEP (`sweepPhaseBisects`) over a scratch repository (`tests/helpers/landing-world.js#mkWorld`)
//     with `runPhase`/`buildRevert`/`enqueueRevert` INJECTED — no gate, no queue job, no real landing.
//
// Tier: unit. The probes are a scripted fake; the only git the file exercises is the first-parent chain
// the sweep reads, on a scratch repo under os.tmpdir().

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const queue = require('../lib/landing/queue');
const failureIdentity = require('../lib/landing/failure-identity');
const phaseBisect = require('../lib/landing/phase-bisect');
// The two helpers `defaultRunPhase` uses to place its scratch worktree — the test names the SAME path so
// a case can plant a leftover directory where the probe will look.
const train = require('../lib/landing/train');
const { commonDir } = require('../lib/landing/git');
const { shortSha } = require('../lib/landing/fence-status');

const {
  mkWorld, commitFile, landingDir, metricLines, worktreeNames, runOk, cleanup, killChildren,
} = require('./helpers/landing-world').createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// The one identityKey spelling every reader uses (`<kind>\0<phase>\0<key>`).
function phaseKey(phase) {
  return failureIdentity.identityKey({ kind: 'phase', phase, key: phase });
}

// A pending `never_block` row, exactly as `never-block-settle.js#settle` writes it (C7b).
function writePendingRow(root, { identityKey, phase, base, tip, at }) {
  queue.appendMetric(root, {
    event: 'never_block',
    target: 'main',
    verifierTip: tip,
    base,
    action: 'fix_forward',
    reason: 'main_red',
    bisect: { state: 'pending', phase, identityKey, base, tip },
    at: at || new Date().toISOString(),
  });
}

// ── the PURE search ──────────────────────────────────────────────────────────────────────────────

// Drive `decide`/`planNext` with a scripted `passes(index)` predicate and collect the probe order.
function search(commits, passes) {
  const results = [];
  let tipOk = null;
  let validatedOk = null;
  const order = [];
  for (let guard = 0; guard < 64; guard += 1) {
    const verdict = phaseBisect.decide({ commits, results, validatedOk, tipOk });
    if (verdict.kind !== 'pending') return { verdict, order };
    const next = verdict.next;
    if (next.base) {
      order.push('BASE');
      validatedOk = passes('BASE', false) === true;
      results.push({ sha: 'BASE', ok: validatedOk, validated: true });
      continue;
    }
    order.push(`${next.index}${next.confirm ? '*' : ''}`);
    const ok = passes(next.index, Boolean(next.confirm)) === true;
    results.push({ sha: next.sha, ok, ...(next.confirm ? { confirm: true } : {}) });
    if (next.tip) tipOk = ok;
  }
  throw new Error('the search did not terminate');
}

const SIX = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'];

describe('pure core — planNext probe order', () => {
  test('halves the window: the first probe is the tip, then the midpoint of (validated, tip]', () => {
    assert.deepStrictEqual(phaseBisect.planNext({ commits: SIX, results: [] }), { sha: 'c2', index: 2 });
    // A single commit has nothing to halve.
    assert.strictEqual(phaseBisect.planNext({ commits: ['c0'], results: [] }), null);
    // The tip probe recorded, midpoint moves to the lower half.
    assert.deepStrictEqual(
      phaseBisect.planNext({ commits: SIX, results: [{ sha: 'c2', ok: false }] }),
      { sha: 'c0', index: 0 },
    );
  });
});

describe('pure core — decide', () => {
  test('monotonic range: the first failing commit is the culprit, after one confirm', () => {
    const { verdict, order } = search(SIX, (index) => index !== 'BASE' && index < 2);
    assert.deepStrictEqual(verdict, { kind: 'culprit', commit: 'c2', index: 2 });
    // tip, then the halving, then the ONE confirm rerun of c2.
    assert.strictEqual(order.length, 5, order.join(','));
    assert.strictEqual(order[order.length - 1], '2*', 'the candidate is confirmed once');
  });

  test('a flake on the confirm is non_monotonic, never a culprit', () => {
    // c2 fails on the first probe and passes on the confirm.
    const { verdict } = search(SIX, (index, confirm) => (index === 'BASE' ? true : (index === 2 ? confirm : index < 2)));
    assert.deepStrictEqual(verdict, { kind: 'residual', reason: 'non_monotonic' });
  });

  test('the phase passes at the tip → not_reproduced', () => {
    const { verdict } = search(SIX, () => true);
    assert.deepStrictEqual(verdict, { kind: 'residual', reason: 'not_reproduced' });
  });

  test('the phase already fails at validated → fails_at_validated', () => {
    const { verdict } = search(SIX, () => false);
    assert.deepStrictEqual(verdict, { kind: 'residual', reason: 'fails_at_validated' });
  });

  test('the FIRST commit can be the culprit when validated passes', () => {
    const { verdict } = search(SIX, (index) => (index === 'BASE' ? true : index < 0));
    assert.deepStrictEqual(verdict, { kind: 'culprit', commit: 'c0', index: 0 });
  });

  test('a one-commit range is single_commit', () => {
    assert.deepStrictEqual(
      phaseBisect.decide({ commits: ['c0'], results: [], tipOk: false }),
      { kind: 'residual', reason: 'single_commit' },
    );
  });
});

// ── the SWEEP ────────────────────────────────────────────────────────────────────────────────────

// A scratch world whose main chain is `count` commits past base; returns the tips oldest-first.
function chain(count) {
  const world = mkWorld();
  const tips = [];
  for (let index = 0; index < count; index += 1) {
    tips.push(commitFile(world.repo, 'chain.txt', `run ${index}\n`, `c${index}`));
  }
  return { world, tips };
}

function stubRevert(calls) {
  return {
    buildRevert: async (workdir, opts) => {
      calls.buildRevert.push(opts.commit);
      return { ok: true, commit: 'f'.repeat(40), ref: 'refs/heads/land-revert/x', branch: 'land-revert/x', tree: 'a'.repeat(40) };
    },
    enqueueRevert: (root, workdir, opts) => {
      calls.enqueueRevert.push(opts.culpritCommit);
      return { id: 'job-revert' };
    },
  };
}

// The scratch worktree `defaultRunPhase` mints for `commit` — its own path formula, so a case can plant
// a leftover directory exactly where the probe will look.
function probeDir(world, commit) {
  return path.join(train.trainsRoot(world.repo, commonDir(world.repo)).dir, `land-bisect-${shortSha(commit)}`);
}

describe('sweepPhaseBisects — a culprit is handed to the existing auto-revert', () => {
  test('names the first failing commit and writes a culprit row', async () => {
    const { world, tips } = chain(3); // base..tip = c0, c1, c2
    const phase = 'ctm-tests';
    const identityKey = phaseKey(phase);
    writePendingRow(landingDir(world), { identityKey, phase, base: world.base, tip: tips[2] });

    const calls = { buildRevert: [], enqueueRevert: [] };
    const probeOrder = [];
    const deps = {
      runPhase: async ({ commit }) => {
        probeOrder.push(commit);
        return { ok: commit === tips[0] }; // c0 green, c1/c2 red
      },
      ...stubRevert(calls),
    };

    const out = await phaseBisect.sweepPhaseBisects({
      root: landingDir(world), cwd: world.repo, target: 'main', targetTip: tips[2], deps,
    });

    assert.strictEqual(out.culprits.length, 1, JSON.stringify(out));
    assert.strictEqual(out.culprits[0].commit, tips[1]);
    assert.deepStrictEqual(calls.buildRevert, [tips[1]]);
    assert.deepStrictEqual(calls.enqueueRevert, [tips[1]]);
    // The tip is probed first, and the culprit is confirmed (probed twice).
    assert.strictEqual(probeOrder[0], tips[2]);
    assert.strictEqual(probeOrder.filter((sha) => sha === tips[1]).length, 2);

    const rows = metricLines(world).filter((line) => line.event === 'never_block' && line.bisect);
    const culpritRows = rows.filter((line) => line.bisect.state === 'culprit');
    assert.strictEqual(culpritRows.length, 1, JSON.stringify(rows));
    assert.strictEqual(culpritRows[0].action, 'revert');
    assert.strictEqual(culpritRows[0].reason, 'bisect_culprit');
    assert.strictEqual(culpritRows[0].bisect.commit, tips[1]);
    assert.strictEqual(culpritRows[0].bisect.identityKey, identityKey);
  });

  test('the FIRST commit is blamed against the validated base, never `<base>^`', async () => {
    const { world, tips } = chain(3); // base..tip = c0, c1, c2
    const phase = 'ctm-tests';
    writePendingRow(landingDir(world), { identityKey: phaseKey(phase), phase, base: world.base, tip: tips[2] });

    const calls = { buildRevert: [], enqueueRevert: [] };
    const probes = [];
    const deps = {
      runPhase: async ({ commit, parent, validated }) => {
        probes.push({ commit, parent, validated: Boolean(validated) });
        return { ok: commit === world.base }; // only the validated base is green
      },
      ...stubRevert(calls),
    };

    const out = await phaseBisect.sweepPhaseBisects({
      root: landingDir(world), cwd: world.repo, target: 'main', targetTip: tips[2], deps,
    });

    assert.strictEqual(out.culprits.length, 1, JSON.stringify(out));
    assert.strictEqual(out.culprits[0].commit, tips[0], 'the first commit is the culprit');
    // Fix A: commits[0]'s predecessor IS the validated base (the range is base..tip, base excluded) —
    // never `${base}^`. Both the primary probe and its confirm (with the same commit) name it.
    const firstProbes = probes.filter((entry) => entry.commit === tips[0]);
    assert.ok(firstProbes.length >= 1, JSON.stringify(probes));
    assert.ok(firstProbes.every((entry) => entry.parent === world.base), JSON.stringify(firstProbes));
    // The validated probe still looks one commit PAST the base.
    const validated = probes.filter((entry) => entry.validated);
    assert.strictEqual(validated.length, 1, JSON.stringify(probes));
    assert.strictEqual(validated[0].commit, world.base);
    assert.strictEqual(validated[0].parent, `${world.base}^`);
  });

  test('a second sweep is a no-op (the outcome row makes it idempotent)', async () => {
    const { world, tips } = chain(3);
    const phase = 'ctm-tests';
    writePendingRow(landingDir(world), { identityKey: phaseKey(phase), phase, base: world.base, tip: tips[2] });
    const calls = { buildRevert: [], enqueueRevert: [] };
    const deps = { runPhase: async ({ commit }) => ({ ok: commit === tips[0] }), ...stubRevert(calls) };
    const args = { root: landingDir(world), cwd: world.repo, target: 'main', targetTip: tips[2], deps };

    await phaseBisect.sweepPhaseBisects(args);
    const second = await phaseBisect.sweepPhaseBisects(args);
    assert.strictEqual(second.scanned, 0, JSON.stringify(second));
    assert.strictEqual(second.culprits.length, 0);
    assert.strictEqual(calls.buildRevert.length, 1, 'the revert is not enqueued twice');
  });
});

describe('sweepPhaseBisects — a residual falls back to fix_forward, never a revert', () => {
  test('a range that is red at validated writes a residual row and no revert', async () => {
    const { world, tips } = chain(3);
    const phase = 'ctm-tests';
    writePendingRow(landingDir(world), { identityKey: phaseKey(phase), phase, base: world.base, tip: tips[2] });

    const calls = { buildRevert: [], enqueueRevert: [] };
    const deps = { runPhase: async () => ({ ok: false }), ...stubRevert(calls) };

    const out = await phaseBisect.sweepPhaseBisects({
      root: landingDir(world), cwd: world.repo, target: 'main', targetTip: tips[2], deps,
    });

    assert.strictEqual(out.culprits.length, 0);
    assert.strictEqual(out.residuals.length, 1, JSON.stringify(out));
    assert.strictEqual(out.residuals[0].reason, 'fails_at_validated');
    assert.deepStrictEqual(calls.buildRevert, [], 'no revert is built for a residual');
    assert.deepStrictEqual(calls.enqueueRevert, []);

    const row = metricLines(world).find((line) => line.event === 'never_block' && line.bisect && line.bisect.state === 'residual');
    assert.ok(row, 'a residual row is written');
    assert.strictEqual(row.action, 'fix_forward');
    assert.strictEqual(row.reason, 'bisect_residual');
    assert.strictEqual(row.bisect.reason, 'fails_at_validated');
  });

  test('a phase green at the tip is not_reproduced', async () => {
    const { world, tips } = chain(3);
    const phase = 'ctm-tests';
    writePendingRow(landingDir(world), { identityKey: phaseKey(phase), phase, base: world.base, tip: tips[2] });
    const deps = { runPhase: async () => ({ ok: true }) };
    const out = await phaseBisect.sweepPhaseBisects({
      root: landingDir(world), cwd: world.repo, target: 'main', targetTip: tips[2], deps,
    });
    assert.strictEqual(out.residuals[0].reason, 'not_reproduced');
  });

  test('LAND_PHASE_BISECT=0 disables the sweep', async () => {
    const { world, tips } = chain(3);
    const phase = 'ctm-tests';
    writePendingRow(landingDir(world), { identityKey: phaseKey(phase), phase, base: world.base, tip: tips[2] });
    let probes = 0;
    const deps = { runPhase: async () => { probes += 1; return { ok: false }; } };
    const prev = process.env[phaseBisect.KNOB_ENABLED];
    process.env[phaseBisect.KNOB_ENABLED] = '0';
    try {
      const out = await phaseBisect.sweepPhaseBisects({
        root: landingDir(world), cwd: world.repo, target: 'main', targetTip: tips[2], deps,
      });
      assert.strictEqual(out.scanned, 0);
      assert.strictEqual(probes, 0, 'no probe runs when the sweep is off');
    } finally {
      if (prev === undefined) delete process.env[phaseBisect.KNOB_ENABLED];
      else process.env[phaseBisect.KNOB_ENABLED] = prev;
    }
  });

  test('a stale red (tip moved on and verify PASSed) is skipped', async () => {
    const { world, tips } = chain(3);
    const phase = 'ctm-tests';
    writePendingRow(landingDir(world), {
      identityKey: phaseKey(phase), phase, base: world.base, tip: tips[2], at: '2026-01-01T00:00:00.000Z',
    });
    // A later verify row, on a moved tip, recorded a PASS.
    queue.appendMetric(landingDir(world), {
      event: 'verify', target: 'main', tip: tips[1], verdict: 'PASS', at: '2026-01-01T01:00:00.000Z',
    });
    let probes = 0;
    const deps = { runPhase: async () => { probes += 1; return { ok: false }; } };
    const out = await phaseBisect.sweepPhaseBisects({
      root: landingDir(world), cwd: world.repo, target: 'main', targetTip: tips[1], deps,
    });
    assert.strictEqual(probes, 0, 'a stale red is not probed');
    assert.ok(out.skipped.some((entry) => entry.reason === phaseBisect.SKIP_REASON.STALE), JSON.stringify(out.skipped));
  });

  test('a probe that TIMES OUT is a residual `unrunnable`, never a revert', async () => {
    const { world, tips } = chain(3);
    const phase = 'ctm-tests';
    writePendingRow(landingDir(world), { identityKey: phaseKey(phase), phase, base: world.base, tip: tips[2] });
    const calls = { buildRevert: [], enqueueRevert: [] };
    // No `runPhase` injected: the sweep drives the REAL `defaultRunPhase`, whose low-level `exec` seam
    // reports a timeout. Fix B is what turns that into `unrunnable` instead of a red.
    const deps = { exec: async () => ({ status: null, timedOut: true }), ...stubRevert(calls) };

    const out = await phaseBisect.sweepPhaseBisects({
      root: landingDir(world), cwd: world.repo, target: 'main', targetTip: tips[2], deps,
    });

    assert.strictEqual(out.culprits.length, 0, JSON.stringify(out));
    assert.strictEqual(out.residuals.length, 1, JSON.stringify(out));
    assert.strictEqual(out.residuals[0].reason, 'unrunnable');
    assert.deepStrictEqual(calls.buildRevert, [], 'a timed-out probe never blames a commit');
    assert.deepStrictEqual(calls.enqueueRevert, []);

    const row = metricLines(world).find((line) => line.event === 'never_block' && line.bisect && line.bisect.state === 'residual');
    assert.ok(row, 'a residual row is written');
    assert.strictEqual(row.action, 'fix_forward');
    assert.strictEqual(row.bisect.reason, 'unrunnable');
  });
});

describe('defaultRunPhase — the scratch worktree never survives a probe', () => {
  test('the worktree is removed even when the probe throws', async () => {
    const { world } = chain(1);
    assert.deepStrictEqual(worktreeNames(world).filter((name) => name.startsWith('land-bisect-')), []);
    const boom = () => { throw new Error('probe exploded'); };
    await assert.rejects(
      () => phaseBisect.defaultRunPhase({
        phase: 'ctm-tests', commit: world.base, parent: `${world.base}^`, repo: world.repo, exec: boom,
      }),
      /probe exploded/,
    );
    assert.deepStrictEqual(
      worktreeNames(world).filter((name) => name.startsWith('land-bisect-')),
      [],
      'the scratch worktree is gone',
    );
  });

  test('an INCOMPLETE probe (timeout / abort / no status) is unrunnable, never a red', async () => {
    const { world } = chain(1);
    // Fix B: a probe killed by the clock or a signal says nothing about the phase — counting it as a
    // FAIL could blame an innocent commit, so every one of these is `unrunnable`.
    const cases = [
      { status: null, timedOut: true },
      { status: null, aborted: true },
      { status: null },
      { status: undefined },
      null,
    ];
    for (const probed of cases) {
      const result = await phaseBisect.defaultRunPhase({
        phase: 'ctm-tests', commit: world.base, parent: `${world.base}^`, repo: world.repo,
        exec: async () => probed,
      });
      assert.strictEqual(result.ok, false, JSON.stringify(probed));
      assert.strictEqual(result.unrunnable, true, JSON.stringify(probed));
      assert.strictEqual(result.detail, 'probe_incomplete', JSON.stringify(probed));
    }
    assert.deepStrictEqual(worktreeNames(world).filter((name) => name.startsWith('land-bisect-')), []);
  });

  test('a leftover land-bisect-* directory from a crashed probe is reaped, not fatal', async () => {
    const { world } = chain(1);
    // Fix C: a probe that died between its `worktree add` and its `finally` leaves the directory behind;
    // the next probe must reap it before adding, or the add fails. Two crashed shapes: a bare directory
    // (the add never landed) and a REGISTERED, LOCKED worktree (the add landed and the probe died before
    // its `finally` — the case `worktree remove --force --force` has to win).
    for (const kind of ['bare-dir', 'registered-worktree']) {
      const dir = probeDir(world, world.base);
      if (kind === 'bare-dir') {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'stale.txt'), 'leftover from a crashed probe\n');
      } else {
        runOk(world.repo, ['worktree', 'add', '--detach', '--lock', '--reason', 'crashed probe', dir, world.base]);
      }

      const result = await phaseBisect.defaultRunPhase({
        phase: 'ctm-tests', commit: world.base, parent: `${world.base}^`, repo: world.repo,
        exec: async () => ({ status: 0 }),
      });

      assert.strictEqual(result.ok, true, `${kind}: the probe ran despite the leftover`);
      assert.strictEqual(fs.existsSync(dir), false, `${kind}: the leftover directory is gone`);
      assert.deepStrictEqual(
        worktreeNames(world).filter((name) => name.startsWith('land-bisect-')),
        [],
        `${kind}: no scratch worktree survives`,
      );
    }
  });

  test('a gate that refuses --only-phase is unrunnable, not a red', async () => {
    const { world } = chain(1);
    const usage = () => ({ status: 2, stdout: '', stderr: 'usage: tools/test-gate.sh [--commit] ...' });
    const result = await phaseBisect.defaultRunPhase({
      phase: 'ctm-tests', commit: world.base, parent: `${world.base}^`, repo: world.repo, exec: usage,
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.unrunnable, true);
    assert.deepStrictEqual(worktreeNames(world).filter((name) => name.startsWith('land-bisect-')), []);
  });
});

// ── the WIRING ───────────────────────────────────────────────────────────────────────────────────
//
// The sweep is only worth anything if the runner's once-per-run advisory pass reaches it. That pass is
// `batch-reconcile.js#sweepBlockedContained` (called by `bin/land.js`'s drain loop, which this file must
// not grow); its `deps` are module-level and `configure()` mutates them, so the case restores them in a
// `finally` exactly as the sibling wiring cases do.

describe('wiring — sweepBlockedContained carries the phase-bisect sweep', () => {
  test('the advisory pass reports the phase-bisect result (empty, with nothing pending)', async () => {
    const world = mkWorld();
    const batchReconcile = require('../lib/landing/batch-reconcile');
    const lines = [];
    let result;
    try {
      batchReconcile.configure({
        progress: (line) => lines.push(line),
        branchRef: (target) => `refs/heads/${target}`,
        submitterWorkdir: () => world.repo,
      });
      result = await batchReconcile.sweepBlockedContained({ root: landingDir(world), cwd: world.repo });
    } finally {
      batchReconcile.configure({});
    }
    assert.ok(result.phaseBisect, 'the advisory pass reports the phase-bisect sweep result');
    assert.deepStrictEqual(result.phaseBisect, { culprits: [], residuals: [], skipped: [], scanned: 0 });
    // Nothing was marked, so the sweep says nothing — no progress line claims a bisect that never ran.
    assert.ok(!lines.some((line) => /bisected \d+ phase red/.test(line)), JSON.stringify(lines));
  });

  test('an unresolved target tip still carries the field on the early return', async () => {
    const world = mkWorld();
    const batchReconcile = require('../lib/landing/batch-reconcile');
    try {
      batchReconcile.configure({
        progress: () => {},
        branchRef: () => 'refs/heads/does-not-exist',
        submitterWorkdir: () => world.repo,
      });
      const result = await batchReconcile.sweepBlockedContained({ root: landingDir(world), cwd: world.repo });
      // The early-return shape is `emptyAdvisory()` (the sibling sweeps' convention): the field is always
      // present, and `scanned: 0` is the honest "nothing was looked at".
      assert.ok(result.phaseBisect, 'the early return still carries the field');
      assert.strictEqual(result.phaseBisect.scanned, 0);
    } finally {
      batchReconcile.configure({});
    }
  });
});
