'use strict';

// A read API for the memory time-series --
// session_diagnostics rows the server-memory sampler / lifecycle diagnostics already write,
// but no route previously exposed for an arbitrary session/event/hours window.
//
// Part A exercises the read-pool op (`listSessionDiagnostics`) directly, in-process, against
// a seeded temp DB -- the fast, precise check of filtering/truncation semantics.
// Part B spawns a real dev server (never ports 3456/3457/3458) and hits the actual HTTP route
// to prove param validation (400s) and the read-pool wiring end to end.

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { startServer } = require('../tests/helpers/server-fixture');
// A happy-path boot wait carries no shortened deadline of its own -- the hang guard
// (90% of this file's tier budget, tools/wait-for.js hangGuardMsFor) is the only bound.
const { hangGuardMsFor } = require('../../../tools/wait-for');

const { createReadPoolClient } = require('../lib/read-pool-client');
const { testFetch } = require('../../../tools/test-http');

// ---------------------------------------------------------------- Part A: the read-pool op

function seedDiagnosticsDb(dbPath) {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE session_diagnostics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      event TEXT NOT NULL,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
  `);
  const insert = db.prepare(
    'INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?, ?, ?, ?)',
  );
  const now = Date.now();
  // Production format: db.js stamps created_at with SQLite datetime('now') -> 'YYYY-MM-DD HH:MM:SS'.
  // Seeding ISO strings here would hide a cutoff-format mismatch in the worker op.
  const recent = (hoursAgo) => new Date(now - hoursAgo * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
  insert.run('s-1', 'server-memory', JSON.stringify({ rssMB: 100 }), recent(3));
  insert.run('s-1', 'server-memory', JSON.stringify({ rssMB: 110 }), recent(2));
  insert.run('__host__', 'server-memory', JSON.stringify({ rssMB: 500 }), recent(1));
  insert.run('s-2', 'other-event', JSON.stringify({ x: 1 }), recent(0.5));
  // Cutoff-DAY row: 22h ago is inside a 24h window but (usually) on the previous calendar day,
  // exactly where a 'YYYY-MM-DDTHH:MM:SS.sssZ' cutoff sorts after every 'YYYY-MM-DD HH:MM:SS' row.
  insert.run('s-3', 'boundary-event', JSON.stringify({ b: 1 }), recent(22));
  // Outside even a 168h (7 day) window relative to "now".
  insert.run('s-1', 'server-memory', JSON.stringify({ rssMB: 1 }), recent(24 * 30));
  db.close();
}

test('listSessionDiagnostics op: filters by sessionId/event/hours, reports truncated', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-diag-route-'));
  const dbPath = path.join(dir, 'task-manager.db');
  seedDiagnosticsDb(dbPath);

  const pool = createReadPoolClient({ size: 1 });
  try {
    await pool.start();

    // No filters at all (huge hours window) -> every row within range, oldest first.
    const all = await pool.request('listSessionDiagnostics', { dbPath, hours: 168, limit: 500 });
    assert.equal(all.rows.length, 5, 'the 30-day-old row falls outside even a 168h window from "now"');
    assert.equal(all.rows[0].session_id, 's-1');
    assert.equal(all.rows[0].payload.rssMB, 100, 'oldest-within-window row comes first (ascending)');
    assert.equal(all.truncated, false);

    // sessionId scoping, including the '__host__' pseudo-session.
    const host = await pool.request('listSessionDiagnostics', { dbPath, sessionId: '__host__', hours: 168, limit: 500 });
    assert.deepEqual(host.rows.map((r) => r.session_id), ['__host__']);

    // event scoping.
    const other = await pool.request('listSessionDiagnostics', { dbPath, event: 'other-event', hours: 168, limit: 500 });
    assert.deepEqual(other.rows.map((r) => r.session_id), ['s-2']);

    // Cutoff-day inclusion (hours=24 must include the 22h-old row regardless of calendar-day rollover).
    const day = await pool.request('listSessionDiagnostics', { dbPath, event: 'boundary-event', hours: 24, limit: 500 });
    assert.deepEqual(day.rows.map((r) => r.session_id), ['s-3'], 'cutoff compares in the table\'s own datetime format');

    // limit + truncated.
    const limited = await pool.request('listSessionDiagnostics', { dbPath, hours: 168, limit: 2 });
    assert.equal(limited.rows.length, 2);
    assert.equal(limited.truncated, true, 'more rows existed than the limit allowed');
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('listSessionDiagnostics op: missing table / no rows never throws', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-diag-route-empty-'));
  const dbPath = path.join(dir, 'task-manager.db');
  new Database(dbPath).close(); // no session_diagnostics table at all

  const pool = createReadPoolClient({ size: 1 });
  try {
    await pool.start();
    const result = await pool.request('listSessionDiagnostics', { dbPath, hours: 24, limit: 200 });
    assert.deepEqual(result, { rows: [], truncated: false });
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Part B: the HTTP route

let DATA_DIR;
let BASE_URL;
let server;

before(async () => {
  DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-diag-route-http-'));
  // Boots via the shared server-fixture on the port the
  // scheduler leased for this file (H-3: never Math.random() a port).
  server = await startServer({ dataDir: DATA_DIR, readyTimeoutMs: hangGuardMsFor() });
  BASE_URL = server.url;
});
after(async () => {
  if (server) {
    await server.stop();
    server = null;
  }
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('GET /api/diagnostics/session-diagnostics: 400 on out-of-range hours/limit, 200 with rows otherwise', async () => {
  let res = await testFetch(`${BASE_URL}/api/diagnostics/session-diagnostics?hours=0`);
  assert.equal(res.status, 400, 'hours below 1 must 400');

  res = await testFetch(`${BASE_URL}/api/diagnostics/session-diagnostics?hours=169`);
  assert.equal(res.status, 400, 'hours above 168 must 400');

  res = await testFetch(`${BASE_URL}/api/diagnostics/session-diagnostics?hours=abc`);
  assert.equal(res.status, 400, 'non-numeric hours must 400');

  res = await testFetch(`${BASE_URL}/api/diagnostics/session-diagnostics?limit=0`);
  assert.equal(res.status, 400, 'limit below 1 must 400');

  res = await testFetch(`${BASE_URL}/api/diagnostics/session-diagnostics?limit=501`);
  assert.equal(res.status, 400, 'limit above 500 must 400');

  res = await testFetch(`${BASE_URL}/api/diagnostics/session-diagnostics`);
  assert.equal(res.status, 200, 'no params is a valid request with defaults');
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.ok(Array.isArray(body.rows));
  assert.equal(typeof body.truncated, 'boolean');

  res = await testFetch(`${BASE_URL}/api/diagnostics/session-diagnostics?session=__host__&hours=24&limit=10`);
  assert.equal(res.status, 200);
  const scoped = await res.json();
  assert.equal(scoped.ok, true);
  assert.ok(scoped.rows.every((row) => row.session_id === '__host__'));
});
