'use strict';

// The
// pool's EXPECTED plugin set —
//
//   { v: 1, plugins: [{ id, version?, commit?, spec? }, …sorted by id], setBy, setAt, strictExtras: false }
//
// — plus the pure validator the register's adapter runs before anything is stored or served.
//
// ONE IDEA PER CODE. `validateExpected` refuses with exactly one of
// `expected_invalid | entry_invalid | commit_invalid | spec_unpinned | spec_has_credentials |
// duplicate_id`, and names the offending `field` as a JSON-ish path (`plugins[2].spec`), so a caller
// (the route, the adapter, the dashboard) can act on the refusal instead of parsing a message.
//
// PURE, NO I/O. The validator opens no db, no socket and no timer. Its ONE optional seam is `deps.run`
// — the caller-supplied runner `packages/shared/plugin-install/git-pin.js` uses to ask a git remote
// whether a `#ref` is really a tag. A caller that supplies no runner gets a FAIL-CLOSED pin check:
// only a commit-sha ref can be confirmed without a remote, so a tag ref is refused rather than
// assumed pinned (an unpinned spec is a moving target).
//
// `buildExpectedFromReport` turns ONE box's `machine.state` result into the same value shape (the
// "adopt" — the owner's "same as the box that works" action). It copies a `spec` ONLY from that box's
// engine pins; absence of pins is an absence of specs, never a guess (an entry with no spec can
// never be installed automatically).
//
// THE ONE HOOK POINT. `onApplied(listener)` registers a listener fired whenever a WELL-FORMED expected
// set reaches the register (`notifyApplied`). The reconciler subscribes here;
// this module only owns the mechanism, never the reconcile. A listener that throws is swallowed — the
// writer it rides on must never fail because of a subscriber.

const { checkGitPin } = require('@memda/shared/plugin-install/git-pin');

// The closed code vocabulary. One code per refusal.
const CODES = Object.freeze({
  EXPECTED_INVALID: 'expected_invalid',
  ENTRY_INVALID: 'entry_invalid',
  COMMIT_INVALID: 'commit_invalid',
  SPEC_UNPINNED: 'spec_unpinned',
  SPEC_HAS_CREDENTIALS: 'spec_has_credentials',
  DUPLICATE_ID: 'duplicate_id',
});

// A full SHA-1, never an abbreviated one: the register is the pool's shared truth, so it names the
// commit exactly.
const COMMIT_RE = /^[0-9a-f]{40}$/i;

// An exact, immutable npm version: `name@1.2.3`, optionally `@scope/name@1.2.3`, with an optional
// prerelease and build suffix. A range, a dist-tag (`latest`, `next`) or `*` is NOT exact — it names
// a moving target, which is exactly what the pin rule refuses.
const EXACT_SEMVER_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@\d+\.\d+\.\d+(?:-[0-9A-Za-z.+-]+)?$/;

// URL userinfo — the `scheme://user:pass@host` after a URL scheme. A credential never enters the register: a spec that
// carries one is refused for THAT reason, whatever its pin state.
const URL_USERINFO_RE = /:\/\/[^/?#@\s]*@/;

/** The value half of a status cell: `id` plus whichever of version/commit/spec are present. */
const ENTRY_FIELDS = Object.freeze(['id', 'version', 'commit', 'spec']);

// Harness parity: the two harnesses whose marketplace plugins the pool also keeps in step.
const HARNESS_HOSTS = Object.freeze(['claude', 'codex']);

// The `plugin` / `marketplace.name` shape, identical to the plugin-host `api.harness.addExpectedPlugin`
// validator and to `packages/shared/plugin-host/harness-inventory.js`, so an id built here and
// an id built there always agree.
const HARNESS_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,80}$/;

/** The `${plugin}@${marketplace}` identity of one harness entry. */
function _harnessId(entry) {
  return `${entry.plugin}@${entry.marketplace.name}`;
}

function _fail(code, field) {
  return { ok: false, code, field };
}

function _isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function _present(value) {
  return value !== undefined && value !== null && value !== '';
}

/**
 * `null` when `spec` is acceptable, else the code to refuse it with. Credentials win over pin state:
 * a spec that carries them is refused as `spec_has_credentials` even when its ref is pinned.
 */
function _specRefusal(spec, deps) {
  if (URL_USERINFO_RE.test(spec)) return CODES.SPEC_HAS_CREDENTIALS;
  if (EXACT_SEMVER_RE.test(spec)) return null;
  const run = deps && typeof deps.run === 'function'
    ? deps.run
    : () => ({ status: 1, stdout: '', stderr: 'no pin runner available' });
  let result = null;
  try {
    result = checkGitPin({ run, cwd: deps && deps.cwd }, spec);
  } catch {
    result = null; // expected: a runner that throws is "the pin could not be confirmed" — a refusal
  }
  return result && result.ok === true ? null : CODES.SPEC_UNPINNED;
}

/** The kept subset of one entry, trimmed: the four ENTRY_FIELDS, no key for an absent one. */
function _normalizeEntry(entry) {
  const out = { id: entry.id };
  for (const field of ENTRY_FIELDS) {
    if (field === 'id') continue;
    if (!_present(entry[field])) continue;
    out[field] = String(entry[field]).trim();
  }
  return out;
}

// ---- Harness entries ------------------------------------------------------------------------

/**
 * Validate (and normalise) one harness entry — `{ marketplace: { name, source }, plugin, enabled,
 * version? }`. `marketplace.source` is a git URL or a path and is refused for URL userinfo with the
 * SAME `spec_has_credentials` code the CTM spec check uses (a credential never enters the
 * register). A malformed entry is `entry_invalid` at its own `harness.<host>[<i>]` path.
 */
function _validateHarnessEntry(host, raw, index) {
  const at = `harness.${host}[${index}]`;
  if (!_isPlainObject(raw)) return _fail(CODES.ENTRY_INVALID, at);
  const plugin = typeof raw.plugin === 'string' ? raw.plugin.trim() : '';
  if (!HARNESS_NAME_RE.test(plugin)) return _fail(CODES.ENTRY_INVALID, `${at}.plugin`);
  if (!_isPlainObject(raw.marketplace)) return _fail(CODES.ENTRY_INVALID, `${at}.marketplace`);
  const name = typeof raw.marketplace.name === 'string' ? raw.marketplace.name.trim() : '';
  if (!HARNESS_NAME_RE.test(name)) return _fail(CODES.ENTRY_INVALID, `${at}.marketplace.name`);
  if (typeof raw.marketplace.source !== 'string' || raw.marketplace.source.trim() === '') {
    return _fail(CODES.ENTRY_INVALID, `${at}.marketplace.source`);
  }
  const source = raw.marketplace.source.trim();
  if (URL_USERINFO_RE.test(source)) return _fail(CODES.SPEC_HAS_CREDENTIALS, `${at}.marketplace.source`);
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') return _fail(CODES.ENTRY_INVALID, `${at}.enabled`);
  const entry = { marketplace: { name, source }, plugin, enabled: raw.enabled !== false };
  if (_present(raw.version)) {
    if (typeof raw.version !== 'string') return _fail(CODES.ENTRY_INVALID, `${at}.version`);
    entry.version = raw.version.trim();
  }
  return { ok: true, value: entry };
}

/**
 * The `harness` half of a v2 value: `{ claude: [...], codex: [...] }`, each list sorted by id and
 * deduped. A v1 value (or no `harness` at all) validates to two empty lists — it "reads as hosts.ctm
 * only". Only consulted for `v === 2`; a v1 value's `harness` key (if any) is ignored.
 */
function _validateHarness(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: { claude: [], codex: [] } };
  if (!_isPlainObject(raw)) return _fail(CODES.ENTRY_INVALID, 'harness');
  const out = {};
  for (const host of HARNESS_HOSTS) {
    const list = raw[host];
    if (list === undefined || list === null) { out[host] = []; continue; }
    if (!Array.isArray(list)) return _fail(CODES.ENTRY_INVALID, `harness.${host}`);
    const seen = new Set();
    const rows = [];
    for (let index = 0; index < list.length; index += 1) {
      const check = _validateHarnessEntry(host, list[index], index);
      if (!check.ok) return check;
      const id = _harnessId(check.value);
      if (seen.has(id)) return _fail(CODES.DUPLICATE_ID, `harness.${host}[${index}].plugin`);
      seen.add(id);
      rows.push(check.value);
    }
    rows.sort((a, b) => { const x = _harnessId(a); const y = _harnessId(b); return x < y ? -1 : x > y ? 1 : 0; });
    out[host] = rows;
  }
  return { ok: true, value: out };
}

/** The `harness` lists a value carries (`v:2`), or two empty lists for a v1/absent value. */
function _harnessFromValue(value) {
  const out = { claude: [], codex: [] };
  if (!_isPlainObject(value) || !_isPlainObject(value.harness)) return out;
  for (const host of HARNESS_HOSTS) {
    if (Array.isArray(value.harness[host])) out[host] = value.harness[host];
  }
  return out;
}

/** The plugin-contributed harness entries (`listHarnessPlugins()`), grouped by host, never throwing. */
function _contributedHarness(listHarnessPlugins) {
  let rows = [];
  try {
    rows = typeof listHarnessPlugins === 'function' ? listHarnessPlugins() : [];
  } catch {
    rows = []; // expected: a registry that throws contributes nothing — never a failed diff
  }
  const out = { claude: [], codex: [] };
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!_isPlainObject(row) || !HARNESS_HOSTS.includes(row.host)) continue;
    const plugin = typeof row.plugin === 'string' ? row.plugin.trim() : '';
    const marketplace = _isPlainObject(row.marketplace) ? row.marketplace : {};
    const name = typeof marketplace.name === 'string' ? marketplace.name.trim() : '';
    const source = typeof marketplace.source === 'string' ? marketplace.source.trim() : '';
    if (!plugin || !name || !source) continue;
    out[row.host].push({ marketplace: { name, source }, plugin, enabled: row.enabled !== false });
  }
  return out;
}

/**
 * The process's default contributed-harness reader — the plugin-host registry query, consumed
 * defensively (it may not exist yet): `typeof host.listHarnessPlugins === 'function' ? … : []`.
 */
function defaultListHarnessPlugins() {
  try {
    const host = require('@memda/shared/plugin-host');
    return typeof host.listHarnessPlugins === 'function' ? host.listHarnessPlugins() : [];
  } catch {
    return []; // expected: a host without the harness registry contributes no entries
  }
}

/**
 * The EFFECTIVE expected harness set — the register value's `harness` entries UNION the
 * plugin-contributed ones (`listHarnessPlugins()`), deduped by `host` + `${plugin}@${marketplace}`.
 * The REGISTER entry wins on conflict; an injected `listHarnessPlugins` lets a test pass a fake list.
 */
function effectiveHarness(value, listHarnessPlugins = defaultListHarnessPlugins) {
  const register = _harnessFromValue(value);
  const contributed = _contributedHarness(listHarnessPlugins);
  const out = {};
  for (const host of HARNESS_HOSTS) {
    const byId = new Map();
    for (const entry of register[host]) {            // register first, so it wins on conflict
      if (_isPlainObject(entry) && _isPlainObject(entry.marketplace)) byId.set(_harnessId(entry), entry);
    }
    for (const entry of contributed[host]) {
      if (!byId.has(_harnessId(entry))) byId.set(_harnessId(entry), entry);
    }
    out[host] = [...byId.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([, entry]) => entry);
  }
  return out;
}


/**
 * Validate (and normalise) one expected set.
 *
 * @param {*} value the candidate register value
 * @param {{ run?: Function, cwd?: string }} [deps] the `checkGitPin` runner seam (see the header)
 * @returns {{ ok: true, value: object } | { ok: false, code: string, field: string }}
 */
function validateExpected(value, deps = {}) {
  if (!_isPlainObject(value)) return _fail(CODES.EXPECTED_INVALID, 'value');
  if (value.v !== undefined && value.v !== 1 && value.v !== 2) return _fail(CODES.EXPECTED_INVALID, 'v');
  if (!Array.isArray(value.plugins)) return _fail(CODES.EXPECTED_INVALID, 'plugins');
  const seen = new Set();
  const entries = [];
  for (let index = 0; index < value.plugins.length; index += 1) {
    const raw = value.plugins[index];
    const at = `plugins[${index}]`;
    if (!_isPlainObject(raw)) return _fail(CODES.ENTRY_INVALID, at);
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id) return _fail(CODES.ENTRY_INVALID, `${at}.id`);
    const hasVersion = typeof raw.version === 'string' && raw.version.trim() !== '';
    const hasCommit = typeof raw.commit === 'string' && raw.commit.trim() !== '';
    // An entry must name at least one of what is loaded (version) or what is deployed (commit).
    if (!hasVersion && !hasCommit) return _fail(CODES.ENTRY_INVALID, at);
    if (hasCommit && !COMMIT_RE.test(raw.commit.trim())) return _fail(CODES.COMMIT_INVALID, `${at}.commit`);
    if (_present(raw.spec)) {
      if (typeof raw.spec !== 'string') return _fail(CODES.ENTRY_INVALID, `${at}.spec`);
      const refusal = _specRefusal(raw.spec.trim(), deps);
      if (refusal) return _fail(refusal, `${at}.spec`);
    }
    if (seen.has(id)) return _fail(CODES.DUPLICATE_ID, `${at}.id`);
    seen.add(id);
    entries.push(_normalizeEntry({ ...raw, id }));
  }
  entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  // A v1 value reads as hosts.ctm only: its normalised value carries NO `harness` key (the existing
  // shape, unchanged), and a reader treats it as `{ claude: [], codex: [] }`. Only a v2 value carries
  // (and validates) harness entries.
  const out = {
    v: 1,
    plugins: entries,
    setBy: typeof value.setBy === 'string' ? value.setBy : '',
    setAt: value.setAt === undefined ? null : value.setAt,
    strictExtras: value.strictExtras === true,
  };
  if (value.v === 2) {
    const harness = _validateHarness(value.harness);
    if (!harness.ok) return harness;
    out.v = 2;
    out.harness = harness.value;
  }
  return { ok: true, value: out };
}

/** One `report.plugins.pins` row as an `id → spec` pair, or null when the row is unusable. */
function _pinOf(row) {
  if (!_isPlainObject(row)) return null;
  const id = typeof row.id === 'string' ? row.id.trim() : '';
  const spec = typeof row.spec === 'string' ? row.spec.trim() : '';
  if (!id || !spec) return null;
  return [id, spec];
}

/**
 * "adopt": build an expected set from ONE box's `machine.state` result.
 *
 *   * entries come from that box's ACTIVE CTM inventory records — `{ id, version, commit }` — and a
 *     `failed` or `disabled` record is skipped (it is not part of what makes the box "the box that
 *     works");
 *   * a `spec` is copied ONLY from that box's engine pins (`report.plugins.pins: [{ id, spec }]`); a
 *     report with no pins contributes no specs — never an invented one;
 *   * `setBy` is the owner principal the caller resolved, `setAt` is its clock.
 *
 * The result is a CANDIDATE value: the caller runs it through `validateExpected` before it is written,
 * so this function never has to refuse a shape (`{ ok:false, code }`).
 *
 * @param {*} report the machine.state result
 * @param {{ setBy?: string, now?: Function|number }} [options]
 */
function buildExpectedFromReport(report, options = {}) {
  const { setBy = '', now = Date.now } = options;
  const plugins = _isPlainObject(report) && _isPlainObject(report.plugins) ? report.plugins : {};
  const ctm = _isPlainObject(plugins.ctm) ? plugins.ctm : {};
  const records = Array.isArray(ctm.plugins) ? ctm.plugins : [];
  const pins = new Map();
  for (const row of Array.isArray(plugins.pins) ? plugins.pins : []) {
    const pin = _pinOf(row);
    if (pin) pins.set(pin[0], pin[1]);
  }
  const entries = [];
  for (const record of records) {
    if (!_isPlainObject(record)) continue;
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    if (!id) continue;
    if (record.status !== 'active') continue; // a failed/disabled record is not expected to be loaded
    const entry = { id };
    if (_present(record.version)) entry.version = String(record.version).trim();
    if (_present(record.commit)) entry.commit = String(record.commit).trim();
    const spec = pins.get(id);
    if (spec) entry.spec = spec;
    entries.push(entry);
  }
  // Adopt the box's harness inventory too, so "same as the box that works" covers the harness
  // marketplace plugins. Only a report that CARRIES a harness block contributes one — a report with no
  // harness keeps the v1 shape (no `harness` key), so nothing changes for a box that predates it.
  const harness = { claude: [], codex: [] };
  let hasHarness = false;
  const rawHarness = _isPlainObject(plugins.harness) ? plugins.harness : null;
  for (const host of HARNESS_HOSTS) {
    const list = rawHarness && Array.isArray(rawHarness[host]) ? rawHarness[host] : [];
    for (const record of list) {
      if (!_isPlainObject(record)) continue;
      const plugin = typeof record.plugin === 'string' ? record.plugin.trim() : '';
      const name = typeof record.marketplace === 'string' ? record.marketplace.trim() : '';
      if (!plugin || !name) continue;
      const sourceText = typeof record.source === 'string' ? record.source.trim() : '';
      const source = sourceText && !URL_USERINFO_RE.test(sourceText) ? sourceText : 'registry';
      const entry = { marketplace: { name, source }, plugin, enabled: record.enabled !== false };
      if (_present(record.version)) entry.version = String(record.version).trim();
      harness[host].push(entry);
      hasHarness = true;
    }
    harness[host].sort((a, b) => { const x = _harnessId(a); const y = _harnessId(b); return x < y ? -1 : x > y ? 1 : 0; });
  }
  const out = {
    v: hasHarness ? 2 : 1,
    plugins: entries,
    setBy: typeof setBy === 'string' ? setBy : String(setBy == null ? '' : setBy),
    setAt: typeof now === 'function' ? now() : now,
    strictExtras: false,
  };
  if (hasHarness) out.harness = harness;
  return out;
}

// ---- the hook point the reconciler subscribes to ---------------------------------------------------

const _appliedListeners = new Set();

/**
 * Register `listener(value)`, fired with the normalised value whenever a well-formed expected set
 * reaches the register. Returns an unsubscribe function. This module owns ONLY the mechanism.
 */
function onApplied(listener) {
  if (typeof listener !== 'function') throw new TypeError('plugin-parity/expected: onApplied needs a function');
  _appliedListeners.add(listener);
  return () => _appliedListeners.delete(listener);
}

/** Remove a listener registered with `onApplied`. */
function offApplied(listener) {
  _appliedListeners.delete(listener);
}

/** Fire every listener. Never throws: a subscriber must not break the writer it rides on. */
function notifyApplied(value) {
  for (const listener of [..._appliedListeners]) {
    try {
      listener(value);
    } catch {
      // expected: a reconcile trigger is best-effort; a throwing subscriber never fails the write
    }
  }
}

module.exports = {
  CODES,
  HARNESS_HOSTS,
  HARNESS_NAME_RE,
  harnessId: _harnessId,
  effectiveHarness,
  defaultListHarnessPlugins,
  validateExpected,
  buildExpectedFromReport,
  onApplied,
  offApplied,
  notifyApplied,
};
