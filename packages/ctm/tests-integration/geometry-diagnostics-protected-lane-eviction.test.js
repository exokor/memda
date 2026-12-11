'use strict';

// The five
// keystroke-freeze evidence rows must survive real eviction against the SQLite-backed retention
// path (db.js addSessionDiagnostic), not just the static-source predicate check in
// tests/geometry-diagnostics-protected-lane.test.js. Lives in tests-integration/ (not tests/)
// because it opens a real db.js-backed fixture DB -- test-tier-lint classifies any file that
// requires db.js and uses an mkdtemp fixture as integration tier.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dbModule = require('../db');
const tempDb = require('../tests/helpers/temp-db');

// SESSION_DIAGNOSTIC_TOTAL_CAP is 500 and only the 5
// protected rows below are seeded (0 client-memory rows), so the unprotected budget is
// 500 - 5 - 0 = 495 — UNPROTECTED_CHURN just past that boundary (496) already forces
// _sweepSessionDiagnosticsRetention to evict unprotected rows on every insert past it,
// which is the exact condition this test needs to prove the protected lane survives.
const UNPROTECTED_CHURN = 496; // SESSION_DIAGNOSTIC_TOTAL_CAP(500) - 5 protected - 0 client-memory + 1
test('the five keystroke-freeze evidence events survive an unprotected churn past the eviction boundary', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-freeze-evidence-protected-'));
  try {
    tempDb.cloneDb(tmp, { name: "task-manager.db", dbModule: dbModule });
    const sid = 's-freeze-evidence';
    const protectedEvents = [
      'typing-latency-rollup',
      'client-terminal-input-readiness-changed',
      'interaction-stall',
      'state-sync-content-superseded',
      'client-state-sync-apply-pipeline-stalled',
    ];
    for (const event of protectedEvents) {
      dbModule.addSessionDiagnostic(sid, event, { seed: true });
    }
    for (let i = 0; i < UNPROTECTED_CHURN; i++) {
      dbModule.addSessionDiagnostic(sid, 'client-rows-flap', { i });
    }
    const rows = dbModule.listSessionDiagnostics(sid, 2000);
    const events = new Set(rows.map((r) => r.event));
    for (const event of protectedEvents) {
      assert.ok(events.has(event), `expected '${event}' to survive the churn`);
    }
  } finally {
    try { dbModule.closeDb(); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
