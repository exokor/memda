'use strict';
const S = require('../state');
// The additive `api.harness` registries + validation live in a sibling leaf module so the
// api object below stays thin wiring and the module requires none of the split parts back.
const harnessRegistry = require('../../harness-registry');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const API_VERSION = 1;
const MAX_DIAGNOSTICS = 200;
const PLUGIN_ID_RE = /^[a-z0-9-]{1,40}$/;
const DEFAULT_REMOTE_DEADLINE_MS = 8000;
const INGRESS_ID_RE = /^[a-z0-9-]{1,40}$/;



function pluginError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** The features this process can serve (`getStatus().features` + the feature gate). */
function supportedHostFeatures() {
  return S.HOST_API_FEATURES.filter((feature) => {
    const required = S.FEATURE_ADAPTER_METHODS[feature];
    if (!required) return true;
    const adapter = S.state.hostAdapters[required[0]];
    return !!adapter && required[1].every((name) => typeof adapter[name] === 'function');
  });
}

/** The host adapter behind one api namespace, else `plugin_feature_unsupported`. */
function requireHostAdapter(kind, methods, feature) {
  const adapter = S.state.hostAdapters[kind];
  if (!adapter || methods.some((name) => typeof adapter[name] !== 'function')) {
    throw pluginError(S.PLUGIN_CODES.FEATURE_UNSUPPORTED, `${S.PLUGIN_CODES.FEATURE_UNSUPPORTED}: this host does not implement ${feature} (api.${kind}.${methods[0]})`);
  }
  return adapter;
}

/** Bare https origin only; anything else is `plugin_origin_invalid`. */
function validatePluginOrigin(origin) {
  let normalized = '';
  try {
    normalized = requireHttpsOrigin(origin, 'plugin origin');
  } catch (error) {
    return { error: pluginError(S.PLUGIN_CODES.ORIGIN_INVALID, error.message) };
  }
  return { origin: normalized };
}

function emptyRegistries() {
  return {
    credentialDetectors: new Map(), // id -> detector
    authMethods: new Map(), // id -> method info
    managedMcpServers: new Map(), // name -> { name, serverClass, censusPattern }
    restrictedHosts: new Map(), // lower-cased host -> { host, pluginId }
    devAllowlist: new Map(), // lower-cased host -> { host, pluginId }
    tools: new Map(), // name -> tool
    jobs: new Map(), // `plugin:<pluginId>:<name>` -> job
    searchProviders: new Map(), // id -> provider
    routeRules: new Map(), // name -> rule
    remoteOps: new Map(), // `<pluginId>:<name>` -> op
    contextFragments: [], // { text, pluginId }
    skillDirs: [], // { dir, pluginId }
    mcpSuggestions: [], // { serverPattern, name, description, pluginId }
    toolRisk: [], // { pattern, level, pluginId }
    cliWrapperDeny: [], // { pathContains?, siblingFile?, reason, pluginId }
    helperProfiles: [], // { dirPattern, projectIdPattern?, label, pluginId }
    // Additive namespaces.
    ingressListeners: new Map(), // `${pluginId}:${id}` -> listener (data; core interprets trust)
    managedTunnelSuffixes: new Map(), // lower-cased suffix -> { suffix, pluginId, label, defaultOrigin }
    httpRoutes: [], // { pluginId, host, access, cors, method, path, mountPath, handler }
    accessMethods: new Map(), // `${pluginId}:${id}` -> method descriptor
    healthProbes: new Map(), // `${pluginId}:${id}` -> probe
  };
}

function validateIngressTrust(trust) {
  if (!trust || typeof trust !== 'object') throw new TypeError('ingress listener needs a trust policy');
  if (typeof trust.host !== 'function') throw new TypeError('trust.host must be a function returning the trusted Host');
  // OPTIONAL `trust.hosts` — every hostname this listener serves, its declared
  // `host()` first. Core reads it only on the WS-upgrade admission path (a relay serves its own
  // name plus any held alias). A non-function value is a plugin bug, not a policy; absent means
  // "host() only", exactly the earlier policy shape.
  if (trust.hosts !== undefined && typeof trust.hosts !== 'function') {
    throw new TypeError('trust.hosts must be a function returning the served Host names');
  }
  const fixed = { clientIp: 'xff-first', scheme: 'https', originMustMatchHost: true, stepUpRequired: true, notLoopback: true };
  for (const [key, value] of Object.entries(fixed)) {
    if (trust[key] !== value) throw new Error(`trust.${key} must be ${JSON.stringify(value)} in plugin API v1`);
  }
  const policy = { host: trust.host, ...fixed };
  if (typeof trust.hosts === 'function') policy.hosts = trust.hosts;
  return Object.freeze(policy);
}

// An origin a plugin offers as core's default for its own transport — bare `https://host[:port]`
// only, stored as `new URL().origin`; everything else throws, exactly like a bad suffix.
function requireHttpsOrigin(value, what) {
  const raw = requireString(value, what);
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`invalid ${what} "${raw}" (want "https://host")`);
  }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error(`invalid ${what} "${raw}" (want "https://host")`);
  }
  return url.origin;
}

function validateFsPolicy(fsPolicy) {
  const policy = fsPolicy || {};
  if (policy.dirMode !== undefined && policy.dirMode !== 0o700) throw new Error('fsPolicy.dirMode must be 0o700');
  if (policy.socketMode !== undefined && policy.socketMode !== 0o600) throw new Error('fsPolicy.socketMode must be 0o600');
  if (policy.ownerOnly !== undefined && policy.ownerOnly !== true) throw new Error('fsPolicy.ownerOnly must be true');
  return Object.freeze({ dirMode: 0o700, socketMode: 0o600, ownerOnly: true });
}

/** Run one method's `snapshot(ctx)` and project it (null when none). Core owns caching. */
/** An action's preview route vs this plugin's mounted routes; (p, methodId, actionId?). */
function resolveAccessPreviewRoute(pluginId, methodId, actionId) {
  const method = S.state.registries.accessMethods.get(`${pluginId}:${methodId}`);
  if (!method) return null;
  const action = actionId === undefined || actionId === null
    ? method.actions.find((a) => a && a.preview)
    : method.actions.find((a) => a && String(a.id) === String(actionId));
  if (!action || !action.preview) return null;
  return S.previewRouteRegistration(action.preview, pluginId, S.state.registries.httpRoutes);
}

async function readAccessMethodSnapshot(pluginId, id, ctx) {
  const method = S.state.registries.accessMethods.get(`${pluginId}:${id}`);
  if (!method || typeof method.snapshot !== 'function') return null;
  const raw = await method.snapshot(ctx);
  return S.projectSafeAccessSnapshot(raw, { pluginId });
}

function normalizePluginRoutePath(value) {
  const routePath = requireString(value, 'route.path');
  if (!routePath.startsWith('/') || routePath.includes('..') || /[?#\s]/.test(routePath)) {
    throw new Error(`invalid plugin route path "${routePath}"`);
  }
  return routePath.length > 1 ? routePath.replace(/\/+$/, '') : routePath;
}

function addDiagnostic(level, message, extra = {}) {
  const entry = { level, message: String(message), timestamp: new Date().toISOString(), ...extra };
  S.state.diagnostics.push(entry);
  if (S.state.diagnostics.length > MAX_DIAGNOSTICS) S.state.diagnostics.splice(0, S.state.diagnostics.length - MAX_DIAGNOSTICS);
  return entry;
}

/** A `settings.js` warn diagnostic (message + machine code) on the host's own list. */
function reportSettingDiagnostic(d) { addDiagnostic('warn', d.message, { code: d.code }); }

// ── Configuration ──────────────────────────────────────────────────────────

function defaultConfigPath({ env = process.env, home } = {}) {
  if (env.MEMDA_PLUGINS_CONFIG) return path.resolve(env.MEMDA_PLUGINS_CONFIG);
  const homeDir = home || os.homedir();
  return path.join(homeDir, '.memda', 'config.json');
}

// ── legacy-brand migration ───────────────────────────────────────────────────────────────────
//
// A box migrated from the legacy brand keeps its plugin list in
// `<home>/<legacy homeDirName>/config.json`, a file this host never reads: `readConfiguredPlugins`
// reads only the current config (or `MEMDA_PLUGINS_CONFIG`), so a box whose list lives only there
// loads 0 plugins and says nothing. `legacyConfigHint` is that missing word — a HINT, never a load:
// the legacy list is never read into the specs below.
//
// The legacy directory name comes from the brand table (`packages/installer/lib/brand.js`
// `LEGACY.homeDirName` — the one place a legacy brand spelling survives the OSS export), probed
// exactly as `packages/shared/session-id.js` probes it: the workspace package name first, then a copy
// of the table beside `packages/shared/`. No table reachable (a hand-copied module, a payload
// fragment) means no legacy spelling is known, so there is no path to hint about and the safe base
// — today's silent behaviour — stands.

/** The brand table, or null when this layout carries none (see the probe order above). */
function loadBrandTable() {
  try {
    return require('create-memda/lib/brand.js');
  } catch (error) {
    // HANDLE: the table lives elsewhere in this layout -- probe the copy beside packages/shared next.
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
  }
  try {
    return require('../../../brand.js'); // export: optional (an install may copy the brand table beside packages/shared)
  } catch (error) {
    // HANDLE: no table anywhere (a hand-copied module): no legacy spelling is known.
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return null;
  }
}

let legacyDirNameCache;
/** The legacy brand's home directory name (`LEGACY.homeDirName`), or null with no brand table. */
function legacyHomeDirName() {
  if (legacyDirNameCache === undefined) {
    const table = loadBrandTable();
    legacyDirNameCache = (table && table.LEGACY && table.LEGACY.homeDirName) || null;
  }
  return legacyDirNameCache;
}

/** How many string plugin entries a config file lists; 0 for a missing, unreadable or unparsable file. */
function countConfigPlugins(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    /* expected: a missing or unreadable config file is "no plugins" */
    return 0;
  }
  try {
    const parsed = JSON.parse(raw);
    const list = parsed && Array.isArray(parsed.plugins) ? parsed.plugins : [];
    return list.filter((spec) => typeof spec === 'string' && spec.trim()).length;
  } catch {
    /* expected: malformed JSON is "no plugins", not a host crash */
    return 0;
  }
}

/**
 * The legacy-brand config hint, or null.
 *
 * Non-null only when `MEMDA_PLUGINS_CONFIG` is unset, the current config lists 0 plugins or is
 * absent, and `<home>/<legacy homeDirName>/config.json` parses with `plugins.length > 0`. Returns
 * `{ legacyPath, currentPath, legacyPlugins }`; never throws, and never reads the legacy list into a load.
 */
function legacyConfigHint({ env = process.env, home, configPath } = {}) {
  if (env.MEMDA_PLUGINS_CONFIG) return null;
  const legacyDirName = legacyHomeDirName();
  if (!legacyDirName) return null;
  const currentPath = configPath || defaultConfigPath({ env, home });
  if (countConfigPlugins(currentPath) > 0) return null;
  const legacyPath = path.join(home || os.homedir(), legacyDirName, 'config.json');
  const legacyPlugins = countConfigPlugins(legacyPath);
  return legacyPlugins > 0 ? { legacyPath, currentPath, legacyPlugins } : null;
}

/**
 * Report `legacyConfigHint` once per load: a `warn` diagnostic on the host's list and the one
 * `[plugin-host] legacy_config_ignored ...` logger line. The logger is the caller's, recorded
 * on `S.state.loadLogger` by the loader (init/01.js); with none it is `console`.
 */
function reportLegacyConfigHint({ env, home, configPath } = {}) {
  const hint = legacyConfigHint({ env, home, configPath });
  if (!hint) return null;
  const message = `legacy_config_ignored: ${hint.legacyPath} lists ${hint.legacyPlugins} plugin(s), but this host reads ${hint.currentPath}`;
  addDiagnostic('warn', message, { code: 'legacy_config_ignored', source: 'config' });
  const logger = (S.state && S.state.loadLogger) || null;
  try { (logger && typeof logger.warn === 'function' ? logger : console).warn(`[plugin-host] ${message}`); } catch { /* expected: a broken logger must not turn a hint into a core crash */ }
  return hint;
}

function splitPluginList(value) {
  // Comma or colon separated. Colons are only separators when not part of a
  // Windows drive prefix (`C:\...`), which this host does not otherwise support.
  return String(value || '')
    .split(/[,:]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function readConfiguredPlugins({ env = process.env, home, configPath } = {}) {
  const specs = [];
  const file = configPath || defaultConfigPath({ env, home });
  let raw = null;
  let missing = false;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) missing = true;
    else addDiagnostic('warn', `cannot read plugin config ${file}: ${error.message}`, { source: 'config' });
  }
  // The config the host reads is absent but a legacy-brand sibling exists (a box migrated
  // from the other build family). The sibling is never read; say so once, and only at the default
  // location — an explicit config path (option or MEMDA_PLUGINS_CONFIG) has no brand sibling.
  if (missing) reportBrandSiblingConfig(file, { env, home, configPath });
  if (raw != null) {
    try {
      const parsed = JSON.parse(raw);
      const list = parsed && Array.isArray(parsed.plugins) ? parsed.plugins : [];
      for (const spec of list) {
        if (typeof spec === 'string' && spec.trim()) specs.push({ spec: spec.trim(), source: 'config', baseDir: path.dirname(file) });
        else addDiagnostic('warn', `ignoring non-string plugin entry in ${file}`, { source: 'config' });
      }
    } catch (error) {
      addDiagnostic('warn', `invalid JSON in plugin config ${file}: ${error.message}`, { source: 'config' });
    }
  }
  for (const spec of splitPluginList(env.MEMDA_PLUGINS)) {
    specs.push({ spec, source: 'env', baseDir: process.cwd() });
  }
  // The list this load did NOT read. Reported once per call, never merged into `specs`.
  reportLegacyConfigHint({ env, home, configPath: file });
  return specs;
}

// ── A legacy-brand config the host does NOT read ─────────────────────
//
// The host reads exactly ONE config file (defaultConfigPath). A box migrated from the other build
// family may still carry that family's copy beside it; this host never reads it. When the host's own
// file is absent and such a sibling exists, report it once and keep going. The brand list comes from
// packages/shared/brand-family.js (the one reader of the brand table), never a hard-coded name.

/** The other-brand spellings of `<home>/<product home>/config.json`, this build's own spelling excluded. */
function brandSiblingConfigPaths({ env = process.env, home } = {}) {
  let homeName;
  let familySpellings;
  try {
    homeName = require('../../../product-identity').PRODUCT_HOME_DIR_NAME;
    familySpellings = require('../../../brand-family').familySpellings;
  } catch {
    /* expected: no brand table in this layout means one family, so there is no sibling to report */
    return [];
  }
  const homeDir = home || env.HOME || os.homedir();
  const siblings = new Set(familySpellings(homeName).filter((name) => name && name !== homeName));
  if (siblings.size === 0) return [];
  // Read the directory itself, not a spelling list: the name reported is the one actually on disk
  // (on a case-insensitive filesystem the legacy home directory and its case variant are the same
  // directory, and the first probed spelling would then name a path that does not exist).
  let entries;
  try {
    entries = fs.readdirSync(homeDir, { withFileTypes: true });
  } catch {
    /* expected: an unreadable home means there is no sibling to report */
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && siblings.has(entry.name))
    .map((entry) => path.join(homeDir, entry.name, 'config.json'));
}

/** Warn once when the default config is missing but a legacy-brand sibling file exists. */
function reportBrandSiblingConfig(file, { env = process.env, home, configPath } = {}) {
  if (configPath || env.MEMDA_PLUGINS_CONFIG) return; // an explicit path is exactly what it is
  for (const candidate of brandSiblingConfigPaths({ env, home })) {
    let exists = false;
    try {
      exists = fs.existsSync(candidate);
    } catch {
      /* expected: an unreadable candidate just means "no sibling" */
      exists = false;
    }
    if (!exists) continue;
    addDiagnostic('warn', `plugin config ${file} is missing but a legacy-brand config exists at ${candidate}; the legacy file is not read`, { code: 'config_brand_mismatch', found: candidate, read: file });
    return;
  }
}

// ── host-config dev overrides ─────────────────────────────────────────
//
// `devOverrides: { "<plugin id>": "<absolute dir>" }` in the same file the host reads. Each override
// loads FIRST (source 'dev'), so an installed or config copy of the same id is shadowed (rule 1).

/** The `devOverrides` map from the host config file, home-expanded; `{}` for a missing/invalid file. */
function readDevOverrides({ env = process.env, home, configPath } = {}) {
  const file = configPath || defaultConfigPath({ env, home });
  let raw = null;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    /* expected: readConfiguredPlugins is the one reader that reports an unreadable config */
    return {};
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    /* expected: readConfiguredPlugins is the one reader that reports invalid JSON */
    return {};
  }
  const section = parsed && typeof parsed === 'object' ? parsed.devOverrides : null;
  if (!section || typeof section !== 'object' || Array.isArray(section)) return {};
  const overrides = {};
  for (const id of Object.keys(section)) {
    const dir = section[id];
    if (typeof dir !== 'string' || !dir.trim()) {
      addDiagnostic('warn', `ignoring non-string dev override for "${id}" in ${file}`, { source: 'dev' });
      continue;
    }
    overrides[id] = expandHome(dir.trim(), home);
  }
  return overrides;
}

/** A dev copy's revision: `git -C <dir> rev-parse HEAD` / `status --porcelain`; nulls on any failure. */
function readGitRevision(dir) {
  const { spawnSync } = require('node:child_process');
  const run = (args) => {
    try {
      return spawnSync('git', args, { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      /* expected: a missing git binary or a spawn failure means "no revision to report" */
      return null;
    }
  };
  const head = run(['-C', dir, 'rev-parse', 'HEAD']);
  const sha = head && head.status === 0 && typeof head.stdout === 'string' && head.stdout.trim() ? head.stdout.trim() : null;
  if (!sha) return { sha: null, dirty: null };
  const status = run(['-C', dir, 'status', '--porcelain']);
  const dirty = status && status.status === 0 && typeof status.stdout === 'string' ? status.stdout.trim().length > 0 : null;
  return { sha, dirty };
}

// The install record's own file name, read DIRECTLY — deliberately not through
// `require('../../../plugin-install')`. That require closed a dependency cycle back into this package
// (plugin-install requires the host's `defaultConfigPath`, so the back edge is permanent), which both
// dependency-lint and the SCC-size ratchet refuse. The file is a plain JSON document whose shape is
// frozen by the install engine (schema 1/2: `plugins[]` entries carrying `spec`/`name`/`version`/
// `integrity`), so reading it here costs nothing and copies no logic: `name`/`spec`/`version`/
// `integrity` are data, not behaviour.
const INSTALL_MANIFEST_NAME = 'memda-plugins.json';

/**
 * The installed copy's pin, read straight from `<pluginsDir>/memda-plugins.json`.
 * The manifest keys an entry by package name while a dev override is keyed by plugin id, so the
 * installed package.json under `node_modules/<name>` is what maps one to the other (the same
 * `memda.id || name` rule `checkManifest` enforces; a schema-1 entry with no `name` still matches by
 * `spec`). Absent file, invalid JSON, absent install, unreadable package.json — all "not pinned",
 * never a load failure, and never a throw.
 */
function readPinnedFor(id, configFile) {
  try {
    const pluginsDir = path.dirname(configFile);
    const parsed = JSON.parse(fs.readFileSync(path.join(pluginsDir, INSTALL_MANIFEST_NAME), 'utf8'));
    const entries = parsed && typeof parsed === 'object' && Array.isArray(parsed.plugins) ? parsed.plugins : [];
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const name = typeof entry.name === 'string' && entry.name ? entry.name : null;
      let pkg = null;
      if (name) {
        try {
          pkg = JSON.parse(fs.readFileSync(path.join(pluginsDir, 'node_modules', name, 'package.json'), 'utf8'));
        } catch {
          /* expected: the manifest can outlive the files it names; then it pins nothing */
          pkg = null;
        }
      }
      const resolvedId = pkg && pkg.memda && typeof pkg.memda.id === 'string' && pkg.memda.id ? pkg.memda.id : name;
      if (resolvedId !== id && name !== id && entry.spec !== id) continue;
      const version = typeof entry.version === 'string' && entry.version ? entry.version : (pkg && typeof pkg.version === 'string' ? pkg.version : null);
      const integrity = typeof entry.integrity === 'string' && entry.integrity ? entry.integrity : null;
      return { version, integrity };
    }
    return null;
  } catch {
    /* expected: no readable install record at this layout means "not installed", never a load failure */
    return null;
  }
}

// The id a config entry names, usable before the plugin's package.json is read (a missing
// directory has none). A path names a directory (its basename); a package name is already the id.
function pluginIdFromSpec(spec) {
  const value = String(spec || '').trim();
  if (!value) return '';
  if (value.startsWith('@')) return value; // scoped package name
  if (value.includes('/') || value.includes('\\')) return path.basename(value.replace(/[\\/]+$/, '')) || value;
  return value;
}

// The config file the current load resolved: the explicit `configPath`, else the default
// under the `home`/`env` the loader saw.
function currentConfigPath() {
  const opts = S.state.loadOptions || {};
  return opts.configPath || defaultConfigPath({ env: opts.env || process.env, home: opts.home });
}

// The data root: a trimmed non-empty `MEMDA_DATA_DIR`, else `<home>/.memda/data`.
function currentDataRoot() {
  const opts = S.state.loadOptions || {};
  const env = opts.env || process.env;
  const configured = typeof env.MEMDA_DATA_DIR === 'string' ? env.MEMDA_DATA_DIR.trim() : '';
  if (configured) return configured;
  return path.join(opts.home || os.homedir(), '.memda', 'data');
}

/** Recursively freeze a JSON value (objects/arrays), cycle-safe. */
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/**
 * Read `pluginConfig[pluginId]` from the config file on every call (no cache, so edits
 * apply at the next job tick). Returns a deep-frozen copy, or a frozen `{}` when the
 * file, the `pluginConfig` key, or this plugin's entry is missing or unparsable.
 */
function readPluginConfig(pluginId) {
  const file = currentConfigPath();
  let raw = null;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    /* expected: a missing or unreadable config file means "no plugin config" */
    return deepFreeze({});
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    /* expected: malformed JSON means "no plugin config", not a host crash */
    return deepFreeze({});
  }
  const section = parsed && typeof parsed === 'object' ? parsed.pluginConfig : null;
  const value = section && typeof section === 'object' ? section[pluginId] : undefined;
  if (value == null || typeof value !== 'object') return deepFreeze({});
  return deepFreeze(JSON.parse(JSON.stringify(value)));
}

/** Absolute per-plugin data directory; creates it (mode 0700) and returns the path. */
function resolvePluginDataDir(pluginId) {
  if (typeof pluginId !== 'string' || !PLUGIN_ID_RE.test(pluginId)) throw new Error(`invalid plugin id "${pluginId}"`);
  const dir = path.join(currentDataRoot(), 'plugins', pluginId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// In-tree (`<repoRoot>/plugins/*`) plugin directories. `repoRoot` is injectable for tests;
// otherwise the marker-derived repo root from packages/shared/repo-root.js locates it.
function discoverInTreePlugins(repoRoot) {
  try {
    return inTreePluginDirs({ repoRoot: repoRoot || S.resolveRepoRoot(S.__dirname), fs });
  } catch (error) {
    addDiagnostic('warn', `cannot locate in-tree plugins: ${error.message}`, { source: 'in-tree' });
    return [];
  }
}

function expandHome(spec, home) {
  if (spec === '~') return home || os.homedir();
  if (spec.startsWith('~/')) return path.join(home || os.homedir(), spec.slice(2));
  return spec;
}

// Extra dirs searched for bare package names: `MEMDA_PLUGINS_PATH` (path-delimiter separated), each D as `D/node_modules/<name>`.
function pluginSearchPaths(env = process.env) {
  return String(env.MEMDA_PLUGINS_PATH || '')
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => path.resolve(s));
}

// ── Registration API handed to activate() ─────────────────────────────────

function requireString(value, what) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${what} must be a non-empty string`);
  return value.trim();
}

function createApi(pluginId, undo, { host, logger, pkg }) {
  const { PRODUCT_TOOL_PREFIX, PRODUCT_HOME_DIR_NAME } = require('../../../product-identity');
  const R = S.state.registries;
  const mapAdd = (map, key, entry, kind) => {
    if (map.has(key)) {
      const winner = map.get(key);
      // Name the clash before the throw rolls this plugin's registrations back, so the loser
      // and the winner are both visible in the diagnostics (the first plugin stays fully active).
      addDiagnostic('error', `${kind} "${key}" is already registered by plugin "${winner.pluginId}"`, { code: 'plugin_registry_conflict', kind, key, winner: winner.pluginId, loser: pluginId, source: 'registry' });
      throw new Error(`${kind} "${key}" is already registered by plugin "${winner.pluginId}"`);
    }
    map.set(key, entry);
    undo.push(() => { if (map.get(key) === entry) map.delete(key); });
  };
  const listAdd = (list, entry) => {
    list.push(entry);
    undo.push(() => { const i = list.indexOf(entry); if (i >= 0) list.splice(i, 1); });
  };
  const log = {
    info: (...args) => logger.log(`[plugin:${pluginId}]`, ...args),
    warn: (...args) => logger.warn(`[plugin:${pluginId}]`, ...args),
    error: (...args) => logger.error(`[plugin:${pluginId}]`, ...args),
  };

  return Object.freeze({
    id: pluginId,
    apiVersion: API_VERSION,
    host,
    log,
    // This instance's own identity from core's adapter (never the Memda storage path).
    instance: Object.freeze({
      read() {
        const adapter = S.state.hostAdapters.instance;
        if (!adapter || typeof adapter.read !== 'function') {
          throw pluginError(S.PLUGIN_CODES.FEATURE_UNSUPPORTED, `${S.PLUGIN_CODES.FEATURE_UNSUPPORTED}: this host does not implement instance-v1 (api.instance.read)`);
        }
        const raw = adapter.read();
        return Object.freeze({
          instanceId: requireString(S.readOwnValue(raw, 'instanceId'), 'instance.instanceId'),
          dataDir: requireString(S.readOwnValue(raw, 'dataDir'), 'instance.dataDir'),
          hostname: requireString(S.readOwnValue(raw, 'hostname'), 'instance.hostname'),
          outboundOnly: S.readOwnValue(raw, 'outboundOnly') === true,
        });
      },
    }),
    product: Object.freeze({
      toolName(suffix) {
        if (typeof suffix !== 'string' || suffix.match(/^[a-z][a-z0-9_]{0,60}$/)?.[0] !== suffix) {
          throw new TypeError('invalid tool suffix');
        }
        return PRODUCT_TOOL_PREFIX + suffix;
      },
      homeDir() { return path.join(os.homedir(), PRODUCT_HOME_DIR_NAME); },
    }),
    credentials: Object.freeze({
      registerDetector(detector) {
        const id = requireString(detector && detector.id, 'detector.id');
        if (typeof detector.detect !== 'function') throw new TypeError('detector.detect must be a function');
        mapAdd(R.credentialDetectors, id, {
          id,
          label: String(detector.label || id),
          provider: String(detector.provider || 'anthropic'),
          authMethod: detector.authMethod ? String(detector.authMethod) : null,
          injectEnv: detector.injectEnv !== false,
          gateway: detector.gateway ? String(detector.gateway) : null,
          detect: detector.detect,
          pluginId,
        }, 'credential detector');
      },
    }),
    auth: Object.freeze({
      registerMethod(method) {
        const id = requireString(method && method.id, 'method.id');
        if (S.BUILTIN_AUTH_METHODS.includes(id)) throw new Error(`auth method "${id}" is built in`);
        mapAdd(R.authMethods, id, {
          id,
          label: String(method.label || id),
          description: String(method.description || ''),
          providers: Array.isArray(method.providers) ? method.providers.map(String) : ['anthropic'],
          keyless: method.keyless !== false,
          usesDetectedEnv: method.usesDetectedEnv !== false,
          pluginId,
        }, 'auth method');
      },
    }),
    mcp: Object.freeze({
      registerManagedServer(server) {
        const name = requireString(server && server.name, 'server.name');
        const serverClass = server.serverClass === 'per-session' ? 'per-session' : 'shared';
        let censusPattern = server.censusPattern || null;
        if (typeof censusPattern === 'string') censusPattern = new RegExp(censusPattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        if (censusPattern && !(censusPattern instanceof RegExp)) throw new TypeError('server.censusPattern must be a RegExp or string');
        mapAdd(R.managedMcpServers, name, { name, serverClass, censusPattern, pluginId }, 'managed MCP server');
      },
    }),
    network: Object.freeze({
      // Core applies normalizePublicUrl; rollback withdraws only its own URL.
      registerPublicUrlProvider(id, provider) {
        const key = requireString(id, 'public url provider id');
        if (typeof provider !== 'function') throw new TypeError('public url provider must be a function');
        const adapter = requireHostAdapter('network', ['registerPublicUrlProvider', 'unregisterPublicUrlProvider'], 'public-urls-v1');
        adapter.registerPublicUrlProvider(pluginId, key, provider);
        undo.push(() => {
          try {
            adapter.unregisterPublicUrlProvider(pluginId, key);
          } catch { /* expected: rollback of a registry entry is a Map delete and cannot meaningfully fail */ }
        });
      },
      // Admit one bare public https origin owned by this plugin.
      allowOrigin(origin) {
        const normalized = validatePluginOrigin(origin);
        if (normalized.error) return Promise.reject(normalized.error);
        let adapter = null;
        try {
          adapter = requireHostAdapter('network', ['allowOrigin', 'releaseOrigin'], 'origin-ownership-v1');
        } catch (error) {
          return Promise.reject(error);
        }
        // Recorded synchronously: a later throw releases only this plugin's origin.
        undo.push(() => {
          Promise.resolve()
            .then(() => adapter.releaseOrigin(pluginId, normalized.origin))
            .catch(() => { /* expected: best-effort rollback must not mask the activation error */ });
        });
        return Promise.resolve().then(() => adapter.allowOrigin(pluginId, normalized.origin)).then(() => undefined);
      },
      releaseOrigin(origin) {
        const normalized = validatePluginOrigin(origin);
        if (normalized.error) return Promise.reject(normalized.error);
        let adapter = null;
        try {
          adapter = requireHostAdapter('network', ['allowOrigin', 'releaseOrigin'], 'origin-ownership-v1');
        } catch (error) {
          return Promise.reject(error);
        }
        return Promise.resolve().then(() => adapter.releaseOrigin(pluginId, normalized.origin)).then(() => undefined);
      },
      addRestrictedHosts(hosts) {
        for (const h of [].concat(hosts || [])) {
          const host = requireString(h, 'restricted host');
          const key = host.toLowerCase();
          if (R.devAllowlist.has(key)) throw new Error(`restricted host "${host}" is on the dev allowlist`);
          if (!R.restrictedHosts.has(key)) mapAdd(R.restrictedHosts, key, { host, pluginId }, 'restricted host');
        }
      },
      addDevAllowlist(hosts) {
        for (const h of [].concat(hosts || [])) {
          const host = requireString(h, 'dev allowlist host');
          if (!/^[a-z0-9.-]+$/i.test(host)) throw new Error(`invalid dev allowlist host "${host}"`);
          const key = host.toLowerCase();
          // Invariant: a restricted host can never be allowlisted for dev egress.
          if (R.restrictedHosts.has(key)) throw new Error(`"${host}" is a restricted host and cannot be allowlisted`);
          if (!R.devAllowlist.has(key)) mapAdd(R.devAllowlist, key, { host, pluginId }, 'dev allowlist host');
        }
      },
      // A Host suffix (e.g. a self-hosted relay's tenant zone) joining the managed-https-tunnel
      // families in transport-security.js. Optional `label` = the PRODUCT transport name a caller
      // may show (defaults to pluginId). Optional `defaultOrigin` = the `https://` origin core uses
      // as the default when the box has nothing configured (defaults to ''). Both are data, read back only
      // through managedTunnelProviderFor() / defaultManagedTunnelOrigin() below; core ships no suffix itself.
      addManagedTunnelSuffix(value, { label, defaultOrigin } = {}) {
        const suffix = requireString(value, 'managed tunnel suffix').toLowerCase();
        if (!/^\.[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(suffix)) throw new Error(`invalid managed tunnel suffix "${value}" (want ".zone.tld")`);
        const providerLabel = label === undefined ? pluginId : requireString(label, 'managed tunnel label');
        if (!/^[a-z][a-z0-9-]{0,30}$/.test(providerLabel)) throw new Error(`invalid managed tunnel label "${providerLabel}"`);
        const origin = defaultOrigin === undefined ? '' : requireHttpsOrigin(defaultOrigin, 'managed tunnel default origin');
        if (!R.managedTunnelSuffixes.has(suffix)) mapAdd(R.managedTunnelSuffixes, suffix, { suffix, pluginId, label: providerLabel, defaultOrigin: origin }, 'managed tunnel suffix');
      },
    }),
    // An extra Unix-socket listener whose requests core trusts by a declared policy.
    ingress: Object.freeze({
      registerListener(spec) {
        const id = requireString(spec && spec.id, 'listener.id');
        if (!INGRESS_ID_RE.test(id)) throw new Error(`invalid ingress listener id "${id}"`);
        if (typeof spec.socketPath !== 'function') throw new TypeError('listener.socketPath must be a function');
        const markerHeader = spec.markerHeader === undefined ? null : requireString(spec.markerHeader, 'listener.markerHeader').toLowerCase();
        if (markerHeader !== null && !/^x-[a-z0-9-]{1,60}$/.test(markerHeader)) throw new Error(`invalid ingress marker header "${spec.markerHeader}"`);
        mapAdd(R.ingressListeners, `${pluginId}:${id}`, Object.freeze({
          pluginId,
          id,
          socketPath: spec.socketPath,
          fsPolicy: validateFsPolicy(spec.fsPolicy),
          trust: validateIngressTrust(spec.trust),
          markerHeader,
          onAttach: typeof spec.onAttach === 'function' ? spec.onAttach : null,
        }), 'ingress listener');
      },
      // Own listener only; `false` closes admission then its marked sockets.
      setEnabled(listenerId, enabled) {
        const id = typeof listenerId === 'string' ? listenerId.trim() : '';
        if (!R.ingressListeners.has(`${pluginId}:${id}`)) {
          return Promise.reject(pluginError(S.PLUGIN_CODES.LISTENER_UNKNOWN, `${S.PLUGIN_CODES.LISTENER_UNKNOWN}: unknown or foreign ingress listener "${id}"`));
        }
        let adapter = null;
        try {
          adapter = requireHostAdapter('ingress', ['setEnabled'], 'ingress-control-v1');
        } catch (error) {
          return Promise.reject(error);
        }
        return Promise.resolve()
          .then(() => adapter.setEnabled(pluginId, id, enabled === true))
          .then((result) => Object.freeze({
            enabled: !!(result && result.enabled === true),
            closedConnections: Number.isFinite(result && result.closedConnections) ? result.closedConnections : 0,
          }));
      },
    }),
    // Plugin HTTP routes, mounted at /api/plugins/<pluginId><path>; core enforces access.
    http: Object.freeze({
      registerRoutes(group) {
        const routeHost = String(group && group.host || '');
        if (!S.PLUGIN_ROUTE_HOSTS.has(routeHost)) throw new Error(`http routes host must be 'ctm' or 'agent', got ${JSON.stringify(routeHost)}`);
        const access = String(group.access || '');
        if (!S.PLUGIN_ROUTE_ACCESS.has(access)) throw new Error(`http routes access must be one of ${[...S.PLUGIN_ROUTE_ACCESS].join(', ')}`);
        // CTM is the owner's remote workbench: every route there passes core auth.
        if (routeHost === 'ctm' && access === 'public-cors') throw new Error("http routes access 'public-cors' is only allowed on host 'agent'");
        let cors = null;
        if (group.cors !== undefined) {
          if (access !== 'public-cors') throw new Error('http routes cors is only allowed with access public-cors');
          const origins = [].concat((group.cors && group.cors.origins) || []).map((o) => {
            const origin = requireString(o, 'cors origin');
            let parsed;
            try { parsed = new URL(origin); } catch { throw new Error(`invalid cors origin "${origin}"`); }
            if (parsed.origin !== origin || !/^https?:$/.test(parsed.protocol)) throw new Error(`cors origin "${origin}" must be a bare origin`);
            return origin;
          });
          cors = Object.freeze({ origins: Object.freeze(origins) });
        }
        if (!Array.isArray(group.routes) || group.routes.length === 0) throw new TypeError('http routes need a non-empty routes array');
        for (const route of group.routes) {
          const method = String(route && route.method || '').toUpperCase();
          if (!S.PLUGIN_ROUTE_METHODS.has(method)) throw new Error(`invalid plugin route method "${route && route.method}"`);
          if (typeof route.handler !== 'function') throw new TypeError('each plugin route needs a handler function');
          const routePath = normalizePluginRoutePath(route.path);
          const mountPath = `/api/plugins/${pluginId}${routePath === '/' ? '' : routePath}`;
          const clash = R.httpRoutes.find((r) => r.host === routeHost && r.method === method && r.mountPath === mountPath);
          if (clash) {
            // A route clash is the same conflict as a mapAdd one, named with kind 'route'.
            const routeKey = `${method} ${mountPath}`;
            addDiagnostic('error', `plugin route ${routeKey} is already registered`, { code: 'plugin_registry_conflict', kind: 'route', key: routeKey, winner: clash.pluginId, loser: pluginId, source: 'registry' });
            throw new Error(`plugin route ${routeKey} is already registered`);
          }
          listAdd(R.httpRoutes, Object.freeze({ pluginId, host: routeHost, access, cors, method, path: routePath, mountPath, handler: route.handler }));
        }
      },
    }),
    // Declarative Access-page rows; the host renders them (no plugin client JS).
    access: Object.freeze({
      registerMethod(method) {
        const id = requireString(method && method.id, 'access method id');
        if (!INGRESS_ID_RE.test(id)) throw new Error(`invalid access method id "${id}"`);
        if (typeof method.status !== 'function') throw new TypeError('access method status must be a function');
        // Optional producer; output is never trusted (see access-contracts).
        if (method.snapshot !== undefined && method.snapshot !== null && typeof method.snapshot !== 'function') {
          throw new TypeError('access method snapshot must be a function when present');
        }
        const actionDeps = { requireString, methods: S.PLUGIN_ROUTE_METHODS, normalizeRoutePath: normalizePluginRoutePath, states: S.ACCESS_METHOD_STATES };
        const actions = [].concat(method.actions || []).map((a) => S.normalizeAccessAction(a || {}, { pluginId, deps: actionDeps }));
        mapAdd(R.accessMethods, `${pluginId}:${id}`, Object.freeze({
          pluginId, id, label: String(method.label || id), order: Number.isFinite(method.order) ? method.order : 100,
          status: method.status,
          snapshot: typeof method.snapshot === 'function' ? method.snapshot : null,
          actions: Object.freeze(actions),
        }), 'access method');
      },
    }),
    // Health probes merged into lib/connection-health.js records.
    health: Object.freeze({
      registerProbe(probe) {
        const id = requireString(probe && probe.id, 'health probe id');
        if (!INGRESS_ID_RE.test(id)) throw new Error(`invalid health probe id "${id}"`);
        if (typeof probe.run !== 'function') throw new TypeError('health probe run must be a function');
        mapAdd(R.healthProbes, `${pluginId}:${id}`, Object.freeze({ pluginId, id, run: probe.run }), 'health probe');
      },
    }),
    tools: Object.freeze({
      register(tool) {
        const name = requireString(tool && tool.name, 'tool.name');
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw new Error(`invalid tool name "${name}"`);
        if (typeof tool.handler !== 'function') throw new TypeError('tool.handler must be a function');
        let mcp;
        if (tool.mcp !== undefined) {
          if (typeof tool.mcp !== 'object' || tool.mcp === null) throw new TypeError('tool.mcp must be an object');
          const expose = tool.mcp.expose;
          if (typeof expose !== 'boolean') throw new TypeError('tool.mcp.expose must be a boolean');
          const annotation = tool.mcp.annotation;
          if (expose && !S.MCP_ANNOTATIONS.has(annotation)) {
            throw new Error("tool.mcp.annotation must be 'read_only' or 'idempotent_write'");
          }
          mcp = Object.freeze({ expose, annotation: expose ? annotation : undefined });
        }
        mapAdd(R.tools, name, {
          name,
          description: String(tool.description || ''),
          input_schema: tool.input_schema || { type: 'object', properties: {} },
          handler: tool.handler,
          mcp,
          pluginId,
        }, 'tool');
      },
    }),
    prompts: Object.freeze({
      addContextFragment(text) {
        listAdd(R.contextFragments, { text: requireString(text, 'context fragment'), pluginId });
      },
    }),
    skills: Object.freeze({
      addDir(dir) {
        const resolved = path.resolve(requireString(dir, 'skill dir'));
        listAdd(R.skillDirs, { dir: resolved, pluginId });
      },
      addMcpSuggestion(suggestion) {
        const serverPattern = suggestion && suggestion.serverPattern;
        if (!(serverPattern instanceof RegExp)) throw new TypeError('suggestion.serverPattern must be a RegExp');
        listAdd(R.mcpSuggestions, {
          serverPattern,
          name: requireString(suggestion.name, 'suggestion.name'),
          description: String(suggestion.description || ''),
          pluginId,
        });
      },
    }),
    approvals: Object.freeze({
      setToolRisk(pattern, level) {
        const p = requireString(pattern, 'tool risk pattern');
        if (!S.RISK_LEVELS.has(level)) throw new Error(`risk level must be one of ${[...S.RISK_LEVELS].join(', ')}`);
        listAdd(R.toolRisk, { pattern: p, level, pluginId });
      },
    }),
    cliWrappers: Object.freeze({
      addDenyPattern(rule) {
        const pathContains = rule && rule.pathContains ? String(rule.pathContains) : null;
        const siblingFile = rule && rule.siblingFile ? String(rule.siblingFile) : null;
        if (!pathContains && !siblingFile) throw new TypeError('deny pattern needs pathContains or siblingFile');
        if (siblingFile && (siblingFile.includes('/') || siblingFile.includes('..'))) throw new Error('siblingFile must be a bare file name');
        listAdd(R.cliWrapperDeny, { pathContains, siblingFile, reason: String((rule && rule.reason) || ''), pluginId });
      },
      // A helper-profile convention a plugin owns — core keeps only generic roots; every `$HOME` scan comes from these.
      addHelperProfile({ dirPattern, projectIdPattern, label } = {}) {
        if (!(dirPattern instanceof RegExp)) throw new TypeError('helper profile dirPattern must be a RegExp');
        if (projectIdPattern != null && !(projectIdPattern instanceof RegExp)) throw new TypeError('helper profile projectIdPattern must be a RegExp');
        listAdd(R.helperProfiles, { dirPattern, projectIdPattern: projectIdPattern || null, label: label == null ? '' : String(label), pluginId });
      },
    }),
    // Additive harness namespace. A plugin contributes DATA (expected plugins, backend
    // selectors, readiness probes) that core interprets with its own code; core names no real backend,
    // CLI, company, marketplace or plugin. Read back via listHarnessPlugins / listBackendSelectors /
    // applyBackendSelections / listReadinessProbes / runHarnessReadiness / getHarnessReadiness.
    harness: Object.freeze({
      addExpectedPlugin(spec) {
        harnessRegistry.addExpectedPlugin(pluginId, spec, undo);
      },
      registerBackendSelector(spec) {
        harnessRegistry.registerBackendSelector(pluginId, spec, undo);
      },
      registerReadinessProbe(spec) {
        harnessRegistry.registerReadinessProbe(pluginId, spec, undo);
      },
    }),
    config: Object.freeze({
      // Declared defaults under the stored values, never a declared secret.
      get() {
        return S.mergedConfig(pluginId, pkg && pkg.memda ? pkg.memda.settings : undefined, readPluginConfig(pluginId));
      },
    }),
    // This plugin's own 0600 file, re-read per call; never a config or status value.
    secrets: Object.freeze({
      get(key) {
        const name = requireString(key, 'secret key');
        return S.readSecrets(pluginId, { home: path.dirname(currentConfigPath()), report: reportSettingDiagnostic })[name];
      },
    }),
    storage: Object.freeze({
      dataDir() {
        return resolvePluginDataDir(pluginId);
      },
    }),
    jobs: Object.freeze({
      register(job) {
        const name = requireString(job && job.name, 'job.name');
        if (!/^[a-z0-9-]{1,40}$/.test(name)) throw new Error(`invalid job name "${name}"`);
        if (!Number.isInteger(job.intervalMs) || job.intervalMs < 60000) throw new Error('job.intervalMs must be an integer >= 60000');
        const networkClass = job.networkClass === undefined ? 'external' : job.networkClass;
        if (!S.NETWORK_CLASSES.has(networkClass)) throw new Error(`job.networkClass must be one of ${[...S.NETWORK_CLASSES].join(', ')}`);
        const timeoutMs = job.timeoutMs === undefined ? 600000 : job.timeoutMs;
        if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error('job.timeoutMs must be an integer > 0');
        if (typeof job.run !== 'function') throw new TypeError('job.run must be a function');
        const key = `plugin:${pluginId}:${name}`;
        mapAdd(R.jobs, key, { key, pluginId, name, intervalMs: job.intervalMs, networkClass, timeoutMs, run: job.run }, 'job');
      },
    }),
    search: Object.freeze({
      registerProvider(provider) {
        const id = requireString(provider && provider.id, 'provider.id');
        if (!/^[a-z0-9-]{1,40}$/.test(id)) throw new Error(`invalid provider id "${id}"`);
        const label = requireString(provider.label, 'provider.label');
        const memoryTypes = provider.memoryTypes === undefined ? [] : provider.memoryTypes;
        if (!Array.isArray(memoryTypes) || memoryTypes.some((t) => typeof t !== 'string' || !t.trim())) {
          throw new TypeError('provider.memoryTypes must be an array of non-empty strings');
        }
        if (typeof provider.search !== 'function') throw new TypeError('provider.search must be a function');
        mapAdd(R.searchProviders, id, {
          id,
          label,
          memoryTypes: Object.freeze(memoryTypes.map((t) => t.trim())),
          search: provider.search,
          pluginId,
        }, 'search provider');
      },
    }),
    routing: Object.freeze({
      addRule(rule) {
        const name = requireString(rule && rule.name, 'rule.name');
        if (!/^[a-z0-9_]{1,40}$/.test(name)) throw new Error(`invalid rule name "${name}"`);
        const patterns = rule.patterns;
        if (!Array.isArray(patterns) || patterns.length === 0 || patterns.some((p) => !(p instanceof RegExp))) {
          throw new TypeError('rule.patterns must be a non-empty array of RegExp');
        }
        const tools = rule.tools === undefined ? [] : rule.tools;
        if (!Array.isArray(tools) || tools.some((t) => typeof t !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(t))) {
          throw new TypeError('rule.tools must be an array of tool names');
        }
        mapAdd(R.routeRules, name, {
          name,
          patterns: Object.freeze(patterns.slice()),
          tools: Object.freeze(tools.slice()),
          pluginId,
        }, 'route rule');
      },
    }),
    remote: Object.freeze({
      registerOp(op) {
        const name = requireString(op && op.name, 'op.name');
        if (!/^[a-z0-9_]{1,40}$/.test(name)) throw new Error(`invalid op name "${name}"`);
        const kind = op.kind === undefined ? 'read' : op.kind;
        if (!S.REMOTE_OP_KINDS.has(kind)) throw new Error(`op.kind must be one of ${[...S.REMOTE_OP_KINDS].join(', ')}`);
        if (typeof op.owner !== 'function') throw new TypeError('op.owner must be a function');
        if (typeof op.handler !== 'function') throw new TypeError('op.handler must be a function');
        mapAdd(R.remoteOps, `${pluginId}:${name}`, { pluginId, name, kind, owner: op.owner, handler: op.handler }, 'remote op');
      },
      /**
       * Run one of THIS plugin's registered ops wherever it is reachable (this machine or,
       * via the host caller, the machine that owns it). Core-agnostic by construction: the plugin
       * names only its own op, and the host decides routing. Always resolves — never throws and
       * never rejects — so a tool/provider handler can turn a failure straight into a coverage gap.
       *
       * @param {string} name               the op name passed to `api.remote.registerOp`
       * @param {unknown} args              the op's own arguments
       * @param {{deadlineMs?: number}} [opts]
       * @returns {Promise<{ok: true, result: unknown} | {ok: false, code: string, detail?: string}>}
       */
      async call(name, args, { deadlineMs = DEFAULT_REMOTE_DEADLINE_MS } = {}) {
        const opName = requireString(name, 'op.name');
        const caller = S.state.remoteCaller;
        if (typeof caller !== 'function') return { ok: false, code: 'remote_unavailable' };
        let budget = Number(deadlineMs);
        if (!Number.isFinite(budget) || budget <= 0) budget = DEFAULT_REMOTE_DEADLINE_MS;
        try {
          const outcome = await caller(pluginId, opName, args, { deadlineMs: budget });
          if (outcome && typeof outcome === 'object' && typeof outcome.ok === 'boolean') return outcome;
          return { ok: false, code: 'remote_failed', detail: 'the host remote caller returned an unexpected answer' };
        } catch (error) {
          // REPORT: a caller that throws is a bug in the host wiring; degrade to a named gap so the
          // plugin tool answers with coverage instead of breaking the turn.
          return { ok: false, code: 'remote_failed', detail: String((error && error.message) || error) };
        }
      },
    }),
  });
}

// In-tree plugins: every `<repoRoot>/plugins/*/package.json` declaring `"memda": { "plugin": true }`
// sorted by directory name, the entry being the directory itself so `require.resolve`
// honours the plugin's `main`. A missing `<repoRoot>/plugins` dir is the shipped open-source tree.
function inTreePluginDirs({ repoRoot, fs: fsImpl = fs } = {}) {
  if (!repoRoot) return [];
  const pluginsDir = path.join(repoRoot, 'plugins');
  let entries;
  try {
    entries = fsImpl.readdirSync(pluginsDir, { withFileTypes: true });
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return []; // no plugins/ dir
    addDiagnostic('warn', `cannot read in-tree plugins ${pluginsDir}: ${error.message}`, { source: 'in-tree' });
    return [];
  }
  const dirs = [];
  for (const name of entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()) {
    const dir = path.join(pluginsDir, name);
    let manifest = null;
    try {
      manifest = JSON.parse(fsImpl.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) continue; // not a plugin directory
      addDiagnostic('warn', `ignoring in-tree plugin ${name}: ${error.message}`, { source: 'in-tree' });
      continue;
    }
    if (manifest && manifest.memda && manifest.memda.plugin === true) dirs.push(dir);
  }
  return dirs;
}
exports.pluginError = pluginError;
exports.supportedHostFeatures = supportedHostFeatures;
exports.requireHostAdapter = requireHostAdapter;
exports.validatePluginOrigin = validatePluginOrigin;
exports.emptyRegistries = emptyRegistries;
exports.validateIngressTrust = validateIngressTrust;
exports.requireHttpsOrigin = requireHttpsOrigin;
exports.validateFsPolicy = validateFsPolicy;
exports.resolveAccessPreviewRoute = resolveAccessPreviewRoute;
exports.readAccessMethodSnapshot = readAccessMethodSnapshot;
exports.normalizePluginRoutePath = normalizePluginRoutePath;
exports.addDiagnostic = addDiagnostic;
exports.reportSettingDiagnostic = reportSettingDiagnostic;
exports.defaultConfigPath = defaultConfigPath;
// The legacy-brand config hint (null when the current config already lists plugins).
exports.legacyConfigHint = legacyConfigHint;
exports.splitPluginList = splitPluginList;
exports.readConfiguredPlugins = readConfiguredPlugins;
exports.brandSiblingConfigPaths = brandSiblingConfigPaths;
exports.reportBrandSiblingConfig = reportBrandSiblingConfig;
exports.readDevOverrides = readDevOverrides;
exports.readGitRevision = readGitRevision;
exports.readPinnedFor = readPinnedFor;
exports.pluginIdFromSpec = pluginIdFromSpec;
exports.currentConfigPath = currentConfigPath;
exports.currentDataRoot = currentDataRoot;
exports.deepFreeze = deepFreeze;
exports.readPluginConfig = readPluginConfig;
exports.resolvePluginDataDir = resolvePluginDataDir;
exports.discoverInTreePlugins = discoverInTreePlugins;
exports.expandHome = expandHome;
exports.pluginSearchPaths = pluginSearchPaths;
exports.requireString = requireString;
exports.createApi = createApi;
exports.inTreePluginDirs = inTreePluginDirs;
