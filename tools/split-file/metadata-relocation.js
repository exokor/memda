'use strict';

// Prove that a STAGED split manifest and the plan beside it are the SAME split as a manifest/plan
// pair HEAD already holds, RELOCATED -- so tools/check-isolated-commit.js does not read the correction
// as a brand-new split owing a proof and a `Split-File:` trailer it never needed.
//
// Why the checker needs this. The split-commit rule admits a split commit only when `lint/split-manifests/<slug>.json`
// is staged together with the plan `planPathFor(manifest.entry)` names, and `split-file.js verify
// --staged` reproduces the ledger edits. Both paths are derived from the manifest's CURRENT entry. A
// move of a split -- the CTM test-tier relocation, the CTM directory rename -- retargets every path
// value the manifest and the plan spell. Earlier attempts kept the ORIGINAL metadata FILENAMES for
// that move and were wrong: tools/logical-source.js planPathFor, the export's split-ledger check
// and tools/split-file/{verify,rebase}.js all derive the metadata name from the
// CURRENT entry, so a plan left under the historical name is a plan no consumer can find (the OSS
// export exits 2 with OSS_SPLIT_LEDGER: "exported entry ... has no canonical plan ..."). The fix
// is to rename BOTH metadata files to the current-entry slug and to reproduce, byte for byte, the
// two generated files the producer derives its headers from. That is the state this proof recognizes.
//
// One parser, two readers. `parseStagedChanges` is the shared strict NUL-framed Git raw
// parser for relocation and rename-retarget checks (`git diff --cached --raw --no-abbrev -z --find-renames=100%`); the pre-existing
// `stagedIdenticalRenames` adapter in tools/check-isolated-commit.js now FILTERS its records (status
// R100 with equal modes AND equal object ids) instead of carrying a second parser of its own. Nothing
// here shells out: the raw text is read once per proof by the caller and handed in already parsed.
//
// What a proved relocation is -- every clause is required, and an input this module cannot read (or
// that is malformed, partial, ambiguous, a copy, or contains any extra edit) makes it return false,
// which leaves the manifest on the ordinary split path (its plan must be staged, `verify --staged`
// must pass, and the message must carry its trailer):
//
//   * the staged manifest sits at the CANONICAL name for its own entry
//     (`lint/split-manifests/<slug(entry)>.json`, tools/split-file/emit-cjs.js slugFor) -- a manifest
//     under an alias is not this proof;
//   * exactly ONE manifest path this commit removes from the index proves the pair -- zero or several
//     is ambiguous and refused;
//   * THAT manifest is HEAD's, it too sits at the canonical name for ITS entry, and the two entries
//     differ (that difference is what moved every path value). Both entries are safe repo-relative
//     paths;
//   * each side's `planSha256` is the exact SHA-256 of that side's plan bytes, the plan is the
//     canonical `planPathFor(entry)` of its own entry, and each plan names that entry and its own
//     layout directory (`plan.layout.dir`, the entry with its final extension dropped). A pair whose
//     plan speaks for a different split is refused however cleanly it re-hashes;
//   * the OLD manifest's emitted files are exactly one layout-directory prefix substitution away from
//     the NEW manifest's -- no dropped file, no extra file, no duplicate target, nothing kept at its
//     old path -- and the metadata files themselves join that same closure (old manifest/plan, new
//     manifest/plan);
//   * the commit's raw records carry every one of those pairs: `R100` with equal modes and equal
//     object ids, or a delete of the old path plus an add of the new one, and in both shapes the
//     modes are equal REGULAR-file modes (100644/100755). A similarity score on its own is never
//     admission; an edit, a mode change or a symlink is not a relocation. The old paths are gone from
//     the index and the new paths are absent from HEAD (a copy or a pre-existing target is refused).
//     "Absence" is read only from a reader that ANSWERED: a read that fails (throws) refuses, because
//     an unreadable revision cannot establish that a path is gone;
//   * the bytes are read on both sides. The five untouched emitted files are byte-identical. The
//     loader is byte-identical after the producer's own six-comment header
//     (`entryHeader(plan, planPath)`, tools/split-file/emit-cjs.js) at byte 0. The state file is
//     exactly the producer's `stateText(planPath)`. No comment stripping, no caller-supplied text;
//   * only then must the staged JSON equal the HEAD JSON with exactly those path values retargeted,
//     and the manifest's `planSha256` updated to the digest of the staged plan -- same ranges, same
//     sourceSha256, same names, same order, nothing else.
//
// Every input is INJECTED (`manifestPath`, `readStaged`, `readHead`, `changes`, `planPathFor`,
// `retargetRenamedPaths`), so the proof is pure and testable without a repository. A reader that
// THROWS is "cannot prove": the boolean contract is total, so a fault can never escape as an exception
// and can never be read as consent. That is spelled two ways on purpose -- a POSITIVE read swallows the
// fault to null and its caller then refuses (`typeof text !== 'string'`, or unequal bytes), while the
// ABSENCE legs (isAbsent) refuse on the fault itself, because there a swallowed null would FABRICATE
// the proof. Only the CALL to an injected callback is wrapped; this module's own steps stay unguarded,
// so a programming error still surfaces. The caller must never consult MERGE_HEAD to reach this proof:
// inheriting a split from the other parent is the separate split-inheritance rule, and only an explicit
// `mergeCommit === true` reaches it.

const path = require('node:path');
const crypto = require('node:crypto');
const { entryHeader, stateText, slugFor } = require('./emit-cjs.js');

// tools/split-file/emit-cjs.js MANIFEST_DIR, spelled once here so the canonical-name rule below has a
// single source of truth in this module.
const MANIFEST_DIR = 'lint/split-manifests';

// Git object ids are SHA-1 (40 hex) today and SHA-256 (64 hex) when the repository uses it.
const OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
// Git writes every mode as six octal digits: `100644`, `100755`, `120000`, `160000`, `040000`,
// `000000` (the null mode a delete/add record carries on the side that has no blob).
const MODE_RE = /^[0-7]{6}$/;
// The status letter, plus the score a record may carry: R and C always (`R100`), M for a rewrite
// (`M80`). The letters are exactly git-diff(1)'s: A added, C copied, D deleted, M modified, R
// renamed, T type changed, U unmerged, X unknown. The three digits bound the score's WIDTH; the
// percentage bound (0..100) is checked where the record is read.
const STATUS_RE = /^([ACDMRTUX])([0-9]{1,3})?$/;
// Modes the relocation proof accepts: a REGULAR file, on both sides of every pair.
const REGULAR_MODES = new Set(['100644', '100755']);

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// The same rule tools/check-isolated-commit.js applies to a trailer entry and a manifest entry (and the
// same one tools/split-file.js apply enforces on a plan): absolute paths, `~` and any `..` segment are
// refused, so a relocation can never spell a path outside the repository.
function isSafeRepoRelative(value) {
  if (typeof value !== 'string' || !value) return false;
  if (path.isAbsolute(value) || value.startsWith('/') || value.startsWith('~')) return false;
  return !value.split('/').includes('..');
}

// `packages/ctm/tests-integration/x.test.js` -> `packages-ctm-tests-integration-x.test.js.json`:
// the canonical manifest name for an entry (tools/split-file/emit-cjs.js slugFor + MANIFEST_DIR).
function manifestPathFor(entry) {
  return `${MANIFEST_DIR}/${slugFor(entry)}.json`;
}

// A `lint/split-manifests/<name>.json` path: exactly the shape isSplitManifest accepts in the checker.
function isSplitManifestPath(value) {
  const parts = String(value).split('/');
  return parts.length === 3 && parts[0] === 'lint' && parts[1] === 'split-manifests'
    && parts[2].endsWith('.json');
}

// `packages/ctm/tests-integration/x.test.js` -> `packages/ctm/tests-integration/x.test`:
// the split's LAYOUT directory -- the companion tree holding its state/parts/init files
// (`plan.layout.dir`). Derived from the entry the same way `tools/split-file.js apply` derives it.
function layoutDirFor(entry) {
  return String(entry).replace(/\.[^.]*$/, '');
}

// The readers are the caller's I/O (the index, HEAD, or a meta-test's fixture). For a POSITIVE read --
// content the proof must compare -- a reader that THROWS is "cannot prove", exactly like one that
// returns null: the caller's `typeof text !== 'string'` (or the byte comparison) then refuses. Absence
// is the one thing an unreadable revision must NOT be allowed to establish; see isAbsent below.
function readOrNull(read, rel) {
  try {
    return read(rel);
  } catch {
    return null; // HANDLE: an unreadable revision is not evidence of a relocation.
  }
}

// The NEGATIVE leg: the proof claims `rel` is GONE from `reader`'s revision (the old path no longer in
// the index, the new path not yet in HEAD). Only a reader that actually ANSWERED may support that, so
// the catch here returns FALSE -- "cannot prove absence" -- and never a swallowed `null` that the caller
// would read as proof. (The two legs are different questions: an unreadable revision refutes nothing.)
function isAbsent(reader, rel) {
  let value;
  try {
    value = reader(rel);
  } catch {
    return false; // HANDLE: a reader that cannot read this path has not proved the path is gone.
  }
  return value === null || value === undefined;
}

// A document is usable only when it parses to a JSON object; an array, a scalar or a syntax error
// proves nothing about a relocation.
function parseJsonObject(text) {
  if (typeof text !== 'string' || !text) return null;
  let value = null;
  try {
    value = JSON.parse(text);
  } catch {
    return null; // HANDLE: an unparsable document is never evidence -- the manifest stays a split.
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

// parseStagedChanges(raw) -> Array<Record> | null
// `git diff --cached --raw --no-abbrev -z --find-renames=100%` writes, per changed path group, one
// header `:<oldMode> <newMode> <oldOid> <newOid> <status>` followed by its path(s), each terminated
// by NUL; a rename or copy header carries TWO paths (old, then new), every other status one. The
// header has exactly five space-separated fields, the modes are six octal digits and the object ids
// are 40 or 64 lowercase hex.
//
// Scores, per git-diff-format: a C or R header ALWAYS carries its similarity score (`R100`), and an M
// header MAY carry one (`M80`) because a rewrite is scored by dissimilarity; no other status is ever
// scored. A score is a percentage, so 0..100 is the whole supported range -- anything above 100, a
// score git would not write on that status, or a missing score on C/R is not a diff this module
// understands.
//
// The whole text is one document: a partial trailing record (the text does not end in NUL), a header
// that is not exactly five fields, an unknown status letter, a repeated path, or a record whose paths
// run off the end all mean the text is NOT a diff this module understands -- `null`, never a
// best-effort prefix. `''` is the empty diff and parses to `[]`. Records are
// `{ oldMode, newMode, oldOid, newOid, status, oldPath, newPath }`; for a single-path status the path
// IS both names, because that is what the record says.
function parseStagedChanges(raw) {
  if (typeof raw !== 'string') return null;
  if (raw === '') return [];
  if (!raw.endsWith('\0')) return null; // a trailing partial record is not a diff
  const fields = raw.split('\0');
  fields.pop(); // the empty field after the final NUL
  const records = [];
  const seen = new Set();
  for (let index = 0; index < fields.length;) {
    const header = fields[index++].split(' ');
    if (header.length !== 5 || !header[0].startsWith(':')) return null;
    const oldMode = header[0].slice(1);
    const newMode = header[1];
    const oldOid = header[2];
    const newOid = header[3];
    const status = header[4];
    if (!MODE_RE.test(oldMode) || !MODE_RE.test(newMode)) return null;
    if (!OID_RE.test(oldOid) || !OID_RE.test(newOid)) return null;
    const parsedStatus = STATUS_RE.exec(status);
    if (!parsedStatus) return null;
    const statusLetter = parsedStatus[1];
    const score = parsedStatus[2];
    const twoPaths = statusLetter === 'R' || statusLetter === 'C';
    if (twoPaths) {
      if (!score) return null; // a rename/copy without its score
    } else if (statusLetter === 'M') {
      // A scored rewrite is a documented record (see above); a bare M is the common case.
    } else if (score) {
      return null; // a score on a status git never scores
    }
    if (score && Number(score) > 100) return null; // a percentage, never above 100
    if (index >= fields.length) return null;
    const oldPath = fields[index++];
    if (!oldPath) return null;
    let newPath = oldPath;
    if (twoPaths) {
      if (index >= fields.length) return null;
      newPath = fields[index++];
      if (!newPath) return null;
    }
    if (seen.has(oldPath) || seen.has(newPath)) return null; // one record per path
    seen.add(oldPath);
    seen.add(newPath);
    records.push({ oldMode, newMode, oldOid, newOid, status, oldPath, newPath });
  }
  return records;
}

// The relocation candidates a staged change set names: every `lint/split-manifests/<name>.json` path
// this commit REMOVES from the index (a delete record, or the old side of a rename). The staged
// manifest itself is never its own candidate. Candidate discovery is not admission -- each one is
// proved in full below, and the caller admits only when exactly one of them holds.
function relocatedManifestCandidates(changes, manifestPath) {
  const candidates = [];
  for (const change of changes) {
    if (change.oldPath === manifestPath) continue;
    if (!isSplitManifestPath(change.oldPath)) continue;
    if (!candidates.includes(change.oldPath)) candidates.push(change.oldPath);
  }
  return candidates;
}

// The raw records for one old -> new pair: an identical-mode, identical-object-id `R100`, or a delete
// of the old path plus an add of the new one. `null` when the commit did not move the pair that way --
// a similarity score alone, an in-place edit, or a copy is never admission.
function rawsForPair(changes, from, to) {
  const removed = changes.filter((change) => change.oldPath === from);
  const added = changes.filter((change) => change.newPath === to);
  const rename = removed.find((change) => change.status === 'R100' && change.newPath === to
    && change.oldMode === change.newMode && change.oldOid === change.newOid);
  if (rename) return { oldMode: rename.oldMode, newMode: rename.newMode };
  const deleted = removed.find((change) => change.status === 'D');
  const addedRecord = added.find((change) => change.status === 'A');
  if (deleted && addedRecord) return { oldMode: deleted.oldMode, newMode: addedRecord.newMode };
  return null;
}

// One verified pair needs the right records AND equal regular-file modes on both sides.
function provesPairRecord(changes, from, to) {
  const record = rawsForPair(changes, from, to);
  if (!record) return false;
  return REGULAR_MODES.has(record.oldMode) && record.oldMode === record.newMode;
}

function provesRelocatedPair({
  oldManifestPath, manifestPath, stagedManifest, newEntry, readStaged, readHead, changes,
  planPathFor, retargetRenamedPaths,
}) {
  // 1. HEAD's manifest, naming an entry that actually moved. Both manifests must sit at the CANONICAL
  //    name for the entry they describe: a manifest under an alias is not this proof -- the
  //    staged one is checked here rather than before the candidates are walked, because the pair is
  //    what is being proved, not the candidate list.
  if (manifestPath !== manifestPathFor(newEntry)) return false;
  const headManifest = parseJsonObject(readOrNull(readHead, oldManifestPath));
  if (!headManifest) return false;
  const oldEntry = headManifest.entry;
  if (!isSafeRepoRelative(oldEntry) || oldEntry === newEntry) return false;
  if (oldManifestPath !== manifestPathFor(oldEntry)) return false;

  // 2. both plans, each pinned by its own manifest's exact digest, each the canonical plan of its own
  //    entry.
  const oldPlanPath = planPathFor(oldEntry);
  const newPlanPath = planPathFor(newEntry);
  if (!isSafeRepoRelative(oldPlanPath) || !isSafeRepoRelative(newPlanPath)) return false;
  if (oldPlanPath === newPlanPath) return false;
  const headPlanText = readOrNull(readHead, oldPlanPath);
  const stagedPlanText = readOrNull(readStaged, newPlanPath);
  if (typeof headPlanText !== 'string' || typeof stagedPlanText !== 'string') return false;
  if (headManifest.planSha256 !== sha256(headPlanText)) return false;
  if (stagedManifest.planSha256 !== sha256(stagedPlanText)) return false;
  const headPlan = parseJsonObject(headPlanText);
  const stagedPlan = parseJsonObject(stagedPlanText);
  if (!headPlan || !stagedPlan) return false;

  // 2b. the plans must be the metadata OF THIS PAIR, checked BEFORE the retarget comparison: both
  //     manifests can carry a perfectly matching digest of a plan that names an unrelated entry or
  //     layout directory, and an unrelated value is simply not a key in the substitution below.
  const oldDir = layoutDirFor(oldEntry);
  const newDir = layoutDirFor(newEntry);
  if (!isSafeRepoRelative(oldDir) || !isSafeRepoRelative(newDir)) return false;
  if (!headPlan.layout || typeof headPlan.layout !== 'object' || Array.isArray(headPlan.layout)) return false;
  if (!stagedPlan.layout || typeof stagedPlan.layout !== 'object' || Array.isArray(stagedPlan.layout)) return false;
  if (headPlan.entry !== oldEntry || stagedPlan.entry !== newEntry) return false;
  if (headPlan.layout.dir !== oldDir || stagedPlan.layout.dir !== newDir) return false;

  // 3. one complete emitted closure, all inside the old entry's layout subtree, all mapping onto the
  //    new manifest's files by the SAME layout-directory substitution -- no dropped file, no extra
  //    file, no duplicate target.
  const oldFiles = headManifest.files;
  const newFiles = stagedManifest.files;
  if (!Array.isArray(oldFiles) || !oldFiles.length) return false;
  if (!Array.isArray(newFiles) || newFiles.length !== oldFiles.length) return false;
  if (!oldFiles.includes(oldEntry) || !newFiles.includes(newEntry)) return false;
  const pairs = [];
  const effective = new Map();
  const targets = new Set();
  for (const file of oldFiles) {
    if (!isSafeRepoRelative(file)) return false;
    if (file !== oldEntry && !file.startsWith(`${oldDir}/`)) return false;
    const target = `${newDir}${file.slice(oldDir.length)}`;
    if (!isSafeRepoRelative(target)) return false;
    if (target !== newEntry && !target.startsWith(`${newDir}/`)) return false;
    if (!newFiles.includes(target) || targets.has(target)) return false;
    targets.add(target);
    pairs.push([file, target]);
    effective.set(file, target);
  }
  // The two metadata files relocate by that same substitution, and the layout directory itself joins
  // the map (no per-file rename covers `layout.dir`, which the plan spells).
  pairs.push([oldManifestPath, manifestPath], [oldPlanPath, newPlanPath]);
  effective.set(oldEntry, newEntry);
  effective.set(oldDir, newDir);

  // 4. the commit's own records, plus the index/HEAD facts they imply: every old path is gone from
  //    the index and every new path is absent from HEAD, and each pair moved by a delete/add or an
  //    identical-blob R100 with equal regular-file modes.
  for (const [from, to] of pairs) {
    if (!provesPairRecord(changes, from, to)) return false;
    if (!isAbsent(readStaged, from)) return false;
    if (!isAbsent(readHead, to)) return false;
  }

  // 5. the bytes, read independently on both sides. The loader is the producer's six-comment header
  //    (re-derived from the plan being proved, never copied) followed by identical bytes; the state
  //    file is EXACTLY the producer's stateText for its own plan; every other emitted file is
  //    byte-identical.
  const oldStatePath = headManifest.state;
  const newStatePath = stagedManifest.state;
  if (typeof oldStatePath !== 'string' || typeof newStatePath !== 'string') return false;
  if (!oldFiles.includes(oldStatePath) || !newFiles.includes(newStatePath)) return false;
  const headHeader = `${entryHeader(headPlan, oldPlanPath).join('\n')}\n`;
  const stagedHeader = `${entryHeader(stagedPlan, newPlanPath).join('\n')}\n`;
  const headLoaderText = readOrNull(readHead, oldEntry);
  const stagedLoaderText = readOrNull(readStaged, newEntry);
  if (typeof headLoaderText !== 'string' || typeof stagedLoaderText !== 'string') return false;
  if (!headLoaderText.startsWith(headHeader) || !stagedLoaderText.startsWith(stagedHeader)) return false;
  if (headLoaderText.slice(headHeader.length) !== stagedLoaderText.slice(stagedHeader.length)) return false;
  if (readOrNull(readHead, oldStatePath) !== stateText(oldPlanPath)) return false;
  if (readOrNull(readStaged, newStatePath) !== stateText(newPlanPath)) return false;
  for (const [from, to] of pairs) {
    if (from === oldEntry || from === oldStatePath) continue; // the two producer-generated files
    if (from === oldManifestPath || from === oldPlanPath) continue; // the metadata, compared as JSON
    const before = readOrNull(readHead, from);
    const after = readOrNull(readStaged, to);
    if (typeof before !== 'string' || typeof after !== 'string' || before !== after) return false;
  }

  // 6. and only now the JSON: the staged plan and manifest must be the HEAD ones with exactly those
  //    path values substituted (same ranges, same sourceSha256, same names, same order), the manifest
  //    carrying the staged plan's digest.
  const planCounter = { n: 0 };
  if (JSON.stringify(retargetRenamedPaths(headPlan, effective, planCounter)) !== JSON.stringify(stagedPlan)) return false;
  if (planCounter.n === 0) return false;
  const manifestCounter = { n: 0 };
  const retargetedManifest = retargetRenamedPaths(headManifest, effective, manifestCounter);
  if (manifestCounter.n === 0) return false;
  if (!retargetedManifest || typeof retargetedManifest !== 'object' || Array.isArray(retargetedManifest)) return false;
  retargetedManifest.planSha256 = stagedManifest.planSha256;
  return JSON.stringify(retargetedManifest) === JSON.stringify(stagedManifest);
}

// isSplitMetadataRelocation({ manifestPath, readStaged, readHead, changes, planPathFor,
// retargetRenamedPaths }) -> boolean; false on any unproved input.
function isSplitMetadataRelocation({
  manifestPath, readStaged, readHead, changes, planPathFor, retargetRenamedPaths,
} = {}) {
  if (typeof manifestPath !== 'string' || !manifestPath) return false;
  if (typeof readStaged !== 'function' || typeof readHead !== 'function') return false;
  if (typeof planPathFor !== 'function' || typeof retargetRenamedPaths !== 'function') return false;
  if (!Array.isArray(changes) || changes.length === 0) return false;

  const stagedManifest = parseJsonObject(readOrNull(readStaged, manifestPath));
  if (!stagedManifest) return false;
  const newEntry = stagedManifest.entry;
  if (!isSafeRepoRelative(newEntry)) return false;

  const proved = relocatedManifestCandidates(changes, manifestPath).filter((oldManifestPath) =>
    provesRelocatedPair({
      oldManifestPath, manifestPath, stagedManifest, newEntry, readStaged, readHead, changes,
      planPathFor, retargetRenamedPaths,
    }));
  return proved.length === 1;
}

module.exports = {
  isSplitMetadataRelocation,
  parseStagedChanges,
  manifestPathFor,
  isSplitManifestPath,
  layoutDirFor,
  isSafeRepoRelative,
};
