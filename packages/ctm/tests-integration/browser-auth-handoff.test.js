'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const puppeteer = require('puppeteer');
const { createRuntimeGoalInputKeyring } = require('../lib/runtime-goal-input-keyring');
const { BrowserSessionRegistry } = require('../lib/browser-session-registry');
const { BrowserSessionBroker } = require('../lib/browser-session-broker');
const { BrowserAuthHandoff } = require('../lib/browser-auth-handoff');

const realBrowserTest = process.env.CTM_TEST_REAL_BROWSER === '1'
  ? test
  : (name, fn) => test(name, {
    skip: 'real-browser certification requires CTM_TEST_REAL_BROWSER=1',
  }, fn);
const { BrowserUseAdapter } = require('../lib/browser-use-adapter');
const { createPrivacySafeLifecycleTelemetry } = require('../lib/privacy-safe-lifecycle-telemetry');
const { stableInteractionId } = require('@memda/agent/coding/goal/external-interaction-broker');

const CORRELATION = { providerTurnId: 'turn-auth', toolCallId: 'call-auth' };
const INTERACTION_ID = stableInteractionId('goal-auth', 1, CORRELATION.providerTurnId, CORRELATION.toolCallId);
const keyring = () => createRuntimeGoalInputKeyring({ activeKid: 'v1', keys: { v1: Buffer.alloc(32, 19) } });

function adapter() {
  const calls = [];
  return {
    calls,
    async open(input) { calls.push(['open', input]); return { browser: { connected: true }, page: {}, ctmBinding: null }; },
    isLive() { return true; },
    async navigate(_handle, input) { calls.push(['navigate', input]); return { url: input.url, title: 'Login', documentGeneration: 'f:l1' }; },
    async observe() { calls.push(['observe']); return { url: 'https://docs.example.test/login', title: 'Login', documentGeneration: 'f:l1', facts: [] }; },
    async detectAuthentication(_handle, input) { calls.push(['detectAuthentication', input]); return input.fixture; },
    async evaluateAuthPredicate(_handle, input) { calls.push(['evaluateAuthPredicate', input]); return input.fixture || {
      authenticated: true, identityTransition: true, origin: 'https://docs.example.test', documentGeneration: 'f:l2',
    }; },
    async close() {},
  };
}

async function setup({ checkpoint = null, telemetry = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-auth-handoff-'));
  const browserAdapter = adapter();
  const broker = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() }),
    adapter: browserAdapter, dataDir: root, checkpoint, telemetry,
  });
  const created = await broker.createContext({ ctmSessionId: 'session-auth', interactionId: INTERACTION_ID,
    ...CORRELATION, url: 'https://docs.example.test/login' });
  const granted = await broker.grantOrigin({ ctmSessionId: 'session-auth', ...CORRELATION,
    contextId: created.ref.contextId, origin: 'https://docs.example.test', capability: 'origin_read',
    consentProof: { interactionId: INTERACTION_ID, contractVersion: 1, action: 'approve',
      contextId: created.ref.contextId, origin: 'https://docs.example.test', capability: 'origin_read',
      ctmSessionId: 'session-auth', ...CORRELATION, requestDigest: created.requiredGrant.requestDigest } });
  const navigated = await broker.navigate({ ctmSessionId: 'session-auth', ...CORRELATION, ...granted.ref,
    url: 'https://docs.example.test/login' });
  const ref = navigated.ref;
  return { root, broker, browserAdapter, ref };
}

test('browser lifecycle emits privacy-safe origin, auth, control, and resolution events', async (t) => {
  const events = [];
  const metrics = [];
  const telemetry = createPrivacySafeLifecycleTelemetry({ onEvent: (event) => events.push(event),
    onMetric: (metric) => metrics.push(metric) });
  const { root, broker, ref } = await setup({ telemetry });
  t.after(async () => { await broker.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const waiting = await broker.beginAuthHandoff({ ctmSessionId: 'session-auth', interactionId: INTERACTION_ID,
    ...CORRELATION, ...ref,
    evidence: { detector: 'login_form', role: 'form', secret: 'never-log', completionPredicate: {
      id: 'docs-authenticated', version: 1, expectedOrigin: 'https://docs.example.test',
      targetFingerprint: 'a'.repeat(64), beforeDocumentGeneration: 'f:l1', beforeStatus: 200,
    } },
  });
  const user = await broker.takeUserControl({ ctmSessionId: 'session-auth', interactionId: INTERACTION_ID,
    ...CORRELATION, ...waiting.ref });
  await broker.completeAuthHandoff({ ctmSessionId: 'session-auth', interactionId: INTERACTION_ID,
    ...CORRELATION, ...user.ref });

  assert.deepEqual(events.map((event) => event.type), [
    'browser.origin_requested', 'interaction.browser_opened', 'browser.auth_boundary',
    'browser.control_transferred', 'browser.control_transferred', 'browser.auth_resolved',
  ]);
  assert.ok(events.every((event) => event.interactionId), 'every correlated browser lifecycle event has an interaction ID');
  const expectedInteractionDigest = require('node:crypto').createHash('sha256').update(INTERACTION_ID).digest('hex');
  assert.ok(events.every((event) => event.interactionId === expectedInteractionDigest),
    'origin, open, auth, control, and resolution events retain one deterministic interaction');
  const stored = await broker.registry.getOwned(ref.contextId, 'session-auth');
  assert.equal(stored.interactionId, INTERACTION_ID);
  assert.ok(metrics.some((metric) => metric.name === 'takeover_duration_ms'));
  assert.doesNotMatch(JSON.stringify(events), /never-log|password|cookie|screenshot|https:\/\/docs\.example\.test\/login/);
});

test('auth action receipts replay exactly across commit crashes and fence later auth cycles', async (t) => {
  let crashAt = 'after_auth_take_control_committed';
  const checkpoint = (name) => {
    if (name === crashAt) throw Object.assign(new Error(`crash:${name}`), { code: 'TEST_CRASH' });
  };
  const { root, broker, ref } = await setup({ checkpoint });
  const registryPath = path.join(root, 'registry.json');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const waiting = await broker.beginAuthHandoff({ ctmSessionId: 'session-auth', ...CORRELATION, ...ref,
    evidence: { detector: 'login_form', role: 'form', completionPredicate: {
      id: 'docs-authenticated', version: 1, expectedOrigin: 'https://docs.example.test',
      targetFingerprint: 'd'.repeat(64), beforeDocumentGeneration: 'f:l1', beforeStatus: 200,
    } },
  });
  const take = { ctmSessionId: 'session-auth', ...CORRELATION, ...waiting.ref,
    actionIdempotencyKey: 'action-take-1', actionDigest: '1'.repeat(64) };
  await assert.rejects(() => broker.takeUserControl(take), { code: 'TEST_CRASH' });
  await broker.close();
  const restartedAdapter = adapter();
  let restarted = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: registryPath, dataDir: root, keyring: keyring() }),
    adapter: restartedAdapter, dataDir: root, checkpoint,
  });
  const user = await restarted.takeUserControl(take);
  assert.equal(user.replayed, true);
  assert.equal(user.ref.controlOwner, 'user');
  await assert.rejects(() => restarted.takeUserControl({ ...take, actionDigest: '2'.repeat(64) }),
    { code: 'BROWSER_IDEMPOTENCY_CONFLICT' });

  crashAt = 'after_auth_hand_back_committed';
  const handBack = { ctmSessionId: 'session-auth', ...CORRELATION, ...user.ref,
    actionIdempotencyKey: 'action-hand-back-1', actionDigest: '3'.repeat(64) };
  await assert.rejects(() => restarted.completeAuthHandoff(handBack), { code: 'TEST_CRASH' });
  await restarted.close();
  restarted = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: registryPath, dataDir: root, keyring: keyring() }),
    adapter: adapter(), dataDir: root,
  });
  const resolved = await restarted.completeAuthHandoff(handBack);
  assert.equal(resolved.replayed, true);
  assert.equal(resolved.state, 'resolved');

  const nextInput = { ctmSessionId: 'session-auth', ...CORRELATION, ...resolved.ref,
    evidence: { detector: 'login_form', role: 'form', completionPredicate: {
      id: 'docs-authenticated', version: 1, expectedOrigin: 'https://docs.example.test',
      targetFingerprint: 'e'.repeat(64), beforeDocumentGeneration: 'f:l2', beforeStatus: 200,
    } },
  };
  let next;
  try { next = await restarted.beginAuthHandoff(nextInput); }
  catch (error) {
    assert.equal(error.code, 'BROWSER_RECOVERED_REFERENCE_STALE');
    next = await restarted.beginAuthHandoff({ ...nextInput, ...error.details.ref });
  }
  await assert.rejects(() => restarted.takeUserControl({ ...take, ...next.ref }),
    { code: 'BROWSER_IDEMPOTENCY_CONFLICT' });
  assert.doesNotMatch(fs.readFileSync(registryPath, 'utf8'), /action-take-1|action-hand-back-1/);
  await restarted.close();
});

test('authoritative auth evidence parks, transfers sensitive control, and survives broker restart', async (t) => {
  const { root, broker, browserAdapter, ref } = await setup();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const handoff = new BrowserAuthHandoff({ broker });
  await assert.rejects(() => handoff.detect({ ctmSessionId: 'session-auth', ...CORRELATION, ...ref,
    evidence: { detector: 'model_prose', state: 'auth_required' } }), { code: 'BROWSER_AUTH_EVIDENCE_INVALID' });
  const waiting = await handoff.detect({ ctmSessionId: 'session-auth', ...CORRELATION, ...ref,
    evidence: { detector: 'http_challenge', status: 401, completionPredicate: {
      id: 'docs-authenticated', version: 1, expectedOrigin: 'https://docs.example.test',
      targetFingerprint: 'a'.repeat(64), beforeDocumentGeneration: 'f:l1', beforeStatus: 401,
    } },
  });
  assert.equal(waiting.state, 'waiting_user_auth');
  assert.equal(waiting.ref.controlOwner, 'none');
  const parked = await broker.registry.getOwned(waiting.ref.contextId, 'session-auth');
  assert.equal(parked.authPredicate.beforeDocumentGeneration, 'f:l1');
  assert.equal(parked.authPredicate.beforeStatus, 401);
  assert.equal(parked.authPredicate.targetFingerprint, 'a'.repeat(64));
  const user = await handoff.takeControl({ ctmSessionId: 'session-auth', ...CORRELATION, ...waiting.ref });
  assert.equal(user.ref.controlOwner, 'user');
  await assert.rejects(() => broker.observe({ ctmSessionId: 'session-auth', ...CORRELATION, ...user.ref }),
    { code: 'BROWSER_CONTROL_NOT_AGENT' });
  assert.equal(browserAdapter.calls.filter(([name]) => name === 'observe').length, 0);

  await broker.close();
  const restartedAdapter = adapter();
  const restarted = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() }),
    adapter: restartedAdapter, dataDir: root,
  });
  const restartedHandoff = new BrowserAuthHandoff({ broker: restarted });
  await assert.rejects(() => restartedHandoff.handBack({ ctmSessionId: 'session-auth', ...CORRELATION, ...user.ref,
    predicateResult: { authenticated: true, origin: 'https://docs.example.test' } }),
  { code: 'BROWSER_AUTH_PREDICATE_INVALID' });
  const resolved = await restartedHandoff.handBack({ ctmSessionId: 'session-auth', ...CORRELATION, ...user.ref });
  assert.equal(resolved.state, 'resolved', JSON.stringify(resolved));
  assert.equal(resolved.ref.controlOwner, 'agent');
  assert.notEqual(resolved.ref.leaseGeneration, user.ref.leaseGeneration);
  assert.equal(restartedAdapter.calls.filter(([name]) => name === 'evaluateAuthPredicate').length, 1);
  await restarted.close();
});

test('failed hand-back predicate keeps the same durable user takeover actionable', async (t) => {
  const { root, broker, browserAdapter, ref } = await setup();
  t.after(async () => { await broker.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const handoff = new BrowserAuthHandoff({ broker });
  const waiting = await handoff.detect({ ctmSessionId: 'session-auth', ...CORRELATION, ...ref,
    evidence: { detector: 'login_form', role: 'form', completionPredicate: {
      id: 'docs-authenticated', version: 1, expectedOrigin: 'https://docs.example.test',
      targetFingerprint: 'b'.repeat(64), beforeDocumentGeneration: 'f:l1', beforeStatus: 200,
    } },
  });
  const user = await handoff.takeControl({ ctmSessionId: 'session-auth', ...CORRELATION, ...waiting.ref });
  browserAdapter.evaluateAuthPredicate = async () => ({ authenticated: false, reason: 'login_wall_present',
    origin: 'https://docs.example.test', documentGeneration: 'f:l1' });
  const pending = await handoff.handBack({ ctmSessionId: 'session-auth', ...CORRELATION, ...user.ref });
  assert.equal(pending.state, 'user_operating_sensitive');
  assert.equal(pending.reason, 'login_wall_present');
  assert.equal(pending.ref.controlOwner, 'user');
});

test('hand-back rejects login absence without a fresh authoritative identity transition', async (t) => {
  const { root, broker, browserAdapter, ref } = await setup();
  t.after(async () => { await broker.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const waiting = await broker.beginAuthHandoff({ ctmSessionId: 'session-auth', ...CORRELATION, ...ref,
    evidence: { detector: 'login_form', role: 'form', completionPredicate: {
      id: 'docs-authenticated', version: 1, expectedOrigin: 'https://docs.example.test',
      targetFingerprint: 'c'.repeat(64), beforeDocumentGeneration: 'f:l1', beforeStatus: 200,
    } },
  });
  const user = await broker.takeUserControl({ ctmSessionId: 'session-auth', ...CORRELATION, ...waiting.ref });
  browserAdapter.evaluateAuthPredicate = async () => ({ authenticated: true, identityTransition: false,
    origin: 'https://docs.example.test', documentGeneration: 'f:l1', reason: 'identity_not_changed' });
  const pending = await broker.completeAuthHandoff({ ctmSessionId: 'session-auth', ...CORRELATION, ...user.ref });
  assert.equal(pending.state, 'user_operating_sensitive');
  assert.equal(pending.reason, 'identity_not_changed');
});

test('hand-back fences the complete auth reference and correlation before evaluating the predicate', async (t) => {
  const { root, broker, browserAdapter, ref } = await setup();
  t.after(async () => { await broker.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const waiting = await broker.beginAuthHandoff({ ctmSessionId: 'session-auth', ...CORRELATION, ...ref,
    evidence: { detector: 'login_form', role: 'form', completionPredicate: {
      id: 'docs-authenticated', version: 1, expectedOrigin: 'https://docs.example.test',
      targetFingerprint: 'f'.repeat(64), beforeDocumentGeneration: 'f:l1', beforeStatus: 200,
    } },
  });
  const user = await broker.takeUserControl({ ctmSessionId: 'session-auth', ...CORRELATION, ...waiting.ref });
  const staleInputs = [
    { ...user.ref, pageId: 'page-stale' },
    { ...user.ref, navigationEpoch: user.ref.navigationEpoch + 1 },
    { ...user.ref, leaseGeneration: 'lease-stale' },
    { ...user.ref, controlOwner: 'agent' },
    { ...user.ref, authCycleId: 'auth_cycle_stale' },
  ];
  for (const stale of staleInputs) {
    await assert.rejects(() => broker.completeAuthHandoff({ ctmSessionId: 'session-auth', ...CORRELATION, ...stale }),
      { code: 'BROWSER_AUTH_HANDOFF_STALE' });
  }
  await assert.rejects(() => broker.completeAuthHandoff({ ctmSessionId: 'session-auth', ...user.ref,
    providerTurnId: 'turn-stale', toolCallId: CORRELATION.toolCallId }), { code: 'BROWSER_AUTH_HANDOFF_STALE' });
  assert.equal(browserAdapter.calls.filter(([name]) => name === 'evaluateAuthPredicate').length, 0);
});

realBrowserTest('real SSO-shaped managed profile hides user authentication and validates it after CTM/browser restart', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-auth-sso-restart-'));
  const registryPath = path.join(root, 'registry.json');
  const requestHandler = () => ({ status: 200, contentType: 'text/html', body: `<title>Sign in</title><main>
    <form id="login"><input name="user"><button>Continue</button></form></main><script>
    if (localStorage.getItem('fixture_auth') === 'yes') {
      document.title = 'Rubric'; document.querySelector('#login').remove();
      document.head.insertAdjacentHTML('beforeend', '<meta name="ctm-authenticated-user" content="authenticated">');
      document.querySelector('main').setAttribute('data-ctm-protected-content','');
      document.querySelector('main').innerHTML = '<h1>M2 rubric</h1><p>Authenticated evidence.</p>';
      sessionStorage.setItem('ctm-auth-callback-complete','true');
    }</script>` });
  const make = () => {
    const browserAdapter = new BrowserUseAdapter({ puppeteer, headless: true, requestHandler, launchArgs: ['--no-sandbox'] });
    const broker = new BrowserSessionBroker({ registry: new BrowserSessionRegistry({ filePath: registryPath, dataDir: root, keyring: keyring() }),
      adapter: browserAdapter, dataDir: root });
    return { browserAdapter, broker, handoff: new BrowserAuthHandoff({ broker }) };
  };
  let runtime = make();
  t.after(async () => { await runtime.broker.close().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });
  const created = await runtime.broker.createContext({ ctmSessionId: 'session-auth', ...CORRELATION, url: 'https://docs.example.test/login' });
  const proof = { interactionId: 'origin-consent', contractVersion: 1, action: 'approve', contextId: created.ref.contextId,
    origin: 'https://docs.example.test', capability: 'origin_read', requestDigest: created.requiredGrant.requestDigest,
    ctmSessionId: 'session-auth', ...CORRELATION };
  const granted = await runtime.broker.grantOrigin({ ctmSessionId: 'session-auth', ...CORRELATION,
    contextId: created.ref.contextId, origin: 'https://docs.example.test', consentProof: proof });
  const nav = await runtime.broker.navigate({ ctmSessionId: 'session-auth', ...CORRELATION, ...granted.ref,
    url: 'https://docs.example.test/login' });
  const waiting = await runtime.handoff.detect({ ctmSessionId: 'session-auth', ...CORRELATION, ...nav.ref,
    completionPredicate: { id: 'docs-authenticated', version: 1, expectedOrigin: 'https://docs.example.test' } });
  const user = await runtime.handoff.takeControl({ ctmSessionId: 'session-auth', ...CORRELATION, ...waiting.ref });
  const userPage = runtime.broker.handles.get(created.ref.contextId).page;
  await userPage.evaluate(() => localStorage.setItem('fixture_auth', 'yes'));
  await userPage.reload({ waitUntil: 'domcontentloaded' });
  assert.equal(await userPage.title(), 'Rubric');
  await runtime.broker.close();
  runtime = make();
  const resolved = await runtime.handoff.handBack({ ctmSessionId: 'session-auth', ...CORRELATION, ...user.ref });
  const recoveredAuth = await runtime.broker.handles.get(created.ref.contextId).page.evaluate(() => localStorage.getItem('fixture_auth'));
  assert.equal(recoveredAuth, 'yes', `profile auth state after restart: ${String(recoveredAuth)}`);
  assert.equal(resolved.state, 'resolved', JSON.stringify(resolved));
  const observed = await runtime.broker.observe({ ctmSessionId: 'session-auth', ...CORRELATION, ...resolved.ref });
  assert.ok(observed.observation.facts.some((fact) => fact.text === 'M2 rubric'));
  const raw = fs.readFileSync(registryPath, 'utf8');
  assert.doesNotMatch(raw, /fixture_auth|Authenticated evidence|M2 rubric|cookie/i);
});
