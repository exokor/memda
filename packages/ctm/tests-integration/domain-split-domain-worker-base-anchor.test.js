'use strict';

// Regression coverage for the DOMAIN-WORKER BASE-PATH ANCHOR bug, hit once both core and
// telemetry are flipped: `upsertSmartRoutingSummary` (a CROSS-domain mutation —
// ctm_sessions is CORE, smart_routing_summaries is TELEMETRY) is OP_META-tagged 'telemetry', so
// it dispatches to the TELEMETRY owner-worker. That worker's db.connectDb() points currentDbPath
// at telemetry.db, whose getDb() has NO base-resident `settings` table. So getDomainDb('core')'s
// flip check (SELECT ... FROM settings) THREW → treated core as NOT flipped → resolved the core
// handle back to the worker's own telemetry.db → "no such table: ctm_sessions", every refresh.
//
// The fix: a domain worker is told the TRUE base path via db.setBaseDbPath(); flip detection reads
// `settings` from the base file, and cross-domain sibling resolution is anchored to the base path.
//
// This test simulates the telemetry worker in-process: connect to telemetry.db, set the base path,
// and assert getDomainDb('core') reaches the file that actually holds ctm_sessions. It also pins
// the pre-fix behavior (no setBaseDbPath ⇒ the cross-domain handle collapses onto the wrong file).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

function withEnv(fn) {
  const prev = { s: process.env.CTM_DB_DOMAIN_SPLIT, d: process.env.CTM_DATA_DIR };
  try { return fn(); }
  finally {
    if (prev.s === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT; else process.env.CTM_DB_DOMAIN_SPLIT = prev.s;
    if (prev.d === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev.d;
  }
}

// Build the post-flip on-disk topology: base file holds settings (with both flip
// keys) + retired copies; core.db holds live ctm_sessions; telemetry.db holds smart_routing_summaries.
function buildFlippedTopology(dir) {
  const basePath = path.join(dir, 'task-manager.db');
  const corePath = path.join(dir, 'core.db');
  const telePath = path.join(dir, 'telemetry.db');

  const base = new Database(basePath);
  base.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  const put = base.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
  put.run('domain_routing_flip:core', JSON.stringify('flipped'));
  put.run('domain_routing_flip:telemetry', JSON.stringify('flipped'));
  base.exec('CREATE TABLE _retired_split__ctm_sessions (id TEXT PRIMARY KEY, provider TEXT, updated_at TEXT)');
  base.close();

  const core = new Database(corePath);
  core.exec("CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, provider TEXT, updated_at TEXT)");
  core.close();

  const tele = new Database(telePath);
  tele.exec('CREATE TABLE smart_routing_summaries (ctm_session_id TEXT PRIMARY KEY, agent_type TEXT)');
  tele.close();

  return { basePath, corePath, telePath };
}

test('domain worker: getDomainDb(core) anchors to base and reaches ctm_sessions in core.db', () => {
  withEnv(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-baseanchor-'));
    const { basePath, corePath, telePath } = buildFlippedTopology(dir);
    process.env.CTM_DB_DOMAIN_SPLIT = '1';
    process.env.CTM_DATA_DIR = dir;
    delete require.cache[require.resolve('../db')];
    const db = require('../db');
    try {
      // Simulate the TELEMETRY owner-worker boot: connect to telemetry.db, then learn the base path.
      db.connectDb(telePath);
      db.setBaseDbPath(basePath);

      // Flip detection now reads settings from the base file, not the sibling getDb().
      assert.strictEqual(db.isDomainFlipped('core'), true, 'core must read as flipped from base settings');
      assert.strictEqual(db.isDomainFlipped('telemetry'), true, 'telemetry must read as flipped from base settings');

      // getDomainDb('core') must reach the file that holds ctm_sessions (core.db), NOT the worker's
      // own telemetry.db (which would throw "no such table: ctm_sessions").
      const coreDb = db.getDomainDb('core');
      assert.strictEqual(path.resolve(coreDb.name), path.resolve(corePath), 'core handle must be core.db');
      assert.doesNotThrow(() => {
        coreDb.prepare("INSERT OR IGNORE INTO ctm_sessions (id, provider, updated_at) VALUES ('s1','memda',datetime('now'))").run();
      }, 'cross-domain core write from the telemetry worker must succeed');

      // getDomainDb('telemetry') stays on the worker's own file.
      const teleDb = db.getDomainDb('telemetry');
      assert.strictEqual(path.resolve(teleDb.name), path.resolve(telePath), 'telemetry handle must be telemetry.db');
    } finally {
      try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('pre-fix characterization: without setBaseDbPath, the cross-domain core handle mis-resolves', () => {
  withEnv(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-baseanchor-nofix-'));
    const { telePath } = buildFlippedTopology(dir);
    process.env.CTM_DB_DOMAIN_SPLIT = '1';
    process.env.CTM_DATA_DIR = dir;
    delete require.cache[require.resolve('../db')];
    const db = require('../db');
    try {
      // Connect to telemetry.db but DON'T tell db.js the base path — the old worker behavior.
      db.connectDb(telePath);
      // getDb() = telemetry.db has no settings table ⇒ flip check throws ⇒ reads false ⇒
      // getDomainDb('core') collapses onto telemetry.db, which has no ctm_sessions.
      assert.strictEqual(db.isDomainFlipped('core'), false, 'without base anchor, flip check fails closed to false');
      const coreDb = db.getDomainDb('core');
      assert.strictEqual(path.resolve(coreDb.name), path.resolve(telePath), 'without base anchor, core mis-resolves to the worker file');
      assert.throws(() => {
        coreDb.prepare('SELECT 1 FROM ctm_sessions LIMIT 1').get();
      }, /no such table: ctm_sessions/, 'the pre-fix missing-table error');
    } finally {
      try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
