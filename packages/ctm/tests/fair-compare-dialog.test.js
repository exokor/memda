// @test-inputs: ../bin/lib/fair-compare/runner.js
'use strict';

// The fair-compare runner's VENDOR DIALOG surface — the focused file, split out of
// fair-compare-runner.test.js (file-size-lint cap) with no behaviour change.
//
// The lane is silent (nothing in the vendor UI can answer), but it is NOT a stall: the board's own
// stage says `blocked/dialog`. The rule is: NO nudge while it is up, and once the SAME
// dialog has been up for `DIALOG_DEFECT_MS` the lane is ended with a TYPED infra defect — never a
// generic `no_head`/`nudge_exhausted`, which is what scored it as an arm outcome in the replay.
//
// The merge contract: the WAITS no longer touch the door at all — they only return the typed
// verdict. `runTask`'s ONE `closeLane(lane, outcome, reason)` is what ends the lane, so a dialog-blocked
// lane ends `stopped` (reason `dialog_blocked`) exactly once, from runTask, and a direct
// `waitForLaneReady`/`observeLane` call ends nothing.
//
// No model id, session id, machine name or home path is a literal here (a design rule): the
// symbolic models are `strong-model` / `economy-model`, and every path is under os.tmpdir().

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The git fixture spawn lives in tests/helpers/ (a shared fixture dir the tier classifier skips):
// a `git` spawn in a tests/**.test.js file is an integration signal (tools/classify-test-tier.js
// SPAWN_CALL_RE -> uses-child-process) and would put this unit-tier file over
// tools/tier-placement-lint.js. gitIn() also routes env through tools/git-test-env.js.
const { gitIn } = require('./helpers/git-repo-fixture');

const {
  runTask, observeLane, waitForLaneReady, trackDialogBlock, DIALOG_DEFECT_MS,
} = require('../bin/lib/fair-compare/runner');
// The `dialog` lane script + the stage-decorating wrapper over the scripted fake —
// a lane parked on a vendor dialog, and the same lane once the dialog clears (the shared helper).
const { createDialogDriver, dialogLaneScript } = require('./helpers/fair-compare-fakes');

/* ------------------------------------------------------------------ *
 * fixtures (the subset this file needs; the runner file's own copies stay there)
 * ------------------------------------------------------------------ */

const RUN_CONFIG = {
  runId: 'run-fixture',
  seed: 20261127,
  ctmSha: 'abc1234',
  models: {
    strong: { model: 'strong-model', route: 'strong-route' },
    economy: { model: 'economy-model', route: 'economy-route' },
  },
};
const ABSENT_SHA = '0'.repeat(40);

/** The harness git seam: `git(args, {cwd})` -- argv, never a shell. */
function gitDep(args, { cwd } = {}) {
  return gitIn(cwd)(...args);
}

/** A temp source repo with a `base` commit and a later `future` commit (the forbidden object). */
function makeSourceRepo(root) {
  const dir = path.join(root, 'source');
  fs.mkdirSync(dir, { recursive: true });
  gitDep(['init', '-q', '-b', 'main'], { cwd: dir });
  gitDep(['config', 'user.email', 'src@invalid'], { cwd: dir });
  gitDep(['config', 'user.name', 'src'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n');
  gitDep(['add', '-A'], { cwd: dir });
  gitDep(['commit', '-q', '-m', 'base', '--no-gpg-sign'], { cwd: dir });
  const base = gitDep(['rev-parse', 'HEAD'], { cwd: dir }).trim();
  fs.writeFileSync(path.join(dir, 'future.txt'), 'future\n');
  gitDep(['add', '-A'], { cwd: dir });
  gitDep(['commit', '-q', '-m', 'future', '--no-gpg-sign'], { cwd: dir });
  const future = gitDep(['rev-parse', 'HEAD'], { cwd: dir }).trim();
  return { dir, base, future };
}

/** The minimal inline `replay` dep: a real `git clone` of the source, checked out at base. */
function makeReplay(source) {
  return {
    createReplayClone({ base, dest, git = gitDep }) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      git(['clone', '-q', '--no-hardlinks', source, dest]);
      git(['checkout', '-q', '-B', 'main', base], { cwd: dest });
      try { git(['remote', 'remove', 'origin'], { cwd: dest }); } catch { /* expected: no origin */ }
    },
    prepareCloneEnv({ clone }) {
      fs.mkdirSync(path.join(clone, '.fair-compare'), { recursive: true });
    },
    assertNoFuture({ clone, forbidden, git = gitDep }) {
      for (const sha of forbidden || []) {
        if (!sha) continue;
        try {
          git(['cat-file', '-e', sha], { cwd: clone });
        } catch {
          continue; // expected: object absent -> not reachable
        }
        const err = new Error('future_object_reachable');
        err.code = 'future_object_reachable';
        throw err;
      }
    },
  };
}

/** A fake clock whose `sleep` only advances time -- no timer, no real wait. */
function makeClock(start = 1000000) {
  const state = { t: start };
  return { now: () => state.t, sleep: async (ms) => { state.t += Number(ms) || 0; }, at: () => state.t };
}

function makeTask(source, over = {}) {
  return {
    taskId: 'fixture-task',
    slug: 'fixture-task',
    base: source.base,
    landedMerge: ABSENT_SHA,
    laneTip: '1'.repeat(40),
    doneCriteria: ['The obvious thing works', 'No new files at the repo root'],
    ...over,
  };
}

const CAPS = {
  totalUsd: 100, runUsd: 15, runWallMs: 1000000, pollMs: 50, idleNudgeMs: 1000000,
  concurrency: 3, effort: 'e1', maxObservedRounds: 6,
};

// `spentSoFar` defaults to NOTHING injected, so `runTask`'s cap falls back to its own
// `state.spentThisCall`. A test that cares about the cap passes the disk-based reader explicitly.
function makeDeps({ driver, replay, clock, spentSoFar = null, readCost }) {
  return {
    driver,
    replay,
    clock: clock.now,
    sleep: clock.sleep,
    git: gitDep,
    readCost: readCost || driver.readCost.bind(driver),
    spentSoFar,
    log: () => {},
  };
}

/* ------------------------------------------------------------------ *
 * A lane parked on a VENDOR DIALOG
 * ------------------------------------------------------------------ */

test('a lane parked on a vendor dialog is a typed infra defect — zero nudges, one stopping closeLane', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-dialog-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const task = makeTask(source);
  // `idleNudgeMs` is SHORTER than the dialog bound, so an unguarded nudge branch would fire many times;
  // asserting ZERO `messageLane` calls proves the block suppresses nudges rather than the run ending early.
  const driver = createDialogDriver({
    git: gitDep, clock: clock.now,
    script: dialogLaneScript('OO', { dialogKind: 'folder_trust', excerpt: 'Trust this folder?' }),
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed,
    caps: { ...CAPS, pollMs: 60e3, idleNudgeMs: 60e3 }, arms: ['OO'], deps, briefText: 'brief',
  });

  assert.equal(records.length, 1);
  const rec = records[0];
  assert.equal(rec.status, 'invalid');
  assert.equal(rec.reason, 'dialog_blocked');
  assert.deepEqual(rec.setupDefects, ['dialog_blocked:folder_trust']);
  assert.deepEqual(rec.dialog, { id: 'dlg-1', kind: 'folder_trust', excerpt: 'Trust this folder?' });
  assert.equal(rec.emNudges, 0, 'no nudge is ever sent into a vendor dialog');
  assert.equal(driver.calls.filter((c) => c.op === 'messageLane').length, 0, 'zero messageLane calls');
  const ends = driver.calls.filter((c) => c.op === 'endLane');
  assert.equal(ends.length, 1, 'runTask ends the lane exactly once, through its one closeLane path');
  assert.equal(ends[0].args.outcome, 'stopped', 'a lane that never reported ready is stopped');
  assert.ok(['completed', 'dropped', 'stopped', 'adopted_closed'].includes(ends[0].args.outcome),
    'the outcome is one the door accepts');
  assert.equal(ends[0].args.reason, 'dialog_blocked');
  assert.equal(ends[0].args.acceptUnverifiedReason, undefined, 'a stopped lane invents no accept reason');

  fs.rmSync(root, { recursive: true, force: true });
});

test('waitForLaneReady only RETURNS the typed dialog verdict — it ends nothing itself', async () => {
  const clock = makeClock();
  const ends = [];
  const deps = {
    driver: {
      laneSnapshot: async () => ({
        leadSessionId: 'lead-1',
        reports: [],
        finalReviews: [],
        modelChoice: { source: 'default', tier: 'economy' },
        stage: {
          stage: 'blocked', block_code: 'dialog', dialog_id: 'dlg-3',
          dialog: { dialog_kind: 'workspace_trust', excerpt: 'Trust this workspace?' },
        },
      }),
      messageLane: async () => { throw new Error('a nudge must never be sent into a dialog'); },
      endLane: async (args) => { ends.push(args); return { ok: true }; },
    },
    clock: clock.now,
    sleep: clock.sleep,
    git: () => { throw new Error('no git in this test'); },
    readCost: async () => ({ usd: 0 }),
    log: () => {},
  };
  const caps = { runWallMs: 10_000_000, runUsd: 1000, idleNudgeMs: 60e3, pollMs: 60e3 };

  const res = await waitForLaneReady({ caps, deps }, {
    programId: 'p1', ticketId: 't1', leadSessionId: 'lead-1', clone: '/nonexistent', branch: 'main', startedAt: deps.clock(),
  });

  assert.equal(res.status, 'invalid');
  assert.equal(res.reason, 'dialog_blocked');
  assert.deepEqual(res.setupDefects, ['dialog_blocked:workspace_trust']);
  assert.deepEqual(res.dialog, { id: 'dlg-3', kind: 'workspace_trust', excerpt: 'Trust this workspace?' });
  assert.equal(res.laneEnded, undefined, 'the wait reports no closure — runTask\'s one closeLane owns the door');
  assert.equal(res.emNudges, 0);
  assert.equal(res.wallMs, DIALOG_DEFECT_MS, 'the verdict lands exactly at the dialog bound');
  assert.equal(ends.length, 0, 'a direct waitForLaneReady call issues no lane end');
});

test('observeLane types the same dialog defect and ends no lane itself', async () => {
  const clock = makeClock();
  const ends = [];
  const deps = {
    driver: {
      laneSnapshot: async () => ({
        leadSessionId: 'lead-1',
        reports: [],
        finalReviews: [],
        modelChoice: { source: 'default', tier: 'economy' },
        stage: {
          stage: 'blocked', block_code: 'dialog', dialog_id: 'dlg-9',
          dialog: { dialog_kind: 'settings_trust', excerpt: 'Trust these settings?' },
        },
      }),
      messageLane: async () => { throw new Error('a nudge must never be sent into a dialog'); },
      endLane: async (args) => { ends.push(args); return { ok: true }; },
    },
    clock: clock.now,
    sleep: clock.sleep,
    git: () => { throw new Error('no git in this test'); },
    readCost: async () => ({ usd: 0 }),
    log: () => {},
  };
  const caps = { maxObservedRounds: 6, runWallMs: 10_000_000, runUsd: 1000, idleNudgeMs: 60e3, pollMs: 60e3 };

  const observed = await observeLane({ caps, deps }, {
    programId: 'p1', ticketId: 't1', leadSessionId: 'lead-1', clone: '/nonexistent', branch: 'main', startedAt: deps.clock(),
  });

  assert.equal(observed.status, 'invalid');
  assert.equal(observed.reason, 'dialog_blocked');
  assert.deepEqual(observed.setupDefects, ['dialog_blocked:settings_trust']);
  assert.deepEqual(observed.dialog, { id: 'dlg-9', kind: 'settings_trust', excerpt: 'Trust these settings?' });
  assert.equal(observed.laneEnded, undefined, 'the observation reports no closure — runTask owns the door');
  assert.equal(observed.emNudges, 0);
  assert.equal(ends.length, 0, 'a direct observeLane call issues no lane end');
});

test('a DL lane that parks on a dialog AFTER its first draft ends stopped/dialog_blocked exactly once', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-dialog-dl-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const task = makeTask(source);
  // The DD first draft IS reported ready; the DL continuation then parks on a vendor dialog while a review
  // round is still unapproved — the only way the DL observation phase can meet a dialog. The wrapper's
  // `dialogWhen` keeps the stage OUT of the DD phase (no reviews yet), so the first draft still lands.
  const unapproved = (snap) => Array.isArray(snap.finalReviews) && snap.finalReviews.length > 0
    && !snap.finalReviews.some((r) => r.verdict === 'approve' && r.state === 'done');
  const driver = createDialogDriver({
    git: gitDep, clock: clock.now,
    script: { DD: { kind: 'noop-ready' }, review: ['request_changes'] },
    dialog: { dialogId: 'dlg-dl', dialogKind: 'folder_trust', excerpt: 'Trust this folder?' },
    dialogWhen: unapproved,
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed,
    caps: { ...CAPS, pollMs: 60e3, idleNudgeMs: 60e3, maxObservedRounds: 50 }, arms: ['DD', 'DL'], deps, briefText: 'brief',
  });

  const dd = records.find((r) => r.arm === 'DD');
  assert.equal(dd.status, 'ready', 'the first draft still landed — the dialog never blocked the DD phase');
  const dl = records.find((r) => r.arm === 'DL');
  assert.equal(dl.status, 'invalid');
  assert.equal(dl.reason, 'dialog_blocked');
  assert.ok(dl.setupDefects.includes('dialog_blocked:folder_trust'), JSON.stringify(dl.setupDefects));
  assert.deepEqual(dl.dialog, { id: 'dlg-dl', kind: 'folder_trust', excerpt: 'Trust this folder?' });
  // ONE lane, ONE end: the DL path's closeLane names the stopping outcome and the dialog reason.
  const ends = driver.calls.filter((c) => c.op === 'endLane');
  assert.equal(ends.length, 1, 'the shared DD/DL lane is ended exactly once');
  assert.equal(ends[0].args.outcome, 'stopped');
  assert.equal(ends[0].args.reason, 'dialog_blocked');
  assert.equal(driver.calls.filter((c) => c.op === 'messageLane').length, 0, 'no nudge into the dialog');

  fs.rmSync(root, { recursive: true, force: true });
});

test('trackDialogBlock keeps ONE `since` while the same dialog is up, and resets on clear/id change', () => {
  const stage = (over = {}) => ({
    stage: 'blocked', block_code: 'dialog', dialog_id: 'd1', dialog: { dialog_kind: 'folder_trust' }, ...over,
  });
  const snap = (value) => ({ stage: value });

  // Not a dialog block at all -> no tracker.
  assert.equal(trackDialogBlock(null, snap(null), 0), null);
  assert.equal(trackDialogBlock(null, snap({ stage: 'working' }), 0), null);
  assert.equal(trackDialogBlock(null, snap({ stage: 'blocked', block_code: 'watchdog' }), 0), null);

  const first = trackDialogBlock(null, snap(stage()), 1000);
  assert.deepEqual(first, { since: 1000, dialogId: 'd1', kind: 'folder_trust', excerpt: '' });
  // The SAME dialog on a later poll is CONTINUOUS: the tracker object (and its `since`) is carried.
  const second = trackDialogBlock(first, snap(stage()), 5000);
  assert.equal(second, first, 'the same tracker object is carried while the block is continuous');
  assert.equal(second.since, 1000);

  // Cleared -> reset (the next block starts a fresh window).
  assert.equal(trackDialogBlock(second, snap({ stage: 'working' }), 6000), null);
  assert.equal(trackDialogBlock(null, snap(stage()), 7000).since, 7000);
  // A CHANGED dialog_id is a different dialog -> fresh `since`.
  const changed = trackDialogBlock(second, snap(stage({ dialog_id: 'd2' })), 8000);
  assert.equal(changed.since, 8000);
  assert.equal(changed.dialogId, 'd2');
  // An older/flat writer still TYPES the defect; an unnamed dialog falls back to the literal 'dialog'.
  assert.equal(trackDialogBlock(null, snap({ stage: 'blocked', block_code: 'dialog', dialog_kind: 'login' }), 0).kind, 'login');
  assert.equal(trackDialogBlock(null, snap({ stage: 'blocked', block_code: 'dialog' }), 0).kind, 'dialog');
  // The stage's own excerpt STRING (the liveness shape) is carried through.
  assert.equal(trackDialogBlock(null, snap({ stage: 'blocked', block_code: 'dialog', dialog: 'Allow?' }), 0).excerpt, 'Allow?');
});

test('a dialog that CLEARS resets the tracker, so the run continues instead of a false defect', async () => {
  const clock = makeClock();
  let call = 0;
  const blocked = {
    stage: 'blocked', block_code: 'dialog', dialog_id: 'd1', dialog: { dialog_kind: 'folder_trust' },
  };
  const blank = { leadSessionId: 'lead-1', reports: [], finalReviews: [], modelChoice: { source: 'default', tier: 'economy' } };
  const deps = {
    driver: {
      laneSnapshot: async () => {
        call += 1;
        // Polls 1-6 blocked, poll 7 the dialog CLEARS, polls 8-13 blocked again, poll 14 ready. Six
        // blocked polls exceed HALF the bound, and the two bursts TOGETHER (13 polls) exceed it — so a
        // tracker that did not reset would have fired the defect at poll 11. Only a real reset survives.
        if (call === 7) return { ...blank, stage: null };
        if (call <= 13) return { ...blank, stage: blocked };
        return { ...blank, reports: [{ state: 'ready', at: clock.now() }], stage: null };
      },
      messageLane: async () => ({ ok: true }),
      // A tripwire: post-merge the WAIT never touches the door (runTask's one closeLane does), and a
      // dialog that cleared must not produce a defect either — so any end here fails the test loudly.
      endLane: async () => { throw new Error('a dialog that cleared must not end the lane'); },
    },
    clock: clock.now,
    sleep: clock.sleep,
    git: () => { throw new Error('no git in this test'); },
    readCost: async () => ({ usd: 0 }),
    log: () => {},
  };
  const caps = { runWallMs: 10_000_000, runUsd: 1000, idleNudgeMs: 60e3, pollMs: 60e3 };

  const res = await waitForLaneReady({ caps, deps }, {
    programId: 'p1', ticketId: 't1', leadSessionId: 'lead-1', clone: '/nonexistent', branch: 'main', startedAt: deps.clock(),
  });

  assert.equal(res.status, 'ready');
  assert.equal(res.reason, undefined);
  assert.equal(res.laneEnded, undefined, 'neither the defect nor any closure was reported');
  assert.equal(call, 14);
  assert.equal(DIALOG_DEFECT_MS, 600e3);
});
