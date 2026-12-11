'use strict';

// The incremental NON-DB file sync.
//
// A staged target tree is kept current from a live legacy home: each run copies or transforms ONLY the
// non-DB files that changed since the previous run, and the result must be byte-identical to what
// `applyFiles` (../files) produces from scratch for the same source state.
//
//   syncFiles({ plan, realTargetRoot, stagedRoot, prev, maps, fsImpl = fs })
//     -> { manifest, state, counts, fullEntries, ms }
//
// * `plan` is `planFiles(...)` for the CURRENT source state, built by the caller with the REAL maps
//   (its `dstRoot` is the REAL target home). The caller re-plans every run, so a new unclassified name
//   still refuses (the caller checks `plan.ok`).
// * The staged tree is written PHYSICALLY under `stagedRoot`; every entry's `dst` is re-based from
//   `plan.dstRoot` onto `stagedRoot`. The maps are never changed, so every path rewrite inside a
//   transform still points at the real home.
// * `prev` is the previous run's `state` (null on run 0, which does everything and so equals
//   `applyFiles`).
// * The files-manifest (../files-manifest.js schema 1) is written for the staged tree: an entry for
//   every carried regular file, exactly the shape `verifyFiles` reads, so the existing verify-files
//   step runs over the staged target unchanged. Because only changed files are re-copied, the records
//   for unchanged files are carried forward from `prev` (that is why the state stores each record).
//
// THE ONE PRIMITIVE: a changed or new file goes through the SAME code `applyFiles` uses for one file --
// `copyEntry` (regular file / symlink / snapshot / archive), `writeTransformed` (a `{ transform }`
// entry) and `writeOverlayFile` (the `overlays` entry's translated layer files), all exported
// from ../files. Copying, snapshotting, translating and every transformer are NOT re-implemented here;
// this module only decides WHICH paths to hand them.
//
// The overlay entry: `overlays` is classed `translate-overlay`. Its plan entry is the
// CONTAINER; the walk resolves the layer (and any linked child) THROUGH its link and emits per-file items,
// and `writeItem` translates each one (real dirs, JSON keys mapped, no link ever recreated). Change
// detection watches the resolved file's own type/size/mtime/ctime/ino, so an edit to the outside checkout
// the layer points at is seen and re-translated on the next run.
//
// CHANGE DETECTION (rsync-plus-ctime): a source path counts as changed when its type, size, mtimeNs,
// ctimeNs, ino or mode differs from `prev`, or it is new. A user-space writer cannot preserve ctime, so
// a same-size, same-mtime rewrite is still caught.
//
// BRAND DIRECTORIES: a directory child named a BRAND DIRECTORY (`memda`/`__memda__`, files.js
// `BRAND_DIR_NAMES`/`childName`) is renamed inside a copied tree, and `childName` picks the name from
// the TARGET parent it is writing into. The name it picks is a function of the SOURCE tree alone: a
// from-scratch `copyDir` walks the source's SORTED children onto an EMPTY target, so when it reaches a
// brand directory the target parent already holds the mapped name exactly when the SOURCE parent holds a
// directory with that name sorted ahead of it (see `childTargetName`). This module computes that name
// from the source, so every entry is a per-file function of its own source file -- brand directories
// included -- and each file is copied, adopted or left in place on its own. Because the name is a
// function of the source, it can FLIP between runs when the source gains or loses the mapped-name
// directory, MOVING a file's target path; `relocateStale` removes the node the previous run left at the
// old path, so two runs over a flipped source still equal one from-scratch copy. Every entry kind is per
// file: `{ transform }` entries read exactly their own file; the sessions-consolidation entries
// (sessions-consolidate.js) and the pinned-dir-adopt entries (pinned-dir-adopt.js) are one entry per
// source file each; `db` entries are the engine's and are never written here.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  actionKind,
  copyEntry,
  writeTransformed,
  runTransformer,
  isRegularFileSync,
  isVanishedError,
  writeOverlayFile,
  isInside,
  realpathOfExisting,
  BRAND_DIR_NAMES,
} = require('../files');
const { hasSqliteMagic } = require('../nested-sqlite');
// The staged tree holds COPIED SOURCE MODES, so a directory here is routinely 0555: a redo removal, a
// stale node at a destination and a directory holding a re-copied file all need owner write for the
// duration (see fs-writable.js's header), and a directory's exact mode is set only once its children are in.
const { openDirForWrite, withWritableParent, removeTree } = require('../fs-writable');
const { writeManifestFile, appendManifestEntries, MANIFEST_SCHEMA, MANIFEST_NAME, MIGRATE_DIR_NAME } = require('../files-manifest');
// The crash checkpoint (state.js). The file step APPENDS one fsync'd batch of `state.files` records
// per ~1000 written files (or ~30 s), so a run killed mid-copy can be resumed without re-copying.
const { appendFileCheckpoint } = require('./state');

const STATE_SCHEMA = 1;
const COPY_ACTIONS = new Set(['copy', 'rename', 'archive']);
// The overlay container is TRANSLATED, not copied (its `dstRoot`-relative tree is written as
// REAL files/dirs, its JSON keys moved through the run's own map). It rides this module as its own action
// so the sync delta re-translates a changed layer -- including through the layer's link -- instead of
// rejecting the entry (`COPY_ACTIONS` above has no place for it) or recreating the link as a link.
const OVERLAY_ACTION = 'translate-overlay';
const OVERLAY_MAX_DEPTH = 32;
// Batching: flush a checkpoint batch every this many records, or after this long, whichever first.
const CHECKPOINT_BATCH = 1000;
const CHECKPOINT_INTERVAL_MS = 30000;
// The streamed-copy chunk for a hash comparison: never read a large file whole.
const HASH_CHUNK = 1 << 20;
// How many top-level leftover names the sweep reports (counts and names only).
const LEFTOVER_NAME_LIMIT = 50;
// How many vanished (dangling/rotated) source names the walk samples: the count is the number, this is
// the bounded list of relative names (files.js's own VANISHED_SAMPLE_MAX, counts and names only).
const VANISHED_SAMPLE_MAX = 50;

function toPosix(rel) {
  return rel.split(path.sep).join('/');
}

function statType(stat) {
  if (stat.isSymbolicLink()) return 'symlink';
  if (stat.isDirectory()) return 'dir';
  if (stat.isFile()) return 'file';
  return 'other';
}

// The change-detection record of one node: exactly the fields the ctime rule compares, all JSON-safe
// (ns times and the inode number are strings so state.json round-trips them).
function snapshotStat(stat) {
  const type = statType(stat);
  return {
    type,
    mode: Number(stat.mode) & 0o7777,
    size: Number(stat.size) || 0,
    mtimeNs: String(stat.mtimeNs),
    ctimeNs: String(stat.ctimeNs),
    ino: String(stat.ino),
  };
}

function isDirSync(file, fsImpl) {
  try {
    return fsImpl.lstatSync(file).isDirectory();
  } catch {
    return false; // expected: a path that is not there is not a directory
  }
}

function safeReadlink(file, fsImpl) {
  try {
    return fsImpl.readlinkSync(file);
  } catch {
    return null; // expected: a link that vanished between lstat and readlink
  }
}

// The path of `dst` relative to `root`, POSIX, refusing anything that escapes `root`.
function relativeInside(root, dst) {
  const rel = path.relative(root, dst);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`syncFiles: refusing, destination escapes the target root: ${dst} (root ${root})`);
  }
  return toPosix(rel);
}

// A plan written under another physical root: same entries, same maps, every `dst` re-based. Used both
// to write the staged tree (root = stagedRoot) and, by a caller that wants a from-scratch reference
// tree, to run `applyFiles` into a tree F.
function rebasePlan(plan, newDstRoot) {
  if (!plan || !Array.isArray(plan.entries)) throw new Error('rebasePlan: plan.entries is required');
  const entries = plan.entries.map((entry) => {
    if (!entry || typeof entry.dst !== 'string') return entry;
    const rel = relativeInside(plan.dstRoot, entry.dst);
    return { ...entry, dst: path.join(newDstRoot, ...rel.split('/')) };
  });
  return { ...plan, dstRoot: newDstRoot, entries };
}

// ---- expansion: the plan's entries walked exactly the way copyDir walks them ----------------------

// The TARGET name `copyDir` (files/parts/02-is-inside.js `childName`) gives one source child, computed
// from the SOURCE tree instead of the staged tree. `childName` renames a brand-named directory only when
// the target parent does NOT already hold a directory with the mapped name; a from-scratch `copyDir`
// walks its children in sorted order onto an EMPTY target, so the target parent holds the mapped name
// exactly when the SOURCE parent holds a directory with that name AND it sorts before this child (`mapped
// < name`). Testing the source parent therefore reproduces `childName`'s result onto the tree
// `applyFiles` builds, without depending on the staged tree's state. `mapped < name` is the code-unit
// comparison `names.sort()` uses; when a caller's brand pair maps a name to something sorting AFTER it,
// the target parent cannot hold the mapped name yet, exactly as `childName` would see.
function childTargetName(name, child, srcParent, maps, action, fsImpl) {
  if (action === 'archive' || !BRAND_DIR_NAMES.has(name)) return name;
  const mapped = maps.mapName(name);
  if (mapped === name) return name;
  // Only a DIRECTORY moves: a regular file the owner happened to name `memda` is their own byte.
  if (!isDirSync(child, fsImpl)) return name;
  // A source parent that already holds both names keeps the legacy one verbatim (copyDir never merges):
  // the source directory named `mapped` would have been copied first, so childName leaves this name.
  if (mapped < name && isDirSync(path.join(srcParent, mapped), fsImpl)) return name;
  return mapped;
}

// One node the plan would write, at its STAGED path. `dstRel` is the manifest key (POSIX, relative to
// the target root); `srcRel` is the state key (POSIX, relative to the source root).
//
// An overlay layer (`home.overlays`, action `translate-overlay`) is the ONE class whose symlink is READ
// THROUGH: the walk resolves it (`realpathSync`) and emits the node it points AT, so `writeItem` writes
// real files/dirs and never recreates the link (the materializeLinks copy this replaced is
// gone). Every other class carries a link as a link.
function expandPlan({ plan, stagedRoot, maps, fsImpl }) {
  const bySrc = new Map(); // srcAbs -> item
  const entryItems = new Map(); // entryKey -> item[]
  const dirs = new Map(); // srcAbs -> dir item
  const entries = []; // { entry, kind, entryKey, srcRel, dstRel, stagedAbs }
  const vanished = { count: 0, sample: [] };

  const stageAbs = (rel) => path.join(stagedRoot, ...rel.split('/'));

  // The child walk of one directory: the same two skips `copyDir` applies, so the walk and the copy
  // agree on what the tree holds.
  const walkChildren = (src, dirRel, action, entry, entryKey, depth = 0) => {
    let names;
    try {
      names = fsImpl.readdirSync(src);
    } catch {
      names = []; // expected: an unreadable directory is refused by plan-stage, not here
    }
    for (const name of names.sort()) {
      const child = path.join(src, name);
      const resolved = path.resolve(child);
      if (plan.excludes && plan.excludes.has(resolved)) continue;
      if (action !== 'archive' && (name.endsWith('-wal') || name.endsWith('-shm')) && isRegularFileSync(child.slice(0, -4)) && hasSqliteMagic(child.slice(0, -4))) continue;
      const renamed = childTargetName(name, child, src, maps, action, fsImpl);
      visit(child, toPosix(path.join(dirRel, renamed)), action, entry, entryKey, depth + 1);
    }
  };

  const emit = (item) => {
    bySrc.set(item.srcAbs, item);
    if (!entryItems.has(item.entryKey)) entryItems.set(item.entryKey, []);
    entryItems.get(item.entryKey).push(item);
  };

  const visit = (src, relFromRoot, action, entry, entryKey, depth = 0) => {
    let stat;
    try {
      stat = fsImpl.lstatSync(src, { bigint: true });
    } catch {
      return; // expected: a source entry that vanished between the plan and this walk
    }
    const srcAbs = path.resolve(src);
    const srcRel = toPosix(path.relative(plan.srcRoot, srcAbs));
    let type = statType(stat);
    let effective = stat;
    if (type === 'symlink' && action === OVERLAY_ACTION) {
      // An overlay layer -- or a linked entry inside one -- is READ THROUGH. The source is the
      // read side; the translation writes REAL files/dirs, so a link never becomes the node's own type
      // (the ordinary walk would record it `symlink` and `writeItem` would recreate it, which is the
      // incident). What matters is WHERE it resolves: a target INSIDE this run's own output is a refusal
      // (recursing would read back and re-translate what the pass is writing), never a recursion.
      if (depth > OVERLAY_MAX_DEPTH) throw new Error(`syncFiles: overlay layer nests too deep: ${src}`);
      let resolved;
      try {
        resolved = fsImpl.realpathSync(src);
      } catch {
        return; // expected: a link whose target vanished between the plan and this walk
      }
      // A target under EITHER root is this run's own output: the real target home the plan names, or the
      // staged tree the sync actually writes. Both are checked, so a crafted link can never make the pass
      // read back (and re-translate) what it is writing.
      if (isInside(realpathOfExisting(plan.dstRoot, fsImpl), resolved) || isInside(realpathOfExisting(stagedRoot, fsImpl), resolved)) {
        throw new Error(`syncFiles: refusing an overlay layer that resolves inside the target root: ${src}`);
      }
      try {
        effective = fsImpl.statSync(resolved, { bigint: true });
      } catch {
        return; // expected: a dangling link is not a node to carry
      }
      type = statType(effective);
    }
    if (type === 'dir') {
      dirs.set(srcAbs, {
        srcAbs,
        srcRel,
        dstRel: relFromRoot,
        stagedAbs: stageAbs(relFromRoot),
        mode: Number(effective.mode) & 0o7777,
        spec: snapshotStat(effective),
        atime: effective.atime,
        mtime: effective.mtime,
      });
      walkChildren(src, relFromRoot, action, entry, entryKey, depth);
      return;
    }
    emit({
      srcAbs,
      srcRel,
      dstRel: relFromRoot,
      stagedAbs: stageAbs(relFromRoot),
      type,
      spec: snapshotStat(effective),
      action,
      transformId: entry && entry.action && typeof entry.action === 'object' ? entry.action.transform || null : null,
      entryName: entry && entry.name,
      entryKey,
      // A read-through node has no link of its own to carry (the translation never writes a link).
      link: type === 'symlink' ? safeReadlink(src, fsImpl) : null,
    });
  };

  for (const entry of plan.entries) {
    const kind = actionKind(entry.action);
    if (kind === 'skip' || kind === 'rebuild' || kind === 'db') continue; // nothing the file tree holds
    const entryKey = path.resolve(entry.src);
    const dstRel = relativeInside(plan.dstRoot, entry.dst);
    const stagedAbs = stageAbs(dstRel);
    const srcRel = toPosix(path.relative(plan.srcRoot, entryKey));
    entries.push({ entry, kind, entryKey, srcRel, dstRel, stagedAbs });
    if (kind === 'transform') {
      let stat;
      try {
        stat = fsImpl.lstatSync(entry.src, { bigint: true });
      } catch {
        continue; // expected: the transform's source vanished
      }
      // A symlinked OVERLAY transform source (`overlays/<layer>/feature-defaults.json` whose FILE is a
      // link) is materialised like its parent layer: follow the link and transform the TARGET copy, never
      // write through the link. `applyFiles` already materialises it, so the --sync pass must agree.
      // Scoped to the overlays tree: an unrelated class's symlinked transform source keeps HEAD's refusal.
      if (statType(stat) === 'symlink' && srcRel.startsWith('overlays/')) {
        let target;
        try {
          target = fsImpl.statSync(entry.src, { bigint: true });
        } catch (error) {
          if (!isVanishedError(error)) throw error; // RETHROW: only a dangling/vanished link is tolerated
          vanished.count += 1;
          if (vanished.sample.length < VANISHED_SAMPLE_MAX) vanished.sample.push(dstRel);
          continue;
        }
        if (statType(target) !== 'file') throw new Error(`syncFiles: a transform entry's source is not a file: ${entry.src}`);
        emit({
          srcAbs: entryKey,
          srcRel,
          dstRel,
          stagedAbs,
          type: 'file',
          spec: snapshotStat(target),
          action: kind,
          transformId: entry.action && typeof entry.action === 'object' ? entry.action.transform || null : null,
          entryName: entry.name,
          entryKey,
          link: null,
        });
        continue;
      }
      if (statType(stat) !== 'file') throw new Error(`syncFiles: a transform entry's source is not a file: ${entry.src}`);
      visit(entry.src, dstRel, kind, entry, entryKey);
      continue;
    }
    if (!COPY_ACTIONS.has(kind) && kind !== OVERLAY_ACTION) throw new Error(`syncFiles: unknown entry kind ${JSON.stringify(kind)}`);
    visit(entry.src, dstRel, kind, entry, entryKey);
  }
  return { bySrc, entryItems, dirs, entries, vanished };
}

// ---- change detection -----------------------------------------------------------------------------

function isUnchanged(cur, old) {
  if (!old || cur.type !== old.type) return false;
  if (cur.type === 'file') {
    return cur.spec.size === old.size
      && cur.spec.mtimeNs === old.mtimeNs
      && cur.spec.ctimeNs === old.ctimeNs
      && cur.spec.ino === old.ino
      && cur.spec.mode === old.mode;
  }
  if (cur.type === 'symlink') {
    return cur.link === old.link && cur.spec.mtimeNs === old.mtimeNs && cur.spec.ctimeNs === old.ctimeNs && cur.spec.mode === old.mode;
  }
  return cur.spec.mode === old.mode; // dir / other: the mode is the only recorded attribute
}

// The byte comparison: the sha256 of one file, read in chunks (a large archive member is never held in
// memory). The SAME chunked read `fs-writable.js` `copyFileHashed` uses on the copy path, so an adopted
// record's digest and a copied record's digest are the same digest of the same bytes.
function hashFileStreamed(file, fsImpl) {
  const hash = crypto.createHash('sha256');
  const fd = fsImpl.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(HASH_CHUNK);
  let bytes = 0;
  try {
    for (;;) {
      const read = fsImpl.readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      hash.update(buf.subarray(0, read));
      bytes += read;
    }
  } finally {
    fsImpl.closeSync(fd);
  }
  return { bytes, sha256: hash.digest('hex') };
}

// The sha256 of an in-memory buffer: the same digest `files.js` `writeTransformed` records for a
// transform's rendered bytes.
function sha256Of(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// ---- the manifest writer ---------------------------------------------------------------------------

// The files-manifest for the staged tree, pre-seeded with the records of the files this run did NOT
// touch (carried forward from `prev`), so the manifest names every carried file -- exactly the shape and
// coverage `verifyFiles` reads. Changed files are recorded by copyEntry/writeTransformed as they write.
function makeManifest({ stagedRoot, seeded, at, fsImpl }) {
  const file = path.join(stagedRoot, MIGRATE_DIR_NAME, MANIFEST_NAME);
  let entries = [...seeded];
  let byRel = new Map(entries.map((entry, index) => [entry.rel, index]));
  // The seeded records (carried forward from `prev`) are written whole on the FIRST flush; every entry
  // recorded after that is APPENDED, never re-serialized, so a run over millions of unchanged files does
  // not rewrite the manifest each batch (files-manifest.js `appendManifestEntries`).
  const pending = [];
  let open = false;
  let writtenCount = 0;
  // A batch that REPLACES an existing `rel` (a changed file re-recorded) compacts the file instead of
  // appending a stale duplicate -- see files-manifest.js `createManifestWriter`.
  let replaces = false;
  // The sync REMOVES target nodes the current plan no longer carries (its delete and sweep passes): the node
  // is gone, so the manifest must stop naming it, or `verifyFiles` would expect a file the pass itself
  // deleted. A drop is O(1), NEVER a scan of `entries`: the rel is remembered in `dropped` (an exact rel) or
  // `droppedDirs` (a directory subtree), and every entry is tested against them ONCE, at the next
  // compaction, for O(depth) a node. A drop count over a large manifest is therefore linear, not the
  // (drops x entries) operations a per-drop scan plus index rebuild would cost.
  const dropped = new Set();
  const droppedDirs = new Set();
  let droppedDirty = false;
  // Is this rel gone? An exact drop, or ANY ancestor directory (or the rel itself) in `droppedDirs`. O(depth).
  const isDropped = (rel) => {
    if (typeof rel !== 'string') return false;
    if (dropped.has(rel) || droppedDirs.has(rel)) return true;
    for (let i = rel.indexOf('/'); i !== -1; i = rel.indexOf('/', i + 1)) {
      if (droppedDirs.has(rel.slice(0, i))) return true;
    }
    return false;
  };
  // Compact `entries` and rebuild the rel index ONCE, when a drop has happened since the last compaction --
  // so a drop pays O(1) now and this pays O(n * depth) at most once per batch rewrite, not once per drop.
  // A rel `byRel` no longer names (an entry an exact drop removed, then re-recorded) is filtered out too, so
  // one rel never yields two surviving entries.
  const compact = () => {
    if (!droppedDirty) return;
    const kept = [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (isDropped(entry && entry.rel)) continue;
      if (byRel.get(entry && entry.rel) !== i) continue; // a stale duplicate: `byRel` names the live one
      kept.push(entry);
    }
    entries = kept;
    byRel = new Map(entries.map((entry, index) => [entry.rel, index]));
    droppedDirty = false;
  };
  const build = () => {
    compact();
    return { schema: MANIFEST_SCHEMA, at: at || null, entries };
  };
  // Record a drop and force the next flush to rewrite the whole file (`replaces`), so a batch append cannot
  // leave a stale line behind. Idempotent.
  const noteDrop = (rel, { under = false } = {}) => {
    if (typeof rel !== 'string' || rel === '') return false;
    let added = false;
    if (under) {
      if (!droppedDirs.has(rel)) { droppedDirs.add(rel); added = true; }
    } else {
      if (!dropped.has(rel)) { dropped.add(rel); added = true; }
      byRel.delete(rel); // `get` returns null at once, before the next compaction
    }
    droppedDirty = true;
    replaces = true;
    return added;
  };
  const flush = () => {
    if (!open || replaces) {
      writeManifestFile(file, build(), fsImpl);
      open = true;
      writtenCount = entries.length;
    } else {
      appendManifestEntries({ file, entries: pending, fsImpl, hasEntries: writtenCount > 0 });
      writtenCount += pending.length;
    }
    pending.length = 0;
    replaces = false;
    return build();
  };
  return {
    file,
    drop(rel) {
      return noteDrop(rel, { under: false });
    },
    dropUnder(rel) {
      return noteDrop(rel, { under: true });
    },
    seed(entry) {
      if (entry && typeof entry.rel === 'string' && !byRel.has(entry.rel) && !isDropped(entry.rel)) {
        byRel.set(entry.rel, entries.length);
        entries.push(entry);
        pending.push(entry);
      }
    },
    get(rel) {
      if (isDropped(rel)) return null;
      const index = byRel.get(rel);
      return index === undefined ? null : entries[index];
    },
    record(entry) {
      // A rel this pass later writes is live again: clear an exact/self drop (a directory-subtree drop is
      // not undone here -- no write follows a directory removal within a pass).
      if (entry && typeof entry.rel === 'string') { dropped.delete(entry.rel); droppedDirs.delete(entry.rel); }
      const index = byRel.get(entry.rel);
      if (index === undefined) {
        byRel.set(entry.rel, entries.length);
        entries.push(entry);
      } else {
        entries[index] = entry;
        replaces = true;
      }
      pending.push(entry);
      return entry;
    },
    entries() {
      compact();
      return entries;
    },
    count() {
      compact();
      return entries.length;
    },
    flush,
    manifest() {
      return build();
    },
  };
}

// The run's manifest writer as ONE item's write sees it: a record it writes gains `src` (the item's SOURCE
// rel, POSIX, relative to the source root) unless it already names one, so a copy or archive entry carries
// the same field a transform entry does. `verifyFiles` tolerates a target that is missing ONLY when the
// entry records a source that has since vanished (a live source rotates files under the pass); without
// `src` a copied file the source later removed is a refusal the pass itself cannot repair. The tag rides
// the record AS IT IS WRITTEN, so a batch flush cannot leave it off, and `get` is the run's own (the
// copy path's "already recorded done" probe reads the same entry).
function sourceTaggedManifest(manifest, srcRel) {
  return {
    get: (rel) => manifest.get(rel),
    record: (entry) => manifest.record(entry && entry.src === undefined ? { ...entry, src: srcRel } : entry),
  };
}

// A manifest record carried into this pass, tagged with its SOURCE rel. An entry written by an OLDER sync
// (before copy/adopt entries recorded `src`), or one restored from the files checkpoint and merged into
// `prev.files` (run.js `readResumedFiles`), names no source. `state.files`/`prev.files` is keyed by the
// SOURCE rel, so that key IS the missing `src`: filling it here gives an existing stage's carried and
// resumed entries the same vanished-source tolerance a fresh write gets. A record that already names a
// source -- or is not an object (`null` for a symlink/dir record) -- is returned unchanged.
function withSrc(record, srcRel) {
  if (!record || typeof record !== 'object' || record.src !== undefined) return record;
  return { ...record, src: srcRel };
}

// ---- the checkpoint sink, adoption and stray sweep -----------------------------------

// The crash checkpoint. Every `state.files` record this run writes is appended (in fsync'd
// batches) so a run killed mid-step leaves a resumable prefix. `wrote` is what this pass appended.
function makeCheckpointSink({ checkpoint, fsImpl, state }) {
  const cp = checkpoint && checkpoint.file ? { file: checkpoint.file, pending: [], last: Date.now(), wrote: 0 } : null;
  const flushCheckpoint = () => {
    if (!cp || cp.pending.length === 0) return;
    cp.wrote += appendFileCheckpoint(cp.file, cp.pending, fsImpl);
    cp.pending.length = 0;
    cp.last = Date.now();
  };
  const checkpointRecord = (srcRel) => {
    if (!cp || !state.files[srcRel]) return;
    cp.pending.push({ srcRel, record: state.files[srcRel] });
    if (cp.pending.length >= CHECKPOINT_BATCH || Date.now() - cp.last >= CHECKPOINT_INTERVAL_MS) flushCheckpoint();
  };
  return { cp, flushCheckpoint, checkpointRecord };
}

// Adopt a file a killed run already staged but never recorded. A run with no `prev` record for a
// path (run 0, or a resume with no checkpoint) would otherwise re-copy it. Adopt ONLY when the staged
// node is provably the same file the copy would produce -- same action class, not a copy-class SQLite
// file (its staged bytes are a SNAPSHOT, not the source), a regular file of the same size and mode and
// mtime, and equal sha256 over the bytes. Then the manifest/state records it writes are EXACTLY the ones
// the copy path writes, so the result equals an uninterrupted run.
function tryAdopt(item, ctx) {
  const { manifest, state, counts, fsImpl, maps, checkpointRecord } = ctx;
  // A translated overlay file's staged bytes are the TRANSLATED bytes, never the source's, so the
  // byte-equality adoption rule cannot apply -- the ordinary translate path re-derives (and idempotently
  // rewrites) it instead.
  if (item.action === OVERLAY_ACTION) return false;
  // The staged node must be a regular file, and its mode must already equal the source's (the copy path
  // sets that mode; a wrong mode is not the file this run would produce).
  let dstStat;
  try {
    dstStat = fsImpl.lstatSync(item.stagedAbs);
  } catch {
    return false; // expected: nothing staged at this path yet -- the ordinary copy path runs
  }
  if (!dstStat.isFile()) return false;
  if ((Number(dstStat.mode) & 0o7777) !== item.spec.mode) return false;
  // Compare the mtime at the precision `fs.utimesSync` keeps: the write set the staged mtime from the
  // source's millisecond `Date`, so `Date.getTime()` on an lstat of each is the honest comparison (a
  // sub-millisecond difference is the utimes rounding, not a source change).
  let srcStat;
  try {
    srcStat = fsImpl.lstatSync(item.srcAbs);
  } catch {
    return false; // expected: a source that vanished between the plan and here -- copied (and skipped) below
  }
  if (srcStat.mtime.getTime() !== dstStat.mtime.getTime()) return false;
  if (item.action === 'transform') return tryAdoptTransform(item, dstStat, srcStat, ctx);
  if (item.action !== 'copy' && item.action !== 'rename' && item.action !== 'archive') return false;
  const action = item.action === 'archive' ? 'archive' : 'copy';
  if (Number(dstStat.size) !== Number(item.spec.size)) return false;
  // A copy-class SQLite file is snapshotted (`VACUUM INTO`), never byte-copied: its staged bytes are not
  // the source bytes. An ARCHIVE-class database IS carried as exact bytes, so it may be adopted.
  if (action !== 'archive' && hasSqliteMagic(item.srcAbs, fsImpl)) return false;
  const srcHash = hashFileStreamed(item.srcAbs, fsImpl);
  if (srcHash.bytes !== Number(dstStat.size)) return false;
  const dstHash = hashFileStreamed(item.stagedAbs, fsImpl);
  if (dstHash.sha256 !== srcHash.sha256) return false;
  // Byte-identical: record it exactly as `copyEntry` + `writeItem` would, in the same key order, `src`
  // included -- an adopted copy names its source just as a written one does, so `verifyFiles` tolerates a
  // source that vanishes after the adoption too.
  const record = { rel: item.dstRel, action, bytes: Number(dstStat.size), sha256: srcHash.sha256, mode: item.spec.mode, src: item.srcRel };
  manifest.record(record);
  state.files[item.srcRel] = { ...item.spec, link: null, entryName: item.entryName, action: item.action, dstRel: item.dstRel, bytes: record.bytes, sha256: record.sha256, manifest: record };
  counts.adopted += 1;
  counts.adoptedBytes += record.bytes;
  checkpointRecord(item.srcRel);
  return true;
}

// Transform entries: `../files` exposes the transformer itself (`runTransformer(id, text, maps)`,
// the exact call `writeTransformed` makes), so a transform's output is rendered here WITHOUT writing and
// compared to the staged bytes. NOT re-implemented: the transformer is the one the copy path runs. When
// the rendered bytes and the staged bytes agree, the record is built in `writeTransformed`'s exact key
// order; otherwise the entry is redone through `writeTransformed` below.
function tryAdoptTransform(item, dstStat, srcStat, ctx) {
  const { manifest, state, counts, fsImpl, maps, checkpointRecord } = ctx;
  let source;
  try {
    source = fsImpl.readFileSync(item.srcAbs);
  } catch {
    return false; // expected: a source that vanished -- the ordinary path records it vanished
  }
  let rendered;
  try {
    rendered = runTransformer(item.transformId, source.toString('utf8'), maps);
  } catch {
    // REPORT: a transformer that throws on resumed input is not ours to swallow -- leave it to
    // `writeTransformed` below, which raises the same error with its own context.
    return false;
  }
  const written = Buffer.from(rendered.text, 'utf8');
  if (written.length !== Number(dstStat.size)) return false;
  const sha = sha256Of(written);
  const dstHash = hashFileStreamed(item.stagedAbs, fsImpl);
  if (dstHash.sha256 !== sha) return false;
  const record = {
    rel: item.dstRel,
    action: 'transform',
    bytes: written.length,
    sha256: sha,
    sourceSha256: sha256Of(source),
    sourceBytes: Number(srcStat.size),
    transform: item.transformId,
    src: item.srcRel,
    mode: item.spec.mode,
  };
  manifest.record(record);
  state.files[item.srcRel] = { ...item.spec, link: null, entryName: item.entryName, action: item.action, dstRel: item.dstRel, bytes: record.bytes, sha256: record.sha256, manifest: record };
  counts.adopted += 1;
  counts.adoptedBytes += record.bytes;
  checkpointRecord(item.srcRel);
  return true;
}

// Sweep INSIDE every expanded copy/archive DIRECTORY entry: anything the plan does not name is a
// stray from the killed run. Every entry's target names are a function of the source (`childTargetName`),
// so the expanded set is the authoritative spelling for all of them. Top-level, `migrate/` bookkeeping,
// db-entry destinations and carry files are never swept; top-level leftovers are only COUNTED and named.
// Returns the swept/deleted increments; `leftovers` is filled in place.
function sweepStaged({ entries, entryItems, dirs, stagedRoot, fsImpl, leftovers, manifest }) {
  const expected = new Set();
  for (const set of entryItems.values()) for (const item of set) expected.add(item.stagedAbs);
  for (const dir of dirs.values()) expected.add(dir.stagedAbs);
  let swept = 0;
  let deleted = 0;
  // A swept node is gone from the target, so the manifest must stop naming it (and, for a directory,
  // everything under it) -- otherwise verify-files expects a file this pass removed.
  const forget = (abs) => {
    if (manifest) manifest.dropUnder(toPosix(path.relative(stagedRoot, abs)));
  };
  const bedrock = (abs, stat) => {
    forget(abs);
    if (stat.isDirectory()) removeTree(abs, fsImpl);
    else withWritableParent(path.dirname(abs), () => fsImpl.unlinkSync(abs), fsImpl);
  };
  // Walk one entry's staged subtree; remove every node the plan does not name (and do not descend into a
  // node that was just removed).
  const sweepDir = (dir) => {
    let names;
    try {
      names = fsImpl.readdirSync(dir);
    } catch {
      return; // expected: a directory that vanished under the walk is already gone
    }
    for (const name of names) {
      const abs = path.join(dir, name);
      let stat;
      try {
        stat = fsImpl.lstatSync(abs);
      } catch {
        continue; // expected: a node removed since the readdir
      }
      if (expected.has(abs)) {
        if (stat.isDirectory()) sweepDir(abs);
        continue;
      }
      bedrock(abs, stat);
      swept += 1;
      deleted += 1;
    }
  };
  for (const e of entries) {
    if (e.kind !== 'copy' && e.kind !== 'rename' && e.kind !== 'archive' && e.kind !== OVERLAY_ACTION) continue;
    let stat;
    try {
      stat = fsImpl.lstatSync(e.stagedAbs);
    } catch {
      continue; // expected: the entry's own root is not there (nothing to sweep)
    }
    if (stat.isDirectory()) sweepDir(e.stagedAbs);
  }
  // Top-level leftovers the plan names nowhere: counted and named only, never removed (the top level of
  // a home holds the run's own bookkeeping, which is not the plan's business).
  const namedTop = new Set(entries.map((e) => e.dstRel.split('/')[0]));
  namedTop.add(MIGRATE_DIR_NAME);
  let topNames;
  try {
    topNames = fsImpl.readdirSync(stagedRoot);
  } catch {
    topNames = []; // expected: nothing at the top level
  }
  for (const name of topNames.sort()) {
    if (namedTop.has(name)) continue;
    leftovers.count += 1;
    if (leftovers.names.length < LEFTOVER_NAME_LIMIT) leftovers.names.push(name);
  }
  return { swept, deleted };
}

// The write pass: every changed/new item is written through `writeItem` (a closure over this run's
// manifest/state/counts), a file with no `prev` record whose staged copy a killed run left complete is
// adopted (`tryAdopt`), and directories are recorded so a directory the source later loses is pruned.
function writePlannedItems(ctx) {
  const { dispositions, prevFiles, counts, state, dirs, writeItem, tryAdopt, adoptCtx } = ctx;
  for (const { item, unchanged } of dispositions) {
    if (item.type === 'file' || item.type === 'symlink') {
      if (unchanged) {
        counts.unchanged += 1;
        // Carry the record forward, normalising a missing `src` on its manifest entry (`withSrc`) so the
        // state this pass writes matches the manifest it writes, and the NEXT pass seeds from a tagged one.
        const carried = { ...prevFiles[item.srcRel] };
        carried.manifest = withSrc(carried.manifest, item.srcRel);
        state.files[item.srcRel] = carried;
        continue;
      }
      // A file with NO prev record whose staged copy a killed run left complete is ADOPTED, not
      // re-copied. `unchanged` above already handled the recorded case; this is the unrecorded one.
      if (item.type === 'file' && !prevFiles[item.srcRel] && tryAdopt(item, adoptCtx)) continue;
      writeItem(item);
    }
    // 'other' nodes and 'dir' nodes write no content; the dir pass above owns the directories.
  }
  // Directories are recorded too, so a directory the source later loses is pruned from the staged tree.
  for (const dir of dirs.values()) {
    state.files[dir.srcRel] = { ...dir.spec, link: null, entryName: null, action: null, dstRel: dir.dstRel, bytes: 0, sha256: null, manifest: null };
  }
}

// The brand-directory rename decision (`childTargetName`) is a function of the SOURCE tree, so it FLIPS
// between two runs when the source gains or loses a directory with the mapped name -- `imports/memda`
// appearing beside `imports/memda`, say. A file's TARGET path then MOVES: the previous run staged it under
// the old name and recorded that `dstRel`, and the current plan writes the new one. The delta keys carry
// `srcRel`, so such an item is RE-WRITTEN (the disposition pass refuses to call it unchanged once its
// `dstRel` moved), but the node the previous run left at the OLD name is claimed by nothing. This pass
// removes exactly those nodes: for every previous record whose source path the current plan STILL carries
// and whose `dstRel` moved, the old staged path is removed -- a file unlinked, a directory pruned once the
// removals empty it -- UNLESS a current node claims that exact path (the move collided with a real node, so
// the node stays). A previous record whose source path is GONE is the deletion pass's business, not this
// one's. Removal reuses the same `counts.deleted` and the same `pruneEmpty` as the deletion pass, so it
// never touches `migrate/` or a directory the current plan creates. The new destination is written by the
// ordinary write pass, so the result equals a run over a source that never flipped.
function relocateStale({ bySrc, dirs, prevFiles, stagedRoot, fsImpl, counts, pruneEmpty, manifest }) {
  const claimed = new Set();
  const currentDst = new Map();
  for (const item of bySrc.values()) {
    claimed.add(item.stagedAbs);
    currentDst.set(item.srcRel, item.dstRel);
  }
  for (const dir of dirs.values()) {
    claimed.add(dir.stagedAbs);
    currentDst.set(dir.srcRel, dir.dstRel);
  }
  for (const [srcRel, old] of Object.entries(prevFiles)) {
    if (!old || typeof old.dstRel !== 'string') continue;
    const now = currentDst.get(srcRel);
    // Gone from the plan: the deletion pass below owns it. Unmoved: nothing to relocate.
    if (now === undefined || now === old.dstRel) continue;
    const staleAbs = path.join(stagedRoot, ...old.dstRel.split('/'));
    if (claimed.has(staleAbs)) continue; // a current node took that exact path: it stays
    // The node at the OLD name goes: the manifest must stop naming it (and anything it held), or
    // verify-files would expect a target the pass itself moved away.
    if (manifest) manifest.dropUnder(old.dstRel);
    if (old.type === 'dir') { pruneEmpty(staleAbs); continue; }
    try {
      withWritableParent(path.dirname(staleAbs), () => fsImpl.unlinkSync(staleAbs), fsImpl);
      counts.deleted += 1;
    } catch (error) {
      if (error && error.code === 'ENOENT') { pruneEmpty(path.dirname(staleAbs)); continue; } // expected: already gone
      if (error && (error.code === 'EISDIR' || error.code === 'EPERM')) { pruneEmpty(staleAbs); continue; }
      throw error; // RETHROW: any other failure must not be read as "removed"
    }
    pruneEmpty(path.dirname(staleAbs));
  }
}

// ---- the sync ---------------------------------------------------------------------------------------

// ONE `vanished` count for both phases of a sync pass: a planned source path that the WALK found gone (a
// dangling link under `home.overlays`, `expandPlan`'s `vanished`) plus one the COPY found gone (files.js
// `recordVanished` fills `copyState` through `copyEntry`). The two sets are disjoint -- a walk-time vanish
// emits no item, so the copy never sees it -- so summing never double counts. The run result and receipt
// report this as `applied.vanished`, exactly as the from-scratch `applyFiles` path does. COUNTS and
// relative NAMES only; the sample is bounded, the count is exact.
function mergeVanished(walked, copyState) {
  return {
    count: walked.count + (copyState.vanishedCount || 0),
    sample: [...walked.sample, ...(copyState.vanished || [])].slice(0, VANISHED_SAMPLE_MAX),
  };
}

/**
 * Bring the staged tree current from a plan built for the current source state.
 *
 * @param {{ plan: object, realTargetRoot?: string, stagedRoot: string, prev?: object|null, maps: object,
 *   fsImpl?: object, stagingDir?: string|null, at?: string|null, checkpoint?: {file: string}|null,
 *   sweep?: boolean }} options
 *   `checkpoint` is `{ file }`: append the records of every file this run writes, in fsync'd
 *   batches, so a run killed mid-step can be resumed. `sweep` overrides the default
 *   (sweep only when `prev` is null and the staged tree already existed).
 * @returns {{ manifest: object, state: object, counts: object, fullEntries: string[], checkpoint: object,
 *   leftovers: object, ms: number }}
 */
function syncFiles({ plan, realTargetRoot = null, stagedRoot, prev = null, maps, fsImpl = fs, stagingDir = null, at = null, checkpoint = null, sweep = undefined } = {}) {
  if (!plan || plan.ok !== true) throw new Error('syncFiles: refusing, the plan is not ok (unclassified entries remain)');
  if (!maps || typeof maps.mapPath !== 'function') throw new Error('syncFiles: maps is required');
  if (!stagedRoot) throw new Error('syncFiles: stagedRoot is required');
  if (!plan.srcRoot || !plan.dstRoot) throw new Error('syncFiles: plan.srcRoot and plan.dstRoot are required');
  if (realTargetRoot && path.resolve(realTargetRoot) !== path.resolve(plan.dstRoot)) {
    throw new Error(`syncFiles: realTargetRoot (${realTargetRoot}) does not match the plan's target root (${plan.dstRoot})`);
  }
  const started = Date.now();
  const stagedPlan = rebasePlan(plan, stagedRoot);
  // Whether the staged tree was ALREADY there before this run made its root. A run with no state
  // (`prev` null) that meets a pre-existing tree has no per-path record for anything, so it must sweep
  // what its plan no longer carries rather than leave it behind.
  const stagedExisted = fsImpl.existsSync(stagedRoot);
  fsImpl.mkdirSync(stagedRoot, { recursive: true, mode: 0o700 });
  // Never write outside stagedRoot: stagedAbs is built from a root-relative path, so this can only fire
  // on a bug, which is exactly when a refusal is wanted.
  const assertInsideStaged = (dstAbs) => {
    const rel = path.relative(stagedRoot, dstAbs);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`syncFiles: refusing to write outside the staged root: ${dstAbs}`);
    }
  };

  const { bySrc, entryItems, dirs, entries, vanished } = expandPlan({ plan, stagedRoot, maps, fsImpl });
  const prevFiles = (prev && prev.files) || {};
  // There is work to do only when a run has NO per-path record for a path (run 0, or a resumed run
  // with no state and no checkpoint). Both are gated per item / on `prev`, so a normal incremental run
  // over a clean state is byte-for-byte unchanged.
  // `vanished` is filled in once, at the end: the walk-time count (`expandPlan`'s dangling links) plus the
  // write-time count (`copyState.vanishedCount`, a planned source the copy found gone), kept as ONE count.
  const counts = { copied: 0, transformed: 0, deleted: 0, unchanged: 0, linksRecreated: 0, bytesCopied: 0, adopted: 0, adoptedBytes: 0, swept: 0, vanished: 0 };
  const state = { schema: STATE_SCHEMA, srcRoot: plan.srcRoot, stagedRoot, realTargetRoot: plan.dstRoot, files: {} };
  const copyState = { snapshotted: 0, nestedDbs: [], brandDirsRenamed: 0, reached: new Set(), stagingDir };

  // The crash-checkpoint sink (the checkpoint itself is written by `makeCheckpointSink`).
  const { cp, flushCheckpoint, checkpointRecord } = makeCheckpointSink({ checkpoint, fsImpl, state });

  // Remove a path of the staged tree: the whole subtree is walked to add owner write to its directories
  // first (a child of an r-x directory cannot be unlinked), and the PARENT -- which may itself carry a
  // read-only source mode -- is opened for the duration and restored after (removeTree; nothing created).
  const removeStaged = (abs) => removeTree(abs, fsImpl);

  // Seed the manifest with the records of the files this run leaves alone, so the manifest names every
  // carried file; changed files are recorded by the primitive as it writes them.
  const seeded = [];
  const dispositions = []; // { item, unchanged }
  for (const item of bySrc.values()) {
    const old = prevFiles[item.srcRel];
    // A brand-dir rename can FLIP between runs, MOVING this file's target path (`childTargetName`). A
    // record whose `dstRel` moved is not the same node -- the old staged copy sits at the stale path -- so
    // it is never "unchanged" and is re-written at its new path (`relocateStale` removes the stale one).
    const unchanged = isUnchanged(item, old) && (item.type !== 'file' || (old && old.manifest)) && (!old || old.dstRel === item.dstRel);
    dispositions.push({ item, unchanged });
    // `withSrc`: a carried record from an OLDER stage (or the checkpoint) may name no source; fill it
    // from the state key so the entry it becomes keeps the vanished-source tolerance (`withSrc` above).
    if (unchanged && item.type === 'file') seeded.push(withSrc(old.manifest, item.srcRel));
  }
  const manifest = makeManifest({ stagedRoot, seeded, at, fsImpl });

  // Clear whatever is at a path before writing a different node type there (a file replaced by a link,
  // a dir replaced by a file): never a stale child left behind. The PARENT may carry a read-only source
  // mode, so owner write is added for the removal and its recorded mode put back; a directory is removed
  // through the tree walk (removeStaged), a file or link by unlink.
  const clearDst = (dstAbs) => {
    let stat;
    try {
      stat = fsImpl.lstatSync(dstAbs);
    } catch {
      return; // expected: nothing at the destination
    }
    if (stat.isDirectory()) { removeStaged(dstAbs); return; }
    withWritableParent(path.dirname(dstAbs), () => fsImpl.unlinkSync(dstAbs), fsImpl);
  };

  const setMode = (abs, mode) => fsImpl.chmodSync(abs, mode); // the one exact-mode site: mkdir's mode is umask-masked
  const newDirs = [];
  for (const dir of dirs.values()) {
    let stat;
    try {
      stat = fsImpl.lstatSync(dir.stagedAbs);
    } catch {
      stat = null; // expected: the directory is not in the staged tree yet
    }
    if (stat && !stat.isDirectory()) {
      clearDst(dir.stagedAbs); // a file or link where the plan wants a directory
      stat = null;
    }
    if (!stat) newDirs.push(dir);
    // Created -- or, when it is already there, RE-OPENED -- OWNER-WRITABLE: a child cannot be written into
    // a directory whose source mode is 0555, and that is exactly what a run over a resumed staged tree
    // meets. The exact source mode of every directory this run carries goes on in the pass at the end
    // (dirModes), once every child is in -- never here, or the next child write would be EACCES.
    openDirForWrite(dir.stagedAbs, dir.mode, fsImpl);
  }

  // The `tryAdopt` / `tryAdoptTransform` helpers (module level) need the write context; the disposition loop
  // below hands it to them.
  const adoptCtx = { manifest, state, counts, fsImpl, maps, checkpointRecord };

  const writeItem = (item) => {
    if (item.type === 'other') return; // a socket/fifo/device is transient state: never carried
    assertInsideStaged(item.stagedAbs);
    clearDst(item.stagedAbs);
    if (item.action === OVERLAY_ACTION && item.type === 'file') {
      // Translate, never copy -- through the SAME primitive `applyFiles` uses. `writeOverlayFile`
      // asserts the destination, writes temp + rename with the source mode, and records one
      // `translate-overlay` manifest entry; it is idempotent (a target already holding the translated bytes
      // is left untouched), so a re-run over an unchanged layer writes nothing even before the change
      // detection above has decided.
      const srcFile = fsImpl.realpathSync(item.srcAbs); // follow a link on the file's own name, for its mode
      writeOverlayFile({ srcFile, dst: item.stagedAbs, maps, plan: stagedPlan, manifest, fs: fsImpl });
      counts.copied += 1;
      const record = manifest.get(item.dstRel);
      counts.bytesCopied += record && typeof record.bytes === 'number' ? record.bytes : 0;
      state.files[item.srcRel] = { ...item.spec, link: null, entryName: item.entryName, action: item.action, dstRel: item.dstRel, bytes: record ? record.bytes : item.spec.size, sha256: record ? record.sha256 : null, manifest: record || null };
      checkpointRecord(item.srcRel);
      return;
    }
    // The manifest this item's write records into: the same writer, tagged with the item's SOURCE rel, so
    // the copy/archive entry it writes names its source (`sourceTaggedManifest`). A transform entry already
    // carries `src`; the tag leaves it as it is.
    const tagged = sourceTaggedManifest(manifest, item.srcRel);
    if (item.type === 'symlink') {
      copyEntry(item.srcAbs, item.stagedAbs, maps, stagedPlan, tagged, item.action === 'archive' ? 'archive' : 'copy', copyState);
      counts.linksRecreated += 1;
      counts.bytesCopied += Buffer.byteLength(item.link || '');
      state.files[item.srcRel] = { ...item.spec, link: item.link, entryName: item.entryName, action: item.action, dstRel: item.dstRel, bytes: Buffer.byteLength(item.link || ''), sha256: null, manifest: null };
      checkpointRecord(item.srcRel);
      return;
    }
    if (item.action === 'transform') {
      writeTransformed(item.srcAbs, item.stagedAbs, item.transformId, maps, stagedPlan, tagged);
      counts.transformed += 1;
    } else {
      copyEntry(item.srcAbs, item.stagedAbs, maps, stagedPlan, tagged, item.action === 'archive' ? 'archive' : 'copy', copyState);
      counts.copied += 1;
    }
    const record = manifest.get(item.dstRel);
    counts.bytesCopied += record && typeof record.bytes === 'number' ? record.bytes : 0;
    state.files[item.srcRel] = {
      ...item.spec,
      link: null,
      entryName: item.entryName,
      action: item.action,
      dstRel: item.dstRel,
      bytes: record ? record.bytes : item.spec.size,
      sha256: record ? record.sha256 : null,
      manifest: record || null,
    };
    checkpointRecord(item.srcRel);
  };

  writePlannedItems({ dispositions, prevFiles, counts, state, dirs, writeItem, tryAdopt, adoptCtx });
  // The loop is over -- whatever is still pending goes out now (a run that writes fewer than a full
  // batch is checkpointed too).
  flushCheckpoint();

  // A run with NO per-path record (`prev` null, or a checkpoint-only resume) never deletes through
  // the `prevFiles` pass below, so a node the current plan no longer carries survives. The sweep itself
  // lives in `sweepStaged` (module level); it fills `leftovers` in place and returns the counts.
  const doSweep = (sweep === undefined ? prev === null : Boolean(sweep)) && stagedExisted;
  const leftovers = { count: 0, names: [] };
  if (doSweep) {
    const swept = sweepStaged({ entries, entryItems, dirs, stagedRoot, fsImpl, leftovers, manifest });
    counts.swept += swept.swept;
    counts.deleted += swept.deleted;
  }

  // Directory mtimes for the directories this run created, set after every write and removal (both update
  // a parent's mtime), exactly as copyDir sets its own directory's mode/mtime after the children.
  for (const dir of newDirs) {
    try {
      fsImpl.utimesSync(dir.stagedAbs, dir.atime, dir.mtime);
    } catch {
      // HANDLE: an mtime is cosmetic (verify and checkEqual compare mode and bytes, never a directory's
      // mtime); a filesystem that refuses the call must not fail an otherwise good sync.
    }
  }

  // Deletions: every recorded source path the current plan no longer carries has its staged destination
  // removed; a directory left empty by those removals is removed too (applyFiles would not have created
  // it). A directory the current plan DOES create is never pruned, so an empty source directory survives.
  const protectedDirs = new Set([...dirs.values()].map((dir) => dir.stagedAbs));
  const migrateDir = path.join(stagedRoot, MIGRATE_DIR_NAME);
  const pruneEmpty = (startDir) => {
    let dir = startDir;
    for (;;) {
      const rel = path.relative(stagedRoot, dir);
      if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return;
      if (dir === migrateDir || protectedDirs.has(dir)) return;
      try {
        // The PARENT of a directory that is removed must be writable, and it may carry a read-only source
        // mode (this walk climbs through directories the current plan still carries): owner write for the
        // rmdir, restored after, and NOTHING created -- the climb has usually just removed the child, and a
        // creating wrapper would put it straight back.
        withWritableParent(path.dirname(dir), () => fsImpl.rmdirSync(dir), fsImpl);
        counts.deleted += 1;
      } catch {
        // expected: non-empty (another entry still owns a child), already gone, or a parent that cannot be
        // made writable -- all of which mean this directory is not one this run can prune
        return;
      }
      dir = path.dirname(dir);
    }
  };

  // Remove the nodes a flipped brand-dir rename left behind at their OLD path (see `relocateStale`).
  // Runs before the deletion pass; the two share `counts.deleted` and `pruneEmpty`, and neither removes a
  // path the other still needs.
  relocateStale({ bySrc, dirs, prevFiles, stagedRoot, fsImpl, counts, pruneEmpty, manifest });

  const curRels = new Set();
  for (const item of bySrc.values()) curRels.add(item.srcRel);
  for (const dir of dirs.values()) curRels.add(dir.srcRel);
  for (const rel of Object.keys(prevFiles)) {
    if (curRels.has(rel)) continue;
    const old = prevFiles[rel];
    if (!old || typeof old.dstRel !== 'string') continue;
    const dstAbs = path.join(stagedRoot, ...old.dstRel.split('/'));
    // The source path is gone from the plan, so its target is removed here: the manifest must stop naming
    // it (and, for a directory, everything it held), or verify-files would expect a target this pass deleted.
    manifest.dropUnder(old.dstRel);
    if (old.type === 'dir') {
      pruneEmpty(dstAbs);
      continue;
    }
    try {
      // The file's directory may carry a read-only source mode: owner write for the unlink, restored after
      // (nothing created: the directory is the one the previous run recorded this file in, or one this
      // plan still carries).
      withWritableParent(path.dirname(dstAbs), () => fsImpl.unlinkSync(dstAbs), fsImpl);
      counts.deleted += 1;
    } catch (error) {
      if (error && error.code === 'ENOENT') { pruneEmpty(path.dirname(dstAbs)); continue; } // expected: already gone
      if (error && (error.code === 'EISDIR' || error.code === 'EPERM')) { pruneEmpty(dstAbs); continue; }
      throw error; // RETHROW: any other failure must not be read as "removed"
    }
    pruneEmpty(path.dirname(dstAbs));
  }

  manifest.flush();

  // The directory pass, LAST of all -- after the manifest write, which itself lands in a directory the
  // plan may carry (`migrate/`): writing a child updates the parent's mtime, and a directory cannot hold
  // another child once its r-x mode is on, so every directory the current plan carries gets its EXACT
  // source mode here. That is also how a source directory whose MODE changed is carried, even when no file
  // under it moved.
  for (const dir of dirs.values()) {
    let stat;
    try {
      stat = fsImpl.lstatSync(dir.stagedAbs);
    } catch {
      stat = null; // expected: a directory this run pruned is simply not there to set a mode on
    }
    if (!stat || !stat.isDirectory()) continue;
    if ((Number(stat.mode) & 0o7777) !== dir.mode) setMode(dir.stagedAbs, dir.mode);
  }
  const manifestObject = manifest.manifest();
  const vanishedAll = mergeVanished(vanished, copyState);
  counts.vanished = vanishedAll.count;
  return {
    manifest: manifestObject,
    state,
    counts,
    vanished: vanishedAll,
    // Kept for callers/receipts that read it: no entry is redone whole any more, so it is always empty.
    fullEntries: [],
    checkpoint: { wrote: cp ? cp.wrote : 0 },
    leftovers,
    ms: Date.now() - started,
  };
}

module.exports = {
  syncFiles,
  rebasePlan,
  // The plan walk, its node record and the change-detection predicate: exported so the LOW-DISK file
  // proof (sync/file-proof.js) expands a plan EXACTLY the way `syncFiles` does -- the same
  // skips, the same brand-directory rename, the same `spec` fields -- instead of re-implementing the walk
  // and drifting from it.
  expandPlan,
  snapshotStat,
  statType,
  isUnchanged,
  STATE_SCHEMA,
  // The staged manifest writer, exported so a test can exercise `drop`/`dropUnder` at scale without a
  // filesystem fixture (the O(1) drop path).
  makeManifest,
};
