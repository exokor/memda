'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const MIRROR_NOW = '2026-10-14T12:00:00.000Z';



// A client stub that always answers `{status, json}`. requestJson never rejects.
function clientReturning(status, json) {
  return { requestJson: () => Promise.resolve({ status, json }) };
}

function readinessStub(resolveRoute) {
  return { resolveRoute };
}

// Readiness that FAILS the test if it is called at all (used to prove short-circuits).
function readinessForbidden() {
  return {
    resolveRoute: () => { throw new Error('readiness.resolveRoute must not be called'); },
  };
}

function timerSpy() {
  const captured = { fn: null, cleared: 0, delay: null };
  return {
    captured,
    setTimeout: (fn, delay) => { captured.fn = fn; captured.delay = delay; return 42; },
    clearTimeout: () => { captured.cleared += 1; },
    fire: () => { const fn = captured.fn; assert.equal(typeof fn, 'function', 'no timer was armed'); fn(); },
  };
}

// Recursively collect every .js file under lib/ (the substrate pin).
function libFiles(dir = S.LIB_ROOT, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) libFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function ladderRungValue(overrides) {
  return {
    lane: 'native', model: 'haiku', route_id: '', identity_id: '', display: '', effort: '',
    updated_at: '2026-10-14T11:00:00.000Z', ...overrides,
  };
}

// A real core.db slice: the v48 DDL from the production migration reached through the store's
// injected getters, then the v50 effort column and the v58 native-subagents column --
// the store writes the production column set, so the fixture must be at the ladder head, not at v48.
// `migrate:false` is the not-yet-migrated database (degrade half); `effort` adds only the v50
// step (the pre-v50 row case) and `nativeSubagents` only the v58 step (the pre-v58 row case).
// foreign_keys is ON, as core.db runs it, so a re-introduced FK to ctm_sessions fails here.
function mirrorFixture({ migrate = true, effort = true, nativeSubagents = true } = {}) {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  if (migrate) {
    const migrationDeps = { getDb: () => db, setSchemaVersion: () => {}, log: { log: () => {} } };
    S.migrateToV48(migrationDeps);
    S.ensureDelegatePrefMirrorSchema({ getDb: () => db, includeLaunchOwnerColumns: true });
    if (effort) S.migrateToV50(migrationDeps);
    if (nativeSubagents) S.migrateToV58(migrationDeps);
  }
  S.OPEN_MIRROR_DBS.push(db);
  const store = S.createDelegatePrefMirrorStore({
    getCoreDb: () => db,
    tableExists: (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name),
    now: () => MIRROR_NOW,
  });
  return { db, store, migrationDeps: { getDb: () => db, setSchemaVersion: () => {}, log: { log: () => {} } } };
}

function mirrorScopeKeys(db) {
  return db.prepare('SELECT scope_key FROM delegate_pref_mirror ORDER BY scope_key').all().map((row) => row.scope_key);
}

function v57Fixture() {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const migrationDeps = { getDb: () => db, setSchemaVersion: () => {}, log: { log: () => {} } };
  S.migrateToV48(migrationDeps);
  S.ensureDelegatePrefMirrorSchema({ getDb: () => db, includeLaunchOwnerColumns: true });
  S.migrateToV50(migrationDeps);
  S.OPEN_MIRROR_DBS.push(db);
  const insertMirror = db.prepare(`INSERT INTO delegate_pref_mirror
    (scope_key, agent, lane, model, route_id, identity_id, display, effort, updated_at, mirrored_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertLaunch = db.prepare(`INSERT INTO session_subagent_pick_launch
    (ctm_session_id, agent, kind, model, source, origin, reason, route_id, launched_at,
     process_generation, harness, provider_thread_id, effort)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of S.MIRROR_SEED_ROWS) insertMirror.run(...row);
  for (const row of S.LAUNCH_SEED_ROWS) insertLaunch.run(...row);
  return { db, migrationDeps };
}
exports.clientReturning = clientReturning;
exports.readinessStub = readinessStub;
exports.readinessForbidden = readinessForbidden;
exports.timerSpy = timerSpy;
exports.libFiles = libFiles;
exports.ladderRungValue = ladderRungValue;
exports.mirrorFixture = mirrorFixture;
exports.mirrorScopeKeys = mirrorScopeKeys;
exports.v57Fixture = v57Fixture;
