'use strict';

// Direct unit test for packages/agent/brain/models.js.
//
// brain/models.js owns the model provider / registry / usage-ledger / routing-policy
// domain. Its token normalization and route ranking are what decide what a user is
// billed and which provider a request goes to, yet neither had a direct test — they
// were only reachable through a real brain DB. Everything here drives the factory
// with fakes: no SQLite, no brain.js.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const createModelsModule = require('../brain/models.js');
const createWorkerRouteCapabilitiesModule = require('../brain/model-worker-capabilities.js');
const { publicRecord } = require('../http/model-worker-capability-admin.js');

function makeModule({ db = null, kv = {} } = {}) {
  const setKvCalls = [];
  const mod = createModelsModule({
    getDb: () => {
      if (!db) throw new Error('getDb must not be reached');
      return db;
    },
    getKv: (key) => (Object.prototype.hasOwnProperty.call(kv, key) ? kv[key] : null),
    setKv: (...args) => setKvCalls.push(args),
    runImmediateTransaction: (d, fn) => fn(),
    _conversationArtifactProvenance: () => null,
    registerPromptArtifactProvenance: () => {},
  });
  return { mod, setKvCalls };
}

const { mod } = makeModule();

describe('brain/models.js factory contract', () => {
  it('returns the documented model-domain surface', () => {
    for (const name of [
      'upsertModelProvider', 'getModelProvider', 'listModelProviders',
      'sortModelProvidersByRoutePolicy', 'setProviderRoutePolicy', 'getProviderRoutePolicy',
      'recordModelUsage', 'estimateModelUsageCost', 'listModelUsageLedger',
      'insertModelEvaluation', 'getModelScorecard',
      'getModelRoutingPolicy', 'replaceModelRoutingPolicyRoutes', 'ensureModelRoutingPolicy', 'seedModelRoutingPolicyRoutes',
      'setModelDefault', 'getModelDefault', 'listModelDefaults',
    ]) {
      assert.strictEqual(typeof mod[name], 'function', `${name} should be an exported function`);
    }
  });

  it('exports a closed set of non-function constants', () => {
    const nonFunctions = Object.entries(mod)
      .filter(([, v]) => typeof v !== 'function').map(([k]) => k).sort();
    assert.deepStrictEqual(nonFunctions, [
      'DEFAULT_MODEL_ROUTING_POLICY_ID',
      'VALID_AUTH_METHODS',
      'VALID_MODEL_ROUTING_ROUTE_SOURCES',
      'VALID_PROVIDER_ROUTE_POLICIES',
      '_LEDGER_EFFECTIVE_COST_SOURCE_SQL',
      '_LEDGER_EFFECTIVE_COST_SQL',
      '_LEDGER_MISSING_COST_ROWS_SQL',
      '_LOCAL_FREE_USAGE_PROVIDER_SQL',
      '_LOCAL_FREE_USAGE_PROVIDER_TYPES',
      '_USAGE_BUCKET_COLUMNS',
    ]);
    // The default policy id is the one the normalizer falls back to.
    assert.strictEqual(mod._normalizeModelRoutingPolicyId(null), mod.DEFAULT_MODEL_ROUTING_POLICY_ID);
    // The three validity sets are the ones the writers gate on.
    assert.deepStrictEqual([...mod.VALID_PROVIDER_ROUTE_POLICIES].sort(), ['auto', 'direct', 'portkey']);
    assert.ok(mod._LOCAL_FREE_USAGE_PROVIDER_TYPES.has('ollama'));
  });

  it('fails at construction time when the deps object is missing entirely', () => {
    assert.throws(() => createModelsModule(), TypeError);
  });
});

describe('worker route capability records', () => {
  function fakeDb() {
    const rows = new Map();
    const history = new Map();
    const db = {
      transaction(fn) { const wrapped = () => fn(); wrapped.immediate = wrapped; return wrapped; },
      prepare(sql) {
        if (sql.includes('INSERT INTO worker_route_capabilities')) return {
          run(...args) {
            const [provider_id, model_id, harness, state, revision, expires_at, capabilities_json, evidence_json] = args;
            rows.set(`${provider_id}\0${model_id}\0${harness}`, {
              provider_id, model_id, harness, state, revision, expires_at, capabilities_json, evidence_json,
            });
            return { changes: 1 };
          },
        };
        if (sql.includes('INSERT INTO worker_route_capability_evidence')) return {
          run(provider_id, model_id, harness, revision, state, evidence_json, recorded_at) {
            const key = `${provider_id}\0${model_id}\0${harness}\0${revision}`;
            if (!history.has(key)) history.set(key, { provider_id, model_id, harness, revision, state, evidence_json, recorded_at });
          },
        };
        if (sql.includes('FROM worker_route_capability_evidence')) return {
          all(provider_id, model_id, harness) {
            const limit = Number(sql.match(/\bLIMIT\s+(\d+)/i)?.[1] || 100);
            return [...history.values()].filter((row) => row.provider_id === provider_id && row.model_id === model_id && row.harness === harness)
              .sort((a, b) => b.revision - a.revision).slice(0, limit);
          },
        };
        if (sql.includes('WHERE provider_id = ? AND model_id = ? AND harness = ?')) return {
          get(provider_id, model_id, harness) { return rows.get(`${provider_id}\0${model_id}\0${harness}`) || null; },
        };
        if (sql.includes('FROM worker_route_capabilities')) return {
          all(provider_id) {
            const matched = [...rows.values()].filter((row) => !provider_id || row.provider_id === provider_id);
            const limit = Number(sql.match(/\bLIMIT\s+(\d+)/i)?.[1] || matched.length);
            return matched.slice(0, limit);
          },
        };
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    db.seed = (row) => rows.set(`${row.provider_id}\0${row.model_id}\0${row.harness}`, row);
    db.seedHistory = (row) => history.set(`${row.provider_id}\0${row.model_id}\0${row.harness}\0${row.revision}`, row);
    return db;
  }

  const validRecord = (overrides = {}) => ({
    provider_id: 'shared-modal-route', model_id: 'vendor/glm-4.6', harness: 'codex-cli',
    state: 'observed', revision: 1, expires_at: '2099-01-01T00:00:00.000Z',
    capabilities: {
      generation_protocol: 'openai-chat', count_tokens_mode: 'local-estimate',
      max_output_tokens: 32768, reasoning_field: 'reasoning_effort', effort_params: { high: { reasoning_effort: 'high' } },
    }, evidence: { source: 'fixture', artifact_sha256: 'a'.repeat(64) },
    ...overrides,
  });

  const validTokenizerProfile = () => ({
    format: 'huggingface-json-v1', tokenizer_sha256: 'a'.repeat(64), config_sha256: 'b'.repeat(64),
    template_sha256: 'c'.repeat(64), calibration_sha256: 'd'.repeat(64), max_input_bytes: 262144,
    max_messages: 128, max_tools: 16, extra_tokens: 3, parameters: { reasoning_effort: 'high', clear_thinking: true },
  });

  it('includes the validated tokenizer profile in public admin records', () => {
    const profile = validTokenizerProfile();
    const projected = publicRecord({ provider_id: 'p', model_id: 'm', harness: 'codex-cli', state: 'observed',
      revision: 1, expires_at: '2099-01-01T00:00:00.000Z', generation_protocol: 'openai-chat',
      count_tokens_mode: 'local-estimate', max_output_tokens: null, reasoning_field: 'reasoning_content',
      reasoning_replay: null, count_tokenizer: profile, effort_params: null, default_effort: null, evidence: {} });
    assert.deepEqual(projected.capabilities.count_tokenizer, profile);
  });

  function makeCapabilityModule(db) {
    return createWorkerRouteCapabilitiesModule({ getDb: () => db });
  }

  it('stores exact models separately and turns expired records into unknown with cleared capabilities', () => {
    const db = fakeDb();
    const capabilityModule = makeCapabilityModule(db);
    capabilityModule.upsertWorkerRouteCapability(validRecord({ revision: 2 }));
    assert.throws(() => capabilityModule.upsertWorkerRouteCapability(validRecord({ revision: 1 })), /revision must increase/);
    assert.throws(() => capabilityModule.upsertWorkerRouteCapability(validRecord({
      revision: 2, capabilities: { ...validRecord().capabilities, max_output_tokens: 999 },
    })), /revision already exists/);
    const productionEvidence = {
      source: 'fixture', checked_at: new Date().toISOString(), artifact_sha256: 'b'.repeat(64),
    };
    capabilityModule.upsertWorkerRouteCapability(validRecord({
      model_id: 'vendor/glm-4.6-air', state: 'production', evidence: productionEvidence,
    }));
    capabilityModule.upsertWorkerRouteCapability(validRecord({ model_id: 'vendor/glm-4.6', harness: 'claude-code', revision: 1 }));
    assert.equal(capabilityModule.getWorkerRouteCapability('shared-modal-route', 'vendor/glm-4.6', 'codex-cli').state, 'observed');
    assert.equal(capabilityModule.getWorkerRouteCapability('shared-modal-route', 'vendor/glm-4.6', 'codex-cli').default_effort, null);
    assert.equal(capabilityModule.getWorkerRouteCapability('shared-modal-route', 'vendor/glm-4.6', 'codex-cli').reasoning_replay, null);
    assert.equal(capabilityModule.getWorkerRouteCapability('shared-modal-route', 'vendor/glm-4.6', 'codex-cli').count_tokenizer, null);
    assert.equal(capabilityModule.getWorkerRouteCapability('shared-modal-route', 'vendor/glm-4.6', 'claude-code').harness, 'claude-code');
    assert.equal(capabilityModule.listWorkerRouteCapabilities({ provider_id: 'shared-modal-route' }).length, 3);
    const history = capabilityModule.listWorkerRouteCapabilityEvidence('shared-modal-route', 'vendor/glm-4.6', 'codex-cli');
    assert.deepEqual(history.map((row) => row.revision), [2]);
    const expired = capabilityModule.getWorkerRouteCapability('shared-modal-route', 'vendor/glm-4.6', 'codex-cli');
    db.prepare('INSERT INTO worker_route_capabilities').run('shared-modal-route', 'vendor/glm-expired', 'codex-cli',
      'observed', 1, '2000-01-01T00:00:00.000Z', JSON.stringify(validRecord().capabilities), '{"source":"fixture"}');
    const stale = capabilityModule.getWorkerRouteCapability('shared-modal-route', 'vendor/glm-expired', 'codex-cli');
    assert.equal(stale.state, 'unknown');
    assert.equal(stale.max_output_tokens, null);
    assert.equal(stale.reasoning_replay, null);
    assert.equal(expired.model_id, 'vendor/glm-4.6');
  });

  it('does not add history for an idempotent same-revision upsert', () => {
    const capabilityModule = makeCapabilityModule(fakeDb());
    const record = validRecord();
    capabilityModule.upsertWorkerRouteCapability(record);
    capabilityModule.upsertWorkerRouteCapability(record);
    assert.equal(capabilityModule.listWorkerRouteCapabilityEvidence(record.provider_id, record.model_id, record.harness).length, 1);
  });

  it('persists text replay and treats a legacy same-revision row without the field as idempotent', () => {
    const db = fakeDb();
    const record = validRecord({ harness: 'claude-code', capabilities: { ...validRecord().capabilities, reasoning_replay: 'text' } });
    const capabilityModule = makeCapabilityModule(db);
    const saved = capabilityModule.upsertWorkerRouteCapability(record);
    assert.equal(saved.reasoning_replay, 'text');

    const legacy = validRecord({ provider_id: 'legacy-provider', model_id: 'legacy-model', harness: 'claude-code' });
    db.seed({ provider_id: legacy.provider_id, model_id: legacy.model_id, harness: legacy.harness,
      state: legacy.state, revision: legacy.revision, expires_at: new Date(Date.parse(legacy.expires_at)).toISOString(),
      capabilities_json: JSON.stringify({ ...legacy.capabilities, default_effort: null }),
      evidence_json: JSON.stringify(legacy.evidence) });
    assert.equal(capabilityModule.upsertWorkerRouteCapability(legacy).reasoning_replay, null);
  });

  it('persists a valid tokenizer profile, clears it after expiry, and validates its domain', () => {
    const db = fakeDb();
    const capabilityModule = makeCapabilityModule(db);
    const record = validRecord({ harness: 'claude-code', capabilities: { ...validRecord().capabilities, count_tokenizer: validTokenizerProfile() } });
    assert.deepEqual(capabilityModule.upsertWorkerRouteCapability(record).count_tokenizer, validTokenizerProfile());

    const expiredRecord = validRecord({ harness: 'claude-code', model_id: 'expired-tokenizer', expires_at: '2000-01-01T00:00:00.000Z',
      capabilities: { ...validRecord().capabilities, count_tokenizer: validTokenizerProfile() } });
    db.prepare('INSERT INTO worker_route_capabilities').run(expiredRecord.provider_id, expiredRecord.model_id, expiredRecord.harness,
      expiredRecord.state, expiredRecord.revision, expiredRecord.expires_at, JSON.stringify(expiredRecord.capabilities), JSON.stringify(expiredRecord.evidence));
    assert.equal(capabilityModule.getWorkerRouteCapability(expiredRecord.provider_id, expiredRecord.model_id, expiredRecord.harness).count_tokenizer, null);

    for (const [profile, mode] of [
      [{ ...validTokenizerProfile(), tokenizer_sha256: '../private' }, 'local-estimate'],
      [{ ...validTokenizerProfile(), max_input_bytes: 16 * 1024 * 1024 + 1 }, 'local-estimate'],
      [{ ...validTokenizerProfile(), parameters: { ...validTokenizerProfile().parameters, prompt: 'secret' } }, 'local-estimate'],
      [validTokenizerProfile(), 'upstream'],
    ]) {
      assert.throws(() => capabilityModule.upsertWorkerRouteCapability(validRecord({
        model_id: `invalid-${mode}-${profile.tokenizer_sha256.slice(0, 4)}-${profile.max_input_bytes}`,
        capabilities: { ...validRecord().capabilities, count_tokens_mode: mode, count_tokenizer: profile },
      })), TypeError);
    }
  });

  it('rejects unimplemented Codex replay/counter adapters and preserves null legacy options', () => {
    const capabilityModule = makeCapabilityModule(fakeDb());
    const baseCapabilities = validRecord().capabilities;
    for (const record of [
      validRecord({ harness: 'codex-cli', model_id: 'codex-counter-chat', capabilities: { ...baseCapabilities, count_tokenizer: validTokenizerProfile() } }),
      validRecord({ harness: 'codex-cli', model_id: 'codex-replay-chat', capabilities: { ...baseCapabilities, reasoning_replay: 'text' } }),
      validRecord({ harness: 'codex-cli', model_id: 'codex-counter-responses', capabilities: {
        ...baseCapabilities, generation_protocol: 'openai-responses', count_tokenizer: validTokenizerProfile(),
      } }),
    ]) assert.throws(() => capabilityModule.upsertWorkerRouteCapability(record), TypeError);

    assert.doesNotThrow(() => capabilityModule.upsertWorkerRouteCapability(validRecord({
      model_id: 'codex-legacy-options', capabilities: { ...baseCapabilities, reasoning_replay: null, count_tokenizer: null },
    })));
  });

  it('limits history to the newest 100 revisions for the exact tuple', () => {
    const db = fakeDb();
    const record = validRecord();
    for (let revision = 1; revision <= 101; revision += 1) {
      db.seedHistory({ provider_id: record.provider_id, model_id: record.model_id, harness: record.harness,
        revision, state: 'observed', evidence_json: '{}', recorded_at: '2026-10-01T00:00:00.000Z' });
    }
    const history = makeCapabilityModule(db).listWorkerRouteCapabilityEvidence(record.provider_id, record.model_id, record.harness);
    assert.equal(history.length, 100);
    assert.equal(history[0].revision, 101);
    assert.equal(history.at(-1).revision, 2);
  });

  it('rejects invalid state, harness, revision, and sensitive capability fields before writing', () => {
    const capabilityModule = makeCapabilityModule(fakeDb());
    for (const override of [
      { state: 'trusted' }, { harness: 'modal' }, { revision: 0 },
      { model_id: ' vendor/glm-4.6' },
      { capabilities: { ...validRecord().capabilities, effort_params: { high: { reasoning_effort: 'private reasoning content' } } } },
      { capabilities: { ...validRecord().capabilities, headers: { authorization: 'secret' } } },
      { capabilities: { ...validRecord().capabilities, default_effort: 'max' } },
      { capabilities: { ...validRecord().capabilities, reasoning_replay: 'signature' } },
      { capabilities: { ...validRecord().capabilities, reasoning_replay: 'text', generation_protocol: 'anthropic-messages' } },
      { capabilities: { ...validRecord().capabilities, reasoning_replay: 'text', reasoning_field: null } },
      { capabilities: { ...validRecord().capabilities, reasoning_replay: 'text', reasoning_field: 'content' } },
      { evidence: { prompt: 'must not be persisted' } },
      { evidence: { source: 'free form sensitive text' } },
      { evidence: {} },
      { state: 'production' },
    ]) {
      assert.throws(() => capabilityModule.upsertWorkerRouteCapability(validRecord(override)), TypeError);
    }
  });

  it('rejects generation protocols that the selected harness cannot serve before writing', () => {
    const db = fakeDb();
    let writes = 0;
    const prepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (sql.includes('INSERT INTO worker_route_capabilities')) writes += 1;
      return prepare(sql);
    };
    const capabilityModule = makeCapabilityModule(db);
    for (const [harness, protocol] of [
      ['claude-code', 'openai-responses'],
      ['codex-cli', 'anthropic-messages'],
    ]) {
      assert.throws(() => capabilityModule.upsertWorkerRouteCapability(validRecord({
        harness,
        capabilities: { ...validRecord().capabilities, generation_protocol: protocol },
      })), /generation_protocol.*harness/i);
    }
    assert.equal(writes, 0);

    for (const [harness, protocol] of [
      ['claude-code', 'anthropic-messages'],
      ['claude-code', 'openai-chat'],
      ['codex-cli', 'openai-chat'],
      ['codex-cli', 'openai-responses'],
    ]) {
      assert.doesNotThrow(() => capabilityModule.upsertWorkerRouteCapability(validRecord({
        model_id: `vendor/${harness}-${protocol}`,
        harness,
        capabilities: { ...validRecord().capabilities, generation_protocol: protocol },
      })));
    }
    assert.equal(writes, 4);
  });

  it('accepts only the optional supported default_effort levels and preserves null', () => {
    const capabilityModule = makeCapabilityModule(fakeDb());
    for (const effort of [null, 'low', 'medium', 'high', 'xhigh']) {
      const saved = capabilityModule.upsertWorkerRouteCapability(validRecord({
        model_id: `vendor/model-${effort || 'null'}`,
        capabilities: { ...validRecord().capabilities, default_effort: effort },
      }));
      assert.equal(saved.default_effort, effort);
    }
  });

  it('rejects capability-list overflow instead of returning a partial route set', () => {
    const db = fakeDb();
    const record = validRecord();
    for (let index = 0; index < 501; index += 1) {
      db.seed({
        provider_id: record.provider_id,
        model_id: `vendor/model-${index}`,
        harness: record.harness,
        state: record.state,
        revision: record.revision,
        expires_at: record.expires_at,
        capabilities_json: JSON.stringify(record.capabilities),
        evidence_json: JSON.stringify(record.evidence),
      });
    }
    const capabilityModule = makeCapabilityModule(db);
    assert.throws(() => capabilityModule.listWorkerRouteCapabilities({ provider_id: record.provider_id }), (error) => {
      assert.equal(error.code, 'WORKER_ROUTE_CAPABILITIES_OVERFLOW');
      assert.equal(error.message, 'Worker route capability list exceeds 500 records');
      return true;
    });
  });
});

describe('brain/models.js _nonNegativeInteger', () => {
  const f = mod._nonNegativeInteger;
  it('floors anything non-positive or non-finite to 0', () => {
    for (const bad of [undefined, null, '', 'abc', NaN, Infinity, -Infinity, 0, -5]) {
      assert.strictEqual(f(bad), 0, `${String(bad)} should normalize to 0`);
    }
  });
  it('rounds positive numerics', () => {
    assert.strictEqual(f(3.4), 3);
    assert.strictEqual(f(3.5), 4);
    assert.strictEqual(f('12'), 12);
  });
});

describe('brain/models.js _normalizeUsageTokens', () => {
  const f = mod._normalizeUsageTokens;

  it('returns a fully-zeroed shape for no usage at all', () => {
    assert.deepStrictEqual(f({}), {
      inputTokens: 0, outputTokens: 0, totalTokens: 0,
      cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0,
    });
  });

  it('accepts Ollama-native prompt_eval_count / eval_count', () => {
    const out = f({ usage: { prompt_eval_count: 120, eval_count: 30 } });
    assert.strictEqual(out.inputTokens, 120);
    assert.strictEqual(out.outputTokens, 30);
    assert.strictEqual(out.totalTokens, 150);
  });

  it('subtracts cached+cacheWrite out of an OpenAI-style prompt_tokens that already includes them', () => {
    // prompt_tokens is inclusive; billing must not double-count the cached slice.
    const out = f({ usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 400 } } });
    assert.strictEqual(out.cachedInputTokens, 400);
    assert.strictEqual(out.inputTokens, 600);
  });

  it('does NOT subtract when the caller passed inputTokens explicitly', () => {
    const out = f({
      inputTokens: 1000,
      usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 400 } },
    });
    assert.strictEqual(out.inputTokens, 1000, 'an explicit inputTokens is already exclusive');
    assert.strictEqual(out.cachedInputTokens, 400);
  });

  it('treats Anthropic input_tokens as EXCLUSIVE of cache reads/writes', () => {
    const out = f({
      usage: {
        input_tokens: 50, output_tokens: 20,
        cache_read_input_tokens: 900, cache_creation_input_tokens: 100,
      },
    });
    assert.strictEqual(out.inputTokens, 50);
    assert.strictEqual(out.cachedInputTokens, 900);
    assert.strictEqual(out.cacheWriteInputTokens, 100);
  });

  it('splits reasoning tokens out of an inclusive completion_tokens', () => {
    const out = f({
      usage: { completion_tokens: 500, completion_tokens_details: { reasoning_tokens: 300 } },
    });
    assert.strictEqual(out.reasoningOutputTokens, 300);
    assert.strictEqual(out.outputTokens, 200);
  });

  it('normalizes OpenAI Responses input/output details into exclusive priced buckets', () => {
    const out = f({
      usage: {
        input_tokens: 1_000,
        input_tokens_details: { cached_tokens: 400 },
        output_tokens: 500,
        output_tokens_details: { reasoning_tokens: 300 },
        total_tokens: 1_500,
      },
    });
    assert.deepStrictEqual(out, {
      inputTokens: 600, outputTokens: 200, totalTokens: 1_500,
      cachedInputTokens: 400, cacheWriteInputTokens: 0, reasoningOutputTokens: 300,
    });
  });

  it('honors input_includes_cache while preserving explicit inputTokens as exclusive', () => {
    const providerInclusive = f({
      usage: { input_tokens: 100, cached_input_tokens: 40, input_includes_cache: true },
    });
    assert.equal(providerInclusive.inputTokens, 60);
    const explicitExclusive = f({
      inputTokens: 100,
      usage: { input_tokens: 100, cached_input_tokens: 40, input_includes_cache: true },
    });
    assert.equal(explicitExclusive.inputTokens, 100);
  });

  it('recognizes Responses cache writes and output reasoning detail aliases', () => {
    const out = f({ usage: {
      input_tokens: 100,
      input_tokens_details: { cache_write_tokens: 20 },
      output_tokens: 30,
      output_tokens_details: { reasoning_tokens: 10 },
    } });
    assert.deepStrictEqual(out, {
      inputTokens: 80, outputTokens: 20, totalTokens: 130,
      cachedInputTokens: 0, cacheWriteInputTokens: 20, reasoningOutputTokens: 10,
    });
  });

  it('prefers an explicitly reported total over the reconstructed sum', () => {
    const out = f({ usage: { input_tokens: 10, output_tokens: 5, total_tokens: 99 } });
    assert.strictEqual(out.totalTokens, 99);
  });

  it('never emits a negative component when the provider reports nonsense', () => {
    const out = f({ usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 400 } } });
    assert.strictEqual(out.inputTokens, 0);
  });
});

describe('brain/models.js _parseLedgerMetadata', () => {
  const f = mod._parseLedgerMetadata;

  it('passes a metadata-less row straight through', () => {
    const row = { id: 1 };
    assert.strictEqual(f(row), row);
    assert.strictEqual(f(null), null);
  });

  it('parses JSON metadata and lifts cost_formula onto the row', () => {
    const row = f({ id: 1, metadata: '{"cost_formula":"a*b"}' });
    assert.deepStrictEqual(row.metadata, { cost_formula: 'a*b' });
    assert.strictEqual(row.cost_formula, 'a*b');
  });

  it('does not clobber a cost_formula the row already carries', () => {
    const row = f({ id: 1, cost_formula: 'column', metadata: '{"cost_formula":"metadata"}' });
    assert.strictEqual(row.cost_formula, 'column');
  });

  it('leaves legacy non-JSON metadata as the raw string instead of throwing', () => {
    const row = f({ id: 1, metadata: 'legacy-not-json' });
    assert.strictEqual(row.metadata, 'legacy-not-json');
    assert.strictEqual(row.cost_formula, undefined);
  });
});

describe('brain/models.js _modelUsageWhere', () => {
  const f = mod._modelUsageWhere;

  it('returns an empty WHERE for no filters', () => {
    assert.deepStrictEqual(f(), { where: '', params: [] });
    assert.deepStrictEqual(f({}), { where: '', params: [] });
  });

  it('lower-cases exactly the case-insensitive columns', () => {
    const { where, params } = f({ providerType: 'Anthropic', modelId: 'Claude-X', providerId: 'provider-1' });
    assert.strictEqual(where,
      'WHERE lower(provider_type) = ? AND provider_id = ? AND lower(model_id) = ?');
    assert.deepStrictEqual(params, ['anthropic', 'provider-1', 'claude-x']);
  });

  it('accepts both camelCase and snake_case filter aliases', () => {
    assert.deepStrictEqual(f({ session_id: 's1' }).params, ['s1']);
    assert.deepStrictEqual(f({ sessionId: 's1' }).params, ['s1']);
    assert.deepStrictEqual(f({ provider: 'OpenAI' }).params, ['openai']);
    assert.deepStrictEqual(f({ model: 'GPT' }).params, ['gpt']);
  });

  it('skips blank/whitespace filter values entirely', () => {
    assert.deepStrictEqual(f({ sessionId: '   ', source: '' }), { where: '', params: [] });
  });

  it('renders since/until as inclusive occurred_at bounds', () => {
    const { where, params } = f({ since: '2026-01-01', until: '2026-02-01' });
    assert.strictEqual(where, 'WHERE occurred_at >= ? AND occurred_at <= ?');
    assert.deepStrictEqual(params, ['2026-01-01', '2026-02-01']);
  });
});

describe('brain/models.js provider route ranking', () => {
  const rank = mod._modelProviderRouteRank;
  // 'custom' avoids the ambient-env credential probes for anthropic/openai/etc.
  const direct = { id: 'p-direct', type: 'custom', api_key_encrypted: 'x' };
  const portkey = {
    id: 'p-portkey', type: 'custom', api_key_encrypted: 'x',
    base_url: 'https://api.portkey.ai/v1',
  };

  it('recognises a portkey base_url as a portkey connection', () => {
    assert.strictEqual(mod._modelProviderConnectionKind(portkey), 'portkey');
    assert.strictEqual(mod._modelProviderConnectionKind(direct), 'direct');
  });

  it('ranks direct ahead of portkey under the "direct" and "auto" policies', () => {
    for (const policy of ['direct', 'auto']) {
      assert.ok(rank(direct, policy) < rank(portkey, policy), `policy ${policy}`);
    }
  });

  it('ranks portkey ahead of direct under the "portkey" policy', () => {
    assert.ok(rank(portkey, 'portkey') < rank(direct, 'portkey'));
  });

  it('demotes a credential-less provider below a credentialed one', () => {
    const noKey = { id: 'p-nokey', type: 'custom' };
    assert.ok(rank(direct, 'auto') < rank(noKey, 'auto'));
  });

  it('demotes static catalog rows below anything verified/live', () => {
    const catalog = { ...direct, id: 'p-cat', source: 'portkey_catalog' };
    assert.strictEqual(rank(catalog, 'auto') - rank(direct, 'auto'), 5);
  });

  it('promotes a *-default / *-auto provider id ahead of a plain one', () => {
    const named = { ...direct, id: 'anthropic-default' };
    assert.ok(rank(named, 'auto') < rank(direct, 'auto'));
  });

  it('treats ollama/mlx as always-credentialed (no API key needed)', () => {
    assert.strictEqual(rank({ id: 'o', type: 'ollama' }, 'auto'),
      rank({ id: 'o', type: 'custom', api_key_encrypted: 'x' }, 'auto'));
  });
});

describe('brain/models.js sortModelProvidersByRoutePolicy', () => {
  const sort = mod.sortModelProvidersByRoutePolicy;
  const direct = { id: 'p-direct', name: 'direct', type: 'custom', api_key_encrypted: 'x' };
  const portkey = {
    id: 'p-portkey', name: 'portkey', type: 'custom', api_key_encrypted: 'x',
    base_url: 'https://api.portkey.ai/v1',
  };

  it('does not mutate the caller array', () => {
    const rows = [portkey, direct];
    const out = sort(rows, 'auto');
    assert.deepStrictEqual(rows.map((r) => r.id), ['p-portkey', 'p-direct']);
    assert.notStrictEqual(out, rows);
  });

  it('orders by policy rank first', () => {
    assert.deepStrictEqual(sort([portkey, direct], 'auto').map((r) => r.id), ['p-direct', 'p-portkey']);
    assert.deepStrictEqual(sort([direct, portkey], 'portkey').map((r) => r.id), ['p-portkey', 'p-direct']);
  });

  // Tie-break is created_at ASC (older wins), then id ASC.
  // updated_at is never read — touching it (e.g. a no-op sync write) must
  // not reorder ties.
  it('breaks rank ties by created_at ASC (older wins), then by id — never updated_at', () => {
    const rowA = { ...direct, id: 'a', name: 'a', created_at: '2026-01-01T00:00:00Z' };
    const rowB = { ...direct, id: 'b', name: 'b', created_at: '2026-01-02T00:00:00Z' };
    const rowC = { ...direct, id: 'c', name: 'c', created_at: '2026-01-03T00:00:00Z' };
    assert.deepStrictEqual(sort([rowC, rowB, rowA], 'auto').map((r) => r.id), ['a', 'b', 'c']);

    // Touching updated_at alone must not change the order.
    const rowATouched = { ...rowA, updated_at: '2026-09-22T00:00:00Z' };
    assert.deepStrictEqual(sort([rowC, rowB, rowATouched], 'auto').map((r) => r.id), ['a', 'b', 'c']);

    // An earlier created_at on a later row makes it win.
    const rowCEarlier = { ...rowC, created_at: '2025-12-01T00:00:00Z' };
    assert.deepStrictEqual(sort([rowCEarlier, rowB, rowA], 'auto').map((r) => r.id), ['c', 'a', 'b']);

    // Equal created_at falls back to id ASC.
    const rowZ = { ...direct, id: 'z', name: 'zed', created_at: '2026-01-01T00:00:00Z' };
    const rowQ = { ...direct, id: 'q', name: 'abe', created_at: '2026-01-01T00:00:00Z' };
    assert.deepStrictEqual(sort([rowZ, rowQ], 'auto').map((r) => r.id), ['q', 'z']);
  });

  it('falls back to the auto policy for an unrecognised policy string', () => {
    assert.deepStrictEqual(
      sort([portkey, direct], 'nonsense').map((r) => r.id),
      sort([portkey, direct], 'auto').map((r) => r.id),
    );
  });

  it('tolerates an empty / missing row list', () => {
    assert.deepStrictEqual(sort(), []);
    assert.deepStrictEqual(sort(null), []);
  });
});

describe('brain/models.js setProviderRoutePolicy validation', () => {
  it('rejects a blank provider type before writing anything', () => {
    const { mod: m, setKvCalls } = makeModule();
    assert.throws(() => m.setProviderRoutePolicy({ type: '  ', policy: 'direct' }),
      { message: 'Provider type required' });
    assert.strictEqual(setKvCalls.length, 0);
  });

  it('rejects a policy outside {auto, direct, portkey}', () => {
    const { mod: m, setKvCalls } = makeModule();
    assert.throws(() => m.setProviderRoutePolicy({ type: 'anthropic', policy: 'sideways' }));
    assert.strictEqual(setKvCalls.length, 0);
  });

  it('namespaces the kv key by lower-cased provider type', () => {
    assert.strictEqual(mod._modelProviderRoutePolicyKey('  Anthropic '),
      'model_provider_route_policy:anthropic');
  });
});

describe('brain/models.js routing-policy row projection', () => {
  it('maps a stored row onto the public shape', () => {
    const pub = mod._modelRoutingPolicyRowToPublic({
      id: 'default', mode: 'smart', cli_tail_enabled: 1, finalization_fallback_enabled: 0,
      generated_refresh_interval_ms: '900000', last_generated_at: 'T1',
    });
    assert.strictEqual(pub.id, 'default');
    assert.strictEqual(pub.cli_tail, true);
    assert.strictEqual(pub.finalization_fallback, false);
    assert.strictEqual(pub.generated_refresh_interval_ms, 900000);
    assert.strictEqual(pub.last_generated_at, 'T1');
  });

  it('derives fallback_enabled from the mode: strict means no fallback', () => {
    assert.strictEqual(mod._modelRoutingPolicyRowToPublic({ id: 'd', mode: 'strict' }).fallback_enabled, false);
    assert.strictEqual(mod._modelRoutingPolicyRowToPublic({ id: 'd', mode: 'smart' }).fallback_enabled, true);
    assert.strictEqual(mod._modelRoutingPolicyRowToPublic({ id: 'd' }).mode, 'smart');
  });

  it('returns null for a missing row rather than an empty shell', () => {
    assert.strictEqual(mod._modelRoutingPolicyRowToPublic(null), null);
  });

  it('labels route order 1 primary and everything else fallback', () => {
    assert.strictEqual(mod._modelRoutingRouteRowToPublic({ route_order: 1 }).role, 'primary');
    assert.strictEqual(mod._modelRoutingRouteRowToPublic({ route_order: 2 }).role, 'fallback');
    assert.strictEqual(mod._modelRoutingRouteRowToPublic({ route_order: 2, role: 'shadow' }).role, 'shadow');
  });

  it('recovers from corrupt route JSON with the caller fallback', () => {
    const row = mod._modelRoutingRouteRowToPublic({
      route_order: 1, health_json: '{bad', metadata_json: '{bad',
    });
    assert.deepStrictEqual(mod._safeParseModelRoutingJson('{bad', { ok: 1 }), { ok: 1 });
    assert.deepStrictEqual(mod._safeParseModelRoutingJson('null', 'fb'), 'fb');
    assert.strictEqual(row.role, 'primary');
  });

  it('normalizes a blank policy id to the default policy', () => {
    const fallback = mod._normalizeModelRoutingPolicyId(null);
    assert.ok(fallback && typeof fallback === 'string');
    assert.strictEqual(mod._normalizeModelRoutingPolicyId('   '), fallback);
    assert.strictEqual(mod._normalizeModelRoutingPolicyId(' custom '), 'custom');
  });

  it('rejects an unknown route source instead of writing it', () => {
    const { mod: m } = makeModule();
    assert.throws(() => m.replaceModelRoutingPolicyRoutes('default', 'handwritten', []),
      { message: /Invalid model routing route source/ });
  });

  it('the stored fallback list is the ONLY route layer: generated/user are retired sources', () => {
    assert.deepStrictEqual([...mod.VALID_MODEL_ROUTING_ROUTE_SOURCES], ['effective']);
    const { mod: m } = makeModule();
    for (const retired of ['generated', 'user']) {
      assert.throws(() => m.replaceModelRoutingPolicyRoutes('default', retired, []),
        { message: /Invalid model routing route source/ });
    }
  });

  it('projects seeded_at (null before the first seed) and no longer carries the generation stamp', () => {
    assert.strictEqual(mod._modelRoutingPolicyRowToPublic({ id: 'd' }).seeded_at, null);
    const pub = mod._modelRoutingPolicyRowToPublic({ id: 'd', seeded_at: '2026-09-23T00:00:00.000Z', inputs_generation: 4 });
    assert.strictEqual(pub.seeded_at, '2026-09-23T00:00:00.000Z');
    assert.strictEqual('inputs_generation' in pub, false);
    assert.strictEqual(mod.getRoutingInputsGeneration, undefined);
    assert.strictEqual(mod.bumpRoutingInputsGeneration, undefined);
  });
});

describe('brain/models.js kv-backed routing settings', () => {
  it('defaults to smart mode with both fallbacks enabled', () => {
    const { mod: m } = makeModule({ kv: {} });
    assert.deepStrictEqual(m._routingPolicySettingsFromKv(), {
      mode: 'smart', cliTailEnabled: 1, finalizationFallbackEnabled: 1, lastGeneratedAt: null,
    });
  });

  it('honours strict mode and explicit "0"/"false" disables', () => {
    const { mod: m } = makeModule({
      kv: {
        model_routing_policy_mode: ' STRICT ',
        model_routing_policy_cli_tail: '0',
        model_routing_policy_finalization_fallback: 'false',
        model_routing_policy_last_refresh_at: 'T9',
      },
    });
    assert.deepStrictEqual(m._routingPolicySettingsFromKv(), {
      mode: 'strict', cliTailEnabled: 0, finalizationFallbackEnabled: 0, lastGeneratedAt: 'T9',
    });
  });

  it('treats any unrecognised mode as smart', () => {
    const { mod: m } = makeModule({ kv: { model_routing_policy_mode: 'chaotic' } });
    assert.strictEqual(m._routingPolicySettingsFromKv().mode, 'smart');
  });
});

describe('brain/models.js small helpers', () => {
  it('_stringOrNull trims and nulls the empty string', () => {
    assert.strictEqual(mod._stringOrNull('  x  '), 'x');
    assert.strictEqual(mod._stringOrNull('   '), null);
    assert.strictEqual(mod._stringOrNull(undefined), null);
    assert.strictEqual(mod._stringOrNull(0), '0');
  });

  it('_usageRouteLabel prefers "provider / model" and degrades gracefully', () => {
    assert.strictEqual(mod._usageRouteLabel({ provider_type: 'anthropic', model_id: 'opus' }), 'anthropic / opus');
    assert.strictEqual(mod._usageRouteLabel({ model_id: 'opus' }), 'opus');
    assert.strictEqual(mod._usageRouteLabel({ provider_id: 'p1' }), 'p1');
    assert.strictEqual(mod._usageRouteLabel({}), 'unknown route');
    assert.strictEqual(mod._usageRouteLabel(null), 'unknown route');
  });

  it('getEvaluationDaysCutoff returns null for a non-positive window', () => {
    assert.strictEqual(mod.getEvaluationDaysCutoff(0), null);
    assert.strictEqual(mod.getEvaluationDaysCutoff(-1), null);
    assert.strictEqual(mod.getEvaluationDaysCutoff('abc'), null);
  });

  it('getEvaluationDaysCutoff returns an ISO instant N days back', (t) => {
    // The cutoff is derived from Date.now() (brain/models.js:1714), so pin the clock and
    // assert the instant exactly instead of comparing against a real-clock margin.
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-07-16T12:00:00.000Z') });
    assert.strictEqual(mod.getEvaluationDaysCutoff(7), '2026-07-09T12:00:00.000Z');
  });

  it('insertModelEvaluation requires modelRegistryId and taskType before any write', () => {
    const { mod: m } = makeModule();
    const message = 'Evaluation requires modelRegistryId, taskType';
    assert.throws(() => m.insertModelEvaluation({ taskType: 'code' }), { message });
    assert.throws(() => m.insertModelEvaluation({ modelRegistryId: 'm1' }), { message });
  });
});

describe('brain/models.js listModelUsageLedger', () => {
  function withRows(rows, filters) {
    const seen = [];
    const db = {
      prepare(sql) {
        seen.push(sql);
        return { all: (...params) => { seen.push(params); return rows; } };
      },
    };
    const { mod: m } = makeModule({ db });
    return { out: m.listModelUsageLedger(filters), seen };
  }

  it('parses metadata on every returned row', () => {
    const { out } = withRows([{ id: 1, metadata: '{"cost_formula":"f"}' }], {});
    assert.deepStrictEqual(out[0].metadata, { cost_formula: 'f' });
    assert.strictEqual(out[0].cost_formula, 'f');
  });

  it('defaults the limit to 100 and clamps it to 1000', () => {
    assert.strictEqual(withRows([], {}).seen[1].at(-1), 100);
    assert.strictEqual(withRows([], { limit: 5000 }).seen[1].at(-1), 1000);
    assert.strictEqual(withRows([], { limit: 0 }).seen[1].at(-1), 100);
    assert.strictEqual(withRows([], { limit: -3 }).seen[1].at(-1), 100);
    assert.strictEqual(withRows([], { limit: 7 }).seen[1].at(-1), 7);
  });

  it('threads the filter params in ahead of the limit', () => {
    const { seen } = withRows([], { sessionId: 's1', providerType: 'Anthropic' });
    assert.deepStrictEqual(seen[1], ['s1', 'anthropic', 100]);
    assert.ok(seen[0].includes('WHERE session_id = ? AND lower(provider_type) = ?'));
  });
});
