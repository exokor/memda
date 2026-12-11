'use strict';

// The provenance table's schema, its ONE writer, its bounded read and its read route.
//
// This file uses a raw in-memory better-sqlite3 handle + the migration's own ensure function
// (lib/migrations/v81-prompt-provenance.js#ensurePromptProvenanceSchema) rather than the full
// initDb() ladder: the schema text under test is exactly the DDL the migration installs, and no
// process-global db state is touched, so the test is deterministic and needs no template clone.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { ensurePromptProvenanceSchema } = require('../lib/migrations/v81-prompt-provenance');
const stamp = require('../lib/prompt-origin-stamp');
const { CORE_CLEANUP_TABLES } = require('../lib/delete-ctm-session-saga');

const OWNER_UI_AUTH = Object.freeze({ source: 'loopback', authenticated: true, isLoopback: true });

function freshDb() {
  const db = new Database(':memory:');
  ensurePromptProvenanceSchema({ getDb: () => db });
  return db;
}

function writeOwnerRow(db, overrides = {}) {
  return stamp.recordPromptProvenance(db, {
    ctmSessionId: 'session-1',
    submissionId: 'receipt-1',
    textSha256: 'a'.repeat(64),
    deliveryPath: 'ws-submit',
    transportKind: 'ws',
    auth: OWNER_UI_AUTH,
    selfInstanceId: 'M',
    queued: false,
    ...overrides,
  });
}

test('the migration applies its DDL and replays idempotently', () => {
  const db = new Database(':memory:');
  ensurePromptProvenanceSchema({ getDb: () => db });
  const before = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ctm_prompt_provenance'").get();
  assert.ok(before && typeof before.sql === 'string', 'the table exists after the first run');
  ensurePromptProvenanceSchema({ getDb: () => db });
  const after = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ctm_prompt_provenance'").get();
  assert.equal(after.sql, before.sql, 'a replay leaves the DDL byte-for-byte alone');
  const index = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'ctm_prompt_provenance_session_at'").get();
  assert.ok(index, 'the session/at index exists');
  db.close();
});

test('recordPromptProvenance writes exactly one row and labels it', () => {
  const db = freshDb();
  const result = writeOwnerRow(db);
  assert.ok(typeof result.provenance_id === 'string' && result.provenance_id.length > 0);
  assert.equal(result.label, 'owner-web@M');
  const rows = db.prepare('SELECT * FROM ctm_prompt_provenance').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].label, 'owner-web@M');
  assert.equal(rows[0].attestation, 'local');
  assert.equal(rows[0].surface_machine_id, 'M');
  assert.equal(rows[0].local_source, 'owner_ui');
  assert.equal(rows[0].delivery_path, 'ws-submit');
  assert.ok(Number.isSafeInteger(rows[0].delivered_at_ms) && rows[0].delivered_at_ms > 0);
  db.close();
});

test('readProvenanceRows returns newest first and honours the limit', () => {
  const db = freshDb();
  writeOwnerRow(db, { deliveredAtMs: 1000 });
  writeOwnerRow(db, { deliveredAtMs: 3000 });
  writeOwnerRow(db, { deliveredAtMs: 2000 });
  const all = stamp.readProvenanceRows(db, { sessionId: 'session-1', limit: 50 });
  assert.deepEqual(all.map((row) => row.delivered_at_ms), [3000, 2000, 1000]);
  const page = stamp.readProvenanceRows(db, { sessionId: 'session-1', limit: 2 });
  assert.deepEqual(page.map((row) => row.delivered_at_ms), [3000, 2000]);
  assert.deepEqual(stamp.readProvenanceRows(db, { sessionId: 'nope', limit: 50 }), []);
  db.close();
});

test('a writer fault surfaces from the store (the DELIVERY path is what must swallow it)', () => {
  const db = freshDb();
  // No ctm_session_id -> NOT NULL. The store throws; the delivery boundary in lib/root-prompt-flow.js
  // catches and reports it, which is the "never fails the delivery" contract.
  assert.throws(() => stamp.recordPromptProvenance(db, { deliveryPath: 'ws-submit', transportKind: 'ws' }));
  db.close();
});

test('the dispatcher never throws synchronously', async () => {
  const bootstrap = require('../lib/agent-memory-bootstrap');
  let pending;
  assert.doesNotThrow(() => { pending = bootstrap.recordPromptProvenance({ ctmSessionId: 'session-1' }); });
  assert.ok(pending && typeof pending.then === 'function', 'the dispatch returns a promise');
  // With no active owner worker the dispatch rejects; the delivery path swallows it (HANDLE here).
  await pending.then(() => {}, () => {});
});

test('the read route answers rows newest first with the limit honoured', async () => {
  const db = freshDb();
  writeOwnerRow(db, { deliveredAtMs: 1000 });
  writeOwnerRow(db, { deliveredAtMs: 3000 });
  writeOwnerRow(db, { deliveredAtMs: 2000 });

  const api = require('../lib/api/prompt-provenance');
  api.configure({ readProvenanceRows: ({ sessionId, limit }) => stamp.readProvenanceRows(db, { sessionId, limit }) });
  const res = { status: 0, body: '' };
  res.writeHead = (status) => { res.status = status; };
  res.end = (body) => { res.body = body; };

  await api.handler({ method: 'GET' }, res, new URL('http://localhost/api/prompt-provenance/session-1?limit=2'), { 1: 'session-1' });
  const payload = JSON.parse(res.body);
  assert.equal(res.status, 200);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.rows.map((row) => row.delivered_at_ms), [3000, 2000]);
  assert.deepEqual(Object.keys(payload.rows[0]).sort(), [...api.ROUTE_COLUMNS].sort());

  // A bad session id and a bad limit are refused, never read.
  const bad = { status: 0, body: '', writeHead(s) { this.status = s; }, end(b) { this.body = b; } };
  await api.handler({ method: 'GET' }, bad, new URL('http://localhost/api/prompt-provenance/!!?limit=2'), { 1: '!!' });
  assert.equal(bad.status, 400);
  const badLimit = { status: 0, body: '', writeHead(s) { this.status = s; }, end(b) { this.body = b; } };
  await api.handler({ method: 'GET' }, badLimit, new URL('http://localhost/api/prompt-provenance/session-1?limit=9999'), { 1: 'session-1' });
  assert.equal(badLimit.status, 400);
  db.close();
});

test('session retirement sweeps the provenance table', () => {
  assert.ok(
    CORE_CLEANUP_TABLES.some(([table, column]) => table === 'ctm_prompt_provenance' && column === 'ctm_session_id'),
    'ctm_prompt_provenance is in the core cleanup table list',
  );
});

// ── retention ─────────────────────────────────────────────────────────────────────

test('prunePromptProvenance deletes rows older than the age bound', () => {
  const db = freshDb();
  const now = 10_000_000_000_000;
  const day = 24 * 60 * 60 * 1000;
  writeOwnerRow(db, { deliveredAtMs: now - 31 * day }); // older than 30 days -> gone
  writeOwnerRow(db, { deliveredAtMs: now - 29 * day }); // inside the window  -> kept
  writeOwnerRow(db, { deliveredAtMs: now - 1 * day });
  const result = stamp.prunePromptProvenance(db, { nowMs: now });
  assert.deepEqual(result, { expired: 1, capped: 0 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_prompt_provenance').get().n, 2);
  // Idempotent: a second call with the same bounds deletes nothing more.
  assert.deepEqual(stamp.prunePromptProvenance(db, { nowMs: now }), { expired: 0, capped: 0 });
  db.close();
});

test('prunePromptProvenance caps the table at maxRows oldest-first', () => {
  const db = freshDb();
  const now = 10_000_000_000_000;
  for (let i = 0; i < 5; i += 1) writeOwnerRow(db, { deliveredAtMs: now - (5 - i) * 1000 });
  const result = stamp.prunePromptProvenance(db, { nowMs: now, maxRows: 3 });
  assert.deepEqual(result, { expired: 0, capped: 2 });
  const remaining = db.prepare('SELECT delivered_at_ms FROM ctm_prompt_provenance ORDER BY delivered_at_ms ASC').all();
  // The two OLDEST rows were dropped; the three newest survive.
  assert.deepEqual(remaining.map((row) => row.delivered_at_ms), [now - 3000, now - 2000, now - 1000]);
  db.close();
});

test('prunePromptProvenance clamps bad bounds to the defaults and never throws on a null arg', () => {
  const db = freshDb();
  writeOwnerRow(db, { deliveredAtMs: 1000 });
  // A non-integer nowMs falls back to the wall clock; the row is ancient so it expires. A negative or
  // non-finite bound would be an unbounded delete, so both clamp to the 30-day / 200k defaults.
  assert.doesNotThrow(() => stamp.prunePromptProvenance(db, { nowMs: 'nope', maxAgeMs: -5, maxRows: Number.NaN }));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_prompt_provenance').get().n, 0);
  assert.throws(() => stamp.prunePromptProvenance(null, {}), TypeError);
  db.close();
});

test('the prune op is registered as a bulk db-owner operation', () => {
  const registry = require('../lib/db-owner-op-registry');
  const decl = registry.getDbOwnerOpDeclaration('prunePromptProvenance');
  assert.equal(decl.opClass, 'bulk', 'the retention sweep runs in the bulk lane, beside the other prunes');
  // The dispatcher hands the same options through, and the worker op is registered.
  const bootstrap = require('../lib/agent-memory-bootstrap');
  assert.equal(typeof bootstrap.prunePromptProvenance, 'function');
});
