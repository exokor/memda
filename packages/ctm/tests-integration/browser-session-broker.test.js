'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createRuntimeGoalInputKeyring } = require('../lib/runtime-goal-input-keyring');
const {
  BrowserSessionBroker,
  normalizeBrowserUrl,
} = require('../lib/browser-session-broker');
const { BrowserSessionRegistry } = require('../lib/browser-session-registry');
const { createPrivacySafeLifecycleTelemetry } = require('../lib/privacy-safe-lifecycle-telemetry');

function keyring() {
  return createRuntimeGoalInputKeyring({ activeKid: 'v1', keys: { v1: Buffer.alloc(32, 7) } });
}
const CORRELATION = Object.freeze({ providerTurnId: 'provider-turn-1', toolCallId: 'tool-call-1' });
function consentProof(contextId, origin, interactionId = `consent-${origin}`) {
  return { consentProof: { interactionId, contractVersion: 1, action: 'approve', contextId, origin,
    capability: 'origin_read', ctmSessionId: 'owner', ...CORRELATION } };
}

function fakeAdapter() {
  const calls = [];
  return {
    calls,
    async open(input) { calls.push(['open', input]); return { pageHandle: {}, url: input.url }; },
    async navigate(_handle, input) { calls.push(['navigate', input]); return { url: input.url, title: 'Fixture' }; },
    async observe(_handle, input) { calls.push(['observe', input]); return { url: 'https://example.test/',
      documentGeneration: 'frame:loader', title: 'Fixture', facts: [{ kind: 'text', text: 'hello' }] }; },
    async close() {},
  };
}

test('URL policy is HTTPS-only and canonicalizes origin', () => {
  assert.deepEqual(normalizeBrowserUrl('https://Example.COM:443/docs?q=1#x'), {
    url: 'https://example.com/docs?q=1#x', origin: 'https://example.com',
  });
  for (const bad of ['http://example.com', 'file:///etc/passwd', 'data:text/plain,x', 'javascript:alert(1)', 'https://user:pass@example.com/']) {
    assert.throws(() => normalizeBrowserUrl(bad), { code: 'BROWSER_URL_NOT_ALLOWED' });
  }
});

test('broker records real stale-fence, cross-origin suspension, and restart recovery metrics', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-observability-'));
  const filePath = path.join(root, 'registry.json');
  const metrics = [];
  const telemetry = createPrivacySafeLifecycleTelemetry({ onMetric: (metric) => metrics.push(metric) });
  const adapter = fakeAdapter();
  adapter.navigate = async () => { throw Object.assign(new Error('redirect'), {
    code: 'BROWSER_CROSS_ORIGIN_REDIRECT', requestedOrigin: 'https://login.example.test',
  }); };
  let broker = new BrowserSessionBroker({ registry: new BrowserSessionRegistry({ filePath, dataDir: root, keyring: keyring() }),
    adapter, dataDir: root, telemetry });
  t.after(async () => { await broker.close().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });
  const created = await broker.createContext({ ctmSessionId: 'owner', interactionId: 'interaction-1',
    ...CORRELATION, url: 'https://example.test/' });
  const granted = await broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
    contextId: created.ref.contextId, origin: 'https://example.test',
    consentProof: { ...consentProof(created.ref.contextId, 'https://example.test', 'interaction-1').consentProof,
      requestDigest: created.requiredGrant.requestDigest } });
  await assert.rejects(() => broker.navigate({ ctmSessionId: 'owner', ...CORRELATION, ...granted.ref,
    leaseGeneration: 'stale', url: 'https://example.test/' }), { code: 'BROWSER_CONTROL_LEASE_STALE' });
  let currentRef;
  await assert.rejects(() => broker.navigate({ ctmSessionId: 'owner', ...CORRELATION, ...granted.ref,
    url: 'https://example.test/' }), (error) => {
    currentRef = error.details.ref;
    return error.code === 'BROWSER_ORIGIN_GRANT_REQUIRED';
  });
  await broker.close();
  broker = new BrowserSessionBroker({ registry: new BrowserSessionRegistry({ filePath, dataDir: root, keyring: keyring() }),
    adapter: fakeAdapter(), dataDir: root, telemetry });
  const beforeRecovery = await broker.registry.getOwned(created.ref.contextId, 'owner');
  assert.notEqual(beforeRecovery.processGeneration, broker.processGeneration);
  await assert.rejects(() => broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...currentRef }),
    { code: 'BROWSER_RECOVERED_REFERENCE_STALE' });
  assert.ok(metrics.some((metric) => metric.name === 'stale_lease_rejects'));
  assert.ok(metrics.some((metric) => metric.name === 'cross_origin_suspensions'));
  assert.ok(metrics.some((metric) => metric.name === 'browser_restart_recovery_latency_ms'), JSON.stringify(metrics));
});

test('broker fences origin, owner, lease generation, page, navigation, and call identity before adapter action', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-broker-'));
  const adapter = fakeAdapter();
  const registry = new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() });
  const broker = new BrowserSessionBroker({ registry, adapter, dataDir: root, idFactory: (() => { let n = 0; return (p) => `${p}_${++n}`; })() });
  const created = await broker.createContext({ ctmSessionId: 'session-a', ...CORRELATION, url: 'https://example.test/start' });
  await assert.rejects(() => broker.navigate({ ctmSessionId: 'session-a', ...CORRELATION, ...created.ref, url: 'https://example.test/next' }), { code: 'BROWSER_ORIGIN_GRANT_REQUIRED' });
  assert.equal(adapter.calls.length, 0);
  const granted = await broker.grantOrigin({ ctmSessionId: 'session-a', ...CORRELATION, contextId: created.ref.contextId, origin: 'https://example.test', capability: 'origin_read',
    consentProof: { ...consentProof(created.ref.contextId, 'https://example.test').consentProof,
      ctmSessionId: 'session-a', requestDigest: created.requiredGrant.requestDigest } });
  const ref = granted.ref;
  const replayedGrant = await broker.grantOrigin({ ctmSessionId: 'session-a', ...CORRELATION,
    contextId: created.ref.contextId, origin: 'https://example.test', capability: 'origin_read',
    consentProof: { ...consentProof(created.ref.contextId, 'https://example.test').consentProof,
      ctmSessionId: 'session-a', requestDigest: created.requiredGrant.requestDigest } });
  assert.deepEqual(replayedGrant.ref, granted.ref, 'the exact consumed proof is idempotent');

  const staleCases = [
    { ...CORRELATION, ...ref, ctmSessionId: 'session-b', url: 'https://example.test/next', code: 'BROWSER_CONTEXT_NOT_FOUND' },
    { ...CORRELATION, ...ref, leaseGeneration: 'wrong', ctmSessionId: 'session-a', url: 'https://example.test/next', code: 'BROWSER_CONTROL_LEASE_STALE' },
    { ...CORRELATION, ...ref, pageId: 'page_old', ctmSessionId: 'session-a', url: 'https://example.test/next', code: 'BROWSER_PAGE_STALE' },
    { ...CORRELATION, ...ref, navigationEpoch: ref.navigationEpoch - 1, ctmSessionId: 'session-a', url: 'https://example.test/next', code: 'BROWSER_NAVIGATION_STALE' },
    { ...ref, providerTurnId: '', toolCallId: '', ctmSessionId: 'session-a', url: 'https://example.test/next', code: 'BROWSER_PROVIDER_TURN_ID_REQUIRED' },
  ];
  for (const row of staleCases) {
    const { code, ...args } = row;
    await assert.rejects(() => broker.navigate(args), { code });
  }
  await assert.rejects(() => broker.navigate({ ctmSessionId: 'session-a', ...CORRELATION, ...ref, url: 'https://evil.test/' }), { code: 'BROWSER_ORIGIN_GRANT_REQUIRED' });
  assert.equal(adapter.calls.length, 0);

  const navigated = await broker.navigate({ ctmSessionId: 'session-a', ...CORRELATION, ...ref, url: 'https://example.test/next' });
  assert.equal(adapter.calls.length, 2); // lazy open + navigate
  assert.equal(navigated.ref.navigationEpoch, ref.navigationEpoch + 1);
  await assert.rejects(() => broker.observe({ ctmSessionId: 'session-a', ...CORRELATION, ...ref }), { code: 'BROWSER_NAVIGATION_STALE' });
  const observed = await broker.observe({ ctmSessionId: 'session-a', ...CORRELATION, ...navigated.ref });
  assert.equal(observed.observation.trust, 'untrusted_external');
});

test('registry persists encrypted recovery URL and profile stays inside CTM data', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-registry-'));
  const filePath = path.join(root, 'browser', 'registry.json');
  const adapter = fakeAdapter();
  const registry = new BrowserSessionRegistry({ filePath, dataDir: root, keyring: keyring() });
  const broker = new BrowserSessionBroker({ registry, adapter, dataDir: root });
  const created = await broker.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://example.test/secret-path?token=never-plaintext' });
  const raw = fs.readFileSync(filePath, 'utf8');
  assert.doesNotMatch(raw, /secret-path|token=|never-plaintext/);
  const stored = await registry.getOwned(created.ref.contextId, 'owner');
  assert.equal(stored.lastUrl, 'https://example.test/secret-path?token=never-plaintext');
  assert.ok(path.resolve(stored.profileDir).startsWith(`${path.resolve(root)}${path.sep}`));
  assert.doesNotMatch(stored.profileDir, /Chrome|Google/);
  assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
});

test('idempotent navigation returns the durable receipt before stale-fence checks and serializes concurrent actions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-idempotency-'));
  let navigations = 0;
  const adapter = fakeAdapter();
  adapter.navigate = async (_handle, input) => { navigations += 1; await new Promise((resolve) => setTimeout(resolve, 10)); return { url: input.url, title: 'ok' }; };
  const broker = new BrowserSessionBroker({ registry: new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() }), adapter, dataDir: root });
  const created = await broker.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://example.test/' });
  const grant = await broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION, contextId: created.ref.contextId,
    origin: 'https://example.test', consentProof: { ...consentProof(created.ref.contextId, 'https://example.test').consentProof,
      requestDigest: created.requiredGrant.requestDigest } });
  const input = { ctmSessionId: 'owner', ...CORRELATION, ...grant.ref, url: 'https://example.test/next', idempotencyKey: 'idem-1' };
  const first = broker.navigate(input);
  const raced = broker.navigate({ ...input, idempotencyKey: '' });
  const completed = await first;
  await assert.rejects(raced, { code: 'BROWSER_NAVIGATION_STALE' });
  assert.equal(navigations, 1);
  const replay = await broker.navigate(input);
  assert.equal(replay.replayed, true);
  assert.equal(replay.receiptId, completed.receiptId);
  assert.equal(navigations, 1);
  await assert.rejects(() => broker.navigate({ ...input, url: 'https://example.test/changed' }), { code: 'BROWSER_IDEMPOTENCY_CONFLICT' });

  await broker.close();
  const restarted = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() }),
    adapter, dataDir: root,
  });
  const recoveredReplay = await restarted.navigate(input);
  assert.equal(recoveredReplay.replayed, true);
  assert.equal(recoveredReplay.pageRecovered, true);
  assert.equal(recoveredReplay.domSurvived, false);
  assert.notEqual(recoveredReplay.ref.pageId, completed.ref.pageId);
  assert.equal(navigations, 1, 'recovery reopens profile but does not repeat receipted navigate effect');
});

test('navigation attempt durably invalidates the old epoch before an uncertain failure', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-nav-fence-'));
  const adapter = fakeAdapter();
  adapter.navigate = async () => { throw Object.assign(new Error('timeout after request commit'), { code: 'BROWSER_NAVIGATION_TIMEOUT', status: 504 }); };
  const registry = new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() });
  const broker = new BrowserSessionBroker({ registry, adapter, dataDir: root });
  const created = await broker.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://example.test/' });
  const grant = await broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION, contextId: created.ref.contextId,
    origin: 'https://example.test', consentProof: { ...consentProof(created.ref.contextId, 'https://example.test').consentProof,
      requestDigest: created.requiredGrant.requestDigest } });
  await assert.rejects(() => broker.navigate({ ctmSessionId: 'owner', ...CORRELATION, ...grant.ref,
    url: 'https://example.test/uncertain' }), { code: 'BROWSER_NAVIGATION_TIMEOUT' });
  await assert.rejects(() => broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...grant.ref }),
    (error) => error.code === 'BROWSER_NAVIGATION_STALE'
      && error.details.ref.navigationEpoch === grant.ref.navigationEpoch + 1);
});

test('two brokers atomically reserve one navigation effect from the same page reference', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-command-cas-'));
  const filePath = path.join(root, 'registry.json');
  let effects = 0;
  // The winner's navigation effect stays parked until the race is decided (the loser rejected, or a
  // second effect proved the reservation is not atomic), so both brokers are provably in flight at once.
  let releaseNavigate;
  const navigateGate = new Promise((resolve) => { releaseNavigate = resolve; });
  const makeAdapter = () => {
    const adapter = fakeAdapter();
    adapter.navigate = async (_handle, input) => {
      effects += 1;
      if (effects >= 2) releaseNavigate();
      await navigateGate;
      return { url: input.url, title: 'winner', documentGeneration: 'frame:loader-winner' };
    };
    return adapter;
  };
  const left = new BrowserSessionBroker({ registry: new BrowserSessionRegistry({ filePath, dataDir: root, keyring: keyring() }),
    adapter: makeAdapter(), dataDir: root });
  const right = new BrowserSessionBroker({ registry: new BrowserSessionRegistry({ filePath, dataDir: root, keyring: keyring() }),
    adapter: makeAdapter(), dataDir: root });
  right.processGeneration = left.processGeneration;
  const created = await left.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://example.test/' });
  const granted = await left.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
    contextId: created.ref.contextId, origin: 'https://example.test',
    consentProof: { ...consentProof(created.ref.contextId, 'https://example.test').consentProof,
      requestDigest: created.requiredGrant.requestDigest } });
  const input = { ctmSessionId: 'owner', ...CORRELATION, ...granted.ref, url: 'https://example.test/once' };
  const navigations = [left.navigate(input), right.navigate(input)];
  for (const navigation of navigations) navigation.catch(() => releaseNavigate()); // HANDLE: allSettled below asserts the reason
  const results = await Promise.allSettled(navigations);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected'
    && result.reason.code === 'BROWSER_NAVIGATION_STALE').length, 1);
  assert.equal(effects, 1);
  const stored = await left.registry.getOwned(created.ref.contextId, 'owner');
  assert.equal(stored.navigationEpoch, granted.ref.navigationEpoch + 1);
  assert.ok(stored.recordRevision > 1);
});

test('a broker that lost process ownership cannot observe or grant and leaves the current ref intact', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-owner-fence-'));
  const filePath = path.join(root, 'registry.json');
  const staleAdapter = fakeAdapter();
  const currentAdapter = fakeAdapter();
  const stale = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath, dataDir: root, keyring: keyring() }),
    adapter: staleAdapter, dataDir: root,
  });
  const current = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath, dataDir: root, keyring: keyring() }),
    adapter: currentAdapter, dataDir: root,
  });
  const created = await stale.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://example.test/' });
  const grant = await stale.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
    contextId: created.ref.contextId, origin: 'https://example.test',
    consentProof: { ...consentProof(created.ref.contextId, 'https://example.test').consentProof,
      requestDigest: created.requiredGrant.requestDigest } });
  await stale.navigate({ ctmSessionId: 'owner', ...CORRELATION, ...grant.ref, url: 'https://example.test/' });

  const old = await current.registry.getOwned(created.ref.contextId, 'owner');
  const rotated = await current.registry.compareAndPut({ ...old,
    processGeneration: current.processGeneration,
    pageId: 'page-current', leaseGeneration: 'lease-current', navigationEpoch: old.navigationEpoch + 1,
    documentGeneration: '', status: 'agent_operating' }, old.recordRevision);
  const currentRef = {
    contextId: rotated.contextId, pageId: rotated.pageId, navigationEpoch: rotated.navigationEpoch,
    leaseGeneration: rotated.leaseGeneration, controlOwner: rotated.controlOwner,
  };
  await current.observe({ ctmSessionId: 'owner', ...CORRELATION, ...currentRef });
  const before = await current.registry.getOwned(created.ref.contextId, 'owner');
  const staleEffectsBefore = staleAdapter.calls.length;

  await assert.rejects(
    () => stale.observe({ ctmSessionId: 'owner', ...CORRELATION, ...currentRef }),
    { code: 'BROWSER_PROCESS_OWNER_STALE' },
  );
  await assert.rejects(
    () => stale.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
      contextId: created.ref.contextId, origin: 'https://another.test' }),
    { code: 'BROWSER_PROCESS_OWNER_STALE' },
  );
  assert.equal(staleAdapter.calls.length, staleEffectsBefore, 'stale broker performs no browser effect');
  const after = await current.registry.getOwned(created.ref.contextId, 'owner');
  assert.equal(after.recordRevision, before.recordRevision, 'stale broker performs no CAS mutation');
  assert.deepEqual({ pageId: after.pageId, navigationEpoch: after.navigationEpoch, leaseGeneration: after.leaseGeneration },
    { pageId: before.pageId, navigationEpoch: before.navigationEpoch, leaseGeneration: before.leaseGeneration });
});

test('observe rotates epoch on autonomous navigation and suspends a blocked cross-origin navigation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-observe-fence-'));
  const adapter = fakeAdapter();
  let observation = { url: 'https://example.test/', documentGeneration: 'frame:loader-1', title: 'initial', facts: [] };
  adapter.observe = async () => observation;
  const registry = new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() });
  const broker = new BrowserSessionBroker({ registry, adapter, dataDir: root });
  const created = await broker.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://example.test/' });
  const grant = await broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION, contextId: created.ref.contextId,
    origin: 'https://example.test', consentProof: { ...consentProof(created.ref.contextId, 'https://example.test').consentProof,
      requestDigest: created.requiredGrant.requestDigest } });
  const initialized = await broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...grant.ref });
  observation = { url: 'https://example.test/history-state', documentGeneration: 'frame:loader-1', title: 'history', facts: [] };
  const sameDocument = await broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...initialized.ref });
  assert.equal(sameDocument.ref.navigationEpoch, initialized.ref.navigationEpoch,
    'same-document history URL change does not rotate the document epoch');
  observation = { url: 'https://example.test/history-state', documentGeneration: 'frame:loader-2', title: 'reloaded', facts: [] };
  let currentRef;
  await assert.rejects(() => broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...sameDocument.ref }), (error) => {
    currentRef = error.details.ref;
    return error.code === 'BROWSER_NAVIGATION_STALE' && currentRef.navigationEpoch === sameDocument.ref.navigationEpoch + 1;
  });
  observation = { url: 'https://example.test/history-state', documentGeneration: 'frame:loader-2',
    blockedOrigin: 'https://login.example.test', title: '', facts: [] };
  await assert.rejects(() => broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...currentRef }), (error) =>
    error.code === 'BROWSER_ORIGIN_GRANT_REQUIRED'
      && error.details.origin === 'https://login.example.test'
      && error.details.ref.navigationEpoch === currentRef.navigationEpoch + 1);
});

test('observe discards a snapshot when the trusted document changes during DOM capture', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-observe-toctou-'));
  const adapter = fakeAdapter();
  adapter.observe = async () => {
    const error = Object.assign(new Error('document changed'), {
      code: 'BROWSER_DOCUMENT_CHANGED', documentGeneration: 'frame:loader-after',
      currentUrl: 'https://example.test/reloaded',
    });
    throw error;
  };
  const broker = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() }),
    adapter, dataDir: root,
  });
  const created = await broker.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://example.test/' });
  const grant = await broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
    contextId: created.ref.contextId, origin: 'https://example.test',
    consentProof: { ...consentProof(created.ref.contextId, 'https://example.test').consentProof,
      requestDigest: created.requiredGrant.requestDigest } });
  let freshRef;
  await assert.rejects(
    () => broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...grant.ref }),
    (error) => { freshRef = error.details?.ref; return error.code === 'BROWSER_NAVIGATION_STALE'
      && freshRef?.navigationEpoch === grant.ref.navigationEpoch + 1; },
  );
  const stored = await broker.registry.getOwned(created.ref.contextId, 'owner');
  assert.equal(stored.documentGeneration, 'frame:loader-after');
  assert.equal(stored.lastUrl, 'https://example.test/reloaded');
});

test('broker rejects oversized or malformed observations and bounds an unresponsive adapter', async (t) => {
  // _callAdapter's bound is a global setTimeout (lib/browser-session-broker.js), driven here by a mock
  // clock at the production operationTimeoutMs default.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-observe-bounds-'));
  const adapter = fakeAdapter();
  const broker = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() }),
    adapter, dataDir: root,
  });
  const created = await broker.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://example.test/' });
  const grant = await broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
    contextId: created.ref.contextId, origin: 'https://example.test',
    consentProof: { ...consentProof(created.ref.contextId, 'https://example.test').consentProof,
      requestDigest: created.requiredGrant.requestDigest } });
  adapter.observe = async () => ({ url: 'https://example.test/', documentGeneration: 'frame:loader',
    title: 'bad', facts: Array.from({ length: 101 }, () => ({ kind: 'text', text: 'x' })) });
  await assert.rejects(() => broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...grant.ref }),
    { code: 'BROWSER_OBSERVATION_INVALID' });
  let markObserveStarted;
  const observeStarted = new Promise((resolve) => { markObserveStarted = resolve; });
  adapter.observe = async () => { markObserveStarted(); return new Promise(() => {}); };
  const unresponsive = broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...grant.ref });
  await observeStarted; // the operation timer is armed before the adapter is called
  t.mock.timers.tick(broker.operationTimeoutMs);
  await assert.rejects(unresponsive, { code: 'BROWSER_OPERATION_TIMEOUT' });
});

test('consent consumption is cycle-bound, bounded, restart-safe, and never reaccepts proof 1 after 33 cycles', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-consent-cycle-'));
  const filePath = path.join(root, 'registry.json');
  const adapter = fakeAdapter();
  let redirectOrigin = '';
  adapter.navigate = async (_handle, input) => {
    if (redirectOrigin) {
      const error = Object.assign(new Error('redirect'), {
        code: 'BROWSER_CROSS_ORIGIN_REDIRECT', requestedOrigin: redirectOrigin,
      });
      redirectOrigin = '';
      throw error;
    }
    return { url: input.url, title: 'ok', documentGeneration: `frame:${input.navigationEpoch}` };
  };
  const makeBroker = () => new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath, dataDir: root, keyring: keyring() }),
    adapter, dataDir: root,
  });
  let broker = makeBroker();
  const created = await broker.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://a.example.test/' });
  const firstProof = { ...consentProof(created.ref.contextId, 'https://a.example.test', 'interaction-0').consentProof,
    requestDigest: created.requiredGrant.requestDigest };
  let previousProof = firstProof;
  let current = await broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
    contextId: created.ref.contextId, origin: 'https://a.example.test', consentProof: firstProof });

  for (let cycle = 1; cycle <= 34; cycle += 1) {
    const nextOrigin = cycle % 2 ? 'https://b.example.test' : 'https://a.example.test';
    redirectOrigin = nextOrigin;
    let requiredGrant;
    await assert.rejects(
      () => broker.navigate({ ctmSessionId: 'owner', ...CORRELATION, ...current.ref,
        url: `${cycle % 2 ? 'https://a.example.test' : 'https://b.example.test'}/cycle-${cycle}` }),
      (error) => {
        requiredGrant = error.details?.requiredGrant;
        return error.code === 'BROWSER_ORIGIN_GRANT_REQUIRED' && Boolean(requiredGrant?.requestDigest);
      },
    );
    await assert.rejects(() => broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
      contextId: created.ref.contextId, origin: previousProof.origin, consentProof: previousProof }),
    { code: 'BROWSER_ORIGIN_CONSENT_INVALID' });
    const proof = { ...consentProof(created.ref.contextId, nextOrigin, `interaction-${cycle}`).consentProof,
      requestDigest: requiredGrant.requestDigest };
    current = await broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
      contextId: created.ref.contextId, origin: nextOrigin, consentProof: proof });
    const replay = await broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
      contextId: created.ref.contextId, origin: nextOrigin, consentProof: proof });
    assert.deepEqual(replay.ref, current.ref);
    previousProof = proof;
    current = await broker.navigate({ ctmSessionId: 'owner', ...CORRELATION, ...current.ref,
      url: `${nextOrigin}/settled-${cycle}` });
  }

  redirectOrigin = 'https://b.example.test';
  let latestRequiredGrant;
  await assert.rejects(
    () => broker.navigate({ ctmSessionId: 'owner', ...CORRELATION, ...current.ref, url: 'https://a.example.test/final' }),
    (error) => {
      latestRequiredGrant = error.details?.requiredGrant;
      return error.code === 'BROWSER_ORIGIN_GRANT_REQUIRED' && Boolean(latestRequiredGrant?.requestDigest);
    },
  );
  await broker.close();
  broker = makeBroker();
  await assert.rejects(() => broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
    contextId: created.ref.contextId, origin: 'https://b.example.test', consentProof: firstProof }),
  { code: 'BROWSER_ORIGIN_CONSENT_INVALID' });
  const stored = await broker.registry.getOwned(created.ref.contextId, 'owner');
  assert.equal(stored.pendingConsent.requestDigest, latestRequiredGrant.requestDigest);
  assert.equal(Object.hasOwn(stored, 'consumedConsentProofs'), false, 'registry never grows a rolling proof list');
});

test('broker reconstructs a strict observation projection and rejects unknown or sensitive fields', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-observe-projection-'));
  const adapter = fakeAdapter();
  const broker = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() }),
    adapter, dataDir: root,
  });
  const created = await broker.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://example.test/' });
  const grant = await broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
    contextId: created.ref.contextId, origin: 'https://example.test',
    consentProof: { ...consentProof(created.ref.contextId, 'https://example.test').consentProof,
      requestDigest: created.requiredGrant.requestDigest } });
  const base = { url: 'https://example.test/', documentGeneration: 'frame:loader', title: 'safe',
    facts: [{ kind: 'text', text: 'hello' }] };
  for (const observed of [
    { ...base, debug: { rawHtml: '<input value="secret">' } },
    { ...base, facts: [{ kind: 'text', text: 'hello', value: 'secret' }] },
    { ...base, screenshot: { mimeType: 'image/png', bytes: 1, sha256: 'a'.repeat(64),
      capturedAt: new Date().toISOString(), raw: 'secret' } },
  ]) {
    adapter.observe = async () => observed;
    await assert.rejects(() => broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...grant.ref }),
      { code: 'BROWSER_OBSERVATION_INVALID' });
  }
  adapter.observe = async () => ({ ...base, facts: [{ kind: 'link', text: 'docs', href: 'https://example.test/docs' }],
    screenshot: { captured: false, reason: 'entered_values_present' } });
  const safe = await broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...grant.ref });
  assert.match(safe.observation.snapshotRevision, /^snapshot_/);
  assert.deepEqual({ ...safe.observation, snapshotRevision: undefined }, { trust: 'untrusted_external', authority: 'data_only', title: 'safe',
    snapshotRevision: undefined,
    facts: [{ kind: 'link', text: 'docs', href: 'https://example.test/docs' }],
    screenshot: { captured: false, reason: 'entered_values_present' } });
  adapter.observe = async () => ({ ...base, facts: [],
    screenshot: { captured: false, reason: 'same_document_privacy_unprovable' } });
  const privacySuppressed = await broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...safe.ref });
  assert.deepEqual(privacySuppressed.observation.screenshot,
    { captured: false, reason: 'same_document_privacy_unprovable' });
});

test('observe timeout closes and rotates the handle before rejecting and ignores a late result', async (t) => {
  // _callAdapter's bound is a global setTimeout (lib/browser-session-broker.js), driven here by a mock
  // clock at the production operationTimeoutMs default.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-observe-timeout-close-'));
  const adapter = fakeAdapter();
  let closeCount = 0;
  let releaseLate;
  let markObserveStarted;
  const observeStarted = new Promise((resolve) => { markObserveStarted = resolve; });
  adapter.close = async () => { closeCount += 1; };
  adapter.observe = async () => new Promise((resolve) => { releaseLate = resolve; markObserveStarted(); });
  const broker = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() }),
    adapter, dataDir: root,
  });
  const created = await broker.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://example.test/' });
  const grant = await broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
    contextId: created.ref.contextId, origin: 'https://example.test',
    consentProof: { ...consentProof(created.ref.contextId, 'https://example.test').consentProof,
      requestDigest: created.requiredGrant.requestDigest } });
  let timeoutRef;
  const timedOut = broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...grant.ref });
  await observeStarted; // the operation timer is armed before the adapter is called
  t.mock.timers.tick(broker.operationTimeoutMs);
  await assert.rejects(timedOut, (error) => {
    timeoutRef = error.details?.ref;
    return error.code === 'BROWSER_OPERATION_TIMEOUT' && timeoutRef?.pageId !== grant.ref.pageId;
  });
  assert.equal(closeCount, 1);
  releaseLate({ url: 'https://example.test/late-secret', documentGeneration: 'late', title: 'late', facts: [] });
  await new Promise((resolve) => setImmediate(resolve));
  const stored = await broker.registry.getOwned(created.ref.contextId, 'owner');
  assert.notEqual(stored.lastUrl, 'https://example.test/late-secret');
  await assert.rejects(() => broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...grant.ref }),
    { code: 'BROWSER_CONTROL_LEASE_STALE' });
});

test('lifecycle sweeper dormants idle handles, preserves active consent, and safely expires terminal profiles', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-lifecycle-'));
  const filePath = path.join(root, 'registry.json');
  let now = 1_000;
  let timerCallback;
  let unrefCalled = false;
  const adapter = fakeAdapter();
  let closeCount = 0;
  adapter.close = async () => { closeCount += 1; };
  const broker = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath, dataDir: root, keyring: keyring() }),
    adapter, dataDir: root, now: () => now, maxContextsPerSession: 1, maxContextsGlobal: 2,
    idleHandleTtlMs: 100, terminalRecordTtlMs: 200, sweepIntervalMs: 50, /* fake-clock: TTLs are the subject, aged by the injected now and swept via setIntervalImpl */
    setIntervalImpl: (callback) => { timerCallback = callback; return { unref() { unrefCalled = true; } }; },
    clearIntervalImpl: () => {},
  });
  assert.equal(unrefCalled, true, 'production lifecycle timer is unrefed');
  const created = await broker.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://example.test/' });
  const grant = await broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
    contextId: created.ref.contextId, origin: 'https://example.test',
    consentProof: { ...consentProof(created.ref.contextId, 'https://example.test').consentProof,
      requestDigest: created.requiredGrant.requestDigest } });
  await broker.navigate({ ctmSessionId: 'owner', ...CORRELATION, ...grant.ref, url: 'https://example.test/open' });
  now += 150;
  await timerCallback();
  const dormant = await broker.registry.getOwned(created.ref.contextId, 'owner');
  assert.equal(closeCount, 1);
  assert.equal(dormant.status, 'dormant');
  assert.equal(broker.handles.has(created.ref.contextId), false);
  const pending = await broker.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://pending.example.test/' });
  now += 1_000;
  await broker.sweep();
  assert.equal((await broker.registry.getOwned(pending.ref.contextId, 'owner')).status, 'pending_origin_consent');

  const terminalRoot = fs.mkdtempSync(path.join(root, 'terminal-profile-'));
  const terminal = await broker.createContext({ ctmSessionId: 'terminal-owner', ...CORRELATION, url: 'https://terminal.example.test/' });
  const terminalGrant = await broker.grantOrigin({ ctmSessionId: 'terminal-owner', ...CORRELATION,
    contextId: terminal.ref.contextId, origin: 'https://terminal.example.test',
    consentProof: { ...consentProof(terminal.ref.contextId, 'https://terminal.example.test').consentProof,
      ctmSessionId: 'terminal-owner', requestDigest: terminal.requiredGrant.requestDigest } });
  const terminalRecord = await broker.registry.getOwned(terminal.ref.contextId, 'terminal-owner');
  fs.mkdirSync(terminalRecord.profileDir, { recursive: true });
  fs.writeFileSync(path.join(terminalRecord.profileDir, 'cookie'), 'x');
  await broker.cleanupOwned('terminal-owner', { reason: 'cancelled' });
  assert.equal((await broker.registry.getOwned(terminal.ref.contextId, 'terminal-owner')).status, 'cancelled');
  assert.equal(fs.existsSync(terminalRecord.profileDir), true);
  now += 250;
  await broker.sweep();
  assert.equal(await broker.registry.getOwned(terminal.ref.contextId, 'terminal-owner'), null);
  assert.equal(fs.existsSync(terminalRecord.profileDir), false);
  await broker.close();
});

test('lifecycle sweep skips an unresolved context operation and reclaims it only on a later sweep', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-sweep-race-'));
  let now = 1_000;
  let closeCount = 0;
  let releaseObserve;
  let markObserveStarted;
  const observeStarted = new Promise((resolve) => { markObserveStarted = resolve; });
  const adapter = fakeAdapter();
  adapter.observe = async () => {
    markObserveStarted();
    return new Promise((resolve) => { releaseObserve = resolve; });
  };
  adapter.close = async () => { closeCount += 1; };
  const broker = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() }),
    adapter, dataDir: root, now: () => now, idleHandleTtlMs: 100, terminalRecordTtlMs: 200, /* fake-clock: TTLs are the subject, aged by the injected now; sweeps are explicit */
    setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {},
  });
  const created = await broker.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://example.test/' });
  const granted = await broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
    contextId: created.ref.contextId, origin: 'https://example.test',
    consentProof: { ...consentProof(created.ref.contextId, 'https://example.test').consentProof,
      requestDigest: created.requiredGrant.requestDigest } });
  const observation = broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...granted.ref });
  await observeStarted;

  now += 150;
  await broker.sweep();
  const during = await broker.registry.getOwned(created.ref.contextId, 'owner');
  releaseObserve({ url: 'https://example.test/', documentGeneration: 'frame:loader', title: 'done', facts: [] });
  const observationError = await observation.then(() => null, (error) => error);
  assert.equal(closeCount, 0, 'an active adapter handle is not closed by the sweeper');
  assert.equal(during.status, 'agent_operating');
  assert.deepEqual({ pageId: during.pageId, navigationEpoch: during.navigationEpoch,
    leaseGeneration: during.leaseGeneration }, {
    pageId: granted.ref.pageId, navigationEpoch: granted.ref.navigationEpoch,
    leaseGeneration: granted.ref.leaseGeneration,
  }, 'an active operation keeps its reference fences');
  assert.equal(observationError, null, 'the operation completes against the same reference');
  now += 150;
  await broker.sweep();
  const dormant = await broker.registry.getOwned(created.ref.contextId, 'owner');
  assert.equal(closeCount, 1);
  assert.equal(dormant.status, 'dormant');
  assert.notEqual(dormant.pageId, granted.ref.pageId);
  await broker.close();
});

test('context caps are durable across brokers and idle GC preserves pending durable consent', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-limits-'));
  const filePath = path.join(root, 'registry.json');
  let now = 1_000;
  const makeBroker = () => new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath, dataDir: root, keyring: keyring() }),
    adapter: fakeAdapter(), dataDir: root, now: () => now,
    maxContextsPerSession: 1, maxContextsGlobal: 2, idleTtlMs: 100, /* fake-clock: idle GC is the subject, aged by the injected now */
  });
  const firstBroker = makeBroker();
  const pending = await firstBroker.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://example.test/' });
  now += 1_000;
  await assert.rejects(() => makeBroker().createContext({ ctmSessionId: 'owner', ...CORRELATION,
    url: 'https://example.test/second' }), { code: 'BROWSER_SESSION_CONTEXT_LIMIT' });
  assert.ok(await firstBroker.registry.getOwned(pending.ref.contextId, 'owner'), 'pending durable consent is not idle-GCed');
  await firstBroker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION, contextId: pending.ref.contextId,
    origin: 'https://example.test', consentProof: { ...consentProof(pending.ref.contextId, 'https://example.test').consentProof,
      requestDigest: pending.requiredGrant.requestDigest } });
  now += 1_000;
  const replacement = await firstBroker.createContext({ ctmSessionId: 'owner', ...CORRELATION,
    url: 'https://example.test/replacement' });
  assert.ok(replacement.ref.contextId);
  assert.equal((await firstBroker.registry.getOwned(pending.ref.contextId, 'owner')).status, 'dormant',
    'idle non-pending context becomes a bounded recoverable dormant record');

  const left = makeBroker();
  const right = makeBroker();
  const raced = await Promise.allSettled([
    left.createContext({ ctmSessionId: 'session-b', ...CORRELATION, url: 'https://example.test/b' }),
    right.createContext({ ctmSessionId: 'session-c', ...CORRELATION, url: 'https://example.test/c' }),
  ]);
  assert.equal(raced.filter((row) => row.status === 'fulfilled').length, 1);
  assert.equal(raced.filter((row) => row.status === 'rejected' && row.reason.code === 'BROWSER_GLOBAL_CONTEXT_LIMIT').length, 1);
});

test('corrupt registry fails closed without attempting browser recovery', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-corrupt-'));
  const filePath = path.join(root, 'registry.json');
  fs.writeFileSync(filePath, '{broken', { mode: 0o600 });
  const registry = new BrowserSessionRegistry({ filePath, dataDir: root, keyring: keyring() });
  await assert.rejects(() => registry.ready(), { code: 'BROWSER_REGISTRY_CORRUPT' });
  await assert.rejects(() => registry.put({ contextId: 'ctx', ctmSessionId: 'owner', lastUrl: 'https://example.test/',
    profileDir: path.join(root, 'profile'), pageId: 'page', navigationEpoch: 0, leaseGeneration: 'lease' }),
  { code: 'BROWSER_REGISTRY_CORRUPT' });
  assert.equal(fs.readFileSync(filePath, 'utf8'), '{broken', 'fatal registry is never overwritten');
});

test('two registry instances serialize durable read-modify-write without losing records', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-concurrent-registry-'));
  const filePath = path.join(root, 'registry.json');
  const left = new BrowserSessionRegistry({ filePath, dataDir: root, keyring: keyring() });
  const right = new BrowserSessionRegistry({ filePath, dataDir: root, keyring: keyring() });
  const record = (id) => ({ contextId: id, ctmSessionId: 'owner', lastUrl: `https://example.test/${id}`,
    profileDir: path.join(root, 'profiles', id), pageId: `page-${id}`, navigationEpoch: 0,
    leaseGeneration: `lease-${id}`, controlOwner: 'agent', grants: [], origin: 'https://example.test',
    processGeneration: 'process-1', status: 'agent_operating', lastCallIdentity: CORRELATION });
  await Promise.all([left.put(record('left')), right.put(record('right'))]);
  assert.equal((await left.getOwned('right', 'owner')).lastUrl, 'https://example.test/right');
  assert.equal((await right.getOwned('left', 'owner')).lastUrl, 'https://example.test/left');
  assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).records.length, 2);
});

test('two OS processes serialize registry mutation without clobbering either record', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-process-registry-'));
  const filePath = path.join(root, 'registry.json');
  const script = `
    const { BrowserSessionRegistry } = require(process.argv[1]);
    const { createRuntimeGoalInputKeyring } = require(process.argv[2]);
    const path = require('node:path');
    const [root, filePath, id] = process.argv.slice(3);
    const keyring = createRuntimeGoalInputKeyring({ activeKid: 'v1', keys: { v1: Buffer.alloc(32, 7) } });
    const registry = new BrowserSessionRegistry({ filePath, dataDir: root, keyring });
    registry.put({ contextId: id, ctmSessionId: 'owner', lastUrl: 'https://example.test/' + id,
      profileDir: path.join(root, 'profiles', id), pageId: 'page-' + id, navigationEpoch: 0,
      leaseGeneration: 'lease-' + id, controlOwner: 'agent', grants: [], origin: 'https://example.test',
      processGeneration: 'process-1', status: 'agent_operating',
      lastCallIdentity: { providerTurnId: 'turn-1', toolCallId: 'tool-1' } }).then(() => process.exit(0),
      (error) => { process.stderr.write(error.code || error.message); process.exit(1); });
  `;
  const run = (id) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script, require.resolve('../lib/browser-session-registry'),
      require.resolve('../lib/runtime-goal-input-keyring'), root, filePath, id], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(stderr || `child exited ${code}`)));
  });
  await Promise.all([run('process-left'), run('process-right')]);
  const registry = new BrowserSessionRegistry({ filePath, dataDir: root, keyring: keyring() });
  assert.ok(await registry.getOwned('process-left', 'owner'));
  assert.ok(await registry.getOwned('process-right', 'owner'));
});

test('registry recovers only an aged dead-owner lock and never breaks an alive owner lock', async () => {
  const record = (root, id) => ({ contextId: id, ctmSessionId: 'owner', lastUrl: 'https://example.test/',
    profileDir: path.join(root, 'profiles', id), pageId: `page-${id}`, navigationEpoch: 0,
    leaseGeneration: `lease-${id}`, controlOwner: 'agent', grants: [], origin: 'https://example.test',
    processGeneration: 'process-1', status: 'agent_operating', lastCallIdentity: CORRELATION });
  const deadRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-stale-dead-lock-'));
  const deadPath = path.join(deadRoot, 'registry.json');
  fs.writeFileSync(`${deadPath}.lock`, JSON.stringify({ pid: 2_147_483_647, token: 'dead' }), { mode: 0o600 });
  fs.utimesSync(`${deadPath}.lock`, new Date(0), new Date(0));
  const deadRegistry = new BrowserSessionRegistry({ filePath: deadPath, dataDir: deadRoot, keyring: keyring(), staleLockMs: 100 });
  await deadRegistry.put(record(deadRoot, 'after-dead-lock'));
  assert.ok(await deadRegistry.getOwned('after-dead-lock', 'owner'));

  const liveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-stale-live-lock-'));
  const livePath = path.join(liveRoot, 'registry.json');
  fs.writeFileSync(`${livePath}.lock`, JSON.stringify({ pid: process.pid, token: 'live' }), { mode: 0o600 });
  fs.utimesSync(`${livePath}.lock`, new Date(0), new Date(0));
  const liveRegistry = new BrowserSessionRegistry({ filePath: livePath, dataDir: liveRoot, keyring: keyring(),
    staleLockMs: 100,
    /* timing-keep: one-sided; the lock is owned by this live process and nothing releases it, so only the acquisition deadline can end the wait */
    lockTimeoutMs: 120 });
  await assert.rejects(() => liveRegistry.put(record(liveRoot, 'must-not-write')), { code: 'BROWSER_REGISTRY_LOCKED' });
  assert.equal(JSON.parse(fs.readFileSync(`${livePath}.lock`, 'utf8')).token, 'live');
});

test('a handle that stops being live is closed, not just forgotten, before the broker reopens', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-broker-'));
  const adapter = fakeAdapter();
  const opened = [];
  const closed = [];
  adapter.open = async (input) => { adapter.calls.push(['open', input]); const handle = { pageHandle: {}, dead: false }; opened.push(handle); return handle; };
  adapter.isLive = (handle) => !handle.dead;
  adapter.close = async (handle) => { closed.push(handle); };
  const registry = new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring: keyring() });
  const broker = new BrowserSessionBroker({ registry, adapter, dataDir: root, idFactory: (() => { let n = 0; return (p) => `${p}_${++n}`; })() });
  const created = await broker.createContext({ ctmSessionId: 'session-a', ...CORRELATION, url: 'https://example.test/start' });
  const granted = await broker.grantOrigin({ ctmSessionId: 'session-a', ...CORRELATION, contextId: created.ref.contextId,
    origin: 'https://example.test', capability: 'origin_read',
    consentProof: { ...consentProof(created.ref.contextId, 'https://example.test').consentProof,
      ctmSessionId: 'session-a', requestDigest: created.requiredGrant.requestDigest } });
  const navigated = await broker.navigate({ ctmSessionId: 'session-a', ...CORRELATION, ...granted.ref, url: 'https://example.test/next' });
  assert.equal(opened.length, 1);
  opened[0].dead = true;
  await broker.observe({ ctmSessionId: 'session-a', ...CORRELATION, ...navigated.ref }).catch(() => {});
  assert.equal(opened.length, 2, 'the broker reopened after losing the handle');
  assert.deepEqual(closed, [opened[0]], 'the dead handle went through adapter.close');
});
