'use strict';

// The host state an operator can write and the host reads, in one module so the loader
// (`index.js`) and the install engine (`packages/shared/plugin-install/index.js`) cannot disagree about where
// it lives:
//
//   * `pluginsDisabled` — the per-plugin kill switch. It holds PACKAGE NAMES because a
//     module id is only knowable after `require()`: a plugin that crashes on load could never
//     be disabled by id, and the loader checks this list BEFORE requiring the module.
//   * `memda.settings` — the declaration the engine validates writes against; `api.config.get()`
//     returns the declared `default`s with the stored values on top.
//   * `<home>/secrets/plugins/<id>.json` — a secret setting's value, 0600 in a 0700 dir,
//     written atomically, read only through `api.secrets.get()`, never in a response body.
//
// Nothing here caches: the config file and the secret file are re-read on every call, exactly like
// `readPluginConfig` (index.js:308-333), so an edit applies at the next tick without a restart.

const nodeFs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SECRETS_DIR = path.join('secrets', 'plugins');
// A plugin id is path-joined under `secrets/plugins`, so it has to be a bare name.
const PLUGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A warn diagnostic in the shape both callers report: a message plus the code a test/caller switches on. */
function diagnostic(code, message) {
  return { level: 'warn', code, message };
}

/**
 * `<home>`: the directory holding the host config file — `MEMDA_PLUGINS_CONFIG`, else
 * `<home>/.memda` — which is where `secrets/plugins/` sits. One function, so the loader and the
 * engine resolve the same directory.
 */
function pluginHome({ env = process.env, home } = {}) {
  if (env.MEMDA_PLUGINS_CONFIG) return path.dirname(path.resolve(env.MEMDA_PLUGINS_CONFIG));
  return path.join(home || os.homedir(), '.memda');
}

/** `<home>/secrets/plugins/<id>.json`, or null when no home was given. */
function secretsFile(pluginId, { home } = {}) {
  if (typeof home !== 'string' || !home) return null;
  if (typeof pluginId !== 'string' || !PLUGIN_ID_RE.test(pluginId)) return null;
  return path.join(home, SECRETS_DIR, `${pluginId}.json`);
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
 * `config.pluginsDisabled` from the host config file: the package names the loader skips before
 * `require()`. Non-string entries are ignored — the file is hand-editable and a bad entry must
 * not break boot — and each one is reported as a warn diagnostic the caller collects: the `Set`
 * carries them as a frozen, non-enumerable `warnings` array (a caller that passes `report` has them
 * delivered there instead, so both host and engine log their own way).
 */
function readDisabled({ configPath, fs = nodeFs, report } = {}) {
  const names = new Set();
  const warnings = [];
  const warn = (code, message) => {
    warnings.push(diagnostic(code, message));
    if (typeof report === 'function') report(diagnostic(code, message));
  };
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    // A missing config file is the normal "nothing is disabled" case; anything else is worth a word.
    if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) {
      warn('plugin_config_unreadable', `cannot read plugin config ${configPath}: ${error && error.message}`);
    }
  }
  const list = parsed && typeof parsed === 'object' && Array.isArray(parsed.pluginsDisabled) ? parsed.pluginsDisabled : [];
  for (const entry of list) {
    if (typeof entry === 'string' && entry.trim()) names.add(entry.trim());
    else warn('plugin_disabled_entry_invalid', `ignoring non-string pluginsDisabled entry ${JSON.stringify(entry)} in ${configPath}`);
  }
  Object.defineProperty(names, 'warnings', { value: Object.freeze(warnings), enumerable: false });
  return names;
}

/**
 * The values in `<home>/secrets/plugins/<id>.json`, re-read on every call. `{}` when the file
 * is absent or unparsable, and `{}` plus a `plugin_secret_insecure_mode` diagnostic when its mode
 * lets group or other read it: a world-readable secret file is not a secret, and silently reading it
 * would make the mode check decorative.
 */
function readSecrets(pluginId, { home, fs = nodeFs, report } = {}) {
  const empty = Object.freeze({});
  const file = secretsFile(pluginId, { home });
  if (!file) return empty;
  let raw = null;
  let mode = null;
  try {
    mode = fs.statSync(file).mode;
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    /* expected: an absent (or unreadable) secret file means "this plugin has no secrets" */
    return empty;
  }
  if (mode & 0o077) {
    if (typeof report === 'function') {
      report(diagnostic('plugin_secret_insecure_mode', `${file} is readable by group or others; refusing to read it (chmod 600)`));
    }
    return empty;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
    return deepFreeze(parsed);
  } catch {
    /* expected: malformed JSON means "no secrets", not a host crash */
    return empty;
  }
}

// The stored values, merged with `values` (`null`/`undefined` deletes), without the mode check: a
// write replaces a file whose mode is wrong rather than inheriting the refusal of a read.
function readStoredSecrets(file, fs) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    /* expected: a missing or malformed secret file is an empty starting point */
    return {};
  }
}

/**
 * Write `<home>/secrets/plugins/<id>.json` atomically (temp file + rename), directory 0700, file
 * 0600. A `null` value deletes that key, and an empty result deletes the file: an unset secret must
 * not survive as `{}` for the next reader to mistake for "set". Returns the stored object.
 */
function writeSecrets(pluginId, values, { home, fs = nodeFs } = {}) {
  const file = secretsFile(pluginId, { home });
  if (!file) throw new Error(`invalid plugin id ${JSON.stringify(pluginId)} or no plugin home to write a secret into`);
  const merged = { ...readStoredSecrets(file, fs) };
  for (const [key, value] of Object.entries(values || {})) {
    if (value === null || value === undefined) delete merged[key];
    else merged[key] = value;
  }
  if (Object.keys(merged).length === 0) {
    fs.rmSync(file, { force: true });
    return {};
  }
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  return merged;
}

/**
 * `api.config.get()`'s value: the declared `default`s with the stored values on top, so a
 * plugin that declares `memda.settings` gets its defaults without core inventing them. Undeclared
 * keys in the stored section still come through (back-compat: the UI may not show them), and a key
 * DECLARED `secret: true` is never returned — its value lives in the 0600 file and is read through
 * `api.secrets.get()`.
 */
function mergedConfig(pluginId, schema, stored) {
  const declared = schema && typeof schema === 'object' && !Array.isArray(schema) ? schema : {};
  const isSecret = (key) => Boolean(declared[key] && typeof declared[key] === 'object' && declared[key].secret === true);
  const out = {};
  for (const [key, setting] of Object.entries(declared)) {
    if (isSecret(key) || !setting || typeof setting !== 'object') continue;
    if (Object.prototype.hasOwnProperty.call(setting, 'default')) out[key] = setting.default;
  }
  for (const [key, value] of Object.entries(stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {})) {
    if (!isSecret(key)) out[key] = value;
  }
  return deepFreeze(out);
}

module.exports = {
  SECRETS_DIR,
  PLUGIN_ID_RE,
  diagnostic,
  pluginHome,
  secretsFile,
  readDisabled,
  readSecrets,
  writeSecrets,
  mergedConfig,
};
