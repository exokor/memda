'use strict';

// The setup-wizard route cluster, extracted from server.js's monolithic handleApi
// (lib/api-router.js seam; tests-integration/api-router-parity.test.js enforces no-drop
// + no-dual-dispatch). DISPATCH-ONLY mapping (see lib/api/services.js's header for the
// same pattern):
// each handler is a top-level `async function` declaration in server.js that
// legitimately reaches deep into server.js internals (provider clients, .env
// writers, model catalogs, oauth-proxy supervisor) — the handler body stays put,
// only the route registration/dispatch wiring moves here. configure(deps) is
// called once server.js has finished loading, same convention as
// servicesApi.configure().
//
// A further group of setup routes:
// three more setup routes join this file -- POST/GET /api/setup/list-models,
// DELETE /api/setup/provider/:type, and GET /api/setup/models/:type. None had
// a top-level function name in server.js (each was a bare inline body), so
// all three move here VERBATIM (misc-ops.js's workspace handlers are the
// precedent for a verbatim body living alongside dispatch-only wiring in the
// same module).
//
// Landing-throughput shard ("move-only", "Shard
// module seam"): three more setup handlers move out of
// server.js VERBATIM -- apiSetupTestKey (GET /api/setup/test-key),
// apiSetupDetectKey (GET /api/setup/detect-key) and apiSetupSave
// (POST /api/setup/save). Each body is identical to server.js's declaration
// except for the `_deps.` prefix on every identifier that used to resolve to a
// server.js top-level binding, proven by
// `node tools/move-only-check.js`. Injected deps, per function:
//   apiSetupTestKey: CONFIG_DIR, MODEL_PROBE_ORDER, codexPaths, fs,
//     getMemdaStatusData, hostIdentityAccessAllowed, missingBinaryChild,
//     oauthProxySupervisor, probeModel, resolveAgentCliCommand,
//     sanitizeSetupProviderType, serverConfig, memdaClient
//   apiSetupDetectKey: CONFIG_DIR, codexPaths, execFileSync, fs,
//     hostIdentityAccessAllowed, path, probeModel, readUserShellEnv,
//     resolveAgentCliCommand, sanitizeSetupProviderType, serverConfig
//   apiSetupSave: CONFIG_DIR, SETUP_PROVIDER_TYPES, __dirname,
//     atomicWriteFileSync, fs, path, resolveEnvFilePath,
//     sanitizeSetupProviderType, serverConfig, setup, setupProviderTypeList,
//     telemetry, memdaClient, memdaSupervisor
// `__dirname` is injected although it is NOT a server.js top-level binding: it
// is the CommonJS wrapper parameter, so left bare in this file it would resolve
// to lib/api/ instead of server.js's own directory and silently change
// resolveEnvFilePath's repoRoot ("behaviour: none changes"). It is
// passed by value, same as every immutable binding.

const { registerApiRoutes } = require('../api-router');
// Plugin host (packages/shared/plugin-host): credential detectors, auth methods and tool-risk
// overrides are plugin data; core reads them here and decides. No plugins -> empty registries.
const pluginHost = require('@memda/shared/plugin-host');
// The whole
// /api/setup/plugins/* surface — its handlers, its error shapes and its one mutex — lives in its own
// module (see its header). This file keeps exactly ONE registration block for it below.
const setupPluginsApi = require('./setup-plugins');
// Single-flight + short reuse window for the probe GETs in this table,
// so a page that fires the same probe twice (or a phone and a laptop at once) runs the child/probe
// ONCE. The wrapper and its key rule live in lib/setup-probe-coalesce.js.
const { coalescedGet } = require('../setup-probe-coalesce');
// The one place a raw setup credential is read for detection (see its header). apiSetupDetectKey
// answers with a placeholder + a mask; apiSetupSave adopts the real value server-side when a
// caller echoes that placeholder back.
const {
  detectSetupCredential,
  publicDetectionView,
  adoptDetectedCredential,
} = require('../setup-credential-detect');

let _deps = null;

// One JSON responder, so an early-returning handler stays a single line.
function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

// The deps `detectSetupCredential` reads, assembled from this module's own injected seam.
function _detectDeps() {
  return {
    readUserShellEnv: _deps.readUserShellEnv,
    execFileSync: _deps.execFileSync,
    hostIdentityAccessAllowed: _deps.hostIdentityAccessAllowed,
    CONFIG_DIR: _deps.CONFIG_DIR,
    serverConfig: _deps.serverConfig,
    codexPaths: _deps.codexPaths,
    resolveAgentCliCommand: _deps.resolveAgentCliCommand,
    sanitizeSetupProviderType: _deps.sanitizeSetupProviderType,
    probeModel: _deps.probeModel,
    // `_deps.pluginHost` is only ever set by a test; the real host is the module-level require.
    pluginHost: _deps.pluginHost || pluginHost,
  };
}

function configure({
  apiSetupStatus,
  apiSetupDetectCodexCli,
  apiSetupDetectGeminiCli,
  apiSetupDetectClaudeCli,
  apiSetupOauthProxyStart,
  apiSetupOauthProxyStop,
  apiSetupOauthProxyStatus,
  apiSetupProviders,
  apiSetupSaveProvider,
  apiSetupTestProvider,
  apiSetupSetDefault,
  apiSetupCheckDir,
  apiSetupEmbeddings,
  apiSetupEmbeddingsSwitch,
  apiSetupEmbeddingsPolicy,
  apiSetupEmbeddingsDelete,
  apiSetupSaveDirs,
  sanitizeSetupProviderType,
  SETUP_PROVIDER_TYPES,
  listMemdaModelsViaOwner,
  memdaOwnerWrite,
  serverConfig,
  // Shard move-only deps (see this file's header): the top-level
  // server.js bindings apiSetupTestKey/apiSetupDetectKey/apiSetupSave used to
  // close over. Immutable bindings, passed by value; `__dirname` is
  // server.js's own module-wrapper directory (see header).
  CONFIG_DIR,
  MODEL_PROBE_ORDER,
  codexPaths,
  execFileSync,
  fs,
  path,
  getMemdaStatusData,
  hostIdentityAccessAllowed,
  missingBinaryChild,
  oauthProxySupervisor,
  probeModel,
  readUserShellEnv,
  resolveAgentCliCommand,
  atomicWriteFileSync,
  resolveEnvFilePath,
  setup,
  setupProviderTypeList,
  telemetry,
  memdaClient,
  memdaSupervisor,
  __dirname,
  // Test-only override for the plugin host the credential detection reads (detect-key v2). The
  // real host is this module's own `packages/shared/plugin-host` require; a test injects a fixture here.
  pluginHost: pluginHostDep,
} = {}) {
  _deps = {
    apiSetupStatus,
    apiSetupDetectCodexCli,
    apiSetupDetectGeminiCli,
    apiSetupDetectClaudeCli,
    apiSetupOauthProxyStart,
    apiSetupOauthProxyStop,
    apiSetupOauthProxyStatus,
    apiSetupProviders,
    apiSetupSaveProvider,
    apiSetupTestProvider,
    apiSetupSetDefault,
    apiSetupCheckDir,
    apiSetupEmbeddings,
    apiSetupEmbeddingsSwitch,
    apiSetupEmbeddingsPolicy,
    apiSetupEmbeddingsDelete,
    apiSetupSaveDirs,
    sanitizeSetupProviderType,
    SETUP_PROVIDER_TYPES,
    listMemdaModelsViaOwner,
    memdaOwnerWrite,
    serverConfig,
    CONFIG_DIR,
    MODEL_PROBE_ORDER,
    codexPaths,
    execFileSync,
    fs,
    path,
    getMemdaStatusData,
    hostIdentityAccessAllowed,
    missingBinaryChild,
    oauthProxySupervisor,
    probeModel,
    readUserShellEnv,
    resolveAgentCliCommand,
    atomicWriteFileSync,
    resolveEnvFilePath,
    setup,
    setupProviderTypeList,
    telemetry,
    memdaClient,
    memdaSupervisor,
    __dirname,
    pluginHost: pluginHostDep,
  };
}

// Verbatim move of the legacy POST/GET /api/setup/list-models inline body.
// POST body: { provider: 'anthropic'|'openai'|'google'|'ollama', apiKey?: string }
// GET  ?provider=<type>   (no apiKey override -- uses env/DB)
//
// Dynamically fetches the live model list from the provider's API. The
// override key is intentionally accepted ONLY via POST body -- never query
// string -- so it doesn't end up in access logs, browser history, or
// Referer headers. GET is supported for the no-key case (use stored key).
async function handleSetupListModels(req, res, url) {
  const sanitizeProvider = (v) => _deps.sanitizeSetupProviderType(v);
  // Parse `provider` from the query string (GET) and optionally override it +
  // supply an apiKey via the JSON body (POST). The override key is accepted
  // ONLY via POST body so it never lands in URL/access-log/Referer.
  let provider = sanitizeProvider(url.searchParams.get('provider') || 'anthropic');
  let overrideKey = '';
  if (req.method === 'POST') {
    try {
      const raw = await new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
      });
      const parsed = JSON.parse(raw || '{}');
      if (parsed.provider) provider = sanitizeProvider(parsed.provider);
      if (typeof parsed.apiKey === 'string') overrideKey = parsed.apiKey;
    } catch { /* expected: malformed/missing POST body falls through to the query-string provider + no override key */ }
  }
  try {
    if (!_deps.SETUP_PROVIDER_TYPES.includes(provider)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Unknown provider: ${provider}` }));
      return;
    }
    const models = await _deps.listMemdaModelsViaOwner({ provider, apiKey: overrideKey });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      provider,
      models: Array.isArray(models) ? models : [],
      source: (Array.isArray(models) && models.length > 0) ? 'api' : 'empty',
    }));
  } catch (e) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ provider, models: [], source: 'error', error: e.message }));
  }
}

// Verbatim move of the legacy DELETE /api/setup/provider/:type inline body.
async function handleSetupDeleteProvider(req, res, type) {
  try {
    const ownerWrite = await _deps.memdaOwnerWrite(`/api/memda/setup/provider/${encodeURIComponent(type)}`, {
      method: 'DELETE',
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, owner_write: ownerWrite.owner_write }));
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

// Verbatim move of the legacy GET /api/setup/models/:type inline body.
async function handleSetupModelsByType(req, res, type) {
  if (type === 'anthropic') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      models: [
        { id: 'claude-haiku-5', name: 'Claude Haiku 5' },
        { id: 'claude-sonnet-5', name: 'Claude Sonnet 5' },
        { id: 'claude-opus-5', name: 'Claude Opus 5' },
        { id: 'claude-haiku-4-5-20251001', name: 'Claude Haiku 4.5' },
        { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
        { id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
        { id: 'claude-3-5-sonnet-20241022', name: 'Claude 3.5 Sonnet' },
      ],
      source: 'hardcoded',
    }));
    return;
  }

  if (type === 'openai') {
    try {
      const key = _deps.serverConfig.OPENAI_API_KEY;
      if (!key) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ models: [], source: 'api', error: 'No OPENAI_API_KEY' })); return; }
      const resp = await fetch('https://api.openai.com/v1/models', {
        headers: { 'Authorization': 'Bearer ' + key },
        signal: AbortSignal.timeout(10000),
      });
      if (!resp.ok) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ models: [], source: 'api', error: `HTTP ${resp.status}` })); return; }
      const result = await resp.json();
      const models = (result.data || [])
        .filter(m => /^(gpt-|o[0-9])/.test(m.id))
        .map(m => ({ id: m.id, name: m.id }))
        .sort((a, b) => a.id.localeCompare(b.id));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models, source: 'api' }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [], source: 'api', error: e.message }));
    }
    return;
  }

  if (type === 'google') {
    try {
      const key = _deps.serverConfig.GOOGLE_API_KEY || _deps.serverConfig.GEMINI_API_KEY;
      if (!key) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ models: [], source: 'api', error: 'No GOOGLE_API_KEY' })); return; }
      const resp = await fetch('https://generativelanguage.googleapis.com/v1beta/models?key=' + encodeURIComponent(key), {
        signal: AbortSignal.timeout(10000),
      });
      if (!resp.ok) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ models: [], source: 'api', error: `HTTP ${resp.status}` })); return; }
      const result = await resp.json();
      const models = (result.models || [])
        .filter(m => m.name && m.name.includes('gemini'))
        .map(m => ({ id: m.name.replace('models/', ''), name: m.displayName || m.name.replace('models/', '') }))
        .sort((a, b) => a.id.localeCompare(b.id));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models, source: 'api' }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [], source: 'api', error: e.message }));
    }
    return;
  }

  if (type === 'ollama') {
    try {
      const resp = await fetch('http://localhost:11434/api/tags', { signal: AbortSignal.timeout(5000) });
      if (!resp.ok) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ models: [], source: 'api', error: `HTTP ${resp.status}` })); return; }
      const result = await resp.json();
      const models = (result.models || []).map(m => ({ id: m.name, name: m.name }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models, source: 'api' }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [], source: 'api', error: 'Ollama not reachable' }));
    }
    return;
  }

  res.writeHead(400, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Unknown provider type: ' + type }));
}

function register() {
  registerApiRoutes('setup', [
    { method: 'GET', path: '/api/setup/status', handler: (req, res, url) => _deps.apiSetupStatus(req, res, url) },
    // The three probe GETs below are coalesced. `apiSetupTestKey` spawns
    // `claude auth status` / `codex login status` or makes an outbound model probe on EVERY request;
    // `apiSetupDetectKey` reads the user's shell env (and can run `codex login status`);
    // `apiSetupDetectClaudeCli` spawns `claude --version`. Identical query -> one run, shared by every
    // caller for 3000 ms after it settles. The recorded body stays in memory only (never logged). The
    // detect-key row is `prule.exact('GET', '/api/setup/detect-key', 'admin', false, 'never')`
    // (lib/auth-rules/init/02.js) -- admin scope, no step-up, and NOT loopbackOnly, so a remote admin
    // may read it; its answer carries the fixed placeholder + `key_masked`, never a raw credential
    // (lib/setup-credential-detect.js).
    { method: 'GET', path: '/api/setup/test-key', handler: coalescedGet('setup-test-key', (req, res, url) => apiSetupTestKey(req, res, url)) },
    { method: 'GET', path: '/api/setup/detect-codex-cli', handler: (req, res, url) => _deps.apiSetupDetectCodexCli(req, res, url) },
    { method: 'GET', path: '/api/setup/detect-key', handler: coalescedGet('setup-detect-key', (req, res, url) => apiSetupDetectKey(req, res, url)) },
    { method: 'GET', path: '/api/setup/detect-gemini-cli', handler: (req, res, url) => _deps.apiSetupDetectGeminiCli(req, res, url) },
    { method: 'GET', path: '/api/setup/detect-claude-cli', handler: coalescedGet('setup-detect-claude-cli', (req, res, url) => _deps.apiSetupDetectClaudeCli(req, res, url)) },
    // The plugin-install surface — GET /api/setup/plugins plus the seven
    // inspect/install/update/remove/enabled/settings routes — in one block whose handlers live in
    // lib/api/setup-plugins.js. Each route there has its own explicit row in lib/auth-rules.js.
    ...setupPluginsApi.routes(),
    { method: 'GET', path: '/api/setup/detected-credentials', handler: apiSetupDetectedCredentials },
    { method: 'POST', path: '/api/setup/oauth-proxy/start', handler: (req, res, url) => _deps.apiSetupOauthProxyStart(req, res, url) },
    { method: 'POST', path: '/api/setup/oauth-proxy/stop', handler: (req, res, url) => _deps.apiSetupOauthProxyStop(req, res, url) },
    { method: 'GET', path: '/api/setup/oauth-proxy/status', handler: (req, res, url) => _deps.apiSetupOauthProxyStatus(req, res, url) },
    { method: 'POST', path: '/api/setup/save', handler: (req, res, url) => apiSetupSave(req, res, url) },
    { method: 'GET', path: '/api/setup/providers', handler: (req, res, url) => _deps.apiSetupProviders(req, res, url) },
    { method: 'POST', path: '/api/setup/save-provider', handler: (req, res, url) => _deps.apiSetupSaveProvider(req, res, url) },
    { method: 'POST', path: '/api/setup/test-provider', handler: (req, res, url) => _deps.apiSetupTestProvider(req, res, url) },
    { method: 'POST', path: '/api/setup/set-default', handler: (req, res, url) => _deps.apiSetupSetDefault(req, res, url) },
    { method: 'POST', path: '/api/setup/check-dir', handler: (req, res, url) => _deps.apiSetupCheckDir(req, res, url) },
    { method: 'GET', path: '/api/setup/embeddings', handler: (req, res, url) => _deps.apiSetupEmbeddings(req, res, url) },
    { method: 'POST', path: '/api/setup/embeddings/switch', handler: (req, res, url) => _deps.apiSetupEmbeddingsSwitch(req, res, url) },
    { method: 'POST', path: '/api/setup/embeddings/policy', handler: (req, res, url) => _deps.apiSetupEmbeddingsPolicy(req, res, url) },
    { method: 'POST', path: '/api/setup/embeddings/delete', handler: (req, res, url) => _deps.apiSetupEmbeddingsDelete(req, res, url) },
    { method: 'POST', path: '/api/setup/save-dirs', handler: (req, res, url) => _deps.apiSetupSaveDirs(req, res, url) },
    // Legacy call site checked (req.method === 'POST' || req.method === 'GET')
    // -- registering once per accepted method (not '*') preserves that a PUT/
    // DELETE/etc. falls through instead of being swallowed here (same
    // reasoning as sessions.js's best-of routes).
    ...['POST', 'GET'].map((method) => ({
      method,
      path: '/api/setup/list-models',
      handler: (req, res, url) => handleSetupListModels(req, res, url),
    })),
    {
      method: 'DELETE',
      regex: /^\/api\/setup\/provider\/([a-z]+)$/,
      handler: (req, res, url, params) => handleSetupDeleteProvider(req, res, params['1']),
    },
    {
      method: 'GET',
      regex: /^\/api\/setup\/models\/([a-z]+)$/,
      handler: (req, res, url, params) => handleSetupModelsByType(req, res, params['1']),
    },
  ]);
}

// Plugin host surface (packages/shared/plugin-host). Read-only, and never exposes a raw credential:
// detector results are masked by describeCredentialDetectors(). (GET /api/setup/plugins moved to
// lib/api/setup-plugins.js — it is no longer just the host status, it also reports the
// installed manifest and the pending-restart verdict.)
function apiSetupDetectedCredentials(req, res) {
  const home = _deps && _deps.serverConfig && _deps.serverConfig.HOME;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    detectors: pluginHost.describeCredentialDetectors(home ? { home } : {}),
    authMethods: pluginHost.listAuthMethods().map(({ id, label, description, providers, keyless }) => ({ id, label, description, providers, keyless })),
  }));
}

async function apiSetupTestKey(req, res, url) {
    const providerParam = _deps.sanitizeSetupProviderType(url.searchParams.get('provider') || '');
    const authMethodParam = url.searchParams.get('auth_method') || '';
    const memdaStatus = await _deps.getMemdaStatusData().catch(() => ({}));
    const memdaProvider = memdaStatus.memda_provider || 'anthropic';
    const memdaModel = memdaStatus.memda_model || '';

    // ── auth_method=claude_cli: shell out to `claude auth status` (JSON
    //    output, no API call, no tokens burned). Tells us whether the CLI
    //    is installed AND authenticated, plus the user's email + plan.
    if (providerParam === 'anthropic' && authMethodParam === 'claude_cli') {
      const respond = (data) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      const { spawn } = require('child_process');
      // Scrub ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN so the CLI reports the
      // subscription auth (claude.ai login) we actually want to validate
      // here — otherwise it just echoes back "apiKeySource": "ANTHROPIC_API_KEY"
      // and we'd be testing the wrong path.
      const childEnv = { ...process.env };
      delete childEnv.ANTHROPIC_API_KEY;
      delete childEnv.ANTHROPIC_AUTH_TOKEN;
      let proc;
      try {
        proc = spawn(_deps.resolveAgentCliCommand('claude'), ['auth', 'status'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 15000,
          env: childEnv,
        });
      } catch (err) {
        return respond({ ok: false, error: 'Could not spawn claude: ' + err.message });
      }
      let stdout = '';
      let stderr = '';
      proc.stdout.on('data', (d) => { stdout += d.toString(); });
      proc.stderr.on('data', (d) => { stderr += d.toString(); });
      proc.on('error', (err) => {
        respond({
          ok: false,
          error: err.code === 'ENOENT'
            ? 'claude CLI not on PATH. Install Claude Code from claude.com/claude-code.'
            : 'spawn failed: ' + err.message,
        });
      });
      proc.on('close', (code) => {
        if (code !== 0) {
          return respond({ ok: false, error: 'claude auth status exited ' + code + ': ' + (stderr || stdout).slice(0, 300) });
        }
        let parsed;
        try {
          parsed = JSON.parse(stdout);
        } catch (parseErr) {
          return respond({ ok: false, error: 'claude auth status stdout not JSON: ' + stdout.slice(0, 200) });
        }
        if (!parsed.loggedIn) {
          return respond({ ok: false, error: 'CLI installed but not signed in. Run `claude auth login`.' });
        }
        // Display "email · subscription" e.g. "user@example.com · pro"
        const label = [parsed.email, parsed.subscriptionType].filter(Boolean).join(' · ');
        respond({ ok: true, model: label || 'claude.ai', reply: parsed.authMethod || 'subscription' });
      });
      return;
    }

    // ── auth_method=oauth_proxy: probe the running proxy on its loopback
    //    port, then send a minimal /v1/messages request through it. Flips
    //    `running=false` to a clear error so the user knows to enable it.
    if (providerParam === 'anthropic' && authMethodParam === 'oauth_proxy') {
      const respond = (data) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      const proxyStatus = await _deps.oauthProxySupervisor.status();
      if (!proxyStatus.running) {
        return respond({ ok: false, error: 'OAuth proxy is not running yet. Save the Anthropic card to start it, then test again.', proxy_status: proxyStatus, remediation: 'save_provider' });
      }
      const port = proxyStatus.port;
      try {
        const r = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: 'claude-haiku-4-5-20251001',
            max_tokens: 20,
            messages: [{ role: 'user', content: 'reply with the literal string OK and nothing else' }],
          }),
          signal: AbortSignal.timeout(20000),
        });
        if (!r.ok) {
          const txt = await r.text().catch(() => '');
          return respond({ ok: false, error: `Proxy returned ${r.status}: ${txt.slice(0, 250)}` });
        }
        const d = await r.json();
        const reply = (d.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
        return respond({
          ok: reply.length > 0,
          model: d.model || 'claude-haiku-4-5',
          reply: reply.slice(0, 50),
        });
      } catch (err) {
        return respond({ ok: false, error: 'Proxy probe failed: ' + err.message });
      }
    }

    const _testStoredProvider = async (type, fallbackModel, extraBody = {}) => {
      try {
        const providersResp = await _deps.memdaClient.requestJson('/api/models/providers');
        const providers = Array.isArray(providersResp.json?.providers) ? providersResp.json.providers : [];
        const keylessProvider = type === 'ollama' || type === 'mlx';
        const provider = providers.find((item) => item.type === type && item.enabled !== 0 && (keylessProvider || item.has_key));
        if (!provider) return null;
        const testResp = await _deps.memdaClient.requestJson('/api/models/test-connection', {
          method: 'POST',
          body: { type, instance_id: provider.id, ...extraBody },
        });
        if (testResp.status >= 200 && testResp.status < 300 && testResp.json?.ok) {
          const firstModel = Array.isArray(testResp.json.models) && testResp.json.models[0]?.id;
          return { ok: true, model: testResp.json.probe?.model || firstModel || fallbackModel, probe: testResp.json.probe || null };
        }
        return { ok: false, error: testResp.json?.error || 'Provider not available', probe: testResp.json?.probe || null };
      } catch {
        return null;
      }
    };

    // ── Ollama test (local runtime, no API key) ──
    if (providerParam === 'ollama') {
      const ollamaModel = (memdaProvider === 'ollama' && memdaModel) ? memdaModel : (url.searchParams.get('model') || process.env.OLLAMA_MODEL || 'gemma4:e4b');
      const stored = await _testStoredProvider('ollama', ollamaModel, { model: ollamaModel });
      if (stored) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(stored));
        return;
      }
      try {
        const testResp = await _deps.memdaClient.requestJson('/api/models/test-connection', {
          method: 'POST',
          body: {
            type: 'ollama',
            model: ollamaModel,
            baseUrl: process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434',
          },
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (testResp.status >= 200 && testResp.status < 300 && testResp.json?.ok) {
          res.end(JSON.stringify({
            ok: true,
            model: testResp.json.probe?.model || ollamaModel,
            probe: testResp.json.probe || null,
          }));
        } else {
          res.end(JSON.stringify({
            ok: false,
            error: testResp.json?.error || `Ollama probe failed with HTTP ${testResp.status}`,
            probe: testResp.json?.probe || null,
          }));
        }
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
      return;
    }

    // ── Google key test ──
    if (providerParam === 'google') {
      const googleKey = _deps.serverConfig.GOOGLE_API_KEY || '';
      if (!googleKey) {
        const stored = await _testStoredProvider('google', 'gemini-2.5-flash');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(stored || { ok: false, error: 'No Google API key configured.' }));
        return;
      }
      // Detect stale ya29 access tokens — these are short-lived and can't be refreshed without GOOGLE_AUTH_MODE=oauth
      if (googleKey.startsWith('ya29.') && _deps.serverConfig.GOOGLE_AUTH_MODE !== 'oauth') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Stored key is a stale Gemini CLI OAuth token (ya29.*). Get an API key from aistudio.google.com/apikey or use "Use Gemini CLI Credentials" on the setup page.' }));
        return;
      }
      const isOAuth = _deps.serverConfig.GOOGLE_AUTH_MODE === 'oauth';
      const testUrl = isOAuth
        ? 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1'
        : `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(googleKey)}&pageSize=1`;
      const headers = isOAuth ? { 'Authorization': `Bearer ${googleKey}` } : {};
      const googleModel = (memdaProvider === 'google' && memdaModel && memdaModel.startsWith('gemini')) ? memdaModel : 'gemini-2.5-flash';
      fetch(testUrl, { headers }).then(async (resp) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (resp.ok) { res.end(JSON.stringify({ ok: true, model: googleModel })); }
        else { const body = await resp.json().catch(() => ({})); res.end(JSON.stringify({ ok: false, error: body?.error?.message || `HTTP ${resp.status}` })); }
      }).catch(e => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: e.message })); });
      return;
    }

    // ── OpenAI codex_cli test: shell out to `codex login status` (free, no
    //    API call, no tokens). Mirrors anthropic's claude_cli test pattern.
    if (providerParam === 'openai' && authMethodParam === 'codex_cli') {
      const respond = (data) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      const spawn = _deps.hostIdentityAccessAllowed({ configDir: _deps.CONFIG_DIR }) ? require('child_process').spawn : _deps.missingBinaryChild;
      const childEnv = { ...process.env };
      delete childEnv.OPENAI_API_KEY; // force ChatGPT subscription path
      let proc;
      try {
        proc = spawn(_deps.resolveAgentCliCommand('codex'), ['login', 'status'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, env: childEnv });
      } catch (err) {
        return respond({ ok: false, error: 'Could not spawn codex: ' + err.message });
      }
      let stdout = '';
      let stderr = '';
      proc.stdout.on('data', (d) => { stdout += d.toString(); });
      proc.stderr.on('data', (d) => { stderr += d.toString(); });
      proc.on('error', (err) => {
        respond({
          ok: false,
          error: err.code === 'ENOENT'
            ? 'codex CLI not on PATH. Install Codex from chatgpt.com/codex.'
            : 'spawn failed: ' + err.message,
        });
      });
      proc.on('close', (code) => {
        if (code !== 0) {
          return respond({ ok: false, error: 'codex login status exited ' + code + ': ' + (stderr || stdout).slice(0, 300) });
        }
        // codex login status prints to stderr; combine streams for the match.
        const combined = stdout + '\n' + stderr;
        const loggedIn = /logged in/i.test(combined);
        if (!loggedIn) {
          return respond({ ok: false, error: 'Codex installed but not logged in. Run `codex login`.' });
        }
        // Parse plan from auth.json JWT (best-effort, same as detect)
        let plan = null;
        try {
          const auth = JSON.parse(_deps.fs.readFileSync(_deps.codexPaths.codexAuthPath(), 'utf8'));
          const accessToken = auth?.tokens?.access_token;
          if (accessToken) {
            const parts = accessToken.split('.');
            if (parts.length >= 2) {
              const pad = '='.repeat((-parts[1].length) & 3);
              const payload = JSON.parse(Buffer.from(parts[1] + pad, 'base64url').toString('utf8'));
              plan = payload?.['https://api.openai.com/auth']?.chatgpt_plan_type || null;
            }
          }
        } catch { /* expected: the codex auth.json plan read is best-effort; a missing or unparseable file just leaves the label without a plan */ }
        const emailMatch = combined.match(/[\w.+-]+@[\w-]+\.[\w.-]+/);
        const label = [emailMatch ? emailMatch[0] : null, plan].filter(Boolean).join(' · ');
        respond({ ok: true, model: label || 'ChatGPT subscription', reply: 'codex' });
      });
      return;
    }

    // ── DeepSeek key test (api_key — direct API, OpenAI-compatible) ──
    if (providerParam === 'deepseek') {
      const deepseekKey = _deps.serverConfig.DEEPSEEK_API_KEY || '';
      if (!deepseekKey) {
        const stored = await _testStoredProvider('deepseek', 'deepseek-v4-flash');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(stored || { ok: false, error: 'No DeepSeek API key configured.' }));
        return;
      }
      const dsModel = (memdaProvider === 'deepseek' && memdaModel && /^deepseek-/.test(memdaModel)) ? memdaModel : 'deepseek-v4-flash';
      // /models is OpenAI-compatible at api.deepseek.com — single GET, no token burn.
      fetch('https://api.deepseek.com/v1/models', { headers: { 'Authorization': `Bearer ${deepseekKey}` } }).then(async (resp) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (resp.ok) { res.end(JSON.stringify({ ok: true, model: dsModel })); }
        else { const body = await resp.json().catch(() => ({})); res.end(JSON.stringify({ ok: false, error: body?.error?.message || `HTTP ${resp.status}` })); }
      }).catch(e => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: e.message })); });
      return;
    }

    // ── Moonshot / Kimi key test (api_key — direct API, OpenAI-compatible) ──
    if (providerParam === 'moonshot') {
      const moonshotKey = _deps.serverConfig.MOONSHOT_API_KEY || '';
      if (!moonshotKey) {
        const stored = await _testStoredProvider('moonshot', 'kimi-k2.6');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(stored || { ok: false, error: 'No Moonshot API key configured.' }));
        return;
      }
      const moonshotModel = (memdaProvider === 'moonshot' && memdaModel && /^(kimi-|moonshot-)/.test(memdaModel)) ? memdaModel : 'kimi-k2.6';
      const base = process.env.MOONSHOT_BASE_URL || 'https://api.moonshot.ai/v1';
      fetch(base.replace(/\/+$/, '') + '/models', { headers: { 'Authorization': `Bearer ${moonshotKey}` } }).then(async (resp) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (resp.ok) { res.end(JSON.stringify({ ok: true, model: moonshotModel })); }
        else { const body = await resp.json().catch(() => ({})); res.end(JSON.stringify({ ok: false, error: body?.error?.message || `HTTP ${resp.status}` })); }
      }).catch(e => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: e.message })); });
      return;
    }

    // ── Z.AI key test (api_key — direct API, OpenAI-compatible) ──
    if (providerParam === 'zai') {
      const zaiKey = _deps.serverConfig.ZAI_API_KEY || '';
      if (!zaiKey) {
        const stored = await _testStoredProvider('zai', 'glm-5.2');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(stored || { ok: false, error: 'No Z.AI API key configured.' }));
        return;
      }
      const zaiModel = (memdaProvider === 'zai' && memdaModel && /^glm-/.test(memdaModel)) ? memdaModel : 'glm-5.2';
      const base = process.env.ZAI_BASE_URL || 'https://api.z.ai/api/paas/v4/';
      fetch(base.replace(/\/+$/, '') + '/models', { headers: { 'Authorization': `Bearer ${zaiKey}` } }).then(async (resp) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (resp.ok) { res.end(JSON.stringify({ ok: true, model: zaiModel })); }
        else { const body = await resp.json().catch(() => ({})); res.end(JSON.stringify({ ok: false, error: body?.error?.message || `HTTP ${resp.status}` })); }
      }).catch(e => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: e.message })); });
      return;
    }

    // ── OpenAI key test (api_key — direct API) ──
    if (providerParam === 'openai') {
      const openaiKey = _deps.serverConfig.OPENAI_API_KEY || '';
      if (!openaiKey) {
        const stored = await _testStoredProvider('openai', 'gpt-4o-mini');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(stored || { ok: false, error: 'No OpenAI API key configured.' }));
        return;
      }
      const openaiModel = (memdaProvider === 'openai' && memdaModel && /^(gpt|o[1-9])/.test(memdaModel)) ? memdaModel : 'gpt-4o-mini';
      fetch('https://api.openai.com/v1/models?limit=1', { headers: { 'Authorization': `Bearer ${openaiKey}` } }).then(async (resp) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (resp.ok) { res.end(JSON.stringify({ ok: true, model: openaiModel })); }
        else { const body = await resp.json().catch(() => ({})); res.end(JSON.stringify({ ok: false, error: body?.error?.message || `HTTP ${resp.status}` })); }
      }).catch(e => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: e.message })); });
      return;
    }

    // ── Anthropic key test (default) ──
    const apiKey = _deps.serverConfig.ANTHROPIC_API_KEY || _deps.serverConfig.ANTHROPIC_AUTH_TOKEN || '';
    const baseUrl = _deps.serverConfig.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
    const customHeadersB64 = _deps.serverConfig.ANTHROPIC_CUSTOM_HEADERS_B64 || '';
    const configuredModel = _deps.MODEL_PROBE_ORDER[0];
    if (!apiKey) {
      const stored = await _testStoredProvider('anthropic', configuredModel);
      if (stored) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(stored));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'No API key configured.' }));
      return;
    }
    // Try the configured model first; only probe for an alternative if it fails.
    // Build probe order with configured model at the front (deduplicated)
    const probeOrder = [configuredModel, ..._deps.MODEL_PROBE_ORDER.filter(m => m !== configuredModel)];
    _deps.probeModel(apiKey, baseUrl, customHeadersB64, probeOrder).then(({ model, authError }) => {
      if (model) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, model }));
      } else if (authError) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid API key — double-check the key and try again.' }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'No accessible model found for this key. Check that your key has inference permissions.' }));
      }
    }).catch(e => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    });
    return;
  }

async function apiSetupDetectKey(req, res, url) {
    // Detect API credentials from external sources (NOT .env — that's what we're trying to populate).
    // Provider-aware: ?provider=openai|google|anthropic. Defaults to anthropic for back-compat.
    // The detection itself lives in lib/setup-credential-detect.js (the ONE reader of a raw
    // credential); this handler only turns its result into the public wire shape, which carries a
    // fixed placeholder (`DETECTED_CREDENTIAL_TOKEN`) and a mask — never the credential itself.
    const detectProvider = _deps.sanitizeSetupProviderType(url.searchParams.get('provider') || 'anthropic') || 'anthropic';
    const result = await detectSetupCredential(detectProvider, _detectDeps());
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(publicDetectionView(result)));
    return;
  }

async function apiSetupSave(req, res, url) {
    let body = '';
    let bodyLen = 0;
    req.on('data', c => {
      bodyLen += c.length;
      if (bodyLen > 8192) { req.destroy(); return; } // 8KB limit
      body += c;
    });
    req.on('end', async () => {
      try {
        const data = JSON.parse(body);
        // Validate and sanitize inputs
        const ownerName = typeof data.owner_name === 'string'
          ? data.owner_name.replace(/[\r\n=]/g, '').trim().slice(0, 200)
          : '';
        const bodyApiKey = typeof data.api_key === 'string'
          ? data.api_key.replace(/[\r\n\s]/g, '').slice(0, 200)
          : '';
        // Gateway config (corporate Portkey / LLM-gateway setups) — sanitize values
        let bodyGw = null;
        if (data.gateway && data.gateway.base_url) {
          bodyGw = {
            base_url: String(data.gateway.base_url).replace(/[\r\n]/g, '').slice(0, 500),
            auth_token: String(data.gateway.auth_token || 'sk-ant-api03-unused').replace(/[\r\n]/g, '').slice(0, 500),
            custom_headers_b64: String(data.gateway.custom_headers_b64 || '').replace(/[\r\n\s]/g, '').slice(0, 2000),
          };
        }
        const memdaModel = typeof data.model === 'string'
          ? data.model.replace(/[\r\n\s]/g, '').slice(0, 100)
          : '';
        const memdaProvider = _deps.sanitizeSetupProviderType(data.provider);
        if (memdaProvider && !_deps.SETUP_PROVIDER_TYPES.includes(memdaProvider)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid provider type. Must be one of: ' + _deps.setupProviderTypeList() }));
          return;
        }
        const providerForApiKey = memdaProvider || 'anthropic';
        // detect-key v2: adopt server-side when the body asks with `use_detected: true` or echoes
        // back the placeholder detect-key returned. The real credential is read HERE (never stored
        // as the placeholder, never round-tripped through the browser).
        const adopted = await adoptDetectedCredential({ provider: providerForApiKey, useDetected: data.use_detected === true, apiKey: bodyApiKey, gateway: bodyGw }, _detectDeps());
        if (!adopted.ok) return sendJson(res, adopted.status, adopted.body);
        const apiKey = adopted.apiKey;
        const gw = adopted.gateway;
        // Anthropic auth_method picker: 'api_key' (default), 'claude_cli', or
        // 'oauth_proxy'. Anything else gets normalized to '' (= cleared).
        // OpenAI auth_method picker: 'api_key' (default) or 'codex_cli'.
        const anthropicAuthMethods = new Set(['api_key', 'claude_cli', 'oauth_proxy']);
        const openaiAuthMethods = new Set(['api_key', 'codex_cli']);
        const validForProvider = memdaProvider === 'anthropic'
          ? anthropicAuthMethods
          : memdaProvider === 'openai'
            ? openaiAuthMethods
            : new Set();
        const authMethod = validForProvider.has(data.auth_method) ? data.auth_method : '';
        // coding_via_cli: route the coding agent through `claude -p` (subscription
        // billing) even when the primary auth is api_key. Stored as
        // MEMDA_CODING_USE_CLI=true|false to match what coding-orchestrator reads.
        const codingViaCli = memdaProvider === 'anthropic' && data.coding_via_cli === true;
        // Accept any non-empty key (Anthropic, Portkey, or other providers)
        const envPath = _deps.resolveEnvFilePath({ repoRoot: require('@memda/shared/repo-root').resolveRepoRoot(_deps.__dirname), dataDir: _deps.CONFIG_DIR });
        const lines = [];
        // Build set of keys to strip
        const keysToReplace = new Set();
        if (ownerName) keysToReplace.add('MEMDA_OWNER_NAME');
        // MEMDA_AUTH_METHOD applies to anthropic (api_key/claude_cli/oauth_proxy)
        // AND openai (api_key/codex_cli). MEMDA_CODING_USE_CLI is anthropic-only.
        if (memdaProvider === 'anthropic' || memdaProvider === 'openai') {
          keysToReplace.add('MEMDA_AUTH_METHOD');
        }
        if (memdaProvider === 'anthropic') {
          keysToReplace.add('MEMDA_CODING_USE_CLI');
        }
        if (gw) {
          // Gateway: strip Anthropic direct key vars
          keysToReplace.add('ANTHROPIC_API_KEY');
          keysToReplace.add('ANTHROPIC_BASE_URL');
          keysToReplace.add('ANTHROPIC_AUTH_TOKEN');
          keysToReplace.add('ANTHROPIC_CUSTOM_HEADERS_B64');
        } else if (apiKey) {
          // Only strip the key for the provider being configured — preserve others
          if (providerForApiKey === 'openai') { keysToReplace.add('OPENAI_API_KEY'); }
          else if (providerForApiKey === 'google') { keysToReplace.add('GOOGLE_API_KEY'); keysToReplace.add('GEMINI_API_KEY'); keysToReplace.add('GOOGLE_AUTH_MODE'); keysToReplace.add('GOOGLE_REFRESH_TOKEN'); }
          else if (providerForApiKey === 'deepseek') { keysToReplace.add('DEEPSEEK_API_KEY'); }
          else if (providerForApiKey === 'moonshot') { keysToReplace.add('MOONSHOT_API_KEY'); }
          else if (providerForApiKey === 'zai') { keysToReplace.add('ZAI_API_KEY'); }
          else if (providerForApiKey === 'anthropic') { keysToReplace.add('ANTHROPIC_API_KEY'); keysToReplace.add('ANTHROPIC_BASE_URL'); keysToReplace.add('ANTHROPIC_AUTH_TOKEN'); keysToReplace.add('ANTHROPIC_CUSTOM_HEADERS_B64'); }
        }
        // Read existing .env, keep lines that aren't being replaced
        try {
          const existing = _deps.fs.readFileSync(envPath, 'utf8');
          for (const line of existing.split('\n')) {
            const m = line.match(/^\s*#?\s*([A-Z0-9_]+)\s*=/);
            if (m && keysToReplace.has(m[1])) continue; // skip — will re-add below
            lines.push(line);
          }
        } catch { lines.push('# Memda configuration'); lines.push(''); }
        // Strip trailing blank lines
        while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
        lines.push('');
        // Add new values
        if (ownerName) {
          lines.push(`MEMDA_OWNER_NAME=${ownerName}`);
          _deps.serverConfig.override("MEMDA_OWNER_NAME", ownerName, 'ctm-config-seam: migrated write site');
        }
        // MEMDA_AUTH_METHOD persistence — applies to anthropic AND openai.
        if (memdaProvider === 'anthropic' || memdaProvider === 'openai') {
          if (authMethod) {
            lines.push(`MEMDA_AUTH_METHOD=${authMethod}`);
            _deps.serverConfig.override("MEMDA_AUTH_METHOD", authMethod, 'ctm-config-seam: migrated write site');
          } else {
            delete _deps.serverConfig.MEMDA_AUTH_METHOD;
          }
        }
        // MEMDA_CODING_USE_CLI is anthropic-only (claude -p override for the
        // coding agent). Codex's equivalent path is auth_method=codex_cli itself.
        if (memdaProvider === 'anthropic') {
          if (codingViaCli) {
            lines.push(`MEMDA_CODING_USE_CLI=true`);
            _deps.serverConfig.override("MEMDA_CODING_USE_CLI", 'true', 'ctm-config-seam: migrated write site');
          } else {
            delete _deps.serverConfig.MEMDA_CODING_USE_CLI;
          }
        }
        if (gw) {
          // Gateway setup: save gateway vars, clear direct API key
          lines.push(`ANTHROPIC_BASE_URL=${gw.base_url}`);
          lines.push(`ANTHROPIC_AUTH_TOKEN=${gw.auth_token}`);
          lines.push(`ANTHROPIC_CUSTOM_HEADERS_B64=${gw.custom_headers_b64}`);
          _deps.serverConfig.override("ANTHROPIC_BASE_URL", gw.base_url, 'ctm-config-seam: migrated write site');
          _deps.serverConfig.override("ANTHROPIC_AUTH_TOKEN", gw.auth_token, 'ctm-config-seam: migrated write site');
          _deps.serverConfig.override("ANTHROPIC_CUSTOM_HEADERS_B64", gw.custom_headers_b64, 'ctm-config-seam: migrated write site');
          delete _deps.serverConfig.ANTHROPIC_API_KEY;
        } else if (apiKey) {
          // Save key under the correct provider env var
          if (providerForApiKey === 'openai') {
            lines.push(`OPENAI_API_KEY=${apiKey}`);
            _deps.serverConfig.override("OPENAI_API_KEY", apiKey, 'ctm-config-seam: migrated write site');
          } else if (providerForApiKey === 'google') {
            const googleAuthMode = typeof data.google_auth_mode === 'string' ? data.google_auth_mode.replace(/[^a-z]/g, '') : '';
            const googleRefreshToken = typeof data.google_refresh_token === 'string' ? data.google_refresh_token.replace(/[\r\n]/g, '').slice(0, 2000) : '';
            lines.push(`GOOGLE_API_KEY=${apiKey}`);
            _deps.serverConfig.override("GOOGLE_API_KEY", apiKey, 'ctm-config-seam: migrated write site');
            if (googleAuthMode === 'oauth' && googleRefreshToken) {
              lines.push(`GOOGLE_AUTH_MODE=oauth`);
              lines.push(`GOOGLE_REFRESH_TOKEN=${googleRefreshToken}`);
              _deps.serverConfig.override("GOOGLE_AUTH_MODE", 'oauth', 'ctm-config-seam: migrated write site');
              _deps.serverConfig.override("GOOGLE_REFRESH_TOKEN", googleRefreshToken, 'ctm-config-seam: migrated write site');
            } else {
              delete _deps.serverConfig.GOOGLE_AUTH_MODE;
              delete _deps.serverConfig.GOOGLE_REFRESH_TOKEN;
            }
          } else if (providerForApiKey === 'deepseek') {
            lines.push(`DEEPSEEK_API_KEY=${apiKey}`);
            _deps.serverConfig.override("DEEPSEEK_API_KEY", apiKey, 'ctm-config-seam: migrated write site');
          } else if (providerForApiKey === 'moonshot') {
            lines.push(`MOONSHOT_API_KEY=${apiKey}`);
            _deps.serverConfig.override("MOONSHOT_API_KEY", apiKey, 'ctm-config-seam: migrated write site');
          } else if (providerForApiKey === 'zai') {
            lines.push(`ZAI_API_KEY=${apiKey}`);
            _deps.serverConfig.override("ZAI_API_KEY", apiKey, 'ctm-config-seam: migrated write site');
          } else if (providerForApiKey === 'anthropic') {
            // Default: Anthropic
            lines.push(`ANTHROPIC_API_KEY=${apiKey}`);
            _deps.serverConfig.override("ANTHROPIC_API_KEY", apiKey, 'ctm-config-seam: migrated write site');
            delete _deps.serverConfig.ANTHROPIC_BASE_URL;
            delete _deps.serverConfig.ANTHROPIC_AUTH_TOKEN;
            delete _deps.serverConfig.ANTHROPIC_CUSTOM_HEADERS_B64;
          }
        }
        _deps.atomicWriteFileSync(envPath, lines.join('\n') + '\n', { mode: 0o600 });
        _deps.setup.clearSetupCache(); // so next / request goes to dashboard
        _deps.telemetry.track('ctm_setup_save', { has_key: !!(apiKey || gw), has_model: !!memdaModel });

        // Persist provider config through Memda, which owns its brain DB.
        try {
          await _deps.memdaClient.requestJson('/api/memda/setup/config', {
            method: 'POST',
            body: {
              provider: memdaProvider,
              model: memdaModel,
              ownerName,
              providerConfig: memdaProvider ? {
                id: `${memdaProvider}-default`,
                baseUrl: gw ? gw.base_url : null,
                apiKeyEncrypted: gw ? gw.auth_token : (apiKey || null),
                customHeaders: gw ? gw.custom_headers_b64 : null,
              } : null,
            },
          });
        } catch (dbErr) {
          console.error('[setup] Failed to persist Memda config:', dbErr.message);
        }

        // Restart Memda so it picks up new config
        if (apiKey || gw || memdaModel || memdaProvider) {
          _deps.memdaSupervisor.restartQuiet();
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

// The three verbatim bodies above are appended here by
// tools/move-only-check.js's proof (identical to server.js's declarations up to
// the `_deps.` prefix).
module.exports = { configure, register, apiSetupTestKey, apiSetupDetectKey, apiSetupSave };
