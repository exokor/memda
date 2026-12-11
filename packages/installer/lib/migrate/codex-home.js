'use strict';

// codex-home.js — the Codex CLI home a dev/oss install keeps INSIDE its data dir, and what a
// migration carries out of it.
//
// WHY THIS EXISTS. `tools/dev.sh` relocates CODEX_HOME into the dev instance's data dir
// (`CODEX_HOME="$DEV_DIR/codex"`, tools/dev.sh:593, :658; the paths are centralised in
// packages/ctm/lib/codex-paths.js:20-42 `codexHome`/`codexSessionsDir`/`codexStateDbPath`), so
// on such an install the owner's Codex history lives under `<data dir>/codex` -- and `file-classes.json`
// classed the whole directory `skip`, which would drop it silently. The binding rule splits
// that directory by KIND:
//
//   CARRY  `sessions/` (dated `YYYY/MM/DD/rollout-*.jsonl`, and the flat form), `archived_sessions/`,
//          `state_5.sqlite`, `memories/`, `memories_v2/`, `history.jsonl` (the owner's own prompt
//          history -- carried data, not cache), and the owner-authored skill directories.
//   NEVER  `auth.json` and `config.toml`. By a HARD rule that NAMES them (SECRET_FILE_NAMES below):
//          they are the provider credential file (`codex-paths.js:145-147`, read/required by
//          packages/agent/coding/codex-child-env.js:9-37) and the CLI config whose managed
//          `[mcp_servers."<brand>"]` block carries bearer tokens in `env_vars`. A broader `copy` on the
//          directory cannot override the rule: `isCodexSecretPath` drops any plan entry that names one
//          and `codexPlan` excludes the two files from the directory walk (files.js planFiles). This
//          also closes a LATENT leak: the `live-data` data area is classed `copy`, so a codex home
//          under it (`<home>/live-data/codex`) would otherwise be carried WHOLESALE, auth.json
//          included.
//   SKIP   `version.json` (an update-check cache), `log/**` and any top-level `*.log` (secret-adjacent:
//          an error line can carry a token), `tmp/`, `shell_snapshots/`, `.codex-global-state`.
//
// The directory ITSELF stays `skip` (file-classes.json `data.codex`) and is never planned as one entry:
// files.js drops a codex home's own entry when its class says "not carried" and plans its children
// instead, because a `skip` entry covering the directory would make the carried-path guard count every
// stored rollout path under it `skipped_in_plan` even though the nested entries do carry those
// transcripts. The kinds above are classified in the directory's `nested` map -- one entry per kind, for
// BOTH data-dir spellings (`data/codex/...` and `live-data/codex/...`, layout-source.js) -- with
// their reasons in file-classes.reasons.json. Two rules need CODE, and both live here:
//
//   * the CREDENTIAL rule, which no class may loosen (above), and
//   * DEFAULT-DENY for anything the manifest does not plan. Every DIRECT child of a codex home that no
//     plan entry already names is excluded from the walk AND planned as its own `skip` entry
//     (`codexPlan`) -- never carried, and never an orphan: a stored `path` cell naming it is counted
//     `skipped_in_plan` by the carried-path guard rather than refused, which is what "this run did not
//     promise to carry it" should read as. That is also how a skill CTM manages is handled.
//
// SKILLS. `<codex home>/skills/<name>/SKILL.md` is the codex CLI's own skill root
// (coding-cli-skill-installer.js:119-131 `skillsRootFor('codex')`). CTM installs MANAGED copies there
// (`MANAGED_SKILLS`, coding-cli-skill-installer.js:70) and re-provisions them on every boot, so
// carrying them would be noise; an owner-authored skill exists nowhere else and must not be dropped
// silently. The installer package CANNOT read that name set: it is `packages/ctm/lib...`,
// published as its own npm package (`create-memda`, which ships only `bin/`, `lib/`, `README.md`), and
// this module -- like every other file in lib/migrate -- may not require the app's lib. It does not need
// to: CTM records ownership ON DISK, per directory, as the marker `.ctm-managed`
// (coding-cli-skill-installer.js:36-39, written before SKILL.md at :21-23; schema 1 and 2 both count as
// ownership), so the rule is "a skill directory carrying the managed marker is CTM's (skipped); every
// other one is the owner's (carried)". That is strictly better than the name set: it also skips copies
// CTM has RETIRED (`LEGACY_MANAGED_NAMES`, :78) and it carries an owner's own directory that happens to
// be named like a managed skill.
//
// The run summary then reports what was carried, which skills were carried and which were skipped as
// CTM's own (`formatCodexHome`), so nothing about the owner's codex home disappears quietly.
//
// Requires only node: builtins, ../brand.js and siblings (files-manifest.js's published-alone rule: the
// installer never requires the app's lib).

const fs = require('node:fs');
const path = require('node:path');

const { LEGACY } = require('../brand');
const { withStagedSource, openReadOnly } = require('./nested-sqlite');

// The two data-dir spellings a codex home can sit under (layout-source.js: the legacy service's
// data dir is `<home>/data` or `<home>/live-data`, its own MEMDA_DATA_DIR override).
const DATA_DIR_NAME = 'data';
const LIVE_DATA_DIR_NAME = 'live-data';
const CODEX_DIR_NAME = 'codex';

// The carried kinds (the manifest's `nested` keys are built from these; the constants exist so the
// report, the test and the manifest cannot drift apart).
const SESSIONS_DIR_NAME = 'sessions';
const ARCHIVED_SESSIONS_DIR_NAME = 'archived_sessions';
const MEMORIES_DIR_NAMES = Object.freeze(['memories', 'memories_v2']);
const STATE_DB_NAME = 'state_5.sqlite';
const HISTORY_FILE_NAME = 'history.jsonl';
const SKILLS_DIR_NAME = 'skills';
const CARRIED_DIR_NAMES = Object.freeze([SESSIONS_DIR_NAME, ARCHIVED_SESSIONS_DIR_NAME, ...MEMORIES_DIR_NAMES, SKILLS_DIR_NAME]);
const CARRIED_FILE_NAMES = Object.freeze([STATE_DB_NAME, HISTORY_FILE_NAME]);

// NEVER carried, whatever class their directory has. The rule names them and
// `file-classes.json` cannot loosen it: `planFiles` filters these paths out of the plan AND out of
// every directory walk (files.js).
const SECRET_FILE_NAMES = Object.freeze(['auth.json', 'config.toml']);

// The kinds that stay skipped. They need no class entry (the codex home's own top-level `skip` entry in
// the data area covers everything the `nested` map does not name); they are listed so the rule is
// written down and a test can seed them and prove they never land.
const SKIPPED_ENTRY_NAMES = Object.freeze(['version.json', 'log', 'tmp', 'shell_snapshots', '.codex-global-state']);

// CTM's per-directory ownership record for a managed skill copy (`<skills root>/<name>/.ctm-managed`,
// coding-cli-skill-installer.js:36-39, written before SKILL.md at :21-23).
const MANAGED_SKILL_MARKER = '.ctm-managed';

function lstatIfPresent(file, fsImpl) {
  try {
    return fsImpl.lstatSync(file);
  } catch (error) {
    // HANDLE: an absent (or unreadable) path is simply not there for this rule; nothing here refuses a
    // run. ELOOP/ENAMETOOLONG are the same answer as ENOENT.
    if (error && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG'].includes(error.code)) return null;
    throw error; // RETHROW: any other stat failure is a real problem
  }
}

function isDirectory(file, fsImpl) {
  const stat = lstatIfPresent(file, fsImpl);
  return Boolean(stat && stat.isDirectory());
}

function exists(file, fsImpl) {
  return lstatIfPresent(file, fsImpl) !== null;
}

/**
 * The codex homes of one source tree: `<home>/data/codex` and `<home>/live-data/codex`, whichever
 * exist (both may, if a data dir moved). LSTAT, so a link is never followed out of the tree.
 */
function codexHomeDirs({ srcRoot, fs: fsImpl = fs } = {}) {
  if (!srcRoot) return [];
  const root = path.resolve(String(srcRoot));
  return [DATA_DIR_NAME, LIVE_DATA_DIR_NAME]
    .map((area) => path.join(root, area, CODEX_DIR_NAME))
    .filter((dir) => isDirectory(dir, fsImpl));
}

/**
 * The HARD secret rule, as a predicate over one path: a credential file sitting directly inside a
 * directory named `codex`. Applied to every plan entry (whatever its action) and to every directory
 * walk, so no class -- a broader `copy` included -- can carry one.
 */
function isCodexSecretPath(file) {
  const name = path.basename(String(file || ''));
  return SECRET_FILE_NAMES.includes(name) && path.basename(path.dirname(String(file || ''))) === CODEX_DIR_NAME;
}

// One skill directory, classified by CTM's own on-disk marker: a managed copy CTM will re-install is
// skipped, anything else is the owner's and is carried. A name that cannot be read is not a directory
// here (it rides the parent copy as the file it is).
function skillDirs(skillsDir, fsImpl) {
  const none = { managed: [], carried: [] };
  let names;
  try {
    names = fsImpl.readdirSync(skillsDir).sort();
  } catch (error) {
    // HANDLE: no skills directory (the ordinary case), or one this walk may not read -- either way this
    // rule has nothing to say about it; the plan's own copy entry still decides about the directory.
    if (error && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG'].includes(error.code)) return none;
    throw error; // RETHROW: any other readdir failure is a real problem
  }
  const managed = [];
  const carried = [];
  for (const name of names) {
    const dir = path.join(skillsDir, name);
    if (!isDirectory(dir, fsImpl)) continue;
    (exists(path.join(dir, MANAGED_SKILL_MARKER), fsImpl) ? managed : carried).push(name);
  }
  return { managed, carried };
}

/**
 * Plan one codex home CHILD BY CHILD: what a directory walk must EXCLUDE, and the `skip` entries for the
 * direct children no plan entry already covers (DEFAULT-DENY: a file a future Codex adds is never carried
 * by accident, and a stored `path` cell naming one is counted `skipped_in_plan` rather than refused).
 *
 * `planned` is the set of absolute SOURCE paths the plan already names (the manifest's nested entries,
 * which carry the kinds the ruling carries); a child already in it keeps its own entry and is not
 * planned twice. `homes` may be passed by the caller that already resolved them. `perChild` says whether
 * the caller is planning the home child by child at all (files.js drops the directory's own entry only
 * when something under it IS carried, and then every other child needs its own entry): the managed-skill
 * exclusion and the skills report happen either way.
 *
 * @returns {{ excludes: Set<string>, entries: Array<object>, skills: { carried: string[], managed: string[] }, homes: string[] }}
 */
function codexPlan({ srcRoot = null, dstRoot = null, maps = null, planned = new Set(), homes = null, perChild = true, fs: fsImpl = fs } = {}) {
  const excludes = new Set();
  const entries = [];
  const skills = { carried: [], managed: [] };
  const roots = homes || codexHomeDirs({ srcRoot, fs: fsImpl });
  for (const home of roots) {
    const relSegments = path.relative(srcRoot, home).split(path.sep);
    const skillsDir = path.join(home, SKILLS_DIR_NAME);
    const found = skillDirs(skillsDir, fsImpl);
    for (const name of found.carried) if (!skills.carried.includes(name)) skills.carried.push(name);
    for (const name of found.managed) if (!skills.managed.includes(name)) skills.managed.push(name);
    // A managed skill copy is CTM's own, re-provisioned on the next boot: excluded from the `skills`
    // walk whatever the manifest classes that directory, so exactly the owner-authored ones land.
    for (const name of found.managed) excludes.add(path.resolve(path.join(skillsDir, name)));
    if (!perChild) continue;
    let names;
    try {
      names = fsImpl.readdirSync(home).sort();
    } catch (error) {
      // REPORT: a directory the walk cannot list is refused by plan-stage's unreadable-path rule, which
      // walks the whole source home (plan-stage.js unreadableSourceRefusals); here there is nothing to add.
      if (error && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) continue;
      throw error; // RETHROW: any other readdir failure is a real problem
    }
    for (const name of names) {
      const src = path.join(home, name);
      const resolved = path.resolve(src);
      if (planned.has(resolved) || excludes.has(resolved)) continue;
      excludes.add(resolved);
      entries.push({
        area: relSegments.length ? relSegments[0] : 'home',
        name: [...relSegments, name].join('/'),
        src,
        dst: dstRoot ? path.join(dstRoot, ...relSegments.map((segment) => (maps ? maps.mapName(segment) : segment)), maps ? maps.mapName(name) : name) : null,
        action: 'skip',
      });
    }
  }
  skills.carried.sort();
  skills.managed.sort();
  return { excludes, entries, skills, homes: roots };
}

// A value that starts with the source home, or with the `~/<legacy home dir>` form of it: the two
// spellings a legacy install writes into its own databases.
function underOldHome(value, { srcRoot, legacyHomeName }) {
  if (typeof value !== 'string' || !value) return false;
  if (value === srcRoot || value.startsWith(`${srcRoot}${path.sep}`) || value.startsWith(`${srcRoot}/`)) return true;
  const tilde = `~/${legacyHomeName}`;
  return value === tilde || value.startsWith(`${tilde}/`);
}

/**
 * Count the TEXT CELLS of a Codex state database whose value starts with the OLD home path -- the
 * rollout paths and cwds the thread index stores (schema read from CODE, never guessed:
 * `parity/sandbox/seed.js:790-795` creates `threads(id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT,
 * created_at INTEGER, updated_at INTEGER, title TEXT, archived INTEGER DEFAULT 0)`, and the product
 * reads exactly `id`/`rollout_path` back,
 * packages/ctm/lib/codex-session-file-resolver.js:34-53, lib/session-history.js:113-119).
 * The count is GENERIC -- every table, every column, whatever a newer Codex adds -- and the file is
 * carried UNCHANGED (this is not the nested-database column-treatment this module deliberately does not
 * do), so the number is a WARNING for the operator, never a refusal.
 *
 * The database is read through a PRIVATE staged copy (nested-sqlite.js `withStagedSource`: the db plus
 * its `-wal`, 0700/0600, removed however the call ends), never in place: a read-only open of a WAL
 * database creates `<db>-wal`/`<db>-shm` beside it, and the migrator never writes under `--from`.
 *
 * Counts only -- never a value, never a column name, never a path.
 *
 * @returns {{ measured: boolean, count: number|null, reason: string|null }}
 */
function countStateDbPathCells({ dbPath = null, srcRoot = null, stagingDir = null, brand = { legacy: LEGACY }, fs: fsImpl = fs } = {}) {
  const unmeasured = (reason) => ({ measured: false, count: null, reason });
  if (!dbPath || !srcRoot) return unmeasured('no Codex thread index in the source data dir');
  const stat = lstatIfPresent(dbPath, fsImpl);
  if (!stat || !stat.isFile() || stat.size === 0) return unmeasured(`no readable ${STATE_DB_NAME} in the source data dir`);
  const legacyHomeName = String((brand.legacy && brand.legacy.homeDirName) || LEGACY.homeDirName);
  try {
    return withStagedSource(dbPath, stagingDir, (copy) => {
      const db = openReadOnly(copy, { file: dbPath, operation: 'count the old-home path cells of' });
      try {
        return { measured: true, count: countPathCells(db, { srcRoot, legacyHomeName }), reason: null };
      } finally {
        try { db.close(); } catch { /* expected: closing a handle this process already finished with */ }
      }
    }, fsImpl);
  } catch (error) {
    // HANDLE: an unreadable database is not this warning's business -- it is carried by the file step
    // (a snapshot) or refused there; here the count is one unmeasured number.
    return unmeasured(`could not read ${STATE_DB_NAME} (${(error && error.message) || error})`);
  }
}

function countPathCells(db, { srcRoot, legacyHomeName }) {
  const ident = (name) => `"${String(name).replace(/"/g, '""')}"`;
  let count = 0;
  for (const fact of db.prepare('PRAGMA table_list').all()) {
    if (fact.schema !== undefined && fact.schema !== 'main') continue;
    if (fact.type !== 'table') continue; // a virtual/shadow table's rows are not the table's own
    if (String(fact.name).startsWith('sqlite_')) continue;
    for (const column of db.prepare('SELECT name FROM pragma_table_xinfo(?)').all(fact.name)) {
      if (column.name === '') continue;
      for (const row of db.prepare(`SELECT ${ident(column.name)} AS v FROM ${ident(fact.name)}`).iterate()) {
        if (typeof row.v === 'string' && underOldHome(row.v, { srcRoot, legacyHomeName })) count += 1;
      }
    }
  }
  return count;
}

/**
 * The plan-time half (`planFileCarries`, files-manifest.js): what of the codex home this run carries,
 * and the two things the operator has to read -- the thread index's old-home path-cell count and the
 * skills that were carried (or skipped as CTM's own).
 *
 * Read-only: it stats, lists and reads through a private staged copy; it writes nothing under `--from`.
 *
 * @param {{ sourceRoot?: string|null, fromDataDir?: string|null, brand?: object,
 *   stagingDir?: string|null, fs?: object }} o `fromDataDir` is the run's RESOLVED legacy data dir
 *   (layout-source.js), so a split install reports the codex home it really has.
 * @returns {{ present: boolean, home: string|null, carried: string[], pathCells: object,
 *   skills: { carried: string[], managed: string[] } }}
 */
function planCodexHome({ sourceRoot = null, fromDataDir = null, brand = { legacy: LEGACY }, stagingDir = null, fs: fsImpl = fs } = {}) {
  const absent = { present: false, home: null, carried: [], pathCells: { measured: false, count: null, reason: 'no Codex home under the source data dir' }, skills: { carried: [], managed: [] } };
  if (!sourceRoot) return absent;
  const home = fromDataDir ? path.join(path.resolve(String(fromDataDir)), CODEX_DIR_NAME) : null;
  if (!home || !isDirectory(home, fsImpl)) return absent;
  const carried = [];
  for (const name of CARRIED_DIR_NAMES) if (isDirectory(path.join(home, name), fsImpl)) carried.push(name);
  for (const name of CARRIED_FILE_NAMES) if (exists(path.join(home, name), fsImpl)) carried.push(name);
  const { skills } = codexPlan({ srcRoot: sourceRoot, fs: fsImpl });
  return {
    present: true,
    home,
    carried,
    pathCells: countStateDbPathCells({ dbPath: path.join(home, STATE_DB_NAME), srcRoot: path.resolve(String(sourceRoot)), brand, stagingDir, fs: fsImpl }),
    skills,
  };
}

// The human-summary lines for one result (`result.codexHome`, read off the run). Counts, KIND names and
// SKILL DIRECTORY names only -- never a cell value, never a file inside a skill.
function formatCodexHome(result) {
  const home = result && result.codexHome;
  if (!home || !home.present) return [];
  const lines = [`  codex_home carried=${home.carried.length ? home.carried.join(',') : 'none'}`];
  const skills = home.skills || { carried: [], managed: [] };
  if (skills.carried.length || skills.managed.length) {
    const carried = skills.carried.length ? `${skills.carried.length} owner-authored carried [${skills.carried.join(', ')}]` : 'no owner-authored skill';
    lines.push(`  codex_home skills: ${carried}; ${skills.managed.length} CTM-managed skipped (the install re-provisions them)`);
  }
  const cells = home.pathCells || {};
  if (!cells.measured) {
    lines.push(`  ! codex thread index: not measured (${cells.reason}); the count is not zero, it is unknown`);
  } else if (cells.count > 0) {
    lines.push(`  ! codex thread index: carried unchanged; ${cells.count} path cell(s) point under the old home — resume-by-thread may not work for them`);
  }
  return lines;
}

module.exports = {
  CODEX_DIR_NAME,
  STATE_DB_NAME,
  HISTORY_FILE_NAME,
  SKILLS_DIR_NAME,
  CARRIED_DIR_NAMES,
  CARRIED_FILE_NAMES,
  SECRET_FILE_NAMES,
  SKIPPED_ENTRY_NAMES,
  MANAGED_SKILL_MARKER,
  codexHomeDirs,
  isCodexSecretPath,
  codexPlan,
  countStateDbPathCells,
  planCodexHome,
  formatCodexHome,
};
