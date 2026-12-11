'use strict';
// @test-inputs: ../lib/api/agent-memory-injections.js ../lib/api-router.js ../lib/memory-injection-turn.js ../lib/memory-injection-turn-codex.js ../lib/memory-context-tail.js ../bin/claude-hook.js ../lib/agent-memory-bootstrap.js ../lib/main-db-census.js ../lib/read-pool-extension-ops.js ../lib/read-pool-op-registry.js ../lib/migrations/v76-memory-injections.js ../lib/storage/memory-injections-store.js ../server/init/04.js ../tests/fixtures/codex-memory-turn/rollout-basic.jsonl

// The memory judge's TURN read
// (`GET /api/agent-memory/injections/:receipt_id/turn`) resolved the transcript as
// `resolveClaudeJsonlPath(resolveSession(row.session_id))`. `resolveSession` is the in-memory session
// map (`server-state.js` `sessions.get` — LOADED sessions only). The judge samples OLD ledger rows
// (it ignores anything younger than its MIN_AGE_MS), so most name sessions that have ENDED, were never
// restored, or were restored without a hook/`jsonlPath`. For those, `resolveSession` returns null ->
// no path -> `404 transcript_unavailable`, even though the transcripts existed on disk.
//
// THE FIX. Keep the loaded-session path FIRST (it is correct when present). When it yields nothing,
// resolve the transcript through the injected async `resolveClaudeJsonlPathsBatch` dep — CTM's
// existing OFF-THREAD batch resolver (`server/init/04.js` -> `server/parts/05-db-owner.js`
// #_resolveClaudeJsonlPathsBatchOffThread -> the declared read-pool op `getSessionIdentitiesCompact`),
// wired from `server/init/04.js` through `lib/agent-memory-bootstrap.js`. The route is served inside
// `lib/main-db-census.js#runInRequestZone`, where a synchronous main-DB read is REFUSED
// (`CTM_MAIN_DB_REQUEST_FORBIDDEN`), so the fallback must stay off the serving thread: no
// `runOutsideRequestZone`, no sync DB read, no directory scan, no cwd guess. An absent dep, a resolver
// throw or an empty/absent answer stays the UNCHANGED `404 transcript_unavailable`.
//
// All state is an isolated temp sqlite file and an isolated temp transcript: no live
// database is opened, no in-tree path is written, no port is bound, and every handle is closed in a
// `finally`.
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const api = require('../lib/api/agent-memory-injections');
// The shadow-only receipt key, so the test can insert the row the attempt sink writes.
const { shadowOnlyReceiptId } = require('../lib/api/agent-memory');
const { dispatchApi } = require('../lib/api-router');
// The turn reader's own
// `context_tail`, and the hook tail function it must equal.
const { readInjectionTurn } = require('../lib/memory-injection-turn');
const { readCodexInjectionTurn } = require('../lib/memory-injection-turn-codex');
const { memoryContextTail } = require('../bin/claude-hook');
// The pure fold the reader uses for `context_tail` (the hook's walker shares its helpers).
const { contextTailFromText } = require('../lib/memory-context-tail');
const { MEMORY_INJECTIONS_DDL } = require('../lib/migrations/v76-memory-injections');
const { runExtensionOp } = require('../lib/read-pool-extension-ops');
const { READ_POOL_OPS } = require('../lib/read-pool-op-registry');

// Required in `before()` (not at module load): main-db-census reads its mode from the environment
// ONCE, at load time, so the guard configuration below must be in place before the first require.
let census = null;
let withClonedDb = null;
let dbModule = null;
const savedEnv = {};

before(() => {
  savedEnv.requestMode = process.env.CTM_MAIN_DB_REQUEST_MODE;
  savedEnv.tripwire = process.env.CTM_MAIN_DB_TRIPWIRE;
  // The primary's own guard configuration: the tripwire is ARMED and the request zone is in `throw`
  // mode. Pinned here so the turn route is always exercised in the shape the live fault happened in.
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

const TURN_ZONE = Object.freeze({ method: 'GET', pathname: '/api/agent-memory/injections/rcpt/turn' });

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────
/** One isolated directory per test; removed in the `finally`, whatever the body did. */
async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-injection-turn-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A ledger-shaped database with the real DDL, closed by the caller's `finally`. */
function openLedger(dbPath) {
  const db = new Database(dbPath);
  db.exec(MEMORY_INJECTIONS_DDL);
  return db;
}

function insertRow(db, row = {}) {
  const at = row.at_ms === undefined ? 1000 : row.at_ms;
  db.prepare(`
    INSERT INTO memory_injections (
      receipt_id, session_id, prompt_id, client, arm, outcome, carrier_stage, job_kind,
      note_ids_json, ranks_json, scores_json, notice_chars, elapsed_ms, holdout_u, at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.receipt_id || 'r1',
    row.session_id || 's1',
    row.prompt_id === undefined ? 'A' : row.prompt_id,
    row.client || 'claude',
    row.arm || 'inject',
    row.outcome || 'delivered',
    row.carrier_stage || 'delivered',
    row.job_kind === undefined ? 'code' : row.job_kind,
    JSON.stringify(Array.isArray(row.note_ids) ? row.note_ids : []), '[]', '[]', 0, 1, null, at, at,
  );
}

/** The minimal req/res pair the handler reads. */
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

async function callTurn(receiptId, url = `http://localhost/api/agent-memory/injections/${receiptId}/turn`) {
  const res = makeRes();
  await api.handleInjectionTurn({ method: 'GET' }, res, new URL(url), { 1: receiptId });
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

/** Serve one turn request the way the server does: INSIDE the main-DB request zone. */
async function callTurnInZone(receiptId) {
  const res = makeRes();
  await census.runInRequestZone(TURN_ZONE, () => api.handleInjectionTurn(
    { method: 'GET' }, res, new URL(`http://localhost/api/agent-memory/injections/${receiptId}/turn`), { 1: receiptId },
  ));
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

/** Write a JSONL transcript (one JSON object per line) to `filePath`. */
function writeTranscript(filePath, entries) {
  fs.writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
}

/** A minimal three-line turn: prompt A, its reply, then prompt B (promptIds A then B). */
function writeTurn(filePath) {
  writeTranscript(filePath, [
    { type: 'user', promptId: 'A', message: { role: 'user', content: 'P1' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'R1' }] } },
    { type: 'user', promptId: 'B', message: { role: 'user', content: 'P2' } },
  ]);
}

/**
 * The read pool's own worker connection, stood in for IN PROCESS: the real dispatcher
 * (lib/read-pool-extension-ops.js#runExtensionOp) runs the real op body against a SEPARATE read-only
 * handle, and every op frame is recorded so the test can pin WHAT left the request thread.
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

// ── An UNLOADED session with a resolvable transcript answers 200 ─────────────────────────
test('a session that is NOT in the loaded map resolves off-thread and answers 200 with the turn text', async () => {
  await withTempDir(async (dir) => {
    const transcriptPath = path.join(dir, 'sess-unloaded.jsonl');
    writeTurn(transcriptPath);
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      insertRow(db, { receipt_id: 'rcpt-unloaded', session_id: 'sess-unloaded', prompt_id: 'A' });
      const batchCalls = [];
      api.configure({
        getDb: () => db,
        // The in-memory map does NOT hold this session (it ended / was never restored): the exact
        // condition the judge hits for its older rows.
        getSession: () => null,
        resolveClaudeJsonlPathsBatch: async (items) => {
          batchCalls.push(items);
          return new Map([['sess-unloaded', transcriptPath]]);
        },
      });
      const { status, body } = await callTurn('rcpt-unloaded');
      assert.equal(status, 200, `an unloaded session with a resolvable transcript must answer 200, got ${status} ${JSON.stringify(body)}`);
      assert.equal(body.prompt_text, 'P1');
      assert.equal(body.reply_text, 'R1');
      assert.equal(body.next_prompt_text, 'P2');
      assert.equal(body.receipt_id, 'rcpt-unloaded');
      assert.equal(body.session_id, 'sess-unloaded');
      // One item, the row's session id — nothing else is guessed.
      assert.deepEqual(batchCalls, [[{ id: 'sess-unloaded' }]]);
    } finally {
      db.close();
    }
  });
});

// ── A SHADOW-ONLY row resolves its turn like any other ────────────────────────────────
// An empty turn whose candidates were withheld writes a row with no delivered receipt: its own key is
// `shadowOnlyReceiptId(session_id, prompt_id)`, its arm is 'shadow' and its outcome 'selected'. The turn
// route joins on the ROW's own session_id + prompt_id, so it resolves the same turn text.
test('a shadow-only ledger row (arm=shadow, outcome=selected) resolves its turn', async () => {
  await withTempDir(async (dir) => {
    const transcriptPath = path.join(dir, 'sess-shadow.jsonl');
    writeTurn(transcriptPath);
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      const receipt = shadowOnlyReceiptId('sess-shadow', 'A');
      assert.ok(receipt.startsWith('sh-'), 'the derived key is the shadow-only shape');
      insertRow(db, {
        receipt_id: receipt, session_id: 'sess-shadow', prompt_id: 'A',
        arm: 'shadow', outcome: 'selected', carrier_stage: 'selected',
      });
      api.configure({
        getDb: () => db,
        getSession: () => null,
        resolveClaudeJsonlPathsBatch: async () => new Map([['sess-shadow', transcriptPath]]),
      });
      const { status, body } = await callTurn(receipt);
      assert.equal(status, 200, `a shadow-only row must resolve its turn, got ${status} ${JSON.stringify(body)}`);
      assert.equal(body.receipt_id, receipt);
      assert.equal(body.session_id, 'sess-shadow');
      assert.equal(body.prompt_id, 'A');
      assert.equal(body.prompt_text, 'P1');
      assert.equal(body.reply_text, 'R1');
      assert.equal(body.next_prompt_text, 'P2');
    } finally {
      db.close();
    }
  });
});

// ── The loaded-session path is tried FIRST and is unchanged ──────────────────────────────
test('a LOADED session resolves through the session map and never calls the batch resolver', async () => {
  await withTempDir(async (dir) => {
    const transcriptPath = path.join(dir, 'loaded.jsonl');
    writeTurn(transcriptPath);
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      insertRow(db, { receipt_id: 'rcpt-loaded', session_id: 'sess-loaded', prompt_id: 'A' });
      let batchCalled = 0;
      api.configure({
        getDb: () => db,
        getSession: (id) => (id === 'sess-loaded' ? { jsonlPath: transcriptPath } : null),
        resolveClaudeJsonlPath: (session) => (session ? session.jsonlPath : ''),
        resolveClaudeJsonlPathsBatch: async () => { batchCalled += 1; return null; },
      });
      const { status, body } = await callTurn('rcpt-loaded');
      assert.equal(status, 200);
      assert.equal(body.prompt_text, 'P1');
      assert.equal(body.reply_text, 'R1');
      assert.equal(batchCalled, 0, 'the loaded-session path must not fall through to the batch resolver');
    } finally {
      db.close();
    }
  });
});

// ── Absent / throwing / empty resolver -> the UNCHANGED 404, never a throw ───────────────
test('an absent batch resolver is still 404 transcript_unavailable', async () => {
  await withTempDir(async (dir) => {
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      insertRow(db, { receipt_id: 'rcpt-absent', session_id: 'sess-x', prompt_id: 'A' });
      // No `resolveClaudeJsonlPathsBatch` dep at all, and the session is not loaded.
      api.configure({ getDb: () => db, getSession: () => null });
      assert.deepEqual(await callTurn('rcpt-absent'), { status: 404, body: { error: 'transcript_unavailable' } });
    } finally {
      db.close();
    }
  });
});

test('a resolver that THROWS is 404 transcript_unavailable, never a 500', async () => {
  await withTempDir(async (dir) => {
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      insertRow(db, { receipt_id: 'rcpt-throw', session_id: 'sess-x', prompt_id: 'A' });
      api.configure({
        getDb: () => db,
        getSession: () => null,
        resolveClaudeJsonlPathsBatch: async () => { throw Object.assign(new Error('read pool saturated'), { code: 'CTM_READ_POOL_TIMEOUT' }); },
      });
      assert.deepEqual(await callTurn('rcpt-throw'), { status: 404, body: { error: 'transcript_unavailable' } });
    } finally {
      db.close();
    }
  });
});

test('a resolver that returns null / an empty Map / an empty path is 404 transcript_unavailable', async () => {
  await withTempDir(async (dir) => {
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      insertRow(db, { receipt_id: 'rcpt-null', session_id: 'sess-x', prompt_id: 'A' });
      insertRow(db, { receipt_id: 'rcpt-empty', session_id: 'sess-y', prompt_id: 'A' });
      insertRow(db, { receipt_id: 'rcpt-blank', session_id: 'sess-z', prompt_id: 'A' });

      api.configure({ getDb: () => db, getSession: () => null, resolveClaudeJsonlPathsBatch: async () => null });
      assert.deepEqual(await callTurn('rcpt-null'), { status: 404, body: { error: 'transcript_unavailable' } });

      api.configure({ getDb: () => db, getSession: () => null, resolveClaudeJsonlPathsBatch: async () => new Map() });
      assert.deepEqual(await callTurn('rcpt-empty'), { status: 404, body: { error: 'transcript_unavailable' } });

      api.configure({ getDb: () => db, getSession: () => null, resolveClaudeJsonlPathsBatch: async () => new Map([['sess-z', '']]) });
      assert.deepEqual(await callTurn('rcpt-blank'), { status: 404, body: { error: 'transcript_unavailable' } });
    } finally {
      db.close();
    }
  });
});

// ── Off-thread, proven with the main-DB tripwire in THROW mode ────────────────────────────
test('the turn route on an unloaded session answers 200 inside the request zone with ZERO forbidden main-DB reads', async () => {
  await withClonedDb(async (db, dir) => {
    const transcriptPath = path.join(dir, 'sess-zone.jsonl');
    writeTurn(transcriptPath);
    dbModule.recordMemoryInjection({
      receipt_id: 'rcpt-zone', session_id: 'sess-zone', prompt_id: 'A', client: 'claude',
      arm: 'inject', outcome: 'delivered', carrier_stage: 'delivered', job_kind: 'code',
      note_ids: [], ranks: [], scores: [], notice_chars: 0, elapsed_ms: 1, holdout_u: null, at_ms: Date.now(),
    });
    const dbPath = path.join(dir, 'task-manager.db');
    const frames = [];
    const pool = poolDouble(dbPath, frames);
    api.configure({
      getDb: () => dbModule.dbFor('memory_injections'),
      getDbPath: () => dbPath,
      offthreadRead: pool.offthreadRead,
      getSession: () => null,
      resolveClaudeJsonlPathsBatch: async () => new Map([['sess-zone', transcriptPath]]),
    });
    const beforeViolations = census.getRequestGuard().violations;
    let result;
    try {
      result = await callTurnInZone('rcpt-zone');
    } finally {
      pool.reader.close();
    }
    assert.equal(result.status, 200, `inside the request zone the turn route answered ${result.status} ${JSON.stringify(result.body)}`);
    assert.equal(result.body.prompt_text, 'P1');
    assert.equal(result.body.reply_text, 'R1');
    assert.equal(census.getRequestGuard().violations, beforeViolations,
      'the turn route ran no main-DB op inside the request zone (holds in throw AND observe modes)');
    // The ledger read left the request thread exactly once, through the declared op.
    assert.equal(frames.length, 1, 'the ledger read left the request thread exactly once');
    assert.equal(frames[0].op, 'readMemoryInjections');
    assert.ok(READ_POOL_OPS[frames[0].op], 'the op is DECLARED in lib/read-pool-op-registry.js');
    assert.equal(frames[0].payload.dbPath, dbPath);
  }, { dbModule });
});

// ── The PRODUCTION two-database topology (runtime events in telemetry.db) ──────────────
// The landed read took the compaction bound from the LEDGER handle. In production `ctm_runtime_events`
// is NOT in the ledger file: it is classified TELEMETRY (lib/db-domain-tables.js) and lives in
// `<dataDir>/telemetry.db`, while the ledger (`memory_injections`) is FIREHOSE in
// `<dataDir>/task-manager.db`. A ledger-handle seek therefore raises "no such table: ctm_runtime_events"
// and EVERY turn answered `in_context_ids: []` + `runtime_events_unavailable`, so no credit was ever
// recorded — the landed change was green only because its fixtures put BOTH tables in one
// database. `withClonedDb` materializes the real split (core.db + task-manager.db + telemetry.db) and
// this pool double resolves the telemetry handle the way the worker's own `_readonlyTelemetryDb` does
// (parts/02-parse-json.js:224, the resolver its usage-read ops use): the `telemetry.db` sibling once the
// `domain_routing_flip:telemetry` setting says 'flipped', else the base file. The test FAILS against a
// ledger-handle seek (absent table -> closed code) and passes once the op reads the telemetry handle.
function productionPoolDouble(dbPath, frames) {
  const { resolveDomainDbPath } = require('../lib/domain-db-paths');
  const reader = new Database(dbPath, { readonly: true, fileMustExist: true });
  const telemetryPath = resolveDomainDbPath('telemetry', dbPath, { splitEnabled: true, flipped: true });
  let telemetryReader = null;
  const telemetryDb = () => {
    let flipped = false;
    try {
      const row = reader.prepare('SELECT value FROM settings WHERE key = ?').get('domain_routing_flip:telemetry');
      flipped = !!row && JSON.parse(row.value) === 'flipped';
    } catch {
      // expected: a fixture with no settings table is "not flipped" — the base file stays authoritative
      flipped = false;
    }
    if (!flipped || !telemetryPath || telemetryPath === dbPath || !fs.existsSync(telemetryPath)) return reader;
    if (!telemetryReader) telemetryReader = new Database(telemetryPath, { readonly: true, fileMustExist: true });
    return telemetryReader;
  };
  return {
    reader,
    telemetryPath,
    isFlipped: () => telemetryDb() !== reader,
    close() { reader.close(); if (telemetryReader) telemetryReader.close(); },
    offthreadRead: async ({ op, payload, timeoutMs, requestClass, strictTimeout }) => {
      frames.push({ op, payload, timeoutMs, requestClass, strictTimeout });
      return { value: runExtensionOp(op, payload, {
        readonlyRoutedDb: () => reader,
        readonlyTelemetryDb: () => telemetryDb(),
        transferJson: (value) => value,
      }) };
    },
  };
}

/** Write one `ctm_runtime_events` row (the REAL shape, db/parts/04-runtime-kernel.js) into a telemetry file. */
function insertTelemetryEvent(dbPath, sessionId, eventType, atMs) {
  const t = new Database(dbPath);
  try {
    t.prepare(`INSERT INTO ctm_runtime_events
      (event_id, idempotency_key, ctm_session_id, adapter, event_type, created_at_ms)
      VALUES (?, ?, ?, 'claude', ?, ?)`)
      .run(`e-${sessionId}-${eventType}-${atMs}`, `k-${sessionId}-${eventType}-${atMs}`, sessionId, eventType, atMs);
  } finally { t.close(); }
}

test('the in-context bound is read from the TELEMETRY file, not the ledger file', async () => {
  await withClonedDb(async (db, dir) => {
    const transcriptPath = path.join(dir, 'sess-prod.jsonl');
    writeTurn(transcriptPath);
    const dbPath = path.join(dir, 'task-manager.db');
    const telemetryPath = path.join(dir, 'telemetry.db');
    assert.ok(fs.existsSync(telemetryPath), 'the clone must carry the telemetry sibling (the production split)');

    // The LEDGER (base file): rt1 before the compaction, rt2 inside [c, t), the turn row at t.
    const ledger = new Database(dbPath);
    try {
      ledger.exec(MEMORY_INJECTIONS_DDL);
      insertRow(ledger, { receipt_id: 'rt1', session_id: 'sess-prod', prompt_id: 'A', at_ms: 1000, note_ids: ['n-t1'] });
      insertRow(ledger, { receipt_id: 'rt2', session_id: 'sess-prod', prompt_id: 'A', at_ms: 3000, note_ids: ['n-t2'] });
      insertRow(ledger, { receipt_id: 'rturn', session_id: 'sess-prod', prompt_id: 'A', at_ms: 5000, note_ids: ['n-turn'] });
    } finally { ledger.close(); }
    // The RUNTIME EVENTS (telemetry sibling): the session's newest compaction before t is c = 2000.
    insertTelemetryEvent(telemetryPath, 'sess-prod', 'context_compacted', 2000);

    // Byte-level proof of the topology the fix must respect: the LEDGER file has no ctm_runtime_events.
    const baseProbe = new Database(dbPath, { readonly: true });
    try {
      assert.equal(baseProbe.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='table' AND name='ctm_runtime_events'").get().c, 0,
        'the ledger file must NOT carry ctm_runtime_events (production splits it out)');
    } finally { baseProbe.close(); }

    const frames = [];
    const pool = productionPoolDouble(dbPath, frames);
    assert.equal(pool.isFlipped(), true,
      'the clone must have the telemetry domain FLIPPED, so the runtime-events handle is telemetry.db');
    api.configure({
      getDb: () => dbModule.dbFor('memory_injections'),
      getDbPath: () => dbPath,
      offthreadRead: pool.offthreadRead,
      getSession: () => null,
      resolveClaudeJsonlPathsBatch: async () => new Map([['sess-prod', transcriptPath]]),
    });
    let result;
    try {
      result = await callTurn('rturn');
    } finally {
      pool.close();
    }
    assert.equal(result.status, 200, `the turn route answered ${result.status} ${JSON.stringify(result.body)}`);
    assert.deepEqual(result.body.in_context_ids, ['n-t2'],
      'the delivered id in [compaction, t) is read from the ledger file, bounded by telemetry.db');
    assert.equal(result.body.in_context_error, null, 'reading the bound from telemetry.db is not a failure');
    assert.equal(frames.length, 1, 'the ledger read still leaves the request thread exactly once');
    assert.equal(frames[0].op, 'readMemoryInjections');
  }, { dbModule });
});

// ── The ROUTED turn request (through lib/api-router.js) ───────────────────────────────────
// The turn route's regex (`/^\/api\/agent-memory\/injections\/[^/]+\/turn$/`) has NO capture group,
// so the real router hands the handler `params = {}`. The handler used to read the receipt id from
// `params['1']` — which the router never produces — so EVERY routed request fell through to the empty
// id and answered `404 injection_not_found`. These tests dispatch through `dispatchApi` — the real production path — instead
// of calling the handler with a hand-built `{ 1: receiptId }` params object.
async function routedTurn(pathname) {
  const res = makeRes();
  const handled = await dispatchApi({ method: 'GET' }, res, new URL(`http://localhost${pathname}`));
  return { handled, status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

test('a ROUTED turn request resolves the receipt id from the URL path and answers 200', async () => {
  await withTempDir(async (dir) => {
    const transcriptPath = path.join(dir, 'routed.jsonl');
    writeTurn(transcriptPath);
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      insertRow(db, { receipt_id: 'rcpt-routed', session_id: 'sess-routed', prompt_id: 'A' });
      api.configure({
        getDb: () => db,
        getSession: () => null,
        resolveClaudeJsonlPathsBatch: async () => new Map([['sess-routed', transcriptPath]]),
      });
      api.register(); // the process-wide route table (`registerApiRoutes`) — the router the server dispatches through

      const { handled, status, body } = await routedTurn('/api/agent-memory/injections/rcpt-routed/turn');
      assert.equal(handled, true, 'the router must claim the turn path');
      assert.equal(status, 200,
        `the routed turn request must answer 200 with the turn text, got ${status} ${JSON.stringify(body)}`);
      assert.equal(body.receipt_id, 'rcpt-routed');
      assert.equal(body.prompt_text, 'P1');
      assert.equal(body.reply_text, 'R1');
      assert.equal(body.next_prompt_text, 'P2');
    } finally {
      db.close();
    }
  });
});

test('a percent-encoded receipt id through the router decodes to the ledger row', async () => {
  await withTempDir(async (dir) => {
    const transcriptPath = path.join(dir, 'enc.jsonl');
    writeTurn(transcriptPath);
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      // The ledger row's real id contains a space; the wire path carries it percent-encoded.
      insertRow(db, { receipt_id: 'rcpt enc', session_id: 'sess-enc', prompt_id: 'A' });
      api.configure({
        getDb: () => db,
        getSession: () => null,
        resolveClaudeJsonlPathsBatch: async () => new Map([['sess-enc', transcriptPath]]),
      });
      api.register();

      const { handled, status, body } = await routedTurn('/api/agent-memory/injections/rcpt%20enc/turn');
      assert.equal(handled, true);
      assert.equal(status, 200, `a percent-encoded id must decode to its row, got ${status} ${JSON.stringify(body)}`);
      assert.equal(body.receipt_id, 'rcpt enc', 'the decoded id names the row');
    } finally {
      db.close();
    }
  });
});

test('an undecodable receipt id through the router is 404 injection_not_found, never a throw', async () => {
  await withTempDir(async (dir) => {
    const db = openLedger(path.join(dir, 'task-manager.db'));
    try {
      insertRow(db, { receipt_id: 'rcpt-ok', session_id: 'sess-ok', prompt_id: 'A' });
      api.configure({ getDb: () => db, getSession: () => null });
      api.register();

      const { handled, status, body } = await routedTurn('/api/agent-memory/injections/%E0%A4%A/turn');
      assert.equal(handled, true);
      assert.equal(status, 404, `an undecodable id must not throw, got ${status} ${JSON.stringify(body)}`);
      assert.deepEqual(body, { error: 'injection_not_found' });
    } finally {
      db.close();
    }
  });
});

// ── The production wiring: bootstrap hands the route the server's off-thread batch resolver ───────
/**
 * Run `configureForServer` with BOTH agent-memory api modules stubbed so the seam's dependency
 * mapping can be inspected without registering global routes (the real `api.register()` throws on a
 * second call). `fn` receives the captured injections deps, and the stubs are restored in `finally`.
 */
function captureBootstrapDeps(fakeS) {
  const memoryBootstrap = require('../lib/agent-memory-bootstrap');
  const injectionsApi = require('../lib/api/agent-memory-injections');
  const api = require('../lib/api/agent-memory');
  const realInjections = { configure: injectionsApi.configure, register: injectionsApi.register };
  const realApi = { configure: api.configure, register: api.register };
  let deps = null;
  injectionsApi.configure = (given) => { deps = given; };
  injectionsApi.register = () => {};
  api.register = () => {};
  try {
    memoryBootstrap.configureForServer({
      S: fakeS,
      broadcastAnalysis: { findLiveSessionByAnyId: () => null },
      wsOutbound: { recordSessionDiagnostic: () => {} },
    });
    return deps;
  } finally {
    injectionsApi.configure = realInjections.configure;
    injectionsApi.register = realInjections.register;
    api.configure = realApi.configure;
    api.register = realApi.register;
  }
}

test('bootstrap: configureForServer wires resolveClaudeJsonlPathsBatch from the server S', async () => {
  const fakeS = {
    getSession: () => null,
    _workspaceTrackingRuntime: { describeSession: () => null, gitSnapshot: () => null, refresh: () => null },
    telemetryReceiver: { captureMemoryHookIdentity: () => null },
    resolveClaudeJsonlPathsBatch: (items) => Promise.resolve(new Map([['sess-wired', `/wired/${items[0].id}.jsonl`]])),
  };
  const deps = captureBootstrapDeps(fakeS);

  assert.equal(typeof deps.resolveClaudeJsonlPathsBatch, 'function', 'the batch resolver crosses the seam');
  assert.equal(typeof deps.resolveClaudeJsonlPath, 'function', 'the loaded-session rule still crosses it');
  assert.equal(deps.getSession, fakeS.getSession);
  // It delegates to the server accessor (resolved lazily) — the OFF-THREAD batch resolver.
  const resolved = await deps.resolveClaudeJsonlPathsBatch([{ id: 'sess-wired' }]);
  assert.ok(resolved instanceof Map);
  assert.equal(resolved.get('sess-wired'), '/wired/sess-wired.jsonl');
});

test('bootstrap: an absent server accessor yields null, never a throw (the route then 404s)', () => {
  const fakeS = {
    getSession: () => null,
    _workspaceTrackingRuntime: { describeSession: () => null, gitSnapshot: () => null, refresh: () => null },
    telemetryReceiver: { captureMemoryHookIdentity: () => null },
    // No `resolveClaudeJsonlPathsBatch` member.
  };
  const deps = captureBootstrapDeps(fakeS);
  assert.equal(deps.resolveClaudeJsonlPathsBatch([{ id: 'x' }]), null);
});

// ── The current-session CONTEXT TAIL in the turn answer ──────────────
// The turn read answers `context_tail`: the same last-3-text-turns tail the live hook sends the memory
// planner (bin/claude-hook.js#memoryContextTail, MEMORY_CONTEXT_TURNS=3 / MAX_CHARS=4000 / TAIL_MAX_BYTES=2 MiB),
// read over the transcript bytes BEFORE the prompt line, so the judge's need card can show what the
// agent already had. '' when the tail is empty or unreadable — the turn still answers.
const TAIL_CTX_TURNS = Object.freeze([
  { type: 'user', message: { role: 'user', content: 'CTX-ONE' } },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'CTX-TWO' }] } },
  { type: 'user', message: { role: 'user', content: 'CTX-THREE' } },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'CTX-FOUR' }] } },
]);

/** The turn the tail is read FOR: prompt A, its reply, the next prompt B. */
function tailTurnEntries() {
  return [
    { type: 'user', promptId: 'A', message: { role: 'user', content: 'PROMPT-ALPHA' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'REPLY-BETA' }] } },
    { type: 'user', promptId: 'B', message: { role: 'user', content: 'NEXT-GAMMA' } },
  ];
}

/** Write `entries` as JSONL and return the per-line strings (so a caller can cut the file at a line). */
function writeJsonlLines(filePath, entries) {
  const lines = entries.map((e) => JSON.stringify(e));
  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
  return lines;
}

test('the tail holds the last 3 text turns before the prompt, none of the prompt line or later', async () => {
  await withTempDir(async (dir) => {
    const transcriptPath = path.join(dir, 'tail.jsonl');
    writeJsonlLines(transcriptPath, [...TAIL_CTX_TURNS, ...tailTurnEntries()]);
    const result = await readInjectionTurn({ transcriptPath, promptId: 'A' });
    assert.equal(result.ok, true, `the turn must resolve, got ${JSON.stringify(result)}`);
    assert.equal(result.context_tail, 'ASSISTANT: CTX-TWO\nUSER: CTX-THREE\nASSISTANT: CTX-FOUR',
      'the tail is the last 3 text turns (MEMORY_CONTEXT_TURNS), joined newest-last');
    assert.ok(!result.context_tail.includes('CTX-ONE'), 'the 4th-from-last turn is dropped');
    for (const absent of ['PROMPT-ALPHA', 'REPLY-BETA', 'NEXT-GAMMA']) {
      assert.ok(!result.context_tail.includes(absent), `the tail must not carry ${absent}`);
    }
  });
});

test('the tail equals memoryContextTail run on a copy cut at the prompt line', async () => {
  await withTempDir(async (dir) => {
    const transcriptPath = path.join(dir, 'tail2.jsonl');
    const entries = [...TAIL_CTX_TURNS, ...tailTurnEntries()];
    const lines = writeJsonlLines(transcriptPath, entries);
    // The hook's own function, over exactly the bytes [0, prompt line start): the copy is cut at the
    // prompt line, so the comparison is byte-for-byte.
    const promptIndex = entries.findIndex((e) => e.promptId === 'A');
    const cutPath = path.join(dir, 'tail2-cut.jsonl');
    fs.writeFileSync(cutPath, lines.slice(0, promptIndex).join('\n') + '\n', 'utf8');
    const expected = memoryContextTail(cutPath);
    assert.ok(expected, 'the cut copy yields a non-empty tail');
    const result = await readInjectionTurn({ transcriptPath, promptId: 'A' });
    assert.equal(result.context_tail, expected);
  });
});

test("a prompt on the first line answers context_tail ''; a garbage prefix still answers the turn", async () => {
  await withTempDir(async (dir) => {
    const first = path.join(dir, 'first.jsonl');
    writeJsonlLines(first, tailTurnEntries());
    const a = await readInjectionTurn({ transcriptPath: first, promptId: 'A' });
    assert.equal(a.ok, true);
    assert.equal(a.prompt_text, 'PROMPT-ALPHA');
    assert.equal(a.context_tail, '', 'nothing precedes the first line');

    const garbage = path.join(dir, 'garbage.jsonl');
    fs.writeFileSync(garbage, ['\u0000\u0001 not a record', ...tailTurnEntries().map((e) => JSON.stringify(e))].join('\n') + '\n', 'utf8');
    const b = await readInjectionTurn({ transcriptPath: garbage, promptId: 'A' });
    assert.equal(b.ok, true, 'a garbage prefix must not stop the turn from resolving');
    assert.equal(b.prompt_text, 'PROMPT-ALPHA');
    assert.equal(b.context_tail, '', 'an unreadable/garbage prefix leaves the tail empty');
  });
});

test("a window cut mid-file drops its partial leading line (contextTailFromText's cutAtStart)", () => {
  // The reader fetches [promptOffset - 2 MiB, promptOffset): when that starts above byte 0 it starts
  // mid-record, so the window's FIRST line is a fragment whose head is in earlier bytes. This fragment
  // even parses as a complete USER turn on its own, so only the drop keeps it out — the point of the flag.
  const fragment = '{"type":"user","message":{"role":"user","content":"HEAD-OF-A-SPLIT-LINE"}}';
  const turn1 = '{"type":"user","message":{"role":"user","content":"TURN-ONE"}}';
  const turn2 = '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"TURN-TWO"}]}}';
  const window = [fragment, turn1, turn2].join('\n');
  assert.equal(contextTailFromText(window, { cutAtStart: true }), 'USER: TURN-ONE\nASSISTANT: TURN-TWO',
    'a mid-file window drops its partial leading line, exactly as the hook walker drops a chunk-leading fragment');
  assert.equal(contextTailFromText(window, { cutAtStart: false }), 'USER: HEAD-OF-A-SPLIT-LINE\nUSER: TURN-ONE\nASSISTANT: TURN-TWO',
    'without the flag the fragment would be read as a turn — why the reader passes cutAtStart = windowStart > 0');
});

test("the Codex reader answers context_tail ''", async () => {
  const rollout = path.join(__dirname, '..', 'tests', 'fixtures', 'codex-memory-turn', 'rollout-basic.jsonl');
  const result = await readCodexInjectionTurn({ transcriptPath: rollout, turnId: 'c2222222-2222-4222-8222-222222222222' });
  assert.equal(result.ok, true, `the Codex turn must resolve, got ${JSON.stringify(result)}`);
  assert.equal(result.context_tail, '');
});

