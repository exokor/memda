'use strict';

// THIS box's plugin report — the plugin inventory
// it actually loaded (CTM and Memda), a hash of its configured plugin specs, and the engine pins it
// can name. A peer box reads this through `machine.state`, and the CTM local route serves the same
// value, so the two surfaces can never disagree about what this box has.
//
//   { plugins: { ctm: Inventory, memda: Inventory | null, configHash: string, pins: [{ id, spec }],
//                pendingRestart: boolean, reconcile: ReconcileSummary | null },
//     errors: { plugins_memda?: 'timeout' | 'unreachable' | 'bad_response' } }
//
// `pendingRestart` and `reconcile` are the box's reconcile state — read from the
// process runtime (`./runtime.js` sharedRuntime()) when one was published, and `false`/`null` when
// none was (a bare harness, an early boot). `drift.js` folds them into the pool's `pendingRestart`
// and `reconcile` cells; the fields are additive, so a consumer that ignores them reads the same
// report as before.
//
// An Inventory record is `id` + `name`/`version`/`commit`/`dirty`/`status`/`source` and carries
// NO filesystem path (`packages/shared/plugin-host/inventory.js` deletes it). Every host is
// reported — `memda` is null (with `errors.plugins_memda`) only when Memda's loopback route does not
// answer within 1500 ms. `pins` is the `[{ id, spec }]` map the "adopt" path reads, and a pin
// is included ONLY when its spec is pinned (passes `checkGitPin`) or is `name@exact-semver`, and
// never when it carries URL userinfo (a credential never enters the register).
//
// ALL FOUR dependencies are injectable, so the unit test needs no network and no real config. The
// defaults are the production wiring: the process-singleton plugin host, CTM's loopback Memda client
// (`lib/memda-client.js` — the same authenticated transport every other loopback call uses), the
// engine's own manifest reader, and the host's own config reader. The collector NEVER throws: a
// broken dependency degrades to an empty/omitted field, never a failed `machine.state`.

const crypto = require('node:crypto');

const { checkGitPin } = require('@memda/shared/plugin-install/git-pin');
const { sharedRuntime } = require('./runtime');

// Memda's loopback inventory route and the deadline a report waits for it.
const MEMDA_INVENTORY_PATH = '/api/memda/plugins/inventory';
const DEFAULT_TIMEOUT_MS = 1500;

// The code vocabulary for a `memda: null` report — a timeout, a transport that never
// connected, or an answer that was not an Inventory at all.
const MEMDA_TIMEOUT = 'timeout';
const MEMDA_UNREACHABLE = 'unreachable';
const MEMDA_BAD_RESPONSE = 'bad_response';

// A credential never enters the report. The same `scheme://user:pass@host` userinfo shape
// `lib/plugin-parity/expected.js` refuses; kept in step with it by the shared rule.
const URL_USERINFO_RE = /:\/\/[^/?#@\s]*@/;
// An exact, immutable npm version (`name@1.2.3`, scoped or not) — a pin. A range, dist-tag or `*`
// is a moving target and is not one. Deliberately the same regex as `expected.js`'s EXACT_SEMVER_RE
// (that module does not export it; see the open risk noted there).
const EXACT_SEMVER_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@\d+\.\d+\.\d+(?:-[0-9A-Za-z.+-]+)?$/;

/** True when `value` is the Inventory shape: an object carrying a `plugins` array. */
function _isInventory(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.plugins);
}

/** A record's `name` — the key a pin maps through — as a trimmed string, or ''. */
function _recordName(record) {
  return record && typeof record.name === 'string' ? record.name.trim() : '';
}

/**
 * `true` when `spec` is pinned: an exact version, or a git spec whose `#ref` is a commit sha. The
 * `checkGitPin` runner REFUSES (status 1) rather than asking a remote: the report path is a read and
 * must never open a socket for a pin, so a tag ref is treated as unconfirmed and dropped — exactly
 * the fail-closed rule `expected.js` applies when its own runner is absent.
 */
function _specPinned(spec) {
  if (EXACT_SEMVER_RE.test(spec)) return true;
  try {
    const result = checkGitPin({ run: () => ({ status: 1, stdout: '', stderr: 'no pin runner available' }) }, spec);
    return !!(result && result.ok === true);
  } catch {
    return false; // expected: an unparsable spec is not pinned, never a thrown report
  }
}

/** The `id -> name` map of the CTM inventory records, so a pin's `name` resolves to its id. */
function _idByName(ctm) {
  const map = new Map();
  const records = ctm && Array.isArray(ctm.plugins) ? ctm.plugins : [];
  for (const record of records) {
    const name = _recordName(record);
    if (name && !map.has(name)) map.set(name, record && record.id);
  }
  return map;
}

/**
 * The engine pins this box can name, as `[{ id, spec }]`. A pin is kept only when it has a name, a
 * spec, no URL userinfo, a pinned spec, and a matching CTM inventory record to name it by; the first
 * pin for an id wins. A pin with no matching record is dropped (there is no id to adopt it under).
 */
function _collectPins(rawPins, ctm) {
  const byName = _idByName(ctm);
  const seen = new Set();
  const out = [];
  for (const entry of Array.isArray(rawPins) ? rawPins : []) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    const spec = typeof entry.spec === 'string' ? entry.spec.trim() : '';
    if (!name || !spec) continue;
    if (URL_USERINFO_RE.test(spec)) continue; // A credential never enters the report
    if (!_specPinned(spec)) continue;         // An unpinned spec is not adopted
    const id = byName.get(name);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, spec });
  }
  return out;
}

/** The sorted configured plugin specs, normalised to strings (`readConfiguredPlugins` objects or raw strings). */
function _configSpecs(readConfigSpecs) {
  let raw = [];
  try {
    raw = readConfigSpecs();
  } catch {
    raw = []; // expected: an unreadable config hashes to the empty list, never a failed report
  }
  const specs = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    const spec = typeof entry === 'string' ? entry : (entry && typeof entry.spec === 'string' ? entry.spec : '');
    if (spec.trim()) specs.push(spec.trim());
  }
  specs.sort();
  return specs;
}

/** `configHash` — sha256 hex of the sorted configured plugin specs. */
function _configHash(specs) {
  return crypto.createHash('sha256').update(specs.join('\n')).digest('hex');
}

/** Classify a failed Memda read into the code vocabulary. */
function _memdaErrorCode(error) {
  const code = error && error.code;
  if (code === MEMDA_TIMEOUT || code === MEMDA_BAD_RESPONSE) return code;
  const name = error && error.name;
  if (name === 'AbortError' || code === 'ABORT_ERR' || code === 'CTM_MEMDA_UPSTREAM_TIMEOUT') return MEMDA_TIMEOUT;
  return MEMDA_UNREACHABLE;
}

/**
 * Read Memda's inventory, or record the error code and answer null. The deadline is enforced HERE
 * (a `Promise.race` against a `timeoutMs` timer), so an injected fetch that simply resolves late is
 * observed as `timeout` without waiting on a real 1.5 s sleep in a test.
 */
async function _readMemdaInventory(fetchMemdaInventory, timeoutMs) {
  if (typeof fetchMemdaInventory !== 'function') return { memda: null, error: MEMDA_UNREACHABLE };
  let timer = null;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`memda plugin inventory did not answer within ${timeoutMs}ms`);
      error.code = MEMDA_TIMEOUT;
      reject(error);
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  try {
    const value = await Promise.race([Promise.resolve().then(() => fetchMemdaInventory(timeoutMs)), deadline]);
    if (!_isInventory(value)) return { memda: null, error: MEMDA_BAD_RESPONSE };
    return { memda: value, error: null };
  } catch (error) {
    return { memda: null, error: _memdaErrorCode(error) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---- production defaults (all overridable through the options object) ---------------------------

/** The loopback transport CTM uses for every Memda call, sending the same bearer + caller proof. */
function _defaultFetchMemdaInventory(timeoutMs) {
  const { requestJson } = require('../memda-client');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return requestJson(MEMDA_INVENTORY_PATH, { method: 'GET', signal: controller.signal })
    .finally(() => clearTimeout(timer))
    .then((response) => {
      if (!response || response.status !== 200) {
        const error = new Error(`memda plugin inventory answered ${response ? response.status : 'no response'}`);
        error.code = MEMDA_BAD_RESPONSE;
        throw error;
      }
      return response.json;
    });
}

/** The engine manifest under `<pluginsDir>/memda-plugins.json`, read through the engine's own reader. */
function _defaultReadPins() {
  try {
    const settings = require('@memda/shared/plugin-host/settings');
    const engine = require('@memda/shared/plugin-install');
    const pluginsDir = settings.pluginHome({ env: process.env });
    return engine.listPlugins({ pluginsDir });
  } catch {
    return []; // expected: no readable install record at this layout is "no pins", never a throw
  }
}

/** The `plugins` list the plugin host reads (the same default config file the loader uses). */
function _defaultReadConfigSpecs() {
  try {
    return require('@memda/shared/plugin-host').readConfiguredPlugins({});
  } catch {
    return []; // expected: a missing config file is an empty spec list, never a failed report
  }
}

/** The process-singleton plugin host (its `pluginInventory` is the identity primitive). */
function _defaultPluginHost() {
  return require('@memda/shared/plugin-host');
}

/** The harness-plugin inventory reader (`packages/shared/plugin-host/harness-inventory.js`). */
function _defaultReadHarnessInventory(host) {
  const { harnessInventory } = require('@memda/shared/plugin-host/harness-inventory');
  return harnessInventory({ host });
}

/**
 * The cached harness readiness (`@memda/shared/plugin-host`'s `getHarnessReadiness`).
 * That reader answers with the LAST result immediately and kicks at most one background refresh, so
 * this report NEVER waits on a probe CLI — it is a synchronous, non-blocking read. Missing export reads
 * as `[]`.
 */
function _defaultReadHarnessReadiness() {
  const host = require('@memda/shared/plugin-host');
  return typeof host.getHarnessReadiness === 'function' ? host.getHarnessReadiness() : [];
}

/**
 * This box's harness inventory, `{ claude: [...], codex: [...] }`. A host whose config is
 * missing reads `[]`; a host whose config is unreadable/unparsable is reported as an error CODE on
 * `errors` (`plugins_harness_<host>`) and reads `[]` — a broken harness config degrades that host,
 * never the whole machine.state read.
 */
function _collectHarness(readHarnessInventory, errors) {
  const out = { claude: [], codex: [] };
  for (const host of ['claude', 'codex']) {
    try {
      const list = readHarnessInventory(host);
      if (Array.isArray(list)) out[host] = list;
    } catch (error) {
      out[host] = [];
      errors[`plugins_harness_${host}`] = (error && error.code) || 'harness_inventory_failed';
    }
  }
  return out;
}

/**
 * The harness readiness list (additive), read through the injected seam. The reader is a cached,
 * non-blocking snapshot (no probe runs inside the report); a reader that throws degrades to `[]` and
 * records `errors.plugins_harness_readiness`, exactly like a broken inventory.
 */
function _collectHarnessReadiness(readHarnessReadiness, errors) {
  if (typeof readHarnessReadiness !== 'function') return [];
  try {
    const list = readHarnessReadiness();
    return Array.isArray(list) ? list : [];
  } catch (error) {
    errors.plugins_harness_readiness = (error && error.code) || 'harness_readiness_failed';
    return [];
  }
}

/**
 * Collect THIS box's plugin report. Every dependency is injectable; the defaults are the
 * production wiring. Never throws, and never opens a socket with an injected fetch (the unit test
 * passes fakes).
 *
 * @param {object} [deps]
 * @param {{ pluginInventory: Function }} [deps.pluginHost]      the CTM plugin host
 * @param {(timeoutMs: number) => Promise<object>} [deps.fetchMemdaInventory]  Memda loopback read
 * @param {() => Array} [deps.readPins]                          engine manifest entries
 * @param {() => string[]} [deps.readConfigSpecs]                configured plugin specs
 * @param {(host: string) => Array} [deps.readHarnessInventory]  this box's harness inventory reader
 * @param {() => Array} [deps.readHarnessReadiness]              cached harness-readiness reader
 * @param {number} [deps.timeoutMs]                              Memda deadline (default 1500 ms)
 */
async function collectLocalPluginReport(deps = {}) {
  const {
    pluginHost = _defaultPluginHost(),
    fetchMemdaInventory = _defaultFetchMemdaInventory,
    readPins = _defaultReadPins,
    readConfigSpecs = _defaultReadConfigSpecs,
    readHarnessInventory = _defaultReadHarnessInventory,
    readHarnessReadiness = _defaultReadHarnessReadiness,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = deps || {};

  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;

  let ctm = null;
  try {
    ctm = pluginHost && typeof pluginHost.pluginInventory === 'function'
      ? pluginHost.pluginInventory({ host: 'ctm' })
      : null;
  } catch {
    ctm = null; // expected: an inventory that throws is "nothing loaded to report", never a failed op
  }

  const { memda, error } = await _readMemdaInventory(fetchMemdaInventory, budget);

  let rawPins = [];
  try {
    rawPins = readPins();
  } catch {
    rawPins = []; // expected: an unreadable manifest is "no pins", never a failed report
  }

  const errors = {};
  if (error) errors.plugins_memda = error;

  // This box's harness inventory (additive). Read through the injected seam so a unit test
  // never touches the real ~/.claude or ~/.codex, and a broken config degrades only that host.
  const harness = _collectHarness(readHarnessInventory, errors);
  // The cached harness readiness list rides alongside the inventory (additive), from the same
  // injected seam; a throwing/missing reader degrades to `[]`.
  harness.readiness = _collectHarnessReadiness(readHarnessReadiness, errors);

  // The box's reconcile state, from the process runtime when one is published; absent
  // (false/null) otherwise, so this report never invents a restart-pending claim it cannot support.
  const runtime = sharedRuntime();
  let pendingRestart = false;
  let reconcileSummary = null;
  if (runtime) {
    try {
      pendingRestart = runtime.pendingRestart() === true;
    } catch {
      pendingRestart = false; // expected: an unreadable runtime reads as "no restart pending"
    }
    try {
      reconcileSummary = runtime.lastSummary() ?? null;
    } catch {
      reconcileSummary = null; // expected: an unreadable runtime means no last summary
    }
  }

  return {
    plugins: {
      ctm,
      memda,
      harness,
      configHash: _configHash(_configSpecs(readConfigSpecs)),
      pins: _collectPins(rawPins, ctm),
      pendingRestart,
      reconcile: reconcileSummary,
    },
    errors,
  };
}

module.exports = {
  MEMDA_INVENTORY_PATH,
  DEFAULT_TIMEOUT_MS,
  MEMDA_TIMEOUT,
  MEMDA_UNREACHABLE,
  MEMDA_BAD_RESPONSE,
  collectLocalPluginReport,
};
