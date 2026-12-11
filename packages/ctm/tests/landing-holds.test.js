'use strict';
// Acceptance tests for queue holds.
//
// THE CONTRACT. A job that conflicts with main is written back to `queued` silently by the train
// builder (lib/landing/batch-runner.js), skipped every round, and nobody tells the submitting
// session. The answer is "held, not killed": the job keeps its id, its place in
// `queue.json` and its `state: 'queued'`, is excluded from the runnable set (`!isHeld(job)`), and
// carries a `hold` record plus the `attention` notice its session is owed.
//
// WHAT THIS FILE OWNS. The queue-side halves of the contract, on a SCRATCH landing store under
// os.tmpdir() (never the live `.git/landing`): the hold/release/escalate writers, the two requeue-path
// integrations (`sweepConflictPreviews`, `ejectMembers`), the `retipQueuedJob` release, the runnable
// filter, the train-build skip rule, and the two CLI surfaces (`land release`, `land status`).
//
// The CLI cases drive `node bin/land.js` through tests/helpers/landing-world.js (which resolves the
// binary, sanitizes git's env and owns the scratch world's teardown); a world's runner is never
// started for them, so nothing here races a gate.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const attentionLib = require('../lib/attention');
const batchRunner = require('../lib/landing/batch-runner');
const queue = require('../lib/landing/queue');
// The per-reason sentence (`holdText`) is a plain module export of `queue-holds.js` — the
// facade `lib/landing/queue.js` does not re-export it.
const queueHolds = require('../lib/landing/queue-holds');
const state = require('../lib/landing/state');
const { createWorldRegistry } = require('./helpers/landing-world');

// --- the scratch landing store -------------------------------------------------------------------

// The ONE sentence a
// `reason: 'conflict'` hold shows. It names the FULL base oid the submitter must merge (never the
// truncated `detail` form) and tells the truth about obtaining it — the remedy sentence comes from the
// one remedy table (`lib/landing/remedies.js`), so there is no second copy of it here to drift.
const conflictNextStep = (target, branch, base) =>
  `merge ${target} (base ${base}) into ${branch}, resolve, commit through the gate, then run land submit. `
  + 'Note: the base oid cannot be fetched on this box — `land sync` pulls origin only and the forward op '
  + 'has no integrator-to-mirror stage to deliver it.';

const roots = [];

function store(prefix = 'landing-holds-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  state.ensureDirs(root);
  return root;
}

after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

// One job on disk, in the state a case needs. `queue.enqueue` is the queue's own writer, so the
// fixture is exactly what `land submit` would have left behind; a non-`queued` state is reached
// through `finishJob`, the same terminal write a runner does.
function seed(root, { id, branch = 'b1', tip = 'a'.repeat(40), session = 'session-holds', kind = null, jobState = 'queued', extra = {} } = {}) {
  const job = {
    contract: state.CONTRACT,
    id,
    repo: path.join(root, '..'),
    branch,
    tip,
    title: `${branch}: fixture`,
    kind,
    submittedBy: { session, pid: process.pid, cwd: root },
    state: 'queued',
    reason: null,
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    base: null,
    train: null,
    tree: null,
    verdict: null,
    conflictPaths: [],
    conflictPreview: null,
    overlapWithTarget: [],
    policySource: 'refs/heads/main',
    runnerPid: null,
    timestamps: { queued: queue.nowIso() },
    gateLog: null,
    ...extra,
  };
  queue.enqueue(root, job);
  if (jobState !== 'queued') queue.finishJob(root, id, { state: jobState, reason: null });
  return queue.readJob(root, id);
}

function rows(root) {
  const dir = queue.metricsDir(root);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean)) {
      out.push(JSON.parse(line));
    }
  }
  return out;
}

function transitions(root) {
  return rows(root).filter((row) => row.from !== undefined && row.to !== undefined);
}

function reasonsFor(root, reason) {
  return transitions(root).filter((row) => row.reason === reason);
}

// --- holdJob holds a queued job in place ------------------------------------------------

describe('holdJob/4 holds a queued job in place and tells its session', () => {
  test('the job keeps `queued`, its position, and the exact conflict attention text', () => {
    const root = store();
    seed(root, { id: 'first-1', branch: 'other' });
    seed(root, { id: 'j-1', branch: 'b1', tip: 'deadbeef'.repeat(5), session: 'session-holds' });
    seed(root, { id: 'later-1', branch: 'other' });
    const orderBefore = queue.readQueue(root).order.slice();

    const next = queue.holdJob(root, 'j-1', { reason: 'conflict', paths: ['count.txt', 'src/a.js'], base: 'cafebabecafe0000000000000000000000000000', by: 'preview' });

    assert.equal(next.state, 'queued', 'a hold is not a terminal state — the job is still the queue\'s');
    assert.equal(next.hold.reason, 'conflict');
    assert.equal(next.hold.by, 'preview');
    assert.deepEqual(next.hold.paths, ['count.txt', 'src/a.js']);
    assert.equal(next.hold.base, 'cafebabecafe0000000000000000000000000000');
    assert.match(next.hold.since, /^\d{4}-\d{2}-\d{2}T/);

    // The exact text, character for character: `pos` is the 1-based place in `readQueue().order`
    // (j-1 sits second) and `base` is clipped to its first ten characters.
    const detail = 'Landing job j-1 (b1) is HELD at position 2: it conflicts with main at cafebabeca on count.txt, src/a.js.';
    const nextStep = conflictNextStep('main', 'b1', 'cafebabecafe0000000000000000000000000000');
    assert.equal(next.attention.detail, detail);
    assert.equal(next.attention.next_step, nextStep);
    assert.equal(next.attention.continues_when, 'from its current position when the new tip is submitted');
    assert.equal(next.attention.source, 'landing');
    assert.equal(next.attention.item, 'j-1');
    assert.equal(next.attention.reason, 'conflict');
    assert.equal(next.attention.session, 'session-holds');
    // The id is deterministic per (source, item, reason, cause) — which is what makes a sweep
    // that runs every few seconds deliver ONE notice.
    assert.equal(next.attention.id, attentionLib.attentionId({
      source: 'landing', item: 'j-1', reason: 'conflict', cause: `${next.tip}|${next.hold.base}|count.txt,src/a.js`,
    }));
    assert.equal(next.hold.attention_id, next.attention.id);

    // The hold writes the JOB FILE and nothing else — the queue order (and therefore the job's
    // position and priority) is untouched, and the run it was in is over (`timestamps.started` gone).
    assert.deepEqual(queue.readQueue(root).order, orderBefore);
    assert.equal(next.timestamps.started, undefined);
    assert.deepEqual(queue.readJob(root, 'j-1'), next, 'the record on disk is the record returned');
    assert.equal(queue.positionOf(root, 'j-1'), 2);

    const row = reasonsFor(root, 'hold:conflict');
    assert.equal(row.length, 1, JSON.stringify(rows(root)));
    assert.equal(row[0].contract, 1, 'a hold writes a TRANSITION row, never an event row');
    assert.equal(row[0].jobId, 'j-1');
    assert.equal(row[0].from, 'queued');
    assert.equal(row[0].to, 'queued');
  });

  test('the gate_failed hold names the attributed files and the gate log', () => {
    const root = store();
    seed(root, { id: 'g-1', branch: 'b2', session: 'session-holds' });

    const next = queue.holdJob(root, 'g-1', {
      reason: 'gate_failed', failing: ['tests/a.test.js', 'lib/b.js'], log: '/tmp/gates/g-1.log', by: 'attribution',
    });

    assert.equal(next.state, 'queued');
    assert.equal(next.hold.attention_id, next.attention.id);
    assert.equal(
      next.attention.detail,
      'Landing job g-1 (b2) is HELD at position 1: the batch gate failed on files attributed to it: tests/a.test.js, lib/b.js (log: /tmp/gates/g-1.log).',
    );
    assert.equal(next.attention.next_step, 'fix the failure on b2, commit through the gate, then run land submit.');
    assert.equal(next.attention.continues_when, 'from its current position when the new tip is submitted');
    assert.deepEqual(next.hold.failing, ['tests/a.test.js', 'lib/b.js']);
    assert.equal(next.hold.log, '/tmp/gates/g-1.log');
    // A gate_failed hold carries no conflict paths or base: the two reasons never blend.
    assert.deepEqual(next.hold.paths, []);
    assert.equal(next.hold.base, null);
    // Without a log the parenthetical is dropped entirely, never rendered as `(log: )`.
    const bare = store();
    seed(bare, { id: 'g-2', branch: 'b3', session: 'session-holds' });
    const withoutLog = queue.holdJob(bare, 'g-2', { reason: 'gate_failed', failing: ['x.js'], by: 'attribution' });
    assert.equal(
      withoutLog.attention.detail,
      'Landing job g-2 (b3) is HELD at position 1: the batch gate failed on files attributed to it: x.js.',
    );
  });

  test('a job with no submitter session is still held, with no notice to raise', () => {
    const root = store();
    seed(root, { id: 'n-1', branch: 'b1', session: null });

    const next = queue.holdJob(root, 'n-1', { reason: 'conflict', paths: ['count.txt'], base: 'a'.repeat(40), by: 'preview' });

    assert.equal(next.state, 'queued');
    assert.equal(next.hold.reason, 'conflict');
    assert.equal(next.hold.attention_id, null);
    assert.equal(next.attention, null, 'nothing to deliver — but the job is still not runnable');
    assert.equal(reasonsFor(root, 'hold:conflict').length, 1);
  });

  test('a second hold with the same (tip, base, paths) writes nothing at all', () => {
    const root = store();
    seed(root, { id: 'i-1', branch: 'b1', tip: 'tip-1', session: 'session-holds' });
    const opts = { reason: 'conflict', paths: ['count.txt'], base: 'b'.repeat(40), by: 'preview' };

    const first = queue.holdJob(root, 'i-1', opts);
    const before = rows(root).length;
    const second = queue.holdJob(root, 'i-1', opts);

    assert.equal(second.hold.since, first.hold.since, 'the hold is not re-stamped');
    assert.equal(second.hold.attention_id, first.hold.attention_id);
    assert.equal(rows(root).length, before, 'an idempotent hold appends no transition row');
    assert.equal(reasonsFor(root, 'hold:conflict').length, 1);
  });

  test('a terminal job and an unknown id are never held', () => {
    const root = store();
    seed(root, { id: 'landed-1', branch: 'b1', jobState: 'landed' });
    seed(root, { id: 'blocked-1', branch: 'b2', jobState: 'blocked' });

    const landed = queue.holdJob(root, 'landed-1', { reason: 'conflict', by: 'preview' });
    assert.equal(landed.hold, undefined, 'a landed job is not the queue\'s to hold');
    assert.equal(queue.holdJob(root, 'blocked-1', { reason: 'conflict', by: 'preview' }).hold, undefined);
    assert.equal(queue.holdJob(root, 'nope', { reason: 'conflict', by: 'preview' }), null);
    assert.deepEqual(reasonsFor(root, 'hold:conflict'), []);
  });

  test('a queued `kind: sync` publish job is never held (excluded: `land sync` would wait forever)', () => {
    const root = store();
    seed(root, { id: 's-1', branch: 'landing/origin-main', kind: 'sync' });

    const next = queue.holdJob(root, 's-1', { reason: 'conflict', paths: ['count.txt'], base: 'a'.repeat(40), by: 'preview' });
    assert.equal(next.hold, undefined, 'a sync job keeps no hold');
    assert.equal(next.state, 'queued');
    assert.equal(queue.isHeld(queue.readJob(root, 's-1')), false);
    assert.deepEqual(reasonsFor(root, 'hold:conflict'), []);
  });

  test('a held job is not runnable — peek and takeNextBatch skip it, three calls running', () => {
    const root = store();
    seed(root, { id: 'a-held', branch: 'b1', session: 'session-holds' });
    queue.holdJob(root, 'a-held', { reason: 'conflict', paths: ['count.txt'], base: 'a'.repeat(40), by: 'preview' });

    for (let call = 0; call < 3; call += 1) {
      assert.deepEqual(queue.peekRunnable(root, { targetTip: null }), [], `peek call ${call}`);
      let emptied = 0;
      const taken = queue.takeNextBatch(root, { targetTip: null, window: 8, onEmpty: () => { emptied += 1; } });
      assert.deepEqual(taken, [], `takeNextBatch call ${call}`);
      assert.equal(emptied, 1, 'every candidate held is the same as an empty queue for the runner');
      assert.equal(queue.readJob(root, 'a-held').state, 'queued', 'the job keeps its place, call after call');
    }

    // With a runnable job behind it the held job is skipped rather than blocking the queue, and it
    // is still `queued` at its own position afterwards.
    seed(root, { id: 'z-free', branch: 'b2' });
    assert.deepEqual(queue.peekRunnable(root, { targetTip: null }), ['z-free']);
    const taken = queue.takeNextBatch(root, { targetTip: null, window: 8 });
    assert.deepEqual(taken.map((job) => job.id), ['z-free']);
    assert.equal(queue.readJob(root, 'a-held').state, 'queued');
    assert.equal(queue.positionOf(root, 'a-held'), 1, 'the held job still owns position 1');
    // The take itself is the proof the held job was not a candidate: it is still `queued`, never
    // marked `in_progress`, while the job behind it was.
    assert.equal(transitions(root).filter((row) => row.jobId === 'a-held' && row.to === 'in_progress').length, 0);
  });
});

// --- release, escalation ----------------------------------------------------------------

describe('releaseHold moves the record to history; markHoldEscalated fires once per reason', () => {
  test('release writes the released attention, a holdHistory entry and one transition row', () => {
    const root = store();
    seed(root, { id: 'r-1', branch: 'b1', session: 'session-holds' });
    queue.holdJob(root, 'r-1', { reason: 'conflict', paths: ['count.txt'], base: 'b'.repeat(40), by: 'preview' });

    const released = queue.releaseHold(root, 'r-1', { how: 'owner' });

    assert.equal(released.hold, undefined, 'a released hold is DELETED — that is what isHeld reads');
    assert.equal(queue.isHeld(released), false);
    assert.equal(released.holdHistory.length, 1);
    assert.equal(released.holdHistory[0].reason, 'conflict');
    assert.equal(released.holdHistory[0].how, 'owner');
    assert.match(released.holdHistory[0].released_at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(released.attention.reason, 'released');
    assert.equal(
      released.attention.detail,
      'Landing job r-1 (b1) is no longer held (owner); it continues at position 1.',
    );
    assert.equal(released.attention.next_step, 'nothing — it continues on its own.');
    assert.equal(released.attention.continues_when, '');
    assert.equal(released.attention.id, attentionLib.attentionId({
      source: 'landing', item: 'r-1', reason: 'released', cause: `owner|${released.holdHistory[0].released_at}`,
    }));
    const row = reasonsFor(root, 'hold_released:owner');
    assert.equal(row.length, 1, JSON.stringify(rows(root)));
    assert.equal(row[0].contract, 1);
    assert.equal(row[0].to, 'queued');
    assert.equal(queue.readJob(root, 'r-1').hold, undefined, 'the release is on disk');
  });

  test('releasing a job that is not held is a no-op — no empty history, no spurious row', () => {
    const root = store();
    seed(root, { id: 'plain-1', branch: 'b1' });
    const before = rows(root).length;

    const same = queue.releaseHold(root, 'plain-1', { how: 'retip' });

    assert.equal(same.holdHistory, undefined);
    assert.equal(rows(root).length, before, JSON.stringify(rows(root)));
    assert.equal(queue.releaseHold(root, 'nope', { how: 'retip' }), null);
  });

  test('markHoldEscalated records each REASON once and never releases the hold', () => {
    const root = store();
    seed(root, { id: 'e-1', branch: 'b1', session: 'session-holds' });
    queue.holdJob(root, 'e-1', { reason: 'conflict', paths: ['count.txt'], base: 'b'.repeat(40), by: 'preview' });

    const first = queue.markHoldEscalated(root, 'e-1', { why: 'session_gone' });
    assert.deepEqual(first.hold.escalated.why, 'session_gone');
    assert.match(first.hold.escalated.at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(first.state, 'queued', 'escalation is never a cancellation');

    // ONE record per REASON, not one per hold — a different pass escalating with a
    // different reason must still be recorded (a job can be escalated by more than one pass, and
    // keeping only the first pass's mark would lose the rest). `escalated` stays the single summary row every reader reads
    // (`land status`'s `hold.escalated.why`), and it is the LATEST escalation.
    const second = queue.markHoldEscalated(root, 'e-1', { why: 'deadline' });
    assert.equal(second.hold.escalated.why, 'deadline', 'the summary row is the latest escalation');
    assert.deepEqual((second.hold.escalations || []).map((row) => row.why), ['session_gone', 'deadline']);

    // ... and the SAME reason is never recorded twice, so a re-run delivers nothing new.
    const third = queue.markHoldEscalated(root, 'e-1', { why: 'deadline' });
    assert.equal((third.hold.escalations || []).length, 2, 'one row per reason');
    assert.equal(third.hold.escalated.at, second.hold.escalated.at, 'the same reason keeps its original row');

    // Nothing to escalate on an unheld job.
    seed(root, { id: 'e-2', branch: 'b2' });
    assert.equal(queue.markHoldEscalated(root, 'e-2', { why: 'x' }).hold, undefined);
  });

  test('holdTag renders `HELD:<reason>` and adds the escalation once it fired', () => {
    const root = store();
    seed(root, { id: 't-1', branch: 'b1', session: 'session-holds' });
    assert.equal(queue.holdTag(queue.readJob(root, 't-1')), '', 'an unheld row is byte-identical to before');

    queue.holdJob(root, 't-1', { reason: 'conflict', paths: ['count.txt'], base: 'b'.repeat(40), by: 'preview' });
    assert.equal(queue.holdTag(queue.readJob(root, 't-1')), ' HELD:conflict');

    queue.markHoldEscalated(root, 't-1', { why: 'session_gone' });
    assert.equal(queue.holdTag(queue.readJob(root, 't-1')), ' HELD:conflict (escalated: session_gone)');
  });
});

// --- the expiry -------------------
//
// The expiry is exercised end to end in tests/landing-conflict-park.test.js (a target-move re-hold carries
// `firstSince`, a new tip restarts it). Here: the writer itself — what a park leaves behind, and
// everything it refuses.

describe('parkConflictHold takes a conflict hold out of the queue, once', () => {
  test('parks a conflict-held job: out of the order, released `how: parked`, ONE transition row', () => {
    const root = store();
    seed(root, { id: 'pk-1', branch: 'b-pk', tip: 'tip-pk', session: 'session-holds' });
    const held = queue.holdJob(root, 'pk-1', { reason: 'conflict', paths: ['count.txt'], base: 'b'.repeat(40), by: 'preview' });

    const parked = queue.parkConflictHold(root, 'pk-1', { why: 'conflict_expired' });

    assert.equal(parked.state, 'parked_conflict');
    assert.equal(queue.TERMINAL_STATES.includes('parked_conflict'), true, 'terminal: the runner can never pick it');
    assert.equal(queue.isHeld(parked), false, 'the hold is released...');
    assert.equal(parked.hold, undefined);
    assert.equal(parked.holdHistory.length, 1);
    assert.equal(parked.holdHistory[0].how, 'parked');
    assert.equal(parked.holdHistory[0].reason, 'conflict');
    assert.equal(parked.holdHistory[0].released_at, parked.parked.at, 'the release instant IS the park instant');
    assert.match(parked.parked.at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(parked.parked.why, 'conflict_expired');
    assert.deepEqual(parked.parked.paths, ['count.txt']);
    assert.equal(parked.parked.base, 'b'.repeat(40));
    assert.equal(parked.parked.firstSince, held.hold.firstSince, 'the conflict age rides the park');
    assert.ok(Number.isFinite(parked.parked.ageMs) && parked.parked.ageMs >= 0);
    assert.deepEqual(queue.readQueue(root).order, [], 'out of the ordering authority');
    assert.equal(queue.isSettledForWaiter(parked), true, 'a waiter is settled by a park, not left blocking');

    const row = reasonsFor(root, 'parked_conflict');
    assert.equal(row.length, 1, JSON.stringify(rows(root)));
    assert.equal(row[0].contract, 1);
    assert.equal(row[0].jobId, 'pk-1');
    assert.equal(row[0].from, 'queued');
    assert.equal(row[0].to, 'parked_conflict');

    // Idempotent: a second park (a sweep tick that re-reads its own write) changes nothing at all.
    const writes = rows(root).length;
    const again = queue.parkConflictHold(root, 'pk-1', { why: 'conflict_expired' });
    assert.equal(again.state, 'parked_conflict');
    assert.equal(again.parked.at, parked.parked.at);
    assert.equal(rows(root).length, writes, 'no second row');
  });

  test('refuses a non-conflict hold, a terminal job and an unknown id — writing nothing', () => {
    const root = store();
    seed(root, { id: 'gf-1', branch: 'b1', session: 'session-holds' });
    queue.holdJob(root, 'gf-1', { reason: 'gate_failed', failing: ['x.js'], by: 'attribution' });
    seed(root, { id: 'done-1', branch: 'b2', jobState: 'landed' });
    seed(root, { id: 'gone-1', branch: 'b3', session: 'session-holds' });
    queue.holdJob(root, 'gone-1', { reason: 'conflict', paths: ['count.txt'], base: 'a'.repeat(40), by: 'preview' });
    queue.finishJob(root, 'gone-1', { state: 'canceled', reason: null });
    const writes = rows(root).length;

    assert.equal(queue.parkConflictHold(root, 'gf-1', { why: 'x' }).state, 'queued', 'only a CONFLICT hold expires');
    assert.equal(queue.readJob(root, 'gf-1').hold.reason, 'gate_failed');
    assert.equal(queue.parkConflictHold(root, 'done-1', { why: 'x' }).state, 'landed');
    assert.equal(queue.parkConflictHold(root, 'gone-1', { why: 'x' }).state, 'canceled', 'a terminal job has already left');
    assert.equal(queue.parkConflictHold(root, 'nope', { why: 'x' }), null);
    assert.deepEqual(reasonsFor(root, 'parked_conflict'), []);
    assert.equal(rows(root).length, writes, JSON.stringify(rows(root)));
    assert.deepEqual(queue.readQueue(root).order, ['gf-1']);
  });
});

// --- the preview sweep holds and releases ------------------------------------------------

describe('sweepConflictPreviews holds an uncovered conflict and releases it when the target moves', () => {
  // The sweep's Git face is injected: `deps` is `{revParseOrNull, branchRef, mergeTree, pathCoverage,
  // progress}` and nothing here touches a repository.
  const TARGET = 'refs/heads/main';
  const TIP = 'f'.repeat(40);

  function sweepDeps({ conflicts }) {
    const seen = [];
    return {
      seen,
      deps: {
        revParseOrNull: (workdir, ref) => (ref === TARGET ? TIP : null),
        branchRef: (name) => `refs/heads/${name}`,
        mergeTree: (workdir, base, tip) => {
          seen.push({ base, tip });
          return { conflicts, tree: null };
        },
        pathCoverage: (config, paths) => ({ uncovered: paths, covered: [] }),
        progress: () => {},
      },
    };
  }

  test('an uncovered conflict against the target tip is written AND held `by: preview`', () => {
    const root = store();
    seed(root, { id: 'p-1', branch: 'b1', tip: 'tip-p1', session: 'session-holds' });
    const { deps, seen } = sweepDeps({ conflicts: ['count.txt'] });

    const written = queue.sweepConflictPreviews({ root }, '/repo', { target: 'main' }, deps);

    assert.equal(written, 1, 'the preview changed, so the sweep reports one write');
    const held = queue.readJob(root, 'p-1');
    assert.equal(held.state, 'queued');
    assert.equal(held.hold.reason, 'conflict');
    assert.equal(held.hold.by, 'preview');
    assert.deepEqual(held.hold.paths, ['count.txt']);
    assert.equal(held.hold.base, TIP);
    assert.deepEqual(held.conflictPreview.paths, ['count.txt']);
    assert.deepEqual(seen, [{ base: TIP, tip: 'tip-p1' }]);
    assert.equal(held.attention.continues_when, 'from its current position when the new tip is submitted');

    // A second pass with the same conflict re-writes nothing (the preview is unchanged) and leaves
    // the hold — and its `since` — exactly where they were.
    const writtenAgain = queue.sweepConflictPreviews({ root }, '/repo', { target: 'main' }, sweepDeps({ conflicts: ['count.txt'] }).deps);
    assert.equal(writtenAgain, 0);
    assert.equal(queue.readJob(root, 'p-1').hold.since, held.hold.since);
  });

  test('a later sweep with no conflict releases the hold as `target_moved`', () => {
    const root = store();
    seed(root, { id: 'p-2', branch: 'b1', tip: 'tip-p2', session: 'session-holds' });
    queue.sweepConflictPreviews({ root }, '/repo', { target: 'main' }, sweepDeps({ conflicts: ['count.txt'] }).deps);
    assert.equal(queue.isHeld(queue.readJob(root, 'p-2')), true);

    const written = queue.sweepConflictPreviews({ root }, '/repo', { target: 'main' }, sweepDeps({ conflicts: [] }).deps);

    assert.equal(written, 1, 'the cleared preview is a write too');
    const job = queue.readJob(root, 'p-2');
    assert.equal(job.hold, undefined);
    assert.equal(job.conflictPreview, null);
    assert.equal(job.holdHistory[0].how, 'target_moved');
    assert.equal(job.attention.reason, 'released');
    assert.equal(
      job.attention.detail,
      'Landing job p-2 (b1) is no longer held (target_moved); it continues at position 1.',
    );
    const row = reasonsFor(root, 'hold_released:target_moved');
    assert.equal(row.length, 1, JSON.stringify(rows(root)));
    assert.equal(row[0].contract, 1);
    // The job is runnable again with no further action.
    assert.deepEqual(queue.peekRunnable(root, { targetTip: null }), ['p-2']);
  });

  test('a job already held for another reason is not released by a cleared preview', () => {
    const root = store();
    seed(root, { id: 'p-3', branch: 'b1', tip: 'tip-p3', session: 'session-holds' });
    queue.holdJob(root, 'p-3', { reason: 'gate_failed', failing: ['x.js'], by: 'attribution' });

    queue.sweepConflictPreviews({ root }, '/repo', { target: 'main' }, sweepDeps({ conflicts: [] }).deps);

    const job = queue.readJob(root, 'p-3');
    assert.equal(job.hold.reason, 'gate_failed', 'only a CONFLICT hold is the sweep\'s to clear');
    assert.equal(job.holdHistory, undefined);
  });

  test('a terminal job is not previewed and an uncomputable merge is skipped, never held', () => {
    const root = store();
    seed(root, { id: 'p-4', branch: 'b1', tip: 'tip-p4', session: 'session-holds', jobState: 'landed' });
    seed(root, { id: 'p-5', branch: 'b2', tip: 'tip-p5', session: 'session-holds' });
    const deps = {
      revParseOrNull: () => TIP,
      branchRef: (name) => `refs/heads/${name}`,
      mergeTree: () => { throw new Error('merge-tree exploded'); },
      pathCoverage: () => ({ uncovered: [], covered: [] }),
      progress: () => {},
    };

    assert.equal(queue.sweepConflictPreviews({ root }, '/repo', { target: 'main' }, deps), 0);
    assert.equal(queue.readJob(root, 'p-5').hold, undefined);
    assert.equal(queue.readJob(root, 'p-5').conflictPreview, null);
  });
});

// --- a re-tip is the fix ---------------------------------------------------------------

describe('retipQueuedJob releases the hold as `retip`, in place', () => {
  test('the re-tipped job is released, keeps its position, and is runnable again', () => {
    const root = store();
    seed(root, { id: 'other-1', branch: 'other' });
    seed(root, { id: 'rt-1', branch: 'b1', tip: 'old-tip', session: 'session-holds' });
    queue.holdJob(root, 'rt-1', { reason: 'conflict', paths: ['count.txt'], base: 'b'.repeat(40), by: 'preview' });
    const orderBefore = queue.readQueue(root).order.slice();

    const result = queue.retipQueuedJob(root, 'rt-1', { newTip: 'new-tip' });

    assert.equal(result.ok, true);
    assert.equal(result.position, 2, 'the re-tip keeps the job\'s place in the queue');
    assert.deepEqual(queue.readQueue(root).order, orderBefore);
    assert.equal(result.job.tip, 'new-tip');
    assert.equal(result.job.hold, undefined);
    assert.equal(result.job.holdHistory[0].how, 'retip');
    assert.equal(result.job.attention.reason, 'released');
    assert.equal(
      result.job.attention.detail,
      'Landing job rt-1 (b1) is no longer held (retip); it continues at position 2.',
    );
    assert.equal(reasonsFor(root, 'hold_released:retip').length, 1, JSON.stringify(rows(root)));
    assert.deepEqual(queue.peekRunnable(root, { targetTip: null }), ['other-1', 'rt-1']);
  });

  test('a re-tip of a job that was never held grows no holdHistory', () => {
    const root = store();
    seed(root, { id: 'rt-2', branch: 'b1', tip: 'old-tip' });

    const result = queue.retipQueuedJob(root, 'rt-2', { newTip: 'new-tip' });

    assert.equal(result.ok, true);
    assert.equal(result.job.holdHistory, undefined);
    assert.deepEqual(reasonsFor(root, 'hold_released:retip'), []);
  });
});

// --- the train-build skip rule ----------------------------------------------------------

describe('the train-build skip holds only a conflict that survives against the TARGET', () => {
  const TARGET_TIP = 'e'.repeat(40);

  function member(id) {
    return { id, branch: `b-${id}`, tip: `${id}-tip`, kind: 'lane' };
  }

  test('a chain-only conflict (targetConflicts → []) requeues with a `train_skip_chain_conflict` row', () => {
    const root = store();
    seed(root, { id: 's-1', branch: 'b-s-1', tip: 's-1-tip', session: 'session-holds' });
    // The member is where the train builder leaves it: `in_progress`, so the requeue is a real
    // transition (in_progress → queued) and not a no-op spread.
    queue.takeNextBatch(root, { targetTip: null, window: 1 });
    assert.equal(queue.readJob(root, 's-1').state, 'in_progress');
    const progress = [];
    batchRunner.configure({ targetConflicts: () => [], progress: (line) => progress.push(line) });

    const outcome = batchRunner.settleTrainSkip(
      { root },
      member('s-1'),
      { paths: ['count.txt'], head: 'c'.repeat(40), workdir: '/repo', config: { target: 'main' }, targetTip: TARGET_TIP },
    );

    assert.deepEqual(outcome, { held: false, againstTarget: [] });
    const job = queue.readJob(root, 's-1');
    assert.equal(job.state, 'queued', 'a chain-only conflict is this train\'s — the job stays runnable');
    assert.equal(job.hold, undefined, 'NOT held: a re-tip cannot remove a chain-only conflict');
    assert.deepEqual(job.conflictPreview.paths, ['count.txt']);
    assert.equal(job.conflictPreview.base, 'c'.repeat(40), 'the preview is measured against the chain head');
    const row = reasonsFor(root, 'train_skip_chain_conflict');
    assert.equal(row.length, 1, JSON.stringify(rows(root)));
    assert.equal(row[0].from, 'in_progress');
    assert.equal(row[0].to, 'queued');
    assert.equal(row[0].contract, 1);
    assert.ok(progress.some((line) => line.includes('conflicts with the train chain')), JSON.stringify(progress));
  });

  test('a conflict that survives against the TARGET holds the member `by: train_build`', () => {
    const root = store();
    seed(root, { id: 's-2', branch: 'b-s-2', tip: 's-2-tip', session: 'session-holds' });
    queue.takeNextBatch(root, { targetTip: null, window: 1 });
    batchRunner.configure({ targetConflicts: () => ['count.txt', 'src/a.js'], progress: () => {} });

    const outcome = batchRunner.settleTrainSkip(
      { root },
      member('s-2'),
      { paths: ['count.txt'], head: 'c'.repeat(40), workdir: '/repo', config: { target: 'main' }, targetTip: TARGET_TIP },
    );

    assert.equal(outcome.held, true);
    assert.deepEqual(outcome.againstTarget, ['count.txt', 'src/a.js']);
    const job = queue.readJob(root, 's-2');
    assert.equal(job.state, 'queued', 'held, never killed');
    assert.equal(job.hold.reason, 'conflict');
    assert.equal(job.hold.by, 'train_build');
    assert.deepEqual(job.hold.paths, ['count.txt', 'src/a.js']);
    assert.equal(job.hold.base, TARGET_TIP);
    assert.equal(job.attention.next_step, conflictNextStep('main', 'b-s-2', TARGET_TIP));
    assert.deepEqual(reasonsFor(root, 'train_skip_chain_conflict'), [], 'a held member is not a silent requeue');
    assert.equal(reasonsFor(root, 'hold:conflict').length, 1);
    assert.deepEqual(queue.peekRunnable(root, { targetTip: null }), [], 'a held member is not runnable');
    batchRunner.configure({ targetConflicts: undefined });
  });

  test('an uncomputable target comparison keeps today\'s requeue and reports it', () => {
    const root = store();
    seed(root, { id: 's-3', branch: 'b-s-3', tip: 's-3-tip', session: 'session-holds' });
    queue.takeNextBatch(root, { targetTip: null, window: 1 });
    const progress = [];
    batchRunner.configure({
      targetConflicts: () => { throw new Error('merge-tree exploded'); },
      progress: (line) => progress.push(line),
    });

    const outcome = batchRunner.settleTrainSkip(
      { root },
      member('s-3'),
      { paths: ['count.txt'], head: 'c'.repeat(40), workdir: '/repo', config: { target: 'main' }, targetTip: TARGET_TIP },
    );

    assert.deepEqual(outcome, { held: false, againstTarget: [] });
    assert.equal(queue.readJob(root, 's-3').hold, undefined);
    assert.equal(reasonsFor(root, 'train_skip_chain_conflict').length, 1);
    assert.ok(progress.some((line) => line.includes('target conflict check skipped')), JSON.stringify(progress));
    batchRunner.configure({ targetConflicts: undefined });
  });

  test('inline regeneration paths are excluded by the coverage filter, never by this rule', () => {
    // The production default is `merge-tree` + `pathCoverage(config, conflicts)`: the paths a
    // `landing.regenerate` entry owns are dropped BEFORE the rule sees them, so this function is only
    // ever asked "did an UNCOVERED conflict survive". (The git half is exercised against a real
    // repository by tests-integration/landing-batch-attribution.test.js.)
    const seen = [];
    batchRunner.configure({
      targetConflicts: (m, tip) => { seen.push([m.id, tip]); return ['count.txt']; },
      progress: () => {},
    });
    try {
      assert.deepEqual(batchRunner.targetConflictsFor('/repo', { target: 'main' }, member('s-4'), TARGET_TIP), ['count.txt']);
      assert.deepEqual(seen, [['s-4', TARGET_TIP]], 'the comparison is made against the TARGET tip');
    } finally {
      batchRunner.configure({ targetConflicts: undefined });
    }
  });
});

// --- ejectMembers holds a non-sync member ------------------------------------------------

describe('ejectMembers holds a lane member `gate_failed` and keeps the batch row unchanged', () => {
  test('a non-sync member is HELD with its failing files and log; a sync member is still failed', () => {
    const root = store();
    seed(root, { id: 'm-lane', branch: 'b-lane', session: 'session-holds' });
    seed(root, { id: 'm-sync', branch: 'main', session: null, kind: 'sync' });

    const results = queue.ejectMembers(root, ['m-lane', 'm-sync'], {
      batchId: 'batch-eject', failingFiles: ['tests/a.test.js'], members: ['m-lane', 'm-sync'],
      logFile: '/tmp/gates/batch-eject.log', gateSeconds: 12, gate: { mode: 'full' },
    });

    const lane = queue.readJob(root, 'm-lane');
    assert.equal(lane.state, 'queued', 'attribution is a fix the submitter makes, so HELD');
    assert.equal(lane.hold.reason, 'gate_failed');
    assert.equal(lane.hold.by, 'attribution');
    assert.deepEqual(lane.hold.failing, ['tests/a.test.js']);
    assert.equal(lane.hold.log, '/tmp/gates/batch-eject.log');
    assert.equal(lane.verdict, null, 'a hold names no verdict — the gate judged the train, not this member');
    // The attribution record rides the HOLD exactly as it rides a terminal `failed` job — the
    // evidence is not dropped just because the member is held instead of killed (no `wake` here: the
    // caller passed none, and the record only carries what it was given).
    assert.deepEqual(lane.attributed, { batchId: 'batch-eject', failingFiles: ['tests/a.test.js'] });
    assert.equal(lane.gateLog, null, 'the job file has no gate log of its own until it is gated');
    assert.equal(lane.attention.reason, 'gate_failed');
    assert.equal(
      lane.attention.detail,
      'Landing job m-lane (b-lane) is HELD at position 2: the batch gate failed on files attributed to it: tests/a.test.js (log: /tmp/gates/batch-eject.log).',
    );
    assert.equal(lane.attention.next_step, 'fix the failure on b-lane, commit through the gate, then run land submit.');
    assert.equal(reasonsFor(root, 'hold:gate_failed').length, 1, JSON.stringify(rows(root)));

    // A `kind: 'sync'` publish job has no branch owner to fix a divergence, so it keeps today's
    // terminal `failed`/`attributed` exactly as before.
    const sync = queue.readJob(root, 'm-sync');
    assert.equal(sync.state, 'failed');
    assert.equal(sync.reason, 'attributed');
    assert.equal(sync.verdict, 'FAIL');
    assert.deepEqual(sync.attributed, { batchId: 'batch-eject', failingFiles: ['tests/a.test.js'] });
    assert.equal(sync.gateLog, '/tmp/gates/batch-eject.log');
    assert.equal(sync.hold, undefined);
    assert.equal(results.length, 2, 'both members are reported back to the caller');

    // The batch metric row is UNCHANGED: same verdict, same reason, same ejected/attribution lists.
    const batchRows = rows(root).filter((row) => row.event === 'batch');
    assert.equal(batchRows.length, 1, JSON.stringify(rows(root)));
    assert.equal(batchRows[0].batchId, 'batch-eject');
    assert.equal(batchRows[0].verdict, 'FAIL');
    assert.equal(batchRows[0].reason, 'attributed');
    assert.deepEqual(batchRows[0].members, ['m-lane', 'm-sync']);
    assert.deepEqual(batchRows[0].ejected, ['m-lane', 'm-sync']);
    assert.deepEqual(batchRows[0].failingFiles, ['tests/a.test.js']);
    assert.equal(batchRows[0].gateSeconds, 12);
  });

  test('an already-settled member is left alone, and a held one is not runnable afterwards', () => {
    const root = store();
    seed(root, { id: 'settled-1', branch: 'b1', jobState: 'landed' });
    seed(root, { id: 'lane-2', branch: 'b2', session: 'session-holds' });

    queue.ejectMembers(root, ['settled-1', 'lane-2'], { batchId: 'batch-2', failingFiles: ['x.js'], logFile: null });

    assert.equal(queue.readJob(root, 'settled-1').state, 'landed');
    assert.equal(queue.readJob(root, 'lane-2').hold.reason, 'gate_failed');
    assert.equal(queue.readJob(root, 'lane-2').hold.log, null);
    assert.deepEqual(queue.peekRunnable(root, { targetTip: null }), []);
  });

  test('the held member carries the wake evidence and its next_step leads with the rerun command', () => {
    const root = store();
    seed(root, { id: 'x-1', branch: 'b-x', session: 'session-holds' });
    const wake = 'Landing job x-1 was ejected: it introduced lint node lint.js. Re-run it: cd p && node lint.js.';

    queue.ejectMembers(root, ['x-1'], {
      batchId: 'b-1', failingFiles: ['node lint.js'], logFile: '/tmp/l.log', wake,
    });

    const job = queue.readJob(root, 'x-1');
    assert.equal(job.state, 'queued');
    assert.equal(job.hold.reason, 'gate_failed');
    assert.equal(job.hold.by, 'attribution');
    assert.deepEqual(job.hold.failing, ['node lint.js']);
    // The terminal record's `attributed` shape, on the hold: same batch, same identity list, same wake.
    assert.deepEqual(job.attributed, { batchId: 'b-1', failingFiles: ['node lint.js'], wake });
    // …and the rerun command is the FIRST thing the submitter reads, ahead of the ordinary instruction.
    assert.ok(job.attention.next_step.startsWith(wake), job.attention.next_step);
    assert.equal(job.attention.next_step, `${wake} Then fix it on b-x, commit through the gate, and run land submit.`);
  });
});

// --- the two CLI surfaces --------------------------------------------------------

describe('`land release` and `land status`', () => {
  const world = createWorldRegistry();
  after(async () => { await world.cleanup(); });
  afterEach(async () => { await world.killChildren(); });

  test('release refuses a job that is not held with job_not_held (exit 2)', () => {
    const w = world.mkWorld();
    world.seedJob(w, { id: 'cli-plain', branch: 'main', tip: w.base });

    const result = world.landSync(w, w.repo, ['release', 'cli-plain', '--json']);

    assert.equal(result.status, 2, `stdout=${result.stdout} stderr=${result.stderr}`);
    assert.match(result.stderr, /^land: error: job_not_held: job cli-plain is not held$/m, result.stderr);
    // Nothing was written: a refused release is not a transition.
    assert.equal(world.jobById(w, 'cli-plain').hold, undefined);
    assert.equal(world.jobById(w, 'cli-plain').holdHistory, undefined);
  });

  test('release clears a hold as `owner` and the job is runnable again', () => {
    const w = world.mkWorld();
    world.seedJob(w, { id: 'cli-held', branch: 'main', tip: w.base, session: 'session-cli' });
    queue.holdJob(world.landingDir(w), 'cli-held', {
      reason: 'conflict', paths: ['count.txt'], base: w.base, by: 'preview',
    });

    const result = world.landSync(w, w.repo, ['release', 'cli-held', '--json']);

    assert.equal(result.status, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
    const payload = world.payloadOf(result);
    assert.equal(payload.ok, true);
    assert.equal(payload.jobId, 'cli-held');
    assert.equal(payload.state, 'queued');
    assert.equal(payload.released, true);
    const job = world.jobById(w, 'cli-held');
    assert.equal(job.hold, undefined);
    assert.equal(job.holdHistory[0].how, 'owner');
    assert.deepEqual(queue.peekRunnable(world.landingDir(w), { targetTip: null }), ['cli-held']);

    // …and a second release is the refusal, because there is no hold left to clear.
    const again = world.landSync(w, w.repo, ['release', 'cli-held', '--json']);
    assert.equal(again.status, 2, again.stderr);
    assert.match(again.stderr, /job_not_held/);
  });

  test('release without a job id is a usage error naming the verb', () => {
    const w = world.mkWorld();
    const result = world.landSync(w, w.repo, ['release']);

    assert.equal(result.status, 2, `stdout=${result.stdout} stderr=${result.stderr}`);
    assert.match(result.stderr, /land release <jobId> \[--json\]/, result.stderr);
  });

  test('`land status --json` carries the hold and the notice; the row says HELD:conflict', () => {
    const w = world.mkWorld();
    world.seedJob(w, { id: 'cli-status', branch: 'b-status', tip: w.base, session: 'session-cli' });
    queue.holdJob(world.landingDir(w), 'cli-status', {
      reason: 'conflict', paths: ['count.txt'], base: w.base, by: 'preview',
    });

    const json = world.landSync(w, w.repo, ['status', '--json']);
    assert.equal(json.status, 0, `stderr=${json.stderr}`);
    const payload = world.payloadOf(json);
    const row = payload.jobs.find((job) => job.id === 'cli-status');
    assert.ok(row, JSON.stringify(payload.jobs));
    assert.equal(row.position, 1, 'a held job keeps its position on the row');
    assert.equal(row.hold.reason, 'conflict');
    assert.equal(row.hold.by, 'preview');
    assert.deepEqual(row.hold.paths, ['count.txt']);
    assert.equal(row.attention.reason, 'conflict');
    assert.equal(
      row.attention.next_step,
      conflictNextStep('main', 'b-status', w.base),
    );

    // The human row appends `HELD:conflict` after the state cell, and escalates visibly once the escalation fires.
    const human = world.landSync(w, w.repo, ['status']);
    assert.equal(human.status, 0, `stderr=${human.stderr}`);
    assert.match(human.stdout, /HELD:conflict/, human.stdout);
    assert.doesNotMatch(human.stdout, /escalated:/, human.stdout);

    queue.markHoldEscalated(world.landingDir(w), 'cli-status', { why: 'session_gone' });
    const escalated = world.landSync(w, w.repo, ['status']);
    assert.match(escalated.stdout, /HELD:conflict \(escalated: session_gone\)/, escalated.stdout);

    // A job that is not held prints neither tag — the column is additive, never a new empty field.
    world.seedJob(w, { id: 'cli-free', branch: 'b-free', tip: w.base });
    const plain = world.landSync(w, w.repo, ['status']);
    const freeLine = plain.stdout.split('\n').find((line) => line.includes('cli-free'));
    assert.ok(freeLine, plain.stdout);
    assert.doesNotMatch(freeLine, /HELD:/, freeLine);
  });

  // The depth everyone reads is
  // the RUNNABLE depth — a job held for its own submitter is not waiting for a runner, and a parked
  // job is not in the queue at all.
  test('`land status` counts runnable jobs, prints held + parked, and --json carries both', () => {
    const w = world.mkWorld();
    world.seedJob(w, { id: 'run-1', branch: 'b-run', tip: w.base });
    for (const id of ['held-a', 'held-b']) {
      world.seedJob(w, { id, branch: `b-${id}`, tip: w.base, session: 'session-cli' });
      queue.holdJob(world.landingDir(w), id, { reason: 'conflict', paths: ['count.txt'], base: w.base, by: 'preview' });
    }
    world.seedJob(w, { id: 'parked-1', branch: 'b-parked', tip: w.base, session: 'session-cli' });
    queue.holdJob(world.landingDir(w), 'parked-1', { reason: 'conflict', paths: ['count.txt'], base: w.base, by: 'preview' });
    queue.parkConflictHold(world.landingDir(w), 'parked-1', { why: 'conflict_expired' });

    const json = world.landSync(w, w.repo, ['status', '--json']);
    assert.equal(json.status, 0, `stderr=${json.stderr}`);
    const payload = world.payloadOf(json);
    assert.equal(payload.queue.runnable, 1, JSON.stringify(payload.queue));
    assert.equal(payload.queue.held, 2);
    assert.equal(payload.queue.depth, 3, 'depth stays the ORDER length — nothing that reads it breaks');
    assert.deepEqual([...payload.queue.order].sort(), ['held-a', 'held-b', 'run-1']);
    assert.equal(payload.parked.length, 1, JSON.stringify(payload.parked));
    assert.equal(payload.parked[0].id, 'parked-1');
    assert.equal(payload.parked[0].branch, 'b-parked');
    assert.equal(payload.parked[0].why, 'conflict_expired');
    assert.ok(Number.isFinite(payload.parked[0].ageMs) && payload.parked[0].ageMs >= 0);

    const human = world.landSync(w, w.repo, ['status']);
    assert.equal(human.status, 0, `stderr=${human.stderr}`);
    assert.match(human.stdout, /^queue: 1 runnable of 3 job\(s\)$/m, human.stdout);
    assert.match(human.stdout, /^held: 2$/m, human.stdout);
    assert.match(human.stdout, /^parked: 1$/m, human.stdout);
    assert.match(human.stdout, /^ {2}parked-1 b-parked parked /m, human.stdout);
    const runnableLine = human.stdout.split('\n').find((line) => line.includes('run-1'));
    assert.ok(runnableLine, human.stdout);
    assert.doesNotMatch(runnableLine, /HELD:/, runnableLine);
  });

  // The parked branch is RESUMABLE — a plain `land submit` links the new
  // job to the parked record instead of starting over.
  test('a submit on a branch whose newest job is parked_conflict links `resumes`', async () => {
    const w = world.mkWorld();
    const tip = world.branchWith(w.repo, 'b-resume', 'a.txt', 'one\n');
    world.seedJob(w, { id: 'parked-old', branch: 'b-resume', tip, session: 'session-cli' });
    queue.holdJob(world.landingDir(w), 'parked-old', { reason: 'conflict', paths: ['count.txt'], base: w.base, by: 'preview' });
    queue.parkConflictHold(world.landingDir(w), 'parked-old', { why: 'conflict_expired' });

    const result = world.landSync(w, w.repo, ['submit', '--branch', 'b-resume', '--json']);

    assert.equal(result.status, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
    const payload = world.payloadOf(result);
    assert.notEqual(payload.jobId, 'parked-old', 'a NEW job, never the parked record re-opened');
    assert.equal(payload.resumes, 'parked-old', JSON.stringify(payload));
    assert.equal(world.jobById(w, payload.jobId).resumes, 'parked-old', 'the link is on the record');
    // …and the parked record names the job that picked the work up (the audit trail).
    await world.waitUntil(
      () => {
        const parkedJob = world.jobById(w, 'parked-old');
        return parkedJob && parkedJob.resumedBy === payload.jobId;
      },
      20000,
      'the parked job to name its resumer',
    );
    // The resumer runs on its own; the parked job is NOT re-run (it stays parked until the new tip lands).
    await world.waitTerminal(w, payload.jobId, 60000);
    assert.equal(world.jobById(w, 'parked-old').state, 'parked_conflict');
  });

  test('a branch with no parked job gets no `resumes` link', () => {
    const w = world.mkWorld();
    const tip = world.branchWith(w.repo, 'b-plain', 'b.txt', 'plain\n');
    world.seedJob(w, { id: 'plain-old', branch: 'b-plain', tip, session: 'session-cli' });
    queue.finishJob(world.landingDir(w), 'plain-old', { state: 'failed', reason: 'gate_failed' });

    const result = world.landSync(w, w.repo, ['submit', '--branch', 'b-plain', '--json']);

    assert.equal(result.status, 0, `stderr=${result.stderr}`);
    const payload = world.payloadOf(result);
    assert.equal(payload.resumes, undefined, JSON.stringify(payload));
    assert.equal(world.jobById(w, payload.jobId).resumes, undefined);
  });
});

// The hold half. The conflict hold is a refusal by another name: its ONE sentence must be built
// WITH the base oid — never a bare instruction to merge a ref the submitter may not be able to obtain
// — and must tell the truth about fetching it. There is no integrator->mirror transport today
// (`lib/landing/forward-op.js` has no such stage; `land sync` is pull-only from origin), so the
// sentence names NO command and says so instead.
describe('the conflict hold sentence carries the base oid and the honest fetch truth', () => {
  test('the next_step names the FULL base oid and says it cannot be fetched', () => {
    const base = '1234567890abcdef1234567890abcdef12345678';
    const text = queueHolds.holdText({
      reason: 'conflict', id: 'q-1', branch: 'b-conf', pos: 2, target: 'main', paths: ['count.txt'], base,
    });

    // The detail line still clips the base to ten characters; the next_step names it in full.
    assert.match(text.detail, /conflicts with main at 1234567890 on count\.txt/);
    assert.ok(text.next_step.includes(`base ${base}`), `the full base oid is named: ${text.next_step}`);
    assert.ok(text.next_step.includes('merge main '), text.next_step);
    // HONEST: no fetch / cherry-pick / pull command is offered, because none can deliver the base.
    assert.doesNotMatch(text.next_step, /git (fetch|cherry-pick|pull)/, text.next_step);
    assert.match(text.next_step, /cannot be fetched/, text.next_step);
    assert.match(text.next_step, /forward op/, text.next_step);
  });
});

// --- the RELEASE-FENCE hold’s own sentence ---------------
// The fence (`tools/quarantine-release-guard.js`) refuses a member whose range releases a quarantine-ledger
// entry V has not yet proved, BEFORE it lands (`lib/landing/quarantine-release-admission.js`). No gate ran
// and nothing is red, so this hold must NOT be worded as a gate failure: its sentence names the entries it
// releases and V, and the two real ways out — wait for the verifier PASS, or the owner's own words.
describe('the release-fence hold names the entry and V', () => {
  const fenceText = (extra = {}) => queueHolds.holdText({
    reason: queueHolds.HOLD_REASON_QUARANTINE_RELEASE, id: 'job-release', branch: 'feature', pos: 3,
    target: 'main', paths: ['tests/quarantine.json'], failing: ['tests/quarantine.json'], ...extra,
  });

  test('holdText: the sentence names the entries, V, and the wait-or-override pair', () => {
    assert.equal(queueHolds.HOLD_REASON_QUARANTINE_RELEASE, 'quarantine_release_unvalidated');
    const text = fenceText({
      quarantineRelease: { v: 'c'.repeat(40), entries: ['tests/quarantine.json: tests/known-flaky.test.js :: a known-flaky case'] },
    });
    assert.match(text.detail, /is HELD at position 3/, text.detail);
    assert.match(text.detail, /RELEASES tests\/quarantine\.json: tests\/known-flaky\.test\.js :: a known-flaky case/, text.detail);
    assert.match(text.detail, /refs\/landing\/validated\/main is at cccccccccc/, 'V is named, clipped to ten: it is what the submitter waits for');
    assert.match(text.next_step, /wait for a verifier PASS that moves refs\/landing\/validated\/main past the quarantine commit/);
    assert.match(text.next_step, /then re-submit the branch/, 'nothing releases this hold by itself: the sentence asks for the action that does');
    assert.match(text.next_step, /`Quarantine-Release-Override: <the owner’s exact words>` trailer/);
    // The gate sentence would be a LIE here — no gate ran, nothing is red — so it must not appear.
    assert.doesNotMatch(text.next_step, /the batch gate failed/, text.next_step);
  });

  test('holdText: no entries falls back to the paths it named, and no V names only the ref', () => {
    const text = fenceText();
    assert.match(text.detail, /RELEASES tests\/quarantine\.json —/, text.detail);
    assert.doesNotMatch(text.detail, /is at /, 'no V to name: the sentence says less rather than guessing');
  });
});

// The rule under test says
// every conflict hold carries `{base, targetRef}` — the writer half of the value a MIRROR reads back
// onto its own job (`forwarded.remoteHold`, produced by the carry builder below and asserted end to end
// in tests/landing-forward-reconcile.test.js).
describe('a conflict hold names the ref its base lives on', () => {
  test('holdJob writes `refs/heads/<target>` on a conflict hold, and only on a conflict hold', () => {
    const root = store();
    seed(root, { id: 'w-1', branch: 'b-w-1' });
    seed(root, { id: 'w-2', branch: 'b-w-2', extra: { target: 'release' } });
    seed(root, { id: 'w-3', branch: 'b-w-3' });

    // The job's own target when it has one, `main` otherwise — exactly the value `holdText` already
    // renders, so the sentence a human reads and the ref a mirror merges can never disagree.
    assert.equal(queue.holdJob(root, 'w-1', { reason: 'conflict', paths: ['count.txt'], base: 'a'.repeat(40), by: 'preview' }).hold.targetRef, 'refs/heads/main');
    assert.equal(queue.holdJob(root, 'w-2', { reason: 'conflict', paths: ['count.txt'], base: 'a'.repeat(40), by: 'preview' }).hold.targetRef, 'refs/heads/release');
    // A hold for another reason names no conflict, so it keeps the exact shape it had.
    assert.equal(queue.holdJob(root, 'w-3', { reason: 'gate_failed', failing: ['x.js'], by: 'attribution' }).hold.targetRef, undefined);
  });

  test('remoteHoldCarry is the ONE record a mirror keeps: {reason, paths, base} always, targetRef when named', () => {
    const base = 'b'.repeat(40);
    assert.deepEqual(
      queueHolds.remoteHoldCarry({ reason: 'conflict', paths: ['count.txt'], base, targetRef: 'refs/heads/main' }),
      { reason: 'conflict', paths: ['count.txt'], base, targetRef: 'refs/heads/main' },
    );
    // An older integrator's hold (no targetRef), and one that named nothing at all: no new keys —
    // `reason`/`paths`/`base` keep the value the inline literal in forward.js produced.
    assert.deepEqual(queueHolds.remoteHoldCarry({ reason: 'conflict', paths: ['count.txt'], base }), { reason: 'conflict', paths: ['count.txt'], base });
    assert.deepEqual(queueHolds.remoteHoldCarry(undefined), { reason: undefined, paths: [], base: null });
    // A `gate_failed`/`known_red` hold also names the FAILING tests and the gate
    // log, and the mirror carries them so its notice and its status cell can say what failed. Omitted
    // (not `null`-padded) when the integrator's hold names none, so the conflict shape above is exact.
    assert.deepEqual(
      queueHolds.remoteHoldCarry({ reason: 'gate_failed', paths: ['x.js'], base, failing: ['x.test.js'], log: '/g/x.log' }),
      { reason: 'gate_failed', paths: ['x.js'], base, failing: ['x.test.js'], log: '/g/x.log' },
    );
  });
});

// --- the queue-owned retry
//
// A queue-submitted AUTOMATIC quarantine job — the queue submitted it itself — has no submitter to act
// on its `gate_failed` hold (`escalate.why: 'submitter_absent'`). When the fix lands on main, NOTHING
// re-admits the job: `isHeld` is `Boolean(job.hold)` and only a person releases a `gate_failed` hold,
// so it sits held.
//
// A release is what was missing — the take names the target tip it will run against, and a hold
// that failed against a DIFFERENT tip is stale evidence — and a single fix request is the backstop for a failure that
// keeps recurring: after two distinct failed tips the queue opens ONE fix request of an EXISTING kind
// (`fix_forward`, already served by the CTM fixer tick), so nothing needs restarting.
//
// The tests here drive the REAL writers (`queue.holdJob`, `queue.releaseQueueOwnedHolds*`) on a scratch
// store. It needs the fix-request writer injected (its production wiring is reported outside this
// file — see the note in `lib/landing/queue/init/01.js`), so it builds the holder factory
// directly, exactly as `queue/init/01.js` does, with `lib/landing/fix-request.js`'s real writer.
const fixRequestLib = require('../lib/landing/fix-request');

function holdsWithFixer({ writeFixRequest = fixRequestLib.writeFixRequest, revParseOrNull = null } = {}) {
  return queueHolds.createQueueHolds({
    readJob: queue.readJob, readQueue: queue.readQueue, writeJob: queue.writeJob, writeQueue: queue.writeQueue,
    listJobs: queue.listJobs, updateJob: queue.updateJob, appendMetric: queue.appendMetric, finishJob: queue.finishJob,
    withMutex: state.withMutex, nowIso: queue.nowIso, TERMINAL_STATES: queue.TERMINAL_STATES,
    revParseOrNull, writeFixRequest,
  });
}

function fixRequests(root) {
  const dir = fixRequestLib.fixRequestsDir(root);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
}

const heldFixesFor = (root, id) => fixRequests(root).filter((record) => record.kind === 'fix_forward' && record.reason === 'queue_job_held' && record.culpritJobId === id);

describe('isQueueOwned — the job the queue submitted itself', () => {
  test('exactly the two automatic-submission shapes qualify; every session-owned job does not', () => {
    const root = store();
    const job = (extra) => ({ ...seed(root, { id: `own-${Math.random().toString(36).slice(2)}`, session: null }), ...extra });
    // true: no session and `kind: 'quarantine'` (the automatic-quarantine shape).
    assert.equal(queue.isQueueOwned({ submittedBy: { session: null }, kind: 'quarantine' }), true);
    // true: no session and the automatic-submission record in the priority history.
    assert.equal(queue.isQueueOwned({ submittedBy: { session: null }, kind: null, priorityHistory: [{ via: 'auto_quarantine', at: '2026-11-21T00:00:00.000Z' }] }), true);
    // true: no `submittedBy` at all (an older record) with the quarantine kind.
    assert.equal(queue.isQueueOwned({ kind: 'quarantine' }), true);
    // false: a session submitted it, even a quarantine job.
    assert.equal(queue.isQueueOwned({ submittedBy: { session: 'session-x' }, kind: 'quarantine' }), false);
    // false: no session but nothing marks it as the queue's own submission.
    assert.equal(queue.isQueueOwned({ submittedBy: { session: null }, kind: null, priorityHistory: [{ via: 'manual' }] }), false);
    assert.equal(queue.isQueueOwned({ submittedBy: { session: null }, kind: 'sync', priorityHistory: [] }), false);
    assert.equal(queue.isQueueOwned(null), false);
    assert.equal(queue.isQueueOwned(job({})), false, 'a seeded session-less normal job is not queue-owned');
    void job;
  });
});

describe('a queue-owned gate_failed hold is released when the target tip moves, and not on the same tip', () => {
  test('same tip holds; a different tip releases with `target_moved`; an unknown tip releases nothing', () => {
    const root = store();
    seed(root, { id: 'q-1', branch: 'b-q', session: null, kind: 'quarantine' });

    const held = queue.holdJob(root, 'q-1', { reason: 'gate_failed', failing: ['ledger-driver-lint'], by: 'attribution', targetTip: 'tip-0001' });
    assert.equal(held.hold.reason, 'gate_failed');
    assert.deepEqual(held.queueOwnedRetry, { tips: ['tip-0001'], fixRequestId: null });

    // The take knows the tip it will run against. The SAME tip is the tip that failed: no release.
    assert.equal(queue.releaseQueueOwnedHolds(root, 'tip-0001'), 0);
    assert.equal(queue.releaseQueueOwnedHoldsLocked(root, 'tip-0001'), 0);
    assert.equal(queue.readJob(root, 'q-1').hold.reason, 'gate_failed', 'a hold that failed against THIS tip stands');
    assert.equal(reasonsFor(root, 'hold_released:target_moved').length, 0);

    // An unknown/empty tip releases nothing: the one thing this must never do is release for a reason
    // nobody established.
    assert.equal(queue.releaseQueueOwnedHolds(root, ''), 0);
    assert.equal(queue.releaseQueueOwnedHolds(root, null), 0);
    assert.equal(queue.releaseQueueOwnedHolds(root, '   '), 0);
    assert.equal(queue.readJob(root, 'q-1').hold.reason, 'gate_failed');

    // Main moved: the failure is stale evidence, and the job is runnable again in place.
    assert.equal(queue.releaseQueueOwnedHolds(root, 'tip-0002'), 1);
    const released = queue.readJob(root, 'q-1');
    assert.equal(released.hold, undefined);
    assert.equal(released.state, 'queued', 'released, not killed — it keeps its place');
    assert.equal(released.queueOwnedRetry.tips.length, 1, 'the retry ledger survives the release');
    const history = released.holdHistory[released.holdHistory.length - 1];
    assert.equal(history.how, 'target_moved');
    assert.equal(history.reason, 'gate_failed');
    assert.equal(reasonsFor(root, 'hold_released:target_moved').length, 1, JSON.stringify(rows(root)));
  });

  test('the tip falls back to the injected ref reader when the caller names none', () => {
    const root = store();
    seed(root, { id: 'q-ref', branch: 'b-q-ref', session: null, kind: 'quarantine' });
    const calls = [];
    const holds = holdsWithFixer({ revParseOrNull: (cwd, ref) => { calls.push([cwd, ref]); return 'ref-tip'; } });
    const held = holds.holdJob(root, 'q-ref', { reason: 'gate_failed', failing: ['x.js'], by: 'attribution' });
    assert.deepEqual(calls, [[root, 'refs/heads/main']], 'the fallback names the job\'s own target ref');
    assert.deepEqual(held.queueOwnedRetry, { tips: ['ref-tip'], fixRequestId: null });

    // No reader injected (or an unreadable ref) records NO tip, so the ledger cannot vouch for what the
    // admission failed against. The direction there is the queue's own (`heldByTargetMove`): an
    // unknown tip RUNS the job rather than parking it forever. So a take that NAMES a tip releases it,
    // which is also what heals a job held before this change existed (its ledger is empty and nothing
    // would ever fill it while it is held) — and it costs at most one re-run, because the next failure
    // writes that tip into the ledger and the same tip then holds. What must never happen is a release
    // for a tip NOBODY named: the take owns that guard, and an empty/absent tip releases nothing.
    const bare = store();
    seed(bare, { id: 'q-bare', branch: 'b-q-bare', session: null, kind: 'quarantine' });
    const noReader = holdsWithFixer({ revParseOrNull: null }).holdJob(bare, 'q-bare', { reason: 'gate_failed', failing: ['x.js'], by: 'attribution' });
    assert.deepEqual(noReader.queueOwnedRetry, { tips: [], fixRequestId: null });
    assert.equal(queue.releaseQueueOwnedHolds(bare, ''), 0);
    assert.equal(queue.releaseQueueOwnedHolds(bare, null), 0);
    assert.equal(queue.readJob(bare, 'q-bare').hold.reason, 'gate_failed');
    assert.equal(queue.releaseQueueOwnedHolds(bare, 'a-tip-nobody-recorded'), 1);
  });
});

describe('after two distinct failed tips, exactly ONE fix_forward request — a third writes no second', () => {
  test('the second distinct tip opens one `queue_job_held` request and records its id', () => {
    const root = store();
    seed(root, { id: 'q-fix', branch: 'b-q-fix', session: null, kind: 'quarantine' });
    const holds = holdsWithFixer();
    const failing = ['tools/ledger-driver-lint.js --strict', 'tests/queue.test.js'];
    const hold = (tip) => holds.holdJob(root, 'q-fix', { reason: 'gate_failed', failing, by: 'attribution', targetTip: tip });

    // Tip 1: held, one tip, no request yet.
    assert.deepEqual(hold('tip-a').queueOwnedRetry, { tips: ['tip-a'], fixRequestId: null });
    assert.deepEqual(fixRequests(root), []);

    // Tip 2: main moved, the hold was released, the job failed again — the failure is PERSISTENT.
    assert.equal(holds.releaseQueueOwnedHolds(root, 'tip-b'), 1);
    const second = hold('tip-b');
    assert.deepEqual(second.queueOwnedRetry.tips, ['tip-a', 'tip-b']);

    const requests = heldFixesFor(root, 'q-fix');
    assert.equal(requests.length, 1, JSON.stringify(fixRequests(root)));
    assert.equal(second.queueOwnedRetry.fixRequestId, requests[0].id);
    assert.equal(requests[0].kind, 'fix_forward');
    assert.equal(requests[0].reason, 'queue_job_held');
    assert.equal(requests[0].culpritJobId, 'q-fix');
    // The units are the fix-request module's own shape, in the kinds `failure-attribution.js` mints: a
    // lint COMMAND is `lint`, a test FILE is `test` — so `unitKey` names a stable identity and the
    // request is never a "nothing actionable" shape.
    assert.deepEqual(requests[0].units.map((unit) => unit.kind), ['lint', 'test']);
    // Built from `failing` itself, so the key reads right in every layout the path is rewritten for.
    assert.equal(requests[0].units[0].identityKey, `lint\u0000\u0000${failing[0]}`);
    assert.equal(requests[0].units[1].identityKey, `test\u0000\u0000${failing[1]}`);
    assert.equal(requests[0].units[1].file, 'tests/queue.test.js');
    assert.deepEqual(requests[0].units[1].paths, ['tests/queue.test.js']);

    // Tip 3: a third failure writes NO second request — `fixRequestId` is the write-once latch.
    assert.equal(holds.releaseQueueOwnedHolds(root, 'tip-c'), 1);
    const third = hold('tip-c');
    assert.deepEqual(third.queueOwnedRetry.tips, ['tip-a', 'tip-b', 'tip-c']);
    assert.equal(third.queueOwnedRetry.fixRequestId, requests[0].id);
    assert.equal(heldFixesFor(root, 'q-fix').length, 1, JSON.stringify(fixRequests(root)));
  });

  test('a hold that named nothing still opens a job-scoped request, so two jobs never share one id', () => {
    const root = store();
    seed(root, { id: 'q-empty-a', branch: 'b-a', session: null, kind: 'quarantine' });
    seed(root, { id: 'q-empty-b', branch: 'b-b', session: null, kind: 'quarantine' });
    const holds = holdsWithFixer();
    for (const [id, first, second] of [['q-empty-a', 'a1', 'a2'], ['q-empty-b', 'b1', 'b2']]) {
      holds.holdJob(root, id, { reason: 'gate_failed', failing: [], by: 'attribution', targetTip: first });
      holds.releaseQueueOwnedHolds(root, second);
      holds.holdJob(root, id, { reason: 'gate_failed', failing: [], by: 'attribution', targetTip: second });
    }
    const rowsRequested = fixRequests(root).filter((record) => record.kind === 'fix_forward');
    assert.equal(rowsRequested.length, 2, JSON.stringify(fixRequests(root)));
    assert.deepEqual(rowsRequested.map((record) => record.culpritJobId).sort(), ['q-empty-a', 'q-empty-b']);
  });

  test('with no writer injected the escalation is RECORDED on the metrics, never lost silently', () => {
    const root = store();
    seed(root, { id: 'q-unwired', branch: 'b-u', session: null, kind: 'quarantine' });
    const holds = holdsWithFixer({ writeFixRequest: null });
    holds.holdJob(root, 'q-unwired', { reason: 'gate_failed', failing: ['x.js'], by: 'attribution', targetTip: 'u1' });
    holds.releaseQueueOwnedHolds(root, 'u2');
    const held = holds.holdJob(root, 'q-unwired', { reason: 'gate_failed', failing: ['x.js'], by: 'attribution', targetTip: 'u2' });
    assert.equal(held.queueOwnedRetry.fixRequestId, null);
    assert.deepEqual(fixRequests(root), []);
    const pending = rows(root).filter((row) => row.reason === 'queue_owned_fix_request_unwired');
    assert.equal(pending.length, 1, JSON.stringify(rows(root)));
    assert.deepEqual(pending[0].tips, ['u1', 'u2']);
  });
});

describe('a session-owned gate_failed hold is untouched by the release', () => {
  test('the job file and the queue file are byte-identical, and no retry record is written', () => {
    const root = store();
    seed(root, { id: 's-own', branch: 'b-s', session: 'session-holds' });
    queue.holdJob(root, 's-own', { reason: 'gate_failed', failing: ['lib/b.js'], by: 'attribution', targetTip: 'tip-1' });
    const jobBefore = fs.readFileSync(queue.jobFile(root, 's-own'));
    const queueBefore = fs.readFileSync(queue.queueFile(root));

    assert.equal(queue.releaseQueueOwnedHolds(root, 'tip-9'), 0);
    assert.equal(queue.releaseQueueOwnedHoldsLocked(root, 'tip-9'), 0);

    assert.deepEqual(fs.readFileSync(queue.jobFile(root, 's-own')), jobBefore, 'the job file is byte-identical');
    assert.deepEqual(fs.readFileSync(queue.queueFile(root)), queueBefore, 'the queue file is byte-identical');
    const job = queue.readJob(root, 's-own');
    assert.equal(job.hold.reason, 'gate_failed');
    assert.equal(job.queueOwnedRetry, undefined, 'a session-owned hold never grows a retry record');
    assert.equal(queue.isQueueOwned(job), false);
    assert.equal(reasonsFor(root, 'hold_released:target_moved').length, 0);
  });
});

describe('a held queue-owned job never brakes the queue, and the same take releases it on a move', () => {
  test('the job behind a held queue-owned job is still taken, on the same tip', () => {
    const root = store();
    seed(root, { id: 'qq-1', branch: 'b-qq', session: null, kind: 'quarantine', extra: { priority: 'urgent' } });
    seed(root, { id: 'zz-1', branch: 'b-zz', session: 'session-holds', extra: { priority: 'low' } });
    queue.holdJob(root, 'qq-1', { reason: 'gate_failed', failing: ['ledger-driver-lint'], by: 'attribution', targetTip: 'tip-x' });
    const jobBefore = fs.readFileSync(queue.jobFile(root, 'qq-1'));

    // The take runs against the VERY tip the hold failed on. The held job is skipped and the job behind
    // it is taken: an admission brake is forbidden, and a held job is un-runnable, not a red light.
    assert.deepEqual(queue.peekRunnable(root, { targetTip: 'tip-x' }), ['zz-1']);
    const same = queue.takeNextBatch(root, { targetTip: 'tip-x', window: 1, onEmpty: () => {} });
    assert.deepEqual(same.map((job) => job.id), ['zz-1'], 'the held job is skipped, never a brake');
    assert.equal(queue.readJob(root, 'qq-1').hold.reason, 'gate_failed', 'same tip: the hold stands');
    assert.equal(queue.readJob(root, 'qq-1').state, 'queued', 'it keeps its own place');
    assert.deepEqual(fs.readFileSync(queue.jobFile(root, 'qq-1')), jobBefore, 'same tip: not a byte of it moves');
    assert.equal(reasonsFor(root, 'hold_released:target_moved').length, 0);
  });

  test('the take itself releases the hold when the target moved, and runs the job in the same tick', () => {
    // Only the held job is queued, so nothing else can be taken: what the take returns IS the proof
    // that the release happened inside it, before the draw.
    const root = store();
    seed(root, { id: 'qq-2', branch: 'b-qq-2', session: null, kind: 'quarantine' });
    queue.holdJob(root, 'qq-2', { reason: 'gate_failed', failing: ['ledger-driver-lint'], by: 'attribution', targetTip: 'tip-p' });

    const same = queue.takeNextBatch(root, { targetTip: 'tip-p', window: 1, onEmpty: () => {} });
    assert.deepEqual(same, [], 'same tip: nothing is runnable and nothing is invented');
    assert.equal(queue.readJob(root, 'qq-2').hold.reason, 'gate_failed');

    const moved = queue.takeNextBatch(root, { targetTip: 'tip-q', window: 1, onEmpty: () => {} });
    assert.deepEqual(moved.map((job) => job.id), ['qq-2'], 'the released queue-owned job is taken in the same tick');
    assert.equal(queue.readJob(root, 'qq-2').hold, undefined);
    assert.equal(queue.readJob(root, 'qq-2').state, 'in_progress');
    assert.equal(reasonsFor(root, 'hold_released:target_moved').length, 1, JSON.stringify(rows(root)));
  });
});

// --- the production wiring ------------------------------------
//
// TWO CHANGES, both about the SAME job (the queue-submitted automatic quarantine):
//
//   A. THE SEAMS ARE WIRED IN PRODUCTION. `writeFixRequest` and `stillRed` (B, below) may not be
//      `require`d from inside the queue load graph — fix-request reaches every file in it, so a static
//      require closes a cycle `lint/dependency-baseline.json` allows zero of. They are handed in from
//      OUTSIDE it: `lib/landing/queue-owned-policy.js#configureQueueOwned(queue)` calls the facade's
//      `setQueueOwnedSeams`, and `lib/landing/batch-runner/init/01.js` — the runner, which already
//      requires the queue — calls it once at load. `queue-holds.js` reads the pair at CALL time.
//
//   B. NEVER LAND A QUARANTINE FOR A TEST THAT NOW PASSES. The tip move used to release the hold
//      unconditionally. Now, for a quarantine job with entries, the queue asks `stillRed(root, job)`
//      first: `'red'` releases (as before), `'green'` CANCELS the job (`superseded_green`) so the
//      quarantine never lands, and `'unknown'` leaves it held. A release job
//      (`quarantineOf.release === true`) removes entries rather than adding them and is exempt.
//
// The seams are live module state, so the last `describe` below sets them with the REAL writer (that is
// what production does) and `after()` clears them again.
const ownedPolicy = require('../lib/landing/queue-owned-policy');

const QUEUED_AT = '2026-11-21T00:00:00.000Z';
const ENTRY_FILE = 'tests/queue-owned.test.js';
const ENTRY_TEST = 'a quarantined case';
// A `test` identity's key is REPO-ROOT-relative; the ledger entry's `file` is PROJECT-relative — the
// two spellings the `sameFile` suffix rule has to reconcile. The repo-root prefix is read off this
// file's own location rather than spelled out (`layout-literal-lint`: a test never names a project
// directory as a literal).
const CTM_DIR = path.basename(path.resolve(__dirname, '..'));
const entryIdentity = () => `test\u0000\u0000${CTM_DIR}/${ENTRY_FILE}`;
const otherIdentity = () => `test\u0000\u0000${CTM_DIR}/tests/other.test.js`;

function quarantineJob(root, id, { entries = [{ file: ENTRY_FILE, test: ENTRY_TEST }], verifierTip = 'tip-0001' } = {}) {
  return seed(root, {
    id,
    branch: `b-${id}`,
    session: null,
    kind: 'quarantine',
    extra: {
      timestamps: { queued: QUEUED_AT },
      quarantineOf: { fixRequestId: 'fr-q', entries, ledger: 'tests/quarantine.json', ref: 'refs/quarantine/q', verifierTip },
    },
  });
}

// One gated verify row, exactly as `merge-first.js#recordVerifyMetric` writes it.
function verifyRow(root, { at, verdict, identities = [], fence = 'advance', tip = 'tip-0001' }) {
  queue.appendMetric(root, { event: 'verify', tip, verdict, identities, fence, at, seconds: 1, base: null });
}

// The holder factory with the seams injected EXPLICITLY — an explicit dep wins over the late-bound
// pair, which is how a case drives one seam without disturbing the process-wide configuration.
function holdsWithSeams({ writeFixRequest, stillRed } = {}) {
  return queueHolds.createQueueHolds({
    readJob: queue.readJob, readQueue: queue.readQueue, writeJob: queue.writeJob, writeQueue: queue.writeQueue,
    listJobs: queue.listJobs, updateJob: queue.updateJob, appendMetric: queue.appendMetric, finishJob: queue.finishJob,
    withMutex: state.withMutex, nowIso: queue.nowIso, TERMINAL_STATES: queue.TERMINAL_STATES,
    writeFixRequest, stillRed,
  });
}

after(() => {
  // The seams are module state shared with every other holder in this process: put them back the way a
  // process that never configured them behaves.
  queue.setQueueOwnedSeams({ writeFixRequest: null, stillRed: null });
});

describe('a quarantine is never landed for a test that passes now', () => {
  test('still red: the tip move releases it exactly as before', () => {
    const root = store();
    quarantineJob(root, 'q-red');
    queue.holdJob(root, 'q-red', { reason: 'gate_failed', failing: [ENTRY_FILE], by: 'attribution', targetTip: 'tip-0001' });
    // The newest gated run is the FAIL this quarantine was built from: nothing has happened since.
    verifyRow(root, { at: '2026-11-21T00:10:00.000Z', verdict: 'FAIL', identities: [entryIdentity()] });
    assert.equal(queue.releaseQueueOwnedHolds(root, 'tip-0002'), 1);
    const job = queue.readJob(root, 'q-red');
    assert.equal(job.hold, undefined, 'released, not canceled');
    assert.equal(job.state, 'queued', 'it keeps its place and its own verdict');
    assert.equal(reasonsFor(root, 'hold_released:target_moved').length, 1);
    assert.equal(rows(root).filter((row) => row.reason === 'queue_owned_superseded_green').length, 0);
  });

  test('green since: the tip move CANCELS it with `superseded_green` — never lands it', () => {
    const root = store();
    quarantineJob(root, 'q-green');
    queue.holdJob(root, 'q-green', { reason: 'gate_failed', failing: [ENTRY_FILE], by: 'attribution', targetTip: 'tip-0001' });
    verifyRow(root, { at: '2026-11-21T00:10:00.000Z', verdict: 'FAIL', identities: [entryIdentity()] });
    // ... and a LATER gated run passed clean, so the entry this job holds is not red any more.
    verifyRow(root, { at: '2026-11-21T00:30:00.000Z', verdict: 'PASS', identities: [] });

    assert.equal(queue.releaseQueueOwnedHolds(root, 'tip-0002'), 0, 'a cancel is not a release');
    const job = queue.readJob(root, 'q-green');
    assert.equal(job.state, 'canceled');
    assert.equal(job.reason, 'superseded_green');
    assert.equal(job.hold, null, 'the hold is gone — a canceled job is not a held one');
    assert.equal(queue.readQueue(root).order.includes('q-green'), false, 'it has left the queue');
    assert.equal(reasonsFor(root, 'hold_released:target_moved').length, 0);
    const recorded = rows(root).filter((row) => row.reason === 'queue_owned_superseded_green');
    assert.equal(recorded.length, 1, JSON.stringify(rows(root)));
    assert.equal(recorded[0].jobId, 'q-green');
    assert.deepEqual(recorded[0].entries, [{ file: ENTRY_FILE, test: ENTRY_TEST }]);
  });

  test('a RELEASE job removes entries rather than adding them, so it is exempt', () => {
    const root = store();
    seed(root, {
      id: 'q-release',
      branch: 'b-q-release',
      session: null,
      kind: 'quarantine',
      extra: { timestamps: { queued: QUEUED_AT }, quarantineOf: { release: true, removed: [{ file: ENTRY_FILE }], ledger: 'tests/quarantine.json', ref: 'refs/quarantine/r' } },
    });
    queue.holdJob(root, 'q-release', { reason: 'gate_failed', failing: [ENTRY_FILE], by: 'attribution', targetTip: 'tip-0001' });
    verifyRow(root, { at: '2026-11-21T00:30:00.000Z', verdict: 'PASS', identities: [] });
    assert.equal(queue.releaseQueueOwnedHolds(root, 'tip-0002'), 1, 'a release is always released');
    assert.equal(queue.readJob(root, 'q-release').state, 'queued');
  });

  test('unknown: the job stays HELD, and one metric row says why', () => {
    const root = store();
    quarantineJob(root, 'q-unknown');
    const holds = holdsWithSeams({ stillRed: () => 'unknown' });
    holds.holdJob(root, 'q-unknown', { reason: 'gate_failed', failing: [ENTRY_FILE], by: 'attribution', targetTip: 'tip-0001' });
    assert.equal(holds.releaseQueueOwnedHolds(root, 'tip-0002'), 0, 'unreadable evidence is never a release');
    const job = queue.readJob(root, 'q-unknown');
    assert.equal(job.hold.reason, 'gate_failed', 'still held, still in its place');
    assert.equal(job.state, 'queued');
    const recorded = rows(root).filter((row) => row.reason === 'queue_owned_still_red_unknown');
    assert.equal(recorded.length, 1, JSON.stringify(rows(root)));
    assert.equal(recorded[0].jobId, 'q-unknown');
  });
});

describe('the runner wires the real writer late, and two tips write exactly ONE request', () => {
  test('configureQueueOwned hands the facade the real writer; two distinct tips open one fix request', () => {
    const root = store();
    assert.equal(ownedPolicy.configureQueueOwned(queue), true, 'the facade publishes the configuration point');
    seed(root, { id: 'q-seam', branch: 'b-seam', session: null, kind: 'quarantine', extra: { timestamps: { queued: QUEUED_AT } } });

    queue.holdJob(root, 'q-seam', { reason: 'gate_failed', failing: [ENTRY_FILE], by: 'attribution', targetTip: 'tip-a' });
    assert.deepEqual(fixRequests(root), [], 'one tip is not yet a persistent failure');

    queue.releaseQueueOwnedHolds(root, 'tip-b');
    const second = queue.holdJob(root, 'q-seam', { reason: 'gate_failed', failing: [ENTRY_FILE], by: 'attribution', targetTip: 'tip-b' });
    assert.deepEqual(second.queueOwnedRetry.tips, ['tip-a', 'tip-b']);
    const requested = heldFixesFor(root, 'q-seam');
    assert.equal(requested.length, 1, JSON.stringify(fixRequests(root)));
    assert.equal(second.queueOwnedRetry.fixRequestId, requested[0].id);
    assert.equal(requested[0].culpritJobId, 'q-seam');

    queue.releaseQueueOwnedHolds(root, 'tip-c');
    const third = queue.holdJob(root, 'q-seam', { reason: 'gate_failed', failing: [ENTRY_FILE], by: 'attribution', targetTip: 'tip-c' });
    assert.equal(third.queueOwnedRetry.fixRequestId, requested[0].id, 'the id is the write-once latch');
    assert.equal(heldFixesFor(root, 'q-seam').length, 1);
    assert.equal(rows(root).filter((row) => row.reason === 'queue_owned_fix_request_unwired').length, 0, 'the writer is wired, so nothing is merely recorded');
  });
});

describe('stillRed reads the gate\'s own records', () => {
  test('no newer row is red; a PASS is green; a FAIL is red only for the file it names', () => {
    const root = store();
    const job = quarantineJob(root, 'q-unit');

    assert.equal(ownedPolicy.stillRed(root, job), 'red', 'nothing has been metered since the job was queued');
    verifyRow(root, { at: '2026-11-21T00:10:00.000Z', verdict: 'FAIL', identities: [entryIdentity()] });
    assert.equal(ownedPolicy.stillRed(root, job), 'red', 'the very failure the quarantine was built from');
    verifyRow(root, { at: '2026-11-21T00:20:00.000Z', verdict: 'PASS', identities: [] });
    assert.equal(ownedPolicy.stillRed(root, job), 'green', 'a later gated run passed');
    verifyRow(root, { at: '2026-11-21T00:30:00.000Z', verdict: 'FAIL', identities: [otherIdentity()] });
    assert.equal(ownedPolicy.stillRed(root, job), 'green', 'a later FAIL on ANOTHER file does not make this entry red');
    verifyRow(root, { at: '2026-11-21T00:40:00.000Z', verdict: 'FAIL', identities: [entryIdentity()] });
    assert.equal(ownedPolicy.stillRed(root, job), 'red', 'the repo-relative identity and the project-relative entry are one file');
    // A fence that is NOT a gated run proves nothing, so the row before it still answers: red.
    verifyRow(root, { at: '2026-11-21T00:50:00.000Z', verdict: 'PASS', identities: [], fence: 'hold_probe' });
    verifyRow(root, { at: '2026-11-21T01:00:00.000Z', verdict: 'PASS', identities: [], fence: 'hold_load' });
    assert.equal(ownedPolicy.stillRed(root, job), 'red', 'a hold probe / hold load is not a gated run');
    // A LINT identity is not a test file: the entry is not red because of one.
    verifyRow(root, { at: '2026-11-21T01:10:00.000Z', verdict: 'FAIL', identities: [`lint\u0000\u0000${ENTRY_FILE}`] });
    assert.equal(ownedPolicy.stillRed(root, job), 'green', 'a lint identity never makes a test entry red');
    // A release job holds nothing to prove.
    assert.equal(ownedPolicy.stillRed(root, { timestamps: { queued: QUEUED_AT }, quarantineOf: { release: true, removed: [ENTRY_FILE] } }), 'red');
    // An unreadable metrics store is 'unknown', never a green landing.
    const broken = store();
    const brokenJob = quarantineJob(broken, 'q-broken');
    fs.rmSync(queue.metricsDir(broken), { recursive: true, force: true });
    fs.writeFileSync(queue.metricsDir(broken), 'not a directory\n');
    assert.equal(ownedPolicy.stillRed(broken, brokenJob), 'unknown');
  });

  test('a row that records the phases it ran only covers an entry whose own phase ran', () => {
    const root = store();
    const job = quarantineJob(root, 'q-phases');
    queue.appendMetric(root, {
      event: 'verify', tip: 'tip-0001', verdict: 'FAIL', fence: 'advance', at: '2026-11-21T00:10:00.000Z',
      identities: [`test\u0000node-unit\u0000${CTM_DIR}/${ENTRY_FILE}`], phases: ['memda-unit'],
    });
    assert.equal(ownedPolicy.stillRed(root, job), 'green', 'the phase that runs this file did not run in that row');
    queue.appendMetric(root, {
      event: 'verify', tip: 'tip-0001', verdict: 'FAIL', fence: 'advance', at: '2026-11-21T00:20:00.000Z',
      identities: [`test\u0000node-unit\u0000${CTM_DIR}/${ENTRY_FILE}`], phases: ['node-unit'],
    });
    assert.equal(ownedPolicy.stillRed(root, job), 'red', 'the phase that runs this file did run, and it failed there');
  });
});
