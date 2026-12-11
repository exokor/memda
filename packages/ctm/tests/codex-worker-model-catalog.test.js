'use strict';

// The one-model Codex catalog builder and the shared
// decision/writer every launch path uses. The sha256 pin makes a re-vendor of
// lib/codex-worker-base-instructions.md an explicit, reviewed commit.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { buildRoutedCodexModelCatalog, writeRoutedCodexCatalogIfNeeded, loadBaseInstructions, BASE_INSTRUCTIONS_PATH } = require('../lib/codex-worker-model-catalog');
const { selectUpstream } = require('../lib/model-proxy/routes');
// The shared profile
// projection and the lead path it must agree with.
const { resolveRoutedModelProfile } = require('../lib/routed-model-profile');
const { prepareHarnessModelProfile, ADAPTER_VERSION } = require('../lib/harness-model-profile');

// Pinned sha256 of the vendored openai/codex codex-rs/models-manager/prompt.md @ 322bbf4d848.
// Computed once from the vendored file itself; a re-vendor changes it in one reviewed commit.
const BASE_INSTRUCTIONS_SHA256 = 'ac8ae107a0d72fe3476b430afb161ea4e67da2e446d778aefc44828160559807';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codex-catalog-'));
}

// A route feed `model_deployments` entry shaped so validateModelDeployment accepts it
// (version 1, bounded ids, a 64-hex factsRevision, ISO observedAt, unique modalities/levels, and
// limitsSource matching the presence of numeric limits). `routeId` doubles as `providerId` because
// proxy-route-readiness.js:122 matches a deployment on (routeId === alias, providerId === alias,
// wireModelId === model).
function deploymentFacts({
  routeId = 'x', wireModelId = 'm', identityId = null, contextTokens = 272000, limitsSource = 'vendor',
  protocol = 'openai-chat', sourceKey = 'test-fixture', reasoningLevels = ['low', 'medium', 'xhigh'],
  inputModalities = ['text'],
} = {}) {
  return {
    version: 1, providerId: routeId, routeId, wireModelId, identityId: identityId || wireModelId,
    factsRevision: 'a'.repeat(64), protocol, contextTokens, inputTokens: null, maxOutputTokens: null,
    limitsSource, sourceKey, observedAt: '2026-11-12T00:00:00.000Z', inputModalities, toolCalling: null,
    reasoningLevels,
  };
}

// A chat-translate codex resolved route (openai-chat upstream -> selectUpstream mode 'chat-translate').
function chatTranslateResolved({ alias = 'x', model = 'm', deployment } = {}) {
  return { alias, model, upstreamApis: ['openai-chat'], workerCapabilities: [], deployment };
}

// ────────────────────────────────────────────────────────────────────────────
test('the builder carries every required ModelInfo key, with the window/threshold from the profile', () => {
  const profile = { contextTokens: 128000, compactAt: 115200 };
  const { models } = buildRoutedCodexModelCatalog({ model: 'deepseek-v4p1-flash', baseInstructions: 'BASE', profile });
  assert.equal(models.length, 1);
  const entry = models[0];
  for (const key of ['slug', 'display_name', 'supported_reasoning_levels', 'shell_type', 'visibility',
    'supported_in_api', 'priority', 'support_verbosity', 'truncation_policy', 'experimental_supported_tools',
    'base_instructions']) {
    assert.ok(Object.prototype.hasOwnProperty.call(entry, key), `required key "${key}" present`);
  }
  assert.equal(entry.slug, 'deepseek-v4p1-flash');
  assert.equal(entry.display_name, 'deepseek-v4p1-flash');
  assert.deepEqual(entry.supported_reasoning_levels, [
    { effort: 'low', description: 'low' },
    { effort: 'medium', description: 'medium' },
    { effort: 'xhigh', description: 'xhigh' },
  ]);
  assert.equal(entry.default_reasoning_level, 'medium');
  assert.equal(entry.shell_type, 'unified_exec');
  assert.equal(entry.visibility, 'list');
  assert.equal(entry.supported_in_api, true);
  assert.equal(entry.priority, 1);
  assert.equal(entry.support_verbosity, false);
  assert.equal(entry.supports_reasoning_summary_parameter, false);
  assert.deepEqual(entry.truncation_policy, { mode: 'tokens', limit: 10000 });
  assert.deepEqual(entry.experimental_supported_tools, []);
  assert.equal(entry.apply_patch_tool_type, 'freeform');
  assert.equal(entry.supports_search_tool, false);
  assert.deepEqual(entry.input_modalities, ['text']);
  // The window and threshold are the profile's, never a literal.
  assert.equal(entry.context_window, 128000);
  assert.equal(entry.max_context_window, 128000);
  assert.equal(entry.auto_compact_token_limit, 115200);
  assert.equal(entry.base_instructions, 'BASE', 'the caller-supplied instructions land verbatim on the entry');
  // The OpenAI-only wire fields never appear.
  assert.equal('tool_mode' in entry, false);
  assert.equal('multi_agent_version' in entry, false);
  assert.equal('use_responses_lite' in entry, false);
});

test('loadBaseInstructions reads the vendored prompt byte-for-byte and caches it', async () => {
  const text = await loadBaseInstructions();
  assert.equal(text, fs.readFileSync(BASE_INSTRUCTIONS_PATH, 'utf8'));
  assert.equal(await loadBaseInstructions(), text, 'the second call returns the cached read');
});

test('a catalog written through the helper embeds the real vendored instructions', async () => {
  const dir = makeTmpDir();
  const out = await writeRoutedCodexCatalogIfNeeded({
    harness: 'codex-cli',
    resolved: chatTranslateResolved({ deployment: deploymentFacts({ routeId: 'x', wireModelId: 'm' }) }),
    reportPath: path.join(dir, 'sess.md'),
  });
  const parsed = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(parsed.models[0].base_instructions, await loadBaseInstructions());
});

test('sha256 of the vendored base-instructions file equals the pinned constant', () => {
  const bytes = fs.readFileSync(BASE_INSTRUCTIONS_PATH);
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), BASE_INSTRUCTIONS_SHA256);
});

test('a missing/empty/non-string model, baseInstructions, or profile throws TypeError', () => {
  assert.throws(() => buildRoutedCodexModelCatalog(), TypeError);
  assert.throws(() => buildRoutedCodexModelCatalog({}), TypeError);
  assert.throws(() => buildRoutedCodexModelCatalog({ model: '' }), TypeError);
  assert.throws(() => buildRoutedCodexModelCatalog({ model: 7, baseInstructions: 'x' }), TypeError);
  assert.throws(() => buildRoutedCodexModelCatalog({ model: 'm' }), TypeError);
  assert.throws(() => buildRoutedCodexModelCatalog({ model: 'm', baseInstructions: '' }), TypeError);
  assert.throws(() => buildRoutedCodexModelCatalog({ model: 'm', baseInstructions: 7 }), TypeError);
  // The profile is REQUIRED, and its context must be a positive safe integer.
  const base = { model: 'm', baseInstructions: 'x' };
  for (const profile of [undefined, null, {}, { contextTokens: null }, { contextTokens: 0 }, { contextTokens: -1 }, { contextTokens: 1.5 }, { contextTokens: '128000' }]) {
    assert.throws(() => buildRoutedCodexModelCatalog({ ...base, profile }), TypeError, `profile ${JSON.stringify(profile)} refused`);
  }
});

// ────────────────────────────────────────────────────────────────────────────
test('a chat-translate codex-cli resolved writes a 0600 catalog and returns its path', async () => {
  const dir = makeTmpDir();
  const reportPath = path.join(dir, 'sess-1.md');
  const out = await writeRoutedCodexCatalogIfNeeded({
    harness: 'codex-cli',
    resolved: chatTranslateResolved({ model: 'deepseek-v4p1-flash', deployment: deploymentFacts({ routeId: 'x', wireModelId: 'deepseek-v4p1-flash' }) }),
    reportPath,
  });
  assert.equal(out, path.join(dir, 'sess-1.codex-models.json'));
  assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  const parsed = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(parsed.models[0].slug, 'deepseek-v4p1-flash');
  assert.equal(parsed.models[0].apply_patch_tool_type, 'freeform');
});

test('a chat-translate capability wins over a passthrough upstreamApis (selectUpstream is the one rule)', async () => {
  const dir = makeTmpDir();
  const cap = { model_id: 'm2', harness: 'codex-cli', state: 'production', revision: 1,
    expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'openai-chat', count_tokens_mode: 'upstream',
    max_output_tokens: null, reasoning_field: null, effort_params: null };
  const resolved = { alias: 'x', model: 'm2', upstreamApis: ['openai-responses'], workerCapabilities: [cap], deployment: deploymentFacts({ routeId: 'x', wireModelId: 'm2' }) };
  assert.equal(selectUpstream(resolved, 'responses', 'm2').mode, 'chat-translate');
  const out = await writeRoutedCodexCatalogIfNeeded({ harness: 'codex-cli', resolved, reportPath: path.join(dir, 's.md') });
  assert.ok(out && fs.existsSync(out));
});

test('a passthrough resolved writes nothing and returns null', async () => {
  const dir = makeTmpDir();
  const reportPath = path.join(dir, 'sess-1.md');
  const out = await writeRoutedCodexCatalogIfNeeded({
    harness: 'codex-cli',
    resolved: { alias: 'x', model: 'gpt-5.5', upstreamApis: ['openai-responses'], workerCapabilities: [] },
    reportPath,
  });
  assert.equal(out, null);
  assert.equal(fs.existsSync(path.join(dir, 'sess-1.codex-models.json')), false);
});

test('a claude-code harness writes nothing even on a chat-translate resolved', async () => {
  const dir = makeTmpDir();
  const reportPath = path.join(dir, 'sess-1.md');
  const out = await writeRoutedCodexCatalogIfNeeded({
    harness: 'claude-code',
    resolved: { alias: 'x', model: 'm', upstreamApis: ['openai-chat'], workerCapabilities: [] },
    reportPath,
  });
  assert.equal(out, null);
  assert.equal(fs.existsSync(path.join(dir, 'sess-1.codex-models.json')), false);
});

// ───────────────────────────────────────────────────────────────────────────────────
test('the helper overwrites an existing catalog (flag w), so a resume rewrites it', async () => {
  const dir = makeTmpDir();
  const reportPath = path.join(dir, 'sess-1.md');
  const resolved = chatTranslateResolved({ model: 'model-a', deployment: deploymentFacts({ routeId: 'x', wireModelId: 'model-a' }) });
  const first = await writeRoutedCodexCatalogIfNeeded({ harness: 'codex-cli', resolved, reportPath });
  fs.writeFileSync(first, 'SENTINEL-NOT-JSON');
  const second = await writeRoutedCodexCatalogIfNeeded({
    harness: 'codex-cli',
    resolved: chatTranslateResolved({ model: 'model-b', deployment: deploymentFacts({ routeId: 'x', wireModelId: 'model-b' }) }),
    reportPath,
  });
  assert.equal(second, first, 'the same path is rewritten, never a new file');
  assert.equal(JSON.parse(fs.readFileSync(second, 'utf8')).models[0].slug, 'model-b');
});

// ─────────────────────────────────────────────────────────────────
test('two deployments on the same route yield different windows and compaction thresholds', async () => {
  const dir = makeTmpDir();
  const small = chatTranslateResolved({ alias: 'r', model: 'm', deployment: deploymentFacts({ routeId: 'r', contextTokens: 128000 }) });
  const big = chatTranslateResolved({ alias: 'r', model: 'm', deployment: deploymentFacts({ routeId: 'r', contextTokens: 1048576 }) });
  const p1 = await writeRoutedCodexCatalogIfNeeded({ harness: 'codex-cli', resolved: small, reportPath: path.join(dir, 'small.md') });
  const p2 = await writeRoutedCodexCatalogIfNeeded({ harness: 'codex-cli', resolved: big, reportPath: path.join(dir, 'big.md') });
  const c1 = JSON.parse(fs.readFileSync(p1, 'utf8')).models[0];
  const c2 = JSON.parse(fs.readFileSync(p2, 'utf8')).models[0];
  assert.equal(c1.context_window, 128000, 'the 128k deployment carries its own window');
  assert.equal(c1.max_context_window, 128000);
  assert.equal(c1.auto_compact_token_limit, 115200, 'min(policy 244800, floor(0.9*128000)) = 115200');
  assert.equal(c2.context_window, 1048576, 'the 1M deployment carries its own window');
  assert.equal(c2.max_context_window, 1048576);
  assert.equal(c2.auto_compact_token_limit, 244800, 'the policy value is below 90% of 1M, so it wins');
  assert.notEqual(JSON.stringify(c1), JSON.stringify(c2), 'the two catalogs differ');
  // The same predicate through the profile directly.
  assert.equal(resolveRoutedModelProfile(small.deployment, { compactAt: 244800 }).compactAt, 115200);
  assert.equal(resolveRoutedModelProfile(big.deployment, { compactAt: 244800 }).compactAt, 244800);
  assert.equal(resolveRoutedModelProfile(small.deployment).compactAt, 115200, 'no policy value -> 90% of the window');
});

// ─────────────────────────────────────────────────────────────
test('an unknown deployment context is refused and writes NOTHING (chat-translate codex)', async () => {
  const dir = makeTmpDir();
  const unknownContext = deploymentFacts({ contextTokens: null, limitsSource: 'unknown' });
  for (const [name, deployment] of [['null', null], ['unknown-context', unknownContext]]) {
    const reportPath = path.join(dir, `sess-${name}.md`);
    await assert.rejects(
      () => writeRoutedCodexCatalogIfNeeded({ harness: 'codex-cli', resolved: chatTranslateResolved({ deployment }), reportPath }),
      (error) => error && error.code === 'model_context_unknown',
      `${name} deployment is refused with model_context_unknown`,
    );
    assert.equal(fs.existsSync(path.join(dir, `sess-${name}.codex-models.json`)), false, `${name}: no catalog file written`);
  }
});

test('resolveRoutedModelProfile refuses the same code/message the lead throws', async () => {
  const unknownContext = deploymentFacts({ contextTokens: null, limitsSource: 'unknown' });
  // (a) a present row whose context is unknown -- both paths throw the SAME code and message.
  let workerErr;
  try { resolveRoutedModelProfile(unknownContext); } catch (error) { workerErr = error; }
  let leadErr;
  try {
    await prepareHarnessModelProfile({
      harness: 'claude-code', deployment: unknownContext, artifactRoot: os.tmpdir(),
      signal: new AbortController().signal, adapterVersion: ADAPTER_VERSION, cliVersion: '1.0.0',
    });
  } catch (error) { leadErr = error; }
  assert.equal(workerErr.code, 'model_context_unknown');
  assert.equal(leadErr.code, 'model_context_unknown');
  assert.equal(workerErr.message, leadErr.message, 'the worker and the lead throw the identical message');
  // (b) an absent deployment row is the same refusal (fail closed, not a TypeError).
  assert.throws(() => resolveRoutedModelProfile(null), (error) => error.code === 'model_context_unknown');
  assert.throws(() => resolveRoutedModelProfile(undefined), (error) => error.code === 'model_context_unknown');
});

// (resume launch): the resume path (worker-continuation.js) writes the catalog with the
// SAME helper and passes it as modelCatalogPath into resolveWorkerLaunchParams.
const { createWorkerContinuation } = require('../lib/session-create/worker-continuation');

test('a codex-cli resume writes the catalog and passes modelCatalogPath into the launch', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const reportPath = path.join(dir, 'worker-reports', `${id}.md`);
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, '# generation 1');
  const transcript = path.join(dir, 'provider.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  let row = {
    ctm_session_id: id, generation: 1, agent: 'codex', route_alias: 'deepseek-route', model: 'deepseek-v4p1-flash',
    parent_ctm_session_id: 'lead-ctm-id', terminal_at: '2026-10-01T00:00:00.000Z', terminal_status: 'exited',
    report_path: reportPath,
    launch_json: JSON.stringify({
      cwd: dir, agent: 'codex', harness: 'codex-cli', workerProfile: 'legacy',
      route: 'deepseek-route', model: 'deepseek-v4p1-flash', briefPath: path.join(dir, 'brief.md'),
    }),
    runtime_json: JSON.stringify({ generation: 1 }),
  };
  let session = { _exitCode: 1, _exited: true };
  const launchOptions = [];
  const continuation = createWorkerContinuation({
    getDeps: () => ({
      dbModule: {
        getWorkerSession: (workerId) => (workerId === id ? row : null),
        getAgentSessionByCtmId: () => ({ jsonl_path: transcript, agent_session_id: 's', provider: 'codex', title: 'w' }),
        updateWorkerSession: (_id, patch) => { row = { ...row, ...patch }; return true; },
      },
      getSession: (sessId) => (sessId === id ? session : sessId === 'lead-ctm-id' ? { id: 'lead-ctm-id', cwd: dir } : null),
      findProjectConfig: () => ({ data: {} }),
      oauthProxySupervisor: { isRunning: () => true, mintWorkerToken: async () => 'fresh', revokeWorkerToken: async () => {} },
      oauthProxyPort: () => 3999,
      resolveTranscriptSource: async () => ({ state: 'plain' }),
      readTranscriptHead: async () => '{}',
      createSession: async (options) => { session = { id, ...options }; return session; },
    }),
    admission: { admit: () => ({ ok: true }) },
    helpers: {
      resolveParent: (deps, parentInput) => (parentInput === 'lead-ctm-id'
        ? { parent_ctm_session_id: 'lead-ctm-id', parent_resolution: 'live' }
        : { parent_ctm_session_id: '', parent_resolution: 'unresolved' }),
      resolveRoute: async ({ route, model }) => ({ alias: route, model, baseUrl: 'http://local-proxy.invalid', upstreamApis: ['openai-chat'], workerCapabilities: [],
        // The resume path's resolved route carries the deployment, so the catalog write
        // succeeds -- this test only passes if worker-continuation.js passes `resolved` through.
        deployment: deploymentFacts({ routeId: route, wireModelId: model }) }),
      waitForProxyHealth: async () => true, pushRoutesIfNeeded: async () => {}, probeUpstream: async () => {},
      reportPathForSession: () => reportPath, lastMessagePathForSession: () => path.join(dir, 'worker-reports', `${id}.last.md`),
      resolveWorkerLaunchParams: (options) => { launchOptions.push(options); return { cmd: 'codex', args: [], env: {} }; },
      tokenTtlMs: 60000,
    },
  });
  const result = await continuation.resumeWorkerSession(id, {
    message: 'continue', clientMessageId: 'catalog-resume-1', parentAgentSessionId: 'lead-ctm-id',
  });
  assert.equal(result.accepted, true);
  const expected = path.join(dir, 'worker-reports', `${id}.codex-models.json`);
  assert.equal(launchOptions.length, 1);
  assert.equal(launchOptions[0].modelCatalogPath, expected, 'the resume passes the catalog path into the launch');
  assert.ok(fs.existsSync(expected), 'the resume wrote the catalog file');
  assert.equal(JSON.parse(fs.readFileSync(expected, 'utf8')).models[0].slug, 'deepseek-v4p1-flash');
  assert.equal(fs.statSync(expected).mode & 0o777, 0o600);
});

// Both call sites must pass the resolved deployment through to the catalog helper.
// The resume call site is proven behaviourally above (its catalog write only succeeds because
// worker-continuation.js forwards `resolved`, deployment included). The create call site
// (01-read-worker.js) has no cheap behavioural harness, so it is pinned by source: the destructure
// must pull `deployment` off _resolveRoute and the catalog call must carry it in `resolved`.
test('the create path destructures and forwards the resolved deployment', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'delegate-worker', 'parts', '01-read-worker.js'), 'utf8');
  assert.match(src, /const \{[^}]*\bdeployment\b[^}]*\} = await S\._resolveRoute\(/,
    '_resolveRoute result is destructured with `deployment`');
  // The create path now routes the catalog write through the module-level
  // _writeWorkerCatalog helper (which owns the fail-closed error mapping), so the call site is
  // `_writeWorkerCatalog({ harness, resolved: {... deployment } })` -- the helper then calls
  // S.writeRoutedCodexCatalogIfNeeded. Match the call-site shape (helper name tolerant).
  assert.match(src, /WorkerCatalog\(\{\s*harness,[^}]*resolved:\s*\{[^}]*\bdeployment\b[^}]*\}/,
    'the catalog call passes `deployment` inside `resolved`');
  assert.match(src, /err\.code === 'model_context_unknown'[\s\S]{0,120}model_context_unknown', 409/,
    'an unknown context is mapped to a 409 model_context_unknown DelegateError');
});

test('the resume path preserves model_context_unknown instead of session_setup_failed', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'worker-continuation.js'), 'utf8');
  assert.match(src, /writeRoutedCodexCatalogIfNeeded\(\{[\s\S]{0,200}?resolved,\s*reportPath/,
    'the resume passes the whole resolved route (deployment included)');
  assert.match(src, /error\.code === 'model_context_unknown' \? 'model_context_unknown' : 'session_setup_failed'/,
    'the resume keeps the model_context_unknown code');
});

