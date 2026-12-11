'use strict';

// The pinned legacy defaults ("telemetry default off").
// This build changed two DEFAULTS, so a
// migrated owner would silently lose behaviour they had. The migrator therefore writes the LEGACY
// install's EFFECTIVE value of each default-changed setting into the target `.env` as an EXPLICIT
// setting. A fresh install is untouched: nothing here runs outside a migrate.
//
// The two settings live in config, not in a database -- both are read from the environment the legacy
// PROCESS ran with. That environment comes from TWO places, and this module reads both:
//
//   `<dataDir>/.env`  the file files.js's dotenv transformer already rewrites; and
//   the legacy SERVICE DEFINITION  the launchd plist's `EnvironmentVariables` (a macOS install) or the
//                     systemd unit's `Environment=` / `EnvironmentFile=` (a linux one), under the
//                     legacy home the run reads (`<fromHome>`). On the hub install the pin lives
//                     ONLY here -- there is no data-dir `.env` at all -- which is why a probe that
//                     read the file alone refused the plan.
//
// PRECEDENCE: the service definition WINS over the `.env`, per name. The legacy product's own dotenv
// loader assigns a file value ONLY when the name is not already in the environment
// (packages/ctm/server/init/01.js:16 `if (match && !process.env[match[1]])`; the service
// entry's twin, packages/ctm/bin/ctm-service-entry.js:30, skips the same way), and the service
// definition sets those names before the process starts -- so that is the value the process actually
// saw. (An EMPTY service-definition value is the one exception: `!''` is true, so the file's value
// applies; an empty unit assignment is therefore not treated as a pin.) The service definition's own
// order (Environment= then each EnvironmentFile=, last file winning; the plist as one dict) is
// layout-source.js's `readServiceUnitEnv`, never a second parser here.
//
// Neither the values nor the names are secrets, but only an endpoint is ever printed; a value that is
// not one of these two names is never read here.
//
//   a. usage telemetry  -- legacy: the MEMDA_TELEMETRY flag (manifest default OFF, packages/agent/lib/
//      feature-manifest.js:756 `defaultOn: false`) resolved through the environment (packages/agent/lib/
//      env-flags.js: 0/false/no/off disables, 1/true/yes/on enables, any case) ON TOP OF the build's
//      overlay (packages/agent/lib/feature-defaults.owner.json), which can turn it back ON.
//      The endpoint is MEMDA_TELEMETRY_URL, else the built-in default (packages/agent/telemetry.js:13).
//      The new build sends only when `<CURRENT>_TELEMETRY` is truthy AND `<CURRENT>_TELEMETRY_URL` is
//      set (there is no built-in endpoint any more).
//   b. remote feedback  -- legacy: always on, endpoint CTM_FEEDBACK_URL, else MEMDA_FEEDBACK_URL, else
//      the built-in default (packages/ctm/lib/remote-feedback-client.js:5-15). The new build
//      keeps remote feedback only when a feedback URL is configured, so the legacy effective endpoint
//      has to be written out explicitly.
//
// The FLAG (a) is learned from the legacy install's own source tree, as JSON/text:
//   `explicit`        the legacy `.env` sets the name: that value wins (and is the whole answer).
//   `explicit-unit`   the legacy service definition sets the name (its plist/unit env): that value
//                     wins, over the `.env` -- see PRECEDENCE above.
//   `legacy-overlay`  the legacy install's OWN source tree is known and its overlay
//                     (packages/agent/lib/feature-defaults.owner.json) declares the flag on.
//   `legacy-default`  the legacy tree is known and its manifest declares the flag's default.
//   `assumed-default` neither is readable: the manifest default is assumed from the constant below.
//                     Reported loudly (index.js's human summary) so an operator can pass
//                     `--legacy-source <dir>` and get the real answer, and refused on a real `--apply`.
//
// The ENDPOINT of each setting comes from, in order:
//   `explicit`        the legacy `.env` sets the name: the value is copied VERBATIM, never host-mapped
//                     (it is the operator's own choice, and this module never second-guesses it).
//   `explicit-unit`   the legacy service definition sets the name: copied VERBATIM for the same reason.
//   `legacy-default`  the legacy checkout's own built-in default, PARsed AS TEXT out of its source
//                     (packages/agent/telemetry.js, packages/ctm/lib/remote-feedback-client.js) -- never
//                     `require`d, never mirrored here. This module ships NO endpoint of its own: the
//                     host such a URL names is the operator's to redirect, with an exact
//                     `--host-map <oldHost>=<newHost>` pair.
//   `assumed-default` no readable tree (or no readable default in it): nothing is pinned, and the
//                     operator is told to pass `--legacy-source <dir>`.
//
// A source-(b) URL whose host no `--host-map` pair names is NOT written: on a real `--apply` the run
// refuses at the plan stage (exit 1, before the first write) naming the host, and under `--sandbox`, a
// `--dry-run` or the data-only run it is a loud note. The host only ever appears in that message --
// read out of the operator's own legacy tree at run time -- never as a literal in this file.
//
// Hard rules this module obeys: only node: builtins, ../brand.js and the injected `maps`; the legacy
// tree is read as TEXT/JSON, never `require`d (the installer ships with no dependencies, and a legacy
// checkout's module graph must not run inside the migrator); nothing is ever written under the legacy
// root; the target `.env` is the only file it writes, and only through the injected fs.

const fs = require('node:fs');
const path = require('node:path');

const { CURRENT, LEGACY } = require('../brand');
// The legacy service definition's own reader (the launchd plist / systemd unit), shared with the
// layout resolution, so "what env did the legacy process run with" has ONE answer in this migrator.
const { readServiceUnitEnv } = require('./layout-source');

// The current build's env names, spelled the CURRENT way: they are what this build reads, and the oss
// export's own rename turns the brand-spelled ones into the export's names. Every legacy key is
// recognized by mapping it through `maps.mapName`, so the same code matches a legacy `.env` in tools
// (the map is the identity) and in the export (MEMDA_TELEMETRY -> MEMDA_TELEMETRY).
const ENV = Object.freeze({
  telemetryFlag: 'MEMDA_TELEMETRY',        // packages/agent/lib/feature-manifest.js:756 `env`
  telemetryUrl: 'MEMDA_TELEMETRY_URL',     // packages/agent/telemetry.js:7
  feedbackUrl: 'MEMDA_FEEDBACK_URL',       // packages/ctm/lib/remote-feedback-client.js:6
  ctmTelemetry: 'CTM_TELEMETRY',           // packages/ctm/lib/remote-feedback-client.js (CTM's own gate)
  ctmFeedbackUrl: 'CTM_FEEDBACK_URL',      // packages/ctm/lib/remote-feedback-client.js:5 (wins over the MEMDA_ spelling)
});

// The legacy install's own directory names, spelled in parts so the export's rename cannot turn them
// into this build's names: the tree being read is a LEGACY checkout (`packages/agent/`, the packaging-relative
// directory), which keeps its name in every build.
//
// The spellings come from brand.js's LEGACY list; with no brand data file (a public tree) there is no
// legacy spelling, and `spelling()` yields '' rather than `undefined`, so nothing below throws at
// module load and no path or env name carries a literal `undefined`. An empty legacy dir/env matches
// nothing, which is the right answer for a tree that has no legacy values to migrate.
const spelling = (index) => LEGACY.spellings[index] || '';
const LEGACY_PRODUCT_DIR = spelling(8); // 'memda'
const LEGACY_PRODUCT_PACKAGE = 'package.json';

// The manifest/overlay id of the telemetry flag (`memda_memda_telemetry`, packages/agent/lib/feature-
// manifest.js:756 and feature-defaults.owner.json). Built from brand.js's LEGACY spellings for the
// same reason as the directory above: the tree this reads is the legacy one, whose files spell the
// flag the legacy way in every build, so a literal here must not be renamed by the export.
const LEGACY_TELEMETRY_FLAG_ID = `${spelling(11)}_${spelling(11)}_telemetry`;

// The env names a LEGACY checkout's own source spells around its built-in endpoint, again built from
// brand.js's LEGACY list: they are read out of the legacy tree's text at run time, so in the export
// they still read MEMDA_* while this build's own names (ENV above) read MEMDA_*.
const LEGACY_ENV = Object.freeze({
  telemetryUrl: `${spelling(11).toUpperCase()}_TELEMETRY_URL`, // 'MEMDA_TELEMETRY_URL'
  feedbackUrl: `${spelling(11).toUpperCase()}_FEEDBACK_URL`,   // 'MEMDA_FEEDBACK_URL'
});

// Where a legacy checkout declares each built-in endpoint. The telemetry file is named by the legacy
// product directory (the same one isLegacyTree checks); the feedback client is found by its BASENAME
// only -- it lives under CTM's packaging directory, which this module deliberately does not spell (a
// repo-root path literal would be rewritten by the export's path-literal stage, and a basename search
// is layout-proof in both builds either way).
const LEGACY_TELEMETRY_SOURCE = path.join(LEGACY_PRODUCT_DIR, 'telemetry.js');
const LEGACY_FEEDBACK_BASENAME = 'remote-feedback-client.js';

// The legacy manifest default this module assumes when the legacy tree cannot be read. Mirror of
// packages/agent/lib/feature-manifest.js:756, `{ id: "memda_memda_telemetry", ..., defaultOn: false }`.
const ASSUMED_TELEMETRY_DEFAULT_ON = false;

// A basename search of a legacy checkout: bounded (depth, and the directories no source file lives in)
// so a monorepo-sized tree is walked cheaply, and deterministic (sorted) so two runs agree.
const TREE_MAX_DEPTH = 6;
const TREE_SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'tmp', 'vendor', '__pycache__']);

const DOTENV_ASSIGNMENT = /^([^\S\r\n]*)(export[^\S\r\n]+)?([A-Za-z_][A-Za-z0-9_.]*)([^\S\r\n]*=[^\S\r\n]*)([\s\S]*)$/;

// The shared env-flags parser's rules, re-implemented here (the migrator may not require the
// projects' modules): TRUTHY 1/true/yes/on, FALSY 0/false/no/off, any case, surrounding whitespace
// ignored; anything else is not a value this module claims (null: fall through to the build default).
function boolValue(raw) {
  if (raw === undefined || raw === null) return null;
  const token = String(raw).trim().replace(/^["']|["']$/g, '').toLowerCase();
  if (token === '') return null;
  if (['1', 'true', 'yes', 'on'].includes(token)) return true;
  if (['0', 'false', 'no', 'off'].includes(token)) return false;
  return null;
}

// Unquote a `.env` value the way mapDotenvValue preserves it: only a fully quoted value is unquoted.
function unquote(raw) {
  const value = String(raw === undefined || raw === null ? '' : raw);
  const quote = value[0];
  if (value.length >= 2 && (quote === '"' || quote === "'") && value[value.length - 1] === quote) {
    return value.slice(1, -1);
  }
  return value.replace(/[^\S\r\n]+$/, '');
}

// Every assignment of one `.env` text, in file order: `{ key, value }` with the key and value as
// written (the raw value is unquoted, never trimmed of leading space beyond the separator).
function readDotenv(text) {
  const out = [];
  for (const line of String(text === undefined || text === null ? '' : text).split(/\r\n|\n|\r/)) {
    const m = DOTENV_ASSIGNMENT.exec(line);
    if (!m) continue;
    out.push({ key: m[3], value: unquote(m[5]) });
  }
  return out;
}

// Where the legacy HOME keeps its own service definition: launchd's plist under
// `<home>/Library/LaunchAgents/<label>.plist`, systemd's user unit under
// `<home>/.config/systemd/user/<unit>`. Existence-checked and never platform-gated: the migration
// reads the LEGACY install's OWN home (the same shape `discoverLegacySource` below reads the plist
// in), so "which service definition did this install have" is answered by what is there. The two
// names come from brand.js's LEGACY block -- they name the OLD install's service in every build, so a
// literal here would be re-spelled by the export and stop matching.
function serviceUnitPaths({ fromHome, brand, fsImpl }) {
  if (!fromHome) return { unitPath: null, plistPath: null };
  const legacy = (brand && brand.legacy) || LEGACY;
  const firstFile = (file) => {
    try {
      return fsImpl.statSync(file).isFile() ? file : null;
    } catch (error) {
      // expected: a legacy home need not carry a service definition at all
      if (error && ['ENOENT', 'EACCES', 'ENOTDIR'].includes(error.code)) return null;
      throw error; // RETHROW: any other stat failure is a real problem
    }
  };
  const label = legacy.serviceLabel || LEGACY.serviceLabel;
  const unit = legacy.serviceUnit || LEGACY.serviceUnit;
  return {
    plistPath: firstFile(path.join(fromHome, 'Library', 'LaunchAgents', `${label}.plist`)),
    unitPath: firstFile(path.join(fromHome, '.config', 'systemd', 'user', unit)),
  };
}

// The legacy env, read through the caller's maps: `find(name)` answers "what did the LEGACY install's
// environment say for this CURRENT name", with the legacy spelling resolved by maps.mapName. A key
// that appears twice keeps its FIRST value (the same rule files.js's dotenv transformer applies).
//
// TWO sources, in the order the legacy process itself saw them (the module header's PRECEDENCE): the
// service definition first (`readServiceUnitEnv`, layout-source.js -- the plist/unit env, which the
// process started with), then `<dataDir>/.env` (which the product's own dotenv loader applies only
// where the name is still unset). Each answer carries `from`, so a caller can name which one it was.
function readLegacyEnv({ fromDataDir, fromHome, brand, maps, fsImpl = fs }) {
  const file = path.join(fromDataDir, '.env');
  let text = '';
  try {
    text = fsImpl.readFileSync(file, 'utf8');
  } catch (error) {
    // HANDLE: a legacy install need not have a `.env` at all (nothing was configured by hand).
    if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR' && error.code !== 'EACCES')) throw error;
    text = '';
  }
  const { unitPath, plistPath } = serviceUnitPaths({ fromHome, brand, fsImpl });
  const unit = readServiceUnitEnv({ home: fromHome, unitPath, plistPath, fsImpl });
  const unitByCurrentName = new Map();
  for (const { key, value } of unit.pairs) {
    // An EMPTY assignment in the service definition does not shadow the file: the product's loader
    // tests `!process.env[name]`, which an empty string passes, so the `.env` value is what applied.
    if (value === '') continue;
    const name = maps.mapName(key);
    if (!unitByCurrentName.has(name)) unitByCurrentName.set(name, { legacyKey: key, value, from: 'unit' });
  }
  const byCurrentName = new Map();
  for (const { key, value } of readDotenv(text)) {
    // The bucket is the CURRENT name the mapped key reaches: a legacy `.env` spells MEMDA_*, and the
    // same map that renames the key in the target `.env` names it here (the identity in tools).
    const name = maps.mapName(key);
    if (!byCurrentName.has(name)) byCurrentName.set(name, { legacyKey: key, value, from: 'env' });
  }
  return {
    file,
    read: Boolean(text),
    unitFiles: { plistPath, unitPath },
    // `name` is this build's own spelling; it goes through the same map, so an injected brand pair
    // (a test, or the export's own text) finds the legacy key either way.
    find: (name) => {
      const current = maps.mapName(name);
      return unitByCurrentName.get(current) || byCurrentName.get(current) || null;
    },
  };
}

function readJsonIfPresent(file, fsImpl) {
  try {
    return JSON.parse(fsImpl.readFileSync(file, 'utf8'));
  } catch (error) {
    // expected: a missing, unreadable or malformed JSON file in a legacy tree is not this run's problem
    if (error instanceof SyntaxError || (error && ['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES'].includes(error.code))) return null;
    throw error; // RETHROW
  }
}

function readTextIfPresent(file, fsImpl) {
  try {
    return fsImpl.readFileSync(file, 'utf8');
  } catch (error) {
    // expected: a legacy tree need not carry the file this build reads (an older checkout may predate it)
    if (error && ['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES'].includes(error.code)) return null;
    throw error; // RETHROW
  }
}

// The manifest default of `memda_memda_telemetry` as TEXT: never `require`d, never evaluated. The
// entry line is found by its id and its `defaultOn` read from the same object literal (the manifest is
// one entry per line; a missing `defaultOn` means the flag is not a declared boolean).
function manifestTelemetryDefault(text) {
  if (typeof text !== 'string' || !text) return null;
  const m = new RegExp(`id:\\s*"${LEGACY_TELEMETRY_FLAG_ID}"[\\s\\S]{0,600}?\\n`).exec(text);
  if (!m) return null;
  const entry = m[0];
  const on = /defaultOn:\s*(true|false)/.exec(entry);
  return on ? on[1] === 'true' : null;
}

// The legacy tree's own answer for telemetry: its overlay first (this build's overlay turns the
// public default back on), then the manifest's declared default.
function readLegacyTreeTelemetry(dir, fsImpl) {
  const productDir = path.join(dir, LEGACY_PRODUCT_DIR);
  const overlay = readJsonIfPresent(path.join(productDir, 'lib', 'feature-defaults.owner.json'), fsImpl);
  const declaredOn = overlay && typeof overlay === 'object' ? overlay[LEGACY_TELEMETRY_FLAG_ID] : undefined;
  if (typeof declaredOn === 'boolean') return { on: declaredOn, source: 'legacy-overlay' };
  const manifest = readTextIfPresent(path.join(productDir, 'lib', 'feature-manifest.js'), fsImpl);
  const declared = manifestTelemetryDefault(manifest);
  if (declared !== null) return { on: declared, source: 'legacy-default' };
  return null;
}

// The built-in endpoint a legacy source file declares for `envName`, read as TEXT. Two shapes, both
// statement by statement and nothing evaluated, so an older checkout whose file has moved on is still
// readable:
//   1. the assignment that mentions the env name (`process.env.<ENV> || 'https://…'`): its first
//      http(s) literal is the default;
//   2. otherwise a `const DEFAULT_<…KIND…> = 'https://…'` declaration, where KIND is `kind` (TELEMETRY
//      or FEEDBACK) -- the shape a checkout takes once the env name is built from a feature id
//      (`featureEnvName(…)`) and the literal env token is gone from the file.
// A file with neither answers null (the caller treats that as an assumed pin).
const URL_LITERAL = /['"`](https?:\/\/[^'"`\s]+)['"`]/;

function defaultUrlFromSource(text, envName, kind) {
  if (typeof text !== 'string' || !text) return null;
  const statements = text.split(';');
  for (const statement of statements) {
    if (!statement.includes(envName)) continue;
    const m = URL_LITERAL.exec(statement);
    if (m) return m[1];
  }
  if (!kind) return null;
  const declaration = new RegExp(`\\b(?:const|let|var)\\s+DEFAULT_[A-Z0-9_]*${kind}[A-Z0-9_]*\\s*=`);
  for (const statement of statements) {
    if (!declaration.test(statement)) continue;
    const m = URL_LITERAL.exec(statement);
    if (m) return m[1];
  }
  return null;
}

// A checkout that no longer carries a built-in endpoint keeps the owner's hosted endpoints in
// an owner-only file beside the flag overlay (`<product>/lib/telemetry-endpoints.owner.json`,
// `{ telemetryUrl, feedbackUrl }`), read as JSON, never required. It is consulted FIRST; an older
// checkout without it falls back to the source-text shapes defaultUrlFromSource reads.
const LEGACY_OWNER_ENDPOINTS = path.join(LEGACY_PRODUCT_DIR, 'lib', 'telemetry-endpoints.owner.json');

function ownerEndpointUrl(dir, key, fsImpl) {
  const json = readJsonIfPresent(path.join(dir, LEGACY_OWNER_ENDPOINTS), fsImpl);
  const value = json && typeof json[key] === 'string' ? json[key].trim() : '';
  return /^https?:\/\/\S+$/.test(value) ? value : null;
}

function readLegacyTreeTelemetryUrl(dir, fsImpl) {
  return ownerEndpointUrl(dir, 'telemetryUrl', fsImpl)
    || defaultUrlFromSource(readTextIfPresent(path.join(dir, LEGACY_TELEMETRY_SOURCE), fsImpl), LEGACY_ENV.telemetryUrl, 'TELEMETRY');
}

// The first file named `basename` under `root`, or null. Depth-bounded and sorted, and it stays out of
// the directories no source file of the legacy product lives in.
function findFileByName(root, basename, fsImpl, depth = 0) {
  let entries;
  try {
    entries = fsImpl.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    // expected: a path that disappeared or is not readable is not this file
    if (error && ['ENOENT', 'ENOTDIR', 'EACCES', 'ENOTSUP'].includes(error.code)) return null;
    throw error; // RETHROW
  }
  const dirs = [];
  for (const entry of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (entry.isFile() && entry.name === basename) return path.join(root, entry.name);
    if (entry.isDirectory() && !entry.name.startsWith('.') && !entry.name.startsWith('tests') && !TREE_SKIP_DIRS.has(entry.name)) {
      dirs.push(path.join(root, entry.name));
    }
  }
  if (depth >= TREE_MAX_DEPTH) return null;
  for (const dir of dirs) {
    const found = findFileByName(dir, basename, fsImpl, depth + 1);
    if (found) return found;
  }
  return null;
}

function readLegacyTreeFeedbackUrl(dir, fsImpl) {
  const owned = ownerEndpointUrl(dir, 'feedbackUrl', fsImpl);
  if (owned) return owned;
  const file = findFileByName(dir, LEGACY_FEEDBACK_BASENAME, fsImpl);
  if (!file) return null;
  return defaultUrlFromSource(readTextIfPresent(file, fsImpl), LEGACY_ENV.feedbackUrl, 'FEEDBACK');
}

// ---- the pinned URL's host map -------------------------------------------------------------------
// This module carries NO endpoint of its own, so the only rewrite a source-(b) URL goes through is the
// exact host pair the run names on the command line. The pair is a HOST, never a URL: a scheme, a port
// or a path in either side is a usage problem (exit 2, nothing written).

function parseHostMap(text) {
  const value = String(text);
  const eq = value.indexOf('=');
  if (eq < 0) return { ok: false, reason: `--host-map needs <oldHost>=<newHost>, got: ${value}` };
  const from = value.slice(0, eq).trim();
  const to = value.slice(eq + 1).trim();
  if (!from || !to) return { ok: false, reason: `--host-map needs a host on both sides of "=", got: ${value}` };
  for (const side of [from, to]) {
    const ok = /^[A-Za-z0-9.-]+$/.test(side) && !side.startsWith('.') && !side.endsWith('.') && !side.includes('..');
    if (!ok) return { ok: false, reason: `--host-map sides are host names (no scheme, port or path), got: ${value}` };
  }
  return { ok: true, hostMap: { from, to } };
}

// The parsed host-map list for a run: an array of `{ from, to }`, or of the `old=new` strings the CLI
// collects (a caller may hand either). Reports the first malformed entry rather than a partial list.
function normalizeHostMaps(list) {
  if (list === undefined || list === null) return { ok: true, hostMaps: [] };
  if (!Array.isArray(list)) return { ok: false, reason: `--host-map must be a list of <oldHost>=<newHost> pairs, got: ${typeof list}` };
  const hostMaps = [];
  const seen = new Set();
  for (const item of list) {
    const parsed = typeof item === 'string'
      ? parseHostMap(item)
      : (item && typeof item === 'object' && typeof item.from === 'string' && typeof item.to === 'string'
        ? parseHostMap(`${item.from}=${item.to}`)
        : { ok: false, reason: `--host-map must be <oldHost>=<newHost>, got: ${typeof item}` });
    if (!parsed.ok) return parsed;
    const key = parsed.hostMap.from.toLowerCase();
    if (seen.has(key)) return { ok: false, reason: `--host-map names ${parsed.hostMap.from} twice` };
    seen.add(key);
    hostMaps.push(parsed.hostMap);
  }
  return { ok: true, hostMaps };
}

// An absolute URL split into the parts a host rewrite has to keep: `scheme://[userinfo]host[:port]tail`
// with `tail` starting at the first `/`, `?` or `#`. null when `value` is not an absolute URL with a
// host (an IPv6 literal in brackets is not a host this module maps).
function splitUrl(value) {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#]*)([\s\S]*)$/.exec(String(value));
  if (!m) return null;
  const at = m[2].lastIndexOf('@');
  const userinfo = at >= 0 ? m[2].slice(0, at + 1) : '';
  const hostPort = at >= 0 ? m[2].slice(at + 1) : m[2];
  if (!hostPort || hostPort.startsWith('[')) return null;
  const colon = hostPort.lastIndexOf(':');
  return {
    scheme: m[1],
    userinfo,
    host: colon >= 0 ? hostPort.slice(0, colon) : hostPort,
    port: colon >= 0 ? hostPort.slice(colon) : '',
    tail: m[3],
  };
}

// The host a pinned URL names, or null when it has none this module can map.
function urlHost(value) {
  const parts = splitUrl(value);
  return parts ? parts.host : null;
}

// The value a source-(b) URL is pinned as: the legacy tree's own URL with the host the operator named,
// or `value: null` when no pair names it (the caller refuses, or notes, rather than pinning a host
// nobody named). The path keeps the brand rename this run's maps apply -- the legacy tree's text is
// runtime data, so the export never rewrote the brand inside it, and the rename is the identity in
// tools. The pair's own sides are the operator's text and are never mapped.
function pinTreeUrl(raw, hostMaps, maps) {
  const parts = splitUrl(raw);
  if (!parts) return { value: null, host: null, read: false };
  const hit = (hostMaps || []).find((pair) => pair.from.toLowerCase() === parts.host.toLowerCase());
  if (!hit) return { value: null, host: parts.host, read: true };
  return { value: `${parts.scheme}${parts.userinfo}${hit.to}${parts.port}${maps.mapValue(parts.tail)}`, host: parts.host, read: true };
}

function isLegacyTree(dir, fsImpl) {
  if (typeof dir !== 'string' || !dir) return false;
  try {
    if (!fsImpl.statSync(dir).isDirectory()) return false;
  } catch (error) {
    // expected: a recorded path that no longer exists is not the legacy tree
    if (error && ['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) return false;
    throw error; // RETHROW
  }
  return fsImpl.existsSync(path.join(dir, LEGACY_PRODUCT_DIR, LEGACY_PRODUCT_PACKAGE));
}

// A string in `config.json` (or a plist `<string>`) that names an existing legacy checkout. The
// values are only ever compared, never printed.
function firstLegacyTree(candidates, fsImpl) {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate) continue;
    const dir = path.resolve(candidate);
    if (isLegacyTree(dir, fsImpl)) return dir;
  }
  return null;
}

// Where the legacy install's own source tree is, if this run can tell. In order: the caller's
// `--legacy-source`, the legacy install's own checkout (`<home>/.memda/source`, the installer's
// layout), a path its `config.json` records, and the launchd job's working directory / program
// arguments (which is where the legacy service actually ran from).
function discoverLegacySource({ legacySource, sourceRoot, fromHome, fromDataDir, brand, fsImpl = fs }) {
  if (legacySource) {
    const dir = path.resolve(String(legacySource));
    if (!isLegacyTree(dir, fsImpl)) {
      return { dir: null, reason: `--legacy-source is not a legacy checkout (no ${LEGACY_PRODUCT_DIR}/${LEGACY_PRODUCT_PACKAGE}): ${dir}` };
    }
    return { dir, via: 'flag' };
  }
  const own = firstLegacyTree([path.join(sourceRoot, 'source'), path.join(fromDataDir, 'source')], fsImpl);
  if (own) return { dir: own, via: 'install-source' };

  const config = readJsonIfPresent(path.join(fromDataDir, 'config.json'), fsImpl);
  if (config && typeof config === 'object' && !Array.isArray(config)) {
    const candidates = ['repoPath', 'repoRoot', 'source', 'sourceDir', 'installDir', 'root']
      .map((key) => config[key])
      .concat(Object.values(config).filter((value) => typeof value === 'string'));
    const fromConfig = firstLegacyTree(candidates, fsImpl);
    if (fromConfig) return { dir: fromConfig, via: 'config-json' };
  }

  const label = brand && brand.legacy && brand.legacy.serviceLabel;
  if (label) {
    const plist = readTextIfPresent(path.join(fromHome, 'Library', 'LaunchAgents', `${label}.plist`), fsImpl);
    if (plist) {
      const strings = [...plist.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => m[1]);
      const fromPlist = firstLegacyTree(strings, fsImpl);
      if (fromPlist) return { dir: fromPlist, via: 'launchd' };
      // ProgramArguments is often `node <repo>/memda/agent.js`: the directory prefix is the tree.
      for (const value of strings) {
        for (let dir = path.dirname(value); dir !== path.dirname(dir); dir = path.dirname(dir)) {
          if (isLegacyTree(dir, fsImpl)) return { dir, via: 'launchd' };
        }
      }
    }
  }
  return { dir: null, reason: null };
}

/**
 * Plan the pinned defaults for one run. Read-only: it reads the legacy env and (when it can) the
 * legacy tree, and returns what WOULD be written. `applyPinnedDefaults` does the write.
 *
 * @param {{ fromDataDir: string, toDataDir: string, sourceRoot: string, fromHome: string, maps: object, brand?: object, legacySource?: string, hostMaps?: Array<{from: string, to: string}|string>, fs?: object }} options
 * @returns {{ items: Array<{setting: string, value: string|null, source: string, wroteTo: string|null}>, writes: Array<{key: string, value: string}>, notes: string[], unresolved: Array<{setting: string, host: string|null, reason: string}>, telemetryOn: boolean, telemetryEndpoint: string|null, legacySource: {dir: string|null, via: string|null, reason: string|null} }}
 */
function planPinnedDefaults({ fromDataDir, toDataDir, sourceRoot, fromHome, maps, brand = { legacy: LEGACY, current: CURRENT }, legacySource, hostMaps, fs: fsImpl = fs }) {
  const env = readLegacyEnv({ fromDataDir, fromHome, brand, maps, fsImpl });
  // The per-item `source` names WHERE the value came from, so the summary line says it: the legacy
  // service definition (`explicit-unit`) or the legacy `.env` (`explicit`) -- the same split
  // readLegacyEnv resolved, never a second guess.
  const explicitSource = (entry) => (entry && entry.from === 'unit' ? 'explicit-unit' : 'explicit');
  const tree = discoverLegacySource({ legacySource, sourceRoot, fromHome, fromDataDir, brand, fsImpl });
  const parsedHostMaps = normalizeHostMaps(hostMaps);
  const pairs = parsedHostMaps.ok ? parsedHostMaps.hostMaps : [];
  const notes = [];
  const unresolved = [];
  if (tree.reason) notes.push(tree.reason);
  // The file the pins are written to: the TARGET's data dir `.env` (the legacy `.env` was transformed
  // into it by the file step), never the legacy one.
  const envFile = path.join(toDataDir, '.env');
  const items = [];
  const writes = [];
  const push = (setting, value, source) => {
    items.push({ setting, value: value === undefined || value === null || value === '' ? null : String(value), source, wroteTo: null });
  };

  // A source-(b) endpoint, resolved: `read` says the legacy tree declared one, `value` is what may be
  // written (null when nothing readable declared it, or when no --host-map pair names its host).
  const resolveTreeUrl = (raw, setting) => {
    const pinned = pinTreeUrl(raw, pairs, maps);
    if (!pinned.read) {
      notes.push(`the legacy install's own ${setting} default was not readable (no --legacy-source and no checkout recorded): nothing is pinned for it -- pass --legacy-source <legacy checkout>`);
      unresolved.push({ setting, host: null, reason: 'assumed-default' });
      return pinned;
    }
    if (pinned.value === null) {
      notes.push(`the legacy ${setting} default names the host ${pinned.host}, which no --host-map pair rewrites: the URL is not written -- pass --host-map ${pinned.host}=<new host>`);
      unresolved.push({ setting, host: pinned.host, reason: 'unmapped-host' });
    }
    return pinned;
  };

  // ---- a. usage telemetry ----------------------------------------------------------------------
  const ctmTelemetry = env.find(ENV.ctmTelemetry);
  const flag = env.find(ENV.telemetryFlag);
  const flagValue = flag ? boolValue(flag.value) : null;
  let telemetryOn = null;
  let telemetrySource = null;
  let telemetryEndpoint = null;
  if (ctmTelemetry && boolValue(ctmTelemetry.value) === false) {
    // CTM_TELEMETRY=0 always wins; the line itself is copied by the dotenv step, verbatim.
    telemetryOn = false;
    telemetrySource = explicitSource(ctmTelemetry);
  } else if (flagValue !== null) {
    telemetryOn = flagValue;
    telemetrySource = explicitSource(flag);
  } else if (tree.dir) {
    const fromTree = readLegacyTreeTelemetry(tree.dir, fsImpl);
    if (fromTree) {
      telemetryOn = fromTree.on;
      telemetrySource = fromTree.source;
    }
  }
  if (telemetryOn === null) {
    telemetryOn = ASSUMED_TELEMETRY_DEFAULT_ON;
    telemetrySource = 'assumed-default';
    notes.push(`the legacy install's own default for ${ENV.telemetryFlag} was not readable (no --legacy-source and no checkout recorded): assuming the manifest default (${telemetryOn ? 'on' : 'off'})`);
  }
  if (telemetryOn) {
    const url = env.find(ENV.telemetryUrl);
    // An explicit legacy value is the operator's own choice and is copied verbatim; the built-in one
    // comes out of the legacy tree and goes through the run's host map.
    const endpoint = url ? url.value : resolveTreeUrl(tree.dir ? readLegacyTreeTelemetryUrl(tree.dir, fsImpl) : null, ENV.telemetryUrl).value;
    writes.push({ key: maps.mapName(ENV.telemetryFlag), value: '1' });
    push(ENV.telemetryFlag, '1', telemetrySource);
    // The endpoint this build has no built-in default for. A run that could not confirm one writes the
    // flag alone (this build sends only with both), and index.js refuses a real `--apply` for it.
    if (endpoint !== null) {
      writes.push({ key: maps.mapName(ENV.telemetryUrl), value: endpoint });
      telemetryEndpoint = endpoint;
    }
  } else {
    push(ENV.telemetryFlag, null, telemetrySource);
  }

  // ---- b. remote feedback ----------------------------------------------------------------------
  const ctmFeedback = env.find(ENV.ctmFeedbackUrl);
  const memdaFeedback = env.find(ENV.feedbackUrl);
  // The legacy build always has remote feedback on, so an endpoint is always pinned: an explicit
  // legacy value (verbatim, under the name the new build reads for it), else the legacy built-in.
  const feedbackName = ctmFeedback ? ENV.ctmFeedbackUrl : ENV.feedbackUrl;
  let feedbackValue = null;
  let feedbackSource = null;
  if (ctmFeedback || memdaFeedback) {
    feedbackValue = ctmFeedback ? ctmFeedback.value : memdaFeedback.value;
    feedbackSource = explicitSource(ctmFeedback || memdaFeedback);
  } else {
    const pinned = resolveTreeUrl(tree.dir ? readLegacyTreeFeedbackUrl(tree.dir, fsImpl) : null, feedbackName);
    feedbackValue = pinned.value;
    // `legacy-default` with `value: null` is a default the legacy tree declared and this run may not
    // write (no --host-map pair names its host); `assumed-default` is a default nothing readable
    // declared. Both are refused on a real `--apply`; index.js tells them apart by `unresolved`.
    feedbackSource = pinned.read ? 'legacy-default' : 'assumed-default';
  }
  if (feedbackValue !== null) writes.push({ key: maps.mapName(feedbackName), value: feedbackValue });
  push(feedbackName, feedbackValue, feedbackSource);

  const wroteTo = writes.length ? envFile : null;
  const withTarget = items.map((item) => ({ ...item, wroteTo: item.value === null ? null : wroteTo }));
  return {
    items: withTarget,
    writes,
    notes,
    unresolved,
    telemetryOn,
    telemetryEndpoint,
    legacySource: { dir: tree.dir, via: tree.via || null, reason: tree.reason || null },
  };
}

// The one line a `.env` entry is written as. The pinned entries are never secrets.
function entryLine(key, value) {
  return `${key}=${value}`;
}

/**
 * The PURE `.env` merge every writer of the target `data/.env` shares (the pinned defaults here, and
 * the adopted legacy env in env-adoption.js): an entry whose key already appears in `text`
 * keeps its position and takes the new value; a new key is appended. Nothing else moves — comments,
 * blank lines, `export ` prefixes and every other entry stay, and each line keeps its own EOL. A
 * trailing newline the source had is preserved.
 *
 * It is pure on purpose: `(text, entries) -> { text, written }`, with no file access, no clock and no
 * ambient state, so a caller (the files manifest's verify step) can re-derive a transformed `.env`
 * from the source bytes and the run's maps and get the byte-identical answer.
 *
 * @param {string} text the `.env` text as it stands (an empty string when the file does not exist)
 * @param {Array<{key: string, value: string}>} entries the entries to merge in, in append order
 * @returns {{ text: string, written: Array<{key: string, action: string}> }}
 */
function mergeDotenvEntries(text, entries) {
  const pending = new Map((entries || []).map((entry) => [entry.key, entry.value]));
  const written = [];
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const endsWithNewline = text === '' || /(?:\r\n|\n|\r)$/.test(text);
  const lines = text === '' ? [] : text.split(/\r\n|\n|\r/);
  // A trailing newline makes split() produce a last empty element: keep it out of the body so the
  // appended entries land before it and the file keeps its own shape.
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  for (let i = 0; i < lines.length; i += 1) {
    const m = DOTENV_ASSIGNMENT.exec(lines[i]);
    if (!m || !pending.has(m[3])) continue;
    const value = pending.get(m[3]);
    pending.delete(m[3]);
    lines[i] = `${m[1]}${m[2] || ''}${m[3]}${m[4]}${value}`;
    written.push({ key: m[3], action: 'replaced' });
  }
  for (const [key, value] of pending) {
    lines.push(entryLine(key, value));
    written.push({ key, action: 'appended' });
  }
  const body = lines.join(eol);
  const appended = written.some((entry) => entry.action === 'appended');
  return { text: body === '' ? text : `${body}${endsWithNewline || appended ? eol : ''}`, written };
}

/**
 * Write a plan's entries into the target `<dataDir>/.env` (creating the file when the legacy install
 * had none), through {@link mergeDotenvEntries}. The pinned entries are never secrets; the file is
 * left mode 0600.
 *
 * @param {{ writes: Array<{key: string, value: string}> }} plan
 * @param {{ targetDataDir: string, fs?: object }} options
 * @returns {{ file: string, written: Array<{key: string, action: string}> }}
 */
function applyPinnedDefaults(plan, { targetDataDir, fs: fsImpl = fs }) {
  const writes = (plan && plan.writes) || [];
  if (!writes.length) return { file: null, written: [] };
  const file = path.join(targetDataDir, '.env');
  let text = null;
  try {
    text = fsImpl.readFileSync(file, 'utf8');
  } catch (error) {
    // expected: a legacy install with no `.env` has none to transform, so the pin creates it
    if (error && error.code === 'ENOENT') text = '';
    else throw error; // RETHROW
  }
  const merged = mergeDotenvEntries(text, writes);
  if (merged.text !== text) fsImpl.writeFileSync(file, merged.text, { mode: 0o600 });
  return { file, written: merged.written };
}

module.exports = {
  ENV,
  LEGACY_ENV,
  ASSUMED_TELEMETRY_DEFAULT_ON,
  boolValue,
  readDotenv,
  readLegacyEnv,
  manifestTelemetryDefault,
  readLegacyTreeTelemetry,
  defaultUrlFromSource,
  readLegacyTreeTelemetryUrl,
  readLegacyTreeFeedbackUrl,
  findFileByName,
  parseHostMap,
  normalizeHostMaps,
  splitUrl,
  urlHost,
  pinTreeUrl,
  discoverLegacySource,
  planPinnedDefaults,
  applyPinnedDefaults,
  mergeDotenvEntries,
};
