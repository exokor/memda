'use strict';

// Harness parity: the harness-plugin INVENTORY — the marketplace plugins a Claude Code or
// Codex install on THIS box is configured to load. It is the harness-side twin of `inventory.js`:
// a read-only, path-free view of what the box actually has, so the pool's parity engine can diff it
// against the pool's expected harness set (`packages/ctm/lib/plugin-parity/expected.js`).
//
//   harnessInventory({ host, configDir?, env? }) →
//     [{ id: `${plugin}@${marketplace}`, plugin, marketplace, version, enabled, source }]
//
//   * claude reads `<configDir>/plugins/installed_plugins.json` (the `{ version, plugins: { "x@y":
//     [ { version, … } ] } }` file the CLI writes) plus `<configDir>/settings.json` `enabledPlugins`
//     (an entry is enabled unless settings says `false`); `configDir` defaults to `$CLAUDE_CONFIG_DIR`
//     then `~/.claude`.
//   * codex reads `<CODEX_HOME>/config.toml` `[plugins."x@y"]` tables; `configDir` defaults to
//     `$CODEX_HOME` then `~/.codex`. `enabled`/`version`/`source` are read from the table's own keys.
//
// RULES (the same fail-loud rule every inventory read follows):
//   * a MISSING file is `[]` — a box with the harness but no plugins configured is normal;
//   * an UNREADABLE or UNPARSABLE file THROWS a coded error (`harness_inventory_unreadable` |
//     `harness_inventory_unparsable`), never a silent `[]` — a parse fault must not read as parity;
//   * READ-ONLY: this module never writes and never spawns a CLI.
//
// `marketplace` is the marketplace NAME (the `x`/`y` of `x@y`); `source` is the marketplace source
// when the config records one, else the literal `'registry'` — a non-empty string with no URL userinfo
// so the pool register's validator accepts it (a box adopting from a box never invents a credential).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOSTS = Object.freeze(['claude', 'codex']);

// The marketplace/plugin-name shape the plugin-host `api.harness.addExpectedPlugin` validates against
// — kept identical so an inventory id and a contributed/expected id always agree.
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,80}$/;

// A credential never enters a reported source. The same `scheme://user:pass@host` shape the pool
// register's validator refuses.
const URL_USERINFO_RE = /:\/\/[^/?#@\s]*@/;

// The source a config that records none reads as — a non-empty, credential-free placeholder.
const SOURCE_FALLBACK = 'registry';

function _codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Read a file as text: a MISSING file answers null; any other failure throws a coded error. */
function _readOptional(readFile, filePath) {
  try {
    return readFile(filePath, 'utf8');
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw _codedError('harness_inventory_unreadable', `harness-inventory: cannot read ${filePath}: ${(error && error.message) || error}`);
  }
}

function _parseJson(text, filePath) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw _codedError('harness_inventory_unparsable', `harness-inventory: ${filePath} is not valid JSON`);
  }
}

/** One inventory row, exactly the fields below, in a stable order and with no filesystem path. */
function _row(plugin, marketplace, { version, enabled, source }) {
  const sourceText = typeof source === 'string' && source.trim() && !URL_USERINFO_RE.test(source) ? source.trim() : SOURCE_FALLBACK;
  return {
    id: `${plugin}@${marketplace}`,
    plugin,
    marketplace,
    version: typeof version === 'string' && version.trim() ? version.trim() : null,
    enabled: enabled !== false,
    source: sourceText,
  };
}

function _byId(a, b) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The `plugin`/`marketplace` halves of an `x@y` id, or null when the id is not `x@y`. */
function _splitId(id) {
  if (typeof id !== 'string') return null;
  const at = id.indexOf('@');
  if (at <= 0 || at === id.length - 1) return null;
  const plugin = id.slice(0, at).trim();
  const marketplace = id.slice(at + 1).trim();
  if (!plugin || !marketplace) return null;
  return { plugin, marketplace };
}

/**
 * The Claude Code harness inventory under `configDir`.
 * `installed_plugins.json` names the plugins; `settings.json.enabledPlugins` says which are enabled.
 */
function claudeInventory({ configDir, env = process.env, readFile = fs.readFileSync } = {}) {
  const dir = configDir || env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const installedPath = path.join(dir, 'plugins', 'installed_plugins.json');
  const settingsPath = path.join(dir, 'settings.json');

  const installedText = _readOptional(readFile, installedPath);
  const settingsText = _readOptional(readFile, settingsPath);
  if (installedText === null && settingsText === null) return [];

  let enabledPlugins = {};
  if (settingsText !== null) {
    const settings = _parseJson(settingsText, settingsPath);
    if (settings && typeof settings === 'object' && settings.enabledPlugins && typeof settings.enabledPlugins === 'object') {
      enabledPlugins = settings.enabledPlugins;
    }
  }

  let plugins = {};
  if (installedText !== null) {
    const installed = _parseJson(installedText, installedPath);
    if (installed && typeof installed === 'object' && installed.plugins && typeof installed.plugins === 'object') {
      plugins = installed.plugins;
    }
  }

  const rows = [];
  for (const [id, entries] of Object.entries(plugins)) {
    const parts = _splitId(id);
    if (!parts) continue;
    const first = Array.isArray(entries) && entries.length > 0 && entries[0] && typeof entries[0] === 'object' ? entries[0] : {};
    const enabled = typeof enabledPlugins[id] === 'boolean' ? enabledPlugins[id] : true;
    rows.push(_row(parts.plugin, parts.marketplace, { version: first.version, enabled, source: first.source }));
  }
  // A plugin the user enabled in settings.json but that installed_plugins.json does not name is not
  // installed, so it is not in the inventory — the enabled flag never invents a record.
  return rows.sort(_byId);
}

/** Strip a TOML line comment outside a quoted string. */
function _stripTomlComment(line) {
  let quote = null;
  let out = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; out += ch; continue; }
    if (ch === '#') break;
    out += ch;
  }
  return out;
}

/** The unquoted key of a `[plugins.<key>]` header, or null when `line` is not one. */
function _pluginsTableKey(line) {
  const match = _stripTomlComment(line).trim().match(/^\[\s*plugins\s*\.\s*(.+?)\s*\]$/);
  if (!match) return null;
  let key = match[1].trim();
  const quoted = key.match(/^(["'])(.*)\1$/);
  if (quoted) key = quoted[2];
  else if (key.includes('.')) return null; // a nested table (`[plugins.a.b]`) is not a plugin entry
  return key.trim() || null;
}

/** A TOML scalar as a JS value: a quoted string, `true`/`false`, or the raw trimmed text. */
function _parseTomlValue(raw) {
  const value = raw.trim();
  const quoted = value.match(/^(["'])(.*)\1$/);
  if (quoted) return quoted[2];
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value;
}

/** The Codex harness inventory: each `[plugins."x@y"]` table under `CODEX_HOME/config.toml`. */
function codexInventory({ configDir, env = process.env, readFile = fs.readFileSync } = {}) {
  const home = configDir || env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const configPath = path.join(home, 'config.toml');
  const text = _readOptional(readFile, configPath);
  if (text === null) return [];

  const rows = [];
  let current = null;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const key = _pluginsTableKey(rawLine);
    if (key !== null) {
      current = { id: key };
      const parts = _splitId(key);
      if (parts) rows.push({ ...parts, fields: current });
      continue;
    }
    const stripped = _stripTomlComment(rawLine).trim();
    if (/^\[/.test(stripped)) { current = null; continue; } // a different table closes the plugin block
    if (!current) continue;
    const match = stripped.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/);
    if (!match) continue;
    current[match[1]] = _parseTomlValue(match[2]);
  }

  const out = [];
  for (const row of rows) {
    if (!NAME_RE.test(row.plugin)) continue;
    out.push(_row(row.plugin, row.marketplace, {
      version: row.fields.version,
      enabled: row.fields.enabled !== false,
      source: row.fields.source,
    }));
  }
  return out.sort(_byId);
}

/**
 * The harness-plugin inventory of THIS box for `host` (`'claude'` | `'codex'`).
 * Read-only; a missing config file is `[]`, an unreadable/unparsable one throws a coded error.
 *
 * @param {{ host: 'claude'|'codex', configDir?: string, env?: object, readFile?: Function }} [options]
 * @returns {Array<{ id: string, plugin: string, marketplace: string, version: string|null,
 *                   enabled: boolean, source: string }>}
 */
function harnessInventory({ host, configDir, env, readFile } = {}) {
  if (host === 'claude') return claudeInventory({ configDir, env, readFile });
  if (host === 'codex') return codexInventory({ configDir, env, readFile });
  throw _codedError('harness_host_unknown', `harness-inventory: unknown host ${JSON.stringify(host)}`);
}

module.exports = {
  HOSTS,
  NAME_RE,
  URL_USERINFO_RE,
  SOURCE_FALLBACK,
  harnessInventory,
  claudeInventory,
  codexInventory,
};
