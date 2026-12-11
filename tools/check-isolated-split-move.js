'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
// The one canonical manifest name for an entry (emit-cjs slugFor + MANIFEST_DIR).
const { manifestPathFor: canonicalManifestPathFor } = require('./split-file/metadata-relocation.js');

module.exports = function createSplitMoveGuards({ MANIFEST_DIR, planPathFor, stagedBytes, parentBytes, isSafeRepoRelative, isSplitManifest }) {
// --- Split move -----------------------------------------------------------------------------
//
// tools/split-file.js emits lint/split-manifests/<slug>.json AND lint/split-plans/<slug>.json for the
// entry it split, and both name that entry's path. A move of
// packages/ctm/tests/usage-ledger-read.test.js and its split dir to tests-integration/
// left the ledgers naming the tests/ paths: nothing refused it, main went red
// (tests/split-file-emit.test.js, "2 problem(s)"), and the repair could not even be committed --
// the split-commit proof above replays the plan against the UNSPLIT original, which no longer exists
// at the old path (a ledger-only move, then a headers-only fix). These are the two rules that pair
// closes that gap:
//
//   (a) THE PROOF. A staged manifest whose entry changed is admitted when the HEAD manifest it
//       replaced (deleted or rewritten in this commit) and its plan are the old bytes with every path
//       substituted -- only planSha256 moves with the plan -- and every file the manifest declares is
//       the HEAD bytes with ONLY the leading `//` header comment lines retargeted.
//   (b) THE REFUSAL. A file a HEAD manifest declares (entry, state, files[]) may not be renamed or
//       deleted unless the same commit carries that manifest's own change (rewritten for the move, or
//       deleted for an un-split). The gate half is tools/split-ledger-lint.js, for a commit that
//       skipped the hook.

const SPLIT_MOVE_RULE = 'G-6 split move: a split\'s manifest and plan name the '
  + 'entry they describe, so a commit that moves or deletes a file the manifest generated must carry '
  + 'that manifest and its plan too (move the manifest and plan with it, or leave the files alone)';

// The split dir a split entry owns: the entry path without its extension (the plan's layout.dir).
function splitDirFor(entry) {
  return String(entry).replace(/\.[^.\/]*$/, '');
}

// The (from -> to) substitutions a split move implies, longest first: the entry path, the split dir it
// owns (a prefix of the entry) and the ledger slug the manifest's file name and the plan's path both
// repeat. One small derivation, so the proof and anything else that retargets the ledgers agree.
function splitMoveSubstitutions(entryOld, entryNew) {
  const slugOf = (entry) => path.posix.basename(planPathFor(entry)).replace(/\.json$/, '');
  return [
    { from: String(entryOld), to: String(entryNew) },
    { from: splitDirFor(entryOld), to: splitDirFor(entryNew) },
    { from: slugOf(entryOld), to: slugOf(entryNew) },
  ].filter(({ from, to }) => from && from !== to);
}

// Apply the substitution in ONE pass, longest `from` first: the split dir is a prefix of its entry
// path (the entry must win) and a replacement is never rescanned.
function applySplitMoveText(text, pairs) {
  if (!pairs.length) return String(text);
  const pattern = new RegExp(pairs.map(({ from }) => from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  const byFrom = new Map(pairs.map((pair) => [pair.from, pair.to]));
  return String(text).replace(pattern, (match) => byFrom.get(match));
}

// The leading `//` comment block of a generated file (tools/split-file's header lines) and the rest.
// Only the header may name the entry or the plan: the body must be byte-identical.
function splitHeaderAndBody(text) {
  const lines = String(text).split('\n');
  let end = 0;
  while (end < lines.length && lines[end].startsWith('//')) end += 1;
  return { header: lines.slice(0, end), body: lines.slice(end).join('\n') };
}

// The staged generated file is the HEAD bytes with the substitution applied to the leading header
// lines ONLY, and EITHER spelling of those lines is admitted: a verbatim `git mv` leaves the OLD
// header and the commit that follows fixes it. The body is
// byte-identical either way, so a hand-edited generated line is never admitted.
function headerOnlySplitMove(staged, head, pairs) {
  const left = splitHeaderAndBody(staged);
  const right = splitHeaderAndBody(head);
  if (left.header.length !== right.header.length) return false;
  if (left.body !== right.body) return false;
  return right.header.every((line, index) => left.header[index] === line
    || left.header[index] === applySplitMoveText(line, pairs));
}

// The files a manifest declares: its entry, its state object and every file it emitted. An unreadable
// or malformed manifest declares nothing -- its own lint (tools/split-ledger-lint.js) fails closed on
// it, and no admission should rest on bytes nothing can parse.
function manifestDeclaredFiles(text) {
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    return [];
  }
  const declared = [manifest?.entry, manifest?.state, ...(Array.isArray(manifest?.files) ? manifest.files : [])];
  return declared.filter((rel) => typeof rel === 'string' && rel);
}

// The entry a manifest names, or '' when the bytes are not a manifest.
function manifestEntryOf(text) {
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    return '';
  }
  return manifest && typeof manifest.entry === 'string' ? manifest.entry : '';
}

function splitManifestSha(text) {
  try {
    const manifest = JSON.parse(text);
    return typeof manifest?.planSha256 === 'string' ? manifest.planSha256 : null;
  } catch {
    return null;
  }
}

// This commit's status rows for the index: `{ status, oldPath, newPath }` (the same
// `git diff --cached --raw -z` read unchangedCtmRelocations uses). Git prints ONE path unless it pairs
// a rename or copy, so `oldPath` is the old path for D/R/C and the current path for A/M/
// (`newPath` exists only for R/C). A meta-test injects `options.stagedStatuses`; no repository and no
// index is simply no rows.
function stagedStatusRows(options = {}) {
  if (Array.isArray(options.stagedStatuses)) return options.stagedStatuses;
  if (typeof options.readStatusRows === 'function') return options.readStatusRows();
  let raw;
  try {
    raw = execFileSync('git', ['diff', '--cached', '--raw', '--no-abbrev', '-z', '--find-renames'], {
      cwd: options.cwd || process.cwd(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
      env: options.env, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return []; /* expected: no repository and no index -- nothing is staged to refuse */
  }
  const rows = [];
  const fields = raw.split('\0');
  for (let index = 0; index < fields.length && fields[index];) {
    const header = fields[index++].split(' ');
    const status = (header[4] || '').charAt(0);
    const oldPath = fields[index++];
    rows.push({ status, oldPath, newPath: /^[RC]/.test(status) ? fields[index++] : undefined });
  }
  return rows;
}

function headManifestPaths(options = {}) {
  try {
    return execFileSync('git', ['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', MANIFEST_DIR], {
      cwd: options.cwd || process.cwd(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
      env: options.env, stdio: ['ignore', 'pipe', 'ignore'],
    }).split('\0').filter(isSplitManifest);
  } catch {
    return []; /* expected: no repository or no HEAD -- no manifest declares anything */
  }
}

// The HEAD manifests whose bytes mention one of `paths` -- ONE `git grep` process, with every hit then
// read and checked against its own declared files, so a substring is never mistaken for a declaration.
// A repository where grep cannot run at all falls back to the plain tree walk, so the rule never stops
// applying just because one probe failed.
function headManifestsDeclaring(paths, options = {}) {
  if (Array.isArray(options.headManifests)) return options.headManifests;
  if (typeof options.readHeadManifests === 'function') return options.readHeadManifests(paths);
  let names = null;
  const grep = spawnSync('git', [
    'grep', '-l', '-F', '-z', ...paths.flatMap((rel) => ['-e', rel]), 'HEAD', '--', MANIFEST_DIR,
  ], { cwd: options.cwd || process.cwd(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: options.env });
  if (grep.status === 0 || grep.status === 1) {
    names = String(grep.stdout || '').split('\0').filter(Boolean)
      .map((line) => line.replace(/^HEAD:/, '')).filter(isSplitManifest);
  } else {
    names = headManifestPaths(options);
  }
  const manifests = [];
  for (const manifest of names) {
    const text = parentBytes('HEAD', manifest, options);
    if (typeof text === 'string') manifests.push({ manifest, text });
  }
  return manifests;
}

// Rule (b): moving or deleting a file a HEAD manifest generated without carrying that manifest is
// exactly the gap this rule closes. One violation per file, naming the manifest that declares it.
function orphanedSplitMoves(options = {}) {
  const rows = stagedStatusRows(options);
  const moved = rows.filter((row) => row.status === 'D' || /^[RC]/.test(row.status));
  if (!moved.length) return [];
  const staged = new Set(rows.flatMap((row) => [row.oldPath, row.newPath]).filter(Boolean));
  const violations = [];
  const paths = [...new Set(moved.map((row) => row.oldPath))];
  for (const { manifest, text } of headManifestsDeclaring(paths, options)) {
    if (staged.has(manifest)) continue; // this commit carries the manifest (moved, rewritten or gone)
    const declared = new Set(manifestDeclaredFiles(text));
    for (const row of moved) {
      if (declared.has(row.oldPath)) violations.push({ file: row.oldPath, manifest });
    }
  }
  return violations;
}

function splitMoveRefusal(violations) {
  const lines = violations.map((item) => `  split file moved without its ledgers: ${item.file} is `
    + `declared by ${item.manifest}; move the manifest and plan in the same commit (G-6 split move)`);
  return `${SPLIT_MOVE_RULE}\n${lines.join('\n')}`;
}

// The manifest the staged manifest moved FROM: the HEAD manifest this commit deletes, the one Git
// pairs the rename with, or the same path when the commit rewrites it in place. Every candidate comes
// from this commit's own status rows (plus one HEAD read), so nothing walks the whole manifest
// directory to answer it.
function movedManifestCandidates(manifestPath, options = {}) {
  const candidates = [];
  for (const row of stagedStatusRows(options)) {
    if (!isSplitManifest(row.oldPath)) continue;
    if (row.status === 'D') candidates.push(row.oldPath);
    else if (/^[RC]/.test(row.status) && row.newPath === manifestPath) candidates.push(row.oldPath);
  }
  if (parentBytes('HEAD', manifestPath, options) !== null) candidates.push(manifestPath);
  return [...new Set(candidates)];
}

// Rule (a) for ONE staged split: the move proof, or null when this commit is not a proved move of an
// existing split (a genuine NEW split falls through to splitVerifyResult, unchanged).
function splitMoveProof(split, options = {}) {
  const manifestPath = split.manifestPath;
  const stagedManifest = stagedBytes(manifestPath, options);
  if (stagedManifest === null || stagedManifest === undefined) return null;
  const entryNew = manifestEntryOf(stagedManifest);
  if (!entryNew || !isSafeRepoRelative(entryNew)) return null;
  // A split has ONE canonical metadata identity, the
  // manifest named for its CURRENT entry. A moved split's manifest left under its historical (alias)
  // name is not a proved move, however faithful its bytes: export, logical-source and verify all
  // derive the name from the entry, and an alias breaks the export.
  if (manifestPath !== canonicalManifestPathFor(entryNew)) return null;
  try {
    for (const manifestOld of movedManifestCandidates(manifestPath, options)) {
      const headManifest = parentBytes('HEAD', manifestOld, options);
      if (typeof headManifest !== 'string') continue;
      const entryOld = manifestEntryOf(headManifest);
      if (!entryOld || !isSafeRepoRelative(entryOld) || entryOld === entryNew) continue;
      if (manifestOld !== canonicalManifestPathFor(entryOld)) continue;
      const proof = provedSplitMove({ entryOld, entryNew, manifestOld, manifestPath, headManifest, stagedManifest, options });
      if (proof) return proof;
    }
  } catch {
    // HANDLE: a faulted index/HEAD read cannot prove a move -- an unreadable revision is
    // never evidence of presence or absence -- so the manifest keeps its ordinary split proof
    // (splitVerifyResult), which refuses it unless verify reproduces it.
    return null;
  }
  return null;
}

// The four conditions of rule (a), for one (old entry -> new entry) candidate.
function provedSplitMove({ entryOld, entryNew, manifestOld, manifestPath, headManifest, stagedManifest, options }) {
  const pairs = splitMoveSubstitutions(entryOld, entryNew);
  if (!pairs.length) return null;
  const planOld = planPathFor(entryOld);
  const planNew = planPathFor(entryNew);
  // (2) the plan followed the entry: the old bytes with every path substituted, and the old path is
  // gone from the index (renamed or deleted). planSha256 is the sha256 of the RAW staged plan bytes.
  const stagedPlan = stagedBytes(planNew, options);
  const headPlan = parentBytes('HEAD', planOld, options);
  if (typeof stagedPlan !== 'string' || typeof headPlan !== 'string') return null;
  if (applySplitMoveText(headPlan, pairs) !== stagedPlan) return null;
  if (planOld !== planNew && stagedBytes(planOld, options) !== null) return null;
  // (3) the manifest is the old manifest with the paths substituted; only planSha256 may differ, and
  // it must be the sha256 tools/split-file/emit-cjs.js readPlan computes (sha256 of the raw file).
  const digestOld = JSON.stringify(splitManifestSha(headManifest));
  const digestNew = JSON.stringify(splitManifestSha(stagedManifest));
  if (digestOld === 'null' || digestNew === 'null') return null;
  if (crypto.createHash('sha256').update(stagedPlan).digest('hex') !== JSON.parse(digestNew)) return null;
  if (applySplitMoveText(headManifest, pairs).replace(digestOld, digestNew) !== stagedManifest) return null;
  // (4) every file the manifest declares exists in the index and is the HEAD bytes with only the
  // leading header lines retargeted. HEAD holds them at the NEW path when an earlier commit moved them
  // (the real case) and at the OLD one when this commit is the move.
  const inverse = pairs.map(({ from, to }) => ({ from: to, to: from }));
  for (const rel of new Set(manifestDeclaredFiles(stagedManifest))) {
    const staged = stagedBytes(rel, options);
    if (typeof staged !== 'string') return null;
    const headNew = parentBytes('HEAD', rel, options);
    const head = headNew === null || headNew === undefined
      ? parentBytes('HEAD', applySplitMoveText(rel, inverse), options)
      : headNew;
    if (typeof head !== 'string' || !headerOnlySplitMove(staged, head, pairs)) return null;
  }
  return {
    ok: true,
    exemption: 'split-move',
    entry: entryNew,
    manifestOld,
    manifestPath,
    plan: planNew,
    reason: `split move admitted: ${entryOld} -> ${entryNew}; the manifest and plan followed their `
      + 'files and only planSha256 moved (G-6 split move)',
  };
}

  return { SPLIT_MOVE_RULE, splitMoveSubstitutions, splitMoveProof, orphanedSplitMoves, splitMoveRefusal, stagedStatusRows };
};
