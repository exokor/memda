'use strict';

// The host's
// manifest compatibility rule, extracted verbatim from index.js so it has TWO callers and cannot
// drift — the load path (index.js `activateOne`) and the install engine, which runs the identical
// check on a *packed* `package.json` before installing anything and without requiring the plugin's
// code. One rule, two callers.
//
// `checkManifest(pkgJson, { exported, supported, features })` is pure: `pkgJson` is the parsed
// package.json (or null). `exported` is the module export, present only while loading; when it is
// absent (install time) the "module export disagrees with package.json" checks are skipped, which is
// exactly what "the engine runs the same check" has to mean. Every refusal carries a machine code
// (`MANIFEST_CODES`) so a caller reports the host's own code, never a translated one.

/** The apiVersions this host implements; index.js re-exports this under its own name. */
const SUPPORTED_API_VERSIONS = Object.freeze([1]);

// The features the host API can serve. index.js re-exports this as HOST_API_FEATURES and
// narrows it at runtime through supportedHostFeatures() (an adapter-backed feature is advertised
// only while its adapter is installed); install time passes no adapters, so the full list is the
// conservative answer there.
const HOST_FEATURES = Object.freeze([
  'config', 'storage', 'jobs', 'search', 'routing', 'remote', 'tools.mcp', 'secrets',
  'instance-v1', 'ingress-control-v1', 'public-urls-v1', 'origin-ownership-v1', 'access-snapshot-v1',
  'access-action-body-v1', 'access-action-preview-v1', 'hooks.pre-tool-use-v1',
  // The additive `api.harness` namespace (expected plugins, backend selectors,
  // readiness probes). Data only — core names no real backend, CLI, company, marketplace or plugin.
  'harness.v1']);

/** The machine code of every manifest refusal. */
const MANIFEST_CODES = Object.freeze({
  API_VERSION_MISSING: 'plugin_api_version_missing',
  API_VERSION_MISMATCH: 'plugin_api_version_mismatch',
  API_VERSION_INVALID: 'plugin_api_version_invalid',
  API_VERSION_TOO_OLD: 'plugin_api_version_too_old',
  API_VERSION_TOO_NEW: 'plugin_api_version_too_new',
  API_VERSION_UNSUPPORTED: 'plugin_api_version_unsupported',
  FEATURES_INVALID: 'plugin_features_invalid',
  FEATURES_MISMATCH: 'plugin_features_mismatch',
  FEATURE_UNSUPPORTED: 'plugin_feature_unsupported',
  PLUGIN_ID_MISMATCH: 'plugin_id_mismatch',
  SETTINGS_INVALID: 'settings_invalid',
  MIGRATE_INVALID: 'migrate_invalid',
  HOOKS_INVALID: 'plugin_hook_invalid',
});

/** The hook events a plugin may contribute a before-edit module for. */
const HOOK_EVENTS = Object.freeze(['preToolUse']);

const FEATURE_NAME_RE = /^[a-z0-9.-]{1,60}$/;
const SETTING_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SETTING_TYPES = Object.freeze(['string', 'number', 'boolean']);
const SETTING_KEYS = Object.freeze([
  'type', 'title', 'description', 'default', 'required', 'secret', 'enum', 'pattern', 'minimum', 'maximum']);

/** The actions a `memda.migrate.home` entry may ask for, plus the migration `db`: a
 * nested database the plugin owns, migrated through the column manifest its `classes` names. The same
 * rule as packages/installer/lib/migrate/plugin-classes.js `entryProblem` (which may not require this file). */
const MIGRATE_ACTIONS = Object.freeze(['copy', 'skip', 'db']);
/** A declaration names one home entry: one path segment, never a walk and never a reserved name. */
const MIGRATE_HOME_KEY_RE = /^[A-Za-z0-9._-]+$/;
const MIGRATE_RESERVED_NAMES = Object.freeze(['.', '..', 'data']);
/** A declared reason is a one-line human note; long prose belongs in the plugin's README. */
const MIGRATE_REASON_MAX = 300;

/** `package.json` `memda.apiVersion` is REQUIRED (a module export alone is not enough). */
function checkApiVersion(pkgJson, { exported, supported = SUPPORTED_API_VERSIONS } = {}) {
  const declared = pkgJson && pkgJson.memda ? pkgJson.memda.apiVersion : undefined;
  const exportedVersion = exported ? exported.apiVersion : undefined;
  if (declared === undefined) {
    return {
      ok: false,
      code: MANIFEST_CODES.API_VERSION_MISSING,
      message: `${MANIFEST_CODES.API_VERSION_MISSING}: package.json memda.apiVersion is missing; declare it (this host supports ${supported.join(', ')})`,
    };
  }
  if (exportedVersion !== undefined && exportedVersion !== declared) {
    return {
      ok: false,
      code: MANIFEST_CODES.API_VERSION_MISMATCH,
      message: `module exports apiVersion ${JSON.stringify(exportedVersion)} but package.json memda.apiVersion is ${JSON.stringify(declared)}; make them agree`,
    };
  }
  const version = declared;
  if (!Number.isInteger(version) || version < 0) {
    return {
      ok: false,
      code: MANIFEST_CODES.API_VERSION_INVALID,
      message: `apiVersion must be a non-negative integer, got ${JSON.stringify(version)}`,
    };
  }
  if (supported.includes(version)) return { ok: true, apiVersion: version };
  const oldest = Math.min(...supported);
  const newest = Math.max(...supported);
  if (version < oldest) {
    return {
      ok: false,
      code: MANIFEST_CODES.API_VERSION_TOO_OLD,
      message: `targets apiVersion ${version}, which is older than the oldest this host supports (${oldest}); update the plugin`,
    };
  }
  if (version > newest) {
    return {
      ok: false,
      code: MANIFEST_CODES.API_VERSION_TOO_NEW,
      message: `targets apiVersion ${version}, which is newer than this host supports (up to ${newest}); update Memda / CTM (create-memda update) or use an older plugin release`,
    };
  }
  return {
    ok: false,
    code: MANIFEST_CODES.API_VERSION_UNSUPPORTED,
    message: `targets apiVersion ${version}, which this host does not support (supported: ${supported.join(', ')})`,
  };
}

/** Features a plugin declares (package.json or the export; both must agree). */
function checkRequiredFeatures(pkgJson, { exported, features = HOST_FEATURES } = {}) {
  const declared = pkgJson && pkgJson.memda && pkgJson.memda.requiredFeatures !== undefined
    ? pkgJson.memda.requiredFeatures
    : undefined;
  const normalize = (value, where) => {
    if (value === undefined || value === null) return null;
    if (!Array.isArray(value)) throw new Error(`requiredFeatures in ${where} must be an array of feature names`);
    const names = value.map((name) => {
      if (typeof name !== 'string' || !FEATURE_NAME_RE.test(name)) throw new Error(`invalid requiredFeatures entry ${JSON.stringify(name)} in ${where}`);
      return name;
    });
    return [...new Set(names)].sort();
  };
  let exportedNames = null;
  let declaredNames = null;
  try {
    exportedNames = normalize(exported ? exported.requiredFeatures : undefined, 'the module export');
    declaredNames = normalize(declared, 'package.json memda.requiredFeatures');
  } catch (error) {
    return { ok: false, code: MANIFEST_CODES.FEATURES_INVALID, message: error.message };
  }
  if (exportedNames && declaredNames && exportedNames.join(',') !== declaredNames.join(',')) {
    return {
      ok: false,
      code: MANIFEST_CODES.FEATURES_MISMATCH,
      message: `module exports requiredFeatures [${exportedNames.join(', ')}] but package.json memda.requiredFeatures is [${declaredNames.join(', ')}]; make them agree`,
    };
  }
  const names = exportedNames || declaredNames || [];
  const missing = names.filter((name) => !features.includes(name));
  if (missing.length) {
    return {
      ok: false,
      code: MANIFEST_CODES.FEATURE_UNSUPPORTED,
      message: `${MANIFEST_CODES.FEATURE_UNSUPPORTED}: requires host feature${missing.length > 1 ? 's' : ''} ${missing.join(', ')}, which this host does not implement`,
    };
  }
  return { ok: true, requiredFeatures: names };
}

/**
 * `memda.id` is OPTIONAL in the manifest. When it is declared the
 * module's exported `id` must equal it, because the host keys `api.config`/`api.secrets` by the
 * module's exported id while every caller (CLI, route) may name the plugin by package name
 * (`memda-plugin-voice` vs id `voice`): the two disagreeing would silently key settings on the wrong
 * name, so it is refused with `plugin_id_mismatch`. Pure, and skipped when `exported` is absent —
 * install time never requires the plugin's code, so the check belongs to the load path alone.
 */
function checkPluginId(pkgJson, { exported } = {}) {
  const declared = pkgJson && pkgJson.memda ? pkgJson.memda.id : undefined;
  if (declared === undefined || declared === null) return { ok: true };
  if (exported === undefined || exported === null) return { ok: true, id: declared };
  const exportedId = exported.id;
  if (exportedId === declared) return { ok: true, id: declared };
  return {
    ok: false,
    code: MANIFEST_CODES.PLUGIN_ID_MISMATCH,
    message: `module exports id ${JSON.stringify(exportedId)} but package.json memda.id is ${JSON.stringify(declared)}; make them agree`,
  };
}

/**
 * The host's rule for a plugin's static before-edit
 * contribution — `package.json` `memda.hooks.preToolUse = { module, matcher }`. This is DATA core
 * reads without requiring the plugin's main module (the VS Code contribution-points model). `module` is a
 * relative path that must resolve inside the plugin dir (containment is checked by the reader, which
 * knows the dir); `matcher` is a Claude matcher string copied into the installed row.
 *
 * Returns `{ ok: true, hooks }` for no declaration (nothing to validate) or a well-formed one, else
 * `{ ok: false, code: 'plugin_hook_invalid', message }`. Never throws.
 */
function validateHooksManifest(hooks) {
  if (hooks === undefined || hooks === null) return { ok: true, hooks: null };
  if (typeof hooks !== 'object' || Array.isArray(hooks)) {
    return { ok: false, code: MANIFEST_CODES.HOOKS_INVALID, message: 'package.json memda.hooks must be an object of event declarations' };
  }
  for (const key of Object.keys(hooks)) {
    if (!HOOK_EVENTS.includes(key)) {
      return { ok: false, code: MANIFEST_CODES.HOOKS_INVALID, message: `package.json memda.hooks: unknown event ${JSON.stringify(key)} (supported: ${HOOK_EVENTS.join(', ')})` };
    }
  }
  for (const event of HOOK_EVENTS) {
    const entry = hooks[event];
    if (entry === undefined || entry === null) continue;
    if (typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, code: MANIFEST_CODES.HOOKS_INVALID, message: `package.json memda.hooks.${event} must be an object { module, matcher }` };
    }
    if (typeof entry.module !== 'string' || !entry.module.trim()) {
      return { ok: false, code: MANIFEST_CODES.HOOKS_INVALID, message: `package.json memda.hooks.${event}.module must be a non-empty string` };
    }
    if (typeof entry.matcher !== 'string' || !entry.matcher.trim()) {
      return { ok: false, code: MANIFEST_CODES.HOOKS_INVALID, message: `package.json memda.hooks.${event}.matcher must be a non-empty string` };
    }
  }
  return { ok: true, hooks };
}

/**
 * The host's compat rule for one plugin manifest. Callers: `index.js` `activateOne`
 * (with `exported` = the required module) and the install engine (with `pkgJson` read out of the
 * packed tarball and no `exported`). Returns `{ ok: true, apiVersion, requiredFeatures }` or
 * `{ ok: false, code, message }`; a refusal raised *after* the version check passed (a missing host
 * feature, or an id disagreement) also carries the accepted `apiVersion`, so the load path
 * records for it exactly what it recorded before this rule was extracted.
 */
function checkManifest(pkgJson, { exported, supported = SUPPORTED_API_VERSIONS, features = HOST_FEATURES } = {}) {
  const versionCheck = checkApiVersion(pkgJson, { exported, supported });
  if (!versionCheck.ok) return versionCheck;
  const featureCheck = checkRequiredFeatures(pkgJson, { exported, features });
  if (!featureCheck.ok) return { ...featureCheck, apiVersion: versionCheck.apiVersion };
  const idCheck = checkPluginId(pkgJson, { exported });
  if (!idCheck.ok) return { ...idCheck, apiVersion: versionCheck.apiVersion };
  // A declared memda.hooks must be well-formed, or the plugin is refused (it would otherwise
  // ask the Dispatcher to run a module core cannot resolve).
  const hooksCheck = validateHooksManifest(pkgJson && pkgJson.memda ? pkgJson.memda.hooks : undefined);
  if (!hooksCheck.ok) return { ...hooksCheck, apiVersion: versionCheck.apiVersion };
  return { ok: true, apiVersion: versionCheck.apiVersion, requiredFeatures: featureCheck.requiredFeatures };
}

/**
 * The `memda.settings` declaration the engine validates writes against and `list()`
 * reports required keys from. Returns one problem per violation, `[]` for no declaration; a problem
 * is always `{ code: 'settings_invalid', message }` so a caller has one code to switch on.
 */
function validateSettingsSchema(settings) {
  const problems = [];
  const bad = (message) => problems.push({ code: MANIFEST_CODES.SETTINGS_INVALID, message });
  if (settings === undefined || settings === null) return problems;
  if (typeof settings !== 'object' || Array.isArray(settings)) {
    bad('package.json memda.settings must be an object of setting declarations');
    return problems;
  }
  for (const [key, setting] of Object.entries(settings)) {
    const at = `package.json memda.settings.${key}`;
    if (!SETTING_KEY_RE.test(key)) {
      bad(`setting name ${JSON.stringify(key)} must match /^[A-Za-z][A-Za-z0-9_]{0,63}$/`);
      continue;
    }
    if (typeof setting !== 'object' || setting === null || Array.isArray(setting)) {
      bad(`${at} must be an object`);
      continue;
    }
    for (const unknown of Object.keys(setting)) {
      if (!SETTING_KEYS.includes(unknown)) bad(`${at}: unknown key ${JSON.stringify(unknown)}`);
    }
    const type = setting.type;
    const typeOk = SETTING_TYPES.includes(type);
    if (type === undefined) bad(`${at}: "type" is required (${SETTING_TYPES.join(', ')})`);
    else if (!typeOk) bad(`${at}: "type" must be one of ${SETTING_TYPES.join(', ')} (got ${JSON.stringify(type)})`);
    if (setting.title === undefined) bad(`${at}: "title" is required`);
    else if (typeof setting.title !== 'string' || !setting.title) bad(`${at}: "title" must be a non-empty string`);
    if (setting.description !== undefined && typeof setting.description !== 'string') bad(`${at}: "description" must be a string`);
    if (setting.required !== undefined && typeof setting.required !== 'boolean') bad(`${at}: "required" must be a boolean`);
    if (setting.secret !== undefined && typeof setting.secret !== 'boolean') bad(`${at}: "secret" must be a boolean`);
    if (setting.secret === true && typeOk && type !== 'string') bad(`${at}: "secret" requires type "string"`);
    if (setting.default !== undefined) {
      if (setting.secret === true) bad(`${at}: "default" is not allowed on a secret setting`);
      else if (typeOk && typeof setting.default !== type) bad(`${at}: "default" must be a ${type}`);
    }
    if (setting.enum !== undefined) {
      if (!Array.isArray(setting.enum) || !setting.enum.length) bad(`${at}: "enum" must be a non-empty array`);
      else if (typeOk && setting.enum.some((value) => typeof value !== type)) bad(`${at}: every "enum" entry must be a ${type}`);
    }
    if (setting.pattern !== undefined) {
      if (typeOk && type !== 'string') bad(`${at}: "pattern" is only allowed on a string setting`);
      else if (typeof setting.pattern !== 'string') bad(`${at}: "pattern" must be a string`);
      else {
        try {
          new RegExp(setting.pattern); // eslint-disable-line no-new
        } catch {
          bad(`${at}: "pattern" must compile as a regular expression (${JSON.stringify(setting.pattern)})`);
        }
      }
    }
    for (const bound of ['minimum', 'maximum']) {
      if (setting[bound] === undefined) continue;
      if (typeOk && type !== 'number') bad(`${at}: "${bound}" is only allowed on a number setting`);
      else if (typeof setting[bound] !== 'number') bad(`${at}: "${bound}" must be a number`);
    }
    if (typeof setting.minimum === 'number' && typeof setting.maximum === 'number' && setting.minimum > setting.maximum) {
      bad(`${at}: "minimum" must not exceed "maximum"`);
    }
  }
  return problems;
}

/**
 * `memda.migrate` is a plugin's
 * own declaration of the extra HOME files the installer's migrator must carry over, because core
 * classifies the plugin host's state by generic name only and never per plugin. It is
 * optional, and the migrator (packages/installer/lib/migrate/plugin-classes.js, which may not require this
 * module: it takes node: builtins and siblings only) re-reads the same shape itself.
 *
 *   "memda": { "migrate": { "home": { "<name>": { "action": "copy" | "skip", "reason"?: string } } } }
 *
 * `home` is the only key: a plugin may not ask for `db`, `rename` or `transform`, which carry core
 * semantics (an engine read, a brand rename, a JSON rewrite). A name is a single path segment that
 * is not `.`, `..` or `data` (the data area's own root), and a reason is at most 300 characters.
 *
 * Returns one problem per violation, `[]` for no declaration — the shape `validateSettingsSchema`
 * has, so a caller composes both the same way.
 */
function validateMigrateSchema(migrate) {
  const problems = [];
  const bad = (message) => problems.push({ code: MANIFEST_CODES.MIGRATE_INVALID, message });
  if (migrate === undefined || migrate === null) return problems;
  if (typeof migrate !== 'object' || Array.isArray(migrate)) {
    bad('package.json memda.migrate must be an object with a "home" declaration');
    return problems;
  }
  for (const key of Object.keys(migrate)) {
    if (key !== 'home') bad(`package.json memda.migrate: unknown key ${JSON.stringify(key)}`);
  }
  const home = migrate.home;
  if (home === undefined || home === null) return problems;
  if (typeof home !== 'object' || Array.isArray(home)) {
    bad('package.json memda.migrate.home must be an object of file declarations');
    return problems;
  }
  for (const [name, entry] of Object.entries(home)) {
    const at = `package.json memda.migrate.home.${name}`;
    if (!MIGRATE_HOME_KEY_RE.test(name) || MIGRATE_RESERVED_NAMES.includes(name)) {
      bad(`${at}: the name must be one path segment matching /^[A-Za-z0-9._-]+$/, and not ${MIGRATE_RESERVED_NAMES.join(', ')}`);
      continue;
    }
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      bad(`${at} must be an object`);
      continue;
    }
    for (const unknown of Object.keys(entry)) {
      if (unknown !== 'action' && unknown !== 'reason' && unknown !== 'classes') bad(`${at}: unknown key ${JSON.stringify(unknown)}`);
    }
    if (entry.action === 'db' && (typeof entry.classes !== 'string' || !entry.classes)) {
      bad(`${at}: a "db" entry needs "classes", the path of its column manifest inside the package`);
    }
    if (entry.action !== 'db' && entry.classes !== undefined) bad(`${at}: only a "db" entry takes "classes"`);
    if (!MIGRATE_ACTIONS.includes(entry.action)) {
      bad(`${at}: "action" must be one of ${MIGRATE_ACTIONS.join(', ')} (got ${JSON.stringify(entry.action)})`);
    }
    if (entry.reason !== undefined && (typeof entry.reason !== 'string' || entry.reason.length > MIGRATE_REASON_MAX)) {
      bad(`${at}: "reason" must be a string of at most ${MIGRATE_REASON_MAX} characters`);
    }
  }
  return problems;
}

module.exports = {
  MANIFEST_CODES,
  SUPPORTED_API_VERSIONS,
  HOST_FEATURES,
  HOOK_EVENTS,
  checkApiVersion,
  checkRequiredFeatures,
  checkPluginId,
  checkManifest,
  validateSettingsSchema,
  validateMigrateSchema,
  validateHooksManifest,
};
