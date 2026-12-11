'use strict';

// Client-side reaction to turn_terminal delivery. Loads the real public/js/memda-session.js
// in a vm sandbox (same harness shape as tests/memda-session-liveness.test.js) and drives
// the two entry points a live server would call: a memda-transcript-append whose partType is
// turn_terminal (the durable-append echo), and the memda-turn-terminal broadcastToAll message
// that reaches even a client with no subscription to the session.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadMemdaSession() {
  const turnReducerCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-turn-event-reducer.js'), 'utf8');
  const registryCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-request-registry.js'), 'utf8');
  const controllerCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-operation-controller.js'), 'utf8');
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const state = { sessions: new Map(), activeTab: null };
  const sent = [];
  const timers = new Map();
  let nextTimerId = 1;
  const document = {
    visibilityState: 'visible',
    addEventListener() {},
    getElementById() { return null; },
  };
  const sandbox = {
    window: {
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      addEventListener() {},
      confirm: () => true,
    },
    document,
    navigator: { clipboard: {}, platform: 'MacIntel' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout(callback, delay) {
      const id = nextTimerId++;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    send(message) { sent.push(message); },
    state,
    escHtml: (value) => value,
    DOMPurify: { sanitize: (value) => value },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.runInNewContext(turnReducerCode, sandbox);
  vm.runInNewContext(registryCode, sandbox);
  vm.runInNewContext(controllerCode, sandbox);
  vm.runInNewContext(code, sandbox);
  return { WS: sandbox.window.MemdaSession, state, sent };
}

function seedSession(state, id) {
  state.sessions.set(id, { id, meta: { type: 'memda' } });
}

function historyRequests(sent) {
  return sent.filter((message) => message.type === 'memda-history-request');
}

test('a turn_terminal transcript-append forces a history refetch for a visible session', () => {
  const { WS, state, sent } = loadMemdaSession();
  const id = 'memda-terminal-visible';
  seedSession(state, id);
  state.activeTab = id; // visible/active session

  WS.handleTranscriptAppend({ id, recordType: 'memda_part', partType: 'turn_terminal' });

  const requests = historyRequests(sent);
  assert.equal(requests.length, 1, 'a visible session must refetch on a bare turn_terminal part');
  assert.equal(requests[0].reason, 'memda-turn-terminal-append');
  // requestHistory itself clears needsAttach once it sends the request — the
  // refetch it just issued IS the consumption of that flag, not a residual gap.
  // markHistoryLoading then re-flips _memdaHistoryRequested to true for the
  // in-flight request, which is the correct/expected post-send state.
  assert.equal(state.sessions.get(id).needsAttach, false);
  assert.equal(state.sessions.get(id)._memdaHistoryRequested, true);
});

test('a turn_terminal transcript-append on an inactive session marks needsAttach but does not refetch yet', () => {
  const { WS, state, sent } = loadMemdaSession();
  const id = 'memda-terminal-hidden';
  seedSession(state, id);
  state.activeTab = 'some-other-session';

  WS.handleTranscriptAppend({ id, recordType: 'memda_part', partType: 'turn_terminal' });

  assert.equal(historyRequests(sent).length, 0, 'an inactive session must not force a live refetch');
  assert.equal(state.sessions.get(id).needsAttach, true, 'next activation must force its own refetch');
  assert.equal(state.sessions.get(id)._memdaHistoryRequested, false);
});

test('a user-row transcript-append still behaves as before (no turn_terminal short-circuit)', () => {
  const { WS, state, sent } = loadMemdaSession();
  const id = 'memda-user-row';
  seedSession(state, id);
  state.activeTab = id;

  WS.handleTranscriptAppend({ id, recordType: 'user' });

  // The pre-existing path drives scheduleTranscriptAttach, not a direct history
  // request — assert the turn_terminal-only forced-refetch path was NOT taken.
  assert.equal(historyRequests(sent).filter((r) => r.reason === 'memda-turn-terminal-append').length, 0);
  assert.equal(state.sessions.get(id).needsAttach, true);
});

test('the memda-turn-terminal broadcast forces a refetch for a visible session', () => {
  const { WS, state, sent } = loadMemdaSession();
  const id = 'memda-broadcast-visible';
  seedSession(state, id);
  state.activeTab = id;

  WS.handleMemdaTurnTerminal({ id, part: { status: 'failed' } });

  const requests = historyRequests(sent);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].reason, 'memda-turn-terminal-broadcast');
  // An automatic
  // refetch never asks for the degraded lane — noCache is not sent at all.
  assert.equal(Object.prototype.hasOwnProperty.call(requests[0], 'noCache'), false);
});

test('every terminal broadcast clears the optimistic generating state immediately', () => {
  const { WS, state } = loadMemdaSession();
  const id = 'memda-terminal-falling-edge';
  seedSession(state, id);
  state.activeTab = id;
  const ws = WS.getState(id);
  ws.isGenerating = true;
  ws._openTurnPromptUuid = 'prompt-open';

  WS.handleMemdaTurnTerminal({
    id,
    part: {
      status: 'completed',
      hasAnswer: false,
      turnId: 'prompt-open',
    },
  });

  assert.equal(ws.isGenerating, false);
});

test('canonical turn_event clears generating before any message DOM is mounted', () => {
  const { WS, state } = loadMemdaSession();
  const id = 'memda-canonical-terminal';
  seedSession(state, id);
  const ws = WS.getState(id);
  ws.isGenerating = true;

  WS.handleProgress({
    id,
    event: {
      type: 'turn_event',
      event: { sessionId: id, turnId: 'turn-1', seq: 3, eventId: 'event-3', type: 'turn.completed' },
      snapshot: {
        sessionId: id,
        turnId: 'turn-1',
        lastSeq: 3,
        state: 'completed',
        messages: { 'answer-1': { role: 'assistant', author: 'model', text: 'Done.' } },
        terminal: { status: 'completed', answerMessageId: 'answer-1', outcome: 'verified' },
      },
    },
  });

  assert.equal(ws.isGenerating, false);
  assert.equal(ws._turnLedgerProjection.terminal.status, 'completed');
  assert.equal(ws._turnLedgerProjection.answer.text, 'Done.');
});

test('canonical blocked and canceled frames preserve distinct replay state', () => {
  const { WS, state } = loadMemdaSession();
  const id = 'memda-canonical-distinct-terminals';
  seedSession(state, id);
  const frame = (seq, type, status) => ({
    id,
    event: {
      type: 'turn_event',
      event: { sessionId: id, turnId: `turn-${seq}`, seq, eventId: `event-${seq}`, type },
      snapshot: { sessionId: id, turnId: `turn-${seq}`, lastSeq: seq, state: status, messages: {}, terminal: { status } },
    },
  });
  WS.handleProgress(frame(1, 'turn.blocked', 'blocked'));
  assert.equal(WS.getState(id)._turnLedgerProjection.state, 'blocked');
  WS.getState(id)._turnLedgerProjection = null;
  WS.handleProgress(frame(2, 'turn.canceled', 'canceled'));
  assert.equal(WS.getState(id)._turnLedgerProjection.state, 'canceled');
});

test('stale canonical frames trigger bounded history resync instead of escaping the socket handler', () => {
  const { WS, state, sent } = loadMemdaSession();
  const id = 'memda-canonical-stale';
  seedSession(state, id);
  state.activeTab = id;
  const frame = (seq) => ({
    id,
    event: {
      type: 'turn_event',
      event: { sessionId: id, turnId: 'turn-1', seq, eventId: `event-${seq}`, type: 'model.attempt.finished' },
      snapshot: { sessionId: id, turnId: 'turn-1', lastSeq: seq, state: 'running', messages: {}, terminal: null },
    },
  });
  WS.handleProgress(frame(3));

  assert.doesNotThrow(() => WS.handleProgress(frame(2)));
  assert.equal(WS.getState(id)._turnLedgerProjection, null);
  assert.equal(historyRequests(sent).at(-1).reason, 'turn-ledger-resync');
});

test('the memda-turn-terminal broadcast on a backgrounded session only marks the guard, no refetch', () => {
  const { WS, state, sent } = loadMemdaSession();
  const id = 'memda-broadcast-hidden';
  seedSession(state, id);
  state.activeTab = 'some-other-session';

  WS.handleMemdaTurnTerminal({ id, part: { status: 'completed' } });

  assert.equal(historyRequests(sent).length, 0);
  const session = state.sessions.get(id);
  assert.equal(session.needsAttach, true);
  assert.equal(session._memdaHistoryRequested, false);
});

test('the memda-turn-terminal broadcast is a no-op for a non-memda or unknown session', () => {
  const { WS, state, sent } = loadMemdaSession();
  const terminalId = 'terminal-session';
  state.sessions.set(terminalId, { id: terminalId, meta: { type: 'terminal' } });

  WS.handleMemdaTurnTerminal({ id: terminalId, part: { status: 'failed' } });
  WS.handleMemdaTurnTerminal({ id: 'does-not-exist', part: { status: 'failed' } });

  assert.equal(historyRequests(sent).length, 0);
});
