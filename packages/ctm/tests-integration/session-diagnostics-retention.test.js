'use strict';

// Retention must protect one-shot lifecycle evidence from eviction by high-frequency render
// telemetry.
//
// Two independent mechanisms, tested here:
//   1. db.js's protected-reserve retention split (addSessionDiagnostic / flushSessionDiagnostics
//      share SESSION_DIAGNOSTIC_PROTECTED_SQL) — a storm of unprotected rows can no longer evict
//      protected lifecycle rows (resume-*, restore-*, terminal-activation-*, scrollback-*, and
//      anything ending in -failed/-blocked).
//   2. lib/session-diagnostic-coalescer.js — a fixed set of known-chatty event NAMES are
//      coalesced into one row per (session,event) per window, carrying an `occurrences` count.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dbModule = require('../db');
const { createSessionDiagnosticCoalescer, DEFAULT_COALESCE_EVENTS } = require('../lib/kernel');
const tempDb = require('../tests/helpers/temp-db');

// These storm tests deliberately drive the UNBATCHED
// addSessionDiagnostic() writer (that's the point -- they prove the protected-reserve
// retention split holds even when nothing batches the writes), so the filler rows can't
// switch to flushSessionDiagnostics() without testing a different code path. Wrapping the
// loop in one SQLite transaction keeps every call, in order, with retention still swept
// after each row (identical final DB state) -- it just removes the per-call commit/fsync.
function runInTxn(fn) {
  dbModule.getDomainDb('telemetry').transaction(fn)();
}

function withDb(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-diag-retention-'));
  const dbPath = path.join(tmp, "task-manager.db");
  try {
    tempDb.cloneDb(path.dirname(dbPath), { name: path.basename(dbPath), dbModule: dbModule });
    fn(dbPath);
  } finally {
    try { dbModule.closeDb(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── 1. Protected-reserve retention split ──────────────────────────────────

test('unbatched addSessionDiagnostic: 1,000 snapshot-fresh-send rows do not evict earlier resume-transition rows', () => {
  withDb(() => {
    const sid = 's-storm';
    dbModule.addSessionDiagnostic(sid, 'resume-transition', { phase: 'awaiting_user' });
    dbModule.addSessionDiagnostic(sid, 'resume-attempt', { attempt: 1 });
    runInTxn(() => {
      for (let i = 0; i < 1000; i++) {
        dbModule.addSessionDiagnostic(sid, 'snapshot-fresh-send', { i });
      }
    });
    const rows = dbModule.listSessionDiagnostics(sid, 2000);
    const events = rows.map((r) => r.event);
    assert.ok(events.includes('resume-transition'), 'resume-transition must survive a 1,000-row render-telemetry storm');
    assert.ok(events.includes('resume-attempt'), 'resume-attempt must survive too');
    // Unprotected rows are still capped — the reserve is a SUBSET of the total cap, not an addition.
    assert.ok(rows.length <= 500, `total per-session rows must stay within the 500 cap, got ${rows.length}`);
  });
});

test('batched flushSessionDiagnostics: the same protection holds for the batched writer', () => {
  withDb(() => {
    const sid = 's-batch-storm';
    const batch = [
      { sessionId: sid, event: 'restore-notice', details: { note: 'lifecycle' } },
      { sessionId: sid, event: 'terminal-activation-committed', details: {} },
      { sessionId: sid, event: 'session-startup-task-write-failed', details: {} }, // ends in -failed
    ];
    for (let i = 0; i < 1000; i++) batch.push({ sessionId: sid, event: 'snapshot-cached-snapshot-send', details: { i } });
    dbModule.flushSessionDiagnostics(batch);
    const rows = dbModule.listSessionDiagnostics(sid, 2000);
    const events = rows.map((r) => r.event);
    assert.ok(events.includes('restore-notice'), 'restore-* must survive');
    assert.ok(events.includes('terminal-activation-committed'), 'terminal-activation-* must survive');
    assert.ok(events.includes('session-startup-task-write-failed'), '*-failed must survive');
    assert.ok(rows.length <= 500);
  });
});

test('protected rows themselves are still capped at their own reserve (150) — not unbounded', () => {
  withDb(() => {
    const sid = 's-protected-cap';
    runInTxn(() => {
      for (let i = 0; i < 300; i++) {
        dbModule.addSessionDiagnostic(sid, 'resume-transition', { i });
      }
    });
    const rows = dbModule.listSessionDiagnostics(sid, 2000);
    assert.strictEqual(rows.length, 150, 'protected-class rows are capped at their own 150-row reserve');
    // The newest 150 are kept (ascending by id — last is newest).
    assert.strictEqual(rows[rows.length - 1].i, 299);
    assert.strictEqual(rows[0].i, 150);
  });
});

test('unprotected rows get the remaining budget (500 - protected count), not a fixed 500', () => {
  withDb(() => {
    const sid = 's-mixed-budget';
    // Seed 150 protected rows (fills the reserve) + 600 unprotected rows.
    runInTxn(() => {
      for (let i = 0; i < 150; i++) dbModule.addSessionDiagnostic(sid, 'resume-transition', { p: i });
      for (let i = 0; i < 600; i++) dbModule.addSessionDiagnostic(sid, 'snapshot-fresh-send', { u: i });
    });
    const rows = dbModule.listSessionDiagnostics(sid, 2000);
    const protectedRows = rows.filter((r) => r.event === 'resume-transition');
    const unprotectedRows = rows.filter((r) => r.event === 'snapshot-fresh-send');
    assert.strictEqual(protectedRows.length, 150);
    assert.strictEqual(unprotectedRows.length, 350, 'unprotected budget = 500 total cap - 150 protected reserve');
    assert.strictEqual(rows.length, 500, 'combined total still respects the overall 500 cap (subset, not an addition)');
  });
});

// ── 2. Render-telemetry coalescer ─────────────────────────────────────────

function makeCoalescer(overrides = {}) {
  const emitted = [];
  let currentNow = 0;
  const timers = new Map();
  let nextTimerId = 1;
  const coalescer = createSessionDiagnosticCoalescer({
    windowMs: 1000,
    now: () => currentNow,
    setTimer: (cb, ms) => { const id = nextTimerId++; timers.set(id, { cb, at: currentNow + ms }); return id; },
    clearTimer: (id) => { timers.delete(id); },
    emit: (sessionId, event, details, occurrences) => emitted.push({ sessionId, event, details, occurrences }),
    ...overrides,
  });
  return {
    ...coalescer,
    emitted,
    advance(ms) {
      currentNow += ms;
      for (const [id, t] of [...timers]) {
        if (t.at <= currentNow) { timers.delete(id); t.cb(); }
      }
    },
    setNow(ms) { currentNow = ms; },
  };
}

test('coalescer: N events inside one window emit exactly one row with occurrences: N', () => {
  const h = makeCoalescer();
  for (let i = 0; i < 37; i++) {
    const absorbed = h.record('sess-1', 'snapshot-fresh-send', { i });
    assert.strictEqual(absorbed, true, 'a coalesce-target event must always be absorbed (never recorded directly)');
  }
  assert.strictEqual(h.emitted.length, 0, 'nothing emitted until the window closes');
  h.advance(1000); // window closes, timer fires
  assert.strictEqual(h.emitted.length, 1);
  assert.strictEqual(h.emitted[0].sessionId, 'sess-1');
  assert.strictEqual(h.emitted[0].event, 'snapshot-fresh-send');
  assert.strictEqual(h.emitted[0].occurrences, 37);
  assert.deepStrictEqual(h.emitted[0].details, { i: 36 }, 'the LAST details payload observed in the window is carried');
});

test('coalescer: a non-coalesced event name is never absorbed — caller records it exactly as before', () => {
  const h = makeCoalescer();
  const absorbed = h.record('sess-1', 'resume-transition', { phase: 'x' });
  assert.strictEqual(absorbed, false);
  assert.strictEqual(h.emitted.length, 0);
});

test('coalescer: separate sessions and separate events get independent windows', () => {
  const h = makeCoalescer();
  h.record('sess-a', 'snapshot-fresh-send', {});
  h.record('sess-a', 'snapshot-fresh-send', {});
  h.record('sess-b', 'snapshot-fresh-send', {});
  h.record('sess-a', 'stale-grid-request-coerced', {});
  h.advance(1000);
  const bySessionEvent = new Map(h.emitted.map((e) => [`${e.sessionId}:${e.event}`, e.occurrences]));
  assert.strictEqual(bySessionEvent.get('sess-a:snapshot-fresh-send'), 2);
  assert.strictEqual(bySessionEvent.get('sess-b:snapshot-fresh-send'), 1);
  assert.strictEqual(bySessionEvent.get('sess-a:stale-grid-request-coerced'), 1);
});

test('coalescer: a new window opens after the previous one closes (does not accumulate forever)', () => {
  const h = makeCoalescer();
  h.record('sess-1', 'snapshot-fresh-send', {});
  h.record('sess-1', 'snapshot-fresh-send', {});
  h.advance(1000); // first window closes -> emits occurrences:2
  h.record('sess-1', 'snapshot-fresh-send', {});
  h.advance(1000); // second window closes -> emits occurrences:1
  assert.strictEqual(h.emitted.length, 2);
  assert.strictEqual(h.emitted[0].occurrences, 2);
  assert.strictEqual(h.emitted[1].occurrences, 1);
});

test('coalescer: flushAll drains every open window immediately (shutdown safety)', () => {
  const h = makeCoalescer();
  h.record('sess-1', 'snapshot-fresh-send', {});
  h.record('sess-1', 'snapshot-fresh-send', {});
  h.record('sess-2', 'codex-rollout-history-composed-memo-hit', {});
  assert.strictEqual(h.emitted.length, 0);
  h.flushAll();
  assert.strictEqual(h.emitted.length, 2);
  assert.strictEqual(h.pendingCount(), 0);
});

test('DEFAULT_COALESCE_EVENTS names exactly the four documented render-telemetry emitters', () => {
  assert.deepStrictEqual([...DEFAULT_COALESCE_EVENTS].sort(), [
    'codex-rollout-history-composed-memo-hit',
    'snapshot-cached-snapshot-send',
    'snapshot-fresh-send',
    'stale-grid-request-coerced',
  ].sort());
});

// Review fix — 'client-memory'
// beacon rows (lib/client-health-ingest.js) get their OWN reserve
// (SESSION_DIAGNOSTIC_CLIENT_MEMORY_RESERVE), a THIRD lane independent of both the
// protected-lifecycle reserve and the generic unprotected budget. An earlier version of
// this change instead folded 'client-memory' into SESSION_DIAGNOSTIC_PROTECTED_SQL, which
// recreates the exact incident the protected reserve exists to prevent: trimProtected
// keeps only the newest 150 rows as ONE shared pool, and the beacon writes ~30
// client-memory rows/hour (Poisson mean 120s) — in ~5h that pool fills with client-memory
// rows and evicts the actual resume-attempt/lifecycle rows. Case (b) below is the proof:
// it is RED against the buggy fold-in version (client-memory sharing the protected pool)
// and GREEN against the fixed third-lane version.

test('(a) client-memory rows survive a snapshot-churn storm (their own reserve)', () => {
  withDb(() => {
    const sid = 's-client-memory-survives-storm';
    dbModule.addSessionDiagnostic(sid, 'client-memory', { kind: 'trend', usedJSHeapSize: 1 });
    runInTxn(() => {
      for (let i = 0; i < 1000; i++) {
        dbModule.addSessionDiagnostic(sid, 'snapshot-fresh-send', { i });
      }
    });
    const rows = dbModule.listSessionDiagnostics(sid, 2000);
    const events = rows.map((r) => r.event);
    assert.ok(events.includes('client-memory'), 'client-memory must survive a snapshot-churn storm');
    assert.ok(rows.length <= 500, `total per-session rows must stay within the 500 cap, got ${rows.length}`);
  });
});

test('(b) a client-memory burst does NOT evict protected resume-attempt/lifecycle rows (the same regression)', () => {
  withDb(() => {
    const sid = 's-client-memory-does-not-evict-protected';
    dbModule.addSessionDiagnostic(sid, 'resume-transition', { phase: 'awaiting_user' });
    dbModule.addSessionDiagnostic(sid, 'resume-attempt', { attempt: 1 });
    // ~30/hour at the 120s Poisson mean -> 1000 rows is ~33h of beacon traffic, several
    // multiples of the fold-in bug's ~5h time-to-eviction.
    runInTxn(() => {
      for (let i = 0; i < 1000; i++) {
        dbModule.addSessionDiagnostic(sid, 'client-memory', { kind: 'trend', usedJSHeapSize: i });
      }
    });
    const rows = dbModule.listSessionDiagnostics(sid, 2000);
    const events = rows.map((r) => r.event);
    assert.ok(events.includes('resume-transition'),
      'resume-transition must survive a client-memory burst — a burst filling the PROTECTED '
      + 'reserve (150) would evict this, which is exactly the same class of regression the '
      + 'third client-memory lane exists to prevent');
    assert.ok(events.includes('resume-attempt'), 'resume-attempt must survive too');
    assert.ok(rows.length <= 500, `total per-session rows must stay within the 500 cap, got ${rows.length}`);
  });
});

test('client-memory rows are capped at their own 96-row reserve — not unbounded, not sharing the protected pool', () => {
  withDb(() => {
    const sid = 's-client-memory-own-cap';
    runInTxn(() => {
      for (let i = 0; i < 300; i++) {
        dbModule.addSessionDiagnostic(sid, 'client-memory', { kind: 'trend', usedJSHeapSize: i });
      }
    });
    const rows = dbModule.listSessionDiagnostics(sid, 2000);
    assert.strictEqual(rows.length, 96, 'client-memory rows are capped at their own 96-row reserve');
  });
});

// ── 3. Lead-policy / wake / stop-compact lane ───────────────────
//
// SESSION_DIAGNOSTIC_PROTECTED_SQL matches NONE of 'lead-wake-decided', 'lead-policy-applied',
// 'stop-compact', 'stop-compact-skipped', so these rows landed in the 500-row unprotected pool and
// were evicted by ordinary render telemetry — the oldest first, so a busy session lost them fast.
// They are the only evidence for the
// token-burn readouts, so they get their own lane: bounded by AGE
// (7 days) and capped at the newest 200 rows per (session, event).
const LEAD_POLICY_EVENTS = ['lead-wake-decided', 'lead-policy-applied', 'stop-compact', 'stop-compact-skipped'];

// listSessionDiagnostics() clamps its limit to 500, and these cases deliberately push the total
// past that (600 churn + 10 lead rows) — the oldest rows would be cut by the LISTING cap and read
// as evicted even when they are still in the table. Read the lane back through the telemetry
// handle directly, where no listing cap can hide a surviving row.
function leadRowsInDb(sessionId) {
  const placeholders = LEAD_POLICY_EVENTS.map(() => '?').join(', ');
  return dbModule.getDomainDb('telemetry').prepare(
    `SELECT id, event, details_json, created_at FROM session_diagnostics
      WHERE session_id = ? AND event IN (${placeholders})
      ORDER BY id ASC`,
  ).all(sessionId, ...LEAD_POLICY_EVENTS).map((row) => {
    let details = {};
    try { details = JSON.parse(row.details_json || '{}') || {}; } catch { /* expected: a corrupt payload reads as {} */ }
    return { ...row, ...details };
  });
}

test('(3a) lead-wake-decided rows survive a 600-row render-telemetry flood (their own lane)', () => {
  withDb(() => {
    const sid = 's-lead-policy-survives-storm';
    // Seeded FIRST, so they are the OLDEST ids — exactly the order the 500-row pool evicted them
    // in production (newest 500 kept, oldest dropped).
    runInTxn(() => {
      for (let i = 0; i < 10; i++) dbModule.addSessionDiagnostic(sid, 'lead-wake-decided', { i });
      for (let i = 0; i < 600; i++) dbModule.addSessionDiagnostic(sid, 'snapshot-fresh-send', { u: i });
    });
    const leadRows = leadRowsInDb(sid);
    assert.deepStrictEqual(leadRows.map((row) => row.i), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      'all 10 lead-wake-decided rows must survive a 600-row render-telemetry flood');
    // Not vacuous: the churn really was trimmed, i.e. the unprotected budget is what paid for the
    // 600 rows and the lead rows were still not the ones evicted.
    const churn = dbModule.getDomainDb('telemetry').prepare(
      "SELECT COUNT(*) AS n FROM session_diagnostics WHERE session_id = ? AND event = 'snapshot-fresh-send'",
    ).get(sid).n;
    assert.ok(churn < 600, `the render-telemetry pool must actually have been trimmed, got ${churn}`);
    // The lane sits OUTSIDE the 500-row cap by design (a 7-day window at the measured rates is more
    // than 500 rows on its own), so the session total may exceed the cap by the lane's size.
    const total = dbModule.getDomainDb('telemetry').prepare(
      'SELECT COUNT(*) AS n FROM session_diagnostics WHERE session_id = ?',
    ).get(sid).n;
    assert.ok(total > 500, `lead-policy rows must stay outside the 500-row cap (session total ${total})`);
  });
});

test('(3b) lead-policy rows are bounded by AGE: an 8-day-old row is deleted, a 6-day-old row kept', () => {
  withDb(() => {
    const sid = 's-lead-policy-age';
    const daysAgo = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();
    // flushSessionDiagnostics() carries an explicit created_at (the per-row writer stamps
    // datetime('now')), so these two rows age 8 and 6 days as production rows would.
    dbModule.flushSessionDiagnostics([
      { sessionId: sid, event: 'lead-wake-decided', details: { age: 'old-8d' }, createdAt: daysAgo(8) },
      { sessionId: sid, event: 'lead-wake-decided', details: { age: 'new-6d' }, createdAt: daysAgo(6) },
    ]);
    const rows = leadRowsInDb(sid);
    assert.deepStrictEqual(rows.map((row) => row.age), ['new-6d'],
      'only the row inside the 7-day window survives; the 8-day-old row is deleted by the age lane');
  });
});

test('(3c) lead-policy rows are capped at the newest 200 per (session, event)', () => {
  withDb(() => {
    const sid = 's-lead-policy-cap';
    runInTxn(() => {
      for (let i = 0; i < 250; i++) dbModule.addSessionDiagnostic(sid, 'lead-policy-applied', { i });
    });
    const applied = leadRowsInDb(sid);
    assert.strictEqual(applied.length, 200, 'the per-event runaway cap keeps the newest 200 rows');
    assert.strictEqual(applied[0].i, 50, 'the OLDEST 50 rows are the ones evicted');
    assert.strictEqual(applied[applied.length - 1].i, 249, 'the newest row is kept');
    // Per EVENT, not one shared pool: a second lead-policy event in the same session keeps its own
    // newest 200, and its 250 rows do not evict the first event's lane.
    runInTxn(() => {
      for (let j = 0; j < 250; j++) dbModule.addSessionDiagnostic(sid, 'stop-compact', { j });
    });
    const both = leadRowsInDb(sid);
    assert.strictEqual(both.filter((row) => row.event === 'lead-policy-applied').length, 200,
      'the first event keeps its own 200-row lane while a second event storms');
    assert.strictEqual(both.filter((row) => row.event === 'stop-compact').length, 200,
      'the second lead-policy event has its own 200-row lane');
  });
});

test('client-memory (96), seam-beacon (64) and reader (4x10) have their own reserves, separate from the protected reserve (150) — unprotected lane stays >= 150', () => {
  const totalCap = dbModule.SESSION_DIAGNOSTIC_TOTAL_CAP;
  const protectedReserve = dbModule.SESSION_DIAGNOSTIC_PROTECTED_RESERVE;
  const clientMemoryReserve = dbModule.SESSION_DIAGNOSTIC_CLIENT_MEMORY_RESERVE;
  const seamReserve = dbModule.SESSION_DIAGNOSTIC_SEAM_RESERVE;
  const readerPerEventReserve = dbModule.SESSION_DIAGNOSTIC_READER_PER_EVENT_RESERVE;
  assert.strictEqual(totalCap, 500);
  assert.strictEqual(protectedReserve, 150);
  assert.strictEqual(clientMemoryReserve, 96);
  assert.strictEqual(seamReserve, 64);
  assert.strictEqual(readerPerEventReserve, 10);
  // 500 - 150 - 96 - 64 - 4*10 = 150 — down from 190 when the reader lane was added
  // (four named reader events, newest 10 rows
  // EACH, so the lane costs at most 40 rows of the 500-row cap and the cap itself is unchanged).
  // Still a real budget for generic render telemetry, and the four named reserves never trade off
  // against each other.
  assert.ok(totalCap - protectedReserve - clientMemoryReserve - seamReserve - 4 * readerPerEventReserve >= 150,
    'unprotected lane must stay >= 150 rows/session');
});
