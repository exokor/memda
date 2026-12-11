'use strict';
// TRANSIENT vs PERMANENT spawn
// failures.
//
// THE FAILURE. Three consecutive spawn passes, ~30 s apart, each failed with
//
//     SQLite write lock busy pid=<ctm pid> label=transaction: <dataDir>/core.db.write-lock
//
// — a lock held for milliseconds by another CTM transaction on the SAME box. The whole
// `FIXER_MAX_SPAWN_FAILURES` budget was spent inside 90 s and the request was stamped
// `escalated: {reason:'spawn_failed', attempts:0}` by a fixer that had never started once. An earlier change makes that
// stamp re-armable (`planRearm`), but the defect underneath is the CLASSIFICATION: an infrastructure/lock
// condition is not a verdict on the work, and it must not spend the budget a structural failure is for.
//
// THE RULE. `isTransientSpawnError` is the ONE classifier.
//
//   * A TRANSIENT failure never spends the permanent `FIXER_MAX_SPAWN_FAILURES` budget — `nextSpawnFailure`
//     counts transient and permanent runs SEPARATELY, restarting the count whenever the kind flips — and
//     it retries on a growing, capped backoff (`transientBackoffMs`): 30 s, 1 min, 2 min, 4 min, 8 min,
//     16 min, then the 30 min cap. Those values are the tick's own period (`DEFAULT_INTERVAL_MS`, 30 s)
//     DOUBLING, capped at the over-cap spacing (`FIXER_OVER_CAP_SPACING_MS`, 30 min) — the rate this queue
//     already uses when a red must keep being worked on, so a transient retry is never faster than a spawn
//     the cap already paces and never slower than an hour (the ceiling is 30 min, the same number).
//   * It is BOUNDED: `FIXER_TRANSIENT_MAX_FAILURES` (8) consecutive transient failures escalate the
//     cluster exactly as a structural failure does, so a transient condition can never retry for ever
//     silently. Eight of them span just over an hour (30 s + 1 + 2 + 4 + 8 + 16 + 30 + 30 min) — far past
//     a single 90 s window and past any honest "the store is busy" episode. That escalation is not a
//     park either: the `planRearm` re-arms a `spawn_failed` request on either fence colour.
//   * A PERMANENT failure keeps the pre-existing behaviour byte-for-byte: `FIXER_MAX_SPAWN_FAILURES` in a
//     row and the cluster is given up on, with the last error.
//
// PURE and DEPENDENCY-FREE (no fs, no clock, no `state` module): `planFixer`, the tick's spawn-failure
// counter and this module's own tests all read the same table, and a test needs no timer.

/**
 * Error codes that ARE the transient condition, matched exactly (`error.code`, and the `code` of any
 * `cause` in the chain). `SQLITE_WRITE_LOCK_BUSY` is CTM's own lock (`packages/shared/sqlite-write-lock.js`), the
 * one seen in practice; the rest are the standard "the resource is busy / the peer is gone" errnos.
 */
const TRANSIENT_CODES = new Set([
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_WRITE_LOCK_BUSY',
  'EBUSY',
  'EAGAIN',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ECONNRESET',
]);

/**
 * The same conditions as MESSAGES. The spawn path rethrows whatever the effect threw, and CTM's own lock
 * (`packages/shared/sqlite-write-lock.js#_lockBusyError`) carries a `code` — but a wrapped/re-thrown error often
 * arrives as prose only, which is exactly how the message reached the tick. Each pattern is
 * anchored on a word boundary so a longer identifier (or a path fragment) cannot be misread.
 */
const TRANSIENT_PATTERNS = [
  /\bsqlite_(?:busy|locked|write_lock_busy)\b/i,
  /\bdatabase is (?:busy|locked)\b/i,
  /\bdatabase table is locked\b/i,
  /\bwrite lock busy\b/i,
  /\bcore\.db\.write-lock\b/i,
  /\bEBUSY\b/i,
  /\bEAGAIN\b/i,
  /\bETIMEDOUT\b/i,
  /\bECONNREFUSED\b/i,
  /\bECONNRESET\b/i,
  // "CTM/Memda unreachable|timed out": the peer this spawn talks to is not answering right now (each brand
  // spelling is written out: the oss export renames literal spellings only, never an optional-hyphen regex). Bounded
  // to one line so a long stack cannot make two unrelated words look adjacent.
  /\b(?:ctm|memda)\b[^\n]{0,60}\b(?:unreachable|not reachable|timed? ?out|timeout)\b/i,
];

/**
 * Is THIS spawn failure TRANSIENT — i.e. would the SAME spawn very likely succeed a moment later
 * because the store or the peer, not the work, was busy? PURE. Everything else is PERMANENT (the CLI
 * binary is missing, the pick is refused, the worktree cannot be created): the pre-existing
 * `FIXER_MAX_SPAWN_FAILURES` behaviour is what those get.
 *
 * Accepts an `Error`, any object with `code`/`message` (and a `cause` chain, up to three layers), or a bare
 * string — the tick stores the message on the failure record, so the planner classifies a STRING back.
 *
 * @param {unknown} error the thrown spawn failure (or its stored message)
 * @returns {boolean}
 */
function isTransientSpawnError(error) {
  for (const layer of errorLayers(error)) {
    if (TRANSIENT_CODES.has(String(layer.code || ''))) return true;
    const message = String(layer.message || '');
    if (TRANSIENT_PATTERNS.some((pattern) => pattern.test(message))) return true;
  }
  return false;
}

/** The `{code, message}` layers of a thrown value: the error, then its `cause` chain (bounded at 3, and
 *  cycle-safe). A bare string is one layer with no code. PURE. */
function errorLayers(error) {
  const layers = [];
  let current = error;
  for (let depth = 0; depth < 3; depth += 1) {
    if (typeof current === 'string') {
      layers.push({ code: '', message: current });
      break;
    }
    if (!current || typeof current !== 'object') break;
    layers.push({ code: current.code, message: current.message });
    if (current.cause === current) break;
    current = current.cause;
  }
  return layers;
}

/** The message text stored on a failure record — the same shape `01-code-red.js#messageOf` writes, spelled
 *  here so this module stays dependency-free. PURE. */
function messageOfSpawnFailure(error) {
  if (error && error.message) return String(error.message);
  return error === undefined || error === null ? '' : String(error);
}

/** The transient retry backoff's base: one tick (`DEFAULT_INTERVAL_MS`, 30 s), so the FIRST retry is the
 * next pass — the earlier behaviour — and every later one is slower. */
const FIXER_TRANSIENT_BACKOFF_BASE_MS = 30000;

/** The transient retry backoff's ceiling: the over-cap spacing (`FIXER_OVER_CAP_SPACING_MS`, 30 min) — the
 *  rate the queue already uses for a red that must keep being worked on. */
const FIXER_TRANSIENT_BACKOFF_MAX_MS = 30 * 60 * 1000;

/** How many CONSECUTIVE transient failures are ridden out before the cluster is escalated like a permanent
 *  one. Eight spans just over an hour of the backoff above (see this file's header). */
const FIXER_TRANSIENT_MAX_FAILURES = 8;

/**
 * The wait before the next attempt of a run of transient failures, `base * 2^(count - 1)` capped at
 * `FIXER_TRANSIENT_BACKOFF_MAX_MS` — 30 s, 1 min, 2 min, 4 min, 8 min, 16 min, then 30 min for ever.
 * PURE; a torn/absent count reads as the FIRST retry (one base), never as no retry at all.
 *
 * @param {number} count how many transient failures are already on record
 * @returns {number} ms
 */
function transientBackoffMs(count) {
  const value = Number(count);
  const failures = Number.isFinite(value) && value > 0 ? Math.floor(value) : 1;
  return Math.min(FIXER_TRANSIENT_BACKOFF_BASE_MS * Math.pow(2, failures - 1), FIXER_TRANSIENT_BACKOFF_MAX_MS);
}

/**
 * The failure record to store for a spawn that just failed — `{count, error, lastAt}`, the SAME
 * shape this counter has always had. PURE.
 *
 * The COUNT is this process's consecutive failures OF THE SAME KIND: a transient run and a permanent run
 * never add to each other, so a transient lock can never spend the permanent
 * `FIXER_MAX_SPAWN_FAILURES` budget (and a permanent fault that starts after transient ones is judged on
 * its own three). A successful spawn deletes the entry, as before.
 *
 * @param {{count?: number, error?: string}|null} previous the entry on record for this cluster lead
 * @param {unknown} error the failure just thrown
 * @param {number} nowMsValue the pass's own instant (`lastAt`, the instant a spent budget waits from)
 * @returns {{count: number, error: string, lastAt: number}}
 */
function nextSpawnFailure(previous, error, nowMsValue) {
  const prior = previous && typeof previous === 'object' ? previous : null;
  const priorCount = Number(prior && prior.count);
  const transient = isTransientSpawnError(error);
  const sameKind = Boolean(prior) && Number.isFinite(priorCount) && priorCount > 0
    && isTransientSpawnError(prior.error) === transient;
  const now = Number(nowMsValue);
  return {
    count: sameKind ? priorCount + 1 : 1,
    error: messageOfSpawnFailure(error),
    lastAt: Number.isFinite(now) ? now : 0,
  };
}

/**
 * What THIS pass should do about a cluster whose lead has spawn failures on record — the ONE rule
 * `planFixer` reads. PURE.
 *
 *   'spawn'     no failure on record, or a PERMANENT run shorter than `permanentMaxFailures`, or a
 *               TRANSIENT run whose own growing backoff has elapsed.
 *   'wait'      a TRANSIENT run inside its backoff: the pass reports the non-terminal `'spawn_retry'`
 *               defer and nothing is written, so the request is never silently parked. An unreadable
 *               `lastAt` reads as ELAPSED: a torn record must never be the reason no fixer starts.
 *   'escalate'  `permanentMaxFailures` consecutive PERMANENT failures — the pre-existing behaviour,
 *               byte-for-byte — or `FIXER_TRANSIENT_MAX_FAILURES` consecutive transient ones (the bound).
 *
 * @param {{count?: number, error?: string, lastAt?: number}|null} failure the record `spawnFailureOf` read
 * @param {number} nowMsValue the pass's own instant (ms epoch)
 * @param {number} permanentMaxFailures the caller's permanent budget (`FIXER_MAX_SPAWN_FAILURES`, one home
 *   in `01-code-red.js`); required, so this module never keeps a second copy of the number.
 * @returns {'spawn'|'wait'|'escalate'}
 */
function spawnFailureVerdict(failure, nowMsValue, permanentMaxFailures) {
  const count = failure && Number.isFinite(Number(failure.count)) ? Number(failure.count) : 0;
  if (count <= 0) return 'spawn';
  if (!isTransientSpawnError(failure && failure.error)) {
    return count >= Number(permanentMaxFailures) ? 'escalate' : 'spawn';
  }
  if (count >= FIXER_TRANSIENT_MAX_FAILURES) return 'escalate';
  const lastAt = Number(failure && failure.lastAt);
  const now = Number(nowMsValue);
  if (!Number.isFinite(lastAt) || !Number.isFinite(now)) return 'spawn';
  return now - lastAt >= transientBackoffMs(count) ? 'spawn' : 'wait';
}

exports.TRANSIENT_CODES = TRANSIENT_CODES;
exports.isTransientSpawnError = isTransientSpawnError;
exports.messageOfSpawnFailure = messageOfSpawnFailure;
exports.FIXER_TRANSIENT_BACKOFF_BASE_MS = FIXER_TRANSIENT_BACKOFF_BASE_MS;
exports.FIXER_TRANSIENT_BACKOFF_MAX_MS = FIXER_TRANSIENT_BACKOFF_MAX_MS;
exports.FIXER_TRANSIENT_MAX_FAILURES = FIXER_TRANSIENT_MAX_FAILURES;
exports.transientBackoffMs = transientBackoffMs;
exports.nextSpawnFailure = nextSpawnFailure;
exports.spawnFailureVerdict = spawnFailureVerdict;
