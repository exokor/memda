'use strict';

// env-adoption.js — carry the LEGACY SERVICE's effective env into the target
// `data/.env`.
//
// Why: today only `<source data>/.env` reaches the target (files.js's dotenv entry). On the real
// installs the owner's SETTINGS live in the repo `.env` (e.g. `~/src/memda/.env`), which the
// systemd unit loads with `EnvironmentFile=%h/src/memda/.env`, or in the launchd plist's
// `EnvironmentVariables` — so provider, model, auth method, owner name and storage policy would
// silently revert to defaults after cut-over.
//
// The effective env is read ONCE, by layout-source.js's `readEffectiveEnv` (the same reader that
// resolves the data/brain dirs, so the two cannot disagree): the service definition's env first, then
// the repo `.env`, then `<source data>/.env`, first hit per key wins. This module only decides, per
// key, whether it is Adopted, Skipped, or neither:
//
//   * ADOPTED — every other key. Its name is renamed with the run's dotenv rules (a retired spelling
//     reaches its canonical name through the brand's own `retiredEnvNames`, then `maps.mapName`
//     brand-maps it), and its VALUE is copied verbatim except for `maps.mapPath`, exactly as files.js's
//     `mapDotenvValue` maps a `.env` value today: a secret never passes `mapValue`, is never parsed
//     and is never logged. A key already present in the transformed `<data>/.env` takes this
//     effective value, so the target runs with what the legacy server ran with.
//   * SKIPPED — the data-dir keys (`MEMDA_DATA_DIR`, `CTM_DATA_DIR` and their retired spellings,
//     layout-source.js's DATA_DIR_ENV_KEYS): the target layout is always this build's default.
//     And the process-environment names that are not settings (PATH, HOME, ...): they belong
//     to the launching process, and a migration must not pin them into the new install's config.
//     Every skipped key is reported BY NAME with its reason — never a value.
//
//   * The SAME class, in the OTHER carried env file: files.js's `dotenv` transformer (which runs over
//     `<source data>/.env`, the file the switch's env step reads last) drops exactly the process-owned
//     keys -- the data-dir overrides and the process-owned values, the union of the two sets below --
//     in both brands' spellings and every retired spelling, before or after its brand rename. A
//     process-owned name is by definition one the new install sets for itself, so it must not arrive
//     from a carried file under any name, and having the adoption step drop the name while the
//     data-folder `.env` renames and keeps it would be two rules for one class.
//
// The merge itself is PURE (`mergeDotenvEntries`, pinned-defaults.js): `(text, entries) -> { text }`
// with no file access and no ambient state, so the files manifest's verify step can re-derive the
// target `.env` from the source bytes and the run's maps. A re-derivation calls
//
//   mergeDotenvEntries(runTransformer('dotenv', <source data/.env bytes>, maps).text,
//                      planEnvAdoption({ layout, maps }).writes)
//
// — the same two functions this module's own write path uses, in the same order.
//
// Hard rules this module obeys: only node: builtins, ../brand.js and siblings; it reads PATHS it is
// given (the layout's already-read env), never the machine's own home or service definition; it never
// writes under the legacy root, and the target `.env` is the only file it writes.

const fs = require('node:fs');
const path = require('node:path');

const { CURRENT, LEGACY } = require('../brand');
const { DATA_DIR_ENV_KEYS } = require('./layout-source');
const { mergeDotenvEntries } = require('./pinned-defaults');

// The process-environment names that are NOT settings: they describe the process the legacy service
// ran in (where its binaries are, who started it, what terminal and locale it had), and the new
// install's supervisor supplies its own. Pinning the legacy values would break the target rather than
// preserve it. `LC_*` is matched by prefix below.
const PROCESS_ENV_KEYS = Object.freeze([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PWD',
  'TERM',
  'LANG',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
]);

const LC_PREFIX = 'LC_';

const DATA_DIR_REASON = 'data-dir override: the target layout is always the default';
const PROCESS_ENV_REASON = 'process environment, not a setting: the target install supplies its own';
const OWNED_PROCESS_REASON = 'process-owned value (port, sessions dir, gateway token file, instance id): the target install supplies its own';
const FRESH_INSTALL_REASON = 'fresh-install marker, not a setting: a migrated home is an upgrade, never a fresh install';

// Keys that only a FRESH install may carry. CTM_REPO_TRUST_FIRST_RUN is written by the first-.env
// writers (tools/setup.js runIfNeeded, the installer's writeFreshSharedConfig) and turns repo trust on at
// a never-booted home's first boot; a migrated home is an upgrade (EM rule), so the key is never
// carried and never added. The switch drops it too (cutover/switch.js FRESH_INSTALL_ONLY_KEYS).
const FRESH_INSTALL_ONLY_KEYS = Object.freeze(['CTM_REPO_TRUST_FIRST_RUN']);

// The names whose value is a directory, resolved the same way the layout resolution resolves them: the
// canonical names from layout-source.js plus every retired spelling brand.js maps onto one. In tools
// the map is the identity and this is just the canonical pair; in the export the retired spellings
// still resolve, because they are read out of the LEGACY `retiredEnvNames` table.
//
// This set and `ownsProcessKeySet` below are the two halves of the PROCESS-OWNED CLASS:
// the names a carried env file must never hand to the new install, because the new install supplies
// them itself. One class, one rule — files.js's `dotenvProcessOwnedClass` reads these two
// sets (and the two reason texts) and widens them with the run's own spelling of each name, so the
// dotenv transformer drops exactly what this module's adoption step skips, and neither layer can
// drift from the other. Both derive from brand.js: never a literal list at a second site.
function dataDirKeySet(brand) {
  const retired = (brand && brand.legacy && brand.legacy.retiredEnvNames) || {};
  const names = new Set([
    ...DATA_DIR_ENV_KEYS,
    ...((brand && brand.current && brand.current.dataDirEnvKeys) || []),
  ]);
  for (const [from, to] of Object.entries(retired)) {
    if (names.has(to)) names.add(from);
    // The current-brand twin of a name already in the set is the same override under the brand the
    // run's own build spells (`MEMDA_DATA_DIR` -> `MEMDA_DATA_DIR`), so a home written by THIS brand
    // is dropped by the same rule as one written by the legacy brand.
    if (names.has(from)) names.add(to);
  }
  return names;
}

function isProcessEnvKey(name) {
  return PROCESS_ENV_KEYS.includes(name) || name.startsWith(LC_PREFIX);
}

// The names whose value belongs to the OLD install's own PROCESS rather than to its data: the port a
// service pinned, the sessions directory, the gateway admin token file (whose NAME embeds the port),
// and the instance identity. brand.js's `ownsProcessEnvKeys` lists them in the LEGACY spelling and the
// export renames its `CURRENT` twin; the effective env is canonicalized through the retired table, so
// the set is the canonical names of BOTH sides plus every retired spelling that reaches one.
//
// Why they are dropped rather than carried: a pinned port, session dir or token-file name
// makes the new install collide with -- or impersonate -- the still-running legacy one during the
// 14-day overlap, and a pinned instance id makes it claim the old identity to its peers. The installer
// supplies all four of its own (packages/installer/lib/service.js:26-40).
function ownsProcessKeySet(brand) {
  const retired = (brand && brand.legacy && brand.legacy.retiredEnvNames) || {};
  const names = new Set([
    ...((brand && brand.legacy && brand.legacy.ownsProcessEnvKeys) || []),
    ...((brand && brand.current && brand.current.ownsProcessEnvKeys) || []),
  ]);
  for (const [from, to] of Object.entries(retired)) if (names.has(to)) names.add(from);
  // A retired spelling that reaches a current-brand twin (`MEMDA_PORT` -> `MEMDA_PORT` in tools,
  // `MEMDA_PORT` in the export) is covered by the same walk over both tables.
  for (const [from, to] of Object.entries(retired)) if (names.has(from)) names.add(to);
  return names;
}

// The PROCESS-OWNED CLASS for a carried `.env` FILE is the union of the two sets above (see the note
// on `dataDirKeySet`): the transformer in files.js reads them, the adoption step below reads them, and
// both decide the same thing about the same name.

/**
 * Plan the target `.env` adoption for one run. Read-only: it looks at the layout's already-read
 * effective env and returns what WOULD be written and what is deliberately left out.
 *
 * @param {{ layout: object, maps: object, brand?: object }} options
 *   `layout` is what layout-source.js returned (its `env` is the effective env, in precedence order).
 * @returns {{ adopted: Array<{key: string, from: string, renamedFrom?: string}>,
 *   skipped: Array<{key: string, reason: string}>,
 *   writes: Array<{key: string, value: string}> }}
 */
function planEnvAdoption({ layout, maps, brand = { legacy: LEGACY, current: CURRENT } }) {
  if (!maps || typeof maps.mapName !== 'function') throw new Error('planEnvAdoption: maps.mapName is required');
  const dataDirKeys = dataDirKeySet(brand);
  const ownedProcessKeys = ownsProcessKeySet(brand);
  const adopted = [];
  const skipped = [];
  const writes = [];
  for (const entry of (layout && layout.env) || []) {
    if (dataDirKeys.has(entry.canonical)) {
      skipped.push({ key: entry.key, reason: DATA_DIR_REASON });
      continue;
    }
    if (ownedProcessKeys.has(entry.canonical) || ownedProcessKeys.has(entry.key)) {
      skipped.push({ key: entry.key, reason: OWNED_PROCESS_REASON });
      continue;
    }
    if (isProcessEnvKey(entry.canonical)) {
      skipped.push({ key: entry.canonical, reason: PROCESS_ENV_REASON });
      continue;
    }
    if (FRESH_INSTALL_ONLY_KEYS.includes(entry.canonical)) {
      skipped.push({ key: entry.canonical, reason: FRESH_INSTALL_REASON });
      continue;
    }
    const key = maps.mapName(entry.canonical);
    // The value rides as bytes: a path goes through mapPath exactly as files.js's dotenv transformer
    // maps one, and NOTHING here ever calls mapValue (a value may be a secret).
    const value = typeof maps.mapPath === 'function' ? maps.mapPath(entry.value) : entry.value;
    writes.push({ key, value });
    adopted.push({ key, from: entry.kind, ...(entry.key === key ? {} : { renamedFrom: entry.key }) });
  }
  return { adopted, skipped, writes };
}

/**
 * Write the plan's entries into the target `<dataDir>/.env` through the shared pure merge
 * (pinned-defaults.js `mergeDotenvEntries`): an entry whose key is already there keeps its position
 * and takes the effective value, a new key is appended. The file is created when the legacy install
 * had no `<data>/.env` at all (the real installs' shape), and is left mode 0600 either way.
 *
 * @param {{ writes: Array<{key: string, value: string}> }} plan
 * @param {{ targetDataDir: string, fs?: object }} options
 * @returns {{ file: string|null, written: Array<{key: string, action: string}> }}
 */
function applyEnvAdoption(plan, { targetDataDir, fs: fsImpl = fs }) {
  const writes = (plan && plan.writes) || [];
  if (!writes.length) return { file: null, written: [] };
  const file = path.join(targetDataDir, '.env');
  let text = null;
  try {
    text = fsImpl.readFileSync(file, 'utf8');
  } catch (error) {
    // expected: the legacy install need not have a `<data>/.env` at all (the real installs do not)
    if (error && error.code === 'ENOENT') text = '';
    else throw error; // RETHROW: any other read failure is a real problem
  }
  const merged = mergeDotenvEntries(text, writes);
  if (merged.text !== text) fsImpl.writeFileSync(file, merged.text, { mode: 0o600 });
  fsImpl.chmodSync(file, 0o600); // the adopted env is owner-only, whether or not the bytes changed
  return { file, written: merged.written };
}

// The human-summary lines for one result (index.js prints them unless `--json` was asked for): which
// legacy settings were carried into the target `.env`, and which were deliberately left out. Names
// and reasons only — never a value. Lives here so index.js stays wiring.
function formatEnvAdoption(result) {
  const adopted = (result && result.envAdopted) || [];
  const lines = [];
  if (adopted.length) {
    const shown = adopted.map((item) => (item.renamedFrom ? `${item.renamedFrom} -> ${item.key}` : item.key));
    lines.push(`  env adopted: ${adopted.length} key(s) into the target .env: ${shown.join(', ')}`);
  }
  for (const item of (result && result.envSkipped) || []) lines.push(`  ! env skipped: ${item.key} (${item.reason})`);
  return lines;
}

module.exports = {
  PROCESS_ENV_KEYS,
  LC_PREFIX,
  DATA_DIR_REASON,
  PROCESS_ENV_REASON,
  OWNED_PROCESS_REASON,
  FRESH_INSTALL_REASON,
  FRESH_INSTALL_ONLY_KEYS,
  dataDirKeySet,
  ownsProcessKeySet,
  isProcessEnvKey,
  planEnvAdoption,
  applyEnvAdoption,
  formatEnvAdoption,
};
