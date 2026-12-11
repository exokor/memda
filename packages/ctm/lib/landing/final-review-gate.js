'use strict';

// the LANDING GATE — `land submit` refuses a final-policy lane (`reviewPolicy:'final'` or
// `'final2'`) whose tip no APPROVED final review covers, so an unreviewed lane cannot reach the merge
// queue. A 'final' lane needs its one approval; a 'final2' lane (level L2) needs BOTH reviewer slots.
//
// WHY A SIBLING, AND WHY IT IS SYNCHRONOUS. Its one caller is `lib/landing/submit.js#submitPrecheck`,
// which is synchronous: `bin/land.js` (the CLI) and `lib/landing/forward.js#cmdImport` (the mirror's
// relay) both reach it through `resolveOwnJob`, and neither is an async function. So this module uses
// the SYNC git runner (`lib/landing/git.js#runGitRaw`) and its OWN sync marker reader below — no
// `fs.promises`, no `await`. It sits beside `submit.js` rather than inside it so both files stay under
// the file-size freeze (`bin/land.js` is frozen at 2069 lines; `submit.js` is kept small on purpose).
//
// WHY THE MARKER READER LIVES HERE. `lib/program/lane-marker.js` is loaded by the CTM
// server's main thread, so it must not gain sync `fs` (that is what `bin/main-thread-lint.js` polices).
// This module is reached only from the `land` CLI process (and from `forward.js#cmdImport`, which is the
// mirror relaying a submit), so its sync reads are CLI-only — and they are ledgered below/see
// `lib/main-thread-lint-exemptions.json`. It imports `MARKER_FILENAME` and nothing else from
// lane-marker.js: the marker's LOCATION is the one thing the two must agree on, and that constant is it.
//
// WHY IT IMPORTS A LEAF, NOT THE DOOR. `lib/landing/submit.js` is reached by about a
// quarter of this repo's test files, so everything it imports becomes that hot. The coverage rule
// and patch-id definition come from `lib/lane-review/receipt.js`, which requires only `./constants`, and
// the constants from `lib/lane-review/constants.js` — NOT from `lib/lane-review/final-review.js`, whose
// staffing/checkpoint/store chain has no business on this path. `final-review.js` re-exports the same
// three symbols, so the door is unchanged.
//
// WHAT IT TRUSTS. A receipt FILE alone is never enough: the gate believes a receipt only when a
// `lane_final_reviews` row with the same id, head and verdict='approve' exists, so a hand-written file
// dropped into a lane's git dir is refused. The row is read through a READ-ONLY handle on
// the core domain file (`bin/lane-trial-report.js`'s pattern) because `land submit` can run outside the
// CTM server process, where no booted handle exists.
//
// WHY `better-sqlite3`, NOT `node:sqlite`. SQLite's unix VFS takes
// POSIX advisory locks, which are held PER PROCESS: closing ANY fd on a live DB file releases EVERY lock
// this process holds on it. SQLite only keeps those locks safe while every connection shares ONE SQLite
// library instance (its in-process unix-inode table) — so a read through a SECOND SQLite copy
// (`node:sqlite`, which bundles its own amalgamation) silently drops the locks a better-sqlite3 writer in
// the same process holds, the next process to open+close the file checkpoints, and the WAL/SHM are
// unlinked under that writer (`SQLITE_IOERR_SHORT_READ`). This reader therefore opens through
// `better-sqlite3` — the SAME library CTM's own connections use — lazily, so a non-final lane still
// loads no driver.
//
// FAIL CLOSED, BUT ONLY FOR A FINAL LANE. A worktree with no marker — or a marker whose
// `reviewPolicy` is 'none'/'checkpoint', or a lane carrying no `reviewPolicy`
// at all — is NOT gated: the gate opens no DB handle and runs no git command, so every non-final
// submit stays byte-identical to what it was. A marker that EXISTS but cannot be read or
// parsed refuses (`lane_marker_unreadable`); so does an unopenable review store
// (`final_review_store_unavailable`).
//
// CODES REACH THE CALLER UNCHANGED. The refusals are ordinary `landingError`s, so `bin/land.js`'s
// `reportFailure` (exit 1 → HTTP 409 → the MCP tool) relays `{code, message}` verbatim, exactly like
// `conflict_at_submit` and `tip_not_descendant` today; there is no code allowlist to extend.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { landingError, runGitRaw } = require('./git');
// `liveEnv()` is the pin's own accessor for the pre-pin (LIVE) values -- see
// `coreDbPath()` below for why this gate, and only this gate, needs them. data-home-pin is node
// builtins only and is already loaded by `bin/land.js` line 2, so this require adds no load-order risk.
const { liveEnv } = require('./data-home-pin');
const { resolveDomainDbPath } = require('../domain-db-paths');
const laneStore = require('../lane-review/store');
const { FINAL_RECEIPT_DIR, isFinalPolicy, slotsFor } = require('../lane-review/constants');
// The reviewer-doubt gate switch. A leaf (it requires only ../env-flags), so
// the gate keeps its "import a leaf, not the door" rule; the default (no key) is the ON behaviour.
const { reviewerDoubtGateEnabled } = require('../lane-review/final-review-flag');
// ONE patch-id definition and ONE coverage test, the same argv/parse/rule the door uses
// (`final-review.js` re-exports these), so the gate and the door cannot disagree. `receiptSlot` is the
// same leaf's ONE spelling of "which reviewer slot is this receipt?".
const { PATCH_ID_ARGS, firstPatchIdField, receiptCovers, receiptSlot } = require('../lane-review/receipt');
// The marker's FILENAME is the one thing this module and the program lane-marker agree on. Nothing else
// is imported from there: that file is on the CTM server's main thread and stays async-only.
const { MARKER_FILENAME } = require('../program/lane-marker');

/** git's `gitdir: <path>` pointer file (a linked worktree's `.git`), the one literal both readers share. */
const GITDIR_POINTER_RE = /^gitdir:\s*(.+)$/m;

// The exact next step each refusal hands the author. ONE string per refusal, so the CLI, the API
// relay, the MCP tool and the tests all read the same words.
const NEXT_STEP_REQUIRED = 'call memda_checkpoint_review {kind:"final"}';
const NEXT_STEP_CHANGES_REQUESTED = 'fix, commit, call memda_checkpoint_review {kind:"final"}';

/**
 * The core domain file's path — resolved the ONE way the codebase resolves it
 * (`lib/domain-db-paths.js` over `lib/data-dir.js`), never a hard-coded home path and never a second
 * spelling of `task-manager.db`. `lane_final_reviews` is a CORE table (`lib/db-domain-tables.js`), so
 * on a split install this is `<dataDir>/core.db`.
 *
 * WHY IT RESOLVES AGAINST THE LIVE DATA HOME. `bin/land.js`
 * line 2 runs `lib/landing/data-home-pin.js#pinProcess`, which repoints `CTM_DATA_DIR` (and the other
 * data-home keys) at a fresh EMPTY scratch dir under os.tmpdir() BEFORE anything else loads — the
 * live-data isolation rule. That is right for every CHILD the runner starts, but THIS gate is the
 * `land` CLI process ITSELF (`lib/landing/submit.js#submitPrecheck`, reached from `bin/land.js` and,
 * through the same CLI, from the server's `memda_landing_submit`), and the approval it verifies lives
 * in the owner's LIVE core DB. Resolving `getDataDir()` here (which now answers the scratch dir) made
 * an APPROVED final lane impossible to land on any instance (`final_review_store_unavailable`). So the
 * path is resolved against the values the pin REPLACED — `data-home-pin.js#liveEnv()` — not the ones
 * it installed.
 *
 * This is a deliberate, NARROW exception to "no live value reaches a gate child", and it holds to that
 * rule's letter: the live value is read IN-PROCESS from the pin's own `originals` record (never from a
 * child's env), it is used only as the path of a READ-ONLY open (`{readOnly:true, fileMustExist:true}`,
 * unchanged in `readFinalReviewRowFromStore`) and NOTHING here is exported into any child. The pin's
 * scrub of what a verifier/test child inherits is untouched. `liveEnv()` reads data-home-pin but the
 * gate still imports NO door (`lib/lane-review/final-review.js`): the leaf rule stands.
 *
 * In a process that was never pinned (a test, or this module required directly) `liveEnv()` returns the
 * env unchanged, so this is byte-identical to the previous `getDataDir()` answer.
 *
 * `lib/data-dir.js#getDataDir` (lines 23-27) reads `process.env` ONLY (no argument), so the live value
 * is computed with the SAME rule over the pin's originals — `CTM_DATA_DIR`, then `MEMDA_DATA_DIR`,
 * then `<homedir>/.memda/data` — WITHOUT mutating `process.env`. `resolveDomainDbPath` reads only
 * `CTM_DB_DOMAIN_SPLIT` (`lib/domain-db-paths.js` lines 74-81), which the pin neither replaces nor
 * deletes, so `process.env`'s value of it IS the live one and it needs no special handling here.
 */
function coreDbPath() {
  const env = liveEnv();
  const override = env.CTM_DATA_DIR || env.MEMDA_DATA_DIR;
  const dataDir = override ? path.resolve(override) : path.resolve(os.homedir(), '.memda', 'data');
  return resolveDomainDbPath('core', path.join(dataDir, 'task-manager.db'));
}

/**
 * Read one `lane_final_reviews` row through a READ-ONLY handle (`{readOnly:true, fileMustExist:true}`,
 * the `bin/lane-trial-report.js` pattern), closed in a `finally`. The row shape is the store's own
 * reader (`lib/lane-review/store.js#readFinalReview`), which maps a MISSING table to `null` — a lane
 * reviewed before the table existed simply has no row, and no row means no approval.
 *
 * A handle that will not open (or a read that fails) is a typed refusal, never an allow: an approval
 * this process cannot VERIFY is not an approval. Exported for tests, which pass an explicit `dbPath`.
 *
 * The driver is required HERE and not at module scope on purpose: loading it prints nothing, but a
 * non-final lane must stay byte-for-byte cheap and path-identical, so only a final lane that
 * has a covering receipt to verify pays the native-addon load. The handle is `better-sqlite3` — the
 * SAME SQLite library CTM's own connections use — never `node:sqlite`: see the module header for
 * why a second SQLite copy drops this process's POSIX locks on the live file.
 *
 * @param {string} reviewId
 * @param {string} [dbPath] defaults to the resolved core file (tests point it at a temp DB)
 * @returns {object|null} the row, or null when there is none
 * @throws {Error} `final_review_store_unavailable`
 */
function readFinalReviewRowFromStore(reviewId, dbPath = coreDbPath()) {
  let db;
  try {
    const Database = require('better-sqlite3');
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
  } catch (error) {
    throw landingError('final_review_store_unavailable', `cannot open the final-review store at ${dbPath}: ${(error && error.message) || error}`, { path: dbPath });
  }
  try {
    const row = laneStore.readFinalReview(db, reviewId);
    return row ? withReviewerDoubts(db, row) : null;
  } catch (error) {
    throw landingError('final_review_store_unavailable', `cannot read the final-review store at ${dbPath}: ${(error && error.message) || error}`, { path: dbPath });
  } finally {
    db.close();
  }
}

/** Parse a `reviewer_doubt_ids` JSON array; an absent/malformed value names no ids. */
function parseDoubtIds(raw) {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    /* expected: a malformed ids column names no ids, so the gate names none rather than throwing */
    return [];
  }
}

/**
 * Attach the reviewer-doubt facts to `row` on the SAME read-only handle. An
 * OLD schema — one without the `doubts_open`/`reviewer_doubt_ids` columns or the
 * `lane_review_doubt_closures` table — reads as `doubtsOpen:0` with no ids and no closures, so the gate
 * admits exactly as it did before. A store read is never the thing that creates a table.
 */
function withReviewerDoubts(db, row) {
  let doubtsOpen = 0;
  let reviewerDoubtIds = [];
  try {
    const r = db.prepare('SELECT doubts_open, reviewer_doubt_ids FROM lane_final_reviews WHERE id = ?').get(String(row.id));
    if (r) {
      doubtsOpen = Number(r.doubts_open) || 0;
      reviewerDoubtIds = parseDoubtIds(r.reviewer_doubt_ids);
    }
  } catch {
    /* expected: a store without the doubt columns predates reviewer doubts -- doubts_open reads as 0 */
  }
  let closedDoubtIds = [];
  try {
    closedDoubtIds = db.prepare('SELECT doubt_id FROM lane_review_doubt_closures WHERE review_id = ?')
      .all(String(row.id)).map((r) => String(r.doubt_id));
  } catch {
    /* expected: a store without the closures table predates reviewer doubts -- no closure is counted */
  }
  return { ...row, doubtsOpen, reviewerDoubtIds, closedDoubtIds };
}

/**
 * The reviewer-doubt REFUSAL for a covering approve row, or
 * `null` when the tip may land. `open = row.doubts_open − COUNT(lane_review_doubt_closures)`; with open
 * > 0 and `CTM_REVIEWER_DOUBT_GATE` on, `refuse('final_review_doubts_open', …)` names the open ids and
 * the closing call. The refusal is a MESSAGE, never a stall: the lead closes each doubt (fix → new head,
 * or a test that shows it does not hold) and re-requests. `reviewerDoubtGateEnabled()` off is the kill
 * switch. Exported for tests.
 *
 * @param {{row:object, tip:string, refuse:Function}} args
 * @returns {Error|null}
 */
function reviewerDoubtRefusal({ row, tip, refuse }) {
  if (!row) return null;
  const closed = new Set((Array.isArray(row.closedDoubtIds) ? row.closedDoubtIds : []).map(String));
  const open = Math.max(0, (Number(row.doubtsOpen) || 0) - closed.size);
  if (open <= 0 || !reviewerDoubtGateEnabled()) return null;
  const ids = (Array.isArray(row.reviewerDoubtIds) ? row.reviewerDoubtIds : []).map(String).filter((id) => !closed.has(id));
  return refuse(
    'final_review_doubts_open',
    `${tip.slice(0, 12)} is approved with ${open} open reviewer doubt(s) (${ids.join(', ') || 'ids unavailable'}); close them and call memda_checkpoint_review {kind:"final", ledger_path}`,
    { review_id: String(row.id || ''), doubt_ids: ids, tip, next_step: NEXT_STEP_REQUIRED },
  );
}

/**
 * `worktreePath`'s OWN git dir, read SYNCHRONOUSLY (moved here from
 * `lib/program/lane-marker.js`, whose async twin the server's main thread keeps to). The two shapes git
 * defines at `<worktreePath>/.git`: a directory (a plain checkout) or a `gitdir: <path>` pointer FILE (a
 * linked worktree — the shim it writes instead of a real directory).
 *
 * @param {string} worktreePath
 * @returns {string} absolute path to the worktree's git dir
 * @throws {Error} when there is no `.git` (the error carries `code: 'ENOENT'`), or it is neither a
 *   directory nor a `gitdir: <path>` pointer file
 */
function resolveWorktreeGitDirSync(worktreePath) {
  const dotGit = path.join(worktreePath, '.git');
  let stats;
  try {
    stats = fs.statSync(dotGit);
  } catch (error) {
    const failure = new Error(`program/lane-marker: cannot read ${dotGit}: ${(error && error.message) || error}`);
    // Preserve ENOENT: "there is no repository here" is a different answer from "its state is broken",
    // and `readLaneMarkerSync` treats only the first as "no marker at all".
    failure.code = (error && error.code) || 'ENOENT';
    throw failure;
  }
  if (stats.isDirectory()) return dotGit;
  if (stats.isFile()) {
    const raw = fs.readFileSync(dotGit, 'utf8');
    const match = GITDIR_POINTER_RE.exec(raw);
    const target = match ? match[1].trim() : '';
    if (!target) {
      throw new Error(`program/lane-marker: ${dotGit} is not a "gitdir: <path>" pointer file`);
    }
    return path.resolve(worktreePath, target);
  }
  throw new Error(`program/lane-marker: ${dotGit} is neither a directory nor a "gitdir: <path>" pointer file`);
}

/**
 * The SYNC, THREE-STATE reader of `worktreePath`'s OWN lane marker (`<git-dir>/ctm-program-lane.json`).
 *
 * WHY THREE STATES. The gate must fail CLOSED on a marker that exists but cannot be read: a
 * half-written or hand-mangled `reviewPolicy:'final'` marker must refuse the submit
 * (`lane_marker_unreadable`), never silently read as "this lane is not on the final policy" and let an
 * unreviewed lane through. A worktree with no marker at all is simply not a program lane and is not
 * gated — that is the original lane, and gating it would be retroactive. The server's async
 * `readLaneMarker` keeps its two-state contract (`null` for both); this reader is the strict one.
 *
 * @param {string} worktreePath
 * @returns {{state:'absent'|'present'|'unreadable', marker:object|null}} `marker` is non-null only when
 *   `state === 'present'`
 */
function readLaneMarkerSync(worktreePath) {
  let gitDir;
  try {
    gitDir = resolveWorktreeGitDirSync(worktreePath);
  } catch (error) {
    // No `.git` at all: there can be no marker here, and no policy to enforce. A `.git` that exists but
    // is broken is the unreadable case (fail closed).
    if (error && error.code === 'ENOENT') return { state: 'absent', marker: null };
    return { state: 'unreadable', marker: null };
  }
  const markerPath = path.join(gitDir, MARKER_FILENAME);
  let raw;
  try {
    raw = fs.readFileSync(markerPath, 'utf8');
  } catch (error) {
    // HANDLE: no marker at all is the common, expected case (a worktree no lane has marked).
    if (error && error.code === 'ENOENT') return { state: 'absent', marker: null };
    // Anything else (EACCES, EISDIR, ...) means a marker may well be there and we cannot see it.
    return { state: 'unreadable', marker: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // expected: a half-written/hand-mangled marker — the gate reads it as UNREADABLE, never as "none".
    return { state: 'unreadable', marker: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { state: 'unreadable', marker: null };
  return { state: 'present', marker: parsed };
}

/**
 * Normalise whatever a `deps.readLaneMarker` returned into the gate's three states. The default
 * (`readLaneMarkerSync`) already answers `{state, marker}`; this also accepts the async reader's
 * two-state shape (`null` = no marker, an object = the marker), so a test or a future caller can inject
 * either without the gate guessing at what it got.
 */
function markerState(value) {
  if (value === null || value === undefined) return { state: 'absent', marker: null };
  if (typeof value !== 'object' || Array.isArray(value)) return { state: 'unreadable', marker: null };
  if (typeof value.state === 'string') {
    if (value.state !== 'present') return { state: value.state === 'absent' ? 'absent' : 'unreadable', marker: null };
    return value.marker && typeof value.marker === 'object' && !Array.isArray(value.marker)
      ? { state: 'present', marker: value.marker }
      : { state: 'unreadable', marker: null };
  }
  return { state: 'present', marker: value };
}

/**
 * Every parsed `<git-dir>/ctm-final-review/*.json` receipt. A missing directory is the common case (no
 * review has settled in this lane) and an unparsable file covers nothing — neither is an error.
 *
 * @param {string} gitDir
 * @returns {object[]}
 */
function readReceipts(gitDir) {
  const dir = path.join(gitDir, FINAL_RECEIPT_DIR);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    /* expected: no final review has settled in this lane yet -- there is no receipt directory */
    return [];
  }
  const receipts = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) receipts.push(parsed);
    } catch {
      /* expected: a torn or hand-edited receipt file covers nothing; the row check would refuse it anyway */
    }
  }
  return receipts;
}

/**
 * The patch-id of the tip: `git patch-id --stable` over `git diff <merge-base(target,tip)> <tip>` —
 * the SAME argv and the SAME parse the review door uses (`PATCH_ID_ARGS`/`firstPatchIdField` above), run
 * synchronously because this caller cannot await. `''` when git cannot answer, which only loses the
 * patch-id coverage; the head SHA still covers.
 *
 * @param {Function} gitRun the SYNC runner (`lib/landing/git.js#runGitRaw`: `(cwd, args, opts) =>
 *   {status, stdout, stderr}`) — a dep, so a test can prove the gate runs NO git for a non-final lane
 * @param {string} cwd
 * @param {string} target the landing target branch the review's merge-base was taken against
 * @param {string} tip
 * @returns {string}
 */
function tipPatchId(gitRun, cwd, target, tip) {
  const base = gitRun(cwd, ['merge-base', target, tip]);
  if (base.status !== 0) return '';
  const mergeBase = base.stdout.trim();
  if (!mergeBase) return '';
  const diff = gitRun(cwd, ['diff', mergeBase, tip, '--no-color']);
  if (diff.status !== 0) return '';
  const patch = gitRun(cwd, PATCH_ID_ARGS, { input: diff.stdout });
  if (patch.status !== 0) return '';
  return firstPatchIdField(patch.stdout);
}

/**
 * The REPLAY CHECK for a still-L0 transform lane. Called by `applyLevelRaise`
 * when the classification raised NOTHING, so the marker is still `workType:'transform'` at L0 with
 * a `transformCmd`.
 *
 *   * `match:true`  → the declared command reproduces the tip tree byte for byte, so the lane keeps
 *     L0 ('none', no review). `replayVerifiedTip:<tip>` is written so a re-submit of the SAME tip
 *     skips the replay.
 *   * `match:false` → the replay raises the marker to L1 ('final', `raisedFrom:'L0'`, `raisedBy` = the
 *     replay's differing paths, plus `replayResult:{reason, at}`), after which `finalReviewPrecheck`'s
 *     existing `review_level_raised` refusal follows.
 *
 * FAIL CLOSED: a thrown error inside the replay is a mismatch, never a pass. A marker that is not a
 * transform lane is returned UNTOUCHED — no replay, no `git worktree add` (the non-transform path is
 * byte-for-byte).
 *
 * @param {{marker:object, gitDir:string|null, gitRun:Function, cwd:string, target:string, tip:string}} args
 * @returns {object} the marker to gate on — the same one, or the raised/verified copy
 */
function applyTransformReplay({ marker, gitDir, gitRun, cwd, target, tip }) {
  if (!gitDir || marker.workType !== 'transform' || marker.reviewLevel !== 'L0') return marker;
  const transformCmd = typeof marker.transformCmd === 'string' ? marker.transformCmd.trim() : '';
  if (!transformCmd) return marker;
  // A re-submit of the SAME tip already proved this tree — skip the replay.
  if (marker.replayVerifiedTip === tip) return marker;

  const markerPath = path.join(gitDir, MARKER_FILENAME);
  const { applyRaiseToMarkerFile } = require('../lane-review/level-raise');
  let result;
  try {
    const { replayTransform } = require('../lane-review/transform-replay');
    result = replayTransform({ git: gitRun, cwd, target, tip, transformCmd });
  } catch (error) {
    // FAIL CLOSED: any throw inside the replay (a git fault, a spawn fault) is a mismatch, never a pass.
    result = { match: false, reason: `error:${(error && error.message) || error}`, paths: [] };
  }

  if (result && result.match === true) {
    const patch = { replayVerifiedTip: tip };
    applyRaiseToMarkerFile(markerPath, patch);
    return { ...marker, ...patch };
  }

  const at = new Date().toISOString();
  const patch = {
    reviewLevel: 'L1',
    reviewPolicy: 'final',
    raisedFrom: 'L0',
    raisedAt: at,
    raisedBy: Array.isArray(result && result.paths) ? result.paths.slice(0, 20) : [],
    replayResult: { reason: String((result && result.reason) || 'mismatch'), at },
  };
  applyRaiseToMarkerFile(markerPath, patch);
  return { ...marker, ...patch };
}

/**
 * Re-classify a LEVEL-MANAGED lane's diff at the landing door and
 * ratchet its marker up when the observed level sits above the declared one. Extracted from
 * `finalReviewPrecheck` so that function stays under its own-line budget (tools/function-size-lint.js).
 *
 * A marker with NO `reviewLevel` is returned UNTOUCHED and no git command runs at all, so
 * a lane whose marker carries none keeps today's path byte-for-byte.
 *
 * When the classification raises NOTHING, the marker is handed to `applyTransformReplay`:
 * a still-L0 transform lane is replay-checked there, and only a lane that is not one is returned
 * unchanged.
 *
 * @param {{marker:object, gitDir:string|null, gitRun:Function, cwd:string, target:string, tip:string,
 *   refuse:Function}} args `refuse` is the caller's recorder+landingError factory
 * @returns {object} the marker to gate on — the same one, or the raised copy
 * @throws {Error} `review_level_unverified` — FAIL CLOSED: a level-managed lane
 *   whose changed paths (or whose marker rewrite) could not be computed must never land unreviewed
 */
function applyLevelRaise({ marker, gitDir, gitRun, cwd, target, tip, refuse }) {
  if (!gitDir || typeof marker.reviewLevel !== 'string' || !/^L[0-3]$/.test(marker.reviewLevel)) return marker;
  try {
    // Required lazily so a non-level submit loads neither the raise rule nor the glob lists. The glob
    // lists come from the import-free LEAF — never from lib/program/staffing.js,
    // whose model-selection chain has no business on this hot path (test-reach-lint).
    const { laneChangedPaths, computeRaise, applyRaiseToMarkerFile } = require('../lane-review/level-raise');
    // The PROTECTED list is the MARKER's own — `effectiveProtectedGlobs` unions the
    // built-in DENY_PATHS with the create-time list the marker carries, so a lane that drifted onto a
    // charter/policy-protected path is raised at the door exactly as it was at create.
    const { TOOLING_GLOBS, effectiveProtectedGlobs } = require('../lane-review/protected-globs');
    // `strict` turns any non-zero git call into a throw, so an uncomputable diff is refused, not ignored.
    const paths = laneChangedPaths(gitRun, cwd, target, { staged: false, strict: true });
    const patch = computeRaise({
      marker, paths, protectedGlobs: effectiveProtectedGlobs(marker), toolingGlobs: TOOLING_GLOBS, now: () => new Date(),
    });
    // Nothing to raise — a still-L0 transform lane is replay-checked here; every other marker
    // is returned UNCHANGED (no replay, no worktree add).
    if (!patch) return applyTransformReplay({ marker, gitDir, gitRun, cwd, target, tip });
    applyRaiseToMarkerFile(path.join(gitDir, MARKER_FILENAME), patch);
    return { ...marker, ...patch };
  } catch (error) {
    // FAIL CLOSED. "The level follows the diff" means this lane's diff is the thing being classified, so
    // a transient git fault costs one retry and never a silent unreviewed landing.
    throw refuse(
      'review_level_unverified',
      `the review level for this lane could not be verified: the lane carries reviewLevel ${marker.reviewLevel}`
        + ` but its changed paths could not be computed (${(error && error.message) || error}); re-running land submit retries`,
      { cwd, review_level: String(marker.reviewLevel || '') },
    );
  }
}

/**
 * `finalReviewPrecheck`. Called FIRST by `submitPrecheck` (before the config/conflict
 * precheck and before any job record exists), so a fresh submit and a re-tip behave identically.
 *
 * @param {{cwd:string, tip:string, target:string}} args `cwd` is the worktree being submitted, `tip`
 *   the commit at its head, `target` the landing target branch (`config.target`)
 * @param {{readLaneMarker?:Function, git?:Function, gitDir?:Function, readFinalReviewRow?:Function,
 *   recordRefusal?:Function}} [deps] seams for tests; production passes none. NOTE `git` is the SYNC
 *   runner (`runGitRaw`), not the review door's async `{ok}` runner — this module cannot await.
 * @returns {{ok:true, gated:false} | {ok:true, gated:true, by:'head'|'patch_id', review_id:string}}
 * @throws {Error} a typed refusal — `lane_marker_unreadable`, `final_review_store_unavailable`,
 *   `review_level_unverified`, `review_level_raised`, `final_review_changes_requested` or
 *   `final_review_required` (the code is on `.code`)
 */
function finalReviewPrecheck({ cwd, tip, target }, deps = {}) {
  const readMarker = typeof deps.readLaneMarker === 'function' ? deps.readLaneMarker : readLaneMarkerSync;
  const gitRun = typeof deps.git === 'function' ? deps.git : runGitRaw;
  const resolveGitDir = typeof deps.gitDir === 'function' ? deps.gitDir : resolveWorktreeGitDirSync;
  const readRow = typeof deps.readFinalReviewRow === 'function' ? deps.readFinalReviewRow : readFinalReviewRowFromStore;
  const record = typeof deps.recordRefusal === 'function' ? deps.recordRefusal : null;
  // A submit refusal is an EVENT. `master`'s `queue.recordRefusal` stamps the
  // row (root, session, branch); the gate hands it the reason, exactly like `conflict_at_submit` does.
  const refuse = (code, message, extra) => {
    if (record) record({ reason: code });
    return landingError(code, message, extra);
  };

  let read;
  try {
    read = markerState(readMarker(cwd));
  } catch (error) {
    // A reader that THROWS cannot answer "is this a final lane?" — fail closed, like an unreadable file.
    throw refuse('lane_marker_unreadable', `the program lane marker in ${cwd} could not be read: ${(error && error.message) || error}`, { cwd });
  }
  if (read.state === 'unreadable') {
    throw refuse('lane_marker_unreadable', `the program lane marker in ${cwd} exists but could not be read; no review policy can be enforced from it`, { cwd });
  }
  // No marker — nothing below runs (no git, no DB open).
  if (read.state === 'absent') return { ok: true, gated: false };

  const gitDir = (() => {
    try {
      return resolveGitDir(cwd);
    } catch {
      /* expected: the marker above was just read from THIS git dir, so a resolution failure here means
         there is no receipt directory to read -- the refusal below is the honest answer */
      return null;
    }
  })();

  // A LEVEL-MANAGED lane — a marker with a `reviewLevel` — has its
  // ACTUAL diff re-classified here, at the landing door, and the marker rewritten (ratchet up) when
  // the observed level sits above the marker's. This runs BEFORE the policy early-return below, so a
  // lane declared L0 (policy 'none') that in fact wrote code is raised to 'final' and refused here.
  const marker = applyLevelRaise({ marker: read.marker, gitDir, gitRun, cwd, target, tip, refuse });

  const policy = String(marker.reviewPolicy || '');
  if (!isFinalPolicy(policy)) return { ok: true, gated: false };

  // A RAISED lane (`raisedFrom` present) that still lacks the receipts its
  // policy needs is refused with the dedicated `review_level_raised`, naming the level it rose to, from
  // what, and the FIRST raising paths — so the author knows why review appeared where none was declared.
  const raised = typeof marker.raisedFrom === 'string' && marker.raisedFrom.trim().length > 0;
  const raisedPaths = Array.isArray(marker.raisedBy) ? marker.raisedBy.filter((p) => typeof p === 'string').slice(0, 5) : [];
  const missingReceiptRefusal = (code, message, extra) => {
    if (!raised) return refuse(code, message, extra);
    return refuse(
      'review_level_raised',
      `the review level for this lane was raised to ${marker.reviewLevel} from ${marker.raisedFrom}`
        + `${raisedPaths.length ? ` by ${raisedPaths.join(', ')}` : ''}; ${tip.slice(0, 12)} has no approved final review covering it — call memda_checkpoint_review {kind:"final"} to open the review`,
      {
        tip, raised_to: String(marker.reviewLevel || ''), raised_from: String(marker.raisedFrom || ''),
        raised_by: Array.isArray(marker.raisedBy) ? marker.raisedBy : [], next_step: NEXT_STEP_REQUIRED,
      },
    );
  };

  let receipts = [];
  try {
    receipts = gitDir ? readReceipts(gitDir) : [];
  } catch {
    /* expected: the marker above was just read from THIS git dir, so a resolution failure here means
       there is no receipt directory to read -- the refusal below is the honest answer */
    receipts = [];
  }
  const tipPatch = tipPatchId(gitRun, cwd, target, tip);

  // A 'final2' lane (level L2: two fresh blind reviews per head)
  // needs EVERY reviewer slot in slotsFor('final2') — [1, 2] — approved on the tip, each slot's
  // approval backed by its own `lane_final_reviews` row. A slot's NEWEST covering receipt decides:
  // `request_changes` there is "not covered". Slot 1 approved but a later slot missing is the
  // dedicated `final2_second_review_missing`; anything else keeps today's refusal codes.
  if (policy === 'final2') {
    const neededSlots = slotsFor('final2');
    const receiptsBySlot = new Map();
    for (const receipt of receipts) {
      const slot = receiptSlot(receipt);
      if (!neededSlots.includes(slot)) continue;
      if (!receiptsBySlot.has(slot)) receiptsBySlot.set(slot, []);
      receiptsBySlot.get(slot).push(receipt);
    }
    const approvedBySlot = new Map();
    const coveringRcBySlot = new Map();
    for (const slot of neededSlots) {
      // NEWEST first: a slot whose newest covering receipt is request_changes is NOT covered.
      const candidates = (receiptsBySlot.get(slot) || []).slice()
        .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
      for (const receipt of candidates) {
        const covers = receiptCovers(receipt, { tip, tipPatchId: tipPatch });
        if (covers.ok) {
          // Believed only with an approve row behind it (same id, same head) — a hand-written
          // slot-2 file with no row (or an unapproved one) is IGNORED, never an allow.
          const reviewId = String(receipt.review_id || '');
          const row = reviewId ? readRow(reviewId) : null;
          // The row must ALSO be this slot's own review: a slot-1 receipt relabelled `reviewer_slot: 2`
          // (or copied to `<head>.s2.json`) names a slot-1 row and must not stand in for the second
          // blind review. A row written before slots existed is treated as slot 1.
          const rowSlot = row && Number(row.reviewerSlot) === 2 ? 2 : 1;
          const backed = Boolean(row)
            && String(row.id) === reviewId
            && String(row.head || '') === String(receipt.head || '')
            && String(row.verdict || '') === 'approve'
            && rowSlot === slot;
          if (backed) approvedBySlot.set(slot, { by: covers.by, review_id: reviewId, row });
          break; // the newest covering receipt for this slot is an approve — nothing older counts
        }
        if (covers.reason === 'verdict_request_changes') { coveringRcBySlot.set(slot, String(receipt.review_id || '')); break; }
        // invalid/mismatch: this receipt does not cover the tip — keep looking at older ones
      }
    }
    // Two slots approved by the SAME review id is one review, not two: the later slot is not covered.
    const seenIds = new Set();
    for (const slot of neededSlots) {
      const approved = approvedBySlot.get(slot);
      if (!approved) continue;
      if (seenIds.has(approved.review_id)) approvedBySlot.delete(slot);
      else seenIds.add(approved.review_id);
    }
    const missingSlots = neededSlots.filter((slot) => !approvedBySlot.has(slot));
    if (missingSlots.length === 0) {
      // Every slot approved — but an approved row with OPEN reviewer doubts holds
      // the tip. Checked per slot, so a 'final2' lane lands only when BOTH slots are doubt-free.
      for (const slot of neededSlots) {
        const refusal = reviewerDoubtRefusal({ row: approvedBySlot.get(slot).row, tip, refuse });
        if (refusal) throw refusal;
      }
      const first = approvedBySlot.get(neededSlots[0]);
      return {
        ok: true, gated: true, by: first.by, review_id: first.review_id,
        review_ids: neededSlots.map((slot) => approvedBySlot.get(slot).review_id),
      };
    }
    // Slot 1 approved, a LATER slot not: the lane needs the second blind review opened.
    if (!missingSlots.includes(neededSlots[0])) {
      throw missingReceiptRefusal(
        'final2_second_review_missing',
        `${tip.slice(0, 12)} has an approved first review but reviewer slot ${missingSlots.join(', ')} has no approval on the tip; a 'final2' lane lands only when every slot approves — call memda_checkpoint_review {kind:"final"} to open the missing review`,
        { tip, missing_slots: missingSlots.slice(), next_step: NEXT_STEP_REQUIRED },
      );
    }
    // Slot 1 (the first review) is not covered: today's request_changes/required refusal applies.
    if (coveringRcBySlot.size > 0) {
      const reviewId = coveringRcBySlot.get(neededSlots[0]) || [...coveringRcBySlot.values()][0] || '';
      throw refuse(
        'final_review_changes_requested',
        `${tip.slice(0, 12)} was reviewed and changes were requested (${reviewId || 'unknown review'}); the landing gate admits an APPROVED tip only`,
        { review_id: reviewId, next_step: NEXT_STEP_CHANGES_REQUESTED },
      );
    }
    throw missingReceiptRefusal(
      'final_review_required',
      `no approved final review covers ${tip.slice(0, 12)}; this lane is on the final-review policy and land submit admits a reviewed tip only`,
      { tip, next_step: NEXT_STEP_REQUIRED },
    );
  }

  let requestedChanges = null;
  // A 'final' lane's approval is a SLOT-1 receipt (a missing `reviewer_slot` is slot 1). A stray
  // `<head>.s2.json` — a slot-2 receipt, which only a 'final2' lane ever writes — never changes a 'final'
  // lane's outcome, so it is filtered out here.
  for (const receipt of receipts.filter((entry) => receiptSlot(entry) === 1)) {
    const covers = receiptCovers(receipt, { tip, tipPatchId: tipPatch });
    if (!covers.ok) {
      if (covers.reason === 'verdict_request_changes') requestedChanges = requestedChanges || receipt;
      continue;
    }
    // The file is believed only with a row behind it — same id, same head, verdict approve. A
    // receipt whose row is missing (a hand-written file), stale (a rewritten review) or unapproved is
    // IGNORED, never an allow.
    const reviewId = String(receipt.review_id || '');
    const row = reviewId ? readRow(reviewId) : null;
    const backed = Boolean(row)
      && String(row.id) === reviewId
      && String(row.head || '') === String(receipt.head || '')
      && String(row.verdict || '') === 'approve';
    if (backed) {
      // The tip is approved, but an approve with OPEN reviewer doubts (an unchecked
      // dismissal) holds the landing gate until each doubt is closed. The refusal names the
      // ids, so the lead can act on it — never a stall.
      const refusal = reviewerDoubtRefusal({ row, tip, refuse });
      if (refusal) throw refusal;
      return { ok: true, gated: true, by: covers.by, review_id: reviewId };
    }
  }

  if (requestedChanges) {
    const reviewId = String(requestedChanges.review_id || '');
    throw refuse(
      'final_review_changes_requested',
      `${tip.slice(0, 12)} was reviewed and changes were requested (${reviewId || 'unknown review'}); the landing gate admits an APPROVED tip only`,
      { review_id: reviewId, next_step: NEXT_STEP_CHANGES_REQUESTED },
    );
  }
  throw missingReceiptRefusal(
    'final_review_required',
    `no approved final review covers ${tip.slice(0, 12)}; this lane is on the final-review policy and land submit admits a reviewed tip only`,
    { tip, next_step: NEXT_STEP_REQUIRED },
  );
}

module.exports = {
  finalReviewPrecheck,
  readFinalReviewRowFromStore,
  // The reviewer-doubt refusal, exported so a test can pin it in isolation.
  reviewerDoubtRefusal,
  coreDbPath,
  // The sync marker reader lives here (CLI-only), not in the server-loaded lane-marker.js.
  readLaneMarkerSync,
  resolveWorktreeGitDirSync,
  NEXT_STEP_REQUIRED,
  NEXT_STEP_CHANGES_REQUESTED,
};
