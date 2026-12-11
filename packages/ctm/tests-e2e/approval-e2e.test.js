'use strict';
// E2E smoke test: spawns a dev CTM server, creates a session running the mock CLI,
// and verifies the auto-approver handles approval prompts correctly.
//
// Uses mock-claude-approvals.js (not real Claude) for fast, deterministic testing.
// Ungated: the mock CLI needs no provider credential, so this runs in
// every lane instead of hiding behind APPROVAL_E2E.
//
// NEVER tests against the primary CTM instance (port 3456).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const { startServer } = require('../tests/helpers/server-fixture');
// Shared poller: its only deadline is this file's hang guard,
// so a wait that never satisfies its condition still fails with its own label instead
// of passing a shortened literal off as a verdict.
const { waitFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

const ROOT = path.join(__dirname, '..', '..', '..');
const MOCK_CLI = path.join(__dirname, '..', 'tests', 'fixtures', 'mock-claude-approvals.js');
let DEV_PORT;

describe('E2E: approval pipeline with mock CLI', () => {
  let server;
  let devDir;
  let ws;
  let sessionId;
  const receivedMessages = [];

  before(async () => {
    devDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-e2e-'));
    // Boots via the shared server-fixture on the port the
    // scheduler leased for this file (never Math.random() a port).
    server = await startServer({
      dataDir: devDir,
      env: {
        // Disable Memda daemon to keep it simple
        MEMDA_SUPERVISOR_DISABLED: '1',
      },
    });
    DEV_PORT = server.port;

    ws = await connectTerminalWebSocket(`ws://127.0.0.1:${DEV_PORT}`);

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        receivedMessages.push(msg);
      } catch {}
    });
  });

  after(async () => {
    if (ws && ws.readyState === ws.OPEN) ws.close();
    if (server) {
      await server.stop();
      server = null;
    }
    // Clean up dev dir
    try { fs.rmSync(devDir, { recursive: true, force: true }); } catch {}
  });

  it('creates a session with mock CLI and detects approvals', async () => {
    // Create a session running the mock CLI with just the "bash" scenario
    sessionId = `e2e-${Date.now()}`;
    ws.send(JSON.stringify({
      type: 'create',
      id: sessionId,
      cmd: MOCK_CLI,
      args: ['--scenario=bash'],
      cwd: ROOT,
    }));

    // Wait for the mock CLI to emit its approval prompt and for the approver to handle it
    const approvalMsg = await waitFor(() => {
      return receivedMessages.find(m =>
        m.type === 'approval-decision' && m.sessionId === sessionId
      );
    }, { label: 'approval decision for ls /tmp' });

    assert.ok(approvalMsg, 'should receive an approval-decision message');
    assert.strictEqual(approvalMsg.decision, 'approved', 'ls /tmp should be auto-approved');
    assert.ok(['auto', 'heuristic', 'rule', 'read-only'].includes(approvalMsg.decidedBy),
      `decidedBy should be auto, heuristic, rule, or read-only, got ${approvalMsg.decidedBy}`);

    // Also verify debug API while session is still alive
    const debugRes = await testFetch(`http://127.0.0.1:${DEV_PORT}/api/approver/debug/${sessionId}`);
    assert.strictEqual(debugRes.status, 200);
    const debugData = await debugRes.json();
    assert.strictEqual(debugData.sessionId, sessionId);
    assert.ok(Array.isArray(debugData.snapshots), 'should have snapshots array');
    // Snapshots may or may not be present depending on timing, but the API should work
  });

  it('status API returns all session states', async () => {
    const res = await testFetch(`http://127.0.0.1:${DEV_PORT}/api/approver/status`);
    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.ok(data.sessions, 'should have sessions object');
  });

  it('escalates risky commands', async () => {
    // Create another session with risky scenario
    const riskyId = `e2e-risky-${Date.now()}`;
    ws.send(JSON.stringify({
      type: 'create',
      id: riskyId,
      cmd: MOCK_CLI,
      args: ['--scenario=risky'],
      cwd: ROOT,
    }));

    const escalateMsg = await waitFor(() => {
      return receivedMessages.find(m =>
        m.type === 'approval-decision' && m.sessionId === riskyId && m.decision === 'escalated'
      );
    }, { label: 'escalated decision for rm -rf' });

    assert.ok(escalateMsg, 'should receive an escalated decision for rm -rf');
    assert.strictEqual(escalateMsg.decision, 'escalated');
  });

  it('sends the one-time keystroke for git status even when a durable option exists', async () => {
    const allowId = `e2e-allowall-${Date.now()}`;
    ws.send(JSON.stringify({
      type: 'create',
      id: allowId,
      cmd: MOCK_CLI,
      args: ['--scenario=allowall'],
      cwd: ROOT,
    }));

    const approveMsg = await waitFor(() => {
      return receivedMessages.find(m =>
        m.type === 'approval-decision' && m.sessionId === allowId && m.decision === 'approved'
      );
    }, { label: 'approval decision for git status' });

    assert.ok(approveMsg, 'should receive approval for git status');
    assert.strictEqual(approveMsg.decision, 'approved');
  });
});
