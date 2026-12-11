'use strict';

// Guards for the bug: setProviderAuthMethod(type, method) used to stamp
// auth_method type-wide (UPDATE ... WHERE type=?), which also relabeled
// Portkey gateway route rows (identified by their own base_url/custom_headers
// Portkey markers). Downstream consumers checked auth_method BEFORE those
// per-row markers, so a gateway row got misclassified as e.g. "Codex CLI" and
// was resolved to the CLI client instead of the Portkey gateway at runtime.
//
// Principle under test: Portkey markers on a row are per-row truth. auth_method
// is a per-provider-TYPE setting and must never re-label or re-route a gateway
// route row.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const {
  connectionKind,
  effectiveAuthMethod,
  isPortkeyRouteRow,
} = require('../llm/portkey');

describe('portkey.js connectionKind precedence', () => {
  it('returns "portkey" for a row with codex_cli auth_method but portkey headers', () => {
    const kind = connectionKind({
      authMethod: 'codex_cli',
      baseUrl: null,
      customHeaders: { 'x-portkey-api-key': 'pk-test' },
    });
    assert.equal(kind, 'portkey');
  });

  it('still returns "codex_cli" for a plain direct row with that auth method', () => {
    const kind = connectionKind({
      authMethod: 'codex_cli',
      baseUrl: null,
      customHeaders: null,
    });
    assert.equal(kind, 'codex_cli');
  });
});

describe('portkey.js effectiveAuthMethod', () => {
  it('downgrades codex_cli to api_key on a gateway route row', () => {
    const row = { auth_method: 'codex_cli', base_url: 'https://api.portkey.ai/v1' };
    assert.equal(isPortkeyRouteRow(row), true);
    assert.equal(effectiveAuthMethod(row), 'api_key');
  });

  it('leaves codex_cli alone on a direct (non-gateway) row', () => {
    const row = { auth_method: 'codex_cli', base_url: null, custom_headers: null };
    assert.equal(isPortkeyRouteRow(row), false);
    assert.equal(effectiveAuthMethod(row), 'codex_cli');
  });

  it('leaves api_key alone on a gateway row (no-op downgrade)', () => {
    const row = { auth_method: 'api_key', base_url: 'https://api.portkey.ai/v1' };
    assert.equal(effectiveAuthMethod(row), 'api_key');
  });
});

describe('client._resolveProviderRowCandidate route isolation', () => {
  it('an openai row with codex_cli auth_method + portkey headers resolves to an openai client, not codex-cli', () => {
    const client = require('../llm/client');
    const candidate = client._internals._resolveProviderRowCandidate({
      id: 'openai-portkey-catalog-example',
      type: 'openai',
      name: 'OpenAI via Portkey',
      enabled: 1,
      auth_method: 'codex_cli',
      base_url: 'https://api.portkey.ai/v1',
      custom_headers: JSON.stringify({ 'x-portkey-api-key': 'pk-test' }),
      api_key_encrypted: 'unit-portkey-key',
    });
    assert.ok(candidate, 'candidate should resolve');
    assert.equal(candidate.type, 'openai');
    assert.equal(candidate.id, 'openai-portkey-catalog-example');
    assert.notEqual(candidate.id, 'codex-cli');
    assert.notEqual(candidate.type, 'codex-cli');
  });

  it('a plain openai row with codex_cli auth_method (no portkey markers) resolves to codex-cli', () => {
    const client = require('../llm/client');
    const candidate = client._internals._resolveProviderRowCandidate({
      id: 'openai-default',
      type: 'openai',
      name: 'OpenAI',
      enabled: 1,
      auth_method: 'codex_cli',
    });
    assert.ok(candidate);
    assert.equal(candidate.type, 'codex-cli');
    assert.equal(candidate.id, 'codex-cli');
  });
});

describe('routing-policy / chat runtime type route isolation', () => {
  it('routing-policy.providerRuntimeType keeps a gateway row as "openai", not "codex-cli"', () => {
    const { _internals } = require('../llm/routing-policy');
    const type = _internals.providerRuntimeType({
      type: 'openai',
      auth_method: 'codex_cli',
      base_url: 'https://api.portkey.ai/v1',
    });
    assert.equal(type, 'openai');
  });

  it('chat._providerRuntimeType keeps a gateway row as "openai", not "codex-cli"', () => {
    const chat = require('../chat.js');
    const type = chat._providerRuntimeType({
      type: 'openai',
      auth_method: 'codex_cli',
      base_url: 'https://api.portkey.ai/v1',
    });
    assert.equal(type, 'openai');
  });
});

describe('brain.setProviderAuthMethod / getProviderAuthMethod route isolation', () => {
  const brain = require('../brain.js');
  let testDir;

  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-portkey-auth-route-'));
    brain.closeDb();
    brain.initDb(path.join(testDir, 'test-brain.db'));

    brain.upsertModelProvider({
      id: 'openai-default',
      name: 'OpenAI',
      type: 'openai',
      apiKeyEncrypted: 'sk-direct-test',
      enabled: 1,
    });
    brain.upsertModelProvider({
      id: 'openai-portkey-catalog-example',
      name: 'OpenAI via Portkey',
      type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-api-key': 'pk-test' }),
      enabled: 1,
    });
  });

  after(() => {
    try { brain.closeDb(); } catch (_) { /* expected: teardown may run after the db is already closed */ }
    if (testDir && fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('setProviderAuthMethod stamps the direct row but leaves the portkey route row at api_key', () => {
    const changed = brain.setProviderAuthMethod('openai', 'codex_cli');
    assert.equal(changed, 1, 'only the direct row should be updated');

    const direct = brain.getDb().prepare('SELECT auth_method FROM model_providers WHERE id = ?').get('openai-default');
    assert.equal(direct.auth_method, 'codex_cli');

    const gateway = brain.getDb().prepare('SELECT auth_method FROM model_providers WHERE id = ?').get('openai-portkey-catalog-example');
    assert.equal(gateway.auth_method, 'api_key');
  });

  it('getProviderAuthMethod prefers the direct row and returns codex_cli', () => {
    assert.equal(brain.getProviderAuthMethod('openai'), 'codex_cli');
  });
});

describe('migration 55 repairs pre-existing mislabeled gateway rows', () => {
  const brain = require('../brain.js');
  let testDir, dbPath;

  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mig55-'));
    dbPath = path.join(testDir, 'pre-mig55.db');
    brain.closeDb();
    brain.initDb(dbPath);

    // Seed data as it would look post-bug: the type-wide UPDATE already
    // mislabeled the gateway row.
    brain.upsertModelProvider({
      id: 'openai-default',
      name: 'OpenAI',
      type: 'openai',
      apiKeyEncrypted: 'sk-direct-test',
      enabled: 1,
    });
    brain.upsertModelProvider({
      id: 'openai-portkey-gw-prod',
      name: 'OpenAI via Portkey',
      type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'unit-portkey-key',
      customHeaders: JSON.stringify({ 'x-portkey-api-key': 'pk-test' }),
      enabled: 1,
    });
    brain.getDb().prepare("UPDATE model_providers SET auth_method = 'codex_cli' WHERE type = 'openai'").run();
    // Roll user_version back to pre-migration-55 so the next initDb() re-runs it.
    brain.getDb().pragma('user_version = 54');
    brain.closeDb();
  });

  after(() => {
    try { brain.closeDb(); } catch (_) { /* expected: teardown may run after the db is already closed */ }
    if (testDir && fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('opening the db re-runs migration 55, repairs the gateway row, leaves the direct row untouched', () => {
    brain.initDb(dbPath);

    const gateway = brain.getDb().prepare('SELECT auth_method FROM model_providers WHERE id = ?').get('openai-portkey-gw-prod');
    assert.equal(gateway.auth_method, 'api_key');

    const direct = brain.getDb().prepare('SELECT auth_method FROM model_providers WHERE id = ?').get('openai-default');
    assert.equal(direct.auth_method, 'codex_cli', 'direct row auth_method must be untouched by the repair');

    const v = brain.getDb().pragma('user_version', { simple: true });
    assert.equal(v, brain.SCHEMA_VERSION);
  });

  it('running the migration again (re-open) is a no-op (idempotent)', () => {
    brain.closeDb();
    brain.initDb(dbPath);
    const gateway = brain.getDb().prepare('SELECT auth_method FROM model_providers WHERE id = ?').get('openai-portkey-gw-prod');
    assert.equal(gateway.auth_method, 'api_key');
  });
});
