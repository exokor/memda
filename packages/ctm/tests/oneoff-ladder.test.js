'use strict';

// The PROGRESS CLOCK and the UNBLOCK LADDER.
//
// WHY THIS FILE IS PURE. Everything the ladder decides is a function of (row, verdict, hook facts,
// ladder record, now): `progressOf`/`noProgress`/`nextRung` are pure, and `createProgressStep` /
// `createLadder` take every outside fact as an injected reader. So the tests drive an injected clock
// and injected verdicts/facts — no session, no port, no CTM process, no real repository — and the ONE
// end-to-end case drives lib/oneoff/reaper.js with a fake git runner and fake effects over an
// in-memory database.
//
// Every id here is invented: nothing is read from this machine, and each database handle the
// file opens is closed in its own `try/finally`.

const test = require('node:test');
const assert = require('node:assert/strict');

const Database = require('better-sqlite3');

const { createOneOffLedger, priorAttemptLine, priorAttemptNoteOf } = require('../lib/oneoff/ledger');
const { ensureOneOffAttempts } = require('../lib/migrations/v71-oneoff-attempts');
const {
  progressOf, noProgress, createProgressStep, createFactsReader, LANDING_TERMINAL_STATES,
} = require('../lib/oneoff/progress');
const {
  nextRung, createLadder, repeatedFailureOf, providerBackoffAt, QUESTION_NUDGE_TEXT, IDLE_NUDGE_TEXT,
  PROVIDER_RESUME_TEXT,
} = require('../lib/oneoff/ladder');
const {
  createHookFacts, digestOf, stableJson, boundedError,
} = require('../lib/oneoff/hook-facts');
const { createOneOffReaper } = require('../lib/oneoff/reaper');
const { buildOneOffLadderEffects } = require('../lib/api/fleet');
const { clusterBriefFor } = require('../lib/landing-fix-sessions');
const { briefFor } = require('../lib/fleet-resolver');
const { ONEOFF_NO_PROGRESS_MS, ONEOFF_REPEAT_FAIL_LIMIT } = require('../lib/oneoff/constants');

const T0 = Date.parse('2026-11-15T00:00:00Z');
const MIN = 60_000;
const SESSION = 'sess-oneoff-aaaa-1111';
const WORK_KEY = '1111111111111111';
// Invented tool identities for the loop rung.
const TOOL = 'Edit';
const INPUT_DIGEST = 'aaaaaaaaaaaaaaaa';
const ERROR_DIGEST = 'bbbbbbbbbbbbbbbb';

/** A ledger over a bare in-memory handle with a clock the test moves, plus a running attempt. */
function fixture() {
  const db = new Database(':memory:');
  ensureOneOffAttempts(db);
  let clock = T0;
  const ledger = createOneOffLedger({ db, now: () => clock });
  return {
    db,
    ledger,
    at: (ms) => { clock = ms; },
    now: () => clock,
  };
}

/** One running attempt on the fixture's clock. */
function runAttempt(ledger, extra = {}, sessionId = SESSION) {
  const { id } = ledger.intent({
    family: 'red_fixer',
    workKind: 'fix_request',
    workKeys: [WORK_KEY],
    landingRoot: '/tmp/invented-common/landing',
    repoRoot: '/tmp/invented-repo',
    ...extra,
  });
  ledger.bind(id, { ctmSessionId: sessionId, worktreePath: '/tmp/invented-worktree', branch: 'fix/red-1111111111111111-a1' });
  return id;
}

/** One ladder step on the FRESH row — what the reaper does every tick (the stale row has no record). */
function stepRow(ladder, db, id) {
  return ladder.step(rowOf(db, id), { progressAt: T0, kind: 'spawn', landingWait: false });
}

function rowOf(db, id) {
  return db.prepare('SELECT * FROM oneoff_attempts WHERE id = ?').get(id);
}

function ladderJsonOf(db, id) {
  return JSON.parse(rowOf(db, id).ladder_json || '{}');
}

/** A recording nudge/ownerCard pair; `refusal` makes the next call refuse with `skipped:<why>`. */
function recorder({ refuseNudge = null, refuseCard = null } = {}) {
  const calls = { nudge: [], card: [] };
  return {
    calls,
    nudge: async (sessionId, text, meta) => {
      calls.nudge.push({ sessionId, text, meta });
      return refuseNudge ? { sent: false, why: refuseNudge } : { sent: true };
    },
    card: async (row, kind, text) => {
      calls.card.push({ id: row.id, kind, text });
      return refuseCard ? { sent: false, why: refuseCard } : { sent: true };
    },
  };
}

// ==================================================================================================
// Group A — the progress clock
// ==================================================================================================

test('progressOf: each source is progress, and the newest one names the kind', () => {
  const row = { progress_at: T0, progress_kind: 'spawn', branch_tip: 'aaaaaaaa' };
  const tool = progressOf(row, { lastToolReturnAt: T0 + 1 * MIN }, T0 + 30 * MIN);
  assert.deepEqual(tool, { progressAt: T0 + 1 * MIN, kind: 'tool', landingWait: false });

  const edit = progressOf(row, { lastToolReturnAt: T0 + 1 * MIN, lastEditAt: T0 + 2 * MIN }, T0 + 30 * MIN);
  assert.equal(edit.progressAt, T0 + 2 * MIN);
  assert.equal(edit.kind, 'edit', 'the newest evidence names the kind');

  const tip = progressOf(row, { branchTip: 'bbbbbbbb' }, T0 + 3 * MIN);
  assert.equal(tip.progressAt, T0 + 3 * MIN, 'a changed tip is dated now — only the tick can see it');
  assert.equal(tip.kind, 'commit');

  const sameTip = progressOf(row, { branchTip: 'aaaaaaaa' }, T0 + 3 * MIN);
  assert.equal(sameTip.progressAt, T0, 'a tip the row already recorded is not progress');

  const job = progressOf(row, { ownJob: { state: 'in_progress', at: T0 + 4 * MIN, runnerAlive: true } }, T0 + 5 * MIN);
  assert.equal(job.progressAt, T0 + 4 * MIN);
  assert.equal(job.kind, 'landing');
});

test('progressOf: a non-terminal own job with an alive runner is a landing wait', () => {
  const row = { progress_at: T0, progress_kind: 'spawn', branch_tip: '' };
  for (const state of ['queued', 'in_progress', 'gated']) {
    const prog = progressOf(row, { ownJob: { state, at: T0 + MIN, runnerAlive: true } }, T0 + 3 * 60 * MIN);
    assert.equal(prog.landingWait, true, `${state} behind an alive runner counts as progressing`);
    assert.equal(prog.kind, 'landing_wait');
    assert.equal(noProgress(row, prog, T0 + 3 * 60 * MIN), false);
  }
  // A terminal job, or one whose runner lease is dead, is NOT a landing wait.
  for (const job of LANDING_TERMINAL_STATES.map((state) => ({ state, at: T0 + MIN, runnerAlive: true }))
    .concat([{ state: 'queued', at: T0 + MIN, runnerAlive: false }, { state: 'queued', at: T0 + MIN }])) {
    const prog = progressOf(row, { ownJob: job }, T0 + 3 * 60 * MIN);
    assert.equal(prog.landingWait, false, `${JSON.stringify(job)} is not an in-flight wait`);
    assert.equal(noProgress(row, prog, T0 + 3 * 60 * MIN), true);
  }
});

test('an attempt queued behind an alive runner for 3 h is never nudged or ended', async () => {
  const fx = fixture();
  try {
    const id = runAttempt(fx.ledger);
    const rec = recorder();
    let ladderCalls = 0;
    const ladder = { step: async () => { ladderCalls += 1; return { rung: 'idle_nudge', result: 'sent' }; } };
    const readFacts = async () => ({ ownJob: { state: 'queued', at: T0 + MIN, runnerAlive: true } });
    const step = createProgressStep({ readFacts, ladder });

    fx.at(T0 + 3 * 60 * MIN);
    const stats = { noProgress: 0, laddered: 0, errors: 0 };
    await step({ ledger: fx.ledger, now: fx.now(), stats });

    assert.equal(ladderCalls, 0, 'the ladder never runs while the queue is the wait');
    assert.equal(stats.noProgress, 0);
    assert.equal(rowOf(fx.db, id).state, 'running', 'a running attempt is never ended for age');
    assert.equal(rec.calls.nudge.length, 0);
  } finally {
    fx.db.close();
  }
});

test('progress from a tool return / an edit / a tip change is recorded on the row and resets the episode', async () => {
  const fx = fixture();
  try {
    const id = runAttempt(fx.ledger);
    // Episode one: the idle nudge fires and is recorded.
    const rec = recorder();
    const ladder = createLadder({ ledger: fx.ledger, effects: { nudge: rec.nudge, ownerCard: rec.card }, now: fx.now });
    const facts = { lastEditAt: 0, branchTip: '', ownJob: null, lastToolReturnAt: 0 };
    const step = createProgressStep({ readFacts: async () => facts, ladder });

    fx.at(T0 + 20 * MIN);
    await step({ ledger: fx.ledger, now: fx.now(), stats: { noProgress: 0, laddered: 0, errors: 0 } });
    assert.equal(rec.calls.nudge.length, 1, 'the first no-progress window nudges once');
    assert.equal(ladderJsonOf(fx.db, id).fires.idle_nudge, T0 + 20 * MIN);

    // New evidence: an edit. The row records it and the ladder is not consulted.
    facts.lastEditAt = T0 + 30 * MIN;
    fx.at(T0 + 31 * MIN);
    const mid = { noProgress: 0, laddered: 0, errors: 0 };
    await step({ ledger: fx.ledger, now: fx.now(), stats: mid });
    assert.equal(mid.noProgress, 0, 'a fresh edit is progress');
    assert.equal(rowOf(fx.db, id).progress_at, T0 + 30 * MIN);
    assert.equal(rowOf(fx.db, id).progress_kind, 'edit');

    // A tip change is progress too, and it is stored so it is not counted twice.
    facts.branchTip = 'cccccccccccccccc';
    fx.at(T0 + 32 * MIN);
    await step({ ledger: fx.ledger, now: fx.now(), stats: { noProgress: 0, laddered: 0, errors: 0 } });
    assert.equal(rowOf(fx.db, id).progress_at, T0 + 32 * MIN);
    assert.equal(rowOf(fx.db, id).progress_kind, 'commit');
    assert.equal(rowOf(fx.db, id).branch_tip, 'cccccccccccccccc');

    facts.lastToolReturnAt = T0 + 33 * MIN;
    fx.at(T0 + 33 * MIN);
    await step({ ledger: fx.ledger, now: fx.now(), stats: { noProgress: 0, laddered: 0, errors: 0 } });
    assert.equal(rowOf(fx.db, id).progress_kind, 'tool');

    // A NEW episode: the rung recorded before the edit is available again.
    fx.at(T0 + 60 * MIN);
    await step({ ledger: fx.ledger, now: fx.now(), stats: { noProgress: 0, laddered: 0, errors: 0 } });
    assert.equal(rec.calls.nudge.length, 2, 'new progress starts a new episode');
    assert.equal(ladderJsonOf(fx.db, id).fires.idle_nudge, T0 + 60 * MIN);
  } finally {
    fx.db.close();
  }
});

test('the facts reader reads the edit store, the branch tip and the attempt\'s own landing job', async () => {
  const fx = fixture();
  try {
    const id = runAttempt(fx.ledger);
    const row = rowOf(fx.db, id);
    const gitCalls = [];
    const readFacts = createFactsReader({
      git: async (args, { cwd } = {}) => { gitCalls.push({ args, cwd }); return 'dddddddddddddddd\n'; },
      db: fx.db,
      listJobs: () => [
        { id: 'job-other', state: 'queued', submittedBy: { session: 'sess-somebody-else' }, timestamps: { queued: '2026-11-15T00:10:00.000Z' } },
        { id: 'job-mine', state: 'queued', submittedBy: { session: SESSION }, timestamps: { queued: '2026-11-15T00:05:00.000Z' } },
      ],
      runnerSummary: () => ({ alive: true }),
      readHookFacts: () => ({ lastToolReturnAt: T0 + MIN, failures: [], lastStopFailure: null }),
    });
    // One durable edit row for the session, older than now.
    fx.db.prepare('CREATE TABLE session_edit_paths (ctm_session_id TEXT, prompt_id TEXT, ts INTEGER, rel_path TEXT)').run();
    fx.db.prepare('INSERT INTO session_edit_paths VALUES (?, ?, ?, ?)').run(SESSION, 'p-1', T0 + 7 * MIN, 'a.js');

    const facts = await readFacts(row, T0 + 10 * MIN);
    assert.equal(facts.lastToolReturnAt, T0 + MIN);
    assert.equal(facts.lastEditAt, T0 + 7 * MIN);
    assert.equal(facts.branchTip, 'dddddddddddddddd');
    assert.deepEqual(gitCalls, [{ args: ['rev-parse', row.branch], cwd: row.repo_root }], 'one rev-parse per attempt per tick');
    assert.deepEqual(facts.ownJob, { state: 'queued', at: T0 + 5 * MIN, runnerAlive: true });

    // A repository/branch that cannot be read is "no tip", never a throw.
    const lenient = createFactsReader({ git: async () => { throw new Error('no such branch'); }, listJobs: () => [], runnerSummary: () => null });
    assert.deepEqual(await lenient(row, T0), { lastToolReturnAt: 0, lastEditAt: 0, branchTip: '', ownJob: null });
  } finally {
    fx.db.close();
  }
});

// ==================================================================================================
// Group B — the hook facts the ladder reads
// ==================================================================================================

test('hook facts: digests are key-order stable, the failure ring holds 8, and the LRU holds 256', () => {
  assert.equal(digestOf({ a: 1, b: [2, 3] }), digestOf({ b: [2, 3], a: 1 }), 'a stable JSON hashes the same');
  assert.match(digestOf('boom'), /^[0-9a-f]{16}$/, 'sha256, first 16 hex');
  assert.equal(stableJson({ b: 1, a: 2 }), '{"a":2,"b":1}');

  const store = createHookFacts();
  for (let i = 0; i < 12; i += 1) store.noteToolFailure('sess-a', { tool: 'Bash', inputDigest: `i${i}`, errorDigest: 'e', at: T0 + i });
  const read = store.read('sess-a');
  assert.equal(read.failures.length, 8, 'ring of the last 8');
  assert.equal(read.failures[7].inputDigest, 'i11', 'newest last');

  store.noteToolReturn('sess-a', T0 + 100);
  assert.equal(store.read('sess-a').lastToolReturnAt, T0 + 100);

  for (let i = 0; i < 300; i += 1) store.noteToolReturn(`sess-${i}`, T0 + i);
  assert.ok(store.size() <= 256, 'bounded at 256 sessions');
  assert.equal(store.read('sess-0').lastToolReturnAt, 0, 'the oldest session was evicted');

  const filtered = createHookFacts({ isTracked: (id) => id === 'sess-tracked' });
  filtered.noteToolReturn('sess-untracked', T0);
  filtered.noteToolReturn('sess-tracked', T0);
  assert.equal(filtered.read('sess-untracked').lastToolReturnAt, 0, 'only sessions with an open ledger row are kept');
  assert.equal(filtered.read('sess-tracked').lastToolReturnAt, T0);
});

test('hook facts: a StopFailure error is recorded verbatim but bounded to 2 KB', () => {
  const store = createHookFacts();
  store.noteStopFailure('sess-a', { hookEventName: 'StopFailure', error: { code: 'overloaded_error', message: 'x' }, at: T0 });
  assert.deepEqual(store.read('sess-a').lastStopFailure, {
    hookEventName: 'StopFailure', error: { code: 'overloaded_error', message: 'x' }, at: T0,
  });

  const huge = boundedError({ message: 'y'.repeat(5000) });
  assert.equal(typeof huge, 'string');
  assert.ok(huge.length <= 2048 + 1, 'truncated to the 2 KB budget');
});

// ==================================================================================================
// Group C — the ladder decision table
// ==================================================================================================

test('three identical PostToolUseFailure hooks end the attempt dropped/loop:<tool> at once', async () => {
  const identical = Array.from({ length: ONEOFF_REPEAT_FAIL_LIMIT }, (_, i) => ({
    tool: TOOL, inputDigest: INPUT_DIGEST, errorDigest: ERROR_DIGEST, at: T0 + i * 1000,
  }));
  assert.equal(repeatedFailureOf({ failures: identical.slice(0, 2) }), null, 'two is not a loop');
  assert.equal(repeatedFailureOf({ failures: identical }).tool, TOOL);

  const fx = fixture();
  try {
    const id = runAttempt(fx.ledger);
    const rec = recorder();
    const ladder = createLadder({
      ledger: fx.ledger,
      effects: { nudge: rec.nudge, ownerCard: rec.card },
      readVerdict: () => ({ status: 'idle', reason: 'idle:lease-expired' }),
      readHookFacts: () => ({ failures: identical, lastStopFailure: null, lastToolReturnAt: 0 }),
      now: fx.now,
    });
    const row = rowOf(fx.db, id);
    fx.at(T0 + 21 * MIN);
    const result = await ladder.step(row, { progressAt: T0, kind: 'spawn', landingWait: false });

    assert.equal(result.rung, 'loop_stop');    assert.equal(rowOf(fx.db, id).state, 'ending', 'the ladder hands the attempt to the disposition step');
    assert.equal(rowOf(fx.db, id).reason, `loop:${TOOL}`);
    assert.equal(rec.calls.nudge.length, 0, 'a loop is stopped, not nudged');
    assert.match(ladderJsonOf(fx.db, id).log[0].result, /^ended:loop:Edit$/);
  } finally {
    fx.db.close();
  }
});

test('idle with no error gets exactly one nudge, then ends after another full window', async () => {
  const fx = fixture();
  try {
    const id = runAttempt(fx.ledger);
    const rec = recorder();
    const ladder = createLadder({
      ledger: fx.ledger,
      effects: { nudge: rec.nudge, ownerCard: rec.card },
      readVerdict: () => ({ status: 'idle', reason: 'idle:lease-expired' }),
      readHookFacts: () => null,
      now: fx.now,
    });
    const row = rowOf(fx.db, id);
    fx.at(T0 + 20 * MIN);
    const first = await ladder.step(row, { progressAt: T0, kind: 'spawn', landingWait: false });
    assert.equal(first.rung, 'idle_nudge');
    assert.equal(rec.calls.nudge.length, 1);
    assert.equal(rec.calls.nudge[0].text, IDLE_NUDGE_TEXT);
    assert.equal(rec.calls.nudge[0].sessionId, SESSION, 'the nudge goes to the attempt\'s own session');
    assert.equal(rowOf(fx.db, id).state, 'running', 'one nudge does not end anything');

    // Less than a full window later: still waiting, no second nudge.
    fx.at(T0 + 39 * MIN);
    const waiting = await stepRow(ladder, fx.db, id);
    assert.equal(waiting.rung, null);
    assert.equal(waiting.result, 'wait:idle');
    assert.equal(rec.calls.nudge.length, 1, 'exactly one nudge per episode');

    fx.at(T0 + 40 * MIN);
    const ended = await stepRow(ladder, fx.db, id);
    assert.equal(ended.rung, 'end_stuck');
    assert.equal(rowOf(fx.db, id).state, 'ending');
    assert.equal(rowOf(fx.db, id).reason, 'stuck:idle_nudge');
  } finally {
    fx.db.close();
  }
});

test('waiting:approval waits one extra window, then sends exactly one owner card and never ends', async () => {
  const fx = fixture();
  try {
    const id = runAttempt(fx.ledger);
    const rec = recorder();
    const ladder = createLadder({
      ledger: fx.ledger,
      effects: { nudge: rec.nudge, ownerCard: rec.card },
      readVerdict: () => ({ status: 'needs_you', reason: 'waiting:approval', since: T0 }),
      readHookFacts: () => null,
      now: fx.now,
    });
    const row = rowOf(fx.db, id);

    fx.at(T0 + 20 * MIN);
    const armed = await ladder.step(row, { progressAt: T0, kind: 'spawn', landingWait: false });
    assert.equal(armed.rung, 'approval_ai', 'the existing approver gets a window');
    assert.equal(rec.calls.card.length, 0, 'no card before that window elapses');
    assert.equal(rec.calls.nudge.length, 0);

    fx.at(T0 + 39 * MIN);
    const still = await stepRow(ladder, fx.db, id);
    assert.equal(still.rung, null);
    assert.equal(rec.calls.card.length, 0);

    fx.at(T0 + 41 * MIN);
    const carded = await stepRow(ladder, fx.db, id);
    assert.equal(carded.rung, 'approval_owner');
    assert.equal(rec.calls.card.length, 1, 'exactly one card per kind per episode');
    assert.equal(rec.calls.card[0].kind, 'approval');

    // While the card is open the attempt waits: no second card, and never an ending.
    for (const minutes of [60, 600, 3000]) {
      fx.at(T0 + minutes * MIN);
      const waited = await stepRow(ladder, fx.db, id);
      assert.equal(waited.rung, null);
      assert.equal(waited.result, 'wait:owner');
      assert.equal(rowOf(fx.db, id).state, 'running', 'waiting on the owner is not stuck');
    }
    assert.equal(rec.calls.card.length, 1);
  } finally {
    fx.db.close();
  }
});

test('the queue answers once from the brief, and the SECOND question is the owner\'s', async () => {
  const fx = fixture();
  try {
    const id = runAttempt(fx.ledger);
    const rec = recorder();
    let verdict = { status: 'needs_you', reason: 'waiting:choice', since: T0 };
    const ladder = createLadder({
      ledger: fx.ledger,
      effects: { nudge: rec.nudge, ownerCard: rec.card },
      readVerdict: () => verdict,
      readHookFacts: () => null,
      now: fx.now,
    });
    const row = rowOf(fx.db, id);
    fx.at(T0 + 20 * MIN);
    const answer = await ladder.step(row, { progressAt: T0, kind: 'spawn', landingWait: false });
    assert.equal(answer.rung, 'question_answer');
    assert.equal(rec.calls.nudge[0].text, QUESTION_NUDGE_TEXT);

    // The SAME wait (the nudge has not been consumed yet): wait, do not nag.
    fx.at(T0 + 21 * MIN);
    assert.equal((await stepRow(ladder, fx.db, id)).rung, null);

    // A NEW wait after the nudge = the session asked again → one owner card.
    verdict = { status: 'needs_you', reason: 'waiting:choice', since: T0 + 25 * MIN };
    fx.at(T0 + 45 * MIN);
    const card = await stepRow(ladder, fx.db, id);
    assert.equal(card.rung, 'question_owner');
    assert.equal(rec.calls.card.length, 1);
    assert.equal(rec.calls.card[0].kind, 'question');
    assert.equal(rowOf(fx.db, id).state, 'running');
  } finally {
    fx.db.close();
  }
});

test('a StopFailure waits with backoff, then resumes the SAME session — never ending it', async () => {
  const fx = fixture();
  try {
    const id = runAttempt(fx.ledger);
    const rec = recorder();
    const stop = { hookEventName: 'StopFailure', error: { code: 'overloaded_error' }, at: T0 + 5 * MIN };
    const ladder = createLadder({
      ledger: fx.ledger,
      effects: { nudge: rec.nudge, ownerCard: rec.card },
      readVerdict: () => ({ status: 'idle', reason: 'idle:lease-expired' }),
      readHookFacts: () => ({ failures: [], lastStopFailure: stop, lastToolReturnAt: 0 }),
      now: fx.now,
    });
    const row = rowOf(fx.db, id);

    fx.at(T0 + 25 * MIN);
    const armed = await ladder.step(row, { progressAt: T0, kind: 'spawn', landingWait: false });
    assert.equal(armed.rung, 'provider_wait');
    assert.equal(rec.calls.nudge.length, 0, 'the wait comes first');
    assert.equal(ladderJsonOf(fx.db, id).provider.untilMs, T0 + 25 * MIN + providerBackoffAt(0));

    fx.at(T0 + 29 * MIN);
    assert.equal((await stepRow(ladder, fx.db, id)).rung, null, 'still waiting');

    fx.at(T0 + 31 * MIN);
    const resumed = await stepRow(ladder, fx.db, id);
    assert.equal(resumed.rung, 'provider_resume');
    assert.equal(rec.calls.nudge.length, 1);
    assert.equal(rec.calls.nudge[0].text, PROVIDER_RESUME_TEXT);
    assert.equal(rec.calls.nudge[0].sessionId, SESSION);

    // A provider wait never ends an attempt, however long it lasts.
    for (const minutes of [90, 600]) {
      fx.at(T0 + minutes * MIN);
      await stepRow(ladder, fx.db, id);
      assert.equal(rowOf(fx.db, id).state, 'running');
    }
    assert.ok(rec.calls.nudge.length >= 1);
  } finally {
    fx.db.close();
  }
});

test('the stalled rung defers to the existing auto-nudge once, then treats the attempt as idle', async () => {
  const fx = fixture();
  try {
    const id = runAttempt(fx.ledger);
    const rec = recorder();
    const ladder = createLadder({
      ledger: fx.ledger,
      effects: { nudge: rec.nudge, ownerCard: rec.card },
      readVerdict: () => ({ status: 'stalled', reason: 'stalled:no-agent-evidence' }),
      readHookFacts: () => null,
      now: fx.now,
    });
    const row = rowOf(fx.db, id);
    fx.at(T0 + 20 * MIN);
    const stalled = await ladder.step(row, { progressAt: T0, kind: 'spawn', landingWait: false });
    assert.equal(stalled.rung, 'stalled');
    assert.equal(rec.calls.nudge.length, 0, 'the server\'s own stalled-turn nudge owns this window');
    fx.at(T0 + 21 * MIN);
    const idle = await stepRow(ladder, fx.db, id);
    assert.equal(idle.rung, 'idle_nudge');
    assert.equal(rec.calls.nudge.length, 1);
  } finally {
    fx.db.close();
  }
});

test('nextRung is pure: an unknown verdict and no hook facts read as idle', () => {
  const decision = nextRung({ row: {}, verdict: null, ladder: { episodeStartedAt: T0, fires: {} }, hookFailures: null, now: T0 + 20 * MIN });
  assert.equal(decision.rung, 'idle_nudge');
  assert.deepEqual(
    nextRung({ row: {}, verdict: null, ladder: null, hookFailures: null, now: 0 }),
    nextRung({ row: {}, verdict: null, ladder: { episodeStartedAt: 0, fires: {} }, hookFailures: null, now: 0 }),
  );
});

// ==================================================================================================
// Group D — the guarded nudge and the record
// ==================================================================================================

test('a nudge to a held, drafted or busy session is skipped — never typed over the owner', async () => {
  const submitted = [];
  const gates = {
    ownerHoldOf: () => null,
    draftOpen: () => false,
    isIdle: () => true,
    submitPrompt: ({ sessionId, text, clientMessageId }) => { submitted.push({ sessionId, text, clientMessageId }); },
  };
  const effects = buildOneOffLadderEffects({ gates, notifier: null });

  assert.deepEqual(await effects.nudge(SESSION, IDLE_NUDGE_TEXT, { rung: 'idle_nudge', row: { id: 'oo_1111111111111111' } }), { sent: true });
  assert.equal(submitted.length, 1);
  assert.match(submitted[0].clientMessageId, /^oneoff-oo_[0-9a-f]{16}-idle_nudge-\d+$/, 'the ladder names its own delivery');

  assert.deepEqual(await buildOneOffLadderEffects({ gates: { ...gates, ownerHoldOf: () => ({ at: T0 }) } }).nudge(SESSION, 'x'), { sent: false, why: 'owner_hold' });
  assert.deepEqual(await buildOneOffLadderEffects({ gates: { ...gates, draftOpen: () => true } }).nudge(SESSION, 'x'), { sent: false, why: 'user_driving' });
  assert.deepEqual(await buildOneOffLadderEffects({ gates: { ...gates, isIdle: () => false } }).nudge(SESSION, 'x'), { sent: false, why: 'not_idle' });
  assert.deepEqual(await buildOneOffLadderEffects({ gates: { isIdle: () => true } }).nudge(SESSION, 'x'), { sent: false, why: 'submit_unwired' });
  assert.deepEqual(await buildOneOffLadderEffects({}).nudge(SESSION, 'x'), { sent: false, why: 'idle_gate_unwired' });
  assert.equal(submitted.length, 1, 'a refused nudge is never submitted');
});

test('a refused nudge is recorded as skipped and the rung is retried, not consumed', async () => {
  const fx = fixture();
  try {
    const id = runAttempt(fx.ledger);
    const rec = recorder({ refuseNudge: 'owner_hold' });
    const ladder = createLadder({
      ledger: fx.ledger,
      effects: { nudge: rec.nudge, ownerCard: rec.card },
      readVerdict: () => ({ status: 'idle', reason: 'idle:lease-expired' }),
      readHookFacts: () => null,
      now: fx.now,
    });
    const row = rowOf(fx.db, id);
    fx.at(T0 + 20 * MIN);
    const refused = await ladder.step(row, { progressAt: T0, kind: 'spawn', landingWait: false });
    assert.equal(refused.rung, 'idle_nudge');
    assert.equal(refused.result, 'skipped:owner_hold');
    assert.equal(ladderJsonOf(fx.db, id).fires.idle_nudge, undefined, 'a refusal does not consume the rung');
    assert.equal(ladderJsonOf(fx.db, id).log[0].result, 'skipped:owner_hold');

    // The owner releases (or the session goes idle): the SAME rung is delivered next tick.
    rec.nudge = async (sessionId, text, meta) => { rec.calls.nudge.push({ sessionId, text, meta }); return { sent: true }; };
    const retry = createLadder({
      ledger: fx.ledger,
      effects: { nudge: rec.nudge, ownerCard: rec.card },
      readVerdict: () => ({ status: 'idle', reason: 'idle:lease-expired' }),
      readHookFacts: () => null,
      now: fx.now,
    });
    fx.at(T0 + 60 * MIN);
    const delivered = await retry.step(row, { progressAt: T0, kind: 'spawn', landingWait: false });
    assert.equal(delivered.result, 'sent');
    assert.equal(ladderJsonOf(fx.db, id).fires.idle_nudge, T0 + 60 * MIN);
  } finally {
    fx.db.close();
  }
});

test('a ladder step with no session id, and an unwired owner card, refuse instead of pretending', async () => {
  const fx = fixture();
  try {
    const { id } = fx.ledger.intent({
      family: 'red_fixer', workKind: 'fix_request', workKeys: [WORK_KEY], repoRoot: '/tmp/invented-repo',
    });
    fx.ledger.bind(id, { ctmSessionId: 'sess-none-bbbb', branch: 'fix/red-2222222222222222-a1' });
    fx.db.prepare('UPDATE oneoff_attempts SET ctm_session_id = NULL WHERE id = ?').run(id);
    const ladder = createLadder({
      ledger: fx.ledger,
      effects: {},
      readVerdict: () => ({ status: 'idle' }),
      readHookFacts: () => null,
      now: fx.now,
    });
    fx.at(T0 + 20 * MIN);
    const result = await ladder.step(rowOf(fx.db, id), { progressAt: T0, kind: 'spawn', landingWait: false });
    assert.equal(result.result, 'skipped:nudge_unwired');
  } finally {
    fx.db.close();
  }
});

// ==================================================================================================
// Group E — end to end through the reaper, and lastEndedFor
// ==================================================================================================

/** The reaper's git runner, faked: one unique commit, a clean, non-main worktree that is gone. */
function fakeGit() {
  const calls = [];
  const run = async (args, { cwd } = {}) => {
    calls.push({ args, cwd });
    const [command, ...rest] = args;
    if (command === 'cherry') return `+ 1a2b3c4d5e6f1111111111111111111111111111\n`;
    if (command === 'rev-list') return '';
    if (command === 'worktree') return 'worktree /tmp/invented-main-checkout\n';
    if (command === 'rev-parse') return '1a2b3c4d5e6f1111111111111111111111111111\n';
    if (command === 'status') return '';
    if (command === 'merge-base') throw new Error('exit status 1'); // not an ancestor
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  return { run, calls };
}

test('the reaper ends a stuck attempt dropped/stuck:idle_nudge, archives its commits and writes no program event', async () => {
  const fx = fixture();
  try {
    // The proof: a program_events table exists on the SAME handle the ladder writes through and
    // stays empty — the ladder and the reaper never write one.
    fx.db.prepare('CREATE TABLE program_events (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT)').run();
    const id = runAttempt(fx.ledger);
    const rec = recorder();
    const git = fakeGit();
    const ladder = createLadder({
      ledger: fx.ledger,
      effects: { nudge: rec.nudge, ownerCard: rec.card },
      readVerdict: () => ({ status: 'idle', reason: 'idle:lease-expired' }),
      readHookFacts: () => null,
      now: fx.now,
    });
    const released = [];
    const reaper = createOneOffReaper({
      ledger: fx.ledger,
      effects: {
        closeSession: async (sessionId, { reason }) => { released.push(`session:${sessionId}:${reason}`); },
        writeArchiveRef: async ({ ref, sha }) => { released.push(`archive:${ref}:${sha}`); },
        deleteBranch: async ({ branch }) => { released.push(`branch:${branch}`); },
      },
      git: git.run,
      ttlAfterEndMs: 0,
      now: fx.now,
      logger: { warn() {}, log() {} },
      progressStep: createProgressStep({
        readFacts: async () => ({ lastToolReturnAt: 0, lastEditAt: 0, branchTip: '', ownJob: null }),
        ladder,
      }),
    });

    // Tick one: the first no-progress window nudges (nothing ends).
    fx.at(T0 + 20 * MIN);
    const first = await reaper.tick();
    assert.equal(first.noProgress, 1, 'the census line counts the no-progress attempt');
    assert.equal(first.laddered, 1);
    assert.equal(rec.calls.nudge.length, 1);
    assert.equal(rowOf(fx.db, id).state, 'running');

    // Tick two: a full window after the nudge, the attempt ends through the normal disposition.
    fx.at(T0 + 41 * MIN);
    await reaper.tick();
    const row = rowOf(fx.db, id);
    assert.equal(row.state, 'reaped', 'terminal, then released by the reaper');
    assert.equal(row.terminal_state, 'dropped');
    assert.equal(row.reason, 'stuck:idle_nudge');
    assert.equal(row.archive_ref, `refs/ctm-archive/oneoff/${id}`, 'the unlanded commit is archived first');
    assert.ok(released.some((line) => line.startsWith('session:') && line.endsWith('oneoff_dropped')), 'the session closes at the terminal transition');
    assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM program_events').get().n, 0, 'no program event, ever');

    // The work item stays open, so the NEXT attempt's brief names what this one left behind.
    assert.equal(priorAttemptNoteOf(fx.ledger, [WORK_KEY]), `Prior attempt's commits: refs/ctm-archive/oneoff/${id}. It got stuck on: stuck:idle_nudge.`);
  } finally {
    fx.db.close();
  }
});

test('lastEndedFor reads the newest ended attempt, and only a stuck one produces a line', () => {
  const fx = fixture();
  try {
    const first = runAttempt(fx.ledger, {}, 'sess-oneoff-bbbb-2222');
    fx.ledger.beginEnd(first, { why: 'idle' });
    fx.at(T0 + MIN);
    fx.ledger.end(first, { state: 'landed', reason: 'landed' });

    const second = runAttempt(fx.ledger);
    fx.ledger.setArchiveRef(second, `refs/ctm-archive/oneoff/${second}`);
    fx.ledger.beginEnd(second, { why: 'stuck:idle_nudge' });
    fx.at(T0 + 2 * MIN);
    fx.ledger.end(second, { state: 'dropped', reason: 'stuck:idle_nudge' });

    const newest = fx.ledger.lastEndedFor(WORK_KEY);
    assert.equal(newest.id, second, 'the newest ended attempt answers');
    assert.equal(
      priorAttemptLine(newest),
      `Prior attempt's commits: refs/ctm-archive/oneoff/${second}. It got stuck on: stuck:idle_nudge.`,
    );
    assert.equal(priorAttemptLine({ reason: 'landed', archive_ref: '' }), '', 'a landed attempt has nothing to warn about');
    assert.equal(priorAttemptLine({ reason: 'hard_cap', archive_ref: '' }), 'Prior attempt\'s commits: none. It got stuck on: hard_cap.');
    assert.equal(fx.ledger.lastEndedFor('9999999999999999'), null, 'an unknown work key answers null');
    assert.equal(priorAttemptNoteOf(fx.ledger, []), '');
    assert.equal(priorAttemptNoteOf(null, [WORK_KEY]), '', 'no ledger, no line — never a throw');

    // The two brief builders carry the line, and nothing when there is none.
    const cluster = [{ id: WORK_KEY, kind: 'fix_forward', units: [] }];
    const fixerBrief = clusterBriefFor(cluster, priorAttemptLine(newest));
    assert.match(fixerBrief, /Prior attempt's commits: refs\/ctm-archive\/oneoff\/oo_[0-9a-f]{16}\. It got stuck on: stuck:idle_nudge\./);
    assert.doesNotMatch(clusterBriefFor(cluster), /Prior attempt/, 'a first attempt carries no such line');

    const record = { jobId: 'job-invented', base: '1111111111111111111111111111111111111111', tip: '2222222222222222222222222222222222222222', conflictPaths: ['a.js'] };
    assert.match(briefFor(record, priorAttemptLine(newest)), /Prior attempt's commits:/);
    assert.doesNotMatch(briefFor(record), /Prior attempt/);
  } finally {
    fx.db.close();
  }
});
