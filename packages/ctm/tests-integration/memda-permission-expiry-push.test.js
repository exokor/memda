'use strict';

// A Memda turn that ends (normally, by
// cancel, by orphan reap, or by the quiet watchdog) used to terminalize the
// open `approval_decisions` rows in the DATABASE ONLY, leaving the browser's
// approval card and WORK bar armed for a permission that could never be
// answered. This drives the extracted orchestration
// (lib/memda-permission-expiry-push.js's closeMemdaPermissionsForClosedRun)
// — the same function server.js's turn-finally, orphan reaper,
// and watchdog trip now call — through a real db.js fixture with a
// captured broadcast sink and captured Memda /permissions/clear call, since
// server.js itself has no module.exports and binds live listeners at require
// time (see lib/memda-turn-terminal.js's header for the same convention).
//
// The memda-cancel-ack / handleMemdaCancel wiring and the
// finally-block's call-site wiring live inline in server.js and are
// pinned below with source-scan regression assertions, matching the existing
// pattern in tests/memda-permission-reconcile-lane.test.js's last test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const db = require('../db');
const tempDb = require('../tests/helpers/temp-db');
const {
  buildPermissionExpiryFrames,
  closeMemdaPermissionsForClosedRun,
  isMemdaPermissionTurnLive,
} = require('../lib/memda-permission-expiry-push');

test('orphan liveness compares the runtime turn namespace and only falls back to legacy turn_id', () => {
  const liveSession = { abortController: {}, _memdaRuntimeTurnId: 'umsg-runtime-1' };
  assert.equal(isMemdaPermissionTurnLive(liveSession, {
    turn_id: 'turn-provider-1',
    runtime_turn_id: 'umsg-runtime-1',
  }), true, 'provider and runtime ids intentionally differ; runtime_turn_id is authoritative');
  assert.equal(isMemdaPermissionTurnLive(liveSession, {
    turn_id: 'turn-provider-1',
    runtime_turn_id: 'umsg-runtime-other',
  }), false);
  assert.equal(isMemdaPermissionTurnLive(liveSession, {
    turn_id: 'umsg-runtime-1',
  }), true, 'legacy rows may store the runtime id in turn_id');
  assert.equal(isMemdaPermissionTurnLive({ _memdaRuntimeTurnId: 'umsg-runtime-1' }, {
    runtime_turn_id: 'umsg-runtime-1',
  }), false, 'a turn without a live abort controller is not live');
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-permission-expiry-push-'));
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  const sessionId = 'ctm-session-1';
  const turnId = 'turn-1';
  const rows = [];
  for (let i = 0; i < 2; i += 1) {
    const suffix = randomUUID();
    const requestId = `request-${suffix}`;
    const expected = {
      permissionContextId: `context-${suffix}`, ctmSessionId: sessionId, memdaSessionId: `memda-${suffix}`,
      turnId, toolCallId: `call-${suffix}`, actionHash: 'a'.repeat(64), planHash: 'b'.repeat(64),
      intentHash: suffix.replaceAll('-', '').padEnd(64, 'c'), intentRevision: 1,
    };
    db.addApprovalDecision({
      sessionId, toolName: 'run_shell', commandSummary: `echo ${i}`, decision: 'escalated',
      memdaRequestId: requestId, permissionSchemaVersion: 2,
      approvalOptions: ['allow_once', 'deny'], ...expected,
    });
    rows.push({ requestId });
  }
  return { dir, sessionId, turnId, rows };
}

test('buildPermissionExpiryFrames: one true-reason expired frame per row, never a synthesized denial', () => {
  const frames = buildPermissionExpiryFrames('sess-1', [
    { memda_request_id: 'perm-a' },
    { memda_request_id: 'perm-b' },
  ], 'watchdog_quiet');
  assert.equal(frames.length, 2);
  for (const frame of frames) {
    assert.deepEqual(frame, {
      type: 'memda-permission-ack',
      id: 'sess-1',
      permId: frame.permId,
      status: 'expired',
      code: 'permission_run_closed',
      reason: 'watchdog_quiet',
    });
  }
  assert.deepEqual(frames.map((f) => f.permId).sort(), ['perm-a', 'perm-b']);
  assert.equal(frames.every((f) => f.status !== 'denied' && f.decision === undefined), true);
});

test('buildPermissionExpiryFrames: empty rows -> empty frames (no phantom broadcast)', () => {
  assert.deepEqual(buildPermissionExpiryFrames('sess-1', [], 'run_closed'), []);
  assert.deepEqual(buildPermissionExpiryFrames('sess-1', null, 'run_closed'), []);
});

test('turn-finally close pushes exactly one memda-permission-ack per row and one /permissions/clear call (run_closed)', async () => {
  const { dir, sessionId, turnId, rows } = fixture();
  try {
    const broadcasts = [];
    const clearCalls = [];
    const result = await closeMemdaPermissionsForClosedRun({
      db,
      sessionId,
      turnId,
      terminalReason: 'turn_closed',
      ackReason: 'run_closed',
      broadcast: (frame) => broadcasts.push(frame),
      clearParked: async (args) => { clearCalls.push(args); return { cleared: 2 }; },
    });
    assert.equal(result.rows.length, 2);
    assert.equal(broadcasts.length, 2, 'exactly one ack per row');
    for (const frame of broadcasts) {
      assert.equal(frame.type, 'memda-permission-ack');
      assert.equal(frame.id, sessionId);
      assert.equal(frame.status, 'expired');
      assert.equal(frame.code, 'permission_run_closed');
      assert.equal(frame.reason, 'run_closed');
    }
    assert.deepEqual(broadcasts.map((f) => f.permId).sort(), rows.map((r) => r.requestId).sort());
    assert.equal(clearCalls.length, 1, 'exactly one Memda /permissions/clear call');
    assert.deepEqual(clearCalls[0], { sessionId, reason: 'run_closed' });
    assert.equal(result.cleared, 2);

    // The DB rows are actually terminalized (not just broadcast without effect).
    const remaining = db.getPendingEscalations(sessionId);
    assert.equal(remaining.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('orphan-reaper close uses reason orphan_reconciled', async () => {
  const { dir, sessionId, turnId } = fixture();
  try {
    const broadcasts = [];
    const result = await closeMemdaPermissionsForClosedRun({
      db, sessionId, turnId,
      terminalReason: 'orphan_reconciled',
      ackReason: 'orphan_reconciled',
      broadcast: (frame) => broadcasts.push(frame),
      clearParked: async () => ({ cleared: 2 }),
    });
    assert.equal(result.rows.length, 2);
    assert.equal(broadcasts.length, 2);
    assert.equal(broadcasts.every((f) => f.reason === 'orphan_reconciled'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('watchdog trip close uses reason watchdog_quiet', async () => {
  const { dir, sessionId, turnId } = fixture();
  try {
    const broadcasts = [];
    const result = await closeMemdaPermissionsForClosedRun({
      db, sessionId, turnId,
      terminalReason: 'watchdog_quiet',
      ackReason: 'watchdog_quiet',
      broadcast: (frame) => broadcasts.push(frame),
      clearParked: async () => ({ cleared: 2 }),
    });
    assert.equal(result.rows.length, 2);
    assert.equal(broadcasts.every((f) => f.reason === 'watchdog_quiet'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cancelled turn close uses reason turn_cancelled', async () => {
  const { dir, sessionId, turnId } = fixture();
  try {
    const broadcasts = [];
    const result = await closeMemdaPermissionsForClosedRun({
      db, sessionId, turnId,
      terminalReason: 'turn_cancelled',
      ackReason: 'turn_cancelled',
      broadcast: (frame) => broadcasts.push(frame),
      clearParked: async () => ({ cleared: 2 }),
    });
    assert.equal(result.rows.length, 2);
    assert.equal(broadcasts.every((f) => f.reason === 'turn_cancelled'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pushEnabled:false suppresses the browser push but still expires rows and still clears Memda', async () => {
  const { dir, sessionId, turnId } = fixture();
  try {
    const broadcasts = [];
    const clearCalls = [];
    const result = await closeMemdaPermissionsForClosedRun({
      db, sessionId, turnId,
      terminalReason: 'turn_closed', ackReason: 'run_closed',
      pushEnabled: false,
      broadcast: (frame) => broadcasts.push(frame),
      clearParked: async (args) => { clearCalls.push(args); return { cleared: 2 }; },
    });
    assert.equal(result.rows.length, 2);
    assert.equal(broadcasts.length, 0);
    assert.equal(clearCalls.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('clearEnabled:false suppresses the Memda clear call but still pushes the browser ack', async () => {
  const { dir, sessionId, turnId } = fixture();
  try {
    const broadcasts = [];
    const clearCalls = [];
    const result = await closeMemdaPermissionsForClosedRun({
      db, sessionId, turnId,
      terminalReason: 'turn_closed', ackReason: 'run_closed',
      clearEnabled: false,
      broadcast: (frame) => broadcasts.push(frame),
      clearParked: async (args) => { clearCalls.push(args); return { cleared: 2 }; },
    });
    assert.equal(result.rows.length, 2);
    assert.equal(broadcasts.length, 2);
    assert.equal(clearCalls.length, 0);
    assert.equal(result.clearAttempted, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a Memda-unreachable clearParked failure never throws out of closeMemdaPermissionsForClosedRun and never blocks the browser push', async () => {
  const { dir, sessionId, turnId } = fixture();
  try {
    const broadcasts = [];
    const reports = [];
    const result = await closeMemdaPermissionsForClosedRun({
      db, sessionId, turnId,
      terminalReason: 'turn_closed', ackReason: 'run_closed',
      broadcast: (frame) => broadcasts.push(frame),
      clearParked: async () => { throw new Error('ECONNREFUSED'); },
      report: (phase, error) => reports.push({ phase, message: error?.message }),
    });
    assert.equal(result.rows.length, 2);
    assert.equal(broadcasts.length, 2, 'DB rows are CTM\'s own source of truth for the browser card regardless of Memda reachability');
    assert.equal(result.cleared, 0);
    assert.equal(reports.some((r) => r.phase === 'clear' && r.message === 'ECONNREFUSED'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a broadcast-sink failure on one row does not stop the remaining rows from being acked', async () => {
  const { dir, sessionId, turnId } = fixture();
  try {
    const broadcasts = [];
    const reports = [];
    let calls = 0;
    const result = await closeMemdaPermissionsForClosedRun({
      db, sessionId, turnId,
      terminalReason: 'turn_closed', ackReason: 'run_closed',
      broadcast: (frame) => {
        calls += 1;
        if (calls === 1) throw new Error('client socket gone');
        broadcasts.push(frame);
      },
      clearParked: async () => ({ cleared: 2 }),
      report: (phase, error) => reports.push({ phase, message: error?.message }),
    });
    assert.equal(result.rows.length, 2);
    assert.equal(calls, 2, 'both rows were attempted');
    assert.equal(broadcasts.length, 1, 'the surviving row still got its ack');
    assert.equal(reports.some((r) => r.phase === 'broadcast'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('closeMemdaPermissionsForClosedRun with no matching rows is a no-op push (idempotent second close)', async () => {
  const { dir, sessionId, turnId } = fixture();
  try {
    const broadcasts = [];
    await closeMemdaPermissionsForClosedRun({
      db, sessionId, turnId, terminalReason: 'turn_closed', ackReason: 'run_closed',
      broadcast: (frame) => broadcasts.push(frame),
      clearParked: async () => ({ cleared: 0 }),
    });
    broadcasts.length = 0;
    const second = await closeMemdaPermissionsForClosedRun({
      db, sessionId, turnId, terminalReason: 'turn_closed', ackReason: 'run_closed',
      broadcast: (frame) => broadcasts.push(frame),
      clearParked: async () => ({ cleared: 0 }),
    });
    assert.equal(second.rows.length, 0);
    assert.equal(broadcasts.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- Wiring pins (source-scan) ---------------------------------
// server.js has no module.exports and binds live listeners at require time
// (see lib/memda-turn-terminal.js's header), so the exact call-site wiring
// that dispatches into the tested orchestration above, and the always-answer
// cancel-ack behavior, are pinned here the same way
// tests/memda-permission-reconcile-lane.test.js's last test pins server.js's
// actionOptions wiring: source-scan regression, not a live socket.
const SERVER_SOURCE = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
// The WS/turn extraction moved the turn-finally block (and its call into
// closeMemdaPermissionsForClosedRun) out of server.js and into lib/memda/turn.js.
const TURN_SOURCE = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'memda', 'turn.js')));

test('turn-finally picks watchdog_quiet > turn_cancelled > run_closed and routes through closeMemdaPermissionsForClosedRun', () => {
  assert.match(TURN_SOURCE, /wasWatchdogTripped \? 'watchdog_quiet'\s*\n\s*: \(session\._memdaCancelRequested \? 'turn_cancelled' : 'run_closed'\)/);
  assert.match(TURN_SOURCE, /await closeMemdaPermissionsForClosedRun\(\{/);
});

test('watchdog trip stamps _memdaWatchdogTripped before aborting, so the finally block can tell it apart from a plain cancel', () => {
  assert.match(SERVER_SOURCE, /session\._memdaWatchdogTripped = true;\s*\n\s*try \{ session\.abortController/);
});

test('handleMemdaCancel always sends exactly one memda-cancel-ack, with alreadyIdle/delivered read from the real cancel result', () => {
  const handlerMatch = SERVER_SOURCE.match(/function handleMemdaCancel\(ws, msg\) \{[\s\S]*?\n\}/);
  assert.ok(handlerMatch, 'handleMemdaCancel not found');
  const body = handlerMatch[0];
  assert.match(body, /const result = _cancelMemdaSessionTurn\(msg\.id, 'ws'\);/);
  assert.match(body, /type: 'memda-cancel-ack'/);
  assert.match(body, /delivered: !!result\?\.delivered/);
  assert.match(body, /alreadyIdle: !!result\?\.alreadyIdle/);
});

// A later refactor moved these two flag reads into server/approvals.js's createApprovals();
// A subsequent hand-split then moved them into the permission-reconcile module that
// createApprovals() now installs.
const APPROVALS_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'server', 'approvals-reconcile.js'), 'utf8');

test('server.js gates the browser push and the Memda clear behind independent, default-ON flags', () => {
  assert.match(APPROVALS_SOURCE, /env\.CTM_PERMISSION_EXPIRY_PUSH !== '0'/);
  assert.match(APPROVALS_SOURCE, /env\.CTM_MEMDA_CLEAR_ON_CLOSE !== '0'/);
});
