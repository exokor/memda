'use strict';

// The CARRIED-PATH guard (the verify step's file-existence backstop).
//
// A migrated install is orphaned when a database cell still NAMES a transcript that the file step did
// not write under that name: the first boot then re-creates a stub under the name it reads and the
// real transcript is never seen again. verify.js proves the CELLS; verify-files proves the manifest
// entries. Neither asks the question that closes the loop -- "the file this migrated cell names, does
// it exist?" -- because verify.js never touches the filesystem tree and verify-files never reads a
// cell. This module asks exactly that, once, after the file step:
//
//   (a) every value a `path`-class column holds that lies UNDER THE SOURCE HOME (the run's `--from`)
//       must name a file that EXISTS in the target after apply, under the same name. A value whose
//       file did not exist in the SOURCE either is not this run's doing and is counted apart
//       (`absent_in_source`) instead of refusing. A value OUTSIDE the source home belongs to another
//       machine's home (a synced box keeps the paths its own Mac wrote) and this machine cannot know
//       whether that machine migrated: it is counted as `foreign` and NEVER checked and NEVER refused.
//       A value whose file the FILE PLAN never promised to carry AT THAT PATH -- it is a skipped entry
//       or lies under a skipped directory, or it is a `rebuild` entry (the install builds its own), or
//       no plan entry covers it at all (a path the walk deliberately does not descend, a link it never
//       follows) -- is counted as `skipped_in_plan` and NEVER refuses: this guard only holds the run to
//       what the run itself set out to carry. A value under an `archive` entry is CARRIED, but to
//       `<target>/legacy-archive/...`, so it is checked at that destination instead and
//       counted as `archived`; a value whose SOURCE file was already gone is counted `absent_in_source`
//       there too, and only a source file that existed yet is missing from its own archive refuses.
//   (b) every source file whose NAME carries a carried session id (the span maps.js holds names with,
//       `sessionIdRe`) must exist in the target under exactly that name: the id is an identity the
//       rest of the product looks up by name (packages/shared/session-id.js), so a data move that renames the
//       file orphans it even when the cells were carried.
//
// Refusals name the table.column and a COUNT, never the path (`carried_path_missing` /
// `carried_name_missing`); the run's own count line is `carried_paths checked=<n> foreign=<n>
// missing=<n> absent_in_source=<n> skipped_in_plan=<n> archived=<n>` (`archived` is appended last, so
// a reader parsing the line from the left keeps working). One more field rides at the very END, only
// when non-zero: ` appeared_after_census=<n>`, the cells whose SOURCE file the run's own files manifest
// never recorded AND whose source mtime is at/after the census -- a file created AFTER the file census
// (a live service wrote it while this pass ran), which the copy could not have carried (see
// `carriedSources`/`censusAt`). A source the census could have seen is an orphan and still refuses.
//
// A non-zero `skipped_in_plan` is BROKEN DOWN so "no data loss" is something the operator reads
// rather than assumes: the count line is followed, when the bucket is non-zero, by one
// `carried_paths skipped_in_plan by_dir: <dir>=<n> ... [ (uncovered)=<n> (link)=<n> ]` line naming the
// skip-CLASS DIRECTORY each counted cell sits under, relative to its area home (`codex`,
// `session-hosts`, `logs`, ...: a plan entry name, never a file name and never a stored value), plus
// the two cases no directory names -- `(uncovered)` for a cell no plan entry covers at all and
// `(link)` for a file reached only through a link the walk never descends. Directories with a zero
// count are omitted (the plan classes dozens of them); the two synthetic buckets are always printed so
// a reader can tell "no uncovered, no link" from "not looked at".
//
// It gets its inputs as DATA (the source and target homes, the run's column manifest, the per-database
// entries and the file plan) and reads the TARGET databases only: the source is never opened, so no
// `-wal`/`-shm` is ever created under `--from`. The one rule it shares with the maps is
// the id span itself (maps.js `sessionIdRe`), so the "is this name carried?" question has ONE answer in
// this tree.

const fs = require('node:fs');
const path = require('node:path');

const { LEGACY, CURRENT } = require('../brand');
const { sessionIdRe } = require('./maps');
const { openReadOnly } = require('./nested-sqlite');
// The ONE-SESSIONS-DIRECTORY rule (sessions-consolidate.js): which source directories a target-side
// `sessions/` path can have come from. This module asks it rather than restating it, so the move and
// the guard that checks it cannot drift apart.
const { sessionsSourceCandidates, formatSessionsConsolidated } = require('./sessions-consolidate');

// The two refusal codes this guard can raise, both human-readable in the run's refusal list.
const CARRIED_PATH_MISSING = 'carried_path_missing';
const CARRIED_NAME_MISSING = 'carried_name_missing';

// The two buckets a skipped cell falls into when no skip-class DIRECTORY names it. The parentheses
// keep them from ever colliding with a real directory name, and they are always printed (at 0 when
// empty) so the breakdown says "none of these" rather than going silent.
const UNCOVERED = '(uncovered)';
const LINK = '(link)';
// The data area's own name, the anchor a data-area skip class is reported relative to
// (`packages/installer/lib/migrate/files.js` DATA_DIR_NAME).
const DATA_DIR_NAME = 'data';
// The pinned directory the adoption reads from, under the legacy home (pinned-dir-adopt.js).
const LIVE_DATA_DIR_NAME = 'live-data';

// The guard never prints a path: a refusal names the table.column (or nothing) and a count. `archived`
// is APPENDED last (an entry the run carried to `legacy-archive/`, checked at that destination), so a
// reader parsing the line from the left keeps working. `appeared_after_census` rides at the very end,
// and ONLY when non-zero, so a clean run's line is byte-identical to what it has always been.
function formatCounts(counts) {
  const base = `carried_paths checked=${counts.checked} foreign=${counts.foreign} missing=${counts.missing} absent_in_source=${counts.absentInSource} skipped_in_plan=${counts.skippedInPlan} archived=${counts.archived || 0}`;
  return counts.appearedAfterCensus ? `${base} appeared_after_census=${counts.appearedAfterCensus}` : base;
}

// The `skipped_in_plan` breakdown, as the one line that follows the count line, or null when there is
// nothing to break down. Names are DIRECTORIES only; the two synthetic buckets close the line.
function formatSkippedByDir(byDir) {
  if (!byDir || typeof byDir !== 'object') return null;
  const parts = Object.keys(byDir).map((dir) => `${dir}=${byDir[dir]}`);
  if (!parts.length) return null;
  return `carried_paths skipped_in_plan by_dir: ${parts.join(' ')}`;
}

// The human summary lines, read off the run's result (`filesVerify.carriedPaths`). No counts object (a
// resumed run whose verify-files step never ran, a caller that did not ask for the guard) means no line.
// The by_dir line rides a non-zero `skipped_in_plan` only (`checkCarriedPaths` attaches `skippedByDir`
// exactly then), so the common clean run keeps its single line.
//
// The ONE-SESSIONS-DIRECTORY line rides here too (`sessions consolidated: moved=...`, from
// sessions-consolidate.js, read off `result.files.sessions`): it is the same "what this run carried
// where" accounting, and it prints from the one call site the summary already has for this block, so no
// file outside the feature's own set gains a line.
function formatCarriedPaths(result) {
  const lines = [];
  const counts = result && result.filesVerify && result.filesVerify.carriedPaths;
  if (counts) {
    lines.push(`  ${formatCounts(counts)}`);
    const byDir = formatSkippedByDir(counts.skippedByDir);
    if (byDir) lines.push(`  ${byDir}`);
  }
  lines.push(...formatSessionsConsolidated(result));
  return lines;
}

// The PHYSICAL target home a run wrote its tree into, read off the run's OWN database decisions: each
// `dbs` entry carries the absolute target path the run wrote (`index.js`:
// `path.join(<target home>/data, mappedName)`), so that path's grandparent is the home. Only a `<...>/data/`
// entry is trusted; with none -- or a plain (non-staged) run, whose target home IS the final home -- the
// final home stands. This is what makes a STAGED run (`migrate --sync`, and its `--apply --from-staged`
// switch, whose verify-files step runs over the staged tree before the rename) check its carried paths at
// `<stage>/target/<current home dir>`, the tree it actually produced, instead of the final home that does
// not exist until the switch. It is the same absolute path the run handed the transform step, never a
// second guess at where the bytes went.
function physicalTargetHome(dbs, dstRoot) {
  for (const db of dbs || []) {
    if (!db || typeof db.dstPath !== 'string' || !db.dstPath) continue;
    const dataDir = path.dirname(path.resolve(db.dstPath));
    if (path.basename(dataDir) !== DATA_DIR_NAME) continue;
    return path.dirname(dataDir);
  }
  return dstRoot;
}

// A target path the run rewrote to the FINAL home, re-pointed at the PHYSICAL home it wrote: only the
// `<final home>` prefix moves (to the staged target root), so the relative part the maps wrote is kept
// exactly. A non-staged run (the two roots equal), a string outside the final home (a foreign machine's
// home) and a non-string are returned unchanged.
function atPhysicalHome(target, dstRoot, physicalRoot) {
  if (typeof target !== 'string' || physicalRoot === dstRoot) return target;
  if (target === dstRoot) return physicalRoot;
  if (target.startsWith(`${dstRoot}${path.sep}`) || target.startsWith(`${dstRoot}/`)) {
    return physicalRoot + target.slice(dstRoot.length);
  }
  return target;
}

// A path cell that is NOT under the run's own home pairs: it belongs to another machine (`foreign`).
// Two spellings count as "ours": the absolute `<toHome>/<current home dir>` the run writes, and the
// `~/<current home dir>` form, whose `~` is the run's own home.
//
// The SOURCE side of the pair is not always the same relative path under the source home: the
// ONE-SESSIONS-DIRECTORY move (sessions-consolidate.js) writes a transcript carried under
// `<source home>/live-data/sessions/**` or `<source home>/data/sessions/**` at
// `<target home>/sessions/<its relative path>`, so a cell that names the moved file spells a target
// path whose source is one of three directories. The candidate whose file the plan CARRIES wins (that
// is the twin whose bytes are at the destination), then the natural reading, then any other candidate
// that holds a file; when none holds one, the plain home-prefix reading stands and the cell is counted
// `absent_in_source` rather than refused, exactly as before.
function sourceFileFor(root, rest, fsImpl, intends = null, adopted = null) {
  const natural = path.join(root, rest);
  const candidates = sessionsSourceCandidates(root, rest) || pinnedDirSourceCandidates(root, rest, adopted);
  if (!candidates) return natural;
  const holds = candidates.filter((candidate) => exists(fsImpl, candidate));
  if (!holds.length) return natural;
  if (typeof intends === 'function') {
    const carried = holds.find((candidate) => intends(candidate));
    if (carried) return carried;
  }
  return holds[0];
}

// The PINNED-DIRECTORY rule (pinned-dir-adopt.js): the file step CARRIES
// `<source home>/live-data/<rel>` to `<target home>/data/<rel>`, so a target-side `/data/<rel>` path may
// have come from `<source home>/data/<rel>` (the natural reading) or from the pinned dir (the adopted
// one). The second candidate is offered ONLY for a rel the plan really adopted (`adopted`): the
// pinned directory used to be rewritten wholesale, which made a `/data/<rel>` cell whose file the
// adoption did not move -- a flat home's stray `live-data/`, a manifest-archived `live-data/backups`, a
// liveness name -- read as if it came from the pinned dir. `srcRoot` is the source `<home>` itself.
function pinnedDirSourceCandidates(srcRoot, rest, adopted = null) {
  if (typeof rest !== 'string' || !rest.startsWith(`/${DATA_DIR_NAME}/`)) return null;
  const tail = rest.slice(DATA_DIR_NAME.length + 2);
  const candidates = [path.join(path.resolve(srcRoot), DATA_DIR_NAME, tail)];
  if (adopted && adopted.has(tail)) candidates.push(path.join(path.resolve(srcRoot), LIVE_DATA_DIR_NAME, tail));
  return candidates;
}

// The rels the plan CARRIED out of the pinned dir into `<target>/data`: one entry per adopted file, read
// off the plan itself (`src` under `<srcRoot>/live-data/`, `dst` under `<dstRoot>/data/`) -- the same
// decision the file step made, never a second guess. Keys are `/`-joined relative paths.
function adoptedPinnedFiles(fileEntries, { srcRoot, dstRoot }) {
  const liveRoot = path.join(path.resolve(srcRoot), LIVE_DATA_DIR_NAME);
  const dataRoot = path.join(path.resolve(dstRoot), DATA_DIR_NAME);
  const adopted = new Set();
  for (const entry of fileEntries || []) {
    if (!entry || typeof entry.src !== 'string' || !entry.src) continue;
    if (typeof entry.dst !== 'string' || !entry.dst) continue;
    const src = path.resolve(entry.src);
    const dst = path.resolve(entry.dst);
    if (!src.startsWith(`${liveRoot}${path.sep}`) || !dst.startsWith(`${dataRoot}${path.sep}`)) continue;
    adopted.add(path.relative(liveRoot, src).split(path.sep).join('/'));
  }
  return adopted;
}

// The run's ARCHIVE entries (`files.js` ARCHIVE_DIR_NAME / `archiveDst`), as the
// `<entry.dst root> -> <entry.src root>` pairs the reverse lookup below needs. Read off the plan itself
// (`src`/`dst`), the same decision the file step made, never a second guess.
function archivedRoots(fileEntries) {
  const out = [];
  for (const entry of fileEntries || []) {
    if (!entry || !isArchive(entry.action)) continue;
    if (typeof entry.src !== 'string' || !entry.src) continue;
    if (typeof entry.dst !== 'string' || !entry.dst) continue;
    out.push({ src: path.resolve(entry.src), dst: path.resolve(entry.dst) });
  }
  // Longest destination first, so a nested archive entry is reached before the entry that holds it.
  return out.sort((a, b) => b.dst.length - a.dst.length);
}

// The ARCHIVE entry a value sits under, as `{ src, dst }`: the source file the entry carried
// (`<entry.src>/<rest under the entry>`) and the entry's own destination root. null when the value names
// no archived entry.
//
// The engine writes such a cell at `<entry.dst>/<rest>` (maps.js `setArchivePaths`, from the same plan),
// so its source is `<entry.src>/<that same rest>`. Without this lookup the value would be read as
// `<source home>/legacy-archive/...`, a path no source home holds, and a sound archived cell would be
// counted `absent_in_source` instead of `archived` (and a broken one would not refuse).
function archivedSourceFor(target, archives) {
  for (const item of archives || []) {
    if (target !== item.dst && !target.startsWith(`${item.dst}${path.sep}`)) continue;
    return { src: path.join(item.src, path.relative(item.dst, target)), dst: item.dst };
  }
  return null;
}

// The file step renames a brand-named DIRECTORY inside a copied tree (files/parts/02-is-inside.js
// `childName`) and maps.js `brandDirStage` renames the same segment in the cell, so a target-side `rest`
// spelled with the CURRENT slug (or `__<slug>__`) came from the LEGACY spelling. Tried only when the
// natural reading holds no file, so a source that really holds the current name is still read as is.
function withLegacyBrandDirs(root, rest, fsImpl, resolve, legacy, current) {
  const natural = resolve(rest);
  if (!legacy || !current || legacy.stateDirId === current.stateDirId || exists(fsImpl, natural)) return natural;
  const back = new Map([[current.stateDirId, legacy.stateDirId], [`__${current.stateDirId}__`, `__${legacy.stateDirId}__`]]);
  const segments = rest.split('/');
  let changed = false;
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (back.has(segments[i])) { segments[i] = back.get(segments[i]); changed = true; }
  }
  if (!changed) return natural;
  const legacyReading = resolve(segments.join('/'));
  return exists(fsImpl, legacyReading) ? legacyReading : natural;
}

// The plan's RENAMED written entries (index.js `archivePathDescriptors` installs the same pairs into the
// path map): `<entry.dst>/<rest>` came from `<entry.src>/<rest>`. Only a BRAND rename counts (same depth,
// a sessions or pinned-dir move has its own reading); kept as a dst -> src Map so a cell costs O(depth).
function renamedRoots(fileEntries, { srcRoot, dstRoot }) {
  const out = new Map();
  for (const entry of fileEntries || []) {
    if (!entry || isArchive(entry.action) || isSkip(entry.action) || isRebuild(entry.action)) continue;
    if (typeof entry.src !== 'string' || !entry.src || typeof entry.dst !== 'string' || !entry.dst) continue;
    const src = path.resolve(entry.src);
    const dst = path.resolve(entry.dst);
    const rel = path.relative(path.resolve(srcRoot), src);
    const dstRel = path.relative(path.resolve(dstRoot), dst);
    if (rel === dstRel || rel.startsWith('..') || dstRel.startsWith('..')) continue;
    if (rel.split(path.sep).length !== dstRel.split(path.sep).length) continue;
    out.set(dst, src);
  }
  return out;
}

function renamedSourceFor(target, renamed) {
  if (!renamed || !renamed.size) return null;
  for (let dir = target; ; dir = path.dirname(dir)) {
    const src = renamed.get(dir);
    if (src) return dir === target ? src : path.join(src, path.relative(dir, target));
    if (path.dirname(dir) === dir) return null;
  }
}

function sourceFor(value, { srcRoot, dstRoot, physicalRoot = null, fromHome, toHome, legacy, current, fs: fsImpl = fs, intends = null, adopted = null, archives = null, renamed = null }) {
  if (typeof value !== 'string' || !value) return null;
  const isUnder = (text, root) => text === root || text.startsWith(`${root}${path.sep}`) || text.startsWith(`${root}/`);
  // Every target path here names the FINAL home the run rewrote the cell to; `atPhysicalHome` moves it
  // onto the tree the run actually wrote (the staged target root under `--sync`/`--from-staged`), and is
  // the identity for a plain run, so only the staged case is affected.
  const at = (target) => atPhysicalHome(target, dstRoot, physicalRoot || dstRoot);
  if (isUnder(value, dstRoot)) {
    const rest = value.slice(dstRoot.length);
    const archived = archivedSourceFor(value, archives);
    const renamedSrc = archived ? null : renamedSourceFor(value, renamed);
    if (renamedSrc) return { target: at(value), source: renamedSrc, archive: null };
    return { target: at(value), source: archived ? archived.src : withLegacyBrandDirs(srcRoot, rest, fsImpl, (r) => sourceFileFor(srcRoot, r, fsImpl, intends, adopted), legacy, current), archive: archived };
  }
  const tildeDst = `~/${current.homeDirName}`;
  if (isUnder(value, tildeDst)) {
    const rest = value.slice(tildeDst.length);
    // The archive lookup reads the FINAL-home spelling (the plan's `dst` roots are spelled there); only
    // the path this pair CHECKS is moved onto the physical tree.
    const finalTarget = path.join(toHome, `${current.homeDirName}${rest}`);
    const archived = archivedSourceFor(finalTarget, archives);
    const renamedSrc = archived ? null : renamedSourceFor(finalTarget, renamed);
    if (renamedSrc) return { target: at(finalTarget), source: renamedSrc, archive: null };
    return {
      target: at(finalTarget),
      source: archived ? archived.src : withLegacyBrandDirs(null, rest, fsImpl, (r) => sourceFileFor(path.join(fromHome, legacy.homeDirName), r, fsImpl, intends, adopted), legacy, current),
      archive: archived,
    };
  }
  return null;
}

function isSkip(action) {
  if (action === 'skip') return true;
  return Boolean(action && typeof action === 'object' && action.skip === true);
}

// `rebuild`: the new install builds this entry itself (its own `bin`, `bundles`, `notarized-node`,
// its own plugin dir), so nothing under it is carried TO THE SAME PATH -- a cell under one is not an
// orphan, and it is counted `skipped_in_plan` exactly like a `skip`-class entry (files.js:1203-1205
// writes nothing for it).
function isRebuild(action) {
  return action === 'rebuild';
}

// `archive`: the entry is carried, but to a DIFFERENT path -- `<target>/legacy-archive/<its
// source-relative path>`, never to the same relative name (files.js:45, :55-58, :410-412,
// :1209-1216). A cell under one is therefore judged AT THAT DESTINATION, not at the source-shaped
// target path; this module re-derives nothing, it reads the plan entry's own `dst` (the plan is the
// one that decides where an archive lands) and falls back to counting-without-checking when an entry
// carries none.
function isArchive(action) {
  return action === 'archive';
}

// `file` is `root` itself or lies under it (a plan entry is a FILE for a glob/manifest match and a
// DIRECTORY for a top-level home/data name, and in both readings everything underneath rides it).
function under(root, file) {
  return file === root || file.startsWith(`${root}${path.sep}`);
}

// The DIRECTORY a skip- or rebuild-class entry is reported under: the entry's own name relative to its
// AREA home (`<source home>` for a home entry, `<source home>/data` for a data entry), so
// `data/codex` reports as `codex` and a home `logs` as `logs`. A skip-class FILE (a `*.log`/`*.pid`
// pattern, a nested `data/keys/provider.key`) reports as the directory that holds it -- never the
// file's own name, which is what keeps a file name out of the line. A file sitting directly in an area
// root reports the synthetic `(home)`/`(data)`.
function skipDirName(root, { srcRoot, dataDir, fs: fsImpl }) {
  const inData = Boolean(dataDir) && (root === dataDir || root.startsWith(`${dataDir}${path.sep}`));
  const areaRoot = inData ? dataDir : srcRoot;
  const rel = path.relative(areaRoot, root).split(path.sep).join('/');
  const fallback = inData ? '(data)' : '(home)';
  let isDir = true;
  try {
    isDir = fsImpl.lstatSync(root).isDirectory();
  } catch {
    // HANDLE: an entry that vanished is read as the file it was planned as, so its parent directory
    // is the name reported -- a directory name either way, and this path never refuses the run.
    isDir = false;
  }
  if (isDir) return rel || fallback;
  const cut = rel.lastIndexOf('/');
  return cut > 0 ? rel.slice(0, cut) : fallback;
}

// The file plan's own carry decision, as THREE root sets of absolute SOURCE paths:
//   * `carried`  -- entries the run set out to write AT THE SAME RELATIVE PATH: copy, transform,
//                   rename, and the databases the engine migrates itself;
//   * `skipped`  -- entries it deliberately does not carry at all: a `skip`-class file or directory
//                   (and every file inside a skipped directory) and a `rebuild` entry (the install
//                   builds its own). Each root carries the directory NAME it is reported under
//                   (`skipDirName`), so a counted cell is attributed without ever printing its value;
//   * `archived` -- entries carried to `<target>/legacy-archive/<its source-relative path>` instead.
//                   The destination is read from the entry's own `dst` (files.js decides it,
//                   brand-mapping each segment of the source-relative path); an entry with no `dst` is
//                   still counted, just not checked.
// `intends(file)` is what tells a genuine orphan from a file this guard must not judge: with no plan
// data at all nothing is provably intended, so nothing under the source home can refuse (the
// conservative reading -- the run is only held to what it promised, and index.js always passes the
// real plan).
function planCarry(entries, ctx) {
  const carried = [];
  const skipped = [];
  const archived = [];
  for (const entry of entries || []) {
    if (!entry || typeof entry.src !== 'string' || !entry.src) continue;
    const root = path.resolve(entry.src);
    if (isSkip(entry.action) || isRebuild(entry.action)) {
      skipped.push({ root, dir: skipDirName(root, ctx) });
    } else if (isArchive(entry.action)) {
      archived.push({ root, dst: typeof entry.dst === 'string' && entry.dst ? path.resolve(entry.dst) : null });
    } else {
      carried.push({ root });
    }
  }
  const rootOf = (roots, file) => roots.find((item) => under(item.root, file)) || null;
  return {
    carriedRoot: (file) => {
      const hit = rootOf(carried, file);
      return hit ? hit.root : null;
    },
    skippedRoot: (file) => rootOf(skipped, file),
    archivedEntry: (file) => rootOf(archived, file),
    intends: (file) => rootOf(skipped, file) === null && rootOf(carried, file) !== null,
  };
}

// Every directory between a carried file and the entry root that carried it is a real directory: the
// walk never descends a SYMLINK (`files.js` lstat-first rule), so a file reached through one is not
// carried whatever its parent entry says. Only consulted when the target is missing -- the one case
// where the answer decides between a refusal and a count.
function reachedThroughRealDirs(fsImpl, file, root) {
  let dir = path.dirname(file);
  while (dir !== root && dir.startsWith(`${root}${path.sep}`)) {
    let stat;
    try {
      stat = fsImpl.lstatSync(dir);
    } catch {
      return false; // HANDLE: an unreadable directory is not one the walk descended
    }
    if (!stat.isDirectory()) return false;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return true;
}

function exists(fsImpl, file) {
  try {
    return fsImpl.existsSync(file);
  } catch {
    // HANDLE: an unreadable path is reported as absent; the refusal (or the count) is the same, and a
    // stat failure must never escape as a crash mid-verify.
    return false;
  }
}

// The `path`-class columns of one migrated database, read from the TARGET the run just wrote. A table
// or column the target does not hold is not this guard's business (verify.js names a missing table);
// anything unexpected here is skipped rather than thrown.
function pathColumnsOf(dstPath, spec) {
  const tables = (spec && spec.tables) || {};
  const found = [];
  let db;
  try {
    db = openReadOnly(dstPath, { file: dstPath, operation: 'carried-path-guard' });
  } catch {
    return found; // HANDLE: an unreadable migrated database is verify.js's refusal, not this guard's
  }
  try {
    for (const [table, decl] of Object.entries(tables)) {
      if (!decl || typeof decl !== 'object' || decl === 'derived') continue;
      for (const [column, cls] of Object.entries(decl)) {
        if (cls !== 'path') continue;
        let rows;
        try {
          rows = db.prepare(`SELECT "${String(column).replace(/"/g, '""')}" AS v FROM "${String(table).replace(/"/g, '""')}"`).all();
        } catch {
          continue; // HANDLE: a table the target did not carry (or a generated column) names no file here
        }
        for (const row of rows) if (typeof row.v === 'string' && row.v) found.push({ table, column, value: row.v });
      }
    }
  } finally {
    db.close();
  }
  return found;
}

/**
 * The carried-path check.
 *
 * @param {{ fromHome: string, toHome: string, brand?: { legacy: object, current: object },
 *   dbs?: Array<{ file: string, target: string, dstPath: string, classes?: object }>,
 *   classes?: object, fileEntries?: Array<{ src?: string, dst?: string, action?: unknown }>,
 *   fs?: object }} options
 *   `dbs` are the run's own database decisions (the source name, the CURRENT name and the absolute
 *   target path), each with the column manifest it was migrated through (a plugin database carries its
 *   own); `classes` is the run's manifest for the databases that do not. `fileEntries` is the file
 *   plan: whatever names a file carries, the target must hold under the same name, and a cell naming a
 *   file the plan does not carry is counted `skippedInPlan` rather than refused. `carriedSources` (a
 *   Set of absolute source paths the run's files manifest recorded) and `censusAt` (the ms instant the
 *   file census began) are OPTIONAL and BOTH required to count rather than refuse: a cell whose source
 *   the plan intends, whose target is missing, whose source the manifest never recorded, AND whose
 *   source mtime is at/after `censusAt` names a file that appeared after the census (a live service
 *   wrote it mid-pass) -- a copy entry records no `src`, so the TIME is what tells that apart from an
 *   orphan the copy wrote under a different name, which the census could have seen and which still
 *   refuses (as does a stat failure, or a missing/non-finite `censusAt`). Such a cell is counted
 *   `appearedAfterCensus` rather than refused (this key rides `counts` only when it is non-zero).
 *   Omitted (or null), the pre-existing rule holds exactly.
 * @returns {{ ok: boolean, code: string|null, counts: object, refusals: string[], line: string }}
 */
function checkCarriedPaths({
  fromHome,
  toHome,
  brand = { legacy: LEGACY, current: CURRENT },
  dbs = [],
  classes = null,
  fileEntries = [],
  fs: fsImpl = fs,
  carriedSources = null,
  censusAt = null,
} = {}) {
  const counts = { checked: 0, foreign: 0, missing: 0, absentInSource: 0, skippedInPlan: 0 };
  const missingColumns = new Set();
  const refusals = [];
  const legacy = brand.legacy || LEGACY;
  const current = brand.current || CURRENT;
  const srcRoot = path.join(fromHome, legacy.homeDirName);
  const dstRoot = path.join(toHome, current.homeDirName);
  // The tree the run WROTE: the final home for a plain `--apply`, `<stage>/target/<current home dir>` for
  // a staged run (`--sync` and its `--from-staged` switch), read off the run's own absolute target paths.
  // Every cell the run rewrote names the FINAL home (maps.js), so a staged run's carried paths would
  // otherwise be looked for in a home that does not exist until the switch -- and be refused.
  const physicalRoot = physicalTargetHome(dbs, dstRoot);
  // The pinned dir is a SECOND source of a target-side `/data/<rel>` cell, but only for the files the
  // plan actually carried out of it.
  const adopted = adoptedPinnedFiles(fileEntries, { srcRoot, dstRoot });
  // The archive entries' own destination roots, so a cell the engine wrote at the archive
  // destination is resolved back to the file the entry carried (see `archivedSourceFor`).
  const archives = archivedRoots(fileEntries);
  const homes = { srcRoot, dstRoot, physicalRoot, fromHome, toHome, legacy, current, fs: fsImpl, adopted, archives, renamed: renamedRoots(fileEntries, { srcRoot, dstRoot }) };
  // The `skipped_in_plan` breakdown by skip-class directory (plus the two synthetic buckets). Counts
  // only, and directory names only, so it can be printed and JSON'd without naming a file or a cell.
  const skippedByDir = Object.create(null);
  const bump = (dir) => { skippedByDir[dir] = (skippedByDir[dir] || 0) + 1; };
  const carry = planCarry(fileEntries, { srcRoot, dataDir: path.join(srcRoot, DATA_DIR_NAME), fs: fsImpl });
  // A one-name-three-directories cell is judged against the twin the plan CARRIES (the one whose bytes
  // are at the destination), never against a twin the consolidation dropped or archived.
  homes.intends = carry.intends;

  let missingNames = 0;
  if (fromHome && toHome) {
    for (const entry of dbs) {
      const spec = entry.classes || classes;
      for (const cell of pathColumnsOf(entry.dstPath, spec && spec.dbs ? spec.dbs[entry.target] : null)) {
        const pair = sourceFor(cell.value, homes);
        if (!pair) {
          counts.foreign += 1;
          continue;
        }
        // The value the engine wrote at an ARCHIVE DESTINATION (maps.js
        // `setArchivePaths`) is judged THERE, by the entry's own root -- the same destination the run
        // wrote, whether or not the file it was rewritten from still exists in the source. Present at
        // the destination -> `archived`; absent -> a real `missing`, the same refusal as any other
        // promised-but-gone file.
        if (pair.archive) {
          // Present at the archive destination -> `archived`. A destination that is absent for a cell
          // whose SOURCE file was ALREADY GONE (e.g. a dangling `<home>/experiments/<name>` cwd/project
          // path, `experiments` being an `archive` home class) is the same "not this run's doing" case as
          // every other class: the source never held it, so it is counted `absent_in_source`, never
          // refused. Only a source file that EXISTED yet did not reach its own archive destination refuses.
          if (exists(fsImpl, pair.target)) {
            counts.archived = (counts.archived || 0) + 1;
            continue;
          }
          if (!exists(fsImpl, pair.source)) {
            counts.absentInSource += 1;
            continue;
          }
          counts.missing += 1;
          missingColumns.add(`${cell.table}.${cell.column}`);
          continue;
        }
        if (!exists(fsImpl, pair.source)) {
          counts.absentInSource += 1;
          continue;
        }
        // An `archive` entry: the file WAS carried, to `<target>/legacy-archive/<its source-relative
        // path>` (the entry's own `dst`, brand-mapped by the plan) -- so it is judged there, never at
        // the source-shaped target path, which is a place this class of entry deliberately does not
        // write. Present at the archive destination -> `archived`; absent there (with the source file
        // present) -> a real `missing`, the same refusal as any other promised-but-gone file. An entry
        // whose plan carries no `dst` is counted without being checked. (A value the run rewrote via
        // the archive pairs, i.e. the destination itself, is the `pair.archive` branch above.)
        const archive = carry.archivedEntry(pair.source);
        if (archive) {
          counts.archived = (counts.archived || 0) + 1;
          if (archive.dst) {
            // The entry's own `dst` is spelled under the FINAL home; the file was written on the
            // physical tree, so the check reads there (identity for a plain run).
            const landed = atPhysicalHome(path.join(archive.dst, path.relative(archive.root, pair.source)), dstRoot, physicalRoot);
            if (!exists(fsImpl, landed)) {
              counts.missing += 1;
              missingColumns.add(`${cell.table}.${cell.column}`);
            }
          }
          continue;
        }
        // The plan never promised this file AT THIS PATH (a skipped or rebuild-class entry or
        // directory, or a path no entry covers at all -- the walk does not go there): the run is not
        // held to it, so it is counted, never refused. Only a file the plan DID set out to carry can be
        // an orphan.
        if (!carry.intends(pair.source)) {
          counts.skippedInPlan += 1;
          const skip = carry.skippedRoot(pair.source);
          bump(skip ? skip.dir : UNCOVERED);
          continue;
        }
        if (!exists(fsImpl, pair.target)) {
          const root = carry.carriedRoot(pair.source);
          if (root && root !== pair.source && !reachedThroughRealDirs(fsImpl, pair.source, root)) {
            counts.skippedInPlan += 1; // reached through a link the walk never descends
            bump(LINK);
            continue;
          }
          // The source the plan intended, with no target, and NOTHING the run's files manifest recorded
          // for it. A copy entry records no `src`, so the manifest set alone cannot tell "written after
          // the census" from "the copy wrote it under a different name, and that orphan is gone": the
          // TIME decides. Only a source whose mtime is at/after the census (the instant planFiles began)
          // was unborn when the walk ran, so the copy could not have seen it -- counted apart, never
          // refused; the next sync pass carries the newer file, and at the switch the source is quiesced.
          // A source the census could have seen (mtime before it) is a real orphan and still refuses, as
          // does a stat failure or a missing/non-finite `censusAt` (no clock, no excuse).
          let writtenAfterCensus = false;
          if (carriedSources instanceof Set && !carriedSources.has(pair.source) && Number.isFinite(censusAt)) {
            try {
              writtenAfterCensus = fsImpl.statSync(pair.source).mtimeMs >= censusAt;
            } catch {
              writtenAfterCensus = false; // HANDLE: an unreadable source is not excused here; it refuses below
            }
          }
          if (writtenAfterCensus) {
            counts.appearedAfterCensus = (counts.appearedAfterCensus || 0) + 1;
            continue;
          }
          counts.missing += 1;
          missingColumns.add(`${cell.table}.${cell.column}`);
          continue;
        }
        counts.checked += 1;
      }
    }
    // (b) the file NAMES: a source name carrying a carried session id must be in the target as it is.
    const re = sessionIdRe(legacy.identityPrefix);
    for (const entry of fileEntries) {
      if (isSkip(entry.action)) continue;
      const name = entry.src ? path.basename(entry.src) : '';
      if (!name) continue;
      re.lastIndex = 0;
      if (!re.test(name)) continue;
      // The plan's `dst` names the FINAL home; its landed name was written on the physical tree, so the
      // check reads there (identity for a plain run, the staged target for `--sync`/`--from-staged`).
      const landed = entry.dst ? atPhysicalHome(path.join(path.dirname(entry.dst), name), dstRoot, physicalRoot) : null;
      // A name that is gone from the target is a missing NAME, never a missing path cell, so the
      // count line keeps `checked`/`foreign`/`absent_in_source` about path CELLS and reports this
      // separately under `missing` (with its own refusal line).
      if (!landed || !exists(fsImpl, landed)) missingNames += 1;
    }
  }

  if (counts.missing) {
    refusals.push(`${CARRIED_PATH_MISSING}: ${counts.missing} migrated path cell(s) name a file the target does not hold under that name (${[...missingColumns].sort().join(', ')})`);
  }
  if (missingNames) {
    refusals.push(`${CARRIED_NAME_MISSING}: ${missingNames} source file name(s) carrying a session id are not in the target under that name`);
  }
  // The breakdown rides a NON-ZERO bucket only, so a clean run's counts object stays exactly the five
  // numbers it has always been (and `--json` says nothing it did not mean). Directory order is sorted
  // for a stable line; the two synthetic buckets close it, printed even at 0.
  if (counts.skippedInPlan > 0) {
    const byDir = {};
    for (const dir of Object.keys(skippedByDir).filter((name) => name !== UNCOVERED && name !== LINK).sort()) {
      byDir[dir] = skippedByDir[dir];
    }
    byDir[UNCOVERED] = skippedByDir[UNCOVERED] || 0;
    byDir[LINK] = skippedByDir[LINK] || 0;
    counts.skippedByDir = byDir;
  }
  counts.missing += missingNames;
  return {
    ok: counts.missing === 0,
    code: counts.missing ? (missingNames && !missingColumns.size ? CARRIED_NAME_MISSING : CARRIED_PATH_MISSING) : null,
    counts,
    refusals,
    line: formatCounts(counts),
  };
}

module.exports = { checkCarriedPaths, formatCarriedPaths, formatCounts, CARRIED_PATH_MISSING, CARRIED_NAME_MISSING };
