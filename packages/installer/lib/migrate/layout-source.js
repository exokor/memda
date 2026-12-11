'use strict';

// layout-source.js — resolve the legacy install's REAL source layout: the data
// dir the legacy CTM/Memda service actually reads, and the dir the brain DB actually lives in.
//
// Why: the migrator used to assume `<home>/data` (index.js `fromDataDir`). On an install whose service
// env sets `MEMDA_DATA_DIR=<home>/live-data` the real brain lives in `live-data/`, and `<home>/data/
// memda-brain.db` is a 0-byte leftover: the run migrated the leftover and byte-copied the real brain
// unconverted. The resolution order below mirrors the legacy code's own
// (packages/agent/lib/live-data-role-guard.js:125-139 brain.js DATA_DIR): an explicit choice, then
// `MEMDA_DATA_DIR`, then the default `<home>/data` — never a new rule.
//
// Inputs are PATHS (the unit file, the plist, the env files the service loads), so a test feeds
// fixtures; production discovery of those paths is a thin caller (defaultServiceEnvPaths below).
//
// This module requires only node: builtins, ../brand.js and siblings. It is READ-ONLY: it stats and
// reads the paths it is given and writes nothing.
//
// More than one NON-EMPTY brain candidate refuses (exit 1) naming both paths, unless
// `--brain-source <path>` picks one (`choose` below). A 0-byte candidate is not a brain: it is never
// chosen while a non-empty one exists, and it is reported as carried, not migrated. When NOTHING is
// non-empty the run refuses too (a 0-byte file is not a brain either), and `<home>/live-data/<name>`
// is always a candidate — not only when a service env names it — because that is where the real brain
// sits on a home whose service env cannot be discovered (the second site).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { LEGACY, CURRENT } = require('../brand');
const { makeNameMap } = require('./census');

const DATA_DIR_NAME = 'data';
// The dir the legacy service reads its brain from when its own env names it (`MEMDA_DATA_DIR=
// <home>/live-data` on the real installs, the header comment's layout). It is a brain CANDIDATE of
// its own, next to the default data dir — always, with or without a discovered service env: on a home
// whose env cannot be discovered, `<home>/data/<brain>` is the 0-byte leftover and the real brain sits
// HERE, the shape that used to migrate the leftover and byte-copy the real brain unconverted (the
// second site).
const LIVE_DATA_DIR_NAME = 'live-data';
// The spawn-rule site: the two files that prove the legacy install kept its Memda data in
// `<home>/live-data` -- the directory CTM hands the daemon it spawns. Neither is a pin (no env names
// it); each is the evidence the running build itself acts on, so reading it is the running build's
// rule, never a new one:
//   * the SERVED marker, `<live-data>/instance-id.json`: packages/agent/lib/live-data-role-guard.js:125-139
//     (`resolveServedBrainDbPath`) opens `<live-data>/memda-brain.db` ONLY when this file is there --
//     "a daemon is really serving it";
//   * the LIVE-DATA PROTECTION marker, `<live-data>/<home dir name>-live-data`: written on boot by
//     packages/ctm/lib/live-data-boot.js (packages/shared/live-data-guard.js `LIVE_MARKER`) into the
//     dir the install's Memda data lives in, and read back by /api/services/status.
// Both spellings are the LEGACY install's own; the export renames the home-dir segment with the rest
// of the brand, and the served marker has no brand in it.
const SERVED_MARKER_NAME = 'instance-id.json';
// The live-data PROTECTION marker's name is `<the LEGACY brand's home dir name>-live-data`. It is
// computed from the INJECTED brand (default: brand.js LEGACY) rather than frozen at module load, so a
// non-identity pair -- the exported product's -- reads the marker the legacy install really wrote. The
// default keeps the identity pair (tools) byte-identical.
const liveMarkerName = (brand) => `${(brand && brand.legacy && brand.legacy.homeDirName) || LEGACY.homeDirName}-live-data`;
// The LEGACY install's own file and env names, read from brand.js's export-kept block: the export renames
// every brand spelling in this file, and a literal here would make the shipped migrator look for the NEW
// brand's names inside the OLD install, which the same rule covers in the product too.
const BRAIN_DB_NAME = LEGACY.brainDbFile;
const BRAIN_IDENTITY_NAME = LEGACY.brainIdentityFile;

// The env names whose value is a directory: the legacy CTM data dir, and the brain dir the legacy
// service pins (brain.js DATA_DIR honours MEMDA_DATA_DIR; MEMDA_DATA_DIR is its retired spelling).
const DATA_DIR_KEYS = ['CTM_DATA_DIR'];
const BRAIN_DIR_KEYS = [LEGACY.brainDataDirEnv];
// Both, as one list: the target layout is always the default, so neither the data dir nor the
// brain dir override is ever carried into the target `.env` (env-adoption.js skips these by name).
const DATA_DIR_ENV_KEYS = [...BRAIN_DIR_KEYS, ...DATA_DIR_KEYS];

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function unique(list) {
  return [...new Set(list)];
}

function readTextIfPresent(file, fsImpl) {
  try {
    return fsImpl.readFileSync(file, 'utf8');
  } catch (error) {
    // HANDLE: an install need not have this file at all; an unreadable one is reported by the
    // caller's envSources, never a crash (the run is about the data, not about this file).
    if (['ENOENT', 'EACCES', 'EISDIR', 'EPERM', 'ENOTDIR'].includes(error && error.code)) return null;
    throw error; // RETHROW: any other read failure is a real problem
  }
}

function statIfPresent(file, fsImpl) {
  try {
    const stat = fsImpl.statSync(file);
    return stat.isFile() ? stat : null;
  } catch (error) {
    if (['ENOENT', 'EACCES', 'ENOTDIR', 'ENAMETOOLONG'].includes(error && error.code)) return null;
    throw error;
  }
}

// `~/x` and systemd's `%h` both mean the service user's home.
function expandHome(value, home) {
  const text = String(value);
  if (text === '~') return home;
  if (text.startsWith('~/')) return path.join(home, text.slice(2));
  return text.replace(/%h/g, home).replace(/%%/g, '%');
}

function unquote(raw) {
  const text = String(raw).trim();
  if (text.length >= 2) {
    const first = text[0];
    if ((first === '"' || first === "'") && text[text.length - 1] === first) return text.slice(1, -1);
  }
  return text;
}

// One `.env` file: KEY=VALUE lines, `export ` prefix and quotes honoured, `#` starts a trailing
// comment on a bare value. Returns `[{ key, value }]` in file order.
function parseDotenv(text) {
  const out = [];
  for (const line of String(text).split(/\r\n|\n|\r/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*([\s\S]*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    const quote = value[0];
    if (value.length >= 2 && (quote === '"' || quote === "'") && value[value.length - 1] === quote) {
      value = value.slice(1, -1);
    } else {
      const hash = value.indexOf(' #');
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    out.push({ key: match[1], value });
  }
  return out;
}

// A systemd directive value is a whitespace-separated list of words, each optionally quoted.
function splitWords(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (i >= text.length) break;
    let token = '';
    let quote = null;
    while (i < text.length) {
      const ch = text[i];
      if (quote) {
        if (ch === quote) { quote = null; i += 1; continue; }
        if (ch === '\\' && quote === '"' && i + 1 < text.length) { token += text[i + 1]; i += 2; continue; }
        token += ch; i += 1; continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; i += 1; continue; }
      if (/\s/.test(ch)) break;
      if (ch === '\\' && i + 1 < text.length) { token += text[i + 1]; i += 2; continue; }
      token += ch; i += 1;
    }
    out.push(token);
  }
  return out;
}

// `Environment=` takes a whitespace-separated list of assignments, each optionally quoted.
function splitAssignments(text) {
  return splitWords(text)
    .map((token) => {
      const eq = token.indexOf('=');
      return eq > 0 ? { key: token.slice(0, eq), value: token.slice(eq + 1) } : null;
    })
    .filter(Boolean);
}

// A systemd user unit (the legacy service definition): `Environment=` assignments and
// `EnvironmentFile=` paths. `-` marks an optional file, `%h` is the user's home.
function parseUnit(text, home) {
  const assignments = [];
  const envFiles = [];
  for (const raw of String(text).split(/\r\n|\n|\r/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const env = /^Environment\s*=\s*([\s\S]*)$/.exec(line);
    if (env) { assignments.push(...splitAssignments(env[1])); continue; }
    const file = /^EnvironmentFile\s*=\s*([\s\S]*)$/.exec(line);
    if (!file) continue;
    const body = file[1].trim();
    const optional = body.startsWith('-');
    for (const word of splitWords(optional ? body.slice(1) : body)) {
      if (!word) continue;
      envFiles.push({ path: path.resolve(home, expandHome(unquote(word), home)), optional });
    }
  }
  return { assignments, envFiles };
}

function decodeXml(text) {
  return String(text)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

// A launchd plist's `EnvironmentVariables` dict, as `{ key: value }`. Only the pairs inside that dict
// are read — every other key of the plist is about launching, not about the data dir.
function parsePlist(text) {
  const out = [];
  const start = String(text).indexOf('<key>EnvironmentVariables</key>');
  if (start < 0) return out;
  const dictStart = String(text).indexOf('<dict>', start);
  const dictEnd = dictStart < 0 ? -1 : String(text).indexOf('</dict>', dictStart);
  if (dictStart < 0 || dictEnd < 0) return out;
  const block = String(text).slice(dictStart, dictEnd);
  const re = /<key>([\s\S]*?)<\/key>\s*<(string|integer|real)>([\s\S]*?)<\/\2>/g;
  let match;
  while ((match = re.exec(block))) out.push({ key: decodeXml(match[1]), value: decodeXml(match[3]) });
  return out;
}

// ---- the legacy SERVICE DEFINITION's own env -----------------------------------------------------
//
// The assignments the service definition itself carries -- the launchd plist's `EnvironmentVariables`,
// the systemd unit's `Environment=` and each `EnvironmentFile=` -- in the order the service applies
// them, highest precedence first. Factored out of {@link readEffectiveEnv} below so a SECOND reader
// (lib/migrate/pinned-defaults.js, whose probe must see the same service env the running process did)
// asks the question through the same parsers and the same order instead of carrying its own copy of
// the rule.
//
// systemd applies `Environment=` first and every `EnvironmentFile=` after it, the LAST file winning
// (systemd.exec(5) EnvironmentFile=); launchd's `EnvironmentVariables` is one dict. So, highest first:
// the unit's `EnvironmentFile=` files (last first), the plist's `EnvironmentVariables`, the unit's
// `Environment=`. `envSources` reports the files read, in the order the service opened them.
function readServiceUnitEnv({ home = os.homedir(), unitPath = null, plistPath = null, fsImpl = fs } = {}) {
  const envSources = [];
  const unitAssignments = [];
  const plistAssignments = [];
  const serviceFilePaths = [];

  if (unitPath) {
    const text = readTextIfPresent(unitPath, fsImpl);
    if (text !== null) {
      const parsed = parseUnit(text, home);
      unitAssignments.push(...parsed.assignments.map((pair) => ({ ...pair, kind: 'unit', from: unitPath })));
      envSources.push({ kind: 'unit', path: unitPath, keys: parsed.assignments.map((pair) => pair.key) });
      serviceFilePaths.push(...parsed.envFiles.map((file) => file.path));
    }
  }
  if (plistPath) {
    const text = readTextIfPresent(plistPath, fsImpl);
    if (text !== null) {
      const parsed = parsePlist(text);
      plistAssignments.push(...parsed.map((pair) => ({ ...pair, kind: 'plist', from: plistPath })));
      envSources.push({ kind: 'plist', path: plistPath, keys: parsed.map((pair) => pair.key) });
    }
  }

  const filePairs = [];
  for (const file of serviceFilePaths) {
    const text = readTextIfPresent(file, fsImpl);
    if (text === null) continue; // an optional EnvironmentFile= that is not there, or a named file gone
    const parsed = parseDotenv(text);
    filePairs.push(...parsed.map((pair) => ({ ...pair, kind: 'unit-env-file', from: file })));
    envSources.push({ kind: 'unit-env-file', path: file, keys: parsed.map((pair) => pair.key) });
  }

  return {
    // Highest precedence first: a later `EnvironmentFile=` overrides an earlier one, and any of them
    // overrides the unit's inline `Environment=`; the plist is a single dict.
    pairs: [...filePairs.reverse(), ...plistAssignments, ...unitAssignments],
    envSources,
  };
}

// The legacy service's EFFECTIVE env -----------------------------------------
//
// One reader for "what env did the legacy server really run with", shared by the layout resolution
// below and env-adoption.js (the target `.env` merge), so the two can never disagree.
//
// Precedence, highest first (FIRST hit per key wins):
//   1. the systemd unit's `EnvironmentFile=` files, LAST file first — systemd's own rule: a later
//      `EnvironmentFile=` overrides an earlier one, and any of them overrides `Environment=` (a file
//      is applied after the unit's inline settings, `systemd.exec(5)` EnvironmentFile=);
//   2. the caller's own `envFiles` (`--env-file`, the repo `.env`), last first — the same rule;
//   3. the launchd plist's `EnvironmentVariables`;
//   4. the systemd unit's `Environment=` assignments;
//   5. `<legacySource>/.env` (the second source, `kind: repo-env`);
//   6. `<sourceRoot>/data/.env` (the third source, `kind: data-env`).
//
// The read ORDER reported in `envSources` is the order the legacy server itself opened the files:
// the unit, the plist, the unit's env files, the caller's env files, the repo `.env`, `<data>/.env`.
//
// `pairs` is every assignment in PRECEDENCE order, each tagged `{ key, value, kind, from }`, so a
// caller can either take the first hit per key ({@link effectiveEnv}) or ask for one name
// ({@link firstAssignment}, which is how the data/brain dirs resolve).
function readEffectiveEnv({
  sourceRoot,
  unitPath = null,
  plistPath = null,
  envFiles = [],
  legacySource = null,
  home = os.homedir(),
  fsImpl = fs,
} = {}) {
  if (!sourceRoot) throw new TypeError('readEffectiveEnv: sourceRoot is required');
  const root = path.resolve(String(sourceRoot));
  // The service definition's own env comes from the shared reader above (unit env files, the plist,
  // the unit's Environment=), so this reader and pinned-defaults.js's probe can never disagree.
  const service = readServiceUnitEnv({ home, unitPath, plistPath, fsImpl });
  const envSources = [...service.envSources];

  // The files, in read order: the caller's own, then the two.
  const files = [
    ...envFiles.map((file) => ({ path: file, kind: 'env-file' })),
  ];
  if (legacySource) files.push({ path: path.join(path.resolve(String(legacySource)), '.env'), kind: 'repo-env' });
  files.push({ path: path.join(root, DATA_DIR_NAME, '.env'), kind: 'data-env' });

  const filePairs = [];
  for (const file of files) {
    const text = readTextIfPresent(file.path, fsImpl);
    if (text === null) continue; // a named file gone
    const parsed = parseDotenv(text);
    filePairs.push(...parsed.map((pair) => ({ ...pair, kind: file.kind, from: file.path })));
    envSources.push({ kind: file.kind, path: file.path, keys: parsed.map((pair) => pair.key) });
  }

  const ofKind = (...kinds) => filePairs.filter((pair) => kinds.includes(pair.kind));
  const pairs = [
    // 1..4: the service definition first (see readServiceUnitEnv above).
    ...service.pairs,
    // 2: the caller's own env FILES, the LATER one winning (reverse keeps first-hit-per-key reading
    // as "last file wins"), then the repo `.env` and `<data>/.env`.
    ...ofKind('env-file').reverse(),
    ...ofKind('repo-env'),
    ...ofKind('data-env'),
  ];
  return { pairs, envSources };
}

// The EFFECTIVE env: the first assignment of every key, in precedence order, one entry per canonical
// name. `canonical` resolves a retired spelling through the brand's own retiredEnvNames map, exactly
// as the data/brain dir resolution does, so a key and its retired spelling are one setting here too.
function effectiveEnv(pairs, brand) {
  const retired = (brand && brand.legacy && brand.legacy.retiredEnvNames) || {};
  const seen = new Set();
  const out = [];
  for (const pair of pairs) {
    const canonical = retired[pair.key] || pair.key;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push({ key: pair.key, canonical, value: pair.value, kind: pair.kind, from: pair.from });
  }
  return out;
}

// The first assignment of one of `names`, in read order. A retired spelling (MEMDA_DATA_DIR) reaches
// its canonical name (MEMDA_DATA_DIR) through the brand's own retiredEnvNames map.
// The two-brain refusal gives the owner what they need to pick, and never picks: each
// candidate's size and modified time, and which candidate a service env setting (the plist's or
// unit's MEMDA_DATA_DIR, a CTM_DATA_DIR) points at. Paths, sizes and times only, never a value.
function describeTwoBrains(nonEmpty, mtimes, picks) {
  const parts = nonEmpty.map((item) => {
    const notes = [`${item.bytes} bytes`];
    const mtimeMs = mtimes.get(item.path);
    if (Number.isFinite(mtimeMs)) notes.push(`modified ${new Date(mtimeMs).toISOString()}`);
    for (const [pick, dir] of picks) {
      if (pick && path.resolve(path.dirname(item.path)) === path.resolve(dir)) {
        notes.push(`${pick.canonical} in ${pick.kind} ${pick.from} points here`);
      }
    }
    return `${item.path} (${notes.join(', ')})`;
  });
  return `refusing: two non-empty brains: ${parts.join('; ')}. The migrator does not choose: pass --brain-source <path> to name the one to migrate`;
}

// One brain candidate as the operator has to read it: the path and its size, with an ABSENT file
// marked as such (it is named too — "the file is not there at all" is not the same finding as "a
// 0-byte leftover", and only the size makes the two tellable apart).
function candidateLine(item) {
  return `${item.path} (${item.bytes} bytes${item.exists ? '' : ', absent'})`;
}

// NOTHING is non-empty: there is no brain to migrate. A 0-byte file is not a brain, so this
// refuses (exit 1, the same refusal mechanism as the two-brain case) instead of falling through to an
// EMPTY database migration — the fall-through that let the run byte-copy the real brain unconverted.
// Every candidate is named with its size, and `--brain-source` is the way to name the file to migrate.
function describeNoBrains(candidates) {
  return `refusing: no non-empty brain to migrate: ${candidates.map(candidateLine).join('; ')}. Pass --brain-source <path> to name the brain file`;
}

// `--brain-source` naming a candidate that is not non-empty: an explicit choice is still never a
// 0-byte (or absent) migration, so it is refused the same way, with the file the caller picked named
// first and every candidate listed beside it.
function describeEmptyBrainSource(chosen, match, candidates) {
  return `refusing: --brain-source ${chosen} is not a brain: ${candidateLine(match)}. Candidates: ${candidates.map(candidateLine).join('; ')}`;
}

// Which SOURCE named the dir the chosen brain sits in — the receipt's `resolvedFrom`. The env pick for
// the brain dir wins, then the one for the data dir; with neither, the brain is either the live-data
// one (the dir the legacy service reads when its env says so, and nothing on this home declares it) or
// the default data dir. `--brain-source` never reaches here: it reports `brain-source`.
function namedByDir(chosenDir, { dataDir, brainDir, liveDataDir, dataPick, brainPick }) {
  if (brainPick && chosenDir === brainDir) return brainPick.kind;
  if (dataPick && chosenDir === dataDir) return dataPick.kind;
  if (chosenDir === liveDataDir) return 'live-data';
  if (chosenDir === dataDir) return 'default';
  return 'brain-dir';
}

function firstAssignment(pairs, names, brand) {
  const retired = (brand.legacy && brand.legacy.retiredEnvNames) || {};
  for (const pair of pairs) {
    const canonical = retired[pair.key] || pair.key;
    if (names.includes(canonical)) return { ...pair, canonical };
  }
  return null;
}

/**
 * Production discovery of the legacy service's env paths — the THIN caller. It returns the paths only
 * (existence-checked); resolveSourceLayout reads them. Kept separate so a test never depends on the
 * machine's own service definition.
 *
 * @param {{ home?: string, platform?: string, brand?: object, fsImpl?: object }} [o]
 * @returns {{ unitPath: string|null, plistPath: string|null }}
 */
function defaultServiceEnvPaths({ home = os.homedir(), platform = process.platform, brand = { legacy: LEGACY, current: CURRENT }, fsImpl = fs } = {}) {
  // The legacy unit and launchd label come from brand.js (LEGACY.serviceUnit / .serviceLabel), never a
  // literal: the export renames literals, and these name the OLD install's service definition.
  const unitName = (brand.legacy && brand.legacy.serviceUnit) || LEGACY.serviceUnit;
  const unitPath = path.join(home, '.config', 'systemd', 'user', unitName);
  const label = (brand.legacy && brand.legacy.serviceLabel) || LEGACY.serviceLabel;
  const plistPath = path.join(home, 'Library', 'LaunchAgents', `${label}.plist`);
  const exists = (file) => {
    try { return fsImpl.statSync(file).isFile(); } catch (error) {
      if (['ENOENT', 'EACCES', 'ENOTDIR'].includes(error && error.code)) return false;
      throw error; // RETHROW: a discovery failure on any other error must not be read as "no service"
    }
  };
  const onLinux = platform === 'linux';
  return {
    unitPath: onLinux && exists(unitPath) ? unitPath : null,
    plistPath: !onLinux && exists(plistPath) ? plistPath : null,
  };
}

/**
 * The rule CTM applies when it STARTS Memda, as a question about the LEGACY HOME'S FILES.
 *
 * A legacy install can have a CTM service unit that sets neither `CTM_DATA_DIR` nor `MEMDA_DATA_DIR`,
 * and yet `<home>/live-data` is the Memda data dir in use -- the whole live-data tree was carried to
 * `<target>/live-data/`, where the new build never reads it (the data-unreachable outcome the
 * no-data-loss rule forbids). The pin does not come from the unit, so the migrator's env-only
 * discovery could never see it. The rule that produces it:
 *
 *   1. CTM's Memda supervisor passes `MEMDA_LIVE_DATA_DIR=<home>/live-data` to the daemon it spawns
 *      -- packages/ctm/lib/memda-supervisor.js:2075 (`if (!childEnv.MEMDA_LIVE_DATA_DIR)
 *      childEnv.MEMDA_LIVE_DATA_DIR = memdaLiveDataDir();`), where `memdaLiveDataDir()` (:753-759)
 *      answers `<os.homedir()>/.memda/live-data` for a primary instance (`isRealHomeSafe()` :723-725,
 *      the `isPrimaryCtmInstance({ configDir })` predicate of lib/ctm-boot-lifecycle.js) and
 *      `<configDir>/live-data` otherwise. The supervisor sets this on the SPAWN ENV only -- it is
 *      never written to the unit, which is why the unit shows no pin.
 *   2. Memda's own served-brain rule then reads the data dir OUT of it when no `MEMDA_DATA_DIR` is
 *      set: packages/agent/lib/live-data-role-guard.js:125-139 (`resolveServedBrainDbPath`: explicit > env >
 *      `resolveLiveDataDir(env)` when that dir holds `instance-id.json` > refuse), with
 *      `resolveLiveDataDir` at packages/agent/lib/health/parts/02-brain-query.js:471-475
 *      (`MEMDA_LIVE_DATA_DIR`, else `<os.homedir()>/.memda/live-data`), and the same
 *      `<home>/.memda/live-data` default in CTM's own brain-path reader
 *      (packages/ctm/server/parts/04-handle-memda.js:206-212).
 *
 * So the RULE ORDER for the Memda data dir is: unit env -> process env -> the spawn rule (this
 * directory) -> the default `<home>/data`. `packages/agent/brain.js:96` reads `MEMDA_DATA_DIR` with the
 * `<home>/.memda/data` default, but the daemon CTM ships is never started without the spawn rule
 * above, which is what makes live-data the dir in use on a hub whose unit pins nothing.
 *
 * WHAT IS READ HERE is a FILE inside the spawn-rule directory, never the migrator's own process env:
 * the served marker (`instance-id.json`, rule 2) or the live-data protection marker
 * (`<home dir name>-live-data`, packages/ctm/lib/live-data-boot.js:156-190), whichever the
 * legacy home carries. A `live-data/` directory with neither marker is NOT the spawn-rule answer: it
 * is where nothing proves a daemon ever served it.
 *
 * @param {{ root: string, brand?: object, fsImpl?: object }} o `root` is the legacy install home (`--from`);
 *   `brand` is the run's brand pair (default brand.js LEGACY/CURRENT), whose legacy home dir name the
 *   live-data protection marker is spelled from.
 * @returns {{ dir: string, marker: string }|null} the directory and the home-relative marker file
 */
function spawnRuleDataDir({ root, brand = { legacy: LEGACY, current: CURRENT }, fsImpl = fs } = {}) {
  const dir = path.join(path.resolve(String(root)), LIVE_DATA_DIR_NAME);
  let isDir = false;
  try {
    isDir = fsImpl.statSync(dir).isDirectory();
  } catch (error) {
    // HANDLE: no live-data dir at all is the flat layout -- the spawn rule answers nothing
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error && error.code)) return null;
    throw error; // RETHROW: any other stat failure is a real problem
  }
  if (!isDir) return null;
  for (const name of [SERVED_MARKER_NAME, liveMarkerName(brand)]) {
    const file = path.join(dir, name);
    if (statIfPresent(file, fsImpl) !== null) return { dir, marker: path.join(LIVE_DATA_DIR_NAME, name) };
  }
  return null;
}

// Which PIN SOURCE an assignment of the effective env is, in the report's own words: a service
// definition (the systemd unit's `Environment=`/`EnvironmentFile=`, or the launchd plist) is `unit`;
// the `.env` files the run read are `env`. `config` is kept for a future config-file source -- the
// product reads no data-dir setting out of a config FILE today (packages/ctm/lib/server-config.js
// `loadConfig` returns only the two tokens), so nothing here answers `config`, and the spawn rule is
// the third source a legacy home can really show.
const PIN_SOURCES = Object.freeze({
  unit: 'unit', plist: 'unit', 'unit-env-file': 'unit',
  'env-file': 'env', 'repo-env': 'env', 'data-env': 'env',
});
// The label the report line uses for the Memda pin, spelled through brand.js rather than as a literal:
// lib/migrate may hold no brand-spelled string (the legacy-literal guard, tests/migrate-legacy-literal-
// guard.test.js) and the export re-spells one. It is the CURRENT build's own lower-case product name
// (`spellings[11]`: `memda` in tools, `memda` in the export) -- the name of the build PRINTING the
// line, which is also what the export's rename turns a test's own copy of this label into.
const BRAIN_PIN_LABEL = CURRENT.spellings[11];

function pinSourceOf(pair) {
  if (!pair) return null;
  return PIN_SOURCES[pair.kind] || 'env';
}

// A directory's name for the report: its path relative to the legacy home, or its own basename when it
// is outside it. NEVER an absolute path (the line is printed for the operator, and a home path is not
// this run's to publish).
function homeRelativeName(root, dir) {
  const resolved = path.resolve(String(dir));
  const rel = path.relative(path.resolve(String(root)), resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return path.basename(resolved);
  return rel.split(path.sep).join('/');
}

/**
 * The one report line naming where each pin was found:
 * `  data dirs: ctm=<home-relative dir> (<source>) memda=<home-relative dir> (<source>)`. Printed by
 * the pre-switch/census report and by the run summary, from the same `pin` block the layout resolves,
 * so the run and its rehearsal can never disagree. Home-relative names only.
 *
 * @param {string} root the legacy install home (`--from`), the base every name is relative to
 * @param {{ctm: {dir: string, source: string}, brain: {dir: string, source: string}}|null} pin
 * @returns {string[]} zero or one line
 */
function formatDataDirPins(root, pin) {
  if (!pin || !pin.ctm || !pin.brain || !root) return [];
  const name = (entry) => homeRelativeName(root, entry.dir);
  const label = BRAIN_PIN_LABEL;
  return [`  data dirs: ctm=${name(pin.ctm)} (${pin.ctm.source}) ${label}=${name(pin.brain)} (${pin.brain.source})`];
}

/**
 * Resolve the legacy source layout and choose the brain file.
 *
 * @param {object} o
 * @param {string} o.sourceRoot the legacy install home (~/.memda) — the migrator's `--from`
 * @param {string|null} [o.brainSource] explicit `--brain-source`; must be one of `candidates`, and a
 *   NON-EMPTY one (a 0-byte candidate is not a brain, naming one refuses like any other
 *   no-non-empty-brain run)
 * @param {string|null} [o.unitPath] a systemd user unit to read the legacy service env from
 * @param {string|null} [o.plistPath] a launchd plist to read the legacy service env from
 * @param {string[]} [o.envFiles] `.env` files the legacy service loads (repo .env, home .env), in order
 * @param {string|null} [o.legacySource] the legacy tree (repo root, `--legacy-source`): its `.env` is
 *   the second source, read after the service definition (`kind: 'repo-env'`)
 * @param {{dataDir: string, brainDir: string, brainFile?: string}|null} [o.sourceLayout] an already
 *   resolved layout, as paths RELATIVE to `sourceRoot`. Honoured ahead of every env source; used by
 *   `--rehearse`, which resolves the REAL home and re-bases the answer onto its copy of it.
 * @param {object} [o.brand] `{ legacy, current }` from ../brand.js
 * @param {object} [o.fsImpl] the fs to read through (a test seam)
 * @param {string} [o.home] the service user's home, for `~`/`%h` expansion
 * @returns {{ ok: boolean, refusals: string[], dataDir: string, brainDir: string, brainPath: string|null,
 *   identityPath: string|null, carried: string[], candidates: Array<{path: string, bytes: number, exists: boolean}>,
 *   envSources: Array<{kind: string, path: string, keys: string[]}>,
 *   env: Array<{key: string, canonical: string, value: string, kind: string, from: string}>,
 *   pin: {ctm: {dir: string, source: string}, brain: {dir: string, source: string}},
 *   source: string }} `pin` names WHERE each resolved directory came from, in the report's own words:
 *   `unit` (the legacy service definition), `env` (a `.env` the run read), `spawn-rule` (the
 *   directory CTM itself hands the Memda daemon it spawns, proven by a marker file inside it -- see
 *   `spawnRuleDataDir`), `default`, or `rehearse-layout` for a caller that resolved the layout itself.
 *   `source` is the receipt's `resolvedFrom`: the env source that named the chosen
 *   dir (`unit` | `plist` | `unit-env-file` | `env-file` | `repo-env` | `data-env`), or `'live-data'`
 *   when nothing did and the brain is the `<home>/live-data` one, or `'default'` / `'brain-dir'`
 *   (with `'brain-source'` / `'rehearse-layout'` for the two callers that name the file themselves)
 */
function resolveSourceLayout({
  sourceRoot,
  brainSource = null,
  unitPath = null,
  plistPath = null,
  envFiles = [],
  legacySource = null,
  sourceLayout = null,
  brand = { legacy: LEGACY, current: CURRENT },
  fsImpl = fs,
  home = os.homedir(),
} = {}) {
  if (!sourceRoot) throw new TypeError('resolveSourceLayout: sourceRoot is required');
  const root = path.resolve(String(sourceRoot));
  const refusals = [];
  const forced = sourceLayout && typeof sourceLayout === 'object' ? sourceLayout : null;

  // 1. the legacy service's EFFECTIVE env, read once by the shared helper above: the
  //    service definition first, then the repo `.env`, then `<sourceRoot>/data/.env`, first hit per
  //    key wins — and this same list is what env-adoption.js adopts into the target `.env`.
  const { pairs, envSources } = readEffectiveEnv({ sourceRoot: root, unitPath, plistPath, envFiles, legacySource, home, fsImpl });
  const env = effectiveEnv(pairs, brand);

  const resolveDir = (pair) => {
    const value = expandHome(unquote(pair.value), home);
    return path.resolve(root, value); // a relative value is relative to the legacy home (the service's cwd)
  };

  // A caller that already resolved the layout (`--rehearse`) wins over every env source above: the
  // paths it hands over are relative to `sourceRoot`, so the same answer re-bases onto a copy of it.
  // One rule, two callers — the real run and the rehearsal never disagree.
  const dataPick = firstAssignment(pairs, DATA_DIR_KEYS, brand);
  const brainPick = firstAssignment(pairs, BRAIN_DIR_KEYS, brand);
  const liveDataDir = path.join(root, LIVE_DATA_DIR_NAME);
  // The spawn rule CTM applies when it starts Memda, read off the legacy home's FILES (see
  // spawnRuleDataDir above). It is consulted ONLY when no pin names a brain dir -- unit env, then
  // process env, then this rule, then the default -- exactly the product's own order. A caller that
  // already resolved the layout (`--rehearse`) passes its answer through `forced` instead.
  const spawnLive = forced ? null : spawnRuleDataDir({ root, brand, fsImpl });
  const dataDir = forced
    ? path.resolve(root, String(forced.dataDir || DATA_DIR_NAME))
    : (dataPick ? resolveDir(dataPick) : path.join(root, DATA_DIR_NAME));
  // `brainDir` is solved from the env/caller first, then the spawn rule, and RE-SOLVED below when the
  // brain is found somewhere none of them named (the `<home>/live-data` candidate): see "the brain dir
  // follows the brain".
  let brainDir = forced
    ? path.resolve(root, String(forced.brainDir || forced.dataDir || DATA_DIR_NAME))
    : (brainPick ? resolveDir(brainPick) : (spawnLive ? spawnLive.dir : dataDir));
  // The dir the Memda pin itself NAMED, before "the brain dir follows the brain" re-solves it below: a
  // pin that named one dir and a brain that only exists in another is reported by where the dir in use
  // really came from, never by the pin that lost.
  const pinnedBrainDir = brainPick ? resolveDir(brainPick) : null;
  // Where each pin came from, for the report line (`formatDataDirPins`). The CTM dir follows the
  // data-dir pin; the Memda dir follows its OWN pin, else the spawn rule -- the legacy home's files
  // show it, or the brain was found under `<home>/live-data` -- else the build's default. A caller's
  // own layout (`--rehearse`) carries the source it resolved, so the copy reports the REAL answer.
  const pins = () => {
    let brainPinSource = 'default';
    if (forced) brainPinSource = forced.brainPinSource || 'rehearse-layout';
    else if (pinnedBrainDir && path.resolve(pinnedBrainDir) === path.resolve(brainDir)) brainPinSource = pinSourceOf(brainPick);
    else if (spawnLive || path.resolve(brainDir) === path.resolve(liveDataDir)) brainPinSource = 'spawn-rule';
    return {
      ctm: {
        dir: dataDir,
        source: forced ? (forced.dataPinSource || 'rehearse-layout') : (pinSourceOf(dataPick) || 'default'),
      },
      brain: { dir: brainDir, source: brainPinSource },
    };
  };

  // The migrator reads only --from. A resolved dir outside it (a service env naming another
  // machine's home, a stale override) is a refusal naming the path, never a silent read elsewhere. A
  // caller's own `sourceLayout` is held to the same rule, brain file included.
  const forcedBrain = forced && forced.brainFile ? path.resolve(root, String(forced.brainFile)) : null;
  const resolvedPaths = [['data dir', dataDir], ['brain dir', brainDir]];
  if (forcedBrain) resolvedPaths.push(['brain file', forcedBrain]);
  for (const [label, dir] of resolvedPaths) {
    if (!isInside(root, dir)) refusals.push(`refusing: the resolved ${label} ${dir} is outside --from (${root})`);
  }
  if (brainDir !== dataDir) {
    let isDir = false;
    try { isDir = fsImpl.statSync(brainDir).isDirectory(); } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error && error.code)) throw error; // RETHROW
    }
    if (!isDir) refusals.push(`refusing: the resolved brain dir ${brainDir} does not exist`);
  }
  if (refusals.length) {
    return { ok: false, refusals, dataDir, brainDir, brainPath: null, identityPath: null, carried: [], candidates: [], envSources, env, pin: pins(), source: 'refused' };
  }

  // 2. the brain candidates: the default data dir, the resolved brain dir, and `<home>/live-data` —
  //    under both the legacy and the current spelling of the file name. live-data is a candidate even
  //    when NO service env was discovered: it is where the legacy service reads the brain from
  //    whenever its own env says so, and the 0-byte-leftover shape is invisible to the discovery gate
  //    in `resolveLegacyLayout` (the second site).
  const mapName = makeNameMap(brand.legacy, brand.current);
  const names = unique([BRAIN_DB_NAME, mapName(BRAIN_DB_NAME)]);
  // `liveDataDir` is resolved above (it is a spawn-rule input).
  const dirs = unique([path.join(root, DATA_DIR_NAME), brainDir, liveDataDir]);
  const candidates = [];
  const mtimes = new Map(); // candidate path -> mtimeMs, for the two-brain refusal only
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (candidates.some((item) => item.path === candidate)) continue;
      const stat = statIfPresent(candidate, fsImpl);
      candidates.push({ path: candidate, bytes: stat ? stat.size : 0, exists: stat !== null });
      if (stat) mtimes.set(candidate, stat.mtimeMs);
    }
  }

  // 3. choose the brain. A 0-byte candidate is never a brain: not while a non-empty one exists
  //    (it is carried), and not when it is the only thing there (the refusal below).
  let brainPath = null;
  let chosenDir = null; // the dir the chosen file sits in, for `resolvedFrom` and for the brain dir
  let source = forced ? 'rehearse-layout' : 'default';
  const nonEmpty = candidates.filter((item) => item.exists && item.bytes > 0);
  if (forcedBrain) {
    // The caller's layout already names the brain (the REAL run chose it, or refused): a copy with two
    // candidates must not re-litigate that choice. `candidates`/`carried` below are still computed, so
    // the copy's own 0-byte leftover is still reported carried.
    brainPath = forcedBrain;
  } else if (brainSource) {
    const chosen = path.resolve(expandHome(unquote(brainSource), home));
    const match = candidates.find((item) => path.resolve(item.path) === chosen);
    if (!match) {
      refusals.push(`refusing: --brain-source ${chosen} is not one of the brain candidates (${candidates.map((item) => item.path).join(', ')})`);
    } else if (!nonEmpty.includes(match)) {
      refusals.push(describeEmptyBrainSource(chosen, match, candidates));
    } else {
      brainPath = match.path;
      chosenDir = path.dirname(brainPath);
      source = 'brain-source';
    }
  } else if (nonEmpty.length > 1) {
    refusals.push(describeTwoBrains(nonEmpty, mtimes, [[brainPick, brainDir], [dataPick, dataDir]]));
  } else if (nonEmpty.length === 1) {
    brainPath = nonEmpty[0].path;
    chosenDir = path.dirname(brainPath);
    if (!forced) source = namedByDir(chosenDir, { dataDir, brainDir, liveDataDir, dataPick, brainPick });
  } else if (candidates.some((item) => item.exists)) {
    // No non-empty brain at all, but a brain file IS there (a 0-byte leftover): nothing to migrate, so
    // REFUSE rather than fall through to an empty-DB run that leaves the real brain byte-copied.
    refusals.push(describeNoBrains(candidates));
  } else {
    // No brain file anywhere in the home (a fresh install that never had one): the run keeps its
    // previous behaviour — the path is named, no entry is planned for it, and it is not a refusal.
    brainPath = path.join(brainDir, names[0]);
    if (!forced) source = brainPick ? brainPick.kind : 'default';
  }

  if (refusals.length) {
    return { ok: false, refusals, dataDir, brainDir, brainPath: null, identityPath: null, carried: [], candidates, envSources, env, pin: pins(), source: 'refused' };
  }

  // The brain dir FOLLOWS the brain: a layout no caller forced, whose brain was found in
  // `<home>/live-data`, IS a live-data layout — that dir is the brain dir the report names, and the
  // dir the identity file is read from (it lives beside the brain).
  // Without this, a run that migrated the live-data brain would still look for identity in `data/`,
  // find none, and silently skip the identity transform.
  if (!forced && chosenDir !== null && chosenDir === liveDataDir && brainDir !== liveDataDir) brainDir = liveDataDir;

  // A candidate that exists but is not the chosen brain is carried as a file, never converted.
  const carried = brainPath
    ? candidates.filter((item) => item.exists && path.resolve(item.path) !== path.resolve(brainPath)).map((item) => item.path)
    : [];

  // The brain identity file is read from the BRAIN dir, not the data dir: it
  // lives beside the brain (live-data/), and reading it from <home>/data finds nothing.
  const identityCandidates = unique([BRAIN_IDENTITY_NAME, mapName(BRAIN_IDENTITY_NAME)])
    .map((name) => path.join(brainDir, name));
  // null when the brain dir holds none: the file step then plans no identity transform (a planned
  // transform of a file that is not there would crash the apply with ENOENT, exit 3).
  const identityPath = identityCandidates.find((file) => statIfPresent(file, fsImpl) !== null) || null;

  return { ok: true, refusals: [], dataDir, brainDir, brainPath, identityPath, carried, candidates, envSources, env, pin: pins(), source };
}

/**
 * The migrator's own layout call, shared by the apply (index.js) and the rehearsal (rehearse.js): the
 * unit/plist/env-file paths are inputs, and THIS machine's own service definition is read only when
 * `sourceRoot` is a home on this machine (inside the run's HOME) — so a fixture or a rehearsal copy
 * never reads the operator's own unit; `serviceEnvDiscovery` overrides that rule outright.
 *
 * @param {{ options?: object, sourceRoot: string, brand?: object, fsImpl?: object, platform?: string, homedir?: string }} o
 * @returns {object} whatever {@link resolveSourceLayout} returns
 */
function resolveLegacyLayout({ options = {}, sourceRoot, brand, fsImpl = fs, platform = process.platform, homedir = os.homedir() }) {
  const discoveryEnabled = options.serviceEnvDiscovery !== undefined
    ? options.serviceEnvDiscovery === true
    : isInside(homedir, sourceRoot);
  const discovery = discoveryEnabled
    ? defaultServiceEnvPaths({ home: homedir, platform, brand, fsImpl })
    : { unitPath: null, plistPath: null };
  return resolveSourceLayout({
    sourceRoot,
    brainSource: options.brainSource,
    unitPath: options.unitPath || discovery.unitPath,
    plistPath: options.plistPath || discovery.plistPath,
    envFiles: options.envFiles || [],
    legacySource: options.legacySource,
    sourceLayout: options.sourceLayout,
    brand,
    fsImpl,
    home: homedir,
  });
}

module.exports = {
  resolveSourceLayout,
  resolveLegacyLayout,
  // The spawn rule CTM applies when it starts Memda (read off the legacy home's files), and
  // the one-line report of where each pin came from.
  spawnRuleDataDir,
  formatDataDirPins,
  homeRelativeName,
  pinSourceOf,
  defaultServiceEnvPaths,
  readServiceUnitEnv,
  readEffectiveEnv,
  effectiveEnv,
  parseDotenv,
  parseUnit,
  parsePlist,
  expandHome,
  BRAIN_DB_NAME,
  BRAIN_IDENTITY_NAME,
  // The env names whose value is a directory — the one definition both the layout resolution above
  // and env-adoption.js read, so "which keys name the data/brain dir" has one answer.
  DATA_DIR_ENV_KEYS,
};
