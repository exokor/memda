'use strict';

// `session_lead_route`'s store `set` with `preserveBinding`.
//
// WHY: the CREATE transaction writes this row with its FULL binding (profile_fingerprint /
// facts_revision / process_generation), and ~16 ms later the lane-launch post-create write
// (`lib/program/lane-launch.js`) re-wrote the SAME row knowing only route+model — the upsert clobbered
// the three binding fields to NULL. A CTM restart's adopt then compared the clobbered route row with
// the intact token row and refused, so the lead's next request got a fatal `401 token missing`.
//
// The fix under test: a caller that does NOT own the row's binding passes `preserveBinding: true`, and
// an existing row for the SAME route/model is returned untouched. No row, or a different route/model,
// behaves exactly as before (an insert / an update).
//
// The store is the REAL `../lib/storage/session-lead-route-store.js` over a real (in-memory) handle;
// the probe is `writeLock._tableExists`'s exact contract (table name → boolean).
//
// @test-inputs: ../lib/storage/session-lead-route-store.js

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createSessionLeadRouteStore } = require('../lib/storage/session-lead-route-store');

const SESSION_ID = 'routed-store-0001';
const ROUTE = 'portkey-openai';
const MODEL = 'gpt-5-codex';
const FP = 'a'.repeat(64);
const FACTS = 'b'.repeat(64);

// Every handle this file opens is closed in the module-level after() (never leak a handle).
const DBS = [];
after(() => { for (const db of DBS) db.close(); });

function routeDb() {
  const db = new Database(':memory:');
  DBS.push(db);
  db.exec(`CREATE TABLE session_lead_route (
    ctm_session_id TEXT PRIMARY KEY,
    agent TEXT NOT NULL,
    route_id TEXT NOT NULL,
    model TEXT NOT NULL,
    display TEXT NOT NULL DEFAULT '',
    context_window INTEGER,
    updated_at TEXT NOT NULL,
    profile_fingerprint TEXT,
    facts_revision TEXT,
    process_generation INTEGER,
    transition_id TEXT
  )`);
  return db;
}

function tableExistsOn(db) {
  return (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(String(name || ''));
}

function storeOn(db) {
  return createSessionLeadRouteStore({ getCoreDb: () => db, tableExists: tableExistsOn(db) });
}

// The CREATE transaction's write: the full binding the lane-launch write must not clobber.
function bindingRow(over = {}) {
  return {
    ctmSessionId: SESSION_ID, agent: 'claude', routeId: ROUTE, model: MODEL, display: MODEL,
    contextWindow: 200000, profileFingerprint: FP, factsRevision: FACTS, processGeneration: 7,
    transitionId: null, ...over,
  };
}

test('preserveBinding: an existing row for the SAME route/model is returned untouched — the binding survives', () => {
  const db = routeDb();
  const store = storeOn(db);
  const created = store.set(bindingRow());
  assert.equal(created.profile_fingerprint, FP);
  assert.equal(created.facts_revision, FACTS);
  assert.equal(created.process_generation, 7);
  assert.equal(created.context_window, 200000);

  // The lane-launch post-create write: route+model only, `preserveBinding: true`.
  const after2 = store.set({ ctmSessionId: SESSION_ID, agent: 'claude', routeId: ROUTE, model: MODEL, display: MODEL, preserveBinding: true });

  assert.equal(after2.profile_fingerprint, FP, 'profile_fingerprint is NOT clobbered to null');
  assert.equal(after2.facts_revision, FACTS, 'facts_revision is NOT clobbered to null');
  assert.equal(after2.process_generation, 7, 'process_generation is NOT clobbered to null');
  assert.equal(after2.context_window, 200000, 'the kept row is returned whole, not a merged copy');
  assert.equal(after2.display, MODEL);
  // Exactly one row — the option never inserts a second.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_lead_route').get().n, 1);
});

test('preserveBinding: with NO existing row the write is an ordinary insert', () => {
  const db = routeDb();
  const store = storeOn(db);
  const written = store.set(bindingRow({ profileFingerprint: null, factsRevision: null, processGeneration: null, preserveBinding: true }));
  assert.ok(written, 'the row is inserted');
  assert.equal(written.route_id, ROUTE);
  assert.equal(written.model, MODEL);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_lead_route').get().n, 1);
});

test('preserveBinding: a DIFFERENT route or model still updates the row (behaviour is exactly as today)', () => {
  const db = routeDb();
  const store = storeOn(db);
  store.set(bindingRow());

  // Same route, different model: a real re-target, not a keep.
  const otherModel = store.set({ ctmSessionId: SESSION_ID, agent: 'claude', routeId: ROUTE, model: 'gpt-6', display: 'gpt-6', preserveBinding: true });
  assert.equal(otherModel.model, 'gpt-6');
  assert.equal(otherModel.profile_fingerprint, null, 'a genuine re-target keeps the pre-fix upsert semantics');

  // Different route: same story.
  store.set(bindingRow());
  const otherRoute = store.set({ ctmSessionId: SESSION_ID, agent: 'claude', routeId: 'other-route', model: MODEL, display: MODEL, preserveBinding: true });
  assert.equal(otherRoute.route_id, 'other-route');
  assert.equal(otherRoute.profile_fingerprint, null);
});

test('the default (no option) still upserts — the pre-fix clobber the migration test pins as the premise', () => {
  const db = routeDb();
  const store = storeOn(db);
  store.set(bindingRow());
  const clobbered = store.set({ ctmSessionId: SESSION_ID, agent: 'claude', routeId: ROUTE, model: MODEL, display: MODEL });
  assert.equal(clobbered.profile_fingerprint, null);
  assert.equal(clobbered.facts_revision, null);
  assert.equal(clobbered.process_generation, null);
});

test('preserveBinding is opt-in per call: it never leaks into a later caller through the store', () => {
  const db = routeDb();
  const store = storeOn(db);
  store.set(bindingRow());
  store.set({ ctmSessionId: SESSION_ID, agent: 'claude', routeId: ROUTE, model: MODEL, display: MODEL, preserveBinding: true });
  // A subsequent ordinary write (the lead-model switch's own) must still replace the row.
  const switched = store.set(bindingRow({ model: 'claude-opus-5-5', profileFingerprint: 'c'.repeat(64) }));
  assert.equal(switched.model, 'claude-opus-5-5');
  assert.equal(switched.profile_fingerprint, 'c'.repeat(64));
});
