'use strict';

// getProviderWithMeta's redacted
// projection (used by CTM's launcher and Memda's MCP listing) now also
// carries the worker-route contract's routability verdict -- routable,
// unroutable_reason, upstream_apis, has_credential -- so a caller can tell
// "can this row actually serve a request" without re-deriving protocol
// itself. Exercised directly via the `_test.getProviderWithMeta` hook
// (existing tests hit it indirectly through GET /api/models/providers, but
// that route filters out bare portkey_gateway credential rows entirely --
// see isPortkeyGatewayCredentialRow -- so the unroutable-row case can only
// be observed by calling the projection function itself).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const brain = require('../brain');
const { _test } = require('../http/model-admin');
const { getProviderWithMeta } = _test;
const { handleModelProxyProvidersFeed } = require('../http/model-proxy-providers');
const { INTERNAL_CALLER_PROOF_HEADER, internalCallerProof } = require('@memda/shared/internal-caller-proof');
const { BRAIN_READ_CALL_WHITELIST, BRAIN_READ_OP_RISK_CLASS } = require('../lib/brain-read-op-risk-table');
const PROOF_TOKEN = 'model-admin-projection-fixture-token';
const { handleModelAdminApi } = require('../http/model-admin');

function withBrainDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-worker-route-'));
  brain.closeDb(true);
  brain.initDb(path.join(dir, 'brain.db'));
  return (async () => {
    try {
      await fn();
    } finally {
      brain.closeDb(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })();
}

test('getProviderWithMeta: a routable Portkey integration row projects routable/upstream_apis/has_credential and strips secrets', async () => {
  await withBrainDb(async () => {
    const id = 'worker-route-portkey-integration';
    brain.upsertModelProvider({
      id,
      name: 'OpenAI via Portkey',
      type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-provider': '@openai-marketplace' }),
      enabled: 1,
    });
    const provider = brain.listModelProviders().find((p) => p.id === id);
    const full = brain.getModelProviderWithKey(id);
    const projected = getProviderWithMeta(brain, provider, { full, warnings: [] });

    assert.strictEqual(projected.routable, true);
    assert.deepStrictEqual(projected.upstream_apis, ['openai-responses', 'openai-chat']);
    assert.strictEqual(projected.has_credential, true);
    assert.strictEqual(projected.unroutable_reason, null);
    for (const forbiddenKey of ['headers', 'api_key_encrypted', 'custom_headers']) {
      assert.strictEqual(Object.prototype.hasOwnProperty.call(projected, forbiddenKey), false, `projection should not contain ${forbiddenKey}`);
    }
  });
});

test('getProviderWithMeta: a bare portkey_gateway credential row projects routable:false, unroutable_reason:gateway_credential_row', async () => {
  await withBrainDb(async () => {
    const id = 'worker-route-gateway-credential';
    brain.upsertModelProvider({
      id,
      name: 'Portkey Gateway (unit)',
      type: 'portkey_gateway',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-gateway-key',
      customHeaders: JSON.stringify({}),
      enabled: 1,
    });
    const provider = brain.listModelProviders().find((p) => p.id === id);
    const full = brain.getModelProviderWithKey(id);
    const projected = getProviderWithMeta(brain, provider, { full, warnings: [] });

    assert.strictEqual(projected.routable, false);
    assert.strictEqual(projected.unroutable_reason, 'gateway_credential_row');
    assert.deepStrictEqual(projected.upstream_apis, []);
  });
});

test('provider feed projects exact-model worker capabilities without evidence or credential fields', async () => {
  assert.ok(BRAIN_READ_CALL_WHITELIST.includes('listWorkerRouteCapabilities'));
  assert.equal(BRAIN_READ_OP_RISK_CLASS.listWorkerRouteCapabilities, 'bounded');
  const capability = {
    provider_id: 'shared-modal-route', model_id: 'vendor/glm-4.6', harness: 'codex-cli',
    state: 'observed', revision: 3, expires_at: '2099-01-01T00:00:00.000Z',
    generation_protocol: 'openai-chat', count_tokens_mode: 'local-estimate', max_output_tokens: 32768,
    reasoning_field: 'reasoning_effort', reasoning_replay: null, count_tokenizer: null,
    effort_params: { high: { reasoning_effort: 'high' } }, default_effort: 'high',
    evidence: { artifact_sha256: 'a'.repeat(64) }, api_key: 'must-not-leak',
  };
  // A direct on-box caller: an unforwarded loopback socket AND the internal-caller proof the feed
  // now requires on top of it (the bearer alone is what CTM's proxy relays for remote callers).
  const req = {
    method: 'GET',
    headers: { [INTERNAL_CALLER_PROOF_HEADER]: internalCallerProof(PROOF_TOKEN) },
    socket: { remoteAddress: '127.0.0.1' },
  };
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  res.writeHead = (status) => { res.statusCode = status; res.headersSent = true; };
  const ended = new Promise((resolve) => res.once('ended', resolve));
  res.end = (body) => { res.body = body; res.writableEnded = true; res.emit('ended'); };
  const readBrain = async (method) => {
    if (method === 'listModelProviders') return [{ id: 'shared-modal-route', enabled: 1 }];
    if (method === 'getModelProviderWithKey') return {
      id: 'shared-modal-route', type: 'modal', base_url: 'https://modal.example/v1', api_key_encrypted: 'provider-secret',
    };
    if (method === 'listWorkerRouteCapabilities') return [
      capability,
      { ...capability, harness: 'claude-code', state: 'observed', revision: 4, reasoning_replay: 'text', count_tokenizer: {
        format: 'huggingface-json-v1', tokenizer_sha256: 'a'.repeat(64), config_sha256: 'b'.repeat(64),
        template_sha256: 'c'.repeat(64), calibration_sha256: 'd'.repeat(64), max_input_bytes: 262144,
        max_messages: 128, max_tools: 16, extra_tokens: 3, parameters: { reasoning_effort: 'high', clear_thinking: true },
      } },
    ];
    if (method === 'workerRouteProfileFacts') return {
      execution_profiles: { 'vendor/glm-4.6': { 'claude-code': { source: 'baseline', max_turns: 60 } } },
      max_output_tokens_facts: { 'vendor/glm-4.6': null },
    };
    throw new Error(`unexpected brain method ${method}`);
  };
  assert.equal(handleModelProxyProvidersFeed(req, res,
    new URL('http://localhost/api/memda/internal/model-proxy-providers'), {
      readBrain, isLoopbackRequest: () => true, brainAvailable: true, errorStatus: () => 500,
      token: PROOF_TOKEN,
    }), true);
  await ended;
  const payload = JSON.parse(res.body);
  const projected = payload.providers[0].worker_capabilities[0];
  assert.deepEqual(Object.keys(projected).sort(), [
    'count_tokens_mode', 'effort_params', 'expires_at', 'generation_protocol', 'harness',
    'max_output_tokens', 'model_id', 'reasoning_field', 'reasoning_replay', 'count_tokenizer', 'revision', 'state', 'default_effort',
  ].sort());
  assert.equal(projected.model_id, 'vendor/glm-4.6');
  assert.equal(projected.max_output_tokens, 32768);
  assert.equal(projected.default_effort, 'high');
  assert.equal(projected.reasoning_replay, null);
  assert.equal(projected.count_tokenizer, null);
  const claudeProjected = payload.providers[0].worker_capabilities.find((row) => row.harness === 'claude-code');
  assert.equal(claudeProjected.reasoning_replay, 'text');
  assert.equal(claudeProjected.count_tokenizer.max_messages, 128);
  assert.equal(payload.providers[0].execution_profiles['vendor/glm-4.6']['claude-code'].source, 'baseline');
  assert.equal(payload.providers[0].max_output_tokens_facts['vendor/glm-4.6'], null);
  assert.ok(!JSON.stringify(projected).includes('must-not-leak'));
  assert.equal(Object.hasOwn(projected, 'evidence'), false);
  assert.deepEqual(payload.providers[0].worker_capabilities.map((row) => row.harness).sort(), ['claude-code', 'codex-cli']);
});

async function callAdmin(method, pathname, body = null) {
  const req = Readable.from(body === null ? [] : [Buffer.from(JSON.stringify(body))]);
  req.method = method;
  req.headers = {};
  req.socket = { remoteAddress: '127.0.0.1' };
  const res = new EventEmitter();
  res.writeHead = (status) => { res.statusCode = status; res.headersSent = true; };
  res.end = (text) => { res.body = text; res.writableEnded = true; res.emit('ended'); };
  const ended = new Promise((resolve) => res.once('ended', resolve));
  await handleModelAdminApi(req, res, new URL(`http://localhost${pathname}`));
  await ended;
  return { status: res.statusCode, payload: JSON.parse(res.body) };
}

test('worker capability admin: upsert validates identity/evidence and list applies the exact provider filter', async () => {
  assert.ok(BRAIN_READ_CALL_WHITELIST.includes('listWorkerRouteCapabilityEvidence'));
  assert.equal(BRAIN_READ_OP_RISK_CLASS.listWorkerRouteCapabilityEvidence, 'bounded');
  await withBrainDb(async () => {
    brain.upsertModelProvider({
      id: 'worker-admin-provider', name: 'Worker admin', type: 'openai',
      baseUrl: 'https://worker-admin.example/v1', apiKeyEncrypted: 'admin-provider-secret', enabled: 1,
    });
    brain.upsertModelProvider({ id: 'worker-admin-other', name: 'Other', type: 'openai', baseUrl: 'https://other.example/v1', enabled: 1 });
    const input = {
      provider_id: 'worker-admin-provider', model_id: 'vendor/model', harness: 'codex-cli',
      state: 'observed', revision: 1, expires_at: '2099-01-01T00:00:00.000Z',
      capabilities: {
        generation_protocol: 'openai-chat', count_tokens_mode: 'local-estimate', max_output_tokens: 64,
        reasoning_field: null, effort_params: null, default_effort: null,
      },
      evidence: { source: 'operator', observed_at: '2026-10-01T00:00:00.000Z' },
    };
    const created = await callAdmin('POST', '/api/models/worker-route-capabilities', input);
    assert.equal(created.status, 200);
    assert.equal(created.payload.capability.provider_id, input.provider_id);
    assert.equal(JSON.stringify(created.payload).includes('admin-provider-secret'), false);
    const listed = await callAdmin('GET', '/api/models/worker-route-capabilities?provider_id=worker-admin-provider');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.payload.capabilities.map((row) => row.provider_id), ['worker-admin-provider']);
    assert.equal(JSON.stringify(listed.payload).includes('admin-provider-secret'), false);
    const historyUrl = '/api/models/worker-route-capabilities/evidence?provider_id=worker-admin-provider&model_id=vendor%2Fmodel&harness=codex-cli';
    const sameRevision = await callAdmin('POST', '/api/models/worker-route-capabilities', input);
    assert.equal(sameRevision.status, 200);
    const db = brain.getDb();
    db.exec(`CREATE TRIGGER fail_capability_evidence_insert BEFORE INSERT ON worker_route_capability_evidence
      WHEN NEW.revision = 2 BEGIN SELECT RAISE(ABORT, 'forced history failure'); END`);
    const revisionTwo = { ...input, revision: 2, evidence: { source: 'operator', checked_at: '2026-10-01T00:00:00.000Z' } };
    const failed = await callAdmin('POST', '/api/models/worker-route-capabilities', revisionTwo);
    assert.equal(failed.status, 400);
    assert.equal(brain.getWorkerRouteCapability(input.provider_id, input.model_id, input.harness).revision, 1);
    assert.equal(brain.listWorkerRouteCapabilityEvidence(input.provider_id, input.model_id, input.harness).length, 1);
    db.exec('DROP TRIGGER fail_capability_evidence_insert');
    const advanced = await callAdmin('POST', '/api/models/worker-route-capabilities', revisionTwo);
    assert.equal(advanced.status, 200);
    const collision = { ...input, model_id: 'vendor/conflicting-history' };
    db.prepare(`INSERT INTO worker_route_capability_evidence
      (provider_id, model_id, harness, revision, state, evidence_json, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(collision.provider_id, collision.model_id, collision.harness, collision.revision,
        collision.state, JSON.stringify(collision.evidence), '2026-10-01T00:00:00.000Z');
    assert.equal((await callAdmin('POST', '/api/models/worker-route-capabilities', collision)).status, 400);
    assert.equal(brain.getWorkerRouteCapability(collision.provider_id, collision.model_id, collision.harness), null,
      'a conflicting history row must roll back the current capability insert');
    const history = await callAdmin('GET', historyUrl);
    assert.equal(history.status, 200);
    assert.deepEqual(history.payload.evidence.map((row) => row.revision), [2, 1]);
    assert.deepEqual(Object.keys(history.payload.evidence[0]).sort(), [
      'evidence', 'harness', 'model_id', 'provider_id', 'recorded_at', 'revision', 'state',
    ].sort());
    assert.equal(JSON.stringify(history.payload).includes('admin-provider-secret'), false);
    assert.equal(JSON.stringify(history.payload).includes('prompt'), false);
    assert.equal((await callAdmin('GET', '/api/models/worker-route-capabilities/evidence?provider_id=worker-admin-provider')).status, 400);
    const bad = await callAdmin('POST', '/api/models/worker-route-capabilities', { ...input, provider_id: ' ' });
    assert.equal(bad.status, 400);
    const missing = await callAdmin('GET', '/api/models/worker-route-capabilities');
    assert.equal(missing.status, 400);
  });
});
