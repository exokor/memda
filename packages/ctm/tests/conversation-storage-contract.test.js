'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const CONTRACT_PATH = '../../shared/conversation-storage-v2-contract';

test('retained conversation classifier and SQL predicate share one fail-closed contract', () => {
  const {
    classifyRetainedConversationRow,
    retainedHistorySqlPredicate,
  } = require(CONTRACT_PATH);
  const cases = [
    {
      name: 'canonical user', expected: true,
      row: { role: 'user', text: 'Please review the approval UX', kind: 'conversation', content_overflow: 0, meta: '{"tcol":1}' },
      durableKind: 'user_prompt',
    },
    {
      name: 'canonical assistant', expected: true,
      row: { role: 'assistant', text: 'Final answer', kind: 'conversation', content_overflow: 0, meta: '{"metadata":{"title":"approval UX"}}' },
      durableKind: 'assistant_final',
    },
    {
      name: 'malformed metadata', expected: false,
      row: { role: 'user', text: 'Visible', kind: 'conversation', content_overflow: 0, meta: '{not-json' },
    },
    {
      name: 'tool kind in metadata', expected: false,
      row: { role: 'assistant', text: 'Tool output', kind: 'conversation', content_overflow: 0, meta: '{"metadata":{"kind":"tool_result"}}' },
    },
    {
      name: 'tool-bearing key', expected: false,
      row: { role: 'assistant', text: 'Tool output', kind: 'conversation', content_overflow: 0, meta: '{"tool_calls":[{"name":"shell"}]}' },
    },
    {
      name: 'empty compatibility controls', expected: true,
      row: { role: 'user', text: 'Visible prompt', kind: 'conversation', content_overflow: 0, meta: '{"toolCalls":[],"permission":false}' },
      durableKind: 'user_prompt',
    },
    {
      name: 'reasoning type', expected: false,
      row: { role: 'assistant', text: 'Hidden chain', kind: 'conversation', content_overflow: 0, meta: '{"type":"reasoning"}' },
    },
    {
      name: 'overflow', expected: false,
      row: { role: 'user', text: 'Visible', kind: 'conversation', content_overflow: 1, meta: '{}' },
    },
    {
      name: 'oversized text', expected: false,
      row: { role: 'user', text: 'x'.repeat((1024 * 1024) + 1), kind: 'conversation', content_overflow: 0, meta: '{}' },
    },
    {
      name: 'wrong compatibility kind', expected: false,
      row: { role: 'user', text: 'Visible', kind: 'user_prompt', content_overflow: 0, meta: '{}' },
    },
    {
      name: 'non-conversation role', expected: false,
      row: { role: 'tool', text: 'Visible', kind: 'conversation', content_overflow: 0, meta: '{}' },
    },
    {
      name: 'empty text', expected: false,
      row: { role: 'user', text: '  ', kind: 'conversation', content_overflow: 0, meta: '{}' },
    },
  ];

  const db = new Database(':memory:');
  db.exec(`CREATE TABLE rows (
    id INTEGER PRIMARY KEY, role TEXT, text TEXT, kind TEXT,
    content_overflow INTEGER, meta TEXT
  )`);
  const insert = db.prepare(`INSERT INTO rows
    (id,role,text,kind,content_overflow,meta) VALUES (?,?,?,?,?,?)`);

  for (const [index, fixture] of cases.entries()) {
    const classified = classifyRetainedConversationRow(fixture.row);
    assert.equal(classified.safe, fixture.expected, `${fixture.name}: JavaScript classifier`);
    assert.equal(classified.durableKind, fixture.durableKind || '', `${fixture.name}: durable kind`);
    insert.run(index + 1, fixture.row.role, fixture.row.text, fixture.row.kind,
      fixture.row.content_overflow, fixture.row.meta);
  }

  const admitted = new Set(db.prepare(`SELECT id FROM rows
    WHERE ${retainedHistorySqlPredicate()} ORDER BY id`).all().map((row) => row.id));
  for (const [index, fixture] of cases.entries()) {
    assert.equal(admitted.has(index + 1), fixture.expected, `${fixture.name}: SQL predicate`);
  }
  db.close();
});

test('storage contract declares runtime metadata separately from content-bearing tables', () => {
  const {
    CTM_POST_BOOT_CONTROL_TABLES,
    CTM_POST_BOOT_RUNTIME_TABLES,
    CTM_CONTENT_BEARING_TABLES,
  } = require(CONTRACT_PATH);
  for (const table of [
    'conversation_source_manifest',
    'conversation_projection_state',
    'conversation_update_outbox',
    'conversation_reindex_plan',
    'conversation_reindex_debt',
    'conversation_import_audit_state',
    'conversation_import_source_stats',
    'session_message_row_cursors',
    'transcript_byte_backfill_ranges',
  ]) assert.equal(CTM_POST_BOOT_CONTROL_TABLES.has(table), true, table);

  assert.equal(CTM_POST_BOOT_CONTROL_TABLES.has('conversation_projection_staging'), false);
  assert.equal(CTM_CONTENT_BEARING_TABLES.has('conversation_projection_staging'), true);
  for (const table of [
    'conversation_session_cutover_v2', 'conversation_import_stage_v2', 'transcript_files',
  ]) assert.equal(CTM_POST_BOOT_RUNTIME_TABLES.has(table), true, table);
  assert.equal(CTM_POST_BOOT_RUNTIME_TABLES.has('conversation_projection_staging'), false);
});

test('inspection diagnostics accept only fixed object identifiers and bounded counts', () => {
  const { sanitizeInspectionViolations } = require(CONTRACT_PATH);
  assert.deepEqual(sanitizeInspectionViolations([
    { code: 'prohibited_rows', objectId: 'conversation_projection_staging', count: 2 },
    { code: 'prohibited_rows', objectId: 'conversation_projection_staging', count: 3 },
    { code: 'prohibited_schema', objectId: 'session_message_rows_fts', count: 3 },
    { code: 'PRIVATE_PAYLOAD', objectId: '/private/user.db', count: 99 },
    { code: 'prohibited_rows', objectId: 'arbitrary-private-name', count: 99 },
    { code: 'prohibited_columns', objectId: 'ctm_runtime_events.payload_json', count: 1e12 },
  ]), [
    { code: 'prohibited_columns', objectId: 'ctm_runtime_events.payload_json', count: 1_000_000 },
    { code: 'prohibited_rows', objectId: 'conversation_projection_staging', count: 5 },
    { code: 'prohibited_rows', objectId: 'unknown_schema_object', count: 99 },
    { code: 'prohibited_schema', objectId: 'session_message_rows_fts', count: 3 },
  ]);
});

test('a populated future conversation table is dirty instead of becoming safe by omission', () => {
  const migration = require('../../../tools/conversation-storage-v2-migration');
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE conversation_future_payloads (
    id INTEGER PRIMARY KEY,
    opaque_value TEXT
  );
  INSERT INTO conversation_future_payloads(opaque_value) VALUES ('must not be inferred safe')`);

  const result = migration.inspectDatabaseAbsence(db, {
    kind: 'ctm',
    allowEmptyLegacyTables: true,
    allowPostBootControlRows: true,
    allowRetainedCtmHistoryRows: true,
  });

  assert.equal(result.ok, false);
  assert.deepEqual(result.prohibitedRows, []);
  assert.deepEqual(result.unknownTableRows, [
    { table: 'conversation_future_payloads', count: 1 },
  ]);
  assert.deepEqual(result.violations, [
    { code: 'unknown_conversation_table_rows', objectId: 'conversation_future_payloads', count: 1 },
  ]);
  db.close();
});

// The memda prohibited-column ids
// (e.g. chat_messages.attachments) must be nameable in the boot log instead of collapsing
// to unknown_schema_object -- that collapse is exactly what left `reasonCodes: []` honest
// but useless on the live primary.
test('memda prohibited-column ids stay nameable; unrecognized ids still collapse', () => {
  const { sanitizeInspectionViolations } = require(CONTRACT_PATH);
  assert.deepEqual(sanitizeInspectionViolations([
    { code: 'prohibited_columns', objectId: 'chat_messages.attachments', count: 1 },
  ]), [
    { code: 'prohibited_columns', objectId: 'chat_messages.attachments', count: 1 },
  ]);
  assert.deepEqual(sanitizeInspectionViolations([
    { code: 'prohibited_columns', objectId: 'some_never_listed_table.column', count: 1 },
  ]), [
    { code: 'prohibited_columns', objectId: 'unknown_schema_object', count: 1 },
  ]);
});

// The 8 inherited Memda baseline columns are allowed while
// empty, but they keep their names in MEMDA_PROHIBITED_COLUMN_IDS -- that list is the
// naming artifact a boot log needs, and a `prohibited_rows` violation for one of them
// must stay nameable rather than collapsing to unknown_schema_object.
test('every MEMDA_BASELINE_EMPTY_COLUMNS key is also in MEMDA_PROHIBITED_COLUMN_IDS and stays nameable', () => {
  const {
    MEMDA_BASELINE_EMPTY_COLUMNS,
    MEMDA_PROHIBITED_COLUMN_IDS,
    sanitizeInspectionViolations,
  } = require(CONTRACT_PATH);
  const prohibited = new Set(MEMDA_PROHIBITED_COLUMN_IDS);
  for (const id of Object.keys(MEMDA_BASELINE_EMPTY_COLUMNS)) {
    assert.ok(prohibited.has(id), `${id} must stay in MEMDA_PROHIBITED_COLUMN_IDS`);
    assert.deepEqual(sanitizeInspectionViolations([
      { code: 'prohibited_rows', objectId: id, count: 1 },
    ]), [{ code: 'prohibited_rows', objectId: id, count: 1 }], `${id} must stay nameable`);
  }
  // Only the empty VALUES differ per column; the empty marker is null or a fixed literal.
  for (const [id, spec] of Object.entries(MEMDA_BASELINE_EMPTY_COLUMNS)) {
    assert.ok(spec.empty === null || typeof spec.empty === 'string', `${id} empty must be null or a string`);
  }
});

// ---- lib/phase-profile.js: a factory
// version of lib/restart-profile.js's slowest-first summary with instance state. Hosted here
// rather than in its own file: lint/test-file-count-baseline.json caps tests/ at 1190 files.
const { createPhaseProfile } = require('../lib/phase-profile');

test('phase-profile: mark records a phase and summary lists it slowest-first', () => {
  const profile = createPhaseProfile('example-tag');
  profile.mark('fast', 4);
  profile.mark('slow', 910);
  profile.mark('medium', 12);
  const summary = profile.summary();
  assert.match(summary, /^\[example-tag\] phases total=\d+ms \(slowest first\):/);
  const order = ['slow', 'medium', 'fast'].map((label) => summary.indexOf(label));
  assert.ok(order[0] < order[1] && order[1] < order[2], `slowest first, got:\n${summary}`);
  assert.match(summary, /    910ms  slow \(at \+\d+ms\)/);
});

test('phase-profile: measure returns the value and still records when the phase throws', () => {
  const profile = createPhaseProfile('t');
  assert.equal(profile.measure('ok', () => 42), 42);
  assert.throws(() => profile.measure('boom', () => { throw new Error('boom'); }), /boom/);
  const summary = profile.summary();
  assert.match(summary, /ms  ok \(at/);
  assert.match(summary, /ms  boom \(at/, 'a throwing phase is still recorded');
});

test('phase-profile: measureAsync awaits the phase and records its duration', async () => {
  const profile = createPhaseProfile('t');
  const value = await profile.measureAsync('async-phase', async () => { await new Promise((r) => setImmediate(r)); return 'done'; });
  assert.equal(value, 'done');
  assert.match(profile.summary(), /ms  async-phase \(at/);
  await assert.rejects(profile.measureAsync('async-boom', async () => { throw new Error('async-boom'); }), /async-boom/);
  assert.match(profile.summary(), /ms  async-boom \(at/);
});

test('phase-profile: current() names the in-flight phase and clears afterward', () => {
  const profile = createPhaseProfile('t');
  assert.equal(profile.current(), null);
  let seen = null;
  profile.measure('inflight', () => { seen = profile.current(); });
  assert.equal(seen, 'inflight');
  assert.equal(profile.current(), null);
});

test('phase-profile: a phase that throws does not leave a stale in-flight label', () => {
  const profile = createPhaseProfile('t');
  assert.throws(() => profile.measure('bad', () => { throw new Error('bad'); }), /bad/);
  assert.equal(profile.current(), null);
});

test('phase-profile: two profiles do not share state', () => {
  const a = createPhaseProfile('a');
  const b = createPhaseProfile('b');
  a.mark('only-in-a', 5);
  assert.match(a.summary(), /only-in-a/);
  assert.doesNotMatch(b.summary(), /only-in-a/);
  assert.match(b.summary(), /^\[b\] phases total=/);
  b.measure('only-in-b', () => {});
  assert.doesNotMatch(a.summary(), /only-in-b/);
});

test('phase-profile: summary always has a header even with zero phases', () => {
  const profile = createPhaseProfile('empty');
  const summary = profile.summary();
  assert.match(summary, /^\[empty\] phases total=\d+ms \(slowest first\):$/);
  assert.equal(summary.split('\n').length, 1);
});

// The completed-marker check used to
// require SQLite's file change counter to be byte-identical to the value stamped at
// migration-completion time, but startServer() legitimately writes both databases seconds
// after that capture, so the strict comparator failed on every boot. Authority is now
// identity (dev/ino) + non-regression (counter monotonic, schema cookie monotonic). This
// pins the behavioural contract AND greps the production source so the deleted strict
// comparator cannot be reintroduced under a different name.
test('completed-marker authority is identity + non-regression, not byte-exact equality', () => {
  const completedMarker = require('../bin/conversation-storage-completed-marker');
  assert.equal(completedMarker._exactDatabaseGeneration, undefined,
    'the strict byte-exact comparator must not exist');

  const { sameDatabaseGeneration } = require('../bin/conversation-storage-generation-evidence');
  const expected = { dev: '1', ino: '2', changeCounter: 10, schemaVersion: 5 };
  // A database written seconds later by ordinary schema initialization has a HIGHER
  // change counter and schema cookie, not an equal one -- that is the exact case a strict
  // `===` comparator rejected and this contract must accept.
  assert.equal(sameDatabaseGeneration(expected, { dev: '1', ino: '2', changeCounter: 11, schemaVersion: 6 }), true);
  assert.equal(sameDatabaseGeneration(expected, { dev: '1', ino: '2', changeCounter: 9, schemaVersion: 5 }), false);
  assert.equal(sameDatabaseGeneration(expected, { dev: '1', ino: '3', changeCounter: 11, schemaVersion: 6 }), false);

  const binDir = path.resolve(__dirname, '..', 'bin');
  for (const name of fs.readdirSync(binDir)) {
    if (!name.endsWith('.js')) continue;
    const text = fs.readFileSync(path.join(binDir, name), 'utf8');
    assert.doesNotMatch(text, /===\s*Number\(actual\.changeCounter/,
      `${name} must not reintroduce the strict change-counter comparator`);
  }
});

// Journal-side pendingReconcile bookkeeping never
// discards a completed migration -- requestProjectionReconcile/clearProjectionReconcile/
// noteProjectionReconcileAttempt only ever add/replace/clear the `pendingReconcile` field,
// leaving every other journal field (migrationId, irreversibleAt) untouched.
test('conversation-storage-reconcile: request/note/clear only ever touch pendingReconcile', () => {
  const {
    requestProjectionReconcile,
    clearProjectionReconcile,
    noteProjectionReconcileAttempt,
  } = require('../bin/conversation-storage-reconcile');
  // In-memory journal store: conversation-storage-reconcile.js's helpers reuse
  // auto-migration-lib's _readJson/_atomicWriteJson via a property access (not a
  // top-level destructure), so patching those two properties here keeps this a pure
  // unit test -- no real filesystem fixture.
  const autoMigrationLib = require('../bin/conversation-storage-auto-migration-lib');
  const originalReadJson = autoMigrationLib._readJson;
  const originalWriteJson = autoMigrationLib._atomicWriteJson;
  const journals = new Map();
  autoMigrationLib._readJson = (filePath) => journals.get(filePath) || null;
  autoMigrationLib._atomicWriteJson = (filePath, value) => { journals.set(filePath, value); };
  try {
    const journalPath = 'in-memory://conversation-storage-v2-migration.json';
    journals.set(journalPath, {
      schemaVersion: 1, migrationId: 'kept-id', state: 'complete', irreversibleAt: '2026-01-01T00:00:00Z',
    });
    assert.throws(() => requestProjectionReconcile(journalPath, { reason: 'not_a_real_reason' }), TypeError);

    const requested = requestProjectionReconcile(journalPath, {
      reason: 'canonical_projection_mismatch', mismatch: { missing: 2, changed: 0, staleCtmOrigin: 1 },
    });
    assert.equal(requested.attempts, 0);
    assert.equal(journals.get(journalPath).migrationId, 'kept-id');
    assert.equal(journals.get(journalPath).irreversibleAt, '2026-01-01T00:00:00Z');
    assert.deepEqual(journals.get(journalPath).pendingReconcile.mismatch, { missing: 2, changed: 0, staleCtmOrigin: 1 });

    const noted = noteProjectionReconcileAttempt(journalPath, { error: new Error('shadow verification failed') });
    assert.equal(noted.attempts, 1);
    assert.equal(noted.lastError, 'shadow verification failed');
    assert.equal(journals.get(journalPath).migrationId, 'kept-id', 'a failed reconcile attempt must never discard the completed marker');
    assert.equal(journals.get(journalPath).irreversibleAt, '2026-01-01T00:00:00Z');

    clearProjectionReconcile(journalPath);
    assert.equal(journals.get(journalPath).pendingReconcile, null);
    assert.equal(journals.get(journalPath).migrationId, 'kept-id');
  } finally {
    autoMigrationLib._readJson = originalReadJson;
    autoMigrationLib._atomicWriteJson = originalWriteJson;
  }
});

// The redrive scheduler's pure decision function, tested without real timers or a
// live worker -- persisted `attempts` (the journal's pendingReconcile.attempts, which
// survives restarts) reuses nextBootRepairsRetryDelayMs's fixed 3-step backoff, so a third
// failed attempt must stop instead of scheduling a fourth.
test('nextProjectionReconcileAction stops redriving after 3 persisted attempts', () => {
  const { nextProjectionReconcileAction } = require('../bin/conversation-storage-reconcile');
  const first = nextProjectionReconcileAction(0);
  assert.deepEqual(first, { action: 'dispatch', attempt: 1, delay: 5_000 });
  assert.deepEqual(nextProjectionReconcileAction(1), { action: 'dispatch', attempt: 2, delay: 15_000 });
  assert.deepEqual(nextProjectionReconcileAction(2), { action: 'dispatch', attempt: 3, delay: 60_000 });
  assert.deepEqual(nextProjectionReconcileAction(3), { action: 'stop', attempt: 4 });
  assert.deepEqual(nextProjectionReconcileAction(9), { action: 'stop', attempt: 10 });
});

// _scheduleProjectionReconcile must dispatch the
// resumable rebuildMemdaProjection op through the cooperative lane
// (_runCtmDbWorkerCooperativeSlice), never a bare worker.request — a bare dispatch trips
// assertDbOwnerOpDispatch's cooperative-lane guard on every attempt and the op never runs
// (see the "resumable DB owner operations over 250ms must run through the cooperative
// scheduler" evidence this fix addresses). Source-level check keeps this from silently
// regressing back to the bare form.
//
// It also pins the fix's single-writer contract for `pendingReconcile.attempts`: server.js's
// _scheduleProjectionReconcile must be the ONLY caller of noteProjectionReconcileAttempt (it
// notes on both a completed not-ok result and a dispatch-time rejection, so the function body
// must reference it at least twice), and the rebuildMemdaProjection worker case in
// workers/db-owner-worker.js must never call it itself — otherwise a real op throw is noted
// once by the worker case and again by server.js's `.catch`, double-counting the attempt and
// tripping nextProjectionReconcileAction's 3-step cap after two attempts instead of three.
test('_scheduleProjectionReconcile dispatches rebuildMemdaProjection through the cooperative lane', () => {
  const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const match = serverSource.match(/function _scheduleProjectionReconcile\(\) \{[\s\S]*?\n\}\n/);
  assert.ok(match, '_scheduleProjectionReconcile function body must be present in server.js');
  const body = match[0];
  assert.match(body, /_runCtmDbWorkerCooperativeSlice\(/, 'must dispatch via the cooperative-slice helper');
  assert.match(body, /'rebuildMemdaProjection'/, 'must still dispatch the rebuildMemdaProjection op');
  assert.doesNotMatch(body, /worker\.request\('rebuildMemdaProjection'/, 'must never dispatch via a bare worker.request');
  const noteCallCount = (body.match(/noteProjectionReconcileAttempt\(/g) || []).length;
  assert.ok(noteCallCount >= 2, `_scheduleProjectionReconcile must note the attempt in both failure branches (found ${noteCallCount})`);

  const workerSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/workers/db-owner-worker.js');
  const workerMatch = workerSource.match(/case 'rebuildMemdaProjection':[\s\S]*?(?=case 'verifyMemdaProjection':)/);
  assert.ok(workerMatch, "the rebuildMemdaProjection worker case must be present in workers/db-owner-worker.js");
  assert.doesNotMatch(
    workerMatch[0],
    /noteProjectionReconcileAttempt/,
    'the worker case must never note an attempt itself -- server.js is the single writer',
  );
});

// Pins the exact dispatch-guard behavior _scheduleProjectionReconcile's bare
// worker.request used to trip on every attempt -- rebuildMemdaProjection is declared
// resumable with expectedMs > 250, so dispatching it without viaCoopScheduler must throw,
// and the SAME declaration with viaCoopScheduler:true (what the cooperative-slice helper
// sets) must not.
test('assertDbOwnerOpDispatch rejects a bare rebuildMemdaProjection dispatch, accepts a cooperative one', () => {
  const { getDbOwnerDispatchDeclaration, assertDbOwnerOpDispatch } = require('../lib/db-owner-op-registry');
  const declaration = getDbOwnerDispatchDeclaration('rebuildMemdaProjection');
  assert.throws(
    () => assertDbOwnerOpDispatch(declaration, { priority: 'low', op: 'rebuildMemdaProjection' }),
    /resumable DB owner operations over 250ms must run through the cooperative scheduler/,
  );
  assert.doesNotThrow(
    () => assertDbOwnerOpDispatch(declaration, { priority: 'low', op: 'rebuildMemdaProjection', viaCoopScheduler: true }),
  );
});

// A dispatch-time rejection (the cooperative-lane guard above, or any other
// pre-op-body failure) never runs the rebuildMemdaProjection worker case, so nothing else
// calls noteProjectionReconcileAttempt for that attempt -- the fix's `.catch` branch must,
// or the journal's `attempts` counter never advances and nextProjectionReconcileAction
// keeps returning attempt=1 forever instead of stopping after 3.
test('noteProjectionReconcileAttempt on a temp journal advances attempts 0 -> 1 -> 2 until the redrive cap stops', () => {
  const os = require('node:os');
  const { noteProjectionReconcileAttempt, nextProjectionReconcileAction } = require('../bin/conversation-storage-reconcile');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-projection-reconcile-'));
  const journalPath = path.join(tmpDir, 'conversation-storage-v2-migration.json');
  try {
    fs.writeFileSync(journalPath, JSON.stringify({
      schemaVersion: 1, migrationId: 'temp-journal', state: 'complete',
      pendingReconcile: { requestedAt: new Date().toISOString(), reason: 'canonical_projection_mismatch', mismatch: null, attempts: 0, lastAttemptAt: null, lastError: null },
    }));
    let attempts = 0;
    let decision = nextProjectionReconcileAction(attempts);
    assert.equal(decision.action, 'dispatch');

    const firstNote = noteProjectionReconcileAttempt(journalPath, { error: new Error('dispatch rejected') });
    assert.equal(firstNote.attempts, 1);
    attempts = firstNote.attempts;
    decision = nextProjectionReconcileAction(attempts);
    assert.equal(decision.action, 'dispatch');

    const secondNote = noteProjectionReconcileAttempt(journalPath, { error: new Error('dispatch rejected') });
    assert.equal(secondNote.attempts, 2);
    attempts = secondNote.attempts;
    decision = nextProjectionReconcileAction(attempts);
    assert.equal(decision.action, 'dispatch');

    const thirdNote = noteProjectionReconcileAttempt(journalPath, { error: new Error('dispatch rejected') });
    assert.equal(thirdNote.attempts, 3);
    attempts = thirdNote.attempts;
    decision = nextProjectionReconcileAction(attempts);
    assert.equal(decision.action, 'stop', 'the redrive cap must engage after 3 persisted attempts');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// purgeCtmLegacy's row-delete list must never
// overlap the tables the contract itself declares are runtime control state -- that overlap
// would let a purge wipe live permission_log/approval_decisions/approval_observations rows.
// A database-identity change alone (new dev/ino,
// e.g. a repaired-file swap) is a re-bind, not a purge trigger, so it must live in its own
// class, disjoint from the reasons that still plan a full re-run.
test('PURGE_ROW_TABLES never overlaps control tables; generation change is REBIND_CLASS, not RERUN_CLASS', () => {
  const { PURGE_ROW_TABLES } = require('../../../tools/conversation-storage-v2-migration');
  const { CTM_POST_BOOT_CONTROL_TABLES } = require(CONTRACT_PATH);
  const { RERUN_CLASS, REBIND_CLASS } = require('../bin/conversation-storage-auto-migration-lib');

  assert.ok(PURGE_ROW_TABLES.length > 0);
  for (const table of PURGE_ROW_TABLES) {
    assert.equal(CTM_POST_BOOT_CONTROL_TABLES.has(table), false,
      `${table} is a control table and must never be in the purge row-delete list`);
  }
  for (const table of [
    'permission_log', 'approval_decisions', 'approval_observations',
    'ctm_runtime_input_envelopes', 'ctm_runtime_route_snapshots', 'ctm_runtime_approvals',
  ]) {
    assert.equal(CTM_POST_BOOT_CONTROL_TABLES.has(table), true, table);
    assert.equal(PURGE_ROW_TABLES.includes(table), false, table);
  }

  assert.equal(RERUN_CLASS.has('database_generation_changed'), false,
    'a database-identity change alone must not plan a purge re-run');
  assert.equal(REBIND_CLASS.has('database_generation_changed'), true);
  for (const code of RERUN_CLASS) assert.equal(REBIND_CLASS.has(code), false, code);
  assert.equal(RERUN_CLASS.has('unknown_conversation_table_rows'), false);
  assert.equal(REBIND_CLASS.has('unknown_conversation_table_rows'), false);
});

test('unknown_conversation_table_rows keeps identifier-shaped table names and collapses malformed ones', () => {
  const { sanitizeInspectionViolations } = require(CONTRACT_PATH);
  assert.deepEqual(sanitizeInspectionViolations([
    { code: 'unknown_conversation_table_rows', objectId: 'bad name;', count: 1 },
  ]), [{ code: 'unknown_conversation_table_rows', objectId: 'unknown_schema_object', count: 1 }]);
  let seed = 12345;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const alpha = 'abcdefghijklmnopqrstuvwxyz';
  const idChars = `${alpha}0123456789_`;
  const badChars = ' ;"\'-.\\/ABC';
  const cap = 1_000_000; // MAX_INSPECTION_VIOLATION_COUNT (module-private)
  for (let i = 0; i < 50; i += 1) {
    let id = alpha[rand(26)];
    for (let n = rand(30); n > 0; n -= 1) id += idChars[rand(idChars.length)];
    const [row] = sanitizeInspectionViolations([{ code: 'unknown_conversation_table_rows', objectId: id, count: 5_000_000 + i }]);
    assert.equal(row.objectId, id);
    assert.equal(row.count, cap);
  }
  for (let i = 0; i < 50; i += 1) {
    let id = `conversation_${idChars[rand(idChars.length)]}`;
    id += badChars[rand(badChars.length)] + idChars[rand(idChars.length)];
    const [row] = sanitizeInspectionViolations([{ code: 'unknown_conversation_table_rows', objectId: id, count: 3 }]);
    assert.equal(row.objectId, 'unknown_schema_object', id);
    assert.equal(row.count, 3);
  }
});

// A legacy CTM/brain backup is only ever retired on the SAME
// retention the run's own `.legacy-rollback.db` copies use, and only from a later boot -- the boot
// that runs the migration records the candidates instead of unlinking them. The floor has ONE owner
// (one constant), so the run's record pass and the boot-time expiry cannot drift apart, and the
// recording pass has no removal call at all to reach for.
test('the legacy-backup floor is the run\'s rollback retention, and the run boot records instead of unlinking', () => {
  const legacyRetention = require('../bin/conversation-storage-legacy-backup-retention');
  const { ROLLBACK_RETENTION_MS } = require('../bin/conversation-storage-auto-migration-lib');

  assert.equal(legacyRetention.ROLLBACK_RETENTION_MS, ROLLBACK_RETENTION_MS);
  assert.equal(typeof legacyRetention.sweepExpiredLegacyBackups, 'function');
  assert.equal(/unlink|rmSync|removeFile/.test(legacyRetention.recordLegacyBackupCandidates.toString()), false,
    'the run\'s pass must have no removal path');
});

// The expiry sweep of journaled legacy backups runs only on the boots that do NOT run the
// migration (clean already_complete and generation_rebound) -- never on a run or re-run boot. Every
// path that runs the migration takes the migration lock first, so every sweep call must precede it.
test('legacy backups are expired only on boots that do not run the migration', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '../bin/conversation-storage-auto-migration-lib.js'), 'utf8');
  const body = source.slice(source.indexOf('function runAutomaticConversationMigration('));
  const lockAt = body.indexOf('_acquireLock(paths.lockPath)');
  const calls = [...body.matchAll(/_sweepJournaledLegacyBackups\(previous, options\)/g)].map((m) => m.index);
  assert.ok(lockAt > 0, 'the run path takes the migration lock');
  assert.equal(calls.length, 2, 'one sweep on the clean already_complete return, one on the rebound return');
  for (const at of calls) assert.ok(at < lockAt, 'a sweep after the lock would unlink on a boot that runs the migration');
  assert.equal(/sweepExpiredLegacyBackups/.test(body), false, 'the lib reaches the sweep only through the guarded helper');
});
