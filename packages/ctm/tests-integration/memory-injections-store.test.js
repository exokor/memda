'use strict';
// @test-inputs: ../lib/storage/memory-injections-store.js ../lib/memory-injections-read-op.js ../lib/migrations/v76-memory-injections.js ../lib/api/agent-memory.js ../lib/agent-memory-broker.js ../lib/delete-ctm-session-saga.js ../lib/db-domain-tables.js ../lib/db-schema-source-files.js ../db/init/02.js

// The injection LEDGER — one
// durable, text-free row per memory injection, written from the EXISTING delivery seam.
//
// Obligations under test:
//   One ok prepare + an http_finish delivery => exactly ONE row: arm inject, outcome
//          delivered, ids in order, ranks/scores aligned, notice_chars = the rendered length,
//          prompt_id = the turn key the caller passed to prepare().
//   A failed carrier stage => outcome failed; a receipt with no later outcome stays selected.
//   PRIVACY META-TEST: a unique marker in the prompt AND in the note bodies appears in NO
//          column of memory_injections (columns enumerated with PRAGMA table_info, never a literal
//          list) and in no session_diagnostics row.
//   A store that throws is REPORTED and the prompt still receives its notice.
//   Rows older than 90 days are pruned on insert.
//   Deleting the session removes its rows.
//
// Everything runs against an isolated temp sqlite file: no live database is opened, no
// in-tree path is written, and every handle is closed in a `finally`.
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const api = require('../lib/api/agent-memory');
const { renderMemoryNotice } = require('../lib/agent-memory-broker');
const { createMemoryInjectionsStore, MAX_NOTES, DEFAULT_RETENTION_DAYS } = require('../lib/storage/memory-injections-store');
const { readMemoryInjectionsFromDb } = require('../lib/memory-injections-read-op');
const { runDeleteCtmSessionSaga } = require('../lib/delete-ctm-session-saga');
const { TABLE_DOMAINS } = require('../lib/db-domain-tables');
const { SCHEMA_SOURCE_FILES } = require('../lib/db-schema-source-files');

const DAY_MS = 24 * 60 * 60 * 1000;
// Two fixed clocks for the store-level tests, so an `at_ms` fixture stays inside the retention window
// no matter what the wall clock says. The retention prune reads the store's OWN `now`, never
// Date.now(): a small clock for the sub-second fixtures, a real-epoch one for the day-scale ones (a
// negative `at_ms` would be refused as unknown, not stored).
const SMALL_CLOCK = 1_000_000;
const CLOCK = 1_800_000_000_000;
// The provider vocabulary the broker's classifier can produce (packages/shared/job-kind.js). The ledger stores
// the FAMILY only — a closed code, never text.
const JOB_FAMILIES = ['code', 'prose', 'analysis', 'research', 'ops', 'other'];

afterEach(() => { api._resetForTest(); });

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────
// One isolated task-manager.db-shaped file per test; closed and removed in the `finally`. Awaits the
// body so an async test still sees an OPEN handle.
async function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memory-injections-'));
  let db = null;
  try {
    db = new Database(path.join(dir, 'task-manager.db'));
    return await fn(db);
  } finally {
    try { if (db) db.close(); } catch { /* expected: a fixture handle is closed exactly once */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The store + the exact dispatch the production transport performs (db/init/02.js's two owner
// actions, which are `(payload) => store.recordInjection(payload)` /
// `store.markDelivery(payload.receipt_id, ...)`). The api module is handed this as its
// `injectionTransport` seam, so the ledger path is exercised end-to-end without a DB-owner worker.
function ledgerTransport(db) {
  const store = createMemoryInjectionsStore({ getDb: () => db });
  const ops = [];
  const transport = (op, payload) => {
    ops.push(op);
    if (op === 'recordMemoryInjection') return store.recordInjection(payload);
    if (op === 'markMemoryInjectionDelivery') {
      return store.markDelivery(payload.receipt_id, payload.outcome, payload.carrier_stage, payload.at_ms);
    }
    return assert.fail(`unexpected injection op ${op}`);
  };
  return { store, ops, transport };
}

function responseRecorder() {
  let resolveEnded;
  const ended = new Promise((resolve) => { resolveEnded = resolve; });
  const res = new EventEmitter();
  res.status = 0;
  res.headers = null;
  res.body = '';
  res.ended = ended;
  res.writableEnded = false;
  res.destroyed = false;
  res.writeHead = function writeHead(status, headers) {
    this.status = status;
    this.headers = headers || null;
    return this;
  };
  res.end = function end(body) {
    this.body = String(body || '');
    this.writableEnded = true;
    resolveEnded();
    return this;
  };
  return res;
}

function jsonRequest(body, headers = {}) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.headers = headers;
  req.destroyed = false;
  req.destroy = () => { req.destroyed = true; };
  req.send = () => {
    req.emit('data', Buffer.from(JSON.stringify(body)));
    req.emit('end');
  };
  return req;
}

// Hygiene: the runtime token is set for ONE call and every alias is restored afterwards.
async function withRuntimeToken(token, fn) {
  const keys = ['CTM_TOKEN', 'MEMDA_CTM_TOKEN', 'CTM_API_TOKEN'];
  const saved = keys.map((key) => [key, process.env[key]]);
  for (const key of keys) delete process.env[key];
  if (token) process.env.CTM_TOKEN = token;
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const SESSION = Object.freeze({ id: 'sess-1', cmd: 'claude', sessionToken: 'prov-1', _modelProcessGeneration: 7 });

// Drive the REAL context route: one bearer-authenticated POST, then the caller supplies the response
// lifecycle events by hand. Returns the response recorder and the parsed body.
async function postContext(body) {
  const res = responseRecorder();
  await withRuntimeToken('tok', async () => {
    const req = jsonRequest(body, { authorization: 'Bearer tok' });
    api.handleContext(req, res);
    req.send();
    await res.ended;
  });
  return { res, body: JSON.parse(res.body) };
}

function columnsOf(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
}

function fixtureRow(receiptId, atMs, extra = {}) {
  return {
    receipt_id: receiptId, session_id: 'sess-1', prompt_id: 'p1', client: 'claude', arm: 'inject',
    outcome: 'selected', carrier_stage: 'selected', note_ids: [], ranks: [], scores: [], notice_chars: 0,
    at_ms: atMs, ...extra,
  };
}

// ── One ok turn, delivered, text-free ────────────────────────────────────────────
test('one ok prepare + an http_finish writes exactly one delivered, text-free row', async () => {
  const MARKER = 'PRIVATE-MARKER-8f3a1c';
  const context = `${MARKER} the recalled note body`;
  await withDb(async (db) => {
    const { store, ops, transport } = ledgerTransport(db);
    const diagnostics = [];
    api.configure({
      getSession: (id) => (id === SESSION.id ? SESSION : null),
      findLiveSessionByAnyId: () => null,
      getRepositoryIdentity: () => '/repo/ctm',
      recordSessionDiagnostic: (id, kind, details) => diagnostics.push({ id, kind, details }),
      recall: () => ({
        status: 'ok',
        prompt_context: context,
        included_ids: ['note-1', 'note-2'],
        // The ranking evidence, which the ledger stores ALIGNED with the ids — and a body the
        // ledger must never see. The note's retrieval provenance rides along too, and its own
        // `query` TEXT (a marker, to be provable) must never reach the row: only the closed leg, the
        // query INDEX and the 1-based rank are read.
        notes: [
          { id: 'note-1', rank: 1, score: 0.91, text: MARKER, recall_provenance: { leg: 'planned', query_index: 1, query: `QUERY ${MARKER}`, query_rank: 3 } },
          { id: 'note-2', rank: 2, score: 0.5, text: MARKER, recall_provenance: { leg: 'lexical', query_index: null, query: `LEX ${MARKER}`, query_rank: 7 } },
        ],
      }),
      injectionTransport: transport,
    });

    const { res, body } = await postContext({
      ctm_session_id: SESSION.id,
      provider_session_id: 'prov-1',
      process_generation: 7,
      client: 'claude',
      prompt: `please recall ${MARKER}`,
      prompt_id: 'turn-7',
    });
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.context, context);
    assert.equal(typeof body.receipt_id, 'string');
    // The caller-facing envelope carries NO internal ledger lane: the same keys this route already
    // sent, and nothing new (no included_meta, no notice_chars).
    assert.deepEqual(Object.keys(body).sort(),
      ['context', 'included_ids', 'notice_budget', 'ok', 'receipt_id', 'status']);
    assert.deepEqual(ops, ['recordMemoryInjection'], 'the selection is dispatched once, and nothing else yet');

    // The response's own `finish` is the terminal observation; later events add nothing.
    res.emit('finish');
    res.emit('close');
    res.emit('error');
    assert.deepEqual(ops, ['recordMemoryInjection', 'markMemoryInjectionDelivery'], 'exactly one settlement');

    const page = store.listInjections({});
    assert.equal(page.rows.length, 1, 'exactly one row for one injection');
    assert.equal(page.next_cursor, null);
    const row = page.rows[0];
    assert.equal(row.receipt_id, body.receipt_id);
    assert.equal(row.session_id, SESSION.id);
    assert.equal(row.prompt_id, 'turn-7', 'the provider turn key the caller passed to prepare()');
    assert.equal(row.client, 'claude');
    assert.equal(row.arm, 'inject');
    assert.equal(row.outcome, 'delivered');
    assert.equal(row.carrier_stage, 'http_finish');
    assert.deepEqual(row.note_ids, ['note-1', 'note-2'], 'the ids in the order they were selected');
    assert.deepEqual(row.ranks, [1, 2], 'ranks aligned index-for-index with the ids');
    assert.deepEqual(row.scores, [0.91, 0.5], 'scores aligned index-for-index with the ids');
    // The retrieval provenance is stored aligned with the ids too — and it carries ONLY the
    // three bounded fields. The note's own `query` text is not among them.
    assert.deepEqual(row.provenance, [
      { leg: 'planned', query_index: 1, query_rank: 3 },
      { leg: 'lexical', query_index: null, query_rank: 7 },
    ], 'the provenance is aligned with the ids and holds no query text');
    assert.equal(row.provenance.some((entry) => entry && 'query' in entry), false, 'no provenance entry carries a query');
    assert.equal(row.notice_chars, renderMemoryNotice(context).length, 'the rendered notice length');
    assert.ok(row.job_kind === null || JOB_FAMILIES.includes(row.job_kind), `job_kind is a closed family: ${row.job_kind}`);
    assert.ok(Number.isSafeInteger(row.elapsed_ms) && row.elapsed_ms >= 0, 'a monotonic elapsed time');
    assert.equal(row.updated_at_ms >= row.at_ms, true);

    // ── The privacy meta-test ───────────────────────────────────────────────────────────
    // Columns are ENUMERATED from the schema, never from a literal list: a future column is covered
    // by this assertion the moment it exists.
    const columns = columnsOf(db, 'memory_injections');
    assert.ok(columns.length >= 16, `the ledger schema is present (${columns.length} columns)`);
    for (const column of columns) {
      const value = row[column];
      assert.equal(
        String(value === null || value === undefined ? '' : value).includes(MARKER), false,
        `the marker must not appear in column ${column}`,
      );
    }
    // The whole stored table, not just the returned row: a marker anywhere in it would fail.
    assert.equal(JSON.stringify(db.prepare('SELECT * FROM memory_injections').all()).includes(MARKER), false,
      'the marker appears nowhere in memory_injections');
    // And nothing on the diagnostic ring: the selection row keeps its own four fields, and the
    // attempt row is content-free.
    assert.equal(JSON.stringify(diagnostics).includes(MARKER), false, 'the marker appears in no session_diagnostics row');
    const deliveryRows = diagnostics.filter((entry) => entry.kind === api.DELIVERY_DIAGNOSTIC);
    assert.deepEqual(deliveryRows.map((entry) => entry.details), [
      { outcome: 'selected', receipt_id: body.receipt_id, included: 2, carrier_stage: 'selected' },
      { outcome: 'delivered', receipt_id: body.receipt_id, included: 2, carrier_stage: 'http_finish' },
    ], 'the diagnostic row is unchanged, beside the new ledger');
  });
});

// ── The failed stage, and the row that never settles ─────────────────────────────────────
test('a failed carrier stage records failed; an unsettled receipt stays selected', async () => {
  await withDb(async (db) => {
    const { store, transport } = ledgerTransport(db);
    api.configure({
      getSession: (id) => (id === SESSION.id ? SESSION : null),
      findLiveSessionByAnyId: () => null,
      getRepositoryIdentity: () => '/repo/ctm',
      recordSessionDiagnostic: () => {},
      recall: () => ({ status: 'ok', prompt_context: 'c', included_ids: ['note-1'] }),
      injectionTransport: transport,
    });
    const turn = (promptId) => ({
      ctm_session_id: SESSION.id, provider_session_id: 'prov-1', process_generation: 7,
      client: 'claude', prompt: 'p', prompt_id: promptId,
    });

    const first = await postContext(turn('turn-a'));
    first.res.emit('close');
    const firstRow = store.listInjections({}).rows.find((row) => row.receipt_id === first.body.receipt_id);
    assert.equal(firstRow.outcome, 'failed', 'a response that closed before finishing is failed');
    assert.equal(firstRow.carrier_stage, 'http_closed', 'and names the stage that settled it');

    const second = await postContext(turn('turn-b'));
    const rows = store.listInjections({}).rows;
    assert.equal(rows.length, 2, 'a second turn writes its own row');
    const stillSelected = rows.find((row) => row.receipt_id === second.body.receipt_id);
    assert.equal(stillSelected.outcome, 'selected', 'a receipt with no later outcome stays selected');
    assert.equal(stillSelected.carrier_stage, 'selected');
    assert.equal(stillSelected.updated_at_ms, stillSelected.at_ms);
  });
});

// ── A throwing store is reported, the notice still arrives ───────────────────────────────
test('a store that throws is reported and the prompt still receives its notice', async () => {
  await withDb(async (db) => {
    assert.ok(db, 'the fixture opened a handle it will close');
    api.configure({
      getSession: (id) => (id === SESSION.id ? SESSION : null),
      findLiveSessionByAnyId: () => null,
      getRepositoryIdentity: () => '/repo/ctm',
      recordSessionDiagnostic: () => {},
      recall: () => ({ status: 'ok', prompt_context: 'the recalled text', included_ids: ['note-1'] }),
      // The transport the api module is handed REJECTS, the way a store that cannot reach its handle
      // does. It may never fail the turn or delay the response.
      injectionTransport: () => { throw new Error('injection store unavailable'); },
    });
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => { errors.push(args.map(String).join(' ')); };
    try {
      const { res, body } = await postContext({
        ctm_session_id: SESSION.id, provider_session_id: 'prov-1', process_generation: 7,
        client: 'claude', prompt: 'p', prompt_id: 'turn-1',
      });
      assert.equal(res.status, 200, 'the failing ledger never fails the request');
      assert.equal(body.status, 'ok');
      assert.equal(body.context, 'the recalled text', 'the prompt still receives its notice');
      res.emit('finish');
    } finally {
      console.error = originalError;
    }
    assert.ok(
      errors.some((line) => line.includes('reason=injection_ledger_write_failed')),
      `the failure is reported with a fixed reason code: ${JSON.stringify(errors)}`,
    );
    // A fixed reason code only: no id, no payload, no error text.
    assert.equal(errors.join('\n').includes('injection store unavailable'), false, 'the store error text is not logged');
  });
});

// ── Retention rides the insert ───────────────────────────────────────────────────────────
test('rows older than 90 days are pruned on insert', async () => {
  await withDb((db) => {
    const store = createMemoryInjectionsStore({ getDb: () => db, now: () => CLOCK });
    // One row just inside the window, one far outside it.
    store.recordInjection(fixtureRow('keeper', CLOCK - 89 * DAY_MS));
    store.recordInjection(fixtureRow('expired', CLOCK - (DEFAULT_RETENTION_DAYS + 10) * DAY_MS));
    let ids = db.prepare('SELECT receipt_id FROM memory_injections ORDER BY at_ms').all().map((r) => r.receipt_id);
    assert.deepEqual(ids, ['keeper'], `only rows inside the ${DEFAULT_RETENTION_DAYS}-day window survive: ${ids.join(', ')}`);
    // And a fresh insert keeps pruning: a row planted directly (as an older process would have left
    // it) is swept by the next write.
    db.prepare(`INSERT INTO memory_injections (receipt_id, session_id, prompt_id, client, arm, outcome, carrier_stage, job_kind, note_ids_json, ranks_json, scores_json, notice_chars, elapsed_ms, holdout_u, at_ms, updated_at_ms)
                VALUES ('planted', 'sess-1', '', 'claude', 'inject', 'selected', 'selected', NULL, '[]', '[]', '[]', 0, NULL, NULL, ?, ?)`)
      .run(CLOCK - 400 * DAY_MS, CLOCK - 400 * DAY_MS);
    store.recordInjection(fixtureRow('fresh', CLOCK));
    ids = db.prepare('SELECT receipt_id FROM memory_injections ORDER BY at_ms').all().map((r) => r.receipt_id);
    assert.deepEqual(ids, ['keeper', 'fresh'], `the planted 400-day-old row is pruned: ${ids.join(', ')}`);
  });
});

// ── The session delete sweeps the ledger ─────────────────────────────────────────────────
test('deleting a CTM session removes its memory_injections rows', async () => {
  await withDb((db) => {
    db.exec("CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT DEFAULT '')");
    db.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run('sess-1');
    const now = Date.now();
    const store = createMemoryInjectionsStore({ getDb: () => db, now: () => now });
    for (const [index, receiptId] of ['r1', 'r2'].entries()) {
      store.recordInjection(fixtureRow(receiptId, now - 10 + index, {
        outcome: 'delivered', carrier_stage: 'http_finish', note_ids: ['note-1'], ranks: [1], scores: [0.5], notice_chars: 40,
      }));
    }
    // Another session's row must survive the sweep of `sess-1`.
    store.recordInjection(fixtureRow('other', now - 5, {
      session_id: 'sess-2', outcome: 'delivered', carrier_stage: 'http_finish',
      note_ids: ['note-2'], ranks: [1], scores: [0.4], notice_chars: 20,
    }));
    assert.equal(store.listInjections({}).rows.length, 3);
    // Degenerate single-file fixture: the saga documents that all three handles may be the SAME one.
    const jsonlPaths = runDeleteCtmSessionSaga({ core: db, firehose: db, telemetry: db, ctmSessionId: 'sess-1' });
    assert.deepEqual(jsonlPaths, []);
    const remaining = db.prepare('SELECT receipt_id FROM memory_injections').all().map((r) => r.receipt_id);
    assert.deepEqual(remaining, ['other'], 'only the deleted session is swept');
  });
});

// ── Store-level contracts ───────────────────────────────────────────────────────────────────────
test('recordInjection: INSERT OR IGNORE, arrays aligned and capped, caller text ignored', async () => {
  await withDb((db) => {
    const store = createMemoryInjectionsStore({ getDb: () => db, now: () => SMALL_CLOCK });
    const ids = Array.from({ length: MAX_NOTES + 5 }, (_, i) => `note-${i}`);
    const ranks = Array.from({ length: MAX_NOTES + 5 }, (_, i) => i + 1);
    const scores = Array.from({ length: MAX_NOTES + 5 }, (_, i) => i / 100);
    store.recordInjection(fixtureRow('r1', 1000, {
      note_ids: ids, ranks, scores, notice_chars: 10,
      // A caller field carrying text is IGNORED: there is no column for it.
      prompt: 'PRIVATE-PROMPT-TEXT', query: 'PRIVATE-QUERY', note_text: 'PRIVATE-NOTE',
    }));
    // A replayed observation is a no-op on the receipt's own key.
    store.recordInjection(fixtureRow('r1', 5000, {
      arm: 'shadow', outcome: 'failed', note_ids: ['tampered'], ranks: [9], scores: [9], notice_chars: 999,
    }));
    const rows = store.listInjections({}).rows;
    assert.equal(rows.length, 1, 'the receipt id is the primary key');
    assert.equal(rows[0].arm, 'inject', 'the first write stands');
    assert.equal(rows[0].notice_chars, 10);
    assert.equal(rows[0].note_ids.length, MAX_NOTES, 'ids are capped at 20');
    assert.deepEqual(rows[0].ranks, ranks.slice(0, MAX_NOTES), 'ranks stay aligned with the ids');
    assert.deepEqual(rows[0].scores, scores.slice(0, MAX_NOTES));
    assert.equal(JSON.stringify(rows[0]).includes('PRIVATE'), false, 'no caller text is persisted');
    // A missing rank/score for a KNOWN id is stored as null, never dropped (which would misalign).
    store.recordInjection(fixtureRow('r2', 2000, { note_ids: ['a', 'b'], ranks: [3], scores: [] }));
    const r2 = store.listInjections({}).rows.find((row) => row.receipt_id === 'r2');
    assert.deepEqual(r2.note_ids, ['a', 'b']);
    assert.deepEqual(r2.ranks, [3, null]);
    assert.deepEqual(r2.scores, [null, null]);
    // A malformed id list (a non-string id) is refused outright rather than stored misaligned.
    assert.equal(store.recordInjection(fixtureRow('r3', 3000, { note_ids: ['ok', 7] })), 0);
    // And a row with no receipt, session or client is not written.
    assert.equal(store.recordInjection({ session_id: 'sess-1', client: 'claude' }), 0);
    assert.equal(store.recordInjection({ receipt_id: 'r4', client: 'claude' }), 0);
    assert.equal(store.listInjections({}).rows.length, 2);
  });
});

// ── The retrieval provenance column (v87) ────────────────────────────────────────────────
test('recordInjection: the retrieval provenance is stored, aligned, bounded and query-free', async () => {
  const MARKER = 'PRIVATE-PROVENANCE-QUERY-3d19';
  await withDb((db) => {
    const store = createMemoryInjectionsStore({ getDb: () => db, now: () => SMALL_CLOCK });
    store.recordInjection(fixtureRow('prov-1', 1000, {
      note_ids: ['n1', 'n2', 'n3'],
      ranks: [1, 2, 3],
      scores: [0.9, 0.5, 0.1],
      provenance: [
        { leg: 'planned', query_index: 0, query_rank: 2, query: `FIRST ${MARKER}` },
        null,
        // A hostile entry: an unknown leg, a negative index, a zero rank and an extra text field — all
        // refused field by field, never coerced, and the extra field is not read at all.
        { leg: 'telepathy', query_index: -4, query_rank: 0, query: `THIRD ${MARKER}`, text: MARKER },
      ],
    }));
    const row = store.listInjections({}).rows.find((entry) => entry.receipt_id === 'prov-1');
    assert.deepEqual(row.provenance, [
      { leg: 'planned', query_index: 0, query_rank: 2 },
      null,
      null,
    ], 'aligned with the ids; an entry whose every field is refused is null, never invented');
    // The stored column is a JSON array and it carries NO query text anywhere.
    assert.equal(typeof row.provenance_json, 'string');
    assert.equal(row.provenance_json.includes(MARKER), false, 'no query text reaches the column');
    assert.equal(row.provenance_json.includes('query"'), false, 'no entry grows a query field');
    assert.equal(JSON.stringify(db.prepare('SELECT * FROM memory_injections').all()).includes(MARKER), false);

    // A missing provenance entry for a KNOWN id is null IN PLACE (never dropped, which would misalign).
    store.recordInjection(fixtureRow('prov-2', 2000, { note_ids: ['a', 'b'], provenance: [{ leg: 'standing', query_index: null, query_rank: null }] }));
    const r2 = store.listInjections({}).rows.find((entry) => entry.receipt_id === 'prov-2');
    assert.deepEqual(r2.provenance, [{ leg: 'standing', query_index: null, query_rank: null }, null]);
    // A non-array provenance is ignored wholesale, exactly like ranks/scores.
    store.recordInjection(fixtureRow('prov-3', 3000, { note_ids: ['a'], provenance: 'nope' }));
    assert.deepEqual(store.listInjections({}).rows.find((entry) => entry.receipt_id === 'prov-3').provenance, [null]);
  });
});

test('markDelivery: settles only while selected, and an unknown receipt is a no-op', async () => {
  await withDb((db) => {
    const store = createMemoryInjectionsStore({ getDb: () => db, now: () => SMALL_CLOCK });
    store.recordInjection(fixtureRow('r1', 1000, { note_ids: ['a'], ranks: [1], scores: [0.5], notice_chars: 7 }));
    assert.equal(store.markDelivery('nope', 'delivered', 'http_finish', 1500), 0, 'an unknown receipt writes nothing');
    assert.equal(store.markDelivery('r1', 'withheld', 'http_finish', 1500), 0, 'only the two terminal outcomes settle');
    assert.equal(store.markDelivery('r1', 'delivered', 'http_finish', 1500), 1);
    const settled = store.listInjections({}).rows[0];
    assert.equal(settled.outcome, 'delivered');
    assert.equal(settled.carrier_stage, 'http_finish');
    assert.equal(settled.updated_at_ms, 1500);
    // A second, contradictory settlement can never overwrite the first.
    assert.equal(store.markDelivery('r1', 'failed', 'http_closed', 2000), 0, 'a settled receipt is not re-settled');
    assert.equal(store.listInjections({}).rows[0].outcome, 'delivered');
  });
});

test('listInjections: orders by (at_ms, receipt_id), clamps the limit, pages with an opaque cursor', async () => {
  await withDb((db) => {
    const store = createMemoryInjectionsStore({ getDb: () => db, now: () => SMALL_CLOCK });
    store.recordInjection(fixtureRow('b', 100));
    store.recordInjection(fixtureRow('a', 100)); // same instant: the receipt id breaks the tie
    store.recordInjection(fixtureRow('c', 200));
    store.recordInjection(fixtureRow('d', 300));
    assert.deepEqual(store.listInjections({}).rows.map((r) => r.receipt_id), ['a', 'b', 'c', 'd']);
    // since_ms is inclusive.
    assert.deepEqual(store.listInjections({ since_ms: 200 }).rows.map((r) => r.receipt_id), ['c', 'd']);
    // limit is clamped to 1..200.
    assert.equal(store.listInjections({ limit: 2 }).rows.length, 2);
    assert.equal(store.listInjections({ limit: 0 }).rows.length, 1, 'a 0 limit clamps up to 1');
    assert.equal(store.listInjections({ limit: 10_000 }).rows.length, 4, 'a huge limit is bounded, not an error');
    // The cursor resumes exactly after the last row of the previous page.
    const first = store.listInjections({ limit: 2 });
    assert.notEqual(first.next_cursor, null);
    const second = store.listInjections({ limit: 2, cursor: first.next_cursor });
    assert.deepEqual(second.rows.map((r) => r.receipt_id), ['c', 'd']);
    assert.notEqual(second.next_cursor, null, 'a full page always offers a next cursor');
    assert.deepEqual(store.listInjections({ limit: 2, cursor: second.next_cursor }).rows, []);
    // The cursor is opaque: an unparseable one resumes from the beginning rather than erroring.
    assert.deepEqual(store.listInjections({ limit: 2, cursor: 'not-a-cursor' }).rows.map((r) => r.receipt_id), ['a', 'b']);
  });
});

// ── Wiring assertions (registration, not behaviour) ──────────────────────────────────────────────
test('wiring: the ledger table is registered, classified and reachable as two owner ops', () => {
  assert.equal(TABLE_DOMAINS.memory_injections, 'firehose', 'classified beside turn_routes');
  assert.ok(SCHEMA_SOURCE_FILES.includes('lib/migrations/v76-memory-injections.js'), 'a schema source file');
  const initSource = fs.readFileSync(path.resolve(__dirname, '..', 'db', 'init', '02.js'), 'utf8');
  for (const name of ['recordMemoryInjection', 'markMemoryInjectionDelivery']) {
    const occurrences = initSource.split(name).length - 1;
    assert.ok(occurrences >= 2, `${name} is declared in DB_OWNER_MUTATION_ACTIONS and exported (saw ${occurrences})`);
  }
});

// ── withheld-only and zero-note rows ────────
// A turn that injected NOTHING (empty / declined / no-candidate) still had candidates the planner or
// verifier WITHHELD. Those bounded ids reach CTM on the ATTEMPT record's `shadow_ids`; the attempt sink
// writes them as a SHADOW-ONLY ledger row — keyed by the turn itself, since the turn minted no receipt —
// so the judge still scores them. The withheld-only row is written when the turn has shadow ids, a turn
// key and a session; the zero-note row is written when it has a zero-note status, a turn
// key and a session. These cases pin only what still writes NOTHING: no turn key, no session, or an
// out-of-scope status.
//
// ── recalled turns: nothing injected or withheld ─
// A RECALLED turn that injected nothing AND withheld nothing — status `empty` (a no-candidate turn, or a
// planner DECLINE, which arrives as `status:'empty'` + reason `planner_declined`) or `degraded` — also
// gets a SHADOW-ONLY row, here with `note_ids: []`, so the judge's need-first label can see it. The
// status set is the code's own names (`ZERO_NOTE_TURN_STATUSES` in lib/api/agent-memory.js). `refused`
// (scope safety) and `skipped` (a machine turn — the turn gate's question) are deliberately NOT covered.
// The store-level acceptance cases live here: one zero-note row, a replay
// is one row (INSERT OR IGNORE), and listDeliveredNoteIds excludes it.
test('an empty turn with shadow_ids writes ONE shadow-only row; a replay is a no-op', async () => {
  await withDb(async (db) => {
    const { store, ops, transport } = ledgerTransport(db);
    api.configure({
      recordSessionDiagnostic: () => {},
      injectionTransport: transport,
    });
    // The record the broker's attempt lane hands over for an empty turn (shape pinned by the broker unit
    // test): status 'empty' (never 'selected'), a turn key, the withheld ids, and the plan observation.
    const record = {
      session_id: 'sess-1',
      status: 'empty',
      reason: 'no_candidates',
      client: 'claude',
      included: 0,
      receipt_id: null,
      elapsed_ms: 5,
      observation: { plan_outcome: 'planned', planner_ms: 12 },
      backend_codes: ['no_candidates'],
      shadow_ids: ['r-1', 'r-2'],
      prompt_id: 'turn-9',
    };
    api.reportAttemptDiagnostic(record);
    assert.deepEqual(ops, ['recordMemoryInjection'], 'exactly one shadow-only selection is dispatched');

    const rows = store.listInjections({}).rows;
    assert.equal(rows.length, 1, 'exactly one row');
    const row = rows[0];
    assert.equal(row.receipt_id, api.shadowOnlyReceiptId('sess-1', 'turn-9'), 'keyed by the turn itself');
    assert.equal(row.receipt_id.startsWith('sh-'), true);
    assert.equal(row.session_id, 'sess-1');
    assert.equal(row.prompt_id, 'turn-9');
    assert.equal(row.client, 'claude');
    assert.equal(row.arm, 'shadow', 'a shadow-only row, never the inject arm');
    assert.equal(row.outcome, 'selected');
    assert.deepEqual(row.note_ids, ['r-1', 'r-2'], 'the withheld ids, in order');
    assert.deepEqual(row.ranks, [null, null], 'a shadow row carries no per-note rank');
    assert.deepEqual(row.scores, [null, null], '…nor score');
    assert.equal(row.notice_chars, 0, 'nothing was rendered');
    assert.equal(row.plan_outcome, 'planned');
    assert.equal(row.planner_ms, 12);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_injections WHERE receipt_id LIKE '%#shadow'").get().n, 0,
      'a shadow row never spawns a sibling');

    // Replay: the SAME turn maps to the SAME receipt, so INSERT OR IGNORE stacks no second row.
    api.reportAttemptDiagnostic(record);
    assert.equal(store.listInjections({}).rows.length, 1, 'a replayed turn writes no second row');
  });
});

test('no turn key, no session, a refused or a skipped turn writes nothing at all', async () => {
  await withDb(async (db) => {
    const { store, ops, transport } = ledgerTransport(db);
    api.configure({
      recordSessionDiagnostic: () => {},
      injectionTransport: transport,
    });
    const base = {
      session_id: 'sess-1', status: 'empty', reason: 'no_candidates', client: 'claude',
      included: 0, receipt_id: null, elapsed_ms: 1, observation: null, backend_codes: [],
    };
    // CHANGED: the two former "no shadow_ids" cases are gone — status `empty` + a turn key
    // + no shadow ids now correctly writes ONE zero-note row. What remains here is every
    // path that still writes NOTHING.
    // A withheld-id turn with NO turn key still writes nothing (the row is keyed by the turn itself).
    api.reportAttemptDiagnostic({ ...base, prompt_id: '', shadow_ids: ['r-1'] });   // empty turn key
    api.reportAttemptDiagnostic({ ...base, shadow_ids: ['r-1'] });                  // absent turn key
    // ADDED: the zero-note path also requires a turn key.
    api.reportAttemptDiagnostic({ ...base, prompt_id: '' });                        // empty turn key, no ids
    api.reportAttemptDiagnostic({ ...base, prompt_id: undefined });                 // absent turn key, no ids
    // ADDED: no session — the ledger's own NOT-NULL boundary refuses the row.
    api.reportAttemptDiagnostic({ ...base, session_id: '', prompt_id: 'turn-9' });
    api.reportAttemptDiagnostic({ ...base, session_id: undefined, prompt_id: 'turn-9' });
    // ADDED: an out-of-scope status is never a zero-note row — a refusal is scope safety and a
    // machine turn is the turn gate's question (both would still reach the diagnostic ring, never here).
    api.reportAttemptDiagnostic({ ...base, status: 'refused', reason: 'caller_unresolved', prompt_id: 'turn-9' });
    api.reportAttemptDiagnostic({ ...base, status: 'skipped', reason: 'machine_turn', prompt_id: 'turn-9' });
    assert.deepEqual(ops, [], 'nothing is dispatched without a zero-note status AND a turn key AND a session');
    assert.equal(store.listInjections({}).rows.length, 0);
  });
});

test('a zero-note recalled turn (empty, a planner decline, or degraded) writes ONE shadow-only row with empty note_ids', async () => {
  await withDb(async (db) => {
    const { store, ops, transport } = ledgerTransport(db);
    api.configure({
      recordSessionDiagnostic: () => {},
      injectionTransport: transport,
    });
    const base = {
      session_id: 'sess-z', client: 'claude', included: 0, receipt_id: null,
      elapsed_ms: 2, observation: null, backend_codes: [],
    };
    // The three shapes the attempt lane hands over for a zero-note turn: a no-candidate `empty`, a
    // planner DECLINE (the code spells it `empty` + observation.plan_outcome `declined`), and a
    // `degraded` recall. Each carries a turn key and NO shadow ids.
    const cases = [
      { prompt_id: 'turn-a', status: 'empty', reason: 'no_candidates' },
      { prompt_id: 'turn-b', status: 'empty', reason: 'planner_declined', observation: { plan_outcome: 'declined', planner_ms: 0 } },
      { prompt_id: 'turn-c', status: 'degraded', reason: 'recall_degraded' },
    ];
    for (const c of cases) api.reportAttemptDiagnostic({ ...base, ...c });
    assert.deepEqual(ops, ['recordMemoryInjection', 'recordMemoryInjection', 'recordMemoryInjection'],
      'each zero-note turn dispatches exactly one shadow-only selection');

    const rows = store.listInjections({}).rows;
    assert.equal(rows.length, 3, 'one zero-note row per turn — never a sibling');
    for (const c of cases) {
      const row = rows.find((r) => r.prompt_id === c.prompt_id);
      assert.ok(row, `a row exists for ${c.prompt_id}`);
      assert.equal(row.receipt_id, api.shadowOnlyReceiptId('sess-z', c.prompt_id), 'keyed by the turn itself');
      assert.equal(row.receipt_id.startsWith('sh-'), true);
      assert.equal(row.session_id, 'sess-z');
      assert.equal(row.client, 'claude');
      assert.equal(row.arm, 'shadow', 'a shadow-only row, never the inject arm');
      assert.equal(row.outcome, 'selected');
      assert.deepEqual(row.note_ids, [], 'a zero-note row holds no note ids');
      assert.deepEqual(row.ranks, []);
      assert.deepEqual(row.scores, []);
      assert.equal(row.notice_chars, 0, 'nothing was rendered');
    }
    // A planner decline's own plan telemetry rides the row, exactly as the withheld-only path carries it.
    const declined = rows.find((r) => r.prompt_id === 'turn-b');
    assert.equal(declined.plan_outcome, 'declined');
    assert.equal(declined.planner_ms, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_injections WHERE receipt_id LIKE '%#shadow'").get().n, 0,
      'a shadow row never spawns a sibling');
  });
});

test('replaying the same zero-note turn is a no-op (same receipt key, one row)', async () => {
  await withDb(async (db) => {
    const { store, ops, transport } = ledgerTransport(db);
    api.configure({
      recordSessionDiagnostic: () => {},
      injectionTransport: transport,
    });
    const record = {
      session_id: 'sess-z', status: 'empty', reason: 'no_candidates', client: 'claude',
      included: 0, receipt_id: null, elapsed_ms: 1, observation: null, backend_codes: [], prompt_id: 'turn-replay',
    };
    api.reportAttemptDiagnostic(record);
    api.reportAttemptDiagnostic(record);
    assert.deepEqual(ops, ['recordMemoryInjection', 'recordMemoryInjection'],
      'each attempt dispatches — the STORE, not the sink, dedupes');
    const rows = store.listInjections({}).rows;
    assert.equal(rows.length, 1, 'a replayed turn stacks no second row');
    assert.equal(rows[0].receipt_id, api.shadowOnlyReceiptId('sess-z', 'turn-replay'), 'the same turn-derived key');
  });
});

test('listDeliveredNoteIds returns only delivered inject ids — a zero-note shadow row never enters the no-repeat window', async () => {
  await withDb(async (db) => {
    const { store, ops, transport } = ledgerTransport(db);
    api.configure({
      recordSessionDiagnostic: () => {},
      injectionTransport: transport,
    });
    // A zero-note shadow row for the session (nothing was delivered, so nothing may be excluded) …
    api.reportAttemptDiagnostic({
      session_id: 'sess-z', status: 'empty', reason: 'no_candidates', client: 'claude',
      included: 0, receipt_id: null, elapsed_ms: 1, observation: null, backend_codes: [], prompt_id: 'turn-z',
    });
    assert.deepEqual(ops, ['recordMemoryInjection']);
    // … and a DELIVERED inject row for the SAME session, through the production select-then-settle path.
    store.recordInjection({
      receipt_id: 'rcpt-delivered', session_id: 'sess-z', prompt_id: 'turn-z', client: 'claude',
      arm: 'inject', outcome: 'selected', carrier_stage: 'selected',
      note_ids: ['n-delivered'], ranks: [1], scores: [1], notice_chars: 10, at_ms: Date.now(),
    });
    store.markDelivery('rcpt-delivered', 'delivered', 'http_finish', Date.now());

    const delivered = store.listDeliveredNoteIds({ session_id: 'sess-z', since_ms: 0 });
    assert.deepEqual(delivered, ['n-delivered'],
      'only the delivered inject id is returned; the zero-note shadow row is never excluded');
  });
});

// ── The bounded in-context window read ─────────────────────────────────────────────────
// The turn route (lib/api/agent-memory-injections.js#handleInjectionTurn) credits a note the agent
// ALREADY had in its uncompacted context by asking this store for the ids delivered in
// [compaction, turn.at_ms). That window needs an EXCLUSIVE upper bound the no-repeat read never had.
// The bound is ADDITIVE: a caller that omits `until_ms` sees exactly today's answer.
test('listDeliveredNoteIds honours an EXCLUSIVE upper bound (until_ms)', async () => {
  await withDb((db) => {
    const store = createMemoryInjectionsStore({ getDb: () => db, now: () => SMALL_CLOCK });
    const deliver = (receiptId, atMs, noteIds, sessionId = 'sess-w') => {
      store.recordInjection({
        receipt_id: receiptId, session_id: sessionId, prompt_id: 'p', client: 'claude',
        arm: 'inject', outcome: 'selected', carrier_stage: 'selected',
        note_ids: noteIds, ranks: [], scores: [], notice_chars: 0, at_ms: atMs,
      });
      store.markDelivery(receiptId, 'delivered', 'http_finish', atMs);
    };
    deliver('r1', 100, ['n-old']);
    deliver('r2', 200, ['n-mid']);
    deliver('r3', 300, ['n-new']);
    // NOT deliveries: another arm, and another session — neither may enter the window.
    store.recordInjection({
      receipt_id: 'r-shadow', session_id: 'sess-w', prompt_id: 'p', client: 'claude',
      arm: 'shadow', outcome: 'delivered', carrier_stage: 'delivered', note_ids: ['n-shadow'],
      ranks: [], scores: [], notice_chars: 0, at_ms: 250,
    });
    deliver('r-other', 250, ['n-other'], 'sess-other');

    // The window is [from_ms, until_ms): the row AT until_ms is EXCLUDED, the row AT from_ms INCLUDED.
    assert.deepEqual(store.listDeliveredNoteIds({ session_id: 'sess-w', since_ms: 0, until_ms: 300 }), ['n-mid', 'n-old']);
    assert.deepEqual(store.listDeliveredNoteIds({ session_id: 'sess-w', since_ms: 200, until_ms: 300 }), ['n-mid']);
    assert.deepEqual(store.listDeliveredNoteIds({ session_id: 'sess-w', since_ms: 0, until_ms: 100 }), [],
      'the row AT until_ms is exclusive');
    // No upper bound is today's read, byte for byte: every delivered row, newest first.
    assert.deepEqual(store.listDeliveredNoteIds({ session_id: 'sess-w', since_ms: 0 }), ['n-new', 'n-mid', 'n-old']);
  });
});

test('the window read is most-recent-first, deduped and capped at the caller limit', async () => {
  await withDb((db) => {
    const store = createMemoryInjectionsStore({ getDb: () => db, now: () => SMALL_CLOCK });
    const deliver = (receiptId, atMs, noteIds) => {
      store.recordInjection({
        receipt_id: receiptId, session_id: 'sess-c', prompt_id: 'p', client: 'claude',
        arm: 'inject', outcome: 'selected', carrier_stage: 'selected',
        note_ids: noteIds, ranks: [], scores: [], notice_chars: 0, at_ms: atMs,
      });
      store.markDelivery(receiptId, 'delivered', 'http_finish', atMs);
    };
    for (let i = 0; i < 12; i += 1) deliver(`rc${i}`, 10 + i * 10, [`n-${i}`]);
    // A repeated id (twice inside one row AND again in a newer row) is returned exactly once.
    deliver('rc-dup', 125, ['n-11', 'n-11']);

    const windowed = store.listDeliveredNoteIds({ session_id: 'sess-c', since_ms: 0, until_ms: 1000, limit: 10 });
    assert.deepEqual(windowed, ['n-11', 'n-10', 'n-9', 'n-8', 'n-7', 'n-6', 'n-5', 'n-4', 'n-3', 'n-2'],
      'the 10 MOST RECENT distinct ids, newest first');
    assert.equal(new Set(windowed).size, windowed.length, 'deduped');
  });
});

// ── PARITY: the op's in-context ids EQUAL the store's own window read ───────────────────
// The op (lib/memory-injections-read-op.js#deliveredNoteIdsInWindow) carries its OWN copy of the
// delivered-ids predicate so the turn route can compute the in-context set off the serving thread; the
// store (listDeliveredNoteIds) is the reader of record the no-repeat window uses. This pins the two
// together on ONE seeded fixture: a differing bound, ordering or dedup rule makes the op's
// `in_context_ids` and the store's window read disagree, so the two cannot drift apart unnoticed.
test("parity: the op's in_context_ids equal listDeliveredNoteIds over the same window", async () => {
  await withDb((db) => {
    const store = createMemoryInjectionsStore({ getDb: () => db, now: () => SMALL_CLOCK });
    // The runtime-events table the op seeks for the compaction bound (lib/domain-schema-init.js's shape).
    db.exec(`CREATE TABLE IF NOT EXISTS ctm_runtime_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    )`);
    const deliver = (receiptId, atMs, noteIds) => {
      store.recordInjection({
        receipt_id: receiptId, session_id: 'sess-p', prompt_id: 'p', client: 'claude',
        arm: 'inject', outcome: 'selected', carrier_stage: 'selected',
        note_ids: noteIds, ranks: [], scores: [], notice_chars: 0, at_ms: atMs,
      });
      store.markDelivery(receiptId, 'delivered', 'http_finish', atMs);
    };
    const TURN_MS = 1000;
    const COMPACTION_MS = 200;
    // A delivery BEFORE the compaction, two inside [c, t), the turn's OWN row at t, and a shadow-arm
    // row inside the window — the op and the store must agree on every one of them.
    deliver('p-before', 100, ['n-before']);
    deliver('p-in-1', 300, ['n-a']);
    deliver('p-in-2', 700, ['n-b', 'n-a']);
    deliver('p-turn', TURN_MS, ['n-turn']);
    store.recordInjection({
      receipt_id: 'p-shadow', session_id: 'sess-p', prompt_id: 'p', client: 'claude',
      arm: 'shadow', outcome: 'delivered', carrier_stage: 'delivered', note_ids: ['n-shadow'],
      ranks: [], scores: [], notice_chars: 0, at_ms: 500,
    });
    db.prepare("INSERT INTO ctm_runtime_events (ctm_session_id, event_type, created_at_ms) VALUES (?, 'context_compacted', ?)")
      .run('sess-p', COMPACTION_MS);

    // Fix: the op takes the runtime-events handle as its THIRD argument. Here the fixture is
    // the single-file topology (both tables on `db`), so the ledger handle is passed for both.
    const op = readMemoryInjectionsFromDb(db, { kind: 'row', receiptId: 'p-turn', dbPath: 'task-manager.db' }, db);
    assert.equal(op.status, 'ok');
    assert.equal(op.in_context_error, null, 'a readable runtime-events read carries no closed code');
    const storeIds = store.listDeliveredNoteIds({ session_id: 'sess-p', since_ms: COMPACTION_MS, until_ms: TURN_MS, limit: 10 });
    assert.deepEqual(op.in_context_ids, storeIds, 'the op predicate and the store predicate agree');
    assert.deepEqual(op.in_context_ids, ['n-b', 'n-a'], 'newest first, deduped, half-open [c, t)');
  });
});
