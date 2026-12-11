'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const db = require('../db');
const { sanitizeClientHealthEnvelope } = require('../lib/client-health-ingest');
const tempDb = require('../tests/helpers/temp-db');

test('typing-latency-rollup and interaction stall diagnostics persist in session_diagnostics', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-input-latency-'));
  try {
    tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
    db.addSessionDiagnostic('session-test', 'typing-latency-rollup', {
      sessionId: 'session-test', clientId: 'c1', provider: 'codex', minuteStartedAt: 0,
      count: 3, p50Ms: 90, p95Ms: 100, p99Ms: 120, maxMs: 120, unpainted: 1, unpaintedMaxMs: 1000,
      ptyWrittenP95Ms: 5, frameSentP95Ms: 10, ackP95Ms: 20, eventLoopMaxMs: 0,
    });
    db.addSessionDiagnostic('session-test', 'interaction-stall', {
      durationMs: 240, provider: 'codex', activeTab: true, kind: 'interaction_stall',
    });
    const rows = db.listSessionDiagnostics('session-test', 20);
    assert.deepEqual(new Set(rows.map(row => row.event)), new Set([
      'typing-latency-rollup', 'interaction-stall',
    ]));
  } finally {
    try { db.closeDb(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('client-health sanitizer retains only bounded active session identity for attribution', () => {
  const envelope = sanitizeClientHealthEnvelope({
    tabId: 'tab', runId: 'run', incidentId: 'incident',
    activeSessionId: 'session-test<>',
    incident: { kind: 'interaction_stall', mainGapMs: 240 },
  });
  assert.equal(envelope.activeSessionId, 'session-test');
});
