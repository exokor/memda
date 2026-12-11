'use strict';

// The canary's --db mode reads typing-latency-rollup rows straight from a telemetry DB
// (read-only, never touches journal_mode) and evaluates the SAME thresholds the live
// perf-summary mode uses.
// Fixture pattern follows tests-integration/freeze-census.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { assessTypingLatencyFromDb, aggregateRollupRows } = require('../bin/typing-latency-canary');

const SESSION_DIAGNOSTICS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS session_diagnostics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    event TEXT NOT NULL,
    details_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT DEFAULT (datetime('now'))
  );
`;

function makeFixtureDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'typing-latency-canary-db-test-'));
  const dbPath = path.join(dir, 'telemetry.db');
  const db = new Database(dbPath);
  db.exec(SESSION_DIAGNOSTICS_SCHEMA_SQL);
  return { dir, dbPath, db };
}

function ts(baseMs, offsetSec) {
  return new Date(baseMs + offsetSec * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

function insertRollup(db, ins, baseMs, { sessionId, offsetSec, provider, count, p50Ms, p95Ms, p99Ms, maxMs, ptyWrittenP95Ms = 0 }) {
  ins.run(sessionId, 'typing-latency-rollup', JSON.stringify({
    sessionId, clientId: 'c1', provider, count, p50Ms, p95Ms, p99Ms, maxMs, unpainted: 0,
    unpaintedMaxMs: 0, ptyWrittenP95Ms, frameSentP95Ms: 0, ackP95Ms: 0, eventLoopMaxMs: 0,
  }), ts(baseMs, offsetSec));
}

test('aggregateRollupRows sums count and takes the max of each per-minute percentile, per provider', () => {
  const providers = aggregateRollupRows([
    { provider: 'codex', count: 10, p50Ms: 20, p95Ms: 40, p99Ms: 60, maxMs: 80, ptyWrittenP95Ms: 5 },
    { provider: 'codex', count: 5, p50Ms: 15, p95Ms: 90, p99Ms: 50, maxMs: 70, ptyWrittenP95Ms: 8 },
    { provider: 'claude', count: 3, p50Ms: 10, p95Ms: 20, p99Ms: 30, maxMs: 40, ptyWrittenP95Ms: 2 },
  ]);
  assert.equal(providers.codex.painted.count, 15);
  assert.equal(providers.codex.painted.p50Ms, 20);
  assert.equal(providers.codex.painted.p95Ms, 90, 'p95 must be the MAX across the two minutes');
  assert.equal(providers.codex.painted.p99Ms, 60);
  assert.equal(providers.codex.painted.maxMs, 80);
  assert.equal(providers.codex.applied.p95Ms, 8);
  assert.equal(providers.claude.painted.count, 3);
});

test('assessTypingLatencyFromDb reads rollup rows within the window and applies the live thresholds', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now() - 24 * 60 * 60 * 1000;
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');

  // Enough healthy samples for both required providers, comfortably inside default thresholds.
  for (let i = 0; i < 25; i += 1) {
    insertRollup(db, ins, baseMs, {
      sessionId: `s-codex-${i}`, offsetSec: i, provider: 'codex',
      count: 1, p50Ms: 20, p95Ms: 40, p99Ms: 60, maxMs: 80, ptyWrittenP95Ms: 5,
    });
    insertRollup(db, ins, baseMs, {
      sessionId: `s-claude-${i}`, offsetSec: i, provider: 'claude',
      count: 1, p50Ms: 15, p95Ms: 30, p99Ms: 50, maxMs: 70, ptyWrittenP95Ms: 5,
    });
  }
  db.close();

  const result = assessTypingLatencyFromDb(dbPath, { days: 7 });
  assert.equal(result.ok, true, JSON.stringify(result.failures));
  assert.deepEqual(new Set(result.providers), new Set(['codex', 'claude']));
});

test('assessTypingLatencyFromDb fails a provider whose worst-minute p99 exceeds the threshold', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now() - 24 * 60 * 60 * 1000;
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');

  for (let i = 0; i < 25; i += 1) {
    insertRollup(db, ins, baseMs, {
      sessionId: `s-codex-${i}`, offsetSec: i, provider: 'codex',
      count: 1, p50Ms: 20, p95Ms: 40, p99Ms: 300, maxMs: 300, ptyWrittenP95Ms: 5,
    });
    insertRollup(db, ins, baseMs, {
      sessionId: `s-claude-${i}`, offsetSec: i, provider: 'claude',
      count: 1, p50Ms: 15, p95Ms: 30, p99Ms: 50, maxMs: 70, ptyWrittenP95Ms: 5,
    });
  }
  db.close();

  const result = assessTypingLatencyFromDb(dbPath, { days: 7 });
  assert.equal(result.ok, false);
  assert.ok(result.failures.includes('codex:painted-p99'), JSON.stringify(result.failures));
});

test('assessTypingLatencyFromDb excludes rollup rows outside the window', () => {
  const { dbPath, db } = makeFixtureDb();
  const now = Date.now();
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');
  const oldBaseMs = now - 30 * 24 * 60 * 60 * 1000;
  for (let i = 0; i < 25; i += 1) {
    insertRollup(db, ins, oldBaseMs, {
      sessionId: `s-old-${i}`, offsetSec: i, provider: 'codex',
      count: 1, p50Ms: 20, p95Ms: 40, p99Ms: 60, maxMs: 80, ptyWrittenP95Ms: 5,
    });
  }
  db.close();

  const result = assessTypingLatencyFromDb(dbPath, { days: 7 });
  assert.ok(result.failures.includes('codex:missing-provider'), JSON.stringify(result.failures));
});
