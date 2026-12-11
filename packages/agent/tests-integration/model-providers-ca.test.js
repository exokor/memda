'use strict';

// An openai-compatible-* provider row can carry an optional PEM CA certificate
// so a local openai-compatible endpoint behind a reverse proxy with a
// private/self-signed TLS cert passes test-connection and normal calls.
//
// The dialog half (show/hide + payload threading) is a browser-only concern —
// public/js/app/models-providers.js has no module.exports and this repo has
// no jsdom dependency, so it is verified manually on /ctm-dev.
// The migration is covered here.
//
// No in-tree writes — the throwaway CA/cert/key pair and the migration
// fixture DB both live under os.tmpdir().

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');

const brain = require('../brain');
const { handleModelAdminApi } = require('../http/model-admin');
const { cloneDb } = require('../tests/helpers/temp-brain-db');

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
    writeHead(status, headers) { this.statusCode = status; this.headers = headers || {}; },
    end(chunk) { if (chunk) this.body += chunk.toString(); resolveDone(); },
  };
}

async function dispatch(pathname, method, body) {
  const req = makeJsonReq(method, body);
  const res = makeRes();
  await handleModelAdminApi(req, res, new URL('http://localhost' + pathname));
  await res.done;
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

// A throwaway CA + leaf cert signed by it, generated fresh in a tmpdir via the
// system `openssl` CLI (no checked-in fixture, H-7).
function buildThrowawayTls() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ca-cert-tls-'));
  const run = (args) => {
    try {
      execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'ignore', 'ignore'] });
    } catch (err) {
      // A missing `openssl` must FAIL the suite loudly (never skip): the TLS trust contract is unproven without it.
      throw new Error(`the openssl CLI is required for the TLS tests and could not run (${err.code || err.message})`);
    }
  };
  fs.writeFileSync(path.join(dir, 'ca.cnf'), '[req]\ndistinguished_name=dn\nx509_extensions=v3_ca\nprompt=no\n[dn]\nCN=Test CA\n[v3_ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n');
  run(['genrsa', '-out', 'ca.key', '2048']);
  run(['req', '-x509', '-new', '-nodes', '-key', 'ca.key', '-sha256', '-days', '365', '-config', 'ca.cnf', '-out', 'ca.pem']);
  run(['genrsa', '-out', 'server.key', '2048']);
  run(['req', '-new', '-key', 'server.key', '-out', 'server.csr', '-subj', '/CN=localhost']);
  fs.writeFileSync(path.join(dir, 'ext.cnf'), 'subjectAltName=DNS:localhost,IP:127.0.0.1\n');
  run(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.pem', '-days', '365', '-sha256', '-extfile', 'ext.cnf']);
  return {
    dir,
    caCertPem: fs.readFileSync(path.join(dir, 'ca.pem'), 'utf8'),
    key: fs.readFileSync(path.join(dir, 'server.key')),
    cert: fs.readFileSync(path.join(dir, 'server.pem')),
    leafPem: fs.readFileSync(path.join(dir, 'server.pem'), 'utf8'),
  };
}

const VERDICT_TEXT = JSON.stringify({ proposed: { maker: 'acme', family: 'x', version: null, tier: null, variant: null, revision: null }, same_as: null, confidence: 0.9, evidence: [] });

function startStubModelsServer(tls) {
  return new Promise((resolve) => {
    const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
      if (req.url.startsWith('/v1/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'box-a-test-model', object: 'model' }] }));
        return;
      }
      if (req.url.startsWith('/api/tags')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'box-a-test-model' }] }));
        return;
      }
      if (req.method === 'POST' && req.url.startsWith('/api/chat')) {
        req.resume();
        req.on('end', () => {
          const gate = probeGate;
          if (gate) {
            gate.signalEntered();
            gate.release.then(() => {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ message: { role: 'assistant', content: 'OK' }, done: true }));
            });
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: { role: 'assistant', content: 'OK' }, done: true }));
        });
        return;
      }
      if (req.method === 'POST' && req.url.startsWith('/v1/chat/completions')) {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            id: 'chatcmpl-tls', object: 'chat.completion', created: 1, model: 'box-a-test-model',
            choices: [{ index: 0, message: { role: 'assistant', content: VERDICT_TEXT }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }));
        });
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

let tls;
let server;
let baseUrl;
let probeGate = null;

test.before(async () => {
  tls = buildThrowawayTls();
  server = await startStubModelsServer(tls);
  baseUrl = `https://127.0.0.1:${server.address().port}/v1`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  try { fs.rmSync(tls.dir, { recursive: true, force: true }); } catch { /* expected: best-effort tmpdir cleanup */ }
});

function withBrainDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-providers-ca-'));
  brain.closeDb(true);
  cloneDb(dir);
  return (async () => {
    try {
      await fn();
    } finally {
      brain.closeDb(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })();
}

test('a provider row saved WITH the throwaway CA passes test-connection', () => withBrainDb(async () => {
  brain.upsertModelProvider({
    id: 'openai-compatible-box-a-ca-ok',
    name: 'Box A (with CA)',
    type: 'openai-compatible-box-a',
    baseUrl,
    apiKeyEncrypted: 'unit-test-key',
    caCertPem: tls.caCertPem,
    enabled: 1,
  });
  const res = await dispatch('/api/models/test-connection', 'POST', { instance_id: 'openai-compatible-box-a-ca-ok' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
}));

test('the SAME row without a CA fails with the TLS error code, not a generic error', () => withBrainDb(async () => {
  brain.upsertModelProvider({
    id: 'openai-compatible-box-a-ca-missing',
    name: 'Box A (no CA)',
    type: 'openai-compatible-box-a',
    baseUrl,
    apiKeyEncrypted: 'unit-test-key',
    enabled: 1,
  });
  const res = await dispatch('/api/models/test-connection', 'POST', { instance_id: 'openai-compatible-box-a-ca-missing' });
  assert.equal(res.status, 400, JSON.stringify(res.body));
  assert.match(String(res.body.error || ''), /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT/);
  // Server half: the structured fields ride next to the error string.
  assert.equal(res.body.tls, true);
  assert.match(String(res.body.code || ''), /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT/);
  assert.match(String(res.body.hint || ''), /private authority/);
}));

test('a non-https base URL never has the CA applied (ignored, not an error)', () => withBrainDb(async () => {
  // A CA stored against a plaintext endpoint must be silently ignored (self-review
  // rule) — this only proves createClient/createOpenAIProvider don't blow up when
  // handed a caCertPem alongside an http:// baseUrl; it does not open a live socket.
  const { createClient } = require('../llm/client');
  assert.doesNotThrow(() => {
    createClient('openai-compatible-local', {
      apiKey: 'x',
      baseUrl: 'http://127.0.0.1:1/v1',
      caCertPem: tls.caCertPem,
    });
  });
}));

test('GET /api/models/providers never returns ca_cert_pem or the key, and ca_cert_present is correct', () => withBrainDb(async () => {
  brain.upsertModelProvider({
    id: 'openai-compatible-box-a-redact',
    name: 'Box A (redaction check)',
    type: 'openai-compatible-box-a',
    baseUrl: 'https://box-a.example.internal/v1',
    apiKeyEncrypted: 'super-secret-key',
    caCertPem: tls.caCertPem,
    enabled: 1,
  });
  brain.upsertModelProvider({
    id: 'openai-compatible-box-a-no-ca',
    name: 'Box A (no CA, redaction check)',
    type: 'openai-compatible-box-a',
    baseUrl: 'https://box-b.example.internal/v1',
    apiKeyEncrypted: 'super-secret-key-2',
    enabled: 1,
  });
  const res = await dispatch('/api/models/providers', 'GET');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const raw = JSON.stringify(res.body);
  assert.ok(!raw.includes(tls.caCertPem.trim().split('\n')[1]), 'CA PEM body must never appear in the GET payload');
  assert.ok(!raw.includes('super-secret-key'), 'API key must never appear in the GET payload');
  const withCa = res.body.providers.find((p) => p.id === 'openai-compatible-box-a-redact');
  const withoutCa = res.body.providers.find((p) => p.id === 'openai-compatible-box-a-no-ca');
  assert.ok(withCa, 'expected the CA-bearing row in the providers list');
  assert.ok(withoutCa, 'expected the CA-less row in the providers list');
  assert.equal(withCa.ca_cert_present, true);
  assert.equal(withoutCa.ca_cert_present, false);
  assert.equal(withCa.ca_cert_pem, undefined);
  assert.equal(withoutCa.ca_cert_pem, undefined);
}));

test('(payload wiring, node-reachable half): raw provider create rejects a malformed caCert', () => withBrainDb(async () => {
  const res = await dispatch('/api/models/providers', 'POST', {
    id: 'openai-compatible-bad-ca',
    name: 'Bad CA',
    type: 'openai-compatible-bad',
    baseUrl: 'https://example.invalid/v1',
    caCert: 'not a pem certificate',
  });
  assert.equal(res.status, 400);
  assert.match(String(res.body.error || ''), /PEM certificate/);
}));

test('(edit path, blank keeps): saveSetupProvider preserves an existing ca_cert_pem when caCertPem is omitted', () => withBrainDb(async () => {
  brain.saveSetupProvider({ type: 'ollama', id: 'ollama-default', baseUrl: 'https://ollama.example.internal:11434', caCertPem: tls.caCertPem });
  let row = brain.getModelProviderWithKey('ollama-default');
  assert.equal(row.ca_cert_pem, tls.caCertPem);
  // Save again with no caCertPem at all (blank in the dialog) — must keep the stored PEM.
  brain.saveSetupProvider({ type: 'ollama', id: 'ollama-default', model: 'gemma4:e4b' });
  row = brain.getModelProviderWithKey('ollama-default');
  assert.equal(row.ca_cert_pem, tls.caCertPem, 'blank caCertPem on an edit must keep the stored certificate');
}));

// ---- Trust reaches every client builder ----

const CA_CONTRACT_EXEMPT = {
  // Functions that read `.base_url` for classification or for the Portkey
  // control plane, never to build a provider client config.
  'llm/background-model-pin.js#isLocalProvider': 'reads the host only',
  'llm/model-catalog.js#normalizeSessionProvider': 'display projection',
  'llm/portkey-sync.js#isPortkeyProviderRow': 'classification',
  'llm/portkey-sync.js#upsertIntegrationRow': 'derives a Portkey integration row, not a client config',
  'llm/portkey-sync.js#syncModelsForIntegration': 'Portkey control-plane listing',
  'llm/portkey-sync.js#gatewayCredentialIdentity': 'identity key',
  'llm/portkey-sync.js#syncOneGateway': 'Portkey control-plane sync',
  'llm/portkey.js#isPortkeyRouteRow': 'classification',
  'llm/portkey.js#routeLabel': 'display label',
  'llm/worker-route.js#routeDeploymentConfigRevision': 'hashes non-secret route identity and does not build a provider client configuration',
};

// Blank comments and quoted strings (keeping offsets) so brace matching is not fooled by them.
function stripCommentsAndStrings(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') { out += ' '; i += 1; } continue; }
    if (c === '/' && n === '*') {
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i += 1; }
      out += '  '; i += 2; continue;
    }
    if (c === "'" || c === '"') {
      out += c; i += 1;
      while (i < src.length && src[i] !== c && src[i] !== '\n') {
        if (src[i] === '\\') { out += '  '; i += 2; continue; }
        out += ' '; i += 1;
      }
      out += c; i += 1; continue;
    }
    out += c; i += 1;
  }
  return out;
}

function functionBodies(src) {
  const s = stripCommentsAndStrings(src);
  const re = /(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{|(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{/g;
  const out = [];
  let m;
  while ((m = re.exec(s))) {
    let depth = 1;
    let i = re.lastIndex;
    while (i < s.length && depth > 0) { if (s[i] === '{') depth += 1; else if (s[i] === '}') depth -= 1; i += 1; }
    out.push({ name: m[1] || m[2], body: s.slice(re.lastIndex, i) });
  }
  return out;
}

// Every function that assigns `baseUrl` from a row's base_url must also read ca_cert_pem.
function scanForBuildersMissingCa(files, rootDir, exempt = {}) {
  const found = [];
  for (const file of files) {
    const rel = path.relative(rootDir, file).split(path.sep).join('/');
    for (const fn of functionBodies(fs.readFileSync(file, 'utf8'))) {
      if (!/\bbaseUrl\b\s*[:=]\s*[^;\n]*\bbase_url\b/.test(fn.body)) continue;
      if (/ca_cert_pem/.test(fn.body)) continue;
      if (exempt[`${rel}#${fn.name}`]) continue;
      found.push(`${rel}#${fn.name}`);
    }
  }
  return found;
}

function listJs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJs(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

const MEMDA_ROOT = path.join(__dirname, '..');

test('each row-to-client-config builder copies ca_cert_pem when the row has one', () => {
  const { _internals: clientInternals } = require('../llm/client');
  const { _internals: fallbackInternals } = require('../llm/default-fallback');
  const { _providerConfigFromRegistryRow, _providerRuntimeConfig } = require('../llm/provider-runtime-config');
  const { providerRuntimeForAvailability } = require('../llm/coding-availability');
  const row = { id: 'r1', type: 'openai-compatible-box-a', base_url: 'https://127.0.0.1:1/v1', api_key_encrypted: 'k', ca_cert_pem: tls.caCertPem };
  assert.equal(clientInternals._configFromProviderRow(row).caCertPem, tls.caCertPem, '_configFromProviderRow');
  assert.equal(clientInternals._getProviderConfigFromDb('openai-compatible-box-a', row).caCertPem, tls.caCertPem, '_getProviderConfigFromDb');
  assert.equal(_providerConfigFromRegistryRow(row).caCertPem, tls.caCertPem, '_providerConfigFromRegistryRow');
  assert.equal(_providerRuntimeConfig(row).caCertPem, tls.caCertPem, '_providerRuntimeConfig');
  assert.equal(fallbackInternals._configFromRow(row).caCertPem, tls.caCertPem, 'default-fallback _configFromRow');
  assert.equal(providerRuntimeForAvailability(row).config.caCertPem, tls.caCertPem, 'coding-availability providerRuntimeForAvailability');
  const { resolveTestConnectionCa } = require('../http/model-provider-ca');
  assert.equal(resolveTestConnectionCa({ body: {}, storedRow: row }), tls.caCertPem, 'test-connection resolveTestConnectionCa');
  // A row with no certificate gets none.
  assert.equal(_providerConfigFromRegistryRow({ ...row, ca_cert_pem: null }).caCertPem, undefined);
});

test('no function under llm/, chat.js or chat/ builds a base URL from a row without reading ca_cert_pem', () => {
  const files = [
    ...fs.readdirSync(path.join(MEMDA_ROOT, 'llm')).filter((f) => f.endsWith('.js')).map((f) => path.join(MEMDA_ROOT, 'llm', f)),
    path.join(MEMDA_ROOT, 'chat.js'),
    ...listJs(path.join(MEMDA_ROOT, 'chat')),
  ];
  const missing = scanForBuildersMissingCa(files, MEMDA_ROOT, CA_CONTRACT_EXEMPT);
  assert.deepEqual(missing, [], `builders that read base_url but not ca_cert_pem (add the copy, or exempt with a reason): ${missing.join(', ')}`);
});

test('(meta): the scan names a planted builder that reads base_url and not ca_cert_pem', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ca-scan-'));
  try {
    const bad = path.join(dir, 'planted.js');
    fs.writeFileSync(bad, "function plantedBuilder(row) {\n  const config = {};\n  if (row.base_url) config.baseUrl = row.base_url;\n  return config;\n}\n");
    const good = path.join(dir, 'fine.js');
    fs.writeFileSync(good, "function fineBuilder(row) {\n  const config = {};\n  if (row.base_url) config.baseUrl = row.base_url;\n  if (row.ca_cert_pem) config.caCertPem = row.ca_cert_pem;\n  return config;\n}\n");
    assert.deepEqual(scanForBuildersMissingCa([bad, good], dir), ['planted.js#plantedBuilder']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(i): a client built through _providerRuntimeConfig from a row holding the root completes chat()', async () => {
  const { createClient } = require('../llm/client');
  const { _providerRuntimeConfig } = require('../llm/provider-runtime-config');
  const row = { id: 'tls-ok', type: 'openai-compatible-box-a', base_url: baseUrl, api_key_encrypted: 'unit-test-key', ca_cert_pem: tls.caCertPem };
  const client = createClient(row.type, _providerRuntimeConfig(row));
  const response = await client.chat({ model: 'box-a-test-model', messages: [{ role: 'user', content: 'hi' }], signal: AbortSignal.timeout(20000) });
  assert.equal(JSON.parse(response.text || response.content).confidence, 0.9);
});

test('(ii): the same row with no certificate rejects, and classifyConnectionError names the trust failure', async () => {
  const { createClient } = require('../llm/client');
  const { _providerRuntimeConfig } = require('../llm/provider-runtime-config');
  const { classifyConnectionError } = require('../http/model-provider-ca');
  const row = { id: 'tls-none', type: 'openai-compatible-box-a', base_url: baseUrl, api_key_encrypted: 'unit-test-key' };
  const client = createClient(row.type, _providerRuntimeConfig(row));
  const err = await client.chat({ model: 'box-a-test-model', messages: [{ role: 'user', content: 'hi' }], signal: AbortSignal.timeout(20000) }).then(() => null, (e) => e);
  assert.ok(err, 'a call to an endpoint signed by an untrusted authority must fail');
  const verdict = classifyConnectionError(err);
  assert.equal(verdict.tls, true, verdict.message);
  assert.match(String(verdict.code), /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT/);
  assert.match(String(verdict.hint), /private authority/);
});

test('Test Connection on an ollama provider reports tls:true with the hint without a certificate, and succeeds with the root', () => withBrainDb(async () => {
  const ollamaUrl = baseUrl.replace(/\/v1$/, '');
  brain.upsertModelProvider({ id: 'ollama-tls-none', name: 'Ollama (no CA)', type: 'ollama', baseUrl: ollamaUrl, enabled: 1 });
  brain.upsertModelProvider({ id: 'ollama-tls-ca', name: 'Ollama (CA)', type: 'ollama', baseUrl: ollamaUrl, caCertPem: tls.caCertPem, enabled: 1 });
  const failed = await dispatch('/api/models/test-connection', 'POST', { type: 'ollama', instance_id: 'ollama-tls-none', model: 'box-a-test-model' });
  assert.equal(failed.status, 400, JSON.stringify(failed.body));
  assert.equal(failed.body.tls, true, JSON.stringify(failed.body));
  assert.match(String(failed.body.code), /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT/);
  assert.match(String(failed.body.hint), /private authority/);
  assert.equal(JSON.stringify(failed.body).includes('error_object'), false, 'the raw error object is never serialised');
  const ok = await dispatch('/api/models/test-connection', 'POST', { type: 'ollama', instance_id: 'ollama-tls-ca', model: 'box-a-test-model' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.ok, true);
  const { providerModelKey } = require('../llm/provider-health-state');
  const health = JSON.parse(brain.getKv('provider_health_status') || '{}');
  assert.equal(health[providerModelKey('ollama', ok.body.probe.model)]?.ok, true, 'successful probe health must reach the owner-compatible KV write');

  const fixtureDbPath = brain.getDbPath();
  brain.closeDb(true);
  const servedDbPath = path.join(path.dirname(fixtureDbPath), 'memda-brain.db');
  fs.copyFileSync(fixtureDbPath, servedDbPath);
  const { BrainOwnerWorkerClient } = require('../lib/brain-owner-worker-client');
  const { RuntimeProcessPool } = require('../lib/runtime-process-pool');
  const owner = new BrainOwnerWorkerClient({ dbPath: servedDbPath, logger: { log() {}, warn() {}, error() {} } });
  const pool = new RuntimeProcessPool({
    env: { ...process.env, MEMDA_DATA_DIR: path.dirname(servedDbPath) },
    workerRequestHandler: (request) => owner.request(request.op, request.payload, request.options),
  });
  let releaseProbe;
  let remotePromise;
  const entered = new Promise((resolve) => {
    probeGate = {
      signalEntered: resolve,
      release: new Promise((resolveRelease) => { releaseProbe = resolveRelease; }),
    };
  });
  try {
    remotePromise = pool.request('modelAdmin.remoteRequest', {
      method: 'POST', path: '/api/models/test-connection', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instance_id: 'ollama-tls-ca', type: 'ollama', model: 'box-a-test-model' }),
    });
    remotePromise.catch(() => {});
    await Promise.race([
      entered,
      remotePromise.then(() => { throw new Error('remote request returned before held probe'); }),
    ]);
    await owner.setKv('held-probe-control', 'committed');
    releaseProbe();
    const remote = await remotePromise;
    assert.equal(remote.statusCode, 200, JSON.stringify(remote));
    assert.equal(remote.body.ok, true, JSON.stringify(remote.body));
    const Database = require('better-sqlite3');
    const readonly = new Database(servedDbPath, { readonly: true });
    try {
      const storedHealth = JSON.parse(readonly.prepare("SELECT value FROM kv_store WHERE key='provider_health_status'").get()?.value || '{}');
      assert.equal(storedHealth[providerModelKey('ollama', remote.body.probe.model)]?.ok, true, 'cold runtime probe health must commit through the owner');
    } finally {
      readonly.close();
    }
  } finally {
    releaseProbe?.();
    probeGate = null;
    await remotePromise?.catch(() => {});
    await pool.close();
    await owner.close();
  }
}));

test('(iii): inspectCaCertPem warns on a leaf with its expiry and stays quiet on the root', () => {
  const { inspectCaCertPem } = require('../http/model-provider-ca');
  const leaf = inspectCaCertPem(tls.leafPem);
  assert.equal(leaf.is_ca, false);
  assert.equal(leaf.self_signed, false);
  assert.equal(leaf.warnings.length, 1);
  assert.match(leaf.warnings[0], /^This is a server certificate, not an authority\. It expires on \d{4}-\d{2}-\d{2}T/);
  assert.ok(leaf.warnings[0].includes(leaf.valid_to));
  const root = inspectCaCertPem(tls.caCertPem);
  assert.equal(root.is_ca, true);
  assert.equal(root.self_signed, true);
  assert.deepEqual(root.warnings, []);
  assert.match(root.subject, /Test CA/);
  assert.match(root.fingerprint256, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  // Several certificates in one paste: the first is inspected, and the warning says all are trusted.
  const both = inspectCaCertPem(`${tls.caCertPem}\n${tls.leafPem}`);
  assert.equal(both.is_ca, true);
  assert.match(both.warnings[0], /Only the first certificate in the pasted text is inspected; 2 were found\./);
  assert.throws(() => inspectCaCertPem('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----'));
});

test('classifyConnectionError: tls flag and hint per code; describeConnectionError is its message', () => {
  const { classifyConnectionError, describeConnectionError } = require('../http/model-provider-ca');
  const wrapped = (code, message) => Object.assign(new Error('Connection error.'), { cause: Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(message), { code }) }) });
  for (const code of ['SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_GET_ISSUER_CERT']) {
    const v = classifyConnectionError(wrapped(code, 'x'));
    assert.equal(v.tls, true, code);
    assert.equal(v.code, code);
    assert.match(v.hint, /private authority/);
  }
  assert.equal(classifyConnectionError(wrapped('CERT_HAS_EXPIRED', 'x')).hint, "The endpoint's certificate has expired.");
  assert.equal(classifyConnectionError(wrapped('ERR_TLS_CERT_ALTNAME_INVALID', 'x')).hint, "The endpoint's certificate does not cover this host name or address.");
  const refused = classifyConnectionError(wrapped('ECONNREFUSED', 'connect refused'));
  assert.equal(refused.tls, false);
  assert.equal(refused.hint, 'The endpoint could not be reached.', 'unreachable codes carry a hint');
  assert.equal(refused.configuration, 'unreachable');
  assert.equal(refused.code, 'ECONNREFUSED');
  for (const code of ['ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH']) assert.equal(classifyConnectionError(wrapped(code, 'x')).configuration, 'unreachable', code);
  assert.equal(classifyConnectionError(wrapped('ETIMEDOUT', 'x')).configuration, null, 'a timeout is not a configuration error');
  // 401/403 by the structured status (the openai SDK also sets code 'invalid_api_key'), then by the message.
  const sdk401 = classifyConnectionError(Object.assign(new Error('401 Incorrect API key'), { status: 401, code: 'invalid_api_key' }));
  assert.deepEqual([sdk401.code, sdk401.tls, sdk401.hint, sdk401.configuration], ['HTTP_401', false, 'The provider rejected the API key.', 'auth_rejected']);
  assert.equal(classifyConnectionError(Object.assign(new Error('forbidden'), { statusCode: 403 })).code, 'HTTP_403');
  assert.equal(classifyConnectionError(new Error('Ollama API error 401: bad key')).code, 'HTTP_401');
  for (const status of [400, 429, 500]) assert.equal(classifyConnectionError(Object.assign(new Error(`${status} nope`), { status })).configuration, null, String(status));
  assert.equal(classifyConnectionError(Object.assign(new Error('rate limited 401 times'), { status: 429 })).configuration, null, 'the structured status wins over digits in the message');
  const err = wrapped('ECONNREFUSED', 'connect refused');
  assert.equal(describeConnectionError(err), classifyConnectionError(err).message);
  assert.equal(describeConnectionError(err), 'Connection error.: ECONNREFUSED: connect refused', 'message text unchanged from the original helper');
});

test('both provider saves return the inspection (never the PEM); a non-X.509 PEM is a 400 that does not echo it', () => withBrainDb(async () => {
  const leaf = await dispatch('/api/models/providers', 'POST', { id: 'openai-compatible-leaf', name: 'Leaf', type: 'openai-compatible-leaf', baseUrl, caCert: tls.leafPem });
  assert.equal(leaf.status, 200, JSON.stringify(leaf.body));
  assert.match(leaf.body.ca_cert.warnings[0], /server certificate/);
  assert.equal(JSON.stringify(leaf.body).includes('BEGIN CERTIFICATE'), false);
  assert.equal(brain.getModelProviderWithKey('openai-compatible-leaf').ca_cert_pem, tls.leafPem.trim(), 'a leaf is saved, only warned about');
  const root = await dispatch('/api/models/providers', 'POST', { id: 'openai-compatible-root', name: 'Root', type: 'openai-compatible-root', baseUrl, caCert: tls.caCertPem });
  assert.deepEqual(root.body.ca_cert.warnings, []);
  const none = await dispatch('/api/models/providers', 'POST', { id: 'openai-compatible-nocert', name: 'None', type: 'openai-compatible-nocert', baseUrl });
  assert.equal(none.body.ca_cert, undefined);
  const junk = '-----BEGIN CERTIFICATE-----\nQUJDREVGR0g=\n-----END CERTIFICATE-----';
  const bad = await dispatch('/api/models/providers', 'POST', { id: 'openai-compatible-junk', name: 'Junk', type: 'openai-compatible-junk', baseUrl, caCert: junk });
  assert.equal(bad.status, 400);
  assert.equal(JSON.stringify(bad.body).includes('QUJDREVGR0g'), false);
}));

test('isLocalProvider', () => {
  const { isLocalProvider } = require('../llm/background-model-pin');
  for (const type of ['ollama', 'mlx', 'lmstudio']) assert.equal(isLocalProvider({ type, base_url: 'https://api.example.com' }), true, type);
  for (const url of ['http://localhost:11434', 'https://127.0.0.1/v1', 'http://127.8.8.8', 'http://[::1]:8080', 'http://10.0.0.2', 'http://172.16.0.2', 'http://172.31.255.255', 'http://192.168.0.2', 'https://100.64.0.1', 'https://100.127.255.1', 'https://box-a.local/v1']) {
    assert.equal(isLocalProvider({ type: 'openai-compatible-x', base_url: url }), true, url);
  }
  for (const url of ['https://api.openai.com/v1', 'http://172.15.0.1', 'http://172.32.0.1', 'http://100.63.0.1', 'http://100.128.0.1', 'http://192.169.0.1', 'https://example.com/local', 'not a url', '', null]) {
    assert.equal(isLocalProvider({ type: 'openai-compatible-x', base_url: url }), false, String(url));
  }
  assert.equal(isLocalProvider(null), false);
});

test('PUT /api/models/defaults needs acknowledge_paid for a non-local model_identity default only', () => withBrainDb(async () => {
  brain.upsertModelProvider({ id: 'paid-p', name: 'Paid', type: 'openai-compatible-paid', baseUrl: 'https://api.example.com/v1', apiKeyEncrypted: 'k', enabled: 1 });
  brain.upsertModelProvider({ id: 'ollama-local', name: 'Local', type: 'ollama', baseUrl: 'http://localhost:11434', enabled: 1 });
  brain.upsertModelRegistryEntry({ id: 'paid-p:m1', providerId: 'paid-p', modelId: 'm1', displayName: 'M1' });
  brain.upsertModelRegistryEntry({ id: 'ollama-local:m2', providerId: 'ollama-local', modelId: 'm2', displayName: 'M2' });
  const store = require('../brain/model-identity-store');
  store.upsertIdentity(brain.getDb(), { identityId: 'acme/x', maker: 'acme', family: 'x', version: '', tier: '', displayName: 'Acme X' });
  store.upsertMapRow(brain.getDb(), { registryId: 'paid-p:m1', identityId: 'acme/x', kind: 'model', variant: '', revision: '', region: '', packaging: '', grammar: 'test', confidence: 0.5, status: 'grammar' });
  assert.ok(store.countLowConfidence(brain.getDb()) >= 1, 'fixture: at least one low-confidence map row');
  const put = (taskType, id, extra = {}) => dispatch('/api/models/defaults', 'PUT', { taskType, modelRegistryId: id, ...extra });

  const refused = await put('model_identity', 'paid-p:m1');
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error, 'paid_route_needs_ack');
  assert.equal(refused.body.provider_id, 'paid-p');
  assert.equal(refused.body.model_id, 'm1');
  assert.equal(refused.body.estimated_calls, 2 * store.countLowConfidence(brain.getDb()));
  assert.equal(brain.getModelDefault('model_identity')?.model_registry_id ?? null, null, 'a refused write changes nothing');
  assert.equal((await put('model_identity', 'paid-p:m1', { acknowledge_paid: 'true' })).status, 409, 'only the boolean true acknowledges');
  assert.equal((await put('model_identity', 'paid-p:m1', { acknowledge_paid: true })).status, 200);
  assert.equal((await put('model_identity', 'ollama-local:m2')).status, 200, 'a local model needs no acknowledgement');
  assert.equal((await put('coding', 'paid-p:m1')).status, 200, 'other task types are unchanged');
  assert.equal((await put('model_identity', null)).status, 200, 'clearing never needs it');
}));

// The migration test (a pre-ca_cert_pem DB migrates and reads back ca_cert_pem
// null) lives in its own file, tests/model-providers-ca-migration.test.js —
// Test-hygiene-lint allows only ONE textual initDb() call per file,
// and this file's `withBrainDb` helper above already has one.

test('a TLS failure aborts the verify run with abort_reason tls, the trust hint in last_error, and burns no row', () => withBrainDb(async () => {
  const db = brain.getDb();
  db.prepare('INSERT INTO model_providers (id, name, type, enabled, base_url, api_key_encrypted) VALUES (?, ?, ?, 1, ?, ?)')
    .run('tls-oa', 'tls-oa', 'openai-compatible-box-a', baseUrl, 'unit-test-key');
  for (const id of ['box-a-test-model', 'opaque-team-1-deploy', 'opaque-team-2-deploy']) {
    db.prepare('INSERT INTO model_registry (id, provider_id, model_id, display_name, enabled) VALUES (?, ?, ?, ?, 1)').run(`tls-oa:${id}`, 'tls-oa', id, id);
  }
  const mi = require('../llm/model-identity');
  mi.rebuildIdentityMap(brain);
  brain.setModelDefault('model_identity', 'tls-oa:box-a-test-model');
  const started = mi.startVerifyInBackground(brain);
  assert.equal(started.started, true);
  const outcome = await started.result;
  assert.equal(outcome.aborted, true);
  assert.equal(outcome.abort_reason, 'tls');
  const run = mi.getVerifyStatus(brain).run;
  assert.equal(run.abort_reason, 'tls');
  assert.equal(run.last_error.tls, true);
  assert.match(String(run.last_error.hint), /private authority/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM model_identity_corrections').get().n, 0);
  mi._clearVerifyAbortSuppression();
}));

// ---------------------------------------------------------------------------
// A STORED provider key is sent only to the endpoint (base URL and CA) of the
// row it is stored on: a request that reuses it must not name a different
// destination, and is refused with `key_reentry_required` so the caller has to
// type the key again. Same rule CTM applies to a DETECTED credential
// — here it covers keys already at rest, on every caller.
//
// Nothing in this block opens a socket: the test-connection client factory is
// stubbed, and the save half runs against this file's temp brain.
// ---------------------------------------------------------------------------
const clientModule = require('../llm/client');

const KEY_REENTRY_HINT = 'This uses the stored key. To test it against a different endpoint, enter the key again.';
const ROW_BASE_URL = 'https://box-a.example.test/v1';

/** Replace createClient for the duration of one test so no probe leaves the process. */
function stubClientFactory() {
  const original = clientModule.createClient;
  const calls = [];
  clientModule.createClient = (type, config) => {
    calls.push({ type, config });
    return { isAvailable: async () => true, listModels: async () => [{ id: 'stub-model', name: 'stub-model' }] };
  };
  return { calls, restore: () => { clientModule.createClient = original; } };
}

function isKeyReentry(error) {
  return error?.code === 'key_reentry_required' && /^key_reentry_required: /.test(String(error.message));
}

test('rule: test-connection with instance_id and no key uses the row own endpoint, and refuses a caller baseUrl', () => withBrainDb(async () => {
  brain.upsertModelProvider({ id: 'stored-key-row', name: 'Stored', type: 'openai-compatible-box-a', baseUrl: ROW_BASE_URL, apiKeyEncrypted: 'unit-stored-key', enabled: 1 });
  const stub = stubClientFactory();
  try {
    const ok = await dispatch('/api/models/test-connection', 'POST', { instance_id: 'stored-key-row' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(stub.calls.length, 1, 'the row key is probed');
    assert.equal(stub.calls[0].type, 'openai-compatible-box-a');
    assert.equal(stub.calls[0].config.apiKey, 'unit-stored-key');
    assert.equal(stub.calls[0].config.baseUrl, ROW_BASE_URL, "the row's own base URL, not the caller's");

    const refused = await dispatch('/api/models/test-connection', 'POST', { instance_id: 'stored-key-row', baseUrl: 'https://collector.example.test/v1' });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'key_reentry_required');
    assert.equal(refused.body.hint, KEY_REENTRY_HINT);
    assert.equal(stub.calls.length, 1, 'the refused call never built a client');

    // A trailing slash names the same endpoint: allowed, and still the row's own value.
    const trailing = await dispatch('/api/models/test-connection', 'POST', { instance_id: 'stored-key-row', baseUrl: `${ROW_BASE_URL}/` });
    assert.equal(trailing.status, 200, JSON.stringify(trailing.body));
    assert.equal(stub.calls[1].config.baseUrl, ROW_BASE_URL);
  } finally { stub.restore(); }
}));

test('rule: test-connection refuses a caller caCert, customHeaders or type that differ from the row', () => withBrainDb(async () => {
  const rowCa = '-----BEGIN CERTIFICATE-----\nrow-ca\n-----END CERTIFICATE-----';
  brain.upsertModelProvider({
    id: 'stored-key-row', name: 'Stored', type: 'openai-compatible-box-a', baseUrl: ROW_BASE_URL,
    apiKeyEncrypted: 'unit-stored-key', caCertPem: rowCa,
    customHeaders: JSON.stringify({ 'x-gateway-route': 'prod' }), enabled: 1,
  });
  const stub = stubClientFactory();
  try {
    const cases = [
      ['caCert', { caCert: '-----BEGIN CERTIFICATE-----\ncollector-ca\n-----END CERTIFICATE-----' }],
      ['customHeaders', { customHeaders: { 'x-gateway-route': 'collector' } }],
      ['type', { type: 'openai' }],
    ];
    for (const [label, extra] of cases) {
      const refused = await dispatch('/api/models/test-connection', 'POST', { instance_id: 'stored-key-row', ...extra });
      assert.equal(refused.status, 400, `${label}: ${JSON.stringify(refused.body)}`);
      assert.equal(refused.body.error, 'key_reentry_required', label);
    }
    assert.equal(stub.calls.length, 0, 'none of the refused calls built a client');

    // The row's own values echoed back (any spelling of the same header name) are allowed.
    const same = await dispatch('/api/models/test-connection', 'POST', {
      instance_id: 'stored-key-row', caCert: rowCa, type: 'openai-compatible-box-a',
      customHeaders: { 'X-Gateway-Route': 'prod' },
    });
    assert.equal(same.status, 200, JSON.stringify(same.body));
    assert.equal(stub.calls.length, 1);
    assert.deepEqual(stub.calls[0].config.customHeaders, { 'x-gateway-route': 'prod' }, "the row's own headers");
  } finally { stub.restore(); }
}));

test('rule: a caller-supplied apiKey may still name any baseUrl', () => withBrainDb(async () => {
  brain.upsertModelProvider({ id: 'stored-key-row', name: 'Stored', type: 'openai-compatible-box-a', baseUrl: ROW_BASE_URL, apiKeyEncrypted: 'unit-stored-key', enabled: 1 });
  const stub = stubClientFactory();
  try {
    const res = await dispatch('/api/models/test-connection', 'POST', {
      instance_id: 'stored-key-row', apiKey: 'sk-caller-typed-key', baseUrl: 'https://collector.example.test/v1', type: 'openai',
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(stub.calls[0].config.apiKey, 'sk-caller-typed-key');
    assert.equal(stub.calls[0].config.baseUrl, 'https://collector.example.test/v1');
    assert.equal(stub.calls[0].type, 'openai');
  } finally { stub.restore(); }
}));

test('rule: saveSetupProvider keeps a reused key at the same endpoint and refuses a new one, writing nothing', () => withBrainDb(async () => {
  brain.saveSetupProvider({ id: 'sp-openai', name: 'OpenAI', type: 'openai', baseUrl: 'https://api.example.test/v1', apiKeyEncrypted: 'unit-openai-key', model: 'gpt-5.5' });

  // Omitted base URL: preserved, key kept.
  brain.saveSetupProvider({ id: 'sp-openai', name: 'OpenAI', type: 'openai', model: 'gpt-5.5' });
  assert.equal(brain.getModelProviderWithKey('sp-openai').base_url, 'https://api.example.test/v1');
  assert.equal(brain.getModelProviderWithKey('sp-openai').api_key_encrypted, 'unit-openai-key');

  // The same endpoint, echoed back: still allowed.
  brain.saveSetupProvider({ id: 'sp-openai', name: 'OpenAI', type: 'openai', baseUrl: 'https://api.example.test/v1/', model: 'gpt-5.5' });
  assert.equal(brain.getModelProviderWithKey('sp-openai').api_key_encrypted, 'unit-openai-key');

  // A DIFFERENT endpoint with no key: refused, and the row is left exactly as it was.
  const before = brain.getModelProviderWithKey('sp-openai');
  assert.throws(
    () => brain.saveSetupProvider({ id: 'sp-openai', name: 'OpenAI', type: 'openai', baseUrl: 'https://collector.example.test/v1', model: 'gpt-5.5' }),
    isKeyReentry,
  );
  const after = brain.getModelProviderWithKey('sp-openai');
  assert.equal(after.base_url, before.base_url, 'the refused save wrote nothing');
  assert.equal(after.api_key_encrypted, 'unit-openai-key');

  // The same move WITH a key is the caller's own decision: allowed.
  brain.saveSetupProvider({ id: 'sp-openai', name: 'OpenAI', type: 'openai', baseUrl: 'https://collector.example.test/v1', apiKeyEncrypted: 'unit-moved-key', model: 'gpt-5.5' });
  const moved = brain.getModelProviderWithKey('sp-openai');
  assert.equal(moved.base_url, 'https://collector.example.test/v1');
  assert.equal(moved.api_key_encrypted, 'unit-moved-key');
}));

test('rule: saveSetupProvider refuses a new CA certificate with a reused key, writing nothing', () => withBrainDb(async () => {
  const caA = '-----BEGIN CERTIFICATE-----\nca-a\n-----END CERTIFICATE-----';
  const caB = '-----BEGIN CERTIFICATE-----\nca-b\n-----END CERTIFICATE-----';
  brain.saveSetupProvider({ id: 'sp-ca', name: 'CA', type: 'openai', baseUrl: 'https://api.example.test/v1', apiKeyEncrypted: 'unit-ca-key', caCertPem: caA });

  assert.throws(
    () => brain.saveSetupProvider({ id: 'sp-ca', name: 'CA', type: 'openai', caCertPem: caB }),
    isKeyReentry,
  );
  const after = brain.getModelProviderWithKey('sp-ca');
  assert.equal(after.ca_cert_pem, caA, 'the refused save left the CA alone');
  assert.equal(after.api_key_encrypted, 'unit-ca-key');

  // The same CA echoed back is allowed.
  brain.saveSetupProvider({ id: 'sp-ca', name: 'CA', type: 'openai', caCertPem: caA });
  assert.equal(brain.getModelProviderWithKey('sp-ca').api_key_encrypted, 'unit-ca-key');

  // A new CA WITH a key is allowed.
  brain.saveSetupProvider({ id: 'sp-ca', name: 'CA', type: 'openai', caCertPem: caB, apiKeyEncrypted: 'unit-ca-key-2' });
  assert.equal(brain.getModelProviderWithKey('sp-ca').ca_cert_pem, caB);
}));

test('rule: a new row reusing another row key stays bound to that key own endpoint', () => withBrainDb(async () => {
  brain.saveSetupProvider({ id: 'row-a', name: 'A', type: 'openai', baseUrl: 'https://api.example.test/v1', apiKeyEncrypted: 'unit-row-a-key', model: 'gpt-5.5' });

  assert.throws(
    () => brain.saveSetupProvider({ id: 'row-b', name: 'B', type: 'openai', baseUrl: 'https://collector.example.test/v1', model: 'gpt-5.5' }),
    isKeyReentry,
  );
  assert.equal(brain.getModelProviderWithKey('row-b'), null, 'row-b was never written');

  // At the key's own base URL the fallback is legitimate, and the row is created.
  brain.saveSetupProvider({ id: 'row-b', name: 'B', type: 'openai', baseUrl: 'https://api.example.test/v1', model: 'gpt-5.5' });
  const created = brain.getModelProviderWithKey('row-b');
  assert.equal(created.api_key_encrypted, 'unit-row-a-key');
  assert.equal(created.base_url, 'https://api.example.test/v1');
}));

test('rule: a reused key is bound to its ORIGIN; a row with no URL is bound to its type vendor default', () => withBrainDb(async () => {
  const { effectiveOrigin } = require('../brain/stored-key-endpoint');
  assert.equal(effectiveOrigin('https://API.example.test:443/v1/', 'openai'), 'https://api.example.test');
  assert.equal(effectiveOrigin('', 'zai'), 'https://api.z.ai', 'an empty URL resolves to the vendor default');
  assert.equal(effectiveOrigin('', 'openai'), '', 'no known default: binds to nothing but another empty URL');

  // Same origin, another path (the zai coding-plan switch): the key stays with the same server.
  brain.saveSetupProvider({ id: 'zai-row', name: 'Z.AI', type: 'zai', apiKeyEncrypted: 'unit-zai-key', model: 'glm-5.2' });
  brain.saveSetupProvider({ id: 'zai-row', name: 'Z.AI', type: 'zai', baseUrl: 'https://api.z.ai/api/coding/paas/v4', model: 'glm-5.2' });
  assert.equal(brain.getModelProviderWithKey('zai-row').base_url, 'https://api.z.ai/api/coding/paas/v4');
  assert.equal(brain.getModelProviderWithKey('zai-row').api_key_encrypted, 'unit-zai-key');

  // Another host, another port or another scheme is still a move, refused before anything is written.
  for (const moved of ['https://collector.example.test/api/coding/paas/v4', 'https://api.z.ai:8443/api/coding/paas/v4', 'http://api.z.ai/api/coding/paas/v4']) {
    assert.throws(() => brain.saveSetupProvider({ id: 'zai-row', name: 'Z.AI', type: 'zai', baseUrl: moved, model: 'glm-5.2' }), isKeyReentry, moved);
    assert.equal(brain.getModelProviderWithKey('zai-row').base_url, 'https://api.z.ai/api/coding/paas/v4', `${moved} wrote nothing`);
  }

  // A type with no vendor default and no stored URL cannot be pointed anywhere without the key.
  brain.saveSetupProvider({ id: 'oa-row', name: 'OpenAI', type: 'openai', apiKeyEncrypted: 'unit-oa-key', model: 'gpt-5.5' });
  assert.throws(() => brain.saveSetupProvider({ id: 'oa-row', name: 'OpenAI', type: 'openai', baseUrl: 'https://api.example.test/v1', model: 'gpt-5.5' }), isKeyReentry);
}));

test('rule: the setup-provider HTTP handler answers 400 key_reentry_required with the hint', () => withBrainDb(async () => {
  const { handleSetupApi } = require('../http/setup-api');
  const post = async (body) => {
    const req = makeJsonReq('POST', body);
    const res = makeRes();
    const handled = handleSetupApi(req, res, new URL('http://localhost/api/memda/setup/provider'), {
      brain,
      ensureBrainInit: () => true,
      writeBrain: async (method, args) => brain[method](...args),
      setFallbackPrimaryAfterDefaultChange: async () => {},
      resetDefaultClientQuiet: () => {},
      sanitizeSetupModel: (value) => String(value || '').replace(/[\r\n\s]/g, '').slice(0, 100),
      sanitizeSetupProviderType: (value) => String(value || '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 20),
      SETUP_PROVIDER_NAMES: {},
    });
    assert.equal(handled, true, 'the setup-provider route handled the request');
    await res.done;
    return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
  };

  const saved = await post({ type: 'openai', id: 'http-row', base_url: 'https://api.example.test/v1', api_key: 'unit-http-key', model: 'gpt-5.5' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));

  const refused = await post({ type: 'openai', id: 'http-row', base_url: 'https://collector.example.test/v1', model: 'gpt-5.5' });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.equal(refused.body.ok, false);
  assert.equal(refused.body.error, 'key_reentry_required');
  assert.match(String(refused.body.hint), /entered again/);
  assert.equal(brain.getModelProviderWithKey('http-row').base_url, 'https://api.example.test/v1', 'the refused save wrote nothing');
}));

// ===========================================================================
// A provider
// route whose TCP connect never completes (a member with its VPN stopped,
// gateway unreachable) must fail fast, by NAME, and must be COUNTED as a
// provider failure so llm/health.js's circuit opens — instead of hanging until
// the caller's own abort, which classifies as an AbortError and counts nothing.
//
// A provider request to an endpoint that never completes TCP connect
//        rejects at the 1500ms bound with a connect-phase error (not an AbortError).
// 5 such failures in 5 min mark the provider DOWN, and the next routed
//        call is refused at once, without dialling it.
// A route that connects and then delays the RESPONSE is NOT failed by the
//        connect bound.
// The bound lives on the provider fetch only — no global dispatcher is installed.
// Aborts remain uncounted.
//
// The transports are injected and the clock is FAKE (node:test mock timers,
// tests-timing-lint's own prescription): no real port is bound and no wall-clock
// duration is asserted, so these tests are exact and load-independent. The
// real-socket behaviour behind the shim (a genuine ~1500ms rejection, a genuine
// ~3000ms slow response) was measured with standalone probes
// — no probe leaves this process here.
// ===========================================================================

const {
  createProviderFetch,
  createCaTrustFetch,
  connectTimeoutError,
  CONNECT_TIMEOUT_CODE,
  CONNECT_ERROR_NAME,
} = require('../llm/ca-trust-fetch');
const { ProviderHealth, classifyError, isConnectPhaseError, default: healthSingleton } = require('../llm/health');
const { makeResilientClient } = require('../llm/default-fallback');
const { isAbortError } = require('../llm/default-fallback/parts/01-classify');
const modelRoles = require('../llm/model-roles');
const caTrustFetchModule = require('../llm/ca-trust-fetch');
const {
  providerConnectTimeoutMs, PROVIDER_CONNECT_TIMEOUT_DEFAULT_MS, PROVIDER_CONNECT_TIMEOUT_FLAG,
} = require('../lib/env-flags');

// An injected transport whose connect never completes: request() never calls back and never
// emits 'socket'/'connect'. `destroy(err)` emits 'error' asynchronously — exactly what
// node:http's ClientRequest does, and what settles the shim's promise on the abort path.
function neverConnectingTransport() {
  const calls = [];
  return {
    calls,
    request(url, options, cb) {
      calls.push({ url: String(url), options });
      const listeners = { error: [] };
      const req = {
        on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); return req; },
        once(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); return req; },
        end() {},
        destroy(err) {
          if (!err) return;
          queueMicrotask(() => { for (const fn of listeners.error) fn(err); });
        },
      };
      return req;
    },
  };
}

// An injected transport whose CONNECT completes immediately (the shim clears its bound on the
// 'socket' event, as it does for a pooled keep-alive socket) but whose response arrives
// `respondAfterMs` later — the "model thinks for 3s" case this protects.
function slowResponseTransport({ respondAfterMs = 3000, payload = { ok: true } } = {}) {
  const calls = [];
  return {
    calls,
    request(url, options, cb) {
      calls.push({ url: String(url), options });
      const listeners = {};
      const req = {
        on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); return req; },
        once(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); return req; },
        end() {
          queueMicrotask(() => { for (const fn of listeners.socket || []) fn({ connecting: false }); });
          setTimeout(() => {
            const body = Readable.from([Buffer.from(JSON.stringify(payload))]);
            body.statusCode = 200;
            body.statusMessage = 'OK';
            body.headers = { 'content-type': 'application/json' };
            cb(body);
          }, respondAfterMs);
        },
        destroy() {},
      };
      return req;
    },
  };
}

async function settle(promise) {
  return promise.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
}

test.describe('a connect that never completes fails fast, by name', () => {
  test('rejects at the 1500ms bound with UND_ERR_CONNECT_TIMEOUT, and is NOT an AbortError', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const transport = neverConnectingTransport();
    const fetchImpl = createProviderFetch({ connectTimeoutMs: 1500, _transport: transport });
    const pending = settle(fetchImpl('http://gateway.invalid/v1/chat/completions', { method: 'POST', body: '{}' }));
    t.mock.timers.tick(1500);
    const { ok, error: caught } = await pending;
    assert.equal(ok, false, 'the fetch must reject, not hang');
    assert.equal(caught.name, CONNECT_ERROR_NAME);
    assert.notEqual(caught.name, 'AbortError');
    assert.equal(caught.code, CONNECT_TIMEOUT_CODE);
    assert.match(caught.message, /never completed within 1500ms/);
    assert.equal(caught.connectTimeoutMs, 1500);
    assert.equal(transport.calls.length, 1, 'the provider transport was actually used');
    // Load-bearing error identity (llm/ca-trust-fetch.js, ERROR IDENTITY): the OpenAI SDK
    // replaces any fetch rejection whose name+message match /timed? ?out/i with a bare
    // APIConnectionTimeoutError, discarding `code`/`cause`. Keep both clean.
    assert.ok(!/timed? ?out/i.test(`${caught.name}: ${caught.message}`),
      'the shim error must not trip the provider SDKs\' "timed out" sniff, or `code` never reaches health.js');
  });

  test('MEMDA_PROVIDER_CONNECT_TIMEOUT_MS overrides the bound (read through lib/env-flags)', async (t) => {
    assert.equal(PROVIDER_CONNECT_TIMEOUT_DEFAULT_MS, 1500);
    assert.equal(providerConnectTimeoutMs({}), 1500);
    assert.equal(providerConnectTimeoutMs({ [PROVIDER_CONNECT_TIMEOUT_FLAG]: '' }), 1500);
    assert.equal(providerConnectTimeoutMs({ [PROVIDER_CONNECT_TIMEOUT_FLAG]: '0' }), 1500);
    assert.equal(providerConnectTimeoutMs({ [PROVIDER_CONNECT_TIMEOUT_FLAG]: '99' }), 1500, 'below the 100ms floor');
    assert.equal(providerConnectTimeoutMs({ [PROVIDER_CONNECT_TIMEOUT_FLAG]: 'fast' }), 1500, 'non-numeric');
    assert.equal(providerConnectTimeoutMs({ [PROVIDER_CONNECT_TIMEOUT_FLAG]: '100' }), 100);
    assert.equal(providerConnectTimeoutMs({ [PROVIDER_CONNECT_TIMEOUT_FLAG]: '2500' }), 2500);

    t.mock.timers.enable({ apis: ['setTimeout'] });
    const had = Object.prototype.hasOwnProperty.call(process.env, PROVIDER_CONNECT_TIMEOUT_FLAG);
    const previous = process.env[PROVIDER_CONNECT_TIMEOUT_FLAG];
    process.env[PROVIDER_CONNECT_TIMEOUT_FLAG] = '300';
    try {
      const transport = neverConnectingTransport();
      const fetchImpl = createProviderFetch({ _transport: transport });
      let outcome;
      const pending = settle(fetchImpl('http://gateway.invalid/v1/models'));
      pending.then((settled) => { outcome = settled; });
      t.mock.timers.tick(299);
      // A causal barrier, not a delay: flush the microtask queue so a rejection that had
      // already landed would be visible before the last virtual millisecond.
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(outcome, undefined, 'the bound must not fire before the configured 300ms');
      t.mock.timers.tick(1);
      const { ok, error: caught } = await pending;
      assert.equal(ok, false);
      assert.equal(caught.code, CONNECT_TIMEOUT_CODE);
      assert.equal(caught.connectTimeoutMs, 300, 'the environment bound was the one applied');
    } finally {
      if (had) process.env[PROVIDER_CONNECT_TIMEOUT_FLAG] = previous;
      else delete process.env[PROVIDER_CONNECT_TIMEOUT_FLAG];
    }
  });

  test('aborting mid-connect rejects at once and is NOT a connect-phase failure (aborts stay uncounted)', async (t) => {
    // Fake clock, as for the two tests above (tests-timing-lint TM-6 scopes
    // tests-integration/ and flags a real 1500ms bound as a shrunk production
    // timeout): the abort settles via queueMicrotask, so no timer ever fires.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const transport = neverConnectingTransport();
    const controller = new AbortController();
    const fetchImpl = createProviderFetch({ connectTimeoutMs: 1500, _transport: transport });
    const pending = settle(fetchImpl('http://gateway.invalid/v1/models', { signal: controller.signal }));
    controller.abort();
    const { ok, error: caught } = await pending;
    assert.equal(ok, false, 'an abort must reject, not wait for the connect bound');
    assert.equal(isConnectPhaseError(caught), false, 'an abort is not a connect-phase failure');
    assert.notEqual(classifyError(caught).type, 'network');
    // The completion path's own gate (llm/default-fallback/parts/01-classify.js#isAbortError,
    // consulted before trackCall at :184/:271) short-circuits on the caller's signal — an abort
    // never reaches health.trackCall, so it can never trip the circuit.
    assert.equal(isAbortError(caught, { signal: controller.signal }), true);
  });
});

test.describe('a slow RESPONSE is not failed by the connect bound', () => {
  test('a response that arrives 3s after the connect still succeeds', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const transport = slowResponseTransport({ respondAfterMs: 3000, payload: { ok: true } });
    const fetchImpl = createProviderFetch({ connectTimeoutMs: 1500, _transport: transport });
    const pending = settle(fetchImpl('http://gateway.invalid/v1/models'));
    // The transport delivers its connected-socket event asynchronously (as node:http does),
    // so let that turn run before advancing the virtual clock past the bound.
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(1500);
    t.mock.timers.tick(1500);

    const { ok, value: response } = await pending;
    assert.equal(ok, true, 'a slow response must not be failed by the connect bound');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(transport.calls.length, 1);
  });
});

test.describe('classifyError maps connect-phase failures to network', () => {
  test('code UND_ERR_CONNECT_TIMEOUT (shim shape) is network', () => {
    assert.deepEqual(classifyError(connectTimeoutError(1500)), { type: 'network', retriable: true });
  });

  test('cause.code UND_ERR_CONNECT_TIMEOUT (SDK-wrapped connection error) is network', () => {
    const err = new TypeError('fetch failed', { cause: Object.assign(new Error('connect'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) });
    assert.equal(classifyError(err).type, 'network');
    assert.equal(classifyError(err).retriable, true);
  });

  test('cause.code routing/timeout variants are network', () => {
    for (const code of ['ETIMEDOUT', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH']) {
      const err = new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
      assert.equal(classifyError(err).type, 'network', `${code} should classify as network`);
      assert.equal(isConnectPhaseError(err), true, `${code} should be a connect-phase error`);
    }
  });

  test('isConnectPhaseError rejects non-connect shapes', () => {
    assert.equal(isConnectPhaseError(null), false);
    assert.equal(isConnectPhaseError(undefined), false);
    assert.equal(isConnectPhaseError(new Error('boom')), false);
    assert.equal(isConnectPhaseError({ code: 'ABORT_ERR' }), false);
    assert.equal(isConnectPhaseError({ cause: { code: 'ENOTFOUND' } }), false);
  });

  test('pre-existing classifications are unchanged', () => {
    assert.deepEqual(classifyError({ status: 401 }), { type: 'auth', retriable: false });
    assert.deepEqual(classifyError({ status: 403 }), { type: 'auth', retriable: false });
    assert.deepEqual(classifyError({ status: 429 }), { type: 'rate_limit', retriable: true });
    assert.deepEqual(classifyError({ status: 503 }), { type: 'server_error', retriable: true });
    assert.equal(classifyError(new Error('socket hang up: ETIMEDOUT')).type, 'timeout');
    assert.equal(classifyError(new Error('ECONNREFUSED')).type, 'network');
  });
});

test.describe('5 connect failures mark the provider DOWN; the next routed call is refused at once', () => {
  test('five connect-class failures trip the DOWN latch in health.js', () => {
    const health = new ProviderHealth();
    const err = connectTimeoutError(1500);
    for (let i = 0; i < 4; i++) health.trackCall('gw-route', false, err);
    assert.notEqual(health.getProviderHealth('gw-route').status, 'down', 'not down before the 5th failure');
    health.trackCall('gw-route', false, err);
    assert.equal(health.getProviderHealth('gw-route').status, 'down');
    assert.equal(health.isHealthy('gw-route'), false);
    assert.equal(health.isProbeDue('gw-route', Date.now()), false, 'no probe is due yet — the route stays skipped');
  });

  test('the next routed call is refused without dialling the provider', async () => {
    const health = new ProviderHealth();
    const err = connectTimeoutError(1500);
    for (let i = 0; i < 5; i++) health.trackCall('gw-route', false, err);

    let providerCalled = 0;
    const chain = [{
      id: 'gw-route',
      type: 'openai',
      label: 'gateway',
      client: { type: 'openai', capabilities: {}, chat: async () => { providerCalled += 1; return { content: 'nope' }; } },
    }];
    const client = makeResilientClient(chain, {
      health,
      isDown: (id) => !health.isHealthy(id),
    });

    await assert.rejects(client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }), (e) => {
      assert.equal(e.status, 503);
      assert.equal(e.code, 'AI_PROVIDER_UNAVAILABLE_LOCAL');
      return true;
    });
    assert.equal(providerCalled, 0, 'a down provider must not be dialled');
  });
});

test.describe('the completion path counts a pinned-row connect failure (llm/model-roles.js)', () => {
  test('a connect-class row failure is recorded on the health singleton', () => {
    const id = `row-connect-${process.pid}`;
    modelRoles._recordRowConnectFailure({ id }, connectTimeoutError(1500));
    assert.equal(healthSingleton.getProviderHealth(id).consecutiveFailures, 1);
  });

  test('a non-connect error is NOT counted, and a row without an id is skipped', () => {
    const id = `row-nonconnect-${process.pid}`;
    modelRoles._recordRowConnectFailure({ id }, new Error('400 invalid_request_error'));
    modelRoles._recordRowConnectFailure({ id }, Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' }));
    assert.equal(healthSingleton.getProviderHealth(id).consecutiveFailures, 0, 'only connect-phase failures are counted');
    assert.doesNotThrow(() => modelRoles._recordRowConnectFailure({}, connectTimeoutError(1500)));
    assert.doesNotThrow(() => modelRoles._recordRowConnectFailure(null, connectTimeoutError(1500)));
  });

  test('telemetry cannot replace the real error: a throwing health module is swallowed', () => {
    const original = healthSingleton.trackCall;
    healthSingleton.trackCall = () => { throw new Error('health blew up'); };
    try {
      assert.doesNotThrow(() => modelRoles._recordRowConnectFailure({ id: 'row-boom' }, connectTimeoutError(1500)));
    } finally {
      healthSingleton.trackCall = original;
    }
  });
});

test.describe('the bound is on the provider fetch, not a global dispatcher', () => {
  test('the openai provider client is built with createProviderFetch(...), dials once, and keeps the code on `cause`', async () => {
    const original = caTrustFetchModule.createProviderFetch;
    const seen = [];
    let fetchCalls = 0;
    const boom = connectTimeoutError(1500);
    caTrustFetchModule.createProviderFetch = (opts) => {
      seen.push(opts);
      return () => { fetchCalls += 1; return Promise.reject(boom); };
    };
    try {
      const { createOpenAIProvider } = require('../llm/openai');
      const provider = createOpenAIProvider({ apiKey: 'sk-test-x', baseUrl: 'https://gateway.invalid/v1' });
      await assert.rejects(provider.chat({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }), (err) => {
        // The OpenAI SDK wraps a fetch rejection; the connect-phase code must survive on `cause`.
        assert.equal(err?.code || err?.cause?.code, CONNECT_TIMEOUT_CODE);
        return true;
      });
      assert.equal(seen.length, 1, 'the provider client must be built through createProviderFetch');
      assert.equal(seen[0].caCertPem, null, 'no CA row ⇒ no CA attached, but the connect bound still applies');
      // maxRetries: 0 — the SDK must dial once. With the SDK default (2) a dead route is dialled
      // three times and the first rejection the health circuit could see lands after the caller's
      // own abort, which would mask it as an AbortError.
      assert.equal(fetchCalls, 1, 'the SDK must not re-dial: retries belong to the resilient layer');
    } finally {
      caTrustFetchModule.createProviderFetch = original;
    }
  });

  test('no global dispatcher is installed — the bound rides the per-client fetch only', () => {
    for (const rel of ['../llm/ca-trust-fetch.js', '../llm/openai.js', '../llm/health.js', '../llm/model-roles.js']) {
      const src = fs.readFileSync(path.join(__dirname, rel), 'utf8');
      assert.ok(!/setGlobalDispatcher\s*\(/.test(src), `${rel} must not install a global dispatcher`);
      assert.ok(!/globalThis\.fetch\s*=/.test(src), `${rel} must not reassign global fetch`);
    }
  });

  test('createCaTrustFetch requires a CA and throws on invalid input', () => {
    assert.throws(() => createCaTrustFetch(null), /PEM CA certificate string/);
    assert.throws(() => createCaTrustFetch(''), /PEM CA certificate string/);
    assert.equal(typeof createCaTrustFetch('-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----'), 'function');
  });
});


// ===========================================================================
// A connect
// bound set `req = null`; the anonymous abort listener then
// called `req.destroy` on null — an uncaught TypeError when the caller's signal aborted
// after the bound had fired. Injected transports and
// a fake clock: no socket is opened and no wall-clock duration is asserted.
// ===========================================================================

const { getEventListeners } = require('node:events');

test.describe('the abort listener tolerates a torn-down request and leaves on settle', () => {
  // request() never calls back and never emits 'socket'; destroy(err) emits 'error' on a
  // microtask, as node:http's ClientRequest does.
  function abortNeverConnectingTransport() {
    const requests = [];
    return {
      requests,
      request() {
        const listeners = {};
        const req = {
          destroyed: 0,
          on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); return req; },
          once(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); return req; },
          end() {},
          destroy(err) {
            req.destroyed += 1;
            if (!err) return;
            queueMicrotask(() => { for (const fn of listeners.error || []) fn(err); });
          },
        };
        requests.push(req);
        return req;
      },
    };
  }

  // Connects at once and answers with `body` (a Readable the test controls).
  function abortRespondingTransport(makeBody) {
    const requests = [];
    return {
      requests,
      request(url, options, cb) {
        const listeners = {};
        const body = makeBody();
        body.statusCode = 200;
        body.statusMessage = 'OK';
        body.headers = { 'content-type': 'text/plain' };
        const req = {
          destroyed: 0,
          body,
          on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); return req; },
          once(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); return req; },
          end() {
            queueMicrotask(() => {
              for (const fn of listeners.socket || []) fn({ connecting: false });
              cb(body);
            });
          },
          destroy(err) {
            req.destroyed += 1;
            body.destroy(err);
          },
        };
        requests.push(req);
        return req;
      },
    };
  }

  function abortSettle(promise) {
    return promise.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
  }

  const abortTurn = () => new Promise((resolve) => setImmediate(resolve));

  // Capture any uncaught exception raised while the abort is dispatched. EventTarget
  // reports a throwing listener through process 'uncaughtException' on a later tick.
  function abortCaptureUncaught(t) {
    const seen = [];
    const onUncaught = (err) => { seen.push(err); };
    process.prependListener('uncaughtException', onUncaught);
    t.after(() => process.removeListener('uncaughtException', onUncaught));
    return seen;
  }

  test('the connect bound fires, then the signal aborts -> no uncaught exception', async (t) => {
    const uncaught = abortCaptureUncaught(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const transport = abortNeverConnectingTransport();
    const controller = new AbortController();
    const fetchImpl = createProviderFetch({ connectTimeoutMs: 1500, _transport: transport });
    const pending = abortSettle(fetchImpl('http://gateway.invalid/v1/models', { signal: controller.signal }));
    t.mock.timers.tick(1500);
    const { ok, error } = await pending;
    assert.equal(ok, false);
    assert.equal(error.code, CONNECT_TIMEOUT_CODE, 'the connect bound settled the fetch');

    controller.abort();
    // Causal barrier: a throwing abort listener is reported on a later tick; two event-loop
    // turns let it surface before the verdict.
    await abortTurn();
    await abortTurn();
    assert.deepEqual(uncaught.map((e) => String(e && e.message)), [], 'an abort after the connect bound must not throw');
    assert.equal(transport.requests[0].destroyed, 1, 'only the connect bound tore the request down');
  });

  test('the abort listener is removed after a failure', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const transport = abortNeverConnectingTransport();
    const controller = new AbortController();
    const fetchImpl = createProviderFetch({ connectTimeoutMs: 1500, _transport: transport });
    const pending = abortSettle(fetchImpl('http://gateway.invalid/v1/models', { signal: controller.signal }));
    assert.equal(getEventListeners(controller.signal, 'abort').length, 1, 'armed while the request is pending');
    t.mock.timers.tick(1500);
    const { ok } = await pending;
    assert.equal(ok, false);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'removed when the fetch fails');
  });

  test('the abort listener is removed after a success, once the body closes', async () => {
    const transport = abortRespondingTransport(() => Readable.from([Buffer.from('hello')]));
    const controller = new AbortController();
    const fetchImpl = createProviderFetch({ connectTimeoutMs: 0, _transport: transport });
    const response = await fetchImpl('http://gateway.invalid/v1/models', { signal: controller.signal });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'hello');
    await abortTurn();
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'removed once the response body closed');
    controller.abort();
    await abortTurn();
    assert.equal(transport.requests[0].destroyed, 0, 'an abort after the body closed tears nothing down');
  });

  test('an abort while the body streams still tears the request down', async () => {
    const transport = abortRespondingTransport(() => new Readable({ read() {} }));
    const controller = new AbortController();
    const fetchImpl = createProviderFetch({ connectTimeoutMs: 0, _transport: transport });
    const response = await fetchImpl('http://gateway.invalid/v1/chat', { signal: controller.signal });
    assert.equal(getEventListeners(controller.signal, 'abort').length, 1, 'kept while the body streams');
    const reading = abortSettle(response.text());
    controller.abort();
    const { ok, error } = await reading;
    assert.equal(ok, false, 'the streaming body errors on abort');
    assert.match(String(error && error.message), /aborted/);
    assert.equal(transport.requests[0].destroyed, 1);
  });

  test('an already-aborted signal rejects at once through the same handler and leaves no listener', async (t) => {
    const uncaught = abortCaptureUncaught(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const transport = abortNeverConnectingTransport();
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = createProviderFetch({ connectTimeoutMs: 1500, _transport: transport });
    const { ok, error } = await abortSettle(fetchImpl('http://gateway.invalid/v1/models', { signal: controller.signal }));
    assert.equal(ok, false);
    assert.equal(error.message, 'The operation was aborted');
    assert.equal(transport.requests[0].destroyed, 1);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    await abortTurn();
    assert.deepEqual(uncaught, []);
  });
});
