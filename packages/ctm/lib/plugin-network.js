'use strict';

// The CTM host adapter
// behind `api.network` — https-origin ownership and public-URL providers.
//
// ADMISSION IS REAL, NOT REMEMBERED. A plugin's origin is admitted by core (published through
// `serverConfig.override('CTM_ALLOWED_ORIGINS', ...)`, the one write path for that name) and it
// survives a restart through an owner ledger: `<ctmDataDir>/plugin-origins.json`, 0600, written
// atomically and serialized so two concurrent mutations can never interleave.
//
// WHO OWNS WHAT IS THE POINT. Every row is keyed `plugin:<id>`; the operator's own entries are the
// EXPLICIT BASE — read from `CTM_ALLOWED_ORIGINS` as configured, never validated away, never
// claimed by a plugin, and never removed by a release. So `releaseOrigin` drops exactly one owner
// and a legacy origin the core auto-wrote in the past stays where the operator put it: this
// module does not infer ownership from what happens to be in the environment.
//
// THE LEDGER IS NOT ADMISSION. A row proves a plugin once declared an origin; it does NOT re-admit
// it at boot. Admission comes from the EXPLICIT BASE plus the origins plugins registered in THIS
// process, so a plugin that was removed or left disabled is never re-admitted from its own row —
// it must register again (which is what an enabled ingress does on every boot).
//
// Boot wiring (core, not this file): lib/plugin-host-runtime.js#install() creates one adapter with
// this instance's data dir + `lib/server-config`, and installs it before loadPlugins().

const fsPromises = require('node:fs').promises;
const { strFlag } = require('./env-flags');
const path = require('node:path');

const {
  registerPublicUrlProvider: registerProvider,
  unregisterPublicUrlProvider: unregisterProvider,
} = require('./public-urls');

const LEDGER_FILE = 'plugin-origins.json';
const LEDGER_SCHEMA = 1;
const OWNER_EXPLICIT = 'explicit';

function _pluginOwnerKey(pluginId) {
  return `plugin:${String(pluginId)}`;
}

/** Bare `https://host[:port]` only — no credentials, path, query or fragment. '' when invalid. */
function normalizeBareHttpsOrigin(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  let url = null;
  try {
    url = new URL(value.trim());
  } catch {
    return '';
  }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) return '';
  return url.origin;
}

function _invalidOrigin(origin) {
  const error = new Error(`invalid plugin origin "${String(origin)}" (want a bare "https://host" origin)`);
  error.code = 'plugin_origin_invalid';
  return error;
}

function _ownersFromRows(rows) {
  const map = new Map();
  for (const [origin, owners] of Object.entries(rows || {})) {
    if (!Array.isArray(owners)) continue;
    const set = new Set(owners.filter((o) => typeof o === 'string' && o));
    if (set.size) map.set(origin, set);
  }
  return map;
}

function _rowsFromOwners(map) {
  const rows = {};
  for (const [origin, owners] of map) rows[origin] = [...owners].sort();
  return rows;
}

function _addOwner(map, origin, key) {
  const next = new Map(map);
  const owners = new Set(next.get(origin) || []);
  owners.add(key);
  next.set(origin, owners);
  return next;
}

function _removeOwner(map, origin, key) {
  const next = new Map(map);
  const owners = new Set(next.get(origin) || []);
  owners.delete(key);
  if (owners.size) next.set(origin, owners);
  else next.delete(origin);
  return next;
}

/**
 * One origin-ownership adapter. `dataDir` roots the ledger; `serverConfig` is core's write seam for
 * `CTM_ALLOWED_ORIGINS` (absent in a unit test, in which case admission is only tracked in memory).
 */
function createAdapter({ dataDir, serverConfig = null, fsImpl = fsPromises, logger = console } = {}) {
  const ledgerPath = path.join(String(dataDir || '.') , LEDGER_FILE);
  const _extraExplicit = new Set(); // operator declarations made at runtime (never plugin-owned)
  const _active = new Map(); // origin -> Set<ownerKey>: plugins registered in THIS process
  let _ledger = new Map(); // durable rows (informational; never an admission source on its own)
  let _loadPromise = null; // the one in-flight read; a mutation awaits it before taking effect
  let _queue = Promise.resolve();
  let _explicitBase = null; // captured from the config BEFORE our first publish (never our own overlay)
  let _lastPublished = null; // exactly what this adapter last wrote, so an external edit is detectable

  /**
   * The configured value, through core's own read seam — never a raw `process.env` read (CTM_ALLOWED_ORIGINS
   * is a registered flag, so `strFlag` is the sanctioned accessor when no server-config is injected).
   */
  function _readConfigRaw() {
    if (serverConfig && typeof serverConfig.get === 'function') return serverConfig.get('CTM_ALLOWED_ORIGINS');
    return strFlag('CTM_ALLOWED_ORIGINS', '');
  }

  function _parseList(text) {
    return String(text == null ? '' : text).split(',').map((entry) => entry.trim()).filter(Boolean);
  }

  function _entryKey(entry) {
    return normalizeBareHttpsOrigin(entry) || String(entry);
  }

  /**
   * The operator's own entries, verbatim (an http/loopback entry here is not "invalid").
   *
   * CAPTURED ONCE, before this adapter publishes anything — and never re-ingested from our own
   * overlay. `serverConfig.override` writes the value this module just produced back into the store
   * `get()` reads (and into process.env), so re-reading it on every publish would re-import every
   * origin we ever admitted and a `releaseOrigin` could never take effect (a released origin stayed
   * in CTM_ALLOWED_ORIGINS forever).
   *
   * A DELIBERATE EXTERNAL EDIT is still honoured: when the raw value differs from what we wrote, the
   * DIFFERENCE is applied to the captured base, so an operator addition/removal lands without
   * re-importing our own overlay. Programmatic edits have their own seam
   * (`markExplicitOrigin`/`unmarkExplicitOrigin`).
   */
  function explicitBase() {
    const text = (() => {
      const raw = _readConfigRaw();
      return typeof raw === 'string' ? raw : null;
    })();
    if (_explicitBase === null) {
      _explicitBase = _parseList(text);
      _lastPublished = text;
    } else if (text !== null && text !== _lastPublished) {
      // The seam holds something we did not write: take it as the operator's new base, minus the
      // overlay WE are currently responsible for (the active plugin-owned origins). Subtracting by
      // ownership — never by a string diff against a remembered value — is what makes a released
      // origin impossible to resurrect, however the external edit was spelled.
      const overlay = new Set([..._active.keys()].map(_entryKey));
      _explicitBase = _parseList(text).filter((entry) => !overlay.has(_entryKey(entry)));
      _lastPublished = text;
    }
    const out = [..._explicitBase];
    for (const extra of _extraExplicit) out.push(extra);
    return out;
  }

  /** What core admits: the explicit base plus every origin a plugin registered in this process. */
  function admittedOrigins() {
    const out = [];
    const seen = new Set();
    const push = (value) => {
      const key = normalizeBareHttpsOrigin(value) || String(value);
      if (!key || seen.has(key)) return;
      seen.add(key);
      out.push(value);
    };
    for (const entry of explicitBase()) push(entry);
    for (const origin of _active.keys()) push(origin);
    return out;
  }

  /**
   * Publish the admitted set through core's ONE env write path. The value is the operator's own
   * entries plus plugin-owned origins; a plugin origin is never recorded as an explicit entry, and
   * nothing here writes a .env file — `override` is the in-process seam the rest of core reads.
   */
  function publish({ force = false } = {}) {
    if (!serverConfig || typeof serverConfig.override !== 'function') return false;
    const value = admittedOrigins().join(',');
    if (!force && value === _lastPublished) return false;
    try {
      serverConfig.override('CTM_ALLOWED_ORIGINS', value, 'explicit origins plus plugin-owned origins');
      _lastPublished = value;
      return true;
    } catch (error) {
      logger.warn(`[plugin-network] could not publish CTM_ALLOWED_ORIGINS: ${error.message}`);
      return false;
    }
  }

  /**
   * Read the durable rows ONCE (async, so nothing on the boot path blocks on the filesystem), cache
   * them, and report an unreadable/unsupported ledger instead of throwing: a row is information, and
   * a mutation awaits this before it takes effect. Never admits anything on its own.
   */
  async function loadLedger() {
    if (!_loadPromise) _loadPromise = _load();
    return _loadPromise;
  }

  async function _load() {
    try {
      const parsed = JSON.parse(await fsImpl.readFile(ledgerPath, 'utf8'));
      if (parsed && parsed.schema === LEDGER_SCHEMA) _ledger = _ownersFromRows(parsed.owners);
      else logger.warn(`[plugin-network] ignoring ${ledgerPath}: unsupported schema`);
    } catch (error) {
      if (error && error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        logger.warn(`[plugin-network] ignoring unreadable ${ledgerPath}: ${error.message}`);
      }
    }
    return _ledger;
  }

  async function _persistLedger(map) {
    const body = `${JSON.stringify({ schema: LEDGER_SCHEMA, owners: _rowsFromOwners(map) }, null, 2)}\n`;
    const dir = path.dirname(ledgerPath);
    const tmp = path.join(dir, `.${LEDGER_FILE}.${process.pid}.${Date.now()}.tmp`);
    await fsImpl.mkdir(dir, { recursive: true, mode: 0o700 });
    await fsImpl.writeFile(tmp, body, { mode: 0o600 });
    // writeFile's mode is masked by umask, so 0600 is re-asserted. A failure here is NOT ignored:
    // persisting an owner ledger whose mode we could not pin would hand origin ownership to the file
    // system's defaults, so the mutation is refused (the caller rejects and nothing is admitted).
    await fsImpl.chmod(tmp, 0o600);
    await fsImpl.rename(tmp, ledgerPath);
  }

  /** Serialize ledger mutations: each one reads the committed state, writes, then takes effect. */
  function _serialize(fn) {
    const run = _queue.then(fn, fn);
    _queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Adapter contract: record one plugin's ownership, durably, then admit it. */
  function allowOrigin(pluginId, origin) {
    const normalized = normalizeBareHttpsOrigin(origin);
    if (!normalized) return Promise.reject(_invalidOrigin(origin));
    return _serialize(async () => {
      await loadLedger();
      const next = _addOwner(_ledger, normalized, _pluginOwnerKey(pluginId));
      await _persistLedger(next); // durable BEFORE the effective change; a throw here rejects and admits nothing
      _ledger = next;
      _active.set(normalized, new Set(_active.get(normalized) || []).add(_pluginOwnerKey(pluginId)));
      publish();
      return undefined;
    });
  }

  /** Adapter contract: drop THIS plugin's ownership — and only its own — durably, then un-admit it. */
  function releaseOrigin(pluginId, origin) {
    const normalized = normalizeBareHttpsOrigin(origin);
    if (!normalized) return Promise.reject(_invalidOrigin(origin));
    return _serialize(async () => {
      await loadLedger();
      const key = _pluginOwnerKey(pluginId);
      const next = _removeOwner(_ledger, normalized, key);
      await _persistLedger(next);
      _ledger = next;
      const owners = new Set(_active.get(normalized) || []);
      owners.delete(key);
      if (owners.size) _active.set(normalized, owners);
      else _active.delete(normalized);
      publish();
      return undefined;
    });
  }

  /** Adapter contract: register a public-URL provider under this plugin's own name. */
  function registerPublicUrlProvider(pluginId, id, provider) {
    const name = `plugin:${String(pluginId)}:${String(id)}`;
    registerProvider(name, provider);
    return name;
  }

  /** Adapter contract: withdraw only this plugin's provider (its own URL only). */
  function unregisterPublicUrlProvider(pluginId, id) {
    return unregisterProvider(`plugin:${String(pluginId)}:${String(id)}`);
  }

  /** The operator's own declaration — an owner no plugin release can ever remove. */
  function markExplicitOrigin(origin) {
    const value = String(origin || '').trim();
    if (!value) throw _invalidOrigin(origin);
    _extraExplicit.add(value);
    publish({ force: true });
    return value;
  }

  function unmarkExplicitOrigin(origin) {
    const removed = _extraExplicit.delete(String(origin || '').trim());
    if (removed) publish({ force: true });
    return removed;
  }

  /** Every origin a plugin owns in THIS process and core therefore admits. */
  function listAllowedOrigins() {
    return [..._active.keys()].sort();
  }

  /** The active owner keys of one origin, sorted: `['plugin:relay']`. */
  function listOriginOwners(origin) {
    const owners = _active.get(normalizeBareHttpsOrigin(origin));
    return owners ? [...owners].sort() : [];
  }

  /** The DURABLE owner keys of one origin, from the cache the awaited load populated. */
  function listLedgerOwners(origin) {
    const owners = _ledger.get(normalizeBareHttpsOrigin(origin));
    return owners ? [...owners].sort() : [];
  }

  /** Whether core currently admits this origin (operator base or a live plugin registration). */
  function isOriginAllowed(origin) {
    const key = normalizeBareHttpsOrigin(origin) || String(origin || '');
    return admittedOrigins().some((entry) => (normalizeBareHttpsOrigin(entry) || String(entry)) === key);
  }

  function resetForTests() {
    _extraExplicit.clear();
    _active.clear();
    _ledger = new Map();
    _loadPromise = null;
    _queue = Promise.resolve();
    _explicitBase = null;
    _lastPublished = null;
  }

  return {
    // api.network adapter (setHostAdapters({ network: ... }))
    allowOrigin,
    releaseOrigin,
    registerPublicUrlProvider,
    unregisterPublicUrlProvider,
    // operator path + readers
    markExplicitOrigin,
    unmarkExplicitOrigin,
    loadLedger,
    ledgerPath,
    admittedOrigins,
    publish,
    listAllowedOrigins,
    listOriginOwners,
    listLedgerOwners,
    isOriginAllowed,
    resetForTests,
  };
}

// ── process-wide default adapter ───────────────────────────────────────────
// Kept for the core sites and tests that call the module directly; boot uses createAdapter() (via
// lib/plugin-host-runtime.js) so the data dir and server-config seam are explicit.
let _default = null;

function _defaultAdapter() {
  if (!_default) {
    _default = createAdapter({
      dataDir: require('./data-dir').getDataDir(),
      serverConfig: require('./server-config'),
    });
  }
  return _default;
}

function resetPluginNetworkForTests() {
  if (_default) _default.resetForTests();
  _default = null;
}

module.exports = {
  createAdapter,
  normalizeBareHttpsOrigin,
  resetPluginNetworkForTests,
  allowOrigin: (...args) => _defaultAdapter().allowOrigin(...args),
  releaseOrigin: (...args) => _defaultAdapter().releaseOrigin(...args),
  registerPublicUrlProvider: (...args) => _defaultAdapter().registerPublicUrlProvider(...args),
  unregisterPublicUrlProvider: (...args) => _defaultAdapter().unregisterPublicUrlProvider(...args),
  markExplicitOrigin: (...args) => _defaultAdapter().markExplicitOrigin(...args),
  unmarkExplicitOrigin: (...args) => _defaultAdapter().unmarkExplicitOrigin(...args),
  listAllowedOrigins: (...args) => _defaultAdapter().listAllowedOrigins(...args),
  listOriginOwners: (...args) => _defaultAdapter().listOriginOwners(...args),
  listLedgerOwners: (...args) => _defaultAdapter().listLedgerOwners(...args),
  isOriginAllowed: (...args) => _defaultAdapter().isOriginAllowed(...args),
  admittedOrigins: (...args) => _defaultAdapter().admittedOrigins(...args),
};
