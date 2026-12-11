'use strict';

// @test-inputs: ../lib/program/delivery-class.js ../lib/program/events.js ../lib/program/events-render.js ../lib/program/rulings.js ../lib/program/store-read.js ../lib/program/stage.js ../lib/program/session-asks.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/program/events/ ../lib/program/progress-ledger.js ../lib/program/em-owed-wait.js

// The producer registry — one PURE verdict per fact, and the door that applies it.
//
// The owner rule: a cross-session message is allowed only when it is REQUIRED or explicitly
// instructed. Every producer was reviewed and given push / ride / drop; that review became this
// one registry, and this file is its gate:
//
//   *  every push row names its `required_because`, every ride row its `why`, every drop row its
//      `pull`, and every kind in EVENT_KINDS resolves — a new producer without a row cannot slip in;
//   *  each drop key writes ZERO rows through the real router (a dropped fact costs not even a row);
//   *  CTM_WAKE_BUDGET='0' writes exactly today's rows — the drop is not applied and a ride row is
//      due now (no hold), so the flag-off path is byte-identical to the pre-change one.
//
// Tier: unit. Real program store over an in-memory SQLite handle, a fake clock, and an explicit `env`
// (never the process env), so this file opens no port and is deterministic on a box that has been
// running with the flag set.

const assert = require('node:assert/strict');
const test = require('node:test');
// The block moved in below is one `describe`, exactly as it read in its old home.
const { describe } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createEventRouter, EVENT_KINDS } = require('../lib/program/events');
const { PRODUCERS, verdictFor, wakeBudgetEnabled, keyFor, rideClaim, rideKinds } = require('../lib/program/delivery-class');
// The five `watchdog.alert` reasons the ledger retires, named by the module that owns them.
const { RETIRED_ALERT_KEYS } = require('../lib/program/progress-ledger');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const LANE = 'sess-tl-1';
const T0 = 1_000_000;
const VERDICTS = ['push', 'ride', 'drop'];

// --- fixtures -------------------------------------------------------------------------------------

function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: LANE, createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  return { db, mutate, programId, ticketId };
}

/** A router whose clock and env are the test's, and whose platform facts are inert (no delivery here). */
function makeRouter({ db, mutate, env, workerParentOf }) {
  const clock = { t: T0 };
  return createEventRouter({
    store: mutate, db, now: () => clock.t, sessionAlive: () => true, isIdle: () => true,
    ...(workerParentOf ? { workerParentOf } : {}),
    ...(env === undefined ? { env: {} } : { env }),
    submit: async () => ({ ok: true }),
  });
}

function eventRows(db) {
  return db.prepare('SELECT * FROM program_events ORDER BY id ASC').all();
}

/**
 * One fact per registry KEY the brief names, spelled the way the producers spell it — so the test's
 * expectations are the review table's own entries rather than a reading of PRODUCERS. `key` is the key the registry
 * must resolve the fact to ("most specific wins" is asserted through it).
 */
const FACTS = [
  // push
  { key: 'lane.approval', kind: 'lane.approval', payload: { approval_id: 'ap-1', command: 'rm -rf' } },
  { key: 'lane.question', kind: 'lane.question', payload: { question_id: 'q-1', question: 'which branch?' } },
  { key: 'lane.stage:person/answer', kind: 'lane.stage', payload: { reason: 'person/answer', stage: 'person' } },
  { key: 'lane.stage:person/review', kind: 'lane.stage', payload: { reason: 'person/review', stage: 'person' } },
  // The EM-owed waits PUSH; the ordinary `waiting/*` stage rows stay drop.
  { key: 'lane.stage:em_owed/em', kind: 'lane.stage', payload: { reason: 'em_owed/em', stage: 'waiting' } },
  { key: 'lane.stage:em_owed/external', kind: 'lane.stage', payload: { reason: 'em_owed/external', stage: 'waiting' } },
  { key: 'lane.stage:em_owed/worker', kind: 'lane.stage', payload: { reason: 'em_owed/worker', stage: 'waiting' } },
  { key: 'lane.message', kind: 'lane.message', payload: { slug: 'lane-one', text: 'run the gate' } },
  { key: 'grant.issued', kind: 'grant.issued', payload: { grant_id: 'g-1' } },
  { key: 'lane.unreachable', kind: 'lane.unreachable', payload: { ticket_id: 'tk1', reason: 'exited' } },
  // The 2-min stuck-screen notice — the same EM-waking class as lane.unreachable.
  { key: 'lane.resume_blocked', kind: 'lane.resume_blocked', payload: { ticket_id: 'tk1', slug: 'lane-one' } },
  { key: 'session.ask', kind: 'session.ask', payload: { ask_id: 'a-1' } },
  // The silence episode's ONE EM push.
  { key: 'watchdog.alert:lane_silent', kind: 'watchdog.alert', payload: { type: 'lane_silent', ticket_id: 'tk_1' } },
  { key: 'session.reply:answered', kind: 'session.reply', payload: { ask_id: 'a-1', state: 'answered' } },
  { key: 'session.reply:needs_owner', kind: 'session.reply', payload: { ask_id: 'a-1', state: 'needs_owner' } },
  { key: 'landing.settled', kind: 'landing.settled', payload: { job_id: '01mjob', state: 'landed' } },
  // The landed/failed lane reaches its EM as
  // a push — the EM owns the lane and must plan the next step.
  { key: 'lane.landing', kind: 'lane.landing', payload: { job_id: '01mjob', state: 'landed', source: 'landing_view' } },
  { key: 'program.relay', kind: 'program.relay', payload: { text: 'x', clientMessageId: 'c-1' } },
  { key: 'program.join', kind: 'program.join', payload: {} },
  { key: 'program.release', kind: 'program.release', payload: {} },
  { key: 'program.notice', kind: 'program.notice', payload: { machineInstanceId: 'm-1' } },
  { key: 'ask.settle', kind: 'ask.settle', payload: { ask_id: 'a-1', machine_instance_id: 'm-1' } },
  { key: 'watchdog.alert:lane_question_escalated', kind: 'watchdog.alert', payload: { type: 'lane_question_escalated' } },
  { key: 'attention:conflict', kind: 'attention', payload: { reason: 'conflict' } },
  { key: 'attention:outcome:failed', kind: 'attention', payload: { reason: 'outcome:failed' } },
  { key: 'attention:outcome:blocked', kind: 'attention', payload: { reason: 'outcome:blocked' } },
  { key: 'attention:outcome:reverted', kind: 'attention', payload: { reason: 'outcome:reverted' } },
  { key: 'attention:gate_failed', kind: 'attention', payload: { reason: 'gate_failed' } },
  { key: 'attention:landing:parked_conflict', kind: 'attention', payload: { reason: 'landing:parked_conflict' } },
  { key: 'attention:reply_refused', kind: 'attention', payload: { reason: 'reply_refused' } },
  { key: 'attention:lane_question_unanswered', kind: 'attention', payload: { reason: 'lane_question_unanswered' } },
  { key: 'totally.unknown.kind', kind: 'totally.unknown.kind', payload: {}, verdict: 'push' },
  // ride
  { key: 'lane.stage:reply/progress', kind: 'lane.stage', payload: { reason: 'reply/progress', stage: 'working' } },
  { key: 'lane.stage:reply/waiting', kind: 'lane.stage', payload: { reason: 'reply/waiting', stage: 'waiting' } },
  { key: 'watchdog.alert:stall', kind: 'watchdog.alert', payload: { type: 'stall' } },
  { key: 'watchdog.alert:wait_resolved_no_report', kind: 'watchdog.alert', payload: { type: 'wait_resolved_no_report' } },
  { key: 'watchdog.alert:idle_done', kind: 'watchdog.alert', payload: { type: 'idle_done' } },
  { key: 'watchdog.alert:unacted_lane_message', kind: 'watchdog.alert', payload: { type: 'unacted_lane_message' } },
  { key: 'watchdog.alert:budget_exceeded', kind: 'watchdog.alert', payload: { type: 'budget_exceeded' } },
  { key: 'ruling.changed', kind: 'ruling.changed', payload: { ruling_id: 'rul_1', version: 1 } },
  { key: 'session.reply:expired', kind: 'session.reply', payload: { ask_id: 'a-1', state: 'expired' } },
  { key: 'session.reply:unanswered', kind: 'session.reply', payload: { ask_id: 'a-1', state: 'unanswered' } },
  { key: 'attention:outcome:landed', kind: 'attention', payload: { reason: 'outcome:landed' } },
  { key: 'attention:outcome:canceled', kind: 'attention', payload: { reason: 'outcome:canceled' } },
  { key: 'attention:released', kind: 'attention', payload: { reason: 'released' } },
  { key: 'attention:outcome:superseded', kind: 'attention', payload: { reason: 'outcome:superseded' } },
  { key: 'attention:background_task_lost', kind: 'attention', payload: { reason: 'background_task_lost' } },
  // drop
  { key: 'lane.stage:working', kind: 'lane.stage', payload: { reason: 'working', stage: 'working' } },
  { key: 'lane.stage:waiting/landing_job', kind: 'lane.stage', payload: { reason: 'waiting/landing_job', stage: 'waiting' } },
  { key: 'lane.stage:ended', kind: 'lane.stage', payload: { reason: 'ended', stage: 'ended' } },
  { key: 'watchdog.alert:host_overloaded', kind: 'watchdog.alert', payload: { type: 'host_overloaded' } },
  { key: 'watchdog.alert:main_diverged', kind: 'watchdog.alert', payload: { type: 'main_diverged' } },
  { key: 'program.watch', kind: 'program.watch', payload: { program_id: 'prg_1' } },
  { key: 'program.unwatch', kind: 'program.unwatch', payload: { program_id: 'prg_1' } },
  { key: 'attention:landing:code_red', kind: 'attention', payload: { reason: 'landing:code_red' } },
];

/** The expected verdict per key — the review table read as a lookup, so a flip is one edit here too. */
function expectedVerdictFor(key) {
  const row = FACTS.find((fact) => fact.key === key);
  if (row && row.verdict) return row.verdict;
  if (['lane.stage:working', 'lane.stage:waiting/landing_job', 'lane.stage:ended',
    'watchdog.alert:host_overloaded', 'watchdog.alert:main_diverged', 'program.watch', 'program.unwatch',
    'attention:landing:code_red'].includes(key)) return 'drop';
  if (['lane.stage:reply/progress', 'lane.stage:reply/waiting'].includes(key)
    || ['watchdog.alert:stall', 'watchdog.alert:wait_resolved_no_report', 'watchdog.alert:idle_done',
      'watchdog.alert:unacted_lane_message', 'watchdog.alert:budget_exceeded'].includes(key)
    || ['ruling.changed', 'session.reply:expired', 'session.reply:unanswered', 'attention:outcome:landed',
      'attention:outcome:canceled', 'attention:released', 'attention:outcome:superseded',
      'attention:background_task_lost'].includes(key)) return 'ride';
  return 'push';
}
// --- The registry, key by key ------------------------------------------------------------------

test('PRODUCERS is frozen and every row is a well-formed push / ride / drop entry', () => {
  assert.equal(Object.isFrozen(PRODUCERS), true, 'the review is not editable at runtime');
  const entries = Object.entries(PRODUCERS);
  assert.ok(entries.length >= 45, `every producer line has a row (${entries.length})`);
  for (const [key, entry] of entries) {
    assert.ok(VERDICTS.includes(entry.verdict), `${key}: verdict ${entry.verdict}`);
    assert.equal(key.includes('*') && !key.endsWith('*'), false, `${key}: a wildcard is a trailing prefix`);
    if (entry.verdict === 'push') {
      assert.equal(typeof entry.required_because === 'string' && entry.required_because.trim().length > 0, true,
        `${key}: a push row must say why it may wake a session`);
    }
    if (entry.verdict === 'ride') {
      assert.equal(typeof entry.why === 'string' && entry.why.trim().length > 0, true,
        `${key}: a ride row must say why it is needed but not urgent`);
    }
    if (entry.verdict === 'drop') {
      assert.equal(typeof entry.pull === 'string' && entry.pull.trim().length > 0, true,
        `${key}: a drop row must name where the fact stays readable`);
    }
  }
});

test('every EVENT_KINDS kind has an explicit row — a new kind cannot silently become a push', () => {
  for (const kind of EVENT_KINDS) {
    const covered = Object.keys(PRODUCERS).some((key) => key === kind || key.startsWith(`${kind}:`));
    assert.equal(covered, true, `${kind} has no row in lib/program/delivery-class.js`);
  }
});

test('every kind in EVENT_KINDS resolves, and an unrecognized kind / reason is push', () => {
  for (const kind of EVENT_KINDS) {
    const verdict = verdictFor(kind, {});
    assert.ok(VERDICTS.includes(verdict), `${kind} → ${verdict}`);
  }
  // A fact this registry has never seen keeps its old behaviour, never a silent demotion.
  assert.equal(verdictFor('a.kind.nobody.reviewed', { reason: 'whatever' }), 'push');
  assert.equal(verdictFor('lane.message', { reason: 'unreviewed-reason' }), 'push');
  assert.equal(verdictFor(undefined, null), 'push');
  // ...and a payload that is not an object at all cannot throw.
  assert.equal(verdictFor('attention', 'not-an-object'), 'push');
  assert.equal(verdictFor('lane.stage', 42), 'push');
});

test('verdicts, key by key, through the real key the producer stores', () => {
  for (const fact of FACTS) {
    assert.equal(keyFor(fact.kind, fact.payload), fact.key, `${fact.kind} + payload resolves to ${fact.key}`);
    assert.equal(verdictFor(fact.kind, fact.payload), expectedVerdictFor(fact.key), fact.key);
  }
});

test('most specific wins — a prefix key beats the bare kind, and person beats the stage drops', () => {
  // `lane.stage:` is the stage-word family: `person/…` pushes, `reply/…` rides, the stage spells drop.
  assert.equal(verdictFor('lane.stage', { reason: 'person/blocked' }), 'push');
  assert.equal(verdictFor('lane.stage', { reason: 'reply/progress' }), 'ride');
  assert.equal(verdictFor('lane.stage', { reason: 'waiting/owner' }), 'drop');
  assert.equal(verdictFor('lane.stage', { reason: 'working' }), 'drop');
  // ...and a lane.stage row whose reason is NOT a stage word is an ACT fact (an escalation, a batch
  // ejection) — nothing new is silently demoted, so it is push.
  assert.equal(verdictFor('lane.stage', { reason: 'economy_escalation' }), 'push');
  assert.equal(verdictFor('lane.stage', { reason: 'batch_ejected' }), 'push');
  assert.equal(verdictFor('lane.stage', {}), 'push');
  // A prefix key never leaks into another kind.
  assert.equal(verdictFor('lane.message', { reason: 'person/answer' }), 'push');
  assert.equal(verdictFor('lane.message', { reason: 'working' }), 'push');
  assert.equal(PRODUCERS['lane.stage:waiting/*'].verdict, 'drop');
  // Every EM-owed kind PUSHES, while the ordinary stage rows stay drop —
  // the registry enumeration this test exists for.
  for (const kind of ['em', 'external', 'worker']) {
    assert.equal(verdictFor('lane.stage', { reason: `em_owed/${kind}`, stage: 'waiting' }), 'push', `em_owed/${kind}`);
  }
  assert.equal(PRODUCERS['lane.stage:em_owed/*'].verdict, 'push');
  assert.equal(typeof PRODUCERS['lane.stage:em_owed/*'].required_because, 'string');
  assert.equal(PRODUCERS['lane.stage:waiting/*'].verdict, 'drop', 'waiting/* must NOT become a push');
});

// --- The silence escalation is a reviewed PUSH ------------------------------

test('watchdog.alert:lane_silent is a PUSH row with its own reason', () => {
  const row = PRODUCERS['watchdog.alert:lane_silent'];
  assert.ok(row, 'the silence escalation has a row of its own');
  assert.equal(row.verdict, 'push');
  // A push row names WHY it may wake a session — and the reason is the reviewed one: the cheap
  // self-heal (the nudge) already failed, so the EM is paged, once per episode.
  assert.match(row.required_because, /one EM wake per silence episode/);
  // The key resolves through the payload the producer really stores (`type`).
  assert.equal(keyFor('watchdog.alert', { type: 'lane_silent', ticket_id: 'tk_1' }), 'watchdog.alert:lane_silent');
  assert.equal(verdictFor('watchdog.alert', { type: 'lane_silent', ticket_id: 'tk_1' }), 'push');
});

// --- The progress ledger's own row -----------------------------------

test('program.ledger is a reviewed push/ride pair, and the five reasons are its own', () => {
  assert.equal(PRODUCERS['program.ledger:needs_em'].verdict, 'push');
  assert.match(PRODUCERS['program.ledger:needs_em'].required_because, /one per program per tick/);
  assert.equal(PRODUCERS['program.ledger:quiet'].verdict, 'ride');
  assert.equal(typeof PRODUCERS['program.ledger:quiet'].why, 'string');
  // NO BARE KEY: RIDE_CLAIM renders a bare ride key as `kind IN (…)`, which would lease the `needs_em`
  // PUSH rows to the ride carrier and lose the wake — the same trap the `lane.evidence` note names.
  assert.equal(Object.prototype.hasOwnProperty.call(PRODUCERS, 'program.ledger'), false);
  assert.equal(keyFor('program.ledger', { reason: 'needs_em' }), 'program.ledger:needs_em');
  assert.equal(keyFor('program.ledger', { reason: 'quiet' }), 'program.ledger:quiet');
  assert.equal(verdictFor('program.ledger', { reason: 'needs_em' }), 'push');
  assert.equal(verdictFor('program.ledger', { reason: 'quiet' }), 'ride');
  assert.equal(verdictFor('program.ledger', {}), 'push', 'an unrecognized reason is never silently demoted');
  // The ride predicate carries the ride rows only (the carver takes only ride rows): the
  // QUIET row and, since a later usage-efficiency change, the already-told NEEDS_EM_KNOWN row.
  const ledgerClaim = rideClaim().reasons.find((entry) => entry.kind === 'program.ledger');
  assert.deepEqual([...ledgerClaim.values].sort(), ['needs_em_known', 'quiet']);
  assert.deepEqual([...ledgerClaim.fields], ['reason']);
  // The five retired reasons keep their reviewed rows: the retirement is the PRODUCER's
  // (lib/program/watchdog.js#sendAlert stops sending them while the ledger is on — the row-level
  // assertion is in tests/program-watchdog.test.js), so this PURE table still answers for them
  // exactly as they were reviewed, and with CTM_PROGRAM_LEDGER=0 nothing is retired at all.
  for (const key of RETIRED_ALERT_KEYS) {
    assert.ok(PRODUCERS[key], `${key} keeps its row`);
    assert.equal(PRODUCERS[key].verdict, 'ride', `${key} is a ride fact in the registry`);
  }
});

// --- The held EM push's receipt --------

test('program.em_held_owner_asked is a RIDE row, the same class as lane.dialog_owner_asked', () => {
  const row = PRODUCERS['program.em_held_owner_asked'];
  assert.ok(row, 'the bounded hold’s dedupe receipt has a row of its own');
  // The durable receipt is a RECORD, like lane.dialog_owner_asked — the owner question CTM
  // opened is the notice, so the row itself must never wake anyone.
  assert.equal(row.verdict, 'ride');
  assert.equal(row.verdict, PRODUCERS['lane.dialog_owner_asked'].verdict);
  assert.equal(typeof row.why, 'string');
  assert.match(row.why, /the owner question itself is the notice/, 'a ride row says why it is not urgent');
  // It is a BARE key (no reason field): the row carries the held row’s id, not a verdict half.
  assert.equal(keyFor('program.em_held_owner_asked', { row_id: 7 }), 'program.em_held_owner_asked');
  assert.equal(verdictFor('program.em_held_owner_asked', { row_id: 7 }), 'ride');
  assert.equal(rideClaim().always.includes('program.em_held_owner_asked'), true, 'the carrier can lease it');
});

// --- the flag -----------------------------------------------------------------------------------------

test('CTM_WAKE_BUDGET is ON unless the flag helper\'s falsy token set says otherwise', () => {
  assert.equal(wakeBudgetEnabled({}), true, 'unset');
  assert.equal(wakeBudgetEnabled({ CTM_WAKE_BUDGET: '' }), true, 'empty');
  assert.equal(wakeBudgetEnabled({ CTM_WAKE_BUDGET: '1' }), true);
  // A follow-up: the read goes through lib/env-flags.js#boolFlag, the ONE canonical parser,
  // so OFF is that parser's falsy token set — '0' first, and the three other spellings beside it — and
  // the registration's `default: true` is what makes an unset flag ON.
  assert.equal(wakeBudgetEnabled({ CTM_WAKE_BUDGET: 'false' }), false);
  assert.equal(wakeBudgetEnabled({ CTM_WAKE_BUDGET: 'off' }), false);
  assert.equal(wakeBudgetEnabled({ CTM_WAKE_BUDGET: 'no' }), false);
  assert.equal(wakeBudgetEnabled({ CTM_WAKE_BUDGET: '0' }), false);
  // No injected env reads the process env (production's shape) — and never throws.
  assert.equal(typeof wakeBudgetEnabled(), 'boolean');
  // The flag is REGISTERED (the helper's own registry), so `listFlags` and the stabilization registry
  // agree about its kind and its default.
  const entry = require('../lib/env-flags').listFlags().find((flag) => flag.name === 'CTM_WAKE_BUDGET');
  assert.ok(entry, 'CTM_WAKE_BUDGET must be registered with lib/env-flags.js#registerFlag');
  assert.equal(entry.kind, 'bool');
  assert.equal(entry.default, true);
});

// --- A dropped fact costs not even a row -------------------------------------------------------

test('every drop key writes ZERO rows through the real router', async () => {
  const w = world();
  const router = makeRouter({ db: w.db, mutate: w.mutate, env: {} });
  const drops = FACTS.filter((fact) => expectedVerdictFor(fact.key) === 'drop');
  assert.equal(drops.length, 8, `lists eight drop producers (${drops.length})`);
  for (const fact of drops) {
    assert.equal(verdictFor(fact.kind, fact.payload), 'drop', fact.key);
    const id = await router.enqueue({ programId: w.programId, target: EM, kind: fact.kind, payload: fact.payload });
    assert.equal(id, null, `${fact.key} is dropped at the door`);
  }
  assert.equal(eventRows(w.db).length, 0, 'no row was written for any dropped fact');
});

test('the producers that reach the door write nothing for a dropped fact', async () => {
  const w = world();
  const router = makeRouter({ db: w.db, mutate: w.mutate, env: {} });

  // A stage the EM reads on the board, not in a prompt.
  assert.deepEqual(await router.onReport({
    programId: w.programId, ticketId: w.ticketId, before: { stage: 'working' }, after: { stage: 'ended' },
  }), []);
  assert.deepEqual(await router.onReport({
    programId: w.programId, ticketId: w.ticketId,
    before: { stage: 'person' }, after: { stage: 'waiting', waiting_on: { kind: 'owner' } },
  }), []);
  // The watchdog facts no agent can act on.
  assert.deepEqual(await router.onWatchdogAlert({ programId: w.programId, alert: { type: 'host_overloaded', load1: 9, cores: 8 } }), []);
  // OWNED by the example-program's red-self-fix lane.
  assert.equal(await router.raiseAttention({
    id: 'att_red', session: EM, source: 'landing', item: 'j1', reason: 'landing:code_red',
    detail: 'CODE RED', next_step: 'land status', raised_at: '2026-11-15T00:00:00.000Z',
  }), null);
  assert.equal(eventRows(w.db).length, 0, 'not one row for any of them');

  // ...and the act half of the same kind still writes (the verdict is per fact, not per kind).
  const kept = await router.onReport({
    programId: w.programId, ticketId: w.ticketId, before: { stage: 'working' }, after: { stage: 'person', action: 'answer' },
  });
  assert.equal(kept.length, 1);
  assert.equal(eventRows(w.db).length, 1);
});

// The producer that turns an EM-owed `waiting` report into ONE
// push row. Synthetic fixtures only; the lane's session is the harness's synthetic `LANE`.
test('a waiting report with an external wait enqueues ONE push lane.stage row', async () => {
  const w = world();
  const router = makeRouter({ db: w.db, mutate: w.mutate, env: {} });
  w.mutate('programReportAppend', {
    ticketId: w.ticketId, ctmSessionId: LANE, state: 'waiting', summary: 'synthetic external wait',
    waitingOnJson: { kind: 'external', url: 'https://example.invalid/x', check: 'example-box-1 resumed' }, at: '2026-11-05T00:00:00.000Z',
  });
  const ids = await router.onReport({
    programId: w.programId, ticketId: w.ticketId,
    before: { stage: 'working' }, after: { stage: 'waiting', waiting_on: { kind: 'external' } },
  });
  assert.equal(ids.length, 1);
  const rows = eventRows(w.db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'lane.stage');
  assert.equal(rows[0].state, 'pending');
  assert.equal(rows[0].next_retry_at_ms, rows[0].created_at_ms, 'a push row is due now, not a 24 h ride');
  const payload = JSON.parse(rows[0].payload_json);
  assert.equal(payload.reason, 'em_owed/external');
  assert.deepEqual(payload.em_owed, { kind: 'external', since: '2026-11-05T00:00:00.000Z' });
});

test('an identical second waiting report enqueues NOTHING (same wait, not a new transition)', async () => {
  const w = world();
  const router = makeRouter({ db: w.db, mutate: w.mutate, env: {} });
  w.mutate('programReportAppend', {
    ticketId: w.ticketId, ctmSessionId: LANE, state: 'waiting', summary: 'synthetic external wait',
    waitingOnJson: { kind: 'external', url: 'https://example.invalid/x', check: 'example-box-1 resumed' }, at: '2026-11-05T00:00:00.000Z',
  });
  const first = await router.onReport({ programId: w.programId, ticketId: w.ticketId, before: { stage: 'working' }, after: { stage: 'waiting', waiting_on: { kind: 'external' } } });
  assert.equal(first.length, 1);
  const second = await router.onReport({ programId: w.programId, ticketId: w.ticketId, before: { stage: 'waiting', waiting_on: { kind: 'external' } }, after: { stage: 'waiting', waiting_on: { kind: 'external' } } });
  assert.deepEqual(second, []);
  assert.equal(eventRows(w.db).length, 1, 'the re-report wrote no second row');
});

test('waiting on landing_job, or on a worker the lane OWNS, enqueues nothing (unchanged)', async () => {
  // landing_job: not EM-owed, and today's `waiting/*` drop
  const wj = world();
  const routerJ = makeRouter({ db: wj.db, mutate: wj.mutate, env: {} });
  wj.mutate('programReportAppend', {
    ticketId: wj.ticketId, ctmSessionId: LANE, state: 'waiting', summary: 'synthetic landing wait',
    waitingOnJson: { kind: 'landing_job', id: 'job-1' }, at: '2026-11-05T00:00:00.000Z',
  });
  assert.deepEqual(await routerJ.onReport({ programId: wj.programId, ticketId: wj.ticketId, before: { stage: 'working' }, after: { stage: 'waiting', waiting_on: { kind: 'landing_job' } } }), []);
  assert.equal(eventRows(wj.db).length, 0);
  // own worker: the lane is the recorded parent, so nobody else may act — not EM-owed
  const ww = world();
  const routerW = makeRouter({ db: ww.db, mutate: ww.mutate, env: {}, workerParentOf: () => LANE });
  ww.mutate('programReportAppend', {
    ticketId: ww.ticketId, ctmSessionId: LANE, state: 'waiting', summary: 'synthetic worker wait',
    waitingOnJson: { kind: 'worker', ctm_session_id: 'sess-worker-own' }, at: '2026-11-05T00:00:00.000Z',
  });
  assert.deepEqual(await routerW.onReport({ programId: ww.programId, ticketId: ww.ticketId, before: { stage: 'working' }, after: { stage: 'waiting', waiting_on: { kind: 'worker' } } }), []);
  assert.equal(eventRows(ww.db).length, 0);
});

test('CTM_PROGRAM_EM_OWED_WAIT=0 restores today\'s behaviour — the waiting row is dropped', async () => {
  const w = world();
  const router = makeRouter({ db: w.db, mutate: w.mutate, env: { CTM_PROGRAM_EM_OWED_WAIT: '0' } });
  w.mutate('programReportAppend', {
    ticketId: w.ticketId, ctmSessionId: LANE, state: 'waiting', summary: 'synthetic external wait',
    waitingOnJson: { kind: 'external', url: 'https://example.invalid/x', check: 'example-box-1 resumed' }, at: '2026-11-05T00:00:00.000Z',
  });
  assert.deepEqual(await router.onReport({ programId: w.programId, ticketId: w.ticketId, before: { stage: 'working' }, after: { stage: 'waiting', waiting_on: { kind: 'external' } } }), []);
  assert.equal(eventRows(w.db).length, 0);
});

test('the drop is per FACT, not per kind — the same kind still writes its reviewed reasons', async () => {
  const w = world();
  const router = makeRouter({ db: w.db, mutate: w.mutate, env: {} });
  // lane.stage is dropped for `working` and written for `person/answer` — one kind, two verdicts.
  assert.equal(await router.enqueue({
    programId: w.programId, target: EM, kind: 'lane.stage', payload: { reason: 'working', stage: 'working' },
  }), null);
  const kept = await router.enqueue({
    programId: w.programId, target: EM, kind: 'lane.stage', payload: { reason: 'person/answer', stage: 'person' },
  });
  assert.equal(typeof kept, 'number');
  const rows = eventRows(w.db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].next_retry_at_ms, T0, 'a push row is due now');
});

test('a ride row is written 24 h out, so the ordinary drain claim never takes it alone', async () => {
  const w = world();
  // With the LEDGER on — the source default — `watchdog.alert:stall`
  // is one of the five reasons the guard retires (its fact rides the ledger tick instead), so the RIDE CLOCK
  // this test is about is pinned with the ledger switch OFF, i.e. on the pre-ledger registry verdict. The
  // retirement itself is asserted in tests/program-progress-ledger.test.js.
  const router = makeRouter({ db: w.db, mutate: w.mutate, env: { CTM_PROGRAM_LEDGER: '0' } });
  const id = await router.enqueue({ programId: w.programId, target: EM, kind: 'watchdog.alert', payload: { type: 'stall' } });
  assert.equal(typeof id, 'number', 'a ride fact still reaches its receiver — it is written');
  const [row] = eventRows(w.db);
  assert.equal(row.state, 'pending');
  assert.equal(row.created_at_ms, T0);
  assert.equal(row.next_retry_at_ms - row.created_at_ms, 86_400_000, 'RIDE_HOLD_MS = 24 h');
});

// --- Flag off is today's behaviour, byte-for-byte ----------------------------------------------

test('CTM_WAKE_BUDGET=0 writes the drop kinds and gives a ride row the pre-fix retry clock', async () => {
  const w = world();
  const router = makeRouter({ db: w.db, mutate: w.mutate, env: { CTM_WAKE_BUDGET: '0' } });
  const facts = FACTS.filter((fact) => expectedVerdictFor(fact.key) === 'drop'
    || expectedVerdictFor(fact.key) === 'ride');
  for (const fact of facts) {
    const id = await router.enqueue({ programId: w.programId, target: EM, kind: fact.kind, payload: fact.payload });
    assert.equal(typeof id, 'number', `${fact.key} is written with the flag off`);
  }
  const rows = eventRows(w.db);
  assert.equal(rows.length, facts.length, 'no fact is dropped with the flag off');
  for (const row of rows) {
    assert.equal(row.next_retry_at_ms, row.created_at_ms, `${row.kind} is due now (today's clock)`);
    assert.equal(row.next_retry_at_ms, T0);
  }
});

test('the switch is read at CALL time, so one router serves both settings', async () => {
  const w = world();
  const env = { CTM_WAKE_BUDGET: '0' };
  const router = makeRouter({ db: w.db, mutate: w.mutate, env });
  const fact = { programId: w.programId, target: EM, kind: 'program.watch', payload: { program_id: 'prg_1' } };
  assert.equal(typeof (await router.enqueue(fact)), 'number', 'flag off → written');
  delete env.CTM_WAKE_BUDGET;
  assert.equal(await router.enqueue(fact), null, 'flag on → dropped, without a restart');
  assert.equal(eventRows(w.db).length, 1);
});

// ---------------------------------------------------------------------------------------------------
// A lane parked at a provider usage limit RIDES. Its ledger row carries `needs_em:false`
// (`lane_usage_limit`), so the producer's fact-key set never sees it and the tick writes
// `program.ledger:quiet` / `:needs_em_known` — a RIDE, exactly as before this WP. No new producer key
// is registered; this block pins that the row never becomes a push. The row's own SHAPE and its
// rendered line moved here from tests/program-progress-ledger.test.js when that file reached its
// 1500-line cap (lint/file-size.config.json) — same cases, same names.
const { ledgerFactKeys, ledgerPayload, dialogRowOf, ledgerRowFor } = require('../lib/program/progress-ledger');
const { eventLine } = require('../lib/program/events-render');
// The moved block below holds the ledger's own clock, MIN and ISO helper, kept local so this
// file stays free of the ledger suite's fixtures.
const LIMIT_T0 = Date.parse('2029-12-20T12:00:00.000Z');
const LIMIT_MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();

test('a lane_usage_limit row never becomes a push fact, so the tick rides', () => {
  const rows = [
    { ticket_id: 'tk_lim', reason: 'lane_usage_limit', needs_em: false, since: '2030-01-07T18:00:00.000Z' },
    { ticket_id: 'tk_need', reason: 'em_wait', needs_em: true, since: '2030-01-07T18:00:00.000Z' },
  ];
  assert.deepEqual(ledgerFactKeys(rows), ['tk_need|em_wait|2030-01-07T18:00:00.000Z'],
    'only the needs_em row is keyed; the limit row is invisible to the push set');
  const payload = ledgerPayload(rows);
  assert.equal(payload.needs_em_count, 1);
  assert.equal(payload.suppressed_count, 1);
  // The delivery key is the PAYLOAD's reason (the EM may share the limit, so no push): neither the
  // quiet nor the already-told form ever resolves to a push for this fact.
  assert.equal(verdictFor('program.ledger', { reason: 'quiet' }), 'ride');
  assert.equal(verdictFor('program.ledger', { reason: 'needs_em_known' }), 'ride');
  // And no producer key names the row reason — the ride is carried by the existing two keys alone.
  assert.equal(Object.keys(PRODUCERS).some((key) => key.includes('lane_usage_limit')), false);
});

// ── The usage-limit LEDGER reason, its row, its RIDE and its rendered line ───────────────
//
// A lane parked at a provider usage limit (`dialog_kind: 'usage_limit'`, put on the dialog fact by
// lib/program/lane-key.js#dialogFactFor straight off the liveness) is its OWN ledger reason —
// `lane_usage_limit`, ranked immediately ABOVE the generic `lane_blocked_dialog` — and its row carries
// the episode's display facts, never a screen excerpt. It RIDES (`needs_em:false`): the EM may share
// the limit, so no tick wakes it for this. Every other dialog kind keeps the same shape byte for byte.
const LIMIT_MS = Date.parse('2030-01-07T19:00:00.000Z'); // a Monday 11:00 AM local — the reset line's shape
const LIMIT_SINCE = iso(LIMIT_T0 - 60 * LIMIT_MIN);

function limitFact(overrides = {}) {
  return {
    dialog: {
      dialog_id: 'usage_limit:ep-1', dialog_kind: 'usage_limit', sinceMs: LIMIT_SINCE,
      usage_limit: { episodeKey: 'ep-1', providerId: 'claude-code', limitKind: 'weekly', resetsAtMs: LIMIT_MS },
      ...overrides,
    },
  };
}

describe('the lane_usage_limit row', () => {
  test('dialogRowOf returns the usage-limit shape — episode facts, and NO excerpt', () => {
    const row = dialogRowOf(limitFact(), LIMIT_T0);
    assert.deepEqual(row, {
      dialog_id: 'usage_limit:ep-1', dialog_kind: 'usage_limit', episode_key: 'ep-1',
      provider_id: 'claude-code', limit_kind: 'weekly', resets_at: new Date(LIMIT_MS).toISOString(),
      dialog_age_s: 3600, since: LIMIT_SINCE,
    });
    assert.equal(Object.prototype.hasOwnProperty.call(row, 'dialog_excerpt'), false, 'no raw excerpt rides a limit row');
  });

  test('a choice dialog still gets the same shape — dialog_row excerpt, kind choice', () => {
    const fact = { dialog: { dialog_id: 'dlg-1', excerpt: 'Do you trust the files?\nEnter · Esc', sinceMs: LIMIT_SINCE } };
    const row = dialogRowOf(fact, LIMIT_T0);
    assert.equal(row.dialog_kind, 'choice');
    assert.equal(row.dialog_excerpt, 'Do you trust the files?\nEnter · Esc');
    assert.equal(row.dialog_age_s, 3600);
    // The ledger row through the same fact is the generic dialog reason, not the limit one.
    const laneRow = ledgerRowFor({ ticketId: 'tk_dlg', slug: 'lane-dialog', stallCount: 0 }, [], fact, LIMIT_T0);
    assert.equal(laneRow.reason, 'lane_blocked_dialog');
    assert.equal(laneRow.needs_em, true);
    assert.equal(laneRow.dialog_excerpt, 'Do you trust the files?\nEnter · Esc');
  });

  test('ledgerRowFor carries reason lane_usage_limit with the episode fields and needs_em:false', () => {
    const row = ledgerRowFor({ ticketId: 'tk_lim', slug: 'lane-limit', stallCount: 0 }, [], limitFact(), LIMIT_T0);
    assert.equal(row.reason, 'lane_usage_limit');
    assert.equal(row.needs_em, false, 'a limit RIDES — the EM may share the limit, so no push');
    assert.equal(row.episode_key, 'ep-1');
    assert.equal(row.provider_id, 'claude-code');
    assert.equal(row.limit_kind, 'weekly');
    assert.equal(row.resets_at, new Date(LIMIT_MS).toISOString());
    assert.equal(Object.prototype.hasOwnProperty.call(row, 'dialog_excerpt'), false, 'no excerpt on the limit row');
    // It rides in the payload too: counted as suppressed, never as needing the EM.
    const payload = ledgerPayload([row]);
    assert.equal(payload.needs_em_count, 0);
    assert.equal(payload.suppressed_count, 1);
    assert.deepEqual(ledgerFactKeys([row]), [], 'a ride row never becomes a push fact key');
  });

  test('the rendered EM line names the provider, the limit kind and the Pacific reset', () => {
    const row = ledgerRowFor({ ticketId: 'tk_lim', slug: 'lane-limit', stallCount: 0 }, [], limitFact(), LIMIT_T0);
    const line = eventLine({ kind: 'program.ledger', payload: { lanes: [row], needs_em_count: 0, reason: 'quiet' } }, { nowMs: LIMIT_T0 });
    assert.equal(line, 'program ledger: no lane needs you (1 open lane(s) checked, none waiting on you) — 1 lane(s) paused on a usage limit: claude-code weekly limit · resets Mon Jan 7, 11:00 AM PT');
  });

  test('a limit row with no readable reset renders "reset time unknown"', () => {
    const row = ledgerRowFor({ ticketId: 'tk_lim2', slug: 'lane-limit-2', stallCount: 0 }, [], limitFact({ usage_limit: { episodeKey: 'ep-2', providerId: 'codex', limitKind: null, resetsAtMs: null } }), LIMIT_T0);
    assert.equal(row.resets_at, null);
    const line = eventLine({ kind: 'program.ledger', payload: { lanes: [row], needs_em_count: 0, reason: 'quiet' } }, { nowMs: LIMIT_T0 });
    assert.match(line, /1 lane\(s\) paused on a usage limit: codex usage limit · reset time unknown/);
  });
});

// --- The promotion notice ride row -----------------------------------------------

test('the promotion notice is a RIDE row — read on the EM\'s next program call, never a wake', () => {
  // Both kinds target the EM and are held 24 h out of the ordinary drain (lib/program/session-promotion.js
  // #PROMOTION_HOLD_MS): an information notice about a promotion that already happened, so neither may
  // wake the EM for a turn it does not have. They are BARE keys (no reason half) — the row carries no
  // verdict field, so RIDE_CLAIM leases it whole.
  for (const kind of ['program.promoted', 'program.auto_adopted']) {
    const row = PRODUCERS[kind];
    assert.ok(row, `${kind} has a reviewed row`);
    assert.equal(row.verdict, 'ride', `${kind} is a ride fact`);
    assert.equal(typeof row.why, 'string', `${kind} names WHY in its own words`);
    assert.match(row.why, /information notice/, `${kind}'s why says it is informational`);
    assert.equal(keyFor(kind, {}), kind, `${kind} resolves as a bare key`);
    assert.equal(verdictFor(kind, {}), 'ride', `${kind} resolves to ride`);
  }
  // Bare ride keys, never `kind:reason` halves — a bare key leases the WHOLE kind to the ride carrier
  // (`rideClaim().always`, not `.reasons`), exactly right here: nothing in either kind is a push half.
  assert.ok(rideClaim().always.includes('program.promoted'), 'the ride claim carries program.promoted whole');
  assert.ok(rideClaim().always.includes('program.auto_adopted'), 'the ride claim carries program.auto_adopted whole');
  assert.ok(rideKinds().includes('program.promoted'), 'the coarse rideKinds list names program.promoted');
  assert.ok(rideKinds().includes('program.auto_adopted'), 'the coarse rideKinds list names program.auto_adopted');
  assert.ok(!rideClaim().reasons.some((entry) => entry.kind === 'program.promoted'), 'never a reason half');
});
