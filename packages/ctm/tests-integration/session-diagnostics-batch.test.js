'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dbModule = require('../db');
const { createSessionDiagnosticBatcher } = require('../lib/kernel');

// ── db.js primitive: flushSessionDiagnostics ─────────────────────────────

function withDb(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-diag-batch-'));
  const dbPath = path.join(tmp, 'task-manager.db');
  try {
    dbModule.initDb(dbPath);
    fn(dbPath);
  } finally {
    try { dbModule.closeDb(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('flushSessionDiagnostics writes a coalesced batch across sessions in one call', () => {
  withDb(() => {
    const batch = [];
    for (let i = 0; i < 20; i++) batch.push({ sessionId: 's1', event: 'e', details: { i }, createdAt: '2026-06-13 10:00:0' + (i % 10) });
    for (let i = 0; i < 15; i++) batch.push({ sessionId: 's2', event: 'e', details: { i } });
    const res = dbModule.flushSessionDiagnostics(batch);
    assert.strictEqual(res.inserted, 35);
    assert.strictEqual(res.sessionsSwept, 2);
    assert.strictEqual(dbModule.listSessionDiagnostics('s1').length, 20);
    assert.strictEqual(dbModule.listSessionDiagnostics('s2').length, 15);
  });
});

test('flushSessionDiagnostics retention still caps at 500 per session', () => {
  withDb(() => {
    const batch = [];
    for (let i = 0; i < 600; i++) batch.push({ sessionId: 's1', event: 'evt', details: { seq: i } });
    dbModule.flushSessionDiagnostics(batch);
    const rows = dbModule.listSessionDiagnostics('s1', 500);
    assert.strictEqual(rows.length, 500);
    // newest 500 retained (listSessionDiagnostics returns ascending by id; last = newest)
    assert.strictEqual(rows[rows.length - 1].seq, 599);
    assert.strictEqual(rows[0].seq, 100);
  });
});

// ── the shutdown-path flush and its bare getDb() ──
// flushSessionDiagnostics used to resolve its handle via bare getDb(). That's
// correct when it runs inside the telemetry-domain worker (the normal
// _runCtmDbWorkerOp-routed flush path — see server.js's `_diagBatcher`), but the
// SAME function is also called directly on the main thread at shutdown
// (`flushExit: (batch) => dbModule.flushSessionDiagnostics(batch)`, bypassing
// worker dispatch so the exit-time write can be synchronous). Once `telemetry`
// actually flips, that direct call's bare getDb() hit the base file's
// renamed-away _retired_split__session_diagnostics and threw "no such table" —
// this drives the real migration engine to a genuine post-flip telemetry.db and
// proves the direct (non-worker) call path now lands there instead.
test('flushSessionDiagnostics succeeds and writes to the sibling when telemetry is flipped', () => {
  const mig = require('../lib/domain-split-migration.js');
  const Database = require('better-sqlite3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp1-diag-flip-'));
  const base = path.join(dir, 'task-manager.db');
  let telemetrySib;
  try {
    process.env.CTM_DB_DOMAIN_SPLIT = '0';
    dbModule.initDb(base);
    // Seed so telemetry isn't empty (an empty domain fast-flips immediately at
    // enroll, per the established domain-routing pattern).
    dbModule.getDb().prepare('INSERT INTO ctm_sessions (id, title) VALUES (?, ?)').run('wp1-diag-s1', 'seed');
    dbModule.addSessionDiagnostic('wp1-diag-s1', 'seed_event', { note: 'wp1' });
    dbModule.closeDb({ checkpointMode: 'NONE' });

    process.env.CTM_DB_DOMAIN_SPLIT = '1';
    dbModule.initDb(base);
    const baseDb = dbModule.getDb();

    telemetrySib = new Database(path.join(dir, 'telemetry.db'));
    telemetrySib.pragma('foreign_keys = ON');
    mig.enrollOrFastForwardDomain(baseDb, telemetrySib, 'telemetry');
    mig.runCopyToCompletion(baseDb, telemetrySib, 'telemetry', { batchSize: 500 });
    const v = mig.verifyDomain(baseDb, telemetrySib, 'telemetry');
    assert.ok(v.ok, `verify telemetry: ${JSON.stringify(v)}`);
    mig.flipDomain(baseDb, 'telemetry');
    assert.notEqual(dbModule.getDomainDb('telemetry'), baseDb, 'sanity: telemetry is actually flipped for this test');

    // The direct (non-worker) call shape flushExit uses at shutdown — must not throw,
    // and must land in telemetry.db, not the base file (whose session_diagnostics is
    // now _retired_split__session_diagnostics).
    const res = dbModule.flushSessionDiagnostics([
      { sessionId: 'wp1-diag-s1', event: 'post_flip_event', details: { via: 'direct-call' } },
    ]);
    assert.strictEqual(res.inserted, 1);
    assert.equal(
      telemetrySib.prepare("SELECT COUNT(*) n FROM session_diagnostics WHERE session_id = ? AND event = ?").get('wp1-diag-s1', 'post_flip_event').n,
      1,
      'post-flip: flushSessionDiagnostics write landed in telemetry.db sibling (not the base file)'
    );
  } finally {
    try { if (telemetrySib) telemetrySib.close(); } catch { /* ignore */ }
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.CTM_DB_DOMAIN_SPLIT;
  }
});

test('flushSessionDiagnostics preserves per-event created_at and sanitizes details', () => {
  withDb(() => {
    dbModule.flushSessionDiagnostics([
      { sessionId: 's1', event: 'a', details: { long: 'x'.repeat(800) }, createdAt: '2026-06-13 09:00:00' },
      { sessionId: 's1', event: 'b', details: { ok: 1 }, createdAt: '2026-06-13 09:00:05' },
    ]);
    const rows = dbModule.listSessionDiagnostics('s1');
    assert.strictEqual(rows.length, 2);
    assert.strictEqual(rows[0].created_at, '2026-06-13 09:00:00');
    assert.strictEqual(rows[1].created_at, '2026-06-13 09:00:05');
    assert.ok(rows[0].long.endsWith('...')); // _sanitizeDiagnosticDetails truncation preserved
  });
});

test('flushSessionDiagnostics tolerates empty / malformed input', () => {
  withDb(() => {
    assert.deepStrictEqual(dbModule.flushSessionDiagnostics([]), { inserted: 0, sessionsSwept: 0 });
    assert.deepStrictEqual(dbModule.flushSessionDiagnostics(null), { inserted: 0, sessionsSwept: 0 });
    // rows with no sessionId are skipped
    const res = dbModule.flushSessionDiagnostics([{ event: 'e' }, { sessionId: '  ', event: 'e' }, { sessionId: 'ok', event: 'e' }]);
    assert.strictEqual(res.inserted, 1);
  });
});

// ── flush transaction splitting ──
// Before the split, flushSessionDiagnostics ran EVERY insert AND every per-session
// retention DELETE inside ONE transaction, so a 5,000-row / 50-session flush held the
// telemetry writer lock for the whole thing (measured max 12,841 ms). The fix commits the
// INSERTs in ≤ 500-row chunks and runs each session's retention sweep in its OWN transaction
// after all inserts commit — a retention DELETE never shares a transaction with the INSERT it
// prunes after. This spies on the telemetry domain handle's prepare/transaction so it observes
// the REAL statements flushSessionDiagnostics issues (not a mock).
test('a 5,000-row / 50-session flush issues ≥2 transactions and never mixes INSERT+DELETE in one', () => {
  withDb(() => {
    const handle = dbModule.getDomainDb('telemetry');
    const origTransaction = handle.transaction.bind(handle);
    const origPrepare = handle.prepare.bind(handle);
    // One record per transaction invocation: how many session_diagnostics INSERT/DELETE runs
    // landed inside it.
    const txns = [];
    let current = null;
    const classify = (sql) => {
      const s = String(sql || '');
      if (/^\s*insert\s+into\s+session_diagnostics\b/i.test(s)) return 'insert';
      if (/^\s*delete\s+from\s+session_diagnostics\b/i.test(s)) return 'delete';
      return null;
    };
    const observe = (kind) => () => { if (current) current[kind === 'insert' ? 'inserts' : 'deletes'] += 1; };
    handle.prepare = function (sql, ...rest) {
      const stmt = origPrepare(sql, ...rest);
      const kind = classify(sql);
      if (!kind) return stmt;
      const origRun = stmt.run.bind(stmt);
      stmt.run = (...args) => { observe(kind)(); return origRun(...args); };
      return stmt;
    };
    handle.transaction = function (fn) {
      const t = origTransaction(fn);
      const wrap = (call) => function (...args) {
        const record = { inserts: 0, deletes: 0 };
        txns.push(record);
        const prev = current;
        current = record;
        try { return call(...args); } finally { current = prev; }
      };
      const wrapped = wrap(t);
      for (const mode of ['default', 'deferred', 'immediate', 'exclusive']) {
        if (typeof t[mode] === 'function') wrapped[mode] = wrap(t[mode].bind(t));
      }
      return wrapped;
    };
    try {
      const batch = [];
      for (let s = 0; s < 50; s++) for (let i = 0; i < 100; i++) batch.push({ sessionId: `ac3a-s${s}`, event: `evt-${i % 3}`, details: { s, i } });
      const res = dbModule.flushSessionDiagnostics(batch);
      assert.strictEqual(res.inserted, 5000);
      assert.strictEqual(res.sessionsSwept, 50);

      const withWrites = txns.filter((t) => t.inserts + t.deletes > 0);
      assert.ok(withWrites.length >= 2, `expected ≥2 writing transactions, got ${withWrites.length}`);
      assert.strictEqual(txns.filter((t) => t.inserts > 0).reduce((n, t) => n + t.inserts, 0), 5000, 'every row inserted');
      assert.ok(txns.some((t) => t.deletes > 0), 'retention DELETEs actually ran');
      const mixed = withWrites.filter((t) => t.inserts > 0 && t.deletes > 0);
      assert.deepStrictEqual(mixed, [], 'no transaction may contain both an INSERT and a DELETE on session_diagnostics');
      // Retention still enforced: the unprotected rows settle at the 500-row cap.
      assert.ok(dbModule.listSessionDiagnostics('ac3a-s0', 500).length <= 500);
    } finally {
      handle.transaction = origTransaction;
      handle.prepare = origPrepare;
    }
  });
});

// ── domain-split routing ────────────────────────────────────
// flushSessionDiagnostics is the LIVE session_diagnostics writer and is worker-
// dispatched, so post-flip it MUST route to the telemetry worker (not the base
// worker, whose file no longer holds session_diagnostics). This guards the tag +
// registration + shadow-handler wiring that make that routing correct.
test('flushSessionDiagnostics is telemetry-domain-routed, registered, and PG-backed', () => {
  const { OP_META } = require('@memda/shared/storage/contract');
  const { CTM_WRITE_OPS, domainForTable } = require('../lib/db-domains');
  const { PG_HANDLERS } = require('@memda/shared/storage/pg-backend');

  // session_diagnostics is telemetry, so the op must carry a telemetry domain tag.
  assert.strictEqual(domainForTable('session_diagnostics'), 'telemetry');
  assert.ok(OP_META.flushSessionDiagnostics, 'flushSessionDiagnostics must have an OP_META entry');
  assert.strictEqual(OP_META.flushSessionDiagnostics.domain, 'telemetry');
  assert.strictEqual(OP_META.flushSessionDiagnostics.kind, 'write');
  // A domain-tagged write op must be registered in CTM_WRITE_OPS.
  assert.ok(CTM_WRITE_OPS.includes('flushSessionDiagnostics'), 'must be in CTM_WRITE_OPS');
  // Sole live writer of session_diagnostics → the shadow needs its own batch handler.
  assert.strictEqual(typeof PG_HANDLERS.flushSessionDiagnostics, 'function');
});

// ── batcher logic (lib/session-diagnostics-batch.js) ─────────────────────

function makeHarness(overrides = {}) {
  const flushed = [];
  let degraded = false;
  const timers = [];
  const synced = [];
  const batcher = createSessionDiagnosticBatcher({
    flush: (batch) => flushed.push(batch),
    isDegraded: () => degraded,
    writeSync: (s, e, d) => synced.push({ s, e, d }),
    setTimer: (cb) => { const h = { cb }; timers.push(h); return h; },
    clearTimer: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
    timestamp: () => '2026-06-13 00:00:00',
    flushMs: 1500,
    batchMax: 5,
    maxBuffer: 8,
    ...overrides,
  });
  return {
    batcher, flushed, synced, timers,
    fireTimers() { const due = timers.splice(0); due.forEach((t) => t.cb()); },
    setDegraded(v) { degraded = v; },
  };
}

test('batcher coalesces and flushes once when batchMax is reached', () => {
  const h = makeHarness();
  for (let i = 0; i < 5; i++) h.batcher.enqueue('s1', 'e', { i });
  assert.strictEqual(h.flushed.length, 1);
  assert.strictEqual(h.flushed[0].length, 5);
  assert.strictEqual(h.batcher.pendingCount(), 0);
});

test('batcher flushes the buffered batch when the timer fires', () => {
  const h = makeHarness();
  h.batcher.enqueue('s1', 'e', { i: 1 });
  h.batcher.enqueue('s1', 'e', { i: 2 });
  assert.strictEqual(h.flushed.length, 0); // below batchMax, waiting on timer
  h.fireTimers();
  assert.strictEqual(h.flushed.length, 1);
  assert.strictEqual(h.flushed[0].length, 2);
});

test('batcher skips flushing while degraded and retains the buffer', () => {
  const h = makeHarness();
  h.setDegraded(true);
  for (let i = 0; i < 5; i++) h.batcher.enqueue('s1', 'e', { i }); // hits batchMax → flushNow
  assert.strictEqual(h.flushed.length, 0); // degraded → not flushed
  assert.strictEqual(h.batcher.pendingCount(), 5); // buffer retained
  h.setDegraded(false);
  h.fireTimers(); // re-armed timer flushes after recovery
  assert.strictEqual(h.flushed.length, 1);
  assert.strictEqual(h.flushed[0].length, 5);
});

test('batcher caps the backlog (drop-oldest) and reports drops', () => {
  let dropped = 0;
  const h = makeHarness({ onDrop: (n) => { dropped += n; }, isDegraded: () => true });
  // degraded so nothing flushes; push past maxBuffer (8)
  for (let i = 0; i < 11; i++) h.batcher.enqueue('s1', 'e', { i });
  assert.strictEqual(h.batcher.pendingCount(), 8);
  assert.strictEqual(dropped, 3);
});

test('batcher flushForExit drains regardless of degraded state', () => {
  const h = makeHarness();
  h.setDegraded(true);
  h.batcher.enqueue('s1', 'e', { i: 1 });
  h.batcher.enqueue('s1', 'e', { i: 2 });
  h.batcher.flushForExit();
  assert.strictEqual(h.flushed.length, 1);
  assert.strictEqual(h.flushed[0].length, 2);
  assert.strictEqual(h.batcher.pendingCount(), 0);
});

test('batcher sync mode writes synchronously and never buffers', () => {
  const h = makeHarness({ sync: true });
  h.batcher.enqueue('s1', 'evt', { a: 1 });
  assert.strictEqual(h.synced.length, 1);
  assert.strictEqual(h.batcher.pendingCount(), 0);
  assert.strictEqual(h.flushed.length, 0);
});

test('batcher onError fires when flush throws, buffer is not requeued', () => {
  const errs = [];
  const h = makeHarness({ flush: () => { throw new Error('boom'); }, onError: (e, n) => errs.push([e.message, n]) });
  for (let i = 0; i < 5; i++) h.batcher.enqueue('s1', 'e', { i });
  assert.strictEqual(errs.length, 1);
  assert.deepStrictEqual(errs[0], ['boom', 5]);
  assert.strictEqual(h.batcher.pendingCount(), 0); // dropped, not requeued
});
