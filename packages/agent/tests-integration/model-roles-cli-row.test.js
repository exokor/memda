'use strict';

// A PINNED `model_defaults` row that points at a provider row whose OWN `auth_method` is
// claude_cli / codex_cli must build a CLI client for `completeForRole` — no fallbackFrom — while
// `getProviderAuthMethod(type)` (and therefore the default client) and every role row stay exactly
// as they were. Before the fix `_clientFromRow` built the client from the RAW row type, so an
// `anthropic`/auth_method=claude_cli row got an Anthropic SDK client with no key, the call failed,
// and the fallback chain silently answered (`provider:"codex-cli", fallbackFrom:"anthropic-default"`).
//
// TIER: integration — every test opens a real cloned brain (requires-heavy), matching
// tools/tier-placement-lint.js. CLI clients are faked: NO real `claude`/`codex` process is spawned.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const brain = require('../brain');
const clientMod = require('../llm/client');
const { handleModelAdminApi } = require('../http/model-admin');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const { completeForRole, resolveRoleModel, resolveTaskRowModel, roleForTask } = require('../llm/model-roles');
const {
  _providerRuntimeType, _providerRuntimeConfig, assertProviderRowAuthMethod,
} = require('../llm/provider-runtime-config');

const SUB_ROW = 'anthropic-claude-subscription';
const SUB_REGISTRY = `${SUB_ROW}:claude-opus-5-5`;
const CODEX_ROW = 'openai-codex-subscription';
const CODEX_REGISTRY = `${CODEX_ROW}:gpt-5-codex`;
const DEFAULT_ROW = 'anthropic-default';
const DEFAULT_REGISTRY = `${DEFAULT_ROW}:claude-haiku-4-5-20251001`;
const KV_MODEL = 'claude-haiku-4-5-20251001';

function makeRes() {
  let done;
  const promise = new Promise((resolve) => { done = resolve; });
  return {
    statusCode: 200,
    body: '',
    promise,
    writeHead(status) { this.statusCode = status; },
    end(chunk) { if (chunk) this.body += chunk.toString(); done(); },
  };
}

async function dispatch(method, pathname, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body || {}))]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  const res = makeRes();
  await handleModelAdminApi(req, res, new URL(`http://localhost${pathname}`));
  await res.promise;
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

// Seed through the product's own writers: two anthropic rows (a canonical api_key default and a
// claude_cli subscription row), one openai codex_cli row, the registry rows, a pinned cross-family
// judge row, and the four ROLE rows on the api_key default.
function seed() {
  brain.upsertModelProvider({ id: DEFAULT_ROW, name: 'Anthropic', type: 'anthropic', baseUrl: 'https://api.anthropic.test', apiKeyEncrypted: 'unit-anthropic-key', enabled: 1 });
  brain.upsertModelProvider({ id: SUB_ROW, name: 'Anthropic (Claude CLI subscription)', type: 'anthropic', authMethod: 'claude_cli', enabled: 1 });
  brain.upsertModelProvider({ id: CODEX_ROW, name: 'OpenAI (Codex CLI subscription)', type: 'openai', authMethod: 'codex_cli', enabled: 1 });
  brain.upsertModelRegistryEntry({ id: DEFAULT_REGISTRY, providerId: DEFAULT_ROW, modelId: KV_MODEL, displayName: 'Claude Haiku', capabilities: ['chat'], enabled: 1 });
  brain.upsertModelRegistryEntry({ id: SUB_REGISTRY, providerId: SUB_ROW, modelId: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', capabilities: ['chat'], enabled: 1 });
  brain.upsertModelRegistryEntry({ id: CODEX_REGISTRY, providerId: CODEX_ROW, modelId: 'gpt-5-codex', displayName: 'GPT-5 Codex', capabilities: ['chat'], enabled: 1 });
  for (const role of ['chat', 'coding', 'background', 'judge']) {
    brain.setTaskModelDefault({ taskType: role, modelRegistryId: DEFAULT_REGISTRY });
  }
  brain.setTaskModelDefault({ taskType: 'memory-judge-cross', modelRegistryId: SUB_REGISTRY });
  brain.setKv('memda_provider', 'anthropic');
  brain.setKv('memda_model', KV_MODEL);
}

async function withBrain(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-roles-cli-row-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    seed();
    return await run();
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Replace the `createClient` EXPORT with a fake that records (type, config) and answers in-process.
// `model-roles.js::_clientFromRow` destructures the export on every call, so the pinned-row path
// under test goes through this fake — no real CLI process is spawned.
async function withFakeClients(run) {
  const real = clientMod.createClient;
  const calls = [];
  clientMod.createClient = (type, config = {}) => {
    calls.push({ type, config });
    return {
      type,
      // eslint-disable-next-line no-unused-vars
      chat: async ({ model }) => ({ content: 'READY', model, provider: type, stopReason: 'end_turn' }),
    };
  };
  try {
    return await run(calls);
  } finally {
    clientMod.createClient = real;
  }
}

const completeTask = (task) => completeForRole({
  brain,
  task,
  messages: [{ role: 'user', content: 'Reply with exactly the single word: READY' }],
  maxTokens: 32,
  awaitLedger: false, // fire-and-forget ledger write; the test asserts resolution, not the ledger
});

test('a pinned claude_cli row builds a claude-cli client and does NOT fall back', () => withBrain(() => withFakeClients(async (calls) => {
  const res = await completeTask('memory-judge-cross');
  assert.equal(res.content, 'READY');
  assert.equal(res.fallbackFrom, null, 'the pinned row served — no fallbackFrom');
  assert.equal(calls.length, 1, 'exactly one client was built (the pinned row)');
  assert.equal(calls[0].type, 'claude-cli', 'the row remaps to the CLI runtime type');
  assert.deepEqual(calls[0].config, {}, 'a CLI row is handed the empty CLI config, never apiKey/baseUrl');
  // The row itself is what served, so providerType is the row's own type (pre-existing behaviour).
  assert.equal(res.providerType, 'anthropic');
})));

test('a pinned codex_cli row builds a codex-cli client with no fallbackFrom', () => withBrain(() => withFakeClients(async (calls) => {
  brain.setTaskModelDefault({ taskType: 'memory-judge-cross', modelRegistryId: CODEX_REGISTRY });
  const res = await completeTask('memory-judge-cross');
  assert.equal(res.fallbackFrom, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'codex-cli');
  assert.deepEqual(calls[0].config, {});
})));

test('an api_key row is byte-identical to today (type + registry-shaped config)', () => withBrain(() => withFakeClients(async (calls) => {
  brain.setTaskModelDefault({ taskType: 'memory-judge-cross', modelRegistryId: DEFAULT_REGISTRY });
  const res = await completeTask('memory-judge-cross');
  assert.equal(res.fallbackFrom, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'anthropic', 'an api_key row is NOT remapped');
  assert.deepEqual(calls[0].config, { apiKey: 'unit-anthropic-key', baseUrl: 'https://api.anthropic.test' });
  // The pure helpers agree.
  assert.equal(_providerRuntimeType({ type: 'anthropic', auth_method: 'api_key' }), 'anthropic');
  assert.deepEqual(
    _providerRuntimeConfig({ type: 'anthropic', auth_method: 'api_key', api_key_encrypted: 'k', base_url: 'https://api.anthropic.test' }),
    { apiKey: 'k', baseUrl: 'https://api.anthropic.test' },
  );
})));

test('_providerRuntimeType/_providerRuntimeConfig remap CLI rows and ignore a Portkey gateway row', () => {
  assert.equal(_providerRuntimeType({ type: 'anthropic', auth_method: 'claude_cli' }), 'claude-cli');
  assert.equal(_providerRuntimeType({ type: 'openai', auth_method: 'codex_cli' }), 'codex-cli');
  assert.equal(_providerRuntimeType({ type: 'anthropic', auth_method: 'oauth_proxy' }), 'anthropic');
  assert.deepEqual(_providerRuntimeConfig({ type: 'anthropic', auth_method: 'claude_cli', api_key_encrypted: 'k', base_url: 'https://x' }), {});
  // A per-row Portkey marker beats the type-wide auth_method (llm/portkey.js effectiveAuthMethod).
  assert.equal(_providerRuntimeType({ type: 'anthropic', auth_method: 'claude_cli', base_url: 'https://api.portkey.ai', custom_headers: '{"x-portkey-api-key":"k"}' }), 'anthropic');
});

test('a second anthropic row on claude_cli does NOT move getProviderAuthMethod or the role rows', () => withBrain(() => withFakeClients(async () => {
  // The type-wide setting still comes from the canonical `${type}-default` row.
  assert.equal(brain.getProviderAuthMethod('anthropic'), 'api_key');
  assert.equal(clientMod.getDefaultAuthMethod('anthropic'), 'api_key');
  // The two rows really do differ.
  assert.equal(brain.getModelProvider(SUB_ROW).auth_method, 'claude_cli');
  assert.equal(brain.getModelProvider(DEFAULT_ROW).auth_method, 'api_key');
  // Chat / coding / background / judge resolve exactly as before, and are untouched.
  for (const role of ['chat', 'coding', 'background', 'judge']) {
    assert.equal(roleForTask(role), role);
    const r = resolveRoleModel(brain, { role });
    assert.equal(r.model, KV_MODEL, `${role} still resolves the api_key default model`);
    assert.equal(r.providerId, DEFAULT_ROW);
    assert.equal(r.source, 'role');
  }
  assert.equal(brain.getKv('memda_provider'), 'anthropic');
  assert.equal(brain.getKv('memda_model'), KV_MODEL);
  // The cross-family row is the one pinned to the CLI row.
  const cross = resolveTaskRowModel(brain, 'memory-judge-cross');
  assert.equal(cross.source, 'task');
  assert.equal(cross.providerId, SUB_ROW);
  assert.equal(cross.model, 'claude-opus-5-5');
})));

test('getProviderAuthMethod prefers the canonical `${type}-default` row deterministically', () => withBrain(() => {
  // A third anthropic row that sorts BEFORE `anthropic-default` by id must not win.
  brain.upsertModelProvider({ id: 'anthropic-aaa-subscription', name: 'Anthropic (AAA CLI)', type: 'anthropic', authMethod: 'claude_cli', enabled: 1 });
  assert.equal(brain.getProviderAuthMethod('anthropic'), 'api_key');
  // Re-read after an unrelated write is stable too.
  brain.upsertModelProvider({ id: DEFAULT_ROW, name: 'Anthropic', type: 'anthropic', baseUrl: 'https://api.anthropic.test', apiKeyEncrypted: 'unit-anthropic-key', enabled: 1 });
  assert.equal(brain.getProviderAuthMethod('anthropic'), 'api_key');
}));

test('upsertModelProvider writes a row-scoped auth_method and validates it per type', () => withBrain(() => {
  assert.equal(brain.getModelProvider(SUB_ROW).auth_method, 'claude_cli');
  // null/undefined leaves the stored value untouched (COALESCE) — an unrelated edit keeps claude_cli.
  brain.upsertModelProvider({ id: SUB_ROW, name: 'Anthropic (Claude CLI subscription) renamed', type: 'anthropic', enabled: 1 });
  assert.equal(brain.getModelProvider(SUB_ROW).auth_method, 'claude_cli');
  assert.equal(brain.getModelProvider(SUB_ROW).name, 'Anthropic (Claude CLI subscription) renamed');
  // An explicit switch is honoured.
  brain.upsertModelProvider({ id: SUB_ROW, name: 'Anthropic (Claude CLI subscription)', type: 'anthropic', authMethod: 'api_key', enabled: 1 });
  assert.equal(brain.getModelProvider(SUB_ROW).auth_method, 'api_key');
  // Per-type validation.
  assert.throws(() => brain.upsertModelProvider({ id: 'bad', name: 'Bad', type: 'anthropic', authMethod: 'codex_cli' }), /Invalid authMethod/);
  assert.throws(() => brain.upsertModelProvider({ id: 'bad', name: 'Bad', type: 'deepseek', authMethod: 'claude_cli' }), /Invalid authMethod/);
  assert.equal(assertProviderRowAuthMethod('anthropic', 'claude_cli'), 'claude_cli');
  assert.equal(assertProviderRowAuthMethod('openai', 'codex_cli'), 'codex_cli');
  assert.equal(assertProviderRowAuthMethod('anthropic', null), null);
}));

test('POST /api/models/providers passes auth_method (snake_case) through to the row', () => withBrain(async () => {
  const res = await dispatch('POST', '/api/models/providers', {
    id: 'anthropic-route-sub', name: 'Anthropic (route)', type: 'anthropic', auth_method: 'claude_cli', enabled: true,
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(brain.getModelProvider('anthropic-route-sub').auth_method, 'claude_cli');
  // An invalid method is refused by the writer (400), not written.
  const bad = await dispatch('POST', '/api/models/providers', {
    id: 'anthropic-route-bad', name: 'Anthropic (bad)', type: 'anthropic', auth_method: 'codex_cli', enabled: true,
  });
  assert.equal(bad.status, 400);
  assert.equal(brain.getModelProvider('anthropic-route-bad'), null);
}));
