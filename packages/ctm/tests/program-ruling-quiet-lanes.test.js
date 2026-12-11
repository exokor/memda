'use strict';

// @test-inputs: ../lib/program/events.js ../lib/program/rulings.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/program/events/

// An FYI ruling stops waking every lane; the quiet-lane flag governs how far the fan-out goes.
//
// "Owner rulings changed" pastes woke every TL lane, and the first call after such a wake often
// landed on an expired cache — while the ruling's own text says "no reply needed". A lane already
// receives a program-scope ruling without this event: the hook notice on its next tool call
// (lib/api/ingress.js:346-375) and the prefix on its next delivery (lib/program/events.js's ruling
// delta).
//
// With `CTM_PROGRAM_RULINGS_QUIET_LANES` ON (the source default) `onRulingChanged` targets the
// EM only; only the literal `'0'` restores today's EM + live-lane fan-out.
//
// Tier: unit. The router is driven through its real entry point (createEventRouter) over an
// in-memory SQLite handle with the real program store; the toggle is pinned through the router's
// injected `deps.env` (never the process env — see the ONE test at the end, whose mutation is
// scoped to its own body and restored in `finally`). No port, no process, no wall-clock decision.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createEventRouter } = require('../lib/program/events');
const { createProgramStore } = require('../lib/storage/program-store');

const EM = 'sess-em';
const FLAG = 'CTM_PROGRAM_RULINGS_QUIET_LANES';
const T0 = 1_700_000_000_000;

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// --- fixtures -------------------------------------------------------------------------------------

// One program with its EM and `lanes` LIVE lanes (each with a member row), all written through the
// real store so the producer reads the rows production writes.
function world({ lanes = 2, programOverrides = {} } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-quiet', title: 'Program Quiet', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-15T00:00:00.000Z', ...programOverrides,
  }).id;
  const laneSessionIds = [];
  for (let index = 0; index < lanes; index += 1) {
    const laneSessionId = `sess-tl-${index + 1}`;
    // A distinct, increasing created_at per lane: listLanes orders by created_at then ticket_id, and
    // ticket ids are random, so a shared timestamp would make the fan-out order non-deterministic.
    const ticketId = mutate('programLaneCreate', {
      programId, slug: `lane-${index + 1}`, title: `Lane ${index + 1}`, laneClass: 'implementation',
      whySession: 'multi_wp', scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo',
      ctmSessionId: laneSessionId, createdAt: `2026-11-15T00:00:0${index}.000Z`,
    }).ticket_id;
    mutate('programMemberUpsert', {
      ctmSessionId: laneSessionId, programId, role: 'tl', ticketId, joinedAt: '2026-11-15T00:00:00.000Z',
    });
    laneSessionIds.push(laneSessionId);
  }
  return { db, mutate, programId, laneSessionIds };
}

// `env` is passed straight through to the router: `{}` is the flag UNSET, `{ [FLAG]: '0' }` is the
// opt-out — no test here needs the process env except the one at the end of the file.
function routerFor(w, { env = {}, sessionAlive = () => true } = {}) {
  return createEventRouter({
    store: w.mutate, db: w.db, now: () => T0, sessionAlive, env,
  });
}

function rulingRows(db) {
  return db.prepare("SELECT * FROM program_events WHERE kind = 'ruling.changed' ORDER BY id ASC").all();
}

function targets(db) {
  return rulingRows(db).map((row) => row.target_ctm_session_id);
}

// --- Flag unset → the EM alone --------------------------------------------------------------

test('with the flag unset a ruling change enqueues EXACTLY ONE ruling.changed, to the EM', async () => {
  const w = world();
  assert.equal(w.laneSessionIds.length, 2, 'the fixture really has two live lanes');
  const router = routerFor(w); // env {} — the flag is unset

  const ids = await router.onRulingChanged({ programId: w.programId, rulingId: 'rul_1', version: 3 });

  const rows = rulingRows(w.db);
  assert.equal(rows.length, 1, 'one row, not one per member');
  assert.deepEqual(ids, [rows[0].id], 'the returned ids are the EM\'s row');
  assert.deepEqual(targets(w.db), [EM]);
  assert.equal(rows[0].program_id, w.programId);
  assert.deepEqual(JSON.parse(rows[0].payload_json), { ruling_id: 'rul_1', version: 3 },
    'the quiet path writes the same payload the pre-change producer wrote for the EM');
  for (const laneSessionId of w.laneSessionIds) {
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_events WHERE target_ctm_session_id = ?')
      .get(laneSessionId).n, 0, `${laneSessionId} is not woken by a ruling`);
  }
});

test('a global ruling (scope + text) travels the same EM-only path, payload widened as before', async () => {
  const w = world();
  const router = routerFor(w);

  await router.onRulingChanged({ programId: w.programId, rulingId: 'rul_g', version: 1, scope: 'global', text: 'no fleet-wide holds' });

  const rows = rulingRows(w.db);
  assert.deepEqual(targets(w.db), [EM]);
  assert.deepEqual(JSON.parse(rows[0].payload_json), {
    ruling_id: 'rul_g', version: 1, scope: 'global', text_verbatim: 'no fleet-wide holds',
  });
});

test("reads the flag literally: only the exact string '0' turns the lane fan-out back on", async () => {
  const w = world();
  // Every value but the exact string '0' is ON — this is a literal comparison, NOT the broader
  // boolFlag token set ('false'/'no'/'off' stay ON here).
  for (const value of ['1', 'true', 'false', 'off', 'yes', '']) {
    w.db.prepare("DELETE FROM program_events WHERE kind = 'ruling.changed'").run();
    await routerFor(w, { env: { [FLAG]: value } }).onRulingChanged({ programId: w.programId, rulingId: 'rul_1', version: 1 });
    assert.deepEqual(targets(w.db), [EM], `${FLAG}=${JSON.stringify(value)} is ON`);
  }
});

// --- Flag '0' → today's EM + live-lane fan-out ----------------------------------------------

test("with the flag '0' the EM and BOTH live lanes are enqueued, exactly as before", async () => {
  const w = world();
  const router = routerFor(w, { env: { [FLAG]: '0' } });

  const ids = await router.onRulingChanged({ programId: w.programId, rulingId: 'rul_1', version: 3 });

  assert.equal(ids.length, 3, 'the EM plus the two live lanes');
  assert.deepEqual(targets(w.db), [EM, 'sess-tl-1', 'sess-tl-2'], 'EM first, then the lanes in lane order');
  assert.ok(rulingRows(w.db).every((row) => row.kind === 'ruling.changed'));
  assert.deepEqual(JSON.parse(rulingRows(w.db)[0].payload_json), { ruling_id: 'rul_1', version: 3 });
});

test("on the opt-out path a DEAD lane is still skipped — the pre-change liveness rule is intact", async () => {
  const w = world();
  const router = routerFor(w, { env: { [FLAG]: '0' }, sessionAlive: (id) => id !== 'sess-tl-2' });

  const ids = await router.onRulingChanged({ programId: w.programId, rulingId: 'rul_1', version: 3 });

  assert.equal(ids.length, 2);
  assert.deepEqual(targets(w.db), [EM, 'sess-tl-1']);
});

test("on the opt-out path two captured rulings still fan out once per ruling per target", async () => {
  const w = world();
  const router = routerFor(w, { env: { [FLAG]: '0' } });

  await router.onRulingChanged({ programId: w.programId, rulingId: 'rul_1', version: 1 });
  await router.onRulingChanged({ programId: w.programId, rulingId: 'rul_2', version: 2 });

  assert.deepEqual(targets(w.db), [EM, 'sess-tl-1', 'sess-tl-2', EM, 'sess-tl-1', 'sess-tl-2']);
  assert.deepEqual(rulingRows(w.db).map((row) => JSON.parse(row.payload_json).version), [1, 1, 1, 2, 2, 2]);
});

test('a program with no EM at all writes nothing, flag on or off', async () => {
  const w = world({ lanes: 1, programOverrides: { emCtmSessionId: '' } });
  for (const env of [{}, { [FLAG]: '0' }]) {
    assert.deepEqual(await routerFor(w, { env }).onRulingChanged({ programId: w.programId, rulingId: 'rul_1', version: 1 }), []);
  }
  assert.deepEqual(rulingRows(w.db), []);
});

// --- the production door: the process env ----------------------------------------------------------

// The only test that touches process.env, never at module top level: production passes no `deps.env`,
// so this is the path the running server takes. What it found is restored in this test's own `after`.
test('production reads the switch from process.env at CALL time, and only the literal 0 is off', async (t) => {
  const w = world();
  const saved = process.env[FLAG];
  t.after(() => {
    if (saved === undefined) delete process.env[FLAG];
    else process.env[FLAG] = saved;
  });

  delete process.env[FLAG];
  const router = createEventRouter({ store: w.mutate, db: w.db, now: () => T0, sessionAlive: () => true });
  await router.onRulingChanged({ programId: w.programId, rulingId: 'rul_1', version: 1 });
  assert.deepEqual(targets(w.db), [EM], 'unset is ON — the source default');

  // The SAME router instance must notice a flip: the read happens per call, never at load.
  process.env[FLAG] = '0';
  await router.onRulingChanged({ programId: w.programId, rulingId: 'rul_2', version: 2 });
  assert.deepEqual(targets(w.db), [EM, EM, 'sess-tl-1', 'sess-tl-2'], 'now the EM plus both live lanes');
});
