'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const identity = require('../lib/session-create/identity');
const providerProcess = require('../lib/session-create/provider-process');

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function codexQueueFixture({ reply, apply } = {}) {
  const { createMainTranscriptReads } = require('../lib/main-transcript-reads');
  const session = { id: 'ctm', _providerId: 'codex', _claudeSessionId: 'resume', _providerResumeId: '', _launchPlanGeneration: 1, cmd: 'codex', cwd: '/work', createdAt: 10, model_id: 'captured-model' };
  const registry = new Map([['ctm', session]]);
  const calls = [];
  const reports = [];
  const reads = createMainTranscriptReads({
    getDbPath: () => '/db', getTimeoutMs: () => 1, getResolveTimeoutMs: () => 2345, getHomeDir: () => '/home',
    getSession: (id) => registry.get(id), getLiveSessionIds: () => [...registry.keys()],
    reportError: (err) => reports.push(err),
    runReadPoolOp: async (op, payload, options) => { calls.push(['prepare', op, payload, options]); return reply ? reply(payload) : {
      status: 'found', known: true, thread: { id: 'resume', _source: 'codex_state', title: 'State title', first_user_message: 'Full provenance', git_branch: 'branch', model: 'worker-model' },
      resolved: { agentSessionId: 'agent', providerResumeId: 'resume', rolloutPath: '/rollout.jsonl', fileSize: 42, mtimeMs: 1000, modifiedAt: 'time', historyMode: 'paginated', metadataPresent: true },
    }; },
    applyCodexLink: (id, live, thread, source, resolved) => {
      calls.push(['apply', id, live, thread, source, resolved]);
      if (apply) return apply(live, thread, resolved);
      live._agentMappingPromise = Promise.resolve({ durable: true });
      return true;
    },
  });
  return { reads, session, registry, calls, reports };
}

test('Codex link queue installs mapping promise synchronously and includes held preparation plus a distinct held owner promise', async () => {
  const preparation = deferred();
  const owner = deferred();
  const applied = deferred();
  const f = codexQueueFixture({ reply: () => preparation.promise, apply: (session) => {
    session._agentMappingPromise = owner.promise; applied.resolve(); return true;
  } });
  const pending = f.reads.queueCodexLink('ctm', f.session, { kind: 'resume', threadId: 'resume', source: 'codex-resume' });
  assert.equal(f.session._agentMappingPromise, pending, 'existing consumers see preparation immediately');
  let settled = false;
  pending.then(() => { settled = true; }, () => { settled = true; });
  preparation.resolve({ status: 'found', known: true, thread: { id: 'resume', _source: 'rollout', first_user_message: 'Original', title: 'Full title' },
    resolved: { agentSessionId: 'agent', providerResumeId: 'resume', rolloutPath: '/rollout', fileSize: 42, mtimeMs: 1, historyMode: 'legacy', metadataPresent: true } });
  await applied.promise;
  assert.equal(settled, false);
  assert.equal(f.session._agentMappingPromise, owner.promise);
  assert.notEqual(owner.promise, pending, 'queue never awaits itself');
  owner.resolve({ durable: true });
  const result = await pending;
  assert.equal(result.linked, true);
  assert.equal(result.thread.first_user_message, 'Original');
  assert.equal(f.calls[0][1], 'findCodexThreadForSession');
  assert.equal(f.calls[0][2].ctmSessionId, 'ctm');
  assert.equal(f.calls[0][2].liveAgentSessionId, 'resume');
  assert.deepEqual(f.calls[0][2].liveCtmSessionIds, ['ctm']);
  assert.equal(f.calls[0][3].timeoutMs, 2345);
});

for (const mutation of ['replacement', 'agent', 'alias', 'generation', 'provider', 'cmd', 'cwd', 'owner-promise', 'unchanged']) {
  test(`Codex queue refences published ${mutation} after held owner completion before acknowledging linked`, async () => {
    const owner = deferred();
    const applied = deferred();
    const f = codexQueueFixture({ apply: (session) => {
      session._claudeSessionId = 'published-agent';
      session._providerResumeId = 'published-alias';
      session._agentMappingPromise = owner.promise;
      applied.resolve();
      return true;
    } });
    const pending = f.reads.queueCodexLink('ctm', f.session, { kind: 'resume', threadId: 'resume' });
    await applied.promise;
    assert.equal(f.session._claudeSessionId, 'published-agent', 'the synchronous link publication is retained');
    if (mutation === 'replacement') f.registry.set('ctm', { ...f.session });
    if (mutation === 'agent') f.session._claudeSessionId = 'superseding-agent';
    if (mutation === 'alias') f.session._providerResumeId = 'superseding-alias';
    if (mutation === 'generation') f.session._launchPlanGeneration += 1;
    if (mutation === 'provider') f.session._providerId = 'claude';
    if (mutation === 'cmd') f.session.cmd = 'other';
    if (mutation === 'cwd') f.session.cwd = '/superseding';
    if (mutation === 'owner-promise') f.session._agentMappingPromise = Promise.resolve();
    owner.resolve({ durable: true });
    const result = await pending;
    assert.equal(result.status, mutation === 'unchanged' ? 'linked' : 'stale');
    assert.equal(result.linked, mutation === 'unchanged');
    assert.equal(f.calls.filter((call) => call[0] === 'apply').length, 1, 'do not undo or replay the already admitted write');
  });
}

test('Codex queue caller policies preserve full thread provenance and distinct fallback/model rules', async () => {
  for (const kind of ['resume', 'detect', 'telemetry', 'materialize']) {
    const f = codexQueueFixture();
    const result = await f.reads.queueCodexLink('ctm', f.session, { kind, threadId: 'resume', source: kind });
    assert.equal(result.linked, true);
    assert.equal(result.thread._source, 'codex_state');
    assert.equal(result.thread.first_user_message, 'Full provenance');
    const payload = f.calls.find((call) => call[0] === 'prepare')[2];
    assert.equal(Object.hasOwn(payload, 'threadId'), kind !== 'detect');
    assert.equal(payload.includeModelTruth === true, kind === 'telemetry');
  }
  for (const [kind, known, path, linked, model] of [
    ['resume', true, '', true, 'captured-model'], ['resume', false, '', false, ''],
    ['detect', true, '/rollout', false, ''], ['telemetry', false, '', true, 'state-truth'],
    ['materialize', false, '/rollout', true, 'captured-model'], ['materialize', true, '', false, ''],
  ]) {
    const f = codexQueueFixture({ reply: () => ({ status: known ? 'state_db_unavailable' : 'unknown_thread', known, thread: null,
      resolved: { agentSessionId: 'resume', providerResumeId: '', rolloutPath: path }, modelTruth: { model_id: 'state-truth' } }) });
    const result = await f.reads.queueCodexLink('ctm', f.session, { kind, threadId: 'resume', source: kind });
    assert.equal(result.linked, linked, `${kind} known=${known} path=${path}`);
    if (linked) assert.equal(result.thread.model, model);
    else assert.equal(f.calls.some((call) => call[0] === 'apply'), false);
  }
});

test('Codex queue rejects stale object/identity/generation/cmd/cwd/provider and superseded preparation without publication', async () => {
  for (const mutate of [
    (f) => f.registry.set('ctm', { ...f.session }),
    (f) => f.registry.delete('ctm'),
    (f) => { f.session._claudeSessionId = 'new-agent'; },
    (f) => { f.session._providerResumeId = 'new-resume'; },
    (f) => { f.session._launchPlanGeneration += 1; },
    (f) => { f.session._providerId = 'claude'; },
    (f) => { f.session.cmd = 'other'; },
    (f) => { f.session.cwd = '/other'; },
  ]) {
    const gate = deferred();
    const f = codexQueueFixture({ reply: () => gate.promise });
    const pending = f.reads.queueCodexLink('ctm', f.session, { kind: 'resume', threadId: 'resume' });
    mutate(f);
    gate.resolve({ status: 'found', known: true, thread: { id: 'resume' }, resolved: { agentSessionId: 'agent', rolloutPath: '/rollout' } });
    assert.equal((await pending).status, 'stale');
    assert.equal(f.calls.some((call) => call[0] === 'apply'), false);
  }
  const first = deferred();
  const f = codexQueueFixture({ reply: (payload) => payload.threadId === 'first' ? first.promise : Promise.resolve({ status: 'found', known: true, thread: { id: 'second' }, resolved: { agentSessionId: 'second', rolloutPath: '/second' } }) });
  const old = f.reads.queueCodexLink('ctm', f.session, { kind: 'resume', threadId: 'first' });
  const latest = f.reads.queueCodexLink('ctm', f.session, { kind: 'resume', threadId: 'second' });
  assert.equal((await latest).linked, true);
  first.resolve({ status: 'found', known: true, thread: { id: 'first' }, resolved: { agentSessionId: 'first', rolloutPath: '/first' } });
  assert.equal((await old).status, 'stale');
  assert.equal(f.calls.filter((call) => call[0] === 'apply').length, 1);
});

test('Codex queue exposes worker/owner failures and missing durability instead of acknowledging a link', async () => {
  const failure = new Error('owner failed');
  const f = codexQueueFixture({ apply: (session) => { session._agentMappingPromise = Promise.reject(failure); return true; } });
  const pending = f.reads.queueCodexLink('ctm', f.session, { kind: 'resume', threadId: 'resume' });
  await assert.rejects(pending, (err) => err === failure);
  assert.equal(f.reports[0], failure);
  const missing = codexQueueFixture({ apply: () => true });
  await assert.rejects(missing.reads.queueCodexLink('ctm', missing.session, { kind: 'resume', threadId: 'resume' }), /owner|durab/i);
  const bad = codexQueueFixture({ reply: () => ({ thread: { id: 'resume' } }) });
  await assert.rejects(bad.reads.queueCodexLink('ctm', bad.session, { kind: 'resume', threadId: 'resume' }), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 });
});

test('Codex resolver queue consumes a captured prepared resolver result without issuing a second worker lookup', async () => {
  const f = codexQueueFixture();
  let resolverCalls = 0;
  const pending = f.reads.queueCodexResolvedLink('ctm', f.session, async () => {
    resolverCalls += 1;
    return { recoveredCodex: { agentSessionId: 'agent', providerResumeId: 'resume', rolloutPath: '/rollout', thread: { id: 'resume', _source: 'rollout' } } };
  }, 'restore');
  assert.equal(f.session._agentMappingPromise, pending);
  assert.equal((await pending).linked, true);
  assert.equal(resolverCalls, 1);
  assert.equal(f.calls.some((call) => call[0] === 'prepare'), false);
});

test('actual Codex response finalizer emits optimistic created while prepared mapping and startup durability are held', async () => {
  const { finalizeProviderSession } = require('../lib/session-create/response');
  const prepared = deferred();
  const startup = deferred();
  const frames = [];
  const queueCalls = [];
  let mainReads = 0;
  const session = { id: 's1', _claudeSessionId: 'resume', cwd: '/work', cmd: 'codex', label: 'Ready', _launchPlanGeneration: 1 };
  const runtime = {
    LAUNCH_PLAN_CACHE_ENABLED: true, setupQueueForSession: () => {}, detectAgentType: () => 'codex',
    _queueCodexSessionLink: (id, live, options) => { queueCalls.push(options); live._agentMappingPromise = prepared.promise; return prepared.promise; },
    getCodexThreadById: () => { mainReads += 1; return { id: 'resume' }; },
    _isKnownCodexThreadId: () => { mainReads += 1; return true; },
    _linkCodexThreadToSession: () => { mainReads += 1; return true; },
    _sessionPayload: () => ({}), _wsSend: (ws, value) => frames.push(JSON.parse(value)),
    getAgentCapabilities: () => ({}), broadcastSessionList: () => {},
  };
  finalizeProviderSession(runtime, { args: ['resume', 'resume'], cmd: 'codex', cwd: '/work', id: 's1', createAgentType: 'codex', session,
    msg: {}, ws: { readyState: 1 }, ptyProcess: { pid: 12 }, startupPersistence: startup.promise, preparedLaunchPlan: {} });
  assert.equal(frames[0].type, 'created');
  assert.equal(queueCalls.length, 1);
  assert.equal(queueCalls[0].kind, 'resume');
  assert.equal(mainReads, 0);
  assert.equal(session._agentMappingPromise, prepared.promise);
  prepared.resolve({ linked: false }); startup.resolve(true);
});

function deps(overrides = {}) {
  const calls = [];
  const launchPlan = { schemaVersion: 1, sessionId: 's1', cwd: '/work' };
  return {
    calls,
    launchPlan,
    value: {
      now: () => 10,
      randomUUID: () => 'generated',
      subscribeOnCreate: ({ id }) => calls.push(['subscribe', id]),
      isTrustedLaunchPlan: (plan) => plan === launchPlan,
      consumeTrustedLaunchPlan: () => calls.push(['consume']),
      wsSend: () => calls.push(['send']),
      getSession: () => null,
      handleAttach: () => calls.push(['attach']),
      sendMemdaSessionCreated: () => calls.push(['memda-created']),
      sendMemdaSessionHistory: async () => {},
      sendMemdaHistoryErrorFrame: () => {},
      home: '/home/test',
      isAbsolute: (value) => value.startsWith('/'),
      joinPath: (...parts) => parts.join('/'),
      resolveLaunchParams: (input) => ({ ...input, cwd: input.cwd, cmd: 'codex', args: [], createAgentType: 'codex' }),
      ...overrides,
    },
  };
}

test('identity subscribes and consumes trusted launch authority before returning launch state', () => {
  const fixture = deps();
  identity.configure(() => fixture.value);
  const result = identity.prepareCreate({}, {
    id: 's1',
    _ptyStartupAttempt: { sessionId: 's1' },
    _preparedLaunchPlan: fixture.launchPlan,
  });
  assert.equal(result.handled, false);
  assert.equal(result.id, 's1');
  assert.equal(result.launchParams.cmd, 'codex');
  assert.deepEqual(fixture.calls.slice(0, 2), [['subscribe', 's1'], ['consume']]);
});

test('identity rejects a create without the prepared PTY startup transaction', () => {
  const fixture = deps();
  identity.configure(() => fixture.value);
  assert.throws(
    () => identity.prepareCreate({}, { id: 's1', _preparedLaunchPlan: fixture.launchPlan }),
    (error) => error.code === 'PTY_STARTUP_TRANSACTION_REQUIRED',
  );
});

test('identity reattaches an already-live session without resolving a new launch', () => {
  const fixture = deps({
    getSession: () => ({ ptyProcess: {} }),
    handleAttach: () => { fixture.calls.push(['attach']); return 'attached'; },
    resolveLaunchParams: () => { throw new Error('must not resolve'); },
  });
  identity.configure(() => fixture.value);
  const result = identity.prepareCreate({}, {
    id: 's1',
    _ptyStartupAttempt: { sessionId: 's1' },
    _preparedLaunchPlan: fixture.launchPlan,
  });
  assert.deepEqual(result, { handled: true, result: 'attached' });
  assert.ok(fixture.calls.some(([name]) => name === 'attach'));
});

// ---- `id` as an Idempotency-Key -------------------------------------
// The fingerprint is over launch-shaping fields only, so a retry that differs in label or
// window geometry is still the same create. handleCreatePrepared (lib/session-create/prepared.js)
// compares it; identity only defines it and keeps its attach branch unchanged.

test('createFingerprint is the launch-shaping fields, and excludes label and geometry', () => {
  const base = { cmd: '/bin/cat', args: ['a', 'b'], cwd: '/work', model_id: 'm1', agentType: 'claude' };
  const fingerprint = identity.createFingerprint(base);

  assert.equal(typeof fingerprint, 'string');
  assert.equal(identity.createFingerprint({ ...base }), fingerprint, 'same fields ⇒ same fingerprint');
  // Not in the fingerprint: naming and geometry (a retry may resize the window or rename the tab).
  assert.equal(identity.createFingerprint({ ...base, label: 'other', title: 'other', cols: 200, rows: 50 }), fingerprint);
  // In the fingerprint: every launch-shaping field.
  for (const [field, value] of Object.entries({
    cmd: '/bin/zsh', args: ['a'], cwd: '/other', createCwd: '/other', model_id: 'm2',
    model_provider: 'anthropic', mcp_profile: 'full', agentType: 'codex', chatSessionId: 'chat-1',
    github_account_id: '11111111-1111-4111-8111-111111111111',
  })) {
    assert.notEqual(identity.createFingerprint({ ...base, [field]: value }), fingerprint, `${field} is part of the fingerprint`);
  }
  // Absent and null both read as '' — an omitted field and an explicit null are the same create.
  assert.equal(identity.createFingerprint({ ...base, model_provider: null }), identity.createFingerprint({ ...base }));
  // The OPTIONAL account selector is launch-shaping — two creates for the same id
  // that name different accounts are different launches (so account A is never answered with account
  // B's live session), and an absent selector keeps the previous behaviour exactly.
  assert.equal(identity.createFingerprint({ ...base, github_account_id: null }), fingerprint);
  assert.notEqual(
    identity.createFingerprint({ ...base, github_account_id: '22222222-2222-4222-8222-222222222222' }),
    identity.createFingerprint({ ...base, github_account_id: '11111111-1111-4111-8111-111111111111' }),
    'account A and account B must not share a fingerprint',
  );
  assert.equal(identity.createFingerprint(undefined), identity.createFingerprint(null));
  assert.equal(identity.createFingerprint('not an object'), identity.createFingerprint({}));
  // `args` is compared as given, so a different argv is a different create.
  assert.notEqual(identity.createFingerprint({ ...base, args: ['a', 'b', 'c'] }), fingerprint);
});

test('identity keeps the live-session attach path for every fingerprint (the re-answer lives in prepared.js)', () => {
  const msg = { id: 's1', cmd: '/bin/cat', args: [], cwd: '/work', _ptyStartupAttempt: { sessionId: 's1' } };
  // Equal fingerprint, different fingerprint, and no fingerprint all attach here byte-for-byte as
  // before: the Idempotency-Key re-answer is decided earlier, in handleCreatePrepared, and a
  // create that reaches identity for a live id is not a fingerprint-equal retry from that path.
  for (const _createFingerprint of [identity.createFingerprint(msg), identity.createFingerprint({ ...msg, model_id: 'b' }), undefined]) {
    const fixture = deps({
      getSession: () => ({ id: 's1', ptyProcess: {}, _createFingerprint }),
      handleAttach: () => { fixture.calls.push(['attach']); return 'attached'; },
      resolveLaunchParams: () => { throw new Error('must not resolve'); },
    });
    identity.configure(() => fixture.value);
    assert.deepEqual(
      identity.prepareCreate({ readyState: 1 }, { ...msg, _preparedLaunchPlan: fixture.launchPlan }),
      { handled: true, result: 'attached' },
    );
    assert.equal(fixture.calls.filter(([name]) => name === 'attach').length, 1);
  }
});

test('the memda branch is untouched by the fingerprint rule', () => {
  const live = { id: 's1', type: 'memda', clients: [] };
  const fixture = deps({
    getSession: () => live,
    handleAttach: () => { fixture.calls.push(['attach']); return 'attached'; },
  });
  identity.configure(() => fixture.value);

  const result = identity.prepareCreate({ readyState: 1 }, {
    id: 's1', cmd: 'memda', args: [], cwd: '/work',
    _ptyStartupAttempt: { sessionId: 's1' }, _preparedLaunchPlan: fixture.launchPlan,
  });

  assert.deepEqual(result, { handled: true, result: undefined });
  assert.equal(fixture.calls.filter(([name]) => name === 'memda-created').length, 1, 'the memda created path still runs');
  assert.equal(fixture.calls.some(([name]) => name === 'attach'), false);
  assert.equal(live.clients.length, 1, 'the memda client is still adopted');
});

// The cwd-conflict toast is for two LIVE agents in one checkout: closed, closing and
// deferred placeholders in the same cwd must not trigger it.
function cwdConflictMessages(others) {
  const sent = [];
  const sessionRegistry = new Map(others.map((s) => [s.id, { cwd: '/work', ...s }]));
  providerProcess.configure(() => ({ sessionRegistry, _wsSend: (_ws, raw) => sent.push(JSON.parse(raw)) }));
  try {
    providerProcess.createProviderSession({ id: 'new', cwd: '/work', ws: {} });
  } catch { /* expected: only the cwd-conflict emission at the top of createProviderSession is under test; the rest needs the full server deps */ }
  return sent.filter((m) => m.type === 'cwd-conflict');
}

test('cwd-conflict: a closed (_userCloseAccepted) same-cwd entry does not trigger the toast', () => {
  const entry = { id: 'old', _userCloseAccepted: true, ptyProcess: {} };
  assert.equal(providerProcess.isLiveForCwdConflict(entry), false);
  assert.deepEqual(cwdConflictMessages([entry]), []);
});

test('cwd-conflict: a deferred placeholder in the same cwd does not trigger the toast', () => {
  const entry = { id: 'parked', _restoreDeferred: true, _lifecycleState: 'deferred' };
  assert.equal(providerProcess.isLiveForCwdConflict(entry), false);
  assert.deepEqual(cwdConflictMessages([entry]), []);
});

test('cwd-conflict: a live same-cwd session triggers the toast', () => {
  const entry = { id: 'live', label: 'Live', ptyProcess: {} };
  assert.equal(providerProcess.isLiveForCwdConflict(entry), true);
  const msgs = cwdConflictMessages([entry]);
  assert.equal(msgs.length, 1);
  assert.deepEqual(msgs[0].existing, [{ id: 'live', label: 'Live' }]);
});

// ---- the created frame's model authority -------------------------------------
// The `created` frame is the client's OTHER ingestion path for a session's lead model, next to the
// session list. Both must carry the SAME typed authority envelope, copied out of the already-produced
// `_sessionPayload` (never re-derived from the raw session or a fallback guess), through the fixed
// whitelist in lib/coding-session-model-public.js. An explicit null stays an own null; an omitted key
// stays omitted; nothing private (recipes, grants, environment, health internals) may ride along.

const CREATED_MODEL_KEYS = [
  'model_id', 'model_provider', 'model_state', 'model_source', 'model_selected',
  'model_observed_at', 'model_last_turn', 'model_effort',
  'model_owner', 'model_observation_health', 'model_switch_event',
];

// A store-shaped fake: bind answers the STORED owner state, so the fixture can drive the real
// HYDRATE origin (matching stored facts -> a qualified restored state) instead of a bare direct apply,
// which is not a successful collector read. The codex thread is the real `_providerResumeId` field.
function modelRuntimeFor(session, selection) {
  const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
  const agentType = session.cmd === 'codex' ? 'codex' : 'claude';
  const providerSessionId = agentType === 'codex'
    ? (session._providerResumeId || session._claudeSessionId)
    : (session._claudeSessionId || session._providerResumeId);
  const state = {
    ctmSessionId: session.id, agentType, providerSessionId,
    processGeneration: session._modelProcessGeneration, revision: 3,
    selection: { value: selection.value, providerId: selection.providerId, selectionKind: selection.selectionKind,
      effort: null, source: selection.source, sourceRevision: null, observedAtMs: selection.observedAtMs },
    resolved: null, lastCompletedTurn: null,
  };
  return createCodingSessionModelRuntime({
    getSession: (id) => (String(id) === String(session.id) ? session : undefined),
    requestOwner: async () => ({ changed: false, revision: state.revision, state }),
    broadcast: () => {}, reportDiagnostic: () => {},
  });
}

test('pickCreatedModelFields copies exactly the typed whitelist, keeping own nulls and omissions', () => {
  const { pickCreatedModelFields } = require('../lib/coding-session-model-public');
  const owner = { ctmSessionId: 's1', agentType: 'codex', providerSessionId: 'resume', processGeneration: 0 };
  const health = { status: 'unavailable', reason: 'owner_unavailable', owner: null, lastSuccessRevision: null };
  const payload = {
    id: 's1',
    model_id: 'gpt-5.5',
    model_provider: 'openai',
    model_state: { revision: 3 },
    model_source: 'codex:thread-settings',
    model_selected: 'gpt-5.5',
    model_observed_at: 1700000000000,
    model_last_turn: '',
    model_effort: null,
    model_owner: owner,
    model_observation_health: health,
    model_switch_event: null,
    // Everything below is either a raw/private producer field or an unrelated payload field.
    modelExecutionRecipe: { harness: 'codex-cli', providerThreadId: 'resume' },
    executionGrant: { token: 'secret' },
    _launchEnvOverrides: { HOME: '/home/x' },
    processedValidCount: 4,
    invalidObservation: false,
    modelScanCheckpoint: { revision: 9 },
    modelState: { revision: 99 },
    cwd: '/work',
  };
  const picked = pickCreatedModelFields(payload);
  assert.deepEqual(Object.keys(picked).sort(), [...CREATED_MODEL_KEYS].sort(), 'exactly the agreed whitelist');
  assert.equal(Object.hasOwn(picked, 'model_switch_event'), true, 'an explicit null is an OWN null, not an omission');
  assert.equal(picked.model_switch_event, null);
  assert.equal(picked.model_effort, null, 'an explicit null survives');
  assert.equal(picked.model_last_turn, '', 'an explicit empty string survives');
  assert.deepEqual(picked.model_owner, owner, 'generation zero is a real owner');
  assert.deepEqual(picked.model_observation_health, health);
  // Omitted stays omitted.
  const sparse = pickCreatedModelFields({ id: 's2', model_id: 'x' });
  assert.deepEqual(sparse, { model_id: 'x' });
  assert.equal(pickCreatedModelFields(null), null);
});

test('the actual created frame carries the same typed authority as the session payload', async () => {
  const { finalizeProviderSession } = require('../lib/session-create/response');
  const { pickCreatedModelFields } = require('../lib/coding-session-model-public');
  const prepared = deferred();
  const startup = deferred();
  const frames = [];
  const session = {
    id: 's1', _providerResumeId: 'resume', cwd: '/work', cmd: 'codex',
    label: 'Ready', _launchPlanGeneration: 11, _modelProcessGeneration: 3, createdAt: 10,
  };
  const selection = {
    value: 'gpt-5.5', providerId: 'openai', source: 'codex:thread-settings',
    selectionKind: 'concrete', observedAtMs: 1700000000000,
  };
  const runtime = modelRuntimeFor(session, selection);
  await runtime.hydrate(session);
  const fields = runtime.publicFields(session);
  assert.equal(fields.model_owner.agentType, 'codex', 'precondition: the runtime established a codex owner');
  assert.equal(fields.model_owner.providerSessionId, 'resume', 'the codex owner carries the real provider resume id');
  assert.equal(fields.model_observation_health.status, 'restored',
    'precondition: matching stored facts restore a qualified (non-current) envelope — parity, not freshness');

  // The server's existing `_sessionPayload` shape, with the typed authority envelope added next to the
  // durable model fields. The created path must copy out of THIS object, not out of the raw session.
  const listPayload = (s) => ({
    claudeSessionId: 'resume', agentSessionId: 'resume', agentSessions: [], modifiedAt: 't',
    fileModifiedAt: 't', fileSize: 1, agentType: 'codex', agentCapabilities: {}, resume: null,
    model_id: s.model_id, model_provider: s.model_provider, model_state: s.model_state || null,
    model_selected: s.model_selected || '', model_source: s.model_source || '',
    model_observed_at: Number(s.model_observed_at) || 0, model_last_turn: s.model_last_turn || '',
    model_effort: s.model_effort || '',
    ...runtime.publicFields(s),
  });
  const payload = listPayload(session);

  const fixture = {
    LAUNCH_PLAN_CACHE_ENABLED: true, setupQueueForSession: () => {}, detectAgentType: () => 'codex',
    _queueCodexSessionLink: (id, live) => { live._agentMappingPromise = prepared.promise; return prepared.promise; },
    _sessionPayload: (s) => listPayload(s),
    _wsSend: (ws, value) => frames.push(JSON.parse(value)),
    getAgentCapabilities: () => ({}), broadcastSessionList: () => {},
  };
  finalizeProviderSession(fixture, {
    args: ['resume'], cmd: 'codex', cwd: '/work', id: 's1', createAgentType: 'codex', session,
    msg: {}, ws: { readyState: 1 }, ptyProcess: { pid: 12 }, startupPersistence: startup.promise, preparedLaunchPlan: {},
  });

  assert.equal(frames.length, 1, 'the optimistic created frame is emitted synchronously');
  assert.equal(frames[0].type, 'created');
  const created = frames[0];
  const expected = pickCreatedModelFields(payload);
  for (const key of CREATED_MODEL_KEYS) {
    assert.ok(Object.hasOwn(created, key), `the created frame carries ${key}`);
    assert.deepEqual(created[key], expected[key], `${key} is copied byte-for-byte from the payload`);
  }
  assert.deepEqual(created.model_owner, fields.model_owner, 'created and list agree on the owner');
  assert.deepEqual(created.model_owner && Object.keys(created.model_owner).sort(),
    ['agentType', 'ctmSessionId', 'processGeneration', 'providerSessionId'], 'only the four core owner fields');
  assert.deepEqual(created.model_observation_health, fields.model_observation_health);
  assert.equal(created.model_switch_event, null);
  assert.equal(created.model_source, 'codex:thread-settings');
  assert.equal(created.model_state.revision, 3);
  // No private producer surface may ride the created frame.
  for (const key of ['modelExecutionRecipe', 'executionGrant', '_launchEnvOverrides', 'processedValidCount',
    'invalidObservation', 'modelScanCheckpoint', 'modelState', 'checkpointStored']) {
    assert.equal(Object.hasOwn(created, key), false, `${key} is never on the created frame`);
  }
  // The generic terminal generations keep their own meaning; the MODEL process generation is a
  // different number and must not be substituted for them.
  assert.equal(created.processGeneration, 11);
  assert.equal(created.resumeGeneration, 11);
  prepared.resolve({ linked: false });
  startup.resolve(true);
});
