'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDesktopOwnerAccess, createReconnectCoordinator, safeReturnPath } = require('../public/js/desktop-auth-bootstrap');
function deferred() {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
}
// The phone posts
// its pane item ids so draft rows and durable queue rows share identity, and an open idle
// queue builder reloads its draft on a queue-draft echo or a queue-state delivery frame.
function createPhoneQueueReconcileHarness(overrides = {}) {
  const { createPrivateQueueActions } = require('../public/m/private-queue-actions');
  const lease = Object.freeze({ current: true });
  const pane = overrides.pane || {
    open: true,
    sessionId: 'session-a',
    saving: false,
    sending: false,
    editingIndex: -1,
    items: [],
    requestSeq: 0,
  };
  const state = { queueBuilder: pane, auth: { stepUpFresh: true } };
  const calls = [];
  const responses = overrides.responses || (() => ({ ok: true }));
  const queue = createPrivateQueueActions({
    getState: () => state,
    captureLease: () => lease,
    isLeaseCurrent: (candidate) => candidate === lease,
    needsStepUp: () => false,
    isOwnerIntent: () => false,
    withStepUp: async () => true,
    setAuthStepUpStale() {},
    setConnection() {},
    makeDraftPayload: (target) => ({ mode: target.mode || 'manual', items: target.items.map((item) => ({ ...item })) }),
    pendingEntries: (target) => target.items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => String(item.status || 'pending').toLowerCase() !== 'sent'),
    normalizeItem: (item, index) => ({ id: item?.id || `normalized-${index}`, text: item?.text || '', images: item?.images || [], status: item?.status || 'pending' }),
    itemText: (item) => item.text || '',
    setStatus() {},
    setBusy() {},
    render() {},
    api: async (path, options = {}) => {
      calls.push({ path, method: options.method, body: options.body });
      return responses(path, options);
    },
  });
  return { queue, pane, state, calls };
}
test('reconnect coordinator waits for the actual candidate READY barrier and closes stale candidates', async () => {
  const timers = [];
  let candidate;
  let current = true;
  let connected = 0;
  let reconnected = 0;
  const coordinator = createReconnectCoordinator({
    prepareReconnect: async () => {},
    connect: () => { connected += 1; candidate = { readyState: 0, close() { this.readyState = 3; } }; return candidate; },
    isCurrent: (value) => current && value === candidate,
    isReady: (value) => value.readyState === 1 && value.hello === true,
    isClosed: (value) => value.readyState === 3,
    transitionDeadline: () => ({ retryDelayMs: 70000 }),
    onReconnected: () => { reconnected += 1; },
    setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; },
    clearTimeout: () => {},
    now: () => 0,
  });
  coordinator.start({ retryDelayMs: 0 });
  timers.shift().fn();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(connected, 1);
  assert.equal(timers.at(-1).delay, 100);
  candidate.hello = true;
  candidate.readyState = 1;
  timers.shift().fn();
  assert.equal(reconnected, 1);
  assert.equal(coordinator.isRunning(), false);

  let stale;
  const staleTimers = [];
  const staleCoordinator = createReconnectCoordinator({
    prepareReconnect: async () => {},
    connect: () => { stale = { readyState: 0, closed: false, close() { this.closed = true; this.readyState = 3; } }; return stale; },
    isCurrent: () => false,
    isReady: () => false,
    isClosed: (value) => value.readyState === 3,
    transitionDeadline: () => ({ retryDelayMs: 70000 }),
    setTimeout: (fn, delay) => { staleTimers.push({ fn, delay }); return staleTimers.length; },
    clearTimeout: () => {},
    now: () => 0,
  });
  staleCoordinator.start({ retryDelayMs: 0 });
  staleTimers.shift().fn();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(stale.closed, true);
  assert.equal(staleTimers.at(-1).delay, 30000);
});
test('mobile command ids require secure entropy and preserve validated persisted ids exactly', () => {
  const policy = require('../public/m/command-outcome-policy');
  assert.throws(() => policy.createId({}), /secure_command_id_unavailable/);
  const values = [7];
  const ids = new Set();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const id = policy.createId({ getRandomValues(bytes) { bytes.fill(values[0]++); return bytes; } });
    assert.match(id, /^phone_[0-9a-f]{32}$/u);
    ids.add(id);
  }
  assert.equal(ids.size, 2);
  for (const id of [' phone_a', 'phone_a ', 'x'.repeat(161), 'bad\nkey', 'bad\ud800']) assert.equal(policy.validId(id), false);
  const legacy = policy.normalizeEntry({ id: 'bad\nkey', type: 'session.send_message', body: { text: 'keep me' }, status: 'queued' }, { types: new Set(), messageTypes: new Set() });
  assert.equal(legacy.status, 'invalid');
  assert.equal(legacy.id, 'bad\nkey');
  const stored = 'legacy-phone-id-without-truncation';
  assert.equal(policy.capture({ id: stored, type: 'session.send_message', body: {} }).tuple.id, stored);
});
test('mobile immutable command capture canonicalizes object keys and rejects unsafe bodies', () => {
  const policy = require('../public/m/command-outcome-policy');
  const left = policy.capture({ id: 'phone_a', type: 'session.select_choice', body: { value: '1', nested: { z: 2, a: 'x' } } });
  const right = policy.capture({ id: 'phone_a', type: 'session.select_choice', body: { nested: { a: 'x', z: 2 }, value: '1' } });
  assert.equal(left.canonical, right.canonical);
  assert.equal(policy.same(left.tuple, right.tuple), true);
  assert.equal(policy.same(left.tuple, { ...right.tuple, body: { value: '2' } }), false);
  assert.equal(Object.isFrozen(left.tuple.body.nested), true);
  assert.equal(policy.capture({ id: 'phone_a', type: 'x', body: { value: 'valid 😃' } }).tuple.body.value, 'valid 😃');
  assert.equal(policy.capture({ id: 'phone_a', type: 'x', body: { value: 'invalid\ud800' } }).tuple.body.value, 'invalid\ud800');
  assert.throws(() => policy.capture({ id: 'phone_a', type: 'x', body: { get value() { return 1; } } }), /accessor/);
  const sparse = []; sparse.length = 1;
  assert.throws(() => policy.capture({ id: 'phone_a', type: 'x', body: sparse }), /sparse/);
  const extraArrayKey = [];
  Object.defineProperty(extraArrayKey, '4294967295', { value: 'not-an-array-index', enumerable: true });
  assert.throws(() => policy.capture({ id: 'phone_a', type: 'x', body: extraArrayKey }), /host_object/);
  const cyclic = {}; cyclic.self = cyclic;
  assert.throws(() => policy.capture({ id: 'phone_a', type: 'x', body: cyclic }), /cycle/);
  assert.throws(() => policy.capture({ id: 'phone_a', type: 'x', body: { value: NaN } }), /number/);
  assert.throws(() => policy.capture({ id: 'phone_a', type: 'x', body: 'x'.repeat(policy.MAX_BODY_BYTES) }), /too_large/);
});
// The "pause every uncertainty" contract is deleted. A transport loss (no
// HTTP answer at all) or a client deadline reconciles on the schedule, a `pending` answer reconciles,
// and a definite refusal settles as not_delivered — only the explicit same-id transient families below
// stay `retry_same` under the normal backoff.
test('mobile command failure policy reconciles uncertainty and retries only same-id transient outcomes', () => {
  const policy = require('../public/m/command-outcome-policy');
  const entry = { id: 'phone_a', type: 'session.send_message', body: { text: 'hello' }, status: 'sending' };
  assert.equal(policy.classifyFailure(entry, new Error('network failed')), 'reconciling'); // No HTTP answer at all — the server may have run it, so reconcile (never park)
  assert.equal(policy.classifyFailure(entry, Object.assign(new Error('unresolved'), {
    status: 503, payload: { error: 'remote_command_unresolved' },
  })), 'reconciling'); // The registry stamps remote_command_unresolved outcome 'pending' — the phone re-asks on the reconcile schedule
  assert.equal(policy.classifyFailure({ ...entry, type: 'session.select_choice' }, Object.assign(new Error('choice read unavailable'), {
    status: 503, code: 'choice_read_unavailable', payload: { type: 'session.select_choice', error: 'choice_read_unavailable', result: { ok: false, error: 'choice_read_unavailable' } },
  })), 'not_delivered'); // choice_read_unavailable is a definite no-effect refusal, never a park
  assert.equal(policy.classifyFailure(entry, Object.assign(new Error('denied'), { status: 403, payload: { error: 'forbidden' } })), 'not_delivered');
  assert.equal(policy.classifyFailure(entry, Object.assign(new Error('partial'), {
    status: 400, payload: { result: { error: 'session_not_live', submission_id: 'sub-1', submission_status: 'failed' } },
  })), 'not_delivered'); // an answer WITH submission evidence is a real refusal, not the pre-dispatch re-mint below
  assert.equal(policy.classifyFailure(entry, Object.assign(new Error('preflight'), {
    status: 400, payload: { type: entry.type, result: { ok: false, error: 'session_not_live' } },
  })), 'known_no_effect_new_id');
  for (const code of ['remote_command_conflict', 'remote_command_carried_input_unavailable', 'choice_verify_failed', 'enter_refused_after_text', 'handler_failed']) {
    assert.equal(policy.classifyFailure(entry, Object.assign(new Error(code), { status: 400, payload: { error: code } })), 'not_delivered');
  }
  for (const status of ['blocked', 'failed', 'needs_attention', 'typed', 'queued']) {
    assert.equal(policy.classifyFailure(entry, Object.assign(new Error(status), { status: 400, payload: { status } })), 'not_delivered');
  }
  assert.equal(policy.classifyFailure(entry, Object.assign(new Error('auth lookup'), {
    status: 503, payload: { error: 'unauthorized', auth_error: 'device_token_lookup_failed', retryable: true },
  })), 'retry_same'); // The temporary-auth family still retries the SAME id under the normal backoff
  assert.equal(policy.classifyFailure(entry, Object.assign(new Error('server failure'), { status: 500, payload: { error: 'internal_error' } })), 'not_delivered');
  assert.equal(policy.classifyFailure(entry, Object.assign(new Error('submission failed'), {
    status: 503, payload: { error: 'submission_failed', retryable: true, result: { ok: false, status: 'failed', submission_id: 'sub-503', submission_status: 'failed' } },
  })), 'not_delivered');
  assert.equal(policy.classifyFailure(entry, Object.assign(new Error('owner revoked'), {
    status: 503, payload: { error: 'owner_session_revoked', retryable: true },
  })), 'not_delivered'); // a revoked owner session is permanent — not a same-id transient
  for (const code of ['device_token_lookup_failed', 'owner_auth_unavailable', 'owner_session_unavailable', 'owner_session_lookup_failed']) {
    assert.equal(policy.classifyFailure(entry, Object.assign(new Error(code), {
      status: 503, payload: { error: code, retryable: true },
    })), 'retry_same');
  }
  assert.equal(policy.automaticRetryAllowed({ status: 'needs_attention' }), false);
});
test('mobile outbox restores an interrupted manual-check pin and reconciles it against the original id', () => {
  const policy = require('../public/m/command-outcome-policy');
  const options = {
    types: new Set(['memda.send_message', 'session.send_message']),
    messageTypes: new Set(['memda.send_message', 'session.send_message']),
    providerKey: (value) => String(value || ''),
  };
  const body = {
    session_id: 'session-pin-a',
    text: '  preserve exact body text  \n',
    model_id: 'gpt-5.5',
    model_provider: 'openai',
    fingerprint: 'fingerprint-do-not-drop',
    custom: { nested: { unknown: 'retain exactly', order: ['a', 'b'] } },
  };
  const raw = {
    id: 'phone_manual_check_pin_01', type: 'memda.send_message', body,
    command: { id: 'phone_manual_check_pin_01', type: 'memda.send_message', body },
    sessionId: 'session-pin-a', text: 'Display-only label', actionKey: 'session-pin-a:reply',
    attempts: 1, manualCheck: true, status: 'sending',
  };
  const entry = policy.normalizeEntry(raw, options);
  assert.equal(entry.status, 'reconciling'); // An interrupted manual check replays the SAME immutable id — reconcile, never park
  assert.equal(policy.same(entry.command, raw.command), true);
  assert.deepEqual(entry.body, body);
  assert.equal(entry.body.text, body.text);
  assert.equal(entry.body.custom.nested.unknown, 'retain exactly');
  assert.equal(policy.automaticRetryAllowed(entry), true); // A reconciling row is still in flight, so the phone keeps re-asking
});
test('mobile outbox pins continuity metadata outside the command and reconciles mismatched generations', () => {
  const policy = require('../public/m/command-outcome-policy');
  const options = { types: new Set(['session.send_message']), messageTypes: new Set(['session.send_message']), providerKey: (value) => String(value || '') };
  const key = 'a'.repeat(64), otherKey = 'b'.repeat(64);
  const command = { id: 'phone_continuity_01', type: 'session.send_message', body: { session_id: 'session-a', text: 'deliver exact draft' } };
  const raw = { ...command, body: command.body, command, sessionId: 'session-a', text: 'deliver exact draft', status: 'queued', attempts: 0, privateContinuityKey: key };
  const current = policy.normalizeEntry(raw, { ...options, privateContinuityKey: key });
  assert.equal(current.privateContinuityKey, key);
  assert.equal(current.status, 'queued');
  assert.deepEqual(current.command, command);
  const mismatched = policy.normalizeEntry(raw, { ...options, privateContinuityKey: otherKey });
  assert.equal(mismatched.id, command.id);
  assert.equal(mismatched.privateContinuityKey, key);
  assert.deepEqual(mismatched.command, command);
  assert.deepEqual(mismatched.body, command.body);
  assert.equal(mismatched.status, 'reconciling'); // A different sign-in reconciles against the ORIGINAL id (the server namespace-checks it and answers 409 remote_command_conflict if it truly belongs elsewhere)
  assert.equal(mismatched.lastError, ''); // No fixed review sentence survives on the row
  assert.equal(policy.automaticRetryAllowed(mismatched), true); // Reconciling is still in flight, so the same-id replay is allowed
  const legacy = policy.normalizeEntry({ ...raw, privateContinuityKey: undefined }, options);
  assert.equal(legacy.status, 'queued', 'default policy remains compatible when continuity is not configured');
});
test('mobile approval outbox drops unknown decisions instead of normalizing them to allow', () => {
  const policy = require('../public/m/command-outcome-policy');
  const options = {
    types: new Set(['approval.respond']),
    messageTypes: new Set(),
    providerKey: (value) => String(value || ''),
  };
  const entry = policy.normalizeEntry({ id: 'phone_unknown_approval_01', type: 'approval.respond',
    body: { session_id: 'session-approval-a', approval_id: 'approval-a', decision: 'maybe', text: 'Resolve approval' },
    sessionId: 'session-approval-a', text: 'Resolve approval', attempts: 1, status: 'retrying' }, options);
  assert.equal(entry, null);
});
// One approval intent is (session, approval request, decision). Before the fix the
// local action key was `session:approval:allow`, so a later request for the same session reused the
// older attempted row's identity during local queue merging, so two
// pending approvals for one session collapsed into one in mergeEntries.
test('mobile approval outbox keys include the approval request id so distinct requests never collide', () => {
  const policy = require('../public/m/command-outcome-policy');
  const options = {
    types: new Set(['approval.respond']),
    messageTypes: new Set(),
    providerKey: (value) => String(value || ''),
  };
  const raw = (id, approvalId, decision, extra = {}) => ({ id, type: 'approval.respond',
    body: { session_id: 'session-approval-a', approval_id: approvalId, decision },
    sessionId: 'session-approval-a', status: 'queued', attempts: 0, ...extra });
  const first = policy.normalizeEntry(raw('phone_approval_key_01', 'approval-1', 'allow'), options);
  const second = policy.normalizeEntry(raw('phone_approval_key_02', 'approval-2', 'allow'), options);
  const denied = policy.normalizeEntry(raw('phone_approval_key_03', 'approval-1', 'deny'), options);
  assert.notEqual(first.actionKey, second.actionKey, 'a different approval request must not reuse the first key');
  assert.notEqual(first.actionKey, denied.actionKey, 'allow and deny stay separate intents');
  assert.equal(typeof policy.approvalActionKey, 'function');
  assert.equal(first.actionKey, policy.approvalActionKey('session-approval-a', 'approval-1', 'allow'));
  assert.equal(policy.approvalActionKey('session-approval-a', 'approval-1', 'approve'), first.actionKey, 'approve normalizes to allow');
  assert.equal(policy.approvalActionKey('session-approval-a', 'approval-1', 'allow'),
    policy.approvalActionKey('session-approval-a', 'approval-1', 'allow'), 'the same request and decision stay deduped');
  const merged = policy.mergeEntries([first], [second], (item) => policy.normalizeEntry(item, options));
  assert.deepEqual(merged.map((entry) => entry.id).sort(), ['phone_approval_key_01', 'phone_approval_key_02'],
    'two distinct approval requests must both survive a merge');
});
// A saved/migrated approval row takes the request-specific key from its saved body while its
// immutable command tuple stays byte-for-byte equivalent, so a replay reuses the original command id.
test('mobile approval outbox migrates a legacy approval key without touching the immutable command', () => {
  const policy = require('../public/m/command-outcome-policy');
  const options = {
    types: new Set(['approval.respond']),
    messageTypes: new Set(),
    providerKey: (value) => String(value || ''),
  };
  const command = { id: 'phone_approval_legacy_01', type: 'approval.respond',
    body: { session_id: 'session-approval-b', approval_id: 'approval-b', decision: 'allow' } };
  const entry = policy.normalizeEntry({ id: command.id, type: command.type, body: command.body, command,
    sessionId: 'session-approval-b', text: 'Approve exact approval', actionKind: 'approval',
    actionKey: 'session-approval-b:approval:allow', attempts: 1, status: 'needs_attention',
    lastError: 'Delivery outcome needs review' }, options);
  assert.equal(entry.id, command.id);
  assert.equal(entry.actionKey, policy.approvalActionKey('session-approval-b', 'approval-b', 'allow'),
    'a legacy row is normalized to the request-specific key from its saved body');
  assert.equal(policy.same(entry.command, command), true);
  assert.deepEqual(entry.command, command);
  assert.equal(entry.status, 'reconciling'); // A stored review row WITH a frozen command loads as reconciling — one same-id replay settles it
  // The fixed review sentence is deleted, so a blank row state yields an empty line — never invented copy.
  assert.equal(policy.outboxReviewStatus({ lastError: '  ' }), '');
  assert.equal(policy.outboxReviewStatus({ lastError: 'Delivery outcome needs review' }), 'Delivery outcome needs review');
});
test('mobile attempted legacy outbox rows preserve the complete original JSON body without inventing a pin', () => {
  const policy = require('../public/m/command-outcome-policy');
  const options = {
    types: new Set(['memda.send_message', 'session.send_message']),
    messageTypes: new Set(['memda.send_message', 'session.send_message']),
    providerKey: (value) => String(value || ''),
  };
  const body = {
    session_id: 'session-legacy-a', text: '  exact legacy text  ', model_id: 'gpt-4.1',
    model_route_mode: 'pinned', attachments: [{ path: '/tmp/a.png', filename: 'a.png' }],
    unknown: { nested: ['preserve', { whitespace: ' x ' }] },
  };
  const entry = policy.normalizeEntry({ id: 'phone_legacy_attempt_01', type: 'memda.send_message', body,
    sessionId: 'session-legacy-a', text: 'Display-only label', attempts: 2, status: 'retrying' }, options);
  assert.equal(entry.status, 'not_delivered'); // An attempted row with no frozen command was never sent — an honest not_delivered, not a park
  assert.equal(Object.hasOwn(entry, 'command'), false);
  assert.deepEqual(entry.body, body);
  assert.equal(entry.body.unknown.nested[1].whitespace, ' x ');
  assert.equal(policy.automaticRetryAllowed(entry), false);
});
test('phone health action constructor is inert and a retired provider test cannot continue writes', async () => {
  const { createPrivateHealthActions } = require('../public/m/private-health-actions');
  const leaseA = Object.freeze({ actor: 'A' });
  let current = true;
  let releaseTest;
  let apiCalls = 0;
  let refreshes = 0;
  let renders = 0;
  const state = { memda: { health: { current_issue: { id: 'alert-a', provider: 'provider-a' } }, healthTest: null } };
  const actions = createPrivateHealthActions({
    getState: () => state,
    captureLease: () => leaseA,
    isCurrent: (lease) => lease === leaseA && current,
    api: async () => {
      apiCalls += 1;
      if (apiCalls === 1) return new Promise((resolve) => { releaseTest = resolve; });
      return { ok: true };
    },
    refreshMemdaHealth: async () => { refreshes += 1; },
    renderMemda: () => { renders += 1; },
    memdaHealthProviderLabel: (provider) => provider,
    privateScopeChangedError: () => Object.assign(new Error('private scope changed'), { code: 'private_scope_changed' }),
  });

  assert.equal(typeof actions.testProvider, 'function');
  assert.equal(apiCalls, 0);
  assert.equal(refreshes, 0);
  assert.equal(renders, 0);
  const operation = actions.testProvider();
  await Promise.resolve();
  assert.equal(apiCalls, 1);
  current = false;
  releaseTest({ ok: true });
  await assert.rejects(operation, (err) => err.code === 'private_scope_changed');
  assert.equal(apiCalls, 1, 'a retired action must not issue its follow-on alert DELETE');
  assert.equal(refreshes, 0);
  assert.equal(state.memda.healthTest.message, 'Testing provider-a...');
  assert.equal(renders, 1, 'only the initial same-lease render is allowed');
});
test('phone worktree action constructor is inert and stale skill resolution cannot send a fallback', async () => {
  const { createPrivateWorktreeActions } = require('../public/m/private-worktree-actions');
  const leaseA = Object.freeze({ actor: 'A' });
  const leaseB = Object.freeze({ actor: 'B' });
  const targetA = Object.freeze({ sessionId: 'session-a', title: 'A work', isMain: false });
  const targetB = Object.freeze({ sessionId: 'session-b', title: 'B work', isMain: false });
  const sheet = { hidden: false };
  let lease = leaseA;
  let releaseLookup, lookupStarted;
  const lookup = new Promise((resolve) => { releaseLookup = resolve; });
  const started = new Promise((resolve) => { lookupStarted = resolve; });
  let apiCalls = 0, sends = 0, renders = 0;
  const state = { worktreeFinish: { open: true, busy: false, error: '', target: targetA, action: 'finish', requestSeq: 4, skill: null, skillLoading: false, skillResolved: false } };
  const actions = createPrivateWorktreeActions({
    state,
    captureLease: () => lease,
    isCurrent: (candidate) => candidate === lease,
    api: async () => { apiCalls += 1; lookupStarted(); return lookup; },
    mobileSkillIntentPath: () => '/api/skills/resolve-intent?intent=finish_and_merge',
    sanitizeSkillName: (name) => String(name || ''),
    getSheet: () => sheet,
    renderWorktreeFinishSheet: () => { renders += 1; },
    worktreeFinishPlan: () => ({ disabled: false }),
    worktreeFinishCommand: () => 'plain fallback must not be sent',
    sendRemoteMessage: async () => { sends += 1; },
    remoteSendErrorMessage: () => '',
    refresh: async () => {},
    closeWorktreeFinishSheet: () => { sheet.hidden = true; state.worktreeFinish.open = false; },
    toast() {},
    privateScopeChangedError: () => Object.assign(new Error('private scope changed'), { code: 'private_scope_changed' }),
  });

  assert.equal(apiCalls, 0);
  assert.equal(sends, 0);
  assert.equal(renders, 0);
  const operation = actions.confirmWorktreeFinish();
  await started;
  lease = leaseB;
  state.worktreeFinish = { open: true, busy: false, error: 'B sheet', target: targetB, action: 'finish', requestSeq: 1, skill: null, skillLoading: false, skillResolved: false };
  releaseLookup({ ok: true, skill: null });
  await operation;
  assert.equal(sends, 0);
  assert.equal(state.worktreeFinish.error, 'B sheet');
  assert.equal(state.worktreeFinish.busy, false);
  assert.equal(state.worktreeFinish.target, targetB);
  assert.equal(renders, 2, 'only A’s initial busy/render updates were allowed');
});
test('phone worktree action pins target scalar fields while its skill lookup is held', async () => {
  const { createPrivateWorktreeActions } = require('../public/m/private-worktree-actions');
  const lease = Object.freeze({ actor: 'same-lease' });
  const target = {
    sessionId: 'session-a', title: 'A work', agent: 'codex', branch: 'branch-a', dirtyFiles: 2,
    unmergedCommits: 1, isMain: false, worktreeName: 'worktree-a', worktreePath: '/worktrees/a',
    cwd: '/worktrees/a', lastAgentOutputAt: '2026-10-10T10:00:00.000Z',
  };
  const sheet = { hidden: false };
  let releaseLookup, lookupStarted;
  const lookup = new Promise((resolve) => { releaseLookup = resolve; });
  const started = new Promise((resolve) => { lookupStarted = resolve; });
  const apiPaths = [];
  const commands = [];
  const sent = [];
  const state = { worktreeFinish: { open: true, busy: false, error: '', target, action: 'finish', requestSeq: 9, skill: null, skillLoading: false, skillResolved: false } };
  const actions = createPrivateWorktreeActions({
    state,
    captureLease: () => lease,
    isCurrent: (candidate) => candidate === lease,
    api: async (path) => { apiPaths.push(path); lookupStarted(); return lookup; },
    mobileSkillIntentPath: (_intent, capturedTarget) => `/skill?session=${capturedTarget.sessionId}&branch=${capturedTarget.branch}&path=${capturedTarget.worktreePath}`,
    sanitizeSkillName: (name) => String(name || ''),
    getSheet: () => sheet,
    renderWorktreeFinishSheet() {},
    worktreeFinishPlan: () => ({ disabled: false }),
    worktreeFinishCommand: (capturedTarget) => {
      commands.push({ ...capturedTarget });
      return `Finish ${capturedTarget.title} on ${capturedTarget.branch} at ${capturedTarget.worktreePath}`;
    },
    sendRemoteMessage: async (_type, body) => { sent.push(body); },
    remoteSendErrorMessage: () => '',
    refresh: async () => {},
    closeWorktreeFinishSheet: () => { sheet.hidden = true; state.worktreeFinish.open = false; },
    toast() {},
    privateScopeChangedError: () => Object.assign(new Error('private scope changed'), { code: 'private_scope_changed' }),
  });

  const operation = actions.confirmWorktreeFinish();
  await started;
  Object.assign(target, {
    title: 'mutated title', branch: 'branch-b', dirtyFiles: 99, worktreePath: '/worktrees/b', cwd: '/worktrees/b',
  });
  releaseLookup({ ok: true, skill: { name: 'review-and-merge', eligible: true } });
  await operation;

  assert.deepEqual(apiPaths, ['/skill?session=session-a&branch=branch-a&path=/worktrees/a']);
  assert.deepEqual(commands, [{
    sessionId: 'session-a', title: 'A work', agent: 'codex', branch: 'branch-a', dirtyFiles: 2,
    unmergedCommits: 1, isMain: false, worktreeName: 'worktree-a', worktreePath: '/worktrees/a',
    cwd: '/worktrees/a', lastAgentOutputAt: '2026-10-10T10:00:00.000Z',
  }]);
  assert.deepEqual(sent, [{ session_id: 'session-a', text: 'Finish A work on branch-a at /worktrees/a' }]);
});
test('mobile invalid oversized queue body keeps only a bounded recoverable draft and cannot be pinned', () => {
  const policy = require('../public/m/command-outcome-policy');
  const options = { types: new Set(['session.send_message']), messageTypes: new Set(['session.send_message']), providerKey: (value) => String(value || '') };
  const draft = 'recoverable draft '.repeat(3000);
  const entry = policy.normalizeEntry({ id: 'phone_invalid_draft_01', type: 'session.send_message',
    body: { session_id: 'session-invalid', text: draft, huge: 'x'.repeat(policy.MAX_BODY_BYTES) },
    sessionId: 'session-invalid', text: draft, attempts: 1, status: 'retrying' }, options);
  assert.equal(entry.status, 'invalid');
  assert.equal(Object.hasOwn(entry, 'command'), false);
  assert.ok(entry.text.length <= 8192);
  assert.equal(entry.body.text, entry.text);
  assert.equal(policy.automaticRetryAllowed(entry), false);
});
test('mobile outbox pins reject type, session, and body conflicts without retargeting', () => {
  const policy = require('../public/m/command-outcome-policy');
  const options = { types: new Set(['session.send_message', 'memda.send_message']), messageTypes: new Set(['session.send_message', 'memda.send_message']), providerKey: (value) => String(value || '') };
  const command = { id: 'phone_pin_conflict_01', type: 'memda.send_message', body: {
    session_id: 'session-captured', text: 'captured', model_id: 'gpt-5.5',
  } };
  const makeRaw = (overrides = {}) => ({
    id: command.id, type: command.type, body: command.body, command,
    sessionId: 'session-captured', text: 'captured', attempts: 1, status: 'retrying',
    ...overrides,
  });
  for (const raw of [
    makeRaw({ type: 'session.send_message' }),
    makeRaw({ sessionId: 'session-other' }),
    makeRaw({ body: { ...command.body, text: 'mutated outer body' } }),
    makeRaw({ command: { ...command, type: 'session.send_message' } }),
    makeRaw({ command: { ...command, body: { ...command.body, session_id: 'session-other' } } }),
  ]) {
    const entry = policy.normalizeEntry(raw, options);
    assert.equal(entry.status, 'invalid');
    assert.equal(policy.automaticRetryAllowed(entry), false);
    assert.equal(entry.id, command.id);
    assert.equal(policy.normalizeEntry(entry, options).status, 'invalid');
  }
});
test('mobile outbox merge retains every distinct attempted command beyond capacity and reconciles same-id conflicts', () => {
  const policy = require('../public/m/command-outcome-policy');
  const options = { types: new Set(['session.send_message']), messageTypes: new Set(['session.send_message']), providerKey: (value) => String(value || '') };
  const normalize = (raw) => policy.normalizeEntry(raw, options);
  const command = (id, text) => ({ id, type: 'session.send_message', body: { session_id: 'session-merge-a', text } });
  const persisted = (id, text) => {
    const item = command(id, text);
    return { ...item, command: item, sessionId: 'session-merge-a', text, actionKey: 'shared-reply',
      attempts: 1, nextAttemptAt: 0, status: 'needs_attention' };
  };
  const primary = Array.from({ length: 50 }, (_, index) => persisted(`phone_merge_${index}`, `body-${index}`));
  const extra = persisted('phone_merge_extra', 'extra body');
  const merged = policy.mergeEntries(primary, [extra], normalize);
  assert.equal(merged.length, 51);
  assert.equal(merged.some((entry) => entry.id === primary[0].id), true);
  assert.equal(merged.find((entry) => entry.id === extra.id).body.text, 'extra body');
  const conflict = policy.mergeEntries([persisted('phone_merge_conflict', 'original body')], [persisted('phone_merge_conflict', 'other body')], normalize);
  assert.equal(conflict.length, 1);
  assert.equal(conflict[0].status, 'reconciling'); // Two disagreeing copies of one id are not a park — keep the frozen-command copy and reconcile it
  assert.equal(conflict[0].body.text, 'original body');
  const invalidCopy = { ...persisted('phone_merge_invalid_conflict', 'original body'), status: 'invalid',
    command: { id: 'phone_merge_invalid_conflict', type: 'memda.send_message', body: { session_id: 'session-other', text: 'wrong target' } } };
  const collision = policy.mergeEntries([persisted('phone_merge_invalid_conflict', 'original body')], [invalidCopy], normalize);
  assert.equal(collision.some((entry) => entry.id === 'phone_merge_invalid_conflict' && entry.status === 'reconciling'), true); // The copy with a frozen command survives as reconciling
  assert.equal(collision.filter((entry) => entry.status === 'invalid').every((entry) => !policy.automaticRetryAllowed(entry)), true); // the invalid copy is still never auto-retried
});
test('mobile command capture bounds repeated DAG traversal before visiting an over-budget leaf', () => {
  const policy = require('../public/m/command-outcome-policy');
  let leafVisits = 0;
  const leaf = new Proxy({ value: 'x'.repeat(1024) }, {
    getOwnPropertyDescriptor(target, key) {
      if (key === 'value' && ++leafVisits === 257) throw new Error('read_past_canonical_byte_budget');
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  let dag = leaf;
  for (let depth = 0; depth < 9; depth += 1) dag = { left: dag, right: dag };
  let error = null;
  try { policy.capture({ id: 'phone_dag_bound', type: 'session.send_message', body: { session_id: 'session-dag', payload: dag } }); }
  catch (caught) { error = caught; }
  assert.equal(error?.message, 'command_body_too_large');
  assert.ok(leafVisits < 257, `visited ${leafVisits} leaves before rejecting the body`);
});
test('mobile command capture applies the depth cap when a cached DAG subtree is reused deeper', () => {
  const policy = require('../public/m/command-outcome-policy');
  const shared = { value: 'retained' };
  let deep = shared;
  for (let depth = 0; depth < policy.MAX_BODY_DEPTH + 1; depth += 1) deep = { next: deep };
  assert.throws(() => policy.capture({ id: 'phone_dag_depth', type: 'session.send_message', body: { left: shared, right: deep } }), /too_deep/);
});
test('mobile command capture matches serialized DAG depth at the exact accepted boundary', () => {
  const policy = require('../public/m/command-outcome-policy');
  const shared = { text: 'fixture' };
  let boundary = shared;
  for (let depth = 0; depth < policy.MAX_BODY_DEPTH - 2; depth += 1) boundary = { child: boundary };
  const dag = { a: shared, b: boundary };
  const dagCapture = policy.capture({ id: 'phone_dag_boundary', type: 'session.send_message', body: dag });
  const expanded = JSON.parse(JSON.stringify(dag));
  const expandedCapture = policy.capture({ id: 'phone_json_boundary', type: 'session.send_message', body: expanded });
  assert.equal(JSON.stringify(dagCapture.tuple.body), JSON.stringify(expandedCapture.tuple.body));
  assert.doesNotThrow(() => policy.capture({ id: 'phone_roundtrip_boundary', type: 'session.send_message', body: JSON.parse(JSON.stringify(dagCapture.tuple.body)) }));
});
test('mobile command capture rejects equivalent shared and serialized values past the depth boundary', () => {
  const policy = require('../public/m/command-outcome-policy');
  const fixtures = [null, 7, true, 'fixture', ['fixture']];
  for (const [index, value] of fixtures.entries()) {
    const shared = Array.isArray(value) ? value : { value };
    let nested = shared;
    for (let depth = 0; depth < policy.MAX_BODY_DEPTH - 1; depth += 1) nested = { child: nested };
    const dag = { a: shared, b: nested };
    const expanded = JSON.parse(JSON.stringify(dag));
    assert.throws(() => policy.capture({ id: `phone_deep_dag_${index}`, type: 'session.send_message', body: dag }), /too_deep/);
    assert.throws(() => policy.capture({ id: `phone_deep_json_${index}`, type: 'session.send_message', body: expanded }), /too_deep/);
  }
});
test('mobile command capture accepts empty containers at the maximum depth', () => {
  const policy = require('../public/m/command-outcome-policy');
  let nested = {};
  for (let depth = 0; depth < policy.MAX_BODY_DEPTH; depth += 1) nested = { child: nested };
  assert.doesNotThrow(() => policy.capture({ id: 'phone_empty_container_boundary', type: 'session.send_message', body: nested }));
});
test('phone history skill facade is inert and a retired same-id load cannot return B prompts or select B through A control', async () => {
  const { createPrivateHistorySkillActions } = require('../public/m/private-history-skill-actions');
  const lease = Object.freeze({ scope: 'same-owner' });
  let requestCount = 0;
  let releaseA;
  let markAStarted;
  const aStarted = new Promise((resolve) => { markAStarted = resolve; });
  const input = { id: 'detail-input', value: '$b', selectionStart: 2, selectionEnd: 2 };
  const controlA = { id: 'old-rendered-A-control' };
  const controlB = { id: 'current-rendered-B-control' };
  const state = {
    activeSession: { id: 'same-session', agent: 'codex', cwd: '/same/worktree' },
    detail: { sessionId: 'same-session', messages: [] },
    promptHistory: { sessionId: null, lease: null, prompts: [], index: -1, draft: '', loading: false, loaded: false,
      requestSeq: 0, applying: false, loadPromise: null, loadLease: null, loadSessionId: null },
    skillPicker: { requestSeq: 5, visible: true, items: [{ name: 'B-only-skill' }], index: 0,
      inputId: 'detail-input', input, lease, sessionId: 'same-session', agent: 'codex', cwd: '/same/worktree',
      triggerInfo: { trigger: '$', start: 0, end: 2, query: 'b' }, itemElements: [controlB],
      context: { lease, requestSeq: 5, input, inputId: 'detail-input', target: { sessionId: 'same-session', agent: 'codex', cwd: '/same/worktree' },
        text: '$b', selection: { start: 2, end: 2 }, triggerInfo: { trigger: '$', start: 0, end: 2, query: 'b' } } },
  };
  let composerWrites = 0;
  let historyRenders = 0;
  const actions = createPrivateHistorySkillActions({
    state,
    captureLease: () => lease,
    isCurrent: (candidate) => candidate === lease,
    api: async () => {
      requestCount += 1;
      if (requestCount === 1) {
        markAStarted();
        return new Promise((resolve) => { releaseA = resolve; });
      }
      return { prompts: [{ text: 'B-only historical prompt' }] };
    },
    seedPromptHistoryFromTimeline() {},
    updatePromptHistoryStrip() { historyRenders += 1; },
    privateScopeChangedError: () => Object.assign(new Error('private scope changed'), { code: 'private_scope_changed' }),
    getComposerInput: () => input,
    getComposerText: (target) => target?.value || '',
    getComposerSelection: (target) => ({ start: target?.selectionStart ?? 0, end: target?.selectionEnd ?? 0 }),
    findSkillTriggerInText: () => ({ trigger: '$', start: 0, end: 2, query: 'b' }),
    applySkillCompletionToText: (value, trigger, item) => ({ value: `${value.slice(0, trigger.start)}$${item.name} `, cursor: value.length + 8 }),
    setComposerText: () => { composerWrites += 1; },
    setComposerStatus() {},
    autoSizeComposer() {},
    updateComposerState() {},
    renderMobileSkillPicker() {},
  });

  assert.equal(typeof actions.warmPromptHistory, 'function');
  assert.equal(typeof actions.selectMobileSkillItem, 'function');
  assert.equal(requestCount, 0);
  assert.equal(historyRenders, 0);
  assert.equal(composerWrites, 0);

  actions.resetPromptHistory('same-session');
  const oldLoad = actions.warmPromptHistory({ id: 'same-session' }, { refresh: true });
  await aStarted;
  actions.resetPromptHistory('same-session');
  const currentLoad = actions.warmPromptHistory({ id: 'same-session' }, { refresh: true });
  assert.deepEqual(await currentLoad, [{ text: 'B-only historical prompt', timestamp: '' }]);
  releaseA({ prompts: [{ text: 'A-only historical prompt' }] });
  assert.deepEqual(await oldLoad, [], 'an old caller gets a neutral result, never B’s current prompts');
  assert.deepEqual(state.promptHistory.prompts, [{ text: 'B-only historical prompt', timestamp: '' }]);
  assert.equal(state.promptHistory.loaded, true);

  assert.equal(actions.selectMobileSkillItem(0, controlA), false, 'a detached A button cannot select B’s current index');
  assert.equal(composerWrites, 0);
  assert.equal(actions.selectMobileSkillItem(0, controlB), true, 'the current rendered B button remains selectable');
  assert.equal(composerWrites, 1);
});
test('phone skill selection writes the completion with the caret after the insert and never un-focuses the composer', () => {
  // Picking a skill must not close the keyboard, so the composer keeps
  // focus and the caret lands right after the inserted text plus a trailing space. The selection write
  // is the contract the render spec proves in the browser; its focus/caret shape is pinned here without
  // a browser — the composer focus is never disabled (`focus: false` would drop the keyboard) and the
  // cursor is the end of the inserted completion.
  const { createPrivateHistorySkillActions } = require('../public/m/private-history-skill-actions');
  const lease = Object.freeze({ scope: 'wp-k' });
  const input = { id: 'detail-input', value: 'after i /', selectionStart: 9, selectionEnd: 9 };
  const control = { id: 'wp-k-row-0', isConnected: true, dataset: { skillIndex: '0' } };
  const triggerInfo = { trigger: '/', start: 8, end: 9, query: '' };
  const state = {
    activeSession: { id: 'wp-k-session', agent: 'codex', cwd: '/wp-k' },
    detail: { messages: [] },
    promptHistory: { sessionId: null, lease: null, prompts: [], index: -1, draft: '', loading: false, loaded: false,
      requestSeq: 0, applying: false, loadPromise: null, loadLease: null, loadSessionId: null, loadRequestSeq: null },
    skillPicker: { requestSeq: 1, visible: true, items: [{ name: 'high-agency' }], index: 0,
      inputId: 'detail-input', input, lease, sessionId: 'wp-k-session', agent: 'codex', cwd: '/wp-k',
      triggerInfo: { ...triggerInfo }, itemElements: [control],
      context: { lease, requestSeq: 1, input, inputId: 'detail-input',
        target: { sessionId: 'wp-k-session', agent: 'codex', cwd: '/wp-k' },
        text: 'after i /', selection: { start: 9, end: 9 }, triggerInfo: { ...triggerInfo } } },
  };
  const writes = [];
  const actions = createPrivateHistorySkillActions({
    state,
    captureLease: () => lease,
    isCurrent: (candidate) => candidate === lease,
    api: async () => ({ prompts: [] }),
    seedPromptHistoryFromTimeline() {},
    updatePromptHistoryStrip() {},
    privateScopeChangedError: () => Object.assign(new Error('private scope changed'), { code: 'private_scope_changed' }),
    getComposerInput: () => input,
    getComposerText: (target) => target?.value || '',
    getComposerSelection: (target) => ({ start: target?.selectionStart ?? 0, end: target?.selectionEnd ?? 0 }),
    findSkillTriggerInText: () => ({ ...triggerInfo }),
    applySkillCompletionToText: (value, trigger, item) => {
      const replacement = `/${item.name} `;
      return { value: `${value.slice(0, trigger.start)}${replacement}`, cursor: trigger.start + replacement.length };
    },
    setComposerText: (text, opts) => { writes.push({ text, opts }); },
    setComposerStatus() {},
    autoSizeComposer() {},
    updateComposerState() {},
    getSkillPickerElement: () => null,
  });

  assert.equal(actions.selectMobileSkillItem(0, control), true);
  assert.equal(writes.length, 1, 'exactly one composer write');
  assert.equal(writes[0].text, 'after i /high-agency ');
  assert.notEqual(writes[0].opts.focus, false, 'the selection never disables composer focus');
  assert.equal(writes[0].opts.cursor, 'after i /high-agency '.length, 'the caret lands after the inserted text + trailing space');
  assert.equal(state.skillPicker.visible, false, 'the picker hides after the selection');
  // The phone selects on `touchend` AND a mouse/AT `click` may follow the same gesture,
  // so a second selection after the picker hid must be a no-op -- it may not double-insert or write
  // the composer again.
  assert.equal(actions.selectMobileSkillItem(0, control), false, 'a second selection after the hide is a no-op');
  assert.equal(writes.length, 1, 'the no-op second selection writes nothing');
  assert.equal(writes[0].text, 'after i /high-agency ', 'the completion is not applied twice');
});
test('phone history does not treat a null API result as loaded empty history', async () => {
  const { createPrivateHistorySkillActions } = require('../public/m/private-history-skill-actions');
  const lease = Object.freeze({ scope: 'current' });
  const state = { activeSession: { id: 'current-session' }, detail: { messages: [] }, promptHistory: {
    sessionId: null, lease: null, prompts: [], index: -1, draft: '', loading: false, loaded: false,
    requestSeq: 0, applying: false, loadPromise: null, loadLease: null, loadSessionId: null, loadRequestSeq: null,
  } };
  const actions = createPrivateHistorySkillActions({
    state,
    captureLease: () => lease,
    isCurrent: (candidate) => candidate === lease,
    api: async () => null,
    seedPromptHistoryFromTimeline() {},
    updatePromptHistoryStrip() {},
    privateScopeChangedError: () => Object.assign(new Error('private scope changed'), { code: 'private_scope_changed' }),
  });

  await assert.rejects(actions.warmPromptHistory({ id: 'current-session' }), /Prompt history response was unavailable/);
  assert.deepEqual(state.promptHistory.prompts, []);
  assert.equal(state.promptHistory.loaded, false);
  assert.equal(state.promptHistory.loading, false);
  assert.equal(state.promptHistory.loadPromise, null);
});
test('phone history and skill deferred dispatch recheck their captured owner before calling api', async () => {
  const { createPrivateHistorySkillActions } = require('../public/m/private-history-skill-actions');
  const leaseA = Object.freeze({ scope: 'A' });
  const leaseB = Object.freeze({ scope: 'B' });
  let currentLease = leaseA;
  const input = { id: 'detail-input', value: '$a', selectionStart: 2, selectionEnd: 2 };
  const state = { activeSession: { id: 'same-session', agent: 'codex', cwd: '/A' }, detail: { messages: [] },
    promptHistory: { sessionId: null, lease: null, prompts: [], index: -1, draft: '', loading: false, loaded: false,
      requestSeq: 0, applying: false, loadPromise: null, loadLease: null, loadSessionId: null, loadRequestSeq: null },
    skillPicker: { requestSeq: 0, visible: false, items: [], index: 0, triggerInfo: null, inputId: '', input: null,
      lease: null, sessionId: '', agent: '', cwd: '', text: '', selectionStart: 0, selectionEnd: 0, context: null,
      itemsContext: null, itemElements: [] } };
  const calls = [];
  const actions = createPrivateHistorySkillActions({
    state,
    captureLease: () => currentLease,
    isCurrent: (candidate) => candidate === currentLease,
    api: async (path) => { calls.push({ path, principal: currentLease.scope }); return { prompts: [] }; },
    seedPromptHistoryFromTimeline() {}, updatePromptHistoryStrip() {},
    isComposerInputCurrent: (candidate) => candidate === input,
    getComposerInput: () => input,
    getComposerText: (candidate) => candidate.value,
    getComposerSelection: (candidate) => ({ start: candidate.selectionStart, end: candidate.selectionEnd }),
    getSkillTargetForInput: () => state.activeSession,
    mobileSkillAutocompletePath: (query, target) => `/api/skills/autocomplete?q=${query}&id=${target.id}`,
    findSkillTriggerInText: (text, start, end) => text.startsWith('$') && start === end
      ? { trigger: '$', start: 0, end: 1, query: text.slice(1) } : null,
    sanitizeSkillName: (name) => String(name || ''), getSkillPickerElement: () => null,
  });

  actions.resetPromptHistory('same-session');
  const historyA = actions.warmPromptHistory({ id: 'same-session' }, { refresh: true });
  actions.resetPromptHistory('same-session');
  currentLease = leaseB;
  state.promptHistory.lease = leaseB;
  assert.deepEqual(await historyA, [], 'retired history dispatch returns neutral');

  currentLease = leaseA;
  state.promptHistory.lease = leaseA;
  const skillA = actions.updateMobileSkillPicker(input);
  actions.hideMobileSkillPicker();
  currentLease = leaseB;
  assert.equal(await skillA, false, 'retired skill dispatch returns neutral');
  assert.deepEqual(calls, [], 'neither queued callback dispatches an A path using B authority');

  currentLease = leaseA;
  actions.resetPromptHistory('same-session');
  const supersededHistory = actions.warmPromptHistory({ id: 'same-session' }, { refresh: true });
  actions.resetPromptHistory('same-session');
  const currentHistory = actions.warmPromptHistory({ id: 'same-session' }, { refresh: true });
  assert.deepEqual(await supersededHistory, [], 'same-owner replacement suppresses the queued older history request');
  assert.deepEqual(await currentHistory, [], 'the current history request still dispatches and resolves');

  const supersededSkill = actions.updateMobileSkillPicker(input);
  const currentSkill = actions.updateMobileSkillPicker(input);
  assert.equal(await supersededSkill, false, 'same-owner replacement suppresses the queued older skill request');
  assert.equal(await currentSkill, true, 'the current skill request still dispatches and resolves');
  assert.deepEqual(calls.map((call) => call.principal), ['A', 'A'], 'only current same-owner operations reach api');

  currentLease = leaseB;
  state.activeSession = { id: 'same-session', agent: 'codex', cwd: '/B' };
  state.promptHistory.lease = leaseB;
  const current = actions.warmPromptHistory({ id: 'same-session' }, { refresh: true });
  const currentSkillB = actions.updateMobileSkillPicker(input);
  await Promise.all([current, currentSkillB]);
  assert.deepEqual(calls.map((call) => call.principal), ['A', 'A', 'B', 'B'], 'current requests still dispatch');
});
test('phone queue mutation cannot continue after its original lease retires while the action is in flight', async () => {
  const { createPrivateQueueActions } = require('../public/m/private-queue-actions');
  let releaseAction;
  let actionEntered;
  const gate = new Promise((resolve) => { releaseAction = resolve; });
  const entered = new Promise((resolve) => { actionEntered = resolve; });
  const leaseA = Object.freeze({ principal: 'A' });
  const leaseB = Object.freeze({ principal: 'B' });
  const state = { auth: { deviceId: 'A' }, queueBuilder: { open: true, sessionId: 'same-session', items: [] } };
  let currentLease = leaseA;
  let actions = 0;
  const queue = createPrivateQueueActions({
    getState: () => state,
    captureLease: () => currentLease,
    isLeaseCurrent: (lease) => lease === currentLease,
    privateScopeChangedError: () => Object.assign(new Error('scope changed'), { code: 'private_scope_changed' }),
  });
  // Step-up removed 12-01: runMutation runs the action inline once and only fence-checks around it.
  const mutation = queue.runMutation(async () => { actions += 1; actionEntered(); await gate; return 'done'; });
  await entered;
  currentLease = leaseB;
  state.queueBuilder = { open: true, sessionId: 'same-session', items: [] };
  releaseAction();
  await assert.rejects(mutation, (error) => error.code === 'private_scope_changed');
  assert.equal(actions, 1, 'the action ran once — there is no confirmation to re-run');
});
test('phone queue save posts its exact captured JSON body once', async () => {
  const { createPrivateQueueActions } = require('../public/m/private-queue-actions');
  const lease = Object.freeze({ current: true });
  const pane = { open: true, sessionId: 'same-session', items: [{ id: 'draft-row', text: 'captured', images: [{ path: '/one.png' }] }] };
  const state = { auth: { stepUpFresh: false }, queueBuilder: pane };
  const puts = [];
  const queue = createPrivateQueueActions({
    getState: () => state, captureLease: () => lease, isLeaseCurrent: (candidate) => candidate === lease,
    makeDraftPayload: (target) => ({ mode: 'manual', items: target.items.map((item) => ({ ...item, images: item.images.slice() })) }),
    pendingEntries: (target) => target.items.map((item, index) => ({ item, index })).filter(({ item }) => item.status !== 'sent'),
    api: async (path, options) => { puts.push({ path, body: options.body }); return { ok: true }; },
    setStatus() {}, setBusy() {}, render() {},
  });
  // The body is captured synchronously; a later edit to the pane cannot reach the wire.
  const saving = queue.saveDraft();
  pane.items[0].text = 'later edit';
  pane.items[0].images[0].path = '/later.png';
  assert.equal(await saving, true);
  assert.equal(puts.length, 1, 'one save is one PUT — no confirmation pass, no retry');
  assert.equal(puts[0].path, '/api/queue-draft/same-session');
  assert.deepEqual(puts[0].body, { mode: 'manual', items: [{ id: 'draft-row', text: 'captured', images: [{ path: '/one.png' }] }] });
});
test('phone queue superseded manual save neither paints its result nor strands its busy bit', async () => {
  const { createPrivateQueueActions } = require('../public/m/private-queue-actions');
  let releaseFirst;
  let firstEntered;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  const entered = new Promise((resolve) => { firstEntered = resolve; });
  const lease = Object.freeze({ current: true });
  const pane = { open: true, sessionId: 'same-session', saving: false, items: [{ id: 'row', text: 'manual A', images: [] }] };
  const state = { queueBuilder: pane };
  const writes = [];
  const statuses = [];
  const reports = [];
  let call = 0;
  const queue = createPrivateQueueActions({
    getState: () => state, captureLease: () => lease, isLeaseCurrent: (candidate) => candidate === lease,
    makeDraftPayload: (target) => ({ mode: 'manual', items: target.items.map((item) => ({ ...item, images: item.images.slice() })) }),
    pendingEntries: (target) => target.items.map((item, index) => ({ item, index })), itemText: (item) => item.text,
    api: async (path, options) => {
      writes.push({ path, body: options.body });
      call += 1;
      if (call === 1) { firstEntered(); await gate; }
      return { ok: true };
    },
    setStatus: (_origin, text, kind) => { statuses.push({ text, kind }); },
    reportError: (...args) => { reports.push(args); },
    setBusy: (_origin, field, busy) => { if (field === 'saving') pane.saving = busy; }, render() {},
  });
  const manual = queue.saveDraft();
  await entered;
  pane.items[0].text = 'newer silent B';
  assert.equal(await queue.saveDraft({ silent: true }), true, 'the newer silent save dispatches on its own');
  assert.equal(pane.saving, true, 'the manual operation still owns its busy indicator while its PUT is in flight');
  releaseFirst();
  assert.equal(await manual, false, 'the superseded manual save resolves neutrally');
  assert.deepEqual(statuses, [], 'the obsolete manual result cannot paint its completion/error state');
  assert.deepEqual(reports, [], 'the obsolete manual result emits no error telemetry');
  assert.equal(pane.saving, false, 'the original manual busy owner clears its flag even though its result token was superseded');
});
test('phone queue save does not retry a refused PUT — a single send is final', async () => {
  const { createPrivateQueueActions } = require('../public/m/private-queue-actions');
  const lease = Object.freeze({ current: true });
  const pane = { open: true, sessionId: 'same-session', items: [{ id: 'row', text: 'captured body', images: [{ path: '/before.png' }] }] };
  const state = { auth: { stepUpFresh: true }, queueBuilder: pane };
  const requests = [];
  const queue = createPrivateQueueActions({
    getState: () => state, captureLease: () => lease, isLeaseCurrent: (candidate) => candidate === lease,
    makeDraftPayload: (target) => ({ mode: 'manual', items: target.items.map((item) => ({ ...item, images: item.images.slice() })) }),
    pendingEntries: (target) => target.items.map((item, index) => ({ item, index })), itemText: (item) => item.text,
    api: async (path, options) => {
      requests.push({ path, method: options.method, body: options.body });
      throw Object.assign(new Error('step_up_required'), { code: 'step_up_required' });
    },
    setStatus() {}, setBusy() {}, render() {},
  });
  await assert.rejects(queue.saveDraft(), /step_up_required/);
  assert.deepEqual(requests, [
    { path: '/api/queue-draft/same-session', method: 'PUT', body: { mode: 'manual', items: [{ id: 'row', text: 'captured body', images: [{ path: '/before.png' }] }] } },
  ], 'a refused save is never retried — the passkey step-up retry was removed 12-01');
});
test('phone queue send follows original row identity across reorder and ignores a retired pane', async () => {
  const { createPrivateQueueActions } = require('../public/m/private-queue-actions');
  const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
  const leaseA = Object.freeze({ principal: 'A' });
  let currentLease = leaseA;
  const itemA = { id: 'A', title: 'A', text: 'send A', images: [], status: 'pending' };
  const itemB = { id: 'B', title: 'B', text: 'keep B', images: [], status: 'pending' };
  const paneA = { open: true, sessionId: 'same-session', items: [itemA, itemB], mode: 'manual' };
  const state = { queueBuilder: paneA, auth: { stepUpFresh: true } };
  const create = deferred();
  const started = deferred();
  let activeCreate = create;
  let activeStarted = started;
  const calls = [];
  const drafts = [];
  const queue = createPrivateQueueActions({
    getState: () => state, captureLease: () => currentLease, isLeaseCurrent: (lease) => lease === currentLease,
    needsStepUp: () => false, isOwnerIntent: () => false, withStepUp: async () => true,
    setAuthStepUpStale() {}, setConnection() {},
    makeDraftPayload: (target) => ({ mode: target.mode, items: target.items.map((item) => ({ ...item })) }),
    pendingEntries: (target) => target.items.map((item, index) => ({ item, index })).filter(({ item }) => item.status !== 'sent'),
    itemText: (item) => item.text || '',
    api: async (path, options) => {
      calls.push({ path, body: options?.body });
      if (path === '/api/queues') { activeStarted.resolve(); return activeCreate.promise; }
      if (path.endsWith('/next')) return { status: 'done', items: [] };
      drafts.push(options.body);
      return { ok: true };
    },
    setStatus() {}, setBusy() {}, render() {},
  });
  const sending = queue.sendQueue({ all: false });
  await started.promise;
  paneA.items.reverse();
  create.resolve({ status: 'idle', items: [] });
  assert.equal(await sending, true);
  assert.equal(itemA.status, 'sent', 'reordered original A row is updated by identity');
  assert.equal(itemB.status, 'pending');
  assert.deepEqual(drafts.at(-1).items.map((item) => [item.id, item.status]), [['B', 'pending'], ['A', 'sent']]);

  const itemC = { id: 'C', title: 'C', text: 'retired command', images: [], status: 'pending' };
  const paneC = { open: true, sessionId: 'same-session', items: [itemC], mode: 'manual' };
  state.queueBuilder = paneC;
  const createB = deferred();
  const startedB = deferred();
  activeCreate = createB;
  activeStarted = startedB;
  const callsBeforeB = calls.length;
  const sendsB = queue.sendQueue({ all: false });
  await startedB.promise;
  const leaseB = Object.freeze({ principal: 'B' });
  const paneB = { open: true, sessionId: 'same-session', items: [{ id: 'B-only', title: 'B', text: 'B draft', images: [], status: 'pending' }], mode: 'manual' };
  currentLease = leaseB;
  state.queueBuilder = paneB;
  createB.resolve({ status: 'running', items: [{ status: 'sent' }] });
  assert.equal(await sendsB, false, 'A create continuation returns neutral after lease/pane retirement');
  assert.equal(calls.length, callsBeforeB + 1, 'stale A does not call /next or save B draft');
  assert.equal(paneB.items[0].status, 'pending');
  assert.deepEqual(paneB.items.map((item) => item.text), ['B draft']);
});
test('phone queue retirement clears private local controls without persistence effects', () => {
  const { createPrivateQueueActions } = require('../public/m/private-queue-actions');
  const lease = Object.freeze({ current: true });
  const pane = { open: true, sessionId: 'private-session', loading: true, saving: true, sending: true, error: 'private error', status: 'private status',
    statusKind: 'error', mode: 'auto', items: [{ text: 'private prompt' }], editingIndex: 0, editDraft: 'private edit', requestSeq: 2 };
  const state = { queueBuilder: pane };
  const elements = {
    'queue-builder-sheet': { hidden: false },
    'queue-builder-list': { textContent: 'private row', replaceChildren() { this.textContent = ''; }, innerHTML: 'private row' },
    'queue-builder-input': { value: 'private input' },
    'queue-builder-subtitle': { textContent: 'private subtitle' },
    'queue-builder-status': { textContent: 'private status' },
  };
  let apiCalls = 0;
  const queue = createPrivateQueueActions({
    getState: () => state, captureLease: () => lease, isLeaseCurrent: (candidate) => candidate === lease,
    getElementById: (id) => elements[id], api: async () => { apiCalls += 1; },
  });
  queue.retire();
  assert.equal(pane.open, false);
  assert.equal(pane.sessionId, '');
  assert.deepEqual(pane.items, []);
  assert.equal(pane.editDraft, '');
  assert.equal(elements['queue-builder-sheet'].hidden, true);
  assert.equal(elements['queue-builder-list'].textContent, '');
  assert.equal(elements['queue-builder-input'].value, '');
  assert.equal(elements['queue-builder-subtitle'].textContent, '');
  assert.equal(elements['queue-builder-status'].textContent, '');
  assert.equal(apiCalls, 0, 'retirement remains local with no persistence effects');
});
test('phone queue create posts each selected row id so the durable queue keeps draft identity', async () => {
  const items = [
    { id: 'row-a', title: 'A', text: 'send A', images: [], status: 'pending' },
    { id: 'row-b', title: 'B', text: 'send B', images: [{ path: '/two.png' }], status: 'pending' },
    { id: '', title: 'C', text: 'send C', images: [], status: 'pending' },
    { id: undefined, title: 'D', text: 'send D', images: [], status: 'pending' },
    { id: 'row-done', title: 'E', text: 'already sent', images: [], status: 'sent' },
  ];
  const { queue, pane, calls } = createPhoneQueueReconcileHarness({
    pane: { open: true, sessionId: 'session-a', items, mode: 'manual', saving: false, sending: false, editingIndex: -1 },
    responses: (path) => (path === '/api/queues' ? { status: 'idle', items: [] } : { ok: true }),
  });

  assert.equal(await queue.sendQueue({ all: true }), true);

  const created = calls.find((call) => call.path === '/api/queues');
  assert.ok(created, 'the queue create POST happened');
  assert.equal(created.body.sessionId, 'session-a');
  assert.equal(created.body.items.length, 4, 'the sent row is not selected');
  assert.deepEqual(created.body.items.map((item) => item.id), ['row-a', 'row-b', undefined, undefined]);
  assert.equal(Object.prototype.hasOwnProperty.call(created.body.items[2], 'id'), false, 'an empty id is omitted, not posted blank');
  assert.equal(Object.prototype.hasOwnProperty.call(created.body.items[3], 'id'), false, 'a missing id is omitted');
  assert.equal(created.body.items[1].images[0].path, '/two.png', 'images still travel with the row');

  // The ids the POST carries are the pane rows' identity, which the silent draft save after
  // the create also persists.
  const saved = calls.filter((call) => call.path === '/api/queue-draft/session-a' && call.method === 'PUT').at(-1);
  assert.deepEqual(saved.body.items.map((item) => item.id), pane.items.map((item) => item.id));
});
test('phone queue reloadIfIdle issues one draft GET only for an open idle pane of that session', async () => {
  const { queue, pane, calls } = createPhoneQueueReconcileHarness({
    responses: () => ({ mode: 'manual', items: [{ id: 'row-a', text: 'A', status: 'sent' }] }),
  });

  assert.equal(await queue.reloadIfIdle('session-a'), true);
  assert.deepEqual(calls.map((call) => [call.path, call.method]), [['/api/queue-draft/session-a', undefined]]);
  assert.deepEqual(pane.items, [{ id: 'row-a', text: 'A', images: [], status: 'sent' }], 'the reload applied the draft to the pane');

  for (const [label, mutate] of [
    ['saving', () => { pane.saving = true; }],
    ['sending', () => { pane.sending = true; }],
    ['editing', () => { pane.editingIndex = 0; }],
    ['closed', () => { pane.open = false; }],
  ]) {
    pane.saving = false;
    pane.sending = false;
    pane.editingIndex = -1;
    pane.open = true;
    calls.length = 0;
    mutate();
    assert.equal(await queue.reloadIfIdle('session-a'), false, `${label} pane is skipped`);
    assert.deepEqual(calls, [], `${label} pane issues no request`);
    assert.equal(await queue.reloadIfIdle('session-other'), false, `${label} pane never answers another session`);
    assert.deepEqual(calls, []);
  }

  // -1 (and a null "no edit" sentinel) mean idle; only a real row index blocks the reload.
  pane.open = true;
  pane.saving = false;
  pane.sending = false;
  pane.editingIndex = null;
  calls.length = 0;
  assert.equal(await queue.reloadIfIdle('session-a'), true);
  assert.equal(calls.length, 1);
});
