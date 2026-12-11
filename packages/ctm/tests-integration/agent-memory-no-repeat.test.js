'use strict';
// @test-inputs: ../lib/agent-memory-broker.js ../lib/agent-memory-exclusions.js ../lib/storage/memory-injections-store.js ../lib/migrations/v76-memory-injections.js

// A note CTM has already handed this session is not handed again until the
// session is compacted.
//
// Obligations under test:
//   A note delivered on prompt 1 is NOT returned on prompt 2; another eligible note takes its
//          place (the exclusion is applied BEFORE the result budget is spent, so the turn is not
//          silently shorter).
//   A compaction row NEWER than the delivery makes the note eligible again: the exclusion
//          window starts at the session's newest compaction time.
//   A read that really FAILS (a reader that throws, a ledger whose SELECT breaks) sends NO
//          `exclude_ids` (today's request, byte for byte) and records exactly one closed code
//          (`exclude_unavailable`) on the attempt lane — while a database with no ledger table at all
//          is the empty answer (no code) and a session with no runtime events is the empty window.
//   More than 64 delivered ids: the 64 MOST RECENTLY delivered are the ones sent.
//
// Everything runs against an isolated temp sqlite file: no live database is opened, no
// in-tree path is written, and every handle is closed in the `finally`.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const brokerModule = require('../lib/agent-memory-broker');
const { createMemoryInjectionsStore, MAX_NOTES } = require('../lib/storage/memory-injections-store');

// A fixed small clock (seconds-scale, far inside the ledger's 90-day retention window whatever the
// wall clock says), so a fixture `at_ms` is never pruned and the numbers stay readable.
const CLOCK = 10_000;
const SESSION = 'ctm-fixture-session';

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────
// One isolated task-manager.db-shaped file per test; closed and removed in the `finally`.
async function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memory-no-repeat-'));
  let db = null;
  try {
    db = new Database(path.join(dir, 'task-manager.db'));
    return await fn(db);
  } finally {
    try { if (db) db.close(); } catch { /* expected: a fixture handle is closed exactly once */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function storeFor(db) {
  return createMemoryInjectionsStore({ getDb: () => db, now: () => CLOCK });
}

/** One DELIVERED injection row of this session, in the `inject` arm. */
function deliver(store, receiptId, atMs, noteIds) {
  assert.equal(store.recordInjection({
    receipt_id: receiptId,
    session_id: SESSION,
    client: 'claude',
    arm: 'inject',
    outcome: 'selected',
    note_ids: noteIds,
    at_ms: atMs,
  }), 1);
  assert.equal(store.markDelivery(receiptId, 'delivered', 'http_finish', atMs), 1);
}

function claim(overrides = {}) {
  return {
    ctm_session_id: SESSION,
    provider_session_id: 'prov-fixture-1',
    process_generation: 3,
    client: 'claude',
    prompt: 'what did we decide about the commit gate?',
    ...overrides,
  };
}

const IDENTITY = {
  session_id: SESSION,
  provider_session_id: 'prov-fixture-1',
  process_generation: 3,
  client: 'claude',
  repository_id: null,
};

/**
 * The transport seam with only the wire call replaced: it records the arguments CTM would send and
 * answers like Memda does — the first two eligible fixture notes, i.e. the excluded ids are left out
 * and the next ones take their place.
 */
function capturingRecall(captures, pool = ['note-fixture-1', 'note-fixture-2', 'note-fixture-3']) {
  return async (args) => {
    captures.push(args);
    const excluded = new Set(Array.isArray(args.exclude_ids) ? args.exclude_ids : []);
    const included = pool.filter((id) => !excluded.has(id)).slice(0, 2);
    return {
      status: 'ok',
      prompt_context: included.map((id) => `## ${id}\nbody of ${id}`).join('\n\n'),
      included_ids: included,
      diagnostics: [],
    };
  };
}

function brokerFor({ captures, store, attempts = [], recall = null, compactionTimeMs = () => 0, deliveredNoteIds = null }) {
  return brokerModule.createAgentMemoryBroker({
    resolveSession: async () => ({ ...IDENTITY }),
    recall: recall || capturingRecall(captures),
    recordAttempt: (record) => { attempts.push(record); },
    compactionTimeMs,
    deliveredNoteIds: deliveredNoteIds || ((sessionId, sinceMs) => store.listDeliveredNoteIds({ session_id: sessionId, since_ms: sinceMs })),
  });
}

// ── The store read ───────────────────────────────────────────────────────────────────────────────
test('listDeliveredNoteIds reads only this session\'s DELIVERED inject rows, newest first', async () => {
  await withDb(async (db) => {
    const store = storeFor(db);
    deliver(store, 'r-old', 1000, ['note-fixture-older']);
    deliver(store, 'r-new', 3000, ['note-fixture-new']);
    // NOT deliveries: a shadow arm, a still-selected observation, a failed delivery, another session.
    store.recordInjection({ receipt_id: 'r-shadow', session_id: SESSION, client: 'claude', arm: 'shadow', outcome: 'selected', note_ids: ['note-fixture-shadow'], at_ms: 4000 });
    store.recordInjection({ receipt_id: 'r-selected', session_id: SESSION, client: 'claude', arm: 'inject', outcome: 'selected', note_ids: ['note-fixture-selected'], at_ms: 4001 });
    store.recordInjection({ receipt_id: 'r-failed', session_id: SESSION, client: 'claude', arm: 'inject', outcome: 'selected', note_ids: ['note-fixture-failed'], at_ms: 4002 });
    store.markDelivery('r-failed', 'failed', 'http_error', 4003);
    store.recordInjection({ receipt_id: 'r-other', session_id: 'ctm-other-session', client: 'claude', arm: 'inject', outcome: 'selected', note_ids: ['note-fixture-other'], at_ms: 4004 });

    assert.deepEqual(store.listDeliveredNoteIds({ session_id: SESSION, since_ms: 0 }), [
      'note-fixture-new', 'note-fixture-older',
    ], 'distinct, most recently delivered first; shadow/selected/failed/foreign rows are not deliveries');
    // A window that starts AFTER the delivery leaves the note eligible again.
    assert.deepEqual(store.listDeliveredNoteIds({ session_id: SESSION, since_ms: 3000 }), ['note-fixture-new']);
    assert.deepEqual(store.listDeliveredNoteIds({ session_id: SESSION, since_ms: 3001 }), []);
    // A session that never received anything, and a malformed call, are both the empty list.
    assert.deepEqual(store.listDeliveredNoteIds({ session_id: 'ctm-nobody' }), []);
    assert.deepEqual(store.listDeliveredNoteIds({}), []);
  });
});

test('more than 64 delivered ids — the 64 most recently delivered are returned', async () => {
  await withDb(async (db) => {
    const store = storeFor(db);
    // Four rows of MAX_NOTES ids each, oldest row first, so the 70th id is the oldest of them all.
    const all = [];
    for (let row = 0; row < 4; row += 1) {
      const ids = [];
      for (let i = 0; i < MAX_NOTES; i += 1) ids.push(`note-fixture-${row * MAX_NOTES + i}`);
      all.push(...ids);
      deliver(store, `r-${row}`, 1000 + row, ids);
    }
    assert.equal(all.length, MAX_NOTES * 4);
    const ids = store.listDeliveredNoteIds({ session_id: SESSION, since_ms: 0 });
    assert.equal(ids.length, 64, 'never more than the wire bound');
    // Rows are read newest-delivery-first; a row keeps its own ranking order. 20 + 20 + 20 fills 60 of
    // the 64, so only the OLDEST row's first four ids survive and the rest of that row is dropped.
    assert.deepEqual(ids.slice(0, MAX_NOTES * 3), [...all.slice(MAX_NOTES * 3), ...all.slice(MAX_NOTES * 2, MAX_NOTES * 3), ...all.slice(MAX_NOTES, MAX_NOTES * 2)],
      'the three newest deliveries, newest first');
    assert.deepEqual(ids.slice(MAX_NOTES * 3), all.slice(0, 4), 'the oldest row contributes only what is left of the bound');
    for (const dropped of all.slice(4, MAX_NOTES)) assert.equal(ids.includes(dropped), false, dropped);
  });
});

// ── The broker ────────────────────────────────────────────────────────────────────
test('a note delivered on prompt 1 is excluded on prompt 2, and another note takes its place', async () => {
  await withDb(async (db) => {
    const store = storeFor(db);
    deliver(store, 'r-1', 1000, ['note-fixture-1']);
    const captures = [];
    const broker = brokerFor({ captures, store });

    const first = await broker.prepare(claim({ prompt: 'first prompt' }));
    // 'note-fixture-1' was delivered AFTER the (zero) compaction window, so it is not offered again.
    assert.deepEqual(captures[0].exclude_ids, ['note-fixture-1']);
    assert.deepEqual(first.included_ids, ['note-fixture-2', 'note-fixture-3'],
      'the excluded note does not spend the result budget — the next eligible notes are returned');
    assert.equal(first.status, 'ok');
  });
});

test('a session with nothing delivered sends no exclude_ids key at all (the pre-feature request)', async () => {
  await withDb(async (db) => {
    const captures = [];
    const broker = brokerFor({ captures, store: storeFor(db) });
    const result = await broker.prepare(claim());
    assert.equal(result.status, 'ok');
    assert.equal(Object.prototype.hasOwnProperty.call(captures[0], 'exclude_ids'), false);
    assert.deepEqual(result.included_ids, ['note-fixture-1', 'note-fixture-2']);
  });
});

test('the window starts at the session\'s newest compaction — newer than the delivery means eligible again', async () => {
  await withDb(async (db) => {
    const store = storeFor(db);
    deliver(store, 'r-1', 1000, ['note-fixture-1']);
    const captures = [];
    // The compaction happened AFTER the delivery, so this session's deliveries are all behind it.
    const broker = brokerFor({ captures, store, compactionTimeMs: () => 2000 });
    const result = await broker.prepare(claim({ prompt: 'after a compaction' }));
    assert.equal(Object.prototype.hasOwnProperty.call(captures[0], 'exclude_ids'), false,
      'a note delivered before the last compaction is eligible again');
    assert.deepEqual(result.included_ids, ['note-fixture-1', 'note-fixture-2']);
    // A compaction OLDER than the delivery keeps the note excluded.
    const after = [];
    const stillyBroker = brokerFor({ captures: after, store, compactionTimeMs: () => 500 });
    await stillyBroker.prepare(claim({ prompt: 'before the delivery' }));
    assert.deepEqual(after[0].exclude_ids, ['note-fixture-1']);
  });
});

test('a compaction read that throws sends no exclude_ids and records one closed code', async () => {
  await withDb(async (db) => {
    const store = storeFor(db);
    deliver(store, 'r-1', 1000, ['note-fixture-1']);
    const captures = [];
    const attempts = [];
    let calls = 0;
    const broker = brokerFor({
      captures,
      store,
      attempts,
      compactionTimeMs: () => { calls += 1; throw new Error('PRIVATE /abs/path token'); },
    });
    const result = await broker.prepare(claim({ prompt: 'the read is unavailable' }));
    assert.equal(calls, 1);
    assert.equal(result.status, 'ok', 'the prompt is served exactly as before');
    assert.equal(Object.prototype.hasOwnProperty.call(captures[0], 'exclude_ids'), false,
      'an unavailable read sends today\'s request, byte for byte');
    assert.deepEqual(result.included_ids, ['note-fixture-1', 'note-fixture-2']);
    assert.equal(attempts.length, 1);
    assert.deepEqual(attempts[0].backend_codes, ['exclude_unavailable'],
      'exactly one closed code, and no free text from the failure');
    // The caller-facing envelope is untouched by the code — it rides the internal attempt lane only.
    assert.deepEqual(Object.keys(result).sort(), ['context', 'included_ids', 'receipt_id', 'status']);
  });
});

test('a delivered-id read that throws is handled the same way (no exclusions, one code)', async () => {
  await withDb(async (db) => {
    const captures = [];
    const attempts = [];
    const broker = brokerFor({
      captures,
      store: storeFor(db),
      attempts,
      deliveredNoteIds: () => { throw new Error('PRIVATE /abs/path token'); },
    });
    await broker.prepare(claim({ prompt: 'the ledger is unreadable' }));
    assert.equal(Object.prototype.hasOwnProperty.call(captures[0], 'exclude_ids'), false);
    assert.deepEqual(attempts[0].backend_codes, ['exclude_unavailable']);
  });
});

test('a database with NO ledger table excludes nothing and records no code', async () => {
  await withDb(async (db) => {
    // A fresh database: the read path never creates `memory_injections`, so this is the "nothing was
    // ever delivered here" answer — NOT a failure, and therefore not a diagnostic.
    const store = storeFor(db);
    assert.deepEqual(store.listDeliveredNoteIds({ session_id: SESSION, since_ms: 0 }), []);
    const captures = [];
    const attempts = [];
    const broker = brokerFor({ captures, attempts, store });
    const result = await broker.prepare(claim({ prompt: 'a database that never saw a delivery' }));
    assert.equal(result.status, 'ok');
    assert.equal(Object.prototype.hasOwnProperty.call(captures[0], 'exclude_ids'), false);
    assert.deepEqual(result.included_ids, ['note-fixture-1', 'note-fixture-2']);
    assert.deepEqual(attempts[0].backend_codes, [], 'an empty ledger is not a failure');
  });
});

test('a ledger read that really FAILS (not "no such table") propagates and records one code', async () => {
  // The handle is there; the READ is what breaks — the one case that must be diagnosable rather than
  // silently reading as "this session received nothing".
  const broken = {
    prepare() {
      const err = new Error('PRIVATE /abs/path SQLITE_IOERR: disk I/O error');
      err.code = 'SQLITE_IOERR';
      throw err;
    },
  };
  const store = createMemoryInjectionsStore({ getDb: () => broken, now: () => CLOCK });
  assert.throws(() => store.listDeliveredNoteIds({ session_id: SESSION, since_ms: 0 }),
    /SQLITE_IOERR/, 'the store itself must not swallow a broken read');
  const captures = [];
  const attempts = [];
  const broker = brokerFor({ captures, attempts, store });
  const result = await broker.prepare(claim({ prompt: 'the ledger is broken' }));
  assert.equal(result.status, 'ok', 'the prompt is served exactly as before');
  assert.equal(Object.prototype.hasOwnProperty.call(captures[0], 'exclude_ids'), false,
    'an unreadable ledger sends today\'s request, byte for byte');
  assert.deepEqual(attempts[0].backend_codes, ['exclude_unavailable'],
    'exactly one closed code, and no free text from the failure');
});

test('the broker sends at most 64 excluded ids, most recently delivered first', async () => {
  await withDb(async (db) => {
    const store = storeFor(db);
    const all = [];
    for (let row = 0; row < 4; row += 1) {
      const ids = [];
      for (let i = 0; i < MAX_NOTES; i += 1) ids.push(`note-fixture-${row * MAX_NOTES + i}`);
      all.push(...ids);
      deliver(store, `r-${row}`, 1000 + row, ids);
    }
    const captures = [];
    const broker = brokerFor({ captures, store });
    await broker.prepare(claim({ prompt: 'seventy notes already delivered' }));
    const sent = captures[0].exclude_ids;
    assert.equal(sent.length, brokerModule.MAX_EXCLUDE_IDS);
    assert.equal(sent.length, 64);
    assert.equal(sent[0], all[MAX_NOTES * 3], 'the newest delivery rides first');
    for (const dropped of all.slice(4, MAX_NOTES)) assert.equal(sent.includes(dropped), false, dropped);
    // The list is exactly what the store's own bounded read produced — the broker adds nothing.
    assert.deepEqual(sent, store.listDeliveredNoteIds({ session_id: SESSION, since_ms: 0 }));
  });
});

test('boundedExcludeIds drops anything that is not a bounded string, and truncates', () => {
  assert.deepEqual(brokerModule.boundedExcludeIds(['a', 'a', '', 7, null, undefined, {}, 'x'.repeat(201), 'b']), ['a', 'b']);
  assert.deepEqual(brokerModule.boundedExcludeIds('not-an-array'), []);
  const many = [];
  for (let i = 0; i < 70; i += 1) many.push(`note-fixture-${i}`);
  assert.equal(brokerModule.boundedExcludeIds(many).length, 64);
  assert.equal(brokerModule.boundedExcludeIds(many)[0], 'note-fixture-0', 'the caller\'s own order is preserved');
});
