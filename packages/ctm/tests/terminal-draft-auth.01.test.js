'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { webcrypto } = require('node:crypto');
const terminalChoiceActions = require('../public/m/private-terminal-choice-actions');
function extractMobileAppFunction(name, dependencies) {
  const source = fs.readFileSync(require.resolve('../public/m/app'), 'utf8');
  let start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} exists in the mobile app`);
  if (source.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
  const open = source.indexOf('{', start);
  let depth = 0, quote = '', escaped = false;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth += 1;
    else if (char === '}' && --depth === 0) {
      const implementation = source.slice(start, index + 1).replace(/^(async )?function [^(]+/, '$1function');
      return new Function('scope', `with (scope) { return (${implementation}); }`)(dependencies);
    }
  }
  assert.fail(`could not extract ${name}`);
}
function outboxIdbFixture(options = {}) {
  const rows = new Map();
  const txs = [];
  let opens = 0;
  let closes = 0;
  const idb = {
    open() {
      opens += 1;
      const req = {};
      queueMicrotask(() => {
        req.result = {
          objectStoreNames: { contains: () => true },
          close() { closes += 1; },
          transaction() {
            let completionScheduled = false;
            const complete = () => {
              if (options.holdWrite || options.holdRead || completionScheduled) return;
              completionScheduled = true;
              queueMicrotask(() => tx.oncomplete?.());
            };
            const tx = {
              error: null,
              objectStore() {
                return {
                  getAll() {
                    const request = {};
                    queueMicrotask(() => {
                      if (options.readError) { request.onerror?.(); return; }
                      request.result = [...rows.values()];
                      request.onsuccess?.();
                      complete();
                    });
                    return request;
                  },
                  clear() { rows.clear(); complete(); },
                  put(row) { rows.set(row.id, structuredClone(row)); complete(); },
                };
              },
              abort() { tx.onabort?.(); },
            };
            txs.push(tx);
            return tx;
          },
        };
        req.onsuccess?.();
      });
      return req;
    },
  };
  return { idb, rows, txs, opened: () => opens, closed: () => closes };
}
function loadOutboxPersistence() {
  return require('../public/m/outbox-persistence');
}
test('private terminal choice actions leave a superseded prompt untouched after enqueue', async () => {
  let prompt = { sessionId: 'session-A', fingerprint: 'prompt-A', generation: 3, actionKey: 'session-A:3:prompt-A' };
  let originCurrent = true;
  let choiceOperation = null;
  const writes = [];
  const statuses = [];
  let releaseEnqueue;
  let signalEnqueueStarted;
  let holdEnqueue = true;
  const enqueueStarted = new Promise((resolve) => { signalEnqueueStarted = resolve; });
  const actions = terminalChoiceActions.createPrivateTerminalChoiceActions({
    getCurrentChoice: () => prompt,
    captureOrigin: () => ({ lease: {}, view: {}, sessionId: prompt.sessionId, operation: {} }),
    originCurrent: () => originCurrent,
    markStarted: () => { choiceOperation = {}; return true; },
    getChoiceOperation: () => choiceOperation,
    enqueueRemoteAction: async (...args) => {
      writes.push(args);
      if (holdEnqueue) {
        holdEnqueue = false;
        signalEnqueueStarted();
        await new Promise((resolve) => { releaseEnqueue = resolve; });
      }
      return { id: 'queued-A' };
    },
    onQueued: () => statuses.push('queued'),
    onError: () => statuses.push('error'),
    onFinally: () => statuses.push('finally'),
  });
  const sending = actions.submitChoice({ value: 'one', label: 'One' });
  await enqueueStarted;
  prompt = { sessionId: 'session-A', fingerprint: 'prompt-B', generation: 4, actionKey: 'session-A:4:prompt-B' };
  releaseEnqueue();
  await sending;
  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].fingerprint, 'prompt-A');
  assert.equal(writes[0][1].generation, 3);
  assert.deepEqual(statuses, []);

  originCurrent = true;
  await actions.submitChoice({ value: 'two', label: 'Two' });
  assert.deepEqual(statuses, ['queued', 'finally'], 'the status callbacks run when the original prompt still owns completion');
});
test('actual phone free-text choice keeps its captured detail origin and pending answer through async replacement', async () => {
  const { createPrivateStateScope } = require('../public/js/private-state-scope');
  const { createMobilePrivateStateRuntime } = require('../public/m/private-state-runtime');
  const source = fs.readFileSync(require.resolve('../public/m/app'), 'utf8');
  let auth = { authenticated: true, source: 'device-token', deviceId: 'choice-origin-device-A', isLoopback: false, scopes: ['read', 'respond'] };
  const win = { location: { origin: 'https://choice-origin.test' }, crypto: webcrypto,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  const rawFetch = async (input) => ({ ok: true, json: async () => new URL(input, win.location.origin).pathname === '/api/auth/identity'
    ? { ok: true, auth, manifest: { ok: true, instanceId: 'choice-origin-instance', identity: { instanceId: 'choice-origin-instance' } } } : { auth } });
  const runtime = createMobilePrivateStateRuntime({ window: win, principalAccess: { getRawFetch: () => rawFetch }, scopeFactory: createPrivateStateScope });
  let lease = await runtime.prepare();
  const card = { id: 'choice-origin-session', agent: 'claude' };
  let choice = { sessionId: card.id, fingerprint: 'choice-fingerprint-A', generation: 11, actionKey: `${card.id}:11:choice-fingerprint-A`, kind: 'live', choice: { title: 'Answer this' } };
  const originalChoice = choice;
  let focusCalls = 0;
  const input = { value: '', focus() { focusCalls += 1; } };
  const state = { activeSession: card, detail: { sessionId: card.id, freeTextAnswer: null, choiceAction: {}, liveTail: { seq: 11 } }, composerAttachments: [] };
  const timerRecords = [], clearedTimers = [];
  let resubscribeCount = 0;
  const context = { state, window: win, String, Number, Math, detailWorkflowView: { lease, sessionId: card.id },
    CHOICE_STILL_WAITING_MS: 5000,
    get mobilePrivateLease() { return lease; }, privateLeaseCurrent: (candidate) => candidate === lease && runtime.isCurrent(candidate),
    currentRenderedTerminalChoice: () => choice, syncFreeTextAnswerHint() {}, $: () => input,
    choiceStillWaitingTimer: null, choiceStillWaitingSeq: 0,
    setTimeout(callback, delay) { timerRecords.push({ callback, delay }); return 0; },
    clearTimeout(handle) { clearedTimers.push(handle); },
    resubscribeTerminalTail() { resubscribeCount += 1; }, renderUnifiedTimeline() {} };
  context.captureDetailControlOrigin = extractMobileAppFunction('captureDetailControlOrigin', context);
  context.detailControlOriginCurrent = extractMobileAppFunction('detailControlOriginCurrent', context);
  context.beginFreeTextChoiceAnswer = extractMobileAppFunction('beginFreeTextChoiceAnswer', context);
  context.captureDetailWorkflowOrigin = extractMobileAppFunction('captureDetailWorkflowOrigin', context);
  context.detailWorkflowOriginCurrent = extractMobileAppFunction('detailWorkflowOriginCurrent', context);
  context.sendFreeTextChoiceAnswer = extractMobileAppFunction('sendFreeTextChoiceAnswer', context);
  context.submitDetailReply = extractMobileAppFunction('submitDetailReply', context);
  context.submitTerminalChoice = extractMobileAppFunction('submitTerminalChoice', context);
  context.terminalChoiceOutboxResultCurrent = extractMobileAppFunction('terminalChoiceOutboxResultCurrent', context);
  context.armChoiceStillWaitingTimer = extractMobileAppFunction('armChoiceStillWaitingTimer', context);
  context.clearChoiceStillWaitingTimer = extractMobileAppFunction('clearChoiceStillWaitingTimer', context);

  const writes = [], statusUpdates = [], composerStatuses = [];
  try {
    context.beginFreeTextChoiceAnswer('free', 'Chat about this', choice.fingerprint, choice.actionKey);
    assert.equal(state.detail.freeTextAnswer?.actionKey, choice.actionKey, 'an omitted generation derives the current question');
    state.detail.freeTextAnswer = null;
    context.beginFreeTextChoiceAnswer('free', 'Chat about this', choice.fingerprint, choice.actionKey, undefined);
    assert.equal(state.detail.freeTextAnswer?.actionKey, choice.actionKey, 'an explicit undefined generation derives the current question');
    state.detail.freeTextAnswer = null;
    context.beginFreeTextChoiceAnswer('free', 'Chat about this', choice.fingerprint, choice.actionKey, 0);
    assert.equal(state.detail.freeTextAnswer, null, 'an explicit zero generation cannot latch a positive-generation question');
    const focusBeforeStaleKey = focusCalls;
    context.beginFreeTextChoiceAnswer('free', 'Chat about this', choice.fingerprint, 'stale-action-key', choice.generation);
    assert.equal(state.detail.freeTextAnswer, null, 'a supplied stale action key cannot latch a free-text answer');
    assert.equal(focusCalls, focusBeforeStaleKey, 'a stale action does not move focus or show the free-text hint');
    context.beginFreeTextChoiceAnswer('free', 'Chat about this', choice.fingerprint, '', choice.generation);
    const pending = state.detail.freeTextAnswer;
    const originalView = context.detailWorkflowView;
    assert.ok(pending.origin, 'the real begin handler stores the genuine detail-control origin');
    assert.equal(pending.origin.lease, lease);
    assert.equal(pending.origin.view, context.detailWorkflowView);
    assert.equal(pending.generation, 11);
    assert.equal(pending.actionKey, choice.actionKey, 'fresh default arguments derive the canonical displayed action key');

    choice = { ...originalChoice, generation: 0, actionKey: `${card.id}:0:${originalChoice.fingerprint}` };
    context.beginFreeTextChoiceAnswer('free', 'Chat about this', choice.fingerprint, choice.actionKey, 0);
    assert.equal(state.detail.freeTextAnswer?.generation, 0, 'explicit zero remains valid for a generation-zero question');
    state.detail.freeTextAnswer = null;
    choice = originalChoice;

    let normalReplies = 0, composerClears = 0;
    const statusCountBeforeMismatch = composerStatuses.length;
    const rawDraft = 'preserve this mismatch answer';
    input.value = rawDraft;
    state.auth = auth;
    state.detail.freeTextAnswer = { ...pending, sessionId: 'different-session' };
    context.detailWorkflowAgentIdentity = (target) => String(target?.agent || '');
    context.getComposerText = (target) => String(target?.value || '');
    context.hideMobileSkillPicker = () => {};
    context.hideSendMenu = () => {};
    context.setComposerStatus = (...args) => composerStatuses.push(args);
    context.updateComposerState = () => {};
    context.buildComposerTransportText = (text) => text;
    context.isDeferredRestoreSession = () => false;
    context.enqueueDetailReply = async () => { normalReplies += 1; return { id: 'unexpected-normal-reply' }; };
    context.clearSubmittedDetailComposer = () => { composerClears += 1; };
    const submitMismatch = context.submitDetailReply({ preventDefault() {} });
    await submitMismatch;
    assert.equal(normalReplies, 0, 'a mismatched latched answer is consumed and cannot fall through to a normal reply');
    assert.equal(composerClears, 0);
    assert.equal(input.value, rawDraft, 'the user draft remains intact on a stale free-text latch');
    assert.equal(state.detail.freeTextAnswer.sessionId, 'different-session');
    assert.equal(composerStatuses.length, statusCountBeforeMismatch);
    input.value = '';
    state.detail.freeTextAnswer = pending;

    let releaseWrite = null, enterWrite = null, writeGate = null, rejectEnqueue = false;
    const actions = terminalChoiceActions.createPrivateTerminalChoiceActions({
      getCurrentChoice: () => choice,
      captureOrigin: () => context.captureDetailControlOrigin(card),
      originCurrent: (origin) => context.detailControlOriginCurrent(origin),
      getChoiceOperation: () => state.detail.choiceAction,
      getPendingAnswer: () => state.detail.freeTextAnswer,
      markStarted: () => { state.detail.choiceAction = {}; return true; },
      enqueueRemoteAction: async (...args) => {
        writes.push(args);
        enterWrite();
        await writeGate;
        if (rejectEnqueue) throw new Error('controlled enqueue failure');
        return { id: 'choice-pending-write' };
      },
      onQueued: () => statusUpdates.push('queued'),
      onError: () => statusUpdates.push('error'),
      onFinally: () => statusUpdates.push('finally'),
    });
    context.privateTerminalChoiceActions = actions;
    context.hideMobileSkillPicker = () => {};
    context.hideSendMenu = () => {};
    writeGate = Promise.resolve();
    enterWrite = () => {};
    const writesBeforeExplicitZero = writes.length;
    const actionBeforeExplicitZero = state.detail.choiceAction;
    const staleZero = await context.submitTerminalChoice('1', 'One', choice.fingerprint, choice.actionKey, 0);
    assert.equal(staleZero.consumed, false);
    assert.equal(writes.length, writesBeforeExplicitZero, 'explicit zero cannot enqueue against the positive-generation question');
    assert.equal(state.detail.choiceAction, actionBeforeExplicitZero, 'stale zero is rejected before marking the action started');

    await context.submitTerminalChoice('1', 'One', choice.fingerprint, choice.actionKey);
    assert.equal(writes.at(-1)[1].generation, 11, 'omitted wrapper generation uses the current positive generation');
    await context.submitTerminalChoice('1', 'One', choice.fingerprint, choice.actionKey, undefined);
    assert.equal(writes.at(-1)[1].generation, 11, 'explicit undefined wrapper generation uses the current positive generation');

    choice = { ...originalChoice, generation: 0, actionKey: `${card.id}:0:${originalChoice.fingerprint}` };
    state.detail.choiceAction = {};
    await context.submitTerminalChoice('1', 'One', choice.fingerprint, choice.actionKey, 0);
    assert.equal(writes.at(-1)[1].generation, undefined, 'current generation zero is valid and omitted from the body');
    choice = originalChoice;
    statusUpdates.length = 0;
    state.detail.choiceAction = {};

    for (const change of ['pending-replaced', 'same-session-view-reopened', 'question-replaced', 'pending-cancelled']) {
      context.detailWorkflowView = originalView;
      choice = originalChoice;
      state.detail.freeTextAnswer = pending;
      writeGate = new Promise((resolve) => { releaseWrite = resolve; });
      rejectEnqueue = change === 'question-replaced' || change === 'pending-cancelled';
      const entered = new Promise((resolve) => { enterWrite = resolve; });
      const sending = actions.sendFreeText({ pending, text: `captured ${change}` });
      await entered;
      const body = writes.at(-1)[1];
      assert.equal(body.session_id, card.id);
      assert.equal(body.fingerprint, choice.fingerprint);
      assert.equal(body.generation, 11);
      assert.equal(body.text, `captured ${change}`);
      if (change === 'pending-replaced') state.detail.freeTextAnswer = { ...pending, value: 'new-answer' };
      if (change === 'same-session-view-reopened') context.detailWorkflowView = { lease, sessionId: card.id };
      if (change === 'question-replaced') choice = { ...originalChoice, fingerprint: 'choice-fingerprint-B', generation: 12,
        actionKey: `${card.id}:12:choice-fingerprint-B`, choice: { title: 'Question B' } };
      if (change === 'pending-cancelled') state.detail.freeTextAnswer = null;
      releaseWrite();
      const result = await sending;
      assert.equal(result.consumed, false, `${change} cannot consume a stale pending answer`);
      assert.deepEqual(statusUpdates, [], `${change} cannot publish completion into the replacement state`);
      context.detailWorkflowView = originalView;
    }

    const writesBeforeMissingOrigin = writes.length;
    const missingOrigin = { ...pending, origin: null };
    state.detail.freeTextAnswer = missingOrigin;
    const missing = await actions.sendFreeText({ pending: missingOrigin, text: 'must stay a draft' });
    assert.equal(missing.consumed, false);
    assert.equal(writes.length, writesBeforeMissingOrigin, 'legacy pending answers without their captured origin are never adopted');

    state.detail.freeTextAnswer = pending;
    const matchingEntry = { sessionId: card.id, actionKey: choice.actionKey, body: { session_id: card.id, fingerprint: choice.fingerprint, generation: choice.generation } };
    assert.equal(context.terminalChoiceOutboxResultCurrent(matchingEntry), true, 'a newly opened matching question may reconcile its receipt');

    const timerChoiceA = choice;
    state.detail.choiceAction = { sentKey: timerChoiceA.actionKey };
    context.armChoiceStillWaitingTimer(timerChoiceA.actionKey, 11);
    const oldTimer = timerRecords.at(-1);
    assert.equal(context.choiceStillWaitingTimer, 0, 'timer handle zero remains a valid owned handle');
    choice = { sessionId: card.id, fingerprint: 'choice-fingerprint-timer-B', generation: 12,
      actionKey: `${card.id}:12:choice-fingerprint-timer-B`, kind: 'live', choice: { title: 'Timer B' } };
    context.detailWorkflowView = { lease, sessionId: card.id };
    state.detail.choiceAction = { sentKey: choice.actionKey };
    state.detail.liveTail.seq = 12;
    context.armChoiceStillWaitingTimer(choice.actionKey, 12);
    const newTimerHandle = context.choiceStillWaitingTimer;
    const newTimer = timerRecords.at(-1);
    assert.equal(oldTimer.callback === newTimer.callback, false, 'reused numeric handles still identify distinct callbacks');
    assert.equal(clearedTimers[0], 0, 'clearing explicitly clears a zero-valued timer handle');
    oldTimer.callback();
    assert.equal(context.choiceStillWaitingTimer, newTimerHandle, 'an old callback cannot clear the replacement timer even when handles compare equal');
    assert.equal(resubscribeCount, 0, 'an old callback cannot resubscribe the replacement question');
    newTimer.callback();
    assert.equal(context.choiceStillWaitingTimer, null);
    assert.equal(state.detail.choiceAction.stillWaitingKey, choice.actionKey);
    assert.equal(resubscribeCount, 1);

    context.detailWorkflowView = null;
    assert.equal(context.terminalChoiceOutboxResultCurrent(matchingEntry), false, 'a closed detail view cannot receive a choice result');

    const authA = auth;
    const leaseA = lease;
    const cardB = { id: 'choice-origin-session-B', agent: 'claude' };
    state.activeSession = card;
    state.detail.sessionId = card.id;
    state.detail.freeTextAnswer = pending;
    context.detailWorkflowView = originalView;
    choice = originalChoice;
    writeGate = new Promise((resolve) => { releaseWrite = resolve; });
    const enteredRetirement = new Promise((resolve) => { enterWrite = resolve; });
    const retiringA = actions.sendFreeText({ pending, text: 'captured before A retirement' });
    await enteredRetirement;
    runtime.invalidate();
    auth = { ...authA, deviceId: 'choice-origin-device-B' };
    lease = await runtime.prepare();
    state.activeSession = cardB;
    state.detail.sessionId = cardB.id;
    state.detail.freeTextAnswer = null;
    context.detailWorkflowView = { lease, sessionId: cardB.id };
    choice = { sessionId: cardB.id, fingerprint: 'choice-fingerprint-B', generation: 12,
      actionKey: `${cardB.id}:12:choice-fingerprint-B`, kind: 'live', choice: { title: 'B question' } };
    releaseWrite();
    const retired = await retiringA;
    assert.equal(retired.consumed, false, 'A completion stays inert after A retirement and B preparation');
    assert.equal(writes.at(-1)[1].session_id, card.id, 'the captured request never retargets B');
    assert.equal(writes.at(-1)[1].generation, 11);
    assert.deepEqual(statusUpdates, [], 'retired A does not publish a queued status into prepared B');
    assert.notEqual(lease, leaseA);
    assert.equal(context.terminalChoiceOutboxResultCurrent(matchingEntry), false, 'a retired A receipt cannot project into prepared B');
  } finally { runtime.invalidate(); }
});
test('mobile outbox persistence construction has no IndexedDB effects', () => {
  const persistence = loadOutboxPersistence();
  let reads = 0;
  const fixture = outboxIdbFixture();
  const store = persistence.createOutboxPersistence({
    getIndexedDB: () => { reads += 1; return fixture.idb; },
    dbName: 'ctm-mobile-outbox', version: 1, storeName: 'remoteOutbox',
    normalizeEntry: (entry) => entry,
  });
  assert.equal(reads, 0);
  assert.equal(fixture.opened(), 0);
  store.dispose();
});
test('mobile private runtime keeps storage lazy and binds scoped storage to its captured lease', async () => {
  const { createPrivateStateScope } = require('../public/js/private-state-scope');
  const { createMobilePrivateStateRuntime } = require('../public/m/private-state-runtime');
  const auth = { authenticated: true, source: 'device-token', deviceId: 'private-runtime-device', isLoopback: false };
  const written = new Map();
  let localStorageReads = 0;
  const win = {
    location: { origin: 'https://phone.example.test' },
    crypto: webcrypto,
    get localStorage() {
      localStorageReads += 1;
      return {
        getItem: (key) => written.get(key) ?? null,
        setItem: (key, value) => written.set(key, String(value)),
        removeItem: (key) => written.delete(key),
      };
    },
  };
  const rawFetch = async (path) => ({
    ok: true,
    json: async () => path === '/api/auth/identity'
      ? { ok: true, auth, manifest: { ok: true, instanceId: 'runtime-instance', identity: { instanceId: 'runtime-instance' } } }
      : { auth },
  });
  const runtime = createMobilePrivateStateRuntime({
    window: win,
    principalAccess: { getRawFetch: () => rawFetch },
    scopeFactory: createPrivateStateScope,
  });

  assert.equal(localStorageReads, 0);
  const lease = await runtime.prepare();
  assert.ok(lease);
  assert.equal(localStorageReads, 0);
  const scopedStorage = runtime.storageFor(lease);
  scopedStorage.setItem('sessionSnapshot.v1', 'private-value');
  assert.equal(localStorageReads, 1);
  assert.equal(written.size, 1);
  assert.match([...written.keys()][0], /^ctm\.private\.v1\.[a-f0-9]{64}\.sessionSnapshot%2Ev1$/);
  assert.match(runtime.databaseName('ctm-mobile-outbox', lease), /^ctm-private-v1-[a-f0-9]{64}-ctm-mobile-outbox$/);
  assert.equal(runtime.matchesAuth(auth, lease), true);
  assert.equal(runtime.matchesInstance('runtime-instance', lease), true);
  assert.match(runtime.continuityKey(lease), /^[a-f0-9]{64}$/);

  runtime.invalidate();
  assert.equal(runtime.isCurrent(lease), false);
  assert.equal(scopedStorage.getItem('sessionSnapshot.v1'), null);
  assert.equal(written.size, 1, 'invalidation must preserve saved namespace bytes');
});
test('phone activation completion cannot clear or render a replacement private detail view', async () => {
  const { createPrivateStateScope } = require('../public/js/private-state-scope');
  const { createMobilePrivateStateRuntime } = require('../public/m/private-state-runtime');
  const { createMobilePrivateApi } = require('../public/m/private-api');
  const { extractFunctionSource } = require('./helpers/source-slice');
  const source = fs.readFileSync(require.resolve('../public/m/app'), 'utf8');
  const authA = { authenticated: true, source: 'device-token', deviceId: 'control-device-A', isLoopback: false, scopes: ['read', 'create'] };
  const authB = { ...authA, deviceId: 'control-device-B' };
  let auth = authA, lease = null, ready = false, releaseRefresh, refreshEntered;
  const started = new Promise((resolve) => { refreshEntered = resolve; });
  const heldRefresh = new Promise((resolve) => { releaseRefresh = resolve; });
  const requests = [], statuses = [], rendered = [];
  let wakeToasts = 0;
  const win = { location: { origin: 'https://phone-control.test' }, crypto: webcrypto,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  const rawFetch = async (input, options = {}) => {
    const url = new URL(input, win.location.origin);
    let body;
    if (url.pathname === '/api/auth/identity') body = { ok: true, auth, manifest: { ok: true, instanceId: 'phone-control-instance', identity: { instanceId: 'phone-control-instance' } } };
    else if (url.pathname === '/api/remote/messages') {
      const request = JSON.parse(options.body);
      requests.push({ actor: auth.deviceId, request });
      body = { result: { result: { status: 'live' } } };
    } else throw new Error(`unexpected private API path ${url.pathname}`);
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const runtime = createMobilePrivateStateRuntime({ window: win, principalAccess: { getRawFetch: () => rawFetch }, scopeFactory: createPrivateStateScope });
  const scopeChanged = () => Object.assign(new Error('private_scope_changed'), { code: 'private_scope_changed' });
  const privateLeaseCurrent = (candidate) => Boolean(ready && candidate === lease && runtime.isCurrent(candidate));
  const api = createMobilePrivateApi({ window: win, getLease: () => lease, getRuntime: () => runtime, isReady: () => ready,
    privateLeaseCurrent, invalidate: () => runtime.invalidate(), privateRequestControllers: new Set(),
    getRawPrincipalFetch: () => rawFetch, getFetch: () => rawFetch, privateScopeChangedError: scopeChanged,
    responseErrorMessage: (_body, fallback) => fallback, parseRetryAfterMs: () => 0, handleMobileAuthError() {} });
  const cardA = { id: 'control-session-A' }, cardB = { id: 'control-session-B' };
  const state = { auth: authA, activeSession: cardA, detail: { sessionId: cardA.id }, controlSending: false };
  const context = { state, window: win, String, Error, URL, Response,
    get mobilePrivateLease() { return lease; }, get mobilePrivateReady() { return ready; },
    privateLeaseCurrent, detailWorkflowView: null,
    computerLabel: () => 'this computer', // The activate line names the computer; no box facts in this harness
    detailActivateTarget: (card) => ({ canActivate: true, ctmSessionId: card.id }),
    phonePolicy: { phoneCan: () => true, phoneScopeHint: (scope) => `needs ${scope}` },
    sendRemoteMessage: (type, body) => api.request('/api/remote/messages', { method: 'POST', body: { type, body } }),
    refresh: async () => { refreshEntered(); return heldRefresh; },
    findSession: (id) => id === cardB.id ? cardB : cardA,
    hideMobileSkillPicker() {}, hideSendMenu() {}, updateComposerState() {},
    renderDetailControls: (card) => rendered.push({ active: state.activeSession?.id, card: card?.id }),
    setControlStatus: (text, kind) => statuses.push({ active: state.activeSession?.id, text, kind }),
    remoteSendErrorMessage: (error) => error.message,
    toast() { wakeToasts += 1; },
  };
  const extract = (name) => new Function('scope', `with (scope) { return (${extractFunctionSource(source, name).text}); }`)(context);
  context.captureDetailControlOrigin = extract('captureDetailControlOrigin');
  context.detailControlOriginCurrent = extract('detailControlOriginCurrent');
  context.activateDeferredSessionFlow = extract('activateDeferredSessionFlow');
  context.privateScopeChangedError = scopeChanged;
  const runtimePrepare = async (nextAuth) => {
    auth = nextAuth; state.auth = nextAuth;
    lease = await runtime.prepare(); ready = Boolean(lease); assert.ok(lease);
    return lease;
  };
  try {
    await runtimePrepare(authA);
    context.detailWorkflowView = { lease, sessionId: cardA.id };
    const activation = extract('activateDetailSession');
    const original = activation();
    await started;
    assert.equal(requests[0].actor, authA.deviceId, 'A activation used A private API authority');
    runtime.invalidate(); ready = false;
    await runtimePrepare(authB);
    state.activeSession = cardB; state.detail.sessionId = cardB.id;
    context.detailWorkflowView = { lease, sessionId: cardB.id };
    state.controlSending = true;
    const bStatus = { text: 'B remains active', kind: 'ok' };
    statuses.push({ active: cardB.id, ...bStatus });
    const bRenderCount = rendered.length;
    releaseRefresh();
    await original;
    assert.equal(state.controlSending, true, 'A finalizer must not clear B control busy ownership');
    assert.deepEqual(statuses.at(-1), { active: cardB.id, ...bStatus }, 'A finalizer must not write status into B');
    assert.equal(rendered.length, bRenderCount, 'A finalizer must not render B detail controls');

    let releaseWake, wakeEntered;
    const wakeGate = new Promise((resolve) => { releaseWake = resolve; });
    const wakeStarted = new Promise((resolve) => { wakeEntered = resolve; });
    context.refresh = async () => { wakeEntered(); return wakeGate; };
    const waking = extract('wakeMobileSessionById')(cardB.id);
    await wakeStarted;
    runtime.invalidate(); ready = false;
    await runtimePrepare(authB);
    releaseWake();
    await assert.rejects(waking, /private_scope_changed/);
    assert.equal(wakeToasts, 0, 'a wake completion from the retired lease cannot toast under B');
  } finally { runtime.invalidate(); }
});
test('phone detail control origin follows the exact private lease and view lifetime', async () => {
  const { createPrivateStateScope } = require('../public/js/private-state-scope');
  const { createMobilePrivateStateRuntime } = require('../public/m/private-state-runtime');
  const { extractFunctionSource } = require('./helpers/source-slice');
  const source = fs.readFileSync(require.resolve('../public/m/app'), 'utf8');
  const auth = { authenticated: true, source: 'device-token', deviceId: 'control-origin-device', isLoopback: false };
  const win = { location: { origin: 'https://phone-control-origin.test' }, crypto: webcrypto,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  const rawFetch = async (input) => ({ ok: true, json: async () => new URL(input, win.location.origin).pathname === '/api/auth/identity'
    ? { ok: true, auth, manifest: { ok: true, instanceId: 'phone-control-origin-instance', identity: { instanceId: 'phone-control-origin-instance' } } } : { auth } });
  const runtime = createMobilePrivateStateRuntime({ window: win, principalAccess: { getRawFetch: () => rawFetch }, scopeFactory: createPrivateStateScope });
  const lease = await runtime.prepare();
  const state = { activeSession: { id: 'origin-A' }, detail: { sessionId: 'origin-A' }, controlSending: false, workflowRoute: { pending: null } };
  const context = { state, get mobilePrivateLease() { return lease; }, privateLeaseCurrent: (candidate) => candidate === lease && runtime.isCurrent(candidate),
    detailWorkflowView: { lease, sessionId: 'origin-A' }, updateComposerState() {}, closeWorkflowRouteSheet() {} };
  const extract = (name) => new Function('scope', `with (scope) { return (${extractFunctionSource(source, name).text}); }`)(context);
  const capture = extract('captureDetailControlOrigin');
  const current = extract('detailControlOriginCurrent');
  const retire = extract('retireDetailWorkflowView');
  try {
    const originalView = context.detailWorkflowView;
    const original = capture(state.activeSession);
    assert.ok(original);
    originalView.controlOperation = original.operation;
    assert.equal(current(original, true), true);
    originalView.controlOperation = {};
    assert.equal(current(original, true), false, 'an older control operation cannot claim the latest view owner');
    originalView.controlOperation = original.operation;

    state.activeSession = { id: 'origin-B' }; state.detail.sessionId = 'origin-B';
    context.detailWorkflowView = { lease, sessionId: 'origin-B' };
    assert.equal(current(original, true), false, 'same-lease navigation to another session retires A controls');

    state.activeSession = { id: 'origin-A' }; state.detail.sessionId = 'origin-A';
    context.detailWorkflowView = { lease, sessionId: 'origin-A' };
    assert.equal(current(original, true), false, 'same-ID close/reopen creates a new view lifetime');
    const reopened = capture({ id: 'origin-A' });
    assert.ok(reopened);
    state.activeSession = { id: 'origin-A', hydrated: true };
    assert.equal(current(reopened), true, 'same-view card hydration is allowed by stable session identity');

    reopened.view.controlOperation = reopened.operation;
    state.controlSending = true;
    assert.equal(retire(reopened.view), true);
    assert.equal(reopened.view.controlOperation, null);
    assert.equal(state.controlSending, false, 'retiring the exact view releases its local control busy state');
    context.detailWorkflowView = { lease, sessionId: 'origin-A' };
    assert.equal(current(reopened, true), false);
  } finally { runtime.invalidate(); }
});
test('phone activation reply keeps its exact captured workflow origin across refresh hydration', async () => {
  const { createPrivateStateScope } = require('../public/js/private-state-scope');
  const { createMobilePrivateStateRuntime } = require('../public/m/private-state-runtime');
  const { createMobilePrivateApi } = require('../public/m/private-api');
  const { extractFunctionSource } = require('./helpers/source-slice');
  const source = fs.readFileSync(require.resolve('../public/m/app'), 'utf8');
  const auth = { authenticated: true, source: 'device-token', deviceId: 'activation-reply-device', isLoopback: false, scopes: ['read', 'create'] };
  let lease = null, ready = false, currentInput;
  let releaseRefresh, refreshEntered;
  let started = new Promise((resolve) => { refreshEntered = resolve; });
  let heldRefresh = new Promise((resolve) => { releaseRefresh = resolve; });
  const requests = [], appended = [], statuses = [];
  const win = { location: { origin: 'https://phone-activation-reply.test' }, crypto: webcrypto,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  const rawFetch = async (input, options = {}) => {
    const url = new URL(input, win.location.origin);
    if (url.pathname === '/api/auth/identity') return new Response(JSON.stringify({ ok: true, auth, manifest: { ok: true, instanceId: 'activation-reply-instance', identity: { instanceId: 'activation-reply-instance' } } }), { status: 200 });
    if (url.pathname === '/api/remote/messages') {
      requests.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ result: { result: { status: 'live' } } }), { status: 200 });
    }
    throw new Error(`unexpected private API path ${url.pathname}`);
  };
  const runtime = createMobilePrivateStateRuntime({ window: win, principalAccess: { getRawFetch: () => rawFetch }, scopeFactory: createPrivateStateScope });
  const privateLeaseCurrent = (candidate) => Boolean(ready && candidate === lease && runtime.isCurrent(candidate));
  const api = createMobilePrivateApi({ window: win, getLease: () => lease, getRuntime: () => runtime, isReady: () => ready,
    privateLeaseCurrent, invalidate: () => runtime.invalidate(), privateRequestControllers: new Set(),
    getRawPrincipalFetch: () => rawFetch, getFetch: () => rawFetch,
    privateScopeChangedError: () => Object.assign(new Error('private_scope_changed'), { code: 'private_scope_changed' }),
    responseErrorMessage: (_body, fallback) => fallback, parseRetryAfterMs: () => 0, handleMobileAuthError() {} });
  lease = await runtime.prepare(); ready = true;
  const card = { id: 'activation-reply-session', agent: 'claude' };
  const input = { value: 'captured prompt' };
  currentInput = input;
  const state = { auth, activeSession: card, detail: { sessionId: card.id }, composerAttachments: [], promptHistory: { index: 0, draft: '' } };
  const context = { state, window: win, String, Error, URL, Response,
    get mobilePrivateLease() { return lease; }, privateLeaseCurrent,
    detailWorkflowView: { lease, sessionId: card.id, agent: 'claude' },
    computerLabel: () => 'this computer', // The activating line names the computer; no box facts in this harness
    detailActivateTarget: (target) => ({ canActivate: true, ctmSessionId: target.id }),
    phonePolicy: { phoneCan: () => true, phoneScopeHint: (scope) => `needs ${scope}` }, remoteMessageId: () => 'phone_activation_reply_1',
    sendRemoteMessage: (type, body) => api.request('/api/remote/messages', { method: 'POST', body: { type, body } }),
    refresh: async () => { refreshEntered(); await heldRefresh; state.activeSession = { ...state.activeSession, hydrated: true }; },
    getComposerText: (target) => target?.value || '', $: (id) => id === 'detail-input' ? currentInput : null,
    getElementById: (id) => id === 'detail-input' ? currentInput : null,
    clearSubmittedDetailComposer: null, composerSnapshotStillCurrent: null,
    appendStreamEvent: (event) => appended.push(event), setComposerStatus: (text, kind) => statuses.push({ text, kind }),
    updateComposerState() {}, remoteSendErrorMessage: (error) => error.message,
    setComposerText: (value, options) => { (options?.input || currentInput).value = value; },
    updatePromptHistoryStrip() {}, autoSizeComposer() {}, clearComposerAttachments: () => { state.composerAttachments = []; },
    detailWorkflowAgentIdentity: (target) => String(target?.agent || ''), isNativeMemdaSession: () => false,
  };
  const extract = (name) => new Function('scope', `with (scope) { return (${extractFunctionSource(source, name).text}); }`)(context);
  context.captureDetailControlOrigin = extract('captureDetailControlOrigin');
  context.detailControlOriginCurrent = extract('detailControlOriginCurrent');
  context.captureDetailWorkflowOrigin = extract('captureDetailWorkflowOrigin');
  context.detailWorkflowOriginCurrent = extract('detailWorkflowOriginCurrent');
  context.activateDeferredSessionFlow = extract('activateDeferredSessionFlow');
  context.clearSubmittedDetailComposer = extract('clearSubmittedDetailComposer');
  context.composerSnapshotStillCurrent = extract('composerSnapshotStillCurrent');
  context.privateScopeChangedError = () => Object.assign(new Error('private_scope_changed'), { code: 'private_scope_changed' });
  const sendReply = extract('submitDetailReplyViaActivation');
  const snapshot = { card, rawDraft: input.value, attachments: [] };
  const origin = context.captureDetailWorkflowOrigin(card, input, snapshot, 'captured prompt');
  const reply = sendReply(card, 'captured prompt', input, snapshot, origin);
  try {
    await started;
    assert.equal(requests[0].type, 'session.activate');
    assert.equal(requests[0].body.pending_text, 'captured prompt');
    releaseRefresh();
    await reply;
    assert.equal(appended.length, 1);
    assert.equal(appended[0].text, 'captured prompt');
    assert.equal(input.value, '', 'the unchanged captured draft clears after same-view card hydration');
    assert.equal(statuses.at(-1).kind, 'ok');

    for (const change of ['draft', 'input', 'attachments', 'actor']) {
      input.value = `captured ${change}`;
      currentInput = input;
      state.activeSession = { ...card };
      state.detail.sessionId = card.id;
      state.composerAttachments = [];
      context.detailWorkflowView = { lease, sessionId: card.id, agent: 'claude' };
      const attachments = state.composerAttachments.slice();
      const captured = { card: state.activeSession, rawDraft: input.value, attachments };
      const workflowOrigin = context.captureDetailWorkflowOrigin(state.activeSession, input, captured, input.value);
      let releaseCase, enterCase;
      const caseRefresh = new Promise((resolve) => { releaseCase = resolve; });
      const caseStarted = new Promise((resolve) => { enterCase = resolve; });
      started = caseStarted;
      heldRefresh = caseRefresh;
      refreshEntered = enterCase;
      context.refresh = async () => { refreshEntered(); return heldRefresh; };
      const priorAppends = appended.length;
      const pending = sendReply(state.activeSession, captured.rawDraft, input, captured, workflowOrigin);
      await caseStarted;
      if (change === 'draft') input.value = 'B edited draft';
      if (change === 'input') currentInput = { value: 'B replacement input' };
      if (change === 'attachments') state.composerAttachments.push({ id: 'B-attachment' });
      if (change === 'actor') state.activeSession = { ...state.activeSession, agent: 'codex' };
      const inputBeforeCompletion = input.value;
      const renderedInputBeforeCompletion = currentInput;
      const attachmentsBeforeCompletion = state.composerAttachments.slice();
      const statusCountAfterStart = statuses.length;
      releaseCase();
      await pending;
      assert.equal(appended.length, priorAppends, `${change} change blocks the stale optimistic append`);
      assert.equal(statuses.length, statusCountAfterStart, `${change} change blocks the stale completion status`);
      assert.equal(input.value, inputBeforeCompletion, `${change} completion leaves the captured input contents untouched`);
      assert.equal(currentInput, renderedInputBeforeCompletion, `${change} completion leaves the current input reference untouched`);
      assert.deepEqual(state.composerAttachments, attachmentsBeforeCompletion, `${change} completion leaves current attachments untouched`);
    }
  } finally { runtime.invalidate(); }
});
test('phone approval, cancel, and resume finalizers cannot publish into a replacement detail view', async () => {
  const { createPrivateStateScope } = require('../public/js/private-state-scope');
  const { createMobilePrivateStateRuntime } = require('../public/m/private-state-runtime');
  const { extractFunctionSource } = require('./helpers/source-slice');
  const source = fs.readFileSync(require.resolve('../public/m/app'), 'utf8');
  const auth = { authenticated: true, source: 'device-token', deviceId: 'control-finalizer-device', isLoopback: false, scopes: ['read', 'respond', 'create'] };
  const win = { location: { origin: 'https://phone-control-finalizer.test' }, crypto: webcrypto,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  const rawFetch = async (input) => ({ ok: true, json: async () => new URL(input, win.location.origin).pathname === '/api/auth/identity'
    ? { ok: true, auth, manifest: { ok: true, instanceId: 'phone-control-finalizer-instance', identity: { instanceId: 'phone-control-finalizer-instance' } } } : { auth } });
  const runtime = createMobilePrivateStateRuntime({ window: win, principalAccess: { getRawFetch: () => rawFetch }, scopeFactory: createPrivateStateScope });
  const lease = await runtime.prepare();
  const cardA = { id: 'control-finalizer-A', wait: { kind: 'approval', approval: { requestId: 'approval-A' } } };
  const state = { auth, activeSession: cardA, detail: { sessionId: cardA.id }, controlSending: false, workflowRoute: { pending: null }, approvalSheet: null };
  let requireConfirmation = true, releaseConfirmation, confirmationEntered, releaseAction, actionEntered, refreshCalls = 0;
  const confirmationGate = new Promise((resolve) => { releaseConfirmation = resolve; });
  const actionGate = new Promise((resolve, reject) => { releaseAction = { resolve, reject }; });
  const confirmationStarted = new Promise((resolve) => { confirmationEntered = resolve; });
  const remoteActionStarted = new Promise((resolve) => { actionEntered = resolve; });
  const writes = [], statuses = [], controlRenders = [];
  win.CTMMobileCommandOutcomePolicy = require('../public/m/command-outcome-policy');
  const context = { state, window: win, deliveryCopy: (stage, target, opts) => require('../public/m/delivery-status-copy').line(stage, target, opts), deliveryTarget: () => ({ box: '', hub: '', local: true }), get mobilePrivateLease() { return lease; }, privateLeaseCurrent: (candidate) => candidate === lease && runtime.isCurrent(candidate),
    detailWorkflowView: { lease, sessionId: cardA.id },
    captureDetailControlOrigin: null, detailControlOriginCurrent: null,
    cardWait: (card) => card?.wait || null, findSession: (id) => state.activeSession?.id === id ? state.activeSession : null,
    needsPhoneStepUp: () => requireConfirmation, isOwnerIntent: () => false,
    withStepUp: async ({ action }) => { if (requireConfirmation) { confirmationEntered(); await confirmationGate; } return action(); },
    enqueueRemoteAction: async (...args) => { writes.push(args); actionEntered(); return actionGate; },
    api: async () => { actionEntered(); return actionGate; }, refresh: async () => { refreshCalls += 1; },
    detailResumeTarget: (card) => ({ canResume: true, ctmSessionId: card.id, title: card.title || 'A' }),
    detailActivateTarget: (card) => ({ canActivate: true, ctmSessionId: card.id }), phonePolicy: { phoneCan: () => true, phoneScopeHint: (scope) => `needs ${scope}` },
    hideSendMenu() {}, hideMobileSkillPicker() {}, hideMobileSkillPicker() {},
    renderDetailAlert() {}, renderApprovalRequestSheet() {}, renderDetailControls: (card) => controlRenders.push(card?.id),
    setControlStatus: (text, kind) => statuses.push({ sessionId: state.activeSession?.id, text, kind }),
    updateComposerState() {}, remoteSendErrorMessage: (error) => error.message,
    isNativeMemdaSession: () => false, compactPath: (path) => path,
    toast() {}, openDetail() {}, privateScopeChangedError: () => Object.assign(new Error('scope changed'), { code: 'private_scope_changed' }),
  };
  const extract = (name) => new Function('scope', `with (scope) { return (${extractFunctionSource(source, name).text}); }`)(context);
  context.captureDetailControlOrigin = extract('captureDetailControlOrigin');
  context.detailControlOriginCurrent = extract('detailControlOriginCurrent');
  const approve = extract('sendApprovalResponse');
  const cancel = extract('sendEscapeToSession');
  const resume = extract('resumeDetailSession');
  const retire = extract('retireDetailWorkflowView');
  const replaceView = (id) => {
    const card = { id };
    state.activeSession = card; state.detail.sessionId = id;
    context.detailWorkflowView = { lease, sessionId: id };
    state.controlSending = true;
  };
  try {
    // approval.respond is one tap — no passkey step-up sits between the
    // tap and the send, so the approval path must never open the confirmation sheet.
    const steppedUp = context.withStepUp;
    context.withStepUp = async () => { throw new Error('approval must not request step-up'); };
    // An approval with no server request id is never sent (answer it on the Mac).
    const unanswerable = { id: 'control-finalizer-no-request', wait: { kind: 'approval', approval: {} } };
    state.activeSession = unanswerable; state.detail.sessionId = unanswerable.id; context.detailWorkflowView = { lease, sessionId: unanswerable.id };
    await approve('approve');
    assert.deepEqual(writes, [], 'an approval without wait.approval.requestId is never sent');
    state.activeSession = cardA; state.detail.sessionId = cardA.id; context.detailWorkflowView = { lease, sessionId: cardA.id };

    requireConfirmation = false;
    const currentCard = { id: 'control-finalizer-approval', wait: { kind: 'approval', approval: { requestId: 'approval-current' } } };
    state.activeSession = currentCard; state.detail.sessionId = currentCard.id; context.detailWorkflowView = { lease, sessionId: currentCard.id };
    const approvalOperation = approve('approve');
    await Promise.race([remoteActionStarted, approvalOperation.then(() => { throw new Error('Approval ended before reaching the outbox'); })]);
    replaceView('control-finalizer-B');
    const bBusy = state.controlSending;
    const bStatusCount = statuses.length;
    releaseAction.resolve({ ok: true });
    await approvalOperation;
    assert.equal(state.controlSending, bBusy, 'A approval finalizer preserves B busy ownership');
    assert.equal(statuses.length, bStatusCount, 'A approval result leaves B status untouched');
    assert.equal(writes.length, 1, 'one tap sends exactly one approval.respond');
    assert.equal(writes[0][1].approval_id, 'approval-current', 'the send carries wait.approval.requestId verbatim');
    context.withStepUp = steppedUp;

    actionEntered = () => {};
    const cancelGate = new Promise((_resolve, reject) => { releaseAction = { resolve() {}, reject }; });
    context.enqueueRemoteAction = async (...args) => { writes.push(args); return cancelGate; };
    const cancelCard = { id: 'control-finalizer-cancel', agent: 'claude' };
    state.activeSession = cancelCard; state.detail.sessionId = cancelCard.id; context.detailWorkflowView = { lease, sessionId: cancelCard.id }; state.controlSending = false;
    const cancelOperation = cancel();
    await Promise.resolve();
    replaceView('control-finalizer-cancel-B');
    const cancelStatusCount = statuses.length;
    releaseAction.reject(new Error('late cancel failure'));
    await cancelOperation;
    assert.equal(state.controlSending, true, 'A cancel error cannot clear B busy ownership');
    assert.equal(statuses.length, cancelStatusCount, 'A cancel error cannot paint B status');

    let finishResume;
    const resumeGate = new Promise((resolve) => { finishResume = resolve; });
    context.api = async () => resumeGate;
    context.withStepUp = async ({ action }) => action();
    const resumeCard = { id: 'control-finalizer-resume', title: 'Resume A' };
    state.activeSession = resumeCard; state.detail.sessionId = resumeCard.id; context.detailWorkflowView = { lease, sessionId: resumeCard.id }; state.controlSending = false;
    refreshCalls = 0;
    const resumeOperation = resume();
    await Promise.resolve();
    replaceView('control-finalizer-resume-B');
    const resumeStatusCount = statuses.length;
    finishResume({ ok: true });
    await resumeOperation;
    assert.equal(refreshCalls, 0, 'stale resume response must not start a replacement detail refresh');
    assert.equal(state.controlSending, true, 'A resume completion cannot clear B busy ownership');
    assert.equal(statuses.length, resumeStatusCount, 'A resume completion cannot paint B status');
  } finally { runtime.invalidate(); }
});
test('mobile private runtime does not call storage when its lazy getter invalidates the captured lease', async () => {
  const { createPrivateStateScope } = require('../public/js/private-state-scope');
  const { createMobilePrivateStateRuntime } = require('../public/m/private-state-runtime');
  const auth = { authenticated: true, source: 'device-token', deviceId: 'lazy-getter-device', isLoopback: false };
  let reads = 0, runtime, armed = false;
  const backing = { getItem() { reads += 1; return 'old-private-bytes'; }, setItem() { reads += 1; }, removeItem() { reads += 1; } };
  const win = {
    location: { origin: 'https://phone.example.test' }, crypto: webcrypto,
    get localStorage() { if (armed) runtime.invalidate(); return backing; },
  };
  runtime = createMobilePrivateStateRuntime({ window: win, principalAccess: { getRawFetch: () => async (path) => ({ ok: true, json: async () => path === '/api/auth/identity'
    ? { ok: true, auth, manifest: { ok: true, instanceId: 'runtime-instance', identity: { instanceId: 'runtime-instance' } } } : { auth } }) }, scopeFactory: createPrivateStateScope });
  const lease = await runtime.prepare();
  assert.ok(lease);
  armed = true;
  assert.equal(runtime.storageFor(lease).getItem('sessionSnapshot.v1'), null);
  assert.equal(reads, 0);
});
test('phone passkey registration cannot carry A credentials into a replacement private lease', async () => {
  const { createPrivateStateScope } = require('../public/js/private-state-scope');
  const { createMobilePrivateStateRuntime } = require('../public/m/private-state-runtime');
  const { createMobilePrivateApi } = require('../public/m/private-api');
  const authA = { authenticated: true, source: 'device-token', deviceId: 'passkey-device-A', isLoopback: false };
  const authB = { ...authA, deviceId: 'passkey-device-B' };
  const controllers = new Set();
  const posts = [];
  let auth = authA, lease = null, ready = false, releaseCredential, createEntered, createSignal;
  const credentialEntered = new Promise((resolve) => { createEntered = resolve; });
  const credential = new Promise((resolve) => { releaseCredential = resolve; });
  const win = { location: { origin: 'https://phone.example.test' }, crypto: webcrypto, localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} } };
  const rawFetch = async (path) => ({ ok: true, json: async () => path === '/api/auth/identity'
    ? { ok: true, auth, manifest: { ok: true, instanceId: 'passkey-test-instance', identity: { instanceId: 'passkey-test-instance' } } } : { auth } });
  const runtime = createMobilePrivateStateRuntime({ window: win, principalAccess: { getRawFetch: () => rawFetch }, scopeFactory: createPrivateStateScope });
  const privateLeaseCurrent = (candidate) => Boolean(ready && candidate === lease && runtime.isCurrent(candidate));
  const api = createMobilePrivateApi({
    window: win, getLease: () => lease, isReady: () => ready, privateLeaseCurrent,
    getRuntime: () => runtime, invalidate: (candidate) => runtime.invalidate(candidate), privateRequestControllers: controllers,
    getRawPrincipalFetch: () => rawFetch,
    getFetch: () => async (path, options) => {
      if (options.method === 'POST') posts.push({ actor: auth.deviceId, path, body: JSON.parse(options.body) });
      if (path === '/api/auth/register-passkey' && !options.body.includes('response')) {
        return { ok: true, headers: { get: () => null }, json: async () => ({ options: { challenge: 'Y2hhbGxlbmdl', user: { id: 'dXNlcg' }, excludeCredentials: [] } }) };
      }
      return { ok: true, headers: { get: () => null }, json: async () => ({ ok: true }) };
    },
    responseErrorMessage: (_json, fallback) => fallback, parseRetryAfterMs: () => 0,
    handleMobileAuthError: () => {}, privateScopeChangedError: () => Object.assign(new Error('scope changed'), { code: 'private_scope_changed' }),
  });
  const prepare = async () => { lease = await runtime.prepare(); ready = Boolean(lease); assert.ok(lease); };
  await prepare();
  const nativeCredentials = { create: (options) => { createSignal = options.signal; createEntered(); return credential; } };
  const scopeError = () => Object.assign(new Error('scope changed'), { code: 'private_scope_changed' });
  let stepUpCalls = 0;
  const registerDeps = {
    get mobilePrivateReady() { return ready; }, get mobilePrivateLease() { return lease; },
    assertPhoneFeatureAvailable: () => {}, withStepUp: async ({ action }) => { stepUpCalls += 1; return action(); },
    privateLeaseCurrent, privateScopeChangedError: scopeError, privateRequestControllers: controllers,
    api: (path, options) => api.request(path, options), navigator: { credentials: nativeCredentials },
    creationOptionsFromJSON: extractMobileAppFunction('creationOptionsFromJSON', { b64urlToBuffer: (value) => Buffer.from(value, 'base64url') }),
    credentialToJSON: extractMobileAppFunction('credentialToJSON', { bufferToB64url: (value) => Buffer.from(value).toString('base64url') }),
    refresh: async () => { posts.push({ actor: auth.deviceId, path: 'refresh' }); },
  };
  const register = extractMobileAppFunction('registerPasskeyForOrigin', registerDeps);

  const action = register();
  await credentialEntered;
  assert.equal(posts.length, 1, 'A reaches register-passkey begin before its credential is released');
  assert.equal(posts[0].actor, authA.deviceId);
  ready = false;
  for (const controller of controllers) controller.abort();
  controllers.clear();
  assert.equal(createSignal?.aborted, true, 'retirement aborts the native credential ceremony');
  runtime.invalidate();
  auth = authB;
  await prepare();
  releaseCredential({ id: 'credential-from-A', rawId: new Uint8Array([1]).buffer, type: 'public-key', response: { clientDataJSON: new Uint8Array([2]).buffer } });
  await assert.rejects(action, (error) => error.code === 'private_scope_changed');
  assert.deepEqual(posts, [{ actor: authA.deviceId, path: '/api/auth/register-passkey', body: {} }]);
  assert.equal(controllers.size, 0);

  await register();
  assert.deepEqual(posts.map(({ actor, path }) => [actor, path]), [
    [authA.deviceId, '/api/auth/register-passkey'],
    [authB.deviceId, '/api/auth/register-passkey'],
    [authB.deviceId, '/api/auth/register-passkey'],
    [authB.deviceId, 'refresh'],
  ]);
  assert.ok(createSignal instanceof AbortSignal);
  assert.equal(createSignal.aborted, false);
  assert.equal(controllers.size, 0, 'completed native ceremonies release controller ownership');

  nativeCredentials.create = async () => { throw new Error('native create rejected'); };
  await assert.rejects(register(), /native create rejected/);
  assert.equal(controllers.size, 0, 'native rejection releases its controller');
  assert.equal(posts.filter((entry) => entry.path === '/api/auth/register-passkey' && entry.body.response).length, 1);

  ready = false;
  lease = null;
  runtime.invalidate();
  const requestCount = posts.length;
  const confirmationCount = stepUpCalls;
  await assert.rejects(register(), (error) => error.code === 'private_scope_changed');
  assert.equal(posts.length, requestCount, 'an unprepared scope is rejected before private fetch');
  assert.equal(stepUpCalls, confirmationCount, 'unprepared scope is rejected before showing confirmation');
});

// The passkey step-up "get cancellation" test was removed with the ceremony it pinned: the
// ceremony is gone for OWNER actions only, so their get-cancellation path no longer exists. Passkey
// REGISTRATION still does a step-up (public/m/app.js withStepUp -> performStepUp -> /api/auth/begin-step-up),
// whose controller lifecycle the registration test above covers.

test('phone approval delivery outcomes cannot label a newer request or another session', () => {
  const { extractFunctionSource } = require('./helpers/source-slice');
  const source = fs.readFileSync(require.resolve('../public/m/app'), 'utf8');
  const state = { activeSession: { id: 'approval-session', wait: { approval: { requestId: 'new-request' } } } };
  const writes = [];
  const context = { state, window: {}, cardWait: (card) => card?.wait || null, deliveryCopy: (stage, target, opts) => require('../public/m/delivery-status-copy').line(stage, target, opts), deliveryTarget: () => ({ box: '', hub: '', local: true }), 
    setControlStatus: (...args) => writes.push(['card', ...args]),
    setComposerStatus: (...args) => writes.push(['composer', ...args]),
    scheduleDetailMessageRefresh: () => writes.push(['refresh']), refresh: async () => {},
    settleMemdaRelayOutcome() {}, remoteOutboxErrorCode: () => 'approval_unverified',
    approvalOutcomeMessage: () => 'Delivery unconfirmed', remoteSendErrorMessage: () => 'Delivery unconfirmed' };
  const extract = (name) => new Function('scope', `with (scope) { return (${extractFunctionSource(source, name).text}); }`)(context);
  context.approvalRecoveryCardCurrent = extract('approvalRecoveryCardCurrent');
  const finish = extract('finishRemoteOutboxAction'), fail = extract('failRemoteOutboxAction');
  const entry = { type: 'approval.respond', sessionId: 'approval-session', body: { approval_id: 'old-request', decision: 'allow' } };
  finish(entry, { result: { delivered: true } });
  fail(entry, new Error('refused'));
  assert.deepEqual(writes, [], 'an old request outcome cannot label the newer approval');

  state.activeSession = { id: 'different-session' };
  finish(entry, {}); fail(entry, new Error('refused'));
  assert.deepEqual(writes, [], 'another session cannot receive this approval outcome');

  state.activeSession = { id: entry.sessionId, wait: { kind: 'approval', approval: {} } };
  finish(entry, {}); fail(entry, new Error('refused'));
  assert.deepEqual(writes, [], 'a terminal-only approval without a request id is still pending, not a cleared banner');

  state.activeSession = { id: entry.sessionId, wait: { kind: 'approval', approval: { requestId: entry.body.approval_id } } };
  finish(entry, {});
  assert.deepEqual(writes.slice(0, 2), [['card', 'Approved.', 'ok'], ['composer', 'Approved.', 'ok']]);
  writes.length = 0;
  state.activeSession.wait = null;
  finish(entry, {});
  assert.deepEqual(writes.slice(0, 2), [['card', 'Approved.', 'ok'], ['composer', 'Approved.', 'ok']],
    'the same session still gets its outcome after the approval banner clears');
  writes.length = 0;
  fail(entry, new Error('refused'));
  assert.deepEqual(writes, [['card', 'Delivery unconfirmed', 'error'], ['composer', 'Delivery unconfirmed', 'error']]);
});

// One honest
// plain-text sentence for a phone reply or approval refused by session or machine state, or '' for
// any code that is not one of the four. A missing id is unresolved availability — never a deletion —
// and a restart is claimed only for an explicit machine_restarting.
test('the shared policy names the proven session or machine failure and never invents a restart', () => {
  const policy = require('../public/m/command-outcome-policy');
  assert.equal(typeof policy.sessionFailureMessage, 'function', 'the shipped policy exports the shared session/machine formatter');
  const message = (error, code) => policy.sessionFailureMessage(error, code);
  const MISSING = 'CTM could not find this session right now. Refresh the session list before trying again.';

  assert.equal(message({}, 'session_not_found'), MISSING);
  assert.doesNotMatch(message({}, 'session_not_found'), /no longer exists|deleted|restart/iu);
  // Another machine naming a session it does know about never turns a missing id into a restart.
  assert.equal(message({ payload: { result: { result: { ok: false, error: 'session_not_found', machine_name: 'Box Alpha' } } } }, 'session_not_found'), MISSING);

  // The production unreachable shape (lib/phone-owner-route.js _unreachablePayload) is top-level.
  const unreachable = { status: 503, payload: { ok: false, error: 'machine_unreachable', code: 'machine_unreachable', retryable: true, machine_name: 'Box Alpha' } };
  assert.equal(message(unreachable, 'machine_unreachable'),
    'Cannot reach Box Alpha. Check the connection, then check delivery before trying again.');
  // The nested relay envelope and its camelCase name both work.
  assert.equal(message({ payload: { result: { result: { ok: false, error: 'machine_restarting', machineName: 'Laptop A' } } } }, 'machine_restarting'),
    'Laptop A is restarting. Wait for it to reconnect, then check delivery before trying again.');
  // With no name the sentence must not claim the peer is a Mac (it can be a Linux box).
  assert.equal(message({ payload: { ok: false, error: 'machine_unreachable' } }, 'machine_unreachable'),
    'Cannot reach the machine. Check the connection, then check delivery before trying again.');
  assert.equal(message({ payload: { ok: false, error: 'machine_restarting' } }, 'machine_restarting'),
    'The machine is restarting. Wait for it to reconnect, then check delivery before trying again.');
  assert.doesNotMatch(message({ payload: { ok: false, error: 'machine_unreachable' } }, 'machine_unreachable'), /Mac/);
  // A name is used only when it is a nonempty bounded string.
  assert.equal(message({ payload: { machine_name: 42 } }, 'machine_restarting'),
    'The machine is restarting. Wait for it to reconnect, then check delivery before trying again.');
  assert.equal(message({ payload: { machine_name: '   ' } }, 'machine_unreachable'),
    'Cannot reach the machine. Check the connection, then check delivery before trying again.');
  assert.equal(message({ payload: { machine_name: { toString: () => 'Evil' } } }, 'machine_unreachable'),
    'Cannot reach the machine. Check the connection, then check delivery before trying again.');
  const bounded = message({ payload: { machine_name: 'Z'.repeat(5000) } }, 'machine_restarting');
  assert.equal(bounded, `${'Z'.repeat(200)} is restarting. Wait for it to reconnect, then check delivery before trying again.`);

  // Plain text only: a machine name is carried verbatim into the sentence (the app renders it with
  // textContent), never HTML-escaped and never parsed as markup.
  const hostile = message({ payload: { machine_name: '<img src=x onerror="alert(1)">' } }, 'machine_unreachable');
  assert.equal(hostile, 'Cannot reach <img src=x onerror="alert(1)">. Check the connection, then check delivery before trying again.');
  assert.doesNotMatch(hostile, /&lt;|&gt;|&amp;/);

  // The phone's payload IS a parsed JSON body: a round-tripped production envelope behaves exactly
  // like the in-process object, at every nesting level the server uses.
  const wire = JSON.parse(JSON.stringify({ status: 503, payload: { ok: false, error: 'machine_unreachable', code: 'machine_unreachable', retryable: true, machine_name: 'Box Alpha', forwarded: true } }));
  assert.equal(message(wire), 'Cannot reach Box Alpha. Check the connection, then check delivery before trying again.');
  const wireNested = JSON.parse(JSON.stringify({ payload: { result: { result: { ok: false, error: 'machine_restarting', machineName: 'Box Alpha' } } } }));
  assert.equal(message(wireNested, 'machine_restarting'), 'Box Alpha is restarting. Wait for it to reconnect, then check delivery before trying again.');
  assert.equal(message(JSON.parse('{"payload":{"ok":false,"error":"machine_restarting"}}'), 'machine_restarting'),
    'The machine is restarting. Wait for it to reconnect, then check delivery before trying again.');

  // A payload that is not a plain record is not an envelope: the sentence falls back to the
  // machine-neutral wording rather than throwing or reading a name out of it.
  class Envelope { constructor() { this.machine_name = 'Box Alpha'; } }
  for (const payload of [new Envelope(), [{ machine_name: 'Box Alpha' }], new Map([['machine_name', 'Box Alpha']]), new Set(['Box Alpha']), 'machine_name=Box Alpha']) {
    assert.equal(message({ payload }, 'machine_unreachable'), 'Cannot reach the machine. Check the connection, then check delivery before trying again.');
    assert.equal(message({ payload }, 'machine_restarting'), 'The machine is restarting. Wait for it to reconnect, then check delivery before trying again.');
    assert.equal(message({ payload }, 'session_not_found'), MISSING);
    assert.equal(message({ payload }, 'session_not_live'), 'This session is not running. Open a live terminal session before sending.');
  }
  // A null-prototype record is still a plain record (the module's own isRecord contract).
  const nullProto = JSON.parse('{"machine_name":"Box Alpha"}');
  Object.setPrototypeOf(nullProto, null);
  assert.equal(message({ payload: nullProto }, 'machine_unreachable'), 'Cannot reach Box Alpha. Check the connection, then check delivery before trying again.');

  // The code may be read from the error envelope when the caller does not pass one.
  assert.equal(message({ payload: { error: 'machine_restarting', machineName: 'Box Alpha' } }),
    'Box Alpha is restarting. Wait for it to reconnect, then check delivery before trying again.');
  assert.equal(message({ payload: { result: { error: 'session_not_found' } } }), MISSING);
  // Surrounding whitespace is not a different code.
  assert.equal(message({}, ' session_not_found '), MISSING);

  // A not-live session keeps its live-terminal guidance; no sentence claims the owner is a Mac
  // (a phone session can live on a Linux box), and none claims deletion or a restart.
  const notLive = message({}, 'session_not_live');
  assert.equal(notLive, 'This session is not running. Open a live terminal session before sending.');
  assert.doesNotMatch(notLive, /Mac/);
  assert.doesNotMatch(notLive, /no longer exists|deleted|restart/iu);

  // Every other code is not this policy's business: the app keeps its own wording for it.
  assert.equal(message({}, 'session_not_live_extra'), '');
  assert.equal(message({}, 'machine_restarting_later'), '');
  assert.equal(message({ payload: { error: 'approval_gone' } }, 'approval_gone'), '');
  assert.equal(message({}, ''), '');
  assert.equal(message(null, undefined), '');
});

// The phone reply/approval formatter in the real app source, lifted through the shared VM helper.
// The policy module is the shipped one, so a delegation line that drifts from it fails here.
function mobileSendErrorFormatter() {
  const { extractFunctionSource } = require('./helpers/source-slice');
  const source = fs.readFileSync(require.resolve('../public/m/app'), 'utf8');
  const { TRANSIENT_AUTH_RETRY_CODES } = require('../public/m/principal-access');
  // The wake sentence names the computer, so the harness states the card and the label helper;
  // the stub still fails loudly if the formatter stops naming the ACTIVE session's box.
  const asleepCard = { id: 'asleep-session' };
  const context = {
    window: {
      CTMMobileCommandOutcomePolicy: require('../public/m/command-outcome-policy'),
      // remoteSendErrorMessage renders its three
      // refusal sentences through the shared copy module, so the VM window must carry the real one.
      CTMSendRefusalCopy: require('../public/js/send-refusal-copy'),
    },
    TRANSIENT_AUTH_RETRY_CODES,
    MOBILE_TRANSIENT_AUTH_ACTION_MESSAGE: 'CTM is reconnecting this phone. Keep this page open, then try again after it shows Live.',
    state: { activeSession: asleepCard },
    computerLabel: (card) => (card === asleepCard ? 'this computer' : 'wrong computer'), deliveryCopy: (stage, target, opts) => require('../public/m/delivery-status-copy').line(stage, target, opts), deliveryTarget: () => ({ box: '', hub: '', local: true }), 
  };
  // responseErrorMessage reads the module-level HTTP_STATUS_FALLBACK_RE; lift the shipped literal too.
  context.HTTP_STATUS_FALLBACK_RE = new Function(`return (${source.match(/const HTTP_STATUS_FALLBACK_RE = (\/.+\/[a-z]*);/)[1]});`)();
  const extract = (name) => new Function('scope', `with (scope) { return (${extractFunctionSource(source, name).text}); }`)(context);
  for (const name of ['responseErrorCode', 'normalizedAuthErrorCode', 'responseAuthErrorCode', 'responseErrorMessage', 'approvalOutcomeMessage', 'remoteErrorRequiresActivation', 'remoteSendErrorMessage']) {
    context[name] = extract(name);
  }
  return context;
}

test('the phone reply formatter names the machine or session, and keeps every other guard', () => {
  const app = mobileSendErrorFormatter();
  const sendError = app.remoteSendErrorMessage;

  // The production box refusal relayed by lib/phone-owner-route.js: top-level code + snake_case name.
  assert.equal(sendError({ status: 503, payload: { ok: false, error: 'machine_unreachable', code: 'machine_unreachable', retryable: true, machine_name: 'Box Alpha', forwarded: true } }),
    'Cannot reach Box Alpha. Check the connection, then check delivery before trying again.');
  // The nested relay envelope (payload.result.result) with a camelCase name.
  assert.equal(sendError({ status: 503, payload: { result: { result: { ok: false, error: 'machine_restarting', machineName: 'Box Alpha' } } } }),
    'Box Alpha is restarting. Wait for it to reconnect, then check delivery before trying again.');
  // A missing session is unresolved availability, not a permanent deletion.
  const missing = sendError({ status: 404, payload: { error: 'session_not_found' } });
  assert.equal(missing, 'CTM could not find this session right now. Refresh the session list before trying again.');
  assert.doesNotMatch(missing, /no longer exists|deleted/iu);
  // A genuinely not-live session keeps its guidance, and never calls the owner a Mac.
  assert.equal(sendError({ status: 400, payload: { result: { ok: false, error: 'session_not_live' } } }),
    'This session is not running. Open a live terminal session before sending.');

  // The activation guard still runs FIRST and still wins over the session wording, and it now names
  // the active session's own computer instead of hard-coding "your Mac".
  assert.equal(sendError({ status: 400, payload: { result: { result: { ok: false, error: 'session_not_live', activate_required: true } } } }),
    'This session is asleep on this computer. Tap Activate (or send again) to wake it, then your message will deliver.');
  assert.equal(sendError({ status: 409, payload: { result: { ok: false, error: 'session_busy' }, activate_required: true } }),
    'The agent is still working. This reply will stay queued and retry automatically.');

  // Every other guard keeps its exact existing sentence.
  assert.equal(sendError({ status: 503, payload: { error: 'device_token_lookup_failed' } }),
    'CTM is reconnecting this phone. Keep this page open, then try again after it shows Live.');
  // The passkey step-up ceremony is gone: `step_up_required` is no longer its own guard, so
  // it falls into the generic `required` auth refusal — the phone never offers a passkey prompt here.
  assert.equal(sendError({ status: 403, payload: { error: 'step_up_required' } }),
    'This phone is not authorized for that action. Pair again or add the respond scope where this phone was paired.');
  assert.doesNotMatch(sendError({ status: 403, payload: { error: 'step_up_required' } }), /passkey/i);
  assert.equal(sendError({ status: 400, payload: { error: 'session_input_in_flight' } }), 'Another phone reply is already being delivered. This reply will retry automatically.');
  assert.equal(sendError({ status: 400, payload: { error: 'session_waiting_for_approval' } }), 'This session is waiting for an approval or choice. Respond to that prompt before sending a new message.');
  assert.equal(sendError({ status: 400, payload: { error: 'remote_action_not_enabled' } }), 'This action is not enabled from phone yet.');
  assert.equal(sendError({ status: 403, payload: { error: 'insufficient_scope' } }), 'This phone is not authorized for that action. Pair again or add the respond scope where this phone was paired.');
  assert.equal(sendError({ status: 400, payload: { error: 'approval_gone' } }), 'This request expired before your answer arrived.');
  // The bare fallback is gone — an answer that names no cause names the next step instead.
  assert.equal(sendError(new Error('')), "This reply didn't send and no reason came back. Send it again, or open the session to check.");
  assert.equal(sendError({ status: 502 }), "This reply didn't send and no reason came back (HTTP 502). Send it again, or open the session to check.");

  // The retry classifier and the immutable command identity are untouched by the wording change.
  const policy = require('../public/m/command-outcome-policy');
  const command = policy.capture({ id: 'phone-1', type: 'session.send_message', body: { session_id: 'session-a', text: 'still there?' } }).tuple;
  assert.equal(policy.classifyFailure(command, { status: 400, payload: { type: 'session.send_message', result: { ok: false, error: 'session_not_live' } } }),
    'known_no_effect_new_id');
  assert.equal(policy.automaticRetryAllowed({ status: 'queued' }), true);
  assert.equal(policy.automaticRetryAllowed({ status: 'needs_attention' }), false);
});

test('the real composer status region renders the machine name as text, never markup', () => {
  const { extractFunctionSource } = require('./helpers/source-slice');
  const source = fs.readFileSync(require.resolve('../public/m/app'), 'utf8');
  const element = { textContent: '', className: '', dataset: {}, innerHTML: '' };
  const context = { composerElement: () => element };
  context.setComposerStatus = new Function('scope', `with (scope) { return (${extractFunctionSource(source, 'setComposerStatus').text}); }`)(context);
  const message = require('../public/m/command-outcome-policy')
    .sessionFailureMessage({ payload: { machine_name: '<img src=x onerror="alert(1)">' } }, 'machine_unreachable');
  context.setComposerStatus(message, 'error');
  assert.equal(element.textContent, message, 'the status text is the plain sentence');
  assert.equal(element.innerHTML, '', 'the status region is never handed markup');
  assert.doesNotMatch(element.textContent, /&lt;|&gt;|&amp;/);
});

// A 429 that already recorded the dev-tunnels edge block owns the connection chip
// ("Tunnel blocked"), and the transient-auth retry path must not overwrite it — the block's own timer
// decides when the chip moves on. Both halves are lifted from the shipped app.js source, so deleting the
// guard in holdTransientMobileAuth fails this test, and a non-edge 429/network retry still reads Retrying.
test('the real transient-auth holder never overwrites the dev-tunnels edge-block chip', () => {
  const { extractFunctionSource } = require('./helpers/source-slice');
  const source = fs.readFileSync(require.resolve('../public/m/app'), 'utf8');
  const lift = (name) => new Function('scope', `with (scope) { return (${extractFunctionSource(source, name).text}); }`);
  // The shipped inline retry notice, read from the source rather than re-typed, so the assertion below
  // cannot drift from app.js.
  const notice = /const MOBILE_TRANSIENT_AUTH_MESSAGE = '([^']*)';/u.exec(source);
  assert.ok(notice, 'app.js still declares the transient-auth notice');
  const scheduled = [];
  const context = {
    state: {},
    MOBILE_TRANSIENT_AUTH_MESSAGE: notice[1],
    mobileTransientAuthNotified: false,
    mobilePrivateLease: null,
    preparationRetry: { schedule: (delayMs) => scheduled.push(delayMs) },
    scheduleRefresh: () => { throw new Error('a lease-less holder must not schedule a lease refresh'); },
    connections: [],
    edgeBlocked: true,
    isEdgeBlockedNow: () => context.edgeBlocked === true,
    setConnection: (...args) => context.connections.push(args),
  };
  context.responseErrorCode = lift('responseErrorCode')(context);
  context.normalizedAuthErrorCode = lift('normalizedAuthErrorCode')(context);
  context.responseAuthErrorCode = lift('responseAuthErrorCode')(context);
  context.authRetryDelayMs = lift('authRetryDelayMs')(context);
  context.holdTransientMobileAuth = lift('holdTransientMobileAuth')(context);

  // Edge blocked: the chip already reads "Tunnel blocked" and the retry path must leave it alone, while
  // the retry bookkeeping itself is still recorded.
  context.holdTransientMobileAuth({ status: 429, code: 'rate_limited', payload: { error: 'rate_limited' } });
  assert.deepEqual(context.connections, [], 'an edge-blocked retry never rewrites the connection chip');
  assert.equal(context.state.authActionReason, 'rate_limited');
  assert.equal(context.state.transientAuth.code, 'rate_limited');
  assert.equal(context.state.transientAuth.message, notice[1]);
  assert.equal(context.state.transientAuth.retryAfterMs, 2200);
  assert.deepEqual(scheduled, [2200], 'the retry is still scheduled while the edge block owns the chip');

  // Not edge blocked: an ordinary 429/network retry still reads Retrying.
  context.edgeBlocked = false;
  context.holdTransientMobileAuth({ status: 429, code: 'rate_limited', payload: { error: 'rate_limited' } });
  assert.deepEqual(context.connections, [['stale', 'Retrying']], 'a non-edge retry still reads Retrying');
});

// queued-race (app.js `enqueueRemoteAction` + its module-level `enqueueRemoteOutboxChain`): the
// owner fence is consulted at the START of each serialized run, not only at enqueue time. Two actions captured
// while the owner is authorized — their serialized runs still held by the chain — must BOTH be rejected with
// private_scope_changed when the session goes terminal while they wait, and must leave no durable write, no
// outbox record, no composer status and no drain/send behind. Both the queue variable and the entry
// normalizer/command policy are injected (the real ones are module-level state), so nothing here is recreated
// logic: `enqueueRemoteAction`, `normalizeRemoteOutboxEntry` and `remoteMessageId` are the shipped functions.
test('queued race: the real enqueue chain rejects both actions captured while the owner was authorized', async () => {
  const { extractFunctionSource } = require('./helpers/source-slice');
  const source = fs.readFileSync(require.resolve('../public/m/app'), 'utf8');
  const lift = (name) => new Function('scope', `with (scope) { return (${extractFunctionSource(source, name).text}); }`);
  const policy = require('../public/m/command-outcome-policy');

  // The queue (app.js `let enqueueRemoteOutboxChain = Promise.resolve()`) is replaced by an explicit barrier:
  // no serialized run may begin until this test releases it.
  let releaseChain;
  const chainBarrier = new Promise((resolve) => { releaseChain = resolve; });
  const durableWrites = [], outbox = [], drains = [], statuses = [];
  const scope = {
    window: { CTMMobileCommandOutcomePolicy: policy, __CTM_MOBILE_TEST_REMOTE_OUTBOX_RETRY_DELAYS_MS: undefined },
    state: { remoteOutbox: outbox },
    REMOTE_OUTBOX_MESSAGE_TYPES: new Set(['session.send_message', 'memda.send_message']),
    REMOTE_OUTBOX_TYPES: new Set(['session.send_message', 'memda.send_message', 'approval.respond']),
    REMOTE_OUTBOX_MAX_ITEMS: 50,
    providerKey: (value) => String(value || '').trim().toLowerCase(),
    mobilePrivateLease: { id: 'lease-A' },
    mobilePrivateReady: true,
    privateLeaseCurrent: (lease) => lease?.id === 'lease-A',
    mobilePrivateStateRuntime: { continuityKey: () => 'continuity-A' },
    ownerAuthorized: true,
    isOwnerIntent: () => true,
    isOwnerPresentation: () => true,
    isOwnerMutationBlocked: () => scope.ownerAuthorized !== true,
    privateScopeChangedError: () => Object.assign(new Error('Private phone data is paused. Verify this phone and CTM identity, then retry.'), { code: 'private_scope_changed' }),
    remoteOutboxEntryByActionKey: () => null,
    setComposerStatus: (...args) => statuses.push(args),
    remoteOutboxQueuedStatus: () => 'Queued on this phone',
    acceptRemoteOutboxEntryDurably: async (entry) => { durableWrites.push(entry.id); },
    finishPendingDurableOutboxWrite: () => {},
    scheduleRemoteOutboxDrain: (delayMs) => drains.push(delayMs),
    syncPoolOutboxPendingMarker: () => {},
    enqueueRemoteOutboxChain: chainBarrier,
  };
  scope.normalizeRemoteOutboxEntry = lift('normalizeRemoteOutboxEntry')(scope);
  scope.remoteMessageId = lift('remoteMessageId')(scope);
  scope.enqueueRemoteAction = lift('enqueueRemoteAction')(scope);

  // Both calls are made while the owner is authorized: each captures and normalizes its immutable command and
  // then parks on the held chain (a normalization refusal would throw here instead — this is not that test).
  const first = scope.enqueueRemoteAction('session.send_message', { session_id: 'session-A', text: 'First queued action' });
  const second = scope.enqueueRemoteAction('approval.respond', { session_id: 'session-A', approval_id: 'approval-A', decision: 'allow' });
  assert.equal(durableWrites.length, 0, 'the chain holds both serialized runs, so nothing is durable yet');
  assert.deepEqual(outbox, []);

  // The owner session goes terminal while both actions wait for their turn in the chain.
  scope.ownerAuthorized = false;
  releaseChain();

  const results = await Promise.allSettled([first, second]);
  assert.deepEqual(results.map((result) => ({ status: result.status, code: result.reason?.code })), [
    { status: 'rejected', code: 'private_scope_changed' },
    { status: 'rejected', code: 'private_scope_changed' },
  ], 'each serialized run re-checks the owner fence and refuses in queue order');
  // No durable side effect of any kind for either action: no IndexedDB write, no outbox record, no composer
  // status and no scheduled drain (i.e. no send).
  assert.deepEqual(durableWrites, []);
  assert.deepEqual(outbox, []);
  assert.deepEqual(statuses, []);
  assert.deepEqual(drains, []);
});

// Root cause: THREE writers could overwrite the dev-tunnels edge-block chip with "Retrying"
// while the block was still active — `holdTransientMobileAuth` (test above), the recovery adapter's
// `actions.retry`, and `mobileOwnerRetryableFailure`. All three must preserve the active explanation and
// must keep their own bookkeeping. The adapter's real initializer is located with acorn (no re-typed
// callback), and the owner function with the shared source slicer; only the factory is injected.
test('the real recovery-adapter retry action never overwrites the dev-tunnels edge-block chip', () => {
  const acorn = require('acorn');
  const walk = require('acorn-walk');
  const source = fs.readFileSync(require.resolve('../public/m/app'), 'utf8');
  const ast = acorn.parse(source, { ecmaVersion: 'latest' });
  let declarator = null;
  walk.full(ast, (node) => {
    if (!declarator && node.type === 'VariableDeclarator' && node.id?.name === 'mobileAuthRecovery') declarator = node;
  });
  assert.ok(declarator?.init?.type === 'CallExpression', 'the app still builds its recovery adapter in one call');
  assert.equal(declarator.init.arguments.length, 1, 'the adapter is configured by exactly one literal');
  assert.equal(declarator.init.arguments[0].type, 'ObjectExpression', 'the adapter config is a literal, so its actions are the shipped arrows');

  const scope = {
    window: { CTMMobilePrincipalAccess: { createMobileAuthRecoveryAdapter: (captured) => { scope.captured = captured; return captured; } } },
    connections: [], reconnects: [],
    setConnection: (...args) => scope.connections.push(args),
    scheduleWsReconnect: (...args) => scope.reconnects.push(args),
    authRetryDelayMs: () => 1800,
    edgeBlocked: true,
    isEdgeBlockedNow: () => scope.edgeBlocked === true,
  };
  new Function('scope', `with (scope) { return (${source.slice(declarator.init.start, declarator.init.end)}); }`)(scope);
  const retry = scope.captured?.actions?.retry;
  assert.equal(typeof retry, 'function', 'the shipped adapter still exposes actions.retry');

  // Edge blocked: the chip keeps "Tunnel blocked"; the reconnect bookkeeping still runs.
  retry('device_token_lookup_failed');
  assert.deepEqual(scope.connections, [], 'an edge-blocked retry never rewrites the connection chip');
  assert.deepEqual(scope.reconnects, [['auth_retry', 1800]], 'the retry is still scheduled while the edge block holds the chip');

  scope.edgeBlocked = false;
  retry('device_token_lookup_failed');
  assert.deepEqual(scope.connections, [['stale', 'Retrying']], 'a non-edge retry still reads Retrying');
});

test('the real owner-retryable failure never overwrites the dev-tunnels edge-block chip', () => {
  const { extractFunctionSource } = require('./helpers/source-slice');
  const source = fs.readFileSync(require.resolve('../public/m/app'), 'utf8');
  const connections = [], scheduled = [];
  const context = {
    state: {},
    preparationRetry: { schedule: (delayMs) => scheduled.push(delayMs) },
    mobilePrivateLease: null,
    edgeBlocked: true,
    isEdgeBlockedNow: () => context.edgeBlocked === true,
    setConnection: (...args) => connections.push(args),
  };
  context.mobileOwnerRetryableFailure = new Function('scope', `with (scope) { return (${extractFunctionSource(source, 'mobileOwnerRetryableFailure').text}); }`)(context);

  // Edge blocked: the chip keeps "Tunnel blocked"; the reason and the preparation retry are still recorded.
  context.mobileOwnerRetryableFailure({ code: 'owner_auth_unavailable' });
  assert.deepEqual(connections, [], 'an edge-blocked owner retry never rewrites the connection chip');
  assert.equal(context.state.authActionReason, 'owner_auth_unavailable');
  assert.deepEqual(scheduled, [2200], 'the preparation retry is still scheduled while the edge block holds the chip');

  context.edgeBlocked = false;
  context.mobileOwnerRetryableFailure({ code: 'owner_auth_unavailable' });
  assert.deepEqual(connections, [['stale', 'Retrying']], 'a non-edge owner retry still reads Retrying');
});

// ---------------------------------------------------------------------------------------------
// An identity verify that did not
// answer while its lease is STILL current is a transient operation failure
// (`private_verify_unavailable`), never `private_scope_changed`; a lease that is really gone still
// throws `private_scope_changed` and still invalidates.
// ---------------------------------------------------------------------------------------------

function r2Harness({ verify, leaseCurrentAfterVerify = null }) {
  const { createMobilePrivateApi } = require('../public/m/private-api');
  const win ={ location: { origin: 'https://r2.test' }, crypto: webcrypto, fetch: async () => { throw new Error('no fetch expected'); } };
  const lease = Object.freeze({ id: 'r2-lease' });
  let current = true;
  let invalidations = 0;
  const runtime = {
    verifyCurrent: async () => {
      const result = await verify();
      if (typeof leaseCurrentAfterVerify === 'function') current = leaseCurrentAfterVerify(current);
      return result;
    },
    matchesAuth: () => true,
    matchesInstance: () => true,
  };
  const api = createMobilePrivateApi({
    window: win, getLease: () => lease, getRuntime: () => runtime, isReady: () => true,
    privateLeaseCurrent: (candidate) => candidate === lease && current,
    invalidate: () => { invalidations += 1; }, privateRequestControllers: new Set(),
    getRawPrincipalFetch: () => win.fetch, getFetch: () => win.fetch,
    privateScopeChangedError: () => Object.assign(new Error('private_scope_changed'), { code: 'private_scope_changed' }),
    responseErrorMessage: (_body, fallback) => fallback, parseRetryAfterMs: () => 0, handleMobileAuthError() {},
  });
  return { api, invalidations: () => invalidations };
}

test('a verify that answers false while the lease is current throws private_verify_unavailable', async () => {
  const { api, invalidations } = r2Harness({ verify: async () => false });
  await assert.rejects(
    api.request('/api/remote/messages', { method: 'POST' }),
    (err) => {
      assert.equal(err.code, 'private_verify_unavailable', 'the operation failure has its own code');
      assert.equal(err.status, 0, 'no HTTP status was reached');
      assert.equal(err.transientAuth, true, 'it is a transient auth operation failure');
      assert.equal(err.retryable, true, 'it is retryable');
      assert.equal(err.message, 'Checking this phone with CTM…');
      return true;
    },
  );
  assert.equal(invalidations(), 0, 'a transient verify never invalidates the lease');
});

test('a verify that answers false AND retires the lease still throws private_scope_changed', async () => {
  const { api, invalidations } = r2Harness({ verify: async () => false, leaseCurrentAfterVerify: () => false });
  await assert.rejects(
    api.request('/api/remote/messages', { method: 'POST' }),
    (err) => err.code === 'private_scope_changed',
  );
  assert.equal(invalidations(), 1, 'a really-retired lease still invalidates');
});

test('a verify that throws a transient error while the lease is current propagates that error', async () => {
  const transient = Object.assign(new Error('Checking this phone with CTM…'), { code: 'private_verify_unavailable', status: 0, transientAuth: true, retryable: true });
  const { api } = r2Harness({ verify: async () => { throw transient; } });
  await assert.rejects(api.request('/api/remote/messages', { method: 'POST' }), (err) => err === transient);
});

test('mobileAuthRecovery.shouldRetry recognises private_verify_unavailable as transient', () => {
  const policy = require('../public/js/auth-recovery-policy');
  const { createMobileAuthRecoveryAdapter } = require('../public/m/principal-access');
  const adapter = createMobileAuthRecoveryAdapter({ window: {}, getPolicy: () => policy });
  assert.equal(adapter.shouldRetry({ code: 'private_verify_unavailable' }), true);
  assert.equal(adapter.shouldRetry({ code: 'device_token_lookup_failed' }), true);
  assert.equal(adapter.shouldRetry({ code: 'private_scope_changed' }), false);
  assert.equal(adapter.shouldRetry({ code: 'token_revoked', status: 401 }), false);
});
