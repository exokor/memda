'use strict';

// The four
// ADAPTERS that reach the underlying store for one pool key apiece.
//
// SHAPE. createAdapters({ memdaOwnerWrite, db, broadcastUiPrefs }) -> { read, apply, clear }. The
// production deps are injected by server/init/09.js (it holds the db module, the local Memda owner
// write and the ui-prefs broadcaster), which is also what keeps this module unit-testable with no
// server, no port and no real Memda.
//
// READ NEVER THROWS (the capture loop must survive a store that is down). It has THREE
// outcomes, and the distinction is load-bearing for the seed rule:
//   * a value            -> the store has a value;
//   * `null`             -> the store answered and says UNSET;
//   * `undefined`        -> the store could NOT be read (threw, or answered an unusable shape).
// pool-config.js's capture skips `undefined` and never creates or changes a register for it.
//
// EMPTY IS BOTTOM. An unset or
// cleared value is LOCAL-ONLY and never replicated: `null`, `''` and their normalized forms ('null',
// '""') are "no value" — an empty value never takes a real rev, never travels, and always loses to
// any set value at any rev (isEmptyValue below, and pool-config.js's capture/apply/sweep). This
// REVERSES the parent design's "unset is itself a real, replicable value — a cleared role default
// must travel too": a cleared pool setting is cleared on one machine only. To replace a value
// pool-wide, SET a new value.
//
// APPLY RETHROWS `memdaOwnerWrite`'s error UNCHANGED: it carries `status` and `upstream`, and
// the refusing writer's own code is the servability verdict the caller records — never a generic one.
//
// NORMALIZATION. `normalizeValue()` is stable JSON with sorted keys; both the adapter's read output
// and the stored `value_json` are compared by that string, so key order or an incidental `undefined`
// never reads as a change.

// Stable JSON: object keys sorted, arrays kept in order, everything else verbatim. A circular/odd
// value is not expected (both sides are JSON from a store) and degrades to `undefined` (a read the
// caller skips) rather than throwing.
function _sortKeys(value) {
  if (Array.isArray(value)) return value.map(_sortKeys);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = _sortKeys(value[key]);
    return out;
  }
  return value;
}

/** Stable (sorted-key) JSON string of `value`, or `undefined` when it cannot be serialized. */
function normalizeValue(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.stringify(_sortKeys(value));
  } catch {
    return undefined; // expected: a value that cannot serialize is "unreadable", not a change
  }
}

// EMPTY IS ⊥. True for `null`,
// `undefined`, `''`, and the normalized JSON forms `'null'` / `'""'` — whether the argument is a raw
// store value or an already-normalized JSON string (a register column). Everything else is a value,
// including `0`, `false`, `{}` and `[]`. Pool-config's capture, apply and sweep all key off this one
// predicate, so an empty value never takes a real rev, never travels and never replaces a set value.
function isEmptyValue(valueOrJson) {
  if (valueOrJson === null || valueOrJson === undefined) return true;
  if (valueOrJson === '') return true;
  const json = typeof valueOrJson === 'string' ? valueOrJson : normalizeValue(valueOrJson);
  return json === 'null' || json === '""';
}

// The ONE value the store itself
// validates — the setting's whole value `{sounds, notifications, rev}` (or null). Moved here VERBATIM
// from the deleted lib/notify-prefs-pool.js `normalize()` when that private single-key mechanism was
// folded onto these generic registers: the register's own rev decides the pool winner, while the inner
// `rev` stays for the client's tab logic. Anything else — a missing field, a stringified boolean,
// NaN/Infinity, a negative or non-numeric rev, an array, a non-object — is "no value", never a coerced
// one: a peer must never be able to write a pref the browser cannot read back. Extra keys are ignored
// rather than refused (a future client may add one).
function normalizeNotifyPrefs(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { sounds, notifications, rev } = value;
  if (typeof sounds !== 'boolean' || typeof notifications !== 'boolean') return null;
  if (typeof rev !== 'number' || !Number.isFinite(rev) || rev < 0) return null;
  return { sounds, notifications, rev };
}

// The raw CTM settings key the notify-prefs validator governs (lib/pool-config-registry.js's
// `ctm.ui_notify_prefs` entry arg). One definition; the registry entry's arg must equal it.
const UI_NOTIFY_PREFS_SETTING_KEY = 'ui_notify_prefs';

// The registry (a pure data module — no requires of its own) is what tells the boot repair
// which raw settings keys are pool keys. `isPoolSettingKey` is the registry's OWN predicate for
// "carried by a ctmSetting/ctmUiSetting entry" (the same one the fence uses), so the repair cannot
// drift from the registry's adapter list.
const registry = require('./pool-config-registry');

// The expected plugin set's ONE validator, and
// the hook point the reconcile runtime (lib/plugin-parity/runtime.js) subscribes to. A PURE leaf (no db, no server, no
// timer), so requiring it here adds nothing to this module's require graph.
const { validateExpected, notifyApplied } = require('./plugin-parity/expected');

// The additive `api.harness` backend-selection runner. `applyBackendSelections(map, { now })`
// calls the registered selectors' `apply` for the keys whose value changed; core names no backend.
const { applyBackendSelections } = require('@memda/shared/plugin-host');

// The last `applyBackendSelections` result this process produced, readable through
// `lastBackendSelectionResult()` (module-level: it is the pool adapter's own diagnostic tail).
let lastBackendSelection = [];

// The refusal the pool's `_applyEntry` reads as `unservable`: a 4xx `status` plus an `upstream.code`
// of `invalid_value`. Same shape the old notify-prefs route produced.
function _invalidValueError(key) {
  const error = new Error(`pool-config: invalid value for ${key}`);
  error.status = 400;
  error.upstream = { code: 'invalid_value' };
  return error;
}

function createAdapters({ memdaOwnerWrite, db, broadcastUiPrefs } = {}) {
  // ---- Memda role defaults: packages/agent/http/model-task-default-route.js:95 ----
  async function _readModelDefault(entry) {
    let res;
    try {
      res = await memdaOwnerWrite('/api/models/defaults', { method: 'GET' });
    } catch {
      return undefined; // expected: Memda unreachable / refused → the store could not be read
    }
    if (!res || !Array.isArray(res.defaults)) return undefined; // unusable shape → unreadable
    const row = res.defaults.find((candidate) => candidate && candidate.task_type === entry.arg);
    if (!row) return null; // no row = unset
    const routeMode = row.route_mode || 'pinned';
    const identityId = row.identity_id || null;
    const modelRegistryId = row.model_registry_id || null;
    // A follow marker is NEVER read as a clear: a coding row following a blank chat still carries
    // `followsTask`, so peers keep the follow instead of clearing coding (which would stop it).
    if (routeMode === 'pinned' && !modelRegistryId && !identityId && !row.follows_task) return null; // a cleared row reads unset
    // The follow marker travels with the value ONLY when the row is set — a non-following
    // row's value stays byte-identical to today's, so an upgrade republishes nothing.
    return { routeMode, identityId, modelRegistryId, ...(row.follows_task ? { followsTask: row.follows_task } : {}) };
  }

  async function _applyModelDefault(entry, value) {
    // A value carrying `followsTask` is a follow — send only the marker (the writer copies
    // chat's columns itself, and a follow copy never asks for a paid-route ack).
    if (value && value.followsTask) {
      await memdaOwnerWrite('/api/models/defaults', { method: 'PUT', body: { taskType: entry.arg, followsTask: value.followsTask } });
      return;
    }
    // A value WITHOUT the key (an older peer) takes today's body, byte-for-byte.
    const body = {
      taskType: entry.arg,
      routeMode: value && value.routeMode,
      identityId: value ? value.identityId : null,
      modelRegistryId: value ? value.modelRegistryId : null,
      // The value was captured only after the same PUT succeeded on its origin, gate included.
      acknowledge_paid: true,
    };
    await memdaOwnerWrite('/api/models/defaults', { method: 'PUT', body });
  }

  async function _clearModelDefault(entry) {
    await memdaOwnerWrite('/api/models/defaults', { method: 'PUT', body: { taskType: entry.arg, routeMode: 'pinned', modelRegistryId: null } });
  }

  // ---- Memda delegate defaults: packages/agent/http/model-delegate-pref-admin.js:6 ----
  async function _readDelegateDefault(entry) {
    let res;
    try {
      res = await memdaOwnerWrite(`/api/models/delegate-prefs?agent=${encodeURIComponent(entry.arg)}`, { method: 'GET' });
    } catch {
      return undefined; // expected: Memda unreachable / refused
    }
    const effective = res && res.effective;
    if (!effective || typeof effective !== 'object') return undefined; // unusable shape
    // `effective.source` is session|default|vendor (packages/agent/llm/delegate-vendor-default.js). With no
    // session passed it is 'default' exactly when a `default:<agent>` row exists — anything else is
    // the vendor bottom rung, i.e. unset.
    if (effective.source !== 'default') return null;
    return {
      lane: effective.lane || null,
      model: effective.model || null,
      identity_id: effective.identity_id || null,
      route_id: effective.route_id || null,
      display: effective.display || null,
      effort: effective.effort || null,
    };
  }

  async function _applyDelegateDefault(entry, value) {
    const v = value || {};
    await memdaOwnerWrite('/api/models/delegate-prefs', {
      method: 'PUT',
      body: {
        scope_key: `default:${entry.arg}`,
        lane: v.lane,
        model: v.model,
        identity_id: v.identity_id,
        route_id: v.route_id,
        display: v.display,
        effort: v.effort,
      },
    });
  }

  async function _clearDelegateDefault(entry) {
    await memdaOwnerWrite(`/api/models/delegate-prefs/default:${entry.arg}`, { method: 'DELETE' });
  }

  // ---- CTM settings: read db.getSetting(k) · apply db.setSetting(k, v) · clear setSetting(k, '') ----
  async function _readCtmSetting(entry) {
    if (!db || typeof db.getSetting !== 'function') return undefined;
    let value;
    try {
      value = db.getSetting(entry.arg, undefined);
    } catch {
      return undefined; // expected: a settings read that fails (pre-initDb, a busy handle) = unreadable
    }
    // A stored `''` is "unset", never a value. The clear path writes `''` today (see
    // _clearCtmSetting), and reading it back as a value is exactly what let an empty seed win: reading
    // it as `null` makes capture treat it as bottom (isEmptyValue) instead of a real value.
    if (value === undefined || value === '') return null; // the store answered: no row / '' → unset
    return value;
  }

  async function _applyCtmSetting(entry, value) {
    if (!db || typeof db.setSetting !== 'function') throw new Error('pool-config: db.setSetting is unavailable');
    // The notify-prefs value is validated before the write, so the pool records
    // `unservable`/`invalid_value` and clears the store rather than persisting a pref the browser
    // cannot read back. A null value never reaches here (the pool calls `clear` for it).
    if (entry.arg === UI_NOTIFY_PREFS_SETTING_KEY && !normalizeNotifyPrefs(value)) {
      throw _invalidValueError(entry.arg);
    }
    await db.setSetting(entry.arg, value);
    // ctmUiSetting (the ONE ui_* pool key): repaint open tabs, the gap the generic sync has.
    if (entry.adapter === 'ctmUiSetting' && typeof broadcastUiPrefs === 'function') {
      try {
        broadcastUiPrefs([entry.arg], '');
      } catch {
        // expected: the broadcast is best-effort — the value is already durable
      }
    }
  }

  // A clear DELETES the row. It used to write '', a real stored value every reader
  // (this adapter's read, the fence, the UI) then had to re-interpret as unset — and a `''` that a
  // capture read back as changed. `db.deleteSetting` (db/parts/14-record-sync.js) is the record-sync
  // sibling of setSetting: same transaction, same shadow write, and the same generic outbox producer
  // with `op:'delete'`, so this is a real delete rather than raw SQL outside the sync layer.
  async function _clearCtmSetting(entry) {
    if (!db || typeof db.deleteSetting !== 'function') throw new Error('pool-config: db.deleteSetting is unavailable');
    await db.deleteSetting(entry.arg);
  }

  // ---- Memda brain kv_store: the pool-scoped kv rows ----
  //   read  -> GET    /api/memda/kv/:key          → the stored STRING (null when the row is absent)
  //   apply -> PUT    /api/memda/kv/:key {value}   a 4xx is the writer's own refusal
  //   clear -> DELETE /api/memda/kv/:key
  // The store keeps its own format (kv_store.value is TEXT); the value travels exactly as it is
  // stored — a string — and is never re-encoded here. All three go through the same `memdaOwnerWrite`
  // the memdaModelDefault adapter uses, and inherit its 4xx/5xx semantics in pool-config.js's
  // `_applyEntry` (4xx → unservable with the upstream code, 5xx/none → pending).
  async function _readMemdaKv(entry) {
    let res;
    try {
      res = await memdaOwnerWrite(`/api/memda/kv/${encodeURIComponent(entry.arg)}`, { method: 'GET' });
    } catch {
      return undefined; // expected: Memda unreachable / refused → the store could not be read
    }
    if (!res || typeof res !== 'object' || !Object.prototype.hasOwnProperty.call(res, 'value')) {
      return undefined; // unusable shape → unreadable
    }
    return res.value === undefined ? null : res.value;
  }

  async function _applyMemdaKv(entry, value) {
    await memdaOwnerWrite(`/api/memda/kv/${encodeURIComponent(entry.arg)}`, { method: 'PUT', body: { value } });
  }

  async function _clearMemdaKv(entry) {
    await memdaOwnerWrite(`/api/memda/kv/${encodeURIComponent(entry.arg)}`, { method: 'DELETE' });
  }

  // The ONE discovery read for the Memda family — the pool-scoped kv keys, which
  // Memda filters with its own scopeOf. Throws on a store failure so the caller can log
  // `pool_config_discovery_failed` once per streak (returning [] would hide a broken Memda).
  async function listMemdaKv() {
    const res = await memdaOwnerWrite('/api/memda/kv?scope=pool', { method: 'GET' });
    const keys = res && Array.isArray(res.keys) ? res.keys : [];
    return keys.filter((key) => typeof key === 'string' && key.length > 0);
  }

  // The ONE discovery read for the CTM family — the raw keys of the settings table.
  // Reaches the table through the SAME db module the ctmSetting adapter reads (`db.getSetting`), via
  // `dbFor('settings')` (db/parts/03-write-lock.js), so it follows a domain-split handle exactly as
  // the reads/writes do. Throws on a store failure (caller logs once per streak); [] when this build
  // exposes no settings handle at all.
  async function listCtmSettings() {
    if (!db || typeof db.dbFor !== 'function') return [];
    const rows = db.dbFor('settings').prepare('SELECT key FROM settings').all() || [];
    return rows.map((row) => row && row.key).filter((key) => typeof key === 'string' && key.length > 0);
  }

  // The one-time-per-process BOOT REPAIR. An install that ran the old clear path holds a
  // stored `''` for a cleared pool key — a row every reader now reports as "no value" — so it is
  // deleted here and the store matches that reading. It walks the registry's OWN ctmSetting/ctmUiSetting
  // keys (no table scan), so a non-pool key's `''` row is left alone. SYNCHRONOUS on purpose: it is a
  // boot sweep over sync better-sqlite3 calls, called from pool-config.js's _ensureSchema. Never throws.
  function repairEmptyRows() {
    if (!db || typeof db.getSetting !== 'function' || typeof db.deleteSetting !== 'function') {
      return { deleted: 0, skipped: 'no settings api' };
    }
    let deleted = 0;
    for (const entry of registry.poolKeys()) {
      if (!registry.isPoolSettingKey(entry.arg)) continue; // ctmSetting/ctmUiSetting entries only
      let raw;
      try {
        raw = db.getSetting(entry.arg, undefined); // the PARSED value; the old clear path stored ''
      } catch {
        continue; // expected: a row that cannot be read is not the '' marker this repairs
      }
      if (raw !== '') continue;
      try {
        db.deleteSetting(entry.arg);
        deleted += 1;
      } catch {
        // expected: one unrepairable key must not abort the sweep
      }
    }
    return { deleted };
  }

  // ---- credential SHARE switch: the switch value lives in the CTM settings store
  // under its own key (`pool.share.<group>`), default false. It is an ordinary register, so
  // the pool-config capture/sweep carries a toggle between machines without a private channel. The
  // value is a strict boolean — anything else reads as unset (false). ----
  async function _readPoolShareSwitch(entry) {
    if (!db || typeof db.getSetting !== 'function') return undefined;
    let value;
    try { value = db.getSetting(entry.arg, undefined); } catch { return undefined; /* expected: a settings read that fails = unreadable */ }
    if (value === undefined || value === null || value === '') return false;
    return value === true || value === 'true';
  }

  async function _applyPoolShareSwitch(entry, value) {
    if (!db || typeof db.setSetting !== 'function') throw new Error('pool-config: db.setSetting is unavailable');
    await db.setSetting(entry.arg, value === true);
  }

  async function _clearPoolShareSwitch(entry) {
    if (!db || typeof db.deleteSetting !== 'function') throw new Error('pool-config: db.deleteSetting is unavailable');
    await db.deleteSetting(entry.arg);
  }

  // ---- the pool's EXPECTED plugin set ----
  //
  // READ mirrors the ctmSetting reader: the store is the CTM setting `pool_plugins_expected`, and a
  // stored `''` is "unset". The read is what seeds the register (a rev-0 capture) on the box
  // that first holds a value.
  //
  // APPLY WRITES THE STORE. This is the REPLICATED path, so a peer must end up holding the expected
  // set — not just a register row that claims to ("the register is never edited through the
  // generic PUT /api/pool/config/:key/override"); that route is fenced in lib/pool-config.js by this
  // registry row's `override: false`, BEFORE the adapter runs, so the refusals below are reached only
  // from a peer's `applyIncoming`:
  //
  //   * an INVALID value throws 4xx carrying the validator's code in `upstream.code`.
  //     pool-config.js's `_applyEntry` records a 4xx throw as `unservable` with that code and clears
  //     the store — a value that can never be served is not retried forever.
  //   * a value with NO `setBy` throws 4xx `setby_required`: an untagged replication never carries an
  //     author, so it is refused the same way rather than adopted.
  //   * a WELL-FORMED, tagged value writes the CTM setting exactly as the ctmSetting adapter writes
  //     it, then fires the hook point and returns normally, so `_applyEntry` reads the store back and
  //     records `served`.
  //
  // The hook point (lib/plugin-parity/expected.js `onApplied`) is the seam the reconcile
  // trigger hangs off; it fires once the store holds a well-formed expected set.
  async function _readPoolPluginsExpected(entry) {
    if (!db || typeof db.getSetting !== 'function') return undefined;
    let value;
    try {
      value = db.getSetting(entry.arg, undefined);
    } catch {
      return undefined; // expected: a settings read that fails (pre-initDb, a busy handle) = unreadable
    }
    if (value === undefined || value === '') return null; // the store answered: no row / '' → unset
    return value;
  }

  /** A refusal the incoming path records as `unservable` (4xx + `upstream.code`), never a retry. */
  function _expectedRefusal(code, field) {
    const error = new Error(`pool-config: ${code}${field ? ` at ${field}` : ''}`);
    error.status = 422;
    error.upstream = field ? { code, field } : { code };
    return error;
  }

  async function _applyPoolPluginsExpected(entry, value) {
    const check = validateExpected(value);
    if (!check.ok) throw _expectedRefusal(check.code, check.field);
    if (!check.value.setBy) throw _expectedRefusal('setby_required');
    if (!db || typeof db.setSetting !== 'function') throw new Error('pool-config: db.setSetting is unavailable');
    // The store IS the CTM setting, written the same way `_applyCtmSetting` writes it, so a reconcile
    // on THIS peer can read the expected set back instead of finding an empty settings row.
    await db.setSetting(entry.arg, check.value);
    notifyApplied(check.value);
  }

  // A pool-wide clear by the owner is legitimate through replication (the generic override DELETE is
  // already fenced in lib/pool-config.js), so this mirrors `_clearCtmSetting`'s record-sync delete.
  async function _clearPoolPluginsExpected(entry) {
    if (!db || typeof db.deleteSetting !== 'function') throw new Error('pool-config: db.deleteSetting is unavailable');
    await db.deleteSetting(entry.arg);
  }

  // ---- the additive `api.harness` backend SELECTIONS ----
  //
  // The store is the CTM setting `harness_backend_selections`, holding ONE value: a plain object
  // `{ [selectorKey]: string }` (selectorKey = `<pluginId>.<id>`). READ mirrors the ctmSetting reader
  // — a stored `''` or an absent row is "unset" — so nothing flips until the owner writes a
  // value. APPLY validates the value HERE (a non-object, an array, or a non-string value is a 4xx
  // `invalid_value` refusal) before it writes, then calls `applyBackendSelections` (from
  // `@memda/shared/plugin-host`) with ONLY the keys whose value CHANGED, so an idempotent re-send of
  // the same map applies nothing. The last result is kept at module level and read back through
  // `lastBackendSelectionResult()`.
  async function _readHarnessBackendSelections(entry) {
    if (!db || typeof db.getSetting !== 'function') return undefined;
    let value;
    try {
      value = db.getSetting(entry.arg, undefined);
    } catch {
      return undefined; // expected: a settings read that fails (pre-initDb, a busy handle) = unreadable
    }
    if (value === undefined || value === '') return null; // the store answered: no row / '' → unset
    return value;
  }

  /** A plain object whose every value is a string — the only shape this register accepts. */
  function _validHarnessSelections(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    return Object.values(value).every((v) => typeof v === 'string');
  }

  async function _applyHarnessBackendSelections(entry, value) {
    if (!_validHarnessSelections(value)) throw _invalidValueError(entry.arg);
    if (!db || typeof db.setSetting !== 'function') throw new Error('pool-config: db.setSetting is unavailable');
    const previous = await _readHarnessBackendSelections(entry);
    const before = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {};
    const changed = {};
    for (const [key, v] of Object.entries(value)) {
      if (before[key] !== v) changed[key] = v;
    }
    await db.setSetting(entry.arg, value);
    if (Object.keys(changed).length > 0) {
      lastBackendSelection = await applyBackendSelections(changed, { now: new Date().toISOString() });
    }
  }

  async function _clearHarnessBackendSelections(entry) {
    if (!db || typeof db.deleteSetting !== 'function') throw new Error('pool-config: db.deleteSetting is unavailable');
    await db.deleteSetting(entry.arg);
  }

  async function read(entry) {
    switch (entry && entry.adapter) {
      case 'memdaModelDefault': return _readModelDefault(entry);
      case 'memdaDelegateDefault': return _readDelegateDefault(entry);
      case 'ctmSetting': return _readCtmSetting(entry);
      case 'ctmUiSetting': return _readCtmSetting(entry);
      case 'memdaKv': return _readMemdaKv(entry);
      case 'poolShareSwitch': return _readPoolShareSwitch(entry);
      case 'poolPluginsExpected': return _readPoolPluginsExpected(entry);
      case 'harnessBackendSelections': return _readHarnessBackendSelections(entry);
      default: return undefined; // an unknown adapter is "could not read", never a value
    }
  }

  async function apply(entry, value) {
    switch (entry && entry.adapter) {
      case 'memdaModelDefault': return _applyModelDefault(entry, value);
      case 'memdaDelegateDefault': return _applyDelegateDefault(entry, value);
      case 'ctmSetting': return _applyCtmSetting(entry, value);
      case 'ctmUiSetting': return _applyCtmSetting(entry, value);
      case 'memdaKv': return _applyMemdaKv(entry, value);
      case 'poolShareSwitch': return _applyPoolShareSwitch(entry, value);
      case 'poolPluginsExpected': return _applyPoolPluginsExpected(entry, value);
      case 'harnessBackendSelections': return _applyHarnessBackendSelections(entry, value);
      default: throw new Error(`pool-config: unknown adapter ${entry && entry.adapter}`);
    }
  }

  async function clear(entry) {
    switch (entry && entry.adapter) {
      case 'memdaModelDefault': return _clearModelDefault(entry);
      case 'memdaDelegateDefault': return _clearDelegateDefault(entry);
      case 'ctmSetting': return _clearCtmSetting(entry);
      case 'ctmUiSetting': return _clearCtmSetting(entry);
      case 'memdaKv': return _clearMemdaKv(entry);
      case 'poolShareSwitch': return _clearPoolShareSwitch(entry);
      case 'poolPluginsExpected': return _clearPoolPluginsExpected(entry);
      case 'harnessBackendSelections': return _clearHarnessBackendSelections(entry);
      default: throw new Error(`pool-config: unknown adapter ${entry && entry.adapter}`);
    }
  }

  // The discovery face. `listCtmSettings()` and `memdaKv.list()` are the two
  // read-only per-store key listings pool-config.js's capture pass builds the travel set from. Their
  // PRESENCE is also what marks an instance as a v2 discovery instance (pool-config.js's
  // `_discoveryEnabled`), which is what makes it accept a peer's discovered key it never listed.
  return { read, apply, clear, repairEmptyRows, listCtmSettings, memdaKv: { list: listMemdaKv } };
}

module.exports = { createAdapters, normalizeValue, isEmptyValue, normalizeNotifyPrefs, UI_NOTIFY_PREFS_SETTING_KEY, lastBackendSelectionResult };

/** The last `applyBackendSelections` result this process produced (`[]` before any apply). */
function lastBackendSelectionResult() {
  return lastBackendSelection;
}
