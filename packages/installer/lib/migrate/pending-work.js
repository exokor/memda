'use strict';

// The PRE-SWITCH pending-work count: how many rows of the source `core.db` are still OPEN at the
// moment of the switch -- an approval prompt nobody answered, an input envelope never delivered.
//
// WHY. O2 quiesces the legacy install through its own APIs before O3 runs, so at the switch there is
// supposed to be no half-finished interaction left. "Supposed to be" is not a reading: this module
// turns it into two numbers the operator can check in the dry-run output and in the O3 baseline JSON,
// before a machine is changed. The count line is a WARNING, never a
// refusal -- a pending prompt is data about the source, not a reason to abort a migration that is
// otherwise sound, and the runbook's answer is to finish the quiesce step and run again.
//
// THE PRODUCT'S PENDING VOCABULARY (read out of the product, never guessed):
//
//   * `ctm_runtime_approvals` -- DDL `packages/ctm/db/parts/04-runtime-kernel.js:234-247`:
//     `status TEXT NOT NULL DEFAULT 'pending'`. The product's own reading of "still open" is exactly
//     that value: every terminal transition is written as `WHERE ... AND status = 'pending'` and moves
//     the row to `phase = 'terminal'` (`09-parse-runtime.js:827`, `:835-845`, `:873-878`;
//     `expirePendingShadowRuntimeApprovalsBefore` writes `status = 'expired'`). So the COUNT is
//     `WHERE status = 'pending'`.
//   * `ctm_runtime_input_envelopes` -- DDL `04-runtime-kernel.js:196-211`: `result TEXT NOT NULL
//     DEFAULT 'pending'`, `delivered_at_ms INTEGER DEFAULT 0`. Delivery is what writes
//     `delivered_at_ms`; the terminal results are `'confirmed'`, `'rejected'` and `'cancelled'`
//     (`09-parse-runtime.js:595-599`). An envelope that has never been delivered and is not terminal
//     is undelivered work: `delivered_at_ms = 0 AND result NOT IN ('confirmed','rejected','cancelled')`.
//
// COUNTS ONLY, NEVER AN ID: the run's reports carry numbers (`files-manifest.js`'s AC-CLI3 rule and
// the runbook's "evidence is counts, never rows"). The database is read through a PRIVATE staged copy
// (`withStagedSource`), so nothing under `--from` is ever opened: a read-only open of a WAL database
// creates `<db>-wal`/`<db>-shm` beside it, and the migrator never writes under `--from` (MIG-WP-4/D-6).
//
// Requires only node: builtins and siblings (files-manifest.js's AC-CLI3 rule: the installer never
// requires the app's lib).

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { withStagedSource } = require('./nested-sqlite');

// The CTM database's file name under the data dir (brand-free, so the export never renames it; it is
// the manifest key of `column-classes.json` and the product's own `CORE_DB_FILENAME`,
// `packages/ctm/lib/domain-db-paths.js:51`).
const CORE_DB_FILE = 'core.db';
const APPROVALS_TABLE = 'ctm_runtime_approvals';
const ENVELOPES_TABLE = 'ctm_runtime_input_envelopes';
const PENDING_STATUS = 'pending';

// ------------------------------------------------------------------------------------------------
// R5-1: the transcript-TWIN counts, counted over the SOURCE home's session directories.
//
// WHY. A provider transcript can survive as `<X>.jsonl.bak` with no plain `<X>.jsonl` beside it (a
// provider that rotates on compaction and died between the rename and the new file; a session whose
// stored id and whose file name disagree after a carry). A boot that then writes a fresh one-line
// transcript beside that twin forks the history, and nothing in the run's report said the shape was
// there. These two numbers say so, BEFORE the switch, the way the pending-work counts already do:
//
//   * `bak_without_plain` -- a `<X>.jsonl.bak` with no `<X>.jsonl` in the same directory;
//   * `plain_shorter_than_bak` -- both exist and the plain file is the SHORTER one (fewer bytes).
//
// COUNTED WHERE. Every directory the legacy home keeps transcripts in -- `<home>/sessions`,
// `<home>/live-data/sessions`, `<home>/data/sessions` (the same spellings `layout-source.js` resolves
// the data dir from) -- at the top level AND in the nested subdirectories below them (a hub home nests
// them three deep; `data/sessions/*/*.jsonl` is the manifest's own glob, files.js:207). The twin of
// `X.jsonl.bak` is `X.jsonl` in the same directory and nowhere else.
//
// READ-ONLY, COUNTS ONLY, NEVER A NAME: `readdir` + `lstat` on the directory entries and the twins --
// nothing is opened for content, no sidecar is created, no name reaches the report or the JSON result.
// A directory that is not there counts 0; a directory this run cannot read makes BOTH counts
// "not measured" (the same posture as the pending counts above: an unknown count is never zero).
//
// Requires only node: builtins and siblings (files-manifest.js's AC-CLI3 rule: the installer never
// requires the app's lib).
const TRANSCRIPT_BAK_SUFFIX = '.jsonl.bak';
// The session directories, relative to the SOURCE home. Literals, not brand spellings: they are where
// the provider writes its transcripts inside a home, and `layout-source.js` spells the same names.
const TRANSCRIPT_SESSION_DIRS = Object.freeze(['sessions', 'live-data/sessions', 'data/sessions']);
// A hub home nests session directories three levels below the store (`<store>/<project>/<slug>`).
const TRANSCRIPT_WALK_MAX_DEPTH = 3;
const UNREADABLE_DIR_CODES = new Set(['EACCES', 'EPERM', 'ENOTDIR', 'ELOOP', 'EIO']);
// The terminal envelope results, read out of the product's own upsert
// (`09-parse-runtime.js:595-599`): once reached they never move, and none of them is outstanding work.
const TERMINAL_RESULTS = Object.freeze(['confirmed', 'rejected', 'cancelled']);

/**
 * Count the work still open in one SOURCE database. Never throws: a database this run cannot read is
 * reported as unmeasured (the run's own census/engine refusal names it), because a missing count must
 * not be read as "nothing pending".
 *
 * @param {{ coreDbPath?: string|null, countFrom?: string|null, stagingDir?: string|null, home?: string|null, fs?: object }} o
 *   `coreDbPath` is the SOURCE `<data dir>/core.db`; `stagingDir` is the run's own staging root
 *   (run-staging.js) for the private copy this reads through -- `null` keeps the long-standing
 *   system-temp placement; `home` is the SOURCE home the transcript-twin counts walk (`null` leaves
 *   them unmeasured, never 0). `countFrom` (round 9) is the file the count READS when the run has its
 *   own snapshot of that database (`--sync`: the resolver's `base.next` copy): the source is still
 *   lstat'ed for the existence messages above, but the private copy -- and therefore every byte this
 *   reads -- comes from the snapshot, so a live source is never copied whole (a multi-GB live `core.db`
 *   would otherwise be duplicated into the run's staging root).
 * @returns {{ approvals: number|null, envelopes: number|null, measured: boolean, reason: string|null,
 *   transcripts: { bakWithoutPlain: number|null, plainShorterThanBak: number|null, measured: boolean, reason: string|null } }}
 */
function countPendingWork({ coreDbPath = null, countFrom = null, stagingDir = null, home = null, fs: fsImpl = fs } = {}) {
  const transcripts = countTranscriptTwins({ home, fs: fsImpl });
  return { ...countOpenWork({ coreDbPath, countFrom, stagingDir, fs: fsImpl }), transcripts };
}

function countOpenWork({ coreDbPath = null, countFrom = null, stagingDir = null, fs: fsImpl = fs } = {}) {
  const unmeasured = (reason) => ({ approvals: null, envelopes: null, measured: false, reason });
  if (!coreDbPath) return unmeasured('no core database in the source data dir');
  let stat;
  try {
    stat = fsImpl.lstatSync(coreDbPath);
  } catch {
    return unmeasured(`no ${CORE_DB_FILE} in the source data dir`); // expected: a home with no CTM database
  }
  if (!stat.isFile() || stat.size === 0) return unmeasured(`${CORE_DB_FILE} is empty`);
  try {
    // The census rule (census.js readSource): the run's OWN private snapshot is read read-only in place;
    // only the source itself (no snapshot, or `--final`/`--from-staged` handing back the source) is staged.
    if (countFrom && countFrom !== coreDbPath) return countsFrom(countFrom);
    return withStagedSource(coreDbPath, stagingDir, (copy) => countsFrom(copy), fsImpl);
  } catch (error) {
    // HANDLE: an unreadable database is the run's own refusal elsewhere; here it is one unmeasured count.
    return unmeasured(`could not read ${CORE_DB_FILE} (${(error && error.message) || error})`);
  }
}

function countsFrom(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const approvals = hasTable(db, APPROVALS_TABLE)
      ? count(db, `SELECT count(*) AS n FROM ${APPROVALS_TABLE} WHERE status = ?`, PENDING_STATUS)
      : 0;
    const envelopes = hasTable(db, ENVELOPES_TABLE)
      ? count(db, `SELECT count(*) AS n FROM ${ENVELOPES_TABLE}`
        + ` WHERE delivered_at_ms = 0 AND result NOT IN (${TERMINAL_RESULTS.map(() => '?').join(', ')})`, ...TERMINAL_RESULTS)
      : 0;
    return { approvals, envelopes, measured: true, reason: null };
  } finally {
    try { db.close(); } catch { /* expected: closing a handle this process already finished with */ }
  }
}

// ------------------------------------------------------------------------------------------------
// R5-1: the transcript-twin walk (see the constants above for why and where).

/** One directory's own entries: the twins in it, and one level's worth of recursion. */
function scanTranscriptDir(dir, counts, depth, fsImpl) {
  let entries;
  try {
    entries = fsImpl.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error && (error.code === 'ENOENT' || UNREADABLE_DIR_CODES.has(error.code))) {
      // ENOENT: the home simply does not keep transcripts there -- 0, never "unmeasured".
      return error.code === 'ENOENT' ? null : `could not read ${dir} (${error.code || error.message})`;
    }
    throw error; // RETHROW: any other readdir failure is a real problem, not a count
  }
  for (const entry of entries) {
    // A symlink is never followed: its target is another tree (or gone), and the file plan refuses to
    // walk one for the same reason (files.js `walkGlobFiles`).
    if (entry.isSymbolicLink()) continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth >= TRANSCRIPT_WALK_MAX_DEPTH) continue;
      const failure = scanTranscriptDir(file, counts, depth + 1, fsImpl);
      if (failure) return failure;
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(TRANSCRIPT_BAK_SUFFIX)) continue;
    const twin = path.join(dir, entry.name.slice(0, -'.bak'.length));
    // Two stats, never an open: the size is all the pair's shape needs.
    const bakSize = statSize(file, fsImpl);
    if (bakSize === null) continue; // raced with the provider or already gone: not a twin this run can count
    const plainSize = statSize(twin, fsImpl);
    if (plainSize === null) counts.bakWithoutPlain += 1;
    else if (plainSize < bakSize) counts.plainShorterThanBak += 1;
  }
  return null;
}

/** The size of a regular file, or null when it is absent / not a regular file / unreadable. */
function statSize(file, fsImpl) {
  try {
    const stat = fsImpl.lstatSync(file);
    return stat.isFile() ? stat.size : null;
  } catch (error) {
    if (error && (error.code === 'ENOENT' || UNREADABLE_DIR_CODES.has(error.code))) return null; // HANDLE: see above
    throw error; // RETHROW: any other stat failure is a real problem
  }
}

/**
 * Count the transcript twins under every session directory of the SOURCE home. Read-only and
 * counts-only: a `readdir` per directory and a `lstat` per twin pair, never an open, never a name.
 *
 * @param {{ home?: string|null, fs?: object }} o
 * @returns {{ bakWithoutPlain: number|null, plainShorterThanBak: number|null, measured: boolean, reason: string|null }}
 */
function countTranscriptTwins({ home = null, fs: fsImpl = fs } = {}) {
  if (!home) return { bakWithoutPlain: null, plainShorterThanBak: null, measured: false, reason: 'no source home given' };
  const counts = { bakWithoutPlain: 0, plainShorterThanBak: 0 };
  for (const relative of TRANSCRIPT_SESSION_DIRS) {
    const failure = scanTranscriptDir(path.join(String(home), relative), counts, 0, fsImpl);
    if (failure) return { bakWithoutPlain: null, plainShorterThanBak: null, measured: false, reason: failure };
  }
  return { ...counts, measured: true, reason: null };
}

function hasTable(db, table) {
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function count(db, sql, ...params) {
  return Number(db.prepare(sql).get(...params).n) || 0;
}

/**
 * The plan-time half (index.js step 2, next to the census and the provider-key count): count, record
 * on the result (`--json` carries both numbers) and return the summary.
 *
 * @param {{ dataDir?: string|null, countFrom?: string|null, stagingDir?: string|null, fs?: object, result?: object|null }} o
 *   `countFrom` (round 9) is the run's own snapshot of `core.db`, read instead of the live source.
 */
function planPendingWork({ dataDir = null, countFrom = null, stagingDir = null, home = null, fs: fsImpl = fs, result = null } = {}) {
  const coreDbPath = dataDir ? path.join(String(dataDir), CORE_DB_FILE) : null;
  const work = countPendingWork({ coreDbPath, countFrom, stagingDir, home, fs: fsImpl });
  if (result) result.pendingWork = work;
  return work;
}

// The count line: the three counts pair by pair on ONE line, and -- only on the run that CHANGES the
// machine (`--apply`) and only when something is still open -- one WARNING line under it. Never a
// refusal, never an id. A count this run could not take reads `unknown`, never 0.
function formatPendingWork(result) {
  const work = result && result.pendingWork;
  if (!work) return [];
  const shown = (value) => (work.measured ? String(value) : 'unknown');
  const twins = work.transcripts || null;
  const twinsShown = (value) => (twins && twins.measured ? String(value) : 'unknown');
  const lines = [`  pending_approvals=${shown(work.approvals)} pending_input_envelopes=${shown(work.envelopes)}`
    + ` bak_without_plain=${twinsShown(twins && twins.bakWithoutPlain)}`
    + ` plain_shorter_than_bak=${twinsShown(twins && twins.plainShorterThanBak)}`];
  if (!work.measured) {
    lines.push(`  ! pending work: not measured (${work.reason}); the count is not zero, it is unknown`);
  }
  if (twins && !twins.measured) {
    lines.push(`  ! transcript twins: not measured (${twins.reason}); the count is not zero, it is unknown`);
  }
  if (!work.measured || (twins && !twins.measured)) return lines;
  if (result.verb === 'apply' && (work.approvals > 0 || work.envelopes > 0)) {
    lines.push(`  ! pending work at the switch: ${work.approvals} approval(s) still open, `
      + `${work.envelopes} input envelope(s) never delivered; the quiesce step may not have finished`);
  }
  return lines;
}

module.exports = {
  countPendingWork,
  planPendingWork,
  formatPendingWork,
  countTranscriptTwins,
  CORE_DB_FILE,
  APPROVALS_TABLE,
  ENVELOPES_TABLE,
  PENDING_STATUS,
  TERMINAL_RESULTS,
  TRANSCRIPT_SESSION_DIRS,
  TRANSCRIPT_BAK_SUFFIX,
};
