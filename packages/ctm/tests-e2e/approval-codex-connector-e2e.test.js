'use strict';
// E2E proof that a Codex CONNECTOR (codex_apps) MCP approval prompt reaches the
// auto-approver end to end: PTY -> headless terminal worker -> provider
// detection -> approval cascade -> keystroke.
//
// The prompt under test is the connector-actor form
//   'Allow Google Drive to run tool "google_drive.fetch"?'
// (actor = the connector's display name), NOT the 'the <server> MCP server'
// form. That is the shape CTM failed to auto-approve before the provider fix:
// the old regexes only accepted "Allow the <x> MCP server to run tool" and a
// "Calling server.tool(" echo WITH a parenthesised argument list, and the
// logical-frame validator only accepted a bare "Allow this/the" question — so
// this frame was neither admitted nor even shape-validated.
//
// Uses tests/fixtures/mock-codex-connector-approvals.js (not a real Codex) for
// fast, deterministic testing. That fixture paints both prompt shapes: its
// read/write scenarios use the connector form above, and its `memda` scenario
// uses the ordinary MCP-SERVER form ('Allow the memda MCP server to run tool
// "memda_session_reply"?') to prove CTM auto-approves a Memda first-party
// tool at low risk from Memda's own declared annotations.
//
// The session's provider comes from _providerIdFromCmd(session.cmd), which is a
// whole-PATH substring test ('claude' wins over 'codex'). This repo's worktree
// path itself contains `.claude/`, so the fixture's own in-tree path resolves to
// 'claude-code' and the cross-provider gate refuses the codex-mcp frame. The
// fixture is therefore STAGED into the per-test temp dir under a codex-named
// path (no 'claude' segment anywhere) before it is used as the session command —
// that is what makes the session authoritative provider 'codex'.
//
// NEVER tests against the primary CTM instance (port 3456).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const { startServer } = require('../tests/helpers/server-fixture');
// Shared poller: its only deadline is this file's hang guard, so a wait that never
// satisfies its condition still fails with its own label instead of passing a
// shortened literal off as a verdict.
const { waitFor } = require('../../../tools/wait-for');

const ROOT = path.join(__dirname, '..', '..', '..');
const MOCK_CLI_SOURCE = path.join(__dirname, '..', 'tests', 'fixtures', 'mock-codex-connector-approvals.js');
// Staged copy path (see the header note): 'codex' in the name, no 'claude' segment.
const MOCK_CLI_BASENAME = 'codex-connector-mock.js';

describe('E2E: Codex connector (codex_apps) MCP approval reaches the auto-approver', () => {
  let server;
  let devDir;
  let ws;
  let mockCli;
  const receivedMessages = [];
  let sessionSeq = 0;

  before(async () => {
    devDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-e2e-codex-connector-'));
    // Stage the CLI under a path whose every segment says "codex" and none says
    // "claude" (see the header note) and keep the fixture's executable bit.
    mockCli = path.join(devDir, MOCK_CLI_BASENAME);
    fs.copyFileSync(MOCK_CLI_SOURCE, mockCli);
    fs.chmodSync(mockCli, 0o755);
    // Boots via the shared server-fixture on the port the
    // scheduler leased for this file (never Math.random() a port).
    server = await startServer({
      dataDir: devDir,
      env: {
        // Disable Memda daemon to keep it simple
        MEMDA_SUPERVISOR_DISABLED: '1',
      },
    });

    ws = await connectTerminalWebSocket(`ws://127.0.0.1:${server.port}`);
    ws.on('message', (data) => {
      try {
        receivedMessages.push(JSON.parse(data.toString()));
      } catch { /* non-JSON frames are not approval decisions */ }
    });
  });

  after(async () => {
    if (ws && ws.readyState === ws.OPEN) ws.close();
    if (server) {
      await server.stop();
      server = null;
    }
    try { fs.rmSync(devDir, { recursive: true, force: true }); } catch { /* tmp cleanup is best-effort */ }
  });

  function startConnectorSession(scenario) {
    const sessionId = `codex-connector-${scenario}-${Date.now()}-${++sessionSeq}`;
    const keysOut = path.join(devDir, `keys-${scenario}-${sessionSeq}.jsonl`);
    ws.send(JSON.stringify({
      type: 'create',
      id: sessionId,
      cmd: mockCli,
      args: [`--scenario=${scenario}`, `--keys-out=${keysOut}`],
      cwd: ROOT,
    }));
    return { sessionId, keysOut };
  }

  function decisionFor(sessionId) {
    return receivedMessages.find(m => m.type === 'approval-decision' && m.sessionId === sessionId);
  }

  // Concatenation of every raw chunk the mock CLI received on stdin.
  function recordedKeys(keysOut) {
    if (!fs.existsSync(keysOut)) return '';
    return fs.readFileSync(keysOut, 'utf8')
      .split('\n')
      .filter(line => line.trim())
      .map(line => JSON.parse(line))
      .join('');
  }

  it('read: auto-approves google_drive.fetch with the one-time option (1 + enter)', async () => {
    const { sessionId, keysOut } = startConnectorSession('read');

    const approvalMsg = await waitFor(
      () => decisionFor(sessionId),
      { label: `approval decision for ${sessionId} (read/google_drive.fetch)` },
    );

    assert.ok(approvalMsg, 'should receive an approval-decision message');
    assert.strictEqual(approvalMsg.decision, 'approved',
      `google_drive.fetch should be auto-approved, got ${JSON.stringify(approvalMsg.decision)} (decidedBy=${approvalMsg.decidedBy})`);

    // The keystroke is the ONE-TIME option, not "Allow for this session" (2).
    const keys = await waitFor(
      () => (recordedKeys(keysOut).includes('\r') ? recordedKeys(keysOut) : null),
      { label: `the submitted keystroke recorded by the mock CLI (${keysOut})` },
    );
    assert.strictEqual(keys, '1\r', `expected the one-time option keystroke "1\\r", got ${JSON.stringify(keys)}`);
    assert.ok(!keys.includes('2'), `the session-scoped option must NOT be pressed, got ${JSON.stringify(keys)}`);

    assert.ok(typeof approvalMsg.decidedBy === 'string' && approvalMsg.decidedBy.length > 0,
      `decidedBy should be reported, got ${JSON.stringify(approvalMsg.decidedBy)}`);
    console.log(`[codex-connector-e2e] read case: decision=${approvalMsg.decision} decidedBy=${approvalMsg.decidedBy} keystroke=${JSON.stringify(keys)}`);
  });

  it('write: routes google_drive.update_file to a decision (policy unchanged by this work)', async () => {
    const { sessionId } = startConnectorSession('write');

    const approvalMsg = await waitFor(
      () => decisionFor(sessionId),
      { label: `approval decision for ${sessionId} (write/google_drive.update_file)` },
    );

    assert.ok(approvalMsg, 'should receive an approval-decision message');
    // Policy is deliberately NOT asserted here: a Drive update_file classifies
    // as a write -> medium -> verifier, and an isolated server has no verifier
    // model, so the decision may be 'escalated' rather than 'approved'.
    assert.ok(typeof approvalMsg.decision === 'string' && approvalMsg.decision.length > 0,
      `a decision should be reported, got ${JSON.stringify(approvalMsg.decision)}`);
    console.log(`[codex-connector-e2e] write case: decision=${approvalMsg.decision} decidedBy=${approvalMsg.decidedBy} riskLevel=${approvalMsg.riskLevel}`);
  });

  it('memda first-party: auto-approves memda_session_reply at low risk with the one-time option (1 + enter)', async () => {
    const { sessionId, keysOut } = startConnectorSession('memda');

    const approvalMsg = await waitFor(
      () => decisionFor(sessionId),
      { label: `approval decision for ${sessionId} (memda/memda_session_reply)` },
    );

    assert.ok(approvalMsg, 'should receive an approval-decision message');
    // The memda scenario paints the ordinary MCP-SERVER form
    //   'Allow the memda MCP server to run tool "memda_session_reply"?'
    // so server === 'memda'; CTM classifies it from Memda's own declared
    // annotations (local, non-destructive write) -> low risk -> auto-approved.
    assert.strictEqual(approvalMsg.decision, 'approved',
      `memda_session_reply should be auto-approved, got ${JSON.stringify(approvalMsg.decision)} (decidedBy=${approvalMsg.decidedBy})`);
    assert.strictEqual(approvalMsg.riskLevel, 'low',
      `memda_session_reply should be low risk, got ${JSON.stringify(approvalMsg.riskLevel)} (reasoning=${JSON.stringify(approvalMsg.reasoning)})`);

    // The keystroke is the ONE-TIME option, not "Allow for this session" (2).
    const keys = await waitFor(
      () => (recordedKeys(keysOut).includes('\r') ? recordedKeys(keysOut) : null),
      { label: `the submitted keystroke recorded by the mock CLI (${keysOut})` },
    );
    assert.strictEqual(keys, '1\r', `expected the one-time option keystroke "1\\r", got ${JSON.stringify(keys)}`);
    assert.ok(!keys.includes('2'), `the session-scoped option must NOT be pressed, got ${JSON.stringify(keys)}`);
    console.log(`[codex-connector-e2e] memda case: decision=${approvalMsg.decision} riskLevel=${approvalMsg.riskLevel} reasoning=${JSON.stringify(approvalMsg.reasoning)} keystroke=${JSON.stringify(keys)}`);
  });
});
