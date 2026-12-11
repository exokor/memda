'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ResumeState = require('../public/js/resume-state');
const { extractFunctionSource } = require('./helpers/source-slice');
const { decideTerminalInput } = require('../public/js/terminal-input-policy');

const html = readDashboardClientSource(path.join(__dirname, '..'));


function load({ stateValue, flag = null } = {}) {
  const sent = [];
  const storage = new Map();
  if (flag !== null) storage.set('CTM_RESUME_TERMINAL_FIRST', flag);
  const session = {
    id: 's1', _terminalProcessGeneration: 3,
    // A state-sync receipt is server-originated route confirmation, fenced to this socket.
    _stateSyncSequenceSocketGeneration: 2, _stateSyncLastReceivedSeq: 1,
  };
  const context = {
    window: { ResumeState, CtmTerminalInputPolicy: { decideTerminalInput } },
    localStorage: { getItem: (key) => storage.has(key) ? storage.get(key) : null },
    state: {
      sessions: new Map([['s1', session]]),
      _clientId: 'client-1',
      _socketGeneration: 2,
      ws: { readyState: 1, _ctmHelloReceived: true },
    },
    _resumeStateForSession: () => stateValue,
    _newTypingInteractionId: () => 'typing-test',
    _clientAgentTypeForSession: () => 'codex',
    send: (message) => { sent.push(message); return true; },
  };
  vm.runInNewContext(
    [
      extractFunctionSource(html, '_resumeTerminalFirstEnabled', { kind: 'function' }).text,
      extractFunctionSource(html, '_recoveredPromptRescueForSession', { kind: 'function' }).text,
      extractFunctionSource(html, '_terminalInputOwnershipForSession', { kind: 'function' }).text,
      extractFunctionSource(html, '_admitTerminalProviderInput', { kind: 'function' }).text,
      extractFunctionSource(html, '_sendTerminalInputThroughResumeGate', { kind: 'function' }).text,
    ].join('\n') + '\nthis.sendThroughGate = _sendTerminalInputThroughResumeGate;\nthis.admit = _admitTerminalProviderInput;',
    context,
  );
  return { context, sent, session };
}

test('Enter and arrows in awaiting_user go to the PTY, never the prompt channel (screen heuristic has no veto over the keyboard)', () => {
  const { context, sent } = load({
    stateValue: { state: 'awaiting_user', promptInputEnabled: true, prompt: { fingerprint: 'x' } },
  });
  for (const key of ['\r', '\x1b[B']) {
    const admission = context.admit('s1', key);
    assert.equal(admission.channel, 'terminal');
    assert.equal(admission.accepted, true);
  }
  assert.equal(context.sendThroughGate('s1', '\r'), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'input');
  assert.equal(sent[0].inputChannel, 'terminal');
  assert.equal(sent[0].data, '\r');
});

test('keyboard admission and send carry no prompt-navigation path', () => {
  const admit = extractFunctionSource(html, '_admitTerminalProviderInput', { kind: 'function' }).text;
  const gate = extractFunctionSource(html, '_sendTerminalInputThroughResumeGate', { kind: 'function' }).text;
  assert.ok(!admit.includes('prompt-navigation'));
  assert.ok(!gate.includes('_sendResumePromptNavigation'));
});

test('terminal-first sends printable prompt input through the normal PTY path', () => {
  const { context, sent } = load({
    // No `terminalInputEnabled`/`terminalInput` -- both retired lease fields. The
    // `processGeneration: 3` this test asserts on `sent[0]` already comes from the session's
    // own `_terminalProcessGeneration: 3` (set in `load()` above, the live stamp), not from
    // this now-deleted `terminalInput.processGeneration` fallback.
    stateValue: {
      state: 'awaiting_user',
      generation: 7,
      promptInputEnabled: true,
      prompt: { promptKey: 'prompt-7', fingerprint: 'fingerprint-7' },
    },
  });
  assert.equal(context.sendThroughGate('s1', 'notes'), true);
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0])), {
    type: 'input',
    id: 's1',
    data: 'notes',
    inputChannel: 'terminal',
    scanMemoHits: 0,
    scanMemoMisses: 0,
    resumeGeneration: 7,
    processGeneration: 3,
    interactionId: 'typing-test',
    interactionStartedAt: sent[0].interactionStartedAt,
    agentType: 'codex',
  });
  assert.ok(Number.isFinite(sent[0].interactionStartedAt));
});

test('terminal-first flag does not restore a retired local loading queue over a confirmed route', () => {
  const { context, sent } = load({
    flag: '0',
    // No `terminalInputEnabled` --
    // the retired lease field is gone from resume-state.js's output.
    stateValue: { state: 'awaiting_user', promptInputEnabled: true },
  });
  assert.equal(context.sendThroughGate('s1', 'notes'), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'input');
});
