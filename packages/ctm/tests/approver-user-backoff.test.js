'use strict';

// Fix 2 (user-input priority): when the human is actively driving a session at a prompt,
// the auto-approver must NOT inject keystrokes — its y/Enter/backspace would interleave with
// the user's arrow navigation. handleInput marks the session active via markUserActive();
// sendApprovalKeystroke yields within CTM_APPROVER_USER_BACKOFF_MS. Steady-state auto-approval
// (no recent manual input) is unaffected.

const test = require('node:test');
const assert = require('node:assert');

const approvalAgent = require('../approval-agent');

// approval-agent.js
// no longer writes session.ptyProcess.write directly -- it routes through an injected
// lifecycle PTY writer (server.js wires the real _writeLifecyclePty in production).
// Wire the SAME passthrough shape here so these tests' fake ptyProcess.write mocks still
// observe the byte, exactly like the old direct write did.
approvalAgent.setLifecyclePtyWriter((session, data) => { if (session && session.ptyProcess && typeof session.ptyProcess.write === 'function') session.ptyProcess.write(data); });
const { issueApprovalWriteLease } = require('../lib/approval-admission');
const { getProvider } = require('../providers');

const VIEWPORT = [
  'Would you like to run the following command?',
  '$ git status',
  '› 1. Yes, proceed (y)',
  '  2. No, and tell Codex what to do differently (esc)',
  'Press enter to confirm or esc to cancel',
].join('\n');

function makeSession(id) {
  const writes = [];
  return {
    id,
    _outputBytesCounter: 0,
    ptyProcess: { write: (d) => writes.push(d) },
    _writes: writes,
  };
}

const CTX = { _decidedBy: 'test', _ruleLabel: 'Bash(git:*)' };
function approvalOptions(agent, sessionId) {
  const interaction = getProvider('codex').classifyInteraction(VIEWPORT);
  const humanInputGeneration = agent.humanInputGeneration(sessionId);
  return {
    interaction,
    lease: issueApprovalWriteLease({
      sessionId, interaction, optionIndex: 0, humanInputGeneration, nowMs: Date.now(),
    }),
    sessionId,
    optionIndex: 0,
    humanInputGeneration,
    source: 'human_pending',
  };
}

test('approver injects when the user is NOT driving the session', async () => {
  const s = makeSession('sess-quiet');
  await approvalAgent.sendApprovalKeystroke(s, CTX, null, approvalOptions(approvalAgent, s.id));
  assert.ok(s._writes.includes('y'), 'provider-owned input should be written when no recent user input');
});

test('approver YIELDS (no write) while the user is actively driving', async () => {
  const s = makeSession('sess-driving');
  approvalAgent.markUserActive(s.id);
  assert.strictEqual(approvalAgent._userIsDriving(s.id), true, 'session should read as user-driven right after markUserActive');
  await approvalAgent.sendApprovalKeystroke(s, CTX, null, approvalOptions(approvalAgent, s.id));
  assert.strictEqual(s._writes.length, 0, 'approver must not write any keystroke while user is driving');
});

test('backoff expires — approver resumes after the window', async (t) => {
  const prev = process.env.CTM_APPROVER_USER_BACKOFF_MS;
  // Reload the module with a tiny backoff; the window is crossed on the faked clock below
  // (with a faked clock), never by sleeping on the host.
  delete require.cache[require.resolve('../approval-agent')];
  process.env.CTM_APPROVER_USER_BACKOFF_MS = '40';
  const agent = require('../approval-agent');
  agent.setLifecyclePtyWriter((session, data) => { if (session && session.ptyProcess && typeof session.ptyProcess.write === 'function') session.ptyProcess.write(data); });
  try {
    // _userIsDriving compares Date.now() to the mark (approval-agent.js:459); faking Date
    // makes the crossing exact and load-independent instead of a real 70 ms sleep. The
    // faked clock starts at the real now (a plain 0 would make the mark read as absent,
    // _userIsDriving's `!!at` guard).
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const s = makeSession('sess-expire');
    agent.markUserActive(s.id);
    assert.strictEqual(agent._userIsDriving(s.id), true, 'driving immediately after markUserActive');
    t.mock.timers.tick(70);
    assert.strictEqual(agent._userIsDriving(s.id), false, 'no longer driving after the backoff window');
    await agent.sendApprovalKeystroke(s, CTX, null, approvalOptions(agent, s.id));
    assert.ok(s._writes.includes('y'), 'approver resumes injection once the window elapses');
  } finally {
    // Restore env + canonical module instance for other tests in the same process.
    if (prev === undefined) delete process.env.CTM_APPROVER_USER_BACKOFF_MS;
    else process.env.CTM_APPROVER_USER_BACKOFF_MS = prev;
    delete require.cache[require.resolve('../approval-agent')];
  }
});

test('backoff disabled (CTM_APPROVER_USER_BACKOFF_MS=0) never yields', async () => {
  const prev = process.env.CTM_APPROVER_USER_BACKOFF_MS;
  delete require.cache[require.resolve('../approval-agent')];
  process.env.CTM_APPROVER_USER_BACKOFF_MS = '0';
  const agent = require('../approval-agent');
  agent.setLifecyclePtyWriter((session, data) => { if (session && session.ptyProcess && typeof session.ptyProcess.write === 'function') session.ptyProcess.write(data); });
  try {
    const s = makeSession('sess-disabled');
    agent.markUserActive(s.id);
    assert.strictEqual(agent._userIsDriving(s.id), false, 'driving is always false when backoff is disabled');
    await agent.sendApprovalKeystroke(s, CTX, null, approvalOptions(agent, s.id));
    assert.ok(s._writes.includes('y'), 'approver injects normally when backoff is disabled');
  } finally {
    if (prev === undefined) delete process.env.CTM_APPROVER_USER_BACKOFF_MS;
    else process.env.CTM_APPROVER_USER_BACKOFF_MS = prev;
    delete require.cache[require.resolve('../approval-agent')];
  }
});
