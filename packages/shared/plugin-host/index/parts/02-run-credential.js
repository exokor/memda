'use strict';
const S = require('../state');
const ppluginError = require('./01-plugin-error');
// The additive `api.harness` registries + the readiness runner. Both are leaves (they
// require none of the split parts), so a lazy-loading wrapper here can read them without a cycle.
const harnessRegistry = require('../../harness-registry');
const harnessReadiness = require('../../harness-readiness');
// The git identity probe + Inventory view live in a sibling module so the record
// builder here and the exported `pluginInventory()` share one bounded, silent implementation.
const inventory = require('../../inventory');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const API_VERSION = 1;



// ── Loading ────────────────────────────────────────────────────────────────

// package.json of the plugin (nearest one above its entry file), or null.
function readPluginPackage(resolved) {
  let dir = path.dirname(resolved);
  for (;;) {
    const file = path.join(dir, 'package.json');
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) return null; // unreadable or invalid JSON: ignore
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Decide whether a plugin's declared API version is one this host supports. The version
 * MUST come from `package.json` `memda.apiVersion` (like VS Code's required `engines.vscode`); when
 * the module also exports one the two must agree. Returns `{ version }` or `{ error, code? }`.
 *
 * The rule moved to `manifest-check.js` (one rule, two callers — the load path and the
 * install engine); this is the exported (mod, resolved) adapter over it. The load path itself calls
 * `checkManifest()`.
 */
function checkApiVersion(mod, resolved) {
  const check = S.checkManifestApiVersion(readPluginPackage(resolved), { exported: mod, supported: S.SUPPORTED_API_VERSIONS });
  return check.ok ? { version: check.apiVersion } : { error: check.message, code: check.code };
}

/**
 * Features a plugin declares (package.json or the export; both must agree).
 * The rule moved to `manifest-check.js`; this is the exported (mod, resolved) adapter over it.
 * Returns `{ features }` or `{ error, code? }`.
 */
function checkRequiredFeatures(mod, resolved) {
  const check = S.checkManifestRequiredFeatures(readPluginPackage(resolved), { exported: mod, features: ppluginError.supportedHostFeatures() });
  return check.ok ? { features: check.requiredFeatures } : { error: check.message, code: check.code };
}

function reportFailure(record, message, logger, code) {
  const extra = code ? { code } : {};
  S.state.plugins.push({ ...record, status: 'failed', error: message, ...extra });
  ppluginError.addDiagnostic('error', message, { pluginId: record.id, source: record.source, ...extra });
  try { (logger && logger.warn ? logger : console).warn(`[plugin-host] ${message}`); } catch { /* expected: a broken logger must not turn a plugin failure into a core crash */ }
}

/**
 * Install (or clear, with `null`) the process-wide transport `api.remote.call()` delegates
 * to. Core owns routing (owner resolution, forwarding, deadlines); the plugin host owns nothing but
 * this one seam, so a plugin never learns whether an op ran locally or crossed machines. Reset by
 * resetPluginHost(), so a test that resets the host must reinstall it.
 */
function setRemoteCaller(fn) {
  S.state.remoteCaller = typeof fn === 'function' ? fn : null;
}

/** Install api.instance / api.ingress.setEnabled / api.network before loadPlugins(). */
function setHostAdapters(adapters = {}) {
  if (!adapters || typeof adapters !== 'object') throw new TypeError('setHostAdapters needs an object');
  for (const kind of Object.keys(adapters)) {
    if (!Object.prototype.hasOwnProperty.call(S.state.hostAdapters, kind)) {
      throw new Error(`unknown host adapter "${kind}" (expected ${Object.keys(S.state.hostAdapters).join(', ')})`);
    }
    const value = adapters[kind];
    S.state.hostAdapters[kind] = value && typeof value === 'object' ? value : null;
  }
  return getHostAdapters();
}

/** Drop every installed host adapter (test seam / teardown). */
function clearHostAdapters() {
  for (const kind of Object.keys(S.state.hostAdapters)) S.state.hostAdapters[kind] = null;
}

/** The installed host adapters, as a copy. */
function getHostAdapters() {
  return { ...S.state.hostAdapters };
}

function resolvePluginSpec({ spec, baseDir }, { home, env = process.env } = {}) {
  const expanded = ppluginError.expandHome(spec, home);
  if (path.isAbsolute(expanded) || expanded.startsWith('./') || expanded.startsWith('../') || expanded === '.' || expanded === '..') {
    return S.__require.resolve(path.resolve(baseDir, expanded));
  }
  // Package name: resolve from the config dir, MEMDA_PLUGINS_PATH dirs, the cwd, then the repo root.
  return S.__require.resolve(expanded, { paths: [baseDir, ...ppluginError.pluginSearchPaths(env), process.cwd(), S.resolveRepoRoot(S.__dirname)] });
}

// Rule 1: the id a copy WOULD activate as, knowable from its package.json before the module
// runs — `memda.id` when declared, else the package name (the same fallback plugin-install's
// `pluginIdOf` uses), else the directory name. The module's own exported id is authoritative once it
// has run; a mismatch is refused by checkManifest, so the two agree whenever a manifest declares one.
function predictedPluginId(resolved) {
  const pkg = readPluginPackage(resolved);
  const declared = pkg && pkg.memda && typeof pkg.memda === 'object' && !Array.isArray(pkg.memda) ? pkg.memda.id : undefined;
  if (typeof declared === 'string' && declared) return declared;
  if (pkg && typeof pkg.name === 'string' && pkg.name) return pkg.name;
  return path.basename(path.dirname(resolved));
}

// Rule 1: a copy whose id is already active is SKIPPED (never activated, never a failure).
// Reports `plugin_shadowed` naming the winner and the loser, and returns true when it did.
function reportShadowed(id, resolved, source) {
  const winner = S.state.plugins.find((p) => p.id === id && p.status === 'active');
  if (!winner) return false;
  ppluginError.addDiagnostic('info', `plugin "${id}" from ${resolved} is shadowed by ${winner.path} (${winner.source})`, {
    code: 'plugin_shadowed',
    id,
    winner: { path: winner.path, source: winner.source },
    loser: { path: resolved, source },
  });
  return true;
}

// A plugin checked out OUTSIDE the core tree finds core only through `MEMDA_CORE_DIR` — its own
// `core-dir.js` walks up from the plugin dir for `packages/shared/plugin-host/index.js` and throws
// "core checkout not found … set MEMDA_CORE_DIR" when it misses. The host therefore exports its own
// root before it requires any plugin. Three rules, all load-bearing:
//   * never override a value that is already set (the operator's explicit choice wins, including an
//     empty-looking one the operator set on purpose — only `undefined`/`''` count as unset here);
//   * export only a root that really carries this host's entry file, so a shipped/installed layout
//     that has no such path leaves the plugin's own walk to fail with its own message;
//   * emit `core_dir_exported` once — the guard above makes it idempotent for the process, and
//     `addDiagnostic` keeps only the bounded tail, so a reload cannot multiply it.
const HOST_ENTRY_RELPATH = path.join('packages', 'shared', 'plugin-host', 'index.js');

function ensureCoreDirExported() {
  const current = process.env.MEMDA_CORE_DIR;
  if (typeof current === 'string' && current) return;
  let root = null;
  try {
    root = S.resolveRepoRoot(S.__dirname);
  } catch {
    return; // expected: an installed release carries no runtime marker beside the host — leave it unset
  }
  if (!root || !fs.existsSync(path.join(root, HOST_ENTRY_RELPATH))) return;
  process.env.MEMDA_CORE_DIR = root;
  ppluginError.addDiagnostic('info', `MEMDA_CORE_DIR was unset; exported the core checkout at ${root}`, { code: 'core_dir_exported', dir: root });
}

// Identity fields every loaded record carries. A 'dev' override keeps the caller's
// sha/dirty and also reports `commit` = sha; any other source is probed from its package directory,
// so an installed or in-tree copy reports the commit it was loaded from too. `gitRunner` is the
// injectable spawn seam (tests pass a hung stub); it defaults to the bounded real spawn.
function recordIdentity(source, { dir, sha, dirty, gitRunner }) {
  if (source === 'dev') {
    const commit = sha === undefined ? null : sha;
    return { sha: commit, dirty: dirty === undefined ? null : dirty, commit };
  }
  const { commit, dirty: isDirty } = inventory.readGitIdentity(dir, { spawn: gitRunner });
  return { commit, dirty: isDirty };
}

// The package.json `name`, or null; the inventory's `name` field.
function packageName(pkg) {
  return pkg && typeof pkg.name === 'string' && pkg.name ? pkg.name : null;
}

// The directory whose git work tree the copy belongs to — the nearest package.json above
// the entry file (the same walk readPluginPackage does), or the entry's own directory when there is
// none. `git -C <packageDir>` is the lookup.
function packageDir(resolved) {
  const entryDir = path.dirname(resolved);
  for (let dir = entryDir; ;) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return entryDir;
    dir = parent;
  }
}

function activateOne(resolved, source, { host, logger, sha, dirty, gitRunner } = {}) {
  // Before any plugin module is required, hand out-of-tree plugins the way back to core (see
  // ensureCoreDirExported). Deliberately here rather than at the top of loadPlugins: a load with
  // nothing to activate (no config, no env, no in-tree dir) must stay silent about diagnostics.
  ensureCoreDirExported();
  // Checked BEFORE `require()`, by the resolved package's own `name`
  // — the module id is unknowable until the module has run, so a plugin that crashes on load could
  // never be disabled by id. In-tree (`plugins/*`) plugins are matched by package name the same way.
  const pkg = readPluginPackage(resolved);
  const dir = path.dirname(resolved);
  // Computed once per load, before any require(). Bounded and silent — a non-repo or a
  // missing git reads as `{ commit: null, dirty: null }` and never fails the load.
  const identity = recordIdentity(source, { dir: packageDir(resolved), sha, dirty, gitRunner });
  const disabled = S.readDisabled({ configPath: ppluginError.currentConfigPath(), report: ppluginError.reportSettingDiagnostic });
  if (pkg && typeof pkg.name === 'string' && pkg.name && disabled.has(pkg.name)) {
    const record = { id: path.basename(dir), name: pkg.name, source, path: resolved, status: 'disabled', ...identity };
    S.state.plugins.push(record);
    ppluginError.addDiagnostic('warn', `plugin ${pkg.name} is disabled in ${ppluginError.currentConfigPath()}`, { pluginId: record.id, source });
    return;
  }
  // Rule 1: the id is known BEFORE activation (package.json), so a second copy of an active id
  // is skipped here, before the module is even required.
  if (reportShadowed(predictedPluginId(resolved), resolved, source)) return;
  let mod;
  try {
    mod = S.__require(resolved); // dynamic: plugin module path comes from user config
  } catch (error) {
    reportFailure({ id: path.basename(dir), name: packageName(pkg), source, path: resolved, ...identity }, `failed to load plugin ${resolved}: ${error.message}`, logger);
    return;
  }
  const id = mod && typeof mod.id === 'string' && mod.id ? mod.id : null;
  const record = { id: id || path.basename(dir), name: packageName(pkg), source, path: resolved, ...identity };
  if (!id || typeof mod.activate !== 'function') {
    reportFailure(record, `plugin ${resolved} must export { id, apiVersion, activate }`, logger);
    return;
  }
  // One rule, two callers — the same checkManifest() the install engine runs on a
  // packed package.json. A plugin needing a feature this build lacks is refused
  // before it registers. Diagnostics, codes and messages are exactly the earlier ones.
  const manifest = S.checkManifest(pkg, {
    exported: mod, supported: S.SUPPORTED_API_VERSIONS, features: ppluginError.supportedHostFeatures(),
  });
  if (!manifest.ok) {
    if (manifest.apiVersion !== undefined) record.apiVersion = manifest.apiVersion;
    reportFailure(record, `plugin ${id}: ${manifest.message}`, logger, manifest.code);
    return;
  }
  record.apiVersion = manifest.apiVersion;
  record.requiredFeatures = manifest.requiredFeatures;
  // Rule 1 (the safety net): a module whose exported id disagrees with its package.json id would
  // slip past the pre-require check; skip it here too, as the diagnostic rather than a failure.
  if (reportShadowed(id, resolved, source)) return;
  const undo = [];
  try {
    const result = mod.activate(ppluginError.createApi(id, undo, { host, logger, pkg }));
    if (result && typeof result.then === 'function') {
      // activate() must be synchronous so registries are complete before core reads them.
      result.catch(() => { /* expected: reported below as an async-activate misuse */ });
      throw new Error('activate() must be synchronous');
    }
    S.state.plugins.push({ ...record, status: 'active', version: mod.version || null });
  } catch (error) {
    for (const fn of undo.reverse()) {
      try { fn(); } catch { /* expected: rollback of a registry entry is a Map/Array delete and cannot meaningfully fail */ }
    }
    reportFailure(record, `plugin ${id} failed to activate: ${error && error.message}`, logger);
  }
}

/**
 * Load and activate configured plugins once per process. Idempotent: later calls
 * return the same state unless `force` is set (tests). Never throws.
 *
 * `gitRunner` is the injectable git spawn seam (defaults to `child_process.spawnSync`);
 * tests pass a stub to prove a hung git degrades to `commit:null` instead of stalling the load.
 */
function loadPlugins({ host = 'unknown', env = process.env, home, configPath, logger = console, force = false, repoRoot, gitRunner } = {}) {
  if (S.state.loaded && !force) return getStatus();
  if (force) resetPluginHost();
  S.state.loaded = true;
  S.state.host = host;
  S.state.loadOptions = { env, home, configPath };
  // Set ONCE — "pending restart" is a manifest `changedAt` later than this.
  if (!S.state.bootedAt) S.state.bootedAt = new Date().toISOString();
  if (env.MEMDA_NO_PLUGINS === '1') return getStatus();

  const seen = new Set();
  const configFile = ppluginError.currentConfigPath();

  // Precedence: devOverrides load FIRST, so a config or installed copy of the same id is
  // shadowed by rule 1. A missing override directory is reported and the installed copy loads later.
  for (const [id, dir] of Object.entries(ppluginError.readDevOverrides({ env, home, configPath }))) {
    let resolved = null;
    try {
      resolved = resolvePluginSpec({ spec: dir, baseDir: path.dirname(configFile) }, { home, env });
    } catch {
      /* expected: an override that does not resolve is reported below as missing, not fatal */
      resolved = null;
    }
    if (!resolved) {
      ppluginError.addDiagnostic('warn', `plugin dev override for "${id}" points at a missing directory ${dir}`, { code: 'plugin_dev_override_missing', id, dir, source: 'dev' });
      continue;
    }
    const { sha, dirty } = ppluginError.readGitRevision(dir);
    const pinned = ppluginError.readPinnedFor(id, configFile);
    ppluginError.addDiagnostic('info', `plugin "${id}" uses the dev override at ${dir}`, { code: 'plugin_dev_override', id, dir, sha, dirty, pinned, source: 'dev' });
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    activateOne(resolved, 'dev', { host, logger, sha, dirty, gitRunner });
  }

  for (const entry of ppluginError.readConfiguredPlugins({ env, home, configPath })) {
    let resolved = null;
    try {
      resolved = resolvePluginSpec(entry, { home, env });
    } catch (error) {
      // An id the config lists whose directory is missing/unresolvable. The free-text failure
      // record stays (a test pins it); the named diagnostic is added alongside it.
      ppluginError.addDiagnostic('warn', `cannot resolve plugin "${entry.spec}": ${error.message}`, {
        code: 'plugin_expected_absent',
        id: ppluginError.pluginIdFromSpec(entry.spec),
        expectedBy: entry.source === 'env' ? 'MEMDA_PLUGINS' : configFile,
        source: entry.source,
      });
      reportFailure({ id: entry.spec, source: entry.source, path: null }, `cannot resolve plugin "${entry.spec}": ${error.message}`, logger);
      continue;
    }
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    activateOne(resolved, entry.source, { host, logger, gitRunner });
  }

  for (const dir of ppluginError.discoverInTreePlugins(repoRoot)) {
    let resolved = null;
    try {
      resolved = S.__require.resolve(dir);
    } catch (error) {
      reportFailure({ id: path.basename(dir), source: 'in-tree', path: null }, `cannot resolve in-tree plugin "${path.basename(dir)}": ${error.message}`, logger);
      continue;
    }
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    activateOne(resolved, 'in-tree', { host, logger, gitRunner });
  }
  return getStatus();
}

function resetPluginHost({ includeCore = false } = {}) {
  S.state.loaded = false;
  S.state.host = null;
  S.state.loadOptions = null;
  S.state.plugins = [];
  S.state.diagnostics = [];
  S.state.registries = ppluginError.emptyRegistries();
  S.state.remoteCaller = null;
  // The harness registries + the readiness cache are per-process state too.
  harnessRegistry.reset();
  harnessReadiness.resetCache();
  if (includeCore) S.corePlugins.length = 0;
  for (const core of S.corePlugins) activateCorePlugin(core);
} // { id, activate }

function activateCorePlugin(core) {
  const undo = [];
  try {
    core.activate(ppluginError.createApi(core.id, undo, { host: 'core', logger: console }));
  } catch (error) {
    for (const fn of undo.reverse()) {
      try { fn(); } catch { /* expected: rollback of a registry entry is a Map/Array delete and cannot meaningfully fail */ }
    }
    ppluginError.addDiagnostic('error', `core pseudo-plugin ${core.id} failed to activate: ${error && error.message}`, { pluginId: core.id, source: 'core' });
    throw error; // core code: a broken registration is a programming error, never swallowed
  }
}

function registerCorePlugin(id, activate) {
  const pluginId = ppluginError.requireString(id, 'core plugin id');
  if (typeof activate !== 'function') throw new TypeError('core plugin activate must be a function');
  if (S.corePlugins.some((c) => c.id === pluginId)) return false; // idempotent per process
  const core = { id: pluginId, activate };
  activateCorePlugin(core);
  S.corePlugins.push(core);
  return true;
}

function listCorePluginIds() {
  return S.corePlugins.map((c) => c.id);
}

function getStatus() {
  return {
    loaded: S.state.loaded,
    host: S.state.host,
    // When plugins were loaded in this process (null before the first load).
    bootedAt: S.state.bootedAt,
    apiVersion: API_VERSION,
    supportedApiVersions: [...S.SUPPORTED_API_VERSIONS],
    features: ppluginError.supportedHostFeatures(),
    plugins: S.state.plugins.map((p) => ({ ...p })),
    diagnostics: S.state.diagnostics.slice(),
  };
}

function getDiagnostics() {
  return S.state.diagnostics.slice();
}

/**
 * Read-only copies of every registry, keyed by kind: `{ <kind>: [{ key, pluginId }] }`. A map
 * registry keeps its own key; a list registry uses the entry's most identifying field. No live Map or
 * array is exposed, so a caller can inspect (or diff) what is registered without mutating it. Like
 * every other registry reader it loads lazily, so a CLI or worker sees what a daemon would.
 */
function registrySnapshot() {
  ensureLoaded();
  const R = S.state.registries;
  const out = {};
  for (const [kind, map] of Object.entries({
    credentialDetectors: R.credentialDetectors,
    authMethods: R.authMethods,
    managedMcpServers: R.managedMcpServers,
    restrictedHosts: R.restrictedHosts,
    devAllowlist: R.devAllowlist,
    tools: R.tools,
    jobs: R.jobs,
    searchProviders: R.searchProviders,
    routeRules: R.routeRules,
    remoteOps: R.remoteOps,
    ingressListeners: R.ingressListeners,
    managedTunnelSuffixes: R.managedTunnelSuffixes,
    accessMethods: R.accessMethods,
    healthProbes: R.healthProbes,
  })) {
    out[kind] = [...map.entries()].map(([key, entry]) => ({ key, pluginId: entry && entry.pluginId }));
  }
  out.contextFragments = R.contextFragments.map((e) => ({ key: e.text, pluginId: e.pluginId }));
  out.skillDirs = R.skillDirs.map((e) => ({ key: e.dir, pluginId: e.pluginId }));
  out.mcpSuggestions = R.mcpSuggestions.map((e) => ({ key: e.name, pluginId: e.pluginId }));
  out.toolRisk = R.toolRisk.map((e) => ({ key: e.pattern, pluginId: e.pluginId }));
  out.cliWrapperDeny = R.cliWrapperDeny.map((e) => ({ key: e.pathContains || e.siblingFile, pluginId: e.pluginId }));
  out.helperProfiles = R.helperProfiles.map((e) => ({ key: e.label, pluginId: e.pluginId }));
  out.httpRoutes = R.httpRoutes.map((e) => ({ key: `${e.method} ${e.mountPath}`, pluginId: e.pluginId }));
  return out;
}

// Query functions load plugins lazily (host 'auto') so a CLI or worker that never
// called loadPlugins() still sees the same registries as the daemon.
function ensureLoaded() {
  if (!S.state.loaded) loadPlugins({ host: 'auto' });
}

// ── Credential detectors ───────────────────────────────────────────────────

function listCredentialDetectors() {
  ensureLoaded();
  return [...S.state.registries.credentialDetectors.values()];
}

function getCredentialDetector(id) {
  ensureLoaded();
  return S.state.registries.credentialDetectors.get(id) || null;
}

/** Run one detector safely. Returns a normalized result or null. */
function runCredentialDetector(detector, { env = process.env, home } = {}) {
  if (!detector) return null;
  let result = null;
  try {
    result = detector.detect({ env, home: home || env.HOME || os.homedir() });
  } catch (error) {
    ppluginError.addDiagnostic('warn', `credential detector ${detector.id} threw: ${error && error.message}`, { pluginId: detector.pluginId });
    return null;
  }
  if (!result || typeof result !== 'object' || typeof result.then === 'function') return null;
  const headers = result.headers && typeof result.headers === 'object' ? { ...result.headers } : {};
  return {
    detectorId: detector.id,
    label: detector.label,
    provider: detector.provider,
    gateway: detector.gateway,
    authMethod: result.authMethod || detector.authMethod || null,
    baseUrl: typeof result.baseUrl === 'string' ? result.baseUrl : '',
    headers,
    headersRaw: typeof result.headersRaw === 'string' ? result.headersRaw : '',
    source: String(result.source || detector.label),
  };
}

function runCredentialDetectors(opts = {}) {
  const out = [];
  for (const detector of listCredentialDetectors()) {
    if (opts.provider && detector.provider !== opts.provider) continue;
    const result = runCredentialDetector(detector, opts);
    if (result) out.push(result);
  }
  return out;
}

function maskSecret(value) {
  const text = String(value || '');
  if (!text) return '';
  // Display only: the last 4 characters, never a prefix (a prefix names the vendor and narrows the key).
  if (text.length <= 12) return '\u2022\u2022\u2022\u2022';
  return '\u2022\u2022\u2022\u2022' + text.slice(-4);
}

/** Detector listing safe to send to a browser: header values masked, never raw. */
function describeCredentialDetectors(opts = {}) {
  return listCredentialDetectors().map((detector) => {
    const result = runCredentialDetector(detector, opts);
    return {
      id: detector.id,
      label: detector.label,
      provider: detector.provider,
      authMethod: detector.authMethod,
      gateway: detector.gateway,
      detected: Boolean(result),
      source: result ? result.source : null,
      baseUrl: result ? result.baseUrl : null,
      headers: result ? Object.fromEntries(Object.entries(result.headers).map(([k, v]) => [k, maskSecret(v)])) : {},
    };
  });
}

function serializeHeaders(headers) {
  return Object.entries(headers || {}).map(([k, v]) => `${k}: ${v}`).join('\n');
}

/**
 * Env injection for detected Anthropic-compatible gateways: only when the process has
 * no real key and no custom headers yet. Mirrors the historical boot-time behaviour.
 * Returns the detector id that was applied, or null.
 */
function applyDetectedCredentialEnv({ env = process.env, home, logger = console } = {}) {
  const homeDir = home || env.HOME;
  const hasRealKey = env.ANTHROPIC_API_KEY && env.ANTHROPIC_API_KEY !== 'sk-ant-api03-unused';
  if (env.ANTHROPIC_CUSTOM_HEADERS_B64 || hasRealKey || !homeDir) return null;
  for (const detector of listCredentialDetectors()) {
    if (detector.provider !== 'anthropic' || !detector.injectEnv) continue;
    const result = runCredentialDetector(detector, { env, home: homeDir });
    if (!result) continue;
    const raw = result.headersRaw || serializeHeaders(result.headers);
    if (!raw) continue;
    env.ANTHROPIC_CUSTOM_HEADERS_B64 = Buffer.from(raw).toString('base64');
    if (!env.ANTHROPIC_CUSTOM_HEADERS) env.ANTHROPIC_CUSTOM_HEADERS = raw;
    if (!env.ANTHROPIC_AUTH_TOKEN) env.ANTHROPIC_AUTH_TOKEN = 'sk-ant-api03-unused';
    if (!env.ANTHROPIC_BASE_URL && result.baseUrl) env.ANTHROPIC_BASE_URL = result.baseUrl;
    try { if (logger && logger.log) logger.log(`[plugin-host] applied detected gateway credentials (${detector.id})`); } catch { /* expected: logging is best-effort */ }
    return detector.id;
  }
  return null;
}

// ── Auth methods ───────────────────────────────────────────────────────────

function listAuthMethods() {
  ensureLoaded();
  return [...S.state.registries.authMethods.values()];
}

function getAuthMethod(id) {
  ensureLoaded();
  return S.state.registries.authMethods.get(id) || null;
}

function getValidAuthMethods() {
  ensureLoaded();
  return [...S.BUILTIN_AUTH_METHODS, ...S.state.registries.authMethods.keys()];
}

function isValidAuthMethod(id) {
  ensureLoaded();
  return S.BUILTIN_AUTH_METHODS.includes(id) || S.state.registries.authMethods.has(id);
}

/** Registered (plugin) auth methods that need no API key, optionally for one provider type. */
function getKeylessPluginAuthMethods(providerType) {
  return listAuthMethods()
    .filter((m) => m.keyless && (!providerType || m.providers.includes(providerType)))
    .map((m) => m.id);
}

// ── Other registries ───────────────────────────────────────────────────────

function listManagedMcpServers() {
  ensureLoaded();
  return [...S.state.registries.managedMcpServers.values()];
}

function listRestrictedHosts() {
  ensureLoaded();
  return [...S.state.registries.restrictedHosts.values()].map((e) => e.host);
}

function listDevAllowlist() {
  ensureLoaded();
  return [...S.state.registries.devAllowlist.values()].map((e) => e.host);
}

function listTools() {
  ensureLoaded();
  return [...S.state.registries.tools.values()];
}

function getTool(name) {
  ensureLoaded();
  return S.state.registries.tools.get(name) || null;
}

/** Tool definitions in the same shape as core's built-in tool definitions. */
function listToolDefinitions() {
  return listTools().map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema }));
}

function listContextFragments() {
  ensureLoaded();
  return S.state.registries.contextFragments.map((f) => f.text);
}

function listSkillDirs() {
  ensureLoaded();
  return S.state.registries.skillDirs.map((s) => ({ dir: s.dir, pluginId: s.pluginId }));
}

function listMcpSuggestions() {
  ensureLoaded();
  return S.state.registries.mcpSuggestions.slice();
}

function listToolRiskOverrides() {
  ensureLoaded();
  return S.state.registries.toolRisk.map((r) => ({ pattern: r.pattern, level: r.level }));
}

function listCliWrapperDenyPatterns() {
  ensureLoaded();
  return S.state.registries.cliWrapperDeny.map((r) => ({ pathContains: r.pathContains, siblingFile: r.siblingFile, reason: r.reason }));
}

function listHelperProfilePatterns() {
  ensureLoaded();
  return S.state.registries.helperProfiles.map((r) => ({ dirPattern: r.dirPattern, projectIdPattern: r.projectIdPattern, label: r.label }));
}

// ── Registries ───────────────────────────────────────────────────────
// These readers sit on the request path (every trust decision in transport-security.js), so unlike
// the readers above they NEVER lazy-load: they read what is registered now. No sync fs on a request.

function listIngressListeners() {
  return [...S.state.registries.ingressListeners.values()];
}

// The listener a socket was accepted on, by its { pluginId, listenerId } mark, or null.
function getIngressListener(pluginId, listenerId) {
  return S.state.registries.ingressListeners.get(`${pluginId}:${listenerId}`) || null;
}

function listManagedTunnelSuffixes() {
  return [...S.state.registries.managedTunnelSuffixes.keys()];
}

// The product transport label for a host under a registered suffix, or ''; the LONGEST suffix wins.
function managedTunnelProviderFor(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return '';
  let best = null;
  for (const entry of S.state.registries.managedTunnelSuffixes.values()) {
    if (!host.endsWith(entry.suffix)) continue;
    if (!best || entry.suffix.length > best.suffix.length) best = entry;
  }
  return best ? best.label : '';
}

// The default origin core falls back to for its remote transport, or ''; the FIRST entry with one wins.
function defaultManagedTunnelOrigin() {
  for (const entry of S.state.registries.managedTunnelSuffixes.values()) {
    if (entry.defaultOrigin) return entry.defaultOrigin;
  }
  return '';
}

function listHttpRoutes(routeHost) {
  return S.state.registries.httpRoutes.filter((r) => !routeHost || r.host === routeHost);
}

// The plugin route for (host, method, pathname), or null. Exact path match only.
function matchHttpRoute(routeHost, method, pathname) {
  const m = String(method || '').toUpperCase();
  const p = String(pathname || '');
  const want = p.length > 1 ? p.replace(/\/+$/, '') : p;
  if (!want.startsWith('/api/plugins/')) return null;
  return listHttpRoutes(routeHost).find((r) => r.method === m && r.mountPath === want) || null;
}

function listAccessMethods() {
  return [...S.state.registries.accessMethods.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

function listHealthProbes() {
  return [...S.state.registries.healthProbes.values()];
}

// ── Plugin config / storage / jobs / search / routing / remote ─────────────

/** Deep-frozen `pluginConfig[pluginId]` view, re-read from disk on every call. */
function getPluginConfig(pluginId) {
  ensureLoaded();
  return ppluginError.readPluginConfig(pluginId);
}

/** Absolute `<data>/plugins/<pluginId>` directory, created (mode 0700) if needed. */
function pluginDataDir(pluginId) {
  ensureLoaded();
  return ppluginError.resolvePluginDataDir(pluginId);
}

function listJobs() {
  ensureLoaded();
  return [...S.state.registries.jobs.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function listSearchProviders() {
  ensureLoaded();
  return [...S.state.registries.searchProviders.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function listRouteRules() {
  ensureLoaded();
  return [...S.state.registries.routeRules.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function getRemoteOp(pluginId, name) {
  ensureLoaded();
  return S.state.registries.remoteOps.get(`${pluginId}:${name}`) || null;
}

/** Registered tools that opted into MCP exposure, in `listToolDefinitions()` shape. */
function listMcpTools() {
  return listTools()
    .filter((t) => t.mcp && t.mcp.expose === true)
    .map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema, mcp: t.mcp }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
// ── The harness namespace readers ────────────────────────────────────────────────
// These load plugins lazily (host 'auto'), exactly like the other registry readers, so a CLI or
// worker sees the same harness registries as the daemon. The registries themselves live in
// harness-registry.js; the readiness runner in harness-readiness.js.

function listHarnessPlugins() {
  ensureLoaded();
  return harnessRegistry.listHarnessPlugins();
}

function listBackendSelectors() {
  ensureLoaded();
  return harnessRegistry.listBackendSelectors();
}

function applyBackendSelections(map, opts) {
  ensureLoaded();
  return harnessRegistry.applyBackendSelections(map, opts);
}

function listReadinessProbes() {
  ensureLoaded();
  return harnessRegistry.listReadinessProbes();
}

function runHarnessReadiness(opts) {
  ensureLoaded();
  return harnessReadiness.runHarnessReadiness(opts);
}

function getHarnessReadiness(opts) {
  ensureLoaded();
  return harnessReadiness.getHarnessReadiness(opts);
}

exports.listHarnessPlugins = listHarnessPlugins;
exports.listBackendSelectors = listBackendSelectors;
exports.applyBackendSelections = applyBackendSelections;
exports.listReadinessProbes = listReadinessProbes;
exports.runHarnessReadiness = runHarnessReadiness;
exports.getHarnessReadiness = getHarnessReadiness;
exports.readPluginPackage = readPluginPackage;
// The dispatcher (packages/ctm/bin/plugin-hook.js) exports the core dir before requiring a
// contributed module, exactly as the load path does before requiring a plugin's main module.
exports.ensureCoreDirExported = ensureCoreDirExported;
exports.checkApiVersion = checkApiVersion;
exports.checkRequiredFeatures = checkRequiredFeatures;
exports.reportFailure = reportFailure;
exports.setRemoteCaller = setRemoteCaller;
exports.setHostAdapters = setHostAdapters;
exports.clearHostAdapters = clearHostAdapters;
exports.getHostAdapters = getHostAdapters;
exports.resolvePluginSpec = resolvePluginSpec;
exports.activateOne = activateOne;
exports.loadPlugins = loadPlugins;
exports.resetPluginHost = resetPluginHost;
exports.activateCorePlugin = activateCorePlugin;
exports.registerCorePlugin = registerCorePlugin;
exports.listCorePluginIds = listCorePluginIds;
exports.getStatus = getStatus;
// The Inventory sibling of getStatus(). Re-exported through the entry (init/01.js).
exports.pluginInventory = inventory.pluginInventory;
exports.getDiagnostics = getDiagnostics;
exports.registrySnapshot = registrySnapshot;
exports.predictedPluginId = predictedPluginId;
exports.reportShadowed = reportShadowed;
exports.ensureLoaded = ensureLoaded;
exports.listCredentialDetectors = listCredentialDetectors;
exports.getCredentialDetector = getCredentialDetector;
exports.runCredentialDetector = runCredentialDetector;
exports.runCredentialDetectors = runCredentialDetectors;
exports.maskSecret = maskSecret;
exports.describeCredentialDetectors = describeCredentialDetectors;
exports.serializeHeaders = serializeHeaders;
exports.applyDetectedCredentialEnv = applyDetectedCredentialEnv;
exports.listAuthMethods = listAuthMethods;
exports.getAuthMethod = getAuthMethod;
exports.getValidAuthMethods = getValidAuthMethods;
exports.isValidAuthMethod = isValidAuthMethod;
exports.getKeylessPluginAuthMethods = getKeylessPluginAuthMethods;
exports.listManagedMcpServers = listManagedMcpServers;
exports.listRestrictedHosts = listRestrictedHosts;
exports.listDevAllowlist = listDevAllowlist;
exports.listTools = listTools;
exports.getTool = getTool;
exports.listToolDefinitions = listToolDefinitions;
exports.listContextFragments = listContextFragments;
exports.listSkillDirs = listSkillDirs;
exports.listMcpSuggestions = listMcpSuggestions;
exports.listToolRiskOverrides = listToolRiskOverrides;
exports.listCliWrapperDenyPatterns = listCliWrapperDenyPatterns;
exports.listHelperProfilePatterns = listHelperProfilePatterns;
exports.listIngressListeners = listIngressListeners;
exports.getIngressListener = getIngressListener;
exports.listManagedTunnelSuffixes = listManagedTunnelSuffixes;
exports.managedTunnelProviderFor = managedTunnelProviderFor;
exports.defaultManagedTunnelOrigin = defaultManagedTunnelOrigin;
exports.listHttpRoutes = listHttpRoutes;
exports.matchHttpRoute = matchHttpRoute;
exports.listAccessMethods = listAccessMethods;
exports.listHealthProbes = listHealthProbes;
exports.getPluginConfig = getPluginConfig;
exports.pluginDataDir = pluginDataDir;
exports.listJobs = listJobs;
exports.listSearchProviders = listSearchProviders;
exports.listRouteRules = listRouteRules;
exports.getRemoteOp = getRemoteOp;
exports.listMcpTools = listMcpTools;
