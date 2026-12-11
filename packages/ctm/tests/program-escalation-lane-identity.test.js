'use strict';

// @test-inputs: ../lib/program/escalation.js ../lib/program/escalation-line.js ../lib/program/events-render.js ../lib/program/events.js ../lib/program/events/parts/03-create-event.js ../lib/program/staffing.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/program/program-ops.js ../lib/api/lead-policy-cell-moves.js ../lib/migrations/v89-lane-outcome-policy-columns.js ../lib/migrations/v90-lane-review-ledger.js ../lib/migrations/v91-probe-receipts.js ../lib/lane-review/finding-evidence.js ../lib/program/lane-outcome.js

// The EM must never be handed `lane : unknown`. This file pins:
//
//   - the live same-model refusal payload renders a real sentence (lane + model), never `unknown`.
//   - escalation.js writes `slug` + `ticket_id` on BOTH enqueue paths (router and store op).
//   - the same-model refusal is raised ONCE per (lane, trigger, episode) — not on every 60 s tick —
//     and again after a NEW report opens a new episode.
//   - a `lane.stage` row that names no lane and carries nothing to act on is not delivered (no block)
//     and is settled, never left pending to redeliver.
//
// Tier: unit — in-memory SQLite, injected spies; no port, no child process, no `process.env` write.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');
const { createHash } = require('node:crypto');

const { createProgramStore } = require('../lib/storage/program-store');
const { startProgram } = require('../lib/program/program-ops');
const { escalateAtBoundary, SAME_MODEL_REFUSAL } = require('../lib/program/escalation');
const { getLane } = require('../lib/program/store-read');
const { eventLine } = require('../lib/program/events-render');
const { createEventRouter } = require('../lib/program/events');
const { ensureLaneOutcomePolicyColumnsSchema } = require('../lib/migrations/v89-lane-outcome-policy-columns');
const cellMovesRoute = require('../lib/api/lead-policy-cell-moves');

const OPEN_DBS = [];
test.after(() => { for (const db of OPEN_DBS) db.close(); });

// Invented ids and model names only — no real vendor, route, host or user appears here.
const AT = '2026-11-20T00:00:00.000Z';
const EM = 'sess-em';
const TL = 'sess-tl';

const TL_STAFFING = Object.freeze({
  v: 1, em: {}, tl: { 'claude-code': { model: 'model-tl-default', effort: 'high' } },
  placement: { prefer_not: [] }, set_by: [],
});
const ON_TL_DEFAULT = Object.freeze({
  tier: 'default', model: 'model-tl-default', route: null, effort: 'high', reason: 'tl_staffing_default', source: 'rule',
});
const OFF_TL_DEFAULT = Object.freeze({
  tier: 'economy', model: 'model-alpha', route: 'route-other', effort: null, reason: 'economy_default', source: 'rule',
});

/** One program (EM = `sess-em`) over the real store, with ONE lane holding `modelChoice`. */
async function world({ modelChoice = OFF_TL_DEFAULT } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const deps = {
    db,
    mutate: store.mutate,
    staffingDeps: { getSetting: (key, def) => (key === 'staffing_defaults' ? TL_STAFFING : def), listModelOptions: async () => [] },
    now: () => new Date(AT),
  };
  const started = await startProgram({ callerSessionId: EM, slug: 'prog-lane-identity' }, deps);
  const lane = store.mutate('programLaneCreate', {
    programId: started.program_id, slug: 'lane-identity', title: 'lane-identity', laneClass: 'implementation',
    whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '/repo', ctmSessionId: TL,
    harness: 'claude-code', modelChoiceJson: JSON.stringify(modelChoice), createdAt: AT,
  });
  return { db, store, deps, programId: started.program_id, ticketId: lane.ticket_id };
}

/** The newest report row an escalation call carries, so the episode key is a real report id. */
const REPORT = (id, state = 'ok') => ({ id, state, at: AT });

/** Every refusal row this program holds for `trigger`. */
function refusalRows(db, trigger) {
  return db.prepare("SELECT * FROM program_events WHERE json_extract(payload_json,'$.reason')='escalation_target_same_model'"
    + " AND json_extract(payload_json,'$.trigger')=? ORDER BY id ASC").all(trigger);
}

// --- the renderer ---------------------------------------------------------------------------

test('the live refusal payload names its lane and model, never "lane : unknown"', () => {
  // A refusal payload shaped like the one the lane guard emits for a repeated same-model escalation.
  const payload = {
    reason: 'escalation_target_same_model', trigger: 'T3', lane: 'ds-preflight',
    model: 'global.example.model-alpha', evidence: { stall_count: 7 },
  };
  const line = eventLine({ kind: 'lane.stage', payload });

  assert.ok(!line.includes('lane : unknown'), `never the empty line — got ${JSON.stringify(line)}`);
  assert.match(line, /lane ds-preflight/, 'names the lane');
  assert.match(line, /global\.example\.model-alpha/, 'names the model the lane already runs');
  assert.match(line, /escalation T3 not applied/, 'names the trigger that was not applied');
  assert.match(line, /memda_program_lane_model/, 'names the ONE next step');
  assert.match(line, /stall_count 7/, 'carries a short evidence hint');
});

test('the economy escalation payload renders its own sentence', () => {
  const line = eventLine({
    kind: 'lane.stage',
    payload: { reason: 'economy_escalation', trigger: 'T1', lane: 'lane-identity', model: 'tl_default', evidence: { states: ['blocked', 'blocked'] } },
  });
  assert.equal(line, 'lane lane-identity: escalated off the economy tier (T1) to the TL default');
});

test('back-compat: a NEW payload (slug + ticket_id, no `lane`) still names the lane', () => {
  const line = eventLine({
    kind: 'lane.stage',
    payload: { reason: 'escalation_target_same_model', trigger: 'T3', slug: 'ds-preflight', ticket_id: 'tk-9', model: 'model-tl-default', evidence: { stall_count: 3 } },
  });
  assert.match(line, /lane ds-preflight/, 'slug wins');
});

test('a non-stage reason with no stage renders the reason word, never "unknown"', () => {
  const line = eventLine({ kind: 'lane.stage', payload: { reason: 'batch_ejected', slug: 'lane-identity', branch: 'b' } });
  assert.ok(!line.includes('unknown'), `got ${JSON.stringify(line)}`);
  assert.match(line, /lane lane-identity: batch_ejected/);
});

test('an ordinary stage row is byte-for-byte unchanged', () => {
  assert.equal(
    eventLine({ kind: 'lane.stage', payload: { slug: 'lane-one', stage: 'person' } }),
    'lane lane-one: person',
    'no other existing line moved',
  );
  assert.equal(
    eventLine({ kind: 'lane.stage', payload: { slug: 'lane-one', stage: 'blocked', block_code: 'resume_no_frame' } }),
    'lane lane-one: blocked: resume_no_frame — call memda_program_lane_resume({ticket_id})',
  );
});

// --- the producers carry identity ------------------------------------------------------------

test('the ROUTER path writes slug + ticket_id on both escalation payloads', async () => {
  const w = await world({ modelChoice: OFF_TL_DEFAULT });
  const lane = getLane(w.db, w.ticketId);
  const events = [];
  const deps = {
    ...w.deps,
    switchLeadModel: async () => ({ ok: true }),
    router: { enqueue: async (event) => { events.push(event); return { ok: true }; } },
  };

  // A real escalation (off the TL default) — economy_escalation.
  const real = await escalateAtBoundary({ lane, reports: [REPORT(1, 'blocked'), REPORT(2, 'blocked')], landingJobs: [], stallCount: 0 }, deps);
  assert.equal(real.escalated, true);
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.slug, 'lane-identity', 'slug carried');
  assert.equal(events[0].payload.ticket_id, w.ticketId, 'ticket_id carried');
  assert.equal(events[0].payload.lane, 'lane-identity', '`lane` kept for back-compat');

  // The same-model refusal — escalation_target_same_model.
  const onDefault = await world({ modelChoice: ON_TL_DEFAULT });
  const lane2 = getLane(onDefault.db, onDefault.ticketId);
  const refusalEvents = [];
  const refusal = await escalateAtBoundary(
    { lane: lane2, reports: [], landingJobs: [], stallCount: 3 },
    { ...onDefault.deps, router: { enqueue: async (event) => { refusalEvents.push(event); return { ok: true }; } } },
  );
  assert.equal(refusal.reason, SAME_MODEL_REFUSAL);
  assert.equal(refusalEvents.length, 1);
  assert.equal(refusalEvents[0].payload.slug, 'lane-identity');
  assert.equal(refusalEvents[0].payload.ticket_id, onDefault.ticketId);
});

test('the STORE op path writes slug + ticket_id too', async () => {
  const w = await world({ modelChoice: ON_TL_DEFAULT });
  const lane = getLane(w.db, w.ticketId);
  const result = await escalateAtBoundary(
    { lane, reports: [], landingJobs: [], stallCount: 3 },
    { ...w.deps }, // no router: enqueueStageEvent takes the programEventEnqueue store op
  );
  assert.equal(result.reason, SAME_MODEL_REFUSAL);
  const rows = refusalRows(w.db, 'T3');
  assert.equal(rows.length, 1, 'one row written through the store op');
  const payload = JSON.parse(rows[0].payload_json);
  assert.equal(payload.slug, 'lane-identity');
  assert.equal(payload.ticket_id, w.ticketId);
  assert.equal(payload.lane, 'lane-identity');
});

// --- the refusal is raised once per episode --------------------------------------------------

test('the same-model refusal is raised ONCE across ticks with the same newest report', async () => {
  const w = await world({ modelChoice: ON_TL_DEFAULT });
  const lane = getLane(w.db, w.ticketId);
  const reports = [REPORT(10)];

  for (const stallCount of [3, 4, 5]) {
    const result = await escalateAtBoundary({ lane, reports, landingJobs: [], stallCount }, { ...w.deps });
    assert.equal(result.reason, SAME_MODEL_REFUSAL, 'the return value is unchanged');
    assert.equal(result.escalated, false);
  }

  assert.equal(refusalRows(w.db, 'T3').length, 1, 'one row, not one per tick');

  // A NEW report opens a new episode: the refusal is raised again.
  const after = await escalateAtBoundary({ lane, reports: [REPORT(11)], landingJobs: [], stallCount: 6 }, { ...w.deps });
  assert.equal(after.reason, SAME_MODEL_REFUSAL);
  assert.equal(refusalRows(w.db, 'T3').length, 2, 'a new report is a new episode');

  // ...and once more with the newest report still 11 — no third row.
  await escalateAtBoundary({ lane, reports: [REPORT(11)], landingJobs: [], stallCount: 7 }, { ...w.deps });
  assert.equal(refusalRows(w.db, 'T3').length, 2, 'still one row per episode');
});

test('with no deps.db the refusal keeps today\'s behaviour (one row per call)', async () => {
  const w = await world({ modelChoice: ON_TL_DEFAULT });
  const lane = getLane(w.db, w.ticketId);
  const events = [];
  const router = { enqueue: async (event) => { events.push(event); return { ok: true }; } };
  // No db: the dedup read cannot run, so both calls raise (today's behaviour).
  await escalateAtBoundary({ lane, reports: [REPORT(10)], landingJobs: [], stallCount: 3 }, { router, staffingDeps: w.deps.staffingDeps, now: w.deps.now });
  await escalateAtBoundary({ lane, reports: [REPORT(10)], landingJobs: [], stallCount: 4 }, { router, staffingDeps: w.deps.staffingDeps, now: w.deps.now });
  assert.equal(events.length, 2, 'no db, no durable dedup — unchanged');
});

// --- never deliver an update that names nothing ----------------------------------------------

test('an identity-less, action-less lane.stage produces NO prompt and is settled, not redelivered', async () => {
  const w = await world();
  const calls = [];
  const router = createEventRouter({
    store: w.store.mutate, db: w.db, now: () => 1_700_000_000_000,
    sessionAlive: () => true, isIdle: () => true,
    env: { CTM_PROGRAM_RULINGS_QUIET_LANES: '0', CTM_WAKE_BUDGET: '0' },
    submit: async (args) => { calls.push(args); return { ok: true }; },
  });
  const { id } = w.store.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: EM, kind: 'lane.stage',
    payloadJson: JSON.stringify({}), nextRetryAtMs: 0, createdAtMs: 0,
  });

  const summary = await router.drainOnce({ owner: 'a' });
  const row = w.db.prepare('SELECT * FROM program_events WHERE id = ?').get(id);

  assert.equal(calls.length, 0, 'the EM is never blocked with an empty update');
  assert.equal(summary.delivered, 0, 'nothing was delivered');
  assert.equal(row.state, 'delivered', 'the empty row is settled terminal (consumed), not left pending');
  assert.equal(row.last_error, 'empty_lane_stage_dropped', 'the settle names why');

  // Idempotent: a second tick does not re-deliver or re-count it.
  const again = await router.drainOnce({ owner: 'b' });
  assert.equal(again.delivered, 0);
  assert.equal(calls.length, 0);
});

// ══ lead-policy cell moves ══════════════
// POST /api/programs/lead-policy/cell-moves — Memda's routing fold posts its whole fold of lead-policy
// CELL moves; CTM fans each one out as ONE info-only `lead_policy.cell_move` program event to the EM of
// every program whose ledger holds a row for that (pair_key, cell). Handlers are called IN PROCESS (no
// port, no server); the store is a real in-memory program store, and the EM notice rides the real
// `programEventEnqueue` op.

const RUNTIME_TOKEN = 'runtime-bearer-under-test';

/** A pair key built by hashing two NAMES — never a hex literal sitting beside a `*Key` name. */
function pairKeyOf(nameA, nameB) {
  return `p_${createHash('sha256').update(`${nameA}\u0000${nameB}`).digest('hex').slice(0, 12)}`;
}

/**
 * One db holding N programs, each with the lanes the caller names, plus one v89 `program_lane_outcomes`
 * ledger row per lane (the row the route keys its fan-out on). `em: null` leaves the program with no
 * live EM session (its `em_ctm_session_id` is ''), so the route must skip it.
 */
async function ledgerWorld(programs) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  ensureLaneOutcomePolicyColumnsSchema({ getDb: () => db });
  const deps = {
    db,
    mutate: store.mutate,
    staffingDeps: { getSetting: (key, def) => (key === 'staffing_defaults' ? TL_STAFFING : def), listModelOptions: async () => [] },
    now: () => new Date(AT),
  };
  const rows = [];
  for (const program of programs) {
    const started = await startProgram({ callerSessionId: String(program.em ?? 'sess-unused'), slug: program.slug }, deps);
    if (program.em === null) db.prepare('UPDATE programs SET em_ctm_session_id = \'\' WHERE id = ?').run(started.program_id);
    for (const lane of program.lanes) {
      const created = store.mutate('programLaneCreate', {
        programId: started.program_id, slug: lane.slug, title: lane.slug, laneClass: 'implementation',
        whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '/repo', ctmSessionId: lane.tl || null,
        harness: 'claude-code', modelChoiceJson: JSON.stringify(OFF_TL_DEFAULT), createdAt: AT,
      });
      db.prepare(`INSERT INTO program_lane_outcomes
          (ticket_id, machine_id, role, lane_class, label, ended_at, computed_at, work_type, nature, risk, cell, pair_key)
          VALUES (?, 'machine-a', 'tl', 'implementation', 'delivered', ?, ?, ?, ?, ?, ?, ?)`)
        .run(created.ticket_id, AT, AT, lane.workType, lane.nature, lane.risk, lane.cell, lane.pairKey);
      rows.push({ programId: started.program_id, em: program.em, ticketId: created.ticket_id });
    }
  }
  return { db, store, deps, rows };
}

/** Call the route handler in process. `token === null` sends NO Authorization header at all. */
function postCellMoves({ db, store, body, token = RUNTIME_TOKEN }) {
  cellMovesRoute.configure({
    getCoreDb: () => db,
    mutate: store.mutate,
    readJsonRequestBody: async (req) => req.body,
    sendJsonResponse: (res, status, payload) => { res.status = status; res.body = payload; return true; },
    token: RUNTIME_TOKEN,
    now: () => Date.parse(AT),
  });
  const req = { method: 'POST', headers: token === null ? {} : { authorization: `Bearer ${token}` }, body };
  const res = {};
  return cellMovesRoute.handleCellMoves(req, res).then(() => res);
}

/** Every `lead_policy.cell_move` row this db holds, by target session. */
function cellMoveRows(db) {
  return db.prepare("SELECT * FROM program_events WHERE kind = 'lead_policy.cell_move' ORDER BY target_ctm_session_id").all();
}

/** Every `lead_policy.measured_move` row this db holds, by target session. */
function measuredMoveRows(db) {
  return db.prepare("SELECT * FROM program_events WHERE kind = 'lead_policy.measured_move' ORDER BY target_ctm_session_id").all();
}

/** One synthetic measured move whose JOB is a cell the fixture ledger holds. */
function measuredMove(overrides = {}) {
  return {
    kind: 'measured',
    key: 'routing/measured/reviewer/bugfix/recipe/ordinary/tools=probe',
    role: 'reviewer',
    job: 'bugfix/recipe/ordinary',
    condition: 'tools=probe',
    from: 'insufficient',
    to: 'active',
    prefer: 'model-challenger',
    incumbent: { model: 'model-incumbent', route: 'route-a' },
    pNonInferior: 0.96,
    n_judgeable: 24,
    cost_ratio: 0.18,
    ...overrides,
  };
}

const MEASURED_LINE = 'Measured routing rule reviewer/bugfix/recipe/ordinary/tools=probe: insufficient -> active'
  + ' (prefer model-challenger, P(NI) 0.96, n 24, cost x0.18).';

const COUNTS = Object.freeze({ n: 17, bad: 0, upper95: 0.19, lower95: 0.02, breakeven: 0.2 });

test('one cell move reaching two programs enqueues TWO events with the exact payload', async () => {
  const pair = pairKeyOf('alpha', 'one');
  const lane = { pairKey: pair, cell: 'bugfix/recipe/ordinary', workType: 'bugfix', nature: 'recipe', risk: 'ordinary' };
  const w = await ledgerWorld([
    { slug: 'prog-a', em: 'sess-em-a', lanes: [{ slug: 'lane-a', ...lane }] },
    { slug: 'prog-b', em: 'sess-em-b', lanes: [{ slug: 'lane-b', ...lane }] },
    { slug: 'prog-c', em: null, lanes: [{ slug: 'lane-c', ...lane }] },
  ]);

  const res = await postCellMoves({ db: w.db, store: w.store, body: { moves: [
    { key: 'cell-key', pairKey: pair, cell: 'bugfix/recipe/ordinary', from: 'probation', to: 'calibrated', counts: COUNTS },
  ] } });

  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.enqueued, 2, 'two programs got an event');
  assert.deepEqual(res.body.programs, [w.rows[0].programId, w.rows[1].programId].sort(), 'the two live programs');
  assert.deepEqual(res.body.skipped, [w.rows[2].programId], 'the program with no live EM session is skipped, never an empty target');

  const events = cellMoveRows(w.db);
  assert.equal(events.length, 2, 'exactly two rows, no third');
  assert.deepEqual(events.map((row) => row.target_ctm_session_id), ['sess-em-a', 'sess-em-b']);
  for (const row of events) {
    assert.equal(row.state, 'pending');
    assert.deepEqual(JSON.parse(row.payload_json), {
      cell: 'bugfix/recipe/ordinary', pair_key: pair, n: 17, bad: 0, bound: 0.19, b: 0.2, from: 'probation', to: 'calibrated',
    });
  }
});

test('re-posting the same cell move inside the window enqueues NOTHING new', async () => {
  const pair = pairKeyOf('bravo', 'two');
  const w = await ledgerWorld([
    { slug: 'prog-a', em: 'sess-em-a', lanes: [{ slug: 'lane-a', pairKey: pair, cell: 'bugfix/recipe/ordinary', workType: 'bugfix', nature: 'recipe', risk: 'ordinary' }] },
  ]);
  const move = { key: 'cell-key', pairKey: pair, cell: 'bugfix/recipe/ordinary', from: 'probation', to: 'calibrated', counts: COUNTS };

  const first = await postCellMoves({ db: w.db, store: w.store, body: { moves: [move] } });
  assert.equal(first.body.enqueued, 1);

  const second = await postCellMoves({ db: w.db, store: w.store, body: { moves: [move] } });
  assert.equal(second.body.enqueued, 0, 'the replayed post enqueues nothing');
  assert.equal(cellMoveRows(w.db).length, 1, 'still ONE row');
});

test('a parent move (*/<nature>/<risk>) reaches every program with a row in that nature+risk', async () => {
  const pair = pairKeyOf('charlie', 'three');
  const w = await ledgerWorld([
    { slug: 'prog-a', em: 'sess-em-a', lanes: [{ slug: 'lane-a', pairKey: pair, cell: 'bugfix/recipe/ordinary', workType: 'bugfix', nature: 'recipe', risk: 'ordinary' }] },
    { slug: 'prog-b', em: 'sess-em-b', lanes: [{ slug: 'lane-b', pairKey: pair, cell: 'feature/recipe/ordinary', workType: 'feature', nature: 'recipe', risk: 'ordinary' }] },
    { slug: 'prog-c', em: 'sess-em-c', lanes: [{ slug: 'lane-c', pairKey: pair, cell: 'bugfix/judgement/ordinary', workType: 'bugfix', nature: 'judgement', risk: 'ordinary' }] },
  ]);

  const res = await postCellMoves({ db: w.db, store: w.store, body: { moves: [
    { key: 'parent-key', pairKey: pair, cell: '*/recipe/ordinary', from: 'probation', to: 'calibrated', counts: { n: 9, bad: 1, upper95: 0.3, lower95: 0.05, breakeven: 0.35 } },
  ] } });

  assert.equal(res.body.enqueued, 2, 'both recipe/ordinary programs, not the judgement one');
  assert.deepEqual(res.body.programs, [w.rows[0].programId, w.rows[1].programId].sort());
  assert.equal(cellMoveRows(w.db).length, 2, 'the judgement/ordinary program is untouched');
});

test('an invalid cell move is refused 400 naming the field, and nothing is enqueued', async () => {
  const pair = pairKeyOf('delta', 'four');
  const w = await ledgerWorld([
    { slug: 'prog-a', em: 'sess-em-a', lanes: [{ slug: 'lane-a', pairKey: pair, cell: 'bugfix/recipe/ordinary', workType: 'bugfix', nature: 'recipe', risk: 'ordinary' }] },
  ]);
  const good = { key: 'cell-key', pairKey: pair, cell: 'bugfix/recipe/ordinary', from: 'probation', to: 'calibrated', counts: COUNTS };
  const cases = [
    [{ ...good, pairKey: 'p_notapairkey' }, 'moves[0].pairKey'],
    [{ ...good, cell: 'bugfix/recipe' }, 'moves[0].cell'],
    [{ ...good, cell: 'bogus/recipe/ordinary' }, 'moves[0].cell'],
    [{ ...good, from: 'bogus' }, 'moves[0].from'],
    [{ ...good, to: 'bogus' }, 'moves[0].to'],
    [{ ...good, counts: { n: 1, bad: 0, upper95: 0.1, lower95: 0 } }, 'moves[0].counts.breakeven'],
  ];
  for (const [move, field] of cases) {
    const res = await postCellMoves({ db: w.db, store: w.store, body: { moves: [move] } });
    assert.equal(res.status, 400, `${field} is refused`);
    assert.equal(res.body.error, 'invalid_request');
    assert.equal(res.body.field, field, `the 400 names ${field}`);
  }

  const over = await postCellMoves({ db: w.db, store: w.store, body: { moves: Array.from({ length: 201 }, () => good) } });
  assert.equal(over.status, 400, '201 moves is over the cap');
  assert.equal(over.body.field, 'moves');

  assert.equal(cellMoveRows(w.db).length, 0, 'no refused post enqueued anything');
});

test('an unauthenticated or wrong-class caller is refused and nothing is enqueued', async () => {
  const pair = pairKeyOf('echo', 'five');
  const w = await ledgerWorld([
    { slug: 'prog-a', em: 'sess-em-a', lanes: [{ slug: 'lane-a', pairKey: pair, cell: 'bugfix/recipe/ordinary', workType: 'bugfix', nature: 'recipe', risk: 'ordinary' }] },
  ]);
  const body = { moves: [{ key: 'cell-key', pairKey: pair, cell: 'bugfix/recipe/ordinary', from: 'probation', to: 'calibrated', counts: COUNTS }] };

  const anon = await postCellMoves({ db: w.db, store: w.store, body, token: null });
  assert.equal(anon.status, 401);
  assert.equal(anon.body.error, 'caller_unauthenticated');

  const wrong = await postCellMoves({ db: w.db, store: w.store, body, token: 'not-the-runtime-bearer' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.error, 'caller_unauthenticated');

  assert.equal(cellMoveRows(w.db).length, 0, 'a refused caller enqueues nothing');

  const ok = await postCellMoves({ db: w.db, store: w.store, body });
  assert.equal(ok.status, 200, 'the runtime bearer is accepted');
  assert.equal(cellMoveRows(w.db).length, 1);
});

test('one measured move enqueues ONE EM message per program, with the rule, the states, P(NI), n and cost', async () => {
  const lane = { pairKey: pairKeyOf('meas', 'one'), cell: 'bugfix/recipe/ordinary', workType: 'bugfix', nature: 'recipe', risk: 'ordinary' };
  const w = await ledgerWorld([
    { slug: 'prog-a', em: 'sess-em-a', lanes: [{ slug: 'lane-a', ...lane }] },
    { slug: 'prog-b', em: 'sess-em-b', lanes: [{ slug: 'lane-b', ...lane }] },
    { slug: 'prog-c', em: null, lanes: [{ slug: 'lane-c', ...lane }] },
  ]);

  const res = await postCellMoves({ db: w.db, store: w.store, body: { moves: [measuredMove()] } });

  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.enqueued, 2, 'two programs got a measured notice');
  assert.deepEqual(res.body.programs, [w.rows[0].programId, w.rows[1].programId].sort());
  assert.deepEqual(res.body.skipped, [w.rows[2].programId], 'the program with no live EM is skipped, never an empty target');

  const events = measuredMoveRows(w.db);
  assert.equal(events.length, 2, 'exactly one row per live program');
  assert.equal(cellMoveRows(w.db).length, 0, 'no cell move was written');
  for (const row of events) {
    assert.equal(row.state, 'pending');
    const payload = JSON.parse(row.payload_json);
    assert.equal(payload.kind, 'measured');
    assert.equal(payload.text, MEASURED_LINE, 'the message names the rule, the states, P(NI), n and cost');
    assert.equal(payload.rules.length, 1);
    assert.equal(payload.rules[0].rule_key, 'routing/measured/reviewer/bugfix/recipe/ordinary/tools=probe');
    assert.equal(payload.rules[0].incumbent.model, 'model-incumbent');
    assert.equal(payload.rules[0].cost_ratio, 0.18);
  }
});

test('two measured moves reaching one program collapse into ONE message with two lines', async () => {
  const lane = { pairKey: pairKeyOf('meas', 'two'), cell: 'bugfix/recipe/ordinary', workType: 'bugfix', nature: 'recipe', risk: 'ordinary' };
  const w = await ledgerWorld([
    { slug: 'prog-a', em: 'sess-em-a', lanes: [{ slug: 'lane-a', ...lane }] },
  ]);

  const second = measuredMove({
    key: 'routing/measured/reviewer/bugfix/recipe/ordinary/tools=none',
    condition: 'tools=none',
    from: 'active',
    to: 'demoted',
    prefer: 'model-incumbent',
    pNonInferior: null,
    n_judgeable: 9,
    cost_ratio: null,
  });
  const res = await postCellMoves({ db: w.db, store: w.store, body: { moves: [measuredMove(), second] } });

  assert.equal(res.body.enqueued, 1, 'one program, one message, whatever the batch holds');
  const events = measuredMoveRows(w.db);
  assert.equal(events.length, 1);
  const payload = JSON.parse(events[0].payload_json);
  assert.equal(payload.rules.length, 2);
  assert.deepEqual(payload.text.split('\n'), [
    MEASURED_LINE,
    'Measured routing rule reviewer/bugfix/recipe/ordinary/tools=none: active -> demoted (prefer model-incumbent, P(NI) n/a, n 9, cost n/a).',
  ], 'one line per move; an unmeasured P/cost reads n/a, never a fabricated 0');
});

test('re-posting the same measured move inside the dedupe window enqueues NOTHING new', async () => {
  const lane = { pairKey: pairKeyOf('meas', 'three'), cell: 'bugfix/recipe/ordinary', workType: 'bugfix', nature: 'recipe', risk: 'ordinary' };
  const w = await ledgerWorld([
    { slug: 'prog-a', em: 'sess-em-a', lanes: [{ slug: 'lane-a', ...lane }] },
  ]);

  const first = await postCellMoves({ db: w.db, store: w.store, body: { moves: [measuredMove()] } });
  assert.equal(first.body.enqueued, 1);
  const second = await postCellMoves({ db: w.db, store: w.store, body: { moves: [measuredMove()] } });
  assert.equal(second.body.enqueued, 0, 'the replayed post enqueues nothing');
  assert.equal(measuredMoveRows(w.db).length, 1, 'still ONE row');
});

test('a body mixing a cell move and a measured move keeps the cell move byte-identical', async () => {
  const pair = pairKeyOf('mixed', 'four');
  const lane = { pairKey: pair, cell: 'bugfix/recipe/ordinary', workType: 'bugfix', nature: 'recipe', risk: 'ordinary' };
  const w = await ledgerWorld([
    { slug: 'prog-a', em: 'sess-em-a', lanes: [{ slug: 'lane-a', ...lane }] },
  ]);

  const cell = { key: 'cell-key', pairKey: pair, cell: 'bugfix/recipe/ordinary', from: 'probation', to: 'calibrated', counts: COUNTS };
  const res = await postCellMoves({ db: w.db, store: w.store, body: { moves: [cell, measuredMove()] } });

  assert.equal(res.body.enqueued, 2, 'one cell row and one measured row');
  const cells = cellMoveRows(w.db);
  assert.equal(cells.length, 1);
  assert.deepEqual(JSON.parse(cells[0].payload_json), {
    cell: 'bugfix/recipe/ordinary', pair_key: pair, n: 17, bad: 0, bound: 0.19, b: 0.2, from: 'probation', to: 'calibrated',
  }, 'the cell payload is unchanged by the measured move beside it');
  assert.equal(measuredMoveRows(w.db).length, 1);
});

test('an unknown move kind is refused 400 naming moves[0].kind, and nothing is enqueued', async () => {
  const lane = { pairKey: pairKeyOf('meas', 'five'), cell: 'bugfix/recipe/ordinary', workType: 'bugfix', nature: 'recipe', risk: 'ordinary' };
  const w = await ledgerWorld([
    { slug: 'prog-a', em: 'sess-em-a', lanes: [{ slug: 'lane-a', ...lane }] },
  ]);

  const res = await postCellMoves({ db: w.db, store: w.store, body: { moves: [{ ...measuredMove(), kind: 'bogus' }] } });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'invalid_request');
  assert.equal(res.body.field, 'moves[0].kind');
  assert.equal(measuredMoveRows(w.db).length, 0);

  const badState = await postCellMoves({ db: w.db, store: w.store, body: { moves: [measuredMove({ to: 'bogus' })] } });
  assert.equal(badState.status, 400);
  assert.equal(badState.body.field, 'moves[0].to');

  const same = await postCellMoves({ db: w.db, store: w.store, body: { moves: [measuredMove({ from: 'active', to: 'active' })] } });
  assert.equal(same.status, 400);
  assert.equal(same.body.field, 'moves[0].to');

  const badP = await postCellMoves({ db: w.db, store: w.store, body: { moves: [measuredMove({ pNonInferior: 1.5 })] } });
  assert.equal(badP.status, 400);
  assert.equal(badP.body.field, 'moves[0].pNonInferior');
});

test('a delivery mixing an empty row with a real one keeps only the real line', async () => {
  const w = await world();
  const calls = [];
  const router = createEventRouter({
    store: w.store.mutate, db: w.db, now: () => 1_700_000_000_000,
    sessionAlive: () => true, isIdle: () => true,
    env: { CTM_PROGRAM_RULINGS_QUIET_LANES: '0', CTM_WAKE_BUDGET: '0' },
    submit: async (args) => { calls.push(args); return { ok: true }; },
  });
  w.store.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: EM, kind: 'lane.stage',
    payloadJson: JSON.stringify({ slug: 'lane-identity', stage: 'person' }), nextRetryAtMs: 0, createdAtMs: 0,
  });
  w.store.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: EM, kind: 'lane.stage',
    payloadJson: JSON.stringify({}), nextRetryAtMs: 0, createdAtMs: 0,
  });

  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(calls.length, 1, 'one prompt: the real row');
  assert.match(calls[0].text, /lane lane-identity: person/, 'the real line survives');
  assert.ok(!calls[0].text.includes('unknown'), 'the empty row never renders');
  assert.equal(summary.delivered, 1);
});

/* ------------------------------------------------------------------ *
 * `program_lane_outcomes`'s cost columns
 * are filled from the usage ledger by the DEFAULT reader — wired into
 * lane end AND into the refresh that recosts an unsettled row. The
 * ledger here is a temp node:sqlite handle; the core handle is the
 * store's own in-memory DB (no port, no child process, unit tier).
 * ------------------------------------------------------------------ */

const { DatabaseSync } = require('node:sqlite');
const { recordLaneOutcome, refreshUnsettledLaneOutcomes, LANE_PROBE_COUNT_COLUMNS } = require('../lib/program/lane-outcome');

const COST_STRONG = 'cost-strong-model';
const COST_ECON = 'cost-economy-model';
const COST_MARKER = Object.freeze({ strongModel: COST_STRONG, economyModel: COST_ECON });

/** The two tree tables lib/lane-policy/lane-cost.js walks, on the store's own handle. */
function costTreeTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS worker_sessions (ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT);
    CREATE TABLE IF NOT EXISTS lane_final_reviews (id TEXT PRIMARY KEY, ticket_id TEXT, worker_ctm_session_id TEXT);`);
}

/** A temp usage ledger with the calls handed in. */
function usageLedger(calls) {
  const usage = new DatabaseSync(':memory:');
  usage.exec('CREATE TABLE usage_calls (call_key TEXT PRIMARY KEY, session_id TEXT, model TEXT, cost_micros INTEGER)');
  const insert = usage.prepare('INSERT INTO usage_calls VALUES (?,?,?,?)');
  calls.forEach((call, i) => insert.run(`c${i}`, call.session_id, call.model, call.cost_micros));
  return usage;
}

/** A ledger whose `usage_calls` has no `cost_micros`: a real read fault (`read_failed`). */
function brokenUsageLedger() {
  const usage = new DatabaseSync(':memory:');
  usage.exec('CREATE TABLE usage_calls (call_key TEXT PRIMARY KEY, session_id TEXT, model TEXT)');
  usage.prepare('INSERT INTO usage_calls VALUES (?,?,?)').run('x', TL, COST_ECON);
  return usage;
}

const outcomeRow = (db, ticketId) => db.prepare('SELECT * FROM program_lane_outcomes WHERE ticket_id = ?').get(ticketId);
/** The three cost columns plus `counts_json` — what a recost must leave byte-identical. */
const costColumns = (row) => JSON.stringify({
  total: row.cost_usd_total, strong: row.cost_usd_strong, economy: row.cost_usd_economy, counts: row.counts_json,
});

test('lane end still writes the row when the cost cannot be read — NULL columns, a named reason', async () => {
  const w = await world();
  costTreeTables(w.db);
  const readLanding = () => ({ landed: 1, failed: 0, canceled: 0 });
  // `no_usage_db`: the store's in-memory handle resolves no ledger path and no usageDb is injected.
  // `no_sessions`: a real, empty ledger. `read_failed`: a ledger whose usage_calls cannot be summed.
  const cases = [
    ['no_usage_db', {}],
    ['no_sessions', { usageDb: usageLedger([]) }],
    ['read_failed', { usageDb: brokenUsageLedger() }],
  ];
  for (const [reason, extra] of cases) {
    const written = await recordLaneOutcome(w.ticketId, { db: w.db, now: () => new Date(AT), readLanding, laneMarker: COST_MARKER, ...extra });
    assert.equal(written.ok, true, `the row is still written for ${reason}`);
    const row = outcomeRow(w.db, w.ticketId);
    assert.equal(row.cost_usd_total, null, `${reason} → NULL total, never zero`);
    assert.equal(row.cost_usd_strong, null);
    assert.equal(row.cost_usd_economy, null);
    assert.equal(JSON.parse(row.counts_json).cost.read, reason, `${reason} is named in counts_json.cost.read`);
  }
  for (const [, extra] of cases) if (extra.usageDb) extra.usageDb.close();
});

test('an unsettled row is costed at lane end, recosted after more reviewer usage, and idempotent', async () => {
  const w = await world();
  costTreeTables(w.db);
  w.db.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id) VALUES (?,?)').run('rv-cost', TL);
  w.db.prepare('INSERT INTO lane_final_reviews (id, ticket_id, worker_ctm_session_id) VALUES (?,?,?)').run('rev-cost', w.ticketId, 'rv-cost');
  const usage = usageLedger([
    { session_id: TL, model: COST_STRONG, cost_micros: 2_000_000 }, // the lead session
    { session_id: 'rv-cost', model: COST_ECON, cost_micros: 1_000_000 }, // the reviewer's generation
  ]);
  // A job of the lane's own is still queued, so the row is unsettled and must stay refreshable.
  const deps = { db: w.db, now: () => new Date(AT), laneMarker: COST_MARKER, usageDb: usage, readLanding: () => ({ landed: 0, failed: 0, canceled: 0, pending: 1 }) };

  assert.equal((await recordLaneOutcome(w.ticketId, deps)).ok, true);
  const atEnd = outcomeRow(w.db, w.ticketId);
  assert.equal(atEnd.settled, 0, 'a queued job holds the row unsettled');
  assert.equal(atEnd.cost_usd_total, 3);
  assert.equal(atEnd.cost_usd_strong, 2, 'the lead’s call is the strong half');
  assert.equal(atEnd.cost_usd_economy, 1, 'the reviewer’s call is the economy half');
  assert.deepEqual(JSON.parse(atEnd.counts_json).cost,
    { v: 1, lead: 2, workers: 0, review: 1, takeover: 0, other: 0, source: 'usage_ledger', read: 'ok' });
  // Aggregates only — no session id, model id or prompt text anywhere in counts_json.cost.
  const costText = JSON.stringify(JSON.parse(atEnd.counts_json).cost);
  for (const secret of [TL, 'rv-cost', COST_STRONG, COST_ECON, w.ticketId]) {
    assert.ok(!costText.includes(secret), `counts_json.cost must not carry ${secret}`);
  }

  // More reviewer usage lands before settlement (the final review runs before the landing settles).
  usage.prepare('INSERT INTO usage_calls VALUES (?,?,?,?)').run('c9', 'rv-cost', COST_ECON, 500_000);
  assert.equal((await refreshUnsettledLaneOutcomes(deps)).refreshed, 1);
  const grown = outcomeRow(w.db, w.ticketId);
  assert.equal(grown.cost_usd_total, 3.5, 'the refresh reads the larger ledger');
  assert.equal(grown.cost_usd_economy, 1.5);

  // A second refresh with no new usage is byte-identical (idempotent recost).
  await refreshUnsettledLaneOutcomes(deps);
  assert.equal(costColumns(outcomeRow(w.db, w.ticketId)), costColumns(grown), 'a recost of the same ledger is identical');
  usage.close();
});

// ── the route accepts the fold's ROI fields ─────────────────────────────────
// The move payload now carries the fold's cost math. The route validates it (each present number finite,
// each source/reason from its closed vocabulary) and passes it through to the event payload — so the EM's
// message can render it — while a malformed value is refused 400 naming the exact field.

test('a move carrying the ROI fields is accepted and the payload carries them', async () => {
  const pair = pairKeyOf('roi', 'accepted');
  const w = await ledgerWorld([
    { slug: 'prog-a', em: 'sess-em-a', lanes: [{ slug: 'lane-a', pairKey: pair, cell: 'bugfix/recipe/ordinary', workType: 'bugfix', nature: 'recipe', risk: 'ordinary' }] },
  ]);
  const move = {
    key: 'cell-key', pairKey: pair, cell: 'bugfix/recipe/ordinary', from: 'probation', to: 'demoted', counts: COUNTS,
    econ_mean: 3.0, strong_baseline: 2.54, baseline_source: 'estimate', savings_per_lane: -0.46, b: 0.3293, b_source: 'estimate', reasons: ['roi'],
  };
  const res = await postCellMoves({ db: w.db, store: w.store, body: { moves: [move] } });

  assert.equal(res.status, 200);
  assert.equal(res.body.enqueued, 1);
  const [row] = cellMoveRows(w.db);
  assert.deepEqual(JSON.parse(row.payload_json), {
    cell: 'bugfix/recipe/ordinary', pair_key: pair, n: 17, bad: 0, bound: 0.02, b: 0.3293,
    from: 'probation', to: 'demoted',
    econ_mean: 3.0, strong_baseline: 2.54, baseline_source: 'estimate', savings_per_lane: -0.46, b_source: 'estimate', reasons: ['roi'],
  });
});

test('a non-finite ROI number is refused 400, naming the field', async () => {
  const pair = pairKeyOf('roi', 'refused');
  const w = await ledgerWorld([
    { slug: 'prog-a', em: 'sess-em-a', lanes: [{ slug: 'lane-a', pairKey: pair, cell: 'bugfix/recipe/ordinary', workType: 'bugfix', nature: 'recipe', risk: 'ordinary' }] },
  ]);
  const good = { key: 'cell-key', pairKey: pair, cell: 'bugfix/recipe/ordinary', from: 'probation', to: 'calibrated', counts: COUNTS, reasons: [] };
  const cases = [
    [{ ...good, econ_mean: 'lots' }, 'moves[0].econ_mean'],
    [{ ...good, strong_baseline: Infinity }, 'moves[0].strong_baseline'],
    [{ ...good, savings_per_lane: NaN }, 'moves[0].savings_per_lane'],
    [{ ...good, b: 'nope' }, 'moves[0].b'],
    [{ ...good, baseline_source: 'guessed' }, 'moves[0].baseline_source'],
    [{ ...good, b_source: 'wishful' }, 'moves[0].b_source'],
    [{ ...good, reasons: ['because'] }, 'moves[0].reasons'],
  ];
  for (const [move, field] of cases) {
    // eslint-disable-next-line no-await-in-loop
    const res = await postCellMoves({ db: w.db, store: w.store, body: { moves: [move] } });
    assert.equal(res.status, 400, `${field} is refused`);
    assert.equal(res.body.error, 'invalid_request');
    assert.equal(res.body.field, field, `the 400 names ${field}`);
  }
  assert.equal(cellMoveRows(w.db).length, 0, 'nothing refused was enqueued');

  // A `null` ROI number means "not measured" and is accepted (it is simply not sent onward).
  const nulled = await postCellMoves({ db: w.db, store: w.store, body: { moves: [{ ...good, econ_mean: null, savings_per_lane: null }] } });
  assert.equal(nulled.status, 200);
  const payload = JSON.parse(cellMoveRows(w.db)[0].payload_json);
  assert.ok(!('econ_mean' in payload), 'a null ROI field is not invented on the wire');
});

/* ------------------------------------------------------------------ *
 * The NINE ledger/receipt count columns on `program_lane_outcomes`.
 *
 * MOVED here from tests/program-lane-outcome.test.js, which is at the
 * 1500-line file-size cap; this file already drives `recordLaneOutcome`
 * over the store's own in-memory handle (the cost section above), so it
 * is the same unit tier — no port, no child process, no `process.env`.
 *
 * The review tables come from v90's OWN ensures (never hand-written DDL),
 * so the columns the writer SELECTs are the ones the migration creates.
 * ------------------------------------------------------------------ */

const { ensureLaneReviewDoubtChecksSchema, ensureLaneOutcomeLedgerColumnsSchema } =
  require('../lib/migrations/v90-lane-review-ledger');
const { ensureLaneOutcomeSchema } = require('../lib/program/lane-outcome');

/** The nine columns, in the writer's order — the writer's own `LANE_LEDGER_COUNT_COLUMNS`. */
const LEDGER_COLUMNS = Object.freeze([
  'ledger_sources', 'ledger_invalid', 'doubts_total', 'doubts_open', 'doubts_real_gap',
  'reasoning_unlisted', 'note_test_conflicts', 'receipt_introduced', 'receipt_unmeasured',
]);

/** `ticketId`'s outcome row's nine ledger columns, as an array in the writer's order. */
const ledgerCounts = (db, ticketId) => LEDGER_COLUMNS.map((column) => outcomeRow(db, ticketId)[column]);

/** The nine columns as a `{column: value}` map — `deepEqual` then names the column that moved. */
function ledgerCountsMap(db, ticketId) {
  const row = outcomeRow(db, ticketId);
  return Object.fromEntries(LEDGER_COLUMNS.map((column) => [column, row[column]]));
}

/** The v90 review tables (v86's two + the doubt checks) and the ledger outcome columns, via their own ensures. */
function ledgerTables(db) {
  ensureLaneReviewDoubtChecksSchema({ getDb: () => db });
  ensureLaneOutcomeLedgerColumnsSchema({ getDb: () => db });
}

/** One settled v86 `lane_final_reviews` row, carrying the two review-time ledger facts. */
function ledgerReview(db, { id, ticketId, round = 1, verdict = 'approve', ledger = null, receipt = null }) {
  db.prepare(`INSERT INTO lane_final_reviews
      (id, ticket_id, round, head, merge_base, lead_model, reviewer_model, reviewer_route, state, verdict,
       requested_at, ledger_json, receipt_state)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, ticketId, round, 'head0', 'base0', 'model-lead', 'model-rev', 'route-rev', 'done', verdict, AT,
      ledger === null ? null : JSON.stringify(ledger), receipt);
}

/** One v86 `lane_review_findings` row; `source` marks the finding's origin (`'ctm_test_receipt'` marks a receipt row). */
function ledgerFinding(db, reviewId, findingId, source) {
  db.prepare(`INSERT INTO lane_review_findings (review_id, finding_id, status, severity, text, source)
      VALUES (?,?,?,?,?,?)`).run(reviewId, findingId, 'new', 'nit', 'a finding', source);
}

/** One v90 `lane_review_doubt_checks` row (the reviewer's `check` for one raised doubt). */
function ledgerDoubtCheck(db, reviewId, doubtId, checkResult) {
  db.prepare('INSERT INTO lane_review_doubt_checks (review_id, doubt_id, check_result, evidence) VALUES (?,?,?,?)')
    .run(reviewId, doubtId, checkResult, 'evidence');
}

/** The whole non-internal schema of `db`, so a second ensure can be compared byte-for-byte. */
const schemaOf = (db) => db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();

test('the v90 outcome-column ensure gives a bare handle the nine columns, and a second ensure is a no-op', () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const columns = () => db.pragma("table_info('program_lane_outcomes')").map((row) => row.name);

  assert.deepEqual(columns(), [], 'a bare handle has no outcome ledger at all');

  ensureLaneOutcomeLedgerColumnsSchema({ getDb: () => db });
  for (const column of LEDGER_COLUMNS) assert.ok(columns().includes(column), `the bare handle gains ${column}`);
  const key = db.pragma("table_info('program_lane_outcomes')").find((row) => row.pk === 1);
  assert.equal(key && key.name, 'ticket_id', 'the cell key is still the ticket_id primary key');

  const first = schemaOf(db);
  ensureLaneOutcomeLedgerColumnsSchema({ getDb: () => db });
  assert.deepEqual(schemaOf(db), first, 'the second ensure writes no DDL — byte-for-byte no-op');

  // The BOOT path: v89's ledger already exists when v90's entry runs, so it must gain the columns there too.
  const boot = new Database(':memory:');
  OPEN_DBS.push(boot);
  ensureLaneOutcomePolicyColumnsSchema({ getDb: () => boot });
  ensureLaneReviewDoubtChecksSchema({ getDb: () => boot });
  const bootColumns = boot.pragma("table_info('program_lane_outcomes')").map((row) => row.name);
  for (const column of LEDGER_COLUMNS) assert.ok(bootColumns.includes(column), `the boot path adds ${column}`);
  const bootFirst = schemaOf(boot);
  ensureLaneReviewDoubtChecksSchema({ getDb: () => boot });
  assert.deepEqual(schemaOf(boot), bootFirst, 'a second boot ensure is a no-op too');

  // The writer's own ensure (`lib/program/lane-outcome.js`) is idempotent and returns the same handle.
  const writer = new Database(':memory:');
  OPEN_DBS.push(writer);
  assert.equal(ensureLaneOutcomeSchema(writer), writer);
  const writerFirst = schemaOf(writer);
  ensureLaneOutcomeSchema(writer);
  assert.deepEqual(schemaOf(writer), writerFirst, 'the writer ensure is a no-op on the second call');
  const writerColumns = writer.pragma("table_info('program_lane_outcomes')").map((row) => row.name);
  for (const column of LEDGER_COLUMNS) assert.ok(writerColumns.includes(column), `the writer ensure adds ${column}`);
});

test('two ledgers (one invalid), one open doubt and one receipt finding fill all nine counts', async () => {
  const w = await world();
  ledgerTables(w.db);
  // round 1 collected TWO ledgers — the lead's (`L`, valid) and one worker's (`W1`, invalid).
  ledgerReview(w.db, {
    id: 'rev-ledgers', ticketId: w.ticketId, round: 1, receipt: 'unmeasured:no_test_lines',
    ledger: { v: 1, sources: [
      { label: 'L', ok: true, doubts_total: 2, doubts_open: 1, conflicts: 1 },
      { label: 'W1', ok: false, doubts_total: 0, doubts_open: 0, conflicts: 0 },
    ] },
  });
  ledgerDoubtCheck(w.db, 'rev-ledgers', 'd1', 'real_gap');
  ledgerDoubtCheck(w.db, 'rev-ledgers', 'd2', 'handled_ok');
  ledgerFinding(w.db, 'rev-ledgers', 'f1', 'ctm_test_receipt');
  ledgerFinding(w.db, 'rev-ledgers', 'f2', 'reviewer');

  const written = await recordLaneOutcome(w.ticketId, { db: w.db, now: () => new Date(AT), readLanding: () => ({ landed: 1, failed: 0, canceled: 0 }) });
  assert.equal(written.ok, true);
  assert.deepEqual(ledgerCountsMap(w.db, w.ticketId), {
    ledger_sources: 2, ledger_invalid: 1, doubts_total: 2, doubts_open: 1, doubts_real_gap: 1,
    reasoning_unlisted: null, note_test_conflicts: 1, receipt_introduced: 1, receipt_unmeasured: 1,
  }, 'every ledger column carries its own known value, and reasoning_unlisted is NULL (not measured yet)');
  assert.deepEqual(ledgerCounts(w.db, w.ticketId).slice(0, 5), [2, 1, 2, 1, 1], 'the five ledger counts, in the writer order');
});

test('a ledger seen in several rounds counts once per source, and only unmeasured receipts count', async () => {
  const w = await world();
  ledgerTables(w.db);
  // The SAME source label in two rounds/slots — a `final2` lane's blind reviewers collect the same ledgers.
  ledgerReview(w.db, {
    id: 'rev-r1', ticketId: w.ticketId, round: 1, receipt: 'unmeasured:no_receipt',
    ledger: { v: 1, sources: [{ label: 'L', ok: true, doubts_total: 1, doubts_open: 0, conflicts: 0 }] },
  });
  ledgerReview(w.db, {
    id: 'rev-r2', ticketId: w.ticketId, round: 2, receipt: 'measured',
    ledger: { v: 1, sources: [{ label: 'L', ok: true, doubts_total: 1, doubts_open: 0, conflicts: 0 }] },
  });

  await recordLaneOutcome(w.ticketId, { db: w.db, now: () => new Date(AT), readLanding: () => ({ landed: 1, failed: 0, canceled: 0 }) });
  assert.deepEqual(ledgerCountsMap(w.db, w.ticketId), {
    ledger_sources: 1, ledger_invalid: 0, doubts_total: 1, doubts_open: 0, doubts_real_gap: 0,
    reasoning_unlisted: null, note_test_conflicts: 0, receipt_introduced: 0, receipt_unmeasured: 1,
  }, 'the round-2 repeat is the same source (not 2), and the measured receipt is not counted as unmeasured');
});

test('a lane with no final review writes all nine NULL — never a fabricated 0', async () => {
  const w = await world();
  ledgerTables(w.db);

  const written = await recordLaneOutcome(w.ticketId, { db: w.db, now: () => new Date(AT), readLanding: () => ({ landed: 1, failed: 0, canceled: 0 }) });
  assert.equal(written.ok, true);
  assert.deepEqual(ledgerCounts(w.db, w.ticketId), [null, null, null, null, null, null, null, null, null], 'no final review ⇒ nine NULLs');
});

test('a review row that predates the change (no aggregate, no receipt state) also stays NULL', async () => {
  const w = await world();
  ledgerTables(w.db);
  ledgerReview(w.db, { id: 'rev-old', ticketId: w.ticketId, round: 1 }); // no ledger_json, no receipt_state

  await recordLaneOutcome(w.ticketId, { db: w.db, now: () => new Date(AT), readLanding: () => ({ landed: 1, failed: 0, canceled: 0 }) });
  assert.deepEqual(ledgerCounts(w.db, w.ticketId), [null, null, null, null, null, null, null, null, null], 'a pre-change row measures nothing ⇒ nine NULLs');
});

/* ------------------------------------------------------------------ *
 * The SIX probe/refusal counts one lane row carries. Two are lane facts computed
 * here — `probe_calls` (v91 `probe_receipts`, keyed by `lane_ticket_id`) and the
 * unchecked-decisive refusals (`invalid_reason='unchecked_decisive'`). Four are SUMS of review
 * rows: the counts the settle persists on `lane_final_reviews`
 * (probe_receipts_cited, decisive_unchecked, rc_unchecked_only, evidence_downgraded)
 * because their inputs — the effective evidence kind, CTM's door label and the
 * UNTRUNCATED text — exist only in memory at settle time.
 *
 * MEASUREMENT ONLY: they change no cell key, no lead pick, no review level and no ROI
 * arithmetic (pinned in tests/program-lane-model-rules.test.js). The review tables come
 * from v90's OWN ensures and `probe_receipts` from v91's, never hand-written DDL.
 * ------------------------------------------------------------------ */

const { ensureProbeReceiptsSchema } = require('../lib/migrations/v91-probe-receipts');
const { reviewEvidenceCounts } = require('../lib/lane-review/finding-evidence');

/** The six probe columns, in the writer's order — the writer's own `LANE_PROBE_COUNT_COLUMNS`. */
const PROBE_COLUMNS = Object.freeze([...LANE_PROBE_COUNT_COLUMNS]);

/** The four review-time columns the settle writes — the SUMS the outcome writer adds up. */
const PROBE_REVIEW_COLUMNS = Object.freeze(['probe_receipts_cited', 'decisive_unchecked', 'rc_unchecked_only', 'evidence_downgraded']);

/** `ticketId`'s outcome row's six probe columns, as an array in the writer's order. */
const probeCounts = (db, ticketId) => PROBE_COLUMNS.map((column) => outcomeRow(db, ticketId)[column]);

/** The six columns as a `{column: value}` map — `deepEqual` then names the column that moved. */
function probeCountsMap(db, ticketId) {
  const row = outcomeRow(db, ticketId);
  return Object.fromEntries(PROBE_COLUMNS.map((column) => [column, row[column]]));
}

/** v90's review table + the ledger and probe outcome columns, then v91's `probe_receipts`, via their own ensures. */
function probeTables(db) {
  ledgerTables(db);
  ensureProbeReceiptsSchema({ getDb: () => db });
}

/** One v91 `probe_receipts` row for `laneTicketId` (only `lane_ticket_id` matters to the count). */
function insertProbe(db, laneTicketId, id) {
  db.prepare(`INSERT INTO probe_receipts
      (id, lane_ticket_id, requester_session, requester_role, kind, rev_label, rev_sha, duration_ms,
       output_tail, output_sha256, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, laneTicketId, TL, 'worker', 'probe', 'head', 'sha0', 1, 'out', 'sha-out', 1);
}

/** One settled v86 `lane_final_reviews` row carrying the four review-time probe counts (or the refusal reason). */
function probeReview(db, { id, ticketId, round = 1, verdict = 'approve', invalidReason = null, counts = null }) {
  db.prepare(`INSERT INTO lane_final_reviews
      (id, ticket_id, round, head, merge_base, lead_model, reviewer_model, reviewer_route, state, verdict,
       requested_at, invalid_reason, probe_receipts_cited, decisive_unchecked, rc_unchecked_only, evidence_downgraded)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, ticketId, round, 'head0', 'base0', 'model-lead', 'model-rev', 'route-rev', 'done', verdict, AT,
      invalidReason,
      counts === null ? null : counts.probeReceiptsCited,
      counts === null ? null : counts.decisiveUnchecked,
      counts === null ? null : counts.rcUncheckedOnly,
      counts === null ? null : counts.evidenceDowngraded);
}

test('the v90 ensures give a bare handle the four review-time and six outcome columns, and a second ensure is a no-op', () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const reviewColumns = () => db.pragma("table_info('lane_final_reviews')").map((row) => row.name);
  const outcomeColumns = () => db.pragma("table_info('program_lane_outcomes')").map((row) => row.name);

  assert.deepEqual(reviewColumns(), [], 'a bare handle has no review ledger (and no outcome ledger) at all');

  // The REVIEW-ONLY path: v90's doubt-check ensure creates v86's tables, then adds the four review-time columns.
  ensureLaneReviewDoubtChecksSchema({ getDb: () => db });
  for (const column of PROBE_REVIEW_COLUMNS) assert.ok(reviewColumns().includes(column), `the review ledger gains ${column}`);
  const first = schemaOf(db);
  ensureLaneReviewDoubtChecksSchema({ getDb: () => db });
  assert.deepEqual(schemaOf(db), first, 'a second doubt-check ensure writes no DDL — byte-for-byte no-op');
  assert.deepEqual(outcomeColumns(), [], 'the review-only ensure never grows program_lane_outcomes');

  // The BOOT path: v89's ledger already exists when v90's entry runs, so it must gain the six there too.
  const boot = new Database(':memory:');
  OPEN_DBS.push(boot);
  ensureLaneOutcomePolicyColumnsSchema({ getDb: () => boot });
  ensureLaneReviewDoubtChecksSchema({ getDb: () => boot });
  const bootColumns = boot.pragma("table_info('program_lane_outcomes')").map((row) => row.name);
  for (const column of PROBE_COLUMNS) assert.ok(bootColumns.includes(column), `the boot path adds ${column}`);
  const bootFirst = schemaOf(boot);
  ensureLaneReviewDoubtChecksSchema({ getDb: () => boot });
  assert.deepEqual(schemaOf(boot), bootFirst, 'a second boot ensure is a no-op too');

  // The writer's own ensure (`lib/program/lane-outcome.js`) is idempotent and returns the same handle.
  const writer = new Database(':memory:');
  OPEN_DBS.push(writer);
  assert.equal(ensureLaneOutcomeSchema(writer), writer);
  ensureLaneOutcomeSchema(writer);
  const writerFirst = schemaOf(writer);
  ensureLaneOutcomeSchema(writer);
  assert.deepEqual(schemaOf(writer), writerFirst, 'the writer ensure is a no-op on the second call');
  const writerColumns = writer.pragma("table_info('program_lane_outcomes')").map((row) => row.name);
  for (const column of PROBE_COLUMNS) assert.ok(writerColumns.includes(column), `the writer ensure adds ${column}`);
});

test('three probe calls and two review rows fill the six counts — a citation past the 300-char cap still counts', async () => {
  const w = await world();
  probeTables(w.db);
  const PR_A = 'PR-aaaaaaaaaaaa';
  const PR_B = 'PR-bbbbbbbbbbbb';
  // The STORED text is capped at 300 chars; the FULL text carries a second citation past
  // that cap, which only `fullText` exposes. The count must be 2, not 1 — the reason the count is
  // computed at settle and persisted rather than re-derived from the stored row.
  const fullText = `${PR_A} ${'x'.repeat(320)} ${PR_B}`;
  const parsed = {
    verdict: 'request_changes',
    findings: [{
      severity: 'blocking', status: 'new', evidence_kind_effective: 'reasoning', evidence_downgraded: true,
      text: fullText.slice(0, 300), fullText,
    }],
    doubts: [],
  };
  assert.equal(fullText.slice(0, 300).includes(PR_B), false, 'the 300-char stored text does NOT hold the second citation');
  const counts = reviewEvidenceCounts(parsed, { labelled: 1 });
  assert.deepEqual(counts, { probeReceiptsCited: 2, decisiveUnchecked: 1, rcUncheckedOnly: 1, evidenceDowngraded: 1 },
    'the four review-time counts come from fullText + the decisive label, not the stored cap');

  probeReview(w.db, { id: 'rev-probes', ticketId: w.ticketId, round: 1, verdict: 'request_changes', counts });
  // A second settle the unchecked-decisive refusal turned away — it carries the reason, not counts.
  probeReview(w.db, { id: 'rev-probes-refused', ticketId: w.ticketId, round: 2, invalidReason: 'unchecked_decisive' });
  for (const id of ['pr1', 'pr2', 'pr3']) insertProbe(w.db, w.ticketId, id);
  insertProbe(w.db, 'other-lane', 'pr-other'); // another lane's probe must not count toward this one.

  const written = await recordLaneOutcome(w.ticketId, { db: w.db, now: () => new Date(AT), readLanding: () => ({ landed: 1, failed: 0, canceled: 0 }) });
  assert.equal(written.ok, true);
  assert.deepEqual(probeCountsMap(w.db, w.ticketId), {
    probe_calls: 3, probe_receipts_cited: 2, decisive_unchecked: 1,
    unchecked_decisive_refusals: 1, rc_unchecked_only: 1, evidence_downgraded: 1,
  }, 'every probe column carries its own known value');
  assert.deepEqual(probeCounts(w.db, w.ticketId), [3, 2, 1, 1, 1, 1], 'the six counts, in the writer order');
});

test('a lane whose review sums repeat across rounds adds them up', async () => {
  const w = await world();
  probeTables(w.db);
  const counts = { probeReceiptsCited: 2, decisiveUnchecked: 1, rcUncheckedOnly: 0, evidenceDowngraded: 3 };
  probeReview(w.db, { id: 'rev-r1', ticketId: w.ticketId, round: 1, counts });
  probeReview(w.db, { id: 'rev-r2', ticketId: w.ticketId, round: 2, counts });

  await recordLaneOutcome(w.ticketId, { db: w.db, now: () => new Date(AT), readLanding: () => ({ landed: 1, failed: 0, canceled: 0 }) });
  assert.deepEqual(probeCountsMap(w.db, w.ticketId), {
    probe_calls: 0, probe_receipts_cited: 4, decisive_unchecked: 2,
    unchecked_decisive_refusals: 0, rc_unchecked_only: 0, evidence_downgraded: 6,
  }, 'the four review counts are per-lane SUMS over the rounds; the two lane facts are unchanged');
});

test('a lane with no final review counts its probe calls but writes the review sums NULL — never a fabricated 0', async () => {
  const w = await world();
  probeTables(w.db);
  insertProbe(w.db, w.ticketId, 'pr-only');

  await recordLaneOutcome(w.ticketId, { db: w.db, now: () => new Date(AT), readLanding: () => ({ landed: 1, failed: 0, canceled: 0 }) });
  assert.deepEqual(probeCounts(w.db, w.ticketId), [1, null, null, null, null, null], 'probe_calls is a lane fact; the four sums need a review row');
});

test('a review row that predates the change (no persisted counts) also leaves the four sums NULL', async () => {
  const w = await world();
  probeTables(w.db);
  probeReview(w.db, { id: 'rev-old-probes', ticketId: w.ticketId, round: 1 });

  await recordLaneOutcome(w.ticketId, { db: w.db, now: () => new Date(AT), readLanding: () => ({ landed: 1, failed: 0, canceled: 0 }) });
  assert.deepEqual(probeCountsMap(w.db, w.ticketId), {
    probe_calls: 0, probe_receipts_cited: null, decisive_unchecked: null,
    unchecked_decisive_refusals: 0, rc_unchecked_only: null, evidence_downgraded: null,
  }, 'a pre-change row measures nothing ⇒ the four sums NULL; the refusal count is a real 0');
});
