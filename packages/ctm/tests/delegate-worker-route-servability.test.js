'use strict';

//
// A route must be SERVABLE for the requesting agent before any proxy
// push/probe/token mint happens (fail closed, before spawn). This pins delegate-
// worker.js's `_resolveRoute` truth table -- which is a deliberate two-line twin of
// packages/agent/llm/worker-route.js's servableAgents() (CTM cannot require Memda's module,
// separate packages) -- and proves the twin agrees with the real Memda module for
// every subset of the three upstream_apis.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const delegateWorker = require('../lib/session-create/delegate-worker');
const workerCapabilitySelection = require('../lib/session-create/worker-capability-selection');
const { DelegateError, _internals } = delegateWorker;
const { _resolveRoute } = _internals;

function makeDeps({ providers = [] } = {}) {
  const calls = {
    isRunning: 0, start: 0, waitForHealth: 0, pushRoutesNow: 0,
    probeRoute: 0, mintWorkerToken: 0, createSession: 0,
  };
  const deps = {
    getDataDir: () => os.tmpdir(),
    oauthProxyPort: () => 3459,
    findProjectConfig: () => ({ data: {} }),
    homedir: () => os.tmpdir(),
    listProviders: async () => providers,
    oauthProxySupervisor: {
      isRunning: () => { calls.isRunning += 1; return true; },
      start: () => { calls.start += 1; return { ok: true }; },
      waitForHealth: async () => { calls.waitForHealth += 1; return true; },
      pushRoutesNow: async () => { calls.pushRoutesNow += 1; },
      probeRoute: async () => { calls.probeRoute += 1; return { reachable: true }; },
      mintWorkerToken: async () => { calls.mintWorkerToken += 1; return 'ctmw_' + '1'.repeat(32); },
      revokeToken: async () => {},
    },
    createSession: async () => { calls.createSession += 1; return { id: 'x' }; },
    getSession: (id) => (id === 'lead-ctm-id' ? { id: 'lead-ctm-id', cwd: os.tmpdir() } : null),
    dbModule: {},
  };
  return { deps, calls };
}

// The caller-authority check:
// checkCallerAuthority runs FIRST in createWorkerSession, so every launch below
// needs a LIVE lead to delegate from -- the servability truth table itself is unchanged;
// only the caller must now be resolvable. `LEAD` is that live lead session id.
const LEAD = 'lead-ctm-id';

async function withTempBrief(fn) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-route-servability-'));
  const briefPath = path.join(cwd, 'brief.md');
  fs.writeFileSync(briefPath, '# brief\n\n## Files owned\n\n- `src/example.js`\n');
  try {
    return await fn({ cwd, briefPath });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

test('claude + row upstream_apis:[openai-responses] rejects route_not_servable; zero proxy/session calls', async () => {
  await withTempBrief(async ({ cwd, briefPath }) => {
    const { deps, calls } = makeDeps({
      providers: [{ id: 'codex-only', enabled: true, routable: true, upstream_apis: ['openai-responses'], base_url: 'https://x' }],
    });
    delegateWorker.configure(deps);
    await assert.rejects(
      () => delegateWorker.createWorkerSession({ cwd, briefPath, agent: 'claude', route: 'codex-only', model: 'm', parentAgentSessionId: LEAD }),
      (err) => {
        assert.ok(err instanceof DelegateError);
        assert.equal(err.code, 'route_not_servable');
        assert.equal(err.status, 400);
        assert.match(err.message, /codex-only/);
        assert.match(err.message, /openai-responses/);
        assert.match(err.message, /"claude"/);
        return true;
      },
    );
    assert.equal(calls.isRunning, 0);
    assert.equal(calls.start, 0);
    assert.equal(calls.waitForHealth, 0);
    assert.equal(calls.pushRoutesNow, 0);
    assert.equal(calls.probeRoute, 0);
    assert.equal(calls.mintWorkerToken, 0);
    assert.equal(calls.createSession, 0);
  });
});

test('codex + row upstream_apis:[anthropic-messages] rejects route_not_servable', async () => {
  await withTempBrief(async ({ cwd, briefPath }) => {
    const { deps } = makeDeps({
      providers: [{ id: 'claude-only', enabled: true, routable: true, upstream_apis: ['anthropic-messages'], base_url: 'https://x' }],
    });
    delegateWorker.configure(deps);
    await assert.rejects(
      () => delegateWorker.createWorkerSession({ cwd, briefPath, agent: 'codex', route: 'claude-only', model: 'm', parentAgentSessionId: LEAD }),
      (err) => { assert.equal(err.code, 'route_not_servable'); return true; },
    );
  });
});

test('codex + openai-chat, claude + openai-chat, claude + anthropic-messages all pass _resolveRoute', async () => {
  const cases = [
    { agent: 'codex', apis: ['openai-chat'] },
    { agent: 'claude', apis: ['openai-chat'] },
    { agent: 'claude', apis: ['anthropic-messages'] },
  ];
  for (const { agent, apis } of cases) {
    delegateWorker.configure(makeDeps({
      providers: [{ id: 'r', enabled: true, routable: true, upstream_apis: apis, base_url: 'https://x' }],
    }).deps);
    const resolved = await _resolveRoute({ route: 'r', model: 'm', agent });
    assert.deepEqual(resolved.upstreamApis, apis);
    assert.equal(resolved.alias, 'r');
  }
});

test('row routable:false rejects route_not_routable with the reason in the message', async () => {
  await withTempBrief(async ({ cwd, briefPath }) => {
    const { deps } = makeDeps({
      providers: [{ id: 'bad-row', enabled: true, routable: false, unroutable_reason: 'gateway_credential_row', upstream_apis: [] }],
    });
    delegateWorker.configure(deps);
    await assert.rejects(
      () => delegateWorker.createWorkerSession({ cwd, briefPath, agent: 'claude', route: 'bad-row', model: 'm', parentAgentSessionId: LEAD }),
      (err) => {
        assert.equal(err.code, 'route_not_routable');
        assert.match(err.message, /gateway_credential_row/);
        return true;
      },
    );
  });
});

test('row without upstream_apis at all (old feed shape) fails closed to route_not_servable', async () => {
  delegateWorker.configure(makeDeps({
    providers: [{ id: 'old-row', enabled: true, routable: true, base_url: 'https://x' }],
  }).deps);
  await assert.rejects(
    () => _resolveRoute({ route: 'old-row', model: 'm', agent: 'claude' }),
    (err) => { assert.equal(err.code, 'route_not_servable'); return true; },
  );
});

test('codex + built-in alias rejects route_not_servable; claude + built-in resolves with baseUrl null', async () => {
  delegateWorker.configure(makeDeps({}).deps);
  await assert.rejects(
    () => _resolveRoute({ agent: 'codex' }),
    (err) => { assert.equal(err.code, 'route_not_servable'); assert.match(err.message, /anthropic-oauth/); return true; },
  );
  const resolved = await _resolveRoute({ agent: 'claude' });
  assert.equal(resolved.alias, 'anthropic-oauth');
  assert.equal(resolved.baseUrl, null);
  assert.deepEqual(resolved.upstreamApis, ['anthropic-messages']);
});

// DEFAULT_MODEL only ever applies to the built-in route. Any other route
// has no per-route default model and must fail closed BEFORE any I/O (listProviders).
test('non-built-in route with no model rejects model_required before listProviders runs', async () => {
  let listProvidersCalls = 0;
  const { deps } = makeDeps({
    providers: [{ id: 'zai-default', enabled: true, routable: true, upstream_apis: ['anthropic-messages'], base_url: 'https://x' }],
  });
  const realListProviders = deps.listProviders;
  deps.listProviders = async (...args) => { listProvidersCalls += 1; return realListProviders(...args); };
  delegateWorker.configure(deps);
  await assert.rejects(
    () => _resolveRoute({ route: 'zai-default', agent: 'claude' }),
    (err) => {
      assert.ok(err instanceof DelegateError);
      assert.equal(err.code, 'model_required');
      assert.equal(err.status, 400);
      assert.match(err.message, /zai-default/);
      return true;
    },
  );
  assert.equal(listProvidersCalls, 0, 'listProviders must not be called once model_required fails closed');
});

test('built-in route with no model still resolves to DEFAULT_MODEL (unchanged)', async () => {
  delegateWorker.configure(makeDeps({}).deps);
  const resolved = await _resolveRoute({ agent: 'claude' });
  assert.equal(resolved.model, 'claude-sonnet-5');
});

test('non-built-in route with an explicit model resolves with that model', async () => {
  delegateWorker.configure(makeDeps({
    providers: [{ id: 'zai-default', enabled: true, routable: true, upstream_apis: ['anthropic-messages'], base_url: 'https://x' }],
  }).deps);
  const resolved = await _resolveRoute({ route: 'zai-default', model: 'glm-5.2', agent: 'claude' });
  assert.equal(resolved.model, 'glm-5.2');
});

test('implementation launch without a capability uses bounded baseline policy and records its basis', async (t) => {
  await withTempBrief(async ({ cwd, briefPath }) => {
    const { deps, calls } = makeDeps({ providers: [{
      id: 'baseline-route', enabled: true, routable: true,
      upstream_apis: ['anthropic-messages'], base_url: '', worker_capabilities: [],
    }] });
    const dataDir = path.join(cwd, 'data');
    let row = null;
    let session = null;
    let tokenOptions = null;
    deps.getDataDir = () => dataDir;
    deps.oauthProxySupervisor.mintWorkerToken = async (options) => {
      tokenOptions = options;
      calls.mintWorkerToken += 1;
      return 'ctmw_' + 'b'.repeat(32);
    };
    deps.createSession = async (options) => {
      row = options.workerRow;
      session = { id: options.id, _startupPersistence: Promise.resolve(true) };
      return session;
    };
    // The caller-authority check: keep the LEAD live (the worker session only exists after the
    // create, and it is a WORKER row anyway -- the door must never resolve it as the lead).
    deps.getSession = (id) => (id === LEAD ? { id: LEAD, cwd } : session);
    deps.dbModule = { getWorkerSession: () => row };
    deps.captureWorkerProgress = async () => ({
      scope: 'workspace', atMs: 1, filesChanged: 0, linesAdded: 0, linesRemoved: 0,
      untrackedFiles: 0, fingerprint: 'baseline', error: '', partial: false,
    });
    deps.resolveWorkerLaunchParams = () => ({ cmd: 'claude', args: [], env: {} });
    delegateWorker.configure(deps);
    const result = await delegateWorker.createWorkerSession({
      cwd, briefPath, agent: 'claude', route: 'baseline-route', model: 'vendor/model-a', workerProfile: 'implementation',
      parentAgentSessionId: LEAD,
    });
    const recipe = JSON.parse(row.launch_json);
    const runtime = JSON.parse(row.runtime_json);
    assert.equal(result.worker_profile, 'implementation');
    assert.equal(tokenOptions.capabilityRevision, '');
    assert.equal(tokenOptions.capabilityBasis, 'route-default-v1');
    assert.equal(tokenOptions.policy.revision, require('../lib/model-proxy/request-budget').BASELINE_POLICY.revision);
    assert.equal(recipe.capabilityBasis, 'route-default-v1');
    assert.equal(Object.hasOwn(recipe, 'capabilityRevision'), false);
    assert.equal(runtime.requestBudget.capabilityRevision, '');
    assert.equal(runtime.requestBudget.policyRevision, tokenOptions.policy.revision);
  });
});

test('default effort selection is exact-model and harness scoped, ignores stale or untrusted profiles, and honors caller effort', () => {
  const capabilities = [
    { model_id: 'vendor/model-a', harness: 'claude-code', state: 'production', expires_at: '2099-01-01T00:00:00.000Z', default_effort: 'low' },
    { model_id: 'vendor/model-b', harness: 'claude-code', state: 'conformant', expires_at: '2099-01-01T00:00:00.000Z', default_effort: 'high' },
    { model_id: 'vendor/model-a', harness: 'codex-cli', state: 'production', expires_at: '2099-01-01T00:00:00.000Z', default_effort: 'xhigh' },
    { model_id: 'vendor/stale', harness: 'claude-code', state: 'production', expires_at: '2000-01-01T00:00:00.000Z', default_effort: 'medium' },
    { model_id: 'vendor/observed', harness: 'claude-code', state: 'observed', expires_at: '2099-01-01T00:00:00.000Z', default_effort: 'medium' },
    { model_id: 'vendor/unknown', harness: 'claude-code', state: 'unknown', expires_at: '2099-01-01T00:00:00.000Z', default_effort: 'medium' },
  ];
  const choose = (modelId, harness = 'claude-code', callerEffort) => workerCapabilitySelection.effectiveEffort({
    callerEffort, capabilities, modelId, harness, now: Date.parse('2026-10-01T00:00:00.000Z'),
  });

  assert.equal(choose('vendor/model-a'), 'low');
  assert.equal(choose('vendor/model-b'), 'high');
  assert.equal(choose('vendor/model-a', 'codex-cli'), null, 'Codex must ignore Claude effort defaults');
  assert.equal(choose('vendor/stale'), null);
  assert.equal(choose('vendor/observed'), null);
  assert.equal(choose('vendor/unknown'), null);
  assert.equal(choose('vendor/legacy'), null, 'routes with no matching capability keep the legacy behavior');
  assert.equal(choose('vendor/model-a', 'claude-code', 'xhigh'), 'xhigh', 'an explicit caller value wins');
});

test('profiled workers select one live exact capability and pin its positive revision', () => {
  const now = Date.parse('2026-10-01T00:00:00.000Z');
  const matching = { model_id: 'vendor/model-a', harness: 'claude-code', generation_protocol: 'anthropic-messages', count_tokens_mode: 'unsupported', count_tokenizer: null, max_output_tokens: null, reasoning_field: null, effort_params: null, state: 'production', revision: 12, expires_at: '2099-01-01T00:00:00Z' };
  assert.equal(workerCapabilitySelection.selectCapability({ capabilities: [matching], modelId: matching.model_id, harness: matching.harness, now }), matching);
  assert.equal(workerCapabilitySelection.selectCapability({ capabilities: [], modelId: matching.model_id, harness: matching.harness, now }), null);
  assert.equal(workerCapabilitySelection.selectCapability({ capabilities: [matching, matching], modelId: matching.model_id, harness: matching.harness, now }), null);
  assert.equal(workerCapabilitySelection.selectCapability({ capabilities: [{ ...matching, expires_at: '2000-01-01T00:00:00Z' }], modelId: matching.model_id, harness: matching.harness, now }), null);
  assert.equal(workerCapabilitySelection.selectCapability({ capabilities: [{ ...matching, state: 'observed' }], modelId: matching.model_id, harness: matching.harness, now }), null);
});

test('implementation workers use a bounded baseline without verified capability, but fail closed on unsafe records', () => {
  const now = Date.parse('2026-10-01T00:00:00.000Z');
  const args = { workerProfile: 'implementation', capabilities: [], modelId: 'vendor/model-a', harness: 'claude-code', now };
  const baseline = workerCapabilitySelection.forLaunch(args);
  assert.equal(baseline.missing, false);
  assert.equal(baseline.capability, null);
  assert.equal(baseline.revision, '');
  assert.equal(baseline.basis, 'route-default-v1');
  assert.equal(baseline.error, '');

  const quarantined = { model_id: args.modelId, harness: args.harness, state: 'quarantined' };
  assert.equal(workerCapabilitySelection.forLaunch({ ...args, capabilities: [quarantined] }).error, 'worker_capability_unavailable');
  const malformedUsable = { model_id: args.modelId, harness: args.harness, state: 'production', revision: 1, expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'unsupported' };
  assert.equal(workerCapabilitySelection.forLaunch({ ...args, capabilities: [malformedUsable] }).error, 'worker_capability_unavailable');
  const protectedOverride = {
    model_id: args.modelId, harness: args.harness, state: 'production', revision: 2,
    expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'anthropic-messages',
    count_tokens_mode: 'unsupported', count_tokenizer: null, max_output_tokens: null,
    reasoning_field: null, effort_params: { medium: { max_tokens: 1 } },
  };
  assert.equal(workerCapabilitySelection.forLaunch({ ...args, capabilities: [protectedOverride] }).error, 'worker_capability_unavailable');
  assert.equal(workerCapabilitySelection.forLaunch({ ...args, capabilities: [quarantined, quarantined] }).error, 'worker_capability_unavailable');
});

test('verified capability selection rejects protocols the selected harness cannot serve', () => {
  const now = Date.parse('2026-10-01T00:00:00.000Z');
  for (const [harness, generation_protocol] of [
    ['claude-code', 'openai-responses'],
    ['codex-cli', 'anthropic-messages'],
  ]) {
    const record = {
      model_id: 'vendor/model-a', harness, generation_protocol,
      state: 'production', revision: 3, expires_at: '2099-01-01T00:00:00Z',
      count_tokens_mode: 'unsupported', count_tokenizer: null, max_output_tokens: null,
      reasoning_field: null, effort_params: null,
    };
    assert.equal(workerCapabilitySelection.forLaunch({
      workerProfile: 'implementation', capabilities: [record], modelId: record.model_id, harness, now,
    }).error, 'worker_capability_unavailable');
  }
});

test('a cross-harness verified protocol rejects implementation launch before proxy or session work', async () => {
  await withTempBrief(async ({ cwd, briefPath }) => {
    const badCapability = {
      model_id: 'vendor/model-a', harness: 'claude-code', generation_protocol: 'openai-responses',
      state: 'production', revision: 3, expires_at: '2099-01-01T00:00:00Z',
      count_tokens_mode: 'unsupported', count_tokenizer: null, max_output_tokens: null,
      reasoning_field: null, effort_params: null,
    };
    const { deps, calls } = makeDeps({ providers: [{
      id: 'bad-capability-route', enabled: true, routable: true,
      upstream_apis: ['anthropic-messages'], base_url: 'https://x', worker_capabilities: [badCapability],
    }] });
    delegateWorker.configure(deps);
    await assert.rejects(
      () => delegateWorker.createWorkerSession({
        cwd, briefPath, agent: 'claude', route: 'bad-capability-route', model: badCapability.model_id,
        workerProfile: 'implementation', parentAgentSessionId: LEAD,
      }),
      (error) => { assert.equal(error.code, 'worker_capability_unavailable'); return true; },
    );
    assert.equal(calls.isRunning, 0);
    assert.equal(calls.mintWorkerToken, 0);
    assert.equal(calls.createSession, 0);
  });
});

test('capability selection and proxy validator use the same injected expiry clock', () => {
  const record = {
    model_id: 'vendor/model-a', harness: 'claude-code', generation_protocol: 'anthropic-messages',
    state: 'production', revision: 4, expires_at: '2026-10-02T00:00:00Z',
    count_tokens_mode: 'unsupported', count_tokenizer: null, max_output_tokens: null,
    reasoning_field: null, effort_params: null,
  };
  const route = { workerCapabilities: [record] };
  const beforeExpiry = Date.parse('2026-10-01T00:00:00Z');
  const selection = workerCapabilitySelection.forLaunch({
    workerProfile: 'implementation', capabilities: [record], modelId: record.model_id,
    harness: record.harness, now: beforeExpiry,
  });
  const proxyResult = require('../lib/model-proxy/routes').workerCapabilityForModel(
    route, record.model_id, record.harness, { now: beforeExpiry },
  );
  assert.equal(selection.capability, record);
  assert.equal(proxyResult.capability, record);
  const afterExpiry = Date.parse('2026-10-03T00:00:00Z');
  assert.equal(workerCapabilitySelection.forLaunch({
    workerProfile: 'implementation', capabilities: [record], modelId: record.model_id,
    harness: record.harness, now: afterExpiry,
  }).basis, 'route-default-v1');
  assert.deepEqual(require('../lib/model-proxy/routes').workerCapabilityForModel(
    route, record.model_id, record.harness, { now: afterExpiry },
  ), { capability: null, invalid: false });
});

test('profiled workers reject stale or corrupted harness protocol records before launch selection', () => {
  const now = Date.parse('2026-10-01T00:00:00.000Z');
  for (const [harness, generation_protocol] of [
    ['claude-code', 'openai-responses'],
    ['codex-cli', 'anthropic-messages'],
  ]) {
    const record = {
      model_id: 'vendor/model-a', harness, generation_protocol,
      state: 'production', revision: 12, expires_at: '2099-01-01T00:00:00Z',
    };
    assert.equal(workerCapabilitySelection.selectCapability({
      capabilities: [record], modelId: record.model_id, harness, now,
    }), null);
    const selected = workerCapabilitySelection.forLaunch({
      workerProfile: 'production', capabilities: [record], modelId: record.model_id, harness,
    });
    assert.equal(selected.missing, true);
    assert.equal(selected.capability, null);
  }
  const legacy = workerCapabilitySelection.forLaunch({
    workerProfile: 'legacy', capabilities: [{
      model_id: 'vendor/model-a', harness: 'claude-code', generation_protocol: 'openai-responses',
      count_tokens_mode: 'unsupported', count_tokenizer: null, max_output_tokens: null, reasoning_field: null, effort_params: null,
      state: 'production', revision: 12, expires_at: '2099-01-01T00:00:00Z', default_effort: 'high',
    }], modelId: 'vendor/model-a', harness: 'claude-code',
  });
  assert.equal(legacy.missing, false);
});

// Truth-table pin: the inline predicate in _resolveRoute must agree with the real
// packages/agent/llm/worker-route.js servableAgents() for every subset of the three upstream apis
// -- a static relative require (dynamic-require-lint disallows a computed/path.join'd
// require target) so it still works in any checkout, since the two packages are always
// siblings under the same worktree root.
test('inline servability predicate agrees with packages/agent/llm/worker-route.js servableAgents for all 8 api subsets', async () => {
  const { servableAgents } = require('@memda/agent/llm/worker-route.js');

  const ALL_APIS = ['anthropic-messages', 'openai-responses', 'openai-chat'];
  const subsets = [];
  for (let mask = 0; mask < 8; mask += 1) {
    subsets.push(ALL_APIS.filter((_, index) => (mask & (1 << index)) !== 0));
  }

  for (const apis of subsets) {
    delegateWorker.configure(makeDeps({
      providers: [{ id: 'r', enabled: true, routable: true, upstream_apis: apis, base_url: 'https://x' }],
    }).deps);
    const expectedAgents = servableAgents(apis);
    for (const agent of ['claude', 'codex']) {
      const shouldServe = expectedAgents.includes(agent);
      if (shouldServe) {
        const resolved = await _resolveRoute({ route: 'r', model: 'm', agent });
        assert.deepEqual(resolved.upstreamApis, apis, `agent=${agent} apis=${apis.join(',')}`);
      } else {
        await assert.rejects(
          () => _resolveRoute({ route: 'r', model: 'm', agent }),
          (err) => { assert.equal(err.code, 'route_not_servable'); return true; },
          `agent=${agent} apis=${apis.join(',')} expected to be rejected`,
        );
      }
    }
  }
});

test('readiness probe attempt timeout fits a slow-TLS gateway (3-5s round trips): first attempt >= 5000ms', async () => {
  const seen = [];
  delegateWorker.configure({
    oauthProxySupervisor: { probeRoute: async (_alias, opts) => { seen.push(opts.timeoutMs); return { reachable: true }; } },
  });
  await _internals._probeUpstream({ alias: 'slow', baseUrl: 'https://x', budgetMs: 12000 });
  assert.equal(seen.length, 1);
  assert.ok(seen[0] >= 5000, `first attempt timeoutMs ${seen[0]}`);
});

// Server-owned parent evidence is provenance, never a model rule.
// A delegated worker's model is the caller's request (or the ordinary resolver's default when the
// request omits one) -- a queue TL parent can never substitute Opus/Sol into its worker.
const QUEUE_ORIGIN_ROW = {
  ctm_session_id: LEAD, root_ctm_session_id: LEAD, parent_ctm_session_id: '',
  birth_generation: 1, owner_instance_id: 'fixture-owner', source_kind: 'automatic',
  evidence_sha256: '1'.repeat(64),
};

test('queue worker: an explicit Sonnet request reaches the ordinary resolver, unsubstituted', async () => {
  await withTempBrief(async ({ cwd, briefPath }) => {
    const { deps } = makeDeps();
    let captured = null;
    deps.dbModule.getSessionQueueOrigin = async (id) => (id === LEAD ? QUEUE_ORIGIN_ROW : null);
    deps.createSession = async (options) => { captured = options; throw new Error('fixture stops before spawn'); };
    delegateWorker.configure(deps);
    await assert.rejects(delegateWorker.createWorkerSession({ cwd, briefPath, agent: 'claude',
      model: 'claude-sonnet-5', parentAgentSessionId: LEAD, routeSource: 'explicit' }),
    (error) => error.code === 'session_setup_failed');
    assert.equal(captured.model_id, 'claude-sonnet-5',
      'the explicit request is what the worker launches on, under a queue TL or not');
  });
});

for (const queued of [false, true]) {
  test(`queue worker: ${queued ? 'a queue' : 'an ordinary'} parent without an explicit model keeps the ordinary resolver default`, async () => {
    await withTempBrief(async ({ cwd, briefPath }) => {
      const { deps } = makeDeps();
      let captured = null;
      const parentId = queued ? LEAD : 'ordinary-parent-without-origin';
      deps.getSession = (id) => id === parentId ? { id: parentId, cwd } : null;
      deps.dbModule.getSessionQueueOrigin = async (id) => (queued && id === LEAD ? QUEUE_ORIGIN_ROW : null);
      deps.createSession = async (options) => { captured = options; throw new Error('fixture stops before spawn'); };
      delegateWorker.configure(deps);
      await assert.rejects(delegateWorker.createWorkerSession({ cwd, briefPath, agent: 'claude',
        parentAgentSessionId: parentId }), (error) => error.code === 'session_setup_failed');
      assert.equal(captured.model_id, 'claude-sonnet-5',
        'undefined opts.model reaches the existing resolver; no queue Opus/Sol substitution');
    });
  });
}

// --- the measured routing-job pick ------------
// A delegate launch that carries a MEASURED `routing_job` and names no route/model reads Memda's
// effective pick for exactly that job (lib/session-create/subagent-pick.js#readMeasuredRulePick, riding
// the SAME bounded delegate-prefs read as the lead path) and launches on it ONLY when Memda answers
// `source:'rule'`. The read is injected (`deps.memdaClient`), so nothing here spawns a process or
// touches the network.

const ROUTING_JOB = Object.freeze({ role: 'reviewer', job: 'bugfix/recipe/ordinary', condition: 'tools=probe' });

// A REVIEW-shaped brief: no `## Files owned` section, which a `worker_profile: 'review'` launch
// refuses outright (01-read-worker.js#review_brief_owns_files). The job here is a final review's, so
// these launches are reviews.
async function withReviewBrief(fn) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-route-servability-review-'));
  const briefPath = path.join(cwd, 'brief.md');
  fs.writeFileSync(briefPath, '# brief\n\nReview the lane and report a verdict.\n');
  try {
    return await fn({ cwd, briefPath });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

// One configured delegate-worker whose Memda read is `respond` (a pathname -> {status,json} function,
// or one that throws). Returns the read pathnames seen and the options the launch reached createSession
// with (createSession throws so the fixture stops before any spawn).
function memdaDeps(respond) {
  const { deps } = makeDeps({
    providers: [{ id: 'zai-default', enabled: true, routable: true, upstream_apis: ['anthropic-messages'], base_url: 'https://x' }],
  });
  const reads = [];
  const box = { captured: null };
  deps.memdaClient = { requestJson: async (pathname) => { reads.push(pathname); return respond(pathname); } };
  deps.createSession = async (options) => { box.captured = options; throw new Error('fixture stops before spawn'); };
  delegateWorker.configure(deps);
  return { reads, box };
}

const ruleEffective = (effective) => () => ({ status: 200, json: { effective, ladder: [] } });
const launchedRoute = (captured) => JSON.parse(captured.workerRow.launch_json).route;

test('a routing_job whose Memda answer is source:rule launches on the rule\'s route + model', async () => {
  await withReviewBrief(async ({ cwd, briefPath }) => {
    const { reads, box } = memdaDeps(ruleEffective({
      lane: 'routed', model: 'glm-5.2', route_id: 'zai-default', source: 'rule', rule_key: 'reviewer|bugfix/recipe/ordinary|tools=probe',
    }));
    await assert.rejects(
      () => delegateWorker.createWorkerSession({ cwd, briefPath, agent: 'claude', workerProfile: 'review',
        routing_job: ROUTING_JOB, parentAgentSessionId: LEAD }),
      (error) => error.code === 'session_setup_failed',
    );
    assert.equal(reads.length, 1, 'exactly one delegate-prefs read carries the job');
    // The job rides the SAME read as an encoded JSON query param; the session id is the launch\'s parent.
    assert.match(reads[0], /^\/api\/models\/delegate-prefs\?/);
    assert.match(reads[0], /ctm_session_id=lead-ctm-id/);
    assert.match(reads[0], /routing_job=/);
    assert.deepEqual(JSON.parse(decodeURIComponent(reads[0].match(/routing_job=([^&]*)/)[1])), ROUTING_JOB);
    assert.equal(box.captured.model_id, 'glm-5.2', 'the rule\'s model is what the worker launches on');
    assert.equal(launchedRoute(box.captured), 'zai-default', 'the rule\'s route is what the worker launches on');
  });
});

test('a rule on the NATIVE lane pins only the model; the launch keeps its built-in route', async () => {
  await withReviewBrief(async ({ cwd, briefPath }) => {
    const { box } = memdaDeps(ruleEffective({ lane: 'native', model: 'native-placeholder-1', source: 'rule' }));
    await assert.rejects(
      () => delegateWorker.createWorkerSession({ cwd, briefPath, agent: 'claude', workerProfile: 'review',
        routing_job: ROUTING_JOB, parentAgentSessionId: LEAD }),
      (error) => error.code === 'session_setup_failed',
    );
    assert.equal(box.captured.model_id, 'native-placeholder-1');
    assert.equal(launchedRoute(box.captured), 'anthropic-oauth', 'a native rule names no route');
  });
});

test('a read failure / a non-rule source / a malformed answer is today\'s launch, never a substitution', async () => {
  const cases = [
    { name: 'the read throws', respond: () => { throw new Error('memda down'); } },
    { name: 'a non-2xx status', respond: () => ({ status: 503, json: {} }) },
    { name: 'a non-rule source', respond: ruleEffective({ lane: 'routed', model: 'glm-5.2', route_id: 'zai-default', source: 'vendor' }) },
    { name: 'a rule answer missing its route_id', respond: ruleEffective({ lane: 'routed', model: 'glm-5.2', source: 'rule' }) },
    { name: 'a rule answer outside the lane vocabulary', respond: ruleEffective({ lane: 'nonsense', model: 'glm-5.2', source: 'rule' }) },
  ];
  for (const testCase of cases) {
    await withReviewBrief(async ({ cwd, briefPath }) => {
      const { box } = memdaDeps(testCase.respond);
      await assert.rejects(
        () => delegateWorker.createWorkerSession({ cwd, briefPath, agent: 'claude', workerProfile: 'review',
          routing_job: ROUTING_JOB, parentAgentSessionId: LEAD }),
        (error) => error.code === 'session_setup_failed',
        testCase.name,
      );
      assert.equal(box.captured.model_id, 'claude-sonnet-5', `${testCase.name}: the ordinary resolver default`);
      assert.equal(launchedRoute(box.captured), 'anthropic-oauth', `${testCase.name}: the stored default route`);
    });
  }
});

test('a launch with no routing_job never reads Memda\'s delegate-prefs at all', async () => {
  await withReviewBrief(async ({ cwd, briefPath }) => {
    let reads = 0;
    const { box } = memdaDeps(() => { reads += 1; return { status: 200, json: {} }; });
    await assert.rejects(
      () => delegateWorker.createWorkerSession({ cwd, briefPath, agent: 'claude', workerProfile: 'review',
        parentAgentSessionId: LEAD }),
      (error) => error.code === 'session_setup_failed',
    );
    assert.equal(reads, 0, 'no job means the measured read is not even attempted');
    assert.equal(launchedRoute(box.captured), 'anthropic-oauth');
  });
});

// --- the subagent-pick helper and both budgets ------------------------
// The decision moved into subagent-pick.js#applyMeasuredRulePick so the frozen launch
// function (delegate-worker/parts/01-read-worker.js#createWorkerSession) does not grow; the measured read got
// its own, longer budget so the Memda side always finishes before CTM gives up. These
// pin the helper and both budgets directly -- every dep is injected, so nothing here spawns a process
// or touches the network.

const subagentPick = require('../lib/session-create/subagent-pick');

const MEASURED_JOB = Object.freeze({ role: 'reviewer', job: 'bugfix/recipe/ordinary', condition: 'tools=probe' });
const ruleJson = (effective) => ({ requestJson: async () => ({ status: 200, json: { effective } }) });

test('applyMeasuredRulePick launches on a routed rule; a native rule pins only the model', async () => {
  const routed = await subagentPick.applyMeasuredRulePick({
    opts: { routing_job: MEASURED_JOB }, requestModel: undefined, agent: 'claude', ctmSessionId: 'lead-1',
    deps: { memdaClient: ruleJson({ lane: 'routed', model: 'glm-5.2', route_id: 'zai-default', source: 'rule' }) },
  });
  assert.deepEqual(routed, { route: 'zai-default', model: 'glm-5.2' });

  const native = await subagentPick.applyMeasuredRulePick({
    opts: { routing_job: MEASURED_JOB }, requestModel: undefined, agent: 'claude', ctmSessionId: 'lead-1',
    deps: { memdaClient: ruleJson({ lane: 'native', model: 'native-placeholder-1', source: 'rule' }) },
  });
  assert.deepEqual(native, { route: undefined, model: 'native-placeholder-1' });
});

test("an explicit route/model, no job, or a failed read keeps today's launch values", async () => {
  let reads = 0;
  const deps = { memdaClient: { requestJson: async () => { reads += 1; return { status: 200, json: { effective: { lane: 'routed', model: 'x', route_id: 'r', source: 'rule' } } }; } } };
  // An explicit route/model short-circuits the read entirely.
  assert.deepEqual(
    await subagentPick.applyMeasuredRulePick({ opts: { routing_job: MEASURED_JOB, route: 'explicit-route' }, requestModel: 'explicit-model', agent: 'claude', deps }),
    { route: 'explicit-route', model: 'explicit-model' },
  );
  // No job at all: nothing is read.
  assert.deepEqual(
    await subagentPick.applyMeasuredRulePick({ opts: {}, requestModel: 'stored-model', agent: 'claude', deps }),
    { route: undefined, model: 'stored-model' },
  );
  assert.equal(reads, 0, 'neither short-circuit may reach Memda');
  // A failed read is today's values, never a throw.
  const failing = { memdaClient: { requestJson: async () => { throw new Error('memda down'); } } };
  assert.deepEqual(
    await subagentPick.applyMeasuredRulePick({ opts: { routing_job: MEASURED_JOB }, requestModel: undefined, agent: 'claude', ctmSessionId: 's', deps: failing }),
    { route: undefined, model: undefined },
  );
});

test('the measured read arms its own budget; the ordinary read keeps the 1500 ms launch budget', async () => {
  assert.equal(subagentPick.SUBAGENT_PICK_READ_TIMEOUT_MS, 1500);
  assert.equal(subagentPick.MEASURED_RULE_READ_TIMEOUT_MS, 4000);
  const delays = [];
  const deps = {
    memdaClient: ruleJson({ lane: 'native', model: 'm', source: 'rule' }),
    setTimeout: (_fn, ms) => { delays.push(ms); return 1; },
    clearTimeout: () => {},
  };
  // The measured rung (readMeasuredRulePick, and the helper that rides it) uses 4000 ms ...
  await subagentPick.readMeasuredRulePick({ ctmSessionId: 's', agent: 'claude', routingJob: MEASURED_JOB, deps });
  assert.deepEqual(delays, [4000]);
  delays.length = 0;
  await subagentPick.applyMeasuredRulePick({ opts: { routing_job: MEASURED_JOB }, requestModel: undefined, agent: 'claude', ctmSessionId: 's', deps });
  assert.deepEqual(delays, [4000]);
  // ... while every ordinary read keeps 1500 ms.
  delays.length = 0;
  await subagentPick.resolveSubagentPick({ ctmSessionId: 's', agent: 'claude' }, deps);
  assert.deepEqual(delays, [1500]);
});
