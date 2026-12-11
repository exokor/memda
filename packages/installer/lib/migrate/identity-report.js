'use strict';

// "identity outside the home
// is planned, not discovered". Every path that names the legacy install from OUTSIDE the home it is
// being copied from -- the client configs, the systemd user units, the launchd plists -- is reported
// with its PLANNED action, and anything the run has no plan for is listed as `unadopted`, which makes
// a real `--apply` refuse while any such entry exists (index.js).
//
//   result.identity = { planned: [...], unadopted: [...] }   each `{ item, path, action }`
//
//   planned    every integration binding the run plans (MCP entries, hooks, codex notify, shims, the
//              instruction / routing block, the plugin marketplaces), action `planned`; the
//              `leftInPlace` directories, action `left_in_place`; and every systemd user unit /
//              LaunchAgent plist whose text names the legacy home, action `planned: cut-over service
//              step` (the migrator never writes a unit: the cut-over lane owns the service files).
//   unadopted  anything else the scan finds naming the legacy home: a client-config key the migrator
//              does not know, or a unit/plist that cannot be read. Each one is a refusal under
//              `--apply` (not `--dry-run`, not `--rehearse`/`--sandbox`).
//
// With `leaveUnadoptedIdentity` (the caller's `--leave-unadopted-identity`, plan-stage.js), the same
// entries are reported under `leftInPlaceByFlag` instead, action `left_in_place_by_flag`: the run has
// SEEN them and left each exactly where it is, so `unadopted` is empty and nothing refuses. `planned`
// is unchanged either way, and every entry keeps its `item` and `path` -- the flag never hides one.
//
// READ-ONLY BY CONSTRUCTION: this module stats, lists and reads; it writes nothing. It resolves no home
// of its own either -- `home` is the run's `--home`, and the unit/plist scan runs only when `--from`
// is inside the run's `homedir` (exactly the rule layout-source.js `defaultServiceEnvPaths` uses), so a
// fixture run, a rehearsal on a copy and a run against somebody else's home never read this machine's
// own units. Names and paths only: never a file's content.

const fs = require('node:fs');
const path = require('node:path');

const { LEGACY } = require('../brand');

// The marketplace name the three client configs register. Brand-neutral (see integrations.js).
const MARKETPLACE_NAME = 'ctm-local';
const PLANNED_ACTION = 'planned';
const LEFT_IN_PLACE_ACTION = 'left_in_place';
// The action an `unadopted` entry carries when the operator passed `--leave-unadopted-identity`: the run
// has seen it and left it where it is (the migrator never edits it), so it is not a refusal.
const LEFT_IN_PLACE_BY_FLAG_ACTION = 'left_in_place_by_flag';
const CUT_OVER_ACTION = 'planned: cut-over service step';
const UNADOPTED_ACTION = 'unadopted';

// The client configs this report scans for a legacy-home reference the plan does not adopt: the three
// files integrations.js writes the `marketplace` bindings for. They also carry OTHER bindings the
// migrator owns (the Claude hooks, the Codex MCP table and notify key), so each file lists the JSON
// pointers / TOML tables the plan covers; a reference anywhere else is `unadopted`.
const CLAUDE_SETTINGS = '.claude/settings.json';
const CLAUDE_KNOWN_MARKETPLACES = path.join('.claude', 'plugins', 'known_marketplaces.json');
const CODEX_CONFIG = path.join('.codex', 'config.toml');
const SCANNED_CONFIGS = Object.freeze([CLAUDE_SETTINGS, CLAUDE_KNOWN_MARKETPLACES, CODEX_CONFIG]);

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** The spellings of the legacy home root: the run's `--from`, `<home>/<legacy name>` and the `~` form. */
function legacyMarkers(legacy, home, sourceRoot) {
  const out = [];
  if (sourceRoot) out.push(path.resolve(String(sourceRoot)));
  if (home) out.push(path.join(String(home), legacy.homeDirName));
  out.push(`~/${legacy.homeDirName}`);
  return [...new Set(out)];
}

/** Does `text` name the legacy home at a PATH boundary? (`~/.memda` matches `~/.memda/x`, never a
 *  longer name that merely starts with it -- the same boundary rule maps.js's `pathRe` uses.) */
function referencesLegacy(text, markers) {
  if (typeof text !== 'string') return false;
  return markers.some((marker) => new RegExp(`${escapeRegExp(marker)}(?=/|$|[^A-Za-z0-9._-])`).test(text));
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Every string leaf of a parsed JSON value, as `{ pointer, value }` (keys, never a value, in `pointer`). */
function jsonLeaves(value, pointer = [], out = []) {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) jsonLeaves(value[key], [...pointer, key], out);
  } else if (typeof value === 'string') out.push({ pointer, value });
  return out;
}

const pointerOf = (keys) => `/${keys.map((key) => String(key).replace(/~/g, '~0').replace(/\//g, '~1')).join('/')}`;
const isUnder = (pointer, prefix) => prefix.length <= pointer.length && prefix.every((key, index) => pointer[index] === key);

/** The JSON pointers the plan covers in one scanned config (derived from brand.js + the constants). */
function knownJsonPointers(file, legacy) {
  if (file === CLAUDE_SETTINGS) {
    return [['hooks'], ['extraKnownMarketplaces', MARKETPLACE_NAME], ['mcpServers', legacy.mcpServerName]];
  }
  if (file === CLAUDE_KNOWN_MARKETPLACES) return [[MARKETPLACE_NAME]];
  return [];
}

/**
 * Every legacy-home reference in one JSON client config that no planned binding covers. Keys only
 * (the JSON pointer), never a value -- and an unparseable config is left to the binding's own NAMED
 * refusal rather than reported here twice.
 */
function scanJsonConfig(file, abs, text, markers, legacy, out) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return; // HANDLE: the marketplace binding refuses an unparseable config by name; this scan is not a second voice
  }
  const known = knownJsonPointers(file, legacy);
  for (const leaf of jsonLeaves(doc)) {
    if (!referencesLegacy(leaf.value, markers)) continue;
    if (known.some((prefix) => isUnder(leaf.pointer, prefix))) continue;
    out.push({ item: pointerOf(leaf.pointer), path: abs, action: UNADOPTED_ACTION });
  }
}

/**
 * Every legacy-home reference in the Codex TOML that no planned binding covers: `[mcp_servers."<legacy
 * name>"]` and its subtables, the top-level single-slot `notify`, and `[marketplaces.ctm-local]` are
 * the migrator's own; a reference in any other table (or in a top-level key) is `unadopted`. Names the
 * TABLE, never the line.
 */
function scanTomlConfig(abs, text, markers, legacy, out) {
  const known = [`mcp_servers.${legacy.mcpServerName}`, `marketplaces.${MARKETPLACE_NAME}`];
  let table = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      table = header[1].replace(/["']/g, '');
      continue;
    }
    if (!referencesLegacy(raw, markers)) continue;
    if (table === null) {
      if (/^notify\s*=/.test(line)) continue; // the migrator's own single-slot key
      out.push({ item: `${path.basename(abs)} (top level)`, path: abs, action: UNADOPTED_ACTION });
      continue;
    }
    if (known.some((name) => table === name || table.startsWith(`${name}.`))) continue;
    out.push({ item: `[${table}]`, path: abs, action: UNADOPTED_ACTION });
  }
}

/** The unit/plist directories, under the machine HOME the run was given (never `os.homedir()` here). */
function unitDirs(homedir) {
  return [
    { dir: path.join(homedir, '.config', 'systemd', 'user'), pattern: /\.(?:service|timer)$/ },
    { dir: path.join(homedir, 'Library', 'LaunchAgents'), pattern: /\.plist$/ },
  ];
}

/**
 * The systemd user units and launchd plists under `homedir` whose text names the legacy home: each one
 * is `planned: cut-over service step` (the migrator does not write it), and one it cannot read is
 * `unadopted`. A directory that is not there contributes nothing.
 */
function scanServiceFiles(homedir, markers, fsImpl, out) {
  for (const { dir, pattern } of unitDirs(homedir)) {
    let names;
    try {
      names = fsImpl.readdirSync(dir).sort();
    } catch {
      continue; // expected: a machine need not run a user service manager at all
    }
    for (const name of names) {
      if (!pattern.test(name)) continue;
      const abs = path.join(dir, name);
      let text;
      try {
        text = fsImpl.readFileSync(abs, 'utf8');
      } catch {
        // REPORT: a unit the run may not read is exactly what `unadopted` is for -- it cannot be shown
        // to be adopted, and the summary names it so the operator can look.
        out.unadopted.push({ item: name, path: abs, action: UNADOPTED_ACTION });
        continue;
      }
      if (referencesLegacy(text, markers)) out.planned.push({ item: name, path: abs, action: CUT_OVER_ACTION });
    }
  }
}

// The report's buckets, shaped once so the two returns below cannot drift. With
// `leaveUnadoptedIdentity` every `unadopted` entry is re-labelled `left_in_place_by_flag` under
// `leftInPlaceByFlag` and `unadopted` is left empty (nothing then refuses, plan-stage.js); each entry
// keeps its `item` and `path`, and `planned` is the same array either way.
function identityBuckets(planned, unadopted, leaveUnadoptedIdentity) {
  if (!leaveUnadoptedIdentity) return { planned, unadopted };
  return {
    planned,
    unadopted: [],
    leftInPlaceByFlag: unadopted.map((entry) => ({ ...entry, action: LEFT_IN_PLACE_BY_FLAG_ACTION })),
  };
}

/**
 * The run's identity report. READ-ONLY.
 *
 * @param {{ home?: string, legacy?: object, fsImpl?: object, plan?: {items?: Array<object>},
 *          leftInPlace?: Array<object>, homedir?: string|null, sourceRoot?: string|null,
 *          leaveUnadoptedIdentity?: boolean }} [o]
 *   `home` is the run's `--home` (the client configs' root), `sourceRoot` its `--from` (the legacy
 *   install home) and `homedir` the machine HOME the unit/plist scan runs under -- only when
 *   `sourceRoot` is inside it. `leaveUnadoptedIdentity` is the caller's `--leave-unadopted-identity`.
 * @returns {{ planned: Array<{item: string, path: string, action: string}>, unadopted: Array<{item: string, path: string, action: string}>, leftInPlaceByFlag?: Array<{item: string, path: string, action: string}> }}
 */
function planIdentity({ home = null, legacy = LEGACY, fsImpl = fs, plan = null, leftInPlace = [], homedir = null, sourceRoot = null, leaveUnadoptedIdentity = false } = {}) {
  const planned = [];
  const unadopted = [];
  if (!home) return identityBuckets(planned, unadopted, leaveUnadoptedIdentity);
  const markers = legacyMarkers(legacy, String(home), sourceRoot);

  // 1. Every binding the run plans. The service rows are the cut-over lane's step, not a client
  //    binding: their unit/plist is reported by the scan below, by the file that actually names the
  //    legacy home.
  for (const entry of (plan && plan.items) || []) {
    if (entry.kind === 'service' || entry.state !== 'present') continue;
    planned.push({ item: entry.id, path: entry.file, action: PLANNED_ACTION });
  }

  // 2. The directories: reported, never carried, never `unadopted`.
  for (const dir of leftInPlace || []) {
    if (dir && dir.path) planned.push({ item: dir.path, path: dir.path, action: LEFT_IN_PLACE_ACTION });
  }

  // 3. The units and plists that name the legacy home -- only when `--from` is a home on this machine,
  //    the same gate `defaultServiceEnvPaths` is read under.
  const scanUnits = Boolean(homedir && sourceRoot && isInside(homedir, sourceRoot));
  if (scanUnits) scanServiceFiles(String(homedir), markers, fsImpl, { planned, unadopted });

  // 4. Anything else in the three client configs that names the legacy home.
  for (const file of SCANNED_CONFIGS) {
    const abs = path.join(String(home), file);
    let text;
    try {
      text = fsImpl.readFileSync(abs, 'utf8');
    } catch {
      continue; // expected: a client that is not installed has no config, and nothing to report
    }
    if (file === CODEX_CONFIG) scanTomlConfig(abs, text, markers, legacy, unadopted);
    else scanJsonConfig(file, abs, text, markers, legacy, unadopted);
  }

  return identityBuckets(planned, unadopted, leaveUnadoptedIdentity);
}

/** The human-summary lines (`--json` readers get `result.identity` instead): counts, then one line per
 *  unadopted item and per item the flag left in place. Names and paths only. */
function formatIdentity(result) {
  const identity = result && result.identity;
  if (!identity) return [];
  const planned = (identity.planned || []).length;
  const unadopted = identity.unadopted || [];
  const leftByFlag = identity.leftInPlaceByFlag || [];
  const lines = [`  identity: ${planned} planned, ${unadopted.length} unadopted`];
  if (leftByFlag.length) lines.push(`  identity: ${leftByFlag.length} left in place by --leave-unadopted-identity`);
  for (const item of unadopted) lines.push(`  ! unadopted: ${item.item} (${item.path}) names the legacy home and has no planned action`);
  for (const item of leftByFlag) lines.push(`  ! left in place by flag: ${item.item} (${item.path}) names the legacy home`);
  return lines;
}

module.exports = {
  planIdentity,
  formatIdentity,
  CUT_OVER_ACTION,
  LEFT_IN_PLACE_ACTION,
  LEFT_IN_PLACE_BY_FLAG_ACTION,
  PLANNED_ACTION,
  UNADOPTED_ACTION,
  MARKETPLACE_NAME,
  SCANNED_CONFIGS,
};
