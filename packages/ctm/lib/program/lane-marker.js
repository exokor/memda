'use strict';

// The program LANE MARKER — the one piece of repository state that tells the pre-commit hook "this commit
// is a program lane's pre-check: gate it with the focused tier (`tools/test-gate.sh --fast --changed`),
// not the full commit gate".
//
// WHY A FILE AND NOT A CALL TO CTM. The hook runs inside `git commit`, on the developer's command. A
// hook that asked CTM (a socket, a hub round-trip) would make every commit depend on the hub being
// up and would have to answer "who is committing" from an ambient session id the hook does not have.
// So CTM WRITES the marker ONCE, at lane creation (lib/program/lane-create.js), and the hook READS it
// with a plain fs read — tools/program-precheck-mode.js is that reader.
//
// WHERE. `<worktree git dir>/ctm-program-lane.json`. The git dir is found WITHOUT SPAWNING GIT: read
// `<worktreePath>/.git`, which git itself defines as either
//   * a directory — a checkout with a git dir of its own (`.git`), or
//   * a file whose single line is `gitdir: <path>` — a LINKED WORKTREE, pointing at
//     `<main>/.git/worktrees/<name>` (the path may be relative to the worktree).
// The git dir is per-worktree, so two lanes (and the main checkout) can never see each other's marker.
// Anything else at `<worktreePath>/.git` is refused rather than guessed at: a marker written into the
// wrong directory would silently downgrade commits that are not the lane's.
//
// The BRANCH is stored inside the marker as well, and the reader only believes a marker whose branch
// equals the branch being committed. A stale marker left behind by a finished lane therefore cannot
// downgrade an unrelated commit on the same worktree, and `main`/`master` are refused on BOTH sides
// (A lane pre-check is "never on main").
//
// I/O SHAPE. Every filesystem call here is ASYNC (`fs.promises`) and this module never launches a
// process: lane creation runs on CTM's single event loop, and neither a hung `git` nor a slow disk may
// freeze the server.
//
// The caller (lane creation) treats a write failure as REPORTABLE, not fatal: a lane whose marker
// could not be written simply runs the full commit gate, which is the fail-safe direction.

const fs = require('node:fs');
const path = require('node:path');
// (native Windows support): the atomic
// replace lives in packages/shared/platform/fs-replace.js, the ONE implementation the tree delegates to — a
// raw `fs.rename` outside that seam is a counted platform-seam-lint site (pattern 19).
const { writeFileAtomic } = require('@memda/shared/platform/fs-replace.js');
// The closed set of review policies the
// marker may carry — the ONE definition, shared with the create site (`lib/lane-review/constants.js`).
const { REVIEW_POLICIES } = require('../lane-review/constants');
// The CLOSED level vocabulary — the marker writer refuses to
// write a `reviewLevel` outside it, exactly as it does for `reviewPolicy`.
const { LEVELS: REVIEW_LEVELS } = require('../lane-review/review-level');
// The ONE pair-key grammar, shared
// with the resolver that produces it — the writer will not record a `pairKey` the resolver could not.
const { PAIR_KEY_RE } = require('../lane-policy/role-pair');

/** The marker's filename, inside the per-worktree git dir. Mirrored in tools/program-precheck-mode.js. */
const MARKER_FILENAME = 'ctm-program-lane.json';
/** A program lane never commits on an integration branch (the pre-check is the LANE's tier). */
const PROTECTED_BRANCHES = Object.freeze(['main', 'master']);
/** `gitdir: <path>` — git's one-line pointer file a linked worktree keeps where `.git` would be. */
const GITDIR_POINTER_RE = /^gitdir:\s*(.+)$/m;

/** The one shape the cell key takes: three `/`-separated, non-empty parts. */
const CELL_RE = /^[^/]+\/[^/]+\/[^/]+$/;

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** A cell string is `work_type/nature/risk` — exactly three non-empty `/`-separated parts. */
function isCell(value) {
  return typeof value === 'string' && CELL_RE.test(value.trim());
}

/**
 * The marker's `publicationHold` key, as a spreadable object — `{}` (the key absent) unless
 * the hold is really held. `{held:true, at, reason}` is the whole mirror; a released hold removes the
 * key rather than storing `{held:false}`, so an unheld lane's marker is byte-identical to before.
 */
function holdMirrorOf(publicationHold) {
  if (!publicationHold || typeof publicationHold !== 'object' || publicationHold.held !== true) return {};
  return {
    publicationHold: {
      held: true,
      at: publicationHold.at === undefined || publicationHold.at === null ? null : String(publicationHold.at),
      reason: publicationHold.reason === undefined || publicationHold.reason === null ? '' : String(publicationHold.reason),
    },
  };
}

/**
 * The git dir of the checkout at `worktreePath`, resolved with plain async fs (no subprocess).
 *
 * @param {string} worktreePath
 * @returns {Promise<string>} absolute path to the worktree's git dir
 * @throws {Error} when there is no `.git`, or it is neither a directory nor a `gitdir:` pointer file
 */
async function resolveWorktreeGitDir(worktreePath) {
  const dotGit = path.join(worktreePath, '.git');
  let stats;
  try {
    stats = await fs.promises.stat(dotGit);
  } catch (error) {
    throw new Error(`program/lane-marker: cannot read ${dotGit}: ${(error && error.message) || error}`);
  }
  if (stats.isDirectory()) return dotGit;
  if (stats.isFile()) {
    const raw = await fs.promises.readFile(dotGit, 'utf8');
    const match = GITDIR_POINTER_RE.exec(raw);
    const target = match ? match[1].trim() : '';
    if (!target) {
      throw new Error(`program/lane-marker: ${dotGit} is not a "gitdir: <path>" pointer file`);
    }
    // git writes the target relative to the worktree in many setups; resolve() is a no-op on absolute.
    return path.resolve(worktreePath, target);
  }
  throw new Error(`program/lane-marker: ${dotGit} is neither a directory nor a "gitdir: <path>" pointer file`);
}

/**
 * Write the lane marker into `worktreePath`'s OWN git dir.
 *
 * The optional `publicationHold` is the program publication hold MIRROR the CLI
 * layer reads (lib/landing/publication-hold-cli.js#laneHoldOf) — `{held:true, at, reason}` while the
 * program is held, and the key OMITTED (never `{held:false}`) on release, so an unheld marker is
 * byte-identical to the one a pre-change lane wrote. The marker's `version` stays 1: the reader
 * (tools/program-precheck-mode.js) reads the keys it knows and ignores the rest.
 *
 * @param {{worktreePath:string, programId:string, ticketId:string, branch:string,
 *   publicationHold?:{held?:boolean, at?:string|null, reason?:string}|null,
 *   trialId?:string, trialArm?:'A'|'B', reviewPolicy?:'none'|'checkpoint'|'final',
 *   workType?:string, reviewLevel?:string, allowedWrites?:string[], protectedGlobs?:string[],
 *   transformCmd?:string, reviewLevelFallback?:'no_opus_lead', pairKey?:string, strongModel?:string,
 *   economyModel?:string, cell?:string, nature?:string, natureReason?:string, risk?:string,
 *   judgementKinds?:string[], recipeRef?:string, policyBasis?:string, policyLead?:'strong'|'economy'}} args
 *   the optional `trialId`/`trialArm`/`reviewPolicy` are written only when they carry a real value, so
 *   a lane outside the trial / on no review policy produces today's marker byte-for-byte; the level
 *   block (`workType` + `reviewLevel` + `allowedWrites`, and `protectedGlobs` when non-empty) is
 *   likewise written only on a covered lane; the role-pair block (`pairKey`, and `strongModel` /
 *   `economyModel` beside it) is written only for a well-formed `pairKey`; the cell block (`cell`,
 *   `nature`, `natureReason`, `risk`, and `judgementKinds` / `recipeRef` when they carry a value) is
 *   written only for a well-formed `cell`; the lead-policy block (`policyBasis` / `policyLead`) is
 *   written only when the caller hands them — see the writer below
 * @param {{now?:Function}} [deps] injected in tests only
 * @returns {Promise<{path:string, marker:object}>}
 * @throws {Error} on a missing argument, or on a branch a lane must never run on (main/master)
 */
async function writeLaneMarker(args = {}, deps = {}) {
  const worktreePath = String(args.worktreePath || '').trim();
  const programId = String(args.programId || '').trim();
  const ticketId = String(args.ticketId || '').trim();
  const branch = String(args.branch || '').trim();
  if (!worktreePath) throw new Error('program/lane-marker: worktreePath is required');
  if (!programId) throw new Error('program/lane-marker: programId is required');
  if (!ticketId) throw new Error('program/lane-marker: ticketId is required');
  if (!branch) throw new Error('program/lane-marker: branch is required');
  // Fail closed: a marker on main/master would tell the hook to run the focused tier ON AN INTEGRATION
  // BRANCH, which the pre-check tier forbids. Refuse rather than write it.
  if (PROTECTED_BRANCHES.includes(branch)) {
    throw new Error(`program/lane-marker: refusing to mark the protected branch ${branch} as a program lane branch`);
  }

  const gitDir = await resolveWorktreeGitDir(worktreePath);
  const markerPath = path.join(gitDir, MARKER_FILENAME);
  const nowMs = typeof deps.now === 'function' ? Number(deps.now()) : Date.now();
  const marker = {
    version: 1,
    programId,
    ticketId,
    branch,
    atMs: Number.isFinite(nowMs) ? nowMs : Date.now(),
    ...holdMirrorOf(args.publicationHold),
  };
  // The lane-trial identity —
  // present ONLY when the lane is enrolled in a trial, so a marker written by every other lane is
  // byte-for-byte what it was (`version` stays 1).
  if (nonEmptyString(args.trialId) && (args.trialArm === 'A' || args.trialArm === 'B')) {
    marker.trialId = String(args.trialId).trim();
    marker.trialArm = args.trialArm;
  }
  // The lane's review POLICY — the
  // value the final-review door and the `land submit` gate read (lib/lane-trial/checkpoint.js,
  // lib/landing/submit.js). Present ONLY when the caller named one of REVIEW_POLICIES, so a lane the
  // create site resolved to `'none'` passes nothing and its marker is byte-for-byte what it was
  // (`version` stays 1, exactly like `trialId`/`trialArm` above).
  if (REVIEW_POLICIES.includes(args.reviewPolicy)) {
    marker.reviewPolicy = args.reviewPolicy;
  }
  // The review LEVEL the create
  // site decided — `workType`, `reviewLevel` and `allowedWrites` together (a level with no work type is
  // not a level), then the two optional facts read: the transform command the `transform` type
  // reproduces with, and `reviewLevelFallback:'no_opus_lead'` when an L3 lane had to be created at L2.
  // Absent on every lane the rule did not cover, so those markers stay byte-for-byte what they were.
  const allowedWrites = Array.isArray(args.allowedWrites)
    ? args.allowedWrites.filter((glob) => nonEmptyString(glob)).map((glob) => String(glob).trim())
    : null;
  // The protected list the CREATE-time rule matched on, so the commit hook and the
  // `land submit` gate re-classify a drifting lane against the same list. Only non-empty trimmed strings,
  // de-duplicated, order preserved — and written only when the array is non-empty, so a lane the rule did
  // not cover (or one whose list is empty) keeps a byte-for-byte unchanged marker.
  const protectedGlobs = Array.isArray(args.protectedGlobs)
    ? [...new Set(args.protectedGlobs.filter((glob) => nonEmptyString(glob)).map((glob) => String(glob).trim()))]
    : [];
  if (nonEmptyString(args.workType) && REVIEW_LEVELS.includes(args.reviewLevel) && allowedWrites) {
    marker.workType = String(args.workType).trim();
    marker.reviewLevel = args.reviewLevel;
    marker.allowedWrites = allowedWrites;
    if (protectedGlobs.length) marker.protectedGlobs = protectedGlobs;
    if (nonEmptyString(args.transformCmd)) marker.transformCmd = String(args.transformCmd).trim();
    if (args.reviewLevelFallback === 'no_opus_lead') marker.reviewLevelFallback = 'no_opus_lead';
  }
  // The lane's (strong, economy)
  // role pair. Written ONLY when the caller hands a well-formed `pairKey` — the writer never mints one —
  // with the strong model beside it and the economy model only when the lane really HAS an economy pick
  // (an empty `economyModel` omits the key). A lane with no pair keeps a byte-for-byte unchanged marker.
  if (typeof args.pairKey === 'string' && PAIR_KEY_RE.test(args.pairKey)) {
    marker.pairKey = args.pairKey;
    if (nonEmptyString(args.strongModel)) marker.strongModel = String(args.strongModel).trim();
    if (nonEmptyString(args.economyModel)) marker.economyModel = String(args.economyModel).trim();
  }
  // The lane's CELL —
  // `cell` (three `/`-separated parts), its `nature` and why (`natureReason`), and its `risk`; then the
  // two declared facts the cell derives from, `judgementKinds` only when non-empty and `recipeRef` only
  // when set. Written ONLY for a well-formed `cell`, so a lane with no cell keeps a byte-for-byte
  // unchanged marker.
  if (isCell(args.cell)) {
    marker.cell = String(args.cell).trim();
    if (nonEmptyString(args.nature)) marker.nature = String(args.nature).trim();
    if (nonEmptyString(args.natureReason)) marker.natureReason = String(args.natureReason).trim();
    if (nonEmptyString(args.risk)) marker.risk = String(args.risk).trim();
    const kinds = Array.isArray(args.judgementKinds)
      ? args.judgementKinds.filter((kind) => nonEmptyString(kind)).map((kind) => String(kind).trim())
      : [];
    if (kinds.length) marker.judgementKinds = kinds;
    if (nonEmptyString(args.recipeRef)) marker.recipeRef = String(args.recipeRef).trim();
  }
  // The create-time LEAD POLICY decision — the role it chose and WHY — written
  // ONLY when the caller hands them (a lane whose model path did not run the policy keeps a byte-for-byte
  // unchanged marker). The outcome ledger reads `policyBasis` off this marker.
  if (nonEmptyString(args.policyBasis)) marker.policyBasis = String(args.policyBasis).trim();
  if (nonEmptyString(args.policyLead)) marker.policyLead = String(args.policyLead).trim();
  // Atomic-ish: a half-written marker would be unparsable, and the reader treats that as "no marker"
  // (full gate) -- safe, but it would silently cost the lane its pre-check. tmp + rename avoids it.
  const tmpPath = `${markerPath}.tmp-${process.pid}`;
  await fs.promises.writeFile(tmpPath, `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
  await fs.promises.rename(tmpPath, markerPath);
  return { path: markerPath, marker };
}

// The closed set of
// marker keys a level RAISE may patch after create time. `writeLaneMarker` writes a fresh marker ONCE, at
// lane creation; a raise happens LATER (at commit, and again at `land submit`), so it needs a
// read-modify-write that preserves every other key. Keeping the writable set CLOSED is what stops this
// door from becoming a second, unchecked marker writer: the lane's identity (`programId`/`ticketId`/
// `branch`), its level vocabulary and its review policy can never be rewritten through it.
const RAISE_PATCH_KEYS = Object.freeze(['raisedFrom', 'raisedAt', 'raisedBy', 'raisedNotifiedAt']);

/**
 * Patch an EXISTING lane marker IN PLACE — the read-modify-write a level raise needs after create time
 * (see {@link RAISE_PATCH_KEYS} for the closed, writable key set). Only the raise keys are honoured; a
 * key outside the set, or an absent marker/unparsable file, is ignored rather than written (the caller
 * re-derives the raise at the next boundary).
 *
 * @param {{worktreePath:string, patch:object}} args `patch` carries the raise keys to merge
 * @param {{}} [deps] reserved for parity with writeLaneMarker (unused today)
 * @returns {Promise<{patched:boolean, reason?:string, path?:string, marker?:object}>}
 * @throws {Error} on a missing `worktreePath`, or when its `.git` cannot be resolved
 */
async function patchLaneMarker(args = {}, deps = {}) {
  void deps;
  const worktreePath = String(args.worktreePath || '').trim();
  if (!worktreePath) throw new Error('program/lane-marker: worktreePath is required');
  const patch = args.patch && typeof args.patch === 'object' && !Array.isArray(args.patch) ? args.patch : {};
  const gitDir = await resolveWorktreeGitDir(worktreePath);
  const markerPath = path.join(gitDir, MARKER_FILENAME);
  let raw;
  try {
    raw = await fs.promises.readFile(markerPath, 'utf8');
  } catch (error) {
    // HANDLE: no marker is the common, expected case -- there is nothing to patch.
    if (error && error.code === 'ENOENT') return { patched: false, reason: 'no_marker' };
    throw error;
  }
  let marker;
  try {
    marker = JSON.parse(raw);
  } catch {
    // expected: an unparsable marker reads as "no marker" everywhere else; do not invent one here.
    return { patched: false, reason: 'unreadable' };
  }
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return { patched: false, reason: 'unreadable' };
  let changed = false;
  for (const key of RAISE_PATCH_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(patch, key) || patch[key] === undefined) continue;
    marker[key] = patch[key];
    changed = true;
  }
  if (!changed) return { patched: false, reason: 'no_keys', marker };
  // Same atomic replace as the writer — a half-written marker would read as "no marker" and cost the
  // lane its pre-check, which is safe but silent, so the write goes through the platform seam's ONE
  // implementation (packages/shared/platform/fs-replace.js,
  // the platform seam); a raw `fs.rename` outside the seam is what tools/platform-seam-lint.js pattern 19 counts.
  await writeFileAtomic(markerPath, `${JSON.stringify(marker, null, 2)}\n`);
  return { patched: true, path: markerPath, marker };
}

/**
 * Read `worktreePath`'s OWN lane marker, if one is there.
 *
 * @param {string} worktreePath
 * @returns {Promise<object|null>} the parsed marker, or null when there is none or it is unparsable
 * @throws {Error} when `worktreePath`'s `.git` cannot be resolved (same as the writer)
 */
async function readLaneMarker(worktreePath) {
  const gitDir = await resolveWorktreeGitDir(worktreePath);
  const markerPath = path.join(gitDir, MARKER_FILENAME);
  let raw;
  try {
    raw = await fs.promises.readFile(markerPath, 'utf8');
  } catch (error) {
    // HANDLE: no marker at all is the common, expected case (a worktree no lane has marked).
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    return JSON.parse(raw);
  } catch {
    // expected: a half-written/unparsable marker reads as "no marker" -- the reader treats it the same.
    return null;
  }
}

/**
 * Clear a FOREIGN lane marker from `worktreePath`'s OWN git dir.
 *
 * WHY. A lane that ADOPTS an existing worktree (lib/program/lane-workspace.js#prepareAdoptedWorkspace)
 * deliberately writes no marker -- the worktree is shared with the session that already runs there. But
 * the worktree may still carry the marker of a PREVIOUS lane that ended without cleaning up, and that
 * stale marker names the old lane's ticket (and trial arm); the pre-commit hook would then gate THIS
 * lane's commits as the old one. Removing a marker whose ticket is not ours can only move commits to the
 * full commit gate (the stricter direction), never weaken the gate, so this is a safe cleanup.
 *
 * @param {{worktreePath:string, keepTicketId?:string}} args `keepTicketId` is THIS lane's ticket: a
 *   marker that already names it (i.e. left by this very lane) is KEPT. An empty `keepTicketId` removes
 *   unconditionally.
 * @param {{}} [deps] reserved for parity with writeLaneMarker (unused today)
 * @returns {Promise<{removed:boolean, previousTicketId?:string}>} missing file is a no-op; an unparsable
 *   file is REMOVED (its ticket cannot be trusted)
 * @throws {Error} on a missing `worktreePath`, or when its `.git` cannot be resolved
 */
async function clearLaneMarker(args = {}, deps = {}) {
  void deps;
  const worktreePath = String(args.worktreePath || '').trim();
  const keepTicketId = String(args.keepTicketId || '').trim();
  if (!worktreePath) throw new Error('program/lane-marker: worktreePath is required');

  const gitDir = await resolveWorktreeGitDir(worktreePath);
  const markerPath = path.join(gitDir, MARKER_FILENAME);
  let raw;
  try {
    raw = await fs.promises.readFile(markerPath, 'utf8');
  } catch (error) {
    // HANDLE: no marker = nothing to clear (the common, expected case).
    if (error && error.code === 'ENOENT') return { removed: false };
    throw error;
  }
  let marker = null;
  try {
    marker = JSON.parse(raw);
  } catch {
    // expected: an unparsable marker cannot name a ticket we keep, so it is treated as foreign.
    marker = null;
  }
  const previousTicketId = marker && nonEmptyString(marker.ticketId) ? String(marker.ticketId) : undefined;
  // Keep only a marker this lane itself wrote; everything else (foreign ticket, empty keepTicketId, or
  // an unparsable file) is removed.
  if (previousTicketId !== undefined && keepTicketId && previousTicketId === keepTicketId) {
    return { removed: false, previousTicketId };
  }
  await fs.promises.unlink(markerPath);
  return previousTicketId === undefined ? { removed: true } : { removed: true, previousTicketId };
}

/**
 * The lead-policy marker as a plain object,
 * read just before a lane end clears it so the outcome ledger keeps its marker-derived columns. Never throws:
 * a missing, unparsable or unreadable marker is `null`.
 * @param {string} worktreePath
 * @returns {Promise<object|null>}
 */
async function snapshotLaneMarker(worktreePath) {
  try {
    const marker = await readLaneMarker(worktreePath);
    return marker && typeof marker === 'object' && !Array.isArray(marker) ? marker : null;
  } catch (error) {
    // REPORT: an unreadable marker costs the outcome row its marker columns at worst, never the lane end.
    console.warn('[program-lane-marker] could not snapshot the lane marker before its clear:', (error && error.message) || error);
    return null;
  }
}

module.exports = {
  writeLaneMarker, clearLaneMarker, readLaneMarker, snapshotLaneMarker, patchLaneMarker, resolveWorktreeGitDir,
  MARKER_FILENAME, PROTECTED_BRANCHES, RAISE_PATCH_KEYS,
  holdMirrorOf,
};
