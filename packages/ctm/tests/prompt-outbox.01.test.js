'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const PromptOutbox = require('../public/js/prompt-outbox');
const PromptSubmissionClient = require('../public/js/prompt-submission-client');
const PrivateStateScope = require('../public/js/private-state-scope');
const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');
const { webcrypto } = require('node:crypto');
function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
    values,
  };
}
function harness(options = {}) {
  let now = options.now || 1_000;
  let id = 0;
  const diagnostics = [];
  const outbox = PromptOutbox.createPromptOutbox({
    storage: options.storage || memoryStorage(),
    now: () => now,
    createId: () => `message-${++id}`,
    random: () => 0.5,
    setTimer: options.setTimer || (() => 0),
    clearTimer: options.clearTimer || (() => {}),
    maxEntriesPerSession: options.maxEntriesPerSession || 20,
    autoRetryWindowMs: options.autoRetryWindowMs || 600_000,
    failedTtlMs: options.failedTtlMs,
    delayFor: options.delayFor,
    onDiagnostic: diagnostic => diagnostics.push(diagnostic),
    truthEnabled: options.truthEnabled,
    processEpoch: options.processEpoch,
  });
  return { outbox, diagnostics, setNow: value => { now = value; } };
}
function ownerAuth(overrides = {}) {
  return { authenticated: true, isLoopback: false, source: 'microsoft-owner-session',
    principal: { kind: 'owner' }, ownerSessionId: 'owner-session-a', ownerGeneration: 4,
    ...overrides };
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function rootScopeHarness(options = {}) {
  const calls = [];
  const authRows = options.authRows || [ownerAuth(), ownerAuth()];
  const manifest = options.manifest || { ok: true, identity: { instanceId: 'instance-a' }, instanceId: 'instance-a' };
  let authIndex = 0;
  const fetch = async (url, init) => {
    calls.push({ url, init });
    // The private scope makes ONE atomic identity read (auth + manifest).
    if (url === '/api/auth/identity') return { ok: true, status: 200,
      json: async () => ({ ok: true, auth: authRows[Math.min(authIndex++, authRows.length - 1)], manifest }) };
    throw new Error('unexpected endpoint');
  };
  const values = new Map();
  const accesses = [];
  const backing = {
    getItem(key) { accesses.push(['get', key]); return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { accesses.push(['set', key]); values.set(key, String(value)); },
    removeItem(key) { accesses.push(['remove', key]); values.delete(key); },
  };
  let localStorageReads = 0;
  const win = {
    location: options.location || { origin: 'https://ctm.example.test' },
    crypto: options.crypto || webcrypto,
    CTMPromptOutboxFactory: PromptOutbox,
    PromptSubmissionClient,
    CTMNetReliability: { delayFor: () => 0 },
    get localStorage() {
      localStorageReads += 1;
      if (options.onStorageGetter) options.onStorageGetter();
      if (options.throwOnStorageGetter) throw new Error('storage getter denied');
      return options.backingStorage || backing;
    },
  };
  const desktopAccess = options.desktopAccess || {
    prepareDesktopAccess: async () => ({ mode: 'owner' }),
    getRawFetch: () => fetch,
    isMutationBlocked: () => false,
  };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window: win, desktopAccess, scopeApi: PrivateStateScope,
    rootResources: options.rootResources,
    bootstrap: options.bootstrap,
    onPrepared: options.onPrepared, onPrepareBlocked: options.onPrepareBlocked,
  });
  return { runtime, calls, accesses, values, backing, win, desktopAccess, fetch,
    get localStorageReads() { return localStorageReads; } };
}
// From the final review: a minimal fake setTimer/clearTimer pair (delay-tracked, not real
// wall-clock) so a test can arm a real ack-deadline timer via markInflight and then fire it
// deterministically with `advance(ms)`, without waiting on real time or node's fake timers.
function fakeTimers() {
  let seq = 0;
  const pending = new Map();
  return {
    setTimer: (fn, delayMs) => { const id = ++seq; pending.set(id, { fn, delayMs }); return id; },
    clearTimer: id => { pending.delete(id); },
    advance: ms => {
      for (const [id, entry] of Array.from(pending.entries())) {
        if (ms >= entry.delayMs) { pending.delete(id); entry.fn(); }
      }
    },
  };
}
test('root private runtime uses the actual scope without constructor storage or network effects', async () => {
  const fixture = rootScopeHarness();
  assert.equal(fixture.localStorageReads, 0);
  assert.equal(fixture.calls.length, 0);
  const lease = await fixture.runtime.prepare();
  assert.deepEqual(fixture.calls.map(call => call.url), ['/api/auth/identity']);
  const storage = fixture.runtime.storageFor(lease);
  storage.setItem('recent_sessions', 'owner rows');
  assert.equal(storage.getItem('recent_sessions'), 'owner rows');
  assert.equal(fixture.accesses[0][1], fixture.runtime.key('recent_sessions', lease));
  assert.match(fixture.runtime.databaseName('outbox', lease), /^ctm-private-v1-[a-f0-9]{64}-outbox$/u);
  assert.match(fixture.runtime.continuityKey(lease), /^[a-f0-9]{64}$/u);
});
test('root private runtime rechecks the captured lease after resolving localStorage', async () => {
  let fixture;
  let invalidateOnGetter = false;
  fixture = rootScopeHarness({ onStorageGetter: () => {
    if (invalidateOnGetter) {
      invalidateOnGetter = false;
      fixture.runtime.invalidate();
    }
  } });
  const lease = await fixture.runtime.prepare();
  const storage = fixture.runtime.storageFor(lease);
  invalidateOnGetter = true;
  assert.throws(() => storage.setItem('recent_sessions', 'must not persist'), { message: 'stale_private_scope' });
  assert.equal(fixture.accesses.length, 0);
  assert.equal(fixture.runtime.isCurrent(lease), false);
});
test('root private storage treats getter and missing mutation methods as unavailable', async () => {
  const getterFailure = rootScopeHarness({ throwOnStorageGetter: true });
  const getterLease = await getterFailure.runtime.prepare();
  const getterStorage = getterFailure.runtime.storageFor(getterLease);
  assert.equal(getterStorage.getItem('recent_sessions'), null);
  assert.throws(() => getterStorage.setItem('recent_sessions', 'must persist'), { message: 'private_scope_storage_unavailable' });

  const backingStorage = { getItem: () => 'still readable' };
  const missingMutations = rootScopeHarness({ backingStorage });
  const mutationLease = await missingMutations.runtime.prepare();
  const mutationStorage = missingMutations.runtime.storageFor(mutationLease);
  assert.equal(mutationStorage.getItem('recent_sessions'), 'still readable');
  assert.throws(() => mutationStorage.setItem('recent_sessions', 'must persist'), { message: 'private_scope_storage_unavailable' });
  assert.throws(() => mutationStorage.removeItem('recent_sessions'), { message: 'private_scope_storage_unavailable' });
});
test('root private storage rejects retained lease facades after runtime retirement', async () => {
  const fixture = rootScopeHarness();
  const lease = await fixture.runtime.prepare();
  const storage = fixture.runtime.storageFor(lease);
  fixture.runtime.retire();
  assert.equal(storage.getItem('recent_sessions'), null);
  assert.throws(() => storage.setItem('recent_sessions', 'stale write'), { message: 'stale_private_scope' });
  assert.equal(fixture.accesses.length, 0);
});
test('root private runtime retirement disposes only resources owned by the old lease', async () => {
  const fixture = rootScopeHarness();
  const retired = [];
  const first = await fixture.runtime.prepare();
  fixture.runtime.registerDisposer(first, () => retired.push('first'));
  const second = await fixture.runtime.prepare();
  assert.notEqual(first, second);
  assert.deepEqual(retired, ['first']);
  assert.equal(fixture.runtime.isCurrent(second), true);
});
test('root private retirement clears the actual review and split references and shared private UI', async () => {
  const state = {
    sessions: new Map(), tabOrder: ['session-a', 'review'], activeTab: 'review',
    reviewingSessionId: 'session-a', splitRoot: { type: 'leaf', id: 'pane-a', sessionId: 'session-a' },
    savedSplitLayout: { type: 'leaf', id: 'pane-b', sessionId: 'session-a' }, focusedPaneId: 'pane-b',
  };
  let cleared = 0;
  const fixture = rootScopeHarness({ rootResources: { state, clearSharedPrivateUi: () => { cleared += 1; } } });
  const elements = new Map();
  const makeElement = id => ({
    id, textContent: id === 'review-title' ? 'A private session title' : 'private A content',
    style: { display: id === 'review-chat-resize-handle' ? '' : 'flex' },
    dataset: { sessionId: 'session-a', fetchId: 'session-a', reviewState: 'data' },
    children: ['private A'],
    active: true,
    classList: null,
    replaceChildren() { this.children = []; this.textContent = ''; },
    querySelector: selector => selector === '.prompt-nav-badge' ? { textContent: '3 prompts' } : null,
    querySelectorAll: () => [],
  });
  for (const id of ['review-panel', 'review-title', 'review-info', 'review-actions', 'review-messages',
    'review-search-bar', 'review-search-input',
    'review-search-count', 'review-prompt-nav', 'review-scroll-bottom', 'truncate-confirm', 'terminal-area']) {
    elements.set(id, makeElement(id));
  }
  for (const element of elements.values()) {
    element.classList = { add() {}, remove() { element.active = false; } };
  }
  fixture.win.document = { getElementById: id => elements.get(id) || null };
  await fixture.runtime.prepare();
  await fixture.runtime.prepare();
  assert.equal(state.reviewingSessionId, null);
  assert.equal(state.splitRoot, null);
  assert.equal(state.savedSplitLayout, null);
  assert.equal(state.focusedPaneId, null);
  assert.equal(state.activeTab, '');
  assert.deepEqual(state.tabOrder, []);
  assert.equal(cleared, 1);
  assert.equal(elements.get('review-panel').active, false);
  assert.equal(elements.get('review-title').textContent, 'Session Review');
  assert.deepEqual(elements.get('review-messages').children, []);
  assert.equal(elements.get('review-messages').dataset.sessionId, undefined);
});
test('root bootstrap forwards only each current prepared lease to client-health startup', async () => {
  const startedLeases = [];
  const fixture = rootScopeHarness({
    bootstrap: {
      state: {},
      loadPrefs: async () => {},
      startClientHealth: async lease => { startedLeases.push(lease); },
      connect: () => {},
    },
  });
  const initial = fixture.runtime.startBootstrap();
  const firstPrepared = await initial.clientHealth;
  assert.equal(startedLeases[0], firstPrepared.lease);
  assert.equal(fixture.runtime.isCurrent(startedLeases[0]), true);

  const retried = await fixture.runtime.retryBootstrap();
  assert.equal(retried.ok, true);
  assert.equal(startedLeases.length, 2);
  assert.equal(fixture.runtime.isCurrent(startedLeases[1]), true);
  assert.notEqual(startedLeases[0], startedLeases[1]);
});
test('root client-health context binds namespace and disposer to one actual prepared lease', async () => {
  const fixture = rootScopeHarness();
  const lease = await fixture.runtime.prepare();
  const privateContext = fixture.runtime.createClientHealthContext(lease);
  assert.ok(Object.isFrozen(privateContext));
  assert.equal(privateContext.isCurrent(), true);
  assert.match(privateContext.databaseName('client-health'), /^ctm-private-v1-[a-f0-9]{64}-client-health$/u);
  assert.equal(privateContext.sessionStorageKey('client-health-checkpoint'), fixture.runtime.key('client-health-checkpoint', lease));
  let disposed = 0;
  assert.equal(privateContext.registerDisposer(() => { disposed += 1; }), true);
  fixture.runtime.retire();
  assert.equal(privateContext.isCurrent(), false);
  assert.equal(privateContext.registerDisposer(() => {}), false);
  assert.equal(disposed, 1);
  assert.equal(fixture.runtime.createClientHealthContext(lease), null);
});
test('root sessions completion suppresses a stale rejection but always releases its own barrier', async () => {
  const fixture = rootScopeHarness();
  await fixture.runtime.prepare();
  const pending = deferred();
  const effects = [];
  let resolved = 0;
  let current = true;
  const completion = fixture.runtime.settleSessionsListOperation(
    pending.promise, () => current, error => effects.push(error), () => { resolved += 1; },
  );
  current = false;
  pending.reject(new Error('private A rejection sentinel'));
  await completion;
  assert.deepEqual(effects, []);
  assert.equal(resolved, 1);
});
test('root-owned wake batch finalizer cannot clear a newer prepared lease batch', async () => {
  const state = { sessions: new Map(), _wakeBatching: false };
  const fixture = rootScopeHarness({ rootResources: { state } });
  const leaseA = await fixture.runtime.prepare();
  const queue = [];
  const renders = [];
  const aWork = deferred();
  fixture.runtime.queueOwnedWakeBatch(task => queue.push(task), state,
    () => fixture.runtime.isCurrent(leaseA), () => aWork.promise, () => renders.push('A'));
  const runningA = queue.shift()();
  await Promise.resolve();
  assert.equal(state._wakeBatching, true);

  const leaseB = await fixture.runtime.prepare();
  const bWork = deferred();
  fixture.runtime.queueOwnedWakeBatch(task => queue.push(task), state,
    () => fixture.runtime.isCurrent(leaseB), () => bWork.promise, () => renders.push('B'));
  const runningB = queue.shift()();
  await Promise.resolve();
  assert.equal(state._wakeBatching, true);
  aWork.resolve('A projection');
  await runningA;
  assert.equal(state._wakeBatching, true);
  assert.deepEqual(renders, []);
  bWork.resolve('B projection');
  await runningB;
  assert.equal(state._wakeBatching, false);
  assert.deepEqual(renders, ['B']);
});
test('explicit root invalidation cancels a pending desktop principal operation before scope preparation', async () => {
  for (const outcome of ['resolve', 'reject']) {
    const principal = deferred();
    const attached = [];
    let fixture;
    fixture = rootScopeHarness({
      desktopAccess: {
        prepareDesktopAccess: () => principal.promise,
        getRawFetch: async (...args) => fixture.fetch(...args),
        isMutationBlocked: () => false,
      },
      onPrepared: lease => attached.push(lease),
    });
    const pending = fixture.runtime.prepareForDesktopAccess();
    fixture.runtime.invalidate();
    if (outcome === 'resolve') principal.resolve({ mode: 'owner' });
    else principal.reject(new Error('private test sentinel'));
    const result = await pending;
    assert.equal(result.blocked, true);
    assert.equal(result.stale, true);
    assert.equal(fixture.calls.length, 0, `${outcome}: cancellation must not start shared scope reads`);
    assert.deepEqual(attached, [], `${outcome}: cancelled principal must not attach factories`);
    assert.equal(fixture.runtime.capture(), null);
  }
});
test('root paused-status reason accepts only static private-scope codes', () => {
  const fixture = rootScopeHarness();
  assert.equal(fixture.runtime.staticPauseCode({ code: 'private_scope_auth_unavailable' }), 'private_scope_auth_unavailable');
  assert.equal(fixture.runtime.staticPauseCode({ code: 'private_scope_identity_unavailable' }), 'private_scope_identity_unavailable');
  assert.equal(fixture.runtime.staticPauseCode({ code: 'private_sentinel_from_server' }, new Error('private sentinel')), 'private_scope_unavailable');
  assert.equal(fixture.runtime.staticPauseCode({}, new Error('private sentinel')), 'private_scope_unavailable');
});
test('root blocked status renders an allowlisted current error code without provider detail', () => {
  const fixture = rootScopeHarness();
  const elements = new Map([
    ['desktop-owner-auth-required', { style: {} }],
    ['desktop-owner-auth-message', { textContent: '' }],
    ['desktop-owner-auth-link', { textContent: '', href: '', onclick: null }],
  ]);
  fixture.win.document = { getElementById: id => elements.get(id) || null };
  const error = Object.assign(new Error('provider-private-sentinel'), { code: 'private_scope_identity_unavailable' });
  fixture.runtime.showBlockedStatus({ code: 'private_scope_auth_unavailable' }, error);
  assert.match(elements.get('desktop-owner-auth-message').textContent, /private_scope_identity_unavailable/);
  assert.doesNotMatch(elements.get('desktop-owner-auth-message').textContent, /provider-private-sentinel/);
  assert.equal(elements.get('desktop-owner-auth-link').textContent, 'Retry private access');
  assert.equal(elements.get('desktop-owner-auth-required').style.display, 'flex');
});
test('root private inert prompt factories cannot resolve storage or dispatch', () => {
  const fixture = rootScopeHarness();
  const deniedStorage = { getItem: () => null, setItem: () => null, removeItem: () => null };
  const inert = fixture.runtime.createPromptFactories(null, { deniedStorage });
  assert.equal(fixture.localStorageReads, 0);
  assert.deepEqual(fixture.accesses, []);
  assert.equal(fixture.win.CTMPromptOutbox, inert.outbox);
  assert.equal(fixture.win.CTMPromptSubmission, inert.manager);
  assert.deepEqual(inert.outbox.list('session-a'), []);
  inert.outbox.dispose();
  inert.manager.dispose();
});
test('continuity-enabled prompt outbox pauses legacy rows without rewriting or automatically replaying them', async () => {
  const storage = memoryStorage();
  const first = PromptOutbox.createPromptOutbox({ storage, keyPrefix: 'scope.outbox.', now: () => 1000 });
  const original = first.append('session-a', 'keep this exact prompt', [{ attachmentId: 'image-a' }], { clientMessageId: 'same-id' });
  first.markInflight('session-a', 'same-id', { ackDeadlineMs: 9000 });
  const originalBytes = storage.getItem('scope.outbox.session-a');
  const second = PromptOutbox.createPromptOutbox({
    storage, keyPrefix: 'scope.outbox.', privateContinuityKey: 'b'.repeat(64),
    now: () => 1000, setTimer: () => 0, clearTimer: () => {}, processEpoch: 'new-owner-session',
  });

  const paused = second.list('session-a')[0];
  assert.equal(paused.state, 'unconfirmed');
  assert.equal(paused.stateReason, 'private_continuity_changed');
  assert.equal(paused.clientMessageId, original.clientMessageId);
  assert.equal(paused.text, original.text);
  assert.deepEqual(paused.attachments, original.attachments);
  assert.equal(paused.attempts, 1);
  assert.equal(paused.ackDeadlineAt, 10_000);
  assert.equal(storage.getItem('scope.outbox.session-a'), originalBytes);

  const sent = [];
  assert.equal(second.scheduleRetry('session-a', { send: entry => sent.push(entry) }), false);
  assert.deepEqual(await second.drain('session-a', { send: entry => { sent.push(entry); return true; } }), []);
  assert.equal(sent.length, 0);
  assert.equal(second.append('session-a', 'replacement body', [], { clientMessageId: 'same-id' }), null);
  assert.equal(storage.getItem('scope.outbox.session-a'), originalBytes);

  const fresh = second.append('session-a', 'new human action', [], { clientMessageId: 'new-id' });
  assert.equal(fresh.privateContinuityKey, 'b'.repeat(64));
});
test('mutating a paused continuity projection cannot restamp its persisted evidence during an unrelated current-row update', () => {
  const storage = memoryStorage();
  const originalOutbox = PromptOutbox.createPromptOutbox({
    storage, keyPrefix: 'scope.outbox.', now: () => 1000,
  });
  const ambiguous = originalOutbox.append('session-a', 'preserve this original body', [{ attachmentId: 'original-attachment' }], {
    clientMessageId: 'ambiguous-cid',
  });
  originalOutbox.markInflight('session-a', 'ambiguous-cid', { ackDeadlineMs: 9000 });
  const original = JSON.parse(storage.getItem('scope.outbox.session-a'))[0];
  const currentOutbox = PromptOutbox.createPromptOutbox({
    storage, keyPrefix: 'scope.outbox.', privateContinuityKey: 'd'.repeat(64), now: () => 2000,
  });
  const pausedProjection = currentOutbox.list('session-a')[0];
  assert.equal(pausedProjection.stateReason, 'private_continuity_changed');
  pausedProjection.clientMessageId = 'attacker-rewrite';
  pausedProjection.text = 'rewritten projection only';
  pausedProjection.privateContinuityKey = 'd'.repeat(64);
  pausedProjection.attempts = 0;
  pausedProjection.ackDeadlineAt = 0;
  pausedProjection.attachments[0].attachmentId = 'rewritten-projection-only';

  currentOutbox.append('session-a', 'new current human entry', [], { clientMessageId: 'current-cid' });
  assert.equal(currentOutbox.markQueued('session-a', 'current-cid'), true);
  const persisted = JSON.parse(storage.getItem('scope.outbox.session-a'));
  assert.deepEqual(persisted.find(row => row.clientMessageId === 'ambiguous-cid'), ambiguous && original);
  assert.equal(persisted.find(row => row.clientMessageId === 'ambiguous-cid').privateContinuityKey, undefined);
  assert.equal(persisted.find(row => row.clientMessageId === 'ambiguous-cid').state, original.state);
  assert.equal(persisted.find(row => row.clientMessageId === 'ambiguous-cid').attempts, original.attempts);
  assert.equal(persisted.find(row => row.clientMessageId === 'ambiguous-cid').ackDeadlineAt, original.ackDeadlineAt);
  assert.equal(persisted.find(row => row.clientMessageId === 'ambiguous-cid').attachments[0].attachmentId, 'original-attachment');
  assert.equal(persisted.find(row => row.clientMessageId === 'current-cid').state, 'queued');
});
test('continuity-enabled prompt outbox denies replay when its configured key is absent or invalid', async () => {
  const storage = memoryStorage({ 'scope.outbox.session-a': JSON.stringify([{
    clientMessageId: 'legacy', sessionId: 'session-a', text: 'old prompt', attachments: [],
    createdAt: 1000, attempts: 0, state: 'pending', stateReason: '',
  }]) });
  for (const invalidKey of [undefined, 'A'.repeat(64), 'c'.repeat(63)]) {
    const options = { storage, keyPrefix: 'scope.outbox.' };
    Object.defineProperty(options, 'privateContinuityKey', { value: invalidKey, enumerable: true });
    const outbox = PromptOutbox.createPromptOutbox(options);
    let sends = 0;
    assert.deepEqual(await outbox.drain('session-a', { send: () => { sends += 1; return true; } }), []);
    assert.equal(sends, 0);
    assert.equal(outbox.list('session-a')[0].stateReason, 'private_continuity_changed');
  }
});
test('default crypto UUID fallback diagnostics respect the current scope', () => {
  const previousCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  let current = true;
  let invalidateOnUuid = true;
  let uuidCalls = 0;
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    writable: true,
    value: {
      randomUUID() {
        uuidCalls += 1;
        if (invalidateOnUuid) current = false;
        throw new Error('UUID unavailable');
      },
    },
  });
  try {
    let reads = 0;
    let writes = 0;
    let timers = 0;
    const diagnostics = [];
    const outbox = PromptOutbox.createPromptOutbox({
      storage: {
        getItem() { reads += 1; return null; },
        setItem() { writes += 1; },
        removeItem() { writes += 1; },
      },
      isCurrent: () => current,
      onDiagnostic: diagnostic => diagnostics.push(diagnostic),
      setTimer() { timers += 1; return timers; },
      clearTimer() {},
      processEpoch: 'uuid-fallback-test',
    });

    assert.equal(outbox.append('session-a', 'stale prompt'), null);
    assert.equal(uuidCalls, 1);
    assert.equal(diagnostics.length, 0, 'UUID fallback diagnostic must not escape the invalidated scope');
    assert.equal(reads, 0);
    assert.equal(writes, 0);
    assert.equal(timers, 0);

    current = true;
    invalidateOnUuid = false;
    const liveDiagnostics = [];
    const liveOutbox = PromptOutbox.createPromptOutbox({
      storage: memoryStorage(),
      isCurrent: () => current,
      onDiagnostic: diagnostic => liveDiagnostics.push(diagnostic),
      processEpoch: 'uuid-fallback-live-test',
    });
    assert.ok(liveOutbox.append('session-a', 'live prompt'));
    assert.equal(liveDiagnostics.length, 1, 'a live UUID failure still reports one bounded diagnostic');
    assert.equal(liveDiagnostics[0].reason, 'client_message_id_fallback');
  } finally {
    if (previousCrypto) Object.defineProperty(globalThis, 'crypto', previousCrypto);
    else delete globalThis.crypto;
  }
});
test('backoff delegates to the shared network reliability policy when provided', () => {
  const calls = [];
  const { outbox } = harness({
    delayFor(attempt, response, baseMs, capMs) {
      calls.push({ attempt, response, baseMs, capMs });
      return 777;
    },
  });

  assert.equal(outbox.backoff(3), 777);
  assert.deepEqual(calls, [{ attempt: 3, response: null, baseMs: 400, capMs: 10000 }]);
});
test('append persists a complete per-session entry before transport', () => {
  const storage = memoryStorage();
  const { outbox } = harness({ storage });
  const entry = outbox.append('session-a', 'keep this', [{ path: '/tmp/image.png' }]);

  assert.equal(entry.clientMessageId, 'message-1');
  assert.equal(entry.state, 'pending');
  assert.deepEqual(entry.attachments, [{ path: '/tmp/image.png' }]);
  assert.deepEqual(JSON.parse(storage.getItem('ctm.promptOutbox.session-a'))[0], entry);
});
test('reload recovers unacknowledged entries and keeps sessions isolated', () => {
  const storage = memoryStorage();
  harness({ storage }).outbox.append('session-a', 'first');
  harness({ storage }).outbox.append('session-b', 'second');
  const recovered = harness({ storage }).outbox;

  assert.deepEqual(recovered.listPending('session-a').map(row => row.text), ['first']);
  assert.deepEqual(recovered.listPending('session-b').map(row => row.text), ['second']);
});
test('duplicate append merges by client message id instead of creating a second entry', () => {
  const { outbox } = harness();
  outbox.append('session-a', 'first', [], { clientMessageId: 'fixed' });
  outbox.append('session-a', 'updated', [{ path: 'image.png' }], { clientMessageId: 'fixed' });

  const rows = outbox.list('session-a');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, 'updated');
  assert.deepEqual(rows[0].attachments, [{ path: 'image.png' }]);
});
test('drain retries oldest first with the original id and ack removes only durable sent evidence', async () => {
  const { outbox } = harness();
  outbox.append('session-a', 'one', [], { clientMessageId: 'one' });
  outbox.append('session-a', 'two', [], { clientMessageId: 'two' });
  const sent = [];

  await outbox.drain('session-a', { send: entry => { sent.push(entry.clientMessageId); return true; } });
  assert.deepEqual(sent, ['one']);
  assert.equal(outbox.ack('session-a', 'one', { status: 'accepted', reason: 'envelope_accepted' }), false);
  assert.equal(outbox.listPending('session-a').length, 2);
  assert.equal(outbox.ack('session-a', 'one', {
    status: 'sent', signal: 'durable_row', reason: 'durable_user_message_appended',
  }), true);
  await outbox.drain('session-a', { send: entry => { sent.push(entry.clientMessageId); return true; } });
  assert.deepEqual(sent, ['one', 'two']);
  assert.deepEqual(outbox.listPending('session-a').map(row => row.clientMessageId), ['two']);
});
// A successful transport write used to also arm a retry timer for the same
// still-inflight row -- firing that timer re-sent a prompt the transport had already
// accepted (the successful-send-races-its-own-retry bug). A successful send now
// stays 'inflight' under its own ackDeadlineAt (see the tests above); no retry timer
// is scheduled for it and nothing re-transports it until expireAckDeadlines runs.
test('a successful transport write stays inflight under its ackDeadlineAt without racing a retry timer', async () => {
  const armed = [];
  const { outbox } = harness({
    setTimer(callback, delayMs) {
      armed.push({ callback, delayMs });
      return armed.length;
    },
  });
  outbox.append('session-a', 'one', [], { clientMessageId: 'one' });
  const sent = [];
  const controls = { send: entry => { sent.push(entry.clientMessageId); return { ok: true }; } };

  await outbox.drain('session-a', controls);
  assert.deepEqual(sent, ['one']);
  // From the final review: markInflight now arms its OWN ack-deadline timer -- exactly one timer
  // for the successful send, and it must be the 8100ms ack deadline (ACK_DEADLINE_MS + 100)
  // never a RETRY timer.
  assert.equal(armed.length, 1, 'a successful send must arm exactly one timer (the ack deadline), not a retry timer');
  assert.equal(armed[0].delayMs, 8100, 'the armed timer must be the ack-deadline timer, not a retry backoff');
  const entry = outbox.listPending('session-a')[0];
  assert.equal(entry.state, 'inflight');
  assert.ok(Number.isFinite(entry.ackDeadlineAt), 'the inflight row must carry an ackDeadlineAt');

  await outbox.drain('session-a', controls);
  assert.deepEqual(sent, ['one'], 'a second drain must not re-transport the inflight row');
});
test('a non-retryable transport refusal returns to a terminal failed state', async () => {
  let scheduled = false;
  // From the final review: markInflight now unconditionally arms its own ack-deadline timer
  // (delay ACK_DEADLINE_MS+100 = 8100) BEFORE controls.send runs -- that timer is not the
  // RETRY timer this assertion cares about, so filter it out by its distinguishing delay.
  const { outbox } = harness({ setTimer: (callback, delayMs) => { if (delayMs !== 8100) scheduled = true; return 1; } });
  outbox.append('session-a', 'one', [], { clientMessageId: 'one' });

  await outbox.drain('session-a', {
    send: () => ({ ok: false, error: 'read_only_mirror', retryable: false }),
  });

  const entry = outbox.listPending('session-a')[0];
  assert.equal(entry.state, 'failed');
  assert.equal(entry.stateReason, 'read_only_mirror');
  assert.equal(scheduled, false);
});
test('retryable failure remains pending while terminal failure exposes a restore slot', () => {
  const { outbox } = harness();
  outbox.append('session-a', 'retry me', [], { clientMessageId: 'retry' });
  outbox.fail('session-a', 'retry', 'socket_closed', true);
  assert.equal(outbox.listPending('session-a')[0].state, 'pending');

  outbox.fail('session-a', 'retry', 'owner_mismatch', false);
  assert.equal(outbox.listPending('session-a')[0].state, 'failed');
  assert.equal(outbox.getRestoreSlot('session-a').text, 'retry me');
  assert.equal(outbox.retry('session-a', 'retry'), true);
  assert.equal(outbox.listPending('session-a')[0].state, 'pending');
});
test('capacity evicts acknowledged rows first and never silently drops an unacknowledged prompt', () => {
  const { outbox, diagnostics } = harness({ maxEntriesPerSession: 2 });
  outbox.append('session-a', 'one', [], { clientMessageId: 'one' });
  outbox.append('session-a', 'two', [], { clientMessageId: 'two' });
  const third = outbox.append('session-a', 'three', [], { clientMessageId: 'three' });

  assert.equal(third.clientMessageId, 'three');
  assert.deepEqual(outbox.list('session-a').map(row => row.clientMessageId), ['two', 'three']);
  assert.equal(outbox.getRestoreSlot('session-a').clientMessageId, 'one');
  assert.equal(diagnostics.at(-1).reason, 'unacked_capacity_evict');
});
test('entries age out of automatic retry as unconfirmed without claiming they were not sent', async () => {
  const { outbox, setNow } = harness();
  outbox.append('session-a', 'old', [], { clientMessageId: 'old' });
  setNow(602_000);
  let sends = 0;
  await outbox.drain('session-a', { send: () => { sends += 1; return true; } });

  assert.equal(sends, 0);
  const row = outbox.listPending('session-a')[0];
  assert.equal(row.state, 'unconfirmed');
  assert.equal(row.stateReason, 'retry_window_expired');
});
test('durable replay evidence keeps the entry as an echo-pending ghost, not a deletion', () => {
  // The server keeps no prompt text, so the WS echo is the only remaining
  // durable copy after ack — deleting here (the old contract) meant a replace-mode
  // history page arriving before that echo could erase the prompt unrecoverably.
  // reconcile(), not ack(), is what retires the entry once the echo is proven present.
  const { outbox } = harness();
  outbox.append('session-a', 'one', [], { clientMessageId: 'one' });

  assert.equal(outbox.ack('session-a', 'one', {
    status: 'sent', signal: 'durable_row', reason: 'duplicate_replay',
  }), true);
  const rows = outbox.list('session-a');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'acked-pending-echo');
  assert.equal(outbox.listPending('session-a').length, 0);

  const result = outbox.reconcile('session-a', new Set(['one']));
  assert.deepEqual(result, { acked: ['one'], archived: [] });
  assert.deepEqual(outbox.list('session-a'), []);
});
test('an acked-pending-echo ghost survives a page lacking its echo and is not styled as pending', () => {
  const { outbox } = harness();
  outbox.append('session-a', 'one', [], { clientMessageId: 'one' });
  assert.equal(outbox.ack('session-a', 'one', {
    status: 'sent', signal: 'durable_row', reason: 'durable_user_message_appended',
  }), true);

  // A page that does not yet contain the echo (empty durable set) must not retire it.
  const noEcho = outbox.reconcile('session-a', new Set());
  assert.deepEqual(noEcho, { acked: [], archived: [] });
  assert.equal(outbox.list('session-a').length, 1);

  // The next page that DOES carry the echo's identity retires it.
  const withEcho = outbox.reconcile('session-a', new Set(['one']));
  assert.deepEqual(withEcho, { acked: ['one'], archived: [] });
  assert.deepEqual(outbox.list('session-a'), []);
});
test('an acked-pending-echo ghost ages out after the 7-day TTL like a failed entry', () => {
  const { outbox, diagnostics, setNow } = harness({ failedTtlMs: 7 * 24 * 60 * 60 * 1000 });
  outbox.append('session-a', 'one', [], { clientMessageId: 'one' });
  outbox.ack('session-a', 'one', {
    status: 'sent', signal: 'durable_row', reason: 'durable_user_message_appended',
  });
  setNow(7 * 24 * 60 * 60 * 1000 + 1_001);

  const result = outbox.reconcile('session-a', new Set());

  assert.deepEqual(result, { acked: [], archived: ['one'] });
  assert.deepEqual(outbox.list('session-a'), []);
  assert.equal(outbox.getRestoreSlot('session-a').clientMessageId, 'one');
  assert.equal(diagnostics.at(-1).reason, 'acked_pending_echo_archived');
});
test('master flag off preserves the legacy reason-based acknowledgement contract', () => {
  const { outbox } = harness({ truthEnabled: () => false });
  outbox.append('session-a', 'one', [], { clientMessageId: 'one' });
  assert.equal(outbox.ack('session-a', 'one', {
    status: 'sent', reason: 'durable_user_message_appended',
  }), true);
});
test('reconcile lets durable history overrule a stale client failure without changing the restore slot', () => {
  const { outbox } = harness();
  outbox.append('session-a', 'one', [], { clientMessageId: 'one' });
  outbox.fail('session-a', 'one', 'read_only_mirror', false);
  const restoreBefore = outbox.getRestoreSlot('session-a');

  const result = outbox.reconcile('session-a', new Set(['one']));

  assert.deepEqual(result, { acked: ['one'], archived: [] });
  assert.deepEqual(outbox.list('session-a'), []);
  assert.deepEqual(outbox.getRestoreSlot('session-a'), restoreBefore);
});
test('a failed entry is called not-sent only after a durable-history absence check', () => {
  const { outbox } = harness();
  outbox.append('session-a', 'one', [], { clientMessageId: 'one' });
  outbox.fail('session-a', 'one', 'owner_mismatch', false);
  assert.equal(outbox.list('session-a')[0].verifiedAbsentAt, undefined);

  outbox.reconcile('session-a', new Set());

  assert.equal(outbox.list('session-a')[0].verifiedAbsentAt, 1_000);
});
test('repeated reconcile is idempotent and emits at most once after absence is verified', () => {
  let changes = 0;
  const storage = memoryStorage();
  const { outbox } = harness({ storage });
  outbox.onChange(() => { changes += 1; });
  outbox.append('session-a', 'one', [], { clientMessageId: 'one' });
  outbox.fail('session-a', 'one', 'owner_mismatch', false);
  changes = 0;

  for (let i = 0; i < 20; i += 1) outbox.reconcile('session-a', new Set());

  assert.equal(changes, 1);
});
test('reconcile archives seven-day-old failed entries and reports the archive', () => {
  const { outbox, diagnostics, setNow } = harness({ failedTtlMs: 7 * 24 * 60 * 60 * 1000 });
  outbox.append('session-a', 'old', [], { clientMessageId: 'old' });
  outbox.fail('session-a', 'old', 'owner_mismatch', false);
  setNow(7 * 24 * 60 * 60 * 1000 + 1_001);

  const result = outbox.reconcile('session-a', new Set());

  assert.deepEqual(result, { acked: [], archived: ['old'] });
  assert.deepEqual(outbox.list('session-a'), []);
  assert.equal(outbox.getRestoreSlot('session-a').clientMessageId, 'old');
  assert.equal(diagnostics.at(-1).reason, 'failed_entry_archived');
});
test('queued entries wait for durable dispatch and are never client-drained', async () => {
  const { outbox } = harness();
  outbox.append('session-a', 'queued', [], { clientMessageId: 'queued' });
  assert.equal(outbox.markQueued('session-a', 'queued'), true);
  let sends = 0;

  await outbox.drain('session-a', { send: () => { sends += 1; return true; } });

  assert.equal(sends, 0);
  assert.equal(outbox.list('session-a')[0].state, 'queued');
});
// The drain copies a row's
// viewing-machine images to the session's owning machine, then rewrites the row to the OWNER's
// paths in the SAME persisted row (so a later redrain of that row never copies twice).
test('updateAttachments rewrites a row’s refs to the owner paths and persists the change', () => {
  const storage = memoryStorage();
  const { outbox } = harness({ storage });
  outbox.append('session-a', '[Image #1] go', [
    { id: 'i1', filename: 'h.png', path: '/viewer/h.png', label: '[Image #1]', origin: 'viewer' },
  ], { clientMessageId: 'cid-1' });

  const ok = outbox.updateAttachments('session-a', 'cid-1', [
    // `data` is an in-memory blob the upload path holds; it must never reach the durable row.
    { id: 'i1', filename: 'own.png', path: '/owner/own.png', label: '[Image #1]', data: 'blob' },
  ]);

  assert.equal(ok, true);
  const row = outbox.list('session-a')[0];
  assert.equal(row.attachments.length, 1);
  assert.equal(row.attachments[0].path, '/owner/own.png', 'the row now names the owner path');
  assert.equal(row.attachments[0].origin, undefined, 'the viewer origin is dropped after the copy');
  assert.equal(row.attachments[0].data, undefined, 'an in-memory blob never reaches the row');
  assert.equal(row.text, '[Image #1] go', 'the text is untouched by the rewrite');
  // Durable: a fresh outbox over the same storage sees the rewrite (the next page/reload redrain).
  const reread = PromptOutbox.createPromptOutbox({
    storage, keyPrefix: 'ctm.promptOutbox.', now: () => 1_000, isCurrent: () => true,
    setTimer: () => 0, clearTimer: () => {},
  });
  assert.equal(reread.list('session-a')[0].attachments[0].path, '/owner/own.png');
});
test('updateAttachments is a no-op for an unknown clientMessageId', () => {
  const { outbox } = harness();
  outbox.append('session-a', 'go', [{ id: 'i1', path: '/viewer/h.png' }], { clientMessageId: 'cid-1' });

  assert.equal(outbox.updateAttachments('session-a', 'nope', [{ id: 'i2', path: '/owner/x.png' }]), false);
  assert.equal(outbox.list('session-a')[0].attachments[0].path, '/viewer/h.png',
    'the untouched row keeps its viewer path');
});
test('busy drain parks until a turn-close signal and preserves attempt count', async () => {
  const callbacks = [];
  // From the final review: markInflight now unconditionally arms its own ack-deadline timer
  // (delay ACK_DEADLINE_MS+100 = 8100) before controls.send runs, orphaned once fail() moves
  // the row back to 'pending' below -- this test is about the RETRY timer only, so filter the
  // ack-deadline arm out by its distinguishing delay.
  const { outbox } = harness({
    setTimer: (callback, delayMs) => {
      if (delayMs === 8100) return 0;
      callbacks.push(callback);
      return callbacks.length;
    },
  });
  outbox.append('session-a', 'one', [], { clientMessageId: 'one' });
  let attempts = 0;
  const controls = {
    send: () => {
      attempts += 1;
      return { ok: false, reason: 'session_input_in_flight', retryable: true, parkUntilSignal: true };
    },
  };

  await outbox.drain('session-a', controls);
  assert.equal(attempts, 1);
  assert.equal(callbacks.length, 0);
  assert.equal(outbox.list('session-a')[0].attempts, 1);

  assert.equal(outbox.releasePark('session-a', controls), true);
  assert.equal(callbacks.length, 1);
  callbacks[0]();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 2);
});
test('storage quota failure is fail-open and reported once', () => {
  const storage = { getItem: () => null, setItem: () => { throw new Error('quota'); }, removeItem: () => {} };
  const { outbox, diagnostics } = harness({ storage });
  assert.equal(outbox.append('session-a', 'one'), null);
  assert.equal(outbox.append('session-a', 'two'), null);
  assert.equal(diagnostics.filter(row => row.reason === 'storage_unavailable').length, 1);
});
// ---------------------------------------------------------------------------
// A transported send
// must arm an ack deadline instead of racing its own retry, and state->presentation must be a
// total function over every state the outbox can write.
// ---------------------------------------------------------------------------

test('(RED) PromptOutbox.STATES and .OUTBOX_PRESENTATION are exported and totally cover '
  + "every writable state; acked-pending-echo's badge is null", () => {
  assert.ok(Array.isArray(PromptOutbox.STATES),
    'PromptOutbox.STATES is not yet exported');
  assert.ok(PromptOutbox.OUTBOX_PRESENTATION && typeof PromptOutbox.OUTBOX_PRESENTATION === 'object',
    'PromptOutbox.OUTBOX_PRESENTATION is not yet exported');
  for (const state of PromptOutbox.STATES) {
    const entry = PromptOutbox.OUTBOX_PRESENTATION[state];
    assert.ok(entry, `state "${state}" must have a presentation entry (totality)`);
    assert.ok(entry.badge === null || typeof entry.badge === 'string',
      `state "${state}" badge must be string|null`);
    assert.ok(entry.tray === false || entry.tray === 'verifiedOnly',
      `state "${state}" tray must be false|'verifiedOnly'`);
  }
  assert.equal(PromptOutbox.OUTBOX_PRESENTATION['acked-pending-echo'].badge, null,
    "acked-pending-echo must map to no badge (no 'Sending prompt...' ghost)");
});
test('(RED): markInflight arms an ackDeadlineAt ~8000ms in the future', () => {
  const { outbox } = harness();
  outbox.append('session-a', 'hello', [], { clientMessageId: 'one' });
  outbox.markInflight('session-a', 'one');
  const entry = outbox.list('session-a')[0];
  assert.ok(Number.isFinite(entry.ackDeadlineAt),
    'markInflight must set a numeric ackDeadlineAt');
  assert.ok(Math.abs(entry.ackDeadlineAt - (1000 + 8000)) < 5,
    `ackDeadlineAt must be ~now+8000ms — got ${entry.ackDeadlineAt}`);
});
test('(RED) scheduleRetry must not select an inflight-only row (today it does — the '
  + 'source of the successful-send-races-its-own-retry bug)', () => {
  const { outbox } = harness();
  outbox.append('session-a', 'hello', [], { clientMessageId: 'one' });
  outbox.markInflight('session-a', 'one');
  assert.equal(outbox.scheduleRetry('session-a', {}), false,
    "RED: scheduleRetry must return false when the only row is 'inflight' (today: true)");
});
test('(RED) drain (which delegates to drainOnce) must not call controls.send for an '
  + 'inflight row (today it does)', async () => {
  const { outbox } = harness();
  outbox.append('session-a', 'hello', [], { clientMessageId: 'one' });
  outbox.markInflight('session-a', 'one');
  let sendCalled = false;
  await outbox.drain('session-a', { send: () => { sendCalled = true; return true; } });
  assert.equal(sendCalled, false,
    "RED: drainOnce must not re-transport an 'inflight' row (today it does)");
});
test('(RED) expireAckDeadlines moves an expired inflight row to unconfirmed with '
  + "stateReason 'ack_deadline'", () => {
  const { outbox, setNow } = harness();
  outbox.append('session-a', 'hello', [], { clientMessageId: 'one' });
  outbox.markInflight('session-a', 'one');
  assert.equal(typeof outbox.expireAckDeadlines, 'function',
    'expireAckDeadlines is not yet exported');
  setNow(1000 + 8001);
  outbox.expireAckDeadlines('session-a');
  const entry = outbox.list('session-a')[0];
  assert.equal(entry.state, 'unconfirmed');
  assert.equal(entry.stateReason, 'ack_deadline');
});
// From the final review: before this fix, expireAckDeadlines only ran when something ELSE called
// drainPromptOutboxes -- a send lost on a half-open socket showed "Sending" forever with no
// drain in sight. markInflight now arms its OWN one-shot timer (ackDeadlineMs + 100) that calls
// expireAckDeadlines by itself, with no drain call anywhere in this test.
test('markInflight arms a self-firing ack-deadline timer -- advancing past '
  + 'ackDeadlineMs+100 with no drain call expires the row to unconfirmed and emits a change', () => {
  const timers = fakeTimers();
  const { outbox, setNow } = harness({ setTimer: timers.setTimer, clearTimer: timers.clearTimer });
  outbox.append('session-a', 'hello', [], { clientMessageId: 'one' });
  outbox.markInflight('session-a', 'one');
  let changeCount = 0;
  let sendCalled = false;
  outbox.onChange(() => { changeCount += 1; });

  setNow(1_000 + 8_100);
  timers.advance(8_100); // the armed delay is ackDeadlineMs (8000) + 100 -- no outbox.drain call

  const entry = outbox.list('session-a')[0];
  assert.equal(entry.state, 'unconfirmed');
  assert.equal(entry.stateReason, 'ack_deadline');
  assert.ok(changeCount > 0, 'expireAckDeadlines must emit a change event when a row actually expires');
  assert.equal(sendCalled, false, 'the ack-deadline timer must never itself transport/drain a row');
});
// Reconcile itself is provenance-agnostic — it retires whatever
// clientMessageIds are in the durableUuids Set it is handed. A later change had the caller
// (memda-session.js reconcileOutboxAgainstHistory) build that Set only from page rows
// that carry a real historyRowUuid (or a stamped durableEcho), never a bare client-side
// optimistic append — so a page row with historyRowUuid is what proves an
// acked-pending-echo ghost's durability and lets it retire. This pins reconcile's half of
// that contract: once a durable page row's id is in the Set, the ghost is retired.
test('a durable page row (historyRowUuid-sourced id) in the reconcile Set retires '
  + 'an acked-pending-echo ghost', () => {
  const { outbox } = harness();
  outbox.append('session-a', 'one', [], { clientMessageId: 'one' });
  assert.equal(outbox.ack('session-a', 'one', {
    status: 'sent', signal: 'durable_row', reason: 'durable_user_message_appended',
  }), true);
  assert.equal(outbox.list('session-a')[0].state, 'acked-pending-echo');

  // Simulates reconcileOutboxAgainstHistory's durableUuids Set, built only from history
  // page rows carrying message.historyRowUuid — never a bare optimistic echo.
  const durableUuidsFromHistoryRowUuidPages = new Set(['one']);
  const result = outbox.reconcile('session-a', durableUuidsFromHistoryRowUuidPages);
  assert.deepEqual(result, { acked: ['one'], archived: [] });
  assert.deepEqual(outbox.list('session-a'), []);
});
// ---------------------------------------------------------------------------
// The fix (process epoch): 'inflight' is a promise of THIS process. A row left
// 'inflight' by a DIFFERENT process (a crash/reload — the commit gate's
// prompt-loss-incident-replay.test.js pins the end-to-end replay) must still be replayed
// while a SAME-process/epoch inflight row must never be re-selected by scheduleRetry or
// drainOnce (that churn is exactly what the fix removed) nor expired by expireAckDeadlines.
// ---------------------------------------------------------------------------

test('process epoch: scheduleRetry/drainOnce never select a SAME-epoch inflight row', async () => {
  const storage = memoryStorage();
  const { outbox } = harness({ storage, processEpoch: 'epoch-same' });
  outbox.append('session-a', 'hello', [], { clientMessageId: 'one' });
  outbox.markInflight('session-a', 'one');

  assert.equal(outbox.scheduleRetry('session-a', {}), false,
    'a same-epoch inflight row must not be selected by scheduleRetry');
  let sendCalled = false;
  await outbox.drain('session-a', { send: () => { sendCalled = true; return true; } });
  assert.equal(sendCalled, false, 'a same-epoch inflight row must not be re-transported by drain');
});
test('process epoch: scheduleRetry/drainOnce select a DIFFERENT-epoch inflight row and '
  + 're-mark it under the new epoch', async () => {
  const storage = memoryStorage();
  // Instance A (an earlier process) marks the row inflight and "dies" mid-send.
  const { outbox: outboxA } = harness({ storage, processEpoch: 'epoch-a' });
  outboxA.append('session-a', 'hello', [], { clientMessageId: 'one' });
  outboxA.markInflight('session-a', 'one');

  // Instance B (a new process/epoch, same storage) sees a stale inflight row.
  const { outbox: outboxB } = harness({ storage, processEpoch: 'epoch-b' });
  assert.equal(outboxB.scheduleRetry('session-a', {}), true,
    'a different-epoch inflight row must be selected by scheduleRetry, like pending');

  const sent = [];
  await outboxB.drain('session-a', { send: entry => { sent.push(entry.clientMessageId); return true; } });
  assert.deepEqual(sent, ['one'], 'the stale row is replayed exactly once by the new epoch');
  const entry = outboxB.list('session-a')[0];
  assert.equal(entry.state, 'inflight');
  assert.equal(entry.attemptEpoch, 'epoch-b', 'the replayed row is re-marked under the new epoch');
});
test('process epoch: expireAckDeadlines ignores a DIFFERENT-epoch inflight row (it is '
  + 'replayed, not expired)', () => {
  const storage = memoryStorage();
  const { outbox: outboxA, setNow: setNowA } = harness({ storage, processEpoch: 'epoch-a' });
  outboxA.append('session-a', 'hello', [], { clientMessageId: 'one' });
  outboxA.markInflight('session-a', 'one');
  setNowA(1000 + 8001); // past the ack deadline, but only in A's clock

  const { outbox: outboxB } = harness({ storage, processEpoch: 'epoch-b' });
  outboxB.expireAckDeadlines('session-a');
  const entry = outboxB.list('session-a')[0];
  assert.equal(entry.state, 'inflight', 'a different-epoch inflight row must not be expired');
  assert.equal(entry.attemptEpoch, 'epoch-a');
});

// ============================================================================
// The `waiting` state — the ONE "kept, will send" outcome the desktop composer parks a prompt in
// when the session cannot take it yet. The generic drain (public/js/prompt-outbox-drain.js)
// re-selects it on every trigger, it is exempt from the automatic-retry window, it is retired
// to a restorable `failed` row after the 7-day TTL, and Cancel removes it unless in flight.
// ============================================================================
test('markWaiting parks a row as waiting with its reason and the "Queued" presentation', () => {
  const { outbox } = harness();
  assert.ok(outbox.append('s-wait', 'hold this', [], { clientMessageId: 'conv_wait_1' }));
  assert.equal(outbox.markWaiting('s-wait', 'conv_wait_1', 'relay_no_link'), true);
  const [waiting] = outbox.list('s-wait');
  assert.equal(waiting.state, 'waiting');
  assert.equal(waiting.waitReason, 'relay_no_link');
  assert.equal(waiting.stateReason, '', 'waiting is a reason, not a failure');
  assert.equal(PromptOutbox.OUTBOX_PRESENTATION.waiting.badge, 'Queued');
  assert.deepEqual(outbox.listPending('s-wait').map(entry => entry.state), ['waiting'],
    'a waiting row is still deliverable');
  assert.deepEqual(outbox.sessionsWithRows(), ['s-wait'], 'the generic drain can name the session');
  assert.equal(outbox.markWaiting('s-wait', 'no-such-row', 'relay_no_link'), false);
});
test('drain re-selects a waiting row and it is exempt from autoRetryWindowMs', async () => {
  const { outbox, setNow } = harness({ autoRetryWindowMs: 600_000 });
  outbox.append('s-wait', 'kept', [], { clientMessageId: 'conv_wait_2' });
  outbox.markWaiting('s-wait', 'conv_wait_2', 'relay_no_link');
  // A pending row of the same age is what the window retires; the waiting row must not be.
  outbox.append('s-window', 'stale pending', [], { clientMessageId: 'conv_pending_2' });
  const sent = [];
  const stale = [];
  setNow(1_000 + 700_000);
  await outbox.drain('s-wait', { send: entry => { sent.push(entry.clientMessageId); return { ok: true }; } });
  await outbox.drain('s-window', { send: entry => { stale.push(entry.clientMessageId); return { ok: true }; } });
  assert.deepEqual(sent, ['conv_wait_2'], 'the waiting row is re-selected past the retry window');
  assert.deepEqual(stale, [], 'the pending row is what the retry window retires');
  assert.equal(outbox.list('s-window')[0].state, 'unconfirmed');
  assert.equal(outbox.list('s-wait')[0].state, 'inflight');
});
test('a controls result marked waiting keeps the row; a plain refusal fails it', async () => {
  const { outbox } = harness();
  outbox.append('s-ctrl-wait', 'kept', [], { clientMessageId: 'conv_ctrl_wait' });
  await outbox.drain('s-ctrl-wait', { send: () => ({ ok: false, waiting: true, reason: 'session_busy' }) });
  const waiting = outbox.list('s-ctrl-wait')[0];
  assert.equal(waiting.state, 'waiting', 'waiting keeps the row instead of failing it');
  assert.equal(waiting.waitReason, 'session_busy');

  outbox.append('s-ctrl-fail', 'gone', [], { clientMessageId: 'conv_ctrl_fail' });
  await outbox.drain('s-ctrl-fail', { send: () => ({ ok: false, retryable: false, reason: 'session_not_live' }) });
  assert.equal(outbox.list('s-ctrl-fail')[0].state, 'failed');
  assert.equal(outbox.list('s-ctrl-fail')[0].stateReason, 'session_not_live');
});
test('a waiting row past the 7-day TTL is retired to a restorable failed row', () => {
  const { outbox, setNow, diagnostics } = harness({ failedTtlMs: 7 * 24 * 60 * 60 * 1000 });
  outbox.append('s-expire', 'too long waiting', [], { clientMessageId: 'conv_expire_1' });
  outbox.markWaiting('s-expire', 'conv_expire_1', 'transport_unavailable');
  assert.equal(PromptOutbox.WAITING_EXPIRED_REASON, 'waiting_expired');
  setNow(1_000 + 8 * 24 * 60 * 60 * 1000);
  outbox.reconcile('s-expire', []);
  const [retired] = outbox.list('s-expire');
  assert.equal(retired.state, 'failed');
  assert.equal(retired.stateReason, 'waiting_expired');
  assert.equal(retired.text, 'too long waiting', 'the text is never dropped');
  assert.equal(outbox.getRestoreSlot('s-expire').clientMessageId, 'conv_expire_1');
  assert.ok(diagnostics.some(diagnostic => diagnostic.reason === 'waiting_entry_expired'));
});
test('Cancel removes a pending or waiting row and returns it; an in-flight row is never removed', () => {
  const { outbox } = harness();
  outbox.append('s-cancel', 'pending one', [], { clientMessageId: 'conv_cancel_pending' });
  const removed = outbox.cancel('s-cancel', 'conv_cancel_pending');
  assert.equal(removed.clientMessageId, 'conv_cancel_pending');
  assert.equal(removed.text, 'pending one', 'the text comes back to the composer');
  assert.deepEqual(outbox.list('s-cancel'), []);

  outbox.append('s-cancel', 'waiting one', [], { clientMessageId: 'conv_cancel_waiting' });
  outbox.markWaiting('s-cancel', 'conv_cancel_waiting', 'relay_no_link');
  assert.equal(outbox.cancel('s-cancel', 'conv_cancel_waiting').text, 'waiting one');
  assert.deepEqual(outbox.list('s-cancel'), []);

  outbox.append('s-cancel', 'on the wire', [], { clientMessageId: 'conv_cancel_inflight' });
  outbox.markInflight('s-cancel', 'conv_cancel_inflight');
  assert.equal(outbox.cancel('s-cancel', 'conv_cancel_inflight'), null, 'an in-flight row is already sent');
  assert.equal(outbox.list('s-cancel')[0].state, 'inflight');
  assert.equal(outbox.cancel('s-cancel', 'no-such-row'), null);
});
