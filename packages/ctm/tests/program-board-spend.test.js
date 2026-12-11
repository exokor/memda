'use strict';

// @test-inputs: ../lib/program/program-spend.js ../lib/program/board.js ../lib/program/watchdog.js ../lib/program/program-ops.js ../lib/program/events.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/api/programs.js ../lib/api/programs/parts/02-handle-post.js ../lib/read-pool-client.js ../lib/usage-ledger/read.js ../public/js/core/program-group-render.js ../lib/program/events/

// per-program $ on the board, plus
// ONE EM alert a day when an owner-set budget is crossed.
//
// The rule every assertion below exists to hold: "spend is VISIBLE; nothing is stopped
// automatically. No code path may stop, park, end or re-model a lane because of spend." So:
//
//   The board's `spend` block is the hand-computed 24 h sum of the program's member rows, read
//          off a REAL temp `usage.db` through the REAL read pool (no fake SQL, no fake ledger reader);
//   `daily_usd` crossed → exactly one EM `watchdog.alert`, once per UTC day, across ticks and
//          across a fresh watchdog instance; the flag turns it off; no non-EM target;
//   The budget step's ONLY effect is that enqueue — every lane-affecting dep is a spy, and the
//          store's op vocabulary is recorded;
//   `daily_usd` is validated at program_start and reaches the stored charter.
//
// Tier: unit. Temp dirs under os.tmpdir() (never in the tree), an in-memory/temp better-sqlite3, no
// port, no process-wide env write.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const spendModule = require('../lib/program/program-spend');
const { buildBoard } = require('../lib/program/board');
const watchdogModule = require('../lib/program/watchdog');
const programOps = require('../lib/program/program-ops');
const { createProgramStore } = require('../lib/storage/program-store');
const { createEventRouter } = require('../lib/program/events');
const { createReadPoolClient, requestOnActiveReadPool } = require('../lib/read-pool-client');
const programsApi = require('../lib/api/programs');
const render = require('../public/js/core/program-group-render');

const T0 = Date.parse('2026-11-15T12:00:00.000Z'); // a fixed "now" (2026-11-15T12:00Z)
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const EM = 'sess-em';

const OPEN_DBS = [];
const TEMP_DIRS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

// --- fixtures -------------------------------------------------------------------------------------

/** The `usage_calls` columns lib/usage-ledger/read.js selects (S.CALL_COLUMNS), verbatim. */
const CALLS_SCHEMA = `CREATE TABLE usage_calls (
  call_key TEXT, provider TEXT, session_id TEXT, agent_id TEXT, prompt_id TEXT, ts INTEGER, model TEXT,
  input INTEGER, output INTEGER, cache_read INTEGER, cache_write_5m INTEGER, cache_write_1h INTEGER,
  reasoning INTEGER, output_final INTEGER, basis TEXT, cost_micros INTEGER, price_version TEXT);
CREATE TABLE usage_ledger_meta (key TEXT PRIMARY KEY, value TEXT);`;

/**
 * A temp fixture DB is throwaway, so it never fsyncs: under heavy host IO a synchronous commit fsync
 * parked this file's main thread in uninterruptible sleep (`D`) past the runner's 30 s post-test-stall
 * grace (the exit-hang recurrences: a run that stalls past its budget must be closed). Writable
 * fixture connections only — the read pool opens these files read-only and is left alone.
 */
function noFsync(db) {
  db.pragma('journal_mode = MEMORY');
  db.pragma('synchronous = OFF');
  return db;
}

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'program-spend-'));
  TEMP_DIRS.push(dir);
  return dir;
}

/** The durable session half lib/usage-ledger/read.js#resolveScope reads (ctm id → provider session). */
function coreDb(dbPath) {
  const db = noFsync(new Database(dbPath));
  OPEN_DBS.push(db);
  db.exec(`CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, title TEXT DEFAULT '', updated_at TEXT);
           CREATE TABLE IF NOT EXISTS agent_sessions (agent_session_id TEXT PRIMARY KEY, provider TEXT,
             ctm_session_id TEXT, parent_agent_session_id TEXT);`);
  return db;
}

/** One CTM session plus its OWN provider session (role 'self' — the scope the spend read uses). */
function sessionRows(db, pairs) {
  const session = db.prepare('INSERT OR REPLACE INTO ctm_sessions (id, title, updated_at) VALUES (?, ?, ?)');
  const agent = db.prepare('INSERT OR REPLACE INTO agent_sessions (agent_session_id, provider, ctm_session_id, parent_agent_session_id) VALUES (?, ?, ?, ?)');
  for (const [ctmId, providerId] of pairs) {
    session.run(ctmId, ctmId, '2026-11-15T11:00:00.000Z');
    agent.run(providerId, 'claude', ctmId, '');
  }
}

/** A temp `<dir>/usage.db` holding exactly these call rows (defaults filled in per row). */
function writeLedger(usagePath, calls) {
  const led = noFsync(new Database(usagePath));
  led.exec(CALLS_SCHEMA);
  const insert = led.prepare(`INSERT INTO usage_calls
    (call_key, provider, session_id, agent_id, prompt_id, ts, model, input, output, cache_read,
     cache_write_5m, cache_write_1h, reasoning, output_final, basis, cost_micros, price_version)
    VALUES (@call_key, @provider, @session_id, @agent_id, @prompt_id, @ts, @model, @input, @output,
     @cache_read, @cache_write_5m, @cache_write_1h, @reasoning, @output_final, @basis, @cost_micros, @price_version)`);
  led.transaction(() => {
    let index = 0;
    for (const call of calls) {
      index += 1;
      insert.run({
        call_key: `call-${index}`, provider: 'claude', agent_id: '', prompt_id: `p-${index}`,
        model: 'claude-sonnet-4-5', output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0,
        reasoning: 0, output_final: 1, basis: 'observed', price_version: 'v1', ...call,
      });
    }
  })();
  led.close();
}

/** A temp data dir with a core db (program store + session mapping) and its `usage.db` sibling. */
function programWorld({ lanes = [], charter = {}, em = EM } = {}) {
  const dir = tempDir();
  const corePath = path.join(dir, 'ctm.db');
  const db = coreDb(corePath);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = 'prg_spend_test';
  store.mutate('programCreate', {
    id: programId, title: 'spend-test', emCtmSessionId: em, charter, createdAt: new Date(T0).toISOString(),
  });
  store.mutate('programMemberUpsert', {
    ctmSessionId: em, programId, role: 'em', ticketId: null, joinedAt: new Date(T0).toISOString(),
  });
  for (const lane of lanes) {
    store.mutate('programLaneCreate', {
      ticketId: lane.ticketId, programId, slug: lane.slug, title: lane.slug, laneClass: 'implementation',
      whySession: 'multi_wp', ctmSessionId: lane.ctmSessionId, createdAt: new Date(T0).toISOString(),
    });
    store.mutate('programMemberUpsert', {
      ctmSessionId: lane.ctmSessionId, programId, role: 'tl', ticketId: lane.ticketId, joinedAt: new Date(T0).toISOString(),
    });
  }
  sessionRows(
    db,
    [[em, `prov-${em}`], ...lanes.map((lane) => [lane.ctmSessionId, `prov-${lane.ctmSessionId}`])],
  );
  return { dir, corePath, usagePath: path.join(dir, 'usage.db'), db, store, programId };
}

/** The REAL read pool, and the REAL `requestOnActiveReadPool` bound to it — no fake op anywhere. */
async function withPool(fn) {
  // startTimeoutMs sits well under the runner's 30 s post-test-stall grace (the pool default is ALSO
  // 30 s, so a worker that never reached `ready` was killed by the runner at the instant the pool's own
  // backstop would have skipped it and carried on with the workers that came up).
  const pool = createReadPoolClient({ size: 3, requestTimeoutMs: 8000, closeTimeoutMs: 3000, startTimeoutMs: 10_000 });
  // close() MUST run even when start() rejects: a pool whose worker threads are never terminated
  // holds the process open, so the file never exits (the "(exit-hang)" this file was quarantined for).
  try {
    await pool.start();
    return await fn((op, payload, options) => requestOnActiveReadPool(op, payload, options));
  } finally {
    await pool.close();
  }
}

/** Suppress and count console.error for the duration of `fn` (restored in a finally). */
async function withConsoleError(fn) {
  const original = console.error;
  const lines = [];
  console.error = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    return { value: await fn(), lines };
  } finally {
    console.error = original;
  }
}

function alertRows(db, programId) {
  return db.prepare("SELECT * FROM program_events WHERE program_id = ? AND kind = 'watchdog.alert' ORDER BY id")
    .all(String(programId))
    .map((row) => ({ ...row, payload: JSON.parse(String(row.payload_json)) }));
}

// --- The board's spend block, off a real ledger through the real read pool -------------------

test('program_usd is the hand-computed 24 h sum of the member rows, and lanes sort by usd desc', async () => {
  const laneA = 'sess-a';
  const laneB = 'sess-b';
  const outsider = 'sess-outsider';
  const w = programWorld({
    lanes: [{ ticketId: 'lane_a', slug: 'lane-a', ctmSessionId: laneA }, { ticketId: 'lane_b', slug: 'lane-b', ctmSessionId: laneB }],
    charter: { goal_md: 'ship it' },
  });
  sessionRows(w.db, [[outsider, 'prov-outsider']]);
  writeLedger(w.usagePath, [
    // EM: $0.50, ctx 1000 + 2000 + 0 + 500 = 3500
    { session_id: `prov-${EM}`, ts: T0 - HOUR, cost_micros: 500_000, input: 1000, cache_read: 2000, cache_write_1h: 500 },
    // lane A: two calls — $0.30 (ctx 2000) + $0.10 (ctx 6000) = $0.40
    { session_id: `prov-${laneA}`, ts: T0 - 2 * HOUR, cost_micros: 300_000, input: 1000, cache_read: 1000 },
    { session_id: `prov-${laneA}`, ts: T0 - HOUR, cost_micros: 100_000, input: 2000, cache_read: 4000 },
    // lane B: one call — $0.20, ctx 8000
    { session_id: `prov-${laneB}`, ts: T0 - HOUR, cost_micros: 200_000, input: 8000, cache_read: 0 },
    // OLDER than the window (25 h ago): excluded, even though it is the biggest row
    { session_id: `prov-${laneA}`, ts: T0 - 25 * HOUR, cost_micros: 9_000_000, input: 99_999 },
    // A NON-MEMBER session: excluded, whatever it spent
    { session_id: 'prov-outsider', ts: T0 - HOUR, cost_micros: 7_000_000, input: 1000 },
  ]);

  const read = await withPool((runReadPoolOp) => spendModule.readProgramSpendForProgram(
    { dbModule: { getDbPath: () => w.corePath } }, w.db, w.programId, { runReadPoolOp, nowMs: T0 },
  ));

  // The read itself: hand-computed 0.50 + 0.40 + 0.20, and the newest row is inside the window.
  assert.equal(read.stale, false);
  assert.equal(read.total_usd, 1.1);
  assert.equal(read.calls, 4);
  assert.equal(read.by_session[laneA].calls, 2);
  assert.equal(read.by_session[laneA].newest_ts, T0 - HOUR);

  const board = buildBoard(w.db, w.programId, { spend: read, now: () => T0 });
  assert.deepEqual(board.spend, {
    window: '24h',
    as_of: new Date(T0).toISOString(),
    program_usd: 1.1,
    lanes: [
      { ticket_id: 'lane_a', slug: 'lane-a', usd_24h: 0.4, calls_24h: 2, mean_ctx_k: 4, peak_ctx_k: 6 },
      { ticket_id: 'lane_b', slug: 'lane-b', usd_24h: 0.2, calls_24h: 1, mean_ctx_k: 8, peak_ctx_k: 8 },
    ],
    daily_usd: null,
    stale: false,
  });
});

test('the charter daily_usd rides the block, and a lane that spent nothing reads 0', async () => {
  const quiet = 'sess-quiet';
  const w = programWorld({ lanes: [{ ticketId: 'lane_q', slug: 'lane-q', ctmSessionId: quiet }], charter: { daily_usd: 25 } });
  writeLedger(w.usagePath, [
    { session_id: `prov-${EM}`, ts: T0 - HOUR, cost_micros: 125_000, input: 500 },
  ]);
  const read = await withPool((runReadPoolOp) => spendModule.readProgramSpendForProgram(
    { dbModule: { getDbPath: () => w.corePath } }, w.db, w.programId, { runReadPoolOp, nowMs: T0 },
  ));
  const board = buildBoard(w.db, w.programId, { spend: read, now: () => T0 });
  assert.equal(board.spend.program_usd, 0.125);
  assert.equal(board.spend.daily_usd, 25);
  assert.deepEqual(board.spend.lanes, [
    { ticket_id: 'lane_q', slug: 'lane-q', usd_24h: 0, calls_24h: 0, mean_ctx_k: 0, peak_ctx_k: 0 },
  ]);
});

test('an ended lane is still counted, and a stale reading is marked stale', async () => {
  const lane = 'sess-ended';
  const w = programWorld({ lanes: [{ ticketId: 'lane_e', slug: 'lane-e', ctmSessionId: lane }] });
  w.store.mutate('programLaneUpdate', {
    ticketId: 'lane_e', endedJson: JSON.stringify({ at: '2026-11-15T11:00:00.000Z', by: 'em', outcome: 'completed' }),
    updatedAt: '2026-11-15T11:00:00.000Z',
  });
  writeLedger(w.usagePath, [
    { session_id: `prov-${lane}`, ts: T0 - HOUR, cost_micros: 900_000, input: 1000 },
    // The EM's newest row is 3 h old → older than STALE_READING_MS (2 h)
    { session_id: `prov-${EM}`, ts: T0 - 3 * HOUR, cost_micros: 100_000, input: 1000 },
  ]);
  const read = await withPool((runReadPoolOp) => spendModule.readProgramSpendForProgram(
    { dbModule: { getDbPath: () => w.corePath } }, w.db, w.programId, { runReadPoolOp, nowMs: T0 },
  ));
  assert.equal(read.total_usd, 1);
  const board = buildBoard(w.db, w.programId, { spend: read, now: () => T0 });
  assert.equal(board.spend.program_usd, 1, 'an ENDED lane still spent the money it spent');
  assert.equal(board.spend.lanes[0].ticket_id, 'lane_e');
  // No lane is live (the only lane ended) → the old reading is not "stale", it is the truth.
  assert.equal(board.spend.stale, false);
});

test('STALE when the newest ledger row is > 2 h old while a lane is live', async () => {
  const lane = 'sess-live';
  const w = programWorld({ lanes: [{ ticketId: 'lane_l', slug: 'lane-l', ctmSessionId: lane }] });
  writeLedger(w.usagePath, [{ session_id: `prov-${lane}`, ts: T0 - 3 * HOUR, cost_micros: 200_000, input: 1000 }]);
  const read = await withPool((runReadPoolOp) => spendModule.readProgramSpendForProgram(
    { dbModule: { getDbPath: () => w.corePath } }, w.db, w.programId, { runReadPoolOp, nowMs: T0 },
  ));
  const board = buildBoard(w.db, w.programId, { spend: read, now: () => T0 });
  assert.equal(board.spend.stale, true);
  assert.equal(board.spend.program_usd, 0.2, 'a stale reading is still a reading the EM can see');
});

// --- a failed read: stale, one console.error, the board still answers -------------------------------

test('a read failure is `stale: true` with program_usd null and exactly one console.error', async () => {
  const w = programWorld({ lanes: [{ ticketId: 'lane_x', slug: 'lane-x', ctmSessionId: 'sess-x' }] });
  const original = console.error;
  const lines = [];
  console.error = (...args) => { lines.push(args.map(String).join(' ')); };
  let read;
  try {
    // No pool is running in this process and no db path is configured: the read cannot happen.
    read = await spendModule.readProgramSpendForProgram({ dbModule: {} }, w.db, w.programId, { nowMs: T0 });
  } finally {
    console.error = original;
  }
  assert.equal(lines.length, 1, 'a REPORT disposition: exactly one line naming the cause');
  assert.match(lines[0], /program-spend/);
  assert.equal(read.stale, true);
  assert.equal(read.total_usd, null);

  const board = buildBoard(w.db, w.programId, { spend: read, now: () => T0 });
  assert.deepEqual(board.spend, {
    window: '24h', as_of: new Date(T0).toISOString(), program_usd: null, lanes: [], daily_usd: null, stale: true,
  });
  assert.equal(Array.isArray(board.lanes), true, 'the board still carries its lanes');
});

test('a read failure is reported by an injected reporter instead of console.error when one is wired', async () => {
  const w = programWorld({});
  const reported = [];
  const read = await spendModule.readProgramSpendForProgram({ dbModule: {} }, w.db, w.programId, {
    nowMs: T0, report: (message, error) => reported.push([message, error && error.message]),
  });
  assert.equal(reported.length, 1);
  assert.equal(read.total_usd, null);
});

test('the board route answers 200 with a stale spend block when no read pool is running', async () => {
  const w = programWorld({ lanes: [{ ticketId: 'lane_r', slug: 'lane-r', ctmSessionId: 'sess-r' }] });
  programsApi.configure({
    dbModule: {
      dbFor: () => w.db, getDomainDb: () => w.db,
      programStoreMutate: (op, args) => w.store.mutate(op, args),
      getSetting: (_key, def) => def, setSetting: () => {}, flushWal: () => {},
    },
  });
  const res = { status: 0, body: '', writeHead(status) { this.status = status; }, end(body) { this.body = String(body || ''); } };
  const { value } = await withConsoleError(() => programsApi._handlers().handleGetBoard({}, res, w.programId));
  assert.equal(value, undefined);
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.spend.stale, true);
  assert.equal(body.spend.program_usd, null);
});

// --- daily_usd validation and the stored charter --------------------------------------

test('0, -5 and \'abc\' are refused; 25 and absent are accepted', async () => {
  for (const bad of [0, -5, 'abc', NaN, {}, []]) {
    const w = programWorld({});
    await assert.rejects(
      () => programOps.startProgram({ callerSessionId: 'sess-new', daily_usd: bad }, {
        db: w.db, mutate: w.store.mutate, now: () => T0, staffingDeps: { getSetting: (_key, def) => def },
      }),
      (error) => error && error.code === 'invalid_request' && error.field === 'daily_usd',
      `daily_usd: ${JSON.stringify(bad)} must be refused the way max_lanes refuses bad values`,
    );
  }
  const accepted = programWorld({});
  const started = await programOps.startProgram({ callerSessionId: 'sess-new', daily_usd: 25, title: 'budgeted' }, {
    db: accepted.db, mutate: accepted.store.mutate, now: () => T0, staffingDeps: { getSetting: (_key, def) => def },
  });
  const program = require('../lib/program/store-read').getProgram(accepted.db, started.program_id);
  assert.equal(program.charter.daily_usd, 25, 'the value reaches the STORED charter');

  const absent = programWorld({});
  const plain = await programOps.startProgram({ callerSessionId: 'sess-new', title: 'plain' }, {
    db: absent.db, mutate: absent.store.mutate, now: () => T0, staffingDeps: { getSetting: (_key, def) => def },
  });
  const stored = require('../lib/program/store-read').getProgram(absent.db, plain.program_id);
  assert.equal('daily_usd' in stored.charter, false, 'absent means no alert, not a stored null');
  assert.equal(spendModule.dailyUsdOf(stored.charter), null);
});

test('the program-start ROUTE passes a daily_usd body field through to the charter', async () => {
  // lib/api/programs/parts/02-handle-post.js#handlePostProgramStart — the door the MCP tool calls.
  const w = programWorld({});
  programsApi.configure({
    dbModule: {
      dbFor: () => w.db, getDomainDb: () => w.db,
      programStoreMutate: (op, args) => w.store.mutate(op, args),
      getSetting: (_key, def) => def, setSetting: () => {}, flushWal: () => {},
    },
  });
  const res = { status: 0, body: '', writeHead(status) { this.status = status; }, end(body) { this.body = String(body || ''); } };
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = 'runtime-token';
  try {
    const body = JSON.stringify({ ctm_session_id: 'sess-start', daily_usd: 40, title: 'from the route' });
    const req = require('node:stream').Readable.from([Buffer.from(body)]);
    req.method = 'POST';
    req.headers = { 'content-type': 'application/json', authorization: 'Bearer runtime-token' };
    await programsApi._handlers().handlePostProgramStart(req, res);
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
  assert.equal(res.status, 200, res.body);
  const programId = JSON.parse(res.body).program_id;
  const program = require('../lib/program/store-read').getProgram(w.db, programId);
  assert.equal(program.charter.daily_usd, 40);
});

// --- The daily-budget watchdog step --------------------------------------------------

/** A program world in memory: program + one lane + the EM, with a real event router and store. */
function budgetWorld({ dailyUsd = 5, lanes = ['sess-lane-1'] } = {}) {
  const dir = tempDir();
  const corePath = path.join(dir, 'ctm.db');
  const db = coreDb(corePath);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const ops = [];
  const mutate = (op, args) => { ops.push(op); return store.mutate(op, args); };
  const programId = 'prg_budget_test';
  const charter = dailyUsd === null ? {} : { daily_usd: dailyUsd };
  mutate('programCreate', { id: programId, title: 'budget-test', emCtmSessionId: EM, charter, createdAt: new Date(T0).toISOString() });
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: new Date(T0).toISOString() });
  // Every member session gets its OWN provider session (role 'self'), the scope the spend read uses —
  // a lane with no mapping would read $0 and the budget test would prove nothing.
  sessionRows(db, [[EM, `prov-${EM}`], ...lanes.map((sessionId) => [sessionId, `prov-${sessionId}`])]);
  // The program's LABEL is its EM session's title — name it so the alert sentence is readable.
  db.prepare('UPDATE ctm_sessions SET title = ? WHERE id = ?').run('budget-test', EM);
  lanes.forEach((sessionId, index) => {
    const ticketId = `lane_${index + 1}`;
    mutate('programLaneCreate', {
      ticketId, programId, slug: `lane-${index + 1}`, title: `lane-${index + 1}`, laneClass: 'implementation',
      whySession: 'multi_wp', ctmSessionId: sessionId, createdAt: new Date(T0).toISOString(),
    });
    mutate('programMemberUpsert', { ctmSessionId: sessionId, programId, role: 'tl', ticketId, joinedAt: new Date(T0).toISOString() });
  });
  const router = createEventRouter({ store: mutate, db: () => db, now: () => T0 });
  return { dir, corePath, usagePath: path.join(dir, 'usage.db'), db, store, mutate, ops, router, programId, charter };
}

/** A budget step call over `w`, with spies for every lane-affecting dep the watchdog accepts. */
function spyDeps() {
  // Deliberately NOT the tick's other participants (closeDue / runBatchLoop / reconcile / the divergence
  // reader): those run on every tick whatever the spend is, so counting them would prove nothing about
  // the budget step. These are the deps through which spend could STOP or RE-SHAPE a lane.
  const calls = { closeLaneSession: 0, parkSession: 0, onStallEscalate: 0, reseatLane: 0, laneModel: 0, setStaffing: 0 };
  return {
    calls,
    deps: Object.fromEntries(Object.keys(calls).map((name) => [name, () => { calls[name] += 1; return null; }])),
  };
}

test('a crossed daily_usd sends exactly ONE EM watchdog.alert, once per UTC day', async () => {
  const w = budgetWorld({ dailyUsd: 5 });
  const readers = [];
  const readProgramSpend = async (args) => {
    readers.push(args);
    return { as_of: new Date(args.nowMs).toISOString(), total_usd: 6.25, calls: 3, newest_ts: args.nowMs - HOUR, stale: false, by_session: {} };
  };
  const spies = spyDeps();
  const clock = { at: T0 };
  const opsBefore = w.ops.length; // the fixture's own writes are already recorded
  const make = () => watchdogModule.createWatchdog({
    db: () => w.db, store: w.mutate, router: w.router, now: () => clock.at,
    lastActivityAt: () => clock.at, readProgramSpend, env: {}, ...spies.deps,
  });

  const first = await make().tickOnce();
  assert.equal(first.alerts, 1);
  let rows = alertRows(w.db, w.programId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].target_ctm_session_id, EM, 'the alert is addressed to the EM and to nobody else');
  assert.equal(rows[0].payload.type, 'budget_exceeded');
  assert.equal(rows[0].payload.daily_usd, 5);
  assert.equal(rows[0].payload.spent_usd, 6.25);
  assert.equal(rows[0].payload.budget_date, '2026-11-15');
  assert.equal(
    rows[0].payload.alert,
    'program budget-test has spent $6.25 today (UTC), over its daily_usd of $5.00 — nothing was stopped',
  );
  // The step read the program's member sessions — EM + the lane — over TODAY (UTC midnight → now).
  assert.deepEqual(readers[0].sessionIds.sort(), ['sess-em', 'sess-lane-1'].sort());
  assert.equal(readers[0].sinceMs, Date.parse('2026-11-15T00:00:00.000Z'));
  assert.equal(readers[0].nowMs, T0);

  // A second tick the same UTC day: none. A FRESH watchdog instance (new in-memory state, same store):
  // still none — the receipt is the row, so a restart cannot re-alert.
  assert.equal((await make().tickOnce()).alerts, 0);
  assert.equal((await make().tickOnce()).alerts, 0);
  assert.equal(alertRows(w.db, w.programId).length, 1);

  // The NEXT UTC day is a new day: exactly one more.
  clock.at = T0 + DAY;
  assert.equal((await make().tickOnce()).alerts, 1);
  rows = alertRows(w.db, w.programId);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].payload.budget_date, '2026-11-16');
  assert.notEqual(rows[1].payload.budget_attention_id, rows[0].payload.budget_attention_id);
  assert.equal(rows[1].target_ctm_session_id, EM);

  // Nothing that could stop, park, re-model or re-staff a lane was reachable at all.
  assert.deepEqual(Object.entries(spies.calls).filter(([, count]) => count > 0), []);
  // ...and the store's whole op vocabulary for these ticks is the alert enqueue (plus nothing).
  assert.deepEqual([...new Set(w.ops.slice(opsBefore))], ['programEventEnqueue']);
});

test('a spend below the budget, no daily_usd at all, and a failed read all alert nobody', async () => {
  const below = budgetWorld({ dailyUsd: 10 });
  const spent = { value: 6.25 };
  const reader = async (args) => ({ as_of: new Date(args.nowMs).toISOString(), total_usd: spent.value, calls: 1, newest_ts: args.nowMs, stale: false, by_session: {} });
  const wd = watchdogModule.createWatchdog({ db: () => below.db, store: below.mutate, router: below.router, now: () => T0, readProgramSpend: reader, env: {} });
  assert.equal((await wd.tickOnce()).alerts, 0, 'below the budget: silent');
  spent.value = 10; // exactly at the budget counts as crossed
  assert.equal((await wd.tickOnce()).alerts, 1, 'at the budget: one alert');
  spent.value = 11;
  assert.equal((await wd.tickOnce()).alerts, 0, 'still the same UTC day: no second alert');
  assert.equal(alertRows(below.db, below.programId).length, 1);

  // No owner-set budget → no alert, whatever was spent.
  const unbudgeted = budgetWorld({ dailyUsd: null });
  const loud = async (args) => ({ as_of: new Date(args.nowMs).toISOString(), total_usd: 500, calls: 1, newest_ts: args.nowMs, stale: false, by_session: {} });
  const wd2 = watchdogModule.createWatchdog({ db: () => unbudgeted.db, store: unbudgeted.mutate, router: unbudgeted.router, now: () => T0, readProgramSpend: loud, env: {} });
  assert.equal((await wd2.tickOnce()).alerts, 0);
  assert.equal(alertRows(unbudgeted.db, unbudgeted.programId).length, 0);

  // A failed read is not a crossed budget: no alert, and the step says why.
  const failing = budgetWorld({ dailyUsd: 1 });
  const step = await watchdogModule.budgetStepOnce({
    programIds: [failing.programId], handle: () => failing.db, sendAlert: async () => true,
    readProgramSpend: async () => ({ as_of: new Date(T0).toISOString(), total_usd: null, calls: 0, newest_ts: null, stale: true, by_session: {} }),
    at: T0, env: {},
  });
  assert.deepEqual(step, { alerts: 0, reason: 'read_failed' });
  assert.equal(alertRows(failing.db, failing.programId).length, 0);
});

test("CTM_PROGRAM_BUDGET_ALERT='0' disables the step; the spend read is never even made", async () => {
  const w = budgetWorld({ dailyUsd: 5 });
  let reads = 0;
  const readProgramSpend = async (args) => { reads += 1; return { as_of: new Date(args.nowMs).toISOString(), total_usd: 99, calls: 1, newest_ts: args.nowMs, stale: false, by_session: {} }; };
  const wd = watchdogModule.createWatchdog({
    db: () => w.db, store: w.mutate, router: w.router, now: () => T0, readProgramSpend,
    env: { CTM_PROGRAM_BUDGET_ALERT: '0' },
  });
  assert.equal((await wd.tickOnce()).alerts, 0);
  assert.equal(reads, 0);
  assert.equal(alertRows(w.db, w.programId).length, 0);
  assert.equal(watchdogModule.budgetAlertEnabled({ CTM_PROGRAM_BUDGET_ALERT: '0' }), false);
  assert.equal(watchdogModule.budgetAlertEnabled({}), true, 'default ON in source');
  assert.equal(watchdogModule.budgetAlertEnabled({ CTM_PROGRAM_BUDGET_ALERT: 'frog' }), true, "only the literal '0' turns it off");

  const step = await watchdogModule.budgetStepOnce({ programIds: [w.programId], handle: () => w.db, sendAlert: async () => true, readProgramSpend, at: T0, env: { CTM_PROGRAM_BUDGET_ALERT: '0' } });
  assert.deepEqual(step, { alerts: 0, reason: 'flag_off' });
});

test('the dedupe id is the attention.js form and the receipt survives a restart', async () => {
  const id = watchdogModule.budgetAttentionId('prg_budget_test', '2026-11-15');
  assert.match(id, /^att_[a-f0-9]{16}$/);
  assert.equal(id, watchdogModule.budgetAttentionId('prg_budget_test', '2026-11-15'), 'stable for one program and day');
  assert.notEqual(id, watchdogModule.budgetAttentionId('prg_budget_test', '2026-11-16'));
  assert.notEqual(id, watchdogModule.budgetAttentionId('prg_other', '2026-11-15'));
  assert.equal(watchdogModule.utcDateOf(Date.parse('2026-11-15T23:59:59.999Z')), '2026-11-15');
  assert.equal(watchdogModule.utcDateOf(Date.parse('2026-11-16T00:00:00.000Z')), '2026-11-16');

  const w = budgetWorld({ dailyUsd: 5 });
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: EM, kind: 'watchdog.alert',
    payloadJson: JSON.stringify({ type: 'budget_exceeded', budget_attention_id: id }), nextRetryAtMs: T0, createdAtMs: T0,
  });
  assert.deepEqual([...watchdogModule.budgetAlertedIds(w.db, w.programId)], [id]);
});

test('the PRODUCTION reader (lib/program/watchdog-wiring.js wiring) drives the one alert, end to end', async () => {
  const lane = 'sess-wired';
  const w = budgetWorld({ dailyUsd: 5, lanes: [lane] });
  writeLedger(w.usagePath, [
    { session_id: `prov-${EM}`, ts: T0 - HOUR, cost_micros: 4_000_000, input: 1000 },
    { session_id: `prov-${lane}`, ts: T0 - HOUR, cost_micros: 1_500_000, input: 1000 },
    // Yesterday's rows are outside today's window: the UTC-midnight `sinceMs` is what excludes them.
    { session_id: `prov-${lane}`, ts: T0 - DAY - HOUR, cost_micros: 90_000_000, input: 1000 },
  ]);
  const spy = spyDeps();
  const result = await withPool((runReadPoolOp) => watchdogModule.budgetStepOnce({
    programIds: [w.programId],
    handle: () => w.db,
    // The wiring lib/program/watchdog-wiring.js#startProgramWatchdog passes, verbatim.
    readProgramSpend: spendModule.createProgramSpendReader({
      runReadPoolOp,

      getDbPath: () => w.corePath,
    }),
    // The watchdog's own sink shape: sendAlert(programId, alert) → the router's producer.
    sendAlert: (programId, alert) => w.router.onWatchdogAlert({ programId, alert }),
    at: T0,
    env: {},
    ...spy.deps,
  }));
  assert.deepEqual(result, { alerts: 1, reason: null });
  const rows = alertRows(w.db, w.programId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].target_ctm_session_id, EM);
  assert.equal(rows[0].payload.spent_usd, 5.5, 'today (UTC): 4.00 + 1.50, never yesterday\'s 90.00');
  assert.match(rows[0].payload.alert, /^program budget-test has spent \$5\.50 today \(UTC\), over its daily_usd of \$5\.00 — nothing was stopped$/);
  assert.deepEqual(Object.entries(spy.calls).filter(([, count]) => count > 0), []);
});

test('the budget step\'s ONLY effect is the alert enqueue — no lane op is reachable', async () => {
  const w = budgetWorld({ dailyUsd: 5 });
  const sent = [];
  const spies = spyDeps();
  const lanesBefore = w.db.prepare('SELECT ticket_id, ctm_session_id, ended_json, stall_count FROM program_lanes ORDER BY ticket_id').all();
  const opsBefore = w.ops.length; // the fixture's own writes are already recorded; only the STEP's count

  const result = await watchdogModule.budgetStepOnce({
    programIds: [w.programId],
    handle: () => w.db,
    sendAlert: async (programId, alert) => { sent.push({ programId, alert }); return true; },
    readProgramSpend: async () => ({ as_of: new Date(T0).toISOString(), total_usd: 9, calls: 2, newest_ts: T0, stale: false, by_session: {} }),
    at: T0,
    env: {},
  });

  assert.equal(result.alerts, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].programId, w.programId);
  assert.equal(sent[0].alert.type, 'budget_exceeded');
  // The step's own reach is `sendAlert` and nothing else: no store write happened at all.
  assert.deepEqual(w.ops.slice(opsBefore), []);
  assert.deepEqual(Object.entries(spies.calls).filter(([, count]) => count > 0), []);
  // The lanes are byte-identical — not ended, not parked, not re-modelled, not re-staffed.
  assert.deepEqual(w.db.prepare('SELECT ticket_id, ctm_session_id, ended_json, stall_count FROM program_lanes ORDER BY ticket_id').all(), lanesBefore);
});

// --- the client-side spend text --------------------------------------------------------------------

test('the client renders `$X in 24h` (and the muted stale mark) from a board spend block, and nothing without one', () => {
  assert.equal(render.spendTextOf({ spend: { program_usd: 12.345, stale: false } }), '$12.35 in 24h');
  assert.equal(render.programSpendText({ spend: { program_usd: 0, stale: false } }), '$0.00 in 24h');
  assert.equal(render.laneSpendText({ spend: { usd_24h: 0.5 } }), '$0.50 in 24h');
  // A failed read carries `program_usd: null` — no number, and never a fabricated $0.00.
  assert.equal(render.spendTextOf({ spend: { program_usd: null, stale: true } }), '');
  assert.equal(render.spendTextOf({}), '');
  assert.equal(render.spendHtml({}), '');
  assert.equal(render.spendHtml({ spend: { program_usd: null, stale: false } }), '');

  const html = render.spendHtml({ spend: { program_usd: 3, stale: true } });
  assert.match(html, /class="program-spend"/);
  assert.match(html, /\$3\.00 in 24h/);
  assert.match(html, /class="program-spend-stale"/);

  // The two group renderers stay byte-identical when no payload carries a spend block.
  const rows = [{ id: 'sess-1', title: 'one', program: { id: 'prg_1', label: 'prog', role: 'em' } }];
  const opts = { itemHtml: (row) => `<div class="row">${row.title}</div>`, groupByProgram: () => ({ programs: [{ program: { id: 'prg_1', label: 'prog' }, em: rows[0], lanes: [] }], rest: [] }) };
  const htmlOut = render.recentProgramRowsHtml(rows, opts);
  assert.equal(htmlOut.includes('$'), false, 'no cost text appears until a spend value arrives');
});
