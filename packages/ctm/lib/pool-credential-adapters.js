'use strict';

// The CTM half of the two credential groups the pool engine (lib/pool-credentials.js) captures and
// applies, plus the MACHINE-ONLY status rows the owner status route shows.
//
// SHAPE. createPoolCredentialAdapters({ memdaOwnerWrite }) -> { google, ai_keys }. Each group is the
// face the engine calls:
//   list()                    -> [{ itemKey, label, digest }]   (GET  <prefix>/<group>/list)
//   export(itemKey)           -> bundle | undefined             (POST <prefix>/<group>/export)
//   import(itemKey, bundle)   -> throws on refusal             (POST <prefix>/<group>/import)
//   remove(itemKey)           -> void                          (POST <prefix>/<group>/remove)
//   health()                  -> { ok, code }                  (GET  <prefix>/<group>/health)
//
// `memdaOwnerWrite` is the SAME owner-loopback helper lib/pool-config-adapters.js uses
// (server/parts/02-get-memda.js): it throws `Object.assign(new Error(msg), { status, upstream })` on
// any non-2xx, and `upstream.code`/`upstream.error` carry the Memda route's own refusal code.
//
// REFUSAL SEMANTICS (copying lib/pool-config-adapters.js's memdaKv adapter). A 4xx is the writer's
// OWN refusal — the upstream code (e.g. `client_mismatch`) is what the engine records as
// `apply_refused:<code>` — so `import` rethrows it with that code attached. A 5xx / unreachable /
// unusable answer is "not now", recorded as `import_unavailable` (the engine refuses that pass and a
// later sweep retries). `export` never throws: an unexportable item returns `undefined`, which the
// engine's capture skips (its own `_exportItem` contract). No adapter ever logs a bundle.
//
// MACHINE-ONLY STATUS. createMachineOnlyStatus({ memdaOwnerWrite, probes }) aggregates
// one row per machine-local sign-in surface — Claude CLI, Codex, GitHub, Slack, iMessage — each with a
// NON-EMPTY code (signed_in | signed_out | not_installed | unknown). Probes are cheap, READ-ONLY and
// never read a secret value: file/binary presence and the existing health facts (the coding-agent
// login probe; `/api/memda/github/accounts`; `/api/memda/slack/status`; the gws accounts route's
// `macosNative.messages` mirror fact). `probes` is injectable so the aggregator is unit-testable with
// no server, no port and no real tool. `rows()` is the SYNC reader the engine's sync status()/snapshot()
// use; `refresh()` recomputes the cache.

const PREFIX = '/api/memda/pool-credentials';

// The five machine-local sign-in surfaces in a stable display order.
const MACHINE_ONLY_PROVIDERS = Object.freeze(['claude_cli', 'codex', 'github', 'slack', 'imessage']);

function _upstreamCode(error) {
  const upstream = error && error.upstream;
  return (upstream && (upstream.code || upstream.error)) || (error && error.code) || '';
}

// One credential group's adapter — the face the engine calls.
function _createGroupAdapter({ memdaOwnerWrite, group }) {
  async function list() {
    const res = await memdaOwnerWrite(`${PREFIX}/${group}/list`, { method: 'GET' });
    const items = res && Array.isArray(res.items) ? res.items : [];
    return items.filter((item) => item && typeof item.itemKey === 'string' && item.itemKey);
  }

  async function exportItem(itemKey) {
    let res;
    try {
      res = await memdaOwnerWrite(`${PREFIX}/${group}/export`, { method: 'POST', body: { itemKey } });
    } catch {
      return undefined; // expected: a refused / unreachable item is skipped this pass (engine _exportItem)
    }
    return res && Object.prototype.hasOwnProperty.call(res, 'bundle') ? res.bundle : undefined;
  }

  async function importItem(itemKey, bundle) {
    try {
      await memdaOwnerWrite(`${PREFIX}/${group}/import`, { method: 'POST', body: { itemKey, bundle } });
    } catch (error) {
      const status = Number(error && error.status) || 0;
      // 4xx → the writer's own refusal, carrying its code; 5xx/none → "not now", retry next sweep.
      const code = (status >= 400 && status < 500) ? (_upstreamCode(error) || 'import_refused') : 'import_unavailable';
      throw Object.assign(new Error(`pool-credentials: ${group} import refused (${code})`), { code });
    }
  }

  async function remove(itemKey) {
    await memdaOwnerWrite(`${PREFIX}/${group}/remove`, { method: 'POST', body: { itemKey } });
  }

  async function health() {
    try {
      const res = await memdaOwnerWrite(`${PREFIX}/${group}/health`, { method: 'GET' });
      return { ok: !!(res && res.ok), code: (res && res.code) || 'ok' };
    } catch (error) {
      return { ok: false, code: _upstreamCode(error) || 'unreachable' };
    }
  }

  return { list, export: exportItem, import: importItem, remove, health };
}

function createPoolCredentialAdapters({ memdaOwnerWrite } = {}) {
  return {
    google: _createGroupAdapter({ memdaOwnerWrite, group: 'google' }),
    ai_keys: _createGroupAdapter({ memdaOwnerWrite, group: 'ai_keys' }),
  };
}

// ---- machine-only status probes ----------------------------------------------------

// The coding-agent login probe's status -> a machine-only code. `cli_missing` is "not installed";
// a null signedIn (an unprivileged instance, a timeout) is "unknown", never a false "signed out".
function _probeCode(status) {
  if (!status || typeof status !== 'object') return 'unknown';
  if (status.reason === 'cli_missing') return 'not_installed';
  if (status.signedIn === true) return 'signed_in';
  if (status.signedIn === false) return 'signed_out';
  return 'unknown';
}

function _codingAgentProbe(agentId, provider) {
  return async () => {
    try {
      const status = await require('./coding-agent-auth').probeAccount(agentId);
      return { provider, code: _probeCode(status), detail: (status && status.reason) || '' };
    } catch {
      return { provider, code: 'unknown' }; // expected: a probe that throws is "unknown", never a fake state
    }
  };
}

function _githubProbe(memdaOwnerWrite) {
  return async () => {
    try {
      const res = await memdaOwnerWrite('/api/memda/github/accounts', { method: 'GET' });
      const list = Array.isArray(res) ? res : (res && Array.isArray(res.accounts) ? res.accounts : null);
      if (!list) return { provider: 'github', code: 'unknown' };
      return { provider: 'github', code: list.length > 0 ? 'signed_in' : 'signed_out' };
    } catch {
      return { provider: 'github', code: 'unknown' };
    }
  };
}

function _slackProbe(memdaOwnerWrite) {
  return async () => {
    try {
      const res = await memdaOwnerWrite('/api/memda/slack/status', { method: 'GET' });
      const data = res && res.data ? res.data : res;
      if (!data || typeof data.authenticated !== 'boolean') return { provider: 'slack', code: 'unknown' };
      return { provider: 'slack', code: data.authenticated ? 'signed_in' : 'signed_out' };
    } catch {
      return { provider: 'slack', code: 'unknown' };
    }
  };
}

// The iMessage mirror fact rides the gws accounts route's `macosNative.messages` block (never opens
// chat.db). No db → `not_installed`; db present without full disk access →
// `needs_permission`; db present with access → `signed_in`; a missing block → `unknown`.
function _imessageProbe(memdaOwnerWrite) {
  return async () => {
    try {
      const res = await memdaOwnerWrite('/api/memda/gws/accounts', { method: 'GET' });
      const messages = res && res.macosNative && res.macosNative.messages;
      if (!messages) return { provider: 'imessage', code: 'unknown' };
      if (messages.dbPresent === false) return { provider: 'imessage', code: 'not_installed' };
      if (messages.fullDiskAccess === false) return { provider: 'imessage', code: 'needs_permission', detail: 'no_full_disk_access' };
      return { provider: 'imessage', code: 'signed_in' };
    } catch {
      return { provider: 'imessage', code: 'unknown' };
    }
  };
}

function createMachineOnlyStatus({ memdaOwnerWrite, probes = {} } = {}) {
  const defaults = {
    claude_cli: _codingAgentProbe('claude-code', 'claude_cli'),
    codex: _codingAgentProbe('codex', 'codex'),
    github: _githubProbe(memdaOwnerWrite),
    slack: _slackProbe(memdaOwnerWrite),
    imessage: _imessageProbe(memdaOwnerWrite),
  };
  const all = { ...defaults, ...probes };
  // The cached rows; read SYNCHRONOUSLY by the pool engine's status()/snapshot().
  let cache = [];

  async function collect() {
    const rows = [];
    for (const provider of MACHINE_ONLY_PROVIDERS) {
      const probe = all[provider];
      if (typeof probe !== 'function') { rows.push({ provider, code: 'unknown', detail: '' }); continue; }
      try {
        const row = await probe();
        rows.push({ provider, code: (row && row.code) || 'unknown', detail: (row && row.detail) || '' });
      } catch {
        rows.push({ provider, code: 'unknown', detail: '' }); // expected: a throwing probe is "unknown"
      }
    }
    cache = rows;
    return rows;
  }

  return { collect, refresh: collect, rows: () => cache, providers: MACHINE_ONLY_PROVIDERS.slice() };
}

// ---- own-account count --------
//
// A machine's Google state comes from THAT machine's own account list, never from the hub's pool
// item count. This READ-ONLY probe reads the gws accounts route and counts the accounts this machine
// holds ITSELF: `google` = usable own accounts, `googleReauth` = own accounts that need reconnecting.
// A pool-imported account (`provenance:'pool'`, written by packages/agent/http/pool-credentials-api.js) is NOT
// an own account, so it is excluded from both — the whole point is that a machine using a
// shared credential never claims to hold one. Returns nulls (the `unknown` word) on any error, a
// non-array answer, or a pre-collect read. NOT a MACHINE_ONLY_PROVIDER: Google is a share GROUP, not a
// per-machine status row.
function createOwnAccountCounter({ memdaOwnerWrite } = {}) {
  let cache = { google: null, googleReauth: null };

  async function collect() {
    try {
      const res = await memdaOwnerWrite('/api/memda/gws/accounts', { method: 'GET' });
      const accounts = res && Array.isArray(res.accounts) ? res.accounts : null;
      if (!accounts) { cache = { google: null, googleReauth: null }; return cache; }
      let google = 0;
      let googleReauth = 0;
      for (const acct of accounts) {
        if (!acct || typeof acct !== 'object') continue;
        if (acct.provenance === 'pool') continue; // a shared copy, never an own account
        if (acct.reauthRequired === true) googleReauth += 1;
        else if (acct.tokenValid === true) google += 1;
      }
      cache = { google, googleReauth };
      return cache;
    } catch {
      cache = { google: null, googleReauth: null }; // expected: an unreachable/refusing read is `unknown`
      return cache;
    }
  }

  return { collect, read: () => cache };
}

module.exports = {
  createPoolCredentialAdapters,
  createMachineOnlyStatus,
  createOwnAccountCounter,
  MACHINE_ONLY_PROVIDERS,
};
