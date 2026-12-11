'use strict';
const S = require('../state');
const ppluginError = require('../parts/01-plugin-error');
const runCredential = require('../parts/02-run-credential');
// The static before-edit contribution reader. Core
// installs the generic PreToolUse row only when a configured plugin declares one.
const hookContributions = require('../../hook-contributions');
const API_VERSION = 1;
const DEFAULT_REMOTE_DEADLINE_MS = 8000;



// Minimal plugin host shared by CTM and Memda.
//
// A plugin is a CommonJS module exporting `{ id, apiVersion: 1, activate(api) }` inside a
// package that declares `"memda": { "apiVersion": 1 }` (required; must match an export).
// Plugins are listed in `~/.memda/config.json` (or `MEMDA_PLUGINS_CONFIG`; `"plugins": [...]`,
// paths or package names) and/or the `MEMDA_PLUGINS` env var (comma or colon separated).
// Bare package names are also searched in the dirs of `MEMDA_PLUGINS_PATH`. No plugins
// configured -> every registry below stays empty and core behaves exactly as shipped.
//
// Core code never knows which plugins exist; it only reads the registries through the
// query functions exported here. A plugin that throws while loading or activating is
// reported (logged + kept in `getDiagnostics()`), its partial registrations are rolled
// back, and core keeps booting. See README.md for the public contract.




{ const __split_t = require('../../../repo-root'); S.resolveRepoRoot = __split_t.resolveRepoRoot; }
// The manifest compat rule + its constants live in a sibling module so
// the install engine runs the identical check on a packed package.json before installing. The
// constants keep their names here (re-exported below), so existing importers are unaffected.
{ const __split_t = require('../../manifest-check'); S.MANIFEST_CODES = __split_t.MANIFEST_CODES; S.SUPPORTED_API_VERSIONS = __split_t.SUPPORTED_API_VERSIONS; S.HOST_API_FEATURES = __split_t.HOST_FEATURES; S.checkManifestApiVersion = __split_t.checkApiVersion; S.checkManifestRequiredFeatures = __split_t.checkRequiredFeatures; S.checkManifest = __split_t.checkManifest; S.validateSettingsSchema = __split_t.validateSettingsSchema; S.validateHooksManifest = __split_t.validateHooksManifest; }
// Disable list, declared-settings merge, 0600 secrets (siblings).
{ const __split_t = require('../../settings'); S.readDisabled = __split_t.readDisabled; S.readSecrets = __split_t.readSecrets; S.mergedConfig = __split_t.mergedConfig; }

// The plugin API version this host implements (what `api.apiVersion` reports) and the set it
// accepts. On a backwards-compatible revision, bump API_VERSION and keep the older versions listed.

S.RISK_LEVELS = new Set(['low', 'medium', 'high']);


// Extra capability namespaces; additive, API_VERSION stays 1.
S.NETWORK_CLASSES = new Set(['local', 'llm', 'external']);
S.REMOTE_OP_KINDS = new Set(['read', 'write']);
S.MCP_ANNOTATIONS = new Set(['read_only', 'idempotent_write']);


S.PLUGIN_CODES = Object.freeze({
  FEATURE_UNSUPPORTED: S.MANIFEST_CODES.FEATURE_UNSUPPORTED,
  LISTENER_UNKNOWN: 'plugin_listener_unknown',
  ORIGIN_INVALID: 'plugin_origin_invalid',
  // package.json `memda.apiVersion` is REQUIRED (a module export alone is not enough).
  API_VERSION_MISSING: S.MANIFEST_CODES.API_VERSION_MISSING,
});

// adapter-backed features are advertised only while their adapter is installed.
S.FEATURE_ADAPTER_METHODS = Object.freeze({
  'instance-v1': ['instance', ['read']],
  'ingress-control-v1': ['ingress', ['setEnabled']],
  'public-urls-v1': ['network', ['registerPublicUrlProvider', 'unregisterPublicUrlProvider']],
  'origin-ownership-v1': ['network', ['allowOrigin', 'releaseOrigin']],
});

// The default budget one `api.remote.call()` grants the host caller. The core asks for a
// SHORTER budget (each caller passes its own), so this is only the fallback a plugin gets when it
// omits the option — a bounded wait, never an unbounded one.


// Auth methods core ships with. Plugins extend this set via api.auth.registerMethod().
S.BUILTIN_AUTH_METHODS = Object.freeze(['api_key', 'claude_cli', 'oauth_proxy', 'codex_cli', 'gemini_cli']);

// ── Validation helpers ───────────────────────────────────────────────
// Every value below is DATA that core interprets with its own code. The v1
// trust policy admits exactly one value per rule, so a plugin can never widen trust
// beyond today's four fixed relay rules — it can only supply the trusted host.

S.PLUGIN_ROUTE_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
S.PLUGIN_ROUTE_ACCESS = new Set(['local-only', 'authenticated', 'public-cors']);
S.PLUGIN_ROUTE_HOSTS = new Set(['ctm', 'agent']);
S.ACCESS_METHOD_STATES = Object.freeze(['not_enrolled', 'enrolled', 'error']);

{ const __split_t = require('../../access-contracts'); S.ACCESS_SNAPSHOT_SCHEMA = __split_t.ACCESS_SNAPSHOT_SCHEMA; S.ACCESS_SNAPSHOT_STRING_MAX = __split_t.ACCESS_SNAPSHOT_STRING_MAX; S.ACCESS_AVAILABILITY = __split_t.ACCESS_AVAILABILITY; S.ACCESS_CONNECTORS = __split_t.ACCESS_CONNECTORS; S.ACCESS_SERVICES = __split_t.ACCESS_SERVICES; S.ACCESS_REASONS = __split_t.ACCESS_REASONS; S.readOwnValue = __split_t.readOwnValue; S.normalizePublicHttpsOrigin = __split_t.normalizePublicHttpsOrigin; S.normalizeAccessAction = __split_t.normalizeAccessAction; S.previewRouteRegistration = __split_t.previewRouteRegistration; S.projectSafeAccessSnapshot = __split_t.projectSafeAccessSnapshot; S.validateActionBody = __split_t.validateActionBody; S.validateVisibleIf = __split_t.validateVisibleIf; }

S.state = {
  loaded: false,
  host: null,
  // The options the current load ran with, so config/storage resolve with the same
  // `env`/`home`/`configPath` the loader saw (tests pass fake ones). Cleared by reset.
  loadOptions: null,
  // The logger the current load was called with, so a warning raised inside the config
  // read (`readConfiguredPlugins`, a sibling part that receives no logger) lands on the same seam as
  // every other host warning. Set by `loadPlugins` below; null falls back to `console`.
  loadLogger: null,
  plugins: [], // { id, source, path, status: 'active'|'failed'|'disabled', error? }
  bootedAt: null, // when this process loaded plugins; set once
  diagnostics: [],
  registries: ppluginError.emptyRegistries(),
  // The host-installed `api.remote.call()` transport (see setRemoteCaller); null means no
  // core owns remote op execution, so calls resolve the `remote_unavailable` gap. The
  // host adapters (api.instance / api.ingress.setEnabled / api.network); null = unsupported.
  remoteCaller: null,
  hostAdapters: { instance: null, ingress: null, network: null },
};

// Core code on its way out to a real plugin (the relay) registers through the SAME api the
// plugin will use, proving its behavior via the generic extension points before the code moves. Core
// pseudo-plugins are not user plugins: absent from getStatus().plugins, not disabled by MEMDA_NO_PLUGINS,
// re-activated by resetPluginHost() (pass { includeCore: true } to drop them, tests only).
S.corePlugins = [];

// The loader is wrapped only to record the caller's logger before delegating, so the
// legacy-config warning `readConfiguredPlugins` raises uses the same seam as every other host warning.
function loadPlugins(opts = {}) {
  S.state.loadLogger = (opts && opts.logger) || null;
  return runCredential.loadPlugins(opts);
}

// ...and the recorded logger is per-load state, so it is dropped with the rest of it: a later direct
// `readConfiguredPlugins` call must reach `console`, never a finished load's logger.
function resetPluginHost(opts) {
  S.state.loadLogger = null;
  return runCredential.resetPluginHost(opts);
}

S.__module.exports = {
  API_VERSION,
  SUPPORTED_API_VERSIONS: S.SUPPORTED_API_VERSIONS,
  checkApiVersion: runCredential.checkApiVersion,
  checkRequiredFeatures: runCredential.checkRequiredFeatures,
  // The manifest compat rule + settings-schema validation, for the install engine.
  checkManifest: S.checkManifest,
  validateSettingsSchema: S.validateSettingsSchema,
  // The static before-edit contribution reader + its manifest rule, for the installer and
  // the plugin-hook dispatcher.
  listHookContributions: hookContributions.listHookContributions,
  validateHooksManifest: S.validateHooksManifest,
  ensureCoreDirExported: runCredential.ensureCoreDirExported,
  pluginSearchPaths: ppluginError.pluginSearchPaths,
  BUILTIN_AUTH_METHODS: S.BUILTIN_AUTH_METHODS,
  loadPlugins,
  resetPluginHost,
  getStatus: runCredential.getStatus,
  // The Inventory sibling of getStatus() — records carry commit/dirty and no path.
  pluginInventory: runCredential.pluginInventory,
  getDiagnostics: runCredential.getDiagnostics,
  // { <kind>: [{ key, pluginId }] } over every registry, read-only.
  registrySnapshot: runCredential.registrySnapshot,
  defaultConfigPath: ppluginError.defaultConfigPath,
  legacyConfigHint: ppluginError.legacyConfigHint,
  readConfiguredPlugins: ppluginError.readConfiguredPlugins,
  inTreePluginDirs: ppluginError.inTreePluginDirs,
  // credentials
  listCredentialDetectors: runCredential.listCredentialDetectors,
  getCredentialDetector: runCredential.getCredentialDetector,
  runCredentialDetector: runCredential.runCredentialDetector,
  runCredentialDetectors: runCredential.runCredentialDetectors,
  describeCredentialDetectors: runCredential.describeCredentialDetectors,
  applyDetectedCredentialEnv: runCredential.applyDetectedCredentialEnv,
  maskSecret: runCredential.maskSecret,
  // auth methods
  listAuthMethods: runCredential.listAuthMethods,
  getAuthMethod: runCredential.getAuthMethod,
  getValidAuthMethods: runCredential.getValidAuthMethods,
  isValidAuthMethod: runCredential.isValidAuthMethod,
  getKeylessPluginAuthMethods: runCredential.getKeylessPluginAuthMethods,
  // other registries
  listManagedMcpServers: runCredential.listManagedMcpServers,
  listRestrictedHosts: runCredential.listRestrictedHosts,
  listDevAllowlist: runCredential.listDevAllowlist,
  listTools: runCredential.listTools,
  getTool: runCredential.getTool,
  listToolDefinitions: runCredential.listToolDefinitions,
  listContextFragments: runCredential.listContextFragments,
  listSkillDirs: runCredential.listSkillDirs,
  listMcpSuggestions: runCredential.listMcpSuggestions,
  listToolRiskOverrides: runCredential.listToolRiskOverrides,
  listCliWrapperDenyPatterns: runCredential.listCliWrapperDenyPatterns,
  listHelperProfilePatterns: runCredential.listHelperProfilePatterns,
  // The additive `api.harness` namespace readers (registries in harness-registry.js,
  // readiness runner in harness-readiness.js).
  listHarnessPlugins: runCredential.listHarnessPlugins,
  listBackendSelectors: runCredential.listBackendSelectors,
  applyBackendSelections: runCredential.applyBackendSelections,
  listReadinessProbes: runCredential.listReadinessProbes,
  runHarnessReadiness: runCredential.runHarnessReadiness,
  getHarnessReadiness: runCredential.getHarnessReadiness,
  // Extension points
  registerCorePlugin: runCredential.registerCorePlugin,
  listCorePluginIds: runCredential.listCorePluginIds,
  listIngressListeners: runCredential.listIngressListeners,
  getIngressListener: runCredential.getIngressListener,
  listManagedTunnelSuffixes: runCredential.listManagedTunnelSuffixes,
  managedTunnelProviderFor: runCredential.managedTunnelProviderFor,
  defaultManagedTunnelOrigin: runCredential.defaultManagedTunnelOrigin,
  listHttpRoutes: runCredential.listHttpRoutes,
  matchHttpRoute: runCredential.matchHttpRoute,
  listAccessMethods: runCredential.listAccessMethods,
  projectSafeAccessSnapshot: S.projectSafeAccessSnapshot,
  readAccessMethodSnapshot: ppluginError.readAccessMethodSnapshot,
  resolveAccessPreviewRoute: ppluginError.resolveAccessPreviewRoute,
  listHealthProbes: runCredential.listHealthProbes,
  // config / storage / jobs / search / routing / remote
  getPluginConfig: runCredential.getPluginConfig,
  pluginDataDir: runCredential.pluginDataDir,
  listJobs: runCredential.listJobs,
  listSearchProviders: runCredential.listSearchProviders,
  listRouteRules: runCredential.listRouteRules,
  getRemoteOp: runCredential.getRemoteOp,
  setRemoteCaller: runCredential.setRemoteCaller,
  // Host adapters + refusal codes
  setHostAdapters: runCredential.setHostAdapters,
  clearHostAdapters: runCredential.clearHostAdapters,
  getHostAdapters: runCredential.getHostAdapters,
  HOST_API_FEATURES: S.HOST_API_FEATURES,
  supportedHostFeatures: ppluginError.supportedHostFeatures,
  PLUGIN_CODES: S.PLUGIN_CODES,
  DEFAULT_REMOTE_DEADLINE_MS,
  listMcpTools: runCredential.listMcpTools,
};

// One plugin host per process, reachable without a require path: a byte-identical module copy
// that cannot name this file relatively (packages/agent/shared/storage/pg-backend.js) reads it here.
// First load wins, so two require paths to this file still share one registry.
if (!globalThis[Symbol.for('memda.plugin-host')]) globalThis[Symbol.for('memda.plugin-host')] = S.__module.exports;