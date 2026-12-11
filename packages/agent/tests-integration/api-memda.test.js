const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { Readable } = require('stream');

const brain = require('../brain.js');
const api = require('../api-memda.js');
const { INTERNAL_CALLER_PROOF_HEADER, internalCallerProof } = require('@memda/shared/internal-caller-proof');

// The internal brain-op door is loopback-only AND proof-bearing: a bearer alone is exactly what
// CTM's generic proxy attaches on behalf of a remote caller, so every request below carries the
// configured token plus the proof a direct token holder computes.
const PROOF_TOKEN = 'api-memda-fixture-token';

let testDir;
let readDb;
let previousToken;

function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-api-test-'));
  const testDbPath = path.join(testDir, 'test-brain.db');
  try { brain.closeDb(); } catch {}
  brain.initDb(testDbPath);

  // Point the API read DB at the same test database
  const Database = require('better-sqlite3');
  readDb = new Database(testDbPath, { readonly: true });
  api._setReadDb(readDb);
  api._setBrain(brain);
}

function teardownTestDb() {
  if (readDb) { try { readDb.close(); } catch {} }
  try { brain.closeDb(); } catch (_) {}
  if (testDir && fs.existsSync(testDir)) {
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

function makeParams(obj = {}) {
  return new URLSearchParams(obj);
}

function callApi(method, apiPath, body, opts = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = Readable.from(payload ? [Buffer.from(payload)] : []);
    req.method = method;
    req.headers = {
      'content-type': 'application/json',
      [INTERNAL_CALLER_PROOF_HEADER]: internalCallerProof(PROOF_TOKEN),
      ...(opts.headers || {}),
    };
    req.socket = { remoteAddress: opts.remoteAddress || '127.0.0.1' };
    const chunks = [];
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(status, headers) {
        this.statusCode = status;
        Object.assign(this.headers, headers || {});
      },
      write(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null });
        } catch (err) {
          reject(err);
        }
      },
    };
    try {
      api.handleMemdaApi(req, res, new URL(apiPath, 'http://localhost'));
    } catch (err) {
      reject(err);
    }
  });
}

// Seed test data
function seedData() {
  brain.setOwner('name', 'Test User');

  const mem1 = brain.insertMemory({
    source: 'slack', source_id: 'msg-1', memory_type: 'message',
    content: 'Hello world with a dark mode preference', timestamp: '2025-01-15T10:00:00Z'
  });
  const mem2 = brain.insertMemory({
    source: 'email', source_id: 'email-1', memory_type: 'email',
    content: 'Project update says project-x uses Node.js', timestamp: '2025-01-15T11:00:00Z'
  });
  brain.insertMemory({
    source: 'slack', source_id: 'msg-2', memory_type: 'message',
    content: 'Older message', timestamp: '2025-01-14T09:00:00Z'
  });

  brain.insertKnowledge({
    category: 'preference', subject: 'user', predicate: 'prefers', object: 'dark mode',
    source_memory_ids: JSON.stringify([mem1.id]),
  });
  brain.insertKnowledge({
    category: 'work', subject: 'project-x', predicate: 'uses', object: 'Node.js',
    source_memory_ids: JSON.stringify([mem2.id]),
  });
  const oldKnowledge = brain.insertKnowledge({
    category: 'work', subject: 'project-x', predicate: 'used_to_use', object: 'CoffeeScript'
  });
  brain.updateKnowledgeStatus(oldKnowledge.id, 'retracted');

  brain.insertPerson({ name: 'Alice', relationship: 'colleague' });
  brain.insertPerson({ name: 'Bob', relationship: 'friend' });

  brain.insertQuestion({
    question_type: 'clarification', question: 'What is the deploy schedule?'
  });
  brain.insertQuestion({
    question_type: 'preference', question: 'Which editor do you prefer?'
  });
}

describe('MEMDA API handlers', () => {
  before(() => {
    setupTestDb();
    seedData();
    previousToken = process.env.MEMDA_API_TOKEN;
    process.env.MEMDA_API_TOKEN = PROOF_TOKEN;
  });

  it('fails closed without mutating the daemon database when the owner is unavailable', async () => {
    const { setSharedBrainOwnerClient } = require('../lib/brain-owner-worker-client');
    setSharedBrainOwnerClient(null);
    const key = 'test:owner-unavailable';
    const result = await callApi('POST', '/api/memda/internal/brain-op', {
      method: 'setKv',
      args: [key, 'must-not-write'],
    });
    assert.equal(result.status, 503);
    assert.equal(result.body.code, 'MEMDA_BRAIN_OWNER_UNAVAILABLE');
    assert.equal(brain.getKv(key), null);
  });

  // "degraded" gates only best-effort ops
  // (BrainOwnerWorkerClient.request's options.bestEffort branch), never a whitelisted
  // brain-op write — a state-changing operator call attempts whenever a client exists,
  // even one whose isDegraded() is true, and returns 200 via the owner worker.
  it('attempts a whitelisted brain-op through a degraded shared owner client', async () => {
    const { setSharedBrainOwnerClient } = require('../lib/brain-owner-worker-client');
    const calls = [];
    setSharedBrainOwnerClient({
      isDegraded: () => true,
      brainCall: (method, args, options) => {
        calls.push({ method, args, options });
        return Promise.resolve({ result: 'ok' });
      },
    });
    try {
      const key = 'test:owner-degraded-write';
      const result = await callApi('POST', '/api/memda/internal/brain-op', {
        method: 'setKv',
        args: [key, 'written-while-degraded'],
      });
      assert.equal(result.status, 200);
      assert.deepEqual(result.body, { ok: true, via: 'owner-worker', result: 'ok' });
      assert.equal(calls.length, 1, 'the write was attempted exactly once');
      assert.equal(calls[0].method, 'setKv');
      assert.deepEqual(calls[0].args, [key, 'written-while-degraded']);
      // The fake owner client never touched the local brain, so the key is still unset —
      // the route routed through the owner worker instead of a direct daemon write.
      assert.equal(brain.getKv(key), null);
    } finally {
      setSharedBrainOwnerClient(null);
    }
  });

  it('serves projected skill lists and full single-skill detail without body loss', async () => {
    const promptTemplate = '# Large skill\n\n' + 'instruction '.repeat(9000);
    const inserted = brain.insertSkill({
      name: 'api-large-skill',
      description: 'API projection fixture',
      prompt_template: promptTemplate,
      tool_definitions: JSON.stringify([{ name: 'fixture-tool' }]),
    });

    const list = await callApi('GET', '/api/memda/skills');
    assert.equal(list.status, 200);
    const listed = list.body.data.find(skill => skill.id === inserted.id);
    assert.ok(listed);
    assert.equal(Object.hasOwn(listed, 'prompt_template'), false);
    assert.equal(Object.hasOwn(listed, 'tool_definitions'), false);
    assert.equal(Object.hasOwn(listed, 'last_decision'), true);

    const templates = await callApi('GET', '/api/memda/skills/templates');
    assert.equal(templates.status, 200);
    assert.ok(Array.isArray(templates.body.data));

    const detail = await callApi('GET', `/api/memda/skills/${inserted.id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.data.prompt_template, promptTemplate);
    assert.match(detail.body.data.tool_definitions, /fixture-tool/);
    assert.equal(Object.hasOwn(detail.body.data, 'last_decision'), true);

    const missing = await callApi('GET', '/api/memda/skills/00000000-0000-0000-0000-000000000000');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, 'Skill not found');
  });

  it('preserves structured oversized-read errors on projected list routes', async () => {
    const {
      getSharedBrainReadPoolClient,
      setSharedBrainReadPoolClient,
    } = require('../lib/brain-read-pool-client');
    const previousClient = getSharedBrainReadPoolClient();
    api._setReadDb(null);
    setSharedBrainReadPoolClient({
      brainCall(method) {
        const error = new Error('Projected read exceeded its byte limit');
        error.code = 'MEMDA_QUERY_RESULT_TOO_LARGE';
        error.op = method;
        error.resultBytes = 1_200_000;
        error.maxResultBytes = 1_048_576;
        return Promise.reject(error);
      },
    });

    try {
      const routes = [
        // `/api/memda/briefing-items` went with the
        // `briefing_items` table (migration 97, http/assistant-api.js), so it
        // 404s now and can no longer carry this assertion. `/api/memda/personas`
        // is the live projected list route dispatched straight from
        // handleMemdaApi (the harness calls it directly) that still reads
        // through the brain read pool.
        '/api/memda/personas',
        // `/api/memda/tasks` went with http/tasks-api.js (it was dispatched
        // from inside handleMemdaApi, which this harness calls directly). Its
        // successor `/api/memda/jobs` is dispatched from routeMemdaApi instead, so
        // it cannot be reached from here and is covered by the jobs-api tests.
        //
        // The three `/api/memda/eval/*` probes that used to sit here went
        // with http/eval-api.js — they were read by the deleted Eval UI only, and no
        // route family dispatches them any more.
      ];
      for (const route of routes) {
        const result = await callApi('GET', route);
        assert.equal(result.status, 413, route);
        assert.equal(result.body.code, 'MEMDA_QUERY_RESULT_TOO_LARGE', route);
        assert.equal(result.body.resultBytes, 1_200_000, route);
        assert.equal(result.body.maxResultBytes, 1_048_576, route);
        assert.ok(result.body.op, route);
      }
    } finally {
      setSharedBrainReadPoolClient(previousClient);
      api._setReadDb(readDb);
    }
  });

  after(() => {
    if (previousToken === undefined) delete process.env.MEMDA_API_TOKEN;
    else process.env.MEMDA_API_TOKEN = previousToken;
    teardownTestDb();
  });

  describe('setup owner writes', () => {
    it('persists provider setup through Memda-owned API endpoints', async () => {
      const result = await callApi('POST', '/api/memda/setup/provider', {
        type: 'anthropic',
        api_key: 'fake-key',
        model: 'claude-test',
        set_default: true,
        auth_method: 'claude_cli',
      });

      assert.equal(result.status, 200);
      assert.equal(result.body.ok, true);
      assert.equal(result.body.authority, 'memda');
      assert.equal(brain.getKv('memda_provider'), 'anthropic');
      assert.equal(brain.getKv('memda_model'), 'claude-test');
      assert.equal(brain.getProviderAuthMethod('anthropic'), 'claude_cli');
      assert.equal(brain.getModelProviderWithKey('anthropic-default').api_key_encrypted, 'fake-key');
      assert.equal(brain.getModelRegistryEntry('anthropic-default:claude-test').model_id, 'claude-test');
      const { getPersistedRoutingPolicy } = require('../llm/routing-policy');
      const policy = getPersistedRoutingPolicy({ brain });
      assert.equal(policy.chain[0].provider_type, 'anthropic');
    });

    it('clears stale Portkey headers on direct setup provider saves', async () => {
      brain.saveSetupProvider({
        id: 'zai-default',
        type: 'zai',
        name: 'Z.AI',
        apiKeyEncrypted: 'unit-zai-key',
        baseUrl: 'https://api.z.ai/api/coding/paas/v4',
        customHeaders: JSON.stringify({ 'x-portkey-api-key': 'unit-portkey-key' }),
        enabled: true,
        registerModel: false,
      });

      const result = await callApi('POST', '/api/memda/setup/provider', {
        type: 'zai',
        model: 'glm-5.2',
        base_url: 'https://api.z.ai/api/coding/paas/v4',
        auth_method: 'api_key',
      });

      assert.equal(result.status, 200);
      assert.equal(result.body.ok, true);
      const provider = brain.getModelProviderWithKey('zai-default');
      assert.equal(provider.api_key_encrypted, 'unit-zai-key');
      assert.equal(provider.base_url, 'https://api.z.ai/api/coding/paas/v4');
      assert.equal(provider.custom_headers, null);
    });

    it('validates and persists task defaults through Memda-owned API endpoints', async () => {
      const saved = await callApi('POST', '/api/memda/setup/task-default', {
        task_type: 'coding',
        model_registry_id: 'anthropic-default:claude-test',
        strategy: 'quorum',
        quorum_size: 3,
      });

      assert.equal(saved.status, 200);
      assert.equal(saved.body.ok, true);
      const row = brain.getModelDefault('coding');
      assert.equal(row.model_registry_id, 'anthropic-default:claude-test');
      assert.equal(row.strategy, 'quorum');
      assert.equal(row.quorum_size, 3);

      const rejected = await callApi('POST', '/api/memda/setup/task-default', {
        task_type: 'coding-review',
        model_registry_id: 'missing-model',
      });
      assert.equal(rejected.status, 400);
      assert.match(rejected.body.error, /model_registry_id/);
      assert.equal(brain.getModelDefault('coding-review'), null);
    });

    it('the setup provider save returns the certificate inspection, never the PEM', async () => {
      const { execFileSync } = require('child_process');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-setup-ca-'));
      try {
        try {
          execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-subj', '/CN=Setup Test Root', '-days', '365'], { stdio: 'ignore' });
        } catch (err) {
          throw new Error(`the openssl CLI is required for this test and could not run (${err.code || err.message})`);
        }
        const pem = fs.readFileSync(path.join(dir, 'c.pem'), 'utf8');
        const saved = await callApi('POST', '/api/memda/setup/provider', { type: 'ollama', id: 'ollama-ca-setup', base_url: 'https://ollama.example.internal:11434', caCert: pem });
        assert.equal(saved.status, 200, JSON.stringify(saved.body));
        assert.match(saved.body.ca_cert.subject, /Setup Test Root/);
        assert.equal(typeof saved.body.ca_cert.fingerprint256, 'string');
        assert.ok(Array.isArray(saved.body.ca_cert.warnings));
        assert.equal(JSON.stringify(saved.body).includes('BEGIN CERTIFICATE'), false);
        const junk = await callApi('POST', '/api/memda/setup/provider', { type: 'ollama', id: 'ollama-ca-setup', caCert: '-----BEGIN CERTIFICATE-----\nQUJDREVGR0g=\n-----END CERTIFICATE-----' });
        assert.equal(junk.status, 400);
        assert.equal(JSON.stringify(junk.body).includes('QUJDREVGR0g'), false);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('setup task-default needs acknowledge_paid for a non-local model_identity default only', async () => {
      brain.upsertModelProvider({ id: 'paid-ack-p', name: 'Paid', type: 'openai-compatible-paid', baseUrl: 'https://api.example.com/v1', apiKeyEncrypted: 'k', enabled: 1 });
      brain.upsertModelProvider({ id: 'local-ack-p', name: 'Local', type: 'ollama', baseUrl: 'http://localhost:11434', enabled: 1 });
      brain.upsertModelRegistryEntry({ id: 'paid-ack-p:m1', providerId: 'paid-ack-p', modelId: 'm1', displayName: 'M1' });
      brain.upsertModelRegistryEntry({ id: 'local-ack-p:m2', providerId: 'local-ack-p', modelId: 'm2', displayName: 'M2' });
      const store = require('../brain/model-identity-store');
      store.upsertIdentity(brain.getDb(), { identityId: 'acme/x', maker: 'acme', family: 'x', version: '', tier: '', displayName: 'Acme X' });
      store.upsertMapRow(brain.getDb(), { registryId: 'paid-ack-p:m1', identityId: 'acme/x', kind: 'model', variant: '', revision: '', region: '', packaging: '', grammar: 'test', confidence: 0.5, status: 'grammar' });
      assert.ok(store.countLowConfidence(brain.getDb()) >= 1, 'fixture: at least one low-confidence map row');
      const post = (taskType, id, extra = {}) => callApi('POST', '/api/memda/setup/task-default', { task_type: taskType, model_registry_id: id, ...extra });

      const refused = await post('model_identity', 'paid-ack-p:m1');
      assert.equal(refused.status, 409);
      assert.equal(refused.body.error, 'paid_route_needs_ack');
      assert.equal(refused.body.provider_id, 'paid-ack-p');
      assert.equal(refused.body.model_id, 'm1');
      assert.equal(refused.body.estimated_calls, 2 * store.countLowConfidence(brain.getDb()), 'the read op and the store count agree');
      assert.equal(brain.getModelDefault('model_identity')?.model_registry_id ?? null, null);
      assert.equal((await post('model_identity', 'paid-ack-p:m1', { acknowledge_paid: 'true' })).status, 409);
      assert.equal((await post('model_identity', 'paid-ack-p:m1', { acknowledge_paid: true })).status, 200);
      assert.equal((await post('model_identity', 'local-ack-p:m2')).status, 200);
      assert.equal((await post('coding', 'paid-ack-p:m1')).status, 200);
      assert.equal((await post('model_identity', null)).status, 200);
    });

    it('clears stale provider routing notices when changing the default provider', async () => {
      const health = require('../llm/health').default;
      health.recordRoutingNotice({
        kind: 'fallback',
        severity: 'warning',
        from: { id: 'deepseek-default', type: 'deepseek', label: 'DeepSeek' },
        to: { id: 'ollama-default', type: 'ollama', label: 'Ollama' },
        message: 'Default provider "DeepSeek" is unreachable — answering via "Ollama" until it recovers.',
      });
      assert.ok(health.getRoutingNotice(), 'test setup should have a stale routing notice');

      const result = await callApi('POST', '/api/memda/setup/default-provider', {
        type: 'ollama',
        requested_model: 'gemma4:e4b',
        target_model: 'gemma4:e4b',
      });

      assert.equal(result.status, 200);
      assert.equal(result.body.ok, true);
      assert.equal(brain.getKv('memda_provider'), 'ollama');
      assert.equal(brain.getKv('memda_model'), 'gemma4:e4b');
      assert.equal(health.getRoutingNotice(), null);
    });
  });

  describe('location awareness API', () => {
    it('stores, reports, and clears current location', async () => {
      const post = await callApi('POST', '/api/memda/location', {
        lat: 12.3456,
        lon: -65.4321,
        accuracy_m: 42,
        precision: 'coarse',
        source: 'browser_geolocation',
        captured_at: new Date().toISOString(),
        ttl_ms: 3600000,
        permission_state: 'granted',
      });

      assert.equal(post.status, 200);
      assert.equal(post.body.data.ok, true);
      assert.equal(post.body.data.location.lat, 12.35);
      assert.equal(post.body.data.location.lon, -65.43);

      const status = await callApi('GET', '/api/memda/location/status');
      assert.equal(status.status, 200);
      assert.equal(status.body.data.available, true);
      assert.equal(status.body.data.location.source, 'browser_geolocation');

      const del = await callApi('DELETE', '/api/memda/location');
      assert.equal(del.status, 200);
      assert.equal(del.body.data.ok, true);

      const after = await callApi('GET', '/api/memda/location/status');
      assert.equal(after.status, 200);
      assert.equal(after.body.data.available, false);
      assert.equal(after.body.data.location, null);
    });

    it('infers and stores coarse current location from IP fallback', async () => {
      const originalFetch = global.fetch;
      let lookupUrl = '';
      global.fetch = async (url) => {
        lookupUrl = String(url);
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              city: 'Exampleville',
              region: 'Example Region',
              country_name: 'Exampleland',
              latitude: 12.3456,
              longitude: -65.4321,
            };
          },
        };
      };

      try {
        brain.clearCurrentLocation();
        const result = await callApi('POST', '/api/memda/location/infer', undefined, { remoteAddress: '203.0.113.10' });
        assert.equal(result.status, 200);
        assert.equal(result.body.data.location.source, 'ip_inferred');
        assert.equal(result.body.data.location.ip_provider, 'ipinfo');
        assert.equal(result.body.data.location.label, 'Exampleville, Example Region, Exampleland');
        assert.equal(result.body.data.location.lat, 12.35);
        assert.match(lookupUrl, /203\.0\.113\.10/);

        const status = await callApi('GET', '/api/memda/location/status');
        assert.equal(status.body.data.available, true);
        assert.equal(status.body.data.location.source, 'ip_inferred');
      } finally {
        global.fetch = originalFetch;
        brain.clearCurrentLocation();
      }
    });

    it('falls through to the next IP provider when the first one rate-limits', async () => {
      const originalFetch = global.fetch;
      const calls = [];
      global.fetch = async (url) => {
        calls.push(String(url));
        if (calls.length === 1) {
          return {
            ok: false,
            status: 429,
            async json() { return { error: true, reason: 'RateLimited' }; },
          };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              success: true,
              city: 'Exampleville',
              region: 'Example Region',
              country: 'Exampleland',
              latitude: 12.3456,
              longitude: -65.4321,
            };
          },
        };
      };

      try {
        brain.clearCurrentLocation();
        const result = await callApi('POST', '/api/memda/location/infer', undefined, { remoteAddress: '203.0.113.10' });
        assert.equal(result.status, 200);
        assert.equal(calls.length, 2);
        assert.match(calls[0], /ipinfo\.io/);
        assert.match(calls[1], /ipwho\.is/);
        assert.equal(result.body.data.location.label, 'Exampleville, Example Region, Exampleland');
        assert.equal(result.body.data.location.ip_provider, 'ipwho.is');
      } finally {
        global.fetch = originalFetch;
        brain.clearCurrentLocation();
      }
    });

    it('parses legacy IPinfo loc coordinates from IP fallback', async () => {
      const originalFetch = global.fetch;
      global.fetch = async () => ({
        ok: true,
        status: 200,
        async json() {
          return {
            city: 'Exampleville',
            region: 'Example Region',
            country: 'Exampleland',
            loc: '12.3456,-65.4321',
          };
        },
      });

      try {
        brain.clearCurrentLocation();
        const result = await callApi('POST', '/api/memda/location/infer', undefined, { remoteAddress: '203.0.113.10' });
        assert.equal(result.status, 200);
        assert.equal(result.body.data.location.lat, 12.35);
        assert.equal(result.body.data.location.lon, -65.43);
        assert.equal(result.body.data.location.label, 'Exampleville, Example Region, Exampleland');
      } finally {
        global.fetch = originalFetch;
        brain.clearCurrentLocation();
      }
    });

    it('hydrates IP fallback before weather chat hits the location guard', async () => {
      const chatModule = require('../chat.js');
      const originalFetch = global.fetch;
      // IP-based location lookup is opt-in (MEMDA_IP_LOCATION_LOOKUP); this test covers the opted-in path.
      const originalLookup = process.env.MEMDA_IP_LOCATION_LOOKUP;
      process.env.MEMDA_IP_LOCATION_LOOKUP = '1';
      let providerCalls = 0;
      const fetchCalls = [];
      global.fetch = async (url) => {
        fetchCalls.push(String(url));
        return {
          ok: true,
          status: 200,
          async json() {
            if (String(url).includes('api.open-meteo.com')) {
              return {
                current: {
                  temperature_2m: 20.7,
                  apparent_temperature: 21.2,
                  relative_humidity_2m: 58,
                  weather_code: 0,
                  wind_speed_10m: 8.4,
                },
                current_units: {
                  temperature_2m: 'C',
                  apparent_temperature: 'C',
                  relative_humidity_2m: '%',
                  wind_speed_10m: 'km/h',
                },
              };
            }
            return {
              city: 'Exampleville',
              region: 'Example Region',
              country_name: 'Exampleland',
              latitude: 12.3456,
              longitude: -65.4321,
            };
          },
        };
      };
      chatModule._setClient({
        async chat() {
          providerCalls++;
          return {
            content: 'Using Exampleville for weather.',
            toolCalls: [],
            stopReason: 'end_turn',
          };
        },
      });

      try {
        brain.clearCurrentLocation();
        const result = await callApi('POST', '/api/memda/chat', {
          message: "how's the weather today?",
          channel: 'ctm-session',
          session_id: `ip-weather-${Date.now()}`,
        }, { remoteAddress: '203.0.113.10' });
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.equal(providerCalls, 0);
        assert.equal(fetchCalls.length, 2);
        assert.match(fetchCalls[0], /ipinfo\.io/);
        assert.match(fetchCalls[1], /api\.open-meteo\.com\/v1\/forecast/);
        assert.match(fetchCalls[1], /latitude=12\.35/);
        assert.match(fetchCalls[1], /longitude=-65\.43/);
        assert.match(result.body.data.reply, /Exampleville/);
        assert.match(result.body.data.reply, /coarse IP location/);
        assert.doesNotMatch(result.body.data.reply, /Open-Meteo|Location trace|calendar context/);
        assert.deepEqual(result.body.data.parts.map((p) => p.part_type), ['context_source', 'tool_call', 'tool_result']);
        assert.equal(result.body.data.parts[2].data.provider, 'open-meteo');
      } finally {
        chatModule._setClient(null);
        global.fetch = originalFetch;
        if (originalLookup === undefined) delete process.env.MEMDA_IP_LOCATION_LOOKUP;
        else process.env.MEMDA_IP_LOCATION_LOOKUP = originalLookup;
        brain.clearCurrentLocation();
        try {
          brain.getDb().prepare("DELETE FROM memories WHERE source IN ('memda-chat', 'ctm-session')").run();
          brain.getDb().prepare("DELETE FROM chat_messages WHERE session_id LIKE 'ip-weather-%'").run();
          brain.getDb().prepare("DELETE FROM sessions WHERE id LIKE 'ip-weather-%'").run();
        } catch {}
      }
    });

    it('rejects invalid location payloads', async () => {
      const result = await callApi('POST', '/api/memda/location', {
        lat: 200,
        lon: -65.4321,
      });

      assert.equal(result.status, 400);
      assert.match(result.body.error, /Invalid latitude\/longitude/);
    });
  });

  describe('getStatus', () => {
    it('returns object with owner and stats fields', () => {
      const result = api.getStatus();
      assert.equal(result.owner, 'Test User');
      assert.ok(result.stats);
      assert.equal(typeof result.stats.memory_count, 'number');
      assert.equal(typeof result.stats.knowledge_count, 'number');
      assert.equal(typeof result.stats.people_count, 'number');
      assert.equal(typeof result.stats.pattern_count, 'number');
      assert.equal(typeof result.stats.pending_question_count, 'number');
      assert.equal(result.stats.memory_count, 3);
      assert.equal(result.stats.knowledge_count, 3);
      assert.equal(result.stats.people_count, 2);
      assert.equal(result.stats.pending_question_count, 2);
    });
  });

  describe('getKnowledgeList', () => {
    it('defaults to active knowledge with no filters', () => {
      const result = api.getKnowledgeList(makeParams());
      assert.ok(Array.isArray(result));
      assert.equal(result.length, 2);
      assert.ok(result.every(row => row.status === 'active'));
    });

    it('filters by category', () => {
      const result = api.getKnowledgeList(makeParams({ category: 'preference' }));
      assert.equal(result.length, 1);
      assert.equal(result[0].subject, 'user');
    });

    it('filters by subject', () => {
      const result = api.getKnowledgeList(makeParams({ subject: 'project-x' }));
      assert.equal(result.length, 1);
      assert.equal(result[0].object, 'Node.js');
    });

    it('filters by status', () => {
      const result = api.getKnowledgeList(makeParams({ status: 'active' }));
      assert.equal(result.length, 2);
    });

    it('can include inactive knowledge with status=all', () => {
      const result = api.getKnowledgeList(makeParams({ status: 'all' }));
      assert.equal(result.length, 3);
      assert.ok(result.some(row => row.status === 'retracted'));
    });

    it('searches server-side across subject, predicate, and object', () => {
      const result = api.getKnowledgeList(makeParams({ q: 'node.js' }));
      assert.equal(result.length, 1);
      assert.equal(result[0].subject, 'project-x');
    });

    it('attaches evidence snippets when requested', () => {
      const result = api.getKnowledgeList(makeParams({ subject: 'project-x', include_evidence: '1' }));
      assert.equal(result.length, 1);
      assert.ok(Array.isArray(result[0].evidence));
      assert.equal(result[0].evidence.length, 1);
      assert.match(result[0].evidence[0].snippet, /project-x uses Node\.js/);
    });

    it('supports confirm action through the knowledge API', async () => {
      const row = api.getKnowledgeList(makeParams({ subject: 'user' }))[0];
      const before = brain.getKnowledge(row.id).times_confirmed || 0;
      const result = await callApi('PUT', `/api/memda/knowledge/${row.id}`, { action: 'confirm' });
      assert.equal(result.status, 200);
      const after = brain.getKnowledge(row.id);
      assert.equal(after.status, 'active');
      assert.equal(after.times_confirmed, before + 1);
    });

    it('respects limit and offset', () => {
      const result = api.getKnowledgeList(makeParams({ limit: '1', offset: '0' }));
      assert.equal(result.length, 1);
      const result2 = api.getKnowledgeList(makeParams({ limit: '1', offset: '1' }));
      assert.equal(result2.length, 1);
      assert.notEqual(result[0].id, result2[0].id);
    });
  });

  describe('getMemoriesList', () => {
    it('returns all memories with no filters', () => {
      const result = api.getMemoriesList(makeParams());
      assert.ok(Array.isArray(result));
      assert.equal(result.length, 3);
    });

    it('filters by source', () => {
      const result = api.getMemoriesList(makeParams({ source: 'slack' }));
      assert.equal(result.length, 2);
    });

    it('filters by since', () => {
      const result = api.getMemoriesList(makeParams({ since: '2025-01-15T00:00:00Z' }));
      assert.equal(result.length, 2);
    });

    it('respects limit', () => {
      const result = api.getMemoriesList(makeParams({ limit: '1' }));
      assert.equal(result.length, 1);
    });
  });

  describe('getPeopleList', () => {
    it('returns all people', () => {
      const result = api.getPeopleList();
      assert.ok(Array.isArray(result));
      assert.equal(result.length, 2);
      // Ordered by name
      assert.equal(result[0].name, 'Alice');
      assert.equal(result[1].name, 'Bob');
    });
  });

  // The two legacy UI reads (`getTimeline`, `getQuestionsList`) and
  // their routes were deleted, since they ordered by the TEXT `timestamp` and
  // bucketed questions by status. The memory surface replaces them with two
  // routes over `occurred_at_ms`; the deep coverage lives in
  // tests-integration/memory-surface.test.js. This describe only pins the wiring
  // in the shared fixture.
  describe('/api/memda/memory', () => {
    it('serves the timeline newest-first from occurred_at_ms', async () => {
      const { status, body } = await callApi('GET', '/api/memda/memory/timeline');
      assert.equal(status, 200);
      assert.equal(body.rows.length, 3);
      assert.equal(body.upcoming.length, 0);
      assert.equal(body.rows[0].content, 'Project update says project-x uses Node.js');
      assert.deepEqual(
        body.rows.map((r) => r.occurred_at_ms),
        [Date.parse('2025-01-15T11:00:00Z'), Date.parse('2025-01-15T10:00:00Z'), Date.parse('2025-01-14T09:00:00Z')],
      );
      assert.equal(body.next_before_ms, null);
    });

    it('filters the timeline by source', async () => {
      const { body } = await callApi('GET', '/api/memda/memory/timeline?source=email');
      assert.equal(body.rows.length, 1);
      assert.equal(body.rows[0].source, 'email');
    });

    it('lists no conflicts for a fixture with no contradictions', async () => {
      const { status, body } = await callApi('GET', '/api/memda/memory/conflicts');
      assert.equal(status, 200);
      assert.deepEqual(body, { rows: [], total: 0 });
    });

    it('400s a bad resolution instead of writing', async () => {
      const { status, body } = await callApi('POST', '/api/memda/memory/conflicts', { all: true, resolution: 'nope' });
      assert.equal(status, 400);
      assert.match(body.error, /resolution/);
    });
  });

  describe('getStats', () => {
    it('returns brain stats', () => {
      const result = api.getStats();
      assert.equal(typeof result.memory_count, 'number');
      assert.equal(typeof result.knowledge_count, 'number');
      assert.equal(typeof result.people_count, 'number');
      assert.equal(typeof result.pattern_count, 'number');
      assert.equal(typeof result.pending_question_count, 'number');
      assert.equal(result.memory_count, 3);
    });
  });

  describe('getBrief', () => {
    it('returns null when no summary exists', () => {
      const result = api.getBrief(makeParams({ date: '2025-01-15' }));
      assert.equal(result, null);
    });

    it('returns summary when it exists', () => {
      brain.insertDailySummary('2025-01-15', 'A productive day', { tasks: 5 });
      const result = api.getBrief(makeParams({ date: '2025-01-15' }));
      assert.ok(result);
      assert.equal(result.date, '2025-01-15');
      assert.equal(result.summary, 'A productive day');
    });
  });

  describe('POST /api/memda/coding', () => {
    it('serves the coding command registry for composer discovery', async () => {
      const resp = await callApi('GET', '/api/memda/coding/commands');

      assert.equal(resp.status, 200);
      assert.deepEqual(resp.body.data.map((command) => command.name), ['/compact', '/help']);
      assert.ok(resp.body.data.every((command) => command.description));
    });

    it('rejects coding turns without a prompt before starting an agent run', async () => {
      const resp = await callApi('POST', '/api/memda/coding/turn', {
        cwd: process.cwd(),
      });

      assert.equal(resp.status, 400);
      assert.match(resp.body.error, /message is required/);
    });

    it('answers the deleted exact path POST /api/memda/coding with 404', async () => {
      // The exact path queued a coding
      // task as a `tasks` row — the last writer of the ledger — so the handler
      // and its case are gone; scheduled coding work is a `jobs` row now
      // (POST /api/memda/jobs). Every /api/memda/coding/* subroute is untouched.
      const resp = await callApi('POST', '/api/memda/coding', {
        request: 'Refactor the parser',
        cwd: process.cwd(),
      });

      assert.equal(resp.status, 404);
      assert.equal(resp.body.error, 'Not found');
    });
  });

  describe('Memda transcript replay endpoints', () => {
    it('appends transcript parts and replays them by offset', async () => {
      const originalSessionsDir = process.env.MEMDA_SESSIONS_DIR;
      const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-api-transcripts-'));
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-api-cwd-'));
      process.env.MEMDA_SESSIONS_DIR = sessionsDir;
      try {
        const append = await callApi('POST', '/api/memda/coding/sessions/api-session/transcript/append', {
          cwd,
          partType: 'tool',
          data: { state: 'completed', name: 'read_file', result: 'ok' },
        });
        assert.equal(append.status, 200);
        assert.equal(append.body.ok, true);
        assert.equal(append.body.offset, 0);

        const range = await callApi('GET', '/api/memda/coding/sessions/api-session/transcript?offset=0');
        assert.equal(range.status, 200);
        assert.equal(range.body.records.length, 1);
        assert.equal(range.body.records[0].record.partType, 'tool');

        const replay = await callApi('GET', `/api/memda/coding/sessions/api-session/replay?cwd=${encodeURIComponent(cwd)}`);
        assert.equal(replay.status, 200);
        assert.equal(replay.body.workspace.available, true);
        assert.equal(replay.body.parts.length, 1);
        assert.equal(replay.body.parts[0].data.name, 'read_file');
      } finally {
        if (originalSessionsDir == null) delete process.env.MEMDA_SESSIONS_DIR;
        else process.env.MEMDA_SESSIONS_DIR = originalSessionsDir;
        fs.rmSync(sessionsDir, { recursive: true, force: true });
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    });
  });

  describe('coding/turn body limit', () => {
    it('accepts a >1MB image-attachment body instead of rejecting it as too large', async () => {
      // Regression: /api/memda/coding/turn used the 1MB default readBody, so a
      // pasted image (>1MB base64) failed with "Body too large (>1MB)". It must
      // accept the same 16MB cap as /api/memda/chat. A ~1.5MB body with NO
      // message proves the body was READ (reaches the 400 message-required
      // guard) instead of being rejected with 413 BODY_TOO_LARGE.
      const bigImage = 'A'.repeat(1536 * 1024); // ~1.5MB, over the old 1MB cap
      const result = await callApi('POST', '/api/memda/coding/turn', {
        images: [{ type: 'image', name: 'shot.png', data: bigImage }],
      });
      assert.notEqual(result.status, 413, 'a >1MB image body must not be rejected as too large');
      assert.equal(result.status, 400);
      assert.match(result.body.error, /message is required/);
    });
  });

  // The internal brain-op door's HTTP-safe whitelist moved
  // to brain/owner-call-whitelist.js (api-memda.js is at its file-size freeze), so one explicit list
  // exists wherever the door is served. The door stays deliberately smaller than the owner whitelist:
  // it is reachable by any local caller holding the runtime bearer. commitAgentMemoryAudit is the
  // only entry the door adds, and it must never fall back to a local write.
  describe('internal brain-op door', () => {
    const { INTERNAL_BRAIN_OP_WHITELIST, BRAIN_CALL_WHITELIST } = require('../brain/owner-call-whitelist');
    const EXPECTED_HTTP_OPS = [
      'claimChannelMessageEvent', 'completeChannelMessageEvent', 'releaseChannelMessageEvent',
      'recordChannelOutboundEvent', 'claimOutboundSend', 'setKv', 'upsertSlackThread', 'updateSlackThread',
      'ingestTombstoneMemory', 'ingestUpdateMemoryContent',
      'commitAgentMemoryAudit',
    ];

    it('exports the HTTP-safe subset verbatim and keeps it strictly smaller than the owner whitelist', () => {
      assert.ok(INTERNAL_BRAIN_OP_WHITELIST instanceof Set);
      assert.deepEqual([...INTERNAL_BRAIN_OP_WHITELIST].sort(), [...EXPECTED_HTTP_OPS].sort());
      for (const method of INTERNAL_BRAIN_OP_WHITELIST) {
        assert.ok(BRAIN_CALL_WHITELIST.has(method), `${method} must also be an owner-whitelisted op`);
      }
      for (const ownerOnly of ['commitAgentMemory', 'insertKnowledge', 'deleteMemory', 'updateKnowledgeStatus']) {
        assert.equal(INTERNAL_BRAIN_OP_WHITELIST.has(ownerOnly), false, `${ownerOnly} must stay out of the HTTP door`);
      }
    });

    it('rejects an owner-whitelisted method that is not on the HTTP list', async () => {
      const result = await callApi('POST', '/api/memda/internal/brain-op', { method: 'commitAgentMemory', args: [{}] });
      assert.equal(result.status, 403);
      assert.match(result.body.error, /method not whitelisted/);
    });

    it('forwards commitAgentMemoryAudit to the shared owner client with the caller args', async () => {
      const { setSharedBrainOwnerClient } = require('../lib/brain-owner-worker-client');
      const calls = [];
      setSharedBrainOwnerClient({
        isDegraded: () => false,
        brainCall: (method, args, options) => {
          calls.push({ method, args, options });
          return Promise.resolve({ result: { ok: true, action: 'quarantine', quarantined: 2 } });
        },
      });
      try {
        const manifest = { version: 1, manifest_id: 'a'.repeat(64), database_id: 'b'.repeat(64), candidates: [] };
        const result = await callApi('POST', '/api/memda/internal/brain-op', {
          method: 'commitAgentMemoryAudit',
          args: [{ action: 'quarantine', manifest }],
        });
        assert.equal(result.status, 200);
        assert.deepEqual(result.body, { ok: true, via: 'owner-worker', result: { ok: true, action: 'quarantine', quarantined: 2 } });
        assert.equal(calls.length, 1);
        assert.equal(calls[0].method, 'commitAgentMemoryAudit');
        assert.deepEqual(calls[0].args, [{ action: 'quarantine', manifest }]);
      } finally {
        setSharedBrainOwnerClient(null);
      }
    });

    it('fails closed with 503 when no owner client exists — never a local write', async () => {
      const { setSharedBrainOwnerClient } = require('../lib/brain-owner-worker-client');
      setSharedBrainOwnerClient(null);
      const result = await callApi('POST', '/api/memda/internal/brain-op', {
        method: 'commitAgentMemoryAudit',
        args: [{ action: 'quarantine', manifest: { candidates: [] } }],
      });
      assert.equal(result.status, 503);
      assert.equal(result.body.code, 'MEMDA_BRAIN_OWNER_UNAVAILABLE');
    });
  });
});
