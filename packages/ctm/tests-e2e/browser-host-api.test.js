'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { createBrowserHostApi } = require('../lib/browser-host-api');
const { CtmBrowserClient, CtmBrowserError } = require('@memda/agent/coding/browser/ctm-browser-client');
const { testFetch } = require('../../../tools/test-http');
const REQUEST_DIGEST = 'a'.repeat(64);

async function serve(api) {
  const server = http.createServer(async (req, res) => api.handle(req, res, new URL(req.url, 'http://localhost')));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

test('authenticated client binds every host browser operation to owning CTM session', async (t) => {
  const calls = [];
  const broker = {
    async createContext(input) { calls.push(['create', input]); return { ref: { contextId: 'ctx' },
      requiredGrant: { origin: 'https://example.test', capability: 'origin_read', requestDigest: REQUEST_DIGEST } }; },
    async navigate(input) {
      calls.push(['navigate', input]);
      if (input.ctmSessionId !== 'owner') throw Object.assign(new Error('browser context not found'), { code: 'BROWSER_CONTEXT_NOT_FOUND', status: 404 });
      return { ref: { contextId: 'ctx', pageId: 'page', navigationEpoch: 1, leaseGeneration: 'lease' } };
    },
    async grantOrigin(input) {
      calls.push(['grant', input]);
      if (input.ctmSessionId !== 'owner') throw Object.assign(new Error('browser context not found'), { code: 'BROWSER_CONTEXT_NOT_FOUND' });
      return { ref: { contextId: 'ctx', pageId: 'page', navigationEpoch: 0, leaseGeneration: 'lease' } };
    },
    async observe(input) { calls.push(['observe', input]); return { observation: { trust: 'untrusted_external', facts: [] } }; },
  };
  const interactionStore = {
    async getExternalInteraction(interactionId, { ctmSessionId }) {
      return { interactionId, goalId: 'goal-1', ctmSessionId: 'owner', contractVersion: 2,
        providerTurnId: 'turn-1', toolCallId: 'tool-1', kind: 'pending_origin_consent', status: 'resolved',
        origin: 'https://example.test', browser: { contextId: 'ctx', requiredCapability: 'origin_read',
          pendingRequestDigest: REQUEST_DIGEST },
        resolution: { action: 'approve', continuation: { operationName: 'browser.navigate',
          args: { contextId: 'ctx', origin: 'https://example.test' },
          callIdentity: { providerTurnId: 'turn-1', toolCallId: 'tool-1' } } } };
    },
    async getSnapshot() { return { goal: { contractVersion: 2, status: 'active' } }; },
  };
  const { server, baseUrl } = await serve(createBrowserHostApi({ broker, interactionStore, token: 'secret' }));
  t.after(() => server.close());
  const owner = new CtmBrowserClient({ baseUrl, token: 'secret', sessionId: 'owner', providerTurnId: 'turn-1', toolCallId: 'tool-1' });
  const created = await owner.createContext({ url: 'https://example.test/' });
  assert.equal(created.ref.contextId, 'ctx');
  await owner.navigate('ctx', { pageId: 'page', navigationEpoch: 0, leaseGeneration: 'lease', url: 'https://example.test/' });
  assert.equal(calls[1][1].ctmSessionId, 'owner');
  await owner.grantOrigin('ctx', { interactionId: 'interaction-approved', origin: 'https://example.test', capability: 'origin_read' });
  assert.equal(calls[2][1].providerTurnId, 'turn-1');
  assert.deepEqual(calls[2][1].consentProof, { interactionId: 'interaction-approved', contractVersion: 2,
    action: 'approve', contextId: 'ctx', origin: 'https://example.test', capability: 'origin_read',
    requestDigest: REQUEST_DIGEST,
    ctmSessionId: 'owner', providerTurnId: 'turn-1', toolCallId: 'tool-1' });

  const foreign = new CtmBrowserClient({ baseUrl, token: 'secret', sessionId: 'foreign', providerTurnId: 'turn-1', toolCallId: 'tool-1' });
  await assert.rejects(
    () => foreign.navigate('ctx', { url: 'https://example.test/' }),
    (error) => error instanceof CtmBrowserError && error.status === 404 && error.code === 'BROWSER_CONTEXT_NOT_FOUND'
      && !JSON.stringify(error.details).includes('owner'),
  );
  await assert.rejects(() => foreign.grantOrigin('ctx', { interactionId: 'interaction-approved', origin: 'https://example.test' }),
    { status: 409, code: 'BROWSER_ORIGIN_CONSENT_INVALID' });
  const wrongToken = new CtmBrowserClient({ baseUrl, token: 'wrong', sessionId: 'owner', providerTurnId: 'turn-1', toolCallId: 'tool-1' });
  await assert.rejects(() => wrongToken.createContext({ url: 'https://example.test/' }), { status: 401, code: 'BROWSER_UNAUTHORIZED' });

  await assert.rejects(() => owner.createContext({ url: 'https://example.test/', toolCallId: 'model-spoof' }),
    { status: 409, code: 'BROWSER_CORRELATION_MISMATCH' });
});

test('grant route requires authoritative resolved consent and returns only safe grant fields', async (t) => {
  const interaction = { interactionId: 'approved', goalId: 'goal-1', ctmSessionId: 'owner', contractVersion: 4,
    providerTurnId: 'turn-1', toolCallId: 'tool-1', kind: 'pending_origin_consent', status: 'resolved',
    origin: 'https://example.test', browser: { contextId: 'ctx', requiredCapability: 'origin_read',
      pendingRequestDigest: REQUEST_DIGEST },
    resolution: { action: 'approve', continuation: { operationName: 'browser.navigate',
      args: { contextId: 'ctx', origin: 'https://example.test' },
      callIdentity: { providerTurnId: 'turn-1', toolCallId: 'tool-1' } } } };
  const interactionStore = {
    async getExternalInteraction(id, { ctmSessionId }) {
      if (id !== interaction.interactionId || ctmSessionId !== interaction.ctmSessionId) throw new Error('not found');
      return interaction;
    },
    async getSnapshot() { return { goal: { contractVersion: 4, status: 'active' } }; },
  };
  const broker = { async grantOrigin() { return { ref: { contextId: 'ctx', pageId: 'page', navigationEpoch: 1,
    leaseGeneration: 'lease', controlOwner: 'agent' }, origin: 'https://example.test', grants: [],
    record: { lastUrl: 'https://example.test/?token=secret', profileDir: '/Users/example', ctmSessionId: 'owner',
      ownerPid: 123, processGeneration: 'private', lastCallIdentity: {}, operationReceipts: { secret: true } } }; } };
  const { server, baseUrl } = await serve(createBrowserHostApi({ broker, interactionStore, token: 'secret' }));
  t.after(() => server.close());
  const client = new CtmBrowserClient({ baseUrl, token: 'secret', sessionId: 'owner', providerTurnId: 'turn-1', toolCallId: 'tool-1' });
  const granted = await client.grantOrigin('ctx', { interactionId: 'approved', origin: 'https://example.test', capability: 'origin_read' });
  assert.deepEqual(granted, { ref: { contextId: 'ctx', pageId: 'page', navigationEpoch: 1,
    leaseGeneration: 'lease', controlOwner: 'agent' }, origin: 'https://example.test',
    grant: { origin: 'https://example.test', capability: 'origin_read' } });
  assert.doesNotMatch(JSON.stringify(granted), /token|profile|session|ownerPid|processGeneration|receipt/i);

  interaction.status = 'pending_origin_consent';
  await assert.rejects(() => client.grantOrigin('ctx', { interactionId: 'approved', origin: 'https://example.test' }),
    { status: 409, code: 'BROWSER_ORIGIN_CONSENT_INVALID' });
});

test('host API sanitizes unexpected errors and enforces body bound', async (t) => {
  const broker = { async createContext() { throw new Error('/Users/example/path cookie=secret'); } };
  const { server, baseUrl } = await serve(createBrowserHostApi({ broker, token: 'secret' }));
  t.after(() => server.close());
  const response = await testFetch(`${baseUrl}/api/internal/browser/contexts`, {
    method: 'POST',
    body: JSON.stringify({ url: 'https://example.test/' }),
    headers: { Authorization: 'Bearer secret', 'X-CTM-Session-Id': 'owner',
      'X-CTM-Provider-Turn-Id': 'turn-1', 'X-CTM-Tool-Call-Id': 'tool-1', 'Content-Type': 'application/json' },
  });
  const text = await response.text();
  assert.equal(response.status, 500);
  assert.doesNotMatch(text, /Users|cookie|secret/);
});

test('host API canonicalizes allowlisted errors and projects only safe reference fields', async (t) => {
  const broker = { async createContext() {
    throw Object.assign(new Error('/Users/example/path cookie=secret'), { code: 'BROWSER_NAVIGATION_STALE', status: 418,
      details: { ref: { contextId: 'ctx', pageId: 'page', navigationEpoch: 3, leaseGeneration: 'lease',
        secret: 'never', profileDir: '/Users/example/profile' }, path: '/Users/example' } });
  } };
  const { server, baseUrl } = await serve(createBrowserHostApi({ broker, token: 'secret' }));
  t.after(() => server.close());
  const response = await testFetch(`${baseUrl}/api/internal/browser/contexts`, { method: 'POST',
    headers: { Authorization: 'Bearer secret', 'X-CTM-Session-Id': 'owner',
      'X-CTM-Provider-Turn-Id': 'turn-1', 'X-CTM-Tool-Call-Id': 'tool-1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.test/' }),
  });
  const payload = await response.json();
  assert.equal(response.status, 409, 'status comes from the allowlist, not the thrown error');
  assert.equal(payload.error, 'browser navigation reference is stale');
  assert.deepEqual(payload.details.ref, { contextId: 'ctx', pageId: 'page', leaseGeneration: 'lease', navigationEpoch: 3 });
  assert.doesNotMatch(JSON.stringify(payload), /Users|cookie|secret|profileDir/);
});

test('host API rejects malformed approval snapshot revisions instead of projecting partial approval proof', async (t) => {
  const broker = { async createContext() {
    throw Object.assign(new Error('approval required'), { code: 'BROWSER_ACTION_APPROVAL_REQUIRED',
      details: { operationDigest: 'a'.repeat(64), targetFingerprint: 'b'.repeat(64),
        snapshotRevision: 'browser_!private', operation: 'click', origin: 'https://example.test' } });
  } };
  const { server, baseUrl } = await serve(createBrowserHostApi({ broker, token: 'secret' }));
  t.after(() => server.close());
  const response = await testFetch(`${baseUrl}/api/internal/browser/contexts`, { method: 'POST',
    headers: { Authorization: 'Bearer secret', 'X-CTM-Session-Id': 'owner',
      'X-CTM-Provider-Turn-Id': 'turn-1', 'X-CTM-Tool-Call-Id': 'tool-1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.test/' }),
  });
  const payload = await response.json();
  assert.equal(response.status, 409);
  assert.deepEqual(payload.details, undefined);
});

test('host API exposes bounded action and auth-control routes through the authenticated owner', async (t) => {
  const calls = [];
  const broker = {};
  for (const name of ['action', 'beginAuthHandoff', 'takeUserControl', 'completeAuthHandoff', 'attachExternal', 'revokeExternal']) {
    broker[name] = async (input) => { calls.push([name, input]); return { state: name, ref: { contextId: input.contextId } }; };
  }
  const { server, baseUrl } = await serve(createBrowserHostApi({ broker, token: 'secret' }));
  t.after(() => server.close());
  const client = new CtmBrowserClient({ baseUrl, token: 'secret', sessionId: 'owner', providerTurnId: 'turn-1', toolCallId: 'tool-1' });
  await client.action('ctx', { operation: 'click', target: { ref: 'dom:1', navigationEpoch: 1 } });
  await client.detectAuth('ctx', { evidence: { detector: 'http_challenge', status: 401 } });
  await client.takeControl('ctx', {});
  await client.handBack('ctx', {});
  await client.attachExternal({ userAction: 'attach_one_tab', origin: 'https://example.test', attachmentToken: 'opaque' });
  await client.revokeExternal('ctx', {});
  assert.deepEqual(calls.map(([name]) => name), ['action', 'beginAuthHandoff', 'takeUserControl', 'completeAuthHandoff',
    'attachExternal', 'revokeExternal']);
  assert.ok(calls.every(([, input]) => input.ctmSessionId === 'owner'));
  assert.match(calls[0][1].idempotencyKey, /^browser_action_[a-f0-9]{64}$/);
});
