'use strict';

// lib/storage/prompt-harvest.js's ensureEffectivenessTable
// used to ALTER TABLE prompt_executions ADD COLUMN inferred_outcome inside a bare try/catch that
// swallowed every error, not just "column already exists" — including a busy lock or a
// wrong-domain handle. It now probes via PRAGMA table_info and only ALTERs when missing, with no
// catch, so real errors propagate to the caller's own error handling.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const dbModule = require('../db');
const promptHarvest = require('../lib/storage/prompt-harvest');

function tempDb(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'task-manager.db');
  dbModule.initDb(dbPath);
  return { dir, dbPath };
}

function closeAndRemove(dir) {
  try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown */ }
  fs.rmSync(dir, { recursive: true, force: true });
}

test('inferred_outcome column probe adds the column once, and is a no-op ALTER on repeat', () => {
  const fixture = tempDb('ctm-probe-');
  try {
    promptHarvest.ensureEffectivenessTable();
    const telemetryDb = dbModule.getDomainDb('telemetry');
    const hasColumn = () => telemetryDb.prepare('PRAGMA table_info(prompt_executions)').all()
      .some((c) => c.name === 'inferred_outcome');
    assert.equal(hasColumn(), true, 'first call must add the column');

    let alterCount = 0;
    const originalExec = telemetryDb.exec.bind(telemetryDb);
    telemetryDb.exec = (sql, ...args) => {
      if (/ALTER TABLE prompt_executions/i.test(String(sql))) alterCount += 1;
      return originalExec(sql, ...args);
    };
    try {
      promptHarvest.ensureEffectivenessTable();
    } finally {
      telemetryDb.exec = originalExec;
    }
    assert.equal(alterCount, 0, 'second call must not re-issue the ALTER for an existing column');
  } finally {
    closeAndRemove(fixture.dir);
  }
});

test('a real error (readonly handle, column still missing) now throws instead of being silently swallowed', () => {
  // Independent raw fixture: prompt_effectiveness + prompt_executions exist, but WITHOUT
  // inferred_outcome — so the probe finds it missing and attempts the ALTER, which is the exact
  // moment the old bare try/catch used to swallow a readonly-database error.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-throw-'));
  const dbPath = path.join(dir, 'telemetry-raw.db');
  const setupDb = new Database(dbPath);
  setupDb.exec(`
    CREATE TABLE prompt_effectiveness (
      normalized_text TEXT PRIMARY KEY, avg_outcome REAL DEFAULT 0, sample_count INTEGER DEFAULT 0,
      best_variant TEXT, worst_variant TEXT, topics TEXT, updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE prompt_executions (id INTEGER PRIMARY KEY, role TEXT);
  `);
  setupDb.close();

  const readonlyDb = new Database(dbPath, { readonly: true });
  const originalGetDomainDb = dbModule.getDomainDb;
  dbModule.getDomainDb = (domain) => (domain === 'telemetry' ? readonlyDb : originalGetDomainDb(domain));
  try {
    assert.throws(
      () => promptHarvest.ensureEffectivenessTable(),
      /readonly database|read-only database/i,
    );
  } finally {
    dbModule.getDomainDb = originalGetDomainDb;
    readonlyDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
