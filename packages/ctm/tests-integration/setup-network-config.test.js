'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const acorn = require('acorn');

const { extractFunctionSource } = require('../tests/helpers/source-slice');
const setupApi = require('../lib/api/setup');
const apiRouter = require('../lib/api-router');
const { testFetch } = require('../../../tools/test-http');
const { projectDirs } = require('../../../tools/lib-repo-layout');

// The CTM package directory as this tree spells it (the tools checkout's spelling there,
// 'packages/ctm' in the OSS export), read from the layout table rather than a spelled segment.
// The vm require stubs below answer the ids that
// the entry script itself writes -- relative to the entry-script directory -- so they are built
// from the layout table instead of naming one tree's directory.
const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const CTM_DIR = projectDirs(REPO_ROOT).ctm;

const {
  TRANSPORT_ENV_KEYS,
  mergeAllowedOriginTransportEnv,
  mergeCloudflareTransportEnv,
  transportEnvValuesFromInput,
  writeEnvTransportConfig,
} = require('../lib/setup-network-config');

test('transport network input becomes persisted env values for access settings', () => {
  const decision = transportEnvValuesFromInput({
    host: '127.0.0.1',
    allowed_origins: 'https://saved.example.test, https://phone.example.test',
    cloudflare_access: {
      enabled: true,
      hosts: 'ctm.example.com',
      team_domain: 'team.cloudflareaccess.com',
      aud: 'aud-ctm-phone',
      allowed_emails: 'owner@example.com',
      jwks_url: 'https://team.cloudflareaccess.com/cdn-cgi/access/certs',
    },
  }, {});

  assert.equal(decision.ok, true);
  assert.deepEqual(decision.origins, ['https://saved.example.test', 'https://phone.example.test']);
  assert.equal(decision.envValues.CTM_HOST, '127.0.0.1');
  assert.equal(decision.envValues.CTM_ALLOWED_ORIGINS, 'https://saved.example.test,https://phone.example.test');
  assert.equal(decision.envValues.CTM_CF_ACCESS_ENABLED, '1');
  assert.equal(decision.envValues.CTM_CF_ACCESS_HOSTS, 'ctm.example.com');
  assert.equal(decision.envValues.CTM_CF_ACCESS_TEAM_DOMAIN, 'team.cloudflareaccess.com');
  assert.equal(decision.envValues.CTM_CF_ACCESS_AUD, 'aud-ctm-phone');
  assert.equal(decision.envValues.CTM_CF_ACCESS_EMAILS, 'owner@example.com');
  assert.equal(decision.envValues.CTM_CF_ACCESS_JWKS_URL, 'https://team.cloudflareaccess.com/cdn-cgi/access/certs');
});

test('transport env writer replaces old access config and preserves unrelated env', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-network-config-'));
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, [
    '# Memda configuration',
    'ANTHROPIC_API_KEY=sk-test',
    'CTM_HOST=100.64.1.2',
    '# CTM_ALLOWED_ORIGINS=https://old.example.test',
    'CTM_CF_ACCESS_ENABLED=1',
    'CTM_CF_ACCESS_HOSTS=old.example.test',
    '',
  ].join('\n'));

  writeEnvTransportConfig({
    CTM_HOST: '127.0.0.1',
    CTM_ALLOWED_ORIGINS: 'https://saved.example.test',
    CTM_CF_ACCESS_ENABLED: '1',
    CTM_CF_ACCESS_HOSTS: 'ctm.example.com',
    CTM_CF_ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
    CTM_CF_ACCESS_AUD: 'aud-ctm-phone',
    CTM_CF_ACCESS_EMAILS: 'owner@example.com',
    CTM_CF_ACCESS_JWKS_URL: 'https://team.cloudflareaccess.com/cdn-cgi/access/certs',
  }, { envPath });

  const saved = fs.readFileSync(envPath, 'utf8');
  assert.match(saved, /ANTHROPIC_API_KEY=sk-test/);
  assert.match(saved, /CTM_HOST=127\.0\.0\.1/);
  assert.match(saved, /CTM_ALLOWED_ORIGINS=https:\/\/saved\.example\.test/);
  assert.match(saved, /CTM_CF_ACCESS_HOSTS=ctm\.example\.com/);
  assert.doesNotMatch(saved, /old\.example\.test/);
  assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);
});

test('microsoft tunnel setup merges the new phone origin into persisted allowed origins', () => {
  const envValues = mergeAllowedOriginTransportEnv('https://ctmtest-3456.usw2.devtunnels.ms', {
    CTM_HOST: '127.0.0.1',
    CTM_ALLOWED_ORIGINS: 'https://existing.example.test',
  });

  assert.equal(envValues.CTM_HOST, '127.0.0.1');
  assert.equal(envValues.CTM_ALLOWED_ORIGINS, 'https://existing.example.test,https://ctmtest-3456.usw2.devtunnels.ms');
});

test('a rotated managed tunnel origin replaces the previous devtunnels.ms origin', () => {
  const envValues = mergeAllowedOriginTransportEnv('https://tunnel02-3456.use.devtunnels.ms', {
    CTM_ALLOWED_ORIGINS: 'https://existing.example.test,https://tunnel01-3456.usw2.devtunnels.ms',
  });
  // The old tunnel hostname is dead after rotation — it must NOT stay allowlisted.
  // Non-devtunnel origins (Tailscale, custom domains) are preserved.
  assert.equal(
    envValues.CTM_ALLOWED_ORIGINS,
    'https://existing.example.test,https://tunnel02-3456.use.devtunnels.ms'
  );
});

test('a non-devtunnel origin merge keeps existing devtunnel origins', () => {
  const envValues = mergeAllowedOriginTransportEnv('https://mac.tail1234.ts.net', {
    CTM_ALLOWED_ORIGINS: 'https://tunnel01-3456.usw2.devtunnels.ms',
  });
  assert.equal(
    envValues.CTM_ALLOWED_ORIGINS,
    'https://tunnel01-3456.usw2.devtunnels.ms,https://mac.tail1234.ts.net'
  );
});

// the resolver picks the repo-root .env unless the loader would skip it.
test('resolveEnvFilePath: repo .env by default, data-dir .env under CTM_SKIP_DOTENV / CTM_TEST_HERMETIC, TypeError without roots', () => {
  const { resolveEnvFilePath } = require('../lib/env-file-path');
  assert.equal(resolveEnvFilePath({ env: {}, repoRoot: '/repo', dataDir: '/data' }), '/repo/.env');
  assert.equal(resolveEnvFilePath({ env: { CTM_SKIP_DOTENV: '1' }, repoRoot: '/repo', dataDir: '/data' }), '/data/.env');
  assert.equal(resolveEnvFilePath({ env: { CTM_TEST_HERMETIC: '1' }, repoRoot: '/repo', dataDir: '/data' }), '/data/.env');
  assert.throws(() => resolveEnvFilePath({ env: {}, dataDir: '/data' }), TypeError);
  assert.throws(() => resolveEnvFilePath({ env: {}, repoRoot: '/repo' }), TypeError);
  assert.throws(() => resolveEnvFilePath(), TypeError);
});

// a CTM_SKIP_DOTENV server saves a provider into its own data dir, never the checkout .env.
test('save-provider under CTM_SKIP_DOTENV writes <dataDir>/.env and leaves the checkout .env untouched', async () => {
  const http = require('http');
  const { startServer } = require('../tests/helpers/server-fixture');
  const repoEnv = path.resolve(__dirname, '..', '..', '.env');
  const statOrNull = () => { try { const s = fs.statSync(repoEnv); return `${s.mtimeMs}:${s.size}`; } catch { return null; } };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-env-path-'));
  const memdaRequests = [];
  const fakeMemda = http.createServer((req, res) => {
    memdaRequests.push(`${req.method} ${req.url}`);
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => fakeMemda.listen(0, '127.0.0.1', r));
  const server = await startServer({ dataDir, env: { MEMDA_PORT: String(fakeMemda.address().port), MEMDA_DISABLED: '1' } });
  try {
    const before = statOrNull();
    const res = await testFetch(`${server.url}/api/setup/save-provider`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'deepseek', api_key: 'test-key-not-real', model: 'deepseek-chat' }),
    });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.ok(memdaRequests.some((r) => r.startsWith('POST /api/memda/setup/provider')), `fake Memda saw: ${memdaRequests.join(', ')}`);
    assert.match(fs.readFileSync(path.join(dataDir, '.env'), 'utf8'), /^DEEPSEEK_API_KEY=test-key-not-real$/m);
    assert.equal(statOrNull(), before, 'the checkout .env must not be written by a CTM_SKIP_DOTENV server');
  } finally {
    await server.stop();
    await new Promise((r) => fakeMemda.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// tools/setup.js needsSetup() reads the same env file the server writes, not the checkout .env, under CTM_SKIP_DOTENV.
test('needsSetup() under CTM_SKIP_DOTENV follows <dataDir>/.env', () => {
  const setup = require('../../../tools/setup');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-needs-setup-'));
  const keys = ['CTM_SKIP_DOTENV', 'CTM_DATA_DIR', 'MEMDA_DATA_DIR', 'MEMDA_PROVIDER', 'MEMDA_AUTH_METHOD', 'DEEPSEEK_API_KEY'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.env.CTM_SKIP_DOTENV = '1';
    process.env.CTM_DATA_DIR = dataDir;
    delete process.env.MEMDA_DATA_DIR;
    process.env.MEMDA_PROVIDER = 'deepseek';
    delete process.env.MEMDA_AUTH_METHOD;
    delete process.env.DEEPSEEK_API_KEY;
    fs.writeFileSync(path.join(dataDir, '.env'), '# empty\n');
    setup.clearSetupCache();
    const without = setup.needsSetup();
    fs.writeFileSync(path.join(dataDir, '.env'), 'DEEPSEEK_API_KEY=test-key-not-real\n');
    setup.clearSetupCache();
    const withKey = setup.needsSetup();
    assert.notEqual(without, withKey, 'the data-dir .env decides needsSetup');
    assert.equal(withKey, false);
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    setup.clearSetupCache();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// POST /api/setup/embeddings/{switch,policy,delete} call
// `readBody(req)`. readBody is defined at api-prompts.js:608 but server.js never
// imported it, so every POST died inside the handler and the upstream Memda call
// was never made.
//
// This block drives the REAL route table (lib/api/setup.register() -> lib/api-router
// dispatch, the same mapping server.js installs) and the REAL handler bodies, sliced
// out of server.js with the house source-slice helper and evaluated in a vm whose
// globals are exactly the names server.js binds at module scope (parsed from
// server.js source). `memdaClient` is stubbed for the test; `readBody` resolves to
// the api-prompts export IFF server.js actually imports it -- pre-fix (no import) the
// vm global is absent and the handler throws ReferenceError, so these tests go red
// for the right reason.
// ---------------------------------------------------------------------------

const EMBEDDINGS_SERVER_PATH = path.join(__dirname, '..', 'server.js');
// The three /api/setup/embeddings handlers moved VERBATIM to
// lib/api/setup-wizard-handlers.js behind the `_deps` seam, so the slice source is server.js
// plus that module with the deps prefix stripped and the inline requires rebased to
// server.js's own directory (precedent). The module scope the bodies are written
// against is unchanged: `readBody`/`memdaClient` resolve exactly as before.
const EMBEDDINGS_MODULE_PATH = path.join(__dirname, '..', 'lib', 'api', 'setup-wizard-handlers.js');
const EMBEDDINGS_SERVER_SRC = `${require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js')}\n${fs.readFileSync(EMBEDDINGS_MODULE_PATH, 'utf8')
  .replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '')
  .replace(/require\('\.\.\/\.\.\//g, "require('./").replace(/require\('\.\.\//g, "require('./lib/")}`;
const EMBEDDINGS_HANDLER_NAMES = ['apiSetupEmbeddingsSwitch', 'apiSetupEmbeddingsPolicy', 'apiSetupEmbeddingsDelete'];
const EMBEDDINGS_FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-embeddings-body-home-'));
const EMBEDDINGS_FAKE_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-embeddings-body-data-'));

// Program-top-level `const NAME = require('mod')` / `const { NAME } = require('mod')`
// bindings of server.js: the module scope the three handlers are written against.
// Used only to answer "which module supplies readBody" -- the exact question the
// production import answers.
function embeddingsModuleScopeBindings(source) {
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
  const bindings = new Map();
  for (const node of ast.body) {
    if (node.type !== 'VariableDeclaration') continue;
    for (const declarator of node.declarations) {
      const init = declarator.init;
      if (!init || init.type !== 'CallExpression') continue;
      if (init.callee.type !== 'Identifier' || init.callee.name !== 'require') continue;
      const arg = init.arguments[0];
      if (!arg || arg.type !== 'Literal' || typeof arg.value !== 'string') continue;
      if (declarator.id.type === 'Identifier') {
        bindings.set(declarator.id.name, { modulePath: arg.value, importedName: null });
        continue;
      }
      if (declarator.id.type !== 'ObjectPattern') continue;
      for (const prop of declarator.id.properties) {
        if (prop.type !== 'Property' || prop.computed) continue;
        const importedName = prop.key.type === 'Identifier' ? prop.key.name : String(prop.key.value);
        const localName = prop.value.type === 'Identifier' ? prop.value.name : importedName;
        bindings.set(localName, { modulePath: arg.value, importedName });
      }
    }
  }
  return bindings;
}

const embeddingsModuleBindings = embeddingsModuleScopeBindings(EMBEDDINGS_SERVER_SRC);

// One stub object shared by every sliced handler; its method is swapped per test.
const embeddingsMemdaClient = { calls: [], reply: { status: 200, body: '{}' } };
embeddingsMemdaClient.requestJson = async (requestPath, options) => {
  embeddingsMemdaClient.calls.push({ requestPath, options });
  return embeddingsMemdaClient.reply;
};

function embeddingsReadBodyBinding() {
  const binding = embeddingsModuleBindings.get('readBody');
  if (!binding) return { present: false, value: undefined };
  if (binding.modulePath !== './api-prompts') {
    throw new Error(`server.js imports readBody from ${binding.modulePath}; this test models './api-prompts' -- update the literal require below`);
  }
  return { present: true, value: require('../api-prompts')[binding.importedName || 'readBody'] };
}

function buildEmbeddingsHandlerScope() {
  const globals = { memdaClient: embeddingsMemdaClient };
  const readBody = embeddingsReadBodyBinding();
  if (readBody.present) globals.readBody = readBody.value;
  const context = vm.createContext(globals);
  for (const name of EMBEDDINGS_HANDLER_NAMES) {
    const src = extractFunctionSource(EMBEDDINGS_SERVER_SRC, name, { kind: 'function', sourcePath: EMBEDDINGS_SERVER_PATH }).text;
    vm.runInContext(`${src}\nthis.${name} = ${name};`, context);
  }
  return context;
}

let embeddingsRoutesInstalled = false;

function installEmbeddingsRoutes() {
  if (embeddingsRoutesInstalled) return;
  embeddingsRoutesInstalled = true;
  const scope = buildEmbeddingsHandlerScope();
  setupApi.configure({
    apiSetupEmbeddingsSwitch: scope.apiSetupEmbeddingsSwitch,
    apiSetupEmbeddingsPolicy: scope.apiSetupEmbeddingsPolicy,
    apiSetupEmbeddingsDelete: scope.apiSetupEmbeddingsDelete,
  });
  setupApi.register();
}

function embeddingsFakeReq(payload) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.destroy = () => { /* readBody only calls destroy() on the oversize path; unused here */ };
  const buf = Buffer.from(payload, 'utf8');
  process.nextTick(() => { req.emit('data', buf); req.emit('end'); });
  return req;
}

function embeddingsFakeRes() {
  const state = { status: null, headers: null, body: null };
  let settle;
  const finished = new Promise((resolve) => { settle = resolve; });
  return {
    state,
    finished,
    writeHead(status, headers) { state.status = status; state.headers = headers; },
    end(payload) { state.body = payload; settle(state); },
  };
}

async function postSetupEmbeddings(route, rawBody) {
  embeddingsMemdaClient.calls.length = 0;
  const res = embeddingsFakeRes();
  const handled = await apiRouter.dispatchApi(
    embeddingsFakeReq(rawBody),
    res,
    new URL(`http://localhost${route}`),
  );
  assert.equal(handled, true, `route table must dispatch POST ${route}`);
  return res.finished;
}

let embeddingsSavedHome;
let embeddingsSavedData;
test.before(() => {
  embeddingsSavedHome = process.env.HOME;
  embeddingsSavedData = process.env.CTM_DATA_DIR;
  process.env.HOME = EMBEDDINGS_FAKE_HOME;
  process.env.CTM_DATA_DIR = EMBEDDINGS_FAKE_DATA;
  installEmbeddingsRoutes();
});

test.after(() => {
  if (embeddingsSavedHome === undefined) delete process.env.HOME; else process.env.HOME = embeddingsSavedHome;
  if (embeddingsSavedData === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = embeddingsSavedData;
});

test('server.js binds readBody at module scope (the import the embeddings handlers depend on)', () => {
  const binding = embeddingsModuleBindings.get('readBody');
  assert.ok(binding, 'server.js must import readBody at module scope (readBody is a free identifier in the three /api/setup/embeddings handlers)');
  assert.match(binding.modulePath, /\/api-prompts$/, 'readBody is exported by api-prompts.js; import it from there rather than adding a third copy of the reader');
});

test('POST /api/setup/embeddings/switch passes the parsed body upstream and relays the upstream response', async () => {
  embeddingsMemdaClient.reply = { status: 201, body: JSON.stringify({ ok: true, switched: true }) };
  const state = await postSetupEmbeddings('/api/setup/embeddings/switch', JSON.stringify({ provider: 'ollama', model: 'nomic-embed-text' }));

  assert.equal(embeddingsMemdaClient.calls.length, 1, 'upstream must be called exactly once');
  assert.equal(embeddingsMemdaClient.calls[0].requestPath, '/api/memda/setup/embeddings/switch');
  assert.equal(embeddingsMemdaClient.calls[0].options.method, 'POST');
  assert.equal(typeof embeddingsMemdaClient.calls[0].options.body, 'object', 'upstream body must be the parsed object, not the raw string');
  assert.deepEqual(embeddingsMemdaClient.calls[0].options.body, { provider: 'ollama', model: 'nomic-embed-text' });

  assert.equal(state.status, 201, 'response status is the upstream status');
  assert.equal(state.body, embeddingsMemdaClient.reply.body, 'response body is the upstream body');
});

test('POST /api/setup/embeddings/policy passes the parsed body upstream and relays the upstream response', async () => {
  embeddingsMemdaClient.reply = { status: 200, body: JSON.stringify({ ok: true, policy: 'eager' }) };
  const state = await postSetupEmbeddings('/api/setup/embeddings/policy', JSON.stringify({ mode: 'eager' }));

  assert.equal(embeddingsMemdaClient.calls.length, 1, 'upstream must be called exactly once');
  assert.equal(embeddingsMemdaClient.calls[0].requestPath, '/api/memda/setup/embeddings/policy');
  assert.equal(embeddingsMemdaClient.calls[0].options.method, 'POST');
  assert.equal(typeof embeddingsMemdaClient.calls[0].options.body, 'object', 'upstream body must be the parsed object, not the raw string');
  assert.deepEqual(embeddingsMemdaClient.calls[0].options.body, { mode: 'eager' });

  assert.equal(state.status, 200);
  assert.equal(state.body, embeddingsMemdaClient.reply.body);
});

test('POST /api/setup/embeddings/delete passes the parsed body upstream and relays the upstream response', async () => {
  embeddingsMemdaClient.reply = { status: 200, body: JSON.stringify({ ok: true, deleted: 3 }) };
  const state = await postSetupEmbeddings('/api/setup/embeddings/delete', JSON.stringify({ ids: ['a', 'b', 'c'] }));

  assert.equal(embeddingsMemdaClient.calls.length, 1, 'upstream must be called exactly once');
  assert.equal(embeddingsMemdaClient.calls[0].requestPath, '/api/memda/setup/embeddings/delete');
  assert.equal(embeddingsMemdaClient.calls[0].options.method, 'POST');
  assert.equal(typeof embeddingsMemdaClient.calls[0].options.body, 'object', 'upstream body must be the parsed object, not the raw string');
  assert.deepEqual(embeddingsMemdaClient.calls[0].options.body, { ids: ['a', 'b', 'c'] });

  assert.equal(state.status, 200);
  assert.equal(state.body, embeddingsMemdaClient.reply.body);
});

test('an invalid-JSON body yields the handler 400 { ok:false } error shape and never calls upstream', async () => {
  embeddingsMemdaClient.reply = { status: 200, body: '{}' };
  const state = await postSetupEmbeddings('/api/setup/embeddings/switch', '{ not json');

  assert.equal(state.status, 400, 'unparseable body is a 400, not a 500');
  const parsed = JSON.parse(state.body);
  assert.equal(parsed.ok, false);
  assert.equal(typeof parsed.message, 'string');
  assert.equal(embeddingsMemdaClient.calls.length, 0, 'upstream must not be called when the body is unparseable');
});

// ---------------------------------------------------------------------------
// ONE canonical.env owner. A managed installation keeps
// `releases/<slot>/.env`, `.staging/<stage>/.env`, `<install>/current/.env` and
// (after installCompatibilityLinks) `<install>/.env` as symlinks into
// `<install>/.state/config/.env`. Every writer must resolve that chain to the
// physical shared file BEFORE its broad read fallback, and must refuse
// (ENV_CONFIG_LINK_INVALID) on a dangling/looped/divergent/nonregular link rather
// than silently replacing the link with a regular file or reading another file.
//
// All layouts live under os.tmpdir(); no real user data, service or port is touched.
// ---------------------------------------------------------------------------

const { resolveEnvFilePath, resolveWritableEnvFilePath } = require('../lib/env-file-path');

const ENV_LINK_INVALID = { code: 'ENV_CONFIG_LINK_INVALID' };
const ENV_OWNER_SERVER_PATH = path.join(__dirname, '..', 'server.js');
const ENV_OWNER_SERVER_SRC = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const ENV_OWNER_SERVICE_ENTRY_PATH = path.join(__dirname, '..', 'bin', 'ctm-service-entry.js');
const ENV_OWNER_SERVICE_ENTRY_SRC = fs.readFileSync(ENV_OWNER_SERVICE_ENTRY_PATH, 'utf8');
const ENV_OWNER_SETUP_PATH = path.join(__dirname, '..', '..', '..', 'tools', 'setup.js');
const ENV_OWNER_SETUP_SRC = fs.readFileSync(ENV_OWNER_SETUP_PATH, 'utf8');

function envOwnerWorld(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ctm-env-owner-${label}-`));
}

function envOwnerWrite(target, content) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

function envOwnerLinkFile(linkPath, targetPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(path.relative(path.dirname(linkPath), targetPath), linkPath, 'file');
}

function envOwnerLinkDir(linkPath, targetPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(path.relative(path.dirname(linkPath), targetPath), linkPath, 'dir');
}

// The release-control skeleton packages/installer/lib/release-slots.js's
// initializeReleaseRoot() creates: releases/, .staging/ and .state/config/.
function envOwnerInstallAt(installRoot) {
  const layout = {
    installRoot,
    releasesDir: path.join(installRoot, 'releases'),
    stagingDir: path.join(installRoot, '.staging'),
    stateDir: path.join(installRoot, '.state'),
    sharedConfigDir: path.join(installRoot, '.state', 'config'),
    sharedEnv: path.join(installRoot, '.state', 'config', '.env'),
  };
  for (const dir of [layout.releasesDir, layout.stagingDir, layout.sharedConfigDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return layout;
}

function envOwnerManagedWorld(root) {
  return envOwnerInstallAt(path.join(root, 'install'));
}

function envOwnerSlotDir(layout, slotId) {
  const slotDir = path.join(layout.releasesDir, slotId);
  fs.mkdirSync(slotDir, { recursive: true });
  fs.writeFileSync(path.join(slotDir, 'package.json'), `{"slot":"${slotId}"}\n`);
  envOwnerLinkFile(path.join(slotDir, '.env'), layout.sharedEnv);
  return slotDir;
}

// Mirrors packages/installer/lib/release-slots.js: a relative `releases/<slot>` pointer, replacing any
// previous entry for that name.
function envOwnerSetPointer(installRoot, name, target) {
  const linkPath = path.join(installRoot, name);
  fs.rmSync(linkPath, { recursive: true, force: true });
  fs.symlinkSync(target, linkPath, 'dir');
}

function envOwnerActivate(layout, slotId) {
  envOwnerSetPointer(layout.installRoot, 'current', path.join('releases', slotId));
}

function envOwnerCompatRootLink(layout) {
  envOwnerLinkFile(path.join(layout.installRoot, '.env'), layout.sharedEnv);
}

// A value produced INSIDE a vm context carries that realm's Object.prototype, which the host
// realm's assert.deepStrictEqual rejects even when the own properties match. Normalizing the
// observed value keeps the assertion (and the real function call that produced it) intact; only the
// prototype identity is dropped.
function hostValue(value) {
  return JSON.parse(JSON.stringify(value));
}

test('resolveWritableEnvFilePath canonicalizes flat, external-chain and missing leaves without creating anything', () => {
  const root = envOwnerWorld('canonical');
  try {
    const flatDir = path.join(root, 'project');
    const flatEnv = envOwnerWrite(path.join(flatDir, '.env'), 'A=1\n');
    assert.equal(resolveWritableEnvFilePath(flatEnv), fs.realpathSync(flatEnv));

    // Raw bytes are preserved: no trim, no quote stripping, no ~ expansion.
    const tilde = resolveWritableEnvFilePath('~/.env');
    assert.ok(tilde.endsWith(`${path.sep}~${path.sep}.env`), `~ must stay literal, got ${tilde}`);
    assert.notEqual(tilde, path.join(os.homedir(), '.env'));
    assert.ok(resolveWritableEnvFilePath(' .env').endsWith(`${path.sep} .env`), 'leading whitespace must not be trimmed');
    assert.throws(() => resolveWritableEnvFilePath(''), TypeError);
    assert.throws(() => resolveWritableEnvFilePath(null), TypeError);

    // A genuinely missing NONLINK leaf resolves beneath its canonical existing directory
    // ancestor and creates nothing (no mkdir during resolution).
    const missingParent = path.join(flatDir, 'deep', 'nested');
    assert.equal(
      resolveWritableEnvFilePath(path.join(missingParent, '.env')),
      path.join(fs.realpathSync(flatDir), 'deep', 'nested', '.env'),
    );
    assert.equal(fs.existsSync(missingParent), false, 'resolution must not create directories');

    // A symlinked ancestor resolves to the physical directory it names.
    const aliasDir = path.join(root, 'alias');
    envOwnerLinkDir(aliasDir, flatDir);
    assert.equal(resolveWritableEnvFilePath(path.join(aliasDir, '.env')), fs.realpathSync(flatEnv));

    // A flat external chain (link to a regular file outside any installation) is preserved.
    const externalEnv = envOwnerWrite(path.join(root, 'external', 'real.env'), 'B=2\n');
    const chained = path.join(root, 'chained', '.env');
    envOwnerLinkFile(chained, externalEnv);
    assert.equal(resolveWritableEnvFilePath(chained), fs.realpathSync(externalEnv));

    // Refusals: dangling leaf, dangling ancestor, loop, nonregular leaf.
    const danglingLeaf = path.join(root, 'dangling', '.env');
    envOwnerLinkFile(danglingLeaf, path.join(root, 'dangling', 'missing.env'));
    assert.throws(() => resolveWritableEnvFilePath(danglingLeaf), ENV_LINK_INVALID);

    const danglingAncestor = path.join(root, 'dangling-ancestor', 'broken', '.env');
    envOwnerLinkDir(path.join(root, 'dangling-ancestor', 'broken'), path.join(root, 'no-such-target'));
    assert.throws(() => resolveWritableEnvFilePath(danglingAncestor), ENV_LINK_INVALID);

    const loopDir = path.join(root, 'loop');
    fs.mkdirSync(loopDir, { recursive: true });
    fs.symlinkSync('b', path.join(loopDir, 'a'));
    fs.symlinkSync('a', path.join(loopDir, 'b'));
    assert.throws(() => resolveWritableEnvFilePath(path.join(loopDir, 'a', '.env')), ENV_LINK_INVALID);

    const directoryLeaf = path.join(root, 'directory-leaf', '.env');
    fs.mkdirSync(directoryLeaf, { recursive: true });
    assert.throws(() => resolveWritableEnvFilePath(directoryLeaf), ENV_LINK_INVALID);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('managed authority: slots, staging and current/previous/root aliases agree on one target; every divergence refuses', () => {
  const root = envOwnerWorld('managed');
  try {
    const layout = envOwnerManagedWorld(root);
    envOwnerWrite(layout.sharedEnv, 'CTM_HOST=127.0.0.1\n');
    const slotA = envOwnerSlotDir(layout, 'build-a');
    envOwnerSlotDir(layout, 'build-b');
    envOwnerActivate(layout, 'build-a');
    envOwnerSetPointer(layout.installRoot, 'previous', path.join('releases', 'build-b'));
    envOwnerCompatRootLink(layout);

    const shared = fs.realpathSync(layout.sharedEnv);
    // The managed slot, its `current`/`previous` aliases and the root compatibility link are one
    // owner.
    assert.equal(resolveWritableEnvFilePath(path.join(slotA, '.env')), shared);
    assert.equal(resolveWritableEnvFilePath(path.join(layout.installRoot, 'current', '.env')), shared);
    assert.equal(resolveWritableEnvFilePath(path.join(layout.installRoot, 'previous', '.env')), shared);
    assert.equal(resolveWritableEnvFilePath(path.join(layout.installRoot, '.env')), shared);

    // A direct writer in the staging directory is the same owner as the slot it becomes.
    const stagingDir = path.join(layout.stagingDir, `build-c-${process.pid}-abcdef1234`);
    fs.mkdirSync(stagingDir, { recursive: true });
    envOwnerLinkFile(path.join(stagingDir, '.env'), layout.sharedEnv);
    assert.equal(resolveWritableEnvFilePath(path.join(stagingDir, '.env')), shared);

    // A generated stage name may exceed the 128-character slot contract: beginReleaseStage appends
    // `-<pid>-<10 hex>` to the source slot id.
    const maxSlotId = 's'.repeat(128);
    const maxStageDir = path.join(layout.stagingDir, `${maxSlotId}-${process.pid}-0123456789`);
    assert.ok(path.basename(maxStageDir).length > 128, 'the generated stage child is longer than a slot id');
    fs.mkdirSync(maxStageDir, { recursive: true });
    envOwnerLinkFile(path.join(maxStageDir, '.env'), layout.sharedEnv);
    assert.equal(resolveWritableEnvFilePath(path.join(maxStageDir, '.env')), shared);

    // Names no beginReleaseStage call can generate refuse under a recognized staging owner.
    for (const invalidStage of ['build-a', `build-a-${process.pid}-abcdef`, `build-a-${process.pid}-ABCDEF0123`,
      'build-a-0-0123456789', 'build-a--0123456789', 'build-a-abc-0123456789']) {
      const stageDir = path.join(layout.stagingDir, invalidStage);
      fs.mkdirSync(stageDir, { recursive: true });
      envOwnerLinkFile(path.join(stageDir, '.env'), layout.sharedEnv);
      assert.throws(
        () => resolveWritableEnvFilePath(path.join(stageDir, '.env')),
        ENV_LINK_INVALID,
        `staging child ${invalidStage} is not a generated stage name`,
      );
    }

    // A different existing file INSIDE the same config directory is a divergence, not a layout.
    const wrongInside = envOwnerWrite(path.join(layout.sharedConfigDir, 'other.env'), 'CTM_HOST=10.0.0.1\n');
    const wrongSlot = envOwnerSlotDir(layout, 'build-wrong');
    fs.rmSync(path.join(wrongSlot, '.env'));
    envOwnerLinkFile(path.join(wrongSlot, '.env'), wrongInside);
    assert.throws(() => resolveWritableEnvFilePath(path.join(wrongSlot, '.env')), ENV_LINK_INVALID);

    // A link that escapes the installation refuses.
    const outsideEnv = envOwnerWrite(path.join(root, 'outside.env'), 'CTM_HOST=10.0.0.2\n');
    const escapeSlot = envOwnerSlotDir(layout, 'build-escape');
    fs.rmSync(path.join(escapeSlot, '.env'));
    envOwnerLinkFile(path.join(escapeSlot, '.env'), outsideEnv);
    assert.throws(() => resolveWritableEnvFilePath(path.join(escapeSlot, '.env')), ENV_LINK_INVALID);

    // An existing REGULAR slot .env is divergent even when its bytes equal the shared file.
    const divergentSlot = envOwnerSlotDir(layout, 'build-divergent');
    fs.rmSync(path.join(divergentSlot, '.env'));
    fs.writeFileSync(path.join(divergentSlot, '.env'), fs.readFileSync(layout.sharedEnv, 'utf8'));
    assert.throws(() => resolveWritableEnvFilePath(path.join(divergentSlot, '.env')), ENV_LINK_INVALID);

    // A slot link to an absent shared target is dangling — never a new-file creation path.
    const danglingSlot = envOwnerSlotDir(layout, 'build-dangling');
    fs.rmSync(path.join(danglingSlot, '.env'));
    fs.symlinkSync(path.relative(danglingSlot, path.join(layout.sharedConfigDir, 'absent.env')), path.join(danglingSlot, '.env'), 'file');
    assert.throws(() => resolveWritableEnvFilePath(path.join(danglingSlot, '.env')), ENV_LINK_INVALID);

    // `.state/config` may not itself escape the installation's state ownership.
    const escapeInstall = path.join(root, 'escape-install');
    fs.mkdirSync(path.join(escapeInstall, 'releases', 'build-a'), { recursive: true });
    fs.mkdirSync(path.join(escapeInstall, '.state'), { recursive: true });
    const outsideConfig = path.join(root, 'outside-config');
    envOwnerWrite(path.join(outsideConfig, '.env'), 'CTM_HOST=10.0.0.3\n');
    fs.symlinkSync(path.relative(path.join(escapeInstall, '.state'), outsideConfig), path.join(escapeInstall, '.state', 'config'), 'dir');
    envOwnerLinkFile(
      path.join(escapeInstall, 'releases', 'build-a', '.env'),
      path.join(escapeInstall, '.state', 'config', '.env'),
    );
    assert.throws(
      () => resolveWritableEnvFilePath(path.join(escapeInstall, 'releases', 'build-a', '.env')),
      ENV_LINK_INVALID,
    );

    // A slot directory that is physically outside the installation refuses.
    const outsideInstall = path.join(root, 'outside-install');
    fs.mkdirSync(path.join(outsideInstall, 'releases'), { recursive: true });
    fs.mkdirSync(path.join(outsideInstall, '.state', 'config'), { recursive: true });
    const physicalOutside = path.join(root, 'physical-outside');
    envOwnerWrite(path.join(physicalOutside, '.env'), 'CTM_HOST=10.0.0.5\n');
    envOwnerLinkDir(path.join(outsideInstall, 'releases', 'build-a'), physicalOutside);
    assert.throws(
      () => resolveWritableEnvFilePath(path.join(outsideInstall, 'releases', 'build-a', '.env')),
      ENV_LINK_INVALID,
    );

    // The intentional root REGULAR .env adoption intermediate stays legacy (never retargeted).
    const legacyRoot = path.join(root, 'legacy-install');
    fs.mkdirSync(path.join(legacyRoot, 'releases', 'legacy-0.9.33'), { recursive: true });
    fs.mkdirSync(path.join(legacyRoot, '.state', 'config'), { recursive: true });
    envOwnerWrite(path.join(legacyRoot, '.state', 'config', '.env'), 'CTM_HOST=127.0.0.1\n');
    // The helpers take a full layout object (they use `layout.installRoot`); build the minimal one
    // for this hand-made flat adoption world.
    envOwnerActivate({ installRoot: legacyRoot }, 'legacy-0.9.33');
    const legacyRootEnv = envOwnerWrite(path.join(legacyRoot, '.env'), 'CTM_HOST=4567\n');
    assert.equal(resolveWritableEnvFilePath(legacyRootEnv), fs.realpathSync(legacyRootEnv));

    // Hermetic/data-dir selection never inherits the repo's managed expectation.
    const dataDir = path.join(root, 'hermetic-data');
    fs.mkdirSync(dataDir, { recursive: true });
    assert.equal(
      resolveEnvFilePath({ env: { CTM_SKIP_DOTENV: '1' }, repoRoot: layout.installRoot, dataDir }),
      path.join(fs.realpathSync(dataDir), '.env'),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// recognition is a PAIRED control (release group +.state, or pointer + release group). A
// lone folder NAME stays flat; a full managed layout whose control is broken refuses.
test('flat release-folder names stay flat and a broken control in a real managed layout refuses', () => {
  const root = envOwnerWorld('threshold');
  try {
    const sentinel = envOwnerWrite(path.join(root, 'outside-sentinel.env'), 'OUTSIDE=untouched\n');

    // (a) A plain tree with a folder literally named `releases` and NO paired control is flat.
    const flatReleaseEnv = envOwnerWrite(path.join(root, 'project', 'releases', 'example', '.env'), 'CTM_HOST=127.0.0.9\n');
    assert.equal(resolveWritableEnvFilePath(flatReleaseEnv), fs.realpathSync(flatReleaseEnv));
    writeEnvTransportConfig({ CTM_HOST: '100.64.8.8' }, { envPath: flatReleaseEnv });
    assert.match(fs.readFileSync(flatReleaseEnv, 'utf8'), /^CTM_HOST=100\.64\.8\.8$/m);

    // (b) A flat external `.env` link beside an unrelated regular `current` entry (still no release
    // group) stays a supported flat link — the unrelated name is not evidence of management.
    const externalEnv = envOwnerWrite(path.join(root, 'external', 'real.env'), 'EXTERNAL=1\n');
    const flatLinkDir = path.join(root, 'flat-link');
    fs.mkdirSync(flatLinkDir, { recursive: true });
    fs.writeFileSync(path.join(flatLinkDir, 'current'), path.join('releases', 'build-a') + '\n');
    const flatLink = path.join(flatLinkDir, '.env');
    envOwnerLinkFile(flatLink, externalEnv);
    assert.equal(resolveWritableEnvFilePath(flatLink), fs.realpathSync(externalEnv));
    writeEnvTransportConfig({ CTM_HOST: '100.64.8.9' }, { envPath: flatLink });
    assert.match(fs.readFileSync(externalEnv, 'utf8'), /^CTM_HOST=100\.64\.8\.9$/m);
    assert.equal(fs.lstatSync(flatLink).isSymbolicLink(), true);

    // (c) A release-group entry WITH a plain regular `current`/`previous` and NO `.state` is still
    // flat (lead threshold: the pointer member must be a SYMLINK to be evidence). The real writer
    // must accept `releases/build-a/.env` here and leave the regular pointer files byte-identical.
    const flatGroupRoot = path.join(root, 'flat-group');
    const flatGroupEnv = envOwnerWrite(path.join(flatGroupRoot, 'releases', 'build-a', '.env'), 'CTM_HOST=127.0.0.8\n');
    fs.writeFileSync(path.join(flatGroupRoot, 'current'), path.join('releases', 'build-a') + '\n');
    fs.writeFileSync(path.join(flatGroupRoot, 'previous'), path.join('releases', 'build-b') + '\n');
    const flatCurrentBytes = fs.readFileSync(path.join(flatGroupRoot, 'current'), 'utf8');
    const flatPreviousBytes = fs.readFileSync(path.join(flatGroupRoot, 'previous'), 'utf8');
    assert.equal(resolveWritableEnvFilePath(flatGroupEnv), fs.realpathSync(flatGroupEnv));
    writeEnvTransportConfig({ CTM_HOST: '100.64.8.7' }, { envPath: flatGroupEnv });
    assert.match(fs.readFileSync(flatGroupEnv, 'utf8'), /^CTM_HOST=100\.64\.8\.7$/m);
    assert.equal(fs.lstatSync(flatGroupEnv).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(flatGroupRoot, 'current'), 'utf8'), flatCurrentBytes);
    assert.equal(fs.readFileSync(path.join(flatGroupRoot, 'previous'), 'utf8'), flatPreviousBytes);
    // The same threshold applies to a root `.env` link in that flat tree: a regular `current` is not
    // a pointer, so the link stays a supported flat external link.
    const flatGroupLinkTarget = envOwnerWrite(path.join(root, 'flat-group-external.env'), 'EXTERNAL=2\n');
    const flatGroupLink = path.join(flatGroupRoot, '.env');
    envOwnerLinkFile(flatGroupLink, flatGroupLinkTarget);
    writeEnvTransportConfig({ CTM_HOST: '100.64.8.6' }, { envPath: flatGroupLink });
    assert.match(fs.readFileSync(flatGroupLinkTarget, 'utf8'), /^CTM_HOST=100\.64\.8\.6$/m);
    assert.equal(fs.lstatSync(flatGroupLink).isSymbolicLink(), true);

    // (d) A FULL managed layout first, then ONE control broken while its pair member remains.
    // A wrong-TYPE `current` (a real directory) is still evidence, so the alias and the root
    // compatibility link refuse instead of falling back to flat.
    const currentType = envOwnerInstallAt(path.join(root, 'broken-current-type'));
    envOwnerWrite(currentType.sharedEnv, 'CTM_HOST=127.0.0.1\n');
    envOwnerSlotDir(currentType, 'build-a');
    fs.mkdirSync(path.join(currentType.installRoot, 'current'), { recursive: true });
    fs.writeFileSync(path.join(currentType.installRoot, 'current', '.env'), 'CTM_HOST=10.0.6.1\n');
    const currentTypeShared = fs.readFileSync(currentType.sharedEnv, 'utf8');
    assert.throws(() => resolveWritableEnvFilePath(path.join(currentType.installRoot, 'current', '.env')), ENV_LINK_INVALID);
    envOwnerCompatRootLink(currentType);
    assert.throws(() => resolveWritableEnvFilePath(path.join(currentType.installRoot, '.env')), ENV_LINK_INVALID);
    assert.equal(fs.readFileSync(currentType.sharedEnv, 'utf8'), currentTypeShared);

    // A `.state` control of the wrong type, and a `.state/config` of the wrong type, both refuse.
    for (const brokenControl of ['state', 'config']) {
      const layout = envOwnerInstallAt(path.join(root, `broken-${brokenControl}-type`));
      envOwnerWrite(layout.sharedEnv, 'CTM_HOST=127.0.0.1\n');
      const slotDir = envOwnerSlotDir(layout, 'build-a');
      const target = brokenControl === 'state' ? layout.stateDir : layout.sharedConfigDir;
      fs.rmSync(target, { recursive: true, force: true });
      fs.writeFileSync(target, 'not a directory\n');
      assert.throws(() => resolveWritableEnvFilePath(path.join(slotDir, '.env')), ENV_LINK_INVALID);
      assert.throws(() => writeEnvTransportConfig({ CTM_HOST: '10.0.6.2' }, { envPath: path.join(slotDir, '.env') }), ENV_LINK_INVALID);
      assert.equal(fs.readFileSync(target, 'utf8'), 'not a directory\n');
    }
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'OUTSIDE=untouched\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// the alias NAME is inspected lexically and the pointer is validated against the ORIGINAL
// install root, so a child alias can neither switch owners nor downgrade a managed layout to flat.
test('current/previous aliases cannot switch owners or downgrade a managed layout to flat', () => {
  const root = envOwnerWorld('pointer');
  try {
    const outsideEnv = envOwnerWrite(path.join(root, 'outside-flat', '.env'), 'OUTSIDE=untouched\n');
    const second = envOwnerInstallAt(path.join(root, 'second-install'));
    envOwnerWrite(second.sharedEnv, 'SECOND=untouched\n');
    envOwnerSlotDir(second, 'build-a');
    envOwnerActivate(second, 'build-a');
    const secondSentinel = fs.readFileSync(second.sharedEnv, 'utf8');
    const secondSlotDir = path.join(second.releasesDir, 'build-a');

    // (a) `current` -> an outside flat directory: the pointer is validated against the ORIGINAL
    // managed root, so the outside flat file is never accepted.
    const escapePointer = envOwnerInstallAt(path.join(root, 'escape-pointer'));
    envOwnerWrite(escapePointer.sharedEnv, 'CTM_HOST=127.0.0.1\n');
    envOwnerSlotDir(escapePointer, 'build-a');
    envOwnerSetPointer(escapePointer.installRoot, 'current', path.join('..', 'outside-flat'));
    assert.throws(() => resolveWritableEnvFilePath(path.join(escapePointer.installRoot, 'current', '.env')), ENV_LINK_INVALID);
    assert.throws(
      () => writeEnvTransportConfig({ CTM_HOST: '10.0.7.1' }, { envPath: path.join(escapePointer.installRoot, 'current', '.env') }),
      ENV_LINK_INVALID,
    );
    assert.equal(fs.readFileSync(outsideEnv, 'utf8'), 'OUTSIDE=untouched\n');

    // (b) `current` -> an absolute path into a SECOND valid installation: cross-owner, refuse.
    const absolutePointer = envOwnerInstallAt(path.join(root, 'absolute-pointer'));
    envOwnerWrite(absolutePointer.sharedEnv, 'CTM_HOST=127.0.0.1\n');
    envOwnerSlotDir(absolutePointer, 'build-a');
    envOwnerSetPointer(absolutePointer.installRoot, 'current', secondSlotDir);
    assert.throws(() => resolveWritableEnvFilePath(path.join(absolutePointer.installRoot, 'current', '.env')), ENV_LINK_INVALID);

    // (c) `current` -> a RELATIVE path that escapes into the second installation: refuse.
    const relativePointer = envOwnerInstallAt(path.join(root, 'relative-pointer'));
    envOwnerWrite(relativePointer.sharedEnv, 'CTM_HOST=127.0.0.1\n');
    envOwnerSlotDir(relativePointer, 'build-a');
    envOwnerSetPointer(relativePointer.installRoot, 'current', path.relative(relativePointer.installRoot, secondSlotDir));
    assert.throws(() => resolveWritableEnvFilePath(path.join(relativePointer.installRoot, 'current', '.env')), ENV_LINK_INVALID);

    // (d) A well-formed `releases/build-a` pointer whose slot directory is a symlink into the second
    // installation physically escapes the canonical install root: refuse.
    const symlinkedSlot = envOwnerInstallAt(path.join(root, 'symlinked-slot'));
    envOwnerWrite(symlinkedSlot.sharedEnv, 'CTM_HOST=127.0.0.1\n');
    envOwnerLinkDir(path.join(symlinkedSlot.releasesDir, 'build-a'), secondSlotDir);
    envOwnerSetPointer(symlinkedSlot.installRoot, 'current', path.join('releases', 'build-a'));
    assert.throws(() => resolveWritableEnvFilePath(path.join(symlinkedSlot.installRoot, 'current', '.env')), ENV_LINK_INVALID);

    // The second installation's own shared file is never written or retargeted by any refusal.
    assert.equal(fs.readFileSync(second.sharedEnv, 'utf8'), secondSentinel);
    assert.equal(fs.readFileSync(outsideEnv, 'utf8'), 'OUTSIDE=untouched\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// the shared `.env` chain may link only to another existing regular file INSIDE the canonical
// config directory — not merely anywhere inside `.state`.
test('the shared.env chain must stay inside the canonical config directory', () => {
  const root = envOwnerWorld('shared-chain');
  try {
    // Positive: an internal alias to another regular file genuinely inside config.
    const inside = envOwnerInstallAt(path.join(root, 'inside-install'));
    const realShared = envOwnerWrite(path.join(inside.sharedConfigDir, 'shared-real.env'), 'CTM_HOST=127.0.0.1\n');
    fs.symlinkSync('shared-real.env', inside.sharedEnv);
    const insideSlot = envOwnerSlotDir(inside, 'build-a');
    assert.equal(resolveWritableEnvFilePath(path.join(insideSlot, '.env')), fs.realpathSync(realShared));
    writeEnvTransportConfig({ CTM_HOST: '100.64.5.5' }, { envPath: path.join(insideSlot, '.env') });
    assert.match(fs.readFileSync(realShared, 'utf8'), /^CTM_HOST=100\.64\.5\.5$/m);
    assert.equal(fs.lstatSync(inside.sharedEnv).isSymbolicLink(), true, 'the config .env alias stays a symlink');
    assert.equal(fs.readFileSync(path.join(insideSlot, '.env'), 'utf8'), fs.readFileSync(realShared, 'utf8'));

    // Negative: the shared `.env` links to a sibling INSIDE `.state` but OUTSIDE config. Both aliases
    // would agree on that backup file, so it must be refused — by the helper AND by the real writer,
    // with the backup bytes, the shared link target and the slot link unchanged.
    const sibling = envOwnerInstallAt(path.join(root, 'sibling-install'));
    const backupFile = envOwnerWrite(path.join(sibling.stateDir, 'backups', 'other.env'), 'BACKUP=untouched\n');
    fs.symlinkSync(path.join('..', 'backups', 'other.env'), sibling.sharedEnv);
    const siblingSlot = envOwnerSlotDir(sibling, 'build-a');
    const sharedLinkTarget = fs.readlinkSync(sibling.sharedEnv);
    assert.throws(() => resolveWritableEnvFilePath(path.join(siblingSlot, '.env')), ENV_LINK_INVALID);
    assert.throws(
      () => writeEnvTransportConfig({ CTM_HOST: '10.0.8.1' }, { envPath: path.join(siblingSlot, '.env') }),
      ENV_LINK_INVALID,
    );
    assert.equal(fs.readFileSync(backupFile, 'utf8'), 'BACKUP=untouched\n', 'the backup sibling is never replaced');
    assert.equal(fs.readlinkSync(sibling.sharedEnv), sharedLinkTarget);
    assert.equal(fs.lstatSync(path.join(siblingSlot, '.env')).isSymbolicLink(), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// an explicit expectation ADDS a constraint; it never replaces the inferred owner and
// never authorizes a leaf outside its own canonical config.
test('an explicit expectedSharedRoot adds a constraint and never replaces the inferred owner', () => {
  const root = envOwnerWorld('explicit');
  try {
    const layout = envOwnerInstallAt(path.join(root, 'install'));
    envOwnerWrite(layout.sharedEnv, 'CTM_HOST=127.0.0.1\n');
    const slotDir = envOwnerSlotDir(layout, 'build-a');
    const slotEnv = path.join(slotDir, '.env');
    const shared = fs.realpathSync(layout.sharedEnv);
    assert.equal(resolveWritableEnvFilePath(slotEnv, { expectedSharedRoot: layout.sharedConfigDir }), shared);
    assert.equal(resolveWritableEnvFilePath(layout.sharedEnv, { expectedSharedRoot: layout.sharedConfigDir }), shared);
    assert.throws(() => resolveWritableEnvFilePath(slotEnv, { expectedSharedRoot: '' }), TypeError);

    // a managed slot pointing at a wrong file OUTSIDE `.state`, plus an explicit non-.state
    // root whose own `.env` resolves to exactly that wrong file. The explicit root alone is a
    // genuinely resolvable non-managed path; the managed slot's inferred owner still governs.
    const evasion = envOwnerInstallAt(path.join(root, 'evasion-install'));
    envOwnerWrite(evasion.sharedEnv, 'CTM_HOST=127.0.0.1\n');
    const arbitraryDir = path.join(evasion.installRoot, 'arbitrary');
    const arbitraryTarget = envOwnerWrite(path.join(arbitraryDir, 'other.env'), 'OTHER=untouched\n');
    fs.symlinkSync('other.env', path.join(arbitraryDir, '.env'));
    const evasionSlot = envOwnerSlotDir(evasion, 'build-evade');
    fs.rmSync(path.join(evasionSlot, '.env'));
    envOwnerLinkFile(path.join(evasionSlot, '.env'), arbitraryTarget);
    assert.equal(
      resolveWritableEnvFilePath(path.join(arbitraryDir, '.env'), { expectedSharedRoot: arbitraryDir }),
      fs.realpathSync(arbitraryTarget),
      'the explicit root on its own is a resolvable non-managed path',
    );
    assert.throws(
      () => resolveWritableEnvFilePath(path.join(evasionSlot, '.env'), { expectedSharedRoot: arbitraryDir }),
      ENV_LINK_INVALID,
    );
    assert.equal(fs.readFileSync(arbitraryTarget, 'utf8'), 'OTHER=untouched\n');

    // an explicit root whose own `.env` resolves OUTSIDE that root's canonical config refuses
    // (self-equality on an outside file is not authority).
    const escapedExplicit = envOwnerInstallAt(path.join(root, 'escaped-explicit'));
    const outsideFile = envOwnerWrite(path.join(root, 'outside-explicit.env'), 'OUTSIDE=untouched\n');
    fs.symlinkSync(path.relative(escapedExplicit.sharedConfigDir, outsideFile), escapedExplicit.sharedEnv);
    assert.throws(
      () => resolveWritableEnvFilePath(escapedExplicit.sharedEnv, { expectedSharedRoot: escapedExplicit.sharedConfigDir }),
      ENV_LINK_INVALID,
    );
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'OUTSIDE=untouched\n');

    // a `.state` symlink that escapes the ORIGINAL install root refuses even though the
    // escaping `.state/config/.env` exists, while the genuinely missing creator path stays allowed.
    const escapedState = path.join(root, 'escaped-state-install');
    fs.mkdirSync(escapedState, { recursive: true });
    const outsideState = path.join(root, 'outside-state');
    const outsideStateEnv = envOwnerWrite(path.join(outsideState, 'config', '.env'), 'OUTSIDE_STATE=untouched\n');
    envOwnerLinkDir(path.join(escapedState, '.state'), outsideState);
    assert.throws(
      () => resolveWritableEnvFilePath(
        path.join(escapedState, '.state', 'config', '.env'),
        { expectedSharedRoot: path.join(escapedState, '.state', 'config') },
      ),
      ENV_LINK_INVALID,
    );
    assert.equal(fs.readFileSync(outsideStateEnv, 'utf8'), 'OUTSIDE_STATE=untouched\n');
    assert.equal(fs.lstatSync(path.join(escapedState, '.state')).isSymbolicLink(), true);

    const fresh = path.join(root, 'fresh-install');
    fs.mkdirSync(fresh, { recursive: true });
    assert.equal(
      resolveWritableEnvFilePath(
        path.join(fresh, '.state', 'config', '.env'),
        { expectedSharedRoot: path.join(fresh, '.state', 'config') },
      ),
      path.join(fs.realpathSync(fresh), '.state', 'config', '.env'),
    );
    assert.equal(fs.existsSync(path.join(fresh, '.state')), false, 'resolution creates nothing');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the transport writer canonicalizes an explicit managed envPath and refuses divergence with zero mutation', () => {
  const root = envOwnerWorld('writer');
  try {
    const layout = envOwnerManagedWorld(root);
    envOwnerWrite(layout.sharedEnv, 'CTM_HOST=127.0.0.1\nANTHROPIC_API_KEY=sk-shared\n');
    const slotA = envOwnerSlotDir(layout, 'build-a');
    const slotLink = path.join(slotA, '.env');
    const outsideSentinel = envOwnerWrite(path.join(root, 'outside-sentinel.env'), 'OUTSIDE=untouched\n');

    writeEnvTransportConfig(
      { CTM_HOST: '100.64.9.9', CTM_ALLOWED_ORIGINS: 'https://phone.example.test' },
      { envPath: slotLink },
    );

    assert.equal(fs.lstatSync(slotLink).isSymbolicLink(), true, 'the managed slot link must stay a symlink');
    const shared = fs.readFileSync(layout.sharedEnv, 'utf8');
    assert.match(shared, /CTM_HOST=100\.64\.9\.9/);
    assert.match(shared, /ANTHROPIC_API_KEY=sk-shared/, 'unrelated shared env lines are preserved');
    assert.equal(fs.readFileSync(slotLink, 'utf8'), shared);
    assert.equal(fs.statSync(layout.sharedEnv).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(outsideSentinel, 'utf8'), 'OUTSIDE=untouched\n');

    // A regular slot .env with identical bytes is a divergence: refuse, mutate nothing.
    fs.rmSync(slotLink);
    fs.writeFileSync(slotLink, shared, { mode: 0o600 });
    assert.throws(() => writeEnvTransportConfig({ CTM_HOST: '10.0.0.1' }, { envPath: slotLink }), ENV_LINK_INVALID);
    assert.equal(fs.readFileSync(slotLink, 'utf8'), shared);
    assert.equal(fs.readFileSync(layout.sharedEnv, 'utf8'), shared);

    // A dangling slot link refuses without being replaced by a new regular file.
    fs.rmSync(slotLink);
    fs.rmSync(layout.sharedEnv);
    fs.symlinkSync(path.relative(path.dirname(slotLink), layout.sharedEnv), slotLink, 'file');
    assert.throws(() => writeEnvTransportConfig({ CTM_HOST: '10.0.0.2' }, { envPath: slotLink }), ENV_LINK_INVALID);
    assert.equal(fs.existsSync(layout.sharedEnv), false, 'a dangling target is never created by the writer');
    assert.equal(fs.lstatSync(slotLink).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(outsideSentinel, 'utf8'), 'OUTSIDE=untouched\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Executes the REAL top-level dotenv try/catch of server.js (sliced out of the parsed source, so
// the assertion cannot drift from the shipped block) with a real fs/helper in an owned template
// layout. The appended sentinel stands in for the next startup stage: it must be unreachable when
// the env owner refuses.
// The shared module a stubbed require names, whichever spelling the tree under test uses: the tools
// layout's relative walk (`../shared/repo-root`, `../../shared/sqlite-tmpdir`) or the export's package
// specifier (`@memda/shared/repo-root`). The export rewrites the entries' require calls but not these
// comparison strings, so keying the stubs on one spelling failed only in the export layout (verifier
// red: the dotenv block swallowed the unexpected require and loaded no env).
function sharedModuleOf(id) {
  const m = /^(?:(?:\.\.\/)+shared|@[^/]+\/shared)\/(.+)$/.exec(String(id));
  return m ? m[1] : null;
}

function serverDotEnvBlockSource() {
  const ast = acorn.parse(ENV_OWNER_SERVER_SRC, { ecmaVersion: 'latest', sourceType: 'script' });
  const blocks = ast.body.filter((node) => node.type === 'TryStatement'
    && ENV_OWNER_SERVER_SRC.slice(node.start, node.end).includes("'./lib/env-file-path'"));
  assert.equal(blocks.length, 1, 'server.js must hold exactly one top-level dotenv try/catch resolving lib/env-file-path');
  return ENV_OWNER_SERVER_SRC.slice(blocks[0].start, blocks[0].end);
}

function runServerDotEnvBlock({ installRoot }) {
  const helper = require('../lib/env-file-path');
  const context = vm.createContext({
    __dirname: path.join(installRoot, CTM_DIR),
    process: { env: {} },
    require: (id) => {
      if (id === 'path' || id === 'node:path') return path;
      if (id === 'fs' || id === 'node:fs') return fs;
      if (id === './lib/env-file-path') {
        return { ...helper, resolveEnvFilePath: (options) => helper.resolveEnvFilePath({ ...options, env: {} }) };
      }
      if (id === './lib/data-dir') return { getDataDir: () => path.join(installRoot, 'data') };
      if (sharedModuleOf(id) === 'repo-root') return { resolveRepoRoot: () => installRoot };
      throw new Error(`fixture: unexpected require(${JSON.stringify(id)}) in the server dotenv block`);
    },
  });
  let thrown = null;
  try {
    vm.runInContext(`${serverDotEnvBlockSource()}\n;globalThis.__reachedNextStage = true;`, context);
  } catch (error) {
    thrown = error;
  }
  return { context, thrown, reachedNextStage: context.__reachedNextStage === true };
}

test('server.js early dotenv block refuses an invalid managed link before the next startup stage', () => {
  const root = envOwnerWorld('server');
  try {
    const layout = envOwnerManagedWorld(root);
    envOwnerWrite(layout.sharedEnv, 'MEMDA_OWNER_NAME=shared-owner\n');
    envOwnerSlotDir(layout, 'build-a');
    envOwnerActivate(layout, 'build-a');
    envOwnerCompatRootLink(layout);

    const valid = runServerDotEnvBlock({ installRoot: layout.installRoot });
    assert.equal(valid.thrown, null, `the valid control must reach the next stage: ${valid.thrown && valid.thrown.message}`);
    assert.equal(valid.reachedNextStage, true);
    assert.equal(valid.context.process.env.MEMDA_OWNER_NAME, 'shared-owner');

    // A broken shared target refuses instead of booting the default configuration.
    fs.rmSync(layout.sharedEnv);
    fs.symlinkSync('absent-target.env', layout.sharedEnv);
    const broken = runServerDotEnvBlock({ installRoot: layout.installRoot });
    assert.equal(broken.thrown?.code, 'ENV_CONFIG_LINK_INVALID');
    assert.equal(broken.reachedNextStage, false, 'refusal must precede the next startup stage');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Executes the REAL bin/ctm-service-entry.js with the migration/client entry replaced by a
// sentinel. The migration stage runs BEFORE server.js in production, so the canonical env owner has
// to be validated here too or an invalid link would reach storage first.
function runServiceEntry({ installRoot, env = {} }) {
  const helper = require('../lib/env-file-path');
  const sentinel = { migrationCalls: 0, stdout: [], stderr: [] };
  const processStub = {
    env: { ...env },
    exitCode: 0,
    stdout: { write: (chunk) => sentinel.stdout.push(String(chunk)) },
    stderr: { write: (chunk) => sentinel.stderr.push(String(chunk)) },
  };
  const context = vm.createContext({
    __dirname: path.join(installRoot, CTM_DIR, 'bin'),
    process: processStub,
    require: (id) => {
      if (id === 'node:fs' || id === 'fs') return fs;
      if (id === 'node:path' || id === 'path') return path;
      if (sharedModuleOf(id) === 'network/external-network-guard') return { armExternalNetworkGuardFromEnv() {} };
      if (id === './conversation-storage-service-entry-lib') {
        return {
          buildConversationStorageServiceLog: () => ({ ok: true }),
          runConversationStorageServiceEntry: ({ startServer }) => {
            sentinel.migrationCalls += 1;
            if (typeof startServer === 'function') sentinel.startServerSeen = true;
            return { verdict: 'migrated' };
          },
        };
      }
      if (id === '../lib/env-file-path') {
        return { ...helper, resolveEnvFilePath: (options) => helper.resolveEnvFilePath({ ...options, env: {} }) };
      }
      if (id === '../lib/data-dir') return { getDataDir: () => path.join(installRoot, 'data') };
      if (sharedModuleOf(id) === 'repo-root') return { resolveRepoRoot: () => installRoot };
      // A prior change pinned SQLITE_TMPDIR inside the data home before the first database opens, and
      // added this require to bin/ctm-service-entry.js ABOVE the migration entry. It is inert here
      // (the pin touches no .env path, which is this fixture's subject) but an unstubbed require
      // throws inside the entry's try/catch, so the harness reported the migration stage as never
      // reached (conversation_migration_failed, exit 78) for a VALID env owner.
      if (sharedModuleOf(id) === 'sqlite-tmpdir') return { pinSqliteTempDir() {} };
      // A later change added the same kind of pre-migration require (the product home is created 0700
      // at boot). Inert for the env-owner subject, and a real call would mkdir under the host HOME.
      if (sharedModuleOf(id) === 'product-home-dir') return { ensureProductHomeDir() {} };
      throw new Error(`fixture: unexpected require(${JSON.stringify(id)}) in ctm-service-entry`);
    },
  });
  const source = ENV_OWNER_SERVICE_ENTRY_SRC.startsWith('#!')
    ? ENV_OWNER_SERVICE_ENTRY_SRC.slice(ENV_OWNER_SERVICE_ENTRY_SRC.indexOf('\n') + 1)
    : ENV_OWNER_SERVICE_ENTRY_SRC;
  let thrown = null;
  try {
    vm.runInContext(source, context);
  } catch (error) {
    thrown = error;
  }
  return { sentinel, thrown, processStub };
}

test('ctm-service-entry validates the canonical env owner before the conversation storage migration', () => {
  const root = envOwnerWorld('service-entry');
  try {
    const layout = envOwnerManagedWorld(root);
    envOwnerWrite(layout.sharedEnv, 'MEMDA_OWNER_NAME="quoted-owner"\n');
    envOwnerSlotDir(layout, 'build-a');
    envOwnerActivate(layout, 'build-a');
    envOwnerCompatRootLink(layout);

    const valid = runServiceEntry({ installRoot: layout.installRoot });
    assert.equal(valid.thrown, null, valid.thrown && valid.thrown.message);
    assert.equal(valid.sentinel.migrationCalls, 1, 'a valid env owner reaches the migration entry');
    assert.equal(valid.sentinel.startServerSeen, true);
    assert.equal(valid.processStub.env.MEMDA_OWNER_NAME, 'quoted-owner', 'the launcher VALUE decoding is unchanged');
    assert.equal(valid.processStub.exitCode, 0);

    fs.rmSync(layout.sharedEnv);
    fs.symlinkSync('absent-target.env', layout.sharedEnv);
    const broken = runServiceEntry({ installRoot: layout.installRoot });
    assert.equal(broken.sentinel.migrationCalls, 0, 'an invalid link must refuse before the migration stage');
    assert.equal(broken.processStub.exitCode, 78);
    assert.match(broken.sentinel.stderr.join(''), /ENV_CONFIG_LINK_INVALID/);

    // CTM_SKIP_DOTENV still reads no repo file at all, so the broken link cannot block startup.
    const skipped = runServiceEntry({ installRoot: layout.installRoot, env: { CTM_SKIP_DOTENV: '1' } });
    assert.equal(skipped.sentinel.migrationCalls, 1);
    assert.equal(skipped.processStub.exitCode, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// tools/setup.js runs against a fake ROOT (its own `__dirname` parent) and a stubbed process env, so
// no source-workspace .env, memda-config.json or ~/.memda/data is ever touched.
function setupScope({ worldRoot, env = {} }) {
  const helper = require('../lib/env-file-path');
  const { atomicWriteFileSync } = require('../atomic-write');
  const logs = [];
  const context = vm.createContext({
    __dirname: path.join(worldRoot, 'bin'),
    ROOT: worldRoot,
    MEMDA_CONFIG: path.join(worldRoot, 'memda', 'memda-config.json'),
    atomicWriteFileSync,
    // runIfNeeded calls tools/setup.js's module-scope getDataDir (the ONE data-dir resolver).
    getDataDir: () => path.join(worldRoot, 'data'),
    // The sliced functions reference the module-scope lexical bindings of tools/setup.js, not
    // `require` calls: `fs`/`path` must be present as globals or every fs call is a ReferenceError.
    // `Intl`, `Date`, `String`, `JSON` and `console` are supplied by the VM context / below.
    fs,
    path,
    // tools/setup.js binds getDataDir at module scope (seam), so the sliced runIfNeeded reads it bare.
    getDataDir: () => path.join(worldRoot, 'data'),
    execFileSync: () => { throw new Error('fixture: git is never consulted'); },
    process: { env: { ...env } },
    console: { log: (...args) => logs.push(args.join(' ')) },
    require: (id) => {
      if (id === 'fs') return fs;
      if (id === 'path') return path;
      if (id === `../${CTM_DIR}/atomic-write`) return { atomicWriteFileSync };
      if (id === `../${CTM_DIR}/lib/env-file-path`) {
        return { ...helper, resolveEnvFilePath: (options) => helper.resolveEnvFilePath({ ...options, env: {} }) };
      }
      if (id === `../${CTM_DIR}/lib/data-dir`) return { getDataDir: () => path.join(worldRoot, 'data') };
      throw new Error(`fixture: unexpected require(${JSON.stringify(id)}) in tools/setup.js`);
    },
  });
  for (const name of ['envFilePath', 'parseEnvFile', 'readEnvFile', 'detectName', 'detectTimezone', 'runIfNeeded']) {
    const source = extractFunctionSource(ENV_OWNER_SETUP_SRC, name, { kind: 'function', sourcePath: ENV_OWNER_SETUP_PATH }).text;
    vm.runInContext(`${source}\nthis.${name} = ${name};`, context);
  }
  return { context, logs };
}

test('tools/setup resolves the env path once per operation and lets an invalid link escape', () => {
  const validWorld = envOwnerWorld('setup-valid');
  const brokenWorld = envOwnerWorld('setup-broken');
  try {
    fs.mkdirSync(path.join(validWorld, 'bin'), { recursive: true });
    const valid = setupScope({ worldRoot: validWorld, env: { MEMDA_DATA_DIR: path.join(validWorld, 'data') } });
    assert.deepEqual(hostValue(valid.context.readEnvFile()), {});
    assert.equal(valid.context.runIfNeeded(), true);
    const envPath = path.join(validWorld, '.env');
    assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);
    assert.match(fs.readFileSync(envPath, 'utf8'), /^MEMDA_OWNER_NAME=Owner$/m);
    assert.deepEqual(
      hostValue(valid.context.readEnvFile()),
      { MEMDA_OWNER_NAME: 'Owner', CTM_REPO_TRUST_FIRST_RUN: '1' },
      'readEnvFile reads the file runIfNeeded created',
    );
    assert.equal(fs.existsSync(path.join(validWorld, 'memda', 'memda-config.json')), true);

    // A dangling managed .env link refuses out of BOTH operations instead of reporting "no config".
    fs.mkdirSync(path.join(brokenWorld, 'bin'), { recursive: true });
    const broken = setupScope({ worldRoot: brokenWorld, env: { MEMDA_DATA_DIR: path.join(brokenWorld, 'data') } });
    fs.symlinkSync(path.join('.state', 'config', 'absent.env'), path.join(brokenWorld, '.env'));
    assert.throws(() => broken.context.readEnvFile(), ENV_LINK_INVALID);
    assert.throws(() => broken.context.runIfNeeded(), ENV_LINK_INVALID);
    assert.equal(fs.existsSync(path.join(brokenWorld, 'memda', 'memda-config.json')), false, 'a refused link creates nothing');
    assert.equal(fs.existsSync(path.join(brokenWorld, 'data')), false, 'a refused link creates no data directory');
    assert.equal(fs.lstatSync(path.join(brokenWorld, '.env')).isSymbolicLink(), true);
  } finally {
    fs.rmSync(validWorld, { recursive: true, force: true });
    fs.rmSync(brokenWorld, { recursive: true, force: true });
  }
});

// the synchronous metadata budget is SOURCE-FIXED and per public call. A path whose
// canonicalization would need more than MAX_ENV_PATH_METADATA_CALLS metadata API calls
// (lstat/stat/realpath/readlink) refuses with the same fixed, path-free ENV_CONFIG_LINK_INVALID,
// and the (MAX+1)-th attempt performs no I/O at all. The assertion is about the counted mechanism
// (API calls), never about elapsed time.
test('resolveWritableEnvFilePath spends at most a fixed metadata budget per call and refuses beyond it', (t) => {
  const root = envOwnerWorld('budget');
  try {
    const calls = { lstatSync: 0, statSync: 0, realpathSync: 0, readlinkSync: 0 };
    const record = (name) => () => {
      calls[name] += 1;
      // Every instrumented operation reports no existing entry (ENOENT), which is
      // exactly what the ancestor walk would see all the way down.
      throw Object.assign(new Error('ENOENT: fixture-absent'), { code: 'ENOENT' });
    };
    const totalCalls = () => calls.lstatSync + calls.statSync + calls.realpathSync + calls.readlinkSync;
    // 400 absent segments below a REAL existing temp directory: walking to a known existing root
    // would need ~800 metadata calls, so the fixed budget has to stop the walk long before that.
    const deepLeaf = path.join(root, 'absent-deep', ...Array.from({ length: 400 }, () => 'a'), '.env');

    try {
      t.mock.method(fs, 'lstatSync', record('lstatSync'));
      t.mock.method(fs, 'statSync', record('statSync'));
      t.mock.method(fs, 'realpathSync', record('realpathSync'));
      t.mock.method(fs, 'readlinkSync', record('readlinkSync'));

      assert.throws(() => resolveWritableEnvFilePath(deepLeaf), ENV_LINK_INVALID);

      const total = totalCalls();
      assert.equal(total, 256, 'exactly the fixed metadata budget is spent, and no call happens past it');
      assert.ok(total <= 256, 'the fixed bound is never exceeded');
      assert.equal(calls.realpathSync, 128, 'one realpath per walked level');
      assert.equal(calls.lstatSync, 128, 'one lstat per walked level');
      assert.equal(calls.statSync, 0, 'no stat is reached while every level is absent');
      assert.equal(calls.readlinkSync, 0, 'readlink is charged too and is not reached here');

      // The refusal precedes any write path: the transport writer cannot create the deep directory
      // or any file in it, and its own resolution re-spends exactly one fresh budget.
      assert.throws(
        () => writeEnvTransportConfig({ CTM_HOST: '10.0.9.9' }, { envPath: deepLeaf }),
        ENV_LINK_INVALID,
      );
      assert.equal(totalCalls(), total + 256, 'the budget is per public call, not shared or global');
      assert.equal(fs.existsSync(path.join(root, 'absent-deep')), false, 'no directory or file is created');
    } finally {
      // Restore the real fs immediately, before the rest of this file's fixtures/harness run.
      t.mock.restoreAll();
    }

    // The budget leaves no residue: an INDEPENDENT, valid managed resolution through the real
    // filesystem still succeeds right after an exhausted one, and still writes the shared file
    // through the slot link. The ordinary managed topology still resolves within the fixed bound.
    const layout = envOwnerInstallAt(path.join(root, 'valid-install'));
    envOwnerWrite(layout.sharedEnv, 'CTM_HOST=127.0.0.1\n');
    const slotDir = envOwnerSlotDir(layout, 'build-a');
    assert.equal(resolveWritableEnvFilePath(path.join(slotDir, '.env')), fs.realpathSync(layout.sharedEnv));
    writeEnvTransportConfig({ CTM_HOST: '100.64.9.1' }, { envPath: path.join(slotDir, '.env') });
    assert.match(fs.readFileSync(layout.sharedEnv, 'utf8'), /^CTM_HOST=100\.64\.9\.1$/m);
    assert.equal(fs.lstatSync(path.join(slotDir, '.env')).isSymbolicLink(), true, 'the slot link survives the write');

    // A short genuinely-missing nonlink leaf under a real owned temp parent still resolves, and
    // creates nothing.
    const shortMissing = path.join(root, 'short-missing', '.env');
    assert.equal(
      resolveWritableEnvFilePath(shortMissing),
      path.join(fs.realpathSync(root), 'short-missing', '.env'),
    );
    assert.equal(fs.existsSync(path.join(root, 'short-missing')), false, 'resolution never creates directories');
  } finally {
    t.mock.restoreAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---

test('the one egress-proxy setting rides with the transport block and survives every transport write', () => {
  assert.equal(TRANSPORT_ENV_KEYS.includes('CTM_EGRESS_PROXY'), true,
    'CTM_EGRESS_PROXY must be part of the transport block');

  // writeEnvTransportConfig REMOVES every line whose key is in TRANSPORT_ENV_KEYS and rewrites
  // only what the values object carries (the same rule the relay test documents). So every
  // producer that feeds it must carry this key, or saving an unrelated transport setting silently
  // deletes the user's proxy — and the proxy is only ever read back from `.env` at process start.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-egress-proxy-'));
  try {
    const envPath = path.join(fs.realpathSync(dir), '.env');
    const env = { CTM_EGRESS_PROXY: 'http://user:pass@proxy.example:8080' };
    const producers = [
      ['transportEnvValuesFromInput', () => transportEnvValuesFromInput({ host: '127.0.0.1' }, env).envValues],
      ['mergeAllowedOriginTransportEnv', () => mergeAllowedOriginTransportEnv('https://mac.tail1234.ts.net', env)],
      ['mergeCloudflareTransportEnv', () => mergeCloudflareTransportEnv({ CTM_CF_ACCESS_ENABLED: '1' }, 'https://ctm.memda.sh', env)],
    ];
    for (const [name, produce] of producers) {
      const values = produce();
      assert.equal(values.CTM_EGRESS_PROXY, env.CTM_EGRESS_PROXY, name + ' must carry the setting through');
      fs.writeFileSync(envPath, `CTM_HOST=127.0.0.1\nCTM_EGRESS_PROXY=${env.CTM_EGRESS_PROXY}\n`);
      writeEnvTransportConfig(values, { envPath });
      const text = fs.readFileSync(envPath, 'utf8');
      assert.equal((text.match(/^CTM_EGRESS_PROXY=/gm) || []).length, 1, name + ' writes the key exactly once');
      assert.match(text, /^CTM_EGRESS_PROXY=http:\/\/user:pass@proxy\.example:8080$/m, name);
    }

    // With no setting configured nothing is invented: the no-proxy case stays byte-identical.
    const unset = transportEnvValuesFromInput({ host: '127.0.0.1' }, {}).envValues;
    assert.equal(unset.CTM_EGRESS_PROXY, '');
    fs.writeFileSync(envPath, 'CTM_HOST=127.0.0.1\n');
    writeEnvTransportConfig(unset, { envPath });
    assert.equal(fs.readFileSync(envPath, 'utf8').includes('CTM_EGRESS_PROXY'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


// =============================================================================================
// The ONE predicate every egress site is gated
// on. `egressProxyActive()` requires BOTH the `NODE_USE_ENV_PROXY=1` switch AND a non-empty proxy
// URL, so with no active env proxy the gate is a strict no-op — the OWNER HARD REQUIREMENT (the
// same option / env / fetch bytes run unchanged).
//
// Each site's own branches live beside the module it gates: the INACTIVE/ACTIVE option pairs in
// tests/model-availability.test.js, tests/peer-transport.test.js,
// tests/reach-dialer-link-watch.test.js and tests/remote-create-push-timings.test.js;
// the real dials and the fixed spawn envs in
// tests-integration/box-peer-direct.test.js and
// tests-integration/suite-child-egress-guard.test.js.
// =============================================================================================

const egress = require('@memda/shared/network/egress-proxy');

test('egressProxyActive: the switch AND a proxy URL are both required', () => {
  const url = 'http://127.0.0.1:1';
  assert.equal(egress.egressProxyActive({}), false);
  assert.equal(egress.egressProxyActive({ NODE_USE_ENV_PROXY: '1' }), false);
  assert.equal(egress.egressProxyActive({ HTTPS_PROXY: url }), false);
  assert.equal(egress.egressProxyActive({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: url }), true);
  assert.equal(egress.egressProxyActive({ NODE_USE_ENV_PROXY: '1', https_proxy: url }), true);
  assert.equal(egress.egressProxyActive({ NODE_USE_ENV_PROXY: '1', HTTP_PROXY: url }), true);
  assert.equal(egress.egressProxyActive({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: '   ' }), false);
});
// --- The egress-proxy
// route surface (lib/api/egress.js), its auth rows, and the info-only boot check. INFORMATION ONLY:
// no test here touches the real network — the trace is a local stub injected through the module seam.
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { waitFor } = require('../../../tools/wait-for');
const egressApi = require('../lib/api/egress');
const { getHttpAuthRule } = require('../lib/auth-rules');

const TRACE_BODY = 'fl=1\nip=203.0.113.7\nloc=US\nts=0\n';
const PROXY_KEYS = ['CTM_EGRESS_PROXY', 'NODE_USE_ENV_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy'];
function stubTrace(body = TRACE_BODY) { return async () => ({ ok: true, text: async () => body }); }
async function withProxyEnv(values, fn) {
  const saved = {};
  for (const key of PROXY_KEYS) { saved[key] = process.env[key]; delete process.env[key]; }
  Object.assign(process.env, values);
  try { return await fn(); }
  finally { for (const key of PROXY_KEYS) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } }
}
function getRoot(port) { return new Promise((resolve, reject) => { http.get({ host: '127.0.0.1', port, path: '/' }, (res) => { let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve(t)); }).on('error', reject); }); }

test('route surface: four specs register, admin auth rows exist, status redacts credentials', async () => {
  egressApi.register();
  const specs = apiRouter.listRegisteredRoutes().filter((r) => r.group === 'egress').map((r) => `${r.method} ${r.spec}`).sort();
  assert.deepEqual(specs, ['GET /api/egress/status', 'POST /api/egress/check', 'POST /api/egress/detect', 'PUT /api/egress/proxy']);
  for (const [method, path, mutation] of [['GET', '/api/egress/status', false], ['POST', '/api/egress/check', true], ['POST', '/api/egress/detect', true], ['PUT', '/api/egress/proxy', true]]) {
    const rule = getHttpAuthRule(method, path);
    assert.ok(rule, `${method} ${path} has no auth rule (403 auth_rule_missing)`);
    assert.equal(rule.scope, 'admin', `${method} ${path} scope`);
    assert.equal(rule.mutation, mutation, `${method} ${path} mutation`);
  }
  assert.equal(getHttpAuthRule('POST', '/api/egress/detect').loopbackOnly, true, 'detect probes local ports -> loopback only');
  assert.equal(getHttpAuthRule('PUT', '/api/egress/proxy').loopbackOnly, true, 'the setting moves all model traffic -> loopback only');
  await withProxyEnv({ CTM_EGRESS_PROXY: 'http://user:secret@proxy.example:8080' }, () => {
    const status = egressApi.statusPayload();
    assert.equal(status.resolution.source, 'setting');
    assert.equal(status.resolution.url, 'http://user:•••@proxy.example:8080', 'the secret never leaves the server');
    assert.equal(status.check, null, 'a GET never triggers a check');
  });
  await withProxyEnv({ CTM_EGRESS_PROXY: 'direct' }, () => {
    assert.deepEqual(egressApi.statusPayload().resolution, { source: 'setting-direct', url: null });
  });
});

test('PUT writes.env atomically at 0600, direct as direct, empty removes the key, socks is refused', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-egress-api-'));
  const envPath = path.join(fs.realpathSync(dir), '.env');
  fs.writeFileSync(envPath, 'CTM_HOST=127.0.0.1\nCTM_EGRESS_PROXY=http://old.example:1\n');
  process.env.CTM_HOST = '127.0.0.1';
  egressApi.configure({ fetchImpl: stubTrace(), envPath });
  try {
    const socks = await egressApi.applyProxy('socks5://127.0.0.1:1080');
    assert.deepEqual([socks.ok, socks.status, socks.error], [false, 400, 'egress_proxy_socks_unsupported']);
    assert.equal((await egressApi.applyProxy('not-a-url')).error, 'egress_proxy_invalid');
    assert.equal((await egressApi.applyProxy('http://127.0.0.1:7890')).ok, true);
    const text = fs.readFileSync(envPath, 'utf8');
    assert.equal((text.match(/^CTM_EGRESS_PROXY=/gm) || []).length, 1, 'exactly one line');
    assert.match(text, /^CTM_EGRESS_PROXY=http:\/\/127\.0\.0\.1:7890$/m);
    assert.match(text, /^CTM_HOST=127\.0\.0\.1$/m, 'other transport keys survive the rewrite');
    assert.equal(fs.statSync(envPath).mode & 0o777, 0o600, 'the .env is mode 0600');
    await egressApi.applyProxy('direct');
    assert.match(fs.readFileSync(envPath, 'utf8'), /^CTM_EGRESS_PROXY=direct$/m);
    await egressApi.applyProxy('');
    assert.equal(fs.readFileSync(envPath, 'utf8').includes('CTM_EGRESS_PROXY'), false, 'empty removes the key');
  } finally { egressApi.configure({ envPath: null, fetchImpl: null }); delete process.env.CTM_EGRESS_PROXY; delete process.env.CTM_HOST; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a child spawned after the PUT carries the new 7 keys without a restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-egress-spawn-'));
  egressApi.configure({ fetchImpl: stubTrace(), envPath: path.join(dir, '.env') });
  try {
    await withProxyEnv({}, async () => {
      assert.equal((await egressApi.applyProxy('http://127.0.0.1:7890')).ok, true);
      // The env-builder seam every -C fixed-env spawn merges: the running process env block the PUT
      // just updated. A real stub child (env printer) is spawned with it — no restart involved.
      const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], { env: { ...process.env, ...egress.activeEgressEnv() }, encoding: 'utf8' });
      assert.equal(child.status, 0, child.stderr);
      const seen = JSON.parse(child.stdout);
      assert.equal(seen.HTTPS_PROXY, 'http://127.0.0.1:7890');
      assert.equal(seen.NODE_USE_ENV_PROXY, '1');
      assert.equal(seen.CTM_EGRESS_PROXY, 'http://127.0.0.1:7890');
    });
  } finally { egressApi.configure({ envPath: null }); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the boot check never delays listener readiness (the stub trace is still unresolved when the listener serves)', async () => {
  // The stub trace answers only when this test releases it: no sleep, no clock, no time budget — the
  // boot check simply must not be anything readiness waits on (the owner hard requirement). A stub
  // that never answers is the strictest form of "the listener was up first".
  let release;
  let dialled;
  const traceHit = new Promise((resolve) => { dialled = resolve; });
  const trace = http.createServer((_req, res) => {
    dialled();
    release = () => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(TRACE_BODY); };
  });
  await new Promise((resolve) => trace.listen(0, '127.0.0.1', resolve));
  const app = http.createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  egressApi.configure({ fetchImpl: null, traceUrl: `http://127.0.0.1:${trace.address().port}/cdn-cgi/trace` });
  try {
    const before = egressApi.statusPayload().check;
    assert.equal(egressApi.scheduleBootCheck(), true, 'the boot check is scheduled');
    assert.equal(await getRoot(app.address().port), 'ok', 'the listener served while the trace was still unresolved');
    await traceHit; // causal barrier: the boot check really dialled the stub
    assert.equal(egressApi.statusPayload().check, before, 'the boot check is still pending — readiness never waited on it');
    release();
    await waitFor(() => egressApi.statusPayload().check !== before, { label: 'the boot check resolved once its trace answered' });
    const settled = egressApi.statusPayload().check;
    assert.deepEqual([settled.ok, settled.loc, settled.via], [true, 'US', 'direct']);
  } finally { trace.close(); app.close(); }
});

test('a closed proxy port reports egress_proxy_unreachable with the host:port', async () => {
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const port = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));
  await withProxyEnv({ CTM_EGRESS_PROXY: `http://127.0.0.1:${port}` }, async () => {
    // A refused loopback connect fails immediately, so no shortened deadline is passed here: the
    // module's own production default owns the deadline.
    egressApi.configure({ fetchImpl: null, traceUrl: `http://127.0.0.1:${port}/cdn-cgi/trace` });
    const result = await egressApi.runCheck();
    assert.deepEqual([result.ok, result.error, result.via], [false, 'egress_proxy_unreachable', 'proxy']);
    assert.equal(egressApi.statusPayload().resolution.url, `http://127.0.0.1:${port}`, 'the status names the host:port');
    assert.equal(egressApi.statusPayload().check.error, 'egress_proxy_unreachable');
  });
});

test('detection proposes candidates and reports the country each one reaches', async () => {
  egressApi.configure({ detect: async () => [{ url: 'http://127.0.0.1:7890', host: '127.0.0.1', port: 7890, source: 'loopback' }], fetchImpl: stubTrace('fl=1\nip=203.0.113.9\nloc=CN\nts=0\n') });
  const candidates = await egressApi.detectCandidates();
  assert.deepEqual([candidates.length, candidates[0].url, candidates[0].ok, candidates[0].loc, candidates[0].via], [1, 'http://127.0.0.1:7890', true, 'CN', 'proxy']);
});
