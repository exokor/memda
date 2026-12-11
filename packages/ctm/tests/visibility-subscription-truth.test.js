'use strict';

// Repurposed from the retired hot-background subscription-budget contract
// (_desiredSubscribedSessionIds/_subscribeVisibleSessions, deleted -- there is no
// bounded "hot retained" tier any more; a socket either views a session or it does not).
// Drives the REAL _declareView / _collectVisibleSessionIds extracted from public/index.html,
// not a re-implementation.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

const html = readDashboardClientSource(path.join(__dirname, '..'));

function loadDeclareView() {
  const src = [
    extractFunctionSource(html, '_collectVisibleSessionIds', { kind: 'function' }).text,
    // _declareView also declares the open reader tabs (_collectReviewIds reads
    // window.CTMNativeSubagentReview.tabInfo); without it the sliced body throws ReferenceError.
    extractFunctionSource(html, '_collectReviewIds', { kind: 'function' }).text,
    extractFunctionSource(html, '_retireDepartedTerminalBootstrapAwaitingLive', { kind: 'function' }).text,
    extractFunctionSource(html, '_declareView', { kind: 'function' }).text,
    extractFunctionSource(html, '_scheduleActiveTerminalWebglUpgrade', { kind: 'function' }).text,
  ].join('\n');

  const factory = new Function(
    'state', 'send', 'clearTimeout', 'window', 'allLeaves', '_renderResumeChip', '_scheduleTerminalWebglUpgrade', 'document',
    `let _lastDeclaredViewKey = null;
     let _lastDeclaredViewSocketGeneration = null;
     let _lastDeclaredView = { ids: new Set(), activeId: '' };
     ${src}
     return { declareView: _declareView, collectVisibleSessionIds: _collectVisibleSessionIds,
       getLastDeclaredView: () => _lastDeclaredView };`,
  );
  return (state, send, timers = { clearTimeout() {} }, window = { _terminalBootstrapClient: { cancel() {} } },
    allLeaves = () => [], renderResumeChip = () => {}, updateVisibility = () => {}) =>
    // A visible document: the window-hidden branch is
    // covered by tests/client-visibility-announce.test.js.
    factory(state, send, timers.clearTimeout.bind(timers), window, allLeaves, renderResumeChip, updateVisibility,
      { visibilityState: 'visible' });
}

function makeState({ activeTab, splitLeaves, socketGeneration = 1 } = {}) {
  const sessions = new Map();
  if (activeTab) sessions.set(activeTab, { _id: activeTab });
  for (const leaf of splitLeaves || []) sessions.set(leaf, { _id: leaf });
  return {
    activeTab: activeTab || null,
    sessions,
    splitRoot: (splitLeaves && splitLeaves.length) ? {} : null,
    _socketGeneration: socketGeneration,
  };
}

// _declareView reads state.splitRoot via allLeaves() indirectly through _collectVisibleSessionIds
// -- the real helper walks state.splitRoot with the global `allLeaves`, which is not extracted
// here (out of scope for this module). Tests that need split coverage stub splitRoot as a plain
// leaf list via a local allLeaves shim is unnecessary for the contract this file pins (full-set/dedupe),
// which does not depend on how the ids were collected -- so these tests drive activeTab-only
// state and assert the message/dedupe/mirror contract directly.

test('sends the full set and activeId, never a delta', () => {
  const build = loadDeclareView();
  const sent = [];
  const state = makeState({ activeTab: 'sess-1' });
  const { declareView } = build(state, (msg) => { sent.push(msg); return true; });
  const ok = declareView('activate');
  assert.equal(ok, true);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { type: 'view', ids: ['sess-1'], activeId: 'sess-1', reason: 'activate', reviewIds: [] });
});

// Review readers are not sessions, so ids/shownIds cannot carry them -- the frame
// declares them from the tab's own record (window.CTMNativeSubagentReview.tabInfo) so the server
// does not read an open reader row as unviewed. Drives the REAL extracted _collectReviewIds.
test('reader tabs reached by the declared view ride the frame as reviewIds', () => {
  const build = loadDeclareView();
  const sent = [];
  const state = makeState({ activeTab: 'sess-1', splitLeaves: ['sess-2'] });
  const windowStub = {
    _terminalBootstrapClient: { cancel() {} },
    CTMNativeSubagentReview: {
      tabInfo: (id) => (id === 'sess-1' ? { source: 'worker', leadId: 'lead-7' }
        : id === 'sess-2' ? { source: 'native', leadId: 'lead-7', key: 'k2' } : null),
    },
  };
  const { declareView } = build(state, (msg) => { sent.push(msg); return true; }, undefined, windowStub,
    (root) => [{ sessionId: 'sess-2' }]);
  declareView('activate');
  assert.deepEqual(sent[0].reviewIds, ['lead-7', 'native:lead-7:k2'],
    'a worker reader declares its worker id, a native reader the native:<lead>:<key> handle');
  assert.deepEqual(sent[0].ids, ['sess-1', 'sess-2'], 'the session ids are unchanged');
});

test('the declared view schedules the ACTIVE session WebGL upgrade only (sent or dropped), never the ladder', () => {
  const build = loadDeclareView();
  const calls = [];
  let sockOpen = true;
  const state = makeState({ activeTab: 'sess-1' });
  state.sessions.set('sess-2', { _id: 'sess-2', term: {}, meta: {} });
  state.sessions.get('sess-1').term = {};
  const { declareView } = build(state, () => sockOpen, undefined, undefined, undefined, undefined,
    (s, reason) => { calls.push([s._id, reason]); return true; });
  declareView('activate');
  state.activeTab = 'sess-2';
  sockOpen = false;
  declareView('activate');
  assert.deepEqual(calls, [['sess-1', 'activate'], ['sess-2', 'activate']],
    'the active id is upgraded on both the recorded and the dropped-send declaration');
  assert.equal(state.sessions.get('sess-2')._rendererMode, 'webgl');
  state.activeTab = 'rules';
  declareView('activate');
  assert.equal(calls.length, 2, 'no active id: no upgrade scheduled');
});

test('the active session keeps its renderer mode when no WebGL upgrade is actually pending', () => {
  const build = loadDeclareView();
  const state = makeState({ activeTab: 'sess-1' });
  state.sessions.set('sess-1', { _id: 'sess-1', term: {}, meta: {}, _rendererMode: 'canvas' });
  const { declareView } = build(state, () => true, undefined, undefined, undefined, undefined, () => false);
  declareView('activate');
  assert.equal(state.sessions.get('sess-1')._rendererMode, 'canvas');
});

test('identical declared set on the same socket generation is deduped (not resent)', () => {
  const build = loadDeclareView();
  const sent = [];
  const state = makeState({ activeTab: 'sess-1' });
  const { declareView } = build(state, (msg) => { sent.push(msg); return true; });
  declareView('activate');
  declareView('activate');
  assert.equal(sent.length, 1, 'an unchanged view must not be re-sent');
});

test('a changed active tab re-declares (new key)', () => {
  const build = loadDeclareView();
  const sent = [];
  const state = makeState({ activeTab: 'sess-1' });
  state.sessions.set('sess-2', { _id: 'sess-2' });
  const { declareView } = build(state, (msg) => { sent.push(msg); return true; });
  declareView('activate');
  state.activeTab = 'sess-2';
  declareView('activate');
  assert.equal(sent.length, 2);
  assert.equal(sent[1].activeId, 'sess-2');
});

test('a new socket generation re-declares an otherwise-identical set', () => {
  const build = loadDeclareView();
  const sent = [];
  const state = makeState({ activeTab: 'sess-1' });
  const { declareView } = build(state, (msg) => { sent.push(msg); return true; });
  declareView('socket-open');
  state._socketGeneration = 2;
  declareView('socket-open');
  assert.equal(sent.length, 2, 'a new socket generation must re-announce even an unchanged set');
});

test('send() returning false (socket not open) is not recorded -- the next call retries', () => {
  const build = loadDeclareView();
  let sockOpen = false;
  const state = makeState({ activeTab: 'sess-1' });
  const { declareView } = build(state, () => sockOpen);
  assert.equal(declareView('activate'), false);
  sockOpen = true;
  assert.equal(declareView('activate'), true, 'a dropped send must not poison the dedupe key');
});

test('activeTab not in the collected ids yields an empty activeId, never a stale one', () => {
  const build = loadDeclareView();
  const sent = [];
  const state = makeState({ activeTab: 'sess-1' });
  state.activeTab = 'rules'; // a special panel, not a live session
  const { declareView } = build(state, (msg) => { sent.push(msg); return true; });
  declareView('activate');
  assert.deepEqual(sent[0].ids, []);
  assert.equal(sent[0].activeId, '');
});

test('view departure retires only current-socket restore-starting awaiting-live interest and leaves the session cold', () => {
  const build = loadDeclareView();
  const cancelled = [];
  const timers = {
    cleared: [],
    callbacks: new Map(),
    clearTimeout(id) { this.cleared.push(id); this.callbacks.delete(id); },
    fireAll() { for (const callback of this.callbacks.values()) callback(); this.callbacks.clear(); },
  };
  const state = makeState({ activeTab: 'deferred' });
  const session = {
    _id: 'deferred', needsAttach: true,
    _terminalBootstrapAwaitingLive: { since: 1, socketGeneration: 7 },
    _terminalBootstrapAwaitingLiveTimer: 41,
    _terminalBootstrapRetryable: true,
    _terminalBootstrapFailureReason: 'restore-starting',
    meta: { liveStatus: 'idle', lifecycleState: 'live' },
    _restoreStarting: false,
  };
  state._socketGeneration = 7;
  state.sessions.set('deferred', session);
  timers.callbacks.set(41, () => {
    session._terminalBootstrapFailureReason = 'restore-timeout';
    session._terminalBootstrapRetryable = true;
  });
  const { declareView } = build(
    state,
    () => true,
    timers,
    { _terminalBootstrapClient: { cancel: id => cancelled.push(id) } },
  );

  assert.equal(declareView('activate'), true);
  state.activeTab = 'overview';
  assert.equal(declareView('overview'), true);

  assert.deepEqual(timers.cleared, [41]);
  assert.deepEqual(cancelled, ['deferred']);
  assert.equal(session._terminalBootstrapAwaitingLive, null);
  assert.equal(session._terminalBootstrapRetryable, false);
  assert.equal(session._terminalBootstrapFailureReason, '');
  assert.equal(session.needsAttach, true, 'departure leaves the next entry cold');
  assert.deepEqual(session.meta, { liveStatus: 'idle', lifecycleState: 'live' }, 'provider truth is untouched');
  assert.equal(session._restoreStarting, false, 'restore UI truth is untouched');
  timers.fireAll();
  assert.equal(session._terminalBootstrapFailureReason, '', 'retired timer cannot create restore-timeout');
  assert.equal(session._terminalBootstrapRetryable, false);
  state.activeTab = 'deferred';
  assert.equal(declareView('activate'), true, 'the same cold session can re-enter normally');
});

test('view declaration retains awaiting-live interest for split-visible sessions and preserves it on failed send or dedupe', () => {
  const build = loadDeclareView();
  const timers = { cleared: [], clearTimeout(id) { this.cleared.push(id); } };
  const state = makeState({ activeTab: 'active', splitLeaves: ['deferred'] });
  state._socketGeneration = 7;
  const deferred = {
    _id: 'deferred', needsAttach: true,
    _terminalBootstrapAwaitingLive: { since: 1, socketGeneration: 7 },
    _terminalBootstrapAwaitingLiveTimer: 41,
    _terminalBootstrapRetryable: true, _terminalBootstrapFailureReason: 'restore-starting',
  };
  state.sessions.set('deferred', deferred);
  let accepted = true;
  const { declareView } = build(state, () => accepted, timers, undefined, () => [{ sessionId: 'deferred' }]);

  assert.equal(declareView('split'), true);
  state.activeTab = 'overview';
  assert.equal(declareView('split'), true);
  assert.notEqual(deferred._terminalBootstrapAwaitingLive, null, 'a retained split leaf is still owned');
  assert.deepEqual(timers.cleared, []);

  state.splitRoot = null;
  accepted = false;
  assert.equal(declareView('overview'), false);
  assert.notEqual(deferred._terminalBootstrapAwaitingLive, null, 'failed send preserves prior ownership');
  assert.deepEqual(timers.cleared, []);

  accepted = true;
  assert.equal(declareView('overview'), true);
  assert.deepEqual(timers.cleared, [41]);
  assert.equal(declareView('overview'), true, 'unchanged committed declaration is deduped');
  assert.deepEqual(timers.cleared, [41], 'dedupe cannot retire a second time');
});

test('view departure never clears any production-defined genuine bootstrap retry failure', () => {
  const build = loadDeclareView();
  // Keep this list in lockstep with TERMINAL_BOOTSTRAP_REARM_REASONS in the real client:
  // these are retry failures, not the transitional restore-starting state that departure owns.
  const genuineRetryReasons = [
    'session-not-found', 'socket-closed', 'socket-mismatch', 'restore-timeout', 'deadline',
    'ack-failed', 'write-canceled', 'write-timeout', 'send-failed',
  ];
  for (const reason of genuineRetryReasons) {
    const timers = { cleared: [], clearTimeout(id) { this.cleared.push(id); } };
    const state = makeState({ activeTab: 'failed' });
    state._socketGeneration = 7;
    const failed = {
      _id: 'failed', needsAttach: true,
      _terminalBootstrapAwaitingLive: { since: 1, socketGeneration: 7 },
      _terminalBootstrapAwaitingLiveTimer: 59,
      _terminalBootstrapRetryable: true, _terminalBootstrapFailureReason: reason,
    };
    state.sessions.set('failed', failed);
    const { declareView } = build(state, () => true, timers);
    declareView('activate');
    state.activeTab = 'overview';
    declareView('overview');
    assert.notEqual(failed._terminalBootstrapAwaitingLive, null, reason);
    assert.equal(failed._terminalBootstrapRetryable, true, reason);
    assert.equal(failed._terminalBootstrapFailureReason, reason);
    assert.deepEqual(timers.cleared, [], reason);
  }
});

test('view departure leaves a different-socket or absent awaiting-live wait untouched', () => {
  const build = loadDeclareView();
  for (const [name, awaiting, timer] of [
    ['different socket', { since: 1, socketGeneration: 6 }, 61],
    ['absent wait', null, null],
  ]) {
    const cancelled = [];
    const timers = { cleared: [], clearTimeout(id) { this.cleared.push(id); } };
    const state = makeState({ activeTab: 'departing' });
    state._socketGeneration = 7;
    const session = {
      _id: 'departing', needsAttach: false,
      _terminalBootstrapAwaitingLive: awaiting,
      _terminalBootstrapAwaitingLiveTimer: timer,
      _terminalBootstrapRetryable: true,
      _terminalBootstrapFailureReason: 'restore-starting',
    };
    state.sessions.set('departing', session);
    const { declareView } = build(
      state,
      () => true,
      timers,
      { _terminalBootstrapClient: { cancel: id => cancelled.push(id) } },
    );
    declareView('activate');
    state.activeTab = 'overview';
    declareView('overview');
    assert.equal(session._terminalBootstrapAwaitingLive, awaiting, name);
    assert.equal(session._terminalBootstrapAwaitingLiveTimer, timer, name);
    assert.equal(session._terminalBootstrapRetryable, true, name);
    assert.equal(session._terminalBootstrapFailureReason, 'restore-starting', name);
    assert.equal(session.needsAttach, false, name);
    assert.deepEqual(timers.cleared, [], name);
    assert.deepEqual(cancelled, [], name);
  }
});
