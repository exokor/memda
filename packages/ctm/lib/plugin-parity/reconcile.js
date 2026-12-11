'use strict';

// Bring THIS box to the pool's expected plugin set.
//
// ONE JOB: given the pool's expected set (the register value), this box's own inventory,
// and the pinned install engine, install or update every missing/mismatched entry that has a `spec`,
// and report what happened. It never deletes files and it never blocks boot: the whole
// run is bounded by `deadlineMs`, and a stalled install is abandoned with a `deadline` failure.
//
// WHAT IT REUSES, AND WHY
//   * the drift math is the pure module (`./drift.js`), never reimplemented — reconcile asks it for
//     `hosts.ctm.missing/mismatch/extra` against `{ plugins: { ctm: inventory, memda: null } }`, so a
//     box reconciles against exactly the diff every other box sees;
//   * the install itself is the pinned install engine (`@memda/shared/plugin-install`): `installOne`
//     packs and installs ONE spec (a pinned git ref, checked by the engine's own `git-pin.js`),
//     and `syncConfig` rewrites the host config so the NEXT load picks the plugin up (the one
//     config file the host reads). The engine is injected (`options.engine`) so a unit test stubs it
//     and never spawns npm/git.
//
// FAILURE CODES: `source_unreachable | install_failed | trust_refused | deadline`.
//   * `source_unreachable` — `npm pack` could not obtain the artifact (an unreachable or
//     unauthenticated git remote, a missing path). The engine reports this as `plugin_pack_failed`;
//     the same shape is produced whether the spec is a `git+file://` URL or a bare `file://` path, so
//     the code, not the spec's type, is what classifies it. No prompt and no login is ever started
//     (the child env is the caller's `deps`, built from `buildSandboxCliEnv` in tests).
//   * `trust_refused` — the engine's trust tier refused (`trust_*` codes).
//   * `install_failed` — anything else (a broken manifest, a missing node_modules entry, a config that
//     could not be written).
//   * `deadline` — the entry had not finished when `deadlineMs` passed.
//
// EXTRAS. An extra plugin is reported, never removed. Only `expected.strictExtras === true`
// disables them, and then only by calling the injected `disabledList.add(ids)` — this module never
// deletes a file. (The host reads `config.pluginsDisabled`; there is no writer for it in
// `packages/shared/plugin-host`, so the writer is an injected dependency — see `disabledList` below.)
//
// RESTART. A boot reconcile runs BEFORE `loadPlugins`, so it needs no restart (`pendingRestart`
// is always false for `trigger:'boot'`). A register-change or Fix reconcile installs and then marks
// the box `pendingRestart` so the banner can say so; scheduling the actual restart is the caller's
// job (the owner's Fix), not this module's.
//
// HARNESS PLUGINS. After the CTM host is reconciled, the same run brings the box's HARNESS
// plugins (the marketplace plugins a Claude Code or Codex install loads) in step: every MISSING entry
// of the EFFECTIVE expected harness set — the register's `harness` lists UNION the plugin-contributed
// ones (`listHarnessPlugins()`) — is installed through the injected `harnessEngine.installHarness`
// (the real engine is `./harness-install.js`). A harness entry the box ALREADY has produces NO call;
// this module never uninstalls a harness plugin, and `strictExtras` never reaches the harness engine.
// A harness install loads in the harness CLI, not in this CTM process, so it does NOT set
// `pendingRestart`; results are reported on `summary.harnessInstalled` / `summary.harnessFailed`.
// The harness inventory reader and the contributed-harness reader are both injectable, so a unit test
// never touches the real `~/.claude` or `~/.codex`.
//
// SAFETY — WHO MAY AUTO-INSTALL. `runtime.js` runs this function automatically at boot and on a
// register change, with NO owner present, so a PLUGIN-CONTRIBUTED harness entry (one that reaches the
// effective set only through `listHarnessPlugins()`) must NOT be installed by those triggers: it is
// reported as drift and installed only when the trigger is the owner's `fix`. A REGISTER-WRITTEN entry
// (`value.harness`, set by the owner) keeps installing on any trigger. This is why the trigger is
// threaded through: the CONTRIBUTED set is what an unattended pass must never act on. (`drift.js` and
// the report still SHOW a contributed entry's drift on every run — only the install is gated.)

const nodeFs = require('node:fs');

const drift = require('./drift');
const { effectiveHarness, defaultListHarnessPlugins, HARNESS_HOSTS, harnessId } = require('./expected');

const DEFAULT_DEADLINE_MS = 120000;

// The closed failure vocabulary. Frozen so a caller cannot grow it by accident; the unit test
// enumerates it.
const FAILURE_CODES = Object.freeze({
  SOURCE_UNREACHABLE: 'source_unreachable',
  INSTALL_FAILED: 'install_failed',
  TRUST_REFUSED: 'trust_refused',
  DEADLINE: 'deadline',
});

// The deadline sentinel a `Promise.race` resolves to — distinct from any summary object.
const DEADLINE = Symbol('reconcile.deadline');

function _clock(now) {
  if (typeof now === 'function') return now();
  if (typeof now === 'number') return now;
  return Date.now();
}

/** The register value as an object with a `plugins` array and a `strictExtras` flag, or null. */
function _expectedValue(expected) {
  if (Array.isArray(expected)) return { plugins: expected, strictExtras: false };
  if (expected && typeof expected === 'object' && Array.isArray(expected.plugins)) return expected;
  return null;
}

/** `true` when the entry names an install source the engine can use (a non-empty `spec`). */
function _hasSpec(entry) {
  return typeof entry.spec === 'string' && entry.spec.trim() !== '';
}

function _byId(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function _detail(value) {
  if (!value) return undefined;
  const text = value.error !== undefined ? value.error
    : (value.message !== undefined ? value.message : value.detail);
  if (text === undefined || text === null || text === '') return undefined;
  return String(text).slice(0, 400);
}

/**
 * Failure code for one failed install. The engine's own code decides; a code with no mapping is
 * `install_failed` (one code per refusal, never a translated message).
 */
function _failureCode(result, error) {
  const code = String((result && result.code) || (error && error.code) || '');
  if (code.startsWith('trust_')) return FAILURE_CODES.TRUST_REFUSED;
  if (code === 'plugin_pack_failed' || code === 'git_spec_unpinned') return FAILURE_CODES.SOURCE_UNREACHABLE;
  return FAILURE_CODES.INSTALL_FAILED;
}

/** The engine's manifest, or an empty schema-2 manifest when it cannot be read. Never throws. */
function _readManifest(engine, layout, fs) {
  try {
    const manifest = engine.readManifest(layout, fs);
    if (manifest && Array.isArray(manifest.plugins)) return manifest;
  } catch {
    // expected: an unreadable manifest is treated as empty; a failed install is what the caller sees
  }
  return { schema: 2, plugins: [] };
}

/** The manifest entry this spec already owns (so an update replaces it), or null for a first install. */
function _previousFor(manifest, spec) {
  return manifest.plugins.find((entry) => entry && entry.spec === spec) || null;
}

/**
 * Record `entry` in `manifest`, mirroring the engine's own `upsert` (index.js): identity is the spec,
 * or the package name. Kept here because the engine does not export `upsert`; it is three lines and
 * has no I/O, so it cannot drift from the engine's write format.
 */
function _upsert(manifest, entry) {
  const at = manifest.plugins.findIndex((e) => e.spec === entry.spec || (entry.name && e.name === entry.name));
  if (at >= 0) manifest.plugins[at] = entry;
  else manifest.plugins.push(entry);
}

/**
 * Install every work entry in order, recording successes and failures on `summary`. `token.expired`
 * is set by the caller's deadline timer: once set, this loop stops recording (it may still be mid-await
 * for a stalled install, which is exactly the "keep running in the background, but return the summary"
 * allowance). Never throws.
 */
async function _installAll(work, ctx, summary, token) {
  const { engine, layout, deps } = ctx;
  const fs = ctx.fs || nodeFs;
  if (!engine || typeof engine.installOne !== 'function') {
    for (const entry of work) {
      summary.failed.push({ id: entry.id, code: FAILURE_CODES.INSTALL_FAILED, detail: 'engine_unavailable' });
    }
    return;
  }
  const manifest = _readManifest(engine, layout, fs);
  const managed = manifest.plugins.map((entry) => entry && entry.name).filter(Boolean);
  for (const entry of work) {
    if (token.expired) return;
    let result = null;
    let thrown = null;
    try {
      // The engine is synchronous (spawnSync); await makes a stub that returns a promise (a stalled
      // install) observable by the deadline race without changing the real call shape.
      result = await Promise.resolve(engine.installOne(deps, layout, entry.spec, _previousFor(manifest, entry.spec), ctx.allowScripts, ctx.trust));
    } catch (error) {
      thrown = error; // expected: an engine throw is one entry's failure, never the whole reconcile's
    }
    if (token.expired) return;
    if (!thrown && result && result.status === 'installed') {
      _upsert(manifest, result);
      try {
        engine.writeManifest(layout, manifest, fs);
        engine.syncConfig(deps, layout, manifest, managed, fs);
        summary.installed.push(entry.id);
      } catch (error) {
        // The files landed but the config was not updated, so the next load would not pick the plugin
        // up: report it as a failure rather than a success.
        summary.failed.push({ id: entry.id, code: FAILURE_CODES.INSTALL_FAILED, detail: `config_not_updated: ${_detail(error) || 'unknown'}` });
      }
      continue;
    }
    summary.failed.push({ id: entry.id, code: _failureCode(result, thrown), detail: _detail(thrown) || _detail(result) });
  }
}

/**
 * Install every MISSING harness entry in order, recording results on `summary`. The engine is
 * injected (`options.harnessEngine`); this loop only fills gaps — a present entry never reaches it, and
 * it never asks the engine to remove anything. Honors the run's shared deadline `token` and never throws.
 */
async function _installHarnessAll(work, engine, summary, token) {
  if (!engine || typeof engine.installHarness !== 'function') {
    for (const item of work) {
      summary.harnessFailed.push({ id: item.id, host: item.host, code: 'harness_engine_unavailable' });
    }
    return;
  }
  for (const item of work) {
    if (token.expired) return;
    let result = null;
    let thrown = null;
    try {
      result = await Promise.resolve(engine.installHarness({
        host: item.host, marketplace: item.entry.marketplace, plugin: item.entry.plugin, enabled: item.entry.enabled !== false,
      }));
    } catch (error) {
      thrown = error; // expected: an engine throw is one entry's failure, never the whole reconcile's
    }
    if (token.expired) return;
    const record = { id: item.id, host: item.host };
    if (!thrown && result && result.status === 'installed') {
      summary.harnessInstalled.push(record);
      continue;
    }
    record.code = (result && result.code) || (thrown && thrown.code) || 'harness_install_failed';
    const detail = _detail(thrown) || _detail(result);
    if (detail) record.detail = detail;
    summary.harnessFailed.push(record);
  }
}

/** Run `promise` against a timer of `ms`; resolves `DEADLINE` when the timer wins, else null. */
function _raceDeadline(promise, ms, token) {
  let timer = null;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      token.expired = true;
      resolve(DEADLINE);
    }, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise.then(() => null, () => null), deadline]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function _defaultEngine() {
  return require('@memda/shared/plugin-install');
}

/** The harness install engine (`./harness-install.js`), built with the production spawn. */
function _defaultHarnessEngine() {
  const { createHarnessInstaller } = require('./harness-install');
  return createHarnessInstaller({});
}

/** This box's harness inventory for ONE host (`packages/shared/plugin-host/harness-inventory.js`). */
function _defaultReadHarnessInventory(host) {
  const { harnessInventory } = require('@memda/shared/plugin-host/harness-inventory');
  return harnessInventory({ host });
}

/**
 * Read BOTH hosts' harness inventories. Called ONLY when the effective expected harness set is
 * non-empty, so a v1 expectation (or a host with no contributed entries) never reads a real
 * `~/.claude`/`~/.codex`. A host whose reader throws reads as "nothing installed" for that host — the
 * diff then reports the expected entries missing, which is what self-heal means here.
 */
function _readHarnessInventoryAll(readHarnessInventory) {
  const out = { claude: [], codex: [] };
  if (typeof readHarnessInventory !== 'function') return out;
  for (const host of HARNESS_HOSTS) {
    try {
      const list = readHarnessInventory(host);
      if (Array.isArray(list)) out[host] = list;
    } catch {
      out[host] = []; // expected: an unreadable harness config is "none installed", never a thrown reconcile
    }
  }
  return out;
}

/**
 * Reconcile THIS box against the expected set.
 *
 * @param {object} options
 * @param {object|null} options.expected      the `pool.plugins.expected` register value or a bare array
 * @param {object} options.inventory          this host's `pluginInventory()` result
 * @param {object} [options.engine]           the install engine (default: `@memda/shared/plugin-install`)
 * @param {object} options.layout             the engine layout (`{ root, pluginsDir }`)
 * @param {object} options.deps               the engine deps (fs/env/cwd/run/runLive/…)
 * @param {{ add: Function }} [options.disabledList]  the disabled-list writer (`add(ids)`); see the EXTRAS note in the module header
 * @param {object} [options.harnessEngine]    the harness install engine (default: `./harness-install.js`)
 * @param {(host: string) => Array} [options.readHarnessInventory]  this box's harness inventory reader
 * @param {() => Array} [options.listHarnessPlugins]  the plugin-contributed harness entries
 * @param {'boot'|'register'|'fix'} [options.trigger='register']  WHO asked. A plugin-CONTRIBUTED
 *        harness entry is installed only when this is `'fix'`; the automatic triggers report its drift.
 * @param {number} [options.deadlineMs=120000]  bounds the WHOLE run
 * @param {Function|number} [options.now=Date.now]
 * @returns {Promise<{ at, trigger, installed, failed, needsSource, disabledExtras, pendingRestart,
 *                     harnessInstalled, harnessFailed }>}
 */
async function reconcile(options = {}) {
  const {
    expected, inventory, engine: injectedEngine, layout, deps, disabledList,
    harnessEngine, readHarnessInventory = _defaultReadHarnessInventory,
    listHarnessPlugins = defaultListHarnessPlugins,
    trigger = 'register', now = Date.now,
  } = options || {};
  const summary = {
    at: _clock(now),
    trigger,
    installed: [],
    failed: [],
    needsSource: [],
    disabledExtras: [],
    pendingRestart: false,
    harnessInstalled: [],
    harnessFailed: [],
  };

  const value = _expectedValue(expected);
  if (!value) return summary; // No expectation → nothing done (never an error on the boot path)

  // No usable inventory means there is nothing to compare against — never "everything is missing".
  // A real inventory always carries a `plugins` array; anything else is a caller bug, and
  // reconcile stays a no-op rather than installing the whole set blindly.
  if (!inventory || typeof inventory !== 'object' || !Array.isArray(inventory.plugins)) return summary;

  // The EFFECTIVE harness set (register ∪ contributed). Computed BEFORE the inventory read, so a
  // v1 expectation with no contributed entries reads no real harness config at all.
  const harnessExpected = effectiveHarness(value, listHarnessPlugins);
  // SAFETY: the owner-written REGISTER half alone (contributed list forced empty). Its ids may be
  // installed on any trigger; an id that is ONLY contributed installs on `trigger:'fix'` alone.
  const registerHarness = effectiveHarness(value, () => []);
  const registerHarnessIds = new Set();
  for (const host of HARNESS_HOSTS) {
    for (const entry of registerHarness[host] || []) registerHarnessIds.add(`${host} ${harnessId(entry)}`);
  }
  const harnessWanted = HARNESS_HOSTS.some((host) => (harnessExpected[host] || []).length > 0);
  const harnessInventory = harnessWanted ? _readHarnessInventoryAll(readHarnessInventory) : { claude: [], codex: [] };

  let box = null;
  try {
    box = drift.computeBoxDrift(
      value,
      { plugins: { ctm: inventory, memda: null, harness: harnessInventory } },
      { listHarnessPlugins },
    );
  } catch {
    // expected: a malformed inventory is "nothing to compare"; reconcile never throws on the boot path
    return summary;
  }
  const ctm = (box && box.hosts && box.hosts.ctm) || { missing: [], mismatch: [], extra: [] };

  const byId = new Map();
  for (const entry of value.plugins) {
    if (entry && entry.id != null && !byId.has(entry.id)) byId.set(entry.id, entry);
  }

  // Every id that is missing or mismatched, once, in id order. No spec → needsSource; the rest
  // are install work.
  const ids = new Set();
  for (const row of ctm.missing || []) if (row && row.id != null) ids.add(row.id);
  for (const row of ctm.mismatch || []) if (row && row.id != null) ids.add(row.id);
  const work = [];
  for (const id of [...ids].sort(_byId)) {
    const entry = byId.get(id);
    if (!entry) continue;
    if (_hasSpec(entry)) work.push(entry);
    else summary.needsSource.push(id);
  }

  // The harness entries to install — every MISSING effective entry, in id order. A present entry
  // (and a merely disabled or version-mismatched one) is NOT work here: this run only fills a gap.
  const harnessById = new Map();
  for (const host of HARNESS_HOSTS) {
    for (const entry of harnessExpected[host] || []) {
      harnessById.set(`${host} ${harnessId(entry)}`, { host, id: harnessId(entry), entry });
    }
  }
  const harnessWork = [];
  const harnessBox = (box && box.harness) || {};
  for (const host of HARNESS_HOSTS) {
    const missing = (harnessBox[host] && harnessBox[host].missing) || [];
    for (const row of missing) {
      const hit = row && row.id != null ? harnessById.get(`${host} ${row.id}`) : null;
      if (!hit) continue;
      // SAFETY: an unattended boot/register pass never installs a PLUGIN-CONTRIBUTED entry — it
      // is shown as drift (the report/collector carry it) but installed only by the owner's `fix`. A
      // register-written entry (`value.harness`) installs on any trigger.
      if (trigger !== 'fix' && !registerHarnessIds.has(`${host} ${hit.id}`)) continue;
      harnessWork.push(hit);
    }
  }
  harnessWork.sort((a, b) => _byId(a.id, b.id));

  if (work.length > 0 || harnessWork.length > 0) {
    const deadlineMs = Number.isFinite(options.deadlineMs) && options.deadlineMs >= 0 ? options.deadlineMs : DEFAULT_DEADLINE_MS;
    const token = { expired: false };
    const ctx = {
      engine: injectedEngine || _defaultEngine(),
      layout,
      deps,
      fs: (deps && deps.fs) || nodeFs,
      trust: options.trust,
      allowScripts: options.allowScripts,
    };
    const run = async () => {
      if (work.length > 0) await _installAll(work, ctx, summary, token);
      if (harnessWork.length > 0) {
        await _installHarnessAll(harnessWork, harnessEngine || _defaultHarnessEngine(), summary, token);
      }
    };
    const outcome = await _raceDeadline(run(), deadlineMs, token);
    if (outcome === DEADLINE) {
      const recorded = new Set([...summary.installed, ...summary.failed.map((row) => row.id)]);
      for (const entry of work) {
        if (!recorded.has(entry.id)) summary.failed.push({ id: entry.id, code: FAILURE_CODES.DEADLINE });
      }
      const recordedHarness = new Set([...summary.harnessInstalled, ...summary.harnessFailed].map((row) => row.id));
      for (const item of harnessWork) {
        if (!recordedHarness.has(item.id)) summary.harnessFailed.push({ id: item.id, host: item.host, code: FAILURE_CODES.DEADLINE });
      }
    }
  }

  // Extras are reported, never removed. Only `strictExtras` disables them, and only through the
  // injected writer (there is no disabled-list writer in core yet — see the module header).
  if (value.strictExtras === true) {
    const extras = (ctm.extra || []).map((row) => row && row.id).filter((id) => id != null).map(String);
    if (extras.length > 0) {
      if (disabledList && typeof disabledList.add === 'function') {
        try {
          await Promise.resolve(disabledList.add(extras));
        } catch {
          // expected: a disabled-list writer that throws must not fail the reconcile; the ids are still
          // reported so the caller can see them
        }
      }
      summary.disabledExtras.push(...extras);
    }
  }

  // Boot runs before load, so it never needs a restart; every other trigger does when it changed
  // something.
  summary.pendingRestart = trigger !== 'boot' && (summary.installed.length > 0 || summary.disabledExtras.length > 0);
  return summary;
}

module.exports = { reconcile, FAILURE_CODES, DEFAULT_DEADLINE_MS };
