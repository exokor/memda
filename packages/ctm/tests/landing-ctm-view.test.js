'use strict';
// Acceptance: the CTM side of the landing queue reads the `land` CLI's own `--json` payload through a
// PURE function (lib/landing/ctm-view.js), and the session payload publishes it only for a FRESH git
// snapshot. No I/O, no git, no child process, no clock read the test does not inject.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { landingForSession, landingStatusForRepo, levelRank, LEVELS, TERMINAL_WINDOW_MS } = require('../lib/landing/ctm-view');
const {
  projectSessionWorkspaceTracking,
  workspaceTrackingMemoSignature,
  landingSignature,
} = require('../lib/session-workspace-projection');

const NOW = Date.parse('2026-10-26T12:00:00.000Z');
const iso = (offsetMs) => new Date(NOW + offsetMs).toISOString();

// --- payload builders (the CLI's own `land status --json` shape) ---------------------------------

function jobOf(id, branch, state, timestamps = {}, extra = {}) {
  return { id, branch, state, title: `job ${id}`, timestamps, ...extra };
}

function pairOf(a, b, level, extra = {}) {
  return { a, b, level, files: [], conflicts: [], ledger: false, registry: false, claims: [], cached: false, ...extra };
}

function statusOf({ order = [], jobs = [], pairs = [], target = 'main', runner = null } = {}) {
  return { contract: 1, target, queue: { depth: order.length, order }, runner, jobs, radar: { max: null, atLeastL2: 0, unknown: 0, pairs } };
}

// The per-session view is pure and exact -------------------------------------------------

describe('landingForSession', () => {
  test('a repository with no jobs, no queue and no L1+ pair has nothing to say', () => {
    assert.equal(landingForSession(statusOf(), { sessionId: 's1', branch: 'feat', now: NOW }), null);
    // An L0 pair is real information but not a WARNING, so it never conjures a chip on its own.
    assert.equal(
      landingForSession(statusOf({ pairs: [pairOf('feat', 'main', 'L0')] }), { sessionId: 's1', branch: 'feat', now: NOW }),
      null,
    );
    // A branch-less session has no view at all, whatever the payload says.
    assert.equal(landingForSession(statusOf({ jobs: [jobOf('j1', 'feat', 'gating')] }), { sessionId: 's1', now: NOW }), null);
    // A torn payload (not an object) degrades to "nothing", never a throw.
    assert.equal(landingForSession(null, { sessionId: 's1', branch: 'feat', now: NOW }), null);
    assert.equal(landingForSession('nope', { sessionId: 's1', branch: 'feat', now: NOW }), null);
  });

  test('a non-terminal job beats a newer finished one, and position/total come from queue.order', () => {
    const payload = statusOf({
      jobs: [
        jobOf('j-old', 'feat', 'landed', { landed: iso(-60 * 1000) }),
        jobOf('j-live', 'feat', 'gating', { started: iso(-30 * 1000) }),
        jobOf('j-other', 'other', 'gating', { started: iso(-10 * 1000) }),
      ],
      order: ['j-other', 'j-live'],
    });
    const view = landingForSession(payload, { sessionId: 's1', branch: 'feat', sessionsByBranch: {}, now: NOW });
    assert.equal(view.jobId, 'j-live');
    assert.equal(view.state, 'gating');
    assert.equal(view.position, 2, 'position is 1-based against queue.order');
    assert.equal(view.total, 2);
    assert.equal(view.eta_s, null, 'no eta_s on the job means null, never a guess');
    assert.deepEqual(view.radar, { max: null, with: [] }, 'no pair mentions this branch');
  });

  test('a job absent from queue.order has position null, and eta_s is surfaced when the CLI supplied one', () => {
    const payload = statusOf({
      jobs: [jobOf('j1', 'feat', 'gating', { started: iso(-1000) }, { eta_s: 240 })],
      order: [],
    });
    const view = landingForSession(payload, { sessionId: 's1', branch: 'feat', now: NOW });
    assert.equal(view.jobId, 'j1');
    assert.equal(view.position, null);
    assert.equal(view.total, 0);
    assert.equal(view.eta_s, 240);
  });

  // The train ETA travels with the row. `eta_p90_s`/`trainsAhead` are
  // additive — a CLI older than this change omits them, and that reads as `null`, never as a number.
  test('eta_p90_s and trainsAhead are passed through, and are null when absent or malformed', () => {
    const view = (extra) => landingForSession(
      statusOf({ jobs: [jobOf('j1', 'feat', 'queued', { queued: iso(-1000) }, extra)], order: ['j1'] }),
      { sessionId: 's1', branch: 'feat', now: NOW },
    );
    const full = view({ eta_s: 1400, eta_p90_s: 2820, trains_ahead: 1 });
    assert.equal(full.eta_s, 1400);
    assert.equal(full.eta_p90_s, 2820);
    assert.equal(full.trainsAhead, 1);
    assert.equal(view({ eta_s: 1400 }).eta_p90_s, null, 'an older CLI has no p90');
    assert.equal(view({ eta_s: 1400 }).trainsAhead, null, 'an older CLI has no train count');
    // A torn pair is not published as a number either.
    assert.equal(view({ eta_p90_s: 'soon', trains_ahead: 1.5 }).eta_p90_s, null);
    assert.equal(view({ eta_p90_s: 'soon', trains_ahead: 1.5 }).trainsAhead, null);
  });

  test('a finished job is echoed for exactly TERMINAL_WINDOW_MS and then dropped', () => {
    const fresh = statusOf({ jobs: [jobOf('j1', 'feat', 'landed', { landed: iso(-60 * 1000) })], order: ['j1'] });
    const inside = landingForSession(fresh, { sessionId: 's1', branch: 'feat', now: NOW });
    assert.equal(inside.jobId, 'j1');
    assert.equal(inside.state, 'landed');
    assert.equal(inside.position, 1);

    const edge = statusOf({
      jobs: [jobOf('j1', 'feat', 'landed', { landed: new Date(NOW - TERMINAL_WINDOW_MS).toISOString() })],
      order: ['j1'],
    });
    assert.equal(landingForSession(edge, { sessionId: 's1', branch: 'feat', now: NOW }).jobId, 'j1', 'the boundary itself is inside');

    const stale = statusOf({
      jobs: [jobOf('j1', 'feat', 'landed', { landed: new Date(NOW - TERMINAL_WINDOW_MS - 1).toISOString() })],
      order: ['j1'],
    });
    const gone = landingForSession(stale, { sessionId: 's1', branch: 'feat', now: NOW });
    assert.equal(gone.jobId, null, 'the finished job is no longer this session\'s news');
    assert.equal(gone.state, null);
    assert.equal(gone.position, null);
    assert.equal(gone.total, 1, 'the queue listing is still reported');
  });

  test('a job for another branch is never this session\'s job, however recent', () => {
    const payload = statusOf({ jobs: [jobOf('j1', 'elsewhere', 'gating', { started: iso(-1000) })], order: ['j1'] });
    const view = landingForSession(payload, { sessionId: 's1', branch: 'feat', now: NOW });
    assert.equal(view.jobId, null);
    assert.equal(view.state, null);
    assert.equal(view.position, null);
  });

  test('`with` lists the OTHER live sessions on each L1+ pair, never this session, and `max` folds the target pair', () => {
    const payload = statusOf({
      pairs: [
        pairOf('feat', 'peer-a', 'L2'),
        pairOf('feat', 'main', 'L0'),
        pairOf('other', 'peer-b', 'L3'),
        pairOf('feat', 'peer-c', 'unknown'),
      ],
      order: ['j1'],
    });
    const sessionsByBranch = { 'feat': ['s1'], 'peer-a': ['sA1', 'sA2'], 'peer-b': ['sB'], 'main': ['sMain'] };
    const view = landingForSession(payload, { sessionId: 's1', branch: 'feat', sessionsByBranch, now: NOW });
    assert.deepEqual(view.radar.with, [
      { session: 'sA1', branch: 'peer-a', level: 'L2' },
      { session: 'sA2', branch: 'peer-a', level: 'L2' },
    ]);
    // The target pair is L0, but it is still the answer to "has this branch moved relative to main".
    assert.equal(view.radar.max, 'L2');
    assert.equal(landingForSession(statusOf({ pairs: [pairOf('feat', 'main', 'L0')], order: ['j1'] }), {
      sessionId: 's1', branch: 'feat', sessionsByBranch, now: NOW,
    }).radar.max, 'L0');

    // An `unknown` pair is "this sweep did not look", never a claim.
    assert.equal(view.radar.with.some((entry) => entry.branch === 'peer-c'), false);
  });

  test('`with` is sorted by level desc, then branch, then session, and the view self is excluded', () => {
    const payload = statusOf({
      pairs: [
        pairOf('feat', 'zeta', 'L1'),
        pairOf('alias', 'feat', 'L3'),
        pairOf('alpha', 'feat', 'L1'),
      ],
      order: ['j1'],
    });
    const sessionsByBranch = { feat: ['s1'], zeta: ['sZ'], alias: ['sSelfAlias'], alpha: ['sA'] };
    const view = landingForSession(payload, { sessionId: 's1', branch: 'feat', sessionsByBranch, now: NOW });
    assert.deepEqual(view.radar.with.map((entry) => entry.branch), ['alias', 'alpha', 'zeta']);
    assert.equal(view.radar.max, 'L3', 'L1* and L1 sort below L2/L3 by rank');
    assert.equal(levelRank('L1*') > levelRank('L1'), true);

    // A branch where the CALLER's own session is also listed still never lists itself.
    const shared = statusOf({ pairs: [pairOf('feat', 'peer', 'L1')], order: ['j1'] });
    const sharedView = landingForSession(shared, {
      sessionId: 's1', branch: 'feat', sessionsByBranch: { feat: ['s1'], peer: ['s1', 'sPeer'] }, now: NOW,
    });
    assert.deepEqual(sharedView.radar.with, [{ session: 'sPeer', branch: 'peer', level: 'L1' }]);
  });

  test('LEVELS is the documented ladder and unknown ranks below L0', () => {
    assert.deepEqual([...LEVELS], ['L0', 'L1', 'L1*', 'L2', 'L3']);
    assert.equal(levelRank('unknown'), -1);
    assert.ok(levelRank('L0') < levelRank('L1'));
  });
});

// The repository read model --------------------------------------------------------------

describe('landingStatusForRepo', () => {
  test('the body carries queue/runner/jobs/radar plus a per-session view, absent when there is none', () => {
    const payload = statusOf({
      order: ['j1'],
      jobs: [jobOf('j1', 'feat-a', 'gating', { started: iso(-1000) })],
      pairs: [pairOf('feat-a', 'feat-b', 'L2'), pairOf('feat-a', 'main', 'L0')],
      runner: { pid: 4242, alive: true, jobId: 'j1' },
    });
    const body = landingStatusForRepo(payload, [
      { id: 'sa', branch: 'feat-a' },
      { id: 'sb', branch: 'feat-b' },
      { id: 'sc', branch: null },
    ], { now: NOW });

    assert.deepEqual(body.queue, { depth: 1, order: ['j1'] });
    assert.deepEqual(body.runner, { pid: 4242, alive: true, jobId: 'j1' });
    assert.equal(body.jobs.length, 1);
    assert.deepEqual(body.radar, payload.radar);
    assert.deepEqual(Object.keys(body.forSession).sort(), ['sa', 'sb']);
    assert.equal(body.forSession.sa.jobId, 'j1');
    assert.deepEqual(body.forSession.sa.radar.with, [{ session: 'sb', branch: 'feat-b', level: 'L2' }]);
    // feat-b has no job of its own, but the L2 pair is enough for a view.
    assert.equal(body.forSession.sb.jobId, null);
    assert.deepEqual(body.forSession.sb.radar.with, [{ session: 'sa', branch: 'feat-a', level: 'L2' }]);
  });

  test('a payload with no radar at all is reported as an explicit null summary, not as zero', () => {
    const body = landingStatusForRepo({ queue: { order: [] }, jobs: [] }, []);
    assert.deepEqual(body.radar, { max: null, atLeastL2: null, unknown: null });
    assert.deepEqual(body.queue, { depth: 0, order: [] });
    assert.equal(body.runner, null);
    assert.deepEqual(body.forSession, {});
  });
});

// The projection publishes the view only for a FRESH snapshot ----------------------------

function selectionOf(over = {}) {
  return {
    workspaceKey: '/repo', workspaceIncarnation: 'v2|one', phase: 'observed', path: '/repo',
    evidence: 'executor-cwd', observedAt: '2026-10-26T00:00:00.000Z', ...over,
  };
}

function trackingOf(over = {}) {
  return { sessionEpoch: 1, selectionVersion: 1, selection: selectionOf(), history: [{ actorRole: 'foreground' }], ...over };
}

function gitOf(over = {}) {
  return {
    workspaceKey: '/repo', workspaceIncarnation: 'v2|one',
    workspace: { key: '/repo', root: '/repo', incarnation: 'v2|one' },
    state: 'known', freshness: 'fresh', snapshotVersion: 7,
    checkout: { kind: 'branch', branch: 'feat', ref: 'refs/heads/feat' },
    checkoutProvenance: 'current-snapshot', tracked: { state: 'known', dirtyPaths: 0 },
    ...over,
  };
}

const landingOf = (over = {}) => ({
  jobId: 'j1', state: 'gating', position: 1, total: 2, eta_s: 120,
  radar: { max: 'L2', with: [{ session: 'sB', branch: 'peer', level: 'L2' }] },
  ...over,
});

describe('projection gating', () => {
  test('landing is published for a fresh snapshot and withheld for every other freshness', () => {
    const landing = landingOf();
    assert.deepEqual(projectSessionWorkspaceTracking(trackingOf(), gitOf(), landing).landing, landing);
    assert.equal(projectSessionWorkspaceTracking(trackingOf(), gitOf({ freshness: 'stale' }), landing).landing, null);
    assert.equal(projectSessionWorkspaceTracking(trackingOf(), gitOf({ freshness: null }), landing).landing, null);
    assert.equal(projectSessionWorkspaceTracking(trackingOf(), gitOf({ freshness: 'fresh' }), null).landing, null);
    assert.equal(projectSessionWorkspaceTracking(trackingOf(), null, landing).landing, null);
  });

  test('a refused identity can never carry a landing view, even with a matching workspace tuple', () => {
    const refused = gitOf({
      freshness: 'stale', errorCode: 'WORKSPACE_IDENTITY_UNAVAILABLE',
      refusedSelection: { sessionEpoch: 1, selectionVersion: 1, workspaceKey: '/repo', workspaceIncarnation: 'v2|one' },
    });
    const view = projectSessionWorkspaceTracking(trackingOf(), refused, landingOf());
    assert.equal(view.landing, null);
    assert.equal(view.git.checkout, null);
  });

  test('the memo signature moves when ONLY landing moves, and is stable over equal data', () => {
    const tracking = trackingOf();
    const git = gitOf();
    const first = workspaceTrackingMemoSignature(tracking, git, landingOf());
    assert.equal(first, workspaceTrackingMemoSignature(tracking, git, landingOf()), 'equal data => equal signature');
    assert.notEqual(first, workspaceTrackingMemoSignature(tracking, git, landingOf({ state: 'landed' })));
    assert.notEqual(first, workspaceTrackingMemoSignature(tracking, git, landingOf({ position: 2 })));
    assert.notEqual(first, workspaceTrackingMemoSignature(tracking, git, landingOf({ eta_s: null })));
    assert.notEqual(first, workspaceTrackingMemoSignature(tracking, git, landingOf({
      radar: { max: 'L2', with: [{ session: 'sB', branch: 'peer', level: 'L3' }] },
    })));
    assert.notEqual(first, workspaceTrackingMemoSignature(tracking, git, landingOf({
      radar: { max: 'L2', with: [{ session: 'sB', branch: 'peer', level: 'L2' }, { session: 'sC', branch: 'third', level: 'L1' }] },
    })));
    assert.notEqual(first, workspaceTrackingMemoSignature(tracking, git, null));
    assert.equal(workspaceTrackingMemoSignature(tracking, git, null), workspaceTrackingMemoSignature(tracking, git, undefined));
  });

  test('landingSignature is a derived tuple, order-independent for the rest of the row', () => {
    assert.equal(landingSignature(null), null);
    assert.equal(landingSignature('nope'), null);
    assert.equal(
      JSON.stringify(landingSignature(landingOf())),
      JSON.stringify(landingSignature({ ...landingOf(), extraField: 'ignored' })),
      'a field the view does not publish cannot move the signature',
    );
    // A malformed radar degrades to `{}` rather than throwing inside a broadcast.
    assert.deepEqual(landingSignature({ jobId: 'j1', state: 'gating', radar: null }),
      ['j1', 'gating', null, null, null, null, null, null, []]);
  });

  // The p90 and the
  // train count are part of the row's news — the tooltip text moves when either moves, so the
  // broadcast memo must miss when either moves.
  test('the signature moves when eta_p90_s or trainsAhead moves, and null === absent', () => {
    const base = JSON.stringify(landingSignature(landingOf()));
    assert.notEqual(JSON.stringify(landingSignature(landingOf({ eta_p90_s: 300 }))), base);
    assert.notEqual(JSON.stringify(landingSignature(landingOf({ trainsAhead: 2 }))), base);
    assert.equal(JSON.stringify(landingSignature(landingOf({ eta_p90_s: null, trainsAhead: null }))), base,
      'an absent field and an explicit null are the same key');
  });
});

// ================================================================================================
// The gate's per-invocation execution record and the job-record claim/finish fence. These runtime mock
// regressions live HERE rather than in
// tests/landing-gate-telemetry.test.js, which is byte-frozen at its 1500-line cap. Same seam that
// file uses — the injected `train` module, a real tmp dir, a causal promise barrier — plus failure
// injection through the filesystem. No git, no child process, no sleep. Timing is evidence only:
// nothing below bounds a duration, and an unmeasurable interval is unknown, never 0.
// ================================================================================================

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const state = require('../lib/landing/state');
const queue = require('../lib/landing/queue');
const gate = require('../lib/landing/gate');
const landingTrain = require('../lib/landing/train');

function tmpRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// A job record shaped like the one `land submit` writes, with only the fields a case needs.
function gateJob(overrides = {}) {
  return {
    contract: 1, id: 'job-1', branch: 'b1', tip: 'tip-1', title: 'b1: test', state: 'queued', reason: null,
    priority: 'normal', priorityHistory: [], preemptions: 0, base: null, train: null, tree: null, verdict: null,
    conflictPreview: null, overlapWithTarget: [], timestamps: { queued: '2026-11-09T00:00:00.000Z' }, gateLog: null,
    ...overrides,
  };
}

// The gate's injected train seam. Its one command always opens `started` and crosses a promise
// barrier — causal, never a sleep. Only a caller that explicitly asks to HOLD (`hold: true`) crosses
// it on a promise the test releases; every other caller gets the barrier already released, so a case
// that never observes `started` (a telemetry-failure case) can never deadlock the gate.
// `worktreeError`/`cleanupError` fail materialization/cleanup on demand.
function stubTrain({ hold = false, worktreeError = null, cleanupError = null, runShell = async () => ({ status: 1, signal: null }) } = {}) {
  let open; let release;
  const started = new Promise((resolve) => { open = resolve; });
  const barrier = new Promise((resolve) => { release = resolve; });
  if (!hold) release();
  return { started, release,
    runShell: async (command) => { open(); await barrier; return runShell(command); },
    addTrainWorktree: () => { if (worktreeError) throw worktreeError; },
    removeTrainWorktree: () => { if (cleanupError) throw cleanupError; return { removed: true }; },
    linkCachePaths: () => [] };
}

async function withTrain(stub, body) {
  const saved = { ...landingTrain };
  Object.assign(landingTrain, stub);
  try { return await body(stub); } finally { Object.assign(landingTrain, saved); }
}

function gateCtx(root, extra = {}) {
  return {
    cwd: root, dir: path.join(root, 'train'), token: 'tok', root, sourceDir: root,
    job: { id: 'b-1', tip: 'tip-1' }, trainId: 'b-1', memberIds: ['job-a', 'job-b'],
    built: { train: 'train-1', base: 'base-1', tree: 'tree-1' },
    config: { gates: [{ name: 'stub', run: 'true', timeoutSeconds: 5 }], cachePaths: [] },
    logFile: path.join(root, 'logs', 'b-1.log'),
    ...extra,
  };
}

const executionRecord = (id, state_, over = {}) => ({
  contract: 1, id, trainId: 'b-1', memberIds: ['job-a'], base: 'b', train: 't', tree: 'x',
  logPath: '/w/b-1.log', startedAt: 500, finishedAt: state_ === 'running' ? null : 500, state: state_,
  segments: [], unknownMs: 0, errorCode: null, ...over,
});

test('a held gate claims both member records and publishes its invocation before it spawns', async (t) => {
  const progress = require('../lib/landing/execution-progress');
  const root = tmpRoot('claim-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  state.ensureDirs(root);
  queue.enqueue(root, gateJob({ id: 'job-a', state: 'in_progress' }));
  queue.enqueue(root, gateJob({ id: 'job-b', state: 'in_progress' }));
  queue.enqueue(root, gateJob({ id: 'job-c', state: 'queued' }));
  await withTrain(stubTrain({ hold: true }), async (held) => {
    try {
      let clock = 1000;
      const ctx = gateCtx(root, { memberIds: ['job-a', 'job-b', 'job-c'], nowMs: () => (clock += 10), uuid: () => 'exec-1' });
      const run = gate.runGate(ctx);
      await held.started;
      for (const id of ['job-a', 'job-b']) {
        const job = queue.readJob(root, id);
        assert.deepEqual([job.base, job.train, job.tree, job.gateLog], ['base-1', 'train-1', 'tree-1', ctx.logFile], id);
        assert.deepEqual(job.gateExecution, { id: 'exec-1', state: 'running', startedAt: 1010, finishedAt: null, logPath: ctx.logFile, trainId: 'b-1' }, id);
      }
      assert.equal(queue.readJob(root, 'job-c').gateExecution, undefined, 'a queued member is never mutated');
      assert.match(fs.readFileSync(ctx.logFile, 'utf8'), /\[landing-execution\] \{"id":"exec-1"/);
      const active = progress.readExecution(root, 'exec-1');
      assert.deepEqual([active.state, active.finishedAt, active.logPath, active.memberIds, active.segments.map((s) => s.phase)],
        ['running', null, ctx.logFile, ['job-a', 'job-b', 'job-c'], ['materialize', 'gate:stub']]);
      held.release();
      const result = await run;
      assert.deepEqual([result.verdict, result.reason, result.executionId], ['FAIL', 'gate_failed', 'exec-1']);
      const done = progress.readExecution(root, 'exec-1');
      assert.deepEqual([done.state, done.errorCode, done.segments.map((s) => s.phase)],
        ['finished', 'gate_failed', ['materialize', 'gate:stub', 'cleanup']], 'every phase boundary is closed and persisted');
      const ordered = done.segments.every((s, i) => i === 0 || s.startedAt >= done.segments[i - 1].finishedAt);
      assert.ok(ordered && done.segments.every((s) => s.durationMs >= 0), 'segments ordered and non-negative');
      assert.equal(done.segments.reduce((n, s) => n + s.durationMs, 0) + done.unknownMs, done.finishedAt - done.startedAt, 'total = segments + unknownMs');
      assert.equal(queue.readJob(root, 'job-a').gateExecution.state, 'finished', 'the terminal summary lands on the member record');
      const second = await gate.runGate({ ...ctx, uuid: () => 'exec-2' });
      assert.deepEqual([second.executionId, fs.readdirSync(progress.executionsDir(root)).sort()],
        ['exec-2', ['exec-1.json', 'exec-2.json']], 'one record per invocation');
    } finally {
      // A failed assertion above must never leave the held run pending: release is idempotent.
      held.release();
    }
  });
});

test('a claim replaces a COMPLETED run, refuses a RUNNING one, and finish is id-only', (t) => {
  const root = tmpRoot('fence-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  state.ensureDirs(root);
  queue.enqueue(root, gateJob({ id: 'job-a', state: 'in_progress' }));
  const read = () => queue.readJob(root, 'job-a');

  // A COMPLETED prior invocation is claimed by the next one (a re-gate) — ownership is the id, never
  // the clock (every reading here is the same instant).
  gate.recordExecutionOnJobs(root, executionRecord('exec-1', 'finished'), { mode: 'claim' });
  assert.equal(read().gateExecution.id, 'exec-1');
  // A run that is still ACTIVE keeps its record: a second invocation may not silently take it over.
  queue.writeJob(root, { ...read(), gateExecution: { ...executionRecord('exec-1', 'running') } });
  gate.recordExecutionOnJobs(root, executionRecord('exec-2', 'finished'), { mode: 'claim' });
  assert.equal(read().gateExecution.id, 'exec-1', 'a live run keeps its record, equal clocks included');
  // ...unless the caller names it (the explicit prior-id CAS).
  gate.recordExecutionOnJobs(root, executionRecord('exec-2', 'finished'), { mode: 'claim', expectedPrev: 'exec-1' });
  assert.equal(read().gateExecution.id, 'exec-2');
  // `finish` is written ONLY for the invocation's own id: a stale writer never regresses the active one.
  gate.recordExecutionOnJobs(root, executionRecord('exec-1', 'stopped'), { mode: 'finish' });
  assert.equal(read().gateExecution.id, 'exec-2', 'a stale completed writer never regresses the active id');
  gate.recordExecutionOnJobs(root, executionRecord('exec-2', 'finished'), { mode: 'finish' });
  assert.equal(read().gateExecution.state, 'finished');
  // A finish COMPLETES a claim, it never makes one: with the summary cleared there is nothing for
  // this invocation to complete, so the record stays cleared instead of being re-created late.
  const cleared = { ...read() };
  delete cleared.gateExecution;
  queue.writeJob(root, cleared);
  gate.recordExecutionOnJobs(root, executionRecord('exec-2', 'finished'), { mode: 'finish' });
  assert.equal(read().gateExecution, undefined, 'a cleared summary is never re-created by a finish');
  // ...and a member that never claimed is never claimed by another invocation's finish either.
  queue.enqueue(root, gateJob({ id: 'job-d', state: 'in_progress' }));
  gate.recordExecutionOnJobs(root, executionRecord('exec-2', 'finished', { memberIds: ['job-d'] }), { mode: 'finish' });
  assert.equal(queue.readJob(root, 'job-d').gateExecution, undefined, 'an absent summary is never written by a finish');
  // A terminal record is never mutated, and no synthetic job is created.
  queue.enqueue(root, gateJob({ id: 'job-c', state: 'canceled' }));
  gate.recordExecutionOnJobs(root, executionRecord('exec-3', 'finished', { memberIds: ['job-c', 'job-missing'] }), { mode: 'claim' });
  assert.equal(queue.readJob(root, 'job-c').gateExecution, undefined, 'a terminal member is untouched');
  assert.equal(fs.existsSync(path.join(queue.jobsDir(root), 'job-missing.json')), false, 'no synthetic job');
});

test('unknown and malformed timing is unknown, never 0 and never negative', (t) => {
  const progress = require('../lib/landing/execution-progress');
  const root = tmpRoot('timing-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  state.ensureDirs(root);
  const running = (from) => () => (from -= 100);
  for (const [id, nowMs, startedAt] of [['exec-nan', () => NaN, null], ['exec-back', running(5000), 4900]]) {
    const deps = progress.depsOf({ nowMs, uuid: () => id });
    const record = progress.createExecution({ root, logPath: '/w/b-9.log' }, deps);
    progress.beginPhase(record, 'materialize', deps);
    progress.endPhase(record, 'materialize', deps);
    progress.finalizeExecution(record, { state: 'finished' }, deps);
    const done = progress.readExecution(root, id);
    assert.deepEqual([done.startedAt, done.segments[0].durationMs, done.unknownMs], [startedAt, null, null], `${id}: no 0/negative duration, no zero-gap claim`);
  }
  // A segment reaching OUTSIDE the invocation is malformed: the accounting must be unknown, not a
  // zero gap the record invents by absorbing the difference.
  const deps = progress.depsOf({ nowMs: () => 1000, uuid: () => 'exec-stray' });
  const record = progress.createExecution({ root, logPath: '/w/b-9.log' }, deps);
  record.segments.push({ phase: 'stray', startedAt: 500, finishedAt: 900 });
  progress.finalizeExecution(record, { state: 'finished' }, deps);
  const stray = progress.readExecution(root, 'exec-stray');
  assert.deepEqual([stray.segments[0].durationMs, stray.unknownMs], [400, null], 'a boundary outside the invocation makes unknownMs unknown');
});

test('a telemetry write failure is surfaced after the worktree and fd are released', async (t) => {
  const progress = require('../lib/landing/execution-progress');
  // (a) The very FIRST persist fails: `executions` exists as a FILE, so no record can be written.
  const root = tmpRoot('writefail-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  state.ensureDirs(root);
  fs.writeFileSync(path.join(root, 'executions'), 'not a directory');
  const ctx = gateCtx(root);
  await withTrain(stubTrain(), async () => {
    await assert.rejects(gate.runGate(ctx));
  });
  const log = fs.readFileSync(ctx.logFile, 'utf8');
  assert.match(log, /\[gate\] execution record write failed: /, 'the failure is reported into the log');
  assert.match(log, /\[worktree\] \{"removed":true\}/, 'the worktree was still removed and the fd released');

  // (b) The CLEANUP phase's own boundary write fails: cleanup must still run.
  const root2 = tmpRoot('cleanupwrite-');
  t.after(() => fs.rmSync(root2, { recursive: true, force: true }));
  state.ensureDirs(root2);
  const ctx2 = gateCtx(root2);
  const breakTelemetry = async () => {
    fs.rmSync(progress.executionsDir(root2), { recursive: true, force: true });
    fs.writeFileSync(progress.executionsDir(root2), 'not a directory');
    return { status: 1, signal: null };
  };
  await withTrain(stubTrain({ runShell: breakTelemetry }), async () => {
    await assert.rejects(gate.runGate(ctx2));
  });
  assert.match(fs.readFileSync(ctx2.logFile, 'utf8'), /\[worktree\] \{"removed":true\}/, 'cleanup ran although its own telemetry boundary failed');

  // (c) An original error PLUS a cleanup error: the original is what the caller sees, the secondary
  // error is attached to it rather than masking it.
  const root3 = tmpRoot('origerr-');
  t.after(() => fs.rmSync(root3, { recursive: true, force: true }));
  state.ensureDirs(root3);
  const boom = Object.assign(new Error('the gate command could not be spawned'), { code: 'git_failed' });
  const cleanupBoom = Object.assign(new Error('worktree could not be removed'), { code: 'git_failed' });
  // The command throws AFTER the worktree exists, so cleanup really runs — and really fails.
  const failCommand = async () => { throw boom; };
  await withTrain(stubTrain({ runShell: failCommand, cleanupError: cleanupBoom }), async () => {
    await assert.rejects(gate.runGate(gateCtx(root3, { uuid: () => 'exec-orig' })), (error) => {
      assert.equal(error, boom, 'the ORIGINAL error is what the caller sees');
      assert.equal(error.executionError, cleanupBoom, 'the secondary cleanup error is attached, never masked');
      return true;
    });
  });
  const record = progress.readExecution(root3, 'exec-orig');
  assert.deepEqual([record.state, record.errorCode, record.segments.map((s) => s.phase)],
    ['error', 'git_failed', ['materialize', 'gate:stub', 'cleanup']]);
});

test('inspectInclusion is read-only, honest and repeatable', () => {
  const progress = require('../lib/landing/execution-progress');
  const jobs = [{ id: 'job-in', tip: 'aaa', state: 'blocked' }, { id: 'job-out', tip: 'bbb', state: 'queued' },
    { id: 'job-unknown', tip: 'ccc', progress: { verification: 'pending' } }, { id: 'job-no-tip', tip: null }];
  const before = JSON.stringify(jobs);
  const probe = (tip) => { if (tip === 'ccc') throw Object.assign(new Error('git unavailable'), { code: 'spawn_failed' }); return tip === 'aaa'; };
  const rows = progress.inspectInclusion(jobs, 'zzz', probe);
  assert.deepEqual(rows.map((row) => [row.jobId, row.targetOid, row.included, row.verification, row.reason]), [
    ['job-in', 'zzz', true, 'unknown', 'ancestor-proven'], ['job-out', 'zzz', false, 'unknown', 'not-an-ancestor'],
    ['job-unknown', 'zzz', null, 'pending', 'probe_error:spawn_failed'], ['job-no-tip', 'zzz', null, 'unknown', 'no_tip']]);
  assert.deepEqual(progress.inspectInclusion(jobs, 'zzz', probe), rows, 'repeat calls are identical');
  assert.equal(progress.inspectInclusion(jobs, 'zzz', () => 2)[0].included, null, 'a non-boolean probe answer is never a claim');
  assert.equal(progress.inspectInclusion(jobs, null, () => true)[0].included, null, 'no target, no inclusion claim');
  assert.equal(JSON.stringify(jobs), before, 'the reader mutates no job record');
});
