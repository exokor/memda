'use strict';

// The two credential-group routes the CTM pool's `google` / `ai_keys`
// adapters (packages/ctm/lib/pool-credential-adapters.js) dial through `memdaOwnerWrite`, so a
// pool-scoped Google account / AI provider key is shared across the pool.
//
//   GET  /api/memda/pool-credentials/<group>/list     -> { group, items: [{ itemKey, label, digest }] }
//   POST /api/memda/pool-credentials/<group>/export   { itemKey }         -> { itemKey, bundle }
//   POST /api/memda/pool-credentials/<group>/import   { itemKey, bundle } -> { ok: true, itemKey }
//   POST /api/memda/pool-credentials/<group>/remove   { itemKey }         -> { ok: true, removed }
//   GET  /api/memda/pool-credentials/<group>/health   -> { group, ok, code }
//
// GROUP `google`. list/export/import/remove the gws accounts through the SAME code path the
// Integrations surface uses (`skills/_bundled/gws-workspace/setup`): `listAccounts` reads, and an
// import writes `<configDir>/accounts/<email>.json` through the one OAuth-token writer, so a later
// `GET /api/memda/gws/accounts` lists it. Item key `google:<lower(email)>`; the bundle is
// the authorized-user credential (client id/secret + refresh token) plus the OAuth client it belongs
// to. An import whose client id disagrees with THIS machine's configured client is refused
// `client_mismatch`.
//
// GROUP `ai_keys`. list/export/import/remove the `model_providers` rows through the brain's own
// `upsertModelProvider` (which seals the key under THIS machine's `keys/provider.key`, so a stored
// value always starts `v1:`) and `deleteModelProvider`. Item key `ai_keys:<provider id>`. A
// LOCAL runtime (ollama/mlx/lmstudio/llamacpp/any loopback base_url) or a CA/cert row is NEVER
// listed or exported — there is no secret to move and the row is machine-local by nature.
//
// AUTH (owner-loopback only). A request is served only when it is a loopback request carrying
// the CTM owner token `memdaOwnerWrite` sends — the exact check http/kv-pool-api.js and the on-box
// leaves use. Holding the token is never enough: CTM's generic proxy attaches it for remote callers,
// so the loopback peer is what confines this surface to the host. Every other caller gets 403
// { code: 'export_loopback_only' }. No route ever logs its body; a bundle crosses only the response.
//
// This module is NEW surface (no legacy branch in api-memda.js to delete); it is dispatched from the
// frozen `handleMemdaApi` by ONE folded line, exactly like http/kv-pool-api.js.

const path = require('path');
const fs = require('fs');
const crypto = require('node:crypto');
const { jsonResponse, readBody } = require('./api-utils');
const { hasInternalCallerProof } = require('@memda/shared/internal-caller-proof');
const { strFlag } = require('../lib/env-flags');
const { writeTokenFile0600 } = require('../lib/oauth-token-file');

const POOL_CREDENTIALS_PREFIX = '/api/memda/pool-credentials';
const GROUPS = new Set(['google', 'ai_keys']);
const VERBS = new Set(['list', 'export', 'import', 'remove', 'health']);
// The single 403 code every unproven/remote caller sees on every route.
const LOOPBACK_CODE = 'export_loopback_only';

// Provider types that are LOCAL runtimes — no API key to move, machine-local.
const LOCAL_RUNTIME_TYPES = new Set([
  'ollama', 'mlx', 'lmstudio', 'llama.cpp', 'llamacpp', 'local', 'vllm', 'text-generation-webui', 'koboldcpp',
]);

// The Memda service token these routes prove against. Injected by a test; in a real run it is the
// same MEMDA_API_TOKEN `memdaOwnerWrite` carries. An EMPTY token means no proof can ever match, so
// the gate refuses (fail-closed), exactly as the sibling on-box leaves do.
function _memdaToken(token) {
  return typeof token === 'string' ? token : strFlag('MEMDA_API_TOKEN', '');
}

function _refuse(res, code) {
  // Both spellings: the API names `code`; the repo's on-box leaves name `error`.
  jsonResponse(res, { error: code, code }, 403);
  return true;
}

function _json(res, status, payload) {
  jsonResponse(res, payload, status);
  return true;
}

// A one-way digest over a value with a local salt. Never the value itself — safe to return in a
// list response; the CTM engine keeps its OWN salt and recomputes the digest from the exported bundle.
function _digest(value) {
  const salt = strFlag('MEMDA_POOL_CRED_SALT', 'memda-pool-credentials-v1');
  return crypto.createHmac('sha256', salt).update(JSON.stringify(value === undefined ? null : value)).digest('hex');
}

function _emailItemKey(email) { return `google:${String(email).toLowerCase()}`; }

function _emailFromItemKey(itemKey) {
  const raw = String(itemKey || '');
  if (!raw.startsWith('google:')) return null;
  const email = raw.slice('google:'.length);
  // Same shape http/gws-api.js's remove route enforces: no path separators, must look like an email.
  if (!email || email.includes('/') || email.includes('\\') || email === '.' || email === '..' || !email.includes('@')) return null;
  return email;
}

function _providerItemKey(id) { return `ai_keys:${id}`; }

function _providerFromItemKey(itemKey) {
  const raw = String(itemKey || '');
  if (!raw.startsWith('ai_keys:')) return null;
  return raw.slice('ai_keys:'.length) || null;
}

// ---- google group ---------------------------------------------------------------------------------

function _gwsSetup() { return require('../skills/_bundled/gws-workspace/setup'); }

function _readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function _accountsDir(profile) { return path.join(profile.configDir, 'accounts'); }

// The profile + stored credential for an email. Mirrors setup.js's (unexported) `_findAccountProfile`:
// the per-account file first, then the active `credentials.json` that names it.
function _findGoogleAccount(email) {
  const setup = _gwsSetup();
  const profiles = typeof setup.getGwsProfiles === 'function' ? setup.getGwsProfiles() : [];
  for (const profile of profiles) {
    const file = path.join(_accountsDir(profile), `${email}.json`);
    if (fs.existsSync(file)) return { profile, file, creds: _readJson(file) };
  }
  for (const profile of profiles) {
    const file = path.join(profile.configDir, 'credentials.json');
    const active = _readJson(file);
    if (active && active._account === email) return { profile, file, creds: active };
  }
  return null;
}

// The default profile an import writes into — the active/detected one, so a later
// `GET /api/memda/gws/accounts` (which scans every profile) lists the email.
function _defaultProfile() {
  const setup = _gwsSetup();
  const profiles = typeof setup.getGwsProfiles === 'function' ? setup.getGwsProfiles() : [];
  let detected = null;
  try { detected = typeof setup.getDetectedConfig === 'function' ? setup.getDetectedConfig() : null; } catch { detected = null; }
  const id = detected && detected.profileId;
  return (id && profiles.find((p) => p.id === id))
    || profiles[0]
    || { id: 'system', label: 'gws', source: 'system', configDir: setup.GWS_CONFIG_DIR || path.join(process.env.HOME || '', '.config', 'gws') };
}

function _googleBundle(email, creds, profile) {
  const setup = _gwsSetup();
  let client = null;
  try {
    const c = typeof setup.getClientCredentials === 'function' ? setup.getClientCredentials(profile) : null;
    if (c && c.clientId) client = { client_id: c.clientId, client_secret: c.clientSecret || null, project_id: c.projectId || null };
  } catch { client = null; /* expected: an unreadable client_secret.json is "no client on this machine" */ }
  return {
    email,
    authorized_user: {
      client_id: (creds && creds.client_id) || null,
      client_secret: (creds && creds.client_secret) || null,
      refresh_token: (creds && creds.refresh_token) || null,
      access_token: (creds && creds.access_token) || null,
      token_type: (creds && creds.token_type) || 'Bearer',
      scope: (creds && creds.scope) || '',
      expires_at: (creds && creds.expires_at) || null,
    },
    client,
  };
}

function _googleList(res) {
  const setup = _gwsSetup();
  let accounts = [];
  try { accounts = typeof setup.listAccounts === 'function' ? setup.listAccounts() : []; } catch { accounts = []; }
  const items = [];
  const seen = new Set();
  for (const acct of accounts) {
    const email = acct && acct.email;
    if (!email) continue;
    const itemKey = _emailItemKey(email);
    if (seen.has(itemKey)) continue;
    seen.add(itemKey);
    const found = _findGoogleAccount(email);
    const digest = found && found.creds ? _digest(_googleBundle(email, found.creds, found.profile)) : _digest({ email });
    items.push({ itemKey, label: email, digest });
  }
  return _json(res, 200, { group: 'google', items });
}

function _googleExport(itemKey, res) {
  const email = _emailFromItemKey(itemKey);
  if (!email) return _json(res, 400, { error: 'invalid_item_key', code: 'invalid_item_key' });
  const found = _findGoogleAccount(email);
  if (!found || !found.creds) return _json(res, 404, { error: 'not_found', code: 'not_found' });
  return _json(res, 200, { itemKey, bundle: _googleBundle(email, found.creds, found.profile) });
}

function _googleImport(itemKey, bundle, res) {
  const email = _emailFromItemKey(itemKey);
  if (!email) return _json(res, 400, { error: 'invalid_item_key', code: 'invalid_item_key' });
  if (!bundle || typeof bundle !== 'object') return _json(res, 400, { error: 'invalid_bundle', code: 'invalid_bundle' });
  const au = (bundle.authorized_user && typeof bundle.authorized_user === 'object') ? bundle.authorized_user : bundle;
  const bundleClientId = (bundle.client && bundle.client.client_id) || au.client_id || null;
  const bundleClientSecret = (bundle.client && bundle.client.client_secret) || au.client_secret || null;
  if (!au.refresh_token) return _json(res, 400, { error: 'invalid_bundle', code: 'invalid_bundle' });

  const setup = _gwsSetup();
  const profile = _defaultProfile();
  let machineClient = null;
  try { machineClient = typeof setup.getClientCredentials === 'function' ? setup.getClientCredentials(profile) : null; } catch { machineClient = null; }
  // A refresh token minted for a DIFFERENT OAuth client than this machine's is refused — it
  // could never be refreshed here, so importing it would only plant a dead credential.
  if (machineClient && machineClient.clientId && bundleClientId && machineClient.clientId !== bundleClientId) {
    return _json(res, 409, { error: 'client_mismatch', code: 'client_mismatch' });
  }
  const creds = {
    type: 'authorized_user',
    client_id: bundleClientId || (machineClient && machineClient.clientId) || null,
    client_secret: bundleClientSecret || (machineClient && machineClient.clientSecret) || null,
    access_token: au.access_token || null,
    refresh_token: au.refresh_token,
    token_type: au.token_type || 'Bearer',
    scope: au.scope || '',
    expires_at: au.expires_at || (Math.floor(Date.now() / 1000) + 3600),
    _account: email,
    // A NON-SECRET marker so the machine can tell a pool-imported credential from one it
    // connected itself. `GET /api/memda/gws/accounts` echoes it per account, and the CTM own-account
    // counter (lib/pool-credential-adapters.js) excludes `provenance:'pool'`. gws ignores unknown keys.
    provenance: 'pool',
  };
  try {
    writeTokenFile0600(path.join(_accountsDir(profile), `${email}.json`), creds);
  } catch {
    return _json(res, 500, { error: 'write_failed', code: 'write_failed' });
  }
  return _json(res, 200, { ok: true, itemKey, profileId: profile.id });
}

function _googleRemove(itemKey, res) {
  const email = _emailFromItemKey(itemKey);
  if (!email) return _json(res, 400, { error: 'invalid_item_key', code: 'invalid_item_key' });
  const setup = _gwsSetup();
  let removed = false;
  try { removed = typeof setup.removeAccount === 'function' ? setup.removeAccount(email) : false; } catch { removed = false; }
  return _json(res, 200, { ok: true, itemKey, removed: !!removed });
}

function _googleHealth(res) {
  const setup = _gwsSetup();
  let client = null;
  try { client = typeof setup.getClientCredentials === 'function' ? setup.getClientCredentials(_defaultProfile()) : null; } catch { client = null; }
  return _json(res, 200, { group: 'google', ok: !!client, code: client ? 'ready' : 'no_client' });
}

// ---- ai_keys group --------------------------------------------------------------------------------

function _brain() { return require('../brain'); }

// The rows an API-key group cares about: identity + presence booleans. The sealed key itself is never
// selected here (mirrors brain/models.js `listKeyedProviderIds`).
function _aiProviderRows(brain) {
  const api = brain || _brain();
  const db = typeof api.getDb === 'function' ? api.getDb() : null;
  if (!db || typeof db.prepare !== 'function') return null;
  try {
    return db.prepare(
      "SELECT id, name, type, base_url, auth_method, "
      + "(api_key_encrypted IS NOT NULL AND api_key_encrypted <> '') AS has_key, "
      + "(ca_cert_pem IS NOT NULL AND ca_cert_pem <> '') AS has_ca "
      + 'FROM model_providers'
    ).all() || [];
  } catch { return null; }
}

// A local runtime (by type or a loopback base_url) or a CA/cert row is machine-local — never
// listed, never exported, never imported.
function _isLocalRuntime(row) {
  const type = String((row && row.type) || '').toLowerCase();
  if (LOCAL_RUNTIME_TYPES.has(type)) return true;
  const base = String((row && (row.base_url || row.baseUrl)) || '').toLowerCase();
  if (!base) return false;
  try {
    const host = new URL(base).hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '::1' || host === '[::1]' || host.endsWith('.localhost')) return true;
  } catch {
    // expected: a non-URL base_url (e.g. a bare host:port) falls to the string form below
    if (/(^|\/\/)(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:|\/|$)/.test(base)) return true;
  }
  return false;
}

function _exportableProvider(row) {
  return !!row && !_isLocalRuntime(row) && !(row.has_ca === 1 || row.has_ca === true);
}

function _aiKeysList(res, brain) {
  const rows = _aiProviderRows(brain);
  if (rows === null) return _json(res, 503, { error: 'store_unavailable', code: 'store_unavailable' });
  const items = rows.filter(_exportableProvider).map((row) => ({
    itemKey: _providerItemKey(row.id),
    label: row.name || row.id,
    digest: _digest({ id: row.id, type: row.type, base_url: row.base_url || null, auth_method: row.auth_method || null }),
  }));
  return _json(res, 200, { group: 'ai_keys', items });
}

function _aiKeysExport(itemKey, res, brain) {
  const id = _providerFromItemKey(itemKey);
  if (!id) return _json(res, 400, { error: 'invalid_item_key', code: 'invalid_item_key' });
  const rows = _aiProviderRows(brain);
  const row = rows ? rows.find((r) => r && r.id === id) : null;
  if (!row) return _json(res, 404, { error: 'not_found', code: 'not_found' });
  if (!_exportableProvider(row)) return _json(res, 404, { error: 'not_exportable', code: 'not_exportable' });
  const api = brain || _brain();
  let full = null;
  try { full = typeof api.getModelProvider === 'function' ? api.getModelProvider(id) : null; } catch { full = null; }
  if (!full) return _json(res, 404, { error: 'not_found', code: 'not_found' });
  // `api_key_encrypted` is OPENED to plaintext by getModelProvider — the bundle carries the secret in
  // the clear (this surface is loopback+proof only and never logs it).
  const bundle = {
    id: full.id,
    type: full.type,
    name: full.name,
    base_url: full.base_url || null,
    auth_method: full.auth_method || null,
    api_key: full.api_key_encrypted || null,
  };
  return _json(res, 200, { itemKey, bundle });
}

function _aiKeysImport(itemKey, bundle, res, brain) {
  const id = _providerFromItemKey(itemKey);
  if (!id) return _json(res, 400, { error: 'invalid_item_key', code: 'invalid_item_key' });
  if (!bundle || typeof bundle !== 'object') return _json(res, 400, { error: 'invalid_bundle', code: 'invalid_bundle' });
  const type = bundle.type || null;
  if (!type) return _json(res, 400, { error: 'invalid_bundle', code: 'invalid_bundle' });
  if (_isLocalRuntime({ type, base_url: bundle.base_url })) return _json(res, 400, { error: 'not_importable', code: 'not_importable' });
  const api = brain || _brain();
  try {
    // upsertModelProvider seals the plaintext key under THIS machine's key, so the stored
    // value always starts `v1:` and keys/provider.key bytes are never touched.
    api.upsertModelProvider({
      id,
      name: bundle.name || id,
      type,
      baseUrl: bundle.base_url || null,
      apiKeyEncrypted: bundle.api_key || null,
      authMethod: bundle.auth_method || null,
    });
  } catch {
    return _json(res, 400, { error: 'import_failed', code: 'import_failed' });
  }
  return _json(res, 200, { ok: true, itemKey });
}

function _aiKeysRemove(itemKey, res, brain) {
  const id = _providerFromItemKey(itemKey);
  if (!id) return _json(res, 400, { error: 'invalid_item_key', code: 'invalid_item_key' });
  const api = brain || _brain();
  let changes = 0;
  try { changes = typeof api.deleteModelProvider === 'function' ? api.deleteModelProvider(id) : 0; } catch { changes = 0; }
  return _json(res, 200, { ok: true, itemKey, removed: !!changes });
}

function _aiKeysHealth(res, brain) {
  const rows = _aiProviderRows(brain);
  if (rows === null) return _json(res, 200, { group: 'ai_keys', ok: false, code: 'store_unavailable' });
  return _json(res, 200, { group: 'ai_keys', ok: true, code: 'ready' });
}

// ---- dispatch -------------------------------------------------------------------------------------

function _parseRoute(pathname) {
  if (!pathname.startsWith(`${POOL_CREDENTIALS_PREFIX}/`)) return null;
  const rest = pathname.slice(POOL_CREDENTIALS_PREFIX.length + 1);
  const slash = rest.indexOf('/');
  if (slash < 0) return null;
  const group = rest.slice(0, slash);
  const verb = rest.slice(slash + 1);
  if (!GROUPS.has(group) || !VERBS.has(verb)) return null;
  return { group, verb };
}

function handlePoolCredentialsApi(req, res, url, { isLoopbackRequest, token, brainApi } = {}) {
  const route = _parseRoute(url.pathname);
  if (!route) return false; // not this family
  const method = req.method;
  const isRead = route.verb === 'list' || route.verb === 'health';
  if (isRead ? method !== 'GET' : method !== 'POST') return false;

  // Owner loopback + internal caller proof on EVERY route.
  if (typeof isLoopbackRequest !== 'function' || !isLoopbackRequest(req)) return _refuse(res, LOOPBACK_CODE);
  if (!hasInternalCallerProof(req, _memdaToken(token))) return _refuse(res, LOOPBACK_CODE);

  const isGoogle = route.group === 'google';
  if (route.verb === 'health') return isGoogle ? _googleHealth(res) : _aiKeysHealth(res, brainApi);
  if (route.verb === 'list') return isGoogle ? _googleList(res) : _aiKeysList(res, brainApi);

  // export / import / remove read a body (never logged).
  readBody(req, { maxBytes: 512 * 1024 })
    .then((body) => {
      const itemKey = body && (body.itemKey || body.item_key);
      if (route.verb === 'export') return isGoogle ? _googleExport(itemKey, res) : _aiKeysExport(itemKey, res, brainApi);
      if (route.verb === 'remove') return isGoogle ? _googleRemove(itemKey, res) : _aiKeysRemove(itemKey, res, brainApi);
      const bundle = body && body.bundle;
      return isGoogle ? _googleImport(itemKey, bundle, res) : _aiKeysImport(itemKey, bundle, res, brainApi);
    })
    .catch(() => jsonResponse(res, { error: 'invalid_json', code: 'invalid_json' }, 400));
  return true;
}

module.exports = { handlePoolCredentialsApi, POOL_CREDENTIALS_PREFIX };
