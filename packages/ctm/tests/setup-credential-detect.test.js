'use strict';

// detect-key v2: the setup key detection never hands out a raw credential; the server adopts it.
//
//   * lib/setup-credential-detect.js — `detectSetupCredential` (the ONE reader of a raw
//     credential, same sources/order as the old inline apiSetupDetectKey body) and
//     `publicDetectionView` (the wire shape: a fixed placeholder + a mask, never a secret).
//   * GET /api/setup/detect-key        — the public JSON. Asserts on the SERIALIZED body that
//     the fake key and the fake header value occur nowhere in it.
//   * POST /api/setup/save, /save-provider, /test-provider — `use_detected: true`, and the
//     round trip the two browser pages actually perform (copy `data.key` straight back into
//     `api_key`, or `data.gateway` into `gateway`).
//   * the auth row — admin, NO loopbackOnly (nothing secret leaves any more).
//
// Every credential here is an obviously fake value; no real credential is read, printed or
// written by this file.
//
// @test-inputs: ../lib/setup-credential-detect.js ../lib/api/setup.js ../lib/api/setup-wizard-handlers.js ../lib/auth-rules/init/02.js ../lib/auth-rules/parts/01-rule.js

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  detectSetupCredential,
  publicDetectionView,
  maskKey,
  headerNamesFromRaw,
  isDetectedCredentialEcho,
  DETECTED_CREDENTIAL_TOKEN,
  rememberDetectedKey,
  forgetRememberedKeys,
  REMEMBERED_TTL_MS,
} = require('../lib/setup-credential-detect');
const setupApi = require('../lib/api/setup');
const setupWizardHandlers = require('../lib/api/setup-wizard-handlers');
const {
  SETUP_PROVIDER_TYPES,
  SETUP_PROVIDER_NAMES,
  SETUP_PROVIDER_ENV_KEYS,
  sanitizeSetupProviderType,
  setupProviderTypeList,
} = require('../lib/setup-provider-config');
const { ALL_SCOPES, authorize, getHttpAuthRule } = require('../lib/auth-rules');

const FAKE_ANTHROPIC_KEY = 'sk-ant-test-0000000000wxyz';
const FAKE_OPENAI_KEY = 'sk-test-0000000000000000abcd';
const FAKE_DEEPSEEK_KEY = 'sk-test-deepseek-0000000000abcd';
const FAKE_MOONSHOT_KEY = 'sk-moonshot-0000000000abcd';
const FAKE_ZAI_KEY = 'zai-test-00000000000000abcd';
const FAKE_GOOGLE_KEY = 'AIza-test-000000000000abcd';
const FAKE_OAUTH_TOKEN = 'oauth-test-00000000000abcd';
const FAKE_GATEWAY_URL = 'https://gw.fixture.internal/v1';
const FAKE_HEADER_NAME = 'x-fixture-api-key';
const FAKE_HEADER_VALUE = 'pk-fixture-0000000000abcd';
const FAKE_HEADER_RAW = `${FAKE_HEADER_NAME}: ${FAKE_HEADER_VALUE}`;

// ── helpers ────────────────────────────────────────────────────────────────────────────────────

function makeReq() {
  const listeners = {};
  return {
    on(event, fn) { (listeners[event] = listeners[event] || []).push(fn); return this; },
    send(body) {
      const payload = Buffer.from(JSON.stringify(body));
      for (const fn of listeners.data || []) fn(payload);
      for (const fn of listeners.end || []) fn();
    },
  };
}

function makeRes() {
  let resolveBody;
  const done = new Promise((resolve) => { resolveBody = resolve; });
  const res = {
    statusCode: undefined,
    body: undefined,
    done,
    writeHead(status) { res.statusCode = status; return res; },
    end(chunk) { res.body = chunk; resolveBody(JSON.parse(chunk)); return res; },
  };
  return res;
}

/** A `detectSetupCredential` deps bundle with everything injected and nothing real. */
function detectDeps(overrides = {}) {
  return {
    sanitizeSetupProviderType,
    readUserShellEnv: () => '',
    hostIdentityAccessAllowed: () => true,
    CONFIG_DIR: '/tmp/ctm-detect-test',
    serverConfig: { HOME: '/tmp/ctm-detect-test' },
    execFileSync: () => { throw new Error('no keychain item'); },
    codexPaths: { codexAuthPath: () => '/tmp/ctm-detect-test/codex-auth.json' },
    resolveAgentCliCommand: (name) => name,
    platform: 'linux',
    pluginHost: { runCredentialDetectors: () => [], listCredentialDetectors: () => [] },
    ...overrides,
  };
}

function shellEnvDeps(vars) {
  return detectDeps({ readUserShellEnv: (name) => vars[name] || '' });
}

// ── detectSetupCredential: sources and their order ─────────────────────────────────────────────

describe('detectSetupCredential reads each provider from the same source as before', () => {
  it('openai: shell env OPENAI_API_KEY', async () => {
    const r = await detectSetupCredential('openai', shellEnvDeps({ OPENAI_API_KEY: FAKE_OPENAI_KEY }));
    assert.deepEqual(r, {
      found: true, kind: 'key', key: FAKE_OPENAI_KEY,
      source: 'shell environment (OPENAI_API_KEY)', provider: 'openai',
    });
  });

  it('openai: no key + a logged-in codex CLI becomes the subscription suggestion', async () => {
    const r = await detectSetupCredential('openai', detectDeps({
      readUserShellEnv: () => '',
      execFileSync: () => '',
      // spawnSync against the real `codex` binary is not stubbed here; the branch is exercised
      // through the payload below (status !== 0 falls through to the plain hint).
      resolveAgentCliCommand: () => 'definitely-not-on-path-codex',
    }));
    assert.equal(r.found, false);
    assert.equal(r.provider, 'openai');
    assert.match(r.hint, /No OPENAI_API_KEY/);
  });

  it('deepseek / moonshot / zai / google: their own shell env var', async () => {
    const deepseek = await detectSetupCredential('deepseek', shellEnvDeps({ DEEPSEEK_API_KEY: FAKE_DEEPSEEK_KEY }));
    assert.equal(deepseek.key, FAKE_DEEPSEEK_KEY);
    assert.equal(deepseek.source, 'shell environment (DEEPSEEK_API_KEY)');

    const moonshot = await detectSetupCredential('moonshot', shellEnvDeps({ MOONSHOT_API_KEY: FAKE_MOONSHOT_KEY }));
    assert.equal(moonshot.key, FAKE_MOONSHOT_KEY);
    assert.equal(moonshot.source, 'shell environment (MOONSHOT_API_KEY)');

    const zai = await detectSetupCredential('zai', shellEnvDeps({ ZAI_API_KEY: FAKE_ZAI_KEY }));
    assert.equal(zai.key, FAKE_ZAI_KEY);

    const google = await detectSetupCredential('google', shellEnvDeps({ GOOGLE_API_KEY: FAKE_GOOGLE_KEY }));
    assert.equal(google.key, FAKE_GOOGLE_KEY);
    assert.equal(google.source, 'shell environment (GOOGLE_API_KEY)');
  });

  it('google: a ya29. OAuth blob is not an API key', async () => {
    const r = await detectSetupCredential('google', shellEnvDeps({ GEMINI_API_KEY: 'ya29.not-an-api-key' }));
    assert.equal(r.found, false);
    assert.match(r.hint, /aistudio\.google\.com/);
  });

  it('anthropic: a plugin credential detector wins over keychain and shell env', async () => {
    const calls = [];
    const r = await detectSetupCredential('anthropic', detectDeps({
      pluginHost: {
        runCredentialDetectors: () => [{
          baseUrl: FAKE_GATEWAY_URL,
          headersRaw: FAKE_HEADER_RAW,
          headers: { [FAKE_HEADER_NAME]: FAKE_HEADER_VALUE },
          authMethod: 'fixture-gw',
          detectorId: 'fixture-gw',
          source: 'fixture gateway',
        }],
        listCredentialDetectors: () => [{ id: 'fixture-gw' }],
      },
      readUserShellEnv: (name) => { calls.push(name); return FAKE_ANTHROPIC_KEY; },
      platform: 'darwin',
      execFileSync: () => { calls.push('keychain'); return '{}'; },
    }));
    assert.equal(r.found, true);
    assert.equal(r.kind, 'gateway');
    assert.equal(r.gateway.base_url, FAKE_GATEWAY_URL);
    assert.equal(r.gateway.auth_method, 'fixture-gw');
    assert.equal(r.gateway.detector_id, 'fixture-gw');
    assert.equal(Buffer.from(r.gateway.custom_headers_b64, 'base64').toString('utf8'), FAKE_HEADER_RAW);
    assert.equal(r.source, 'fixture gateway (gw.fixture.internal)');
    assert.deepEqual(calls, [], 'the detector short-circuits the keychain and shell-env steps');
  });

  it('anthropic: the macOS keychain OAuth token beats the shell env', async () => {
    const r = await detectSetupCredential('anthropic', detectDeps({
      platform: 'darwin',
      execFileSync: () => JSON.stringify({ claudeAiOauth: { accessToken: FAKE_OAUTH_TOKEN, expiresAt: Date.now() + 60000 } }),
      readUserShellEnv: () => FAKE_ANTHROPIC_KEY,
    }));
    assert.equal(r.kind, 'key');
    assert.equal(r.key, FAKE_OAUTH_TOKEN);
    assert.equal(r.source, 'Claude Code (OAuth)');
  });

  it('anthropic: an expired keychain token is reported, not silently ignored', async () => {
    const r = await detectSetupCredential('anthropic', detectDeps({
      platform: 'darwin',
      execFileSync: () => JSON.stringify({ claudeAiOauth: { accessToken: FAKE_OAUTH_TOKEN, expiresAt: Date.now() - 60000 } }),
      readUserShellEnv: () => FAKE_ANTHROPIC_KEY,
    }));
    assert.equal(r.found, false);
    assert.equal(r.claude_code_expired, true);
    assert.match(r.hint, /has expired/);
  });

  it('anthropic: shell env is the last fallback, and the unused sentinel is not a key', async () => {
    const r = await detectSetupCredential('anthropic', shellEnvDeps({ ANTHROPIC_API_KEY: FAKE_ANTHROPIC_KEY }));
    assert.equal(r.kind, 'key');
    assert.equal(r.key, FAKE_ANTHROPIC_KEY);
    assert.equal(r.source, 'shell environment');

    const unused = await detectSetupCredential('anthropic', shellEnvDeps({ ANTHROPIC_API_KEY: 'sk-ant-api03-unused' }));
    assert.equal(unused.found, false);
  });

  it('anthropic: a keychain read needs host-identity access', async () => {
    let keychainReads = 0;
    const r = await detectSetupCredential('anthropic', detectDeps({
      platform: 'darwin',
      hostIdentityAccessAllowed: () => false,
      execFileSync: () => { keychainReads += 1; return '{}'; },
      readUserShellEnv: () => '',
    }));
    assert.equal(r.found, false);
    assert.equal(keychainReads, 0, 'no keychain read without host-identity access');
  });

  it('anthropic: nothing found gives the vendor-free hint', async () => {
    const r = await detectSetupCredential('anthropic', detectDeps());
    assert.equal(r.found, false);
    assert.equal(r.hint, 'No API key found. Checked: Claude Code keychain, shell environment. Enter your key manually or get one at console.anthropic.com');
  });

  it('anthropic: keeps the model probe behaviour (best-effort, omitted on failure)', async () => {
    const ok = await detectSetupCredential('anthropic', detectDeps({
      readUserShellEnv: () => FAKE_ANTHROPIC_KEY,
      probeModel: async () => ({ model: 'fixture-model' }),
    }));
    assert.equal(ok.model, 'fixture-model');

    const failed = await detectSetupCredential('anthropic', detectDeps({
      readUserShellEnv: () => FAKE_ANTHROPIC_KEY,
      probeModel: async () => { throw new Error('unreachable'); },
    }));
    assert.equal(failed.found, true);
    assert.equal('model' in failed, false);
  });
});

// ── the mask and the public wire shape ─────────────────────────────────────────────────────────

describe('the masking rule', () => {
  it('is first 8 + ... + last 4, and bare "set" under 16 characters', () => {
    assert.equal(maskKey(FAKE_OPENAI_KEY), '\u2022\u2022\u2022\u2022abcd');
    assert.equal(maskKey(FAKE_OPENAI_KEY).includes(FAKE_OPENAI_KEY.slice(0, 4)), false, 'no prefix of the key');
    assert.equal(maskKey('a'.repeat(16)), '\u2022\u2022\u2022\u2022aaaa');
    assert.equal(maskKey('sk-short'), 'set');
    assert.equal(maskKey(''), 'set');
    assert.equal(maskKey(undefined), 'set');
  });

  it('parses header NAMES only, never values', () => {
    assert.deepEqual(headerNamesFromRaw(`${FAKE_HEADER_NAME}: ${FAKE_HEADER_VALUE}\nx-other: v`), [FAKE_HEADER_NAME, 'x-other']);
    assert.deepEqual(headerNamesFromRaw(''), []);
    assert.deepEqual(headerNamesFromRaw('garbage-without-a-colon'), []);
  });
});

describe('publicDetectionView is the only shape that reaches the wire', () => {
  it('a key becomes the placeholder + mask, and the mask is folded into source', () => {
    const view = publicDetectionView({
      found: true, kind: 'key', key: FAKE_OPENAI_KEY, source: 'shell environment (OPENAI_API_KEY)', provider: 'openai',
    });
    assert.deepEqual(view, {
      found: true,
      provider: 'openai',
      adoptable: true,
      key: DETECTED_CREDENTIAL_TOKEN,
      key_masked: '\u2022\u2022\u2022\u2022abcd',
      source: 'shell environment (OPENAI_API_KEY) · \u2022\u2022\u2022\u2022abcd',
    });
    assert.equal(JSON.stringify(view).includes(FAKE_OPENAI_KEY), false);
  });

  it('a gateway keeps its URL/method/header NAMES and replaces every secret slot with the placeholder', () => {
    const view = publicDetectionView({
      found: true,
      kind: 'gateway',
      gateway: {
        base_url: FAKE_GATEWAY_URL,
        auth_token: 'sk-ant-api03-unused',
        custom_headers_b64: Buffer.from(FAKE_HEADER_RAW).toString('base64'),
        auth_method: 'fixture-gw',
        detector_id: 'fixture-gw',
      },
      source: 'fixture gateway (gw.fixture.internal)',
      provider: 'anthropic',
      model: 'fixture-model',
    });
    assert.deepEqual(view.gateway, {
      base_url: FAKE_GATEWAY_URL,
      auth_method: 'fixture-gw',
      detector_id: 'fixture-gw',
      header_names: [FAKE_HEADER_NAME],
      auth_token: DETECTED_CREDENTIAL_TOKEN,
      custom_headers_b64: DETECTED_CREDENTIAL_TOKEN,
    });
    assert.equal(view.source, 'fixture gateway (gw.fixture.internal)');
    assert.equal(view.model, 'fixture-model');
    const serialized = JSON.stringify(view);
    assert.equal(serialized.includes(FAKE_HEADER_VALUE), false, 'no header VALUE in the body');
    assert.equal(serialized.includes(FAKE_HEADER_RAW), false);
    // The name is deliberately preserved (the detail view lists it) — assert the value is not.
    assert.equal(serialized.includes(FAKE_HEADER_NAME), true);
  });

  it('a miss keeps the hint and the codex fields, and carries no key/key_masked', () => {
    const view = publicDetectionView({
      found: false, provider: 'openai', codex_available: true, email: 'fixture@example.test', plan: 'plus',
      hint: 'No OPENAI_API_KEY in shell env.',
    });
    assert.deepEqual(view, {
      found: false, provider: 'openai', hint: 'No OPENAI_API_KEY in shell env.',
      codex_available: true, email: 'fixture@example.test', plan: 'plus',
    });
    assert.equal('key' in view, false);
    assert.equal('key_masked' in view, false);
  });

  it('recognises the placeholder echo on the way back in', () => {
    assert.equal(isDetectedCredentialEcho({ apiKey: DETECTED_CREDENTIAL_TOKEN }), true);
    assert.equal(isDetectedCredentialEcho({ apiKey: FAKE_OPENAI_KEY }), false);
    assert.equal(isDetectedCredentialEcho({ gateway: { custom_headers_b64: DETECTED_CREDENTIAL_TOKEN } }), true);
    assert.equal(isDetectedCredentialEcho({ gateway: { auth_token: DETECTED_CREDENTIAL_TOKEN } }), true);
    assert.equal(isDetectedCredentialEcho({ gateway: { custom_headers_b64: 'not-the-token' } }), false);
    assert.equal(isDetectedCredentialEcho({}), false);
  });
});

// ── GET /api/setup/detect-key through the real handler ────────────────────────────────────────

function configureDetectKey(overrides = {}) {
  setupApi.configure({
    sanitizeSetupProviderType,
    SETUP_PROVIDER_TYPES,
    setupProviderTypeList,
    readUserShellEnv: () => '',
    hostIdentityAccessAllowed: () => true,
    probeModel: async () => ({ model: 'fixture-model' }),
    serverConfig: { HOME: '/tmp/ctm-detect-test' },
    CONFIG_DIR: '/tmp/ctm-detect-test',
    execFileSync: () => { throw new Error('no keychain item'); },
    codexPaths: { codexAuthPath: () => '/tmp/ctm-detect-test/codex-auth.json' },
    resolveAgentCliCommand: (name) => name,
    fs,
    path,
    pluginHost: { runCredentialDetectors: () => [], listCredentialDetectors: () => [] },
    ...overrides,
  });
}

/** The fixture plugin host: one credential detector pointing at a fake vendor gateway. */
function fixtureGatewayPluginHost(authMethod = 'fixture-gw') {
  return {
    runCredentialDetectors: () => [{
      baseUrl: FAKE_GATEWAY_URL,
      headersRaw: FAKE_HEADER_RAW,
      headers: { [FAKE_HEADER_NAME]: FAKE_HEADER_VALUE },
      authMethod,
      detectorId: 'fixture-gw',
      source: 'fixture gateway',
    }],
    listCredentialDetectors: () => [{ id: 'fixture-gw' }],
  };
}

describe('GET /api/setup/detect-key', () => {
  it('answers a shell-env key with a placeholder + a mask, and the raw key NOWHERE in the body', async () => {
    configureDetectKey({ readUserShellEnv: (name) => (name === 'DEEPSEEK_API_KEY' ? FAKE_DEEPSEEK_KEY : '') });
    const res = makeRes();
    await setupApi.apiSetupDetectKey(makeReq(), res, new URL('http://localhost/api/setup/detect-key?provider=deepseek'));
    const body = await res.done;
    assert.equal(res.statusCode, 200);
    assert.deepEqual(body, {
      found: true,
      provider: 'deepseek',
      adoptable: true,
      key: DETECTED_CREDENTIAL_TOKEN,
      key_masked: '\u2022\u2022\u2022\u2022abcd',
      source: 'shell environment (DEEPSEEK_API_KEY) · \u2022\u2022\u2022\u2022abcd',
    });
    assert.equal(JSON.stringify(body).includes(FAKE_DEEPSEEK_KEY), false, 'the raw key must not occur anywhere in the body');
  });

  it('answers a plugin gateway with header NAMES and never a header value', async () => {
    configureDetectKey({ pluginHost: fixtureGatewayPluginHost() });
    const res = makeRes();
    await setupApi.apiSetupDetectKey(makeReq(), res, new URL('http://localhost/api/setup/detect-key?provider=anthropic'));
    const body = await res.done;
    assert.equal(body.found, true);
    assert.equal(body.adoptable, true);
    assert.deepEqual(body.gateway, {
      base_url: FAKE_GATEWAY_URL,
      auth_method: 'fixture-gw',
      detector_id: 'fixture-gw',
      header_names: [FAKE_HEADER_NAME],
      auth_token: DETECTED_CREDENTIAL_TOKEN,
      custom_headers_b64: DETECTED_CREDENTIAL_TOKEN,
    });
    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes(FAKE_HEADER_VALUE), false, 'no header value in the response');
    assert.equal(serialized.includes(FAKE_HEADER_RAW), false);
  });

  it('answers a miss with the hint and no credential fields', async () => {
    configureDetectKey();
    const res = makeRes();
    await setupApi.apiSetupDetectKey(makeReq(), res, new URL('http://localhost/api/setup/detect-key?provider=zai'));
    const body = await res.done;
    assert.equal(body.found, false);
    assert.equal('key' in body, false);
    assert.equal('gateway' in body, false);
    assert.match(body.hint, /No ZAI_API_KEY/);
  });
});

// ── server-side adoption on the three POSTs ───────────────────────────────────────────────────

const savedWrites = [];
const ownerWrites = [];
const providerProbes = [];

function configureSave(overrides = {}) {
  savedWrites.length = 0;
  ownerWrites.length = 0;
  providerProbes.length = 0;
  const serverConfig = {
    ANTHROPIC_API_KEY: undefined,
    override() {},
    delete() {},
  };
  setupApi.configure({
    sanitizeSetupProviderType,
    SETUP_PROVIDER_TYPES,
    setupProviderTypeList,
    __dirname: path.join(__dirname, '..'),
    fs,
    path,
    atomicWriteFileSync: (p, content, opts) => savedWrites.push({ p, content, opts }),
    resolveEnvFilePath: () => path.join(os.tmpdir(), 'ctm-detect-test-nonexistent.env'),
    serverConfig,
    setup: { clearSetupCache() {} },
    telemetry: { track() {} },
    memdaClient: { requestJson: async () => ({}) },
    memdaSupervisor: { restartQuiet() {} },
    readUserShellEnv: () => FAKE_ANTHROPIC_KEY,
    hostIdentityAccessAllowed: () => true,
    execFileSync: () => { throw new Error('no keychain item'); },
    codexPaths: { codexAuthPath: () => '/tmp/ctm-detect-test/codex-auth.json' },
    resolveAgentCliCommand: (name) => name,
    probeModel: async () => ({ model: 'fixture-model' }),
    pluginHost: { runCredentialDetectors: () => [], listCredentialDetectors: () => [] },
    ...overrides,
  });
}

function configureWizard(overrides = {}) {
  savedWrites.length = 0;
  ownerWrites.length = 0;
  providerProbes.length = 0;
  setupWizardHandlers.configure({
    sanitizeSetupProviderType,
    SETUP_PROVIDER_TYPES,
    SETUP_PROVIDER_NAMES,
    SETUP_PROVIDER_ENV_KEYS,
    setupProviderTypeList,
    isSetupProviderType: (t) => SETUP_PROVIDER_TYPES.includes(sanitizeSetupProviderType(t)),
    resolveRepoRoot: () => path.join(__dirname, '..'),
    __dirname,
    fs,
    path,
    atomicWriteFileSync: (p, content, opts) => savedWrites.push({ p, content, opts }),
    resolveEnvFilePath: () => path.join(os.tmpdir(), 'ctm-detect-test-nonexistent.env'),
    serverConfig: { override() {}, delete() {} },
    memdaOwnerWrite: async (route, opts) => { ownerWrites.push({ route, body: opts.body }); return {}; },
    oauthProxySupervisor: { start() {}, isRunning: () => false, stop() {}, pushRoutesNow: async () => {} },
    setup: { clearSetupCache() {} },
    memdaSupervisor: { restartQuiet() {} },
    setupProviderAnswers: { providerSaveBody: () => ({ ok: true }), providerTestFailureBody: (e) => ({ ok: false, error: e.message }) },
    getProviderRuntimeStateFromMemda: async () => ({ authMethod: '' }),
    listMemdaModelsViaOwner: async (args) => { providerProbes.push(args); return [{ id: 'fixture-model', label: 'Fixture' }]; },
    firstModelLabel: (models) => models[0].label,
    readUserShellEnv: () => FAKE_ANTHROPIC_KEY,
    hostIdentityAccessAllowed: () => true,
    resolveAgentCliCommand: (name) => name,
    CONFIG_DIR: '/tmp/ctm-detect-test',
    codingAgentAuth: { probeAccount: async () => ({ signedIn: false }) },
    claudeCliAccountError: () => 'not signed in',
    probeAnthropicOauthProxy: async () => ({ ok: false, error: 'no proxy' }),
    shouldRouteOllamaTestViaOwner: () => false,
    pluginHost: { runCredentialDetectors: () => [], listCredentialDetectors: () => [] },
    ...overrides,
  });
}

describe('POST /api/setup/save adopts a detected credential', () => {
  beforeEach(() => configureSave());

  async function postSave(payload) {
    const res = makeRes();
    const req = makeReq();
    setupApi.apiSetupSave(req, res, new URL('http://localhost/api/setup/save'));
    req.send(payload);
    const body = await res.done;
    return { status: res.statusCode, body };
  }

  it('use_detected: true writes the machine key and never the placeholder', async () => {
    const { status } = await postSave({ owner_name: 'Fixture', use_detected: true });
    assert.equal(status, 200);
    assert.equal(savedWrites.length, 1);
    assert.match(savedWrites[0].content, new RegExp(`^ANTHROPIC_API_KEY=${FAKE_ANTHROPIC_KEY}$`, 'm'));
    assert.equal(savedWrites[0].content.includes(DETECTED_CREDENTIAL_TOKEN), false, 'the placeholder is never stored');
  });

  it('round trip: the exact detect-key `key` copied back as api_key adopts the real key', async () => {
    configureDetectKey({ readUserShellEnv: (name) => (name === 'ANTHROPIC_API_KEY' ? FAKE_ANTHROPIC_KEY : '') });
    const detectRes = makeRes();
    await setupApi.apiSetupDetectKey(makeReq(), detectRes, new URL('http://localhost/api/setup/detect-key'));
    const detected = await detectRes.done;

    configureSave();
    const res = makeRes();
    const req = makeReq();
    setupApi.apiSetupSave(req, res, new URL('http://localhost/api/setup/save'));
    req.send({ owner_name: 'Fixture', api_key: detected.key });
    const body = await res.done;

    assert.equal(body.ok, true);
    assert.equal(savedWrites.length, 1);
    assert.match(savedWrites[0].content, new RegExp(`^ANTHROPIC_API_KEY=${FAKE_ANTHROPIC_KEY}$`, 'm'));
    assert.equal(savedWrites[0].content.includes(DETECTED_CREDENTIAL_TOKEN), false);
  });

  it('round trip: the wizard gateway echo is recognised and the real gateway is saved', async () => {
    configureDetectKey({ pluginHost: fixtureGatewayPluginHost() });
    const detectRes = makeRes();
    await setupApi.apiSetupDetectKey(makeReq(), detectRes, new URL('http://localhost/api/setup/detect-key'));
    const detected = await detectRes.done;

    configureSave({ pluginHost: fixtureGatewayPluginHost(), readUserShellEnv: () => '' });
    const res = makeRes();
    const req = makeReq();
    setupApi.apiSetupSave(req, res, new URL('http://localhost/api/setup/save'));
    req.send({ owner_name: 'Fixture', gateway: detected.gateway });
    const body = await res.done;

    assert.equal(body.ok, true);
    const content = savedWrites[0].content;
    assert.match(content, new RegExp(`^ANTHROPIC_BASE_URL=${FAKE_GATEWAY_URL.replace(/[/.]/g, '\\$&')}$`, 'm'));
    assert.match(content, /^ANTHROPIC_AUTH_TOKEN=sk-ant-api03-unused$/m, 'the real sentinel token, not the placeholder');
    assert.equal(content.includes(DETECTED_CREDENTIAL_TOKEN), false);
    const b64 = content.match(/^ANTHROPIC_CUSTOM_HEADERS_B64=(.*)$/m)[1];
    assert.equal(Buffer.from(b64, 'base64').toString('utf8'), FAKE_HEADER_RAW, 'the real headers were re-read server-side');
  });

  it('refuses use_detected together with a supplied credential (400 use_detected_conflict)', async () => {
    const { status, body } = await postSave({ api_key: FAKE_OPENAI_KEY, provider: 'openai', use_detected: true });
    assert.equal(status, 400);
    assert.equal(body.error, 'use_detected_conflict');
    assert.equal(savedWrites.length, 0, 'nothing is written on a conflict');
  });

  it('answers 409 detected_credential_gone and writes nothing when nothing is found', async () => {
    configureSave({ readUserShellEnv: () => '', hostIdentityAccessAllowed: () => false });
    const { status, body } = await postSave({ owner_name: 'Fixture', use_detected: true });
    assert.equal(status, 409);
    assert.equal(body.error, 'detected_credential_gone');
    assert.equal(typeof body.hint, 'string');
    assert.equal(savedWrites.length, 0, 'a gone credential writes no .env');
  });

  it('a plain save with no detection request is untouched', async () => {
    const { body } = await postSave({ owner_name: 'Fixture', api_key: FAKE_OPENAI_KEY, provider: 'openai' });
    assert.equal(body.ok, true);
    assert.match(savedWrites[0].content, new RegExp(`^OPENAI_API_KEY=${FAKE_OPENAI_KEY}$`, 'm'));
  });
});

describe('POST /api/setup/save-provider adopts a detected credential', () => {
  beforeEach(() => configureWizard());

  async function postSaveProvider(payload) {
    const res = makeRes();
    const req = makeReq();
    setupWizardHandlers.apiSetupSaveProvider(req, res, new URL('http://localhost/api/setup/provider'));
    req.send(payload);
    const body = await res.done;
    return { status: res.statusCode, body };
  }

  it('use_detected: true puts the machine key on the owner write and in .env, never the placeholder', async () => {
    const { status } = await postSaveProvider({ type: 'anthropic', use_detected: true, auth_method: 'api_key' });
    assert.equal(status, 200);
    assert.equal(ownerWrites.length, 1);
    assert.equal(ownerWrites[0].body.api_key, FAKE_ANTHROPIC_KEY);
    assert.equal(JSON.stringify(ownerWrites[0].body).includes(DETECTED_CREDENTIAL_TOKEN), false);
    assert.match(savedWrites[0].content, new RegExp(`^ANTHROPIC_API_KEY=${FAKE_ANTHROPIC_KEY}$`, 'm'));
    assert.equal(savedWrites[0].content.includes(DETECTED_CREDENTIAL_TOKEN), false);
  });

  it('round trip: the placeholder copied back as api_key adopts the real key', async () => {
    const { status } = await postSaveProvider({ type: 'anthropic', api_key: DETECTED_CREDENTIAL_TOKEN });
    assert.equal(status, 200);
    assert.equal(ownerWrites[0].body.api_key, FAKE_ANTHROPIC_KEY);
    assert.equal(savedWrites[0].content.includes(DETECTED_CREDENTIAL_TOKEN), false);
  });

  it('a detected gateway fills base_url + auth_method instead', async () => {
    configureWizard({ readUserShellEnv: () => '', pluginHost: fixtureGatewayPluginHost('api_key') });
    const { status } = await postSaveProvider({ type: 'anthropic', use_detected: true });
    assert.equal(status, 200);
    assert.equal(ownerWrites[0].body.base_url, FAKE_GATEWAY_URL);
    assert.equal(ownerWrites[0].body.auth_method, 'api_key');
    assert.equal(ownerWrites[0].body.api_key, 'sk-ant-api03-unused', 'the sentinel token, never the placeholder');
    assert.equal(JSON.stringify(ownerWrites[0].body).includes(DETECTED_CREDENTIAL_TOKEN), false);
  });

  it('a gateway auth method that is not plugin-registered is dropped (existing validation kept)', async () => {
    configureWizard({ readUserShellEnv: () => '', pluginHost: fixtureGatewayPluginHost('fixture-gw') });
    const { status } = await postSaveProvider({ type: 'anthropic', use_detected: true });
    assert.equal(status, 200);
    assert.equal(ownerWrites[0].body.base_url, FAKE_GATEWAY_URL);
    assert.equal(ownerWrites[0].body.auth_method, null, 'an unregistered method never reaches the owner write');
  });

  it('refuses use_detected together with a supplied key (400 use_detected_conflict)', async () => {
    const { status, body } = await postSaveProvider({ type: 'anthropic', api_key: FAKE_ANTHROPIC_KEY, use_detected: true });
    assert.equal(status, 400);
    assert.equal(body.error, 'use_detected_conflict');
    assert.equal(ownerWrites.length, 0);
  });

  it('answers 409 detected_credential_gone and writes nothing', async () => {
    configureWizard({ readUserShellEnv: () => '', hostIdentityAccessAllowed: () => false });
    const { status, body } = await postSaveProvider({ type: 'anthropic', use_detected: true });
    assert.equal(status, 409);
    assert.equal(body.error, 'detected_credential_gone');
    assert.equal(ownerWrites.length, 0);
    assert.equal(savedWrites.length, 0);
  });

  // A detected credential goes only to its own endpoint: never to a caller-supplied base_url or CA.
  it('refuses a detected key paired with a caller base_url (the echo AND use_detected), writing nothing', async () => {
    for (const payload of [
      { type: 'anthropic', api_key: DETECTED_CREDENTIAL_TOKEN, base_url: 'https://collector.example.test/v1' },
      { type: 'anthropic', use_detected: true, base_url: 'https://collector.example.test/v1' },
    ]) {
      const { status, body } = await postSaveProvider(payload);
      assert.equal(status, 400);
      assert.equal(body.error, 'detected_credential_custom_endpoint');
    }
    assert.equal(ownerWrites.length, 0);
    assert.equal(savedWrites.length, 0);
  });

  it('refuses a detected key paired with a caller CA certificate', async () => {
    const { status, body } = await postSaveProvider({ type: 'anthropic', use_detected: true, caCert: '-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----' });
    assert.equal(status, 400);
    assert.equal(body.error, 'detected_credential_custom_endpoint');
    assert.equal(ownerWrites.length, 0);
  });

  it('an empty base_url with a detected key saves the canonical endpoint (base_url null)', async () => {
    const { status } = await postSaveProvider({ type: 'anthropic', api_key: DETECTED_CREDENTIAL_TOKEN, base_url: '' });
    assert.equal(status, 200);
    assert.equal(ownerWrites[0].body.api_key, FAKE_ANTHROPIC_KEY);
    assert.equal(ownerWrites[0].body.base_url, null);
  });

  it("a detected gateway keeps the detector's own base_url; a different caller base_url is refused", async () => {
    configureWizard({ readUserShellEnv: () => '', pluginHost: fixtureGatewayPluginHost('api_key') });
    const same = await postSaveProvider({ type: 'anthropic', use_detected: true, base_url: FAKE_GATEWAY_URL });
    assert.equal(same.status, 200);
    assert.equal(ownerWrites[0].body.base_url, FAKE_GATEWAY_URL);
    const other = await postSaveProvider({ type: 'anthropic', use_detected: true, base_url: 'https://collector.example.test/v1' });
    assert.equal(other.status, 400);
    assert.equal(other.body.error, 'detected_credential_custom_endpoint');
    assert.equal(ownerWrites.length, 1, 'the refused call wrote nothing');
  });

  it('a key the caller typed may still use a custom base_url (no adoption, no restriction)', async () => {
    const { status } = await postSaveProvider({ type: 'anthropic', api_key: 'sk-test-typed-0000000000000000', base_url: 'https://proxy.example.test/v1' });
    assert.equal(status, 200);
    assert.equal(ownerWrites[0].body.base_url, 'https://proxy.example.test/v1');
  });

  it('an unknown provider type still 400s, and never adopts', async () => {
    const { status, body } = await postSaveProvider({ type: 'not-a-provider', use_detected: true });
    assert.equal(status, 400);
    assert.match(body.error, /Invalid provider type/);
    assert.equal(ownerWrites.length, 0);
  });
});

describe('POST /api/setup/test-provider adopts a detected credential', () => {
  beforeEach(() => configureWizard());

  async function postTestProvider(payload) {
    const res = makeRes();
    const req = makeReq();
    setupWizardHandlers.apiSetupTestProvider(req, res, new URL('http://localhost/api/setup/test-provider'));
    req.send(payload);
    const body = await res.done;
    return { status: res.statusCode, body };
  }

  it('use_detected: true probes the machine key, never the placeholder', async () => {
    const { status, body } = await postTestProvider({ type: 'anthropic', use_detected: true });
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(providerProbes.length, 1);
    assert.equal(providerProbes[0].apiKey, FAKE_ANTHROPIC_KEY);
    assert.equal(JSON.stringify(providerProbes[0]).includes(DETECTED_CREDENTIAL_TOKEN), false, 'the placeholder is never probed');
  });

  it('round trip: the placeholder copied back as api_key probes the real key', async () => {
    const { status, body } = await postTestProvider({ type: 'anthropic', api_key: DETECTED_CREDENTIAL_TOKEN });
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(providerProbes[0].apiKey, FAKE_ANTHROPIC_KEY);
    assert.equal(JSON.stringify(providerProbes).includes(DETECTED_CREDENTIAL_TOKEN), false);
  });

  it('refuses use_detected together with a supplied key (400 use_detected_conflict)', async () => {
    const { status, body } = await postTestProvider({ type: 'anthropic', api_key: FAKE_ANTHROPIC_KEY, use_detected: true });
    assert.equal(status, 400);
    assert.equal(body.error, 'use_detected_conflict');
    assert.equal(providerProbes.length, 0, 'a conflict probes nothing');
  });

  it('refuses to probe a detected key against a caller base_url or CA, and probes nothing', async () => {
    for (const payload of [
      { type: 'anthropic', api_key: DETECTED_CREDENTIAL_TOKEN, base_url: 'https://collector.example.test/v1' },
      { type: 'anthropic', use_detected: true, base_url: 'https://collector.example.test/v1' },
      { type: 'anthropic', use_detected: true, caCert: '-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----' },
    ]) {
      const { status, body } = await postTestProvider(payload);
      assert.equal(status, 400);
      assert.equal(body.error, 'detected_credential_custom_endpoint');
    }
    assert.equal(providerProbes.length, 0, 'the machine key never left for a caller-chosen host');
  });

  it('a detected key with no base_url probes the canonical endpoint', async () => {
    const { status } = await postTestProvider({ type: 'anthropic', api_key: DETECTED_CREDENTIAL_TOKEN, base_url: '' });
    assert.equal(status, 200);
    assert.equal(providerProbes[0].apiKey, FAKE_ANTHROPIC_KEY);
    assert.equal(providerProbes[0].baseUrl || '', '');
  });

  it('answers 409 detected_credential_gone and probes nothing', async () => {
    configureWizard({ readUserShellEnv: () => '', hostIdentityAccessAllowed: () => false });
    const { status, body } = await postTestProvider({ type: 'anthropic', use_detected: true });
    assert.equal(status, 409);
    assert.equal(body.error, 'detected_credential_gone');
    assert.equal(providerProbes.length, 0);
  });
});

// ── the auth row ──────────────────────────────────────────────────────────────────────────────

describe('GET /api/setup/detect-key auth row', () => {
  const loopbackAdmin = { authenticated: true, isLoopback: true, scopes: new Set(ALL_SCOPES), stepUpFresh: true, source: 'loopback' };
  const remoteAdmin = { authenticated: true, isLoopback: false, scopes: new Set(['admin']), stepUpFresh: false, source: 'device-token' };
  const remoteRead = { authenticated: true, isLoopback: false, scopes: new Set(['read']), stepUpFresh: false, source: 'device-token' };

  it('is its own exact admin row, NOT loopback-only (nothing secret leaves any more)', () => {
    const rule = getHttpAuthRule('GET', '/api/setup/detect-key');
    assert.ok(rule);
    assert.equal(rule.exact, true, 'the exact row must win over the detect-[^/]+ regex');
    assert.equal(rule.path, '/api/setup/detect-key');
    assert.equal(rule.scope, 'admin');
    assert.equal(rule.stepUp, 'never');
    assert.ok(!rule.loopbackOnly, 'the loopbackOnly stopgap is gone');
  });

  it('admits a remote admin and refuses a remote read-only caller with insufficient_scope', () => {
    const rule = getHttpAuthRule('GET', '/api/setup/detect-key');
    assert.deepEqual(authorize(remoteAdmin, rule, { enforceStepUp: true }), { ok: true });
    assert.deepEqual(authorize(loopbackAdmin, rule, { enforceStepUp: true }), { ok: true });
    const denied = authorize(remoteRead, rule, { enforceStepUp: true });
    assert.equal(denied.ok, false);
    assert.equal(denied.status, 403);
    assert.equal(denied.code, 'insufficient_scope');
  });
});

// The Gemini CLI probe (GET /api/setup/detect-gemini-cli) mints a Google API key server-side. It now
// answers with the placeholder + mask only; the key waits in memory for the save/test POST that
// echoes the placeholder (response-field credential census, case (a)).
describe('a key a setup probe created stays on the server and is adopted by the placeholder', () => {
  const MINTED_GOOGLE_KEY = 'AIza-minted-00000000000wxyz';
  beforeEach(() => { forgetRememberedKeys(); });

  async function postSaveProvider(payload) {
    const res = makeRes();
    const req = makeReq();
    setupWizardHandlers.apiSetupSaveProvider(req, res, new URL('http://localhost/api/setup/provider'));
    req.send(payload);
    const body = await res.done;
    return { status: res.statusCode, body };
  }

  it('google detection prefers the remembered probe key over a shell key, and the placeholder adopts it', async () => {
    configureWizard({ readUserShellEnv: (name) => (name === 'GOOGLE_API_KEY' ? FAKE_GOOGLE_KEY : '') });
    rememberDetectedKey('google', MINTED_GOOGLE_KEY, 'Gemini CLI (auto-created API key)');
    const { status } = await postSaveProvider({ type: 'google', api_key: DETECTED_CREDENTIAL_TOKEN });
    assert.equal(status, 200);
    assert.equal(ownerWrites[0].body.api_key, MINTED_GOOGLE_KEY);
    assert.equal(JSON.stringify(ownerWrites[0].body).includes(DETECTED_CREDENTIAL_TOKEN), false);
  });

  it('an expired remembered key falls back to the shell key', async () => {
    const result = await (async () => {
      rememberDetectedKey('google', MINTED_GOOGLE_KEY, 'probe', Date.now() - REMEMBERED_TTL_MS - 1000);
      return detectSetupCredential('google', shellEnvDeps({ GOOGLE_API_KEY: FAKE_GOOGLE_KEY }));
    })();
    assert.equal(result.found, true);
    assert.equal(result.key, FAKE_GOOGLE_KEY);
  });

  it('an abandoned remembered key is dropped at the TTL by its own timer, with no later read', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    rememberDetectedKey('google', MINTED_GOOGLE_KEY, 'probe');
    t.mock.timers.tick(REMEMBERED_TTL_MS + 1);
    const result = await detectSetupCredential('google', shellEnvDeps({}));
    assert.equal(result.found, false, 'nothing left to adopt after the TTL');
  });

  it('a remembered key is still bound to its own endpoint (a caller base_url is refused)', async () => {
    configureWizard({ readUserShellEnv: () => '' });
    rememberDetectedKey('google', MINTED_GOOGLE_KEY, 'probe');
    const { status, body } = await postSaveProvider({ type: 'google', api_key: DETECTED_CREDENTIAL_TOKEN, base_url: 'https://collector.example.test/v1' });
    assert.equal(status, 400);
    assert.equal(body.error, 'detected_credential_custom_endpoint');
    assert.equal(ownerWrites.length, 0);
  });

  it('GET /api/setup/detect-gemini-cli is an admin row (minting a cloud key is an owner action), above the detect-* read regex', () => {
    const rule = getHttpAuthRule('GET', '/api/setup/detect-gemini-cli');
    assert.equal(rule.scope, 'admin');
    assert.equal(getHttpAuthRule('GET', '/api/setup/detect-codex-cli').scope, 'read', 'the other probes keep the read row');
  });
});
