'use strict';

// the
// landing watcher's DELIVERED MARKER — `<root>/watchers/<job>.<session>.delivered`.
// The lock answers "a watcher is running NOW"; the watcher DELETES its lock on the way out after it
// has printed the outcome and exited 2, so the lock alone cannot answer "this session already has
// this outcome" (the sweep read the released lock as "unwatched" and typed the same
// landing into the session a second time). The marker outlives the process and carries the STATE, so
// only the same outcome is covered: a later state for the same (job, session) is still news.
// Everything here is driven through the real exported functions — `main` (the hook entry point) with
// an injected job reader, clock and landing root, `watchedOrDelivered` (the sweep's gate) and
// `landingDeliveredState` (its reader). Nothing sleeps, touches a real repository, or reads a real
// landing root (temp dirs only, removed in the test's own `finally`).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const rw = require('../lib/landing/rewake-watch');
const { watchedOrDelivered, createLandingReads, createAttentionSweeps } = require('../lib/program/attention-sweeps');

const JOB_ID = '01m7aaaaaaaaaaaa';
const SESSION = 'cafebabe';
const TIP = 'a'.repeat(40);
const NOW = Date.parse('2026-11-15T12:00:00.000Z');

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-landing-delivered-'));
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup  */ }
}

/** A job record shaped like bin/land.js's submit payload, in `state`. */
function jobInState(state, extra = {}) {
  return {
    id: JOB_ID,
    branch: 'impl/wake-budget',
    tip: TIP,
    train: null,
    state,
    reason: null,
    target: 'main',
    submittedBy: { session: SESSION, pid: 4242, cwd: '/repo' },
    timestamps: { queued: '2026-11-15T10:00:00.000Z', started: '2026-11-15T10:05:00.000Z', [state]: '2026-11-15T11:00:00.000Z' },
    ...extra,
  };
}

/** The stdin JSON Claude Code hands a PostToolUse hook for a scripted `land submit`. */
function submitStdin() {
  return JSON.stringify({
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    cwd: '/repo',
    // No layout literal: the classifier matches the VERB (`land submit`), never a path
    tool_input: { command: 'land submit --json' },
    tool_response: JSON.stringify({ ok: true, jobId: JOB_ID, position: 1 }),
  });
}

/** Run `main` with stderr captured (the hook's contract is "stderr is the message"). */
async function runMain(args) {
  const chunks = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    const code = await rw.main(args);
    return { code, stderr: chunks.join('') };
  } finally {
    process.stderr.write = original;
  }
}

// ─── the terminal exit path writes the marker ────────────────────────────────────────────

test('the watcher writes {"state","at"} before its exit 2, and the outcome text is unchanged', async () => {
  const root = tempRoot();
  try {
    const job = jobInState('landed');
    const { code, stderr } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => NOW,
      sleep: async () => {},
      readJob: () => job,
      landingRootFor: () => root,
    });

    assert.strictEqual(code, 2, 'a terminal job still wakes the session');
    assert.strictEqual(stderr, `${rw.outcomeText(job, { target: 'main' })}\n`, 'a successful marker write adds nothing to the message');

    const markerPath = rw.deliveredPathFor(root, JOB_ID, SESSION);
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    assert.deepStrictEqual(Object.keys(marker).sort(), ['at', 'state'], 'exactly the two documented keys');
    assert.strictEqual(marker.state, 'landed');
    assert.strictEqual(marker.at, new Date(NOW).toISOString());
    assert.strictEqual(await rw.landingDeliveredState(root, JOB_ID, SESSION), 'landed');
    // The marker is what survives: the lock is released on the way out, which is exactly why the
    // sweep could not tell "delivered" from "never watched".
    assert.strictEqual(fs.existsSync(rw.lockPathFor(root, JOB_ID, SESSION)), false, 'the lock is released');
    assert.strictEqual(fs.readdirSync(path.join(root, 'watchers')).filter((n) => n.endsWith('.tmp')).length, 0, 'no temp file is left behind');
  } finally {
    cleanup(root);
  }
});

test('each terminal state is recorded verbatim (the marker is state-scoped)', async () => {
  for (const state of ['failed', 'canceled', 'blocked']) {
    const root = tempRoot();
    try {
      const job = jobInState(state);
      const { code } = await runMain({
        stdinText: submitStdin(),
        env: { CTM_SESSION_ID: SESSION },
        now: () => NOW,
        sleep: async () => {},
        readJob: () => job,
        landingRootFor: () => root,
      });
      assert.strictEqual(code, 2, state);
      assert.strictEqual(await rw.landingDeliveredState(root, JOB_ID, SESSION), state);
    } finally {
      cleanup(root);
    }
  }
});

test('a marker write that fails is reported once on stderr and the wake still happens', async () => {
  const root = tempRoot();
  try {
    // A DIRECTORY where the marker file belongs: the atomic rename onto it fails (EISDIR), while the
    // lock path beside it is untouched, so this is the marker write failing and nothing else.
    fs.mkdirSync(rw.deliveredPathFor(root, JOB_ID, SESSION), { recursive: true });
    const job = jobInState('landed');
    const { code, stderr } = await runMain({
      stdinText: submitStdin(),
      env: { CTM_SESSION_ID: SESSION },
      now: () => NOW,
      sleep: async () => {},
      readJob: () => job,
      landingRootFor: () => root,
    });

    assert.strictEqual(code, 2, 'the wake is the product: a lost marker never blocks it');
    assert.ok(stderr.startsWith('[landing-watch] delivered-marker write failed: '), `one diagnostic line, saw ${JSON.stringify(stderr.slice(0, 80))}`);
    assert.ok(stderr.includes(rw.outcomeText(job, { target: 'main' })), 'the outcome paragraph is still printed');
    assert.strictEqual(await rw.landingDeliveredState(root, JOB_ID, SESSION), null, 'and nothing is recorded');
  } finally {
    cleanup(root);
  }
});

// ─── the sweep's gate ────────────────────────────────────────────────────────────────

test('watchedOrDelivered is true for the delivered state, false for another, true while the lock is live', async () => {
  const root = tempRoot();
  try {
    // The production liveness reader (pid + start time), exactly as lib/program/events-wiring.js
    // spreads it into the sweep.
    const reads = createLandingReads({ getSession: () => ({ status: 'idle' }) }, { listSessions: () => [] });
    const deps = { hasLiveWatcher: reads.hasLiveWatcher };

    assert.strictEqual(await watchedOrDelivered(root, JOB_ID, SESSION, 'landed', deps), false, 'nothing delivered, no lock');
    assert.strictEqual(await watchedOrDelivered(root, JOB_ID, SESSION, 'landed'), false, 'the default reader is the watcher’s own');

    await rw.markLandingDelivered(root, JOB_ID, SESSION, 'landed', NOW);
    assert.strictEqual(await watchedOrDelivered(root, JOB_ID, SESSION, 'landed', deps), true, 'the delivered state is covered');
    assert.strictEqual(await watchedOrDelivered(root, JOB_ID, SESSION, 'landed'), true, 'and the default reader agrees');
    assert.strictEqual(await watchedOrDelivered(root, JOB_ID, SESSION, 'failed', deps), false, 'a different state is news');
    assert.strictEqual(await watchedOrDelivered(root, JOB_ID, 'abcdef01', 'landed', deps), false, 'another session is never covered');
    assert.strictEqual(await watchedOrDelivered(root, '01m7bbbbbbbbbbbb', SESSION, 'landed', deps), false, 'another job is never covered');

    // A live lock wins on its own: the watcher is about to print whatever state the job is in now.
    await fs.promises.writeFile(rw.lockPathFor(root, JOB_ID, 'abcdef01'), `${process.pid}\n`);
    assert.strictEqual(await watchedOrDelivered(root, JOB_ID, 'abcdef01', 'failed', deps), true, 'a live watcher suppresses the notice');
  } finally {
    cleanup(root);
  }
});

test('the marker path sanitises the session id exactly like the lock path', () => {
  const root = '/root';
  assert.strictEqual(rw.deliveredPathFor(root, JOB_ID, 'a/b c:d'), path.join(root, 'watchers', `${JOB_ID}.a_b_c_d.delivered`));
  assert.strictEqual(
    rw.deliveredPathFor(root, JOB_ID, 'x/y').replace(/\.delivered$/, ''),
    rw.lockPathFor(root, JOB_ID, 'x/y').replace(/\.pid$/, ''),
    'the two files of one (job, session) share one sanitised segment',
  );
});

test('an unreadable marker reads as null (never as "delivered")', async () => {
  const root = tempRoot();
  try {
    const reads = createLandingReads({ getSession: () => ({ status: 'idle' }) }, { listSessions: () => [] });
    await fs.promises.mkdir(path.join(root, 'watchers'), { recursive: true });
    await fs.promises.writeFile(rw.deliveredPathFor(root, JOB_ID, SESSION), '{ not json');
    assert.strictEqual(await rw.landingDeliveredState(root, JOB_ID, SESSION), null);
    assert.strictEqual(await watchedOrDelivered(root, JOB_ID, SESSION, 'landed', { hasLiveWatcher: reads.hasLiveWatcher }), false);
    await fs.promises.writeFile(rw.deliveredPathFor(root, JOB_ID, SESSION), JSON.stringify({ at: '2026-11-15T12:00:00.000Z' }));
    assert.strictEqual(await rw.landingDeliveredState(root, JOB_ID, SESSION), null, 'a marker with no state names no outcome');
  } finally {
    cleanup(root);
  }
});

// ─── end to end: the SWEEP raises nothing for a delivered outcome ──────────────────────
// The sweep is driven here through its real entry point (createAttentionSweeps) with the real
// landing readers and an in-process record sink as the router — the same construction
// tests/attention-sweeps-waiters.test.js uses. (Its own submitter-outcome test could not be
// extended: this worker is not permitted to write that file — see the task report.)

function fakeRouter() {
  const raised = [];
  return {
    raised,
    raiseAttention: async (record) => { raised.push(record); return raised.length; },
    hasAttention: () => false,
  };
}

/** A job with no readable settle instant: FRESH by rule, so the outcome is news. */
function freshJob(state, extra = {}) {
  return jobInState(state, { timestamps: {}, ...extra });
}

async function writeJob(root, job) {
  await fs.promises.mkdir(path.join(root, 'jobs'), { recursive: true });
  await fs.promises.writeFile(path.join(root, 'jobs', `${job.id}.json`), `${JSON.stringify(job)}\n`);
}

async function sweepOnce(root) {
  const reads = createLandingReads({ getSession: () => ({ status: 'idle' }) }, { listSessions: () => [] });
  const router = fakeRouter();
  const sweeps = createAttentionSweeps({
    router,
    listLandingRoots: async () => [root],
    readJobAsync: reads.readJobAsync,
    isSessionLive: () => true,
    hasLiveWatcher: reads.hasLiveWatcher,
    waitersOf: async () => [],
    now: () => NOW,
  });
  await sweeps.sweepLandingAttention();
  return router.raised;
}

test('a delivered outcome raises no notice once the lock is gone, and a DIFFERENT state still does', async () => {
  const root = tempRoot();
  try {
    // The control first: with no marker at all, this very job IS raised (so the empty result below
    // is the marker's doing, not a fixture that never raises anything).
    await writeJob(root, freshJob('landed'));
    assert.deepStrictEqual((await sweepOnce(root)).map((r) => r.reason), ['outcome:landed']);

    // The exact shape: the watcher delivered `landed` and exited — marker present, lock gone.
    await rw.markLandingDelivered(root, JOB_ID, SESSION, 'landed', NOW);
    assert.strictEqual(fs.existsSync(rw.lockPathFor(root, JOB_ID, SESSION)), false, 'the watcher released its lock');
    assert.deepStrictEqual(await sweepOnce(root), [], 'the session already has this outcome — no [program notice]');

    // A later terminal state for the same (job, session) is new news: the marker covers one state.
    await writeJob(root, freshJob('failed', { reason: 'gate_failed' }));
    assert.deepStrictEqual((await sweepOnce(root)).map((r) => r.reason), ['outcome:failed']);

    // ... and inverted its own example: a post-merge verdict written after a
    // delivered landing used to be its own `outcome:reverted` notice. It is runner evidence for
    // `land status` / `land inspect` now, so the same record raises NOTHING — not the landing (already
    // delivered) and not the verdict.
    await writeJob(root, freshJob('landed', {
      postMergeCulprit: { identity: 'x', wake: 'Your landing was reverted by job 01mrevertjob.', at: new Date(NOW + 5000).toISOString(), revertJob: '01mrevertjob' },
    }));
    assert.deepStrictEqual(await sweepOnce(root), [], 'a post-merge verdict reaches no session');
  } finally {
    cleanup(root);
  }
});
