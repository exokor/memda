'use strict';

// ADOPT A PINNED DATA DIRECTORY.
//
// A legacy service unit may pin its data dir OUTSIDE `<home>/data`
// (`MEMDA_DATA_DIR=<home>/live-data` on a legacy install, and sometimes `CTM_DATA_DIR` too, the
// split layout). The NEW install sets no pin, so CTM and Memda both read `<target home>/data`
// (packages/installer/lib/service.js:44-45). The `home` manifest classes `live-data` as a plain `copy`, so a
// pinned directory arrived at `<target>/live-data/` -- where nothing in the new build looks: many
// non-database families (worker-reports/, scrollback/, chat-attachments/, run-artifacts/, sync-inbox/,
// telemetry.db, ...) live there.
//
// THIS MODULE PLANS THE MOVE, three parts:
//
//   (1) `pinnedDataDirPlan` -- the TOP-LEVEL DATABASES of the pinned dir (moved here from files.js).
//       Each is planned as its own `db` entry writing to `<target>/data/<mapped name>`
//       so the ENGINE migrates it (its cells rewritten) instead of byte-snapshotting it; a 0-byte
//       leftover is archived. The DIVERGENT pair rule: a name that is a NON-EMPTY database
//       under BOTH the pinned dir and `<home>/data` no longer refuses the run -- the PINNED copy is the
//       ACTIVE one (migrated as a `db` entry) and the `<home>/data` twin is ARCHIVED byte for byte,
//       together with its `-wal`/`-shm`/`-journal` sidecars, under
//       `<target>/legacy-archive/data-clash/data/<rel>`. Nothing is dropped and nothing refuses.
//
//   (2) `planPinnedDirAdoption` -- EVERY OTHER regular file under the pinned dir is carried to
//       `<target>/data/<its relative path>`. The list is DERIVED FROM THE DIRECTORY, never a hand
//       list: a name the `data`-area manifest classes `skip` or leaves unclassified (brain-wal.jsonl
//       and its rotations, `perf-incidents/`, `recovery.log*`, `cpu-profiles/`, `truncated/`, the
//       telemetry dotfiles, any name nobody listed) is CARRIED -- that is the no-data-loss bar. The one
//       exception is a name whose manifest SKIP REASON is process liveness -- a pid file, a lock, a
//       socket, or the live-data shield marker `.memda-live-data` (decided from
//       `file-classes.reasons.json`, never from a guess): those are ARCHIVED under
//       `<target>/legacy-archive/live-data/<rel>`, because a stale pid/lock/socket must not become a
//       LIVE file in the new data dir. They are never dropped.
//
//       Per destination file the `<home>/data/<rel>` twin the plan already writes to the SAME
//       destination is compared with the streamed relation sessions-consolidate.js uses for transcripts
//       (`fileRelation`): identical (one copy kept), line-prefix (the longer carried, the shorter
//       archived), divergent (both copies KEPT -- the pinned one active at `<target>/data/<rel>`, the
//       twin archived under `<target>/legacy-archive/data-clash/data/<rel>`; in a DUAL-WRITER
//       one-file-per-record family -- `sync-inbox/` -- the twin is kept BESIDE it as
//       `<name>.from-data`, and the clashing relative path joins the run's 0600 divergent list). NO pair
//       refuses the run: `refusals` on this plan is always empty.
//
//   (3) The GUARD: after the plan, every regular file under the pinned dir must be accounted for as
//       carried, identical-dropped (its twin carried), archived, or already planned by an earlier
//       mechanism (brainPlan, the sessions consolidation, a nested manifest entry, the codex rules, or
//       `pinnedDataDirPlan`). A file none of these covers REFUSES the run, with the COUNT only.
//
// Counts are printed by the run summary, one line per FAMILY (a top-level name under the pinned dir),
// plus one summary line: counts only, never a file name (see `formatPinnedDirAdopt`).
//
// Requires only node: builtins, ../brand.js and its leaf siblings (../nested-sqlite for the SQLite header
// sniff); the files.js helpers it shares are read LAZILY (`filesModule()`), because files.js requires this
// module at load time.

const fs = require('node:fs');
const path = require('node:path');

const { CURRENT, LEGACY } = require('../brand');
// The ONE SQLite header sniff. A leaf: node builtins + ../brand, so no load cycle with files.js.
const { hasSqliteMagic } = require('./nested-sqlite');
// The ONE clash classifier and the 0600 list writer, shared with the sessions consolidation.
const { fileRelation, writeClashList } = require('./sessions-consolidate');

const DATA_DIR_NAME = 'data';
const LIVE_DATA_DIR_NAME = 'live-data';
// The archive area's own NAME is files.js's constant, and this module never spells it: the installer's
// rule allows exactly ONE module (the file step) to name the archive in code, so every use below
// goes through this accessor -- read lazily, like the other files.js helpers this module shares.
function archiveDirName() { return filesModule().ARCHIVE_DIR_NAME; }
// Where the archived TWIN of a divergent pair goes: `<target>/legacy-archive/data-clash/<side>/<rel>`,
// `side` being the source directory's own tag (`data`, `live-data`).
const DATA_CLASH_DIR = 'data-clash';
// The clash name a DUAL-WRITER family's `<home>/data` twin keeps, beside the pinned copy, in
// `<target>/data/<family>/`: one spelling, documented here and in the README.
const KEPT_BOTH_SUFFIX = '.from-data';
// The DUAL-WRITER one-file-per-record families (both CTM and Memda write them, keyed by file name):
// their divergent twins are KEPT BESIDE the pinned copy instead of being archived. One documented
// constant; every other family takes the general rule.
const KEPT_BOTH_FAMILIES = Object.freeze(new Set(['sync-inbox']));
// The divergent list this step writes, in the run's private staging root (0600 inside 0700), exactly
// like the sessions consolidation's own list -- a different file name so the two never collide.
const CLASH_LIST_NAME = 'pinned-dir-divergent.txt';
// The guard's own operator list: every file the guard did not find accounted for, tagged by
// kind (`arrivedDuringPlan` -- the live-source case -- or `unaccounted`), in the same staging root and
// mode as the divergent list. Names only here; the summary carries counts.
const UNACCOUNTED_LIST_NAME = 'pinned-dir-unaccounted.txt';
// The brain's rotating write-audit log and its rotations (`brain-wal.jsonl`, `brain-wal.<stamp>.jsonl`;
// packages/agent/db/write-audit.js:20). The new build APPENDS to `<MEMDA_DATA_DIR>/brain-wal.jsonl` and never
// replays it (there is no reader), but the brief asks for it to be carried AND
// archived, so the pre-migration record survives independently of the copy the new install starts
// appending to.
const BRAIN_WAL_RE = /^brain-wal(?:\.\d+)?\.jsonl$/;
// A name whose manifest SKIP reason is process liveness: a stale pid, lock, socket or the live-data
// shield marker must not become a LIVE file in the new data dir. The SHAPES below are matched against
// the manifest's own reason text (`file-classes.reasons.json`), so the rule is read from the manifest
// rather than restated as a hand list of names.
const LIVENESS_REASON_RES = Object.freeze([
  /\bpid files?\b/i,
  /\bunix sockets?\b/i,
  /\bsockets?\b/i,
  /\block files?\b/i,
  /\bwrite-locks?\b/i,
  /\badvisory database locks?\b/i,
  /\.lock\b/i,
  /live-data (?:protection|shield) marker/i,
]);
// The sidecar suffixes of a database that rides an archived twin (its committed writes may live in the
// log, so a byte-for-byte archive is only consistent WITH them).
const DATABASE_SIDECAR_SUFFIXES = Object.freeze(['-wal', '-shm', '-journal']);
function databaseSidecars(dbPath) { return DATABASE_SIDECAR_SUFFIXES.map((suffix) => `${dbPath}${suffix}`); }
// The database AND its sidecars, in the plan's `excludes` set: never byte-copied by the parent's walk.
function excludeMigratedDatabase(excludes, dbPath) { excludes.add(dbPath); for (const sidecar of databaseSidecars(dbPath)) excludes.add(sidecar); }

// The BASE path of a sidecar name (`x.sqlite-wal` -> `x.sqlite`), or null when the name is not a sidecar.
// One spelling of the suffix set, so the adoption walk and the guard can never disagree about it.
function sidecarBasePath(file) {
  const text = String(file);
  for (const suffix of DATABASE_SIDECAR_SUFFIXES) {
    if (text.endsWith(suffix)) return text.slice(0, -suffix.length);
  }
  return null;
}

// Applied to a PER-FILE decision (the adoption walk decides file by file, where copyDir's own
// directory walk has the skip built in): the `-wal`/`-shm`/`-journal` of a regular SQLite database the
// copy SNAPSHOTS. Such a sidecar is PART of the database's consistent snapshot -- `VACUUM INTO` folds the
// committed writes in the `-wal` and SQLite rebuilds the `-shm` from the log -- so carrying it as its own
// byte copy leaves a stale pair beside the consistent target, which the NEXT read of that target then
// "recovers" into a mismatched `-shm` (verify-files refuses the run). It is never carried as its own
// entry; the caller ACCOUNTS for it and EXCLUDES it from any parent copy.
function isSqliteSidecar(file, fsImpl = fs) {
  const base = sidecarBasePath(file);
  if (!base) return false;
  return filesModule().isRegularFileSync(base) && hasSqliteMagic(base, fsImpl);
}

// files.js requires this module, so a top-level `require('./files')` would see a partial exports object.
// The few helpers this module shares with files.js are read lazily, at call time.
let cachedFiles = null;
function filesModule() {
  if (!cachedFiles) cachedFiles = require('./files');
  return cachedFiles;
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// The NAME a refusal or an archive path prints for a directory: its path relative to the source home
// (`data`, `live-data`), or its own name when it is outside it -- never an absolute path.
function homeRelativeDirName(dir, srcRoot) {
  const resolvedDir = path.resolve(dir);
  const rel = path.relative(path.resolve(srcRoot), resolvedDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return path.basename(resolvedDir);
  return rel.split(path.sep).join('/');
}

// One `<target>/legacy-archive/data-clash/<side>/<rel>` path, brand-mapped segment by segment like
// every other name this step writes.
function clashArchiveDst(dstRoot, side, rel, maps) {
  const segments = [archiveDirName(), DATA_CLASH_DIR, ...String(side).split('/'), ...String(rel).split('/')];
  return path.join(dstRoot, ...segments.map((segment) => maps.mapName(segment)));
}

function emptyCounters() {
  // `sidecars`: the `-wal`/`-shm`/`-journal` files of a database this walk SNAPSHOTS. They are
  // never carried as their own entries (the snapshot folds them in); the count keeps the family line
  // honest about the file decisions the walk made.
  return { carried: 0, identical: 0, prefix: 0, divergent: 0, replaced: 0, archived: 0, sidecars: 0 };
}

function totalsOf(families) {
  const totals = emptyCounters();
  for (const counters of families.values()) for (const field of Object.keys(totals)) totals[field] += counters[field];
  return totals;
}

// ---- the manifest's reason table ----------------------------------------------------------------

// The manifest's reason table (`file-classes.reasons.json`), read once. A build that ships no reason
// table yields `null`, and no name can then take the liveness exception by reason.
let cachedReasons;
function reasonsTable() {
  if (cachedReasons === undefined) {
    try {
      cachedReasons = JSON.parse(fs.readFileSync(path.join(__dirname, 'file-classes.reasons.json'), 'utf8'));
    } catch {
      cachedReasons = null; // HANDLE: a build without the reason table has no liveness-by-reason
    }
  }
  return cachedReasons;
}

// The manifest reason TEXT of one name in the `data` area: the named entry's reason, else the first
// `data` pattern's reason whose glob matches. Both spellings are tried -- the CURRENT one
// (`maps.mapName(name)`, what the committed/exported manifest is keyed by) and the name as it sits on
// disk -- so a manifest handed in as a test seam resolves the same way.
function livenessReason(name, classes, maps) {
  const reasons = reasonsTable();
  if (!reasons) return null;
  const table = reasons.data || {};
  const patternReasons = reasons.patterns || {};
  // A named entry's reason is `{ why, site }`; a pattern's is the `why` text itself.
  const text = (entry) => (typeof entry === 'string' ? entry : (entry && typeof entry.why === 'string' ? entry.why : null));
  const globMatch = filesModule().globMatch;
  for (const key of new Set([maps.mapName(name), name])) {
    const named = text(table[key]);
    if (named) return named;
    for (const pattern of (classes && classes.patterns) || []) {
      if (pattern.in && pattern.in !== 'data') continue;
      if (!globMatch(pattern.match, key)) continue;
      const fromPattern = text(patternReasons[pattern.match]);
      if (fromPattern) return fromPattern;
    }
  }
  return null;
}

// Is this top-level name one whose manifest SKIP reason is process liveness? Only a `skip`-class name
// can be: a name the manifest carries is carried, whatever its reason text says.
function isLivenessName(name, classes, maps) {
  const files = filesModule();
  const action = files.resolveAction(classes, 'data', name, maps);
  if (action === null) return false;
  if (files.actionKind(action) !== 'skip') return false;
  const reason = livenessReason(name, classes, maps);
  if (!reason) return false;
  return LIVENESS_REASON_RES.some((re) => re.test(reason));
}

// ---- (1) the pinned dir's top-level databases ----------------------------------------------------

// Moved out of files.js: plan the pinned data
// dir's TOP-LEVEL databases as their own `db` entries, writing to `<target>/data/<mapped name>` exactly
// like a database the default data dir holds, and EXCLUDE them from the parent's copy (`plan.excludes`)
// so they are never also byte-snapshotted.
//
// Two rules, both the ones the brain follows:
//   * a 0-byte file is NOT a database, so it is carried to `legacy-archive` rather than
//     migrated -- on either side of the pair;
//   * a name that is a NON-EMPTY database under BOTH `<srcRoot>/data` and the pinned dir: the PINNED
//     copy is the ACTIVE one (migrated as a `db` entry) and the `<home>/data` twin is ARCHIVED, with
//     its sidecars, under `<target>/legacy-archive/data-clash/data/<name>` (this used to be
//     a refusal; nothing refuses over a divergent pair any more).
//
// The walk is the pinned dir's TOP LEVEL, exactly the set the census reads (`census.js
// sourceDatabases` readdirs the pinned dirs and keeps `*.db` names): a database nested deeper is a
// `live-data/backups`-shaped archive member or a codex store, which the adopt walk carries as bytes.
function pinnedDataDirPlanOne({ dir, srcRoot, dstRoot, classes, maps, entries = [], fs: fsImpl = fs }) {
  const files = filesModule();
  const excludes = new Set();
  const extraEntries = [];
  const families = new Map();
  // The top-level names of the pinned dir that land ACTIVE at `<target>/data/<name>` (the path-map
  // pairs are built from exactly these: a pair exists only for what was adopted).
  const adopted = [];
  // `diverted`: the names whose `<home>/data` twin was KEPT (archived) -- reported on the run's own
  // divergent list, which the adoption walk writes (`extraDiverted`), so a database pair planned HERE
  // is named to the operator exactly like a byte pair planned there.
  const plan = { excludes, extraEntries, families, refusals: [], diverted: [], paths: { families: adopted, files: [] } };
  if (!dir) return plan;
  const resolved = path.resolve(dir);
  const defaultDir = path.join(srcRoot, DATA_DIR_NAME);
  const pinnedDirName = homeRelativeDirName(resolved, srcRoot);

  // What the plan already carries, so an entry another rule made (the brain lives here on a split
  // install: `brainPlan` plans it, the codex/sessions rules claim their own files) is never planned
  // twice.
  const bySrc = new Map();
  for (const entry of entries) {
    if (entry && typeof entry.src === 'string' && entry.src) bySrc.set(path.resolve(entry.src), entry);
  }
  const isDatabase = (file) => files.isRegularFileSync(file) && fsImpl.lstatSync(file).size > 0;
  const bump = (name, field, by = 1) => {
    const counters = families.get(name) || emptyCounters();
    counters[field] += by;
    families.set(name, counters);
  };

  for (const name of files.readdirIfExists(resolved).sort()) {
    const action = files.resolveAction(classes, 'data', name, maps);
    if (action === null) continue;
    if (files.actionKind(action) !== 'db') continue;
    const pinned = path.join(resolved, name);
    if (bySrc.has(path.resolve(pinned))) continue;
    const other = path.join(defaultDir, name);
    if (isDatabase(other)) {
      // THE DIVERGENT PAIR: the pinned copy is active, the `<home>/data` twin is ARCHIVED --
      // re-routed from the `db` entry the data-area walk planned for it, with its sidecars. Nothing is
      // dropped and nothing refuses.
      rerouteTwinToArchive({ twin: other, rel: name, dstRoot, excludes, extraEntries, bySrc, maps });
      plan.diverted.push(name);
      bump(name, 'divergent');
      bump(name, 'replaced');
      bump(name, 'archived');
    } else {
      // The default data dir holds the same name as a 0-byte leftover: it is not a database, so
      // the entry the data-area walk planned for it is ARCHIVED (never handed to the engine, which would
      // refuse a file that is not a database) -- exactly what brainPlan does with a carried leftover.
      const leftover = bySrc.get(path.resolve(other));
      if (leftover && files.actionKind(leftover.action) === 'db') {
        leftover.action = 'archive';
        leftover.dst = files.archiveDst(dstRoot, `${DATA_DIR_NAME}/${name}`, maps);
        leftover.carried = true;
      }
    }
    const dst = path.join(dstRoot, DATA_DIR_NAME, maps.mapName(name));
    // The pinned file itself: migrated when it is a database, archived when it is a 0-byte leftover.
    const isDb = isDatabase(pinned);
    extraEntries.push({ area: 'data', name, src: pinned, dst: isDb ? dst : files.archiveDst(dstRoot, `${pinnedDirName}/${name}`, maps), action: isDb ? 'db' : 'archive', carried: !isDb, pinnedDataDir: true });
    // Only a non-empty database is ADOPTED: a 0-byte leftover is archived, so its cells keep the brand
    // home rewrite and no pair is added for it.
    if (isDb) adopted.push(name);
    bump(name, 'carried');
    // The database and its `-wal`/`-shm`/`-journal`: out of the parent's copy.
    excludeMigratedDatabase(excludes, path.resolve(pinned));
  }
  return plan;
}

// EVERY pinned dir of one run, deduplicated and in order: the layout's `dataDir` AND its `brainDir`,
// each skipped when it IS the default `<home>/data` (the `areas` walk already planned exactly those
// files) or sits outside the legacy home. This is the SAME list `planPinnedDirAdoption` walks
// (`adoptDirs`), so the two halves of the pinned-dir plan can never disagree about which directories
// are pinned. The Memda pin need not be an env variable at all (`layout-source.js
// spawnRuleDataDir` reads it off the home's own files), and on that shape `brainDir` is the pinned dir
// -- so a top-level database under it must be MIGRATED, never byte-copied to a directory the new build
// does not read.
function pinnedDirsOf({ dataDir = null, brainDir = null, srcRoot } = {}) {
  if (!srcRoot) throw new Error('pinnedDirsOf: srcRoot is required');
  const defaultDir = path.resolve(path.join(srcRoot, DATA_DIR_NAME));
  const root = path.resolve(srcRoot);
  const out = [];
  for (const dir of [dataDir, brainDir]) {
    if (!dir) continue;
    const resolved = path.resolve(String(dir));
    if (resolved === defaultDir || !isInside(root, resolved)) continue;
    if (!out.includes(resolved)) out.push(resolved);
  }
  return out;
}

// The multi-directory entry point files.js uses: one `pinnedDataDirPlanOne` per pinned dir, merged into
// a single plan (excludes unioned, entries concatenated -- the second dir never re-plans a file the
// first already named -- families summed, path descriptors merged, refusals concatenated).
// Append every item of `items` to `target` in place. Spreading `items` into push() passes each item as a
// call argument, and V8 throws RangeError "Maximum call stack size exceeded" once that runs past about
// 100k items -- a large home's sessions plan does -- so the plan appends with a loop.
function appendAll(target, items) {
  for (const item of items) target.push(item);
  return target;
}

function pinnedDataDirPlan({ dataDir = null, brainDir = null, srcRoot, dstRoot, classes, maps, entries = [], fs: fsImpl = fs }) {
  const dirs = pinnedDirsOf({ dataDir, brainDir, srcRoot });
  const excludes = new Set();
  const extraEntries = [];
  const families = new Map();
  const refusals = [];
  const diverted = new Set();
  const familyPaths = new Set();
  let carried = entries;
  for (const dir of dirs) {
    const one = pinnedDataDirPlanOne({ dir, srcRoot, dstRoot, classes, maps, entries: carried, fs: fsImpl });
    for (const file of one.excludes) excludes.add(file);
    appendAll(extraEntries, one.extraEntries);
    appendAll(refusals, one.refusals);
    for (const name of one.diverted) diverted.add(name);
    for (const name of one.paths.families) familyPaths.add(name);
    for (const [name, counters] of one.families) {
      const into = families.get(name) || emptyCounters();
      for (const field of Object.keys(into)) into[field] += counters[field] || 0;
      families.set(name, into);
    }
    carried = carried.concat(one.extraEntries);
  }
  return { excludes, extraEntries, families, refusals, diverted: [...diverted].sort(), paths: { families: [...familyPaths].sort(), files: [] }, pinnedDirs: dirs };
}

// Re-route the `<home>/data` twin of a divergent database pair into the archive area: the main file and
// its sidecars. A sidecar may hold committed writes the main file does not hold yet, so archiving the
// main file alone would be an inconsistent snapshot; the whole set is archived byte for byte (files.js's
// own rule for the archive class).
function rerouteTwinToArchive({ twin, rel, dstRoot, excludes, extraEntries, bySrc, maps }) {
  const files = filesModule();
  const members = [twin, ...databaseSidecars(twin)].filter((file) => files.isRegularFileSync(file));
  for (const member of members) {
    const resolved = path.resolve(member);
    excludes.add(resolved);
    const relName = path.relative(path.dirname(twin), member).split(path.sep).join('/');
    const dst = clashArchiveDst(dstRoot, DATA_DIR_NAME, `${String(rel).split('/').slice(0, -1).join('/')}${String(rel).includes('/') ? '/' : ''}${relName}`, maps);
    const entry = bySrc.get(resolved);
    if (entry) {
      entry.action = 'archive';
      entry.dst = dst;
      entry.carried = true;
    } else {
      extraEntries.push({ area: 'data', name: relName, src: member, dst, action: 'archive', carried: true });
    }
  }
}

// The path-map DESCRIPTOR of the PINNED-DIRECTORY move, for the run's path map (maps.js). It FOLLOWS
// THE ADOPTION: an entry exists only for a path the plan actually carried to
// `<target>/data/<rel>`, never for the pinned directory as a whole.
//
// `paths` is the plan's own descriptor -- `{ families: [<top-level name>...], files: [<rel>...] }`, the
// top-level names whose WHOLE subtree was adopted plus the per-file relative paths of the families that
// were only partly adopted (a liveness name, a claimed sibling), which get per-FILE entries instead of a
// family-level one (a family entry would also rewrite the siblings that were archived, not adopted).
//
// The descriptor is `{ bases, entries }`, the shape maps.js `makePrefixGroupMap` turns into ONE matcher
// (never one RegExp per family/file -- the old per-entry list exhausted V8's regex code space on a real
// split-layout home): `bases` are the absolute and `~` source roots, each with its destination root, and
// each entry is `{ rel, dest: <mapped rel> }`, so the replacement is
// `<source home>/<legacy home dir>/live-data/<rel>` -> `<target home>/<current home dir>/data/<mapped
// rel>` in both spellings. The source is matched at a path boundary and the group is longest-first,
// exactly like the sessions pairs it follows, so `<...>/live-data-sessions` never matches and a shorter
// family prefix never swallows a longer sibling; the MORE SPECIFIC `live-data/sessions` pair
// (sessions-consolidate.js `sessionsPathPairs`) still wins because it is applied first.
function pinnedDirPathSpec({ fromHome, toHome, legacy = LEGACY, current = CURRENT, paths = null, mapName = null } = {}) {
  if (!fromHome || !toHome || !paths) return { bases: [], entries: [] };
  const map = typeof mapName === 'function' ? mapName : (name) => name;
  const trim = (p) => String(p).replace(/\/+$/, '');
  const sourceRoot = `${trim(fromHome)}/${legacy.homeDirName}/${LIVE_DATA_DIR_NAME}`;
  const targetRoot = `${trim(toHome)}/${current.homeDirName}/${DATA_DIR_NAME}`;
  const tildeSourceRoot = `~/${legacy.homeDirName}/${LIVE_DATA_DIR_NAME}`;
  const tildeTargetRoot = `~/${current.homeDirName}/${DATA_DIR_NAME}`;
  const entries = [];
  const add = (rel) => {
    if (typeof rel !== 'string' || !rel) return;
    entries.push({ rel, dest: rel.split('/').map((segment) => map(segment)).join('/') });
  };
  for (const family of paths.families || []) add(family);
  for (const file of paths.files || []) add(file);
  return {
    bases: [
      { root: sourceRoot, dest: targetRoot },
      { root: tildeSourceRoot, dest: tildeTargetRoot },
    ],
    entries,
  };
}

// The same descriptor, merged from the two halves of the pinned-dir plan (`pinnedDataDirPlan`'s
// top-level databases and `planPinnedDirAdoption`'s walk), deduplicated and sorted so two runs hold the
// same list. A name that appears in both halves is a family pair once.
function mergePinnedPaths(...lists) {
  const families = new Set();
  const files = new Set();
  for (const list of lists) {
    if (!list) continue;
    for (const name of list.families || []) families.add(name);
    for (const rel of list.files || []) files.add(rel);
  }
  return { families: [...families].sort(), files: [...files].sort() };
}

// ---- (2) the adoption walk ----------------------------------------------------------------------

// Every regular file under `dir` (never following a symlink), as `{ abs, rel, size, mode }` with `rel`
// relative to `root`, sorted so two runs plan the same entries. A directory this step cannot read
// contributes nothing, and the run is refused later anyway (plan-stage.js `unreadableSourceRefusals`).
const UNREADABLE_DIR_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR']);
function walkFiles(dir, root, out = [], fsImpl = fs) {
  let names;
  try {
    names = fsImpl.readdirSync(dir);
  } catch (error) {
    if (error && UNREADABLE_DIR_CODES.has(error.code)) return out; // HANDLE: see UNREADABLE_DIR_CODES
    throw error; // RETHROW: any other readdir failure must not be read as "nothing to carry"
  }
  for (const name of [...names].sort()) {
    const child = path.join(dir, name);
    let stat;
    try {
      stat = fsImpl.lstatSync(child);
    } catch {
      continue; // HANDLE: an entry that vanished between readdir and lstat is simply not planned
    }
    if (stat.isDirectory()) { walkFiles(child, root, out, fsImpl); continue; }
    if (!stat.isFile()) continue; // a link, socket or device is not a file to carry
    out.push({ abs: child, rel: path.relative(root, child).split(path.sep).join('/'), size: stat.size, mode: stat.mode });
  }
  return out;
}

// Did this file ARRIVE at or after `startMs`? The BIRTH time is the honest answer; a filesystem that
// reports none (birthtimeMs 0) falls back to the CHANGE time, which is never older than the creation.
// A file the run cannot stat is not counted as an arrival: the safe side is the refusal.
// The kernel stamps file times from its COARSE clock (one tick, up to ~10 ms), which can read BEHIND the
// fine `Date.now()` that took `startMs`: a file created a moment after the start could then be born
// "before" it and refuse the run as a hole. FS_CLOCK_SLACK_MS absorbs that lag only; a real
// hole predates the pass by far more, and a seam-named file is held to account regardless.
const FS_CLOCK_SLACK_MS = 50;
function arrivedAfter(file, startMs, fsImpl = fs) {
  let stat;
  try {
    stat = fsImpl.statSync(file);
  } catch {
    return false; // HANDLE: an entry that vanished between the walk and the stat is simply not an arrival
  }
  const born = Number(stat.birthtimeMs) || Number(stat.ctimeMs) || 0;
  return born >= startMs - FS_CLOCK_SLACK_MS;
}

// Does `file` name the sidecar of a database the plan ALREADY accounted for? (`x.sqlite-wal` beside a
// planned `x.sqlite`.) Such a sidecar is the live log of a database this run has decided about, so it is
// neither a new arrival nor a hole. A sidecar whose base is NOT accounted for belongs to a database that
// appeared whole while the plan ran, so it is an arrival like its base.
function sidecarOfAccountedDatabase(file, accounted, fsImpl = fs) {
  const base = sidecarBasePath(file);
  if (!base) return false;
  if (!accounted.has(path.resolve(base))) return false;
  return filesModule().isRegularFileSync(base) && hasSqliteMagic(base, fsImpl);
}

// Sidecar rule (see isSqliteSidecar), for the adoption walk: the `-wal`/`-shm`/`-journal` of a
// database the walk SNAPSHOTS is part of that snapshot, never a file of its own. It is ACCOUNTED for (the
// caller already added it), counted, and excluded from any parent copy -- exactly what copyDir does for a
// base it copies itself. Without this the sidecar rode the walk as its own `copy` entry and landed
// byte-for-byte beside the snapshotted base. Returns true when `file` was such a sidecar.
function foldSqliteSidecar({ file, name, added, excludes, bump, fsImpl = fs }) {
  if (!isSqliteSidecar(file.abs, fsImpl)) return false;
  const base = sidecarBasePath(file.abs);
  // A base this walk ARCHIVES is byte-copied (`copyEntry` never snapshots an archive), so its
  // log is not folded into anything -- the archived member keeps its exact bytes WITH its sidecar.
  // Carry the sidecar into the archive, beside the base, instead of dropping it.
  const archivedBase = added.find((entry) => entry.action === 'archive' && entry.src && path.resolve(entry.src) === path.resolve(base));
  if (archivedBase) {
    added.push({
      area: 'data',
      name: path.basename(file.abs),
      src: file.abs,
      dst: `${archivedBase.dst}${file.abs.slice(base.length)}`,
      action: 'archive',
      carried: true,
    });
  }
  excludes.add(path.resolve(file.abs));
  bump(name, 'sidecars');
  return true;
}

// The adoption GUARD's own walk: every regular file under the pinned dirs that the plan did
// not account for is either an ARRIVAL (born at or after `startMs`, carried by the next incremental
// pass) or a real hole (counted, refuses the run). A file in `forcedUnaccounted` is always a hole.
// `list` holds every kind, tagged, as home-relative paths for the operator's 0600 file.
//
// A `-wal`/`-shm`/`-journal` born beside a database the plan ALREADY accounted for is a
// sidecar, not an arrival -- it is the live log of a database the run decided about (`sidecarsDuringPlan`),
// and the next pass picks the base up whole, sidecars included. A sidecar whose base was NOT accounted for
// (a database that appeared whole while the plan ran) counts as an arrival like its base, so a new
// `x.sqlite` and its sidecars are never half-carried.
function guardWalk({ adoptDirs, accounted, forcedUnaccounted, srcRoot, startMs, fsImpl = fs }) {
  const out = { unaccounted: 0, arrivedDuringPlan: 0, sidecarsDuringPlan: 0, list: [] };
  for (const resolvedDir of adoptDirs) {
    for (const file of walkFiles(resolvedDir, resolvedDir, [], fsImpl)) {
      const abs = path.resolve(file.abs);
      if (accounted.has(abs)) continue;
      const rel = path.relative(path.resolve(srcRoot), abs).split(path.sep).join('/');
      if (sidecarOfAccountedDatabase(abs, accounted, fsImpl)) {
        out.sidecarsDuringPlan += 1;
        out.list.push(`sidecar ${rel}`);
        continue;
      }
      const arrived = !forcedUnaccounted.has(abs) && arrivedAfter(file.abs, startMs, fsImpl);
      out[arrived ? 'arrivedDuringPlan' : 'unaccounted'] += 1;
      out.list.push(`${arrived ? 'arrivedDuringPlan' : 'unaccounted'} ${rel}`);
    }
  }
  return out;
}

// The CLAIMED-FILE INDEX -- "is this pinned file already claimed by an earlier plan entry?".
//
// The OLD answer re-scanned ALL plan `entries` per file (cost = pinned files x plan entries, which was
// minutes of pure CPU on a real home). This builds the resolved entry `src` multiset ONCE and answers a
// query in O(depth) by walking the file's own ancestors-or-self up to (and including) its top-level name
// root. It is a Map, not a Set, because SEVERAL entries may share a `src` and `adoptOneFile` RE-POINTS a
// twin's entry (`twinEntry.src = file.abs`) DURING the walk: `addEntrySrc`/`removeEntrySrc` keep the
// count equal to re-reading `entries` on every call.
//
// The predicate for a file F (resolved) under top-level name root R (resolved): the old scan's condition
// is "some entry src S with (S === R or S inside R) AND (S === F or F inside S)". F comes from
// `filesUnder(dirPath, ...)`, so the two conditions together are exactly: some ANCESTOR-OR-SELF A of F,
// with A at or below R, is a resolved entry src. Walk A = F, dirname(A), ... up to and including R.
//
// The hit is RE-CHECKED against the old predicate (`isInside(root, A)` and `isInside(A, resolved)`), so a
// `..`-led path segment -- which the lexical walk might reach but the scan would reject -- answers exactly
// like the scan; the fallback below covers a file that is somehow NOT inside R at all.
//
// `scan` is a TEST SEAM: force the old per-file scan on every call, so a test can compare the two plans.
function createClaimIndex(entries, { scan = false } = {}) {
  const entrySrcCounts = new Map();
  const addEntrySrc = (src) => {
    const resolved = path.resolve(src);
    entrySrcCounts.set(resolved, (entrySrcCounts.get(resolved) || 0) + 1);
  };
  const removeEntrySrc = (src) => {
    const resolved = path.resolve(src);
    const count = entrySrcCounts.get(resolved) || 0;
    if (count <= 1) entrySrcCounts.delete(resolved);
    else entrySrcCounts.set(resolved, count - 1);
  };
  for (const entry of entries) {
    if (entry && typeof entry.src === 'string' && entry.src) addEntrySrc(entry.src);
  }
  // The OLD per-file scan, verbatim: the fallback (F not inside R) and the `scan` seam both use it.
  const claimedFileByScan = (resolved, root) => {
    for (const entry of entries) {
      if (!entry || typeof entry.src !== 'string' || !entry.src) continue;
      const src = path.resolve(entry.src);
      if (src !== root && !isInside(root, src)) continue;
      if (src === resolved || isInside(src, resolved)) return true;
    }
    return false;
  };
  // GUARD HOLE: an earlier mechanism covers exactly the files it NAMES -- the entry's
  // src IS the file, or the entry's src is a directory that contains it. A top-level name with ONE claimed
  // file is NOT "already planned": its other files are adopted like any unclaimed file.
  const claimedFile = (filePath, nameRoot) => {
    const resolved = path.resolve(filePath);
    const root = path.resolve(nameRoot);
    if (scan || !isInside(root, resolved)) return claimedFileByScan(resolved, root);
    for (let ancestor = resolved; ; ) {
      if (entrySrcCounts.has(ancestor)
        && (ancestor === root || isInside(root, ancestor))
        && (ancestor === resolved || isInside(ancestor, resolved))) return true;
      if (ancestor === root) return false;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return false;
      ancestor = parent;
    }
  };
  return { claimedFile, addEntrySrc, removeEntrySrc };
}

/**
 * Plan the adoption of every pinned data directory into `<target>/data`.
 *
 * @param {{ pinnedDirs?: string[], srcRoot: string, dstRoot: string, classes: object,
 *   maps: { mapName: function }, entries?: Array<{src?: string, dst?: string, action?: unknown}>,
 *   stagingDir?: string|null, seam?: object, fs?: object }} options
 *   `entries` is the plan so far (files.js `planFiles`): a top-level name of the pinned dir that an
 *   existing entry names, or that contains one, is ALREADY PLANNED by an earlier mechanism and is not
 *   adopted (its files are accounted for, not carried twice). `stagingDir` is the run's private staging
 *   child the divergent and unaccounted lists are written into. `seam` is a TEST SEAM only:
 *   `{ unaccount: string[] }` names absolute source paths the guard must hold to account (the refusal a
 *   broken plan would produce) even when their birth time would otherwise read as an arrival -- a
 *   fixture writes its files microseconds before the plan, so the clock alone cannot prove them older;
 *   `{ startMs: number }` REPLACES the pass-start instant the arrival rule compares against (a test
 *   makes the arrival unambiguous by handing a start well in the past); `{ between: function }` runs
 *   once between the adoption walk and the guard, so a test can create a file that "appears while the
 *   plan runs" (a live source) without a sleep; and `{ claimedFileScan: true }` forces the OLD
 *   per-file claim scan instead of the index, so a test can prove the two produce the SAME plan (the
 *   index is not a behaviour change).
 * @returns {{ entries: object[], excludes: Set<string>, families: Map<string, object>, totals: object,
 *   livenessNames: string[], accounted: Set<string>, unaccounted: number, arrivedDuringPlan: number,
 *   sidecarsDuringPlan: number, divertedPaths: string[], listPath: string|null, unaccountedListPath: string|null, refusals: string[] }}
 */
function planPinnedDirAdoption({
  pinnedDirs = [], srcRoot, dstRoot, classes, maps, entries = [], claimed = null, stagingDir = null, seam = null, protectedDirs = [], extraDiverted = [], fs: fsImpl = fs,
} = {}) {
  if (!srcRoot || !dstRoot) throw new Error('planPinnedDirAdoption: srcRoot and dstRoot are required');
  if (!maps || typeof maps.mapName !== 'function') throw new Error('planPinnedDirAdoption: maps.mapName is required');

  const added = [];
  const excludes = new Set();
  const families = new Map();
  const livenessNames = [];
  // `extraDiverted`: the divergent database pairs `pinnedDataDirPlan` planned for the dirs
  // THIS walk also covers -- it must not plan them twice, so its own loop never classifies them, and
  // they would otherwise be missing from the operator's divergent list.
  const divertedPaths = [...new Set((extraDiverted || []).filter(Boolean))];
  const accounted = new Set();
  // What the plan ACTUALLY carried to `<target>/data/<rel>`: the absolute source paths, and the two
  // lists the run's path map is built from (a family whose whole subtree was adopted, else per-file).
  const adoptedPaths = new Set();
  const adoptedFamilies = [];
  const adoptedFiles = [];
  const bump = (name, field, by = 1) => {
    const counters = families.get(name) || emptyCounters();
    counters[field] += by;
    families.set(name, counters);
  };

  // Every regular file under a top-level name of the pinned dir: the name itself when it is a FILE, its
  // whole subtree when it is a directory.
  const filesUnder = (target, root) => {
    const stat = lstatFile(target, fsImpl);
    if (stat) return [{ abs: target, rel: path.relative(root, target).split(path.sep).join('/'), size: stat.size, mode: stat.mode }];
    return walkFiles(target, root, [], fsImpl);
  };
  // The plan so far, keyed by absolute source path: a twin's own entry is re-pointed rather than
  // duplicated (see adoptOneFile).
  const entriesBySrc = new Map();
  for (const entry of entries) {
    if (entry && typeof entry.src === 'string' && entry.src) entriesBySrc.set(path.resolve(entry.src), entry);
  }
  // The CLAIMED-FILE INDEX, built ONCE here: see `createClaimIndex`. `addEntrySrc` /
  // `removeEntrySrc` keep it in step with `adoptOneFile`'s mid-walk re-point; the seam forces the old scan.
  const { claimedFile, addEntrySrc, removeEntrySrc } = createClaimIndex(entries, { scan: !!(seam && seam.claimedFileScan) });
  // A directory another module owns outright (a CODEX HOME: its credential files are never carried,
  // whatever class a directory has) is never adopted wholesale, not even when nothing inside it is yet
  // planned -- the rule beats "carry everything".
  const protectedSet = (protectedDirs || []).filter(Boolean).map((dir) => path.resolve(String(dir)));
  const claimsProtected = (dirPath) => protectedSet.some((dir) => isInside(path.resolve(dirPath), dir));

  const adoptDirs = [];
  for (const dir of pinnedDirs) {
    if (!dir) continue;
    const resolvedDir = path.resolve(dir);
    // Only a directory under the legacy home that is not the default data dir itself (whose files the
    // `areas` walk planned already).
    if (!isInside(path.resolve(srcRoot), resolvedDir)) continue;
    if (resolvedDir === path.resolve(path.join(srcRoot, DATA_DIR_NAME))) continue;
    if (!adoptDirs.includes(resolvedDir)) adoptDirs.push(resolvedDir);
  }

  // The instant the adoption pass starts: every file the guard later meets that was BORN at
  // or after it arrived WHILE the pass ran -- the walk below cannot have seen it -- and rides the next
  // incremental pass instead of refusing. Recorded BEFORE the walk, so a file that appears in a
  // directory the walk has already read is still an arrival rather than a hole (see the guard). The
  // seam may pin the instant instead (`startMs`), which a test needs: its own fixture files are written
  // microseconds before the plan, so only an explicitly earlier start proves an arrival apart from them.
  const adoptionStartMs = seam && Number.isFinite(seam.startMs) ? seam.startMs : Date.now();
  for (const resolvedDir of adoptDirs) {
    const sideTag = homeRelativeDirName(resolvedDir, srcRoot);
    for (const name of filesModule().readdirIfExists(resolvedDir).sort()) {
      const dirPath = path.join(resolvedDir, name);
      // A directory another module owns outright (a CODEX HOME) stays as it was: the whole subtree is
      // accounted for and NEVER carried, not even its unclaimed files -- the credential rule
      // beats "carry everything".
      if (claimsProtected(dirPath)) {
        for (const file of filesUnder(dirPath, resolvedDir)) accounted.add(path.resolve(file.abs));
        continue;
      }
      // The whole top-level name leaves the parent `live-data` copy: every file under it is decided
      // here (carried, archived, claimed by an earlier mechanism, or re-pointed), so leaving the copy to
      // recreate an empty directory tree under `<target>/live-data/` would be clutter the operator has
      // to read past.
      excludes.add(path.resolve(dirPath));
      // The LIVENESS exception: a pid file, lock, socket or the live-data shield marker is archived
      // whole (never dropped, never carried live into the new data dir).
      if (isLivenessName(name, classes, maps)) {
        livenessNames.push(`${sideTag}/${name}`);
        bump(name, 'archived');
        for (const file of filesUnder(dirPath, resolvedDir)) {
          accounted.add(path.resolve(file.abs));
          added.push({
            area: 'data',
            name: file.rel,
            src: file.abs,
            dst: path.join(dstRoot, archiveDirName(), ...sideTag.split('/').map((s) => maps.mapName(s)), ...file.rel.split('/').map((s) => maps.mapName(s))),
            action: 'archive',
            carried: true,
          });
          excludes.add(path.resolve(file.abs));
        }
        continue;
      }
      // Every other file of the name is decided ONE BY ONE: a file an earlier mechanism actually covers
      // is accounted for and carried by it (never twice), and every other file -- the siblings of a
      // partly-claimed name included -- goes through the adoption like any unclaimed file.
      const nameFiles = filesUnder(dirPath, resolvedDir);
      let adoptedHere = 0;
      for (const file of nameFiles) {
        accounted.add(path.resolve(file.abs));
        // A file an earlier mechanism NAMES is already handled by it: accounted for, never carried again.
        if (claimedFile(file.abs, dirPath)) continue;
        // A file an earlier mechanism EXCLUDED from every copy is already handled by it (a migrated
        // database's `-wal`/`-shm`/`-journal`, folded into the engine's snapshot): accounted for, never
        // carried again.
        if (claimed && claimed.has(path.resolve(file.abs))) continue;
        if (foldSqliteSidecar({ file, name, added, excludes, bump, fsImpl })) continue;
        if (adoptOneFile({ file, sideTag, srcRoot, dstRoot, maps, fsImpl, bump, added, excludes, entriesBySrc, addEntrySrc, removeEntrySrc, divertedPaths, adoptedPaths })) adoptedHere += 1;
        // The brain's write-audit log rides the copy AND gets its own archived copy (see BRAIN_WAL_RE).
        if (BRAIN_WAL_RE.test(path.basename(file.abs))) {
          added.push({
            area: 'data',
            name: `${file.rel} (archived copy)`,
            src: file.abs,
            dst: path.join(dstRoot, archiveDirName(), ...sideTag.split('/').map((s) => maps.mapName(s)), ...file.rel.split('/').map((s) => maps.mapName(s))),
            action: 'archive',
            carried: true,
          });
          bump(file.rel.split('/')[0], 'archived');
        }
      }
      // The path pairs of this name follow what was ACTUALLY adopted: ONE family pair
      // when the whole subtree went to `<target>/data/<name>`, per-FILE pairs for the files of a name
      // that was only partly adopted (a claimed sibling, a liveness/archived one). A name whose files
      // were all claimed or archived gets no pair at all: its cells keep the brand home rewrite,
      // exactly as for `live-data/backups` (the manifest's own archive class).
      if (nameFiles.length > 0 && adoptedHere === nameFiles.length) {
        adoptedFamilies.push(name);
      } else {
        for (const file of nameFiles) if (adoptedPaths.has(path.resolve(file.abs))) adoptedFiles.push(file.rel);
      }
    }
  }

  // The GUARD: every regular file under every pinned dir must be accounted for as carried,
  // identical-dropped (its twin carried), archived, or planned by an earlier mechanism.
  //
  // A LIVE source: the walk below re-reads the directory AFTER the adoption loop, so on a
  // source the service is still writing, a file created in between is not in `accounted` -- but it is
  // not a broken plan either. The pass
  // START instant (`adoptionStartMs`, recorded before the walk) separates the two: a file whose BIRTH
  // time (its change time when the filesystem reports no birth time) is at or after it arrived WHILE the
  // pass ran and is carried by the next incremental pass; anything older is a real hole and still
  // refuses the run.
  // A file the seam NAMED is held to account whatever its birth time says: the seam simulates a plan that
  // FORGOT the file, and such a file is old by definition (a fixture's own files are written
  // microseconds before the plan, so the clock alone cannot separate them from a real arrival).
  const forcedUnaccounted = new Set(
    (seam && Array.isArray(seam.unaccount) ? seam.unaccount : []).map((file) => path.resolve(file)),
  );
  for (const file of forcedUnaccounted) accounted.delete(file);
  // The seam for "a file appears between the adoption walk and the guard": the callback CREATES it (a
  // real file, with a real birth time), so the live-source case is exercised without a sleep.
  if (seam && typeof seam.between === 'function') seam.between(adoptDirs);
  const { unaccounted, arrivedDuringPlan, sidecarsDuringPlan, list: unaccountedList } = guardWalk({ adoptDirs, accounted, forcedUnaccounted, srcRoot, startMs: adoptionStartMs, fsImpl });
  const refusals = unaccounted
    ? [`refusing: ${unaccounted} file(s) under the pinned data ${adoptDirs.length === 1 ? 'directory' : 'directories'} are not accounted for by the plan`]
    : [];
  // The unaccounted list, for the operator: both kinds, tagged, written into the run's private staging
  // root when the caller gave one (0600 inside 0700) -- names only there, counts only in the summary.
  const unaccountedListPath = unaccountedList.length && typeof stagingDir === 'string' && stagingDir
    ? writeClashList(stagingDir, unaccountedList, fsImpl, UNACCOUNTED_LIST_NAME)
    : null;
  // The divergent list, for the operator: written into the run's private staging root when the caller
  // gave one (0600 inside 0700), and returned on the plan either way. Counts only in the summary.
  divertedPaths.sort();
  const listPath = divertedPaths.length && typeof stagingDir === 'string' && stagingDir
    ? writeClashList(stagingDir, divertedPaths, fsImpl, CLASH_LIST_NAME)
    : null;
  return {
    entries: added,
    excludes,
    families,
    totals: totalsOf(families),
    livenessNames: [...livenessNames].sort(),
    accounted,
    unaccounted,
    arrivedDuringPlan,
    sidecarsDuringPlan,
    divertedPaths,
    listPath,
    unaccountedListPath,
    refusals,
    // What was actually carried to `<target>/data/<rel>`, for the run's path-map pairs.
    paths: mergePinnedPaths({ families: adoptedFamilies, files: adoptedFiles }),
  };
}

// One pinned file's decision, by its relation to the `<home>/data/<rel>` twin (the same streamed
// relation sessions-consolidate.js computes for transcripts):
//   * no twin     -> carried;
//   * identical   -> one copy kept (the pinned one), counted;
//   * line-prefix -> the longer carried, the shorter archived under `data-clash/<side>/<rel>`;
//   * divergent   -> the pinned copy ACTIVE at `<target>/data/<rel>`; the twin archived (or, in a
//                    dual-writer family, kept beside it as `<name>.from-data`). Nothing refuses.
//
// Returns true when the PINNED bytes now live at `<target>/data/<rel>` (the run's path map is built
// from exactly these files: a pinned file that was archived -- the shorter copy of a prefix pair, a
// liveness name -- is NOT adopted and its cells keep the brand home rewrite).
function adoptOneFile({ file, sideTag, srcRoot, dstRoot, maps, fsImpl, bump, added, excludes, entriesBySrc, addEntrySrc = null, removeEntrySrc = null, divertedPaths, adoptedPaths = null }) {
  const family = file.rel.split('/')[0];
  const dst = path.join(dstRoot, DATA_DIR_NAME, ...file.rel.split('/').map((segment) => maps.mapName(segment)));
  const twin = path.join(srcRoot, DATA_DIR_NAME, file.rel);
  // The `<home>/data` twin's OWN plan entry, when it has one (a top-level `db` entry, a transform, a
  // nested entry): re-pointing it keeps the class the twin already had (the engine migrates a `db`
  // entry) and makes the destination written exactly ONCE.
  const twinEntry = entriesBySrc ? entriesBySrc.get(path.resolve(twin)) || null : null;
  const carryPinned = () => {
    bump(family, 'carried');
    excludes.add(path.resolve(file.abs));
    if (adoptedPaths) adoptedPaths.add(path.resolve(file.abs));
    if (twinEntry) {
      // Keep the claimed-file index in step with the re-point: the twin's OLD resolved src loses this
      // entry and the pinned file's resolved src gains it, so a later `claimedFile` sees exactly what
      // re-reading `entries` would (both callbacks are the index's own, passed from the caller).
      if (removeEntrySrc) removeEntrySrc(twinEntry.src);
      twinEntry.src = file.abs;
      if (addEntrySrc) addEntrySrc(twinEntry.src);
      twinEntry.name = file.rel;
      twinEntry.dst = dst;
      twinEntry.adoptedFrom = path.resolve(twin);
    } else {
      added.push({ area: 'data', name: path.basename(file.abs), src: file.abs, dst, action: 'copy' });
    }
  };
  const twinStat = lstatFile(twin, fsImpl);
  if (!twinStat) {
    carryPinned();
    return true;
  }
  const pinnedFirst = file.size <= twinStat.size;
  const shorter = pinnedFirst ? { src: file.abs, size: file.size } : { src: twin, size: twinStat.size };
  const longer = pinnedFirst ? { src: twin, size: twinStat.size } : { src: file.abs, size: file.size };
  const relation = fileRelation(shorter, longer, fsImpl);

  if (relation === 'identical') {
    // One copy kept: the pinned one is carried (its bytes are the twin's bytes), the twin is dropped
    // from the plan -- nothing is lost, both names resolve to the same destination.
    carryPinned();
    bump(family, 'identical');
    excludes.add(path.resolve(twin));
    return true;
  }
  if (relation === 'prefix') {
    // The longer copy is the one that carries the history; the shorter is an older stub, archived out
    // of the way. Which of the two is longer decides which one keeps the destination.
    bump(family, 'prefix');
    bump(family, 'archived');
    if (pinnedFirst) {
      // The pinned copy is the shorter one: the twin's own data-area entry keeps the destination and
      // the pinned copy's bytes survive in the archive.
      added.push({ area: 'data', name: path.basename(file.abs), src: file.abs, dst: clashArchiveDst(dstRoot, sideTag, file.rel, maps), action: 'archive', carried: true });
      excludes.add(path.resolve(file.abs));
      return false;
    }
    carryPinned();
    added.push({ area: 'data', name: path.basename(twin), src: twin, dst: clashArchiveDst(dstRoot, DATA_DIR_NAME, file.rel, maps), action: 'archive', carried: true });
    excludes.add(path.resolve(twin));
    return true;
  }
  // DIVERGENT: both copies are kept.
  bump(family, 'divergent');
  divertedPaths.push(file.rel);
  carryPinned();
  if (KEPT_BOTH_FAMILIES.has(family)) {
    // The twin stays BESIDE the pinned copy under a clash name that records its source.
    const clashRel = `${file.rel}${KEPT_BOTH_SUFFIX}`;
    added.push({
      area: 'data', name: path.basename(clashRel), src: twin, dst: path.join(dstRoot, DATA_DIR_NAME, ...clashRel.split('/').map((segment) => maps.mapName(segment))), action: 'copy',
    });
    excludes.add(path.resolve(twin));
    bump(family, 'carried');
  } else {
    added.push({ area: 'data', name: path.basename(twin), src: twin, dst: clashArchiveDst(dstRoot, DATA_DIR_NAME, file.rel, maps), action: 'archive', carried: true });
    excludes.add(path.resolve(twin));
    bump(family, 'replaced');
    bump(family, 'archived');
  }
  return true;
}

function lstatFile(file, fsImpl) {
  try {
    const stat = fsImpl.lstatSync(file);
    return stat.isFile() ? stat : null;
  } catch {
    return null; // HANDLE: no twin at all
  }
}

// ---- (3) the count lines ------------------------------------------------------------------------

// The run summary's count lines: ONE LINE PER FAMILY (a top-level name under the pinned dir) plus the
// summary line. Printed ALWAYS (a dry run and an apply alike, all-zeros included), counts only, never a
// file name. The summary's `divergent=` counts the pairs where BOTH copies were kept (the general rule
// archives the twin; the dual-writer rule keeps it beside the pinned copy) and `replaced=` the subset
// whose `<home>/data` twin was archived under `legacy-archive/data-clash/data/`.
function formatPinnedDirAdopt(result) {
  const adopt = result && result.files && result.files.pinnedDirAdopt;
  if (!adopt) return [];
  const lines = [];
  const families = adopt.families || {};
  for (const name of Object.keys(families).sort()) {
    const c = families[name] || {};
    lines.push(`  live-data ${name}: carried=${c.carried || 0} identical=${c.identical || 0} prefix=${c.prefix || 0} divergent=${c.divergent || 0} archived=${c.archived || 0}`);
  }
  const t = adopt.totals || {};
  lines.push(`  live-data adopted: carried=${t.carried || 0} identical=${t.identical || 0} prefix=${t.prefix || 0} replaced=${t.replaced || 0} divergent=${t.divergent || 0}`);
  return lines;
}

module.exports = {
  planPinnedDirAdoption,
  createClaimIndex,
  pinnedDataDirPlan,
  pinnedDirsOf,
  pinnedDirPathSpec,
  mergePinnedPaths,
  formatPinnedDirAdopt,
  homeRelativeDirName,
  databaseSidecars,
  excludeMigratedDatabase,
  sidecarBasePath,
  isSqliteSidecar,
  clashArchiveDst,
  isLivenessName,
  livenessReason,
  walkFiles,
  arrivedAfter,
  FS_CLOCK_SLACK_MS,
  totalsOf,
  DATABASE_SIDECAR_SUFFIXES,
  KEPT_BOTH_FAMILIES,
  KEPT_BOTH_SUFFIX,
  LIVENESS_REASON_RES,
  CLASH_LIST_NAME,
  UNACCOUNTED_LIST_NAME,
  DATA_CLASH_DIR,
  DATA_DIR_NAME,
  LIVE_DATA_DIR_NAME,
  archiveDirName,
};
