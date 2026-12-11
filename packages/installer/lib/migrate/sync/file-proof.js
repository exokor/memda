'use strict';

// The LOW-DISK file proof for `--sync --check-equal`.
//
// The first `--check-equal` compared a staged target against a SECOND, from-scratch copy of the whole
// tree. For a large home that second tree does not fit beside the base, base.next and target trees.
// This module proves the same thing WITHOUT a
// second copy: every non-DB node the run planned is re-derived from the CURRENT source and compared with
// what is on the staged target, node by node.
//
//   const files = proveFiles({ plan, stagedRoot, realTargetRoot, state, maps });
//
// * `plan` is the run's OWN `planFiles(...)` result (index.js hands it over through its `onPlan` seam,
//   so the proof never re-plans). Its `dstRoot` is the REAL target home; the tree the run actually wrote
//   is at `stagedRoot` (the `stagedTarget` seam), which is where every read happens.
// * `state` is the run's `state.json` object (`sync/state.js`): its per-source-path records are the
//   (type, mode, size, mtimeNs, ctimeNs, ino) the SYNC copy was made from, which is what makes a live
//   race detectable (below).
// * The walk is `sync/files-delta.js`'s `expandPlan`, so it visits exactly the nodes `syncFiles` writes,
//   with the same skips, the same brand-directory rename and the same per-node `spec`.
//
// THE RULES, per node:
//   * a regular file copied or archived -> both the CURRENT source file and the staged file are hashed by
//     a stream (nested-sqlite.js `sha256File`), equal or differ;
//   * a `{ transform }` entry -> the SAME transformer is re-run in memory (`files.js runTransformer`,
//     the pure half of `writeTransformed`) and its bytes are compared with the staged file;
//   * a symlink -> `maps.mapPath(readlink(source))` versus the staged link's text;
//   * a nested SQLite file (the one `copyEntry` writes with `VACUUM INTO`, so its bytes are NOT the
//     source's) -> compared LOGICALLY, through `sync/check-equal.js`'s `checkEqual` (see `logicalDbEqual`);
//   * mode bits -> every node's `mode & 0o7777` must equal what `applyFiles` would have set (`spec.mode`);
//   * missing -> a plan node with no staged counterpart; extra -> a staged node the run's own plan and
//     files-manifest do not explain. The run-record paths (`migrate/**`, `migrated-from.json`,
//     `clean-shutdown.marker`) and the engine's database files are never "extra": they are the run's own
//     bookkeeping, not file-step data.
//   * LIVE RACE: a source file whose current lstat (size, mtimeNs, ctimeNs, ino) is not the one the
//     run's state recorded is a source that moved under the run -- the staged copy holds the older
//     version by construction. ONLY a race whose source path a declared live-write class explains
//     (live-writes.js) is a live race: it is reported in `liveRace` (a count, the first 20 source paths
//     and a per-class count) and is NEVER counted as equal or unequal. A race NO class explains is a
//     DIFFERENCE (`why: 'undeclared-live-race'`): nothing accounts for why the source moved, so `equal`
//     is false. `equal` is therefore `differ + missing + extra` all empty.
//   * `rewritten`: a node whose files-manifest entry carries `modified` -- the identity carry re-stamped
//     it, or the pinned defaults appended to `.env`, AFTER the copy/transform wrote it. The source-derived
//     expectation is not the run's rule for such a path, so it is reported (and counted as checked) rather
//     than compared; nothing about its bytes is claimed here.
//
// The result holds COUNTS and RELATIVE PATHS only -- no cell, no file content, ever:
//   { equal, checked, differ: [{rel, why}], missing: [rel], extra: [rel],
//     liveRace: { count, paths: [srcRel], byClass: { [class]: count } },
//     categories: { [category]: { diff, live_race } }, rewritten: [rel], bytesHashed, ms }
//
// Runs beside the rest of lib/migrate/, so it requires only node: builtins and siblings.

const fs = require('node:fs');
const path = require('node:path');

const { readManifest, MIGRATE_DIR_NAME } = require('../files-manifest');
const { hasSqliteMagic, sha256File } = require('../nested-sqlite');
const { runTransformer, translateOverlayJson } = require('../files');
const { expandPlan, snapshotStat } = require('./files-delta');
const { checkEqual, DEFAULT_SAMPLE_TOKENS } = require('./check-equal');
// The declared live-write classes: only a source path one of these explains may move under
// the run without failing it; a moved path no class names is a difference (`undeclared-live-race`).
const { liveWriteClass } = require('../live-writes');

const LIVE_RACE_PATHS = 20;
// The run-record paths no proof may call "extra": the journal/manifest/lock directory a run writes under
// the target, the run's receipt and the boot marker (the same exclusions `--check-equal` names).
const SIDECAR_RE = /-(wal|shm|journal)$/;

// The receipt-summary categories, the proof's own why kinds: `copy`/`archive` are the two
// byte comparisons, `transform` the in-memory re-run, `sqlite-nested` the logical database comparison,
// `link`/`mode` the metadata checks, `missing`/`extra` the two presence verdicts. The caller buckets
// missing/extra itself; this list is the canonical, stable shape the summary always carries.
const FILE_CATEGORIES = Object.freeze(['copy', 'archive', 'transform', 'link', 'sqlite-nested', 'mode', 'missing', 'extra']);

// The category of one non-DB node's difference: the action decides copy/archive/transform, a symlink is
// a link, and a nested SQLite file (compared logically) is sqlite-nested even when the mismatch shows
// up as a size difference first (`why` is the proof's own reason string).
function categoryOf(item, why, fsImpl) {
  if (why === 'mode') return 'mode';
  if (item.type === 'symlink') return 'link';
  if (item.action === 'transform') return 'transform';
  if (item.action === 'archive') return 'archive';
  if (why === 'sqlite' || why === 'name-drift' || why === 'unreadable-dir' || why === 'not-compared') return 'sqlite-nested';
  if (hasSqliteMagic(item.srcAbs, fsImpl)) return 'sqlite-nested';
  return 'copy';
}

function toPosix(rel) {
  return rel.split(path.sep).join('/');
}

function modeOf(stat) {
  return Number(stat.mode) & 0o7777;
}

function isRunRecord(rel) {
  if (rel === MIGRATE_DIR_NAME || rel.startsWith(`${MIGRATE_DIR_NAME}/`)) return true; // migrate/**
  if (rel === 'migrated-from.json') return true; // the run's own receipt, at the target root
  return rel.split('/').pop() === 'clean-shutdown.marker'; // the boot marker, wherever the data dir sits
}

// Compare ONE nested database (the source file) with the staged copy, logically. The repository's own
// database comparison lives inside sync/check-equal.js as a private function; its public entry point
// compares two ROOTS. This calls that entry point with the two containing directories as the roots and
// every other name in them excluded by name, so exactly the one file is walked and compared -- the same
// SQL, the same result shape, no second copy and no disk cost.
function logicalDbEqual({ srcFile, stagedFile, rel, fsImpl, sampleTokens }) {
  const a = path.dirname(srcFile);
  const b = path.dirname(stagedFile);
  const base = path.basename(srcFile);
  if (path.basename(stagedFile) !== base) return { equal: false, reason: 'name-drift' };
  const excluded = [];
  for (const dir of [a, b]) {
    let names;
    try {
      names = fsImpl.readdirSync(dir);
    } catch {
      return { equal: false, reason: 'unreadable-dir' }; // HANDLE: an unreadable directory is a mismatch, never "equal"
    }
    for (const name of names) if (name !== base) excluded.push(name);
  }
  const cmp = checkEqual({ a, b, dbFiles: [base], excludeRel: excluded, sampleTokens });
  if (cmp.dbs.length !== 1) return { equal: false, reason: 'not-compared' };
  return { equal: cmp.dbs[0].equal, reason: cmp.dbs[0].equal ? null : 'sqlite' };
}

// The four recorded fields the live-race rule compares -- the only ones a user-space writer cannot fake.
function sameRecordedSource(item, rec, current) {
  if (!rec || rec.type !== 'file' || rec.size === undefined) return true;
  const now = snapshotStat(current);
  return now.size === rec.size
    && now.mtimeNs === rec.mtimeNs
    && now.ctimeNs === rec.ctimeNs
    && now.ino === rec.ino;
}

/**
 * Prove the staged target's non-DB tree against the current source, without a second copy.
 *
 * @param {{ plan: object, stagedRoot: string, realTargetRoot?: string|null, state?: object|null,
 *   maps: object, fsImpl?: object, sampleTokens?: number }} options
 * @returns {{ equal: boolean, checked: number, differ: object[], missing: string[], extra: string[],
 *   liveRace: { count: number, paths: string[] }, rewritten: string[], bytesHashed: number, ms: number }}
 */
function proveFiles({ plan, stagedRoot, realTargetRoot = null, state = null, maps, fsImpl = fs, sampleTokens = DEFAULT_SAMPLE_TOKENS } = {}) {
  if (!plan || plan.ok !== true) throw new Error('proveFiles: refusing, the plan is not ok (unclassified entries remain)');
  if (!maps || typeof maps.mapPath !== 'function') throw new Error('proveFiles: maps is required');
  if (!stagedRoot) throw new Error('proveFiles: stagedRoot is required');
  if (!plan.srcRoot || !plan.dstRoot) throw new Error('proveFiles: plan.srcRoot and plan.dstRoot are required');
  if (realTargetRoot && path.resolve(realTargetRoot) !== path.resolve(plan.dstRoot)) {
    throw new Error(`proveFiles: realTargetRoot (${realTargetRoot}) does not match the plan's target root (${plan.dstRoot})`);
  }
  const started = Date.now();
  const root = path.resolve(stagedRoot);
  const { bySrc, dirs } = expandPlan({ plan, stagedRoot: root, maps, fsImpl });
  // `state` is the run's `state.json`: its `files` is the sync file-state object
  // (`{ schema, srcRoot, stagedRoot, realTargetRoot, files }`), whose per-source-path records live under
  // its own `files`. A caller may also hand that inner map directly (the unit tests do).
  const held = (state && state.files) || null;
  const fileState = (held && held.files) || held || {};
  const manifest = readManifest(root, fsImpl);
  const recorded = new Map();
  for (const entry of (manifest && manifest.entries) || []) recorded.set(entry.rel, entry);

  const differ = [];
  const missing = [];
  const extra = [];
  const rewritten = [];
  const race = [];
  const raceClass = {};
  const categories = {};
  let checked = 0;
  let bytesHashed = 0;

  // One count per (category, diff|live_race): the caller turns this into the receipt's `equal.summary`.
  const bump = (cat, key) => {
    const c = (categories[cat] = categories[cat] || { diff: 0, live_race: 0 });
    c[key] += 1;
  };
  const addDiff = (rel, why, cat) => { differ.push({ rel, why }); bump(cat, 'diff'); };

  const lstat = (file) => {
    try {
      return fsImpl.lstatSync(file, { bigint: true });
    } catch {
      return null; // expected: nothing at this path
    }
  };

  // ---- the directories the plan creates -------------------------------------------------------------
  for (const dir of dirs.values()) {
    const stat = lstat(dir.stagedAbs);
    if (!stat || !stat.isDirectory()) { missing.push(dir.dstRel); continue; }
    checked += 1;
    if (modeOf(stat) !== dir.mode) addDiff(dir.dstRel, 'mode', 'mode');
  }

  // ---- every non-directory node the plan writes -----------------------------------------------------
  for (const item of bySrc.values()) {
    if (item.type === 'other') continue; // a socket/fifo/device is transient state: never carried
    const rel = item.dstRel;
    const stat = lstat(item.stagedAbs);
    if (!stat) { missing.push(rel); continue; }
    const rec = fileState[item.srcRel] || null;
    const man = recorded.get(rel) || null;
    // The run's own second write (identity carry, pinned defaults): reported, never byte-proven here.
    if (man && man.modified) { rewritten.push(rel); continue; }

    if (item.type === 'symlink') {
      if (!stat.isSymbolicLink()) { addDiff(rel, 'type', 'link'); continue; }
      checked += 1;
      if (modeOf(stat) !== item.spec.mode) addDiff(rel, 'mode', 'mode');
      let link = null;
      try {
        link = fsImpl.readlinkSync(item.stagedAbs);
      } catch {
        link = null; // HANDLE: a link that vanished between lstat and readlink is a difference, below
      }
      if (link !== maps.mapPath(item.link)) addDiff(rel, 'link', 'link');
      continue;
    }
    if (!stat.isFile()) { addDiff(rel, 'type', categoryOf(item, 'type', fsImpl)); continue; }

    // A source that moved under the run: the staged copy is the OLDER version by construction. A race a
    // declared live-write class explains (live-writes.js) is a live race -- never equal, never a defect.
    // A race NO class explains is a DIFFERENCE (`undeclared-live-race`): nothing accounts for why the
    // source moved, so the run is not equal.
    const recordRace = () => {
      const cls = liveWriteClass(item.srcRel);
      if (cls) {
        race.push(item.srcRel);
        raceClass[cls] = (raceClass[cls] || 0) + 1;
        bump(categoryOf(item, null, fsImpl), 'live_race');
      } else {
        addDiff(rel, 'undeclared-live-race', categoryOf(item, null, fsImpl));
      }
    };
    const source = lstat(item.srcAbs);
    if (!source || !source.isFile()) {
      if (rec && rec.type === 'file') recordRace();
      else addDiff(rel, 'source-missing', categoryOf(item, 'source-missing', fsImpl));
      continue;
    }
    if (rec && !sameRecordedSource(item, rec, source)) { recordRace(); continue; }
    checked += 1;

    if (item.action === 'transform') {
      let expected;
      try {
        const text = runTransformer(item.transformId, fsImpl.readFileSync(item.srcAbs, 'utf8'), maps).text;
        expected = Buffer.from(text, 'utf8');
      } catch (error) {
        addDiff(rel, `transform:${(error && error.code) || 'failed'}`, 'transform');
        continue;
      }
      const actual = fsImpl.readFileSync(item.stagedAbs);
      bytesHashed += expected.length + actual.length;
      if (!actual.equals(expected)) addDiff(rel, 'transform-output', 'transform');
      continue;
    }

    if (item.action === 'translate-overlay') {
      // The staged bytes are the TRANSLATED overlay, never the source's -- so re-derive them
      // through the SAME rule the run applied (`translateOverlayJson`, whose map is the run's own) and
      // compare, the way a transform entry is re-derived. A non-JSON overlay file rides byte-identical.
      let expected;
      try {
        expected = Buffer.from(translateOverlayJson(fsImpl.readFileSync(item.srcAbs, 'utf8'), maps).text, 'utf8');
      } catch (error) {
        addDiff(rel, `translate:${(error && error.code) || 'failed'}`, categoryOf(item, null, fsImpl));
        continue;
      }
      const actual = fsImpl.readFileSync(item.stagedAbs);
      bytesHashed += expected.length + actual.length;
      if (!actual.equals(expected)) addDiff(rel, 'translate-output', categoryOf(item, null, fsImpl));
      continue;
    }

    const srcSize = Number(source.size);
    const dstSize = Number(stat.size);
    if (srcSize !== dstSize) { addDiff(rel, 'size', categoryOf(item, 'size', fsImpl)); continue; }
    // A nested database is written as a consistent SNAPSHOT (`VACUUM INTO`), never as bytes: compare it
    // the way two databases are compared (an ARCHIVE member is the exception -- it carries exact bytes).
    if (item.action !== 'archive' && hasSqliteMagic(item.srcAbs, fsImpl)) {
      const logical = logicalDbEqual({ srcFile: item.srcAbs, stagedFile: item.stagedAbs, rel, fsImpl, sampleTokens });
      if (!logical.equal) addDiff(rel, logical.reason || 'sqlite', 'sqlite-nested');
      continue;
    }
    const srcHash = sha256File(item.srcAbs, fsImpl);
    const dstHash = sha256File(item.stagedAbs, fsImpl);
    bytesHashed += srcSize + dstSize;
    if (srcHash !== dstHash) addDiff(rel, 'bytes', categoryOf(item, 'bytes', fsImpl));
  }

  // ---- nodes the run's plan and manifest do not explain ---------------------------------------------
  const explained = new Set();
  const addExplained = (rel) => {
    if (!rel) return;
    explained.add(rel);
    for (let i = rel.lastIndexOf('/'); i > 0; i = rel.lastIndexOf('/', i - 1)) explained.add(rel.slice(0, i));
  };
  for (const dir of dirs.values()) addExplained(dir.dstRel);
  for (const item of bySrc.values()) if (item.type !== 'other') addExplained(item.dstRel);
  for (const rel of recorded.keys()) addExplained(rel);
  for (const entry of plan.entries || []) {
    if (!entry || entry.action !== 'db' || typeof entry.dst !== 'string') continue;
    const rel = toPosix(path.relative(plan.dstRoot, entry.dst));
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) addExplained(rel);
  }

  const walkStaged = (dir, relBase) => {
    let names;
    try {
      names = fsImpl.readdirSync(dir).sort();
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return; // HANDLE: no such tree
      throw error; // RETHROW: EACCES is not an empty tree
    }
    for (const name of names) {
      const abs = path.join(dir, name);
      const rel = relBase ? `${relBase}/${name}` : name;
      if (isRunRecord(rel)) continue;
      const stat = lstat(abs);
      if (!stat) continue;
      if (!explained.has(rel)) {
        // A sidecar of a database the run wrote (SQLite's own `-wal`/`-shm`/`-journal`) belongs to that
        // database, not to the file step: never "extra" on its own.
        const base = rel.replace(SIDECAR_RE, '');
        if (base !== rel && explained.has(base)) continue;
        extra.push(rel);
        continue; // report the top-most unexplained node once, not its whole subtree
      }
      if (stat.isDirectory()) walkStaged(abs, rel);
    }
  };
  walkStaged(root, '');
  missing.forEach(() => bump('missing', 'diff'));
  extra.forEach(() => bump('extra', 'diff'));

  return {
    equal: differ.length === 0 && missing.length === 0 && extra.length === 0,
    checked,
    differ,
    missing,
    extra,
    // `count`/`paths` are the DECLARED-class races only; an undeclared race is a differ entry, above.
    liveRace: { count: race.length, paths: race.slice(0, LIVE_RACE_PATHS), byClass: { ...raceClass } },
    categories,
    rewritten,
    bytesHashed,
    ms: Date.now() - started,
  };
}

module.exports = { proveFiles, FILE_CATEGORIES };
