'use strict';
// @test-inputs: ../lib/api/agent-memory-injections.js ../lib/read-pool-extension-ops.js ../lib/read-pool-op-registry.js ../lib/main-db-census.js ../lib/agent-memory-bootstrap.js ../lib/migrations/v76-memory-injections.js ../lib/storage/memory-injections-store.js ../server/parts/11-authorize-ws.js

// The 503 contract:
// `GET /api/agent-memory/injections` answered `503 ledger_unavailable no_table task-manager.db` on a
// base file that holds thousands of `memory_injections` rows — so the fault was not "the table is
// missing", it was "the probe was refused and the refusal was reported as absence".
//
// THE ROOT CAUSE, reproduced below (proof 1) rather than asserted in prose. The main-thread DB handle
// is wrapped in lib/main-db-census.js's tripwire Proxy (`maybeInstrument`, armed by default:
// `_shouldArm()` is 'tripwire' unless CTM_MAIN_DB_TRIPWIRE=0); every HTTP request is served inside
// `runInRequestZone` (server/parts/11-authorize-ws.js#handleHttpRequest); and on a primary the
// request guard is in `throw` mode (`DEV_CTM_PORT ? 'observe' : 'throw'` — lib/main-db-census.js), so
// ANY synchronous main-DB op on the serving thread inside that zone throws
// `CTM_MAIN_DB_REQUEST_FORBIDDEN`. The reader's old `tableExists` probe ran exactly such an op, its
// blanket `catch` turned the refusal into `false`, and `resolveDbHandle()` reported `no_table`.
//
// THE FIX. The ledger read now goes through the DECLARED read-pool op `readMemoryInjections`
// (lib/read-pool-op-registry.js, body lib/read-pool-extension-ops.js#readMemoryInjectionsFromDb) —
// the lib/api/session-asks.js#productionOwnerEvidence / lib/mobile-auth-store.js#readPairingRequestsForRequestPath
// split, because lib/main-db-census.js's own comment above `runOutsideRequestZone` forbids that escape
// hatch for data the response depends on. The probe runs inside the op, so `no_table` / `read_failed`
// come back typed from the worker, and a pool fault is `read_failed`, never an empty page. A process
// with no pool started reads inline through the SAME body.
//
// Everything runs against an isolated temp clone of the schema: no live database is opened,
// no in-tree path is written, no port is bound, and every handle is closed in a `finally`.
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const api = require('../lib/api/agent-memory-injections');
const { runExtensionOp, readMemoryInjectionsFromDb } = require('../lib/read-pool-extension-ops');
const { READ_POOL_OPS } = require('../lib/read-pool-op-registry');
const { MEMORY_INJECTIONS_DDL } = require('../lib/migrations/v76-memory-injections');

// Required in `before()` and not at module load: main-db-census reads its mode from the environment
// ONCE, at load time, so the guard configuration below must be in place before the first require.
let census = null;
let withClonedDb = null;
let dbModule = null;
const savedEnv = {};

before(() => {
  savedEnv.requestMode = process.env.CTM_MAIN_DB_REQUEST_MODE;
  savedEnv.tripwire = process.env.CTM_MAIN_DB_TRIPWIRE;
  // The primary's own guard configuration (verified on the running CTM process, read-only): the
  // tripwire is ARMED and the request zone is in `throw` mode. Pinned here so this file always
  // exercises the shape the live fault happened in, whatever the ambient environment says.
  process.env.CTM_MAIN_DB_REQUEST_MODE = 'throw';
  delete process.env.CTM_MAIN_DB_TRIPWIRE;
  census = require('../lib/main-db-census');
  ({ withClonedDb } = require('../tests/helpers/temp-db'));
  dbModule = require('../db');
});

after(() => {
  api._resetForTest();
  if (savedEnv.requestMode === undefined) delete process.env.CTM_MAIN_DB_REQUEST_MODE;
  else process.env.CTM_MAIN_DB_REQUEST_MODE = savedEnv.requestMode;
  if (savedEnv.tripwire === undefined) delete process.env.CTM_MAIN_DB_TRIPWIRE;
  else process.env.CTM_MAIN_DB_TRIPWIRE = savedEnv.tripwire;
});

afterEach(() => { api._resetForTest(); });

const ZONE = Object.freeze({ method: 'GET', pathname: '/api/agent-memory/injections' });
const CLONE_DB_NAME = 'task-manager.db';

/** The minimal req/res pair the two handlers read. */
function makeRes() {
  return {
    statusCode: 0,
    headers: null,
    body: '',
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; this.headersSent = true; },
    end(chunk) { if (chunk) this.body += chunk; this.writableEnded = true; },
  };
}

/** Serve one list request the way the server does: INSIDE the main-DB request zone. */
async function callListInZone(query = '') {
  const res = makeRes();
  await census.runInRequestZone(ZONE, () => api.handleListInjections(
    { method: 'GET' }, res, new URL(`http://localhost/api/agent-memory/injections?${query}`),
  ));
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

/** Serve one list request OUTSIDE any request zone (a plain in-process call). */
async function callList(query = '') {
  const res = makeRes();
  await api.handleListInjections({ method: 'GET' }, res, new URL(`http://localhost/api/agent-memory/injections?${query}`));
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

/** Serve one turn request the same way, INSIDE the main-DB request zone. */
async function callTurnInZone(receiptId) {
  const res = makeRes();
  await census.runInRequestZone(ZONE, () => api.handleInjectionTurn(
    { method: 'GET' }, res, new URL(`http://localhost/api/agent-memory/injections/${receiptId}/turn`), { 1: receiptId },
  ));
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

/** One isolated directory per test; removed in the `finally`, whatever the body did. */
function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-injection-handle-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The read pool's own worker connection, stood in for IN PROCESS: the real dispatcher
 * (lib/read-pool-extension-ops.js#runExtensionOp) runs the real op body against a SEPARATE read-only
 * handle — `ctx.readonlyRoutedDb(payload.dbPath)` and `ctx.transferJson(value)` are the two things
 * workers/read-pool-worker/parts/04-run-op.js:1339 injects — and every op frame is recorded so the
 * test can pin WHAT left the request thread.
 */
function poolDouble(dbPath, frames) {
  const reader = new Database(dbPath, { readonly: true, fileMustExist: true });
  return {
    reader,
    offthreadRead: async ({ op, payload, timeoutMs, requestClass, strictTimeout }) => {
      frames.push({ op, payload, timeoutMs, requestClass, strictTimeout });
      return { value: runExtensionOp(op, payload, { readonlyRoutedDb: () => reader, transferJson: (value) => value }) };
    },
  };
}

/** A handle that cannot answer anything: the sqlite_master probe itself throws. */
function brokenHandle(name) {
  return { name, prepare() { throw new Error('SQLITE_IOERR: disk image is malformed'); } };
}

// ── Proof 1: the mechanism, executed ───────────────────────────────────────────────────
test('the guard REFUSES a main-DB probe on the serving thread inside the request zone', async () => {
  await withClonedDb(async () => {
    const handle = dbModule.dbFor('memory_injections');
    assert.equal(handle, dbModule.getDomainDb('firehose'), 'the reader and the writer resolve the SAME handle');
    let refused = null;
    census.runInRequestZone(ZONE, () => {
      try {
        handle.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_injections'").get();
      } catch (error) {
        refused = error;
      }
    });
    assert.ok(refused, 'the production guard must refuse this probe inside a request zone');
    assert.equal(refused.code, 'CTM_MAIN_DB_REQUEST_FORBIDDEN');
    // The very same statement is readable off the serving-thread zone: the handle is fine, the ZONE
    // was the fault — which is precisely what `no_table` used to hide.
    assert.ok(census.runOutsideRequestZone(() => handle.prepare('SELECT 1 FROM sqlite_master').get()));
  }, { dbModule });
});

// ── The production wiring, served from inside the request zone via the pool ──────────────
test('the production wiring answers 200 with the written rows FROM INSIDE the request zone', async () => {
  await withClonedDb(async (db, dir) => {
    const at = Date.now();
    const written = dbModule.recordMemoryInjection({
      receipt_id: 'rcpt-live-1', session_id: 'sess-live-1', prompt_id: 'p-live-1', client: 'claude',
      arm: 'inject', outcome: 'delivered', carrier_stage: 'delivered', job_kind: 'code',
      note_ids: ['note-a', 'note-b'], ranks: [1, 2], scores: [0.9, 0.4], notice_chars: 12,
      elapsed_ms: 4, holdout_u: null, at_ms: at,
    });
    assert.ok(written >= 1, 'the ledger writer must land at least one row');

    // Exactly what lib/agent-memory-bootstrap.js#configureForServer injects.
    const dbPath = path.join(dir, CLONE_DB_NAME);
    const frames = [];
    const pool = poolDouble(dbPath, frames);
    api.configure({ getDb: () => dbModule.dbFor('memory_injections'), getDbPath: () => dbPath, offthreadRead: pool.offthreadRead });

    const before = census.getRequestGuard().violations;
    let page;
    try {
      page = await callListInZone();
    } finally {
      pool.reader.close();
    }
    assert.equal(page.status, 200, `inside the request zone the reader answered ${page.status} ${JSON.stringify(page.body)}`);
    assert.deepEqual(page.body.rows.map((r) => r.receipt_id), ['rcpt-live-1']);
    assert.equal(page.body.rows[0].session_id, 'sess-live-1');
    assert.deepEqual(page.body.rows[0].note_ids, ['note-a', 'note-b']);
    assert.equal(page.body.next_cursor, null);
    assert.equal(census.getRequestGuard().violations, before,
      'no main-DB op ran inside the request zone (holds in throw AND observe modes)');

    // The op frame: the declared op, the routing key, and the strict bound the lint requires.
    assert.equal(frames.length, 1, 'the ledger read left the request thread exactly once');
    assert.equal(frames[0].op, 'readMemoryInjections');
    assert.equal(frames[0].op, api.MEMORY_INJECTIONS_OP, 'the reader names the declared op');
    assert.ok(READ_POOL_OPS[frames[0].op], 'the op is DECLARED in lib/read-pool-op-registry.js');
    assert.equal(frames[0].payload.dbPath, dbPath);
    assert.equal(frames[0].timeoutMs, 5000);
    assert.equal(frames[0].requestClass, 'interactive');
  }, { dbModule });
});

test('the turn route reads the SAME ledger through the same op, and is never a 503 on a readable one', async () => {
  await withClonedDb(async (db, dir) => {
    dbModule.recordMemoryInjection({
      receipt_id: 'rcpt-live-2', session_id: 'sess-live-2', prompt_id: 'p-live-2', client: 'claude',
      arm: 'inject', outcome: 'delivered', carrier_stage: 'delivered', job_kind: 'code',
      note_ids: [], ranks: [], scores: [], notice_chars: 0, elapsed_ms: 1, holdout_u: null, at_ms: Date.now(),
    });
    const dbPath = path.join(dir, CLONE_DB_NAME);
    const frames = [];
    const pool = poolDouble(dbPath, frames);
    api.configure({ getDb: () => dbModule.dbFor('memory_injections'), getDbPath: () => dbPath, offthreadRead: pool.offthreadRead });
    let turn;
    try {
      turn = await callTurnInZone('rcpt-live-2');
    } finally {
      pool.reader.close();
    }
    // No session/transcript wired here: the row was FOUND, so the honest answer is 404 — never the
    // ledger_unavailable 503, which would say the ledger itself could not be read.
    assert.equal(turn.status, 404);
    assert.deepEqual(turn.body, { error: 'transcript_unavailable' });
    assert.equal(frames.length, 1);
    assert.equal(frames[0].op, 'readMemoryInjections');
    assert.equal(frames[0].payload.kind, 'row');
    assert.equal(frames[0].payload.receiptId, 'rcpt-live-2');
  }, { dbModule });
});

// ── The op body's typed verdicts (the real op, a temp DB) ────────────────────────────────
test('the op body separates no_table from read_failed and clamps its page', async () => {
  withTempDir((dir) => {
    const dbPath = path.join(dir, 'ledger-a.db');
    // (a) a readable handle WITHOUT the table -> no_table (the honest absence).
    const bare = new Database(dbPath);
    try {
      const missing = readMemoryInjectionsFromDb(bare, { kind: 'page', dbPath, limit: 500 });
      assert.deepEqual(missing, { status: 'no_table', db_file: 'ledger-a.db' });
    } finally {
      bare.close();
    }
    // (b) the real op, through the real dispatcher, over a full ledger.
    const ledger = new Database(dbPath);
    try {
      ledger.exec(MEMORY_INJECTIONS_DDL);
      const insert = ledger.prepare(`INSERT INTO memory_injections (
        receipt_id, session_id, prompt_id, client, arm, outcome, carrier_stage, job_kind,
        note_ids_json, ranks_json, scores_json, notice_chars, elapsed_ms, holdout_u, at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (let i = 0; i < 5; i += 1) {
        insert.run(`r${i}`, 's1', 'P', 'claude', 'inject', 'delivered', 'delivered', 'code',
          '["n1"]', '[1]', '[0.5]', 3, 2, 0.1, 1000 + i, 1000 + i);
      }
      const frame = runExtensionOp('readMemoryInjections', { kind: 'page', dbPath, sinceMs: 0, limit: 9999 },
        { readonlyRoutedDb: () => ledger, transferJson: (value) => value });
      assert.equal(frame.status, 'ok');
      assert.equal(frame.db_file, 'ledger-a.db');
      assert.deepEqual(frame.rows.map((r) => r.receipt_id), ['r0', 'r1', 'r2', 'r3', 'r4']);
      // The declared cap is re-applied inside the op, whatever the caller asked for.
      assert.ok(frame.rows.length <= READ_POOL_OPS.readMemoryInjections.maxRows, 'never more than the declared maxRows');
      // A keyset continuation past r2 resumes exactly after it.
      const next = readMemoryInjectionsFromDb(ledger, { kind: 'page', dbPath, sinceMs: 0, afterAtMs: 1002, afterReceiptId: 'r2', limit: 2 });
      assert.deepEqual(next.rows.map((r) => r.receipt_id), ['r3', 'r4']);
      // An unknown receipt is a readable ledger naming no row: ok + row null (the caller answers 404).
      assert.deepEqual(readMemoryInjectionsFromDb(ledger, { kind: 'row', dbPath, receiptId: 'nope' }),
        { status: 'ok', db_file: 'ledger-a.db', row: null });
    } finally {
      ledger.close();
    }
    // (c) a probe that THROWS (a closed / proxied / I/O-faulted handle) is read_failed, NEVER no_table.
    assert.deepEqual(readMemoryInjectionsFromDb(brokenHandle(dbPath), { kind: 'page', dbPath }),
      { status: 'read_failed', db_file: 'ledger-a.db' });
    // (d) no handle at all.
    assert.deepEqual(readMemoryInjectionsFromDb(null, { kind: 'page', dbPath }), { status: 'no_handle', db_file: 'ledger-a.db' });
  });
});

test('a throwing handle answers 503 read_failed on BOTH routes; a readable table-less one answers no_table', async () => {
  api.configure({ getDb: () => brokenHandle('/some/where/ledger-a.db') });
  const page = await callList('');
  assert.equal(page.status, 503);
  assert.deepEqual(page.body, { error: 'ledger_unavailable', reason: 'read_failed', db_file: 'ledger-a.db' });
  const turn = await callTurnInZone('rcpt-x');
  assert.equal(turn.status, 503);
  assert.equal(turn.body.reason, 'read_failed');

  withTempDir(async (dir) => {
    const bare = new Database(path.join(dir, 'task-manager.db'));
    try {
      api.configure({ getDb: () => bare });
      const missing = await callList('');
      assert.equal(missing.status, 503);
      assert.deepEqual(missing.body, { error: 'ledger_unavailable', reason: 'no_table', db_file: 'task-manager.db' });
    } finally {
      bare.close();
    }
  });
});

// ── A pool fault is a typed 503, never an empty page ───────────────────────────────
test('a pool fault (timeout / quarantined op / dead worker) is 503 read_failed, never 200 {rows:[]}', async () => {
  api.configure({
    getDbPath: () => '/some/where/task-manager.db',
    offthreadRead: async () => { throw Object.assign(new Error('read pool saturated'), { code: 'CTM_READ_POOL_TIMEOUT' }); },
  });
  const page = await callListInZone();
  assert.equal(page.status, 503);
  assert.deepEqual(page.body, { error: 'ledger_unavailable', reason: 'read_failed', db_file: '' });
  const turn = await callTurnInZone('rcpt-x');
  assert.equal(turn.status, 503);
  assert.equal(turn.body.reason, 'read_failed');
  assert.equal(turn.body.error, 'ledger_unavailable');
});

// ── A process with NO pool reads inline — and an in-zone inline read is typed, not no_table ──
test('with no pool, the same body serves the page inline; inside the zone its refusal is read_failed', async () => {
  await withClonedDb(async (db, dir) => {
    dbModule.recordMemoryInjection({
      receipt_id: 'rcpt-inline-1', session_id: 'sess-inline-1', prompt_id: 'p-inline-1', client: 'claude',
      arm: 'inject', outcome: 'delivered', carrier_stage: 'delivered', job_kind: 'code',
      note_ids: ['n'], ranks: [1], scores: [0.1], notice_chars: 5, elapsed_ms: 1, holdout_u: null, at_ms: Date.now(),
    });
    const dbPath = path.join(dir, CLONE_DB_NAME);
    // No `offthreadRead` injected and no pool started in this process: lib/read-pool-client.js rejects
    // with CTM_READ_POOL_INACTIVE, and the reader falls back to the SAME op body inline.
    api.configure({ getDb: () => dbModule.dbFor('memory_injections'), getDbPath: () => dbPath });

    const page = await callList('');
    assert.equal(page.status, 200, `a pool-less process reads inline: ${page.status} ${JSON.stringify(page.body)}`);
    assert.deepEqual(page.body.rows.map((r) => r.receipt_id), ['rcpt-inline-1']);

    // The very same inline read INSIDE the request zone is refused by the production guard — and the
    // refusal must surface as the typed reason `read_failed`, never as `no_table` (the whole fault) and
    // never as an empty page.
    const inZone = await callListInZone();
    assert.equal(inZone.status, 503);
    assert.equal(inZone.body.reason, 'read_failed');
    assert.equal(inZone.body.error, 'ledger_unavailable');
  }, { dbModule });
});
