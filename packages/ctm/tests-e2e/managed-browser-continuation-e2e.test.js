'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const puppeteer = require('puppeteer');
const { RuntimeGoalStore } = require('../lib/runtime-goal-store');
const { createRuntimeGoalInputKeyring } = require('../lib/runtime-goal-input-keyring');
const { BrowserSessionRegistry } = require('../lib/browser-session-registry');
const { BrowserSessionBroker } = require('../lib/browser-session-broker');
const { testFetch } = require('../../../tools/test-http');
const { BrowserUseAdapter } = require('../lib/browser-use-adapter');
const { createBrowserHostApi } = require('../lib/browser-host-api');
const { createRuntimeGoalApi } = require('../lib/runtime-goal-api');
const { createRuntimeInteractionActionResolver,
  createConsequentialApprovalValidator } = require('../lib/runtime-interaction-action-resolver');
const { GoalController, GoalControllerCheckpointError } = require('@memda/agent/coding/goal/goal-controller');
const { AttemptExecutor } = require('@memda/agent/coding/goal/attempt-executor');
const { ContinuationResolverRegistry } = require('@memda/agent/coding/goal/continuation-resolver-registry');
const { createBrowserNavigateContinuationOperation, createBrowserObserveContinuationOperation,
  createBrowserActionContinuationOperations } = require('@memda/agent/coding/browser/browser-tools');
const { createBrowserToolDefinitions } = require('@memda/agent/coding/browser/browser-tools');
const { CtmBrowserClient } = require('@memda/agent/coding/browser/ctm-browser-client');
const { ToolExecutionController } = require('@memda/agent/coding/tool-execution-controller');
const { schema, contract } = require('@memda/agent/tests/helpers/goal-controller-recovery-harness');

const realBrowserTest = process.env.CTM_TEST_REAL_BROWSER === '1' ? test : test.skip;

const keyring = () => createRuntimeGoalInputKeyring({ activeKid: 'v1', keys: { v1: Buffer.alloc(32, 11) } });
const fixture = () => ({ status: 200, contentType: 'text/html', body: '<title>Rubric</title><main><h1>M2 rubric</h1><p>Durable browser evidence.</p></main>' });

test('consequential action approval is produced by the adapter and resumes exactly once across restart', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-action-approval-'));
  const dbPath = path.join(root, 'goal.db');
  const registryPath = path.join(root, 'registry.json');
  let now = 5_000;
  let db = new Database(dbPath); schema(db);
  let store = new RuntimeGoalStore(db, { inputKeyring: keyring(), clock: () => now });
  store.createOrResume({ goalId: 'goal-action-approval', ctmSessionId: 'session-action-approval', sourceRuntimeTurnId: 'turn-1',
    currentActivationTurnId: 'turn-1', contract: contract(), expectedVersion: 0, idempotencyKey: 'admit-action' });
  let browserEffects = 0;
  const adapter = {
    async open() { return { browser: { connected: true }, page: {} }; }, isLive() { return true; }, async close() {},
    async navigate() {}, async observe() {},
    async action(_handle, input) {
      if (input.consequentialApproved !== true) throw Object.assign(new Error('approval required'), {
        code: 'BROWSER_ACTION_APPROVAL_REQUIRED',
      });
      browserEffects += 1;
      return { url: 'https://docs.example.test/', documentGeneration: 'f:l1', result: { ok: true } };
    },
  };
  let broker;
  const approvalValidations = [];
  const startBroker = () => {
    const validate = createConsequentialApprovalValidator({ store: new Proxy({}, {
      get: (_target, property) => (...args) => store[property](...args),
    }) });
    broker = new BrowserSessionBroker({ registry: new BrowserSessionRegistry({ filePath: registryPath,
      dataDir: root, keyring: keyring() }), adapter, dataDir: root,
      approvalValidator: async (input, owned) => {
        const accepted = await validate(input, owned);
        approvalValidations.push(accepted);
        return accepted;
      },
    });
  };
  startBroker();
  const correlation = { providerTurnId: 'provider-action', toolCallId: 'call-action' };
  const created = await broker.createContext({ ctmSessionId: 'session-action-approval', ...correlation,
    url: 'https://docs.example.test/' });
  const granted = await broker.grantOrigin({ ctmSessionId: 'session-action-approval', ...correlation,
    contextId: created.ref.contextId, origin: created.origin, consentProof: { interactionId: 'origin-action',
      contractVersion: 1, action: 'approve', contextId: created.ref.contextId, origin: created.origin,
      capability: 'origin_read', requestDigest: created.requiredGrant.requestDigest,
      ctmSessionId: 'session-action-approval', ...correlation } });
  let record = await broker.registry.getOwned(created.ref.contextId, 'session-action-approval');
  record = await broker.registry.compareAndPut({ ...record,
    grants: [...record.grants, { origin: record.origin, capability: 'origin_interact', grantedAtMs: now }],
    documentGeneration: 'f:l1', domSnapshot: { revision: 'snapshot_action', documentGeneration: 'f:l1',
      pageId: record.pageId, leaseGeneration: record.leaseGeneration, navigationEpoch: record.navigationEpoch,
      refs: { node_submit: 'dom:submit' } },
  }, record.recordRevision);

  const token = 'action-host-token';
  const browserApi = createBrowserHostApi({ broker: new Proxy({}, { get: (_target, property) => (...args) => broker[property](...args) }),
    interactionStore: new Proxy({}, { get: (_target, property) => (...args) => store[property](...args) }), token });
  const resolveInteractionAction = createRuntimeInteractionActionResolver({ browserBroker: new Proxy({}, {
    get: (_target, property) => (...args) => broker[property](...args),
  }), externalAuthResolver: { resolveFallback: async () => { throw new Error('not used'); } } });
  const goalApi = createRuntimeGoalApi({ store: new Proxy({}, { get: (_target, property) => (...args) => store[property](...args) }),
    token, resolveInteractionAction });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (await browserApi.handle(req, res, url)) return;
    if (await goalApi.handle(req, res, url)) return;
    res.writeHead(404); res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const clientFor = (sessionId, identity) => new CtmBrowserClient({ baseUrl, token, sessionId, ...identity });
  const continuationRegistry = () => new ContinuationResolverRegistry({ operations:
    createBrowserActionContinuationOperations({ clientFactory: clientFor }) });
  const clickTool = createBrowserToolDefinitions({ clientFactory: (ctx) => clientFor('session-action-approval', {
    providerTurnId: ctx.providerTurnId, toolCallId: ctx.toolCallId,
  }) }).find((tool) => tool.name === 'browser_click');
  const toolController = new ToolExecutionController({ handlePermissions: false, deferInteractiveWait: true,
    sessionId: 'session-action-approval', continuationResolverRegistry: continuationRegistry(),
    toolRegistry: { execute: (_name, args, ctx) => clickTool.execute(args, ctx) } });
  let parked;
  await assert.rejects(() => toolController.execute({ id: correlation.toolCallId, name: 'browser_click', input: {
    ...granted.ref, snapshotRevision: 'snapshot_action', target: { ref: 'node_submit', navigationEpoch: record.navigationEpoch },
    approvalInteractionId: 'spoofed-model-proof',
  } }, { goalId: 'goal-action-approval', attemptNo: 1, providerTurnId: correlation.providerTurnId,
    ctmViewSessionId: 'session-action-approval' }), (error) => {
    parked = error.waitState;
    return error.attemptWait === true && parked.kind === 'approval';
  });
  assert.equal(Object.hasOwn(parked.detail.continuation.args, 'approvalInteractionId'), false);
  await assert.rejects(() => broker.action({ ctmSessionId: 'session-action-approval', ...correlation,
    ...granted.ref, snapshotRevision: 'snapshot_action', operation: 'click', idempotencyKey: 'spoof-proof-attempt',
    approvalInteractionId: 'unrelated-resolved-approval',
    target: { ref: 'node_submit', navigationEpoch: record.navigationEpoch } }),
  { code: 'BROWSER_ACTION_APPROVAL_REQUIRED' });
  assert.equal(browserEffects, 0, 'an unrelated or model-supplied approval proof cannot execute the action');

  let providerCalls = 0;
  const exchanges = [{ stopKind: 'waiting_approval', providerStopReason: 'tool_wait', output: '', waitState: parked,
    usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } },
  { stopKind: 'no_tool_answer', providerStopReason: 'end_turn', output: 'action complete', changedFiles: [] }];
  const makeController = (instanceId, onCheckpoint = null) => new GoalController({ store,
    continuationResolverRegistry: continuationRegistry(),
    attemptExecutor: new AttemptExecutor({ runExchange: async () => { providerCalls += 1; return exchanges.shift(); },
      runCompatibility: async () => ({}), releaseExchange: async () => {}, idFactory: () => `provider-${providerCalls}` }),
    evidenceRecorder: { normalize: () => [] }, workspaceRevision: { capture: async () => ({ sequence: 1 }), recheck: async () => ({ sequence: 1 }) },
    verificationPlanner: { plan: async () => ({ planId: 'none', required: false, reason: 'not_required', workspaceRevision: 1, checks: [] }) },
    verificationRunner: { run: async (plan) => ({ ...plan, status: 'not_run' }) },
    completionEvaluator: { evaluate: ({ contract: objective }) => ({ action: 'complete', reason: 'objective_proven_complete',
      contractVersion: objective.contractVersion, workspaceRevision: 1, requirementVerdicts: [], needsVerification: false, blocker: null }) },
    finalizationFactsCollector: { collect: async () => ({}) }, instanceId,
    leaseTtlMs: 100, /* fake-clock: read only against the injected now() beside it (setIntervalFn stubbed); the test ages it with now += 101 */ now: () => now,
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn: () => {}, onCheckpoint,
  });
  t.after(async () => { await broker?.close().catch(() => {}); await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    try { db.close(); } catch {} fs.rmSync(root, { recursive: true, force: true }); });
  const waiting = await makeController('action-first').drive('goal-action-approval');
  assert.equal(waiting.phase, 'waiting_approval');
  const interaction = store.getSnapshot('goal-action-approval').interactions[0];
  assert.equal(interaction.browser.pendingRequestDigest, parked.detail.browser.pendingRequestDigest);
  let response = await testFetch(`${baseUrl}/api/internal/runtime-interactions/${interaction.interactionId}/action`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-ctm-session-id': 'session-action-approval',
      'content-type': 'application/json' }, body: JSON.stringify({ action: 'approve', idempotencyKey: 'approve-action' }),
  });
  assert.equal(response.status, 200, await response.text());
  const approved = store.getExternalInteraction(interaction.interactionId, { ctmSessionId: 'session-action-approval' });
  const currentRecord = await broker.registry.getOwned(created.ref.contextId, 'session-action-approval');
  assert.deepEqual({ kind: approved.kind, status: approved.status, action: approved.resolution.action,
    session: approved.ctmSessionId, turn: approved.providerTurnId, call: approved.toolCallId,
    context: approved.browser.contextId, origin: approved.origin, digest: approved.browser.pendingRequestDigest,
    goalStatus: store.getSnapshot(approved.goalId).goal.status,
  }, { kind: 'approval', status: 'resolved', action: 'approve', session: 'session-action-approval',
    turn: correlation.providerTurnId, call: correlation.toolCallId, context: currentRecord.contextId,
    origin: currentRecord.origin, digest: parked.detail.browser.pendingRequestDigest, goalStatus: 'active' });

  now += 101;
  const crash = makeController('action-crash', (checkpoint) => {
    if (checkpoint === 'after_interaction_continuation_receipted') throw new GoalControllerCheckpointError(checkpoint);
  });
  let crashError;
  try { await crash.drive('goal-action-approval'); } catch (error) { crashError = error; }
  assert.equal(approvalValidations.at(-1), true);
  assert.ok(crashError instanceof GoalControllerCheckpointError, crashError?.stack || 'missing checkpoint crash');
  assert.equal(browserEffects, 1);
  await broker.close(); db.close();
  db = new Database(dbPath); db.pragma('foreign_keys = ON');
  store = new RuntimeGoalStore(db, { inputKeyring: keyring(), clock: () => now });
  startBroker();
  now += 101;
  const completed = await makeController('action-restarted').drive('goal-action-approval');
  assert.equal(completed.status, 'completed');
  assert.equal(browserEffects, 1, 'durable exact-action receipt prevents duplicate consequential effect');
  assert.equal(providerCalls, 2);
});

realBrowserTest('production browser continuation parks, survives CTM/browser restart, receipts, and resumes exactly once in real Chromium', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-continuation-e2e-'));
  const dbPath = path.join(root, 'goal.db');
  const registryPath = path.join(root, 'managed-browser', 'registry.json');
  let now = 10_000;
  let db = new Database(dbPath); schema(db);
  let store = new RuntimeGoalStore(db, { inputKeyring: keyring(), clock: () => now });
  store.createOrResume({ goalId: 'goal-browser', ctmSessionId: 'session-browser', sourceRuntimeTurnId: 'turn-1',
    currentActivationTurnId: 'turn-1', contract: contract(), expectedVersion: 0, idempotencyKey: 'admit' });
  let broker;
  let adapter;
  let browserNavigateEffects = 0;
  const startBrowser = () => {
    adapter = new BrowserUseAdapter({ puppeteer, headless: true, requestHandler: fixture, launchArgs: ['--no-sandbox'] });
    const originalNavigate = adapter.navigate.bind(adapter);
    adapter.navigate = async (...args) => { browserNavigateEffects += 1; return originalNavigate(...args); };
    broker = new BrowserSessionBroker({
      registry: new BrowserSessionRegistry({ filePath: registryPath, dataDir: root, keyring: keyring() }), adapter, dataDir: root,
    });
  };
  startBrowser();
  const token = 'browser-host-token';
  const browserApi = createBrowserHostApi({ broker: new Proxy({}, {
    get(_target, property) { return (...args) => broker[property](...args); },
  }), interactionStore: new Proxy({}, {
    get(_target, property) { return (...args) => store[property](...args); },
  }), token });
  const server = http.createServer((req, res) => browserApi.handle(req, res, new URL(req.url, 'http://localhost')));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  // close() resolves only once every connection has ended; a CtmBrowserClient keep-alive or
  // in-flight socket would hold it open, and with it the test process (EXIT-HANG under load).
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const clientFor = (sessionId, identity) => new CtmBrowserClient({ baseUrl, token, sessionId, ...identity });
  const makeRegistry = () => new ContinuationResolverRegistry({ operations: [createBrowserNavigateContinuationOperation({
    clientFactory: clientFor,
  })] });
  const initialRegistry = makeRegistry();
  const browserTool = createBrowserToolDefinitions({ clientFactory: (ctx) => clientFor('session-browser', {
    providerTurnId: ctx.providerTurnId, toolCallId: ctx.toolCallId,
  }) })[0];
  const toolController = new ToolExecutionController({ handlePermissions: false, deferInteractiveWait: true,
    sessionId: 'session-browser', continuationResolverRegistry: initialRegistry,
    toolRegistry: { execute: (_name, args, ctx) => browserTool.execute(args, ctx) } });
  let parked;
  await assert.rejects(() => toolController.execute({ id: 'browser-call', name: 'browser_navigate',
    input: { url: 'https://example.test/rubric', callId: 'model-controlled-spoof' } }, {
    providerTurnId: 'provider-turn', ctmViewSessionId: 'session-browser',
  }), (error) => { parked = error.waitState; return error.attemptWait === true; });
  assert.equal(parked.detail.interactionKind, 'pending_origin_consent');
  assert.equal(parked.detail.continuation.args.contextId, parked.detail.browser.contextId);
  assert.equal(Object.hasOwn(parked.detail.continuation.args, 'callId'), false);
  let providerCalls = 0;
  const resumed = [];
  const exchanges = [{
    stopKind: 'waiting_input', providerStopReason: 'tool_wait', output: '',
    waitState: parked, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
  }, { stopKind: 'no_tool_answer', providerStopReason: 'end_turn', output: 'rubric read', changedFiles: [] }];
  const makeController = (instanceId, registry, onCheckpoint = null) => new GoalController({
    store, continuationResolverRegistry: registry,
    attemptExecutor: new AttemptExecutor({ runExchange: async (_prompt, options) => {
      providerCalls += 1;
      if (providerCalls === 2) resumed.push(...(options.inputQueue?.drain?.() || []));
      return exchanges.shift();
    }, runCompatibility: async () => ({}), releaseExchange: async () => {}, idFactory: () => `provider-${providerCalls}` }),
    evidenceRecorder: { normalize: () => [] }, workspaceRevision: { capture: async () => ({ sequence: 1 }), recheck: async () => ({ sequence: 1 }) },
    verificationPlanner: { plan: async () => ({ planId: 'none', required: false, reason: 'not_required', workspaceRevision: 1, checks: [] }) },
    verificationRunner: { run: async (plan) => ({ ...plan, status: 'not_run' }) },
    completionEvaluator: { evaluate: ({ contract: objective }) => ({ action: 'complete', reason: 'objective_proven_complete',
      contractVersion: objective.contractVersion, workspaceRevision: 1, requirementVerdicts: [], needsVerification: false, blocker: null }) },
    finalizationFactsCollector: { collect: async () => ({}) }, instanceId,
    leaseTtlMs: 100, /* fake-clock: read only against the injected now() beside it (setIntervalFn stubbed); the test ages it with now += 101 */ now: () => now,
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn: () => {}, onCheckpoint,
  });
  t.after(async () => { await broker?.close().catch(() => {}); try { db.close(); } catch {} fs.rmSync(root, { recursive: true, force: true }); });

  const waiting = await makeController('first', initialRegistry).drive('goal-browser');
  assert.equal(waiting.statusReason, 'origin_consent_required');
  assert.equal(providerCalls, 1);
  const interactionId = store.getSnapshot('goal-browser').interactions[0].interactionId;

  await broker.close();
  db.close();
  db = new Database(dbPath); db.pragma('foreign_keys = ON');
  store = new RuntimeGoalStore(db, { inputKeyring: keyring(), clock: () => now });
  startBrowser();
  const restartedRegistry = makeRegistry();
  const restarted = makeController('restarted', restartedRegistry);
  await restarted.resolveExternalInteraction(interactionId, { ctmSessionId: 'session-browser', action: 'approve', source: 'user_consent' });
  now += 101;
  const crash = makeController('crash-after-receipt', restartedRegistry, (checkpoint) => {
    if (checkpoint === 'after_interaction_continuation_receipted') throw new GoalControllerCheckpointError(checkpoint);
  });
  await assert.rejects(() => crash.drive('goal-browser'), (error) => error instanceof GoalControllerCheckpointError);
  assert.equal(browserNavigateEffects, 1, 'original logical browser operation executes once before durable receipt');
  assert.equal(providerCalls, 1, 'provider remains parked until continuation receipt is committed');

  now += 101;
  const completed = await restarted.drive('goal-browser');
  assert.equal(completed.status, 'completed');
  assert.equal(browserNavigateEffects, 1, 'receipt replay prevents duplicate browser navigation after restart');
  assert.equal(providerCalls, 2);
  assert.equal(resumed.length, 1);
  assert.match(resumed[0].text, /example\.test/);
  const raw = fs.readFileSync(registryPath, 'utf8');
  assert.doesNotMatch(raw, /rubric|Durable browser evidence/);
});

realBrowserTest('production auth takeover stays durable and resumes the exact observe once across store CTM and browser restart', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-auth-production-e2e-'));
  const dbPath = path.join(root, 'goal.db');
  const registryPath = path.join(root, 'managed-browser', 'registry.json');
  let now = 20_000;
  let db = new Database(dbPath); schema(db);
  let store = new RuntimeGoalStore(db, { inputKeyring: keyring(), clock: () => now });
  store.createOrResume({ goalId: 'goal-auth-browser', ctmSessionId: 'session-auth-browser', sourceRuntimeTurnId: 'turn-1',
    currentActivationTurnId: 'turn-1', contract: contract(), expectedVersion: 0, idempotencyKey: 'admit-auth' });
  const requestHandler = () => ({ status: 200, contentType: 'text/html', body: `<title>Sign in</title><main>
    <form id="login"><input name="user"><button>Continue</button></form></main><script>
    if (localStorage.getItem('fixture_auth') === 'yes') { document.title='Rubric'; document.querySelector('#login').remove();
      document.querySelector('main').innerHTML='<div data-authenticated-user="fixture-user"></div><article data-ctm-protected-content><h1>M2 rubric</h1><p>Authenticated evidence.</p></article>';
      sessionStorage.setItem('ctm-auth-callback-complete','true'); }</script>` });
  let broker;
  let controlledPage;
  let observeEffects = 0;
  const startBrowser = () => {
    const adapter = new BrowserUseAdapter({ puppeteer, headless: true, requestHandler, launchArgs: ['--no-sandbox'] });
    const open = adapter.open.bind(adapter);
    adapter.open = async (...args) => { const handle = await open(...args); controlledPage = handle.page; return handle; };
    const observe = adapter.observe.bind(adapter);
    adapter.observe = async (...args) => { observeEffects += 1; return observe(...args); };
    broker = new BrowserSessionBroker({ registry: new BrowserSessionRegistry({ filePath: registryPath, dataDir: root, keyring: keyring() }),
      adapter, dataDir: root });
  };
  startBrowser();
  const token = 'browser-auth-host-token';
  const browserApi = createBrowserHostApi({ broker: new Proxy({}, { get: (_target, property) => (...args) => broker[property](...args) }),
    interactionStore: new Proxy({}, { get: (_target, property) => (...args) => store[property](...args) }), token });
  const resolveInteractionAction = createRuntimeInteractionActionResolver({ browserBroker: new Proxy({}, {
    get: (_target, property) => (...args) => broker[property](...args),
  }), externalAuthResolver: { resolveFallback: async () => {
    throw Object.assign(new Error('fixture connector pending'), { code: 'EXTERNAL_AUTH_PENDING' });
  } } });
  const goalApi = createRuntimeGoalApi({ store: new Proxy({}, { get: (_target, property) => (...args) => store[property](...args) }),
    token, resolveInteractionAction });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (await browserApi.handle(req, res, url)) return;
    if (await goalApi.handle(req, res, url)) return;
    res.writeHead(404); res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const clientFor = (sessionId, identity) => new CtmBrowserClient({ baseUrl, token, sessionId, ...identity });
  const continuationRegistry = () => new ContinuationResolverRegistry({ operations: [
    createBrowserObserveContinuationOperation({ clientFactory: clientFor }),
  ] });
  const headers = { authorization: `Bearer ${token}`, 'x-ctm-session-id': 'session-auth-browser', 'content-type': 'application/json' };
  const created = await broker.createContext({ ctmSessionId: 'session-auth-browser', providerTurnId: 'provider-auth', toolCallId: 'observe-auth',
    url: 'https://docs.example.test/login' });
  const granted = await broker.grantOrigin({ ctmSessionId: 'session-auth-browser', providerTurnId: 'provider-auth', toolCallId: 'observe-auth',
    contextId: created.ref.contextId, origin: 'https://docs.example.test', consentProof: { interactionId: 'origin-consent', contractVersion: 1,
      action: 'approve', contextId: created.ref.contextId, origin: 'https://docs.example.test', capability: 'origin_read',
      requestDigest: created.requiredGrant.requestDigest, ctmSessionId: 'session-auth-browser', providerTurnId: 'provider-auth', toolCallId: 'observe-auth' } });
  const navigated = await broker.navigate({ ctmSessionId: 'session-auth-browser', providerTurnId: 'provider-auth', toolCallId: 'observe-auth',
    ...granted.ref, url: 'https://docs.example.test/login' });
  const observeTool = createBrowserToolDefinitions({ clientFactory: (ctx) => clientFor('session-auth-browser', {
    providerTurnId: ctx.providerTurnId, toolCallId: ctx.toolCallId,
  }) }).find((tool) => tool.name === 'browser_observe');
  const toolController = new ToolExecutionController({ handlePermissions: false, deferInteractiveWait: true,
    sessionId: 'session-auth-browser', continuationResolverRegistry: continuationRegistry(),
    toolRegistry: { execute: (_name, args, ctx) => observeTool.execute(args, ctx) } });
  let parked;
  await assert.rejects(() => toolController.execute({ id: 'observe-auth', name: 'browser_observe', input: navigated.ref }, {
    providerTurnId: 'provider-auth', ctmViewSessionId: 'session-auth-browser',
  }), (error) => { parked = error.waitState; return error.attemptWait === true; });
  let providerCalls = 0;
  const exchanges = [{ stopKind: 'waiting_input', providerStopReason: 'tool_wait', output: '', waitState: parked,
    usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } },
  { stopKind: 'no_tool_answer', providerStopReason: 'end_turn', output: 'authenticated rubric read', changedFiles: [] }];
  const makeController = (instanceId) => new GoalController({ store, continuationResolverRegistry: continuationRegistry(),
    attemptExecutor: new AttemptExecutor({ runExchange: async () => { providerCalls += 1; return exchanges.shift(); },
      runCompatibility: async () => ({}), releaseExchange: async () => {}, idFactory: () => `provider-${providerCalls}` }),
    evidenceRecorder: { normalize: () => [] }, workspaceRevision: { capture: async () => ({ sequence: 1 }), recheck: async () => ({ sequence: 1 }) },
    verificationPlanner: { plan: async () => ({ planId: 'none', required: false, reason: 'not_required', workspaceRevision: 1, checks: [] }) },
    verificationRunner: { run: async (plan) => ({ ...plan, status: 'not_run' }) },
    completionEvaluator: { evaluate: ({ contract: objective }) => ({ action: 'complete', reason: 'objective_proven_complete',
      contractVersion: objective.contractVersion, workspaceRevision: 1, requirementVerdicts: [], needsVerification: false, blocker: null }) },
    finalizationFactsCollector: { collect: async () => ({}) }, instanceId,
    leaseTtlMs: 100, /* fake-clock: read only against the injected now() beside it (setIntervalFn stubbed); the test ages it with now += 101 */ now: () => now,
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn: () => {} });
  t.after(async () => { await broker?.close().catch(() => {}); await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    try { db.close(); } catch {} fs.rmSync(root, { recursive: true, force: true }); });
  await makeController('first-auth').drive('goal-auth-browser');
  const interaction = store.getSnapshot('goal-auth-browser').interactions[0];
  let response = await testFetch(`${baseUrl}/api/internal/runtime-interactions/${interaction.interactionId}/action`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'take_control', idempotencyKey: 'take-control' }) });
  let responseBody = await response.json();
  assert.equal(responseBody.interaction?.status, 'waiting_user_auth', JSON.stringify(responseBody));
  const takeoverVersion = responseBody.interaction.version;
  response = await testFetch(`${baseUrl}/api/internal/runtime-interactions/${interaction.interactionId}/action`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'take_control', idempotencyKey: 'take-control' }) });
  responseBody = await response.json();
  assert.equal(responseBody.interaction?.version, takeoverVersion,
    `exact takeover replay must return durable state without repeating the browser effect: ${JSON.stringify(responseBody)}`);
  const userPage = controlledPage;
  await userPage.evaluate(() => localStorage.setItem('fixture_auth', 'yes'));
  await userPage.reload({ waitUntil: 'domcontentloaded' });
  await broker.close(); db.close();
  db = new Database(dbPath); db.pragma('foreign_keys = ON');
  store = new RuntimeGoalStore(db, { inputKeyring: keyring(), clock: () => now });
  startBrowser();
  response = await testFetch(`${baseUrl}/api/internal/runtime-interactions/${interaction.interactionId}/action`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'hand_back', idempotencyKey: 'hand-back' }) });
  responseBody = await response.json();
  assert.equal(responseBody.interaction?.status, 'resolved', JSON.stringify(responseBody));
  now += 101;
  const completed = await makeController('restarted-auth').drive('goal-auth-browser');
  assert.equal(completed.status, 'completed');
  assert.equal(observeEffects, 2, 'the parked observe executes initially and resumes exactly once');
  assert.equal(providerCalls, 2);
  assert.doesNotMatch(fs.readFileSync(registryPath, 'utf8'), /fixture_auth|Authenticated evidence|M2 rubric|cookie/i);
});
