'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { extractFunctionSource } = require('./helpers/source-slice');
const { createQpDraftRecoveryGlobals } = require('./helpers/qp-draft-recovery-stubs');
const PrivateStateScope = require('../public/js/private-state-scope');
const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');
const RootQueueBuilderLifetime = require('../public/js/root-queue-builder-lifetime');

const index = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function sliceFunction(name) {
  return extractFunctionSource(index, name, { kind: 'function' }).text;
}

function createQueueOwnerFixture() {
  const values = new Map();
  const storage = {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  const auth = { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'qp-draft-test-owner', ownerGeneration: 1 };
  // The private scope reads auth + manifest in ONE atomic request.
  const rawFetch = async url => url === '/api/auth/identity'
    ? { ok: true, status: 200, json: async () => ({ ok: true, auth,
      manifest: { ok: true, instanceId: 'qp-draft-test-instance', identity: { instanceId: 'qp-draft-test-instance' } } }) }
    : { ok: true, status: 200, json: async () => ({ ok: true, instanceId: 'qp-draft-test-instance', identity: { instanceId: 'qp-draft-test-instance' } }) };
  const window = { location: { origin: 'https://qp-draft-test.example' }, crypto: webcrypto,
    localStorage: storage, console, clearTimeout };
  const desktopAccess = {
    prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => rawFetch,
    isMutationBlocked: () => false,
  };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window, desktopAccess, scopeApi: PrivateStateScope,
  });
  window.CTMRootPrivateAccess = runtime.createAccessFacade();
  return { runtime, window, sessions: new Map(), async prepare() {
    const lease = await runtime.prepare();
    assert.ok(lease, 'fixture prepares a genuine private owner lease');
    assert.equal(runtime.createAccessFacade().isCurrent(lease), true);
    return lease;
  } };
}

async function createHarness(t, { holdTimers = false } = {}) {
  const owners = createQueueOwnerFixture();
  const resident = { id: 'session-a' };
  owners.sessions.set(resident.id, resident);
  const lease = await owners.prepare();
  const timers = [];
  t.after(() => owners.runtime.invalidate());
  const context = vm.createContext({
    state: { token: 'token', sessions: owners.sessions },
    qpCurrentSession: resident.id, qpDraftLoadSeq: 1, qpDraftLoading: false,
    qpItems: [], qpMode: 'manual', qpEditingIdx: -1, qpEditDraft: null,
    qpDraftLastSavedSignatures: new Map(), qpDraftSavePendingCounts: new Map(),
    qpDraftSaveChains: new Map(), qpDeferredDraftReloads: new Map(), qpDraftLoadState: new Map(),
    qpDraftRevalidateTimers: new Map(), qpDraftRevalidateLastRun: new Map(),
    qpAgentDraftSaveTimers: new Map(), qpDraftFailureEpisodeActive: false,
    qpSerializeQueueItemsForDraft: items => JSON.parse(JSON.stringify(items)),
    qpEnsureItemsMetadata: items => items,
    qpCloneDraftItems: items => JSON.parse(JSON.stringify(items || [])),
    qpDraftFailureDetail() {}, qpScheduleDraftRevalidate() {}, qpProcessDeferredDraftReload() {},
    // The recovery ladder and the
    // unloaded-snapshot stash the sliced load/save functions reach for. The names come from the
    // one shared helper every slicing harness uses; this file asserts on the load path, not the ladder.
    ...createQpDraftRecoveryGlobals(),
    qpQueuePanelVisible: () => true, qpDraftSavePending: () => false,
    qpDraftCanSave: () => true,
    qpRetryAfterMs: () => 0,
    qpDraftFetchTimeoutMs: 0, qpDraftFetchRetries: 0, qpDraftFetchBackoffMs: [],
    qpSetRefreshHint() {}, renderQpItems() {}, updateQpModeBtn() {},
    qpClearEditDraft() {}, qpDisposeQueueItems() {}, clearDegradedIndicator() {}, clearToastByKey() {},
    qpNormalizeUnresolvedAfterReload: () => false, qpReconcilePersistedSubmissionItems: async () => {},
    refreshQpPromptItems: async () => {}, syncQpDraftWithServerQueue: async () => true,
    toast() {}, document: { getElementById: () => ({ style: {} }) },
    window: owners.window, console: { warn() {} }, Date, JSON, Promise, Map, Set, Math, Number, Array,
    encodeURIComponent, AbortController, AbortSignal,
    fetch: async () => new Response('{}', { status: 200 }),
  });
  context.window.ClientErrors = { report() {} };
  context.qpDraftLifetime = RootQueueBuilderLifetime.createRootQueueBuilderLifetime({
    window: owners.window, getAccess: () => owners.window.CTMRootPrivateAccess,
    sessions: owners.sessions,
    getView: () => ({ sessionId: context.qpCurrentSession, seq: context.qpDraftLoadSeq }),
    getToken: () => context.state.token, AbortController, AbortSignal,
    setTimeout: callback => {
      const timer = { callback, cleared: false };
      timers.push(timer);
      if (!holdTimers) callback();
      return timer;
    },
    clearTimeout: timer => { if (timer) timer.cleared = true; },
  });
  return { owners, resident, lease, context, timers };
}

function install(context, names) {
  vm.runInContext(names.map(sliceFunction).join('\n'), context);
}

test('failed initial load generation blocks writes and keeps the degraded notice visible', async t => {
  const { context } = await createHarness(t);
  const indicators = [];
  const requests = [];
  context.qpDraftFailureDetail = (...args) => indicators.push(args);
  context.fetch = async (url, options) => {
    requests.push({ url, options });
    return new Response('unavailable', { status: 400 });
  };
  context.window.fetch = (...args) => context.fetch(...args);
  install(context, [
    'qpDraftStateFor', 'qpDraftCanSave', 'qpCloneDraftItems', 'qpRetryAfterMs',
    'qpFetchDraftWithRetry', 'isQpDraftLoadCurrent', '_handleQpDraftLoadFailure',
    'loadQpDraftForSession', 'saveQpDraft',
  ]);
  await vm.runInContext("loadQpDraftForSession('session-a')", context);
  await vm.runInContext('saveQpDraft()', context);
  assert.equal(context.qpDraftSavePendingCounts.size, 0);
  assert.equal(requests.length, 1, 'the failed initial GET is the only queue draft request');
  assert.equal(requests[0].options?.method, undefined);
  assert.equal(indicators.length, 2);
  assert.equal(indicators[0][0], 'Queue draft unavailable');
  assert.equal(indicators[1][0], 'Draft not saved yet');
});

test('queue draft PUT retries one 503 and never retries a 400', async t => {
  const { context } = await createHarness(t);
  const statuses = [503, 200];
  let calls = 0;
  context.fetch = async () => { calls += 1; return new Response(null, { status: statuses[calls - 1] }); };
  context.qpDraftFailureDetail = () => {};
  install(context, ['qpRetryAfterMs', 'qpPutQueueDraft']);
  const owner = context.qpDraftLifetime.capture('session-a', 1);
  assert.ok(owner);
  await vm.runInContext("qpPutQueueDraft('session-a', { items: [] }, owner)", Object.assign(context, { owner }));
  assert.equal(calls, 2);

  calls = 0;
  context.fetch = async () => { calls += 1; return new Response(null, { status: 400 }); };
  await assert.rejects(vm.runInContext("qpPutQueueDraft('session-a', { items: [] }, owner)", context), /400/);
  assert.equal(calls, 1);
  context.qpDraftLifetime.finish(owner);
});

test('identical saves are deduplicated while the first PUT is still in flight', async t => {
  const { context } = await createHarness(t);
  let releasePut;
  let enterPut;
  const putStarted = new Promise(resolve => { enterPut = resolve; });
  let puts = 0;
  context.qpItems = [{ id: 'item-a', text: 'same payload' }];
  context.qpDraftLoadState.set('session-a', { generation: 1 });
  context.fetch = async () => { puts += 1; enterPut(); await new Promise(resolve => { releasePut = resolve; }); return new Response(null, { status: 204 }); };
  install(context, ['qpDraftStateFor', 'qpDraftCanSave', 'qpCloneDraftItems', 'qpPutQueueDraft', 'saveQpDraft']);
  const seededOwner = context.qpDraftLifetime.capture('session-a', 1);
  assert.ok(seededOwner);
  context.qpDraftLoadState.set('session-a', { generation: 1, _qpOwnerIdentity: seededOwner.identity });
  assert.equal(context.qpDraftCanSave('session-a', seededOwner), true,
    'the genuine resident identity is associated with the loaded draft generation');
  context.qpDraftLifetime.finish(seededOwner);

  const first = vm.runInContext('saveQpDraft()', context);
  const duplicate = vm.runInContext('saveQpDraft()', context);
  await putStarted;
  assert.equal(puts, 1);
  releasePut();
  await Promise.all([first, duplicate]);
  assert.equal(puts, 1);
});

test('a stale queue owner never recaptures the replacement lease or its token', async t => {
  const { owners, context } = await createHarness(t);
  const requests = [];
  context.fetch = async (...args) => { requests.push(args); return new Response(null, { status: 204 }); };
  install(context, ['qpRetryAfterMs', 'qpPutQueueDraft']);
  const original = context.qpDraftLifetime.capture('session-a', 1, { viewScoped: false });
  assert.ok(original);
  assert.equal(original.token, 'token');

  owners.runtime.invalidate();
  const replacementLease = await owners.runtime.prepare();
  assert.ok(replacementLease);
  context.state.token = 'replacement-token';
  await vm.runInContext("qpPutQueueDraft('session-a', { items: [{ text: 'old' }] }, oldOwner)",
    Object.assign(context, { oldOwner: original }));

  assert.equal(requests.length, 0, 'the old operation is denied after its captured lease retires');
  assert.equal(original.token, '', 'retirement destroys the stale captured token');
});

test('a failed save clears only its own signature reservation and pending count', async t => {
  const { context } = await createHarness(t);
  context.qpItems = [{ id: 'item-fail', text: 'failed request' }];
  context.qpDraftFailureDetail = () => {};
  context.fetch = async () => new Response('bad request', { status: 400 });
  install(context, [
    'qpDraftStateFor', 'qpDraftCanSave', 'qpCloneDraftItems', 'qpRetryAfterMs',
    'qpPutQueueDraft', 'saveQpDraft',
  ]);
  const owner = context.qpDraftLifetime.capture('session-a', 1, { viewScoped: false });
  assert.ok(owner);
  context.qpDraftLoadState.set('session-a', { generation: 1, _qpOwnerIdentity: owner.identity });
  context.qpDraftLifetime.finish(owner);

  await vm.runInContext('saveQpDraft()', context);
  assert.equal(context.qpDraftLastSavedSignatures.has('session-a'), false,
    'the failed operation releases its own dedup reservation');
  assert.equal(context.qpDraftSavePendingCounts.size, 0,
    'the failed operation releases its pending count');
});

test('queue-state save debounce collapses ten echoes into one save', async t => {
  const { context, timers } = await createHarness(t, { holdTimers: true });
  let saves = 0;
  context.saveQpDraft = () => { saves += 1; };
  install(context, ['qpScheduleAgentDraftSave']);
  for (let index = 0; index < 10; index += 1) await vm.runInContext("qpScheduleAgentDraftSave('session-a')", context);
  assert.equal(timers.filter(timer => !timer.cleared).length, 1);
  timers.find(timer => !timer.cleared).callback();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(saves, 1);
});

test('one hundred queue draft invalidations over ten seconds stay within the fetch budget', async t => {
  const { context } = await createHarness(t);
  const timers = [];
  let timerId = 0;
  let loads = 0;
  let now = 0;
  const loadState = { stale: false };
  function runDueTimers() {
    const due = timers.filter(timer => !timer.cancelled && timer.at <= now);
    for (const timer of due) {
      timer.cancelled = true;
      timer.fn();
    }
  }
  context.qpDraftStateFor = () => loadState;
  context.Date = { now: () => now };
  context.qpDraftLifetime = RootQueueBuilderLifetime.createRootQueueBuilderLifetime({
    window: context.window, getAccess: () => context.window.CTMRootPrivateAccess,
    sessions: context.state.sessions, getView: () => ({ sessionId: context.qpCurrentSession, seq: context.qpDraftLoadSeq }),
    getToken: () => context.state.token,
    setTimeout(fn, delayMs) { timerId += 1; const timer = { id: timerId, fn, at: now + delayMs, cancelled: false }; timers.push(timer); return timer; },
    clearTimeout(id) { const timer = timers.find(candidate => candidate.id === id); if (timer) timer.cancelled = true; },
  });
  context.loadQpDraftForSession = () => { loads += 1; };
  install(context, ['qpDraftReloadBlocked', 'qpScheduleDraftRevalidate']);
  for (let echo = 0; echo < 100; echo += 1) {
    now += 100;
    runDueTimers();
    await vm.runInContext("qpScheduleDraftRevalidate('session-a', 'data-changed')", context);
  }
  runDueTimers();
  now += 2000;
  runDueTimers();
  assert.equal(loads, 1);
  assert.ok(loads <= 6);
  assert.equal(loadState.stale, true);
});

// The 2 s revalidate timer checked "is the owner editing?" only when it was SCHEDULED
// (:37648). Its callback then called loadQpDraftForSession(), which unconditionally sets
// qpEditingIdx = -1 and clears the edit draft — so an editor opened inside the 2 s window
// was closed and the typing was lost (reproduced in a real browser). The check must run
// again when the timer fires, and a blocked reload must be deferred (not dropped) so the
// existing save/cancel path reschedules it once the edit ends.
test('a revalidate that fires while an inline edit is open defers the reload until the edit ends', async t => {
  const { context, timers } = await createHarness(t, { holdTimers: true });
  const loads = [];
  const schedules = [];
  const pending = [];
  context.loadQpDraftForSession = sessionId => { loads.push(sessionId); };
  install(context, ['qpDraftStateFor', 'qpDraftReloadBlocked', 'qpScheduleDraftRevalidate', 'qpProcessDeferredDraftReload']);
  const schedule = context.qpScheduleDraftRevalidate;
  context.qpScheduleDraftRevalidate = (...args) => {
    schedules.push(args);
    const promise = schedule(...args);
    pending.push(promise);
    return promise;
  };

  assert.equal(context.qpEditingIdx, -1, 'no editor is open when the revalidate is scheduled');
  assert.equal(await vm.runInContext("qpScheduleDraftRevalidate('session-a', 'data-changed')", context), true,
    'the revalidate is armed while the owner is not editing');
  const armed = timers.filter(timer => !timer.cleared);
  assert.equal(armed.length, 1, 'exactly one revalidate timer is pending');

  // The owner double-clicks a queued item inside the 2 s window, then the timer fires.
  context.qpEditingIdx = 0;
  await armed[0].callback();
  assert.deepEqual(loads, [],
    'the firing revalidate must not reload — and so close — an editor that opened inside its window');
  assert.equal(context.qpDeferredDraftReloads.get('session-a') !== undefined, true,
    'the blocked reload is deferred, not dropped');

  // The owner saves (or cancels): saveQpEdit/cancelQpEdit call this flush.
  context.qpEditingIdx = -1;
  const timersBefore = timers.length;
  await vm.runInContext('qpProcessDeferredDraftReload()', context);
  await Promise.all(pending);
  assert.equal(context.qpDeferredDraftReloads.size, 0, 'the deferred signal is consumed exactly once');
  assert.equal(schedules.length, 2, 'the deferred reload is rescheduled exactly once');
  assert.equal(schedules[1][0], 'session-a');
  assert.equal(schedules[1][1], 'deferred');
  assert.equal(timers.length, timersBefore + 1,
    'exactly one new revalidate timer is armed after the edit ends');
});

// The schedule-time and fire-time checks must be the SAME function, so the
// two copies cannot drift apart again (that drift is the defect).
test('the queue-draft reload guard is one function used at schedule time and when the timer fires', async t => {
  const { context } = await createHarness(t);
  install(context, ['qpDraftReloadBlocked', 'qpScheduleDraftRevalidate']);
  assert.equal(typeof context.qpDraftReloadBlocked, 'function');
  const guard = sliceFunction('qpDraftReloadBlocked');
  assert.match(guard, /qpEditingIdx >= 0/);
  assert.match(guard, /qpDraftSavePending\(sessionId\)/);
  assert.match(guard, /qpDraftLoading/);
  const scheduleSource = sliceFunction('qpScheduleDraftRevalidate');
  assert.equal((scheduleSource.match(/qpDraftReloadBlocked\(sessionId\)/g) || []).length, 2,
    'the guard is consulted both when the revalidate is scheduled and when it fires');
  assert.equal(scheduleSource.includes('qpDraftSavePending('), false,
    'no second copy of the schedule-time condition remains in qpScheduleDraftRevalidate');
});

test('draft revalidation keeps the last-good rows visible and disables writes', async t => {
  const { context } = await createHarness(t);
  const list = { innerHTML: '' };
  const count = { textContent: '' };
  const sendStates = [];
  Object.assign(context, {
    document: {
      getElementById(id) {
        if (id === 'qp-items-list') return list;
        if (id === 'qp-count') return count;
        if (id === 'qp-send-btn') return {};
        return null;
      },
    },
    qpItems: [{ id: 'saved', text: 'Keep this saved row', status: 'pending', images: [] }],
    qpDraftLoading: true,
    qpDraftLoadError: '',
    qpMode: 'manual',
    qpEditingIdx: -1,
    qpEditDraft: null,
    qpInlineImages: [],
    _qpInFlightNoticeUntil: 0,
    qpItemIsPending: () => true,
    qpItemIsDone: () => false,
    qpItemStatus: () => 'pending',
    qpItemIsQueued: () => false,
    qpFirstUnreadyAttachment: () => null,
    qpImageStatus: () => 'ready',
    renderQpImageThumbnails: () => '',
    setQpSendState: (...args) => sendStates.push(args),
    escHtml: value => String(value),
    qpRenderItem: item => `<div>${item.text}</div>`,
    Date,
  });
  install(context, ['renderQpItems']);
  vm.runInContext('renderQpItems()', context);
  assert.match(list.innerHTML, /Keep this saved row/);
  assert.match(count.textContent, /refreshing/);
  assert.deepEqual(sendStates.at(-1), [
    'Refreshing...',
    true,
    'The last saved draft remains visible while CTM refreshes it.',
  ]);
});

// This test used to pin the select-keyed guard — an echo naming
// another session did not even reach qpScheduleDraftRevalidate. The gate moved
// one level in (the echo is routed to the session it names; qpScheduleDraftRevalidate
// reloads only when that session is qpCurrentSession), so the same invariant is now
// asserted at the level that matters: no reload of the *current* session.
test('queue draft echoes for another session never reload the current session', async t => {
  const { owners, context } = await createHarness(t);
  owners.sessions.set('session-b', { id: 'session-b' });
  context.getQpSessionId = () => 'session-a';
  context.state.activeTab = '';
  context.refreshQpPromptsIfLoaded = () => {};
  const reloads = [];
  context.loadQpDraftForSession = sessionId => { reloads.push(sessionId); };
  install(context, ['qpDraftStateFor', 'qpDraftReloadBlocked', 'qpScheduleDraftRevalidate', 'onDataChanged']);
  const schedule = context.qpScheduleDraftRevalidate;
  const calls = [];
  const pending = [];
  context.qpScheduleDraftRevalidate = (...args) => {
    calls.push(args);
    const promise = schedule(...args);
    pending.push(promise);
    return promise;
  };

  vm.runInContext("onDataChanged({ resource: 'queue-draft', id: 'session-b' })", context);
  await Promise.all(pending);
  assert.deepEqual(calls.map(call => call[0]), ['session-b'],
    'keys the echo on the session it names, not on the panel select');
  assert.deepEqual(reloads, [], "another session's echo must not reload the current session");
  assert.equal(context.qpDraftLoadState.get('session-a'), undefined, "session-a's state is untouched");

  vm.runInContext("onDataChanged({ resource: 'queue-draft', id: 'session-a' })", context);
  await Promise.all(pending);
  assert.deepEqual(reloads, ['session-a']);
});

// The queue-draft echo is keyed on the session the
// echo names, not on the panel's <select>. `getQpSessionId()` returns null while the
// select is empty (public/js/core/session-selectors.js:370), so a select-keyed guard
// drops the echo and the stale draft is never reconciled against /api/queues.
test('a queue draft echo with an empty session select still invalidates the session it names', async t => {
  const { owners, context } = await createHarness(t);
  owners.sessions.set('s1', { id: 's1' });
  owners.sessions.set('s2', { id: 's2' });
  context.qpCurrentSession = 's1';
  context.getQpSessionId = () => null; // the panel's session <select> is empty
  context.state.activeTab = '';
  context.refreshQpPromptsIfLoaded = () => {};
  const reloads = [];
  context.loadQpDraftForSession = sessionId => { reloads.push(sessionId); };
  install(context, ['qpDraftStateFor', 'qpDraftReloadBlocked', 'qpScheduleDraftRevalidate', 'onDataChanged']);
  const schedule = context.qpScheduleDraftRevalidate;
  const calls = [];
  const pending = [];
  context.qpScheduleDraftRevalidate = (...args) => {
    calls.push(args);
    const promise = schedule(...args);
    pending.push(promise);
    return promise;
  };

  vm.runInContext("onDataChanged({ type: 'data-changed', resource: 'queue-draft', id: 's1' })", context);
  await Promise.all(pending);
  assert.equal(calls.length, 1, 'an echo is never dropped because the select is empty');
  assert.equal(calls[0][0], 's1');
  assert.equal(context.qpDraftLoadState.get('s1').stale, true, 'the echo marks the session it names stale');
  assert.deepEqual(reloads, ['s1'], 'the visible current session reloads');

  const s1State = context.qpDraftLoadState.get('s1');
  s1State.stale = false;
  calls.length = 0;
  pending.length = 0;
  reloads.length = 0;
  const s2StateBefore = context.qpDraftLoadState.get('s2');
  vm.runInContext("onDataChanged({ type: 'data-changed', resource: 'queue-draft', id: 's2' })", context);
  await Promise.all(pending);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 's2', 'the echo is keyed on the session it names, not on the select');
  assert.equal(context.qpDraftLoadState.get('s1'), s1State, "another session's echo replaces nothing in s1's state");
  assert.equal(s1State.stale, false, "another session's echo does not mark s1 stale");
  assert.equal(context.qpDraftLoadState.get('s2'), s2StateBefore, "no draft state is minted under s1's view for s2");
  assert.equal(reloads.length, 0, "the current session is not reloaded for another session's echo");
});

// A completing load clears only the invalidations it
// covered. An echo that lands after qpFetchDraftWithRetry resolved — during
// qpReconcilePersistedSubmissionItems — cannot have been seen by that fetch, so the
// old unconditional `loadState.stale = false` erased it.
test('a queue draft echo landing after the fetch resolved is not cleared by the completing load', async t => {
  const { owners, context } = await createHarness(t, { holdTimers: true });
  owners.sessions.set('s1', { id: 's1' });
  owners.sessions.set('s2', { id: 's2' });
  let releaseReconcile;
  let reconcileEntered;
  const entered = new Promise(resolve => { reconcileEntered = resolve; });
  const gate = new Promise(resolve => { releaseReconcile = resolve; });
  context.fetch = async () => new Response('{"items":[],"mode":"manual"}', { status: 200 });
  context.window.fetch = (...args) => context.fetch(...args);
  context.qpReconcilePersistedSubmissionItems = async () => { reconcileEntered(); await gate; };
  install(context, [
    'qpDraftStateFor', 'qpCloneDraftItems', 'qpFetchDraftWithRetry', 'isQpDraftLoadCurrent',
    '_handleQpDraftLoadFailure', 'qpDraftReloadBlocked', 'qpScheduleDraftRevalidate', 'loadQpDraftForSession',
  ]);
  const schedule = context.qpScheduleDraftRevalidate;
  const pending = [];
  context.qpScheduleDraftRevalidate = (...args) => {
    const promise = schedule(...args);
    pending.push(promise);
    return promise;
  };

  const loading = vm.runInContext("loadQpDraftForSession('s1')", context);
  await entered; // the fetch resolved; the load is inside qpReconcilePersistedSubmissionItems
  assert.equal(context.qpDraftLoading, true, 'the load is still in flight when the echo arrives');
  vm.runInContext("qpScheduleDraftRevalidate('s1', 'data-changed')", context);
  await Promise.all(pending);
  assert.equal(context.qpDraftLoadState.get('s1').stale, true);
  releaseReconcile();
  await loading;
  assert.equal(context.qpDraftLoadState.get('s1').stale, true,
    'the completing load must not clear an invalidation it never saw');

  await vm.runInContext("loadQpDraftForSession('s2')", context);
  assert.equal(context.qpDraftLoadState.get('s2').stale, false,
    'a load with no intervening echo still ends clean');
});

test('an invalidation deferred during a load is re-driven after load completion', async t => {
  const { context, timers } = await createHarness(t, { holdTimers: true });
  const calls = [];
  let releaseFetch;
  let fetchEntered;
  const entered = new Promise(resolve => { fetchEntered = resolve; });
  const gate = new Promise(resolve => { releaseFetch = resolve; });
  context.fetch = async () => { fetchEntered(); await gate; return new Response('{"items":[],"mode":"manual"}', { status: 200 }); };
  context.window.fetch = (...args) => context.fetch(...args);
  install(context, [
    'qpDraftStateFor', 'qpCloneDraftItems', 'qpFetchDraftWithRetry',
    'isQpDraftLoadCurrent', '_handleQpDraftLoadFailure', 'qpDraftReloadBlocked', 'qpScheduleDraftRevalidate', 'loadQpDraftForSession',
  ]);
  const schedule = context.qpScheduleDraftRevalidate;
  context.qpScheduleDraftRevalidate = (...args) => {
    calls.push(args);
    context.lastDeferredSchedule = schedule(...args);
    return context.lastDeferredSchedule;
  };
  const loading = vm.runInContext("loadQpDraftForSession('session-a')", context);
  await entered;
  const duringLoad = context.qpDraftLifetime.capture('session-a', context.qpDraftLoadSeq);
  assert.ok(duringLoad);
  assert.equal(context.qpDraftLifetime.defer(duringLoad, context.qpDeferredDraftReloads), true);
  context.qpDraftLifetime.finish(duringLoad);
  releaseFetch();
  await loading;
  await context.lastDeferredSchedule;
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'session-a');
  assert.equal(calls[0][1], 'load-complete');
  assert.equal(context.qpDeferredDraftReloads.size, 0);
  assert.equal(timers.filter(timer => !timer.cleared).length, 1,
    'the actual revalidation wrapper owns one pending timer after consuming the deferred signal');
});

// Removed the read-only-mirror feature entirely: the chip, the `_sessionReadOnlyMirror`
// gate, the `_handleReadOnlyMirrorBlocked` toast, and the send() ownership refusal are all
// gone — a rate-limited toast is exactly how the evidence of the original incident was lost.
// The new contract: a keystroke on a session with a foreign owner id is DELIVERED, not
// refused, and produces no read-only notification at all. `_handleReadOnlyMirrorBlocked` no
// longer exists, so there is nothing left to pin a rate-limit key against — instead this
// pins send()'s actual behavior against a foreign-owner session.
test('a keystroke on a foreign-owner session is delivered, not refused, and raises no read-only toast', async t => {
  const { context } = await createHarness(t);
  assert.equal(
    index.indexOf('function _handleReadOnlyMirrorBlocked('), -1,
    'the read-only-mirror toast handler was deliberately removed and must not come back',
  );
  const sent = [];
  const toasts = [];
  Object.assign(context, {
    state: {
      ws: { readyState: 1, send: msg => sent.push(msg) },
      sessions: new Map([[
        'session-a',
        { id: 'session-a', ownership: { ownerInstanceId: 'some-other-host', readonly: true } },
      ]]),
    },
    toast: (...args) => toasts.push(args),
    JSON,
  });
  install(context, ['send']);
  const delivered = vm.runInContext("send({ type: 'input', id: 'session-a', data: 'x' })", context);
  assert.equal(delivered, true);
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0]), { type: 'input', id: 'session-a', data: 'x' });
  assert.equal(toasts.length, 0);
});

// =============================================================================================
// The queue-draft store — an empty draft is no row, DELETE deletes, and the hourly orphan sweep.
// The store itself is pure (db/listByPrefix/isSessionKnown/now injected); the read/write route
// arms drive the REAL api-prompts.js handlers, sliced from the shipped source, with a fake db.
// =============================================================================================

const queueDraftStore = require('../lib/queue-draft-store');
const apiPromptsSource = fs.readFileSync(path.join(__dirname, '..', 'api-prompts.js'), 'utf8');

function sliceApiFunction(name) {
  return extractFunctionSource(apiPromptsSource, name, { kind: 'function' }).text;
}

/** A fake settings db: the store's only write surface, plus a `getSetting` re-read. */
function fakeDraftDb(seeded = {}) {
  const store = new Map(Object.entries(seeded));
  const calls = [];
  return {
    store,
    calls,
    setSetting: async (key, value) => { calls.push(['setSetting', key]); store.set(key, value); },
    deleteSetting: async (key) => { calls.push(['deleteSetting', key]); store.delete(key); },
    getSetting: (key, fallback) => (store.has(key) ? store.get(key) : fallback),
  };
}

function draftResponse() {
  return {
    status: 0,
    raw: '',
    writeHead(status) { this.status = status; },
    end(text) { this.raw = text; },
    json() { return JSON.parse(this.raw); },
  };
}

/** The three shipped queue-draft handlers, rebuilt around a fake db and the real store. */
function draftHandlers(db, body) {
  const source = [
    sliceApiFunction('queueDraftStatusTimestamp'),
    sliceApiFunction('mergeQueueDraftItemsByStatusTimestamp'),
    sliceApiFunction('handleGetQueueDraft'),
    sliceApiFunction('handleSaveQueueDraft'),
    sliceApiFunction('handleDeleteQueueDraft'),
    'return { handleGetQueueDraft, handleSaveQueueDraft, handleDeleteQueueDraft };',
  ].join('\n');
  // eslint-disable-next-line no-new-func -- whitebox: the shipped source, driven with stub collaborators
  return new Function(
    'jsonResponse', '_getPublishedSetting', 'overlayQueueDraftStatuses', 'readBody', 'promptRouteError', 'db', 'queueDraftStore', 'queueEngine',
    source,
  )(
    (res, status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); },
    (key, fallback) => (db.store.has(key) ? db.store.get(key) : fallback),
    (draft) => draft,
    async () => body,
    (res, error) => { res.writeHead(400, {}); res.end(JSON.stringify({ error: String(error) })); },
    db,
    queueDraftStore,
    // `handleGetQueueDraft` projects through the engine's durable status map; the read arm here
    // is the default, so an empty status map is the honest collaborator.
    { getItemStatusMap: () => ({}) },
  );
}

const DRAFT_DAY_MS = 24 * 3600 * 1000;

test('PUT with an empty manual draft stores no row, and GET still answers the manual default', async () => {
  const db = fakeDraftDb();
  const handlers = draftHandlers(db, { items: [], mode: 'manual' });
  const putRes = draftResponse();
  await handlers.handleSaveQueueDraft({}, putRes, 'session-empty');
  assert.equal(putRes.status, 200);
  assert.deepEqual(putRes.json(), { ok: true });
  assert.equal(db.calls.some(([op]) => op === 'setSetting'), false, 'an empty manual draft writes no row');
  assert.equal(db.store.has('queue_draft_session-empty'), false);

  // GET is unchanged code: with no row it answers {items:[], mode:'manual'} — nothing a client can see changed.
  const getRes = draftResponse();
  await handlers.handleGetQueueDraft({}, getRes, 'session-empty');
  assert.deepEqual(getRes.json(), { items: [], mode: 'manual' });

  // A non-empty draft still writes the merged row (the empty rule is not a blanket no-op).
  const db2 = fakeDraftDb();
  const putRes2 = draftResponse();
  await draftHandlers(db2, { items: [{ id: 'row-1', text: 'keep me' }], mode: 'manual', savedAt: 7 })
    .handleSaveQueueDraft({}, putRes2, 'session-full');
  assert.deepEqual(db2.store.get('queue_draft_session-full'), { items: [{ id: 'row-1', text: 'keep me' }], mode: 'manual', savedAt: 7 });
  assert.deepEqual(db2.calls, [['setSetting', 'queue_draft_session-full']]);
});

test('the DELETE route removes the stored queue_draft row', async () => {
  const db = fakeDraftDb({ 'queue_draft_session-a': { items: [{ id: 'x' }], mode: 'manual', savedAt: 1 } });
  const res = draftResponse();
  await draftHandlers(db, {}).handleDeleteQueueDraft({}, res, 'session-a');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json(), { ok: true });
  assert.equal(db.store.has('queue_draft_session-a'), false, 'the row is gone, not rewritten as an empty draft');
  assert.deepEqual(db.calls, [['deleteSetting', 'queue_draft_session-a']]);
});

test('a Memda draft row is a TOMBSTONE — empty text still writes; DELETE rewrites it empty, fresh updatedAt', async () => {
  const db = fakeDraftDb();
  // Empty text is WRITTEN as-is, never turned into a delete: handleSaveMemdaDraft refuses a write older
  // than the stored updatedAt (isStaleMemdaDraftWrite, api-prompts.js:6945), so deleting the row on clear
  // would let a delayed save from another tab resurrect text that was already sent. The row survives.
  await queueDraftStore.writeMemdaDraft(db, 's1', { text: '', updatedAt: 5 });
  assert.deepEqual(db.store.get('memda_draft_s1'), { text: '', updatedAt: 5 });
  assert.deepEqual(db.calls, [['setSetting', 'memda_draft_s1']]);
  // Non-empty text writes the value as-is.
  await queueDraftStore.writeMemdaDraft(db, 's1', { text: 'unsent', updatedAt: 6 });
  assert.deepEqual(db.store.get('memda_draft_s1'), { text: 'unsent', updatedAt: 6 });
  assert.deepEqual(db.calls.at(-1), ['setSetting', 'memda_draft_s1']);
  // DELETE keeps the row as a tombstone with a FRESH updatedAt (never a row removal).
  await queueDraftStore.deleteMemdaDraft(db, 's1', 99);
  assert.deepEqual(db.store.get('memda_draft_s1'), { text: '', updatedAt: 99 });
  assert.deepEqual(db.calls.at(-1), ['setSetting', 'memda_draft_s1']);
});

/** The sweep's injected collaborators: a fixed row listing, a session set, and a fake clock. */
function sweepDeps({ rows = [], store = {}, sessions = new Set(), now }) {
  const db = fakeDraftDb(store);
  return {
    db,
    deps: {
      db,
      listByPrefix: async (prefix) => rows.filter((row) => row.key.startsWith(prefix)),
      isSessionKnown: (id) => sessions.has(id),
      now,
    },
  };
}

test('the sweep deletes empty drafts and 14-day-old orphans of unknown sessions, keeps the rest', async () => {
  const now = 1_700_000_000_000;
  const rows = [
    { key: 'queue_draft_empty', value: { items: [], mode: 'manual' } },
    { key: 'queue_draft_oldorphan', value: { items: [{ id: 'a' }], mode: 'manual', savedAt: now - 15 * DRAFT_DAY_MS } },
    { key: 'queue_draft_young', value: { items: [{ id: 'b' }], mode: 'manual', savedAt: now - DRAFT_DAY_MS } },
    { key: 'queue_draft_known', value: { items: [{ id: 'c' }], mode: 'manual', savedAt: now - 30 * DRAFT_DAY_MS } },
    { key: 'memda_draft_emptytxt', value: { text: '', updatedAt: now - 30 * DRAFT_DAY_MS } },
    { key: 'memda_draft_oldtxt', value: { text: 'stale text', updatedAt: now - 15 * DRAFT_DAY_MS } },
  ];
  const store = Object.fromEntries(rows.map((row) => [row.key, row.value]));
  const { deps, db } = sweepDeps({ rows, store, sessions: new Set(['known']), now });
  const result = await queueDraftStore.sweepDrafts(deps);
  assert.deepEqual(result, { scanned: 6, deleted: 4, kept: 2 });
  for (const key of ['queue_draft_empty', 'queue_draft_oldorphan', 'memda_draft_emptytxt', 'memda_draft_oldtxt']) {
    assert.equal(db.store.has(key), false, `${key} must be swept`);
  }
  for (const key of ['queue_draft_young', 'queue_draft_known']) {
    assert.equal(db.store.has(key), true, `${key} must survive`);
  }
  assert.equal(db.calls.filter(([op]) => op === 'deleteSetting').length, 4);
});

test('tombstone: an empty Memda draft younger than 14 d is kept; an older one is swept; an empty queue draft goes at any age', async () => {
  const now = 1_700_000_000_000;
  const rows = [
    // A fresh tombstone (the DELETE write) is younger than DRAFT_ORPHAN_AGE_MS, so it survives — that is
    // the whole point of the tombstone: the row is still there to defeat a delayed stale save.
    { key: 'memda_draft_young_empty', value: { text: '', updatedAt: now - DRAFT_DAY_MS } },
    // Past 14 d the tombstone carries nothing worth keeping, so the sweep removes it.
    { key: 'memda_draft_old_empty', value: { text: '', updatedAt: now - 15 * DRAFT_DAY_MS } },
    // An empty QUEUE draft is the default already (GET returns the same shape), so it goes at any age.
    { key: 'queue_draft_fresh_empty', value: { items: [], mode: 'manual', savedAt: now } },
  ];
  const store = Object.fromEntries(rows.map((row) => [row.key, row.value]));
  const { deps, db } = sweepDeps({ rows, store, sessions: new Set(), now });
  const result = await queueDraftStore.sweepDrafts(deps);
  assert.deepEqual(result, { scanned: 3, deleted: 2, kept: 1 });
  assert.equal(db.store.has('memda_draft_young_empty'), true, 'a tombstone younger than 14 d survives');
  assert.equal(db.store.has('memda_draft_old_empty'), false, 'a tombstone older than 14 d is swept');
  assert.equal(db.store.has('queue_draft_fresh_empty'), false, 'an empty queue draft goes at any age');
});

test('a row that changed between the listing and the delete is kept', async () => {
  const now = 1_700_000_000_000;
  const listed = { key: 'queue_draft_racy', value: { items: [], mode: 'manual' } };
  const changed = { items: [{ id: 'fresh' }], mode: 'manual', savedAt: now };
  const { deps, db } = sweepDeps({ rows: [listed], store: { 'queue_draft_racy': changed }, now });
  const result = await queueDraftStore.sweepDrafts(deps);
  assert.deepEqual(result, { scanned: 1, deleted: 0, kept: 1 });
  assert.deepEqual(db.store.get('queue_draft_racy'), changed, 'the newer value is never deleted on the stale reading');
  assert.deepEqual(db.calls, []);
});

test('the sweep gate is due at most once per hour (fake clock) and the caller consults it', () => {
  const interval = queueDraftStore.DRAFT_SWEEP_INTERVAL_MS;
  assert.equal(interval, 3600 * 1000);
  assert.equal(queueDraftStore.draftSweepDue(0, interval - 1), false);
  assert.equal(queueDraftStore.draftSweepDue(0, interval), true);
  const t0 = 1_700_000_000_000;
  assert.equal(queueDraftStore.draftSweepDue(t0, t0 + interval - 1), false, 'a second call inside the hour is not due');
  assert.equal(queueDraftStore.draftSweepDue(t0, t0 + interval), true, 'an hour later it is due again');

  // The 30 s lifecycle tick consults the gate and owns its own timestamp (the `_leadPolicyDriftLastAt` idiom).
  const stateSync = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '27-state-sync.js'), 'utf8');
  assert.match(stateSync, /queueDraftStore\.draftSweepDue\(S\._draftSweepLastAt, Date\.now\(\)\)/);
  assert.match(stateSync, /S\._draftSweepLastAt = Date\.now\(\)/);
  assert.match(stateSync, /queueDraftStore\.sweepDrafts\(/);
  assert.match(stateSync, /S\.errorSink\.report\('queue-draft-sweep'/);
});
