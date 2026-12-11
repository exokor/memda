'use strict';

// The LANDING-QUEUE readers the
// evidence record and the watchdog's wait check both read — as a LEAF module.
//
// WHY THEY MOVED HERE. They were defined in lib/program/watchdog-wiring.js. That module requires
// lib/api/programs (its own route wiring), which requires its split parts, one of which
// (lib/api/programs/parts/02-handle-post.js) needed `createLaneEvidenceReaders` for the board doors and
// the report door — a `watchdog-wiring.js <-> lib/api/programs` cycle the moment the route reached for
// it. Moving the three functions DOWN into a module that reaches only the landing queue and the git
// helper — and having 02-handle-post.js require THIS file at top level — breaks it at the root instead
// of hiding it behind a lazy `require` (which dependency-lint still counts).
//
// WHAT IT REACHES. `../landing/queue` and `../landing/git` only (plus `node:path`). Neither landing
// module requires anything from lib/program, so this leaf cannot close a cycle. Nothing here decides
// anything: the queue's own record and the lease's own verdict are the answers (see each doc comment).
//
// ONE COPY OF EACH READER. lib/program/watchdog-wiring.js imports all three from here and re-exports
// `createReadRunnerAlive` / `createLaneEvidenceReaders` unchanged, and
// lib/api/programs/parts/02-handle-post.js imports `createLaneEvidenceReaders` from here directly.

const path = require('node:path');
const landingQueue = require('../landing/queue');
const landingGit = require('../landing/git');
// The review reader's own two leaves — the parser/normalizer and the flag. Both
// reach lib/env-flags.js and nothing else, so this module stays the leaf its header promises (no
// lib/program graph, no cycle back into lib/api/programs).
const { parseReviewRecord } = require('./lane-review');
const { laneReviewEnabled } = require('./lane-review-flag');

/**
 * The landing-queue job reader, at MODULE scope so it has exactly one definition: the watchdog's own
 * wait check, the batch loop's read-back and the evidence record all read the
 * SAME queue the same way.
 *
 * `<git common dir>/landing`, as lib/landing/rewake-watch.js#landingRootFor resolves it. A lane with
 * no repo root has no queue to read: answer null (no fact) rather than guess the server's cwd.
 *
 * @param {string} jobId
 * @param {{repoRoot?:string}} lane
 * @returns {object|null}
 */
function readLandingJob(jobId, lane) {
  if (!lane || !lane.repoRoot) return null;
  return landingQueue.readJob(path.join(landingGit.commonDir(lane.repoRoot), 'landing'), jobId);
}

/**
 * The two landing
 * readers the derived evidence record is built from — the SAME pair the watchdog is handed, so a record
 * and a watchdog verdict can never disagree about what the landing queue says.
 *
 * Both are OPTIONAL readers in lib/program/lane-evidence.js's contract: a missing one answers `null`
 * and never throws, so a caller that wires nothing still gets the honest empty record rather than a
 * failed board.
 *
 * @returns {{readLandingJob:Function, readRunnerAlive:Function}}
 */
function createLaneEvidenceReaders(deps = {}) {
  return {
    readLandingJob,
    readRunnerAlive: createReadRunnerAlive(),
    readReview: createReadLaneReview(deps),
  };
}

/**
 * The READER of `program_lanes.review_json` — the lane evidence record's
 * one review reader (lib/program/lane-evidence.js#laneEvidence takes it as `deps.readReview`).
 *
 * THREE ANSWERS, and none of them throws:
 *   · the record     — the column is JSON; a value it cannot parse is `null` (parseReviewRecord), i.e.
 *                      "no verdict yet", exactly as lib/program/lane-evidence.js#normalizeReview reads one;
 *   · `null` (flag off) — with CTM_PROGRAM_LANE_REVIEW=0 the record carries NO review, so the
 *                      dispatch that would have written it is off too and the two can never disagree;
 *   · `null` (no column / no db) — a database older than the ensure-only column, or a caller that wired
 *                      no handle at all, has no review to read.
 *
 * WHY IT TAKES A HANDLE. `review_json` is NOT on the mapped lane row (lib/program/store-read.js#toLaneRow
 * carries the columns the stage and the board already publish), so the reader is given the core handle and
 * resolves the row by ticket id — the same way lib/program/board.js#rawPushTargetOf reaches
 * `program_reports.push_json`. A lane object that DOES carry the column (`reviewJson`/`review_json`, a raw
 * row) is read first, so a caller with the row in hand needs no handle.
 *
 * @param {{db?:Function|object, env?:object}} [deps] `db` is a thunk (or a handle) to the core database;
 *   `env` is the injected env the flag is read with (the tick's own, as lib/program/progress-ledger-flag.js
 *   does)
 * @returns {(lane:object, reports:Array) => object|null} the review record, or null
 */
function createReadLaneReview(deps = {}) {
  const source = deps && typeof deps === 'object' ? deps : {};
  const dbReader = typeof source.db === 'function' ? source.db : (source.db ? () => source.db : null);
  const env = source.env;
  return function readReview(lane, _reports) {
    if (!laneReviewEnabled(env)) return null; // Flag off ⇒ no review key on the evidence record
    const row = lane && typeof lane === 'object' ? lane : {};
    const inline = row.reviewJson !== undefined ? row.reviewJson : row.review_json;
    if (inline !== undefined) return parseReviewRecord(inline);
    const ticketId = row.ticketId || row.ticket_id;
    if (!dbReader || !ticketId) return null;
    try {
      const found = dbReader().prepare('SELECT review_json FROM program_lanes WHERE ticket_id = ?').get(String(ticketId));
      return found ? parseReviewRecord(found.review_json) : null;
    } catch {
      // expected: a database that predates the ensure-only column has no review to answer with — the
      // record reads "no verdict yet" rather than failing the EM's board (REPORT: value)
      return null;
    }
  };
}

/**
 * How long one resolved landing root's `runnerSummary` answer is held.
 *
 * WHY A WINDOW AT ALL. One watchdog tick (60 s, lib/program/watchdog.js:28) asks `readRunnerAlive`
 * once per lane, and every lane in the same repository resolves to the SAME landing root — so before
 * this memo the tick read the same lease file and probed the same pid N times (each probe a
 * synchronous `ps` fork on the CTM main thread, so the tick's cost scaled with the lane count).
 *
 * WHY 5 s IS SAFE. The lease heartbeat interval is 10 s (`LAND_HEARTBEAT_MS`,
 * lib/landing/lease.js:25), and a heartbeat is only STALE after 3× that (`isStale`,
 * lib/landing/lease.js:86). A 5 s window is half one heartbeat, so it can never move a record across
 * the staleness line the lease's own verdict turns on; and it is far inside the 60 s tick, so the
 * lanes of one tick share one read while the NEXT tick (60 s later) is well past the window and
 * re-reads. The answer is only ever a fact about a lease file this process already read — never a
 * decision — so a stale-by-at-most-5 s copy changes nothing downstream that a re-read would not.
 */
const RUNNER_ALIVE_MEMO_MS = 5000;

/**
 * The RUNNER half
 * of the watchdog's "in flight" test — is the RUNNER of a lane's own landing root still alive? It is
 * the second clause `inFlightLandingJob` needs (lib/program/landing-job-of.js), built here beside
 * `readLandingJob` because it reads the SAME queue root the same way: `<git common dir>/landing`
 * (lib/landing/rewake-watch.js#landingRootFor), resolved from the lane's declared repo root and never
 * from the server's cwd.
 *
 * `runnerSummary(root)` (lib/landing/queue-read-models.js) is `{pid, jobId, host, startedAt,
 * heartbeatAt, alive}`, and `alive` is `!lease.isDead(record)` (lib/landing/lease.js#isDead) — the
 * queue's own liveness rule, so a runner the queue would refuse to take work behind is exactly the one
 * this answers `false` for. It reads the lease FILE plus one `kill(pid, 0)` probe (and, only for a
 * stale heartbeat, one command-line probe: `ps` off Linux, `/proc/<pid>/cmdline` on it —
 * lib/landing/lease.js#processCommand), never writes anything, and `commonDir` memoises its one
 * `git rev-parse` per checkout — so a settled lane costs nothing at all and a waiting one costs one
 * file read.
 *
 * ONE READ PER ROOT PER TICK. Every lane in a repository shares a landing root, so the
 * watchdog's per-lane question is the SAME question N times per tick. The answer is memoised per
 * resolved root for at most RUNNER_ALIVE_MEMO_MS (5 s, above), so one tick's lanes share one read and
 * the next tick re-reads. Only a SUCCESSFUL read is cached — a summary object or the `null` record —
 * and a THROW is never cached (it stays a fresh attempt on the next call, exactly as before).
 *
 * THREE ANSWERS, and only the `false` one changes anything downstream:
 *   · `true`  — a record the lease calls live → the non-terminal job IS in flight (the lane waits);
 *   · `false` — a record the lease calls DEAD → the job is NOT in flight, so the stall counter
 *               resumes: the lane is waiting on a broken queue;
 *   · `null`  — the question could not be ASKED: no repo root, no landing root to read, no lease
 *               record at all (nobody has claimed the repo — a job can be queued in the window before
 *               its runner writes the lease, which is exactly queue time, not the lane's fault), or a
 *               reader that refused. Unknown keeps the earlier answer (`inFlightLandingJob` only
 *               releases on a literal `false`), which is the formula's own reading:
 *               `!lease.isDead(null)` is `true` — "not known dead" is never "dead".
 *
 * NEVER THROWS. A repo root that is not a checkout (`commonDir` runs `git` and throws `git_failed`)
 * and a queue that cannot be read both answer `null`, exactly as `readLandingJob`'s absent-repo case
 * does — a watchdog dep that throws would count as evidence-free in one caller and as an abort in
 * another, and needs one answer.
 *
 * @param {{runnerSummary?:Function, landingRoot?:Function, nowMs?:Function}} [deps] `runnerSummary`
 *   and `landingRoot` default to the production readers — `runnerSummary(root)` is
 *   lib/landing/queue.js#runnerSummary (the lease's own verdict) and `landingRoot(repoRoot)` is
 *   `<git common dir>/landing`. `nowMs()` (default `Date.now`) is the memo's clock. All injected so a
 *   test can drive all three answers without a real lease file, a live pid or a repository on disk
 * @returns {(lane:{repoRoot?:string}) => boolean|null} the runner-liveness dep the watchdog reads
 */
function createReadRunnerAlive(deps = {}) {
  const runnerSummary = typeof deps.runnerSummary === 'function'
    ? deps.runnerSummary
    : (root) => landingQueue.runnerSummary(root);
  const landingRoot = typeof deps.landingRoot === 'function'
    ? deps.landingRoot
    : (repoRoot) => path.join(landingGit.commonDir(repoRoot), 'landing');
  const nowMs = typeof deps.nowMs === 'function' ? deps.nowMs : Date.now;
  // Resolved landing root -> { at, summary }. Bounded: every MISS drops the entries the window
  // has already passed, so the Map holds at most the roots read inside the last RUNNER_ALIVE_MEMO_MS.
  const memo = new Map();
  return function readRunnerAlive(lane) {
    if (!lane || !lane.repoRoot) return null; // no queue to read: no fact
    let summary = null;
    try {
      const root = landingRoot(lane.repoRoot);
      const now = nowMs();
      const cached = memo.get(root);
      if (cached !== undefined && now - cached.at <= RUNNER_ALIVE_MEMO_MS) {
        summary = cached.summary;
      } else {
        summary = runnerSummary(root);
        for (const [key, entry] of memo) {
          if (now - entry.at > RUNNER_ALIVE_MEMO_MS) memo.delete(key);
        }
        // Cache ONLY a successful read: an object, or the `null` "no lease record" answer (both are
        // the queue having answered). The throw below returns before reaching here, so it is never
        // cached — the next call reads again.
        memo.set(root, { at: now, summary });
      }
    } catch {
      // expected: a lane whose repo root is not a checkout (`git rev-parse` exits non-zero) or whose
      // landing root cannot be read has no runner fact to offer — `null` is the documented "unknown,
      // keep today's behaviour" answer, never a dead runner (see the header)
      return null;
    }
    // No record = unknown, never "dead" (see the header). A record answers with the lease's own
    // verdict; anything that is not a boolean is a reader that did not answer, i.e. unknown again —
    // never a dead runner by accident, because `false` is the only answer that releases a lane.
    if (!summary) return null;
    return typeof summary.alive === 'boolean' ? summary.alive : null;
  };
}

module.exports = {
  readLandingJob,
  createLaneEvidenceReaders,
  createReadRunnerAlive,
  createReadLaneReview,
  // The per-root memo window (5 s), exported so a caller/test can name it instead of a magic
  // number — the reader itself reads it from here.
  RUNNER_ALIVE_MEMO_MS,
};
