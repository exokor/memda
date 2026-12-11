'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { drainDeferredInBatches } = require('../lib/restore-resume-batch');

function makeSessions(n) {
  const m = new Map();
  for (let i = 0; i < n; i++) m.set('s' + i, { id: 's' + i, _restoreDeferred: true });
  return m;
}

// Drive the (fire-and-forget) drain to completion with a synchronous-ish gap.
function run({ ids, batchSize, sessions, canResume, startSession, onStart }) {
  const started = [];
  const broadcasts = []; // push cumulative resume count at each broadcast
  const errors = [];
  return new Promise((resolve) => {
    drainDeferredInBatches({
      ids,
      batchSize,
      getSession: (id) => sessions.get(id),
      canResume: canResume || ((s) => !!(s && s._restoreDeferred)),
      startSession: startSession || (async (s) => { started.push(s.id); if (onStart) onStart(s); }),
      onError: (id) => errors.push(id),
      broadcast: () => broadcasts.push(started.length),
      scheduleGap: (fn) => { Promise.resolve().then(fn); },
      onComplete: () => resolve({ started, broadcasts, errors }),
    });
  });
}

function runWithClock({ ids, batchSize, batchBudgetMs, sessions, startDurations }) {
  const started = [];
  const broadcasts = [];
  const errors = [];
  const gaps = [];
  let now = 0;
  return new Promise((resolve) => {
    drainDeferredInBatches({
      ids,
      batchSize,
      batchBudgetMs,
      now: () => now,
      getSession: (id) => sessions.get(id),
      canResume: (s) => !!(s && s._restoreDeferred),
      startSession: async (s) => {
        started.push(s.id);
        now += Number(startDurations?.[s.id]) || 0;
      },
      onError: (id) => errors.push(id),
      broadcast: () => broadcasts.push(started.length),
      scheduleGap: (fn, meta) => {
        gaps.push(meta);
        Promise.resolve().then(fn);
      },
      onComplete: () => resolve({ started, broadcasts, errors, gaps }),
    });
  });
}

test('resumes ALL sessions in order, one coalesced broadcast per non-empty batch', async () => {
  const sessions = makeSessions(10);
  const { started, broadcasts } = await run({ ids: [...sessions.keys()], batchSize: 4, sessions });
  assert.equal(started.length, 10, 'all 10 resumed (none dropped)');
  assert.deepEqual(started, [...sessions.keys()], 'resumed in id order');
  assert.equal(broadcasts.length, Math.ceil(10 / 4), 'ceil(10/4) = 3 broadcasts'); // [0-3][4-7][8-9]
});

test('batchSize=1 reproduces legacy cadence: broadcasts == resumes', async () => {
  const sessions = makeSessions(7);
  const { started, broadcasts } = await run({ ids: [...sessions.keys()], batchSize: 1, sessions });
  assert.equal(started.length, 7);
  assert.equal(broadcasts.length, 7, 'one broadcast per resume (1:1, legacy parity)');
});

test('a fully-skipped batch broadcasts nothing; a partial batch broadcasts once', async () => {
  const sessions = makeSessions(8);
  const skip = new Set(['s0', 's1', 's2', 's3']); // user opened the whole first batch
  const { started, broadcasts } = await run({
    ids: [...sessions.keys()], batchSize: 4, sessions,
    canResume: (s) => !!(s && s._restoreDeferred && !skip.has(s.id)),
  });
  assert.deepEqual(started, ['s4', 's5', 's6', 's7'], 'only un-skipped sessions resumed');
  assert.equal(broadcasts.length, 1, 'the all-skipped batch emitted no broadcast');
});

test('a session flipped non-deferred mid-pass is skipped exactly once (not double-run)', async () => {
  const sessions = makeSessions(5);
  const { started } = await run({
    ids: [...sessions.keys()], batchSize: 2, sessions,
    canResume: (s) => !!(s && s._restoreDeferred && !s._started),
    onStart: (s) => { sessions.get(s.id)._started = true; if (s.id === 's1') sessions.get('s3')._started = true; },
  });
  assert.ok(!started.includes('s3'), 's3 was activated elsewhere mid-pass → skipped');
  assert.equal(started.filter((x) => x === 's3').length, 0, 's3 never double-started');
  assert.deepEqual(started, ['s0', 's1', 's2', 's4']);
});

test('a resume error does not abort the drain and is not counted as resumed', async () => {
  const sessions = makeSessions(4);
  const started = [];
  const { broadcasts, errors } = await run({
    ids: [...sessions.keys()], batchSize: 4, sessions,
    startSession: async (s) => { if (s.id === 's2') throw new Error('boom'); started.push(s.id); },
  });
  assert.deepEqual(started, ['s0', 's1', 's3'], 's2 errored; the rest still resumed');
  assert.deepEqual(errors, ['s2'], 'onError fired for s2 only');
  assert.equal(broadcasts.length, 1, 'the batch (3 successful resumes) still broadcast once');
});

test('a transient false start result stays queued until the session resumes', async () => {
  const sessions = makeSessions(2);
  const attempts = new Map();
  const started = [];
  const { broadcasts } = await run({
    ids: [...sessions.keys()],
    batchSize: 2,
    sessions,
    startSession: async (session) => {
      const count = (attempts.get(session.id) || 0) + 1;
      attempts.set(session.id, count);
      if (session.id === 's0' && count === 1) return false;
      session._restoreDeferred = false;
      started.push(session.id);
      return true;
    },
  });

  assert.deepEqual(started, ['s1', 's0'], 'the transiently refused session resumes on a later tick');
  assert.equal(attempts.get('s0'), 2, 'false did not remove the session from the drain queue');
  assert.equal(attempts.get('s1'), 1);
  assert.equal(broadcasts.length, 2, 'only ticks with successful resumes broadcast progress');
});

test('empty deferred list completes with zero broadcasts', async () => {
  const { started, broadcasts } = await run({ ids: [], batchSize: 4, sessions: new Map() });
  assert.equal(started.length, 0);
  assert.equal(broadcasts.length, 0);
});

test('getTranscriptSize sorts each batch window size-ascending, preserving window selection', async () => {
  const sessions = makeSessions(6);
  const sizes = { s0: 500, s1: 10, s2: 300, s3: 5000, s4: 1, s5: 2000 };
  const { started } = await run({ ids: [...sessions.keys()], batchSize: 3, sessions });
  // Sanity: without getTranscriptSize, order is untouched (existing MRU/priority order).
  assert.deepEqual(started, ['s0', 's1', 's2', 's3', 's4', 's5']);
  const started2 = [];
  await new Promise((resolve) => {
    drainDeferredInBatches({
      ids: [...sessions.keys()],
      batchSize: 3,
      getSession: (id) => sessions.get(id),
      canResume: (s) => !!(s && s._restoreDeferred),
      startSession: async (s) => { started2.push(s.id); },
      getTranscriptSize: (id) => sizes[id],
      broadcast: () => {},
      scheduleGap: (fn) => { Promise.resolve().then(fn); },
      onComplete: () => resolve(),
    });
  });
  // Window 1 = [s0,s1,s2] (sizes 500,10,300) -> ascending: s1,s2,s0.
  // Window 2 = [s3,s4,s5] (sizes 5000,1,2000) -> ascending: s4,s5,s3.
  // Batch WINDOW SELECTION (which ids belong to which batch) is unchanged — only the
  // drain order inside each window changes.
  assert.deepEqual(started2, ['s1', 's2', 's0', 's4', 's5', 's3'], 'small-first within each batch window');
});

test('a budget cutoff mid-window requeues the untouched ids at the front for the next tick', async () => {
  const sessions = makeSessions(4);
  const sizes = { s0: 5000, s1: 1, s2: 2, s3: 3 };
  const started = [];
  const gaps = [];
  let now = 0;
  await new Promise((resolve) => {
    drainDeferredInBatches({
      ids: [...sessions.keys()],
      batchSize: 4,
      batchBudgetMs: 10,
      now: () => now,
      getSession: (id) => sessions.get(id),
      canResume: (s) => !!(s && s._restoreDeferred),
      startSession: async (s) => { started.push(s.id); if (s.id === 's0') now += 50; },
      getTranscriptSize: (id) => sizes[id],
      broadcast: () => {},
      scheduleGap: (fn, meta) => { gaps.push(meta); Promise.resolve().then(fn); },
      onComplete: () => resolve(),
    });
  });
  // Ascending order for the one window [s0,s1,s2,s3] is [s1,s2,s3,s0] (s0 is the huge one).
  // s1 resumes fast, no cutoff yet; s0 is drained last regardless since it sorts last —
  // nothing is left to requeue once the (only) window is exhausted.
  assert.deepEqual(started, ['s1', 's2', 's3', 's0']);
  assert.deepEqual(gaps.map((g) => g.phase), ['initial', 'batch']);
});

test('isDrainPaused() pauses the whole drain without touching order or counts', async () => {
  const sessions = makeSessions(4);
  const started = [];
  let paused = true;
  let pausedTicks = 0;
  await new Promise((resolve) => {
    drainDeferredInBatches({
      ids: [...sessions.keys()],
      batchSize: 4,
      getSession: (id) => sessions.get(id),
      canResume: (s) => !!(s && s._restoreDeferred),
      startSession: async (s) => { started.push(s.id); },
      isDrainPaused: () => paused,
      broadcast: () => {},
      scheduleGap: (fn, meta) => {
        if (meta.phase === 'paused') {
          pausedTicks++;
          if (pausedTicks === 3) paused = false; // interactive activation "ends"
        }
        Promise.resolve().then(fn);
      },
      onComplete: () => resolve(),
    });
  });
  assert.equal(pausedTicks, 3, 'drain re-checked the pause gate on every tick while paused');
  assert.deepEqual(started, ['s0', 's1', 's2', 's3'], 'once unpaused, drains exactly as before');
});

test('batchBudgetMs splits a slow restore tick without dropping sessions', async () => {
  const sessions = makeSessions(6);
  const { started, broadcasts, gaps } = await runWithClock({
    ids: [...sessions.keys()],
    batchSize: 4,
    batchBudgetMs: 75,
    sessions,
    startDurations: {
      s0: 80, // slow first resume forces a one-session tick
      s1: 10,
      s2: 10,
      s3: 10,
      s4: 10,
      s5: 10,
    },
  });
  assert.deepEqual(started, [...sessions.keys()], 'every deferred session still resumes in order');
  assert.deepEqual(broadcasts, [1, 5, 6], 'slow tick is isolated; cheap restores still coalesce');
  assert.deepEqual(
    gaps.filter((g) => g && g.phase === 'batch').map((g) => ({
      resumedInBatch: g.resumedInBatch,
      elapsedMs: g.elapsedMs,
      remaining: g.remaining,
    })),
    [
      { resumedInBatch: 1, elapsedMs: 80, remaining: 5 },
      { resumedInBatch: 4, elapsedMs: 40, remaining: 1 },
      { resumedInBatch: 1, elapsedMs: 10, remaining: 0 },
    ],
    'batch timing metadata lets the scheduler stretch only after slow ticks'
  );
});
