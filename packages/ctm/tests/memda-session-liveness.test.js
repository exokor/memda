'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadMemdaSession(options = {}) {
  const registryCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-request-registry.js'), 'utf8');
  const controllerCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-operation-controller.js'), 'utf8');
  const runtimeHelpersCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-session-runtime-helpers.js'), 'utf8');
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
      CTM_MEMDA_HISTORY_HTTP_FALLBACK: options.httpFallback !== false,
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
  vm.runInNewContext(registryCode, sandbox);
  vm.runInNewContext(controllerCode, sandbox);
  vm.runInNewContext(runtimeHelpersCode, sandbox);
  vm.runInNewContext(code, sandbox);
  return {
    WS: sandbox.window.MemdaSession,
    state,
    sent,
    timers,
    fireTimer(id) {
      const timer = timers.get(id);
      if (!timer) return false;
      timers.delete(id);
      timer.callback();
      return true;
    },
  };
}

function seedSession(state, id) {
  state.sessions.set(id, { id, meta: { type: 'memda' } });
}

test('stream liveness becomes stale after 20 seconds and schedules bounded jitter', () => {
  const { WS } = loadMemdaSession();
  const fresh = WS.streamLivenessDecision({
    generating: true,
    lastAppliedEventAt: 10_000,
    now: 29_999,
    nextPollAt: 0,
  });
  assert.equal(fresh.stale, false);
  assert.equal(fresh.shouldPoll, false);

  const stale = WS.streamLivenessDecision({
    generating: true,
    lastAppliedEventAt: 10_000,
    now: 30_001,
    nextPollAt: 0,
    random: 0.5,
  });
  assert.equal(stale.stale, true);
  assert.equal(stale.shouldPoll, true);
  assert.equal(stale.nextPollAt, 60_001);

  const waiting = WS.streamLivenessDecision({
    generating: true,
    lastAppliedEventAt: 10_000,
    now: 40_000,
    nextPollAt: 60_001,
  });
  assert.equal(waiting.stale, true);
  assert.equal(waiting.shouldPoll, false);
});

test('stream liveness is suspended while the server reports a permission park', () => {
  const { WS } = loadMemdaSession();
  const parked = WS.streamLivenessDecision({
    generating: true,
    parked: true,
    executionPhase: 'awaiting_permission',
    lastAppliedEventAt: 10_000,
    now: 10 * 60 * 1000,
    nextPollAt: 0,
  });
  assert.equal(parked.stale, false);
  assert.equal(parked.shouldPoll, false);
  assert.equal(parked.nextPollAt, 0);
});

test('history request timeout clears the latch and exposes retryable error state', () => {
  const { WS, state, sent, timers, fireTimer } = loadMemdaSession({ httpFallback: false });
  const id = 'memda-session-timeout';
  seedSession(state, id);

  assert.equal(WS.requestHistory(id, 'test-timeout', { force: true }), true);
  const ws = WS.getState(id);
  assert.equal(ws.historyStatus, 'loading');
  assert.equal(sent.at(-1).type, 'memda-history-request');

  const deadline = Array.from(timers.entries())
    .find(([, timer]) => timer.delay === 15_000);
  assert.ok(deadline, 'history request owns a 15 second deadline');
  assert.equal(fireTimer(deadline[0]), true);
  assert.equal(ws.historyStatus, 'error');
  assert.equal(ws.historyError, 'History request timed out');
  assert.equal(state.sessions.get(id)._memdaHistoryLoading, false);
});

test('conversation updates can force a reconcile during a live turn at most every 5 seconds', () => {
  const { WS, state, sent } = loadMemdaSession();
  const id = 'memda-live-reconcile';
  seedSession(state, id);
  const ws = WS.getState(id);
  ws.isGenerating = true;
  ws.historyStatus = 'loaded';
  ws._durableHistoryWatermark = 3;

  WS.handleConversationUpdated({
    ctmSessionId: id,
    rowCount: 4,
    rowMaxTimestamp: '2026-07-30T10:00:00.000Z',
  });
  const first = sent.filter((message) => message.type === 'memda-history-request');
  assert.equal(first.length, 1);
  // (memda-history-catchup-presentation-truth): an automatic
  // refetch never asks for the degraded lane — noCache is not sent at all.
  assert.equal(Object.prototype.hasOwnProperty.call(first[0], 'noCache'), false);

  WS.handleConversationUpdated({
    ctmSessionId: id,
    rowCount: 5,
    rowMaxTimestamp: '2026-07-30T10:00:01.000Z',
  });
  assert.equal(sent.filter((message) => message.type === 'memda-history-request').length, 1);
});

test('a projection-changed push over a store that is empty on both sides does not refetch', () => {
  const { WS, state, sent } = loadMemdaSession();
  const id = 'memda-empty-store-push';
  seedSession(state, id);
  const ws = WS.getState(id);
  ws.historyStatus = 'loaded';
  const requests = () => sent.filter((message) => message.type === 'memda-history-request');

  // The jsonl watcher's memda-file-new import of a just-created session (server.js
  // _handleProviderRootFileEvent): no durable row on the server, none ever held here.
  WS.handleConversationUpdated({
    ctmSessionId: id,
    reason: 'memda-file-new',
    rowCount: 0,
    rowMaxTimestamp: '',
    projectionEpoch: 2,
    projectionChanged: true,
  });
  assert.equal(requests().length, 0);

  // The first row that lands is still ahead of this client and refetches as before.
  WS.handleConversationUpdated({
    ctmSessionId: id,
    reason: 'memda-user-submit',
    rowCount: 1,
    rowMaxTimestamp: '2026-10-26T10:00:00.000Z',
  });
  assert.equal(requests().length, 1);
  assert.equal(requests()[0].reason, 'conversation-updated');
});

test('real isolation metadata controls the isolation chip', () => {
  const { WS } = loadMemdaSession();
  assert.equal(WS.workIsolationLabel(null), '');
  assert.equal(WS.workIsolationLabel({ mode: 'worktree' }), 'worktree');
  assert.equal(WS.workIsolationLabel({ isolated: true }), 'isolated');
});
