'use strict';
// THE RELEASE FENCE'S VERDICT IS A FUNCTION OF (CODE, V), NOT OF V ALONE.
//
// The release guard is loaded with a LAZY `require` (`lib/landing/gate.js#loadReleaseGuard`), so a
// long-running process can hold an OLD copy of the guard in its module cache. Because
// `lib/landing/queue-holds.js#releaseFenceHolds` only re-measured a fence hold when V
// (`refs/landing/validated/main`) had MOVED, a hold taken by older code stood until V moved again: a
// release the CURRENT guard accepts stayed refused.
//
// The fix pinned here: a fence hold records the landing-code revision of the runner that wrote it
// (`job.runnerCodeRev` — the take's own field, written by `queue-batches.js`), and the sweep re-measures
// when the runner's code fingerprint says the hold predates it. The comparison is the runner's ONE
// revision rule (`lib/landing/runner-code.js#shouldHandOff`, which also covers the
// guard); it arrives here as the late-bound seam `holdPredatesRunnerCode`, exactly like the refusal rule
// — `queue-holds.js` may not require `runner-code.js` (it pulls `runtime-pin` -> the gate closure into
// every test that reaches the queue).
//
// The four properties, and why each is here:
//   (1) the code arm releases a hold whose recorded revision is the runner's OLD one, with V standing
//       still;
//   (2) with the rule unwired (a bare test, a tool, a boot the runner never reached) NOTHING is
//       re-measured, so the pre behaviour is byte-for-byte intact;
//   (3) a rule that cannot answer never releases: an unmeasurable fence is not evidence;
//   (4) the production wiring, read off the runner's own boot module, is the real rule: it says "no" when
//       either revision is unknown, and a checkout that carries no landing code answers "cannot tell".
//
// A SCRATCH repository under os.tmpdir() only (tests/helpers/landing-world.js: own identity, host git
// config off, temp dirs, teardown). Pure logic over that fixture — no child server, no runner process —
// so this file belongs in `tests/`, beside landing-holds.test.js.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');

const { createWorldRegistry } = require('./helpers/landing-world');
const queue = require('../lib/landing/queue');
const queueHolds = require('../lib/landing/queue-holds');

// The runner's boot: requiring it installs the release fence's seams (`batch-runner/init/01.js`), which
// is what property (4) reads. Loaded FIRST, before any case below overrides a seam.
require('../lib/landing/batch-runner');
// A SNAPSHOT of the holder, not the holder itself: `setQueueOwnedSeams` returns the live object, and the
// cases below override individual seams as they run.
const WIRED = { ...queue.setQueueOwnedSeams() };

const world = createWorldRegistry();

// The revision a hold written by the runner that loaded the OLD guard would carry. It is only ever
// COMPARED, never parsed — the rule that compares it is `runner-code.js#shouldHandOff`.
const OLD_REV = 'lib-tree:cli-blob:old-guard-blob';
const ENTRY = 'tests/quarantine.json: tests/red.test.js :: a fenced case';
const LEDGER = 'tests/quarantine.json';

after(async () => {
  // The seams are process-global; a case below that overrode one clears it here (never a bare `null`
  // left for a sibling file — the runner resets in its own boot).
  queue.setQueueOwnedSeams({ refusalForMember: null, holdPredatesRunnerCode: null });
  await world.cleanup();
});

// One scratch world with a held release-fence job: the target still quarantines the row (so the fence has
// something to refuse), V is exactly what the hold recorded (so the V arm cannot fire), and the job
// carries the OLD runner's code revision.
function heldFenceJob(id) {
  const w = world.mkWorld();
  const root = world.landingDir(w);
  world.seedJob(w, { id, branch: id, tip: w.base, session: `session-${id}` });
  world.runOk(w.repo, ['update-ref', 'refs/landing/validated/main', w.base]);
  queue.updateJob(root, id, { runnerCodeRev: OLD_REV });
  queue.holdJob(root, id, {
    reason: queueHolds.HOLD_REASON_QUARANTINE_RELEASE,
    base: w.base,
    paths: [LEDGER],
    failing: [LEDGER],
    quarantineRelease: { v: w.base, entries: [ENTRY] },
    by: 'quarantine_release_fence',
    rerun: 'the fence refused this release',
    evidence: {},
  });
  return { w, root, held: queue.readJob(root, id) };
}

function holdOf(w, id) {
  const job = world.jobById(w, id);
  return job && job.hold ? job : null;
}

describe('a fence hold written by older landing code is re-measured while V stands still', () => {
  test('(1) the code arm releases the hold: V has not moved, but the code that wrote it is not this runner', () => {
    const { w, root, held } = heldFenceJob('code-1');
    assert.strictEqual(held.hold.quarantineRelease.v, w.base, 'the hold records the V it was measured against');
    assert.strictEqual(held.runnerCodeRev, OLD_REV, 'and the take recorded the runner that wrote it');

    const calls = [];
    const measure = (args) => { calls.push(args); return { base: null, reason: null, unmeasured: false }; };
    queue.setQueueOwnedSeams({ refusalForMember: measure, holdPredatesRunnerCode: () => true });
    // The production call site: the drain's own sweep, inside the take's mutex. A fence release is never
    // counted by the queue-owned return value, so 0 here means "the hold was released by the fence".
    assert.strictEqual(queue.releaseQueueOwnedHolds(root, w.base), 0);
    assert.deepStrictEqual(calls, [{ cwd: w.repo, target: 'main', tip: w.base }], 're-measured ONCE, against the job own tip and target');
    const after = world.jobById(w, 'code-1');
    assert.ok(!after.hold, 'released — the job is runnable again, in place');
    assert.strictEqual(after.state, 'queued', 'released, never killed');
    assert.strictEqual(after.holdHistory[after.holdHistory.length - 1].how, 'fence_cleared');
  });

  test('(2) unwired — or answered "no" — the hold stands and nothing is re-measured', () => {
    const { w, root } = heldFenceJob('code-2');
    const calls = [];
    const measure = (args) => { calls.push(args); return { base: null, reason: null, unmeasured: false }; };

    queue.setQueueOwnedSeams({ refusalForMember: measure, holdPredatesRunnerCode: null });
    assert.strictEqual(queue.releaseQueueOwnedHolds(root, w.base), 0);
    assert.ok(holdOf(w, 'code-2'), 'unwired is not a silent pass: the hold stands');
    assert.deepStrictEqual(calls, [], 'and the refusal rule is not even asked (the V arm cannot fire either)');

    // The same job, with the rule wired and answering "no": the hold predates nothing.
    queue.setQueueOwnedSeams({ holdPredatesRunnerCode: () => false });
    assert.strictEqual(queue.releaseQueueOwnedHolds(root, w.base), 0);
    assert.ok(holdOf(w, 'code-2'), 'the code arm said no, so the hold stands');
    assert.deepStrictEqual(calls, [], 'nothing to re-measure');
  });

  test('(3) a rule that throws, or answers anything but true, never releases', () => {
    const { w, root } = heldFenceJob('code-3');
    const calls = [];
    queue.setQueueOwnedSeams({
      refusalForMember: (args) => { calls.push(args); return { base: null, reason: null, unmeasured: false }; },
      holdPredatesRunnerCode: () => { throw new Error('cannot read the two revisions'); },
    });
    assert.strictEqual(queue.releaseQueueOwnedHolds(root, w.base), 0);
    assert.ok(holdOf(w, 'code-3'), 'a non-answer is not evidence: the hold stands');
    assert.deepStrictEqual(calls, [], 'and the fence was not measured on it');
  });

  test('(4) the production wiring is the runner\'s own rule, not a re-implementation', () => {
    // Read off the runner's boot (`batch-runner/init/01.js`), before any case above overrode it.
    assert.strictEqual(typeof WIRED.holdPredatesRunnerCode, 'function', 'the runner wires the code arm');
    assert.strictEqual(typeof WIRED.refusalForMember, 'function', 'beside the refusal rule it already wired');

    // `shouldHandOff` is the ONE comparison: both revisions must be known and different. A job taken by a
    // runner that did not record its revision (a simulator, an older record) is never a difference.
    const { w } = heldFenceJob('code-4');
    assert.strictEqual(WIRED.holdPredatesRunnerCode({ runnerCodeRev: null }, w.repo), false, 'an unrecorded take revision is "cannot tell"');
    assert.strictEqual(WIRED.holdPredatesRunnerCode(null, w.repo), false, 'a job with no record at all is "cannot tell"');
    // A scratch checkout carries no landing code at HEAD, so the current revision is unknown too — and
    // two unknowns are never a hand-off (the same rule `shouldHandOff` applies everywhere else).
    assert.strictEqual(WIRED.holdPredatesRunnerCode({ runnerCodeRev: OLD_REV }, w.repo), false, 'no landing code at HEAD is "cannot tell"');
  });
});
