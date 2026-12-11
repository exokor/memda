'use strict';
const S = require('../state');
// The ONE predicate for "this escalation is TERMINAL". `planFixer` and `recordEscalated` both
// read it, so a reason that is not terminal (the legacy `daily_cap` parking stamp) is decided in exactly
// one place — see `lib/landing/fix-request.js#isTerminalEscalation`.
const fixRequest = require('../../landing/fix-request');
// The "two live red fixers on one request set" incident: the fixer CLAIM — its max age
// and the single spelling of that bound live in the module that owns the claim
// (`lib/landing/fixer-spawn-guard.js`); the planner only reads the constant for its own default fact.
const fixerSpawnGuard = require('../../landing/fixer-spawn-guard');
// The
// TRANSIENT/PERMANENT classification of a spawn failure and the retry rule built on it — one pure table,
// in its own part file (`parts/03-transient-spawn.js`) so this file keeps its headroom and the tick's
// counter (`parts/02-is-ancestor.js`) reads the SAME rule.
const {
  isTransientSpawnError, transientBackoffMs, spawnFailureVerdict, nextSpawnFailure,
  FIXER_TRANSIENT_MAX_FAILURES, FIXER_TRANSIENT_BACKOFF_BASE_MS, FIXER_TRANSIENT_BACKOFF_MAX_MS,
} = require('./03-transient-spawn');
const BASE_REF = 'main';
const BRANCH_PREFIX = 'fix/';
const WORKTREE_PREFIX = 'fix-';
const FIXER_MAX_FAILED_ATTEMPTS = 2;
const FIXER_MAX_SPAWN_FAILURES = 3;
const FIXER_IDLE_PASSES = 2;
// The fixer's nudge budget — the rung the one-off ladder already has
// (`lib/oneoff/ladder.js`'s `{rung:'idle_nudge'}`). An idle fixer with no landing job of its own
// is re-prompted ONCE before the attempt is given up on as `why:'idle'`. The rung keeps the ladder's
// name: there is no second word for the same thing.
const FIXER_IDLE_NUDGES = 1;
// How long a fixer session must have lived to have had a pass in which to act. ONE
// fixer tick (`DEFAULT_INTERVAL_MS`, 30 s — the timer `createFixSessionTick` runs on) is the honest
// bound: a session the very pass after its spawn found `gone` (a fix request:
// attempt 2 died within seconds, `why:'gone'`, and still burned one of FIXER_MAX_FAILED_ATTEMPTS) never had one.
const FIXER_GONE_GRACE_MS = 30000;
const NODE_MODULES_RULE = '- node_modules in a worktree are symlinks into the main checkout: create them with ln -s from the main checkout (for each project directory that has node_modules there); never run npm ci or npm install.';
const CLUSTER_DETAIL_MAX = 8;
const UNIT_CASES_MAX = 20;
const EVIDENCE_MAX = 2000;


// The tree's own project directories (`packages/ctm`, `packages/agent`, …), DERIVED from the checkout
// rather than spelled: the same pass that
// walks exactly these when it symlinks node_modules into a fresh fix worktree.
// bin/ is outside the public create-memda payload, so the layout table is reached on first use (the
// lib/landing/auto-quarantine.js repoLayout() pattern), never by a load-time require: server.js loads
// this module through lib/api/fleet.js, and a load-time require crashed every npm install at startup.
function projectDirs(repoRoot) {
  let layout;
  try {
    layout = require('../../../../../tools/lib-repo-layout');
  } catch (error) {
    /* HANDLE: MODULE_NOT_FOUND in a runtime snapshot without the repo-root bin/ — no project dirs to link */
    if (error && error.code === 'MODULE_NOT_FOUND') return {};
    throw error;
  }
  return layout.projectDirs(repoRoot);
}

/**
 * `LAND_RED_FIXER` (ON in source) gates SPAWNING only. Off means no spawn, no end and no
 * escalation — the code_red owner push and `closeAdvancedRequests` still run.
 */
function redFixerEnabled() {
  return S.boolFlag('LAND_RED_FIXER', true);
}

/**
 * The per-attempt call budget. 92 is not invented — it is the largest provider-call count any real
 * fix session reached (a census of spawned fix-session spend with usage rows: calls
 * 10-92). Re-derive it with the census; `intFlag` overrides it.
 */
function maxCallsPerAttempt() {
  return S.intFlag('LAND_RED_FIXER_MAX_CALLS', 92);
}

/**
 * The daily spawn cap per repository, KEPT as the historical under-cap rate. The old rationale
 * ("19 = the most fix requests written in a day") is contradicted by the store, which held fewer
 * requests created that day — so 19 is not a count of anything; it is kept as the value the
 * cap has always had, and it now bounds only the RATE of over-cap spawns. It is NOT a terminal state
 * any more: at or over the cap `planFixer` emits a NON-TERMINAL `defer` and a red fence may still spawn
 * one fixer per `overCapSpacingMs()` (main is always green, and
 * a red main may never be left with zero fixers by the cap).
 */
function maxSpawnsPerDay() {
  return S.intFlag('LAND_RED_FIXER_PER_DAY', 19);
}

/**
 * How long the tick waits between OVER-CAP spawns while the fence is red — the cap's real
 * job, once it is no longer allowed to abandon a red. 30 min is not invented: the three successful fixer
 * attempts measured took 28.8 / 29.6 / 44.8 minutes, so one over-cap spawn per 30 min is "one
 * fixer working continuously". It also cannot become a fast-die spin loop: many of that day's spawns
 * died inside FIXER_GONE_GRACE_MS (30 s).
 */
const FIXER_OVER_CAP_SPACING_MS = 30 * 60 * 1000;

/** The over-cap spacing (ms), overridable the same way `maxSpawnsPerDay` is. */
function overCapSpacingMs() {
  return S.intFlag('LAND_RED_FIXER_OVER_CAP_SPACING_MS', 30 * 60 * 1000);
}

/**
 * How long an
 * `awaiting` claim may keep a request out of the DISPATCH set. A claim is "a fixer landed a commit and says
 * it fixed this red"; the verifier proves main several times an hour, so a claim no verdict proved in 6 h is
 * not going to be proven by waiting — the request joins the normal cluster again rather than sitting parked
 * for ever (many `quarantine_fix` requests were `awaiting`, the oldest for days,
 * and no verdict was ever going to prove a single one of them). An expired claim is NOT a failed attempt:
 * `countedFailedAttempts` is untouched, so it never spends the `'attempts'` budget.
 */
const FIXER_AWAITING_MAX_MS = 6 * 60 * 60 * 1000;

/** The `awaiting` ceiling (ms), overridable the same way `overCapSpacingMs` is. */
function awaitingMaxMs() {
  return S.intFlag('LAND_RED_FIXER_AWAITING_MAX_MS', FIXER_AWAITING_MAX_MS);
}

/**
 * The CEILING on a request's re-arm backoff — `min(spacing * 2^k, this)`, `k` being the attempts the
 * request STARTED after its own `escalated.at`. With the 30 min spacing that is 30 min, 1 h, 2 h, 4 h, then
 * every 6 h for ever: a request can never load the box more than about four times a day, and no request is
 * ever parked permanently. Both halves matter — the defect this replaces is many open `quarantine_fix`
 * requests with NONE dispatchable and no fixer started for a long stretch while the fence was green.
 */
const FIXER_REARM_MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;

/** The re-arm backoff ceiling (ms), overridable the same way `overCapSpacingMs` is. */
function rearmMaxBackoffMs() {
  return S.intFlag('LAND_RED_FIXER_REARM_MAX_BACKOFF_MS', FIXER_REARM_MAX_BACKOFF_MS);
}

/**
 * How many requests ONE fixer attempt takes. Not invented — the cluster evidence: one
 * fixer session took many requests and every one ended `failed / budget`; another took more and landed
 * ONE commit (a single fix) that fixed one thing. A cluster wider than the fixer can act on is a cluster
 * whose requests are claimed without being fixed (that claim is what made many requests `awaiting`), so a
 * narrower cluster is what makes the bounded re-arm land fixes instead of accumulating them.
 */
const FIXER_MAX_CLUSTER = 4;

/** The cluster size cap, overridable the same way `overCapSpacingMs` is. */
function maxCluster() {
  return S.intFlag('LAND_RED_FIXER_MAX_CLUSTER', FIXER_MAX_CLUSTER);
}

/**
 * How long a fixer attempt this process CANNOT SEE (`alive === null` — the probe is
 * `'unknown'`, not a positive `'gone'`) may hold the single-flight lock before the planner ends it
 * `why:'stale'`. An earlier change deliberately made `'unknown'` a non-death, so an attempt whose session is missing
 * from CTM's process-local map has NO arm that can settle it: liveness reads `null` (not `false`, so no
 * `'gone'`), `calls` reads 0 (no `'budget'`), an absent session is not idle (no `'idle'`), and its
 * stamped requests are still OPEN (so `'work_item_closed'` never fires). Every pass then returned
 * `end:null, spawn:null` and no fixer spawned at all — the queue stalled while main stayed red.
 *
 * 2 h is not invented: the three successful fixer attempts measured took 28.8 / 29.6 /
 * 44.8 minutes (cited at `FIXER_OVER_CAP_SPACING_MS` above), so an attempt older than ~2.7x the longest
 * of them has run far past any honest fixer episode. Only `alive === null` may go stale (a probed-live
 * session is never ended here) and only when the session has no landing job of its OWN active.
 */
const FIXER_STALE_ATTEMPT_MS = 2 * 60 * 60 * 1000;

/** The stale-attempt ceiling (ms), overridable the same way `overCapSpacingMs` is. */
function staleAttemptMs() {
  return S.intFlag('LAND_RED_FIXER_STALE_MS', 2 * 60 * 60 * 1000);
}

/**
 * The bounded wait before the queue ESCALATES a fixer session that a claim
 * hand-off did not manage to close. After an attempt is ended (or its claim expires) the queue drives the
 * session's end through the ONE reaper (`deps.ledger.beginEnd`); the reaper closes it on its next tick. If
 * the session is STILL not observed gone this long after the queue first asked, the session outlived its
 * attempt — the incident (one process ran far past a `budget` end; another ran days past an `ok`
 * settlement) — and the owner is told ONCE. 10 min is the SAME grace the program lane close already uses
 * (`lib/program/lane-close.js#LANE_CLOSE_GRACE_MS`): long enough for one reaper tick to close a healthy
 * session, short enough to surface a stuck one inside a single coffee break. Nothing is signalled.
 */
const FIXER_CLOSE_GRACE_MS = 10 * 60_000;

/**
 * Ms since the live attempt's own start — the `fixer` stamp's `startedAt`, falling back to
 * `at` for a stamp written before that field existed. PURE: `startedAt` is preferred, `at` is the older
 * spelling, and a missing/unparseable/non-finite instant is `0` ("we cannot tell how old this attempt
 * is"), which can never reach the ceiling and so can never end an attempt on its own.
 */
function attemptAgeMsOf(liveFixer, nowMsValue) {
  if (!liveFixer) return 0;
  const started = Date.parse(stringOf(liveFixer.startedAt));
  const at = Date.parse(stringOf(liveFixer.at));
  const began = Number.isFinite(started) ? started : at;
  if (!Number.isFinite(began)) return 0;
  const age = Number(nowMsValue) - began;
  return Number.isFinite(age) ? age : 0;
}

/**
 * The over-cap spacing in whole MINUTES, for the daily-cap notice's own sentence ("it keeps
 * fixing every <m> min while main is red"). Rounded, and floored at 1: a configured sub-30 s spacing
 * would otherwise print "every 0 min", which reads as "it does not keep fixing".
 */
function capSpacingMinutes() {
  return Math.max(1, Math.round(overCapSpacingMs() / 60000));
}

/**
 * The UTC day (`YYYY-MM-DD`) of an instant — the DEDUPE KEY of the daily-cap notice, so one day's notice
 * can never overwrite (or be deduped against) another day's, or a real give-up push for the same request.
 */
function utcDayOf(ms) {
  const value = Number(ms);
  const at = Number.isFinite(value) ? value : Date.now();
  return new Date(at).toISOString().slice(0, 10);
}

/** `LAND_CODE_RED_NOTIFY` (ON in source): off means no push and no desktop call. */
function codeRedNotifyEnabled() {
  return S.boolFlag('LAND_CODE_RED_NOTIFY', true);
}

function stringOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

function messageOf(error) {
  return (error && error.message) || stringOf(error);
}

// The wire summary asks for: `CODE RED: <n> failing on main (<reason>)`. One spelling, read by
// the push preview, the desktop notification and the attention detail.
function codeRedReason(request) {
  const direct = request && typeof request.reason === 'string' ? request.reason.trim() : '';
  if (direct) return direct;
  const inEvidence = request && request.evidence && typeof request.evidence.reason === 'string'
    ? request.evidence.reason.trim()
    : '';
  return inEvidence || 'code red';
}

/** Pure. `CODE RED: <n> failing on main (<reason>)` — `<n>` is the number of units the request names. */
function codeRedSummary(request) {
  const units = request && Array.isArray(request.units) ? request.units : [];
  return `CODE RED: ${units.length} failing on main (${codeRedReason(request)})`;
}

/**
 * The requests whose `code_red` the OWNER has
 * not been pushed about — OPEN and without a `notified` stamp. Nothing here reaches a session.
 * @param {object[]} requests
 * @returns {string[]}
 */
function codeRedNotifyIds(requests) {
  return (Array.isArray(requests) ? requests : [])
    .filter((request) => request && request.id && !request.closed && request.kind === 'code_red' && !request.notified)
    .map((request) => stringOf(request.id));
}

/**
 * Is this request WAITING FOR A VERDICT — its newest settled attempt ended `awaiting`,
 * i.e. the fixer landed a fix and claimed it and no verdict has yet observed that commit on a tip that
 * contains it. Such a request is OPEN and UNSTAMPED, so the cluster rule would hand it to a SECOND fixer
 * that redoes work the verifier is about to confirm: a claimed request is not re-dispatched. PURE.
 */
function awaitingVerdict(request) {
  const attempts = request && Array.isArray(request.attempts) ? request.attempts : [];
  return attempts.length > 0 && stringOf(attempts[attempts.length - 1].outcome) === 'awaiting';
}

/** PURE. The newest finished attempt of a request, or null when it has none. */
function newestAttempt(request) {
  const attempts = request && Array.isArray(request.attempts) ? request.attempts : [];
  return attempts.length ? attempts[attempts.length - 1] : null;
}

/** PURE. The instant an attempt record names, given the caller's field preference: the first field that
 *  parses, or `NaN` when the record names none (a torn stamp names no instant at all). */
function attemptInstantOf(attempt, fields) {
  for (const field of fields) {
    const parsed = Date.parse(stringOf(attempt && attempt[field]));
    if (Number.isFinite(parsed)) return parsed;
  }
  return Number.NaN;
}

/**
 * Is this request parked by an `awaiting` claim
 * that has NOT expired yet? The awaiting rule (above) keeps a claimed request out of the dispatch set, which
 * is right for the minutes a verdict takes — and WRONG for ever: `claimEndedAttempt` stamps `awaiting` and
 * no verdict can ever prove a quarantined test, so the newest attempt's own instant (`outcomeAt`, falling
 * back to `at`) bounds the parking at `maxValue` (FIXER_AWAITING_MAX_MS, 6 h). Past that the request is
 * dispatchable again (it "joins the normal cluster"). PURE.
 *
 * A record whose instant cannot be read stays PARKED: "we cannot prove the claim is stale" must not become
 * a second fixer redoing work the verifier may be about to confirm (the two-fixers incident).
 */
function awaitingUnexpired(request, nowValue, maxValue) {
  if (!awaitingVerdict(request)) return false;
  const at = attemptInstantOf(newestAttempt(request), ['outcomeAt', 'at']);
  const now = Number(nowValue);
  const max = Number(maxValue);
  if (!Number.isFinite(at) || !Number.isFinite(now) || !Number.isFinite(max)) return true;
  return now - at < max;
}

/**
 * Is this request parked by a
 * `fixLanded` stamp that has NOT expired yet? `lib/landing/fix-landed.js` writes `fixLanded:
 * {commit, at, detectedAt}` when a commit on the validated tip names the request, and such a request is
 * NOT dispatched — its fix is already on main, so a fixer would redo landed work. The parking is BOUNDED
 * exactly like an `awaiting` claim: past `maxValue` (FIXER_AWAITING_MAX_MS, 6 h) the stamp stops keeping
 * the request out of the dispatch set, because the release sweep may never prove a row whose ledger is
 * gone — and a request parked for ever is the whole defect this change exists to remove.
 *
 * A stamp whose `detectedAt` cannot be READ counts as EXPIRED (dispatchable) — deliberately the opposite
 * direction from `awaitingUnexpired`, and for the reason that decides both: this stamp is written by our
 * own pass, so an unreadable instant is a torn record, and an unreadable fact must never park a request.
 * PURE.
 */
function fixLandedUnexpired(request, nowValue, maxValue) {
  const landed = request && request.fixLanded;
  if (!landed) return false;
  const at = Date.parse(stringOf(landed.detectedAt));
  const now = Number(nowValue);
  const max = Number(maxValue);
  if (!Number.isFinite(at) || !Number.isFinite(now) || !Number.isFinite(max)) return false;
  return now - at < max;
}

/**
 * This request's re-arm wait — `{backoffMs, sinceMs}`. PURE.
 *
 *   backoffMs  `min(spacing * 2^k, maxBackoff)`, where `k` is the number of attempts the request STARTED
 *              (`startedAt`, falling back to `at`) after its own `escalated.at` — 0 for a fresh escalation,
 *              so the first re-arm waits one spacing, then 2x, 4x, … and is capped at `maxBackoff` (6 h).
 *   sinceMs    the instant the wait is measured from: the later of `escalated.at` and the newest attempt's
 *              own `outcomeAt`/`startedAt` — "the clock starts when the request was last given up on, or
 *              when it was last worked, whichever is later".
 *
 * A torn escalation stamp names no `at`: `k` is then 0 and `sinceMs` 0, i.e. the wait reads as ELAPSED.
 * That is the deliberate direction — an unreadable record must never be the reason a request is parked.
 */
function rearmWait(request, spacing, maxBackoff) {
  const escalatedMs = Date.parse(stringOf(request && request.escalated && request.escalated.at));
  const attempts = request && Array.isArray(request.attempts) ? request.attempts : [];
  const startedAfter = Number.isFinite(escalatedMs)
    ? attempts.filter((attempt) => {
      const began = attemptInstantOf(attempt, ['startedAt', 'at']);
      return Number.isFinite(began) && began > escalatedMs;
    }).length
    : 0;
  const newest = attemptInstantOf(newestAttempt(request), ['outcomeAt', 'startedAt', 'at']);
  const sinceMs = Math.max(Number.isFinite(escalatedMs) ? escalatedMs : 0, Number.isFinite(newest) ? newest : 0);
  return { backoffMs: Math.min(spacing * Math.pow(2, startedAfter), maxBackoff), sinceMs };
}

/** Has this request's re-arm backoff elapsed by `nowValue`? PURE. */
function rearmElapsed(request, nowValue, spacing, maxBackoff) {
  const wait = rearmWait(request, spacing, maxBackoff);
  return Number(nowValue) - wait.sinceMs >= wait.backoffMs;
}

/** The request's escalation reason, spelled once. PURE. */
function escalationReasonOf(request) {
  return stringOf(request && request.escalated && request.escalated.reason);
}

// Newest-first ordering key: a request's own `createdAt`, and `0` for a missing/unparseable one (so a
// torn record sorts last instead of jumping the queue).
function createdAtMs(request) {
  const parsed = Date.parse(stringOf(request && request.createdAt));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * What work does the session's `fixer` stamp still hold? PURE. `'held'` — at least one
 * request stamped with this session is still open (the single-flight lock is genuinely held);
 * `'closed'` — the session IS stamped, but only on requests that are CLOSED, i.e. nothing is left to work
 * on; `'none'` — no request names this session at all (callers/tests that pass a `liveFixer` fact by hand).
 *
 * The distinction matters because `closeFixRequest` retires a request (`{...record, closed}`) and LEAVES
 * `fixer` in place, so a stamp routinely outlives its request — the fence closes what it moved past
 * (`closeAdvancedRequests`). A `'closed'` session has to be ENDED (settled by `endAttempt`, one
 * fixer at a time), never deferred to for ever; see the `end` arms below.
 *
 * @param {object[]} list every record this pass read (open AND closed)
 * @param {string} sessionId the live fixer's session id
 * @returns {'held'|'closed'|'none'}
 */
function fixerWorkState(list, sessionId) {
  const wanted = stringOf(sessionId);
  let stamped = false;
  for (const request of Array.isArray(list) ? list : []) {
    const fixer = request && request.fixer;
    if (!fixer || stringOf(fixer.sessionId) !== wanted) continue;
    if (!request.closed) return 'held';
    stamped = true;
  }
  return stamped ? 'closed' : 'none';
}

/**
 * THE WHOLE DECISION FOR ONE PASS — PURE. No fs, no clock, no
 * effects: the four facts it needs arrive as arguments (`liveFixer`, `spawnsToday`, the two caps and
 * `idlePasses`), which is what makes every branch a table test.
 *
 *   notify every open `code_red` request without a `notified` stamp (unchanged semantics).
 *   nudge: the LIVE fixer is idle with no landing job of its own for FIXER_IDLE_PASSES
 *            consecutive passes and has not been re-prompted yet — the one-off ladder's `idle_nudge`
 *            rung, named rung-for-rung after `lib/oneoff/ladder.js`. A nudge is emitted INSTEAD of the
 *            idle end; a fixer that never acted and merely finished its turn is not a fixer that gave up.
 *            Only a caller that tracks nudges (`idleNudges`, a number) can be nudged: the default keeps
 *            the earlier idle end, so a plan that cannot re-prompt still ends the attempt.
 *   end      the LIVE fixer has (a) gone, (b) spent past the per-attempt budget, (b2)
 *            been POSITIVELY ALIVE past the fixer claim's MAX AGE (`why:'expired'`, the hand-off the
 *            claim's bound owes — see `fixerClaimMaxAgeMs`; the old code never ended a session it could
 *            see on age at all), (c) been idle with no landing job of its own for FIXER_IDLE_PASSES
 *            consecutive passes AFTER its nudge was spent, (e) been UNREADABLE
 *            (`alive === null`) for longer than `staleAttemptMs` (`why:'stale'`) with no landing job of
 *            its own — the arm an earlier change left missing when it made `'unknown'` a non-death — or (d)
 *            every request carrying its `fixer` stamp is CLOSED (`why:'work_item_closed'`)
 *            — the fence moved past its work and `closeFixRequest` kept the stamp. The old code never calls such
 *            a session `'gone'`, so without (d) `!liveFixer && !end` held for ever and the queue was
 *            stalled while main stayed red; (d) is checked LAST, so (a)-(c), (b2) and (e) keep their
 *            precedence over it, and (e) sits AFTER the idle/nudge arm so a nudgeable fixer is still
 *            re-prompted first.
 *   escalate open, not-yet-TERMINALLY-escalated requests with >= 2 COUNTED failed attempts
 *            (`'attempts'`); and, when the cluster that WOULD be spawned leads with
 *            FIXER_MAX_SPAWN_FAILURES consecutive PERMANENT failures, every request of that cluster
 *            (`'spawn_failed'`, with the last error — a spawn that never started used to be
 *            retried for ever and escalated never): a TRANSIENT failure (the core.db
 *            write lock of a fix request, EBUSY, an unreachable CTM — `spawnFailureVerdict`
 *            in `parts/03-transient-spawn.js`) never spends that budget and keeps its own count; it
 *            escalates only after FIXER_TRANSIENT_MAX_FAILURES in a row: an attempt that ended
 *            inside FIXER_GONE_GRACE_MS
 *            of its own start never had a pass in which to act, so it is RECORDED but does not count —
 *            see `countedFailedAttempts`. One entry per request — a request escalated for attempts this
 *            pass is never also named by the spawn-failure clause.
 *            The daily cap is NEVER an `escalate` reason again. It is `defer` below — a
 *            parking stamp that `planFixer` skips for ever is how main stayed red with zero fixers on
 *            one bad day (a batch of requests stamped `daily_cap` by one tick, many such stamps in
 *            the store). "Main is always green" forbids it.
 *   spawn    no live fixer, nothing ending this pass, and the cap not blocking this pass: ONE cluster of
 *            every open, non-TERMINALLY-escalated, unstamped request, newest `createdAt` first.
 *            Late arrivals wait for the next attempt. A cluster whose lead has run out of PERMANENT spawn
 *            failures is NOT spawned — it is the `'spawn_failed'` escalation above (a spent TRANSIENT run
 *            is the `'spawn_retry'` defer below while its backoff runs): at or over the cap
 *            the pass still spawns — with `spawn.overCap === true` — when `fenceRed` and
 *            `msSinceLastSpawn >= overCapSpacingMs`, i.e. main is red and one whole over-cap spacing has
 *            passed since the last attempt STARTED.
 *            When that cluster is EMPTY the pass RE-ARMS
 *            the open requests that carry a TERMINAL `reason:'attempts'` OR `'spawn_failed'` stamp (no
 *            `fixer` stamp, no unexpired `awaiting` claim, backoff elapsed — see `rearmWait`): newest
 *            `createdAt` first, spawned through the SAME path — including the `spawn_failed` clause — and
 *            ALWAYS paced by `overCapSpacingMs`, under the cap as well as over it, marked
 *            `spawn.rearm` = the lead request's own reason (plus `spawn.overCap` when the cap is also
 *            reached). Removed the `fenceRed` guard AND its `spawn_failed`-is-never-re-armed
 *            rule, because both are the same defect: a stamp with no expiry parks its request for ever
 *            while nothing else can dispatch it — on one such day many open `quarantine_fix` requests were
 *            parked (most `awaiting`, a few `spawn_failed` from a TRANSIENT "SQLite write lock busy") and no
 *            fixer started for a long stretch while the fence was green. The stamp stays TERMINAL in
 *            the STORE (`isTerminalEscalation` is unchanged — the stamp is the record that the owner was
 *            told the fixer gave up); this is a PLANNER decision, bounded by the growing, capped backoff
 *            (a fixer is never left parked for ever).
 *   defer: the cap was reached and this pass may NOT spawn — no live fixer, nothing
 *            ending this pass, and either main is not red (`fenceRed: false`) or the over-cap spacing has
 *            not elapsed. NON-TERMINAL: nothing is written to any request, the planner simply reports
 *            `{reason:'daily_cap', ids, fenceRed, retryInMs}` for THIS pass and re-plans from scratch
 *            next pass. `retryInMs` is `overCapSpacingMs - msSinceLastSpawn` (clamped at 0) while
 *            `fenceRed`, i.e. how long until the next over-cap spawn is allowed; `null` when main is
 *            green, where nothing inside the day will re-open the cap window (it refills at the next UTC
 *            day).
 *            The re-arm's own parking, `{reason:'attempts_rearm', ids, fenceRed, retryInMs}`
 *            — emitted while the spacing has not elapsed, while the re-arm is over the cap on a GREEN fence
 *            (the cap still binds there), and while the re-arm cluster's lead has spent its
 *            `FIXER_MAX_SPAWN_FAILURES` budget without its own backoff elapsed. Same
 *            non-terminal shape and the same "nothing is written"; the defer stays a LOG line only (no owner
 *            push — the give-up push was written with the stamp).
 *            `{reason:'spawn_retry', ids, fenceRed, retryInMs}` is the SAME kind of
 *            parking for a TRANSIENT spawn-failure run that is inside its growing backoff — same
 *            non-terminal shape, nothing written, and the owner is not pushed (the run is bounded by
 *            FIXER_TRANSIENT_MAX_FAILURES and will be escalated, with the push, if it persists).
 *
 * @param {object[]} requests the records `readFixRequests` returned
 * @param {{liveFixer?: object|null, spawnsToday?: number, maxCalls?: number, maxPerDay?: number,
 *          idlePasses?: number, idleNudges?: number, spawnFailures?: object, fenceRed?: boolean,
 *          msSinceLastSpawn?: number, overCapSpacingMs?: number, attemptAgeMs?: number,
 *          staleAttemptMs?: number, awaitingMaxMs?: number, rearmMaxBackoffMs?: number, maxCluster?: number,
 *          nowMs?: number}} facts
 *   liveFixer  `{sessionId, alive, idle, ownJobActive, calls}` or null — the fixer the request files name.
 *            `alive` is TRI-STATE — `true` alive, `false` POSITIVELY gone, `null`/absent this
 *            process cannot tell. Only `false` ends the attempt (`why:'gone'`); an unreadable probe
 *            must never do so — the ceiling above bounds how long an unreadable attempt may hold the lock.
 *   attemptAgeMs: ms since the live attempt's own `fixer` stamp started (`startedAt`, else `at`) —
 *            defaults to `liveFixer.attemptAgeMs` (the tick's buildLiveFixer computes it), `0` when the
 *            caller cannot tell. Only read when `alive === null`.
 *   staleAttemptMs: the stale ceiling; defaults to `staleAttemptMs()` (LAND_RED_FIXER_STALE_MS, 2 h).
 *   claimedIds: the request ids a LIVE, in-bound fixer CLAIM still owns (the set
 *            its attempt took). Defaults to `[]`, so a caller that does not read the claim behaves exactly
 *            as before. A candidate cluster that OVERLAPS this set is not spawned: the requests are
 *            already owned by a live fixer, even though the stamp that used to say so was cleared when
 *            the attempt was settled (the incident's window). A request NOT in the set is unaffected, so a
 *            genuinely new request is never parked behind an unrelated live attempt.
 *   claimMaxAgeMs: the claim's max age; defaults to `FIXER_CLAIM_MAX_AGE_MS` (2 h, justified at
 *            its own constant in `lib/landing/fixer-spawn-guard.js`).
 *   idleNudges: the re-prompts already spent on THIS fixer session (a number, like `idlePasses`).
 *            Left at its default the caller is treated as unable to nudge, and the idle end applies
 *            unchanged; a torn count (NaN) also keeps the idle end, so a bad fact can never nudge for ever.
 *   spawnFailures `{<cluster-lead request id>: {count, error, lastAt}}` — this process's CONSECUTIVE spawn
 *            failures per cluster lead (the tick's memory, reset by a successful spawn; `lastAt`, ms, is
 *            when the count was last incremented, and the spent-budget escape lets a SPENT budget spawn again once
 *            `nowMs - lastAt >= rearmWait(lead).backoffMs`): `count` counts consecutive
 *            failures OF ONE KIND — `parts/03-transient-spawn.js#nextSpawnFailure` restarts it when a
 *            transient failure follows a permanent one (or vice versa), so the two budgets never mix.
 *   fenceRed: the verify fence's LAST verdict is FAIL. Defaults to `false`, so a caller that
 *            does not pass it behaves exactly as before minus the terminal stamp (it defers instead).
 *   msSinceLastSpawn: ms since the most recent fixer attempt STARTED (any request's `attempts[]`
 *            or live `fixer` stamp, `startedAt` preferred over `at`). Defaults to `Infinity`: "we do not
 *            know" must never be the reason a red is left unfixed.
 *   overCapSpacingMs: the over-cap spacing; defaults to `FIXER_OVER_CAP_SPACING_MS`.
 *   awaitingMaxMs: how long an `awaiting` claim keeps its request out of the dispatch set; defaults
 *            to `awaitingMaxMs()` (LAND_RED_FIXER_AWAITING_MAX_MS, 6 h). Past it the request JOINS the
 *            normal cluster — the claim is never proven and waiting cannot prove it.
 *   rearmMaxBackoffMs: the re-arm backoff ceiling; defaults to `rearmMaxBackoffMs()`
 *            (LAND_RED_FIXER_REARM_MAX_BACKOFF_MS, 6 h), so the sequence is 30 min, 1 h, 2 h, 4 h, 6 h, …
 *   maxCluster: how many requests one attempt takes; defaults to `maxCluster()`
 *            (LAND_RED_FIXER_MAX_CLUSTER, 4). Both the normal cluster and the re-arm set are the newest
 *            `maxCluster` after sorting.
 *   nowMs: the pass's own instant (ms epoch) — the ONE clock the awaiting expiry and every re-arm
 *            backoff are read against. Defaults to `Date.now()`; `plannerFacts` passes the tick's `nowMs()`.
 * @returns {{notify: string[], nudge: null|{sessionId: string, rung: string},
 *            end: null|{sessionId: string, why: string},
 *            escalate: Array<{id: string, reason: string, error?: string}>,
 *            spawn: null|{cluster: string[], overCap?: true, rearm?: 'attempts'|'spawn_failed'},
 *            defer: null|{reason: 'daily_cap'|'attempts_rearm'|'spawn_retry', ids: string[], waiting: number,
 *                         fenceRed: boolean, retryInMs: number|null}}}
 *   `defer.waiting` is the TRUE backlog — every candidate the branch found, before `maxCluster` sliced
 *   `ids` — so the owner notice reports the work still waiting, not the size of one attempt.
 */
function planFixer(requests, {
  liveFixer = null,
  spawnsToday = 0,
  maxCalls = 92,
  maxPerDay = 19,
  idlePasses = 0,
  idleNudges = FIXER_IDLE_NUDGES,
  spawnFailures = null,
  fenceRed = false,
  msSinceLastSpawn = Infinity,
  overCapSpacingMs: spacingFact = FIXER_OVER_CAP_SPACING_MS,
  attemptAgeMs = liveFixer ? Number(liveFixer.attemptAgeMs) || 0 : 0,
  staleAttemptMs: staleFact = staleAttemptMs(),
  claimedIds = [],
  claimMaxAgeMs: claimAgeFact = fixerSpawnGuard.FIXER_CLAIM_MAX_AGE_MS,
  // The ONE clock — the awaiting expiry and every re-arm backoff are read against it —
  // plus the two re-arm bounds and the cluster size cap. Each defaults to its own flag reader, exactly as
  // `overCapSpacingMs` does, so a caller that passes nothing still honours LAND_RED_FIXER_* overrides.
  awaitingMaxMs: awaitingFact = awaitingMaxMs(),
  rearmMaxBackoffMs: rearmMaxFact = rearmMaxBackoffMs(),
  maxCluster: clusterFact = maxCluster(),
  nowMs: nowFact = Date.now(),
} = {}) {
  const list = (Array.isArray(requests) ? requests : []).filter((request) => request && request.id);
  const open = list.filter((request) => !request.closed);
  const notify = codeRedNotifyIds(list);
  const now = Number.isFinite(Number(nowFact)) ? Number(nowFact) : Date.now();
  const awaitingMax = Number.isFinite(Number(awaitingFact)) ? Number(awaitingFact) : FIXER_AWAITING_MAX_MS;
  const rearmMax = Number.isFinite(Number(rearmMaxFact)) ? Number(rearmMaxFact) : FIXER_REARM_MAX_BACKOFF_MS;
  const clusterCap = Number.isFinite(Number(clusterFact)) ? Number(clusterFact) : FIXER_MAX_CLUSTER;

  let end = null;
  let nudge = null;
  if (liveFixer) {
    const sessionId = stringOf(liveFixer.sessionId);
    const calls = Number(liveFixer.calls);
    // A POSITIVE `gone` only. `alive` is tri-state — `true` alive, `false` gone
    // for sure, `null`/absent "this process cannot tell". The old `!liveFixer.alive` read an unreadable
    // probe as death, which is how a working fixer was ended 21 s into its attempt; an `unknown` probe
    // must not end the attempt (the `budget`/`idle` arms below still can).
    if (liveFixer.alive === false) end = { sessionId, why: 'gone' };
    else if (Number.isFinite(calls) && calls > Number(maxCalls)) end = { sessionId, why: 'budget' };
    // The CLAIM's max age — the one arm that can end an attempt whose session is
    // POSITIVELY ALIVE. Before it, a session this process can see (`alive === true`) was never ended on
    // age at all (only on `budget`/`idle`), so one fixer lived for days (one request)
    // and nothing could hand its requests off. `alive === null` keeps the tighter
    // `stale` arm below (same ceiling), and `alive === false` was already `gone`. Nothing is signalled:
    // `endAttempt` settles the attempt and the next pass spawns a new fixer.
    else if (liveFixer.alive === true && !liveFixer.ownJobActive
      && Number(attemptAgeMs) >= Number(claimAgeFact)) end = { sessionId, why: 'expired' };
    else if (liveFixer.idle && !liveFixer.ownJobActive && Number(idlePasses) >= FIXER_IDLE_PASSES) {
      // The nudge rung comes FIRST. `idleNudges === null` is "this caller does not track
      // nudges" — the earlier idle end, so an un-wired caller still ends the attempt.
      const spent = idleNudges === null ? FIXER_IDLE_NUDGES : Number(idleNudges);
      if (Number.isFinite(spent) && spent < FIXER_IDLE_NUDGES) nudge = { sessionId, rung: 'idle_nudge' };
      else end = { sessionId, why: 'idle' };
    }
    // An attempt this process CANNOT SEE (`alive === null`) has no other termination
    // arm — it will not call it `'gone'`, its calls read 0 and an absent session is not idle — so once
    // it is older than the ceiling it is ended `why:'stale'`. ALIVE is tri-state, so this arm fires ONLY
    // on `null` (never `true`, a probed-live session, and never `false`, which the `'gone'` arm above
    // already took); a session with a landing job of its OWN still active is making progress and is never
    // ended here. The ceiling bounds ONE attempt's single-flight lock, not a session's life: `endAttempt`
    // settles the attempt on every request that carries its stamp and clears it, so the NEXT pass spawns.
    else if (liveFixer.alive === null && !liveFixer.ownJobActive
      && Number(attemptAgeMs) >= Number(staleFact)) end = { sessionId, why: 'stale' };
    // LAST, so every pre-existing precedence (`gone` > `budget` > idle/nudge) is
    // unchanged. The live fixer still exists — liveness is `'unknown'` or even `'alive'` — but EVERY
    // request it was stamped on is CLOSED: the fence moved past its work (`closeAdvancedRequests` closes
    // what `fence_advanced` retired) and `closeFixRequest` left the `fixer` stamp on the record. Nothing
    // else can retire it: the old code keeps a session this process cannot see `alive === null`, NEVER `'gone'`, so
    // the spawn guard `if (!liveFixer && !end)` held for ever and the queue got no fixer again. Ending the
    // attempt here SETTLES it (`endAttempt` writes the `ok`/`failed` record and moves the session to
    // `ending`) and the NEXT pass spawns. On one such day: one request was closed `fence_advanced` with
    // that session's stamp still on it, and not one pass over several hours spawned anything while main
    // was red — no attempt STARTED in that window (the store's newest attempt start predates it), with
    // many requests open and dispatchable through this filter alone (more once the `overdue` parking
    // stamp is read as non-terminal too).
    else if (fixerWorkState(list, sessionId) === 'closed') end = { sessionId, why: 'work_item_closed' };
  }

  const escalate = [];
  const escalated = new Set();
  for (const request of open) {
    if (fixRequest.isTerminalEscalation(request)) continue;
    if (countedFailedAttempts(request) < FIXER_MAX_FAILED_ATTEMPTS) continue;
    escalate.push({ id: stringOf(request.id), reason: 'attempts' });
    escalated.add(stringOf(request.id));
  }

  const spawns = Number.isFinite(Number(spawnsToday)) ? Number(spawnsToday) : 0;
  const cap = Number.isFinite(Number(maxPerDay)) ? Number(maxPerDay) : 0;
  const spacing = Number.isFinite(Number(spacingFact)) ? Number(spacingFact) : FIXER_OVER_CAP_SPACING_MS;
  const sinceLast = Number.isFinite(Number(msSinceLastSpawn)) ? Number(msSinceLastSpawn) : Infinity;
  let spawn = null;
  let defer = null;
  // A request a LIVE, in-bound fixer CLAIM already owns is never handed to a second
  // fixer. The claim's request set is the ONLY record of ownership left once an attempt has been settled
  // (the `fixer` stamp is deleted by `fixRequest.stampAttempt`), which is the incident's brief window
  // between one session's `budget` end and another's spawn. `claimedIds` is `[]` for an EXPIRED claim
  // (its requests are handed off) and for a claim whose session is confirmed gone.
  const claimed = new Set((Array.isArray(claimedIds) ? claimedIds : []).map(stringOf));
  if (!liveFixer && !end) {
    // The candidate cluster is built EXACTLY as the under-cap branch always built it — same
    // filters, same newest-first sort — and then the cap decides how this pass treats it, never whether
    // a red is abandoned.
    const dispatchable = open
      // An `awaiting` request is NOT re-dispatched — it waits for a verdict, not a retry.
      // Nor is a request whose only escalation is the legacy `daily_cap` parking stamp; that
      // stamp is NOT terminal, so such a request is spawnable again.
      // BOTH parkings are bounded — `awaitingUnexpired` (the claim expired) and
      // `fixLandedUnexpired` (the landed-fix stamp is 6 h old, its release sweep may never come).
      .filter((request) => !fixRequest.isTerminalEscalation(request) && !request.fixer
        && !escalated.has(stringOf(request.id))
        && !fixLandedUnexpired(request, now, awaitingMax)
        && !awaitingUnexpired(request, now, awaitingMax))
      .sort((a, b) => createdAtMs(b) - createdAtMs(a));
    const cluster = dispatchable.slice(0, clusterCap).map((request) => stringOf(request.id));
    // The cluster OVERLAPS a live fixer's claim: those requests are already owned, so this pass spawns
    // nothing and defers nothing — the next pass re-plans from the same facts (and a claim past its max
    // age no longer names them, so they are dispatchable again).
    const ownedByClaim = cluster.some((id) => claimed.has(id));
    const overCap = spawns >= cap;
    // The cap may never leave a red with zero fixers. Over the cap the pass still spawns
    // when main IS red (`fenceRed`) and one whole spacing has passed since the last attempt STARTED;
    // otherwise it defers (non-terminal) and nothing at all is written.
    const maySpawn = !overCap || (Boolean(fenceRed) && sinceLast >= spacing);
    if (ownedByClaim) {
      // Nothing to do: a live fixer owns requests this cluster would take.
    } else if (cluster.length && maySpawn) {
      // The cluster's LEAD (its newest request, the one `attemptNameFor`
      // names the worktree and branch after) has failed to spawn. Two kinds, and `spawnFailureVerdict`
      // (parts/03-transient-spawn.js) is the ONE rule that tells them apart:
      //
      //   * PERMANENT (the CLI binary is missing, the pick is refused) — FIXER_MAX_SPAWN_FAILURES in a row
      //     gives the whole cluster up, with the last error, and the owner is pushed by the tick's
      //     existing escalation path. This is the pre-existing behaviour, byte-for-byte.
      //   * TRANSIENT (a fix request hitting `SQLite write lock busy … core.db.write-lock`; EBUSY;
      //     an unreachable CTM) — the store or the peer was busy, not the work. It NEVER spends that
      //     budget: the pass reports the non-terminal `'spawn_retry'` defer and retries on a growing,
      //     capped backoff, and only escalates after FIXER_TRANSIENT_MAX_FAILURES in a row (the bound —
      //     nothing retries for ever silently). Nothing is written either way.
      const failures = spawnFailureOf(spawnFailures, cluster[0]);
      const verdict = spawnFailureVerdict(failures, now, FIXER_MAX_SPAWN_FAILURES);
      if (verdict === 'escalate') {
        for (const id of cluster) {
          escalate.push({ id, reason: 'spawn_failed', error: failures.error });
          escalated.add(id);
        }
      } else if (verdict === 'wait') {
        defer = {
          reason: 'spawn_retry',
          ids: cluster,
          // The TRUE backlog — every dispatchable candidate this pass, BEFORE the cluster cap.
          waiting: dispatchable.length,
          fenceRed: Boolean(fenceRed),
          // How long until the next attempt of this transient run is allowed — the backoff for a count
          // this pass already has, less the time since the last failure.
          retryInMs: Math.max(0, transientBackoffMs(failures.count) - (now - failures.lastAt)),
        };
      } else {
        spawn = overCap ? { cluster, overCap: true } : { cluster };
      }
    } else if (cluster.length) {
      defer = {
        reason: 'daily_cap',
        ids: cluster,
        // The TRUE backlog — every dispatchable candidate this pass, BEFORE the cluster cap
        // sliced it. The owner notice must say how much work is waiting, not how much fits in one attempt.
        waiting: dispatchable.length,
        fenceRed: Boolean(fenceRed),
        // `fenceRed` and the spacing not elapsed: how long until the next over-cap spawn is allowed.
        // Green main: nothing inside the day re-opens the cap window, so there is no retry instant.
        retryInMs: fenceRed ? Math.max(0, spacing - sinceLast) : null,
      };
    } else {
      // The normal cluster is EMPTY — the only requests still open are terminally
      // escalated, stamped, or awaiting a verdict — so `planRearm` (module level, below) builds the
      // re-arm set and decides this pass's spawn/defer for it.
      const rearmed = planRearm(open, { now, awaitingMax, clusterCap, spacing, rearmMax, sinceLast, overCap, fenceRed, spawnFailures });
      spawn = rearmed.spawn;
      defer = rearmed.defer;
    }
  }
  return { notify, nudge, end, escalate, spawn, defer };
}

/**
 * The RE-ARM branch of `planFixer` — the normal cluster is EMPTY, the only requests
 * still open are TERMINALLY escalated, stamped, or awaiting a verdict, and removes the
 * `fenceRed` guard: a GREEN fence re-arms too, because a terminal stamp with no expiry is exactly how many
 * requests came to sit parked with no fixer able to start: the re-arm set is the open requests
 * whose escalation is `'attempts'` OR `'spawn_failed'`, with no fixer stamp, no unexpired `awaiting`
 * claim, no unexpired `fixLanded`, and whose own backoff has elapsed (`rearmWait`) — newest `createdAt`
 * first, the same ordering as the normal cluster, sliced to the same `clusterCap`. Extracted verbatim
 * so `planFixer` fits its function-size budget; the branch body is unchanged. PURE.
 * @returns {{spawn: null|object, defer: null|object}} the branch's contribution to `planFixer`'s result.
 */
function planRearm(open, { now, awaitingMax, clusterCap, spacing, rearmMax, sinceLast, overCap, fenceRed, spawnFailures }) {
  const rearmable = open
    .filter((request) => !request.fixer
      && ['attempts', 'spawn_failed'].includes(escalationReasonOf(request))
      && !fixLandedUnexpired(request, now, awaitingMax)
      && !awaitingUnexpired(request, now, awaitingMax)
      && rearmElapsed(request, now, spacing, rearmMax))
    .sort((a, b) => createdAtMs(b) - createdAtMs(a));
  const rearm = rearmable.slice(0, clusterCap).map((request) => stringOf(request.id));
  if (!rearm.length) return { spawn: null, defer: null };
  // The re-arm is ALWAYS paced by `overCapSpacingMs`, under the cap as well as over it — "two
  // attempts already died on this red" is not a reason to spawn a third 30 s later: the cap still
  // binds on a GREEN fence (over it, a green pass defers — the over-cap spawn rule is unchanged), and the
  // `spawn_failed` clause is the SAME one the normal cluster reads EXCEPT that a re-arm lead whose
  // consecutive-failure budget is SPENT may spawn again once its own backoff has elapsed since the last
  // failure (`lastAt`) — the transient "SQLite write lock busy" that parked a few requests is not a
  // permanent verdict. Nothing is re-stamped either way: the request is already terminal
  // (`recordEscalated` would refuse the write), so a pass that does not spawn reports the same
  // non-terminal `'attempts_rearm'` parking, which the tick logs only.
  const failures = spawnFailureOf(spawnFailures, rearm[0]);
  const lead = open.find((request) => stringOf(request.id) === rearm[0]);
  const budgetSpent = failures.count >= FIXER_MAX_SPAWN_FAILURES;
  const budgetOk = !budgetSpent || now - failures.lastAt >= rearmWait(lead, spacing, rearmMax).backoffMs;
  const mayRearm = sinceLast >= spacing && (!overCap || Boolean(fenceRed));
  if (mayRearm && budgetOk) {
    return {
      spawn: overCap
        ? { cluster: rearm, rearm: escalationReasonOf(lead), overCap: true }
        : { cluster: rearm, rearm: escalationReasonOf(lead) },
      defer: null,
    };
  }
  return {
    spawn: null,
    defer: {
      reason: 'attempts_rearm',
      ids: rearm,
      // The TRUE backlog — every re-armable candidate, BEFORE the cluster cap sliced it (the notice
      // tells the owner how much is waiting, `ids` only what one attempt takes).
      waiting: rearmable.length,
      fenceRed: Boolean(fenceRed),
      // How long until the next re-arm attempt is allowed; a spent spawn-failure budget has no instant to
      // name, and the spacing has already elapsed there, so this is 0.
      retryInMs: Math.max(0, spacing - sinceLast),
    },
  };
}

/**
 * Did one finished attempt have a pass in which to act? PURE — the record's own instants
 * (`startedAt` → `outcomeAt`) answer it. An attempt that ended inside FIXER_GONE_GRACE_MS of its own
 * start never ran: it is RECORDED (the record is the audit trail, and `why` + the two instants make the
 * sub-tick lifetime visible), but it does not COUNT as a failed attempt — a fixer that died before it
 * could do anything is not a fixer that gave up, and burning an attempt for it is how a red escalated
 * with nobody ever having looked at it (a fix request).
 *
 * Unknown or unparseable instants count CONSERVATIVELY (a record we cannot read is a failed attempt), so
 * a torn record can never buy an attempt it did not earn. Only `'gone'` (and a restart-race
 * `'superseded'`) can end that fast — `'idle'` needs FIXER_IDLE_PASSES passes and `'budget'` > 92 calls.
 */
function attemptCounted(attempt) {
  const started = Date.parse(stringOf(attempt && attempt.startedAt));
  const ended = Date.parse(stringOf(attempt && attempt.outcomeAt));
  if (!Number.isFinite(started) || !Number.isFinite(ended)) return true;
  return ended - started >= FIXER_GONE_GRACE_MS;
}

/**
 * The escalation count — the request's finished attempts that FAILED and had a pass in which to
 * act. PURE. Same predicate and same meaning as `fixRequest.failedAttempts` minus the
 * never-ran attempts, so a request whose only failures were spawns that never ran is never escalated
 * `'attempts'`: the next pass retries it (bounded by the daily cap), which is the point.
 */
function countedFailedAttempts(request) {
  const attempts = request && Array.isArray(request.attempts) ? request.attempts : [];
  return attempts.filter((attempt) => attempt && attempt.outcome === 'failed' && attemptCounted(attempt)).length;
}

/** The tick's consecutive-spawn-failure fact for one cluster lead, read defensively: anything missing,
 *  torn or non-numeric is "no failures yet", so a bad fact can only ever cause one more attempt. PURE.
 *  `lastAt` (ms) is when the count was last incremented — a missing/torn instant reads as `0`,
 *  i.e. the re-arm budget escape is ALLOWED, because an unreadable record must never park a request. */
function spawnFailureOf(spawnFailures, leadId) {
  const entry = spawnFailures && typeof spawnFailures === 'object' ? spawnFailures[stringOf(leadId)] : null;
  const count = entry && Number(entry.count);
  const lastAt = entry && Number(entry.lastAt);
  return {
    count: Number.isFinite(count) ? count : 0,
    error: entry ? stringOf(entry.error) : '',
    lastAt: Number.isFinite(lastAt) ? lastAt : 0,
  };
}

// One unit's lines: its kind, the file (or the paths it names), and the failing cases.
function unitLines(unit) {
  const lines = [];
  const kind = stringOf(unit && unit.kind) || 'unit';
  const file = unit && unit.file ? stringOf(unit.file) : '';
  const paths = Array.isArray(unit && unit.paths) ? unit.paths.filter(Boolean).map(stringOf) : [];
  lines.push(`- ${kind}: ${file || paths.join(', ') || '(unnamed)'}`);
  const cases = Array.isArray(unit && unit.cases) ? unit.cases.filter(Boolean).map(stringOf) : [];
  const shown = cases.slice(0, UNIT_CASES_MAX);
  const more = cases.length > shown.length ? `; … (${cases.length - shown.length} more)` : '';
  if (cases.length) lines.push(`  cases: ${shown.join('; ')}${more}`);
  if (file && paths.length) lines.push(`  paths: ${paths.join(', ')}`);
  return lines;
}

function evidenceLine(evidence) {
  if (evidence === undefined || evidence === null) return '';
  const text = typeof evidence === 'string' ? evidence.trim() : (() => {
    try {
      return JSON.stringify(evidence);
    } catch (error) {
      /* HANDLE: an evidence value with a cycle (or an unserialisable member) must never stop a brief
         from being built — the request file itself is still on disk and the session can read it */
      void error;
      return '(evidence could not be rendered; read the fix request file)';
    }
  })();
  return text.length > EVIDENCE_MAX ? `${text.slice(0, EVIDENCE_MAX)}… (truncated)` : text;
}

/**
 * The launch prompt for ONE ATTEMPT — PURE. It opens with the cluster
 * (how many requests, their ids, and the fact that this session is the queue's own fixer and nobody
 * else is told about these reds), then per request the kind, its units, its evidence, the culprit job,
 * the verifier tip and the advisory culprit result, then the protocol VERBATIM.
 *
 * The first character is never `-`: the brief rides the launch argv as the CLI's positional prompt
 * (`lib/agent-capabilities.js launchPromptArgv` refuses a `prompt_not_argv_safe` one), and a leading
 * dash would read as a flag.
 *
 * @param {object[]} cluster the requests this attempt takes (planFixer's order: newest first)
 * @param {string} [priorNote] the line the PREVIOUS attempt on this work
 *   item left behind — `Prior attempt's commits: <archive ref or none>. It got stuck on: <reason>.`
 *   (lib/oneoff/ledger.js#priorAttemptNoteOf). Empty when this is the first attempt, or the last one
 *   did not get stuck; the work item stays open either way, which is why the next attempt is spawned.
 * @returns {string}
 */
function clusterBriefFor(cluster, priorNote = '') {
  const list = (Array.isArray(cluster) ? cluster : []).filter(Boolean);
  const ids = list.map((request) => stringOf(request && request.id)).filter(Boolean);
  const lines = [
    `Red fixer for ${list.length} fix request(s): ${ids.join(', ') || '(none)'}. You are the landing queue's own fixer; nobody else is told about these reds.`,
    '',
  ];
  if (stringOf(priorNote)) lines.push(stringOf(priorNote), '');
  let detailBytes = 0;
  for (const [index, request] of list.entries()) {
    if (index >= CLUSTER_DETAIL_MAX || detailBytes >= S.BRIEF_DETAIL_BUDGET) {
      lines.push(`Request ${stringOf(request.id)} — kind ${stringOf(request.kind) || 'fix_forward'}: details in \`$(git rev-parse --git-common-dir)/landing/fix-requests/${stringOf(request.id)}.json\`.`);
      continue;
    }
    const units = Array.isArray(request.units) ? request.units : [];
    const detailStart = lines.length;
    lines.push(`Request ${stringOf(request.id)} — kind ${stringOf(request.kind) || 'fix_forward'}.`);
    lines.push('Units:');
    if (!units.length) lines.push('- (none named on the request; read the fix request file)');
    for (const unit of units) lines.push(...unitLines(unit));
    lines.push(`Evidence: ${evidenceLine(request.evidence) || '(none recorded)'}`);
    lines.push(`Culprit job: ${stringOf(request.culpritJobId) || '(none)'}`);
    lines.push(`Quarantine job: ${stringOf(request.quarantineJobId) || '(none)'}`);
    lines.push(`Verifier tip: ${stringOf(request.verifierTip) || '(none)'}`);
    lines.push(`Advisory culprit result: ${request.advisory ? evidenceLine(request.advisory) : '(none)'}`);
    lines.push('');
    for (const line of lines.slice(detailStart)) detailBytes += Buffer.byteLength(line) + 1;
  }
  lines.push(...S.RED_FIXER_PROTOCOL);
  lines.push('');
  lines.push('Rules:');
  lines.push('- A fix request stays open until you close it: `land fix-request close <id> --reason fixed|reverted|quarantined|already_green`.');
  lines.push('- Work on a branch from main and land it with `land submit` (never push, never `git stash`, never touch ports 3456/3457).');
  lines.push('- Run the project\'s own lint chain and the changed tests before submitting.');
  // The node_modules rule, VERBATIM — a fresh worktree has no dependencies of its own and
  // the ones it "installs" are links into the main checkout.
  lines.push(NODE_MODULES_RULE);
  return `${lines.join('\n')}\n`;
}

/** The session title for one attempt: `red-fixer: <n> request(s)`. */
function fixerTitleFor(cluster) {
  return `red-fixer: ${(Array.isArray(cluster) ? cluster : []).length} request(s)`;
}

/**
 * The child label the spawner row shows — `Fixing red on <target> @ <sha12>`. The sha is the
 * newest request's `verifierTip` (the red the cluster was cut from, which the fixer already has); with
 * no tip at hand the label degrades to `Fixing red on <target>` rather than inventing one.
 */
function fixerWorkLabel(cluster) {
  const list = (Array.isArray(cluster) ? cluster : []).filter(Boolean);
  const tip = list.length ? stringOf(list[0].verifierTip) : '';
  const target = BASE_REF;
  return tip ? `Fixing red on ${target} @ ${tip.slice(0, 12)}` : `Fixing red on ${target}`;
}

// The attempt-scoped names: one worktree and one branch per attempt, keyed by the cluster's
// first id (newest request) and the attempt number, so two attempts never collide on one worktree.
function attemptNameFor(cluster, attempt) {
  const list = (Array.isArray(cluster) ? cluster : []).filter(Boolean);
  const firstId = list.length ? stringOf(list[0].id) : '';
  return {
    worktreeName: `${WORKTREE_PREFIX}red-${firstId}-a${attempt}`,
    branchName: `${BRANCH_PREFIX}red-${firstId}-a${attempt}`,
  };
}

// `<n>` requests were given up on, all for the same reason — `'attempts'`, `'daily_cap'`, or
// `'spawn_failed'` (a spawn that never started at all). The reason is the whole summary; the
// last error of a `spawn_failed` pass is on the request record (`recordEscalated`), which is the
// durable half and what `land status` reads.
//
// The summary is REASON-AWARE, because `'daily_cap'` is no longer a give-up — the cap defers
// the PASS, main is still red, and the fixer keeps working at `overCapSpacingMs()`. Telling the owner
// "GAVE UP" there is the opposite of what the tick did (that wording was the reported defect). Every
// other reason — `'attempts'`, `'spawn_failed'`, an unknown/legacy one — keeps the original, byte-for-byte.
//
// `waiting` is the notice's count — the TRUE backlog (`plan.defer.waiting`, every
// candidate before `FIXER_MAX_CLUSTER` sliced the pass) — falling back to the list it was handed for a
// caller that has no count. A cap notice that undercounted the queue was the
// small lie that hid a large backlog.
function escalatingSummary(requests, reason, waiting = null) {
  if (stringOf(reason) === 'daily_cap') {
    const claimed = Number.isFinite(Number(waiting)) ? Number(waiting) : (Array.isArray(requests) ? requests.length : 0);
    return `RED FIXER AT DAILY CAP: ${claimed} request(s) waiting — it keeps fixing every ${capSpacingMinutes()} min while main is red`;
  }
  return `RED FIXER GAVE UP: ${requests.length} request(s) (${stringOf(reason)})`;
}

// The owner-facing line for one landing escalation — the notice that a job could
// not be handed to the session it was addressed to. One sentence, the job first (the operator's handle),
// then why nobody was told; `${paths}` is bounded by the caller. Pure, so the exact text is testable.
function conflictEscalationSummary(record) {
  const why = stringOf(record.why);
  const paths = (Array.isArray(record.paths) ? record.paths : []).map(String).filter(Boolean);
  return `LANDING JOB ${stringOf(record.jobId)} (${stringOf(record.branch) || 'no branch'})`
    + ` ${stringOf(record.state) || 'unknown state'} — ${stringOf(record.detail) || why}`
    + `${paths.length ? ` [${paths.join(', ')}]` : ''}`;
}

/**
 * The owner-delivery object `createFixSessionTick` calls.
 *
 *   codeRed(request)         one mobile push through the INJECTED `notifyCodeRed` — the resolver
 *                            effects' own function (`lib/fleet-resolver-effects.js`), which holds this
 *                            process's mobile dispatcher and sends the `landing_code_red` / severity
 *                            `high` category — then one desktop notification.
 *   escalated(requests, reason, waiting)  the ONE push a pass of escalations produces, on the same
 *                            seam, its own stateKey so it can never overwrite or be deduped against a
 *                            code-red push: `waiting` is the daily-cap notice's own count (the TRUE
 *                            backlog, `plan.defer.waiting`), defaulting to the list handed in.
 *                            A `'daily_cap'` defer is NOT a give-up, so it carries its
 *                            own id/label (`red-fixer-cap:<UTC day>`) and its own title as well as its own
 *                            wording — the id can never collide with a real give-up push for the same
 *                            request, and can never be deduped against one (which would silently drop the
 *                            day's cap notice).
 *
 * Both are best-effort: a push failure is REPORTED and never stops the desktop notice or the tick.
 * `LAND_CODE_RED_NOTIFY` is read by the TICK (one gate, see `codeRedNotifyEnabled`), so this object is
 * a plain delivery and a test can hand it fakes.
 *
 * @param {{notifyCodeRed?: Function, notifyDesktop?: Function, log?: object, now?: Function}} deps
 */
function createCodeRedNotifier({ notifyCodeRed = null, notifyDesktop = null, log = console, now = Date.now } = {}) {
  const desktop = typeof notifyDesktop === 'function'
    ? notifyDesktop
    : (title, body) => require('../../desktop-notify').notifyDesktop(title, body);
  const logger = log && typeof log.warn === 'function' ? log : console;
  const clock = typeof now === 'function' ? now : Date.now;

  async function deliver({ id, label, summary, desktopTitle }) {
    if (typeof notifyCodeRed === 'function') {
      // Fire-and-forget, exactly like the fleet resolver's own ping: a push endpoint that hangs must
      // never hold the tick (the request file is the record, and `notified` is written by the caller).
      // The wire shape (stateKey, category, severity) belongs to the effects function.
      Promise.resolve(notifyCodeRed({ id, privatePreview: summary }))
        .catch((error) => {
          /* REPORT: a failed push is not a failed notification — the desktop notice below still reaches
             the owner's machine */
          logger.warn(`[landing-fix-sessions] ${label} push failed: ${messageOf(error)}`);
        });
    } else {
      logger.warn(`[landing-fix-sessions] no ${label} push wired; the mobile notification was skipped`);
    }
    try {
      desktop(desktopTitle, summary);
    } catch (error) {
      /* REPORT: a desktop notification is best-effort (lib/desktop-notify.js is a no-op off darwin
         and swallows its own osascript failure); never let one stop the tick */
      logger.warn(`[landing-fix-sessions] ${label} desktop notify failed: ${messageOf(error)}`);
    }
  }

  return {
    async codeRed(request) {
      await deliver({
        id: stringOf(request && request.id),
        label: 'code-red',
        summary: codeRedSummary(request),
        desktopTitle: 'CTM landing: CODE RED',
      });
    },
    // The OWNER arm of a landing
    // escalation — the notice a job raises when the session it was addressed to is not this box's to
    // notify (another box's session, or a gone one), delivered on the SAME phone/desktop seam the
    // code red and the fence alarm already use. Its own `stateKey` (`landing-escalated:<job>`), so it can
    // never overwrite, or be deduped against, a code-red push. `lib/program/attention-sweeps.js` is the
    // caller; the record it passes is `{jobId, why, state, branch, paths, detail, ageMs}`.
    async conflict(record) {
      const source = record && typeof record === 'object' ? record : {};
      const jobId = stringOf(source.jobId);
      await deliver({
        id: `landing-escalated:${jobId}`,
        label: 'landing-escalated',
        summary: conflictEscalationSummary(source),
        desktopTitle: 'CTM landing: NOBODY WAS TOLD',
      });
    },
    async escalated(requests, reason, waiting = null) {
      const list = (Array.isArray(requests) ? requests : []).filter(Boolean);
      // The daily-cap defer is its own notice — its own wording (see `escalatingSummary`),
      // its own id (`red-fixer-cap:<UTC day>`), its own label and its own desktop title. It shares the
      // `escalated` seam because that is the one the tick already gates with `LAND_CODE_RED_NOTIFY`.
      // `waiting` (the TRUE backlog) is the count the summary reports; omitted, the list length is reported instead.
      if (stringOf(reason) === 'daily_cap') {
        await deliver({
          id: `red-fixer-cap:${utcDayOf(clock())}`,
          label: 'red-fixer-cap',
          summary: escalatingSummary(list, reason, waiting),
          desktopTitle: 'CTM landing: RED FIXER AT DAILY CAP',
        });
        return;
      }
      await deliver({
        id: `red-fixer-escalated:${list.length ? stringOf(list[0].id) : ''}`,
        label: 'red-fixer-escalated',
        summary: escalatingSummary(list, reason),
        desktopTitle: 'CTM landing: RED FIXER GAVE UP',
      });
    },
  };
}
exports.projectDirs = projectDirs;
// The TRANSIENT/PERMANENT spawn-failure rule, re-exported from
// `parts/03-transient-spawn.js` — where the classifier and the retry table live, pure and dependency-free
// — so the tick (`parts/02-is-ancestor.js`) reads the SAME rule through `codeRed.*` and the split entry
// (`init/01.js`) surfaces it for tests.
exports.isTransientSpawnError = isTransientSpawnError;
exports.transientBackoffMs = transientBackoffMs;
exports.spawnFailureVerdict = spawnFailureVerdict;
exports.nextSpawnFailure = nextSpawnFailure;
exports.FIXER_TRANSIENT_MAX_FAILURES = FIXER_TRANSIENT_MAX_FAILURES;
exports.FIXER_TRANSIENT_BACKOFF_BASE_MS = FIXER_TRANSIENT_BACKOFF_BASE_MS;
exports.FIXER_TRANSIENT_BACKOFF_MAX_MS = FIXER_TRANSIENT_BACKOFF_MAX_MS;
exports.redFixerEnabled = redFixerEnabled;
exports.maxCallsPerAttempt = maxCallsPerAttempt;
exports.maxSpawnsPerDay = maxSpawnsPerDay;
exports.FIXER_OVER_CAP_SPACING_MS = FIXER_OVER_CAP_SPACING_MS;
exports.overCapSpacingMs = overCapSpacingMs;
// The bounded re-arm's own bounds — how long an `awaiting` claim may park a request,
// the ceiling on a request's growing re-arm backoff, and how many requests one attempt takes.
exports.FIXER_AWAITING_MAX_MS = FIXER_AWAITING_MAX_MS;
exports.awaitingMaxMs = awaitingMaxMs;
exports.FIXER_REARM_MAX_BACKOFF_MS = FIXER_REARM_MAX_BACKOFF_MS;
exports.rearmMaxBackoffMs = rearmMaxBackoffMs;
exports.FIXER_MAX_CLUSTER = FIXER_MAX_CLUSTER;
exports.maxCluster = maxCluster;
exports.newestAttempt = newestAttempt;
exports.attemptInstantOf = attemptInstantOf;
exports.awaitingUnexpired = awaitingUnexpired;
exports.rearmWait = rearmWait;
exports.rearmElapsed = rearmElapsed;
exports.escalationReasonOf = escalationReasonOf;
exports.FIXER_STALE_ATTEMPT_MS = FIXER_STALE_ATTEMPT_MS;
exports.FIXER_CLOSE_GRACE_MS = FIXER_CLOSE_GRACE_MS;
exports.staleAttemptMs = staleAttemptMs;
exports.attemptAgeMsOf = attemptAgeMsOf;
exports.codeRedNotifyEnabled = codeRedNotifyEnabled;
exports.stringOf = stringOf;
exports.messageOf = messageOf;
exports.codeRedReason = codeRedReason;
exports.codeRedSummary = codeRedSummary;
exports.codeRedNotifyIds = codeRedNotifyIds;
exports.awaitingVerdict = awaitingVerdict;
exports.createdAtMs = createdAtMs;
exports.planFixer = planFixer;
exports.FIXER_IDLE_NUDGES = FIXER_IDLE_NUDGES;
exports.FIXER_GONE_GRACE_MS = FIXER_GONE_GRACE_MS;
exports.attemptCounted = attemptCounted;
exports.countedFailedAttempts = countedFailedAttempts;
exports.spawnFailureOf = spawnFailureOf;
exports.unitLines = unitLines;
exports.evidenceLine = evidenceLine;
exports.clusterBriefFor = clusterBriefFor;
exports.fixerTitleFor = fixerTitleFor;
exports.fixerWorkLabel = fixerWorkLabel;
exports.attemptNameFor = attemptNameFor;
exports.escalatingSummary = escalatingSummary;
exports.conflictEscalationSummary = conflictEscalationSummary;
exports.createCodeRedNotifier = createCodeRedNotifier;
