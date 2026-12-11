'use strict';
// Integration test: full approval pipeline using actual VTerm worker thread.
// Tests the data flow: raw PTY data -> VTerm worker -> approval detection -> decision.
// Does NOT start a server or PTY — uses the worker thread directly.

const { describe, it, test, after } = require('node:test');
// node:assert/strict — the moved approval-hook-client cases (appended below) assert with strict
// semantics, and the existing cases here use only strictEqual / deepStrictEqual / ok / match /
// doesNotMatch, so a strict assert import is behaviour-preserving for them.
const assert = require('node:assert/strict');
const { Worker } = require('worker_threads');
const path = require('path');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { Readable } = require('node:stream');
const { projectBinDir } = require('@memda/shared/repo-root');
const { pickPortNumber } = require('../tests/helpers/server-fixture');
const client = require('../bin/approval-hook-client');

// Mock db module before requiring approval-agent
const mockDb = {
  listPermRules: () => [],
  getSetting: (_key, fallback) => fallback,
  findApprovalRuleBySignature: () => null,
  listApprovalRules: () => [],
  addApprovalDecision: () => 1,
  incrementApprovalRuleMatch: () => {},
  upsertApprovalRule: () => {},
  findActiveApprovalAiRefinementRules: () => [],
  listApprovalAiRefinementRules: () => [],
  getApprovalAiRefinementRule: () => null,
  saveApprovalAiRefinementRule: (row) => row,
  saveApprovalAiRefinementWarning: (row) => row,
};
const dbPath = require.resolve('../db');
const savedCache = require.cache[dbPath];
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };

const approvalAgent = require('../approval-agent');

// approval-agent.js
// no longer writes session.ptyProcess.write directly -- it routes through an injected
// lifecycle PTY writer (server.js wires the real _writeLifecyclePty in production).
// Wire the SAME passthrough shape here so these tests' fake ptyProcess.write mocks still
// observe the byte, exactly like the old direct write did.
approvalAgent.setLifecyclePtyWriter((session, data) => { if (session && session.ptyProcess && typeof session.ptyProcess.write === 'function') session.ptyProcess.write(data); });

after(() => {
  if (savedCache) require.cache[dbPath] = savedCache;
  else delete require.cache[dbPath];
});

// Spawn the headless terminal worker (replaces vterm-worker)
function createWorker() {
  return new Worker(path.join(__dirname, '..', 'workers', 'headless-term-worker.js'));
}

// Helper: feed data to worker and wait for result
let _feedReqId = 0;
function feedAndWait(worker, sessionId, data) {
  const requestId = ++_feedReqId;
  return new Promise((resolve) => {
    const handler = (msg) => {
      if (msg.type === 'feed-result' && msg.sessionId === sessionId && msg.requestId === requestId) {
        worker.removeListener('message', handler);
        resolve(msg);
      }
    };
    worker.on('message', handler);
    worker.postMessage({ type: 'feed', sessionId, data, requestId });
  });
}

function recheckAndWait(worker, sessionId) {
  const requestId = `recheck-${++_feedReqId}`;
  return new Promise((resolve) => {
    const handler = (msg) => {
      if (msg.type === 'feed-result' && msg.sessionId === sessionId && msg.requestId === requestId) {
        worker.removeListener('message', handler);
        resolve(msg);
      }
    };
    worker.on('message', handler);
    worker.postMessage({ type: 'recheck', sessionId, requestId });
  });
}

function requestViewportText(worker, sessionId) {
  const requestId = `viewport-${++_feedReqId}`;
  return new Promise((resolve) => {
    const handler = (msg) => {
      if (msg.type === 'viewport-text' && msg.sessionId === sessionId && msg.requestId === requestId) {
        worker.removeListener('message', handler);
        resolve(msg.text || '');
      }
    };
    worker.on('message', handler);
    worker.postMessage({ type: 'getViewportText', sessionId, requestId });
  });
}

function verifiedTransitionOptions(viewport, didWrite) {
  const snapshot = async () => (didWrite()
    ? 'Task running\nesc to interrupt\n'
    : viewport);
  return {
    snapshotProvider: snapshot,
    verifySnapshotProvider: snapshot,
    verifyDelayMs: 1,
    // No scheduleTimeoutMs: the scheduler's derived production budget (7.8 s,
    // lib/approval-budget.js:50) bounds the two 1 ms samples; the deadline is
    // not these cases' subject.
  };
}

// Helper: build ANSI-formatted approval prompt like Claude Code emits.
// Prepends alt-screen enter + clear so the headless worker's widget validator
// (Phase 1+2 structural gating) accepts the prompt as a real widget.
function buildApprovalData(tool, command, question, opts = {}) {
  const lines = [];
  lines.push('\x1b[?1049h\x1b[2J\x1b[H'); // alt-screen + clear
  lines.push(`\r\n  \x1b[1m${tool}\x1b[0m\r\n`);
  lines.push(`  ${command}\r\n`);
  lines.push('\r\n');
  if (opts.warning) lines.push(`  ${opts.warning}\r\n\r\n`);
  lines.push(`${question}\r\n`);
  lines.push('\r\n');
  // Colored ❯ + green "1. Yes" — widget formatting signal
  lines.push('\x1b[36m❯\x1b[0m \x1b[32m1. Yes\x1b[0m\r\n');
  if (opts.allowAll) {
    lines.push(`2. Yes, and don't ask again for: ${tool.toLowerCase()}\r\n`);
    lines.push('3. No\r\n');
  } else {
    lines.push('2. No\r\n');
  }
  return lines.join('');
}

function buildPlainApprovalData(tool, command, question) {
  const lines = [];
  lines.push('\x1b[?1049h\x1b[2J\x1b[H');
  lines.push(`\r\n  ${tool}\r\n`);
  lines.push(`  ${command}\r\n`);
  lines.push('\r\n');
  lines.push(`${question}\r\n`);
  lines.push('\r\n');
  lines.push('  1. Yes\r\n');
  lines.push('  2. No\r\n');
  lines.push('\r\n');
  lines.push('Esc to cancel · Tab to amend · ctrl+e to explain\r\n');
  return lines.join('');
}

// Helper: build Codex-style approval prompt
function buildCodexApprovalData(command, opts = {}) {
  const lines = [];
  lines.push('\x1b[?1049h\x1b[2J\x1b[H'); // alt-screen + clear
  lines.push('Would you like to run the following command?\r\n');
  lines.push('\r\n');
  if (opts.reason) {
    lines.push(`Reason: ${opts.reason}\r\n`);
    lines.push('\r\n');
  }
  lines.push(`  $ ${command}\r\n`);
  lines.push('\r\n');
  lines.push('\x1b[36m❯\x1b[0m \x1b[32m1. Yes, proceed (y)\x1b[0m\r\n');
  if (opts.allowAllLine) {
    lines.push(`  2. ${opts.allowAllLine}\r\n`);
    lines.push('  3. No (n)\r\n');
  } else if (opts.allowAll) {
    lines.push("  2. Yes, and don't ask again for this command in this session (a)\r\n");
    lines.push('  3. No (n)\r\n');
  } else {
    lines.push('  2. No (n)\r\n');
  }
  lines.push('\r\n');
  lines.push('Press enter to confirm or esc to cancel\r\n');
  return lines.join('');
}

function buildCodexMcpApprovalData(server, tool) {
  const lines = [];
  lines.push('\x1b[?1049h\x1b[2J\x1b[H'); // alt-screen + clear
  lines.push(`Calling ${server}.${tool}({})\r\n`);
  lines.push('\r\n');
  lines.push('Field 1/1 (1 required unanswered)\r\n');
  lines.push(`Allow the ${server} MCP server to run tool "${tool}"?\r\n`);
  lines.push('\r\n');
  lines.push('  1. Allow\r\n');
  lines.push('\x1b[36m›\x1b[0m \x1b[32m2. Allow for this session\x1b[0m\r\n');
  lines.push('  3. Always allow\r\n');
  lines.push('  4. Cancel\r\n');
  lines.push('enter to submit | esc to cancel\r\n');
  return lines.join('');
}

// --- Integration tests ---

describe('Full approval pipeline (worker thread)', () => {
  let worker;

  after(() => {
    if (worker) worker.terminate();
  });

  it('detects and reports approval for simple bash command', async () => {
    worker = createWorker();
    const sessionId = 'pipe-test-1';
    const data = buildApprovalData('Bash command', 'ls /tmp', 'Do you want to proceed?');
    const result = await feedAndWait(worker, sessionId, data);
    assert.strictEqual(result.hasApproval, true);
    assert.ok(result.text, 'should include full screen text when approval detected');
    assert.ok(result.text.includes('ls /tmp'));
    worker.terminate();
  });

  it('does not detect approval in regular output', async () => {
    worker = createWorker();
    const sessionId = 'pipe-test-2';
    const data = 'Running tests...\r\nAll 53 tests passed.\r\nDone.\r\n';
    const result = await feedAndWait(worker, sessionId, data);
    assert.strictEqual(result.hasApproval, false);
    assert.strictEqual(result.text, null, 'should not send text when no approval');
    worker.terminate();
  });

  it('preserves raw approval evidence when the structural gate rejects it', async () => {
    worker = createWorker();
    const sessionId = 'pipe-test-gate-miss';
    const data = buildPlainApprovalData('Bash command', 'nohup node scripts/ab-visual-review-lantern-demo.js', 'Do you want to proceed?');
    const result = await feedAndWait(worker, sessionId, data);
    assert.strictEqual(result.rawDetected, true);
    assert.strictEqual(result.hasApproval, false);
    assert.ok(result.rawText.includes('Do you want to proceed?'));
    assert.ok(result.rawText.includes('ab-visual-review-lantern-demo.js'));
    assert.match(result.gateReason, /^widget:/);
    worker.terminate();
  });

  it('handles back-to-back approvals through the worker', async () => {
    worker = createWorker();
    const sessionId = 'pipe-test-3';

    // First approval
    const data1 = buildApprovalData('Bash command', 'ls /tmp', 'Do you want to proceed?');
    const result1 = await feedAndWait(worker, sessionId, data1);
    assert.strictEqual(result1.hasApproval, true);

    // Simulate: tool ran, output appeared, then second approval
    const output = '\r\nfile1.txt  file2.txt\r\n\r\n';
    await feedAndWait(worker, sessionId, output);

    const data2 = buildApprovalData('Bash command', 'cat /tmp/file1.txt', 'Do you want to proceed?');
    const result2 = await feedAndWait(worker, sessionId, data2);
    assert.strictEqual(result2.hasApproval, true);
    assert.ok(result2.text.includes('cat'));

    worker.terminate();
  });

  it('detects Edit tool approval', async () => {
    worker = createWorker();
    const sessionId = 'pipe-test-4';
    const data = buildApprovalData('Edit', 'src/index.js', 'Do you want to make this edit to src/index.js?');
    const result = await feedAndWait(worker, sessionId, data);
    assert.strictEqual(result.hasApproval, true);
    worker.terminate();
  });

  it('detects Write/create tool approval', async () => {
    worker = createWorker();
    const sessionId = 'pipe-test-5';
    const data = buildApprovalData('Write', '/tmp/new-file.js', 'Do you want to create /tmp/new-file.js?');
    const result = await feedAndWait(worker, sessionId, data);
    assert.strictEqual(result.hasApproval, true);
    worker.terminate();
  });

  it('detects broad/unknown prompt type via fallback', async () => {
    worker = createWorker();
    const sessionId = 'pipe-test-6';
    const data = buildApprovalData('MCP', 'filesystem-server', 'Do you want to allow this MCP server to access files?');
    const result = await feedAndWait(worker, sessionId, data);
    assert.strictEqual(result.hasApproval, true);
    worker.terminate();
  });

  it('recheck re-evaluates screen without new data', async () => {
    worker = createWorker();
    const sessionId = 'pipe-test-7';
    // Feed an approval prompt
    const data = buildApprovalData('Bash command', 'echo hello', 'Do you want to proceed?');
    await feedAndWait(worker, sessionId, data);

    // Now recheck without feeding new data — should still detect
    const recheckResult = await new Promise((resolve) => {
      const handler = (msg) => {
        if (msg.type === 'feed-result' && msg.sessionId === sessionId) {
          worker.removeListener('message', handler);
          resolve(msg);
        }
      };
      worker.on('message', handler);
      worker.postMessage({ type: 'recheck', sessionId });
    });
    assert.strictEqual(recheckResult.hasApproval, true);
    worker.terminate();
  });

  it('seeded restore pixels never emit a realtime approval alert', async () => {
    worker = createWorker();
    const sessionId = 'pipe-test-seed-not-authority';
    const alerts = [];
    const onMessage = (msg) => {
      if (msg.type === 'approval-alert' && msg.sessionId === sessionId) alerts.push(msg);
    };
    worker.on('message', onMessage);

    worker.postMessage({
      type: 'feed',
      sessionId,
      data: buildApprovalData('Bash command', 'echo restored', 'Do you want to proceed?'),
      seed: true,
    });
    const recheckResult = await recheckAndWait(worker, sessionId);

    worker.removeListener('message', onMessage);
    assert.strictEqual(recheckResult.hasApproval, true, 'seed remains visible for rendering');
    assert.deepStrictEqual(alerts, [], 'restored pixels must not become live approval evidence');
    worker.terminate();
  });

  it('reset clears screen so stale approval is gone', async () => {
    worker = createWorker();
    const sessionId = 'pipe-test-8';
    // Feed an approval prompt
    const data = buildApprovalData('Bash command', 'ls /tmp', 'Do you want to proceed?');
    await feedAndWait(worker, sessionId, data);

    // Reset the screen. No delay needed before recheck: the worker's
    // per-session op queue (enqueueSessionOp) processes messages strictly
    // FIFO, so 'recheck' cannot run ahead of this 'reset' regardless of
    // real-clock timing.
    worker.postMessage({ type: 'reset', sessionId });

    const recheckResult = await new Promise((resolve) => {
      const handler = (msg) => {
        if (msg.type === 'feed-result' && msg.sessionId === sessionId) {
          worker.removeListener('message', handler);
          resolve(msg);
        }
      };
      worker.on('message', handler);
      worker.postMessage({ type: 'recheck', sessionId });
    });
    assert.strictEqual(recheckResult.hasApproval, false);
    worker.terminate();
  });

  it('viewport text excludes stale approval prompts above the current screen', async () => {
    worker = createWorker();
    const sessionId = 'pipe-test-viewport-current';
    const data = buildApprovalData('Bash command', 'nohup node scripts/ab-visual-review-lantern-demo.js', 'Do you want to proceed?');
    const result = await feedAndWait(worker, sessionId, data);
    assert.strictEqual(result.hasApproval, true);

    const filler = Array.from({ length: 45 }, (_, i) => `line ${i + 1}: command output after approval`).join('\r\n') + '\r\n';
    await feedAndWait(worker, sessionId, filler);

    const viewport = await requestViewportText(worker, sessionId);
    assert.match(viewport, /command output after approval/);
    assert.doesNotMatch(viewport, /Do you want to proceed\?/);
    assert.doesNotMatch(viewport, /1\. Yes/);
    worker.terminate();
  });

  it('delete removes session from worker', async () => {
    worker = createWorker();
    const sessionId = 'pipe-test-9';
    const data = buildApprovalData('Bash command', 'ls', 'Do you want to proceed?');
    await feedAndWait(worker, sessionId, data);

    // Destroy session (headless worker uses 'destroy' instead of 'delete').
    // No delay needed: enqueueSessionOp's per-session FIFO queue guarantees
    // this 'feed' cannot be processed ahead of the 'destroy' above.
    worker.postMessage({ type: 'destroy', sessionId });

    // Feeding new data should start fresh (new screen) — no stale approval
    const result = await feedAndWait(worker, sessionId, 'Just some output\r\n');
    assert.strictEqual(result.hasApproval, false);
    worker.terminate();
  });
});

// --- End-to-end: worker detection -> approval agent decision ---

describe('Worker detection -> approval agent decision', () => {
  let worker;

  after(() => {
    if (worker) worker.terminate();
  });

  it('auto-approves ls /tmp as read-only (full pipeline)', async () => {
    worker = createWorker();
    const sessionId = 'e2e-test-1';

    // Feed approval data through worker
    const data = buildApprovalData('Bash command', 'ls /tmp', 'Do you want to proceed?');
    const result = await feedAndWait(worker, sessionId, data);
    assert.strictEqual(result.hasApproval, true);

    // Now pass to approval agent
    let sentKeystroke = '';
    let broadcastMsg = null;
    let wrote = false;
    let resolveBroadcast;
    const broadcastPromise = new Promise((resolve) => { resolveBroadcast = resolve; });
    const fakeSession = { ptyProcess: { write(d) { sentKeystroke += d; wrote = true; } } };
    const fakeBroadcast = (_sid, _sess, msg) => { broadcastMsg = msg; resolveBroadcast(msg); };

    const { handled } = await approvalAgent.handleApprovalCheck(
      sessionId, fakeSession, result.text, fakeBroadcast, result.providerId, null,
      verifiedTransitionOptions(result.text, () => wrote),
    );
    assert.strictEqual(handled, true);

    // The keystroke/broadcast is scheduled via a guarded setTimeout (APPROVE_DELAY_MS)
    // inside approval-agent.js; await the actual broadcast call instead of a fixed
    // sleep so a slow host cannot make the assertion fire before it happens.
    await broadcastPromise;
    assert.ok(broadcastMsg, 'should have broadcast a decision');
    assert.strictEqual(broadcastMsg.decision, 'approved');
    assert.strictEqual(broadcastMsg.decidedBy, 'read-only');
    assert.match(broadcastMsg.actionHash, /^[a-f0-9]{64}$/);
    assert.deepEqual(broadcastMsg.trace.map((gate) => gate.gate), [
      'hard-floor',
      'explicit-policy',
      'deterministic-policy',
      'auto-review',
      'posture',
    ]);
    assert.ok(sentKeystroke.includes('1'), 'should send keystroke "1" for Yes');
    worker.terminate();
  });

  it('escalates rm -rf /home via heuristic (full pipeline)', async () => {
    worker = createWorker();
    const sessionId = 'e2e-test-2';

    const data = buildApprovalData('Bash command', 'rm -rf /home/user', 'Do you want to proceed?', {
      warning: 'This command could delete files.',
    });
    const result = await feedAndWait(worker, sessionId, data);
    assert.strictEqual(result.hasApproval, true);

    let broadcastMsg = null;
    let sentKeystroke = '';
    let resolveBroadcast;
    const broadcastPromise = new Promise((resolve) => { resolveBroadcast = resolve; });
    const fakeSession = { ptyProcess: { write(d) { sentKeystroke += d; } } };
    const fakeBroadcast = (_sid, _sess, msg) => { broadcastMsg = msg; resolveBroadcast(msg); };

    const { handled } = await approvalAgent.handleApprovalCheck(
      sessionId, fakeSession, result.text, fakeBroadcast, result.providerId,
    );
    assert.strictEqual(handled, true);

    await broadcastPromise;
    assert.ok(broadcastMsg);
    assert.strictEqual(broadcastMsg.decision, 'escalated');
    assert.match(broadcastMsg.actionHash, /^[a-f0-9]{64}$/);
    // The blocklist ships no built-in patterns any more, so the hard floor no
    // longer short-circuits here and the request walks the whole cascade
    // before the heuristic escalates it — which is what this test's name
    // always claimed. The safety assertions above and below are unchanged:
    // it still escalates, and it still sends no keystroke.
    assert.deepEqual(
      broadcastMsg.trace.map((gate) => gate.gate),
      ['hard-floor', 'explicit-policy', 'deterministic-policy', 'auto-review'],
    );
    assert.strictEqual(sentKeystroke, '', 'should NOT send any keystroke for escalated');
    worker.terminate();
  });

  it('sends the one-time keystroke even when an allow-all option is offered (full pipeline)', async () => {
    worker = createWorker();
    const sessionId = 'e2e-test-3';

    const data = buildApprovalData('Bash command', 'git status', 'Do you want to proceed?', {
      allowAll: true,
    });
    const result = await feedAndWait(worker, sessionId, data);
    assert.strictEqual(result.hasApproval, true);

    let sentKeystroke = '';
    let broadcastMsg = null;
    let wrote = false;
    let resolveBroadcast;
    const broadcastPromise = new Promise((resolve) => { resolveBroadcast = resolve; });
    const fakeSession = { ptyProcess: { write(d) { sentKeystroke += d; wrote = true; } } };
    const fakeBroadcast = (_sid, _sess, msg) => { broadcastMsg = msg; resolveBroadcast(msg); };

    const { handled } = await approvalAgent.handleApprovalCheck(
      sessionId, fakeSession, result.text, fakeBroadcast, result.providerId, null,
      verifiedTransitionOptions(result.text, () => wrote),
    );
    assert.strictEqual(handled, true);

    await broadcastPromise;
    assert.ok(broadcastMsg);
    assert.strictEqual(broadcastMsg.decision, 'approved');
    // One-time policy: CTM sends "1", never the durable "2" allow-all.
    assert.ok(sentKeystroke.includes('1'), `expected one-time keystroke "1", got "${sentKeystroke}"`);
    assert.ok(!sentKeystroke.includes('2'), `must not send durable allow-all "2", got "${sentKeystroke}"`);
    worker.terminate();
  });

  it('auto-approves Memda memory status MCP permission (one-time)', async () => {
    worker = createWorker();
    const sessionId = 'e2e-test-mcp-memda-memory';

    const data = buildCodexMcpApprovalData('memda', 'memda_memory_status');
    const result = await feedAndWait(worker, sessionId, data);
    assert.strictEqual(result.hasApproval, true);
    assert.strictEqual(result.providerId, 'codex-mcp');

    let sentKeystroke = '';
    let broadcastMsg = null;
    let wrote = false;
    let resolveSubmitted;
    const submittedPromise = new Promise((resolve) => { resolveSubmitted = resolve; });
    const fakeSession = {
      ptyProcess: {
        write(d) {
          sentKeystroke += d;
          wrote = true;
          if (broadcastMsg && sentKeystroke.includes('\r')) resolveSubmitted();
        },
      },
    };
    const fakeBroadcast = (_sid, _sess, msg) => {
      broadcastMsg = msg;
      if (sentKeystroke.includes('\r')) resolveSubmitted();
    };

    const { handled } = await approvalAgent.handleApprovalCheck(
      sessionId,
      fakeSession,
      result.text,
      fakeBroadcast,
      result.providerId,
      null,
      verifiedTransitionOptions(result.text, () => wrote),
    );
    assert.strictEqual(handled, true);

    // Await the decision + full keystroke (incl. the submit \r) itself instead
    // of a fixed/bounded wait: a hang is caught by the runner's per-file timeout.
    await submittedPromise;
    assert.ok(broadcastMsg, 'should have broadcast a decision');
    assert.strictEqual(broadcastMsg.decision, 'approved');
    assert.strictEqual(broadcastMsg.decidedBy, 'auto');
    assert.strictEqual(broadcastMsg.label, 'Memda memory status');
    // One-time policy: send the one-time "allow" shortcut, not the durable
    // "allow for this session" option.
    assert.ok(sentKeystroke.includes('1'), `expected one-time allow keystroke "1", got "${sentKeystroke}"`);
    assert.ok(sentKeystroke.includes('\r'), 'should submit the permission form');
    worker.terminate();
  });

  it('handles rapid-fire: 3 approvals detected sequentially', async () => {
    worker = createWorker();
    const baseSession = 'e2e-rapid-';
    const commands = ['ls /tmp', 'cat /tmp/file.txt', 'head -n 10 /tmp/log'];
    const results = [];

    for (let i = 0; i < commands.length; i++) {
      const sessionId = baseSession + i; // unique sessions to avoid dedup
      const data = buildApprovalData('Bash command', commands[i], 'Do you want to proceed?');
      const result = await feedAndWait(worker, sessionId, data);
      assert.strictEqual(result.hasApproval, true, `approval #${i + 1} should be detected`);

      let broadcastMsg = null;
      let wrote = false;
      let resolveBroadcast;
      const broadcastPromise = new Promise((resolve) => { resolveBroadcast = resolve; });
      const fakeSession = { ptyProcess: { write() { wrote = true; } } };
      const fakeBroadcast = (_sid, _sess, msg) => { broadcastMsg = msg; resolveBroadcast(msg); };

      const { handled } = await approvalAgent.handleApprovalCheck(
        sessionId, fakeSession, result.text, fakeBroadcast, result.providerId, null,
        verifiedTransitionOptions(result.text, () => wrote),
      );
      await broadcastPromise;
      results.push({ handled, decision: broadcastMsg?.decision });
    }

    assert.strictEqual(results.length, 3);
    for (const r of results) {
      assert.strictEqual(r.handled, true);
      assert.strictEqual(r.decision, 'approved');
    }
    worker.terminate();
  });
});

// --- Multi-provider pipeline tests ---

describe('Multi-provider detection through worker', () => {
  let worker;

  after(() => {
    if (worker) worker.terminate();
  });

  it('detects Claude Code prompt and returns providerId', async () => {
    worker = createWorker();
    const sessionId = 'provider-cc-1';
    const data = buildApprovalData('Bash command', 'ls /tmp', 'Do you want to proceed?');
    const result = await feedAndWait(worker, sessionId, data);
    assert.strictEqual(result.hasApproval, true);
    assert.strictEqual(result.providerId, 'claude-code');
    worker.terminate();
  });

  it('detects Codex prompt and returns providerId', async () => {
    worker = createWorker();
    const sessionId = 'provider-codex-1';
    const data = buildCodexApprovalData('ls /tmp');
    const result = await feedAndWait(worker, sessionId, data);
    assert.strictEqual(result.hasApproval, true);
    assert.strictEqual(result.providerId, 'codex');
    worker.terminate();
  });

  it('returns null providerId for non-approval text', async () => {
    worker = createWorker();
    const sessionId = 'provider-none-1';
    const data = 'Just some regular output\r\nDone.\r\n';
    const result = await feedAndWait(worker, sessionId, data);
    assert.strictEqual(result.hasApproval, false);
    assert.strictEqual(result.providerId, null);
    worker.terminate();
  });
});

describe('Codex approval pipeline (worker -> agent)', () => {
  let worker;

  after(() => {
    if (worker) worker.terminate();
  });

  it('auto-approves Codex ls /tmp with "y" keystroke (no enter)', async () => {
    worker = createWorker();
    const sessionId = 'codex-e2e-1';
    const data = buildCodexApprovalData('ls /tmp', {
      reason: 'List temp files so I can inspect the workspace state.',
    });
    const result = await feedAndWait(worker, sessionId, data);
    assert.strictEqual(result.hasApproval, true);
    assert.strictEqual(result.providerId, 'codex');

    let sentKeystroke = '';
    let broadcastMsg = null;
    let wrote = false;
    let resolveBroadcast;
    const broadcastPromise = new Promise((resolve) => { resolveBroadcast = resolve; });
    const fakeSession = { ptyProcess: { write(d) { sentKeystroke += d; wrote = true; } } };
    const fakeBroadcast = (_sid, _sess, msg) => { broadcastMsg = msg; resolveBroadcast(msg); };

    const { handled } = await approvalAgent.handleApprovalCheck(
      sessionId, fakeSession, result.text, fakeBroadcast, result.providerId, null,
      verifiedTransitionOptions(result.text, () => wrote),
    );
    assert.strictEqual(handled, true);

    await broadcastPromise;
    assert.ok(broadcastMsg, 'should broadcast decision');
    assert.strictEqual(broadcastMsg.decision, 'approved');
    // Codex uses 'y' keystroke without Enter
    assert.ok(sentKeystroke.includes('y'), `expected "y" keystroke, got "${sentKeystroke}"`);
    assert.ok(!sentKeystroke.includes('\r'), 'Codex should NOT send Enter after keystroke');
    worker.terminate();
  });

  it('sends the Codex one-time approval shortcut, never the persistent allow-all', async () => {
    worker = createWorker();
    const sessionId = 'codex-e2e-allow-all';
    const data = buildCodexApprovalData('find . -maxdepth 2 -type f', {
      reason: 'Inspect repository files.',
      allowAll: true,
    });
    const result = await feedAndWait(worker, sessionId, data);
    assert.strictEqual(result.hasApproval, true);
    assert.strictEqual(result.providerId, 'codex');

    let sentKeystroke = '';
    let broadcastMsg = null;
    let wrote = false;
    let resolveBroadcast;
    const broadcastPromise = new Promise((resolve) => { resolveBroadcast = resolve; });
    const fakeSession = { ptyProcess: { write(d) { sentKeystroke += d; wrote = true; } } };
    const fakeBroadcast = (_sid, _sess, msg) => { broadcastMsg = msg; resolveBroadcast(msg); };

    // This command routes to AI (not a low-risk heuristic); inject a deterministic
    // approve so the test exercises keystroke selection, not the live provider.
    const callModel = async () => JSON.stringify({ decision: 'approve', riskLevel: 'low', reasoning: 'read-only find', ruleLabel: 'find files' });
    const { handled } = await approvalAgent.handleApprovalCheck(
      sessionId, fakeSession, result.text, fakeBroadcast, result.providerId, null, {
        callModel,
        ...verifiedTransitionOptions(result.text, () => wrote),
      }
    );
    assert.strictEqual(handled, true);

    await broadcastPromise;
    assert.ok(broadcastMsg, 'should broadcast decision');
    assert.strictEqual(broadcastMsg.decision, 'approved');
    // One-time policy: send the one-time "yes" (Codex default 'y'), NOT the
    // persistent 'a' ("allow all") shortcut.
    assert.ok(!sentKeystroke.includes('a'), `must not send persistent allow-all "a", got "${sentKeystroke}"`);
    assert.ok(sentKeystroke.includes('y'), `expected one-time "y" keystroke, got "${sentKeystroke}"`);
    assert.ok(!sentKeystroke.includes('\r'), 'Codex should NOT send Enter after keystroke');
    worker.terminate();
  });

  it('parses Codex prompt when question/command have scrolled off the viewport', () => {
    // Reproduces the auto-approver miss observed against a tall Codex prompt
    // (e.g. node heredoc) where only the option list + anchor remain on
    // screen because the question + reason + command have all scrolled out.
    const codex = require('../providers/codex');
    const text = [
      '› 1. Yes, proceed (y)',
      '2. No, and tell Codex what to do differently (esc)',
      'Press enter to confirm or esc to cancel',
    ].join('\n');
    assert.strictEqual(codex.detect(text), true);
    const ctx = codex.parse(text);
    assert.ok(ctx, 'parse must not return null when question is scrolled off');
    assert.strictEqual(ctx.providerId, 'codex');
    assert.strictEqual(ctx.toolName, 'Bash command');
    assert.strictEqual(ctx.approveShortcut, 'y');
    assert.strictEqual(ctx.hasAllowAll, false);
  });

  it('does NOT glue a wrapped Reason continuation onto the command', () => {
    // Regression: a long Reason line wraps across viewport rows; the continuation
    // row does not re-match REASON_RE, so without anchoring on the `$ ` marker it
    // was prepended to the command — "env CTM_PROCESS_ROLE= node …" parsed as
    // "arness can reach the local provider …", which broke Bash(node:*) matching
    // (the command then auto-approved via the verifier instead of the user's explicit rule).
    const codex = require('../providers/codex');
    const { matchPermission } = require('../lib/permission-match');
    const text = [
      'Would you like to run the following command?',
      'Reason: The A/B smoke must run with CTM_PROCESS_ROLE cleared so the h',
      'arness can reach the local provider through the normal standalone path.',
      '$ env CTM_PROCESS_ROLE= node -e "const x = require(\'./tools/eval/local-smoke\');',
      'runLocalSmoke({ suite: \'example-suite\' })"',
      '1. Yes, proceed (y)',
      '2. No, and tell Codex what to do differently (esc)',
      'Press enter to confirm or esc to cancel',
    ].join('\n');
    const ctx = codex.parse(text);
    assert.ok(ctx, 'parse returns a context');
    assert.ok(ctx.command.startsWith('env CTM_PROCESS_ROLE= node'),
      'command starts at the real exec, not the wrapped reason: ' + JSON.stringify(ctx.command.slice(0, 60)));
    assert.ok(!/^arness/.test(ctx.command), 'reason continuation must not lead the command');
    // …and because the head is now `node` (after env-unwrap), the user's rule matches.
    const m = matchPermission({ toolName: ctx.toolName, command: ctx.command }, [{ rule: 'Bash(node:*)', list_type: 'allow', always_ask: 0 }]);
    assert.deepStrictEqual(m, { action: 'allow', rule: 'Bash(node:*)', id: null });
  });

  it('escalates Codex rm -rf via heuristic', async () => {
    worker = createWorker();
    const sessionId = 'codex-e2e-2';
    const data = buildCodexApprovalData('rm -rf /home/user');
    const result = await feedAndWait(worker, sessionId, data);
    assert.strictEqual(result.hasApproval, true);
    assert.strictEqual(result.providerId, 'codex');

    let sentKeystroke = '';
    let broadcastMsg = null;
    let resolveBroadcast;
    const broadcastPromise = new Promise((resolve) => { resolveBroadcast = resolve; });
    const fakeSession = { ptyProcess: { write(d) { sentKeystroke += d; } } };
    const fakeBroadcast = (_sid, _sess, msg) => { broadcastMsg = msg; resolveBroadcast(msg); };

    const { handled } = await approvalAgent.handleApprovalCheck(
      sessionId, fakeSession, result.text, fakeBroadcast, result.providerId
    );
    assert.strictEqual(handled, true);

    await broadcastPromise;
    assert.ok(broadcastMsg);
    assert.strictEqual(broadcastMsg.decision, 'escalated');
    assert.strictEqual(sentKeystroke, '', 'should NOT send keystroke for escalated');
    worker.terminate();
  });
});

// ============================================================================================
// The `type: 'command'` approval-hook client — the hook CTM injects into every Claude
// session in place of the `type: 'http'` entry. The HTTP hook failed OPEN while CTM restarted
// (`connect ECONNREFUSED` printed "PreToolUse:Bash hook failed" and the command ran anyway), so this
// client must fail CLOSED for the safety calls (push guard, CTM/Memda supervisor mutation, blocklist)
// and OPEN for everything else. These tests drive the REAL client as a CHILD PROCESS against a local
// fake CTM on a leased ephemeral port (never 3456/3457), so tools/tier-placement-lint.js classifies them
// integration — hence this file (moved from tests/approval-hook-client.test.js).
//
// NO SLEEPS AND NO MEASURED DURATIONS (tools/test-timing-lint.js TM-1/TM-2/TM-5): the fake CTM counts
// its OWN connections, so "the client re-probed after a refused connection" and "the fresh down-marker
// capped the window" are proven by a WORK COUNTER, never by `setTimeout` or a stopwatch.
// ============================================================================================

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe('approval-hook-client: the command hook client against a fake CTM', () => {
  const CTM_DIR = path.resolve(__dirname, '..');
  // The client lives in the PROJECT's script directory — never a literal 'bin' join segment, which is
  // not portable across checkout layouts.
  const CLIENT = path.join(projectBinDir(CTM_DIR), 'approval-hook-client.js');
  const ALLOW_BODY = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } });

  /** A private marker directory per call — one test's "CTM is down" marker must never leak into another. */
  function markerDirFor() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ah-client-'));
    tempDirs.push(dir);
    return dir;
  }

  function clientArgs(port, extra = []) {
    return ['--port', String(port), '--path', '/api/approval/hook', '--token', 'tok-secret', '--timeout-ms', '5000', ...extra];
  }

  /** Run the real client as a child process. Resolves { code, stdout, stderr }. */
  function runClient(args, payload, env = {}) {
    return new Promise((resolve) => {
      const child = execFile(process.execPath, [CLIENT, ...args], {
        env: { ...process.env, ...env },
        maxBuffer: 4 << 20,
      }, (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolve({ code, stdout, stderr });
      });
      child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    });
  }

  function listenServer(server) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
  }

  function closeServer(server) {
    return new Promise((resolve) => { server.close(() => resolve()); });
  }

  /**
   * A fake CTM. `failures: N` DESTROYS the first N connections before any HTTP response — exactly what
   * the client reads as "CTM is not listening" — and answers every later one, so a retry is observable
   * as `state.connections >= 2`. `failures: Number.MAX_SAFE_INTEGER` is "CTM is down" for good.
   */
  async function startFakeCtm({ failures = 0, status = 200, body = ALLOW_BODY } = {}) {
    const state = { connections: 0, requests: 0, last: null };
    const server = http.createServer((req, res) => {
      state.requests += 1;
      let text = '';
      req.on('data', (chunk) => { text += chunk; });
      req.on('end', () => {
        state.last = { method: req.method, url: req.url, auth: req.headers.authorization, body: text };
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(body);
      });
    });
    server.on('connection', (socket) => {
      state.connections += 1;
      if (state.connections <= failures) socket.destroy();
    });
    await listenServer(server);
    return {
      port: server.address().port,
      state,
      async stop() { await closeServer(server); },
    };
  }

  function bashPayload(command, event = 'PreToolUse') {
    return { hook_event_name: event, tool_name: 'Bash', tool_input: { command }, cwd: '/tmp' };
  }

  // --- CTM up: the wire contract is unchanged -------------------------------------------------
  describe('CTM answers', () => {
    test('2xx: the body is passed through to stdout verbatim and exit is 0', async () => {
      const ctm = await startFakeCtm();
      const payload = bashPayload('git status');
      const res = await runClient(clientArgs(ctm.port), payload, { CTM_APPROVAL_HOOK_MARKER_DIR: markerDirFor() });
      await ctm.stop();
      assert.equal(res.code, 0);
      assert.equal(res.stdout, ALLOW_BODY, 'stdout is the response body, byte for byte');
      assert.equal(ctm.state.last.method, 'POST');
      assert.equal(ctm.state.last.url, '/api/approval/hook');
      assert.equal(ctm.state.last.auth, 'Bearer tok-secret', 'the bearer token rides the Authorization header');
      assert.deepEqual(JSON.parse(ctm.state.last.body), payload, 'the hook payload is posted unchanged');
      assert.equal(res.stderr, '', 'nothing on stderr when CTM answers');
    });

    test('a success clears a stale down-marker', async () => {
      const dir = markerDirFor();
      const ctm = await startFakeCtm();
      const prev = process.env.CTM_APPROVAL_HOOK_MARKER_DIR;
      process.env.CTM_APPROVAL_HOOK_MARKER_DIR = dir;
      try {
        client.writeDownMarker(ctm.port, Date.now() - 5 * 60 * 1000);
        assert.equal(fs.existsSync(client.markerPathFor(ctm.port)), true, 'marker written');
        const res = await runClient(clientArgs(ctm.port), bashPayload('git status'), { CTM_APPROVAL_HOOK_MARKER_DIR: dir });
        assert.equal(res.code, 0);
        assert.equal(fs.existsSync(client.markerPathFor(ctm.port)), false, 'the success cleared the marker');
      } finally {
        if (prev === undefined) delete process.env.CTM_APPROVAL_HOOK_MARKER_DIR;
        else process.env.CTM_APPROVAL_HOOK_MARKER_DIR = prev;
        await ctm.stop();
      }
    });

    test('non-2xx (403): one stderr line, stdout empty, exit 1', async () => {
      const ctm = await startFakeCtm({ status: 403, body: 'token mismatch' });
      const res = await runClient(clientArgs(ctm.port), bashPayload('git status'), { CTM_APPROVAL_HOOK_MARKER_DIR: markerDirFor() });
      await ctm.stop();
      assert.equal(res.code, 1);
      assert.equal(res.stdout, '');
      assert.match(res.stderr, /HTTP 403/);
      assert.equal(res.stderr.trim().split('\n').length, 1, 'exactly one stderr line');
      assert.ok(!res.stderr.includes('tok-secret'), 'the bearer token never reaches stdout or stderr');
    });

    test('a REFUSED first connection is retried, and the answer still passes through', async () => {
      // The restart-window case: the first probe lands in the gap and is refused; the retry finds CTM up.
      const ctm = await startFakeCtm({ failures: 1 });
      const res = await runClient(clientArgs(ctm.port), bashPayload('git status'), {
        CTM_APPROVAL_HOOK_RESTART_WAIT_MS: '8000',
        CTM_APPROVAL_HOOK_MARKER_DIR: markerDirFor(),
      });
      await ctm.stop();
      assert.equal(res.code, 0, `expected a late answer, stderr=${res.stderr}`);
      assert.equal(res.stdout, ALLOW_BODY);
      assert.ok(ctm.state.connections >= 2, `the client re-probed (saw ${ctm.state.connections} connections)`);
      assert.equal(ctm.state.requests, 1, 'the refused connection carried no request; the answer is the only one');
    });
  });

  // --- CTM down: the safety/routine split -----------------------------------------------------
  describe('CTM unreachable', () => {
    test('a safety Bash call is DENIED with a clear reason (exit 0, PreToolUse deny on stdout)', async () => {
      const port = await pickPortNumber(); // leased, and nothing ever binds it: ECONNREFUSED
      const safety = [
        'git push origin main',
        'git -C /repo push --force origin main',
        'launchctl kickstart -k gui/501/com.memda.server',
        'systemctl --user restart ctm.service',
        'pkill -f server.js',
        'killall memda',
      ];
      for (const [index, command] of safety.entries()) {
        const res = await runClient(clientArgs(port), bashPayload(command), {
          CTM_APPROVAL_HOOK_RESTART_WAIT_MS: '300',
          CTM_APPROVAL_HOOK_MARKER_DIR: markerDirFor(`deny-${index}`),
        });
        assert.equal(res.code, 0, `${command}: exit 0 so Claude reads the deny`);
        const out = JSON.parse(res.stdout);
        assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse', command);
        assert.equal(out.hookSpecificOutput.permissionDecision, 'deny', command);
        assert.match(out.hookSpecificOutput.permissionDecisionReason, new RegExp(`CTM on port ${port} is not answering`));
        assert.match(out.hookSpecificOutput.permissionDecisionReason, /Retry in a few seconds; check `curl -s http:\/\/127\.0\.0\.1:\d+\/api\/health`\./);
      }
    });

    test('routine calls keep working: empty stdout, exit 0, one stderr line', async () => {
      const port = await pickPortNumber();
      const routine = [
        bashPayload('git status'),
        bashPayload('journalctl --user -u ctm.service -n 50'),
        bashPayload('systemctl --user status ctm.service'),
        bashPayload(`bash ${path.join(projectBinDir(CTM_DIR), 'restart-ctm.sh')}`),
        bashPayload('curl -sS -X POST http://localhost:3456/api/restart/ctm?force=true'),
        { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/etc/hosts' } },
        { hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_input: {} },
        { hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion', tool_input: {} },
      ];
      for (const [index, payload] of routine.entries()) {
        const res = await runClient(clientArgs(port), payload, {
          CTM_APPROVAL_HOOK_RESTART_WAIT_MS: '300',
          CTM_APPROVAL_HOOK_MARKER_DIR: markerDirFor(`routine-${index}`),
        });
        assert.equal(res.code, 0, JSON.stringify(payload));
        assert.equal(res.stdout, '', `routine call must print nothing: ${JSON.stringify(payload)}`);
        assert.match(res.stderr, /CTM on port .* is unreachable/);
      }
    });

    test('a fresh down-marker replaces a long window with the short probe', async () => {
      const ctm = await startFakeCtm({ failures: Number.MAX_SAFE_INTEGER }); // down for good
      const dir = markerDirFor();
      process.env.CTM_APPROVAL_HOOK_MARKER_DIR = dir;
      try {
        client.writeDownMarker(ctm.port, Date.now());
        // The env window is 60 s. Only the fresh-marker short probe can bring this call back after a
        // handful of probes — honouring the 60 s window would be dozens of them (and this file's own
        // hang guard would catch that regression first, which is the point of the counter below).
        const res = await runClient(
          ['--port', String(ctm.port), '--path', '/api/approval/hook', '--token', 'tok-secret', '--timeout-ms', '300'],
          bashPayload('git push origin main'),
          { CTM_APPROVAL_HOOK_RESTART_WAIT_MS: '60000', CTM_APPROVAL_HOOK_MARKER_DIR: dir },
        );
        assert.equal(res.code, 0);
        assert.equal(JSON.parse(res.stdout).hookSpecificOutput.permissionDecision, 'deny');
        assert.ok(ctm.state.connections >= 2, `the client did re-probe (saw ${ctm.state.connections})`);
        assert.ok(ctm.state.connections <= 12, `the fresh marker must cap the window at the 2 s probe, saw ${ctm.state.connections} probes`);
      } finally {
        delete process.env.CTM_APPROVAL_HOOK_MARKER_DIR;
        await ctm.stop();
      }
    });

    test('the first failure writes a down-marker (so the next call probes briefly)', async () => {
      const port = await pickPortNumber();
      const dir = markerDirFor();
      const res = await runClient(clientArgs(port), bashPayload('pkill -f memda'), {
        CTM_APPROVAL_HOOK_RESTART_WAIT_MS: '200',
        CTM_APPROVAL_HOOK_MARKER_DIR: dir,
      });
      assert.equal(res.code, 0);
      const files = fs.readdirSync(dir);
      assert.equal(files.length, 1, `expected one marker file, saw ${JSON.stringify(files)}`);
      assert.equal(files[0], `down-${port}.json`);
    });
  });

  // --- pure units (the classification the fail-closed half depends on) --------------------------
  describe('classification', () => {
    test('3+ unlisted shapes: read-only look-alikes are NOT safety calls', () => {
      for (const command of [
        'git log --grep push --oneline',
        'git fetch origin push',
        'launchctl print gui/501/com.memda.server',
        'launchctl list | grep com.ctm',
        'systemctl --user status ctm.service',
        'journalctl --user -u ctm.service',
        'kill -0 12345',
        'echo "pkill -f server.js"',
        'grep -rn "git push" docs/',
      ]) {
        assert.equal(client.classifySafety(bashPayload(command)), null, command);
      }
    });

    test('3+ unlisted shapes: the safety set is matched conservatively', () => {
      for (const command of [
        'cd /repo && git push',
        'GIT_SSH_COMMAND=ssh git push origin main',
        'launchctl bootout gui/501/com.ctm.dev',
        'launchctl stop com.memda.server',
        'systemctl --user stop ctm.service',
        'systemctl disable ctm.service',
        'pkill -f "node server.js"',
        'killall ctm',
      ]) {
        assert.ok(client.classifySafety(bashPayload(command)), `expected a deny for: ${command}`);
      }
    });

    test('only PreToolUse + Bash is classified', () => {
      assert.equal(client.classifySafety(bashPayload('git push origin main', 'PostToolUse')), null);
      assert.equal(client.classifySafety({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: '/tmp/x' } }), null);
      assert.equal(client.classifySafety(null), null);
      assert.equal(client.classifySafety(bashPayload('   ')), null);
    });

    test('the conservative fallback tokenizer agrees on the plain forms', () => {
      assert.equal(client.fallbackIsGitPush('git push origin main'), true);
      assert.equal(client.fallbackIsGitPush('cd x && git -C y push'), true);
      assert.equal(client.fallbackIsGitPush('git status'), false);
      assert.equal(client.fallbackIsGitPush('echo git push'), false);
    });

    test('the deny text names the port and stays actionable', () => {
      const out = JSON.parse(client.denyOutputFor('a git push needs an owner grant (the push guard)', 4321));
      assert.match(out.hookSpecificOutput.permissionDecisionReason, /CTM on port 4321 is not answering/);
      assert.match(out.hookSpecificOutput.permissionDecisionReason, /a git push needs an owner grant/);
    });

    test('an unexpected client error denies a safety call and fails open otherwise (failure path)', () => {
      const boom = new Error('boom');
      const safety = client.errorOutcomeFor(bashPayload('git push origin main'), 3456, boom);
      assert.equal(safety.code, 0, 'exit 0 so Claude reads the deny rather than a failed hook');
      assert.equal(JSON.parse(safety.stdout).hookSpecificOutput.permissionDecision, 'deny');
      assert.match(safety.stderr, /boom/);
      assert.ok(!`${safety.stdout}${safety.stderr}`.includes('tok-secret'), 'the token never reaches the output');

      const routine = client.errorOutcomeFor(bashPayload('git status'), 3456, boom);
      assert.equal(routine.code, 0);
      assert.equal(routine.stdout, '', 'a routine call prints nothing and falls through to Claude');
      assert.match(routine.stderr, /not a safety call/);

      // No usable port: there is no deny JSON that could name it, so the call fails open instead.
      assert.equal(client.errorOutcomeFor(bashPayload('pkill -f memda'), NaN, boom).stdout, '');
    });
  });

  describe('argv / markers / wire units', () => {
    test('parseClientArgs reads both spellings and ignores unknown flags', () => {
      assert.deepEqual(
        client.parseClientArgs(['--port', '4000', '--path=/x', '--token', 't', '--nope', 'v']),
        { port: 4000, path: '/x', token: 't', timeoutMs: client.RESPONSE_TIMEOUT_MS },
      );
      assert.equal(client.parseClientArgs(['--port=4100']).port, 4100);
      assert.equal(client.parseClientArgs([]).path, '/api/approval/hook');
    });

    test('marker freshness tracks the 60 s window and the marker can be cleared', () => {
      const dir = markerDirFor();
      const prev = process.env.CTM_APPROVAL_HOOK_MARKER_DIR;
      process.env.CTM_APPROVAL_HOOK_MARKER_DIR = dir;
      try {
        const port = 4999;
        assert.equal(client.downMarkerFresh(port), false, 'no marker yet');
        client.writeDownMarker(port, Date.now());
        assert.equal(client.downMarkerFresh(port), true);
        fs.utimesSync(client.markerPathFor(port), new Date(Date.now() - 120000), new Date(Date.now() - 120000));
        assert.equal(client.downMarkerFresh(port), false, 'stale marker is not fresh');
        client.clearDownMarker(port);
        assert.equal(fs.existsSync(client.markerPathFor(port)), false);
        assert.equal(client.clearDownMarker(port), undefined, 'clearing nothing never throws');
      } finally {
        if (prev === undefined) delete process.env.CTM_APPROVAL_HOOK_MARKER_DIR;
        else process.env.CTM_APPROVAL_HOOK_MARKER_DIR = prev;
      }
    });

    test('postOnce: a response resolves as a response, a dead port resolves as unreachable (failure path)', async () => {
      const ctm = await startFakeCtm({ body: 'ok' });
      const ok = await client.postOnce({ port: ctm.port, path: '/api/approval/hook', token: '', body: '{}', timeoutMs: client.RESPONSE_TIMEOUT_MS });
      assert.equal(ok.kind, 'response');
      assert.equal(ok.statusCode, 200);
      assert.equal(ok.body, 'ok');
      await ctm.stop();
      const dead = await client.postOnce({ port: await pickPortNumber(), path: '/api/approval/hook', token: '', body: '{}', timeoutMs: client.RESPONSE_TIMEOUT_MS });
      assert.equal(dead.kind, 'unreachable');
      assert.ok(dead.error);
    });

    test('readStdin collects the payload and tolerates a stream error (failure path)', async () => {
      assert.equal(await client.readStdin(Readable.from(['{"a":', '1}'])), '{"a":1}');
      // A stream that errors before 'end' resolves with what arrived rather than rejecting.
      const fake = new (require('node:events').EventEmitter)();
      fake.resume = () => {};
      const pending = client.readStdin(fake);
      fake.emit('data', '{"partial":true}');
      fake.emit('error', new Error('boom'));
      assert.equal(await pending, '{"partial":true}');
    });

    test('no --port: nothing to ask, exit 0, one stderr line (failure path)', async () => {
      const res = await runClient([], bashPayload('git push origin main'));
      assert.equal(res.code, 0);
      assert.equal(res.stdout, '');
      assert.match(res.stderr, /no CTM port given/);
    });
  });
});
