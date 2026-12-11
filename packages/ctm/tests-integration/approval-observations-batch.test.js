'use strict';

// addApprovalObservationsBatch: insert N approval observations in ONE transaction (one write-lock
// acquire / one commit) with byte-identical per-row semantics to the single-row addApprovalObservation.
// The durable sink is categorical-only: legacy tool/command/screen payload columns are migrated away
// and incoming reconstructive fields are ignored. Isolated temp DB — never the live database.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

let dir;
let db;
const PREV_DATA_DIR = process.env.CTM_DATA_DIR;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-approval-batch-'));
  process.env.CTM_DATA_DIR = dir;
  const dbPath = path.join(dir, 'task-manager.db');
  const legacyDb = new Database(dbPath);
  legacyDb.exec(`
    CREATE TABLE approval_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL DEFAULT '', provider_id TEXT DEFAULT '', source TEXT DEFAULT '',
      raw_detected INTEGER NOT NULL DEFAULT 0, gated INTEGER NOT NULL DEFAULT 0,
      gate_reason TEXT DEFAULT '', parse_status TEXT DEFAULT '', policy_decision TEXT DEFAULT '',
      decided_by TEXT DEFAULT '', keystroke_status TEXT DEFAULT '', screen_fingerprint TEXT DEFAULT '',
      redacted_screen_tail TEXT DEFAULT '', debug_lines TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);
  legacyDb.close();
  db = require('../db');
  db.initDb(dbPath);
});

after(() => {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  if (PREV_DATA_DIR === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = PREV_DATA_DIR;
});

test('inserts a whole batch and lists them back in order', () => {
  const n = db.addApprovalObservationsBatch([
    {
      sessionId: 'S1',
      providerId: 'codex',
      policyDecision: 'detected',
      gated: true,
      gateReason: 'network',
      approvalTool: 'Network',
      networkHost: 'example.test',
      commandSummary: 'example.test',
      sessionCommand: 'codex',
      redactedScreenTail: 'first',
    },
    { sessionId: 'S1', providerId: 'claude', policyDecision: 'none', redactedScreenTail: 'second' },
    { sessionId: 'S2', providerId: 'codex', policyDecision: 'none', redactedScreenTail: 'third' },
  ]);
  assert.equal(n, 3, 'returns count inserted');

  const allS1 = db.listApprovalObservations({ sessionId: 'S1', limit: 50 });
  assert.equal(allS1.length, 2, 'both S1 rows present');
  // listApprovalObservations is ORDER BY id DESC → newest first → insertion order preserved.
  assert.equal(allS1[0].provider_id, 'claude');
  assert.equal(allS1[1].provider_id, 'codex');
  assert.equal(allS1[1].gated, 1, 'gated flag stored');
  assert.equal(allS1[1].gate_reason, 'network');
  for (const payloadColumn of [
    'approval_tool', 'network_host', 'command_summary', 'session_command',
    'redacted_screen_tail', 'debug_lines',
  ]) {
    assert.equal(allS1[1][payloadColumn] || '', '', `${payloadColumn} payload is not durable`);
  }

  const allS2 = db.listApprovalObservations({ sessionId: 'S2', limit: 50 });
  assert.equal(allS2.length, 1);
  assert.equal(allS2[0].provider_id, 'codex');
});

test('reconstructive screen tails are discarded for gated and ungated rows', () => {
  const longTail = 'x'.repeat(8000);
  db.addApprovalObservationsBatch([
    { sessionId: 'TAIL', providerId: 'claude', policyDecision: 'detected', gated: true, redactedScreenTail: longTail },
    { sessionId: 'TAIL', providerId: 'claude', policyDecision: 'none', gated: false, redactedScreenTail: longTail },
  ]);
  const rows = db.listApprovalObservations({ sessionId: 'TAIL', limit: 50 }); // [ungated(newest), gated]
  assert.equal(rows[1].gated, 1);
  assert.equal(rows[0].gated, 0);
  assert.equal(rows[1].redacted_screen_tail || '', '', 'gated tail payload is not durable');
  assert.equal(rows[0].redacted_screen_tail || '', '', 'ungated tail payload is not durable');
});

test('empty / invalid input is a no-op that returns 0', () => {
  assert.equal(db.addApprovalObservationsBatch([]), 0);
  assert.equal(db.addApprovalObservationsBatch(null), 0);
  assert.equal(db.addApprovalObservationsBatch([null, undefined, {}]), 1, 'skips falsy, the {} row still inserts');
});
