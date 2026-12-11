'use strict';
const S = require('../state');
const pownerMerge = require('../parts/01-owner-merge');
const assert = require('node:assert');



// --- Check supersede -----------------
//
// Two owner merges in a row on the same target used to run two full gates at once, the older checking
// a tip the newer one already contains. These cases pin the fix: a newer merge supersedes an older
// check whose `to` it descends from, and `runMergeCheck` never overwrites a superseded check.

S.describe('owner-merge check supersede', () => {
  S.test('a newer merge supersedes an older check it contains — and only an ancestor', async () => {
    const world = pownerMerge.mkWorld('odm-6c-');
    // The older merge of `side` onto main: M1, with a live (pending) check.
    pownerMerge.checkout(world.repo, 'side');
    const first = pownerMerge.attest(world.repo, { branch: 'side', tip: world.side });
    const firstStart = pownerMerge.stubStart('/tmp/odm-check-6c-first');
    const r1 = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: first.id, now: S.NOW, startCheck: firstStart });
    assert.strictEqual(r1.exitCode, 0, JSON.stringify(r1.payload));
    const m1 = r1.payload.receipt.to;
    assert.strictEqual(pownerMerge.receiptOf(world.repo, first.id).check.state, 'pending');

    // A third, merged receipt whose tip is NOT an ancestor of the next merge's: it proves something
    // about a commit this merge says nothing about, so it must be left running.
    const unrelated = pownerMerge.seedMergedReceipt(world, { branch: 'clash', tip: world.clash, to: world.clash, dir: '/tmp/odm-check-6c-unrelated' });

    // The newer merge: `race` onto M1 → M2, which contains M1. A receipt is executed in the checkout
    // of the branch it names, so the fixture moves there first.
    pownerMerge.checkout(world.repo, 'race');
    const second = pownerMerge.attest(world.repo, { branch: 'race', tip: world.race });
    const secondStart = pownerMerge.stubStart('/tmp/odm-check-6c-second');
    const stopJob = pownerMerge.stubStop();
    const r2 = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: second.id, now: S.NOW, startCheck: secondStart, stopJob });
    assert.strictEqual(r2.exitCode, 0, JSON.stringify(r2.payload));
    const m2 = r2.payload.receipt.to;
    assert.notStrictEqual(m2, m1, 'the second merge moved the target');
    assert.strictEqual(pownerMerge.runGit(world.repo, ['merge-base', '--is-ancestor', m1, m2]).status, 0, 'M1 is an ancestor of M2');

    // The older check is superseded, and it says by whom — with its own job dir kept as evidence.
    const older = pownerMerge.receiptOf(world.repo, first.id);
    assert.strictEqual(older.check.state, 'superseded');
    assert.strictEqual(older.check.supersededBy, second.id);
    assert.strictEqual(older.check.dir, '/tmp/odm-check-6c-first', 'the superseded check keeps the dir of the job that was stopped');
    assert.strictEqual(older.check.at, new Date(S.NOW).toISOString());
    assert.strictEqual(older.state, 'merged', 'superseding a check never rewrites the merge');

    // ... and its job was stopped, with the reason naming the newer merge.
    assert.deepStrictEqual(stopJob.calls, [{
      dir: '/tmp/odm-check-6c-first',
      outcome: 'superseded',
      reason: `superseded by owner merge ${second.id}`,
    }]);

    // The unrelated receipt is untouched: still running, no supersede, no stop.
    const other = pownerMerge.receiptOf(world.repo, unrelated.id);
    assert.strictEqual(other.check.state, 'running');
    assert.strictEqual(other.check.supersededBy, undefined);
    assert.strictEqual(stopJob.calls.length, 1, 'only the ancestor check was stopped');

    // The new merge's own check is started as usual, and is NOT itself superseded.
    assert.strictEqual(secondStart.calls.length, 1);
    assert.strictEqual(r2.payload.receipt.check.state, 'pending');
    assert.strictEqual(r2.payload.receipt.check.dir, '/tmp/odm-check-6c-second');
    assert.strictEqual(r2.payload.receipt.supersedeError, undefined);

    // `land status` renders it: `check superseded` is what a reader sees.
    const text = pownerMerge.runLand(world.repo, ['status', '--repo', world.repo]);
    assert.strictEqual(text.status, 0, text.stderr);
    assert.match(text.stdout, new RegExp(`owner merge ${first.id}: merged side -> ${m1.slice(0, 12)} check superseded`));
  });

  S.test('a supersede that cannot run is recorded on the new receipt and never fails the merge', async () => {
    const world = pownerMerge.mkWorld('odm-6c-error-');
    pownerMerge.checkout(world.repo, 'side');
    const first = pownerMerge.attest(world.repo, { branch: 'side', tip: world.side });
    const r1 = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: first.id, now: S.NOW, startCheck: pownerMerge.stubStart('/tmp/odm-check-6c-e1') });
    assert.strictEqual(r1.exitCode, 0, JSON.stringify(r1.payload));

    pownerMerge.checkout(world.repo, 'race');
    const second = pownerMerge.attest(world.repo, { branch: 'race', tip: world.race });
    const stopJob = async () => { const error = new Error('no durable-job here'); error.code = 'check_stop_failed'; throw error; };
    const r2 = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: second.id, now: S.NOW, startCheck: pownerMerge.stubStart('/tmp/odm-check-6c-e2'), stopJob });

    assert.strictEqual(r2.exitCode, 0, 'the merge stands: a failed supersede is reported, never fatal');
    assert.strictEqual(r2.payload.ok, true);
    assert.strictEqual(r2.payload.receipt.supersedeError.code, 'check_stop_failed');
    assert.match(r2.payload.receipt.supersedeError.message, /no durable-job here/);
    assert.strictEqual(pownerMerge.receiptOf(world.repo, second.id).supersedeError.code, 'check_stop_failed');
    // Nothing was superseded on disk either — the stop failed before the rewrite.
    assert.strictEqual(pownerMerge.receiptOf(world.repo, first.id).check.state, 'pending');
  });

  S.test('a check superseded at entry never runs the gate and keeps its state', async () => {
    const world = pownerMerge.mkWorld('odm-6d-entry-');
    pownerMerge.checkout(world.repo, 'side');
    const { id } = pownerMerge.attest(world.repo, { branch: 'side', tip: world.side });
    const merged = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: id, now: S.NOW, startCheck: pownerMerge.stubStart('/tmp/odm-check-6d-entry') });
    assert.strictEqual(merged.exitCode, 0, JSON.stringify(merged.payload));

    // Superseded by a newer merge that landed while this check's job was still queued/starting.
    const current = pownerMerge.receiptOf(world.repo, id);
    S.ownerMerge.writeReceipt(S.commonDir(world.repo), {
      ...current,
      check: { state: 'superseded', dir: current.check.dir, supersededBy: 'om-0000000000000002', at: new Date(S.NOW).toISOString() },
    });

    let gateCalls = 0;
    const result = await S.ownerMerge.runMergeCheck({
      cwd: world.repo,
      receiptId: id,
      now: S.NOW,
      runGate: async () => { gateCalls += 1; return { exitCode: 0, output: 'all good\n' }; },
    });
    assert.strictEqual(gateCalls, 0, 'a superseded check never runs a gate');
    assert.strictEqual(result.exitCode, 1, 'the refusal code: EXIT.refused');
    assert.strictEqual(result.payload.ok, false);
    assert.strictEqual(result.payload.error, 'superseded');
    const kept = pownerMerge.receiptOf(world.repo, id);
    assert.strictEqual(kept.check.state, 'superseded');
    assert.strictEqual(kept.check.supersededBy, 'om-0000000000000002');
    assert.strictEqual(kept.check.dir, '/tmp/odm-check-6d-entry', 'the check is exactly what supersede left');
  });

  S.test('a check superseded WHILE its gate runs keeps superseded over the verdict', async () => {
    const world = pownerMerge.mkWorld('odm-6d-mid-');
    pownerMerge.checkout(world.repo, 'side');
    const { id } = pownerMerge.attest(world.repo, { branch: 'side', tip: world.side });
    const merged = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: id, now: S.NOW, startCheck: pownerMerge.stubStart('/tmp/odm-check-6d-mid') });
    assert.strictEqual(merged.exitCode, 0, JSON.stringify(merged.payload));

    // A gate that PASSES, but whose receipt is superseded before it returns — the exact race the
    // supersede rewrites into the stop's wake-up.
    const supersedeMidRun = async () => {
      const current = pownerMerge.receiptOf(world.repo, id);
      assert.strictEqual(current.check.state, 'running', 'the check is running while the gate runs');
      S.ownerMerge.writeReceipt(S.commonDir(world.repo), {
        ...current,
        check: { ...current.check, state: 'superseded', supersededBy: 'om-0000000000000003', at: new Date(S.NOW).toISOString() },
      });
      return { exitCode: 0, output: 'all good\n' };
    };
    const passed = await S.ownerMerge.runMergeCheck({ cwd: world.repo, receiptId: id, now: S.NOW, runGate: supersedeMidRun });
    assert.strictEqual(passed.exitCode, 1, 'the older run does not report a pass for a superseded check');
    assert.strictEqual(passed.payload.error, 'superseded');
    const afterPass = pownerMerge.receiptOf(world.repo, id);
    assert.strictEqual(afterPass.check.state, 'superseded', 'the verdict never overwrote superseded');
    assert.strictEqual(afterPass.check.supersededBy, 'om-0000000000000003');

    // The same guard on the `skipped` path: a gate that THROWS after the supersede must not write
    // `skipped` over it either.
    S.ownerMerge.writeReceipt(S.commonDir(world.repo), {
      ...afterPass,
      check: { state: 'running', dir: afterPass.check.dir, log: null, failedPhases: [] },
    });
    const failedRun = await S.ownerMerge.runMergeCheck({
      cwd: world.repo,
      receiptId: id,
      now: S.NOW,
      runGate: async () => {
        const current = pownerMerge.receiptOf(world.repo, id);
        S.ownerMerge.writeReceipt(S.commonDir(world.repo), { ...current, check: { ...current.check, state: 'superseded', supersededBy: 'om-0000000000000004' } });
        throw new Error('the gate could not start');
      },
    });
    assert.strictEqual(failedRun.exitCode, 1);
    assert.strictEqual(failedRun.payload.error, 'superseded');
    const afterThrow = pownerMerge.receiptOf(world.repo, id);
    assert.strictEqual(afterThrow.check.state, 'superseded');
    assert.strictEqual(afterThrow.check.supersededBy, 'om-0000000000000004');
    assert.strictEqual(afterThrow.check.error, undefined, 'the skipped error was not written over superseded');
  });
});