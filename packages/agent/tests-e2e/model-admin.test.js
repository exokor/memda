'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Readable } = require('node:stream');

const brain = require('../brain');
const { drainResolutions } = require('../llm/portkey-resolve');
const { handleLocalModelOwnerWrite, handleModelAdminApi } = require('../http/model-admin');
const { portkeyIntegrationRowId } = require('../llm/portkey');
// 26 tests each ran the FULL createTables()/migration
// ladder via brain.initDb() on a brand-new path -- cloneDb() builds that
// schema once per process and copies the (cheap) bytes per test instead.
const { cloneDb } = require('../tests/helpers/temp-brain-db');

// The "detected credential" test below drives the
// plugin-host credential-detector seam; this file registers its OWN fixture plugin so the test
// never depends on an in-tree plugin being installed (an open-source tree ships none).
const FIXTURE_PLUGIN = `module.exports = { id: 'example-plugin', apiVersion: 1, activate(api) {
  api.auth.registerMethod({ id: 'example-gateway', label: 'Example Gateway', providers: ['anthropic'], keyless: true, usesDetectedEnv: true });
  api.credentials.registerDetector({ id: 'example-gateway', label: 'example-gateway', provider: 'anthropic', authMethod: 'example-gateway', gateway: 'portkey',
    detect: () => ({ baseUrl: 'https://example-gateway.example/v1', headers: { 'x-portkey-api-key': 'pk-unit-example-key', 'x-portkey-provider': '@anthropic-prod', 'x-portkey-virtual-key': 'vk-unit-example' }, headersRaw: 'x-portkey-api-key: pk-unit-example-key', source: 'Example Gateway' }) });
} };
`;
const FIXTURE_PLUGIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-plugin-'));
fs.writeFileSync(path.join(FIXTURE_PLUGIN_DIR, 'package.json'), JSON.stringify({ name: 'example-plugin', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } })); // The manifest is required
fs.writeFileSync(path.join(FIXTURE_PLUGIN_DIR, 'index.js'), FIXTURE_PLUGIN);
require('@memda/shared/plugin-host').loadPlugins({ force: true, host: 'test', env: { MEMDA_PLUGINS: FIXTURE_PLUGIN_DIR },
  home: FIXTURE_PLUGIN_DIR, repoRoot: FIXTURE_PLUGIN_DIR, logger: { log() {}, warn() {}, error() {} } });

// Seeds the stored fallback list from buildRoutingPolicy().chain, and that chain carries a
// candidate per provider TYPE that has an environment credential (llm/routing-policy.js
// envCandidate, gated by default-fallback's _ENV_KEY_BY_TYPE). An env-only candidate has no
// provider row, so the row-type dedupe can never drop it. The hermetic runner scrubs exactly
// these keys (tools/lib-test-env.js PROVIDER_ENV_KEYS), but packages/agent/brain.js re-reads THIS
// CHECKOUT's repo-root .env at require time (fills only unset vars), so a checkout that has one
// -- as a developer checkout does -- hands them back to the test process past the runner's scrub and
// the single-provider fixtures below stop expressing what they assert: the seeded list gains
// `google`/`moonshot` alongside `deepseek-default`. Deriving the key list from
// default-fallback's own map keeps the fixture in step with the seed rule.
const PROVIDER_CREDENTIAL_ENV_KEYS = Object.freeze([
  ...new Set(Object.values(require('../llm/default-fallback')._internals._ENV_KEY_BY_TYPE).flat()),
]);

// Unset those keys for the duration of ONE test and return the restore function. The caller must
// install it AFTER the module requires above (brain.js is what performs the .env read).
function unsetProviderCredentialEnv() {
  const saved = new Map(PROVIDER_CREDENTIAL_ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of PROVIDER_CREDENTIAL_ENV_KEYS) delete process.env[key];
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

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

async function dispatch(pathname, method, body) {
  const req = makeJsonReq(method, body);
  const res = makeRes();
  await handleModelAdminApi(req, res, new URL('http://localhost' + pathname));
  await res.done;
  return {
    status: res.statusCode,
    body: JSON.parse(res.body || '{}'),
  };
}

// A Portkey gateway credential row plus its scoped integration
// row(s) — the shape buildGatewaySummary now reads, replacing the old
// "one flat provider row per vendor type" fixtures the older tests used.
function seedPortkeyGateway({ id = 'portkey-gateway-prod', label = 'prod', baseUrl = 'https://api.portkey.ai/v1', apiKey = 'unit-portkey-key' } = {}) {
  brain.upsertModelProvider({
    id,
    name: `Portkey Gateway (${label})`,
    type: 'portkey_gateway',
    baseUrl,
    apiKeyEncrypted: apiKey,
    customHeaders: JSON.stringify({}),
    enabled: 1,
  });
  return id;
}

function seedPortkeyIntegration({ gatewayId, slug, type, models = [], lastSuccessAt = '', lastError = '' }) {
  const gateway = brain.getModelProviderWithKey(gatewayId);
  const rowId = portkeyIntegrationRowId(gatewayId, slug);
  brain.upsertModelProvider({
    id: rowId,
    name: `${type} via ${gateway.name}`,
    type,
    baseUrl: gateway.base_url,
    apiKeyEncrypted: gateway.api_key_encrypted,
    customHeaders: JSON.stringify({ 'x-portkey-provider': `@${slug}` }),
    enabled: 1,
  });
  brain.setKv('portkey_integration:' + rowId, JSON.stringify({
    gateway_id: gatewayId,
    slug,
    created_at: new Date().toISOString(),
    last_success_at: lastSuccessAt,
    last_error: lastError,
  }));
  for (const modelId of models) {
    brain.upsertModelRegistryEntry({
      id: `${rowId}:${modelId}`,
      providerId: rowId,
      modelId,
      displayName: modelId,
      capabilities: ['chat'],
      enabled: true,
      source: 'portkey',
      gatewayType: 'portkey',
      verificationStatus: 'live',
    });
  }
  return rowId;
}

test('model admin POST routes return ok payloads after upsert', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    const provider = await dispatch('/api/models/providers', 'POST', {
      id: 'deepseek-default',
      name: 'DeepSeek',
      type: 'deepseek',
      apiKeyEncrypted: 'sk-test',
      enabled: 1,
    });
    assert.deepStrictEqual(provider.body, { ok: true, id: 'deepseek-default' });

    const model = await dispatch('/api/models/registry', 'POST', {
      id: 'deepseek-default:deepseek-v4-pro',
      providerId: 'deepseek-default',
      modelId: 'deepseek-v4-pro',
      displayName: 'DeepSeek V4 Pro',
      capabilities: ['chat', 'tools'],
      enabled: 1,
    });
    assert.deepStrictEqual(model.body, { ok: true, id: 'deepseek-default:deepseek-v4-pro' });
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin workflow API round-trips canonical YAML and rejects unknown fields', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-workflow-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    // The pinned arm
    // resolver (registryCandidates) requires runtime access to list a
    // provider — a stored credential, same as workflow-routing.test.js.
    brain.upsertModelProvider({ id: 'openai-test', name: 'OpenAI', type: 'openai', apiKeyEncrypted: 'unit-openai-key', enabled: 1 });
    brain.upsertModelRegistryEntry({ id: 'openai-test:gpt-5.5-codex', providerId: 'openai-test',
      modelId: 'gpt-5.5-codex', displayName: 'GPT 5.5 Codex', capabilities: ['chat', 'tools'], enabled: 1 });
    const created = await dispatch('/api/models/workflows', 'PUT', { id: 'wf_api-test', name: 'API test',
      category: 'coding', summary: 'Use for API workflow tests.', examples: ['fix through API'],
      shadowBudgetUsd: 2.5, banditCostLambda: 0.25,
      defaultPolicy: { type: 'pinned', arm: { provider: 'openai', model: 'gpt-5.5-codex' } },
      nodes: [{ id: 'fix', name: 'Fix', phase: 'coding', instruction: '{{request}}', runner: 'memda',
        toolMode: 'build', modelPolicy: { type: 'inherit' }, gate: 'auto', delivery: 'tl-commit-main' }] });
    assert.equal(created.status, 200);

    const exported = await dispatch('/api/models/workflows/wf_api-test/export', 'GET');
    assert.equal(exported.status, 200);
    assert.match(exported.body.yaml, /^apiVersion: memda-workflow\/v1/m);
    assert.doesNotMatch(exported.body.yaml, /^workflow:/m);
    assert.match(exported.body.yaml, /^\s+tools: build/m);
    assert.match(exported.body.yaml, /^shadow_budget_usd: 2.5/m);
    assert.match(exported.body.yaml, /^bandit_cost_lambda: 0.25/m);
    assert.match(exported.body.yaml, /^\s+delivery: tl-commit-main/m);

    const preview = await dispatch('/api/models/workflows/import', 'POST', { yaml: exported.body.yaml, dryRun: true });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.diff.action, 'update');
    assert.equal(preview.body.workflow.nodes[0].toolMode, 'build');
    assert.equal(preview.body.workflow.nodes[0].delivery, 'tl-commit-main');
    assert.equal(preview.body.workflow.shadowBudgetUsd, 2.5);
    assert.equal(preview.body.workflow.banditCostLambda, 0.25);

    const rejected = await dispatch('/api/models/workflows/import', 'POST', {
      yaml: `${exported.body.yaml}\nunknown_backdoor: true\n`, dryRun: true,
    });
    assert.equal(rejected.status, 400);
    assert.match(rejected.body.error, /Unknown workflow field/);

    const bandit = await dispatch('/api/models/workflows/wf_api-test/bandit', 'POST', { dryRun: true });
    assert.equal(bandit.status, 200);
    assert.equal(bandit.body.result.workflowId, 'wf_api-test');
    assert.deepEqual(bandit.body.history, []);
    assert.equal(bandit.body.readiness.ready, false);
    await require('../routing/workflow-service').startBanditPhaseB(brain, 'wf_api-test', '2026-05-01T00:00:00.000Z');
    const readinessReview = await dispatch('/api/models/workflows/wf_api-test/bandit', 'POST', { readiness: {
      phaseBStartedAt: '2000-01-01T00:00:00.000Z', propensityVerified: true,
      implicitSignalsVerified: true, ipsSanityChecked: true, reviewedBy: 'untrusted-client',
    } });
    assert.equal(readinessReview.status, 200);
    assert.equal(readinessReview.body.readiness.ready, true);
    assert.equal(readinessReview.body.readiness.phaseBStartedAt, '2026-05-01T00:00:00.000Z');
    assert.equal(readinessReview.body.readiness.reviewedBy, 'local-user');

    const launchBefore = await dispatch('/api/models/workflows/wf_api-test/launch', 'GET');
    assert.equal(launchBefore.body.launch.mode, 'suggest');
    assert.equal(launchBefore.body.launch.ready, false);
    const accepted = await dispatch('/api/models/workflows/wf_api-test/launch', 'POST', { outcome: 'accepted' });
    assert.equal(accepted.body.launch.accepted, 1);
    const blockedAuto = await dispatch('/api/models/workflows/wf_api-test/launch', 'POST', { mode: 'auto' });
    assert.equal(blockedAuto.status, 400);
    assert.match(blockedAuto.body.error, /at least 20 decisions/);
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin workflow dry-run gives optional enrichment a bounded latency budget', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-workflow-budget-'));
  const service = require('../routing/workflow-service');
  const originalMatchWorkflowAsync = service.matchWorkflowAsync;
  let receivedOptions = null;
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  service.matchWorkflowAsync = async (_brain, _prompt, options) => {
    receivedOptions = options;
    return { matched: false, workflow: null, confidence: 0, source: 'none', decision: 'none', candidates: [] };
  };
  try {
    const result = await dispatch('/api/models/workflows/dry-run', 'POST', { prompt: 'fix the queued send' });
    assert.equal(result.status, 200);
    assert.equal(receivedOptions.enrichmentTimeoutMs, 5000);
  } finally {
    service.matchWorkflowAsync = originalMatchWorkflowAsync;
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin workflow run is idempotent by launch decision without persisting workflow cards', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-workflow-run-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    const service = require('../routing/workflow-service');
    const workflow = await service.putWorkflow(brain, {
      id: 'wf_idempotent', name: 'Idempotent workflow', summary: 'Workflow launch idempotence test', nodes: [],
    });
    brain.insertChatMessage({ id: 'assistant-run', role: 'assistant', content: 'Suggestion', session_id: 'chat-run' });
    const request = {
      prompt: 'Run the workflow once', cwd: dir, sessionId: 'chat-run', decisionId: 'decision-run',
    };

    const first = await dispatch(`/api/models/workflows/${workflow.id}/runs`, 'POST', request);
    const second = await dispatch(`/api/models/workflows/${workflow.id}/runs`, 'POST', request);
    const collision = await dispatch(`/api/models/workflows/${workflow.id}/runs`, 'POST', {
      ...request, prompt: 'A different request with the same decision ID',
    });

    assert.equal(first.status, 202);
    assert.equal(second.status, 200);
    assert.equal(second.body.runId, first.body.runId);
    assert.equal(second.body.duplicate, true);
    assert.equal(collision.status, 409);
    assert.match(collision.body.error, /different workflow request/);
    assert.equal(brain.getDb().prepare('SELECT COUNT(*) AS count FROM routing_workflow_runs WHERE workflow_id=?').get(workflow.id).count, 1);
    assert.equal(service.getLaunchState(brain, workflow.id).accepted, 1);
    assert.deepEqual(brain.listChatMessageParts({ message_id: 'assistant-run' }), []);
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin pricing endpoint returns effective cache-aware rates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    await dispatch('/api/models/providers', 'POST', {
      id: 'anthropic-default',
      name: 'Anthropic',
      type: 'anthropic',
      apiKeyEncrypted: 'sk-test',
      enabled: 1,
    });
    await dispatch('/api/models/registry', 'POST', {
      id: 'anthropic-default:claude-opus-4-8',
      providerId: 'anthropic-default',
      modelId: 'claude-opus-4-8',
      displayName: 'Claude Opus 4.8',
      capabilities: ['chat'],
      costPer1mInput: 5,
      costPer1mOutput: 25,
      costPer1mCacheRead: 0.5,
      costPer1mCacheWrite: 6.25,
      enabled: 1,
    });

    // The bare list forms are refused.
    for (const route of ['pricing', 'facts', 'registry', 'coding-catalog']) {
      const bare = await dispatch(`/api/models/${route}`, 'GET');
      assert.equal(bare.status, 400, route);
      assert.equal(bare.body.code, 'page_size_required', route);
    }

    const result = await dispatch('/api/models/pricing?page_size=500', 'GET');
    assert.equal(result.status, 200);
    assert.equal(result.body.schema_version, 2);
    const row = result.body.models.find((m) => m.model_id === 'claude-opus-4-8');
    assert.equal(row.cost_per_1m_input, 5);
    assert.equal(row.cost_per_1m_output, 25);
    assert.equal(row.cost_per_1m_cache_read, 0.5);
    assert.equal(row.cost_per_1m_cache_write, 6.25);
    // This route row's own cost columns ARE the priced source now —
    // the one resolver's vocabulary calls that 'route-override', not the
    // old effectiveRates()-only 'model_registry'.
    assert.equal(row.source, 'route-override');
    assert.equal(row.cost_source, 'route-override');
    // FAMILY_FALLBACK_ROWS (and the fictional
    // family-pattern id 'claude-fable-mythos-5' this test used to assert
    // against) is deleted -- fallbackPricingRows() is now exactly the
    // checked-in seed's own cost-bearing rows, so assert against a real
    // seed id instead.
    assert.ok(result.body.fallbacks.some((r) => r.id === 'claude-opus-5'));
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin exposes empty live coding availability payload', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    const result = await dispatch('/api/models/coding-availability', 'GET');
    assert.equal(result.status, 200);
    assert.equal(result.body.source, 'live');
    assert.deepEqual(result.body.models, []);
    assert.deepEqual(result.body.providers, []);
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin exposes and updates default fallback routing policy', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  const oldProvider = process.env.MEMDA_PROVIDER;
  const oldModel = process.env.MEMDA_MODEL;
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  delete process.env.MEMDA_PROVIDER;
  delete process.env.MEMDA_MODEL;
  const restoreCredentialEnv = unsetProviderCredentialEnv();
  try {
    brain.getDb().prepare('DELETE FROM model_registry').run();
    brain.getDb().prepare('DELETE FROM model_providers').run();
    brain.setKv('memda_provider', '');
    brain.setKv('memda_model', '');
    brain.upsertModelProvider({
      id: 'deepseek-default',
      name: 'DeepSeek',
      type: 'deepseek',
      apiKeyEncrypted: 'unit-deepseek-secret',
      enabled: 1,
    });
    brain.upsertModelRegistryEntry({
      id: 'deepseek-default:deepseek-v4-pro',
      providerId: 'deepseek-default',
      modelId: 'deepseek-v4-pro',
      displayName: 'DeepSeek V4 Pro',
      capabilities: ['chat', 'tools'],
      enabled: 1,
    });

    const initial = await dispatch('/api/models/routing-policy', 'GET');
    assert.equal(initial.status, 200);
    assert.equal(initial.body.seeded, false, 'a GET on an unseeded list is a preview');
    assert.equal(brain.getModelRoutingPolicy('default').routes.effective.length, 0, 'a GET writes nothing');
    assert.equal(initial.body.settings.mode, 'smart');
    assert.equal(initial.body.default.status, 'auto-selected');
    assert.equal(JSON.stringify(initial.body).includes('unit-deepseek-secret'), false);

    const strict = await dispatch('/api/models/routing-policy', 'POST', {
      mode: 'strict',
      cli_tail: false,
      finalization_fallback: false,
    });
    assert.equal(strict.status, 200);
    assert.equal(strict.body.ok, true);
    assert.equal(strict.body.settings.mode, 'strict');
    assert.equal(strict.body.settings.cli_tail, false);
    assert.equal(strict.body.policy.settings.finalization_fallback, false);

    const refreshed = await dispatch('/api/models/routing-policy/refresh', 'POST', {});
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.body.ok, true);
    assert.equal(brain.getKv('memda_provider'), 'deepseek');
    assert.equal(refreshed.body.policy.default.provider_type, 'deepseek');
    assert.equal(refreshed.body.policy.seeded, true, 'the repaired default took over, which seeded the list');
    assert.deepEqual(refreshed.body.policy.routes.map((route) => route.id), ['deepseek-default']);
    // A later /refresh is default-repair only: it never reseeds or edits the list.
    brain.upsertModelProvider({ id: 'moonshot-default', name: 'Moonshot', type: 'moonshot', apiKeyEncrypted: 'unit-moonshot-secret', enabled: 1 });
    const again = await dispatch('/api/models/routing-policy/refresh', 'POST', {});
    assert.equal(again.status, 200);
    assert.deepEqual(again.body.policy.routes.map((route) => route.id), ['deepseek-default'], 'refresh never reseeds');
    assert.deepEqual(again.body.policy.available.map((route) => route.id), ['moonshot-default'], 'a new provider is only offered');
  } finally {
    restoreCredentialEnv();
    if (oldProvider === undefined) delete process.env.MEMDA_PROVIDER;
    else process.env.MEMDA_PROVIDER = oldProvider;
    if (oldModel === undefined) delete process.env.MEMDA_MODEL;
    else process.env.MEMDA_MODEL = oldModel;
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin saves manual fallback route order', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  const oldProvider = process.env.MEMDA_PROVIDER;
  const oldModel = process.env.MEMDA_MODEL;
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  delete process.env.MEMDA_PROVIDER;
  delete process.env.MEMDA_MODEL;
  const restoreCredentialEnv = unsetProviderCredentialEnv();
  try {
    brain.getDb().prepare('DELETE FROM model_registry').run();
    brain.getDb().prepare('DELETE FROM model_providers').run();
    brain.setDefaultProviderSelection({
      type: 'deepseek',
      requestedModel: 'deepseek-v4-pro',
      targetModel: 'deepseek-v4-pro',
    });
    [
      ['deepseek-default', 'DeepSeek', 'deepseek', 'deepseek-v4-pro'],
      ['moonshot-default', 'Moonshot', 'moonshot', 'kimi-k2'],
      ['openai-default', 'OpenAI', 'openai', 'gpt-5.5'],
    ].forEach(([id, name, type, model]) => {
      brain.upsertModelProvider({
        id,
        name,
        type,
        apiKeyEncrypted: 'unit-secret',
        enabled: 1,
      });
      brain.upsertModelRegistryEntry({
        id: `${id}:${model}`,
        providerId: id,
        modelId: model,
        displayName: model,
        capabilities: ['chat', 'tools'],
        enabled: 1,
      });
    });

    const initial = await dispatch('/api/models/routing-policy', 'GET');
    assert.equal(initial.status, 200);
    const moonshot = initial.body.chain.find((candidate) => candidate.provider_type === 'moonshot');
    const openai = initial.body.chain.find((candidate) => candidate.provider_type === 'openai');
    assert.ok(moonshot && moonshot.route_key);
    assert.ok(openai && openai.route_key);

    // Legacy editor shape (route_key + enabled): enabled:false means removed.
    const edited = await dispatch('/api/models/routing-policy/routes', 'POST', {
      routes: [
        { ...moonshot, enabled: true },
        { ...openai, enabled: false },
      ],
    });

    assert.equal(edited.status, 200);
    assert.equal(edited.body.ok, true);
    assert.equal(edited.body.policy.chain[0].provider_type, 'deepseek');
    assert.equal(edited.body.policy.chain[1].provider_type, 'moonshot');
    assert.equal(edited.body.policy.chain.some((candidate) => candidate.provider_type === 'openai'), false);
    assert.deepEqual(edited.body.policy.available.map((route) => route.id), ['openai-default'], 'a removed route is offered again');
    assert.equal(JSON.stringify(edited.body).includes('unit-secret'), false);

    // New body shape: identities; an unknown id is a 400 unknown_route.
    const byId = await dispatch('/api/models/routing-policy/routes', 'POST', {
      routes: [{ id: 'openai-default' }, { id: 'moonshot-default' }],
    });
    assert.equal(byId.status, 200);
    assert.deepEqual(byId.body.policy.routes.map((route) => route.id), ['deepseek-default', 'openai-default', 'moonshot-default']);
    const unknown = await dispatch('/api/models/routing-policy/routes', 'POST', { routes: [{ id: 'nope-provider' }] });
    assert.equal(unknown.status, 400);
    assert.deepEqual(unknown.body, { error: 'unknown_route', id: 'nope-provider' });

    await dispatch('/api/models/routing-policy/routes', 'POST', { routes: [{ id: 'moonshot-default' }] });
    const reset = await dispatch('/api/models/routing-policy/routes', 'POST', { reset: true });
    assert.equal(reset.status, 200);
    assert.equal(reset.body.policy.available.length, 0);
    assert.ok(reset.body.policy.chain.some((candidate) => candidate.provider_type === 'openai'));
  } finally {
    restoreCredentialEnv();
    if (oldProvider === undefined) delete process.env.MEMDA_PROVIDER;
    else process.env.MEMDA_PROVIDER = oldProvider;
    if (oldModel === undefined) delete process.env.MEMDA_MODEL;
    else process.env.MEMDA_MODEL = oldModel;
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Regression (model-header merge): on a checkout whose repo-root .env carries
// provider credentials, the two routing-policy tests above failed with
// `['deepseek-default','google','moonshot']` -- brain.js re-read the checkout's .env past the
// runner's scrub, and the fixture seeded one env-only candidate per credential-bearing provider type.
// The fixture owns the credentials it depends on, so a poisoned process env (the .env shape)
// must leave the seeded list at exactly the provider rows.
test('model admin seeds the fallback list from provider rows, never from ambient credentials', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  const oldProvider = process.env.MEMDA_PROVIDER;
  const oldModel = process.env.MEMDA_MODEL;
  const oldCredentials = new Map([['GOOGLE_API_KEY', process.env.GOOGLE_API_KEY], ['MOONSHOT_API_KEY', process.env.MOONSHOT_API_KEY]]);
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  delete process.env.MEMDA_PROVIDER;
  delete process.env.MEMDA_MODEL;
  // Poison AFTER the requires and BEFORE the fixture's scrub: this is what a repo-root .env does
  // to the process env, and the scrub is what has to survive it.
  for (const key of oldCredentials.keys()) process.env[key] = `unit-poison-${key.toLowerCase()}`;
  const restoreCredentialEnv = unsetProviderCredentialEnv();
  try {
    brain.getDb().prepare('DELETE FROM model_registry').run();
    brain.getDb().prepare('DELETE FROM model_providers').run();
    brain.setKv('memda_provider', '');
    brain.setKv('memda_model', '');
    brain.upsertModelProvider({
      id: 'deepseek-default',
      name: 'DeepSeek',
      type: 'deepseek',
      apiKeyEncrypted: 'unit-deepseek-secret',
      enabled: 1,
    });
    brain.upsertModelRegistryEntry({
      id: 'deepseek-default:deepseek-v4-pro',
      providerId: 'deepseek-default',
      modelId: 'deepseek-v4-pro',
      displayName: 'DeepSeek V4 Pro',
      capabilities: ['chat', 'tools'],
      enabled: 1,
    });

    const refreshed = await dispatch('/api/models/routing-policy/refresh', 'POST', {});
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.body.policy.seeded, true);
    assert.deepEqual(
      refreshed.body.policy.routes.map((route) => route.id),
      ['deepseek-default'],
      'a credential in the process env must not add an env-only route to the seeded list'
    );
    assert.deepEqual(refreshed.body.policy.available, [], 'the only suggestion is the row already listed');
    assert.equal(JSON.stringify(refreshed.body).includes('unit-poison'), false, 'no credential value in the response');
  } finally {
    restoreCredentialEnv();
    for (const [key, value] of oldCredentials) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (oldProvider === undefined) delete process.env.MEMDA_PROVIDER;
    else process.env.MEMDA_PROVIDER = oldProvider;
    if (oldModel === undefined) delete process.env.MEMDA_MODEL;
    else process.env.MEMDA_MODEL = oldModel;
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin moves the fallback primary to position 1 when the setup default changes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  const oldProvider = process.env.MEMDA_PROVIDER;
  const oldModel = process.env.MEMDA_MODEL;
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  delete process.env.MEMDA_PROVIDER;
  delete process.env.MEMDA_MODEL;
  try {
    brain.getDb().prepare('DELETE FROM model_registry').run();
    brain.getDb().prepare('DELETE FROM model_providers').run();
    brain.saveSetupProvider({
      id: 'ollama-local',
      name: 'Ollama',
      type: 'ollama',
      apiKeyEncrypted: '',
      enabled: true,
      model: 'gemma4:e4b',
      setDefault: true,
    });
    brain.saveSetupProvider({
      id: 'openai-default',
      name: 'OpenAI',
      type: 'openai',
      apiKeyEncrypted: 'unit-openai-secret',
      enabled: true,
      model: 'gpt-5.5',
    });

    const { getFallbackPolicy, seedFallbackRoutes } = require('../llm/routing-policy');
    const getPersistedRoutingPolicy = (opts) => getFallbackPolicy({ ...opts, env: {}, isCliAvailable: () => false });
    seedFallbackRoutes({ brain, env: {}, isCliAvailable: () => false });
    assert.equal(getPersistedRoutingPolicy({ brain }).chain[0].provider_type, 'ollama');

    const savedProvider = handleLocalModelOwnerWrite('/api/memda/setup/provider', {
      method: 'POST',
      body: {
        type: 'openai',
        api_key: 'unit-openai-secret',
        model: 'gpt-5.5',
        set_default: true,
      },
    });
    assert.equal(savedProvider.ok, true);
    let persisted = getPersistedRoutingPolicy({ brain });
    assert.equal(persisted.chain[0].provider_type, 'openai');
    assert.equal(persisted.chain[0].model, 'gpt-5.5');
    assert.equal(persisted.default.provider_type, 'openai');
    assert.deepEqual(persisted.chain.map((route) => route.id), ['openai-default', 'ollama-local'], 'moved to position 1; nothing else changed');

    const changedDefault = handleLocalModelOwnerWrite('/api/memda/setup/default-provider', {
      method: 'POST',
      body: {
        type: 'ollama',
        requested_model: 'gemma4:e4b',
        target_model: 'gemma4:e4b',
      },
    });
    assert.equal(changedDefault.ok, true);
    persisted = getPersistedRoutingPolicy({ brain });
    assert.equal(persisted.chain[0].provider_type, 'ollama');
    assert.equal(persisted.chain[0].model, 'gemma4:e4b');
    assert.equal(persisted.default.provider_type, 'ollama');
  } finally {
    if (oldProvider === undefined) delete process.env.MEMDA_PROVIDER;
    else process.env.MEMDA_PROVIDER = oldProvider;
    if (oldModel === undefined) delete process.env.MEMDA_MODEL;
    else process.env.MEMDA_MODEL = oldModel;
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('setup provider owner write clears stale Portkey headers on direct provider rows', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    brain.saveSetupProvider({
      id: 'zai-default',
      name: 'Z.AI',
      type: 'zai',
      apiKeyEncrypted: 'unit-zai-direct-key',
      customHeaders: JSON.stringify({ 'x-portkey-api-key': 'unit-portkey-key' }),
      enabled: true,
      registerModel: false,
    });

    const savedProvider = handleLocalModelOwnerWrite('/api/memda/setup/provider', {
      method: 'POST',
      body: {
        type: 'zai',
        model: 'glm-5.2',
      },
    });

    assert.equal(savedProvider.ok, true);
    const provider = brain.getModelProviderWithKey('zai-default');
    assert.equal(provider.api_key_encrypted, 'unit-zai-direct-key');
    assert.equal(provider.custom_headers, null);
    assert.equal(provider.base_url, null);
    assert.equal(provider.auth_method, 'api_key');
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin coding catalog returns model-centric rows without live probes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    brain.upsertModelProvider({
      id: 'anthropic-default',
      name: 'Anthropic',
      type: 'anthropic',
      authMethod: 'oauth_proxy',
      enabled: 1,
    });
    brain.upsertModelProvider({
      id: 'anthropic-portkey-prod',
      name: 'Anthropic via Portkey',
      type: 'anthropic',
      baseUrl: 'https://api.portkey.ai',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-config': 'cfg-test' }),
      enabled: 1,
    });
    brain.setProviderRoutePolicy({ type: 'anthropic', policy: 'portkey' });
    brain.upsertModelRegistryEntry({
      id: 'anthropic-default:claude-sonnet-4-6',
      providerId: 'anthropic-default',
      modelId: 'claude-sonnet-4-6',
      displayName: 'Claude Sonnet 4.6',
      capabilities: ['code', 'vision'],
      enabled: 1,
    });
    brain.upsertModelRegistryEntry({
      id: 'anthropic-portkey-prod:claude-sonnet-4-6',
      providerId: 'anthropic-portkey-prod',
      modelId: 'claude-sonnet-4-6',
      displayName: 'Claude Sonnet 4.6',
      capabilities: { chat: true, tools: true, code: true },
      enabled: 1,
    });

    const result = await dispatch('/api/models/coding-catalog?page_size=500', 'GET');
    assert.equal(result.status, 200);
    assert.equal(result.body.source, 'catalog');
    assert.equal(result.body.models.length, 1);
    assert.equal(result.body.models[0].model_id, 'claude-sonnet-4-6');
    assert.equal(result.body.models[0].provider_type, 'anthropic');
    assert.equal(result.body.models[0].route_mode, 'policy');
    assert.equal(result.body.models[0].route_provider_id, 'anthropic-portkey-prod');
    assert.equal(result.body.models[0].route_connection_kind, 'portkey');
    assert.equal(result.body.models[0].preferred_registry_id, 'anthropic-portkey-prod:claude-sonnet-4-6');
    assert.equal(result.body.models[0].routes.length, 2);

    const paged = await dispatch('/api/models/coding-catalog?page_size=10', 'GET');
    assert.equal(paged.status, 200);
    assert.equal(paged.body.total_size, 1);
    assert.equal(paged.body.next_page_token, '');
    assert.equal(paged.body.models[0].routes.length, 2);
    assert.equal(paged.body.counts.configured_routes, 2);
    assert.equal((await dispatch('/api/models/coding-catalog?page_size=0', 'GET')).status, 400);

    // page_size / page_token shape and filter binding are refused BEFORE the catalog is built.
    const catalogModule = require('../llm/model-catalog');
    const realBuild = catalogModule.buildSessionModelCatalog;
    let builds = 0;
    catalogModule.buildSessionModelCatalog = (...args) => { builds += 1; return realBuild(...args); };
    try {
      const badSize = await dispatch('/api/models/coding-catalog?page_size=abc', 'GET');
      assert.equal(badSize.status, 400);
      assert.equal(badSize.body.code, 'invalid_page_size');
      const { encodePageToken } = require('../lib/paged-list');
      const foreign = await dispatch(`/api/models/coding-catalog?page_size=5&page_token=${encodePageToken('x', { route: 'pricing' })}`, 'GET');
      assert.equal(foreign.status, 400);
      assert.equal(foreign.body.code, 'invalid_page_token');
      const tokenOnly = await dispatch('/api/models/coding-catalog?page_token=abc', 'GET');
      assert.equal(tokenOnly.status, 400);
      assert.equal(builds, 0, 'the catalog builder is not called for a malformed page request');
      assert.equal((await dispatch('/api/models/coding-catalog?page_size=10', 'GET')).status, 200);
      assert.equal(builds, 1);
    } finally {
      catalogModule.buildSessionModelCatalog = realBuild;
    }
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// One coding-catalog build per walk.
// A tokenless request builds once under a per-key singleflight and pins a
// snapshot; the page tokens it emits name that snapshot, and later pages of
// the same walk slice it with no rebuild. An unknown/expired/mismatched
// snapshot answers the existing 400 invalid_page_token (the browser client
// already re-walks once on it).
// ---------------------------------------------------------------------------

// Seeds ≥25 coding models across two providers so page_size=10 gives a
// 3-page walk. `modelId(n)` names must be coding-capable families or the
// builder drops them as non-coding.
function seedCodingCatalogFixture() {
  brain.upsertModelProvider({ id: 'openai-default', name: 'OpenAI', type: 'openai', enabled: 1 });
  brain.upsertModelProvider({ id: 'zai-default', name: 'Z.AI', type: 'zai', apiKeyEncrypted: 'unit-zai-key', enabled: 1 });
  for (let i = 0; i < 15; i++) {
    brain.upsertModelRegistryEntry({
      id: `openai-default:gpt-fixture-${String(i).padStart(2, '0')}`,
      providerId: 'openai-default',
      modelId: `gpt-fixture-${String(i).padStart(2, '0')}`,
      displayName: `GPT Fixture ${i}`,
      capabilities: ['chat', 'tools'],
      enabled: 1,
    });
  }
  for (let i = 0; i < 12; i++) {
    brain.upsertModelRegistryEntry({
      id: `zai-default:glm-fixture-${String(i).padStart(2, '0')}`,
      providerId: 'zai-default',
      modelId: `glm-fixture-${String(i).padStart(2, '0')}`,
      displayName: `GLM Fixture ${i}`,
      capabilities: ['chat', 'tools'],
      enabled: 1,
    });
  }
}

function withBuildCounter(fn) {
  const catalogModule = require('../llm/model-catalog');
  const realBuild = catalogModule.buildSessionModelCatalog;
  let builds = 0;
  catalogModule.buildSessionModelCatalog = (...args) => { builds += 1; return realBuild(...args); };
  return Promise.resolve()
    .then(fn)
    .finally(() => { catalogModule.buildSessionModelCatalog = realBuild; })
    .then((value) => ({ value, builds }));
}

// The snapshot store is module-level in the handler process; each test starts
// from an empty store so a prior test's snapshot can never be sliced here.
function resetCodingCatalogStore() {
  require('../http/model-admin')._test.resetCodingCatalogSnapshots();
}

test('a full multi-page coding-catalog walk calls the build exactly once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    resetCodingCatalogStore();
    seedCodingCatalogFixture();
    const { value: walk, builds } = await withBuildCounter(async () => {
      const models = [];
      let token = '';
      let pages = 0;
      do {
        const page = await dispatch(`/api/models/coding-catalog?page_size=10${token ? `&page_token=${encodeURIComponent(token)}` : ''}`, 'GET');
        assert.equal(page.status, 200);
        models.push(...page.body.models);
        token = page.body.next_page_token;
        pages += 1;
      } while (token);
      return { models, pages };
    });
    assert.ok(walk.pages >= 3, `page_size=10 over 27 models must give at least 3 pages, got ${walk.pages}`);
    assert.equal(walk.models.length, 27, 'the walk sees every model exactly once');
    assert.equal(new Set(walk.models.map((model) => model.catalog_id)).size, 27, 'no model repeats across pages');
    assert.equal(builds, 1, `a ${walk.pages}-page walk must call the catalog builder exactly once, got ${builds}`);
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('two concurrent tokenless requests trigger exactly one build and page the SAME snapshot', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    resetCodingCatalogStore();
    seedCodingCatalogFixture();
    const { value: pages, builds } = await withBuildCounter(async () => {
      const [first, second] = await Promise.all([
        dispatch('/api/models/coding-catalog?page_size=10', 'GET'),
        dispatch('/api/models/coding-catalog?page_size=10', 'GET'),
      ]);
      return [first, second];
    });
    for (const page of pages) {
      assert.equal(page.status, 200);
      assert.equal(page.body.total_size, 27);
    }
    assert.notEqual(pages[0].body.models.length, 0);
    assert.equal(builds, 1, `two concurrent tokenless requests must share one build, got ${builds}`);
    // The singleflight's ONE build pins ONE snapshot, so both
    // joiners' next_page_tokens name the SAME snap — a snap per request would
    // let 3 concurrent picker walks evict each other mid-walk under MAX=4.
    const snaps = pages.map((page) => JSON.parse(Buffer.from(page.body.next_page_token, 'base64url').toString('utf8')).snap);
    for (const snap of snaps) assert.ok(snap, 'each concurrent joiner emits a snap-stamped token');
    assert.equal(snaps[0], snaps[1], 'both concurrent tokenless joiners page the same snapshot');
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('five concurrent tokenless walks share one snapshot and all finish with zero 400s', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    resetCodingCatalogStore();
    seedCodingCatalogFixture();
    const { value: walks, builds } = await withBuildCounter(async () => {
      // Five walks open at once (CTM lead-options + Lead tab + Delegate tab +
      // phone + one more): every tokenless start joins the singleflight.
      const starts = await Promise.all(Array.from({ length: 5 }, () => dispatch('/api/models/coding-catalog?page_size=10', 'GET')));
      for (const start of starts) {
        assert.equal(start.status, 200, `every concurrent start must succeed: ${JSON.stringify(start.body)}`);
      }
      const follow = async (start) => {
        const models = [...start.body.models];
        let token = start.body.next_page_token;
        let bad = 0;
        while (token) {
          const next = await dispatch(`/api/models/coding-catalog?page_size=10&page_token=${encodeURIComponent(token)}`, 'GET');
          if (next.status !== 200) { bad += 1; break; }
          models.push(...next.body.models);
          token = next.body.next_page_token;
        }
        return { models, bad, snap: JSON.parse(Buffer.from(start.body.next_page_token, 'base64url').toString('utf8')).snap };
      };
      return Promise.all(starts.map(follow));
    });
    assert.equal(builds, 1, `five concurrent tokenless walks must share one build, got ${builds}`);
    for (const walk of walks) {
      assert.equal(walk.bad, 0, 'a shared-snapshot walk never hits a 400 mid-walk');
      assert.equal(walk.models.length, 27, 'each of the five walks sees every model');
      assert.ok(walk.snap);
    }
    assert.equal(new Set(walks.map((walk) => walk.snap)).size, 1, 'all five walks page the same snapshot');
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unknown or expired snapshot token returns 400 invalid_page_token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  const { setCatalogSnapshotClock, resetCodingCatalogSnapshots } = require('../http/model-admin')._test;
  try {
    resetCodingCatalogStore();
    seedCodingCatalogFixture();
    // An unknown snap id (never issued, or evicted) is a 400.
    const { encodePageToken } = require('../lib/paged-list');
    const filter = { route: 'coding-catalog', provider_id: '', live: false };
    const unknownToken = encodePageToken('gpt-fixture-00', filter);
    const stamped = JSON.parse(Buffer.from(unknownToken, 'base64url').toString('utf8'));
    const unknown = await dispatch(`/api/models/coding-catalog?page_size=10&page_token=${encodeURIComponent(Buffer.from(JSON.stringify({ ...stamped, snap: '11111111-1111-4111-8111-111111111111' })).toString('base64url'))}`, 'GET');
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.code, 'invalid_page_token');
    assert.equal(unknown.body.error, 'catalog snapshot expired');

    // A snapshot past the TTL is a 400 too. Fake clock: advance 60_001 ms
    // between the first page and the replay, deterministically.
    let fakeNow = 1_700_000_000_000;
    setCatalogSnapshotClock(() => fakeNow);
    const first = await dispatch('/api/models/coding-catalog?page_size=10', 'GET');
    assert.equal(first.status, 200);
    assert.ok(first.body.next_page_token, 'the fixture pages');
    fakeNow += 60_001;
    const expired = await dispatch(`/api/models/coding-catalog?page_size=10&page_token=${encodeURIComponent(first.body.next_page_token)}`, 'GET');
    assert.equal(expired.status, 400);
    assert.equal(expired.body.code, 'invalid_page_token');
    assert.equal(expired.body.error, 'catalog snapshot expired');
  } finally {
    resetCodingCatalogSnapshots();
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('provider_id- and live-filtered walks never slice an unfiltered snapshot', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    resetCodingCatalogStore();
    seedCodingCatalogFixture();
    // An unfiltered walk pins a snapshot; replaying its token with a
    // provider_id filter (different key) is a 400, never a slice.
    const unfiltered = await dispatch('/api/models/coding-catalog?page_size=10', 'GET');
    assert.equal(unfiltered.status, 200);
    assert.ok(unfiltered.body.next_page_token);
    const filteredReplay = await dispatch(`/api/models/coding-catalog?page_size=10&provider_id=zai-default&page_token=${encodeURIComponent(unfiltered.body.next_page_token)}`, 'GET');
    assert.equal(filteredReplay.status, 400);
    assert.equal(filteredReplay.body.code, 'invalid_page_token');

    // Same for live=1: a filtered walk starts its own snapshot and its own
    // token names it; the unfiltered token names the other key.
    const liveReplay = await dispatch(`/api/models/coding-catalog?page_size=10&live=1&page_token=${encodeURIComponent(unfiltered.body.next_page_token)}`, 'GET');
    assert.equal(liveReplay.status, 400);
    assert.equal(liveReplay.body.code, 'invalid_page_token');

    // A same-key walk still pages: the filtered snapshot serves its own tokens.
    const filtered = await dispatch('/api/models/coding-catalog?page_size=10&provider_id=zai-default', 'GET');
    assert.equal(filtered.status, 200);
    assert.equal(filtered.body.total_size, 12);
    if (filtered.body.next_page_token) {
      const page2 = await dispatch(`/api/models/coding-catalog?page_size=10&provider_id=zai-default&page_token=${encodeURIComponent(filtered.body.next_page_token)}`, 'GET');
      assert.equal(page2.status, 200);
      assert.equal(page2.body.models.length, 2);
    }
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('every next_page_token carries the walk snapshot id and a page carries no cross-snapshot leak', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    resetCodingCatalogStore();
    seedCodingCatalogFixture();
    const first = await dispatch('/api/models/coding-catalog?page_size=10', 'GET');
    assert.equal(first.status, 200);
    const token = first.body.next_page_token;
    assert.ok(token);
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    assert.ok(typeof parsed.snap === 'string' && parsed.snap.length > 0, 'the token carries a snapshot id');
    assert.equal(parsed.v, 1);
    // The route-binding hash `f` is exactly the old one: a token the
    // primitive encodes for the same filter carries the same hash.
    const { encodePageToken } = require('../lib/paged-list');
    const reference = JSON.parse(Buffer.from(encodePageToken('x', { route: 'coding-catalog', provider_id: '', live: false }), 'base64url').toString('utf8'));
    assert.equal(parsed.f, reference.f);
    // Two independent tokenless walks get two different snapshot ids.
    const second = await dispatch('/api/models/coding-catalog?page_size=10', 'GET');
    const parsedSecond = JSON.parse(Buffer.from(second.body.next_page_token, 'base64url').toString('utf8'));
    assert.notEqual(parsed.snap, parsedSecond.snap);
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('LRU bounds the store — an unpaged snapshot is evicted by 4 newer builds; paging refreshes recency', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    resetCodingCatalogStore();
    seedCodingCatalogFixture();

    // Case 1: an untouched (never paged again) snapshot is the oldest entry,
    // so 4 newer builds evict it and its token answers the 400 re-walk.
    const first = await dispatch('/api/models/coding-catalog?page_size=10', 'GET');
    assert.equal(first.status, 200);
    const firstToken = first.body.next_page_token;
    for (let i = 0; i < 4; i++) {
      const newer = await dispatch('/api/models/coding-catalog?page_size=10', 'GET');
      assert.equal(newer.status, 200);
    }
    const evicted = await dispatch(`/api/models/coding-catalog?page_size=10&page_token=${encodeURIComponent(firstToken)}`, 'GET');
    assert.equal(evicted.status, 400, 'LRU still bounds memory: the never-paged snapshot was evicted');
    assert.equal(evicted.body.code, 'invalid_page_token');

    // Case 2: a snapshot whose walk is still paging is refreshed to
    // most-recently-used on each slice, so when its last slice is newer than
    // the oldest of the newer builds it is among the 4 most recently used and
    // survives builds that would otherwise evict it. Interleave: build active,
    // one newer build, THEN slice active (its touch passes that build), then
    // three more newer builds — active is now MRU-ordered ahead of the first
    // newer build, so the LRU victim is that build, not active.
    resetCodingCatalogStore();
    const active = await dispatch('/api/models/coding-catalog?page_size=10', 'GET');
    assert.equal(active.status, 200);
    const newerA = await dispatch('/api/models/coding-catalog?page_size=10', 'GET');
    assert.equal(newerA.status, 200);
    // A slice of the active walk: refreshes recency (its `at` still counts
    // from build time for the TTL — only the LRU order moves).
    const activePage2 = await dispatch(`/api/models/coding-catalog?page_size=10&page_token=${encodeURIComponent(active.body.next_page_token)}`, 'GET');
    assert.equal(activePage2.status, 200);
    const activePage2Token = activePage2.body.next_page_token;
    assert.ok(activePage2Token, 'the 27-model fixture still has a page 3');
    for (let i = 0; i < 3; i++) {
      const newer = await dispatch('/api/models/coding-catalog?page_size=10', 'GET');
      assert.equal(newer.status, 200);
    }
    const survives = await dispatch(`/api/models/coding-catalog?page_size=10&page_token=${encodeURIComponent(activePage2Token)}`, 'GET');
    assert.equal(survives.status, 200, 'the actively paged snapshot is among the 4 most recently used: 4 newer builds evicted the untouched one, not it');
    assert.equal(survives.body.models.length, 7, 'page 3 serves the remaining 7 of 27 models');
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin scorecard accepts all-time range', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    brain.upsertModelProvider({ id: 'openai-default', name: 'OpenAI', type: 'openai' });
    brain.upsertModelRegistryEntry({
      id: 'openai-default:gpt-fixture',
      providerId: 'openai-default',
      modelId: 'gpt-fixture',
      displayName: 'GPT Fixture',
      capabilities: ['chat'],
    });
    const oldId = brain.insertModelEvaluation({
      modelRegistryId: 'openai-default:gpt-fixture',
      taskType: 'chat',
      qualityScore: 0.2,
      latencyMs: 2000,
      wasSelected: false,
    });
    brain.getDb().prepare('UPDATE model_evaluations SET created_at = ? WHERE id = ?')
      .run('2020-01-02T00:00:00.000Z', oldId);
    brain.insertModelEvaluation({
      modelRegistryId: 'openai-default:gpt-fixture',
      taskType: 'chat',
      qualityScore: 0.8,
      latencyMs: 1000,
      wasSelected: true,
    });

    const scorecard = await dispatch('/api/models/scorecard?days=all', 'GET');
    assert.equal(scorecard.status, 200);
    const model = scorecard.body.scorecard.find((item) => item.id === 'openai-default:gpt-fixture');
    assert.equal(model.stats.total_evals, 2);
    assert.equal(scorecard.body.benchmarkCoverage.days, null);

    const timeline = await dispatch('/api/models/scorecard/timeline?model_id=openai-default%3Agpt-fixture&days=all', 'GET');
    assert.equal(timeline.status, 200);
    assert.ok(timeline.body.timeline.some((row) => row.day === '2020-01-02' && row.evals === 1));
    assert.equal(timeline.body.timeline.reduce((sum, row) => sum + row.evals, 0), 2);
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin exposes model usage ledger entries and summaries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    brain.upsertModelProvider({ id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek' });
    brain.upsertModelRegistryEntry({
      id: 'deepseek-default:deepseek-chat',
      providerId: 'deepseek-default',
      modelId: 'deepseek-chat',
      displayName: 'DeepSeek Chat',
      capabilities: ['chat'],
      costPer1mInput: 0.14,
      costPer1mOutput: 0.28,
    });
    brain.recordModelUsage({
      source: 'route-test',
      occurredAt: '2026-06-01T10:00:00.000Z',
      sessionId: 'session-route',
      providerType: 'deepseek',
      modelId: 'deepseek-chat',
      requestId: 'resp-route-1',
      usage: { input: 1000, output: 500 },
    });

    const result = await dispatch('/api/models/usage-ledger?source=route-test&provider=deepseek&limit=5', 'GET');
    assert.equal(result.status, 200);
    assert.equal(result.body.entries.length, 1);
    assert.equal(result.body.entries[0].session_id, 'session-route');
    assert.equal(result.body.entries[0].provider_type, 'deepseek');
    assert.equal(result.body.entries[0].model_registry_id, 'deepseek-default:deepseek-chat');
    assert.equal(result.body.summary.length, 1);
    assert.equal(result.body.summary[0].day, '2026-06-01');
    assert.equal(result.body.summary[0].calls, 1);
    assert.equal(result.body.summary[0].total_tokens, 1500);
    assert.equal(result.body.summary[0].missing_cost_rows, 0);
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin test-connection uses saved instance custom headers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  let capturedHeaders = null;
  const server = http.createServer((req, res) => {
    capturedHeaders = req.headers;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-5.5', object: 'model' }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    brain.upsertModelProvider({
      id: 'openai-portkey-prod',
      name: 'OpenAI via Portkey',
      type: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKeyEncrypted: 'unit-live-openai-key',
      customHeaders: JSON.stringify({ 'x-portkey-config': 'cfg-prod' }),
      enabled: 1,
    });

    const result = await dispatch('/api/models/test-connection', 'POST', {
      instance_id: 'openai-portkey-prod',
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, true);
    assert.equal(capturedHeaders['x-portkey-config'], 'cfg-prod');
  } finally {
    server.close();
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin test-connection uses Ollama native probe for keyless local provider', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      seen.push({ url: req.url, body: body ? JSON.parse(body) : null });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/api/tags') {
        res.end(JSON.stringify({ models: [{ name: 'gemma4:e4b', size: 1000 }] }));
      } else if (req.url === '/api/ps') {
        res.end(JSON.stringify({ models: [{ name: 'gemma4:e4b', context_length: 16384 }] }));
      } else if (req.url === '/api/chat') {
        res.end(JSON.stringify({
          message: { content: 'OK' },
          total_duration: 5_000_000,
          load_duration: 1_000_000,
          eval_count: 1,
        }));
      } else {
        res.end(JSON.stringify({}));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    brain.upsertModelProvider({
      id: 'ollama-local',
      name: 'Ollama Local',
      type: 'ollama',
      baseUrl: `http://127.0.0.1:${port}`,
      enabled: 1,
    });

    const result = await dispatch('/api/models/test-connection', 'POST', {
      instance_id: 'ollama-local',
      model: 'gemma4:e4b',
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, true);
    assert.equal(result.body.probe.provider, 'ollama');
    assert.equal(result.body.probe.model, 'gemma4:e4b');
    assert.deepEqual(seen.map((r) => r.url), ['/api/tags', '/api/ps', '/api/chat']);
    assert.equal(seen.find((r) => r.url === '/api/chat').body.keep_alive, '5m');
  } finally {
    server.close();
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin exposes Portkey gateway summary and route policy updates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    const gatewayId = seedPortkeyGateway({});
    const rowId = seedPortkeyIntegration({
      gatewayId,
      slug: 'openai-prod',
      type: 'openai',
      models: ['gpt-6-preview'],
      lastSuccessAt: new Date().toISOString(),
    });

    const policy = await dispatch('/api/models/provider-route-policy', 'POST', {
      type: 'openai',
      policy: 'portkey',
    });
    assert.equal(policy.status, 200);
    assert.equal(policy.body.policy, 'portkey');

    const providers = await dispatch('/api/models/providers', 'GET');
    const integrationProvider = providers.body.providers.find((p) => p.id === rowId);
    assert.equal(integrationProvider.connection_kind, 'portkey');
    assert.equal(integrationProvider.route_policy, 'portkey');
    assert.equal(integrationProvider.custom_headers, undefined);
    assert.equal(integrationProvider.api_key_encrypted, undefined);

    // One card per gateway credential row, `connected` from a
    // recent last_success_at, integrations keyed by row_id/slug — never the
    // old "sum catalog+live, connected = a row exists" aggregate.
    const gateways = await dispatch('/api/models/gateways', 'GET');
    assert.equal(gateways.status, 200);
    assert.equal(gateways.body.gateways.length, 1);
    const gw = gateways.body.gateways[0];
    assert.equal(gw.id, gatewayId);
    assert.equal(gw.connected, true);
    assert.equal(gw.needs_data_plane_url, false);
    assert.equal(gw.gateway_model_count, 1);
    assert.equal(JSON.stringify(gw).includes('catalog_model_count'), false);
    assert.equal(gw.integrations.length, 1);
    assert.equal(gw.integrations[0].row_id, rowId);
    assert.equal(gw.integrations[0].slug, 'openai-prod');
    assert.equal(gw.integrations[0].type, 'openai');
    assert.equal(gw.integrations[0].gateway_model_count, 1);
    assert.equal(gw.integrations[0].route_policy, 'portkey');
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin saves one Portkey gateway config across provider routes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    // A virtual key names an integration, never the credential.
    // configId has no home in the new model (a separate feature owns config-based
    // routing) — it is simply not converted anywhere.
    const saved = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'prod',
      apiKey: 'unit-portkey-key',
      baseUrl: 'https://api.portkey.ai/v1',
      configId: 'pcfg-prod',
      virtualKey: 'vk-prod',
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.gateway, 'portkey');
    assert.equal(saved.body.provider.id, 'portkey-gateway-prod');
    assert.equal(saved.body.provider.type, 'portkey_gateway');
    assert.equal(JSON.stringify(saved.body).includes('unit-portkey-key'), false);

    const providers = brain.listModelProviders()
      .map((provider) => brain.getModelProviderWithKey(provider.id))
      .filter(Boolean);
    // Exactly one bare credential row plus one integration row for the
    // virtual-key-derived slug.
    assert.equal(providers.length, 2);
    const gateway = providers.find((row) => row.id === 'portkey-gateway-prod');
    assert.equal(gateway.type, 'portkey_gateway');
    assert.equal(gateway.base_url, 'https://api.portkey.ai/v1');
    assert.equal(gateway.api_key_encrypted, 'unit-portkey-key');
    const gatewayHeaders = JSON.parse(gateway.custom_headers);
    assert.equal(gatewayHeaders['x-portkey-provider'], undefined);
    assert.equal(gatewayHeaders['x-portkey-virtual-key'], undefined);
    assert.equal(gatewayHeaders['x-portkey-config'], undefined);

    const integrationId = portkeyIntegrationRowId('portkey-gateway-prod', 'vk-prod');
    const integration = providers.find((row) => row.id === integrationId);
    assert.ok(integration, 'expected one integration row for the vk-prod slug');
    const integrationHeaderMap = JSON.parse(integration.custom_headers);
    assert.equal(integrationHeaderMap['x-portkey-provider'], '@vk-prod');
    assert.equal(integration.api_key_encrypted, 'unit-portkey-key');
  } finally {
    // The create above kicks a host resolution that outlives the
    // request — let it finish before the DB it writes to goes away.
    await drainResolutions();
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A plugin-detected credential is no longer a
// silent seed for upsertPortkeyGateway — detect-keys relabels it as a detected
// candidate, the generic /api/models/gateways/import/:detectorId POST is the only
// way its contents are consumed (server-side, key never in the response), and a body
// with no apiKey (even the old 'example-gateway-claude-auth-headers' marker) is rejected.
test('model admin treats a plugin-detected credential as a read-only import, never a silent gateway seed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  const oldHome = process.env.HOME;
  const oldPortkeyKey = process.env.PORTKEY_API_KEY;
  const oldAnthropicEnv = {};
  for (const key of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS_B64', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']) {
    oldAnthropicEnv[key] = process.env[key];
  }
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  process.env.HOME = dir;
  process.env.PORTKEY_API_KEY = '';
  for (const key of Object.keys(oldAnthropicEnv)) delete process.env[key];
  try {
    // Relabeled detection entry, no header booleans, no auto-apply.
    const detected = await dispatch('/api/models/detect-keys', 'GET');
    // The fixture plugin's detector (registered by this file) names the entry: detector:<id>.
    const row = detected.body.gateways.find((item) => String(item.source).startsWith('detector:'));
    assert.ok(row, 'expected the fixture plugin detector entry');
    assert.equal(row.canAutoConfigure, false);
    assert.equal(row.hasProvider, undefined);
    assert.equal(row.hasVirtualKey, undefined);
    assert.equal(row.apiKeyMasked, '\u2022\u2022\u2022\u2022-key');
    const detectedText = JSON.stringify(detected.body);
    assert.equal(detectedText.includes('pk-unit-example-key'), false);
    assert.equal(detectedText.includes('vk-unit-example'), false);
    assert.equal(detectedText.includes('@anthropic-prod'), false);

    // The detected credential is read and written server-side
    // by ONE POST on the generic :detectorId route — the key never round-trips.
    const imported = await dispatch('/api/models/gateways/import/example-gateway', 'POST');
    assert.equal(imported.status, 200);
    assert.equal(imported.body.gateway && imported.body.gateway.id, 'portkey-gateway-example-gateway');
    const importedText = JSON.stringify(imported.body);
    assert.equal(importedText.includes('pk-unit-example-key'), false, 'the response must never contain the fixture key');
    assert.equal(importedText.includes('vk-unit-example'), false, 'the response must never contain the virtual key');

    // Exactly one credential row, plus the one integration row the fixture's
    // 'x-portkey-provider: @anthropic-prod' header creates through the same
    // create/update path the "Add Portkey gateway" POST uses.
    const rowsAfterFirst = brain.listModelProviders();
    assert.equal(rowsAfterFirst.filter((row) => row.type === 'portkey_gateway').length, 1);
    assert.equal(rowsAfterFirst.length, 2, 'the credential row plus the @anthropic-prod integration row it seeds');

    // A second POST updates the same row rather than duplicating it.
    const importedAgain = await dispatch('/api/models/gateways/import/example-gateway', 'POST');
    assert.equal(importedAgain.status, 200);
    assert.equal(importedAgain.body.gateway && importedAgain.body.gateway.id, 'portkey-gateway-example-gateway');
    const rowsAfterSecond = brain.listModelProviders();
    assert.equal(rowsAfterSecond.filter((row) => row.type === 'portkey_gateway').length, 1, 'no second gateway row');
    assert.equal(rowsAfterSecond.length, 2, 'no duplicate integration row either');

    // The old read-only GET route is gone — an unknown route, 404 like any other.
    const oldRoute = await dispatch('/api/models/gateways/portkey/import-claude-code', 'GET');
    assert.equal(oldRoute.status, 404);

    // The old source marker with no apiKey no longer resolves from the
    // detected-auth-headers file — it is simply rejected as a missing credential.
    const saved = await dispatch('/api/models/gateways/portkey', 'POST', {
      source: 'example-gateway-claude-auth-headers',
      label: 'example dev',
      baseUrl: 'https://api.portkey.ai/v1',
    });
    assert.equal(saved.status, 400);
    assert.match(saved.body.error, /Portkey API key required/);
    assert.equal(brain.listModelProviders().length, 2, 'the rejected POST writes nothing on top of the import above');
  } finally {
    process.env.HOME = oldHome;
    if (oldPortkeyKey === undefined) delete process.env.PORTKEY_API_KEY;
    else process.env.PORTKEY_API_KEY = oldPortkeyKey;
    for (const [key, value] of Object.entries(oldAnthropicEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    // The import POST above kicks a host resolution that outlives the request —
    // let it finish before the DB it writes to goes away.
    await drainResolutions();
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin ranks user-configured providers before Portkey catalog-only providers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    brain.upsertModelProvider({
      id: 'ai21-portkey-catalog-prod',
      name: 'AI21 via Portkey catalog (prod)',
      type: 'ai21',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      enabled: 1,
    });
    brain.upsertModelRegistryEntry({
      id: 'ai21-portkey-catalog-prod:@ai21/jamba-mini',
      providerId: 'ai21-portkey-catalog-prod',
      modelId: '@ai21/jamba-mini',
      displayName: 'jamba-mini',
      capabilities: ['chat'],
      source: 'portkey_catalog',
      gatewayType: 'portkey',
      verificationStatus: 'catalog',
    });
    brain.upsertModelProvider({
      id: 'anthropic-default',
      name: 'Anthropic',
      type: 'anthropic',
      apiKeyEncrypted: 'unit-anthropic-key',
      enabled: 1,
    });

    const providers = await dispatch('/api/models/providers', 'GET');
    assert.equal(providers.status, 200);
    assert.deepEqual(
      providers.body.providers.map((provider) => provider.id),
      ['anthropic-default', 'ai21-portkey-catalog-prod']
    );
    const anthropic = providers.body.providers.find((provider) => provider.id === 'anthropic-default');
    const catalog = providers.body.providers.find((provider) => provider.id === 'ai21-portkey-catalog-prod');
    assert.equal(anthropic.is_catalog, false);
    assert.equal(anthropic.catalog_only, false);
    assert.equal(catalog.is_catalog, true);
    assert.equal(catalog.catalog_only, true);
    assert.equal(catalog.connection_source, 'portkey_catalog');
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin lists multiple integrations under one gateway with independent model counts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    const gatewayId = seedPortkeyGateway({});
    const workingRowId = seedPortkeyIntegration({
      gatewayId,
      slug: 'openai-prod',
      type: 'openai',
      models: ['gpt-6-preview'],
      lastSuccessAt: new Date().toISOString(),
    });
    const blockedRowId = seedPortkeyIntegration({
      gatewayId,
      slug: 'openai-blocked',
      type: 'openai',
      lastError: 'Portkey models request failed (403): Portkey Error: Forbidden',
    });

    const gateways = await dispatch('/api/models/gateways', 'GET');
    assert.equal(gateways.status, 200);
    const gw = gateways.body.gateways[0];
    assert.equal(gw.integrations.length, 2);
    const working = gw.integrations.find((item) => item.row_id === workingRowId);
    const blocked = gw.integrations.find((item) => item.row_id === blockedRowId);
    assert.equal(working.gateway_model_count, 1);
    assert.equal(blocked.gateway_model_count, 0);
    assert.match(blocked.last_error, /403/);
    // The gateway-level connected flag reflects the working integration's
    // recent success even though a sibling integration is currently blocked.
    assert.equal(gw.connected, true);
    assert.equal(gw.gateway_model_count, 1);
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin surfaces a per-integration last_error verbatim rather than swallowing it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    const gatewayId = seedPortkeyGateway({});
    seedPortkeyIntegration({
      gatewayId,
      slug: 'fireworks-prod',
      type: 'fireworks-ai',
      lastError: 'Portkey models request failed (403): Portkey Error: Forbidden',
    });

    const gateways = await dispatch('/api/models/gateways', 'GET');
    assert.equal(gateways.status, 200);
    const gw = gateways.body.gateways[0];
    assert.equal(gw.connected, false);
    assert.equal(gw.integrations[0].gateway_model_count, 0);
    assert.match(gw.integrations[0].last_error, /403/);
    assert.equal(JSON.stringify(gw).includes('catalog_model_count'), false);
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin blocks Portkey route policy for unverified gateway providers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    brain.upsertModelProvider({
      id: 'deepseek-portkey-prod',
      name: 'DeepSeek via Portkey',
      type: 'deepseek',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      enabled: 1,
    });

    const policy = await dispatch('/api/models/provider-route-policy', 'POST', {
      type: 'deepseek',
      policy: 'portkey',
    });
    assert.equal(policy.status, 409);
    assert.equal(policy.body.code, 'portkey_provider_not_verified');

    const apply = await dispatch('/api/models/portkey/apply-all', 'POST', {});
    assert.equal(apply.status, 409);
    assert.equal(apply.body.code, 'no_verified_portkey_providers');
    assert.deepEqual(apply.body.provider_types, []);
    assert.deepEqual(apply.body.skipped_provider_types, ['deepseek']);
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin verifies a maker for Portkey only when a source=portkey row exists (catalog-only rows do not count)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    brain.upsertModelProvider({
      id: 'openai-portkey-prod',
      name: 'OpenAI via Portkey',
      type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      enabled: 1,
    });
    brain.upsertModelRegistryEntry({
      id: 'openai-portkey-prod:@openai-prod/gpt-6-preview',
      providerId: 'openai-portkey-prod',
      modelId: '@openai-prod/gpt-6-preview',
      displayName: 'gpt-6-preview',
      capabilities: ['chat'],
      source: 'portkey',
      gatewayType: 'portkey',
    });
    const policy = await dispatch('/api/models/provider-route-policy', 'POST', {
      type: 'openai',
      policy: 'portkey',
    });
    assert.equal(policy.status, 200);
    assert.equal(policy.body.policy, 'portkey');

    // A pricing-catalog-only row does not verify a maker.
    brain.upsertModelProvider({ id: 'anthropic-portkey-prod', name: 'Anthropic via Portkey', type: 'anthropic', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'unit-portkey-key', enabled: 1 });
    brain.upsertModelRegistryEntry({
      id: 'anthropic-portkey-prod:@anthropic-prod/claude-sonnet-4-6', providerId: 'anthropic-portkey-prod', modelId: '@anthropic-prod/claude-sonnet-4-6',
      displayName: 'claude-sonnet-4-6', capabilities: ['chat'], source: 'portkey_catalog', gatewayType: 'portkey',
    });
    const refused = await dispatch('/api/models/provider-route-policy', 'POST', { type: 'anthropic', policy: 'portkey' });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'portkey_provider_not_verified');
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model admin keeps provider settings readable when model_registry is corrupt', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-'));
  const originalListModelsByProvider = brain.listModelsByProvider;
  const originalListModelCountsByProvider = brain.listModelCountsByProvider;
  const originalListModelRegistryPage = brain.listModelRegistryPage;
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    brain.upsertModelProvider({
      id: 'openai-default',
      name: 'OpenAI',
      type: 'openai',
      apiKeyEncrypted: 'sk-test',
      enabled: 1,
    });
    const gatewayId = seedPortkeyGateway({});
    const perplexityRowId = seedPortkeyIntegration({ gatewayId, slug: 'perplexity-prod', type: 'perplexity-ai' });
    brain.upsertModelRegistryEntry({
      id: 'openai-default:gpt-fixture',
      providerId: 'openai-default',
      modelId: 'gpt-fixture',
      displayName: 'GPT Fixture',
      capabilities: ['chat'],
    });

    brain.listModelsByProvider = function patchedListModelsByProvider(providerId) {
      if (providerId === perplexityRowId) {
        const err = new Error('database disk image is malformed');
        err.code = 'SQLITE_CORRUPT';
        throw err;
      }
      return originalListModelsByProvider.call(brain, providerId);
    };
    brain.listModelCountsByProvider = function patchedListModelCountsByProvider() {
      const err = new Error('database disk image is malformed');
      err.code = 'SQLITE_CORRUPT';
      throw err;
    };

    const providers = await dispatch('/api/models/providers', 'GET');
    assert.equal(providers.status, 200);
    assert.equal(providers.body.catalog_status, 'partial');
    assert.equal(providers.body.catalog_unavailable, true);
    assert.equal(providers.body.providers.some((provider) => provider.id === 'openai-default'), true);
    assert.equal(providers.body.providers.some((provider) => provider.id === perplexityRowId), true);
    assert.equal(providers.body.catalog_warnings[0].code, 'model_registry_unavailable');

    // The paged registry read is one keyset query, not a per-provider read: a corrupt
    // page read answers 200 with an empty page and a catalog warning.
    const registry = await dispatch('/api/models/registry?page_size=500', 'GET');
    assert.equal(registry.status, 200);
    assert.equal(registry.body.catalog_status, 'ok');
    assert.equal(registry.body.models.length, 1);
    assert.equal(registry.body.models[0].provider_name, 'OpenAI');
    brain.listModelRegistryPage = () => { throw Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' }); };
    const corruptPage = await dispatch('/api/models/registry?page_size=500', 'GET');
    assert.equal(corruptPage.status, 200);
    assert.equal(corruptPage.body.catalog_status, 'partial');
    assert.deepEqual(corruptPage.body.models, []);
    assert.ok(corruptPage.body.catalog_warnings.some((warning) => warning.where === 'model_registry_page'));
    brain.listModelRegistryPage = originalListModelRegistryPage;

    const gateways = await dispatch('/api/models/gateways', 'GET');
    assert.equal(gateways.status, 200);
    assert.equal(gateways.body.catalog_status, 'partial');
    assert.equal(gateways.body.catalog_warnings.some((warning) => warning.provider_id === perplexityRowId), true);
  } finally {
    brain.listModelsByProvider = originalListModelsByProvider;
    brain.listModelCountsByProvider = originalListModelCountsByProvider;
    brain.listModelRegistryPage = originalListModelRegistryPage;
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The Ollama card's Stop control. It must do BOTH halves or it does not stay stopped: unloading
// alone frees the memory, but the next Memda local turn prewarms the model straight back in.
// So the provider is disabled FIRST, then the memory is reclaimed.
//
// Why this matters at all: a GPU-resident local model sits in unified memory and is
// WIRED — unswappable, uncompressible. A multi-GB model cannot be reclaimed by memory
// pressure alone.
test('local-runtime toggle: stop disables the provider AND unloads the resident models', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-local-runtime-'));
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ url: req.url, body: body ? JSON.parse(body) : null });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/api/ps') {
        return res.end(JSON.stringify({ models: [{ name: 'gemma4:e4b', size: 9_700_000_000, size_vram: 9_700_000_000 }] }));
      }
      if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'gemma4:e4b' }] }));
      return res.end(JSON.stringify({ message: { content: 'ok' } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    brain.upsertModelProvider({
      id: 'ollama-local',
      name: 'Ollama (Local)',
      type: 'ollama',
      baseUrl: `http://127.0.0.1:${port}`,
      enabled: 1,
    });

    // Status surfaces what the runtime is COSTING — the number the UI shows.
    const before = await dispatch('/api/models/local-runtime', 'GET');
    assert.equal(before.status, 200);
    assert.equal(before.body.enabled, true);
    assert.equal(before.body.residentBytes, 9_700_000_000, 'the resident cost is reported');

    // Stop.
    const stopped = await dispatch('/api/models/local-runtime/toggle', 'POST', { enabled: false });
    assert.equal(stopped.status, 200);
    assert.equal(stopped.body.enabled, false);
    assert.equal(stopped.body.freedBytes, 9_700_000_000, 'the memory is reclaimed, not left to the timer');

    const unload = seen.find((r) => r.url === '/api/chat' && r.body && r.body.keep_alive === 0);
    assert.ok(unload, 'an unload (keep_alive: 0) is actually issued to Ollama');
    assert.deepEqual(unload.body.messages, [], 'unload runs no inference — it cannot re-pin the model');

    // The provider is really disabled, so Memda will not prewarm it back in. This is the half that
    // makes "stop" stick, and it is the half a plain unload button would miss.
    const after = await dispatch('/api/models/local-runtime', 'GET');
    assert.equal(after.body.enabled, false, 'stop STAYS stopped');

    // Start puts it back.
    const started = await dispatch('/api/models/local-runtime/toggle', 'POST', { enabled: true });
    assert.equal(started.body.enabled, true);
    assert.equal((await dispatch('/api/models/local-runtime', 'GET')).body.enabled, true);
  } finally {
    server.close();
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('local-runtime status keeps the enabled flag when Ollama is unreachable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-local-runtime-unreachable-'));
  const unavailable = http.createServer();
  await new Promise((resolve) => unavailable.listen(0, '127.0.0.1', resolve));
  const port = unavailable.address().port;
  await new Promise((resolve) => unavailable.close(resolve));

  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    brain.upsertModelProvider({
      id: 'ollama-local-unreachable',
      name: 'Ollama (Local)',
      type: 'ollama',
      baseUrl: `http://127.0.0.1:${port}`,
      enabled: 1,
    });

    const status = await dispatch('/api/models/local-runtime', 'GET');
    assert.equal(status.status, 200);
    assert.equal(status.body.available, false);
    assert.equal(status.body.enabled, true);
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
