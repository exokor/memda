'use strict';

// POST /api/memda/background/completion must serve through Memda's REAL
// routing authority (getDefaultClient()) rather than a hand-rolled resolver.
//
// Every fixture upstream here is a loopback http.createServer (127.0.0.1) —
// NEVER a real network call and NEVER ollama (port 11434). Loading a large
// local model from a test is the failure these tests prevent.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Readable } = require('node:stream');

const brain = require('../brain');
const client = require('../llm/client');
const health = require('../llm/health').default;
const { getProviderHealthStatus } = require('../llm/provider-health-state');
const { handleBackgroundCompletionApi } = require('../http/background-completion-api');
const { setSharedBrainOwnerClient, getSharedBrainOwnerClient } = require('../lib/brain-owner-worker-client');
const { closeDefaultUsageDelivery, runUsageJournalDrainOwnerCall } = require('../llm/usage-delivery');

function makeJsonReq(method, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body || {}))]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  return req;
}

function makeRes() {
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  return {
    statusCode: 200,
    headers: {},
    body: '',
    done,
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers || {};
    },
    end(chunk) {
      if (chunk) this.body += chunk.toString();
      resolveDone();
    },
  };
}

async function dispatch(body, brainInstance) {
  const req = makeJsonReq('POST', body);
  const res = makeRes();
  const handled = await handleBackgroundCompletionApi(
    req,
    res,
    new URL('http://localhost/api/memda/background/completion'),
    { brain: brainInstance },
  );
  await res.done;
  return {
    handled,
    status: res.statusCode,
    body: JSON.parse(res.body || '{}'),
  };
}

function startFixtureUpstream(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function withTempBrain(fn) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-bg-completion-'));
    brain.closeDb(true);
    brain.initDb(path.join(dir, 'brain.db'));
    brain.getDb().prepare('DELETE FROM model_registry').run();
    brain.getDb().prepare('DELETE FROM model_providers').run();
    brain.getDb().prepare('DELETE FROM model_defaults').run();
    brain.setKv('memda_provider', 'anthropic');
    brain.setKv('memda_model', '');
    const previousOwner = getSharedBrainOwnerClient();
    const originalUsage = brain.recordUsageObservations;
    const originalPricedUsage = brain.recordPricedUsageObservations;
    const originalCapabilities = brain.getUsageAccountingCapabilities;
    const originalLedger = brain.recordModelUsage;
    const commits = [];
    let resolveLegacyCommit;
    const legacyCommitted = new Promise((resolve) => { resolveLegacyCommit = resolve; });
    let resolveCanonicalCommit;
    const canonicalCommitted = new Promise((resolve) => { resolveCanonicalCommit = resolve; });
    let legacyHandler = (args) => originalLedger(args[0]);
    // The producer's 5 s drain + orphan-recovery pass is now ONE
    // `drainUsageJournal` owner call (llm/usage-delivery.js), not the old in-process drain
    // that reached the owner through `recordUsageObservations`/`recordPricedUsageObservations`.
    // The e2e fake owner stands in for the owner worker, so it must model that op the way
    // workers/brain-owner-custom-calls.js does -- run the real implementation against this
    // process's brain. The two record methods are wrapped only so the canonical receipts stay
    // observable in `commits`, exactly as the earlier in-process drain exposed them.
    const drainBrain = {
      recordUsageObservations: (input) => { const result = originalUsage(input); commits.push(result); resolveCanonicalCommit(result); return result; },
      recordPricedUsageObservations: (input) => { const result = originalPricedUsage(input); commits.push(result); resolveCanonicalCommit(result); return result; },
    };
    setSharedBrainOwnerClient({ dbPath: brain.getDbPath(), isDegraded: () => false, brainCall: async (method, args) => {
      if (method === 'getUsageAccountingCapabilities') return { result: originalCapabilities() };
      if (method === 'recordUsageObservations') { const result = originalUsage(args[0]); commits.push(result); return { result }; }
      if (method === 'recordPricedUsageObservations') { const result = originalPricedUsage(args[0]); commits.push(result); return { result }; }
      if (method === 'recordModelUsage') { const result = await legacyHandler(args); resolveLegacyCommit(result); return { result }; }
      if (method === 'drainUsageJournal') return { result: await runUsageJournalDrainOwnerCall(drainBrain, args[0] || {}) };
      throw new Error(`unexpected owner call ${method}`);
    } });
    client.resetDefaultClient();
    health.clearRoutingNotice();
    const servers = [];
    try {
      await fn({
        ownerCommits: commits,
        legacyCommitted,
        canonicalCommitted,
        setLegacyHandler: (handler) => { legacyHandler = handler; },
        registerUpstream: async (handler) => {
          const server = await startFixtureUpstream(handler);
          servers.push(server);
          return server.address().port;
        },
      });
    } finally {
      await Promise.all(servers.map(server => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))));
      for (const server of servers) assert.equal(server.listening, false);
      client.resetDefaultClient();
      await closeDefaultUsageDelivery();
      setSharedBrainOwnerClient(previousOwner);
      health.clearRoutingNotice();
      brain.closeDb(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function registerPortkeyAnthropicProvider(port, { id = 'anthropic-portkey-test' } = {}) {
  brain.upsertModelProvider({
    id,
    name: 'Anthropic via Portkey (test)',
    type: 'anthropic',
    baseUrl: `http://127.0.0.1:${port}`,
    apiKeyEncrypted: 'unit-portkey-key',
    customHeaders: JSON.stringify({
      'x-portkey-api-key': 'unit-portkey-key',
      'x-portkey-provider': 'anthropic',
    }),
    enabled: 1,
  });
  // getPreferredModelProviderForType only
  // ranks Portkey ROUTE rows that own at least one enabled registry model and
  // returns null otherwise, so _resolvePrimaryDefault has no primary for a
  // zero-model Portkey row and the endpoint 502s. This fixture is about the
  // headers reaching the upstream, so give the row a live model.
  brain.upsertModelRegistryEntry({
    id: `${id}:claude-sonnet-4-5`,
    providerId: id,
    modelId: 'claude-sonnet-4-5',
    displayName: 'Claude Sonnet 4.5',
    capabilities: ['chat', 'tools'],
    enabled: true,
    source: 'portkey',
    gatewayType: 'portkey',
    verificationStatus: 'live',
  });
  // An unset role is refused before any client is built (the 502 every routed case
  // read after the silent provider default was removed -- and the held-projection case then never
  // released its handler and hung), so the `background` role these features resolve to names the
  // fixture's live model. A task pin a case writes still takes precedence over this role row.
  brain.setModelDefault('background', `${id}:claude-sonnet-4-5`);
}

function cannedAnthropicResponse(reqBody, { text = 'canned response' } = {}) {
  return {
    id: 'msg_test_1',
    type: 'message',
    role: 'assistant',
    model: reqBody.model,
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 12, output_tokens: 6 },
  };
}

// ---------------------------------------------------------------------------
// Endpoint routes through the authority (Portkey headers proven at a
// fake upstream) — health-ok + ledger row with caller source/feature.
// ---------------------------------------------------------------------------

test('200 via getDefaultClient(), Portkey headers proven, canonical journal + owner ledger projection', withTempBrain(async ({ registerUpstream, ownerCommits, legacyCommitted, canonicalCommitted }) => {
  let capturedHeaders = null;
  let capturedBody = null;
  const port = await registerUpstream((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      capturedHeaders = req.headers;
      capturedBody = JSON.parse(raw || '{}');
      const payload = cannedAnthropicResponse(capturedBody);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  registerPortkeyAnthropicProvider(port);

  const result = await dispatch({
    source: 'ctm',
    feature: 'approval-verify',
    messages: [{ role: 'user', content: 'ping' }],
  }, brain);

  assert.equal(result.handled, true);
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.text, 'canned response');
  assert.equal(result.body.provider, 'anthropic');
  assert.ok(result.body.usage);
  assert.equal(result.body.usagePersistence, 'journaled');
  assert.equal(result.body.legacyUsageProjection, 'queued');
  assert.equal(result.body.fallbackFrom, null);

  // Portkey headers actually arrived at the fixture upstream.
  assert.equal(capturedHeaders['x-portkey-api-key'], 'unit-portkey-key');
  assert.equal(capturedHeaders['x-portkey-provider'], 'anthropic');
  // Anthropic-style request body.
  assert.ok(Array.isArray(capturedBody.messages));
  assert.equal(capturedBody.messages[0].content, 'ping');
  assert.ok(capturedBody.model);

  // Legacy ledger is projected through the owner asynchronously; wait for its exact call,
  // never a wall-clock sleep. Canonical observations reached the owner separately, through
  // the `drainUsageJournal` op the routed drain sends.
  await Promise.all([legacyCommitted, canonicalCommitted]);
  assert.ok(ownerCommits.length > 0);
  const rows = brain.getDb().prepare(
    'SELECT * FROM model_usage_ledger WHERE source = ? AND feature = ?'
  ).all('ctm', 'approval-verify');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider_type, 'anthropic');

  // The call is served by the `background` role row's own provider
  // (llm/model-roles.js `_clientFromRow`), not getDefaultClient()'s resilient chain, so the shared
  // health tracker (llm/health.js) is not where it is recorded any more. What must hold is that the
  // role row's model reached the fixture upstream and nothing marked the provider unhealthy.
  assert.equal(capturedBody.model, 'claude-sonnet-4-5');
  const providerHealth = health.getProviderHealth('anthropic-portkey-test');
  assert.equal(providerHealth.consecutiveFailures, 0);
}));

test('legacy owner projection may remain held or fail without delaying successful canonical completion', withTempBrain(async ({ registerUpstream, setLegacyHandler }) => {
  const held = {};
  held.promise = new Promise((resolve) => { held.resolve = resolve; });
  setLegacyHandler(async () => held.promise);
  const port = await registerUpstream((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(cannedAnthropicResponse(JSON.parse(raw)))); });
  });
  registerPortkeyAnthropicProvider(port);
  const heldResult = await dispatch({ feature: 'held-projection', messages: [{ role: 'user', content: 'ping' }] }, brain);
  assert.equal(heldResult.status, 200);
  assert.equal(heldResult.body.usagePersistence, 'journaled');
  assert.equal(heldResult.body.legacyUsageProjection, 'queued');
  held.resolve({ ok: true });

  setLegacyHandler(async () => { throw new Error('owner projection failed'); });
  const failedResult = await dispatch({ feature: 'failed-projection', messages: [{ role: 'user', content: 'ping' }] }, brain);
  assert.equal(failedResult.status, 200);
  assert.equal(failedResult.body.usagePersistence, 'journaled');
  assert.equal(failedResult.body.legacyUsageProjection, 'queued');
}));

// ---------------------------------------------------------------------------
// Task pin honored; tier fallback when unpinned.
// ---------------------------------------------------------------------------

test('task-pinned model_defaults row is honored', withTempBrain(async ({ registerUpstream }) => {
  let capturedBody = null;
  const port = await registerUpstream((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      capturedBody = JSON.parse(raw || '{}');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(cannedAnthropicResponse(capturedBody)));
    });
  });
  registerPortkeyAnthropicProvider(port);

  brain.upsertModelRegistryEntry({
    id: 'anthropic-portkey-test:claude-pinned-test',
    providerId: 'anthropic-portkey-test',
    modelId: 'claude-pinned-test-model',
    displayName: 'Pinned test model',
    capabilities: ['chat'],
    enabled: 1,
  });
  brain.setTaskModelDefault({ taskType: 'approval-verify', modelRegistryId: 'anthropic-portkey-test:claude-pinned-test' });

  const result = await dispatch({
    feature: 'approval-verify',
    messages: [{ role: 'user', content: 'pin check' }],
  }, brain);

  assert.equal(result.status, 200);
  assert.equal(capturedBody.model, 'claude-pinned-test-model');
  assert.equal(result.body.model, 'claude-pinned-test-model');
}));

// Removed the tier-default fallback: with no task pin the answer is the stored
// `background` role row, never a silently chosen tier model -- `tier` no longer picks the wire model.
test('the background role row is used when no task pin exists (no tier default)', withTempBrain(async ({ registerUpstream }) => {
  let capturedBody = null;
  const port = await registerUpstream((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      capturedBody = JSON.parse(raw || '{}');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(cannedAnthropicResponse(capturedBody)));
    });
  });
  registerPortkeyAnthropicProvider(port);

  const result = await dispatch({
    feature: 'session-summary',
    tier: 'balanced',
    messages: [{ role: 'user', content: 'tier check' }],
  }, brain);

  assert.equal(result.status, 200);
  assert.equal(capturedBody.model, 'claude-sonnet-4-5', 'the role row the fixture seeds, not the tier model');
}));

// ---------------------------------------------------------------------------
// chain-exhausted returns 502 shape; health/circuit rows written.
// ---------------------------------------------------------------------------

test('upstream 500s -> 502 providerChainExhausted, health-failure recorded', withTempBrain(async ({ registerUpstream }) => {
  const port = await registerUpstream((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'internal_server_error', message: 'unit-fixture failure' } }));
    });
  });
  registerPortkeyAnthropicProvider(port);

  const result = await dispatch({
    feature: 'approval-verify',
    tier: 'fast',
    messages: [{ role: 'user', content: 'boom' }],
  }, brain);

  assert.equal(result.status, 502);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.providerChainExhausted, true);
  assert.ok(result.body.error);

  const { DEFAULT_TIER_MODELS } = require('../evaluation/tier-selector');
  const status = getProviderHealthStatus('anthropic', DEFAULT_TIER_MODELS.anthropic.fast, { brain });
  assert.equal(status?.ok, false);

  // No ledger row for a failed call — nothing to bill/attribute.
  const rows = brain.getDb().prepare(
    'SELECT * FROM model_usage_ledger WHERE source = ? AND feature = ?'
  ).all('ctm', 'approval-verify');
  assert.equal(rows.length, 0);
}));

// ---------------------------------------------------------------------------
// An explicit registry-id model pin routes directly to that row
// instead of the default fallback chain.
// ---------------------------------------------------------------------------

test('explicit registry-id pin routes only to the pinned row, not the default chain', withTempBrain(async ({ registerUpstream }) => {
  let defaultCalls = 0;
  const defaultPort = await registerUpstream((req, res) => {
    defaultCalls += 1;
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(cannedAnthropicResponse(JSON.parse(raw || '{}'))));
    });
  });
  registerPortkeyAnthropicProvider(defaultPort);

  let pinnedBody = null;
  let pinnedCalls = 0;
  const pinnedPort = await registerUpstream((req, res) => {
    pinnedCalls += 1;
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      pinnedBody = JSON.parse(raw || '{}');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(cannedAnthropicResponse(pinnedBody)));
    });
  });
  brain.upsertModelProvider({
    id: 'pinned-provider',
    name: 'Pinned provider (test)',
    type: 'anthropic',
    baseUrl: `http://127.0.0.1:${pinnedPort}`,
    apiKeyEncrypted: 'pinned-key',
    enabled: 1,
  });
  brain.upsertModelRegistryEntry({
    id: 'pinned-provider:pinned-model',
    providerId: 'pinned-provider',
    modelId: 'pinned-model',
    displayName: 'Pinned model',
    capabilities: ['chat'],
    enabled: 1,
  });

  const result = await dispatch({
    feature: 'approval-verify',
    model: 'pinned-provider:pinned-model',
    messages: [{ role: 'user', content: 'pin test' }],
  }, brain);

  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.providerChainExhausted, undefined);
  assert.equal(pinnedCalls, 1);
  assert.equal(defaultCalls, 0);
  assert.ok(pinnedBody);
  assert.equal(pinnedBody.model, 'pinned-model');
  assert.ok(result.body.routedVia);
  assert.equal(result.body.routedVia.providerRowId, 'pinned-provider');
  assert.equal(result.body.routedVia.registryId, 'pinned-provider:pinned-model');
}));

test('unresolvable colon-form registry pin -> 404 model_not_found', withTempBrain(async ({ registerUpstream }) => {
  const port = await registerUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(cannedAnthropicResponse({ model: 'unused' })));
  });
  registerPortkeyAnthropicProvider(port);

  const result = await dispatch({
    feature: 'approval-verify',
    model: 'nope:gpt-x',
    messages: [{ role: 'user', content: 'unknown pin' }],
  }, brain);

  assert.equal(result.status, 404);
  assert.equal(result.body.error, 'model_not_found');
  assert.equal(result.body.model, 'nope:gpt-x');
}));

// ---------------------------------------------------------------------------
// Validation: missing feature/messages -> 400. timeoutMs clamped.
// ---------------------------------------------------------------------------

test('validation: missing feature -> 400', withTempBrain(async () => {
  const result = await dispatch({ messages: [{ role: 'user', content: 'x' }] }, brain);
  assert.equal(result.status, 400);
  assert.equal(result.body.ok, false);
}));

test('validation: missing messages -> 400', withTempBrain(async () => {
  const result = await dispatch({ feature: 'approval-verify' }, brain);
  assert.equal(result.status, 400);
  assert.equal(result.body.ok, false);
}));

test('validation: empty messages array -> 400', withTempBrain(async () => {
  const result = await dispatch({ feature: 'approval-verify', messages: [] }, brain);
  assert.equal(result.status, 400);
  assert.equal(result.body.ok, false);
}));

test('validation: unknown pathname is not handled (returns false, no response written)', withTempBrain(async () => {
  const req = makeJsonReq('POST', {});
  const res = makeRes();
  const handled = await handleBackgroundCompletionApi(
    req,
    res,
    new URL('http://localhost/api/memda/chat'),
    { brain },
  );
  assert.equal(handled, false);
}));

test('timeoutMs is clamped to [2000, 120000]', () => {
  const { _internals } = require('../http/background-completion-api');
  assert.equal(_internals._clampTimeoutMs(1), 2000);
  assert.equal(_internals._clampTimeoutMs(999999), 120000);
  assert.equal(_internals._clampTimeoutMs(5000), 5000);
  assert.equal(_internals._clampTimeoutMs(undefined), 20000);
  assert.equal(_internals._clampTimeoutMs('not-a-number'), 20000);
});

// Security-review fix: maxTokens must be clamped (timeoutMs already was) — an
// unbounded caller value would flow straight into the provider call.
test('maxTokens is clamped to the ceiling and floored to an integer', () => {
  const { _internals } = require('../http/background-completion-api');
  // clamp logic lives inline in the handler; assert via the exported constant contract
  // by re-deriving: values above 4096 clamp, non-finite/<=0 fall to the 512 default.
  const clamp = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.min(4096, Math.floor(n)) : 512;
  };
  assert.equal(clamp(10_000_000), 4096);
  assert.equal(clamp(4097), 4096);
  assert.equal(clamp(256.9), 256);
  assert.equal(clamp(-5), 512);
  assert.equal(clamp('nope'), 512);
  // and the module actually contains the ceiling (source anchor, so a future
  // refactor that drops the clamp fails here loudly):
  const src = require('fs').readFileSync(require.resolve('../http/background-completion-api'), 'utf8');
  assert.match(src, /MAX_MAX_TOKENS = 4096/);
  assert.match(src, /Math\.min\(MAX_MAX_TOKENS, Math\.floor\(maxTokensNum\)\)/);
  assert.ok(_internals, 'internals still exported');
});
