'use strict';
// Measure the second writer.
//
// On the live hub `session-integrity` recovery zeroes agent_sessions.file_size for legacy
// `missing_file` rows, then the 10-minute `jsonl-reconciliation` job re-derives the size from
// the transcript on disk and writes the old value back. To prove that ordering (rather than
// guess) the reconciliation run now records every row whose stored size is 0 while disk
// reports a positive size, and logs one line per run.
//
// refreshExistingMetadata is a closure inside the scheduler run and cannot be reached from a
// unit test, so the "is this a restored-from-zero row" decision and the line formatting are
// extracted into the two pure helpers below.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { restoredZeroEntry, formatRestoredZeroLine } = require('../lib/session-jobs');
const {
  applyReconciliationBatch, attachReconCounts, readReconSessionCounts,
  isPoolAbsentError, isAdmissionRefusal, _resetDeferredReconCounts, _deferredReconCountsState,
  DEFERRED_RECON_COUNT_CAP,
} = require('../lib/jsonl-reconciliation-batch');
const { DB_OWNER_PAYLOAD_LIMITS } = require('../lib/db-owner-payload-limits');
const { getReadPoolOp } = require('../lib/read-pool-op-registry');
const { runExtensionOp, EXTENSION_OPS } = require('../lib/read-pool-extension-ops');

// The deferral queue/log state is module-lifetime in production (the db-owner worker and the
// scheduler job share this process). Isolate every case here so a refusal in one test cannot leak a
// queued unit into the next (which would make `attachReconCounts` issue a pooled read it should not).
test.beforeEach(() => { _resetDeferredReconCounts(); });

// The metadata unit's count
// subquery reads conversation_text_items_v2/conversation_item_placement_v2, which live in the
// FIREHOSE file (rowsHandle), NOT the core file the unit write-locks. On HEAD that read ran INSIDE
// the core write transaction, so the core write lock stayed held for the whole cold read (seconds per
// session). The fix reads the count before the transaction
// opens. These two tests pin that with fake handles that record whether the core transaction was open
// when the firehose count ran -- they FAIL on HEAD (the read runs inside the txn) and PASS after the
// fix, independent of wall-clock and of any real SQLite handle.
function fakeCoreHandle() {
  const state = { inTxn: false, countWrites: [] };
  const handle = {
    prepare: (sql) => ({
      run: (...args) => {
        if (/user_msg_count/.test(sql)) state.countWrites.push(args);
        return { changes: 1 };
      },
      get: () => null,
      all: () => [],
    }),
    transaction(fn) {
      return (...args) => {
        state.inTxn = true;
        try { return fn(...args); } finally { state.inTxn = false; }
      };
    },
  };
  return { handle, state };
}

// A rows handle whose COUNT(*) get() records whether the CORE transaction was open at that instant.
function fakeRowsHandle(state, totalsBySession) {
  const reads = [];
  return {
    reads,
    prepare(sql) {
      if (/sqlite_master/.test(sql)) return { get: () => ({ ok: 1 }) };
      if (/COUNT\(\*\)/.test(sql)) {
        return {
          get: (id) => {
            reads.push({ id, duringCoreTxn: state.inTxn });
            return totalsBySession[String(id)] || { total: 0, users: 0 };
          },
        };
      }
      return { get: () => null };
    },
  };
}

function runMetadataUnitWith(item, totals = {}) {
  const { handle, state } = fakeCoreHandle();
  const rowsHandle = fakeRowsHandle(state, totals);
  const result = applyReconciliationBatch({
    handle,
    rowsHandle,
    payload: { metadataUpdates: [item] },
    db: {},
    reapStubAgentRows: () => 0,
  });
  return { result, rowsHandle, state };
}

function runMetadataUnit(totals) {
  return runMetadataUnitWith({
    sessionId: 's1', ctmSessionId: 'c1', updateFileMetadata: false, reconcileCountFromRows: true,
  }, totals);
}

test('restoredZeroEntry flags a zeroed row re-derived to a positive size', () => {
  const entry = restoredZeroEntry(
    { file_size: 0, ctm_session_id: 'ctm-1' },
    'agent-1',
    3644,
    '/tmp/x.jsonl',
    { state: 'plain' }
  );
  assert.deepEqual(entry, {
    id: 'agent-1',
    ctm: 'ctm-1',
    filePath: '/tmp/x.jsonl',
    statState: 'plain',
    size: 3644,
  });
});

test('restoredZeroEntry ignores rows that are not zeroed', () => {
  const existing = { file_size: 3644, ctm_session_id: 'ctm-1' };
  assert.equal(restoredZeroEntry(existing, 'agent-1', 3644, '/tmp/x.jsonl', { state: 'plain' }), null);
});

test('restoredZeroEntry ignores a zeroed row whose transcript is still empty', () => {
  const existing = { file_size: 0, ctm_session_id: 'ctm-1' };
  assert.equal(restoredZeroEntry(existing, 'agent-1', 0, '/tmp/x.jsonl', { state: 'missing' }), null);
});

test('restoredZeroEntry tolerates a missing stat and a null-ish existing row', () => {
  const entry = restoredZeroEntry({ file_size: 0 }, 'agent-1', 10, '/tmp/x.jsonl', null);
  assert.equal(entry.statState, '');
  assert.equal(entry.ctm, '');
});

test('formatRestoredZeroLine counts every row but lists at most 10', () => {
  const entries = Array.from({ length: 12 }, (_, i) => ({ id: `id-${i}`, size: i + 1 }));
  const line = formatRestoredZeroLine(entries);
  assert.ok(line.startsWith('[jsonl-reconciliation] restored file_size on 12 zeroed row(s): '), line);
  const payload = JSON.parse(line.slice(line.indexOf(': ') + 2));
  assert.equal(payload.length, 10, 'payload is bounded to the first 10 rows');
  assert.equal(payload[0].id, 'id-0');
});

test('formatRestoredZeroLine reports a single row verbatim', () => {
  const line = formatRestoredZeroLine([{ id: 'a', ctm: 'c', filePath: '/f', statState: 'plain', size: 3644 }]);
  assert.equal(
    line,
    '[jsonl-reconciliation] restored file_size on 1 zeroed row(s): [{"id":"a","ctm":"c","filePath":"/f","statState":"plain","size":3644}]'
  );
});

test('a metadata unit reads its count on the rows handle BEFORE the core write transaction opens', () => {
  const { result, rowsHandle } = runMetadataUnit({ s1: { total: 3, users: 2 } });
  assert.equal(result.countsReconciled, 1, 'the count reconcile still lands');
  assert.equal(rowsHandle.reads.length, 1, 'one count read for one metadata unit');
  assert.equal(rowsHandle.reads[0].duringCoreTxn, false,
    'the firehose count read must NOT happen inside the core write transaction');
});

test('the ctmSessionId fallback count read also happens outside the core transaction', () => {
  // sessionId 's1' has no visible items (total 0) -> the op falls back to ctmSessionId 'c1'.
  const { result, rowsHandle } = runMetadataUnit({ s1: { total: 0, users: 0 }, c1: { total: 4, users: 2 } });
  assert.equal(result.countsReconciled, 1, 'the fallback count reconciles');
  assert.deepEqual(rowsHandle.reads.map((r) => r.id), ['s1', 'c1'], 'both the primary and fallback reads ran');
  assert.ok(rowsHandle.reads.every((r) => r.duringCoreTxn === false),
    'neither count read may run inside the core write transaction');
});

// --- the count read moves off the serial worker ---------------------------------------------------
// The first change moved the count read out of the core write TRANSACTION but left it on the SERIAL
// db-owner worker: one thread, one op at a time (workers/db-owner-worker/parts/03-row-cursor.js
// `_pump()` returns while `S.active` is set), so a cold FIREHOSE COUNT can delay every queued urgent op
// by the whole dispatch -- a cold count can take seconds per metadata unit. The
// fix resolves the count on the READ POOL and passes it in as
// `item.counts`, so the op reads no rows at all; the in-worker read survives only as the fallback for a
// caller that supplies no count. The first test below FAILS on the pre-fix code (one rowsHandle read).

test('a payload-supplied count reads NO rows inside the op', () => {
  const { result, rowsHandle, state } = runMetadataUnitWith({
    sessionId: 's1', ctmSessionId: 'c1', updateFileMetadata: false, reconcileCountFromRows: true,
    counts: { total: 7, users: 3 },
  });
  assert.equal(result.countsReconciled, 1, 'the supplied count reconciles');
  assert.deepEqual(state.countWrites, [[3, 's1', 3]], 'the supplied users value reached the keyed UPDATE');
  assert.equal(rowsHandle.reads.length, 0,
    'an item that supplied its count must not touch rowsHandle at all — that read is what blocks the worker');
});

test('an item with no supplied count still reads rowsHandle (old callers keep working)', () => {
  const { result, rowsHandle } = runMetadataUnit({ s1: { total: 3, users: 2 } });
  assert.equal(result.countsReconciled, 1, 'the fallback read reconciles');
  assert.equal(rowsHandle.reads.length, 1, 'the in-worker read is the fallback, not a removed path');
});

test('a supplied count is ignored unless the item asked to reconcile counts', () => {
  const { result, rowsHandle, state } = runMetadataUnitWith({
    sessionId: 's1', ctmSessionId: 'c1', updateFileMetadata: false, reconcileCountFromRows: false,
    counts: { total: 7, users: 3 },
  });
  assert.equal(result.countsReconciled, 0);
  assert.deepEqual(state.countWrites, []);
  assert.equal(rowsHandle.reads.length, 0, 'no reconcile, no read');
});

test('a supplied {total:0} count writes nothing AND reads ZERO rows (a resolved "nothing to count")', () => {
  // The supplied count is a pool ANSWER, not a cache miss: `attachReconCounts` already applied the
  // sessionId-then-ctmSessionId precedence, so the op must not re-read rowsHandle -- not even to try the
  // ctm id (which the fixture WOULD answer 5 for, proving the fallback is not consulted).
  const { result, rowsHandle, state } = runMetadataUnitWith({
    sessionId: 's1', ctmSessionId: 'c1', updateFileMetadata: false, reconcileCountFromRows: true,
    counts: { total: 0, users: 0 },
  }, { c1: { total: 5, users: 2 } });
  assert.equal(result.countsReconciled, 0, 'a false zero must never be reconciled onto the row');
  assert.deepEqual(state.countWrites, []);
  assert.equal(rowsHandle.reads.length, 0,
    'a supplied zero is a resolved answer -- the op must not keep the serial worker busy re-reading rows');
});

test('attachReconCounts resolves the whole batch in ONE pooled read and writes item.counts', async () => {
  const calls = [];
  const batch = [
    { sessionId: 's1', ctmSessionId: 'c1', reconcileCountFromRows: true },
    { sessionId: 's2', ctmSessionId: '', reconcileCountFromRows: true },
    { sessionId: 's3', reconcileCountFromRows: true },
    { sessionId: 's4', reconcileCountFromRows: false },
  ];
  const out = await attachReconCounts(batch, {
    dbModule: { getDbPath: () => '/data/task-manager.db' },
    request: (op, payload, options) => {
      calls.push({ op, payload, options });
      return Promise.resolve({
        counts: { s1: { total: 7, users: 3 }, s2: { total: 0, users: 0 }, c1: { total: 9, users: 4 } },
      });
    },
  });
  assert.equal(out, batch, 'the counts are attached in place — the caller keeps dispatching this batch');
  assert.equal(calls.length, 1, 'ONE pooled read for the whole batch, never one per item');
  assert.equal(calls[0].op, 'reconSessionCounts');
  assert.deepEqual(calls[0].payload, { dbPath: '/data/task-manager.db', sessionIds: ['s1', 'c1', 's2', 's3'] });
  assert.equal(calls[0].options.timeoutMs, 30_000, 'the pool call names its own timeout (read-pool-caller-lint)');
  assert.deepEqual(batch[0].counts, { total: 7, users: 3 }, 'the session id wins over the ctm id');
  assert.deepEqual(batch[1].counts, { total: 0, users: 0 },
    'a zero the POOL answered is attached: the op then writes nothing and, crucially, re-reads nothing');
  assert.deepEqual(batch[2].counts, { total: 0, users: 0 },
    'a session the pool answered nothing for is a resolved zero too -- the worker never re-reads it');
  assert.equal(batch[3].counts, undefined, 'an item that does not reconcile counts is never touched');
});

// The pool answered, and both ids came back zero/absent. The answer is attached so
// the resolution is FINAL on the caller side -- the op must not fall back to its own in-worker read.
test('attachReconCounts attaches {total:0,users:0} when the pool answers zero for both ids', async () => {
  const batch = [
    { sessionId: 's1', ctmSessionId: 'c1', reconcileCountFromRows: true },
    { sessionId: 's2', ctmSessionId: 'c2', reconcileCountFromRows: true },
  ];
  await attachReconCounts(batch, {
    dbModule: { getDbPath: () => '/data/task-manager.db' },
    // s1's ids answer an explicit zero; s2's ids are absent from the map entirely.
    request: () => Promise.resolve({ counts: { s1: { total: 0, users: 0 }, c1: { total: 0, users: 0 } } }),
  });
  assert.deepEqual(batch[0].counts, { total: 0, users: 0 }, 'an explicit zero is attached');
  assert.deepEqual(batch[1].counts, { total: 0, users: 0 }, 'an absent id is a resolved zero, not "unknown"');
});

test('attachReconCounts falls back to the ctm id when the session id answers zero', async () => {
  const batch = [{ sessionId: 's1', ctmSessionId: 'c1', reconcileCountFromRows: true }];
  await attachReconCounts(batch, {
    dbModule: { getDbPath: () => '/data/task-manager.db' },
    request: () => Promise.resolve({ counts: { s1: { total: 0, users: 0 }, c1: { total: 4, users: 2 } } }),
  });
  assert.deepEqual(batch[0].counts, { total: 4, users: 2 },
    'the same sessionId-then-ctmSessionId precedence the in-worker read uses');
});

// --- an admission refusal DEFERS instead of re-running the count on the serial worker -----------------
// A `pooled count read failed` line carrying
// `QUEUE_FULL ... admission is paused: reconSessionCounts` must not re-run the FIREHOSE count on the
// db-owner worker -- that is the regression. Under pressure the count is DEFERRED: the metadata
// unit still commits, the count item is marked `countsDeferred` (the op skips its in-worker read), and the
// session is queued for a later pass.
test('a QUEUE_FULL admission refusal DEFERS the count — never falls back to the worker', async () => {
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...args) => { warnings.push(args); };
  let batch;
  try {
    batch = [{ sessionId: 's1', ctmSessionId: 'c1', updateFileMetadata: false, reconcileCountFromRows: true }];
    const out = await attachReconCounts(batch, {
      dbModule: { getDbPath: () => '/data/task-manager.db' },
      request: () => Promise.reject(Object.assign(
        new Error('read-pool batch admission is paused: reconSessionCounts'), { code: 'QUEUE_FULL' })),
      now: () => 1_000,
    });
    assert.equal(out, batch, 'the batch is dispatched unchanged -- the metadata half still goes to the worker');
    assert.equal(batch[0].countsDeferred, true, 'the item carries the defer marker');
    assert.equal(batch[0].counts, undefined, 'no count was resolved');
    assert.deepEqual(_deferredReconCountsState(), { size: 1, dropped: 0 },
      'the unit is queued for a later pass (bounded, de-duplicated by session id)');
  } finally {
    console.warn = realWarn;
  }
  assert.equal(warnings.length, 1, 'the first refusal logs');
  assert.match(String(warnings[0][0]), /^\[jsonl-reconciliation\] pooled count deferred:/);
  // The op honors the marker: no rows read, no count write -- but the file-metadata half still commits.
  const { result, rowsHandle, state } = runMetadataUnitWith(batch[0], { s1: { total: 9, users: 4 } });
  assert.equal(result.countsReconciled, 0, 'the deferred count must NOT run on the serial worker');
  assert.equal(rowsHandle.reads.length, 0, 'no in-worker count read at all');
  assert.deepEqual(state.countWrites, [], 'no count write');
  assert.equal(result.metadataUpdated, 1, 'the metadata unit still commits');
});

test('every admission-style refusal defers (breaker, slot timeout, wait budget, expiry, bulk timeout)', async () => {
  const realWarn = console.warn;
  console.warn = () => {};
  try {
    for (const code of ['CTM_READ_POOL_BREAKER_OPEN', 'CTM_READ_POOL_SLOT_TIMEOUT',
      'CTM_READ_POOL_WAIT_BUDGET_EXCEEDED', 'CTM_READ_POOL_REQUEST_EXPIRED', 'CTM_BULK_TIMEOUT']) {
      _resetDeferredReconCounts();
      const batch = [{ sessionId: `s-${code}`, ctmSessionId: '', reconcileCountFromRows: true }];
      await attachReconCounts(batch, {
        dbModule: { getDbPath: () => '/data/task-manager.db' },
        request: () => Promise.reject(Object.assign(new Error('refused'), { code })),
        now: () => 1_000,
      });
      assert.equal(batch[0].countsDeferred, true, `${code} must defer`);
    }
  } finally {
    console.warn = realWarn;
  }
});

test('a pool-ABSENT refusal (CTM_READ_POOL_INACTIVE) still falls back to the in-worker read', async () => {
  const warned = [];
  const realWarn = console.warn;
  console.warn = (...args) => { warned.push(args); };
  let batch;
  try {
    batch = [{ sessionId: 's1', ctmSessionId: '', updateFileMetadata: false, reconcileCountFromRows: true }];
    const out = await attachReconCounts(batch, {
      dbModule: { getDbPath: () => '/data/task-manager.db' },
      request: () => Promise.reject(Object.assign(
        new Error('CTM read pool is not active'), { code: 'CTM_READ_POOL_INACTIVE' })),
    });
    assert.equal(out, batch, 'a pool-absent refusal does not fail the metadata pass');
    assert.equal(batch[0].countsDeferred, undefined, 'pool-absent is NOT a deferral');
    assert.equal(batch[0].counts, undefined, 'no counts were resolved -- the op falls back to its own read');
    assert.equal(_deferredReconCountsState().size, 0, 'nothing is queued when there is no pool to defer TO');
  } finally {
    console.warn = realWarn;
  }
  assert.equal(warned.length, 1, 'exactly one bounded line per batch');
  assert.match(String(warned[0][0]), /^\[jsonl-reconciliation\] pooled count read failed/);
  assert.match(String(warned[0][1]), /CTM_READ_POOL_INACTIVE/, 'the code is named');
  assert.ok(String(warned[0][1]).length <= 300, 'the line is bounded');
  const { result, rowsHandle } = runMetadataUnitWith(batch[0], { s1: { total: 3, users: 2 } });
  assert.equal(result.countsReconciled, 1, 'the in-worker read is still the source and it reconciles');
  assert.equal(rowsHandle.reads.length, 1);
});

// The rule is "fallback ONLY for pool-absent", so even a genuine fault defers rather than
// re-running the count on the worker. Review fix: it is not hidden in the admission aggregate either --
// it takes its own `console.error` window so a real fault stays visible.
test('a genuine pool error (SQLITE_ERROR) also defers — and logs through its own console.error window', async () => {
  const warned = [];
  const errored = [];
  const realWarn = console.warn;
  const realError = console.error;
  console.warn = (...args) => { warned.push(args); };
  console.error = (...args) => { errored.push(args); };
  let batch;
  try {
    batch = [{ sessionId: 's1', ctmSessionId: '', updateFileMetadata: false, reconcileCountFromRows: true }];
    await attachReconCounts(batch, {
      dbModule: { getDbPath: () => '/data/task-manager.db' },
      request: () => Promise.reject(Object.assign(
        new Error('no such table: conversation_text_items_v2'), { code: 'SQLITE_ERROR' })),
      now: () => 1_000,
    });
    assert.equal(batch[0].countsDeferred, true, 'a genuine error defers too -- the worker is never asked');
    assert.equal(batch[0].counts, undefined);
    assert.equal(_deferredReconCountsState().size, 1);
  } finally {
    console.warn = realWarn;
    console.error = realError;
  }
  assert.equal(warned.length, 0, 'a genuine fault does NOT go into the admission aggregate');
  assert.equal(errored.length, 1, 'a genuine fault logs once, on its own channel');
  assert.match(String(errored[0][0]), /^\[jsonl-reconciliation\] pooled count deferred \(fault\):/);
  assert.match(String(errored[0][0]), /code=SQLITE_ERROR/, 'the code is named');
  assert.ok(String(errored[0][0]).length <= 400, 'the fault line is bounded');
});

test('the fault window is its own 30 s throttle, counted separately from the admission aggregate', async () => {
  const warned = [];
  const errored = [];
  const realWarn = console.warn;
  const realError = console.error;
  console.warn = (...args) => { warned.push(args.join(' ')); };
  console.error = (...args) => { errored.push(args.join(' ')); };
  const clock = { t: 10_000 };
  try {
    const batch = [{ sessionId: 's1', ctmSessionId: '', reconcileCountFromRows: true }];
    const fault = () => attachReconCounts(batch, {
      dbModule: { getDbPath: () => '/data/task-manager.db' },
      request: () => Promise.reject(Object.assign(new Error('boom'), { code: 'SQLITE_ERROR' })),
      now: () => clock.t,
    });
    await fault();
    await fault();
    assert.equal(errored.length, 1, 'two faults inside the window log once');
    assert.match(errored[0], /faults=1/, 'the fault counter starts at 1');
    clock.t += 31_000;
    await fault();
    assert.equal(errored.length, 2, 'the next window logs again');
    assert.match(errored[1], /faults=3/, 'the suppressed faults are counted into the next line');
    assert.equal(warned.length, 0, 'the admission aggregate never carries a fault');
  } finally {
    console.warn = realWarn;
    console.error = realError;
  }
});

test('isAdmissionRefusal names exactly the pool admission codes', () => {
  for (const code of ['QUEUE_FULL', 'CTM_READ_POOL_BREAKER_OPEN', 'CTM_READ_POOL_SLOT_TIMEOUT',
    'CTM_READ_POOL_WAIT_BUDGET_EXCEEDED', 'CTM_READ_POOL_REQUEST_EXPIRED', 'CTM_BULK_TIMEOUT']) {
    assert.equal(isAdmissionRefusal({ code }), true, `${code} is an admission refusal`);
  }
  for (const code of ['SQLITE_ERROR', 'CTM_READ_POOL_INACTIVE', 'ABORT_ERR', '']) {
    assert.equal(isAdmissionRefusal({ code }), false, `${code || '(none)'} is not an admission refusal`);
  }
});

test('a later successful pooled read drains the deferred queue and lands the counts', async () => {
  // Pass 1: refused -> s1 is queued.
  const refused = [{ sessionId: 's1', ctmSessionId: 'c1', updateFileMetadata: false, reconcileCountFromRows: true }];
  await attachReconCounts(refused, {
    dbModule: { getDbPath: () => '/data/task-manager.db' },
    request: () => Promise.reject(Object.assign(new Error('paused'), { code: 'QUEUE_FULL' })),
    now: () => 1_000,
  });
  assert.equal(_deferredReconCountsState().size, 1);
  // Pass 2: the batch no longer carries s1 (its metadata did not change); the queued unit is retried and
  // lands as a synthetic count-only item, so the count is not lost.
  const batch = [{ sessionId: 's2', ctmSessionId: '', reconcileCountFromRows: true }];
  const calls = [];
  const out = await attachReconCounts(batch, {
    dbModule: { getDbPath: () => '/data/task-manager.db' },
    request: (op, payload) => {
      calls.push(payload.sessionIds);
      return Promise.resolve({ counts: { s1: { total: 5, users: 2 }, s2: { total: 1, users: 1 } } });
    },
  });
  assert.equal(out, batch);
  assert.deepEqual(calls, [['s2', 's1', 'c1']], 'the retry merges the queued unit into the pooled read');
  assert.deepEqual(batch[0].counts, { total: 1, users: 1 }, 'the current item resolves');
  assert.equal(batch.length, 2, 'the un-rediscovered deferred session lands as a synthetic item');
  assert.deepEqual(batch[1], {
    sessionId: 's1', ctmSessionId: 'c1', updateFileMetadata: false, reconcileCountFromRows: true,
    counts: { total: 5, users: 2 },
  });
  assert.equal(_deferredReconCountsState().size, 0, 'the queue drained on success');
});

// session-jobs.js dispatches batches of 25 and the op's boundedPayloadArray THROWS
// CTM_DB_OWNER_PAYLOAD_TOO_LARGE above DB_OWNER_PAYLOAD_LIMITS.reconMetadata (25). A FULL batch therefore
// takes ZERO retry units -- appending one used to kill the whole reconciliation pass.
test('a full 25-item batch takes NO retry unit — the payload never overflows the receiver cap', async () => {
  const realWarn = console.warn;
  console.warn = () => {};
  try {
    // Three units queued by an earlier refusal.
    await attachReconCounts([
      { sessionId: 'd1', ctmSessionId: '', reconcileCountFromRows: true },
      { sessionId: 'd2', ctmSessionId: '', reconcileCountFromRows: true },
      { sessionId: 'd3', ctmSessionId: '', reconcileCountFromRows: true },
    ], {
      dbModule: { getDbPath: () => '/data/task-manager.db' },
      request: () => Promise.reject(Object.assign(new Error('paused'), { code: 'QUEUE_FULL' })),
      now: () => 1_000,
    });
    assert.equal(_deferredReconCountsState().size, 3, 'three units queued');

    const batch = [];
    for (let i = 0; i < 25; i += 1) {
      batch.push({ sessionId: `s${i}`, ctmSessionId: '', updateFileMetadata: false, reconcileCountFromRows: true });
    }
    const calls = [];
    await attachReconCounts(batch, {
      dbModule: { getDbPath: () => '/data/task-manager.db' },
      request: (op, payload) => { calls.push(payload.sessionIds); return Promise.resolve({ counts: {} }); },
    });
    assert.equal(batch.length, DB_OWNER_PAYLOAD_LIMITS.reconMetadata, 'the payload stays at the cap');
    assert.equal(calls.length, 1);
    for (const id of ['d1', 'd2', 'd3']) {
      assert.equal(calls[0].includes(id), false, `${id} is not requested when the batch has no room`);
    }
    assert.equal(_deferredReconCountsState().size, 3, 'the untaken units stay queued for a later pass');
    // The regression itself: the op body must accept the payload the caller just built.
    assert.doesNotThrow(() => {
      const { handle, state } = fakeCoreHandle();
      applyReconciliationBatch({
        handle, rowsHandle: fakeRowsHandle(state, {}), payload: { metadataUpdates: batch }, db: {},
        reapStubAgentRows: () => 0,
      });
    }, 'a full batch plus deferred units must not throw CTM_DB_OWNER_PAYLOAD_TOO_LARGE');
  } finally {
    console.warn = realWarn;
  }
});

test('a 20-item batch takes 5 retry units (oldest first) and leaves the rest queued', async () => {
  const realWarn = console.warn;
  console.warn = () => {};
  try {
    const queued = [];
    for (let i = 0; i < 8; i += 1) queued.push({ sessionId: `d${i}`, ctmSessionId: '', reconcileCountFromRows: true });
    await attachReconCounts(queued, {
      dbModule: { getDbPath: () => '/data/task-manager.db' },
      request: () => Promise.reject(Object.assign(new Error('paused'), { code: 'QUEUE_FULL' })),
      now: () => 1_000,
    });
    assert.equal(_deferredReconCountsState().size, 8);

    const batch = [];
    for (let i = 0; i < 20; i += 1) {
      batch.push({ sessionId: `s${i}`, ctmSessionId: '', updateFileMetadata: false, reconcileCountFromRows: true });
    }
    const calls = [];
    await attachReconCounts(batch, {
      dbModule: { getDbPath: () => '/data/task-manager.db' },
      request: (op, payload) => {
        calls.push(payload.sessionIds);
        const counts = {};
        for (const id of payload.sessionIds) counts[id] = { total: 4, users: 2 };
        return Promise.resolve({ counts });
      },
    });
    assert.equal(batch.length, 25, 'exactly the 5 spare slots were used');
    assert.deepEqual(calls[0].slice(0, 20), batch.slice(0, 20).map((it) => it.sessionId), 'batch ids first');
    assert.deepEqual(calls[0].slice(20), ['d0', 'd1', 'd2', 'd3', 'd4'], 'the 5 OLDEST queued units are taken');
    assert.deepEqual(batch.slice(20).map((it) => it.sessionId), ['d0', 'd1', 'd2', 'd3', 'd4'],
      'the taken units land as synthetic count-only items');
    assert.equal(_deferredReconCountsState().size, 3, 'd5/d6/d7 stay queued');
  } finally {
    console.warn = realWarn;
  }
});

test('a re-discovered deferred session resolves on its own item and appends no synthetic unit', async () => {
  const batch = [{ sessionId: 's1', ctmSessionId: 'c1', updateFileMetadata: false, reconcileCountFromRows: true }];
  await attachReconCounts(batch, {
    dbModule: { getDbPath: () => '/data/task-manager.db' },
    request: () => Promise.reject(Object.assign(new Error('paused'), { code: 'QUEUE_FULL' })),
    now: () => 1_000,
  });
  assert.equal(batch[0].countsDeferred, true);
  const out = await attachReconCounts(batch, {
    dbModule: { getDbPath: () => '/data/task-manager.db' },
    request: () => Promise.resolve({ counts: { s1: { total: 3, users: 1 } } }),
  });
  assert.equal(out.length, 1, 'no synthetic duplicate for a session the batch already carries');
  assert.deepEqual(batch[0].counts, { total: 3, users: 1 });
  assert.equal(batch[0].countsDeferred, undefined, 'the defer marker is cleared once the count resolves');
  assert.equal(_deferredReconCountsState().size, 0);
});

test('the deferred log is aggregated — first refusal logs, then at most once per 30 s', async () => {
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  const clock = { t: 5_000 };
  try {
    const batch = [{ sessionId: 's1', ctmSessionId: '', reconcileCountFromRows: true }];
    const request = () => Promise.reject(Object.assign(new Error('paused'), { code: 'QUEUE_FULL' }));
    const call = () => attachReconCounts(batch, {
      dbModule: { getDbPath: () => '/data/task-manager.db' }, request, now: () => clock.t,
    });
    await call();
    await call();
    await call();
    assert.equal(warnings.length, 1, 'three refusals inside the window log once');
    assert.match(warnings[0], /pooled count deferred: deferred=1/);
    assert.match(warnings[0], /codes=\{"QUEUE_FULL":1\}/, 'the first line names its own refusal');
    clock.t += 31_000;
    await call();
    assert.equal(warnings.length, 2, 'the next window logs again');
    assert.match(warnings[1], /codes=\{"QUEUE_FULL":3\}/, 'the suppressed refusals are counted into the next line');
  } finally {
    console.warn = realWarn;
  }
});

test('the deferred queue is bounded — it drops the oldest and counts the drops', async () => {
  const realWarn = console.warn;
  console.warn = () => {};
  try {
    const dbModule = { getDbPath: () => '/data/task-manager.db' };
    const request = () => Promise.reject(Object.assign(new Error('paused'), { code: 'QUEUE_FULL' }));
    const batch = [];
    for (let i = 0; i < DEFERRED_RECON_COUNT_CAP + 5; i += 1) {
      batch.push({ sessionId: `s${i}`, ctmSessionId: '', reconcileCountFromRows: true });
    }
    await attachReconCounts(batch, { dbModule, request, now: () => 1_000 });
    assert.deepEqual(_deferredReconCountsState(), { size: DEFERRED_RECON_COUNT_CAP, dropped: 5 },
      'the cap holds and the overflow is counted (the next full pass re-discovers them)');
  } finally {
    console.warn = realWarn;
  }
});

test('isPoolAbsentError names exactly the no-pool codes', () => {
  assert.equal(isPoolAbsentError({ code: 'CTM_READ_POOL_INACTIVE' }), true);
  assert.equal(isPoolAbsentError({ code: 'CTM_READ_POOL_DISABLED' }), true);
  assert.equal(isPoolAbsentError({ code: 'CTM_READ_POOL_UNAVAILABLE' }), true);
  assert.equal(isPoolAbsentError({ code: 'QUEUE_FULL' }), false);
  assert.equal(isPoolAbsentError({ code: 'CTM_READ_POOL_BREAKER_OPEN' }), false);
  assert.equal(isPoolAbsentError({ code: 'CTM_READ_POOL_SLOT_TIMEOUT' }), false);
  assert.equal(isPoolAbsentError({ code: 'CTM_READ_POOL_WAIT_BUDGET_EXCEEDED' }), false);
  assert.equal(isPoolAbsentError({ code: 'CTM_READ_POOL_REQUEST_EXPIRED' }), false);
  assert.equal(isPoolAbsentError({ code: 'CTM_BULK_TIMEOUT' }), false);
  assert.equal(isPoolAbsentError(Object.assign(new Error('x'), { code: 'SQLITE_ERROR' })), false);
  assert.equal(isPoolAbsentError(new Error('plain')), false);
});

test('a malformed pool answer is not a read failure — the op still reads no rows', async () => {
  // An answer with no `counts` object (a worker/version drift) resolves to a zero rather than falling
  // back: attaching `{total:0}` skips the count write, it never zeroes the row.
  const batch = [{ sessionId: 's1', ctmSessionId: '', updateFileMetadata: false, reconcileCountFromRows: true }];
  await attachReconCounts(batch, {
    dbModule: { getDbPath: () => '/data/task-manager.db' },
    request: () => Promise.resolve({ counts: 'not-an-object' }),
  });
  assert.deepEqual(batch[0].counts, { total: 0, users: 0 });
  const { result, rowsHandle } = runMetadataUnitWith(batch[0], { s1: { total: 9, users: 4 } });
  assert.equal(result.countsReconciled, 0, 'a malformed answer writes nothing (never a false zero)');
  assert.equal(rowsHandle.reads.length, 0, 'and never turns into a worker read either');
});

test('attachReconCounts is a no-op with no db path, no ids, or nothing to reconcile', async () => {
  let called = 0;
  const request = () => { called += 1; return Promise.resolve({ counts: {} }); };
  const reconciling = [{ sessionId: 's1', ctmSessionId: '', reconcileCountFromRows: true }];
  const noIds = [{ reconcileCountFromRows: true }];
  const notReconciling = [{ sessionId: 's1', reconcileCountFromRows: false }];
  assert.equal(await attachReconCounts(reconciling, { dbModule: {}, request }), reconciling, 'no db path -> no pooled read');
  assert.equal(await attachReconCounts(noIds, { dbModule: { getDbPath: () => '/x' }, request }), noIds, 'no session ids -> no pooled read');
  assert.equal(await attachReconCounts(notReconciling, { dbModule: { getDbPath: () => '/x' }, request }), notReconciling, 'nothing to reconcile -> no pooled read');
  assert.equal(called, 0, 'none of the no-op shapes reached the pool');
});

test('readReconSessionCounts runs the shared statement once per id, deduped', () => {
  const gets = [];
  const db = {
    prepare(sql) {
      if (/sqlite_master/.test(sql)) return { get: () => ({ ok: 1 }) };
      return { get: (id) => { gets.push(id); return { total: 2, users: 1 }; } };
    },
  };
  assert.deepEqual(readReconSessionCounts(db, ['a', 'b', 'a', '']), {
    a: { total: 2, users: 1 }, b: { total: 2, users: 1 },
  });
  assert.deepEqual(gets, ['a', 'b'], 'duplicate and empty ids never reach the statement');
});

test('readReconSessionCounts reports a missing store as {} — never a false zero', () => {
  let prepared = 0;
  const missing = { prepare: () => { prepared += 1; return { get: () => null }; } };
  assert.deepEqual(readReconSessionCounts(missing, ['a']), {});
  assert.equal(prepared, 1, 'only the sqlite_master probe runs when the store is absent');
});

// --- the read-pool registration and its handler -------------------------------------------------
// The caller side is only reachable if the op is BOTH declared (the client refuses
// an undeclared op with CTM_READ_POOL_UNDECLARED_OP) and handled by the worker's extension table.
test('reconSessionCounts is declared in the registry and handled by the extension ops', () => {
  const declaration = getReadPoolOp('reconSessionCounts');
  assert.ok(declaration, 'the op must be declared, or the pool refuses every call');
  assert.equal(declaration.class, 'batch', 'a background reconciliation pass is never request-zone work');
  assert.ok(declaration.expectedMs > 0);
  assert.ok(declaration.maxInputBytes > 0 && declaration.maxOutputBytes > 0);
  assert.equal(typeof EXTENSION_OPS.reconSessionCounts, 'function', 'the worker must know how to run it');
  assert.equal(getReadPoolOp('not-a-read-pool-op'), null);
});

// Run the POOLED handler through the real dispatcher against a real temp SQLite file
// and pin that it answers exactly what the op's in-worker read answers — the two sides share
// RECON_COUNTS_SQL, and this is what keeps a pooled count and a fallback count from drifting apart.
test('the pooled reconSessionCounts handler returns the same counts as readReconSessionCounts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recon-counts-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const writer = new Database(dbPath);
  let reader = null;
  try {
    writer.exec(`
      CREATE TABLE conversation_text_items_v2 (
        session_id TEXT NOT NULL, stable_key TEXT NOT NULL, kind TEXT NOT NULL
      );
      CREATE TABLE conversation_item_placement_v2 (
        session_id TEXT NOT NULL, stable_key TEXT NOT NULL, visible INTEGER NOT NULL
      );
    `);
    const item = writer.prepare('INSERT INTO conversation_text_items_v2 (session_id, stable_key, kind) VALUES (?, ?, ?)');
    const place = writer.prepare('INSERT INTO conversation_item_placement_v2 (session_id, stable_key, visible) VALUES (?, ?, ?)');
    // s1: two visible items, one of them a user_prompt.
    item.run('s1', 'k1', 'user_prompt'); place.run('s1', 'k1', 1);
    item.run('s1', 'k2', 'assistant_final'); place.run('s1', 'k2', 1);
    // s1: a hidden user_prompt row must NOT count (placement.visible = 0).
    item.run('s1', 'k3', 'user_prompt'); place.run('s1', 'k3', 0);
    // c1: one visible user_prompt (the ctm-id fallback target).
    item.run('c1', 'k1', 'user_prompt'); place.run('c1', 'k1', 1);
    writer.close();

    // A SEPARATE read-only connection, exactly as the pool worker opens one (fileMustExist proves the
    // file is real, not :memory:).
    reader = new Database(dbPath, { readonly: true, fileMustExist: true });
    const sessionIds = ['s1', 'c1', 'ghost'];
    const frame = runExtensionOp('reconSessionCounts', { dbPath, sessionIds },
      { readonlyRoutedDb: () => reader, transferJson: (value) => value });
    assert.deepEqual(frame, { counts: readReconSessionCounts(reader, sessionIds) },
      'the pooled handler and the op-side read answer identically');
    assert.deepEqual(frame.counts.s1, { total: 2, users: 1 }, 'hidden placements are excluded');
    assert.deepEqual(frame.counts.c1, { total: 1, users: 1 });
    assert.equal(frame.counts.ghost.total, 0, 'a session the store does not know counts zero, never throws');
  } finally {
    if (reader) reader.close();
    if (writer.open) writer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The op's SQL is the shared statement -- a fixture that renames the columns would silently drift.
test('the pooled handler reports {} when the FIREHOSE store is absent (never a throw)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recon-counts-empty-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const db = new Database(dbPath);
  try {
    // No conversation_text_items_v2 / conversation_item_placement_v2: the store has not been flipped in.
    const frame = runExtensionOp('reconSessionCounts', { dbPath, sessionIds: ['s1'] },
      { readonlyRoutedDb: () => db, transferJson: (value) => value });
    assert.deepEqual(frame, { counts: {} });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
