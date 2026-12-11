'use strict';
const S = require('../state');
const pisInside = require('./02-is-inside');
// The brand pair for the overlay KEY map. Required directly, not read off `S`: init/01 assigns
// `S.LEGACY`/`S.CURRENT` LAST, after every part is evaluated, so a module-level read would be undefined.
const { CURRENT, LEGACY } = require('../../../brand');
const fs = require('node:fs');
const path = require('node:path');
// Patterns 5/19: the exact-mode chmod and the atomic rename both live in the platform seam, so
// every temp+rename write below reaches the primitive through here instead of a raw chmodSync/renameSync.
const { chmodPortable } = require('../../../../../shared/platform/secure-fs.js');
const { renameReplaceSync } = require('../../../../../shared/platform/fs-replace.js');

// An overlay layer (`<home>/overlays/<layer>`, packages/shared/overlays.js:48) is a directory of
// `<name>.json` override files whose KEYS are feature-flag ids spelled `<brand>_<brand>_<name>` (e.g.
// `<legacy>_<legacy>_telemetry`). On a real box the layer is a SYMLINK pointing at a git checkout
// OUTSIDE both homes. The old rule recreated the link inside the migrated home (02-is-inside.js
// copyEntry's symlink branch); a later rename then wrote THROUGH it into the checkout the still-running
// legacy host was reading, and that host crash-looped on the unknown flag id it found there
// (packages/agent/lib/feature-manifest.js:764 -- that throw is NOT relaxed here).
//
// So an overlay layer is TRANSLATED, never carried as a link:
//
//   * the layer SOURCE may be a symlink; it is READ THROUGH (`realpathSync`), because the source is the
//     read side and the migrated data is on the other end;
//   * the layer DESTINATION is always a REAL directory tree -- no link is ever created under it;
//   * each regular file's JSON object KEYS go through the RUN's own name map (`maps.mapName`, the same
//     map every other name in the run goes through: whole-token brand spellings from brand.js, plus the
//     run's own `--path-alias` brand pair). Never a regex prefix rewrite, and `mapName` is idempotent,
//     so a key already in the current spelling is kept as written -- never double-mapped. A non-JSON
//     file (an overlay layer may hold notes) rides byte-identically.
//   * a key that carries no brand token at all is KEPT as written and REPORTED (`result.overlays
//     .unmapped`): the map is additive, so an id this build does not know is the operator's to look at,
//     never silently dropped.
//   * every write is temp + rename, the source file's mode is preserved, and every destination goes
//     through `assertWritable` -- which now also refuses a destination whose REALPATH leaves
//     `plan.dstRoot` (a link under the target root must not become a write-through).
//   * the step is IDEMPOTENT: a target file that already holds exactly the translated bytes is
//     left untouched, so a second apply is a byte no-op.
//
// A layer link that resolves INSIDE the target root names this run's own output; recursing would read
// back (and re-translate) what the pass is writing, so it is a named REFUSAL, never a recursion.

// A brand TOKEN boundary: keys are `<token>_<token>_<name>`, and a token is a whole brand spelling,
// never a prefix of one (a longer token that merely starts with a brand spelling is not the brand).
// Built from brand.js so the export's own pair is
// the one consulted, and so this file spells no brand literal of its own.
const BRAND_WORDS = new Set([...(LEGACY.spellings || []), ...(CURRENT.spellings || [])]);
function keyCarriesBrand(key) {
  return String(key).split(/[^A-Za-z0-9]+/).some((token) => BRAND_WORDS.has(token));
}

// A nested directory inside a layer is not the overlay contract (`<layer>/<name>.json` is flat,
// packages/shared/overlays.js:36), but a real checkout can hold one. It is carried as REAL
// directories/files, bounded here so a self-referential tree cannot recurse forever.
const OVERLAY_MAX_DEPTH = 32;

// Translate one overlay JSON object's TOP-LEVEL keys through the run's map, keeping every other byte of
// structure (order, values, nesting). Returns the new text plus what it did, so the run can report the
// keys it mapped and the ones it could not classify.
function translateOverlayJson(text, maps) {
  const parsed = pisInside.parseJson(text);
  if (!parsed.ok) return { text, mappedKeys: 0, unmapped: [] }; // HANDLE: an overlay that is not JSON (notes) rides as bytes
  const value = parsed.value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { text, mappedKeys: 0, unmapped: [] };
  const out = {};
  const unmapped = [];
  let mappedKeys = 0;
  let changed = false;
  for (const [key, entry] of Object.entries(value)) {
    const next = maps.mapName(key);
    if (next !== key) {
      mappedKeys += 1;
      changed = true;
    } else if (!key.startsWith('_') && !keyCarriesBrand(key)) {
      // A key with no brand token at all: kept exactly as written, and named for the operator.
      unmapped.push(key);
    }
    // A collision (two legacy keys renaming onto one) is a refusal, never a silent drop.
    pisInside.assignKey(out, next, entry, 'translate-overlay');
  }
  return { text: changed ? pisInside.reserialize(text, out) : text, mappedKeys, unmapped };
}

// Write one translated overlay file: assert the destination, temp + rename, mode preserved, manifest
// recorded. A target that already holds exactly these bytes is left alone.
function writeOverlayFile({ srcFile, dst, maps, plan, manifest, fs: fsImpl }) {
  pisInside.assertWritable(plan, dst, fsImpl);
  const mode = fsImpl.lstatSync(srcFile).mode & 0o7777;
  const { text, mappedKeys, unmapped } = translateOverlayJson(fsImpl.readFileSync(srcFile).toString('utf8'), maps);
  const written = Buffer.from(text, 'utf8');
  let present = false;
  try {
    present = fsImpl.lstatSync(dst).isFile() && fsImpl.readFileSync(dst).equals(written);
  } catch {
    // expected: no target yet (the ordinary case) -- write it below
  }
  if (!present) {
    S.withWritableDir(path.dirname(dst), () => {
      const tmp = `${dst}.${process.pid}.overlay.tmp`;
      fsImpl.writeFileSync(tmp, written, { mode });
      chmodPortable(tmp, mode, { fs: fsImpl }); // `writeFileSync`'s mode is masked by umask; this is exact
      renameReplaceSync(tmp, dst, { fs: fsImpl });
    }, fsImpl, plan.dstRoot);
  }
  const sha256 = pisInside.sha256Of(written);
  const rel = pisInside.manifestRel(plan, dst);
  if (manifest) manifest.record({ rel, action: 'translate-overlay', bytes: written.length, sha256, mode });
  return { rel, name: path.basename(dst), sha256, mode, mappedKeys, unmapped };
}

// Walk a REAL source directory into a REAL destination directory, translating every regular file. The
// loop refusal is applied at every level: a SOURCE that resolves inside the target root is this run's
// own output, and walking it would re-translate what the pass is writing.
function translateOverlayTree(srcDir, dstDir, ctx, depth = 0, out = null) {
  const files = out || [];
  if (depth > OVERLAY_MAX_DEPTH) throw new Error(`translate-overlay: overlay layer nests too deep: ${srcDir}`);
  // A REAL directory already walked (the layer itself, or a link that resolves onto an ancestor of the
  // walk) is skipped: an overlay checkout can hold a link back to its own ancestor (`loop -> .`), and
  // reading through it would recurse until the depth guard threw. This keeps the TERMINATING behaviour
  // of the materializeLinks walk it replaces, keyed on the resolved directory rather than the link path.
  const real = path.resolve(srcDir);
  if (ctx.visited.has(real)) return files;
  ctx.visited.add(real);
  if (pisInside.isInside(ctx.realRoot, path.resolve(srcDir))) {
    throw new Error(`translate-overlay: refusing an overlay layer that resolves inside the target root: ${srcDir}`);
  }
  let stat;
  try {
    stat = ctx.fs.statSync(srcDir); // the directory itself, through any link (srcDir is already resolved)
  } catch (error) {
    if (!pisInside.isVanishedError(error)) throw error; // RETHROW: only a vanished source is tolerated
    pisInside.recordVanished(ctx.plan, ctx.state, srcDir);
    return files;
  }
  if (!stat.isDirectory()) throw new Error(`translate-overlay: an overlay layer is not a directory: ${srcDir}`);
  pisInside.assertWritable(ctx.plan, dstDir, ctx.fs);
  // A stale name at the destination -- the killed attempt's own link or file -- goes first. A REAL
  // directory (a re-run) is kept, so the translation is idempotent.
  try {
    if (!ctx.fs.lstatSync(dstDir).isDirectory()) S.unlinkIfPresent(dstDir, ctx.fs);
  } catch {
    // expected: nothing at the destination yet
  }
  S.openDirForWrite(dstDir, stat.mode, ctx.fs);
  for (const name of ctx.fs.readdirSync(srcDir).sort()) {
    const srcChild = path.join(srcDir, name);
    const dstChild = path.join(dstDir, ctx.maps.mapName(name));
    let childStat;
    try {
      childStat = ctx.fs.lstatSync(srcChild);
    } catch (error) {
      if (!pisInside.isVanishedError(error)) throw error; // RETHROW
      pisInside.recordVanished(ctx.plan, ctx.state, srcChild);
      continue;
    }
    if (childStat.isDirectory()) {
      translateOverlayTree(srcChild, dstChild, ctx, depth + 1, files);
    } else if (childStat.isFile()) {
      files.push(writeOverlayFile({ srcFile: srcChild, dst: dstChild, maps: ctx.maps, plan: ctx.plan, manifest: ctx.manifest, fs: ctx.fs }));
    } else if (childStat.isSymbolicLink()) {
      // A linked entry is READ THROUGH (the source is the read side) and written as a real file/dir --
      // never recreated as a link, which is the whole point of this step.
      let resolved;
      try {
        resolved = ctx.fs.realpathSync(srcChild);
      } catch (error) {
        if (!pisInside.isVanishedError(error)) throw error; // RETHROW
        pisInside.recordVanished(ctx.plan, ctx.state, srcChild);
        continue;
      }
      const target = ctx.fs.statSync(resolved);
      if (target.isDirectory()) translateOverlayTree(resolved, dstChild, ctx, depth + 1, files);
      else if (target.isFile()) files.push(writeOverlayFile({ srcFile: resolved, dst: dstChild, maps: ctx.maps, plan: ctx.plan, manifest: ctx.manifest, fs: ctx.fs }));
      else ctx.skipped += 1; // a socket/fifo/device is transient state, not overlay data
    } else {
      ctx.skipped += 1;
    }
  }
  // The directory's own mode/mtime last: writing a child updates both.
  chmodPortable(dstDir, stat.mode & 0o7777, { fs: ctx.fs });
  ctx.fs.utimesSync(dstDir, stat.atime, stat.mtime);
  return files;
}

/**
 * Translate one overlay LAYER directory into a real destination directory.
 *
 * `srcLayerDir` may be a symlink (a real box's `overlays/<layer>` is one): it is read through
 * `realpathSync`. `dstLayerDir` is always a real directory on return. Every destination goes through
 * `assertWritable`, every file is written temp + rename with its mode preserved, and every entry is
 * recorded on the manifest with action `translate-overlay`. Idempotent: a second call over an unchanged
 * source writes nothing.
 *
 * @returns {{ files: object[], linkSource: string|null, mappedKeys: number, unmapped: object[], skipped: number }}
 */
function translateOverlayLayer({ srcLayerDir, dstLayerDir, maps, plan, manifest = null, state = null, fs: fsImpl = fs }) {
  let stat;
  try {
    stat = fsImpl.lstatSync(srcLayerDir);
  } catch (error) {
    if (!pisInside.isVanishedError(error)) throw error; // RETHROW
    pisInside.recordVanished(plan, state, srcLayerDir);
    return { files: [], linkSource: null, mappedKeys: 0, unmapped: [], skipped: 0 };
  }
  const linkSource = stat.isSymbolicLink() ? fsImpl.readlinkSync(srcLayerDir) : null;
  let realSrc;
  try {
    realSrc = fsImpl.realpathSync(srcLayerDir);
  } catch (error) {
    if (!pisInside.isVanishedError(error)) throw error; // RETHROW
    pisInside.recordVanished(plan, state, srcLayerDir);
    return { files: [], linkSource, mappedKeys: 0, unmapped: [], skipped: 0 };
  }
  const ctx = { maps, plan, manifest, state, fs: fsImpl, realRoot: pisInside.realpathOfExisting(plan.dstRoot, fsImpl), skipped: 0, visited: new Set() };
  const files = translateOverlayTree(realSrc, dstLayerDir, ctx);
  const unmapped = files.flatMap((file) => file.unmapped.map((key) => ({ rel: file.rel, key })));
  return { files, linkSource, mappedKeys: files.reduce((total, file) => total + file.mappedKeys, 0), unmapped, skipped: ctx.skipped };
}

// The plan entry for `overlays` is the CONTAINER (`<srcRoot>/overlays`): a real directory holding one
// directory (or symlink) per layer plus any loose file (the fixture's `overlays/README`). Each child is
// translated by the same rule -- a layer directory and a loose file differ only in nesting -- so nothing
// under the container is dropped and no link is ever recreated.
function translateOverlayContainer(entry, { maps, plan, manifest = null, state = null, fs: fsImpl = fs }) {
  let stat;
  try {
    stat = fsImpl.lstatSync(entry.src);
  } catch (error) {
    if (!pisInside.isVanishedError(error)) throw error; // RETHROW
    pisInside.recordVanished(plan, state, entry.src);
    return { layers: 0, files: 0, mappedKeys: 0, unmapped: [], skipped: 0 };
  }
  const ctx = { maps, plan, manifest, state, fs: fsImpl, realRoot: pisInside.realpathOfExisting(plan.dstRoot, fsImpl), skipped: 0, visited: new Set() };
  const files = [];
  if (stat.isDirectory() || stat.isSymbolicLink()) {
    let realSrc;
    try {
      realSrc = fsImpl.realpathSync(entry.src);
    } catch (error) {
      if (!pisInside.isVanishedError(error)) throw error; // RETHROW
      pisInside.recordVanished(plan, state, entry.src);
      return { layers: 0, files: 0, mappedKeys: 0, unmapped: [], skipped: 0 };
    }
    translateOverlayTree(realSrc, entry.dst, ctx, 0, files);
  } else if (stat.isFile()) {
    files.push(writeOverlayFile({ srcFile: entry.src, dst: entry.dst, maps, plan, manifest, fs: fsImpl }));
  } else {
    ctx.skipped += 1;
  }
  return {
    layers: files.length > 0 ? new Set(files.map((file) => file.rel.split('/').slice(0, -1).join('/'))).size : 0,
    files: files.length,
    mappedKeys: files.reduce((total, file) => total + file.mappedKeys, 0),
    unmapped: files.flatMap((file) => file.unmapped.map((key) => ({ rel: file.rel, key }))),
    skipped: ctx.skipped,
  };
}

exports.translateOverlayJson = translateOverlayJson;
exports.translateOverlayLayer = translateOverlayLayer;
exports.translateOverlayContainer = translateOverlayContainer;
exports.keyCarriesBrand = keyCarriesBrand;
// The per-file writer is re-exported so the incremental SYNC path (`sync/files-delta.js`) writes a
// translated overlay file through the SAME primitive the from-scratch `applyFiles` uses -- assertWritable,
// temp + rename, mode preserved, one manifest record with action `translate-overlay` -- instead of a
// second implementation that could drift from it.
exports.writeOverlayFile = writeOverlayFile;
