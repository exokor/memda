'use strict';
// @test-inputs: ../lib/migrations/v85-memory-injection-plan.js ../lib/migrations/v87-memory-injection-provenance.js ../lib/migrations/v99-memory-injection-verifier-labels.js ../lib/migrations/v100-memory-injection-stage-timing.js ../lib/migrations/v76-memory-injections.js ../lib/storage/memory-injections-store.js ../lib/api/agent-memory.js ../lib/agent-memory-plan-fields.js ../lib/db-schema-source-files.js ../lib/agent-memory-broker.js

// The injection LEDGER's PLAN
// telemetry — the two columns v85 adds, the writer that fills them, and the holdout's shadow sibling.
//
// Obligations under test:
//   Every injection row written after the migration carries a non-null `plan_outcome` when the
//          payload named one (an unknown code is NULL, never coerced).
//   A holdout turn's payload (the R ids in `shadow_ids`) writes the delivered `arm='inject'` row
//          AND a sibling `arm='shadow'` row holding those ids.
//   v85 adds exactly the two non-text-bearing columns: the column set of `memory_injections`
//          after the migration is v76's sixteen plus `plan_outcome` and `planner_ms`, and no new column
//          is free-form text.
//   Idempotence: the migration and the writer are re-runnable (a re-run writes nothing new).
//
// Everything runs against an isolated temp sqlite file: no live database is opened, no
// in-tree path is written, and every handle is closed in a `finally`.
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const api = require('../lib/api/agent-memory');
const { ensureMemoryInjectionPlanSchema, PLAN_COLUMNS } = require('../lib/migrations/v85-memory-injection-plan');
const { ensureMemoryInjectionProvenanceSchema, PROVENANCE_COLUMNS } = require('../lib/migrations/v87-memory-injection-provenance');
const { ensureMemoryInjectionVerifierLabelsSchema, VERIFIER_LABEL_COLUMNS } = require('../lib/migrations/v99-memory-injection-verifier-labels');
const {
  createMemoryInjectionsStore, shadowReceiptId, SHADOW_RECEIPT_SUFFIX, MAX_SHADOW_IDS, PLAN_OUTCOMES, MAX_PLANNER_MS,
} = require('../lib/storage/memory-injections-store');
const { ensureMemoryInjectionsSchema } = require('../lib/migrations/v76-memory-injections');
const { ensureMemoryInjectionStageTimingSchema, STAGE_TIMING_COLUMNS } = require('../lib/migrations/v100-memory-injection-stage-timing');
const { SCHEMA_SOURCE_FILES } = require('../lib/db-schema-source-files');
const { RECALL_LEGS, EMPTY_REASONS, boundedStageMs, boundedEmptyReason } = require('../lib/agent-memory-plan-fields');

afterEach(() => { api._resetForTest(); });

// v76's own CREATE TABLE column list — the shape v85 widens (never rebuilds). Hard-coded here so a
// silent drop from v76 FAILS this test rather than being absorbed by it.
const V76_COLUMNS = [
  'receipt_id', 'session_id', 'prompt_id', 'client', 'arm', 'outcome', 'carrier_stage', 'job_kind',
  'note_ids_json', 'ranks_json', 'scores_json', 'notice_chars', 'elapsed_ms', 'holdout_u', 'at_ms', 'updated_at_ms',
];
// The columns v85 + v87 + v99 widen it with, in the order the ensures add them (v85, then v87, then v99).
const WIDENED_COLUMNS = ['plan_outcome', 'planner_ms', 'provenance_json', 'verifier_labels_json'];
// The four columns v100 adds LAST, on the SAME handle the store's `ensureOnce` runs (v76 -> v100),
// so a store write is what makes them visible — the direct-ensure tests above stop at v99.
const STAGE_COLUMNS = ['retrieval_ms', 'verifier_ms', 'candidate_count', 'empty_reason'];

// Every fixture timestamp is "now": the store prunes rows older than its 90-day retention window on
// each write (memory-injections-store.js), so a fixture dated 1970 would be deleted by its own insert.
const AT_MS = Date.now();

async function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memory-plan-'));
  let db = null;
  try {
    db = new Database(path.join(dir, 'task-manager.db'));
    return await fn(db);
  } finally {
    try { if (db) db.close(); } catch { /* expected: a fixture handle is closed exactly once */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function columnsOf(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all();
}

// The store + the exact dispatch the production transport performs, handed to the api as its
// `injectionTransport` seam (the same shape tests-integration/memory-injections-store.test.js uses).
function ledgerTransport(db) {
  const store = createMemoryInjectionsStore({ getDb: () => db });
  const transport = (op, payload) => {
    if (op === 'recordMemoryInjection') return store.recordInjection(payload);
    if (op === 'markMemoryInjectionDelivery') return store.markDelivery(payload.receipt_id, payload.outcome, payload.carrier_stage, payload.at_ms);
    return assert.fail(`unexpected injection op ${op}`);
  };
  return { store, transport };
}

// The record the CTM delivery sink receives for one SELECTED receipt (the broker's own field list,
// ids, closed codes, counts and times only — plus the plan telemetry fields).
function selectionRecord(extra = {}) {
  return {
    receipt_id: 'rcpt-fixed-1',
    session_id: 'sess-1',
    prompt_id: 'turn-7',
    client: 'claude',
    outcome: 'selected',
    carrier_stage: 'selected',
    job_kind: 'code',
    included_ids: ['note-1', 'note-2'],
    included_meta: [{ rank: 1, score: 0.9 }, { rank: 2, score: 0.4 }],
    notice_chars: 123,
    elapsed_ms: 4,
    at: AT_MS,
    ...extra,
  };
}

// ── The migration's column set (no new text column) ──────────────────────────────────────
test('v85 adds exactly plan_outcome + planner_ms to memory_injections and no text column', async () => {
  await withDb((db) => {
    ensureMemoryInjectionsSchema({ getDb: () => db });
    const before = columnsOf(db, 'memory_injections').map((c) => c.name);
    assert.deepEqual(before, V76_COLUMNS, 'v76 owns the pre-feature column list');

    ensureMemoryInjectionPlanSchema({ getDb: () => db });
    const after = columnsOf(db, 'memory_injections');
    assert.deepEqual(after.map((c) => c.name), [...V76_COLUMNS, 'plan_outcome', 'planner_ms'],
      'v85 adds exactly the two plan columns, in order, and nothing else');
    const byName = Object.fromEntries(after.map((c) => [c.name, c.type]));
    assert.equal(byName.plan_outcome, 'TEXT', 'the plan outcome is a closed code, not free-form');
    assert.equal(byName.planner_ms, 'INTEGER', 'the planner timing is an integer');
    // No NEW column other than the two — a text column (a prompt/query/note column) can never appear.
    for (const column of PLAN_COLUMNS) assert.ok(after.some((c) => c.name === column.name), `${column.name} present`);
  });
});

test('v85 is registered as a schema source and is idempotent (a re-run writes nothing)', async () => {
  assert.ok(SCHEMA_SOURCE_FILES.includes('lib/migrations/v85-memory-injection-plan.js'), 'a schema source file');
  await withDb((db) => {
    ensureMemoryInjectionsSchema({ getDb: () => db });
    ensureMemoryInjectionPlanSchema({ getDb: () => db });
    const first = columnsOf(db, 'memory_injections').map((c) => c.name);
    // A second pass over an already-widened table must not throw and must not change the shape.
    assert.doesNotThrow(() => ensureMemoryInjectionPlanSchema({ getDb: () => db }));
    assert.deepEqual(columnsOf(db, 'memory_injections').map((c) => c.name), first);
  });
});

test('v85 leaves a database with no memory_injections table alone (v76 owns creation)', async () => {
  await withDb((db) => {
    assert.doesNotThrow(() => ensureMemoryInjectionPlanSchema({ getDb: () => db }));
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_injections'").all();
    assert.deepEqual(tables, [], 'the ensure never creates the table itself');
  });
});

// ── The v87 provenance column ────────────────────────────────────────────────────────────
test('v87 adds exactly provenance_json to memory_injections, after v76 + v85, and no text column', async () => {
  await withDb((db) => {
    ensureMemoryInjectionsSchema({ getDb: () => db });
    ensureMemoryInjectionPlanSchema({ getDb: () => db });
    const before = columnsOf(db, 'memory_injections').map((c) => c.name);
    assert.deepEqual(before, [...V76_COLUMNS, 'plan_outcome', 'planner_ms'], 'v85 landed first');

    ensureMemoryInjectionProvenanceSchema({ getDb: () => db });
    const after = columnsOf(db, 'memory_injections');
    assert.deepEqual(after.map((c) => c.name), [...V76_COLUMNS, 'plan_outcome', 'planner_ms', 'provenance_json'],
      'v87 adds exactly provenance_json, after the two plan columns, and nothing else');
    const byName = Object.fromEntries(after.map((c) => [c.name, c.type]));
    assert.equal(byName.provenance_json, 'TEXT', 'the provenance is a JSON blob, not a bare free-form string');
    for (const column of PROVENANCE_COLUMNS) assert.ok(after.some((c) => c.name === column.name), `${column.name} present`);
  });
});

test('v87 is registered as a schema source and is idempotent (a re-run writes nothing)', async () => {
  assert.ok(SCHEMA_SOURCE_FILES.includes('lib/migrations/v87-memory-injection-provenance.js'), 'a schema source file');
  await withDb((db) => {
    ensureMemoryInjectionsSchema({ getDb: () => db });
    ensureMemoryInjectionPlanSchema({ getDb: () => db });
    ensureMemoryInjectionProvenanceSchema({ getDb: () => db });
    const first = columnsOf(db, 'memory_injections').map((c) => c.name);
    assert.doesNotThrow(() => ensureMemoryInjectionProvenanceSchema({ getDb: () => db }));
    assert.deepEqual(columnsOf(db, 'memory_injections').map((c) => c.name), first);
  });
});

test('v87 leaves a database with no memory_injections table alone (v76 owns creation)', async () => {
  await withDb((db) => {
    assert.doesNotThrow(() => ensureMemoryInjectionProvenanceSchema({ getDb: () => db }));
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_injections'").all();
    assert.deepEqual(tables, [], 'the ensure never creates the table itself');
  });
});

test('the writer stores the per-note provenance aligned with the ids, bounded and query-free', async () => {
  const MARKER = 'PRIVATE-PROV-QUERY-b7e2';
  await withDb((db) => {
    const { store } = ledgerTransport(db);
    store.recordInjection({
      receipt_id: 'rcpt-prov', session_id: 'sess-1', client: 'claude', arm: 'inject', outcome: 'selected',
      note_ids: ['p1', 'p2'], ranks: [1, 2], scores: [0.8, 0.3],
      provenance: [
        { leg: 'planned', query_index: 1, query_rank: 4, query: `SECOND ${MARKER}` },
        { leg: 'not-a-leg', query_index: -1, query_rank: 0, query: `BAD ${MARKER}`, extra: MARKER },
      ],
      at_ms: AT_MS,
    });
    const row = db.prepare('SELECT provenance_json FROM memory_injections WHERE receipt_id = ?').get('rcpt-prov');
    assert.deepEqual(JSON.parse(row.provenance_json), [
      { leg: 'planned', query_index: 1, query_rank: 4 },
      null,
    ], 'every field bounded by the ONE leaf reader; an entry with nothing admissible is null');
    assert.equal(row.provenance_json.includes(MARKER), false, 'no query text reaches the column');
    // Both closed legs and the lexical one round-trip; every RECALL_LEGS name is admissible.
    for (const leg of RECALL_LEGS) {
      store.recordInjection({
        receipt_id: `rcpt-${leg}`, session_id: 'sess-1', client: 'claude', note_ids: ['n'], at_ms: AT_MS,
        provenance: [{ leg, query_index: 0, query_rank: 1 }],
      });
      const stored = db.prepare('SELECT provenance_json FROM memory_injections WHERE receipt_id = ?').get(`rcpt-${leg}`);
      assert.deepEqual(JSON.parse(stored.provenance_json), [{ leg, query_index: 0, query_rank: 1 }]);
    }
  });
});

test('the CTM delivery sink carries the provenance from the record, and the shadow row holds none', async () => {
  await withDb((db) => {
    const { transport } = ledgerTransport(db);
    api.configure({ injectionTransport: transport });
    api.reportDeliveryDiagnostic(selectionRecord({
      included_ids: ['n1', 'n2'],
      included_meta: [
        { rank: 1, score: 0.9, leg: 'planned', query_index: 1, query_rank: 3, query: 'MUST-NOT-CROSS' },
        { rank: 2, score: 0.4, leg: 'lexical', query_index: null, query_rank: 5 },
      ],
      shadow_ids: ['r-1'],
    }));
    const inject = db.prepare("SELECT provenance_json FROM memory_injections WHERE arm = 'inject'").get();
    assert.deepEqual(JSON.parse(inject.provenance_json), [
      { leg: 'planned', query_index: 1, query_rank: 3 },
      { leg: 'lexical', query_index: null, query_rank: 5 },
    ]);
    assert.equal(inject.provenance_json.includes('MUST-NOT-CROSS'), false, 'a query on the meta never crosses');
    const shadow = db.prepare("SELECT provenance_json FROM memory_injections WHERE arm = 'shadow'").get();
    assert.deepEqual(JSON.parse(shadow.provenance_json), [null], 'a shadow selection is not an injected note');
  });
});

// ── The verifier-label column (v99) ───────────────────────────────────────────────────────
// The pre-injection verifier labels every candidate
// (relevant/partial/irrelevant/stale_or_wrong); before this change it parsed the
// labels into a Map and threw it away, so a turn that injected nothing could not be attributed. The
// labels now cross to the ledger as one `{id, label}` per shown candidate.
test('v99 adds exactly verifier_labels_json to memory_injections, after v76 + v85 + v87, and no new text column', async () => {
  await withDb((db) => {
    ensureMemoryInjectionsSchema({ getDb: () => db });
    ensureMemoryInjectionPlanSchema({ getDb: () => db });
    ensureMemoryInjectionProvenanceSchema({ getDb: () => db });
    const before = columnsOf(db, 'memory_injections').map((c) => c.name);
    assert.deepEqual(before, [...V76_COLUMNS, 'plan_outcome', 'planner_ms', 'provenance_json'], 'the earlier wideners landed first');

    ensureMemoryInjectionVerifierLabelsSchema({ getDb: () => db });
    const after = columnsOf(db, 'memory_injections');
    assert.deepEqual(after.map((c) => c.name), [...V76_COLUMNS, ...WIDENED_COLUMNS],
      'v99 adds exactly verifier_labels_json, after the earlier wideners, and nothing else');
    const byName = Object.fromEntries(after.map((c) => [c.name, c.type]));
    assert.equal(byName.verifier_labels_json, 'TEXT', 'the labels are a JSON blob, not a bare free-form string');
    for (const column of VERIFIER_LABEL_COLUMNS) assert.ok(after.some((c) => c.name === column.name), `${column.name} present`);
  });
});

test('v99 is registered as a schema source and is idempotent (a re-run writes nothing)', async () => {
  assert.ok(SCHEMA_SOURCE_FILES.includes('lib/migrations/v99-memory-injection-verifier-labels.js'), 'a schema source file');
  await withDb((db) => {
    ensureMemoryInjectionsSchema({ getDb: () => db });
    ensureMemoryInjectionPlanSchema({ getDb: () => db });
    ensureMemoryInjectionProvenanceSchema({ getDb: () => db });
    ensureMemoryInjectionVerifierLabelsSchema({ getDb: () => db });
    const first = columnsOf(db, 'memory_injections').map((c) => c.name);
    assert.doesNotThrow(() => ensureMemoryInjectionVerifierLabelsSchema({ getDb: () => db }));
    assert.deepEqual(columnsOf(db, 'memory_injections').map((c) => c.name), first);
  });
});

test('v99 leaves a database with no memory_injections table alone (v76 owns creation)', async () => {
  await withDb((db) => {
    assert.doesNotThrow(() => ensureMemoryInjectionVerifierLabelsSchema({ getDb: () => db }));
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_injections'").all();
    assert.deepEqual(tables, [], 'the ensure never creates the table itself');
  });
});

test('the writer stores the verifier labels on BOTH the inject row and its shadow sibling', async () => {
  await withDb((db) => {
    const { store } = ledgerTransport(db);
    const written = store.recordInjection({
      receipt_id: 'rcpt-labels', session_id: 'sess-1', prompt_id: 'turn-1', client: 'claude',
      arm: 'inject', outcome: 'selected', note_ids: ['n1'], ranks: [1], scores: [0.5],
      shadow_ids: ['r-1', 'r-2'],
      verifier_labels: [{ id: 'n1', label: 'relevant' }, { id: 'r-1', label: 'irrelevant' }],
      at_ms: AT_MS,
    });
    assert.equal(written, 2, 'the inject row and its shadow sibling');
    const expected = [
      { id: 'n1', label: 'relevant' },
      { id: 'r-1', label: 'irrelevant' },
    ];
    const inject = db.prepare("SELECT verifier_labels_json FROM memory_injections WHERE arm = 'inject'").get();
    assert.deepEqual(JSON.parse(inject.verifier_labels_json), expected, 'the delivered row carries the labels');
    const shadow = db.prepare("SELECT verifier_labels_json FROM memory_injections WHERE arm = 'shadow'").get();
    assert.deepEqual(JSON.parse(shadow.verifier_labels_json), expected,
      'the shadow row carries the SAME labels — both describe one turn');
  });
});

test('a payload with no verifier labels stores NULL; every malformed shape stores NULL too', async () => {
  await withDb((db) => {
    const { store } = ledgerTransport(db);
    const write = (id, extra) => store.recordInjection({
      receipt_id: id, session_id: 'sess-1', client: 'claude', note_ids: [], at_ms: AT_MS, ...extra,
    });
    write('rcpt-none', {});
    write('rcpt-nonarray', { verifier_labels: 'nope' });
    write('rcpt-long-label', { verifier_labels: [{ id: 'n1', label: 'x'.repeat(33) }] });
    write('rcpt-long-id', { verifier_labels: [{ id: 'x'.repeat(65), label: 'relevant' }] });
    write('rcpt-bad-entry', { verifier_labels: [{ id: 'n1' }] });
    write('rcpt-nonobj', { verifier_labels: ['relevant'] });
    write('rcpt-nonstring', { verifier_labels: [{ id: 7, label: true }] });
    write('rcpt-too-many', { verifier_labels: Array.from({ length: 21 }, (_, i) => ({ id: `n${i}`, label: 'relevant' })) });
    const read = (id) => db.prepare('SELECT verifier_labels_json FROM memory_injections WHERE receipt_id = ?').get(id).verifier_labels_json;
    for (const id of ['rcpt-none', 'rcpt-nonarray', 'rcpt-long-label', 'rcpt-long-id', 'rcpt-bad-entry', 'rcpt-nonobj', 'rcpt-nonstring', 'rcpt-too-many']) {
      assert.equal(read(id), null, `${id}: an absent or malformed value stores NULL, never throws`);
    }
  });
});

test('an EMPTY labels array (a fail-closed verdict) stores [] — distinct from NULL (no verdict ran)', async () => {
  await withDb((db) => {
    const { store } = ledgerTransport(db);
    store.recordInjection({
      receipt_id: 'rcpt-empty', session_id: 'sess-1', client: 'claude', note_ids: [],
      verifier_labels: [], at_ms: AT_MS,
    });
    const row = db.prepare("SELECT verifier_labels_json FROM memory_injections WHERE receipt_id = 'rcpt-empty'").get();
    assert.equal(row.verifier_labels_json, '[]', 'a verdict that labelled nothing is stored, not NULLed');
  });
});

test('the CTM attempt sink writes the verifier labels on the withheld shadow-only row', async () => {
  await withDb((db) => {
    const { transport } = ledgerTransport(db);
    api.configure({ injectionTransport: transport });
    api.reportAttemptDiagnostic({
      session_id: 'sess-1', prompt_id: 'turn-9', client: 'claude', status: 'empty', reason: 'verifier_withheld',
      included: 0, shadow_ids: ['r-1', 'r-2'],
      verifier_labels: [{ id: 'r-1', label: 'irrelevant' }, { id: 'r-2', label: 'partial' }],
      at: AT_MS,
    });
    const row = db.prepare("SELECT * FROM memory_injections WHERE arm = 'shadow'").get();
    assert.equal(row.notice_chars, 0, 'the row that could not be attributed before');
    assert.deepEqual(JSON.parse(row.note_ids_json), ['r-1', 'r-2']);
    assert.deepEqual(JSON.parse(row.verifier_labels_json), [
      { id: 'r-1', label: 'irrelevant' },
      { id: 'r-2', label: 'partial' },
    ]);
  });
});

test('the CTM delivery sink writes the verifier labels on the selected row', async () => {
  await withDb((db) => {
    const { transport } = ledgerTransport(db);
    api.configure({ injectionTransport: transport });
    api.reportDeliveryDiagnostic(selectionRecord({
      verifier_labels: [{ id: 'note-1', label: 'relevant' }, { id: 'note-2', label: 'partial' }],
    }));
    const row = db.prepare("SELECT verifier_labels_json FROM memory_injections WHERE arm = 'inject'").get();
    assert.deepEqual(JSON.parse(row.verifier_labels_json), [
      { id: 'note-1', label: 'relevant' },
      { id: 'note-2', label: 'partial' },
    ]);
  });
});

// ── The writer fills plan_outcome / planner_ms ───────────────────────────────────────────
test('a payload that named a plan writes both plan columns', async () => {
  await withDb((db) => {
    const { store } = ledgerTransport(db);
    store.recordInjection({
      receipt_id: 'rcpt-a', session_id: 'sess-1', client: 'claude', arm: 'inject', outcome: 'selected',
      note_ids: ['n1'], plan_outcome: 'planned', planner_ms: 37, at_ms: AT_MS,
    });
    const row = db.prepare('SELECT plan_outcome, planner_ms FROM memory_injections WHERE receipt_id = ?').get('rcpt-a');
    assert.equal(row.plan_outcome, 'planned');
    assert.equal(row.planner_ms, 37);
  });
});

test('an unknown outcome, a non-integer or out-of-range ms and an absent plan are NULL', async () => {
  await withDb((db) => {
    const { store } = ledgerTransport(db);
    const write = (id, extra) => store.recordInjection({
      receipt_id: id, session_id: 'sess-1', client: 'claude', note_ids: [], at_ms: AT_MS, ...extra,
    });
    write('rcpt-none', {});
    write('rcpt-bad-code', { plan_outcome: 'planned_ish' });
    write('rcpt-float', { planner_ms: 1.5 });
    write('rcpt-big', { planner_ms: MAX_PLANNER_MS + 1 });
    write('rcpt-neg', { planner_ms: -1 });
    const read = (id) => db.prepare('SELECT plan_outcome, planner_ms FROM memory_injections WHERE receipt_id = ?').get(id);
    assert.deepEqual(read('rcpt-none'), { plan_outcome: null, planner_ms: null });
    assert.deepEqual(read('rcpt-bad-code'), { plan_outcome: null, planner_ms: null });
    assert.deepEqual(read('rcpt-float'), { plan_outcome: null, planner_ms: null });
    assert.deepEqual(read('rcpt-big'), { plan_outcome: null, planner_ms: null });
    assert.deepEqual(read('rcpt-neg'), { plan_outcome: null, planner_ms: null });
  });
});

test('every PLAN_OUTCOMES name round-trips, and planner_ms 0 is a real zero', async () => {
  await withDb((db) => {
    const { store } = ledgerTransport(db);
    for (const outcome of PLAN_OUTCOMES) {
      store.recordInjection({
        receipt_id: `rcpt-${outcome}`, session_id: 'sess-1', client: 'claude', note_ids: [],
        plan_outcome: outcome, planner_ms: 0, at_ms: AT_MS,
      });
    }
    const rows = db.prepare('SELECT receipt_id, plan_outcome, planner_ms FROM memory_injections ORDER BY receipt_id').all();
    assert.equal(rows.length, PLAN_OUTCOMES.length);
    for (const row of rows) {
      assert.equal(row.plan_outcome, row.receipt_id.slice('rcpt-'.length));
      assert.equal(row.planner_ms, 0, 'a real zero is stored, not coerced to NULL');
    }
  });
});

// ── The holdout's shadow sibling row ─────────────────────────────────────────────────────
test('a payload with shadow_ids writes the delivered row plus a sibling shadow row', async () => {
  await withDb((db) => {
    const { store } = ledgerTransport(db);
    const written = store.recordInjection({
      receipt_id: 'rcpt-hold', session_id: 'sess-1', prompt_id: 'turn-9', client: 'claude',
      arm: 'inject', outcome: 'selected', note_ids: ['lex-1', 'lex-2'], ranks: [1, 2], scores: [0.9, 0.5],
      notice_chars: 40, plan_outcome: 'planned', planner_ms: 15, shadow_ids: ['r-1', 'r-2'], at_ms: AT_MS,
    });
    assert.equal(written, 2, 'the inject row and its shadow sibling');

    const inject = db.prepare("SELECT * FROM memory_injections WHERE arm = 'inject'").get();
    assert.equal(inject.receipt_id, 'rcpt-hold');
    assert.deepEqual(JSON.parse(inject.note_ids_json), ['lex-1', 'lex-2'], 'the LEXICAL notes are the delivered row');
    assert.equal(inject.plan_outcome, 'planned');

    const shadow = db.prepare("SELECT * FROM memory_injections WHERE arm = 'shadow'").get();
    assert.equal(shadow.receipt_id, shadowReceiptId('rcpt-hold'));
    assert.ok(shadow.receipt_id.endsWith(SHADOW_RECEIPT_SUFFIX));
    assert.deepEqual(JSON.parse(shadow.note_ids_json), ['r-1', 'r-2'], 'the R ids ride the sibling');
    assert.equal(shadow.session_id, 'sess-1');
    assert.equal(shadow.prompt_id, 'turn-9');
    assert.equal(shadow.outcome, 'selected', 'a shadow selection is never a delivery');
    assert.equal(shadow.notice_chars, 0, 'nothing was rendered for the shadow arm');
    assert.equal(shadow.plan_outcome, 'planned');
    assert.equal(shadow.planner_ms, 15);
  });
});

test('an empty / absent shadow_ids list writes NO sibling, and ids are bounded to 5', async () => {
  await withDb((db) => {
    const { store } = ledgerTransport(db);
    store.recordInjection({ receipt_id: 'rcpt-no-shadow', session_id: 's', client: 'claude', note_ids: [], shadow_ids: [], at_ms: AT_MS });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_injections').get().n, 1, 'no sibling for an empty list');

    store.recordInjection({
      receipt_id: 'rcpt-many', session_id: 's', client: 'claude', note_ids: [],
      shadow_ids: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], at_ms: AT_MS,
    });
    const shadow = db.prepare("SELECT note_ids_json FROM memory_injections WHERE arm = 'shadow'").get();
    assert.deepEqual(JSON.parse(shadow.note_ids_json), ['a', 'b', 'c', 'd', 'e'], `at most ${MAX_SHADOW_IDS} ids`);

    // A non-string id is dropped WHOLE (never truncated), and duplicates collapse.
    store.recordInjection({
      receipt_id: 'rcpt-junk', session_id: 's', client: 'claude', note_ids: [],
      shadow_ids: ['ok', 7, null, 'ok', 'x'.repeat(65)], at_ms: AT_MS,
    });
    const junk = db.prepare("SELECT note_ids_json FROM memory_injections WHERE receipt_id = ?").get(shadowReceiptId('rcpt-junk'));
    assert.deepEqual(JSON.parse(junk.note_ids_json), ['ok']);
  });
});

test('a replayed selection never stacks a second shadow row', async () => {
  await withDb((db) => {
    const { store } = ledgerTransport(db);
    const row = {
      receipt_id: 'rcpt-replay', session_id: 's', client: 'claude', note_ids: ['n1'],
      plan_outcome: 'declined', shadow_ids: ['r-1'], at_ms: AT_MS,
    };
    store.recordInjection(row);
    store.recordInjection(row);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_injections').get().n, 2, 'one inject + one shadow, no duplicates');
  });
});

// ── the CTM sink contract: the api reads the plan off the delivered record ──────────────────────
test('the CTM delivery sink writes plan_outcome / planner_ms and the shadow sibling from the record', async () => {
  await withDb((db) => {
    const { transport } = ledgerTransport(db);
    api.configure({ injectionTransport: transport });
    api.reportDeliveryDiagnostic(selectionRecord({
      observation: { plan_outcome: 'planned', planner_ms: 12 },
      shadow_ids: ['r-1', 'r-2'],
    }));
    const inject = db.prepare("SELECT * FROM memory_injections WHERE arm = 'inject'").get();
    assert.equal(inject.plan_outcome, 'planned');
    assert.equal(inject.planner_ms, 12);
    assert.deepEqual(JSON.parse(inject.note_ids_json), ['note-1', 'note-2']);
    const shadow = db.prepare("SELECT * FROM memory_injections WHERE arm = 'shadow'").get();
    assert.deepEqual(JSON.parse(shadow.note_ids_json), ['r-1', 'r-2']);
  });
});

test('the CTM delivery sink re-bounds a hostile record (unknown code, bad ms, non-string ids)', async () => {
  await withDb((db) => {
    const { transport } = ledgerTransport(db);
    api.configure({ injectionTransport: transport });
    api.reportDeliveryDiagnostic(selectionRecord({
      observation: { plan_outcome: 'planned\x00', planner_ms: 99_999 },
      shadow_ids: ['ok', 5, null, 'ok'],
    }));
    const inject = db.prepare("SELECT plan_outcome, planner_ms FROM memory_injections WHERE arm = 'inject'").get();
    assert.equal(inject.plan_outcome, null, 'an out-of-vocabulary code is dropped');
    assert.equal(inject.planner_ms, null, 'an out-of-range ms is dropped');
    const shadow = db.prepare("SELECT note_ids_json FROM memory_injections WHERE arm = 'shadow'").get();
    assert.deepEqual(JSON.parse(shadow.note_ids_json), ['ok']);
  });
});

test('a record with no plan telemetry still writes its row (regression: no shape break)', async () => {
  await withDb((db) => {
    const { store, transport } = ledgerTransport(db);
    api.configure({ injectionTransport: transport });
    api.reportDeliveryDiagnostic(selectionRecord());
    const row = db.prepare("SELECT * FROM memory_injections WHERE arm = 'inject'").get();
    assert.equal(row.plan_outcome, null);
    assert.equal(row.planner_ms, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_injections').get().n, 1);
    assert.ok(store);
  });
});

// ── The rule, restated as a privacy guard: no text-bearing column exists ───────────────────────────
test('the ledger still stores no prompt, query or note text (columns enumerated, never a literal)', async () => {
  const MARKER = 'PRIVATE-PLAN-MARKER-51a2';
  await withDb((db) => {
    const { transport } = ledgerTransport(db);
    api.configure({ injectionTransport: transport });
    api.reportDeliveryDiagnostic(selectionRecord({
      prompt: MARKER, query: MARKER, note_text: MARKER, context: MARKER,
      observation: { plan_outcome: 'planned', planner_ms: 3 },
      shadow_ids: ['r-1'],
    }));
    const columns = columnsOf(db, 'memory_injections').map((c) => c.name);
    const rows = db.prepare('SELECT * FROM memory_injections').all();
    assert.equal(rows.length, 2);
    for (const row of rows) {
      for (const column of columns) {
        assert.ok(!String(row[column] == null ? '' : row[column]).includes(MARKER), `${column} must not carry text`);
      }
    }
    // The widened + stage columns are the ONLY additions: a bare text column would show up here.
    assert.deepEqual(columns, [...V76_COLUMNS, ...WIDENED_COLUMNS, ...STAGE_COLUMNS]);
  });
});

// ── The REAL broker delivery path, end to end into the ledger dispatch ────
//
// The seam under test is the broker's OWN delivery path, not a hand-built record: a fake Memda
// recall — the `requestJson` seam of the real `createMemdaRecall` — answers exactly as recall
// does (`observation.plan_outcome` / `planner_ms` inside the result, top-level `shadow_ids`), and the
// broker hands its own record to CTM's PRODUCTION sink (`api.reportDeliveryDiagnostic`). One line of
// sight therefore covers both halves of the requirement: (a) the turn key crossing to the recall
// ARGUMENTS only, and (b) the plan telemetry reaching the ledger dispatch payload.
const brokerModule = require('../lib/agent-memory-broker');

// A clock the test drives itself. The deadline timer is never advanced, so the (immediate) recall
// always wins — and no real timer is ever left pending. It starts at "now" so the store's own
// 90-day retention window keeps the row it just wrote (a fixture dated 1970 prunes itself).
function fakeClock(start = Date.now()) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) { seq += 1; timers.set(seq, { fn, at: now + ms }); return seq; },
    clearTimeout(id) { timers.delete(id); },
  };
}

function brokerClaim(overrides = {}) {
  return {
    ctm_session_id: 'sess-1', provider_session_id: 'prov-1', process_generation: 7, client: 'claude',
    prompt: 'what did we decide about the plan telemetry?', ...overrides,
  };
}

function brokerIdentity(overrides = {}) {
  return {
    session_id: 'sess-1', provider_session_id: 'prov-1', repository_id: '/repo/ctm',
    memory_repository_id: null, process_generation: 7, client: 'claude', ...overrides,
  };
}

// The REAL transport with only its HTTP call replaced: `captures[i].params` is exactly the JSON-RPC
// tool-argument object that would go on the wire, and `payload` is the canned recall result.
function recallSeam(captures, payload) {
  return brokerModule.createMemdaRecall({
    port: 3457,
    token: 'tok',
    requestJson: async (pathname, options) => {
      captures.push({ pathname, params: JSON.parse(JSON.stringify(options.body.params)) });
      return { status: 200, json: { jsonrpc: '2.0', id: 1, result: { structuredContent: payload } } };
    },
  });
}

const PLANNED_PAYLOAD = {
  status: 'ok',
  prompt_context: 'ctx',
  included_ids: ['n1', 'n2'],
  notes: [{ id: 'n1', rank: 1, score: 0.9 }, { id: 'n2', rank: 2, score: 0.5 }],
  observation: { plan_outcome: 'planned', planner_ms: 12 },
  shadow_ids: ['r-1', 'r-2'],
};

// Drive ONE automatic turn through the REAL broker into CTM's production sink over an isolated temp db.
async function driveTurn(db, payload, { claim = brokerClaim({ prompt_id: 'turn-abc' }), identity = brokerIdentity() } = {}) {
  const { store, transport } = ledgerTransport(db);
  const dispatches = [];
  const diagnostics = [];
  api.configure({
    injectionTransport: (op, p) => { dispatches.push({ op, payload: p }); return transport(op, p); },
    recordSessionDiagnostic: (sessionId, kind, details) => { diagnostics.push({ sessionId, kind, details }); },
  });
  const captures = [];
  const records = [];
  const broker = brokerModule.createAgentMemoryBroker({
    clock: fakeClock(),
    resolveSession: async () => identity,
    recall: recallSeam(captures, payload),
    deliveredNoteIds: () => [],
    compactionTimeMs: () => 0,
    recordDelivery: (record) => { records.push(record); api.reportDeliveryDiagnostic(record); },
  });
  const result = await broker.prepare(claim);
  return { result, store, captures, records, dispatches, diagnostics };
}

test('the real broker carries plan_outcome/planner_ms + shadow_ids into the ledger dispatch payload', async () => {
  await withDb(async (db) => {
    const { result, records, captures, dispatches } = await driveTurn(db, PLANNED_PAYLOAD);
    assert.equal(result.status, 'ok', 'the turn itself is an ordinary ok turn');
    // The broker's own record keeps ONLY the two bounded plan fields plus the shadow ids (nothing else
    // from the observation leaks into the receipt).
    assert.deepEqual(records[0].observation, { plan_outcome: 'planned', planner_ms: 12 });
    assert.deepEqual(records[0].shadow_ids, ['r-1', 'r-2']);
    // The provider turn key crossed to the recall ARGUMENTS, and only there.
    assert.equal(captures[0].params.arguments.prompt_id, 'turn-abc');
    // The store payload (what the transport records) carries the plan telemetry and the holdout ids.
    const rec = dispatches.find((d) => d.op === 'recordMemoryInjection');
    assert.ok(rec, 'the selected receipt reaches the ledger dispatch');
    assert.equal(rec.payload.plan_outcome, 'planned');
    assert.equal(rec.payload.planner_ms, 12);
    assert.deepEqual(rec.payload.shadow_ids, ['r-1', 'r-2']);
    // …and the store wrote the delivered row PLUS the shadow sibling from those ids.
    const inject = db.prepare("SELECT * FROM memory_injections WHERE arm = 'inject'").get();
    assert.equal(inject.plan_outcome, 'planned');
    assert.equal(inject.planner_ms, 12);
    assert.deepEqual(JSON.parse(inject.note_ids_json), ['n1', 'n2']);
    const shadow = db.prepare("SELECT * FROM memory_injections WHERE arm = 'shadow'").get();
    assert.deepEqual(JSON.parse(shadow.note_ids_json), ['r-1', 'r-2']);
    assert.equal(shadow.plan_outcome, 'planned');
  });
});

test('a plan-less recall writes its row with no plan telemetry and no shadow sibling', async () => {
  await withDb(async (db) => {
    const { records, dispatches } = await driveTurn(db, { status: 'ok', prompt_context: 'ctx', included_ids: ['n1'] });
    assert.ok(!('observation' in records[0]), 'no plan => no observation key on the receipt');
    assert.ok(!('shadow_ids' in records[0]), 'no plan => no shadow_ids key on the receipt');
    const rec = dispatches.find((d) => d.op === 'recordMemoryInjection');
    assert.equal(rec.payload.plan_outcome, null);
    assert.equal(rec.payload.planner_ms, null);
    assert.deepEqual(rec.payload.shadow_ids, []);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_injections').get().n, 1, 'one delivered row, no sibling');
  });
});

test('prompt_id crosses to the recall args bounded to 128 chars, absent when missing or over-long', async () => {
  const argsFor = async (overrides) => {
    api.configure({ injectionTransport: () => {}, recordSessionDiagnostic: () => {} });
    const captures = [];
    const claim = brokerClaim(overrides);
    const broker = brokerModule.createAgentMemoryBroker({
      clock: fakeClock(),
      resolveSession: async () => brokerIdentity({ session_id: claim.ctm_session_id }),
      recall: recallSeam(captures, { status: 'ok', prompt_context: 'ctx', included_ids: ['n1'] }),
      deliveredNoteIds: () => [],
      compactionTimeMs: () => 0,
      recordDelivery: () => {},
    });
    await broker.prepare(claim);
    return captures[0].params.arguments;
  };
  assert.equal((await argsFor({ prompt_id: 'turn-xyz' })).prompt_id, 'turn-xyz');
  const at128 = 'k'.repeat(128);
  assert.equal((await argsFor({ ctm_session_id: 'sess-2', prompt_id: at128 })).prompt_id, at128, 'exactly 128 is admitted');
  const over = await argsFor({ ctm_session_id: 'sess-3', prompt_id: 'k'.repeat(129) });
  assert.ok(!('prompt_id' in over), '129 chars is refused, never truncated');
  const absent = await argsFor({ ctm_session_id: 'sess-4' });
  assert.ok(!('prompt_id' in absent), 'an unnamed turn sends no prompt_id at all');
});

test('prompt_id never rides the audited diagnostic lane (only the recall arguments)', async () => {
  await withDb(async (db) => {
    const { diagnostics, dispatches } = await driveTurn(db, PLANNED_PAYLOAD);
    assert.ok(diagnostics.length > 0, 'the delivery diagnostic was written');
    for (const entry of diagnostics) {
      assert.ok(!JSON.stringify(entry).includes('turn-abc'), 'the turn key never reaches an audited payload');
    }
    // The store payload carries prompt_id because the LEDGER's v76 row has always had that column
    // — but it is the bounded turn key, never a prompt, query or note text.
    const rec = dispatches.find((d) => d.op === 'recordMemoryInjection');
    assert.equal(rec.payload.prompt_id, 'turn-abc');
  });
});

// The WHOLE path — a recall payload carrying top-level `verifier_labels` — through
// the real broker's normalize + delivery record + CTM's production sink into the new ledger column.
test('the real broker carries the payload\'s verifier_labels end to end into the ledger column', async () => {
  const LABELS = [{ id: 'n1', label: 'relevant' }, { id: 'n2', label: 'partial' }];
  await withDb(async (db) => {
    const { records, dispatches } = await driveTurn(db, { ...PLANNED_PAYLOAD, verifier_labels: LABELS });
    // The broker's own delivery record carries the bounded labels beside shadow_ids.
    assert.deepEqual(records[0].shadow_ids, ['r-1', 'r-2']);
    assert.deepEqual(records[0].verifier_labels, LABELS);
    // …and the store payload (what the transport records) carries them too.
    const rec = dispatches.find((d) => d.op === 'recordMemoryInjection');
    assert.deepEqual(rec.payload.verifier_labels, LABELS);
    // The delivered row stores both ids and labels.
    const inject = db.prepare("SELECT verifier_labels_json FROM memory_injections WHERE arm = 'inject'").get();
    assert.deepEqual(JSON.parse(inject.verifier_labels_json), LABELS);
  });
});

test('a payload with no verifier_labels leaves the column NULL (no shape break)', async () => {
  await withDb(async (db) => {
    const { records, dispatches } = await driveTurn(db, PLANNED_PAYLOAD);
    assert.ok(!('verifier_labels' in records[0]), 'no verdict => no verifier_labels key on the receipt');
    const rec = dispatches.find((d) => d.op === 'recordMemoryInjection');
    assert.equal(rec.payload.verifier_labels, null);
    const inject = db.prepare("SELECT verifier_labels_json FROM memory_injections WHERE arm = 'inject'").get();
    assert.equal(inject.verifier_labels_json, null);
    const shadow = db.prepare("SELECT verifier_labels_json FROM memory_injections WHERE arm = 'shadow'").get();
    assert.equal(shadow.verifier_labels_json, null);
  });
});

// ── The STAGE-TIMING columns v100 adds last ──────────────────
//
// v100 widens the SAME `memory_injections` table with retrieval_ms / verifier_ms / candidate_count /
// empty_reason. It runs inside the store's `ensureOnce`, AFTER v76 + v85 + v87 + v99, so every test
// below reaches it through a real store write (the direct-ensure tests above stop at v99). The write
// boundary re-bounds every value: an out-of-range/non-integer ms and an unknown reason become NULL,
// never a clamp or a coerced literal.

function stageRow(extra = {}) {
  return {
    receipt_id: 'rcpt-stage-1', session_id: 'sess-stage-1', prompt_id: 'turn-1', client: 'claude',
    arm: 'inject', outcome: 'selected', carrier_stage: 'selected', note_ids: ['n1'],
    notice_chars: 10, elapsed_ms: 3, at_ms: AT_MS, ...extra,
  };
}

function rowFor(store, receiptId) {
  const { rows } = store.listInjections({ since_ms: 0, limit: 100 });
  return rows.find((row) => row.receipt_id === receiptId) || null;
}

test('v100 adds exactly the four stage columns after v76, and is registered + idempotent', async () => {
  assert.ok(SCHEMA_SOURCE_FILES.includes('lib/migrations/v100-memory-injection-stage-timing.js'), 'v100 is a schema source');
  await withDb((db) => {
    // v76 is ensure-only (no ladder step), so the table exists once v76 has run on this handle.
    ensureMemoryInjectionsSchema({ getDb: () => db });
    const before = columnsOf(db, 'memory_injections');
    assert.deepEqual(before.map((c) => c.name), V76_COLUMNS, 'v76 owns the pre-feature column list');

    ensureMemoryInjectionStageTimingSchema({ getDb: () => db });
    const after = columnsOf(db, 'memory_injections');
    assert.deepEqual(after.map((c) => c.name), [...V76_COLUMNS, ...STAGE_COLUMNS],
      'v100 appends exactly the four stage columns, in order, and nothing else');
    const byName = Object.fromEntries(after.map((c) => [c.name, c.type]));
    assert.equal(byName.retrieval_ms, 'INTEGER');
    assert.equal(byName.verifier_ms, 'INTEGER');
    assert.equal(byName.candidate_count, 'INTEGER');
    assert.equal(byName.empty_reason, 'TEXT', 'the reason is a closed code, not a free-form blob');
    for (const column of STAGE_TIMING_COLUMNS) assert.ok(after.some((c) => c.name === column.name), `${column.name} present`);

    // A second pass over an already-widened table is a no-op: no throw, no shape change.
    assert.doesNotThrow(() => ensureMemoryInjectionStageTimingSchema({ getDb: () => db }));
    assert.deepEqual(columnsOf(db, 'memory_injections').map((c) => c.name), after.map((c) => c.name));
  });
});

test('v100 leaves a database with no memory_injections table alone (v76 owns creation)', async () => {
  await withDb((db) => {
    assert.deepEqual(columnsOf(db, 'memory_injections'), [], 'a fresh handle has no ledger table until v76 runs');
    assert.doesNotThrow(() => ensureMemoryInjectionStageTimingSchema({ getDb: () => db }));
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_injections'").all();
    assert.deepEqual(tables, [], 'the ensure never creates the table itself');
  });
});

test('the store round-trips the four stage values (a delivered row keeps empty_reason NULL)', async () => {
  await withDb((db) => {
    const store = createMemoryInjectionsStore({ getDb: () => db });
    const written = store.recordInjection(stageRow({
      retrieval_ms: 123, verifier_ms: 45, candidate_count: 7, empty_reason: null,
    }));
    assert.equal(written, 1);
    const row = rowFor(store, 'rcpt-stage-1');
    assert.ok(row, 'the row is read back');
    assert.equal(row.retrieval_ms, 123);
    assert.equal(row.verifier_ms, 45);
    assert.equal(row.candidate_count, 7);
    assert.equal(row.empty_reason, null);
  });
});

test('an empty turn round-trips its closed empty_reason literal, a missing stage stays NULL', async () => {
  await withDb((db) => {
    const store = createMemoryInjectionsStore({ getDb: () => db });
    store.recordInjection(stageRow({
      receipt_id: 'rcpt-stage-empty', note_ids: [], outcome: 'withheld', carrier_stage: 'withheld',
      retrieval_ms: 20, verifier_ms: null, candidate_count: 3, empty_reason: 'verifier_withheld',
    }));
    const row = rowFor(store, 'rcpt-stage-empty');
    assert.equal(row.empty_reason, 'verifier_withheld');
    assert.equal(row.candidate_count, 3);
    assert.equal(row.verifier_ms, null, 'a stage that did not run stays NULL');
  });
});

test('out-of-range / non-integer stage ms is stored as NULL, never clamped or coerced', async () => {
  await withDb((db) => {
    const store = createMemoryInjectionsStore({ getDb: () => db });
    // 60001 is one past the bound; -1 and 1.5 are refused rather than rounded.
    store.recordInjection(stageRow({ receipt_id: 'rcpt-oob', retrieval_ms: 60001, verifier_ms: -1, candidate_count: 1.5 }));
    const row = rowFor(store, 'rcpt-oob');
    assert.equal(row.retrieval_ms, null, '60001 > bound -> NULL');
    assert.equal(row.verifier_ms, null, 'negative -> NULL');
    assert.equal(row.candidate_count, null, 'float -> NULL');
    // The boundary value itself, and a real zero, survive.
    store.recordInjection(stageRow({ receipt_id: 'rcpt-bound', retrieval_ms: 60000, verifier_ms: 0, candidate_count: 0 }));
    const bound = rowFor(store, 'rcpt-bound');
    assert.equal(bound.retrieval_ms, 60000);
    assert.equal(bound.verifier_ms, 0, 'a real zero stays 0');
    assert.equal(bound.candidate_count, 0, 'a real zero stays 0');
  });
});

test('an empty_reason outside the closed vocabulary is stored as NULL', async () => {
  await withDb((db) => {
    const store = createMemoryInjectionsStore({ getDb: () => db });
    store.recordInjection(stageRow({ receipt_id: 'rcpt-bad-reason', note_ids: [], empty_reason: 'made_up_reason' }));
    assert.equal(rowFor(store, 'rcpt-bad-reason').empty_reason, null, 'an unknown literal is refused');
    store.recordInjection(stageRow({ receipt_id: 'rcpt-empty-reason', note_ids: [], empty_reason: '' }));
    assert.equal(rowFor(store, 'rcpt-empty-reason').empty_reason, null, 'an empty string is refused');
  });
});

test('the CTM vocabulary copy is the closed six-literal set, frozen', () => {
  // CTM re-bounds at its write boundary with its own copy of the closed set (the leaf is shared, so a
  // literal added on one side only would silently NULL a reason the tools layer can emit). Pinned here so
  // the CTM copy cannot drift unnoticed; the agent-side test pins its own copy to the same six literals.
  assert.equal(Object.isFrozen(EMPTY_REASONS), true);
  assert.deepEqual([...EMPTY_REASONS], [
    'planner_declined', 'verifier_withheld', 'no_candidates', 'no_signal_terms', 'budget_omitted', 'candidates_withheld',
  ]);
  assert.equal(boundedEmptyReason('no_signal_terms'), 'no_signal_terms');
  assert.equal(boundedEmptyReason('nope'), undefined);
  assert.equal(boundedStageMs(60000), 60000);
  assert.equal(boundedStageMs(60001), undefined);
});
