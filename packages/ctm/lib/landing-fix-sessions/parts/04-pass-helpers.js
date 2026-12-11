'use strict';
// Moved out of `02-is-ancestor.js`, which sits at its `lint/file-size.config.json` ceiling (a
// net-positive edit there is refused). A plain sibling helper module — the `03-transient-spawn.js`
// precedent: NOT a split part and NOT listed in the split entry loader, required directly by name.
// This is a pure relocation: every function, JSDoc block and comment below is byte-for-byte what
// `02-is-ancestor.js` held, and `02-is-ancestor.js` re-exports the public subset so `init/01.js`
// keeps reading them through the part it always has.
const S = require('../state');
const codeRed = require('./01-code-red');
const oneOff = require('../../oneoff/constants');
const fixerSpawnGuard = require('../../landing/fixer-spawn-guard');
const { isDestLedgerPath } = require('../../landing/fix-request');
const AUTO_CLOSE_MAX = 20;
// The request kind a fence advance must never retire (its own advance IS the quarantine landing).
const QUARANTINE_FIX_KIND = 'quarantine_fix';
const FULL_SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const ANCESTRY_MEMO_MAX = 4096;

/** One `git merge-base --is-ancestor` — the async runner throws on a non-zero exit, which is the
 *  ordinary "not an ancestor" answer here, so it reads as `false`. */
async function isAncestor(runGit, repoRoot, ancestor, descendant) {
  try {
    await runGit(['merge-base', '--is-ancestor', ancestor, descendant], { cwd: repoRoot });
    return true;
  } catch (error) {
    /* expected: `git merge-base --is-ancestor` exits 1 for the common case (the tip is NOT an ancestor
       of the validated fence) — the request stays open, which is the safe direction */
    void error;
    return false;
  }
}

/**
 * `probe(a, b)` memoized for full-id pairs. A probe that REJECTS is not cached — a transient git
 * failure must not become a permanent "not an ancestor" — and the tick's own catch still decides what a
 * failed probe means.
 * @param {string} a the ancestor id
 * @param {string} b the descendant id
 * @param {(a: string, b: string) => Promise<boolean>} probe
 * @returns {Promise<boolean>}
 */
async function isAncestorMemo(a, b, probe) {
  if (a === b) return true;
  const cacheable = FULL_SHA_RE.test(a) && FULL_SHA_RE.test(b);
  const key = `${a}..${b}`;
  if (cacheable && S._ancestryMemo.has(key)) {
    const hit = S._ancestryMemo.get(key);
    S._ancestryMemo.delete(key);
    S._ancestryMemo.set(key, hit);
    return hit;
  }
  const value = await probe(a, b);
  if (cacheable) {
    S._ancestryMemo.set(key, value);
    if (S._ancestryMemo.size > ANCESTRY_MEMO_MAX) {
      S._ancestryMemo.delete(S._ancestryMemo.keys().next().value);
    }
  }
  return value;
}

/** Test hooks for the ancestry memo: its bound is a property of the process, so a test must be able to
 *  drop it (`_resetAncestryMemoForTests`) and read it (`_ancestryMemoSizeForTests`). */
function _resetAncestryMemoForTests() {
  S._ancestryMemo.clear();
}

function _ancestryMemoSizeForTests() {
  return S._ancestryMemo.size;
}

/** The current UTC day of an instant that may be anything; `''` for one that is not a date. */
function utcDayOf(value) {
  const ms = typeof value === 'number' ? value : Date.parse(codeRed.stringOf(value));
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * How many fixer ATTEMPTS started in the current UTC day, across every request (closed ones
 * too) — the count `planFixer` compares against `maxPerDay`. An attempt is identified by its session id,
 * from the live `fixer` stamp and from `attempts[]`, and its instant is its `at`. PURE.
 * @param {object[]} requests
 * @param {number} nowMs the current instant (the tick's clock)
 * @returns {number}
 */
function spawnsTodayOf(requests, nowMs) {
  const day = utcDayOf(nowMs);
  if (!day) return 0;
  const seen = new Set();
  for (const request of Array.isArray(requests) ? requests : []) {
    if (!request) continue;
    const stamps = [
      ...(Array.isArray(request.attempts) ? request.attempts : []),
      ...(request.fixer ? [request.fixer] : []),
    ];
    for (const stamp of stamps) {
      if (!stamp || typeof stamp !== 'object') continue;
      const sessionId = codeRed.stringOf(stamp.sessionId);
      if (!sessionId) continue;
      if (utcDayOf(stamp.at) !== day) continue;
      seen.add(sessionId);
    }
  }
  return seen.size;
}

/**
 * WHEN the most recent fixer
 * attempt STARTED, over every request (closed ones too) — `null` when nothing carries a stamp. PURE.
 *
 * The instant is `startedAt` when the stamp has one (the finished entry of an attempt keeps the
 * `startedAt`/`outcomeAt` pair even after the open `fixer` stamp is cleared), else `at`. An unparseable
 * instant is IGNORED rather than counted as now: a torn stamp must not look like a fresh spawn and
 * stall the over-cap rate, and it must not look like an ancient one and force a fast-die spin either —
 * it simply names no instant. This is the fact `planFixer`'s over-cap spacing compares against.
 * @param {object[]} requests
 * @returns {number|null} ms epoch of the newest attempt start, or null when there is none
 */
function lastSpawnAtOf(requests) {
  let last = null;
  for (const request of Array.isArray(requests) ? requests : []) {
    if (!request) continue;
    const stamps = [
      ...(Array.isArray(request.attempts) ? request.attempts : []),
      ...(request.fixer ? [request.fixer] : []),
    ];
    for (const stamp of stamps) {
      if (!stamp || typeof stamp !== 'object') continue;
      const parsed = Date.parse(codeRed.stringOf(stamp.startedAt || stamp.at));
      if (!Number.isFinite(parsed)) continue;
      if (last === null || parsed > last) last = parsed;
    }
  }
  return last;
}

/**
 * The fixer's liveness as the probe HONESTLY answers it — `'alive' | 'gone' |
 * 'unknown'`. The defect this replaces read ONE boolean (`deps.sessionAlive`), i.e.
 * `Boolean(process-local Map lookup)`; a session this process merely cannot SEE was reported dead, and
 * `planFixer` ended the attempt `why:'gone'` almost at once (a request whose session the probe could
 * not see — it landed `<sha>` minutes later).
 *
 *   - `deps.sessionLiveness` (production, `lib/fleet-resolver-effects.js`) is preferred: it separates
 *     "positively ended" from "not in this map".
 *   - A caller that only wired the older boolean `deps.sessionAlive` keeps its EXACT meaning
 *     (`true` -> alive, `false` -> gone) — that contract is pinned by other suites and must not move.
 *   - When the probe cannot tell, the ONE durable positive that the attempt is over is the one-off
 *     ledger row: a terminal state — or a `reaped` row — means the one-off is over for good. Anything
 *     else stays `'unknown'`, and `planFixer` never ends an attempt on `'unknown'`.
 *
 * Module scope on purpose: `createFixSessionTick` sits at its own function-size budget.
 * @param {object} deps the tick's effects (`sessionLiveness` preferred, `sessionAlive` legacy)
 * @param {function(string): (object|null)} rowOf the one-off ledger row reader
 * @param {string} sessionId
 * @returns {'alive'|'gone'|'unknown'}
 */
function fixerLiveness(deps, rowOf, sessionId) {
  const id = codeRed.stringOf(sessionId);
  if (!id) return 'unknown';
  let probed = 'unknown';
  if (deps && typeof deps.sessionLiveness === 'function') {
    const answer = codeRed.stringOf(deps.sessionLiveness(id));
    if (answer === 'alive' || answer === 'gone') probed = answer;
  } else if (deps && typeof deps.sessionAlive === 'function') {
    probed = deps.sessionAlive(id) ? 'alive' : 'gone';
  }
  if (probed !== 'unknown') return probed;
  const row = typeof rowOf === 'function' ? rowOf(id) : null;
  const state = codeRed.stringOf(row && row.state);
  // `'reaped'` is the tail state beside the terminal set (`lib/oneoff/constants.js`): both mean the
  // one-off is over. A live state (`spawning`/`running`/`ending`) — or one we do not recognise — is NOT
  // a positive `gone`.
  if (!state) return 'unknown';
  return oneOff.ONEOFF_TERMINAL_STATES.includes(state) || state === 'reaped' ? 'gone' : 'unknown';
}

/**
 * Count consecutive idle passes for THIS fixer session, resetting when it stops being idle
 * (or as soon as it has a job of its own). A different session starts from zero: the nudge
 * spend rides the SAME reset — a fixer that acts again is a new episode and may be re-prompted once
 * more, exactly as the one-off ladder restarts its own episode on new progress.
 *
 * `state` is the tick's in-process episode memory, created once in `createFixSessionTick`. It is an
 * object rather than a `let` in the factory so this reader and `nudgeIdleFixer` stay module-level —
 * where they do not count against the tick factory's own-line budget — and the memory still outlives
 * one call to them (module scope, same as `plannerFacts`/`reportCapDefer`/`fixerLiveness`).
 */
function idlePassesFor(state, liveFixer) {
  if (!liveFixer) {
    state.idle = { sessionId: '', passes: 0, nudges: 0 };
    return 0;
  }
  if (state.idle.sessionId !== liveFixer.sessionId) state.idle = { sessionId: liveFixer.sessionId, passes: 0, nudges: 0 };
  if (liveFixer.idle && !liveFixer.ownJobActive) {
    state.idle.passes += 1;
  } else {
    state.idle.passes = 0;
    state.idle.nudges = 0;
  }
  return state.idle.passes;
}

/**
 * The re-prompts already spent on THIS fixer session — the `idleNudges` option
 * `planFixer` takes. A tick with no `nudgeSession` effect wired CANNOT re-prompt, so it says so
 * (`null`) and `planFixer` keeps the earlier idle end: no plan ever emits a rung its caller cannot
 * deliver (the planner's own documented default).
 */
function idleNudgesFor(deps, state) {
  return typeof deps.nudgeSession === 'function' ? state.idle.nudges : null;
}

/**
 * Execute the nudge rung `planFixer` emitted for the live idle fixer — a REAL
 * re-prompt through `deps.nudgeSession` (`lib/fleet-resolver-effects.js#nudgeSession`, the guarded
 * submit a live CTM session is typed into), never a log line. REPORT-and-continue like `endAttempt`:
 * it never throws, so a seam that is unwired, refused or broken can never stop the pass or the timer.
 *
 * The SPEND is recorded whatever the effect answers: `idleNudgesFor` reads it back on the next pass,
 * which is what makes that next idle pass the `why:'idle'` end. That is the whole nudge budget
 * (`codeRed.FIXER_IDLE_NUDGES`) — a refused or failed nudge is never retried for ever.
 *
 * `state` is the same episode memory `idlePassesFor`/`idleNudgesFor` read; `deps`/`logger` are the
 * tick's, handed in so this stays out of the factory's own-line budget.
 * @param {{nudge: {sessionId: string, rung: string}, deps: object, logger: object, state: object}} input
 */
async function nudgeIdleFixer({ nudge, deps, logger, state }) {
  const sessionId = codeRed.stringOf(nudge && nudge.sessionId);
  if (state.idle.sessionId === sessionId) state.idle.nudges += 1;
  if (typeof deps.nudgeSession !== 'function') {
    logger.warn('[landing-fix-sessions] no nudgeSession effect wired; the idle fixer was left to be ended');
    return;
  }
  try {
    const answer = await deps.nudgeSession(sessionId, { rung: codeRed.stringOf(nudge && nudge.rung) });
    if (answer && answer.sent === false) {
      logger.warn(`[landing-fix-sessions] nudge of ${sessionId} not delivered (${codeRed.stringOf(answer.why)}); the attempt ends on the next idle pass`);
    }
  } catch (error) {
    // REPORT: a failed re-prompt is not a lost attempt — the spend above still ends it next pass.
    logger.warn(`[landing-fix-sessions] nudge of ${sessionId} failed: ${codeRed.messageOf(error)}`);
  }
}

/**
 * The facts `planFixer` is handed for ONE pass, assembled from the pass's own readings.
 * Module-level rather than a closure of `createFixSessionTick` so the tick function's own-line budget
 * stays honest, and so the one ORDERING rule below has a single home.
 *
 * `msSinceLastSpawn` is "how long ago the fixer last BEGAN an attempt": `lastSpawnAtOf` answers `null`
 * when nothing has ever started here, which the planner reads as `Infinity` — a red is never abandoned
 * for want of a fact. `fenceRed` is the fence's last verdict, the fact that lets the cap defer instead
 * of abandoning a red.
 *
 * `deps`/`state` are the tick's effects and its in-process episode memory: the two idle readers are
 * module-level (`idlePassesFor`/`idleNudgesFor`), and they are called HERE so the "read `idlePasses`
 * FIRST, it is the call that resets the count" ordering has one home.
 *
 * @param {{requests: object[], fence: {validated: string, lastVerdict: string}, liveFixer: object|null,
 *          nowMs: Function, spawnFailures: Map, deps: object, state: object, claimFacts: object|null}} input
 * @returns {object} the `facts` argument of `planFixer`
 */
function plannerFacts({ requests, fence, liveFixer, nowMs, spawnFailures, deps, state, claimFacts = null }) {
  const claimedIds = claimFacts && Array.isArray(claimFacts.claimedIds) ? claimFacts.claimedIds : [];
  const lastSpawn = lastSpawnAtOf(requests);
  return {
    liveFixer,
    spawnsToday: spawnsTodayOf(requests, nowMs()),
    maxCalls: codeRed.maxCallsPerAttempt(),
    maxPerDay: codeRed.maxSpawnsPerDay(),
    idlePasses: idlePassesFor(state, liveFixer),
    // The re-prompts already spent on this fixer session (null when this tick cannot nudge — see
    // `idleNudgesFor`). Read AFTER `idlePassesFor`, which is the call that resets it.
    idleNudges: idleNudgesFor(deps, state),
    spawnFailures: Object.fromEntries(spawnFailures),
    // Main is red (the fence's last verdict is FAIL) and the over-cap spacing.
    fenceRed: fence.lastVerdict === 'FAIL',
    msSinceLastSpawn: lastSpawn === null ? Infinity : nowMs() - lastSpawn,
    overCapSpacingMs: codeRed.overCapSpacingMs(),
    // The claim's two facts — who a live fixer still owns, and its max age.
    claimedIds,
    claimMaxAgeMs: fixerSpawnGuard.fixerClaimMaxAgeMs(),
    // The pass's OWN clock — the awaiting expiry and every re-arm backoff read against it.
    nowMs: nowMs(),
  };
}

/**
 * Step 3c of a pass: the cap is reached and this pass may NOT spawn (main is green, or
 * the over-cap spacing has not elapsed). NOT an escalation and NOTHING is written — the planner re-plans
 * next pass, and `planFixer` can no longer emit a `daily_cap` escalation at all (a single
 * tick once stamped the whole backlog `daily_cap` and main stayed red with ZERO fixers for the day).
 *
 * The owner is still told ("the cap is reached" on a red main is a real signal — notify, never silently
 * park): ONE push per UTC day per PROCESS, the memo riding `state`, on the same `escalated` seam and the
 * same `notifyOk` gate the code-red push already uses. It reports the TRUE backlog (`defer.waiting`).
 *
 * An `'attempts_rearm'` defer is NOT the daily cap and NOT a new give-up — the
 * request's `attempts` stamp already told the owner, so a push here would repeat it every 30 s pass. It
 * gets ONE warn line per pass: no push, no `state` write, no `byId` lookup: same for `spawn_retry`.
 *
 * @param {{plan: object, byId: Map, notifier: object|null, notifyOk: boolean, logger: object,
 *          nowMs: Function, state: {lastCapNoticeDay: string}}} input
 */
async function reportCapDefer({ plan, byId, notifier, notifyOk, logger, nowMs, state }) {
  // The notice reports the TRUE backlog — every candidate this pass found, not the `maxCluster`
  // that fit in one attempt (`ids`); a planner that does not carry `waiting` says `ids.length`.
  const waiting = Number.isFinite(Number(plan.defer.waiting)) ? Number(plan.defer.waiting) : plan.defer.ids.length;
  if (codeRed.stringOf(plan.defer.reason) !== 'daily_cap') {
    logger.warn(
      `[landing-fix-sessions] red fixer paced (${codeRed.stringOf(plan.defer.reason)}): fenceRed=${plan.defer.fenceRed}`
      + ` ids=${plan.defer.ids.length} waiting=${waiting} retryInMs=${plan.defer.retryInMs === null ? 'null' : plan.defer.retryInMs}`
      + ' (no owner push: the request keeps its own stamp and is retried next pass)',
    );
    return;
  }
  logger.warn(
    `[landing-fix-sessions] red fixer over the daily cap: fenceRed=${plan.defer.fenceRed}`
    + ` ids=${plan.defer.ids.length} waiting=${waiting} retryInMs=${plan.defer.retryInMs === null ? 'null' : plan.defer.retryInMs}`,
  );
  const day = utcDayOf(nowMs());
  if (!notifyOk) {
    logger.warn('[landing-fix-sessions] daily-cap notice not pushed: LAND_CODE_RED_NOTIFY is off');
    return;
  }
  if (!day || day === state.lastCapNoticeDay) return;
  const cappedRequests = plan.defer.ids.map((id) => byId.get(id)).filter((request) => request && request.id);
  if (!cappedRequests.length) return;
  state.lastCapNoticeDay = day;
  if (!(notifier && typeof notifier.escalated === 'function')) {
    logger.warn('[landing-fix-sessions] no escalation notifier wired; the daily-cap notice was skipped');
    return;
  }
  try {
    await notifier.escalated(cappedRequests, plan.defer.reason, waiting);
  } catch (error) {
    // REPORT: the push is best-effort; the defer is re-planned next pass, so nothing is lost.
    logger.warn(`[landing-fix-sessions] daily-cap notice push failed: ${codeRed.messageOf(error)}`);
  }
}

/**
 * Step 3b of a pass: the QUARANTINE DEADLINE escalations the
 * reconcile step WROTE this pass, delivered on the same seam step 3 uses.
 *
 * It sits between step 3 and step 4, so the documented order (notify -> end -> escalate -> defer ->
 * spawn) is unchanged — the deadline escalation IS an escalation, and this is where escalations are
 * delivered. Two properties are load-bearing and are why it is not folded into step 3:
 *   * it is OUTSIDE `if (plan.escalate.length)`. The observed failure was a red the
 *     planner parked while the rolling cap held (then `reason:'daily_cap'`; an earlier change made that a
 *     non-terminal `defer`, but the rule stands whatever the cap does next). A deadline escalation that
 *     rode that branch would be swallowed by exactly the brake it exists to defeat; here it is computed
 *     from the LEDGER, so the cap can never suppress it (anti-goal: "Do not silently skip a fixer or
 *     a release"). The caps keep bounding SPAWNS, which is the back-pressure they are for;
 *     `FIXER_MAX_FAILED_ATTEMPTS`/`FIXER_PER_DAY_DEFAULT`/`FIXER_MAX_SPAWN_FAILURES` are untouched.
 *   * the list is EMPTY on every later pass (the record's content-addressed id makes the write
 *     idempotent), so a second tick re-pushes nothing without a second id mechanism.
 * `notifyOk` is the SAME one gate the code-red push uses; it is never silent about a
 * skipped push. REPORT-and-continue: a push that cannot be delivered never stops the pass or the timer.
 *
 * @param {{overdueEscalations: object[], notifier: object|null, notifyOk: boolean, logger: object}} input
 */
async function deliverOverdueEscalations({ overdueEscalations, notifier, notifyOk, logger }) {
  if (!overdueEscalations.length) return;
  if (!notifyOk) {
    logger.warn(`[landing-fix-sessions] ${overdueEscalations.length} quarantine overdue escalation(s) recorded; the owner push is off (LAND_CODE_RED_NOTIFY)`);
  } else if (notifier && typeof notifier.overdue === 'function') {
    try {
      await notifier.overdue(overdueEscalations);
    } catch (error) {
      // REPORT: the push is best-effort; the escalation records on disk are the durable half.
      logger.warn(`[landing-fix-sessions] quarantine-overdue push failed: ${codeRed.messageOf(error)}`);
    }
  } else if (notifier && typeof notifier.escalated === 'function') {
    try {
      // The notifier a caller injected without the dedicated delivery (a bare `{codeRed, escalated}`
      // stub) still gets the escalation — an overdue entry is never dropped for a missing method.
      await notifier.escalated(overdueEscalations, S.OVERDUE_REASON);
    } catch (error) {
      // REPORT: as above — the records on disk are the durable half.
      logger.warn(`[landing-fix-sessions] quarantine-overdue push failed: ${codeRed.messageOf(error)}`);
    }
  } else {
    logger.warn('[landing-fix-sessions] no escalation notifier wired; the quarantine-overdue push was skipped');
  }
}

/**
 * The release-close fence predicate — `true` only once the request is provably in the world
 * the ledger read at V describes. A `verifierTip` request passes ONLY when V STRICTLY descends from the tip
 * (a commit is its own ancestor, so `tip === V` is NOT proof) AND its quarantine is PROVEN in V (
 * `S.fixLanded.quarantineLandedIn`: the `quarantineJobId` job landed inside V, OR a ledger row is active at
 * `verifierTip` — `readActiveAt`). A no-tip request is decided WITHOUT git — `overdue` and
 * `quarantine_ledger` pass iff V's committer time is later than `createdAt`; a destination-quarantine
 * <dest>` row keeps the guard and releases on its OWN ledger.
 */
function releaseFenceProbe(runGit, repoRoot, root, validatedTip, tipCommittedAt, readActiveAt) {
  const validated = codeRed.stringOf(validatedTip);
  const ancestor = (a, b) => isAncestor(runGit, repoRoot, a, b);
  return async function fencePassed(request) {
    const tip = codeRed.stringOf(request && request.verifierTip);
    if (tip) {
      // Strictly-descended ONLY (tip === V is the pre-landing window) AND the quarantine landed in V.
      if (!validated || tip === validated) return false;
      if (!(await isAncestorMemo(tip, validated, ancestor))) return false;
      return S.fixLanded.quarantineLandedIn(root, request, validated, { isAncestor: ancestor, readActiveAt });
    }
    const reason = codeRed.stringOf(request && request.reason);
    // A destination-ledger `overdue` row defers to `overdueReleasedFromReadLedger` (its at-V coverage); every other `overdue` row releases only once V post-dates it — a fresh entry is on main, not yet in V.
    if (reason === 'overdue' && isDestLedgerPath(codeRed.stringOf(request.evidence && request.evidence.ledger))) return false;
    if (reason !== 'overdue' && reason !== 'quarantine_ledger') return false;
    const committedAtMs = typeof tipCommittedAt === 'function' ? await tipCommittedAt() : Number.NaN;
    const createdMs = Date.parse(codeRed.stringOf(request && request.createdAt));
    return Number.isFinite(committedAtMs) && Number.isFinite(createdMs) && committedAtMs > createdMs;
  };
}

/**
 * Does release-closing this request owe a `git merge-base --is-ancestor` probe — the ONLY
 * thing AUTO_CLOSE_MAX bounds? A request with NO `verifierTip` can never pass a tip probe: probing it forks
 * git for an already-false answer AND spends a probe. Live, no-tip requests sorted
 * ahead and broke every pass after a few closes, starving the closable ones. The probe is owed ONLY by a request
 * with a `verifierTip`; every no-tip shape is decided WITHOUT git and spends no budget.
 */
function needsFenceProbe(request) {
  return Boolean(codeRed.stringOf(request && request.verifierTip));
}

// The at-V ledger read (`lib/landing/fix-landed.js#quarantineReaderAt`, reached
// as `S.fixLanded`) moved out of THIS file, which sits at its lint/file-size.config.json ceiling; the
// landed-fix pass hands the same reader to `fix-request.js#closeFixRequest` (one rule, one place).
/** The landed-fix pass's args — it notices a fix ALREADY on the validated tip BEFORE the plan; extracted so `tick` fits its budget. */
function landedPassDeps(root, repoRoot, runGit, fence, nowMs, logger, cache) {
  return {
    repoRoot, runGit, validatedTip: fence.validated, nowMs, logger, cache,
    isAncestor: (a, b) => isAncestor(runGit, repoRoot, a, b),
    readActiveAt: S.fixLanded.quarantineReaderAt(root, repoRoot, runGit),
  };
}

/** Everything `closeReleasedQuarantineRequests` needs, built from the tick's own facts (module level). */
function releasedCloseDeps(root, repoRoot, runGit, validatedTip, nowMs, logger, readActiveAtTarget = null) {
  // V's committer instant (ms), read at most ONCE per pass; `NaN` — "not passed" — if git
  // cannot answer (`git show -s --format=%cI <V>`).
  let committedAt;
  const tipCommittedAt = () => {
    if (committedAt === undefined) {
      committedAt = Promise.resolve()
        .then(() => runGit(['--no-optional-locks', 'show', '-s', '--format=%cI', validatedTip], { cwd: repoRoot }))
        .then((out) => Date.parse(String(out).trim()))
        .catch(() => Number.NaN); // expected: a revision git cannot answer names no instant — "not passed"
    }
    return committedAt;
  };
  return {
    validatedTip,
    nowMs,
    logger,
    tipCommittedAt,
    fencePassed: releaseFenceProbe(runGit, repoRoot, root, validatedTip, tipCommittedAt, S.fixLanded.quarantineReaderAt(root, repoRoot, runGit)),
    readActiveAt: S.fixLanded.quarantineReaderAt(root, repoRoot, runGit),
    // The LANDING TARGET read (`fix-landed.js#quarantineReaderAtTarget`), handed down by
    // the tick (`liveLedgerReaderFactory`'s ONE reader — `02-is-ancestor.js`), never built here: a second
    // reader would re-resolve the landing policy on every pass. `null` (an older caller, a unit test) simply
    // leaves the alarm path off, so nothing about the other shapes changes.
    readActiveAtTarget,
  };
}

/**
 * Retire a `quarantine_fix` request once the quarantine it was written
 * for is OVER — every unit's ledger entry is gone from main's ledgers at V (released) or has expired —
 * AND the fence has passed the request (`releaseFenceProbe`). The fence advancing on the request's own
 * `verifierTip` is the OPPOSITE fact (the entry LANDED), so `closeAdvancedRequests` never closes these
 * — THIS is their one close path, non-claiming (`reason: 'released'`), so `closeFixRequest` writes it
 * byte-for-byte and reads no verdict. A unit is ACTIVE while a ledger row names its file (and, for a
 * whole-file unit with no cases, any case; otherwise the very case).
 *
 * WHY the guards: a `quarantine_fix` is WRITTEN BEFORE its `land-quarantine/<id>-*` job merges, so
 * in that window the ledgers name NO entry and "no active entry" proves nothing — only a request the fence
 * has PASSED sits in the world the read describes. The rule exempts `overdue`, exempts
 * `quarantine_ledger`, exempts a destination-quarantine row (its ledger is read at V
 * as a DESTINATION ledger — `fix-request.js#destQuarantineReleasedFromReadLedger`); every other no-tip
 * shape stays open. Only a `verifierTip` request SPENDS the budget:
 * an exhausted AUTO_CLOSE_MAX SKIPS further probe-needing requests (`continue`) while still closing the
 * exempt ones — the old `break` starved them.
 *
 * The entries are read AT V (`readActiveAt`), never from the working checkout; a read
 * that FAILED or found NO ledger proves nothing. A closed request is marked IN PLACE (`request.closed`) so
 * this pass's plan skips it. Module-level, so `createFixSessionTick` keeps its own-line budget.
 *
 * An overdue ALARM is decided AT THE LANDING TARGET instead (`readActiveAtTarget`) — see
 * the loop below and `fix-request.js#overdueAlarmReleasedAtTarget` — and it is closed
 * `row_absent_at_target` with the read's own `checked` evidence (`fix-request.js#alarmReleaseCheck`), never
 * the generic `released`. Every other request keeps the `released` close, byte for byte.
 * @param {string} root the landing root
 * @param {object[]} requests
 * @param {{validatedTip?: string, nowMs?: Function, logger?: object, fencePassed?: Function,
 *   tipCommittedAt?: Function, readActiveAt?: Function, readActiveAtTarget?: Function}} deps
 * @returns {Promise<string[]>} the ids closed here
 */
async function closeReleasedQuarantineRequests(root, requests, { validatedTip = '', nowMs = Date.now, logger = console, fencePassed = null, tipCommittedAt = null, readActiveAt = null, readActiveAtTarget = null } = {}) {
  const open = (Array.isArray(requests) ? requests : [])
    .filter((request) => request && request.id && !request.closed && request.kind === QUARANTINE_FIX_KIND);
  const V = codeRed.stringOf(validatedTip);
  if (!open.length || !V || typeof readActiveAt !== 'function') return [];
  // V's committer instant (ms) — the SAME memoised fact `releaseFenceProbe` reads, resolved
  // only for a request that reaches a release decision.
  const committedAtMs = () => (typeof tipCommittedAt === 'function' ? tipCommittedAt() : Number.NaN);
  const atMs = Number(nowMs());
  const at = new Date(Number.isFinite(atMs) ? atMs : Date.now());
  // The LANDING TARGET read, taken at most ONCE per pass and ONLY when an overdue alarm is
  // in the list (every other shape is decided by V, below) — so an alarm's release costs no fence pass and
  // nothing else pays for a read it does not use. A read that throws leaves `atTarget` null: the alarm path
  // then closes nothing (fail closed).
  let atTarget = null;
  if (typeof readActiveAtTarget === 'function' && open.some((request) => S.fixRequest.isOverdueAlarm(request))) {
    try {
      atTarget = await readActiveAtTarget();
    } catch (error) {
      // REPORT: an at-target read that throws proves nothing — `atTarget` stays null and every alarm stays open.
      logger.warn(`[landing-fix-sessions] quarantine ledgers not read at the landing target for release-close: ${codeRed.messageOf(error)}`);
      atTarget = null;
    }
  }
  let read;
  try {
    read = await readActiveAt(V);
  } catch (error) {
    // REPORT: an unreadable ledger loses this pass, never the record — the next pass retries it.
    logger.warn(`[landing-fix-sessions] quarantine ledgers not read at ${V} for release-close: ${codeRed.messageOf(error)}`);
    return [];
  }
  // No ledger found, or a ledger this build could not read, proves no release: keep every request open.
  if (!read || read.known !== true) return [];
  const active = Array.isArray(read.active) ? read.active : [];
  const stillQuarantined = (request) => {
    const units = Array.isArray(request.units) ? request.units : [];
    if (!units.length) return true; // a request naming nothing is never called released
    return units.some((unit) => unit && active.some((row) => row && row.repoFile === unit.file
      && (!Array.isArray(unit.cases) || !unit.cases.length || unit.cases.map(String).includes(String(row.test)))));
  };
  const closed = [];
  let probes = 0;
  for (const request of open) {
    // An overdue ALARM is decided AT THE LANDING TARGET — never at V, never in the working
    // tree. A row released from the target is released BY DEFINITION (an overdue alarm claims no fix), and the
    // reconcile mints its alarms from that SAME read (`readLive`), so this can never race it into a
    // close/reopen loop. The target read is the alarm's ONLY authority: a row the target still names KEEPS it
    // open (`continue` — never fall through to the fence probe, which would release a still-quarantined unit),
    // and a read this pass could not complete (`atTarget` null/unknown) closes nothing. The close NAMES the
    // stale write (`row_absent_at_target`) and carries what proved it (`checked`); a read that cannot name its
    // own ref cannot be recorded, so such an alarm is left open rather than closed without evidence.
    let alarmCheck = null;
    if (S.fixRequest.isOverdueAlarm(request)) {
      alarmCheck = S.fixRequest.alarmReleaseCheck(atTarget);
      if (!alarmCheck || !S.fixRequest.overdueAlarmReleasedAtTarget(request, atTarget)) continue;
    } else {
      if (stillQuarantined(request)) continue;
      if (typeof fencePassed !== 'function') continue; // No predicate ⇒ never release-closed
      // Only a `verifierTip` request forks git, so only it spends the AUTO_CLOSE_MAX budget. An exhausted
      // budget SKIPS further probe-needing requests (`continue`) — never `break`, which starved the no-tip ones.
      if (needsFenceProbe(request)) {
        if (probes >= AUTO_CLOSE_MAX) continue;
        probes += 1;
      }
      let passed = S.fixRequest.overdueReleasedFromReadLedger(request, read, await committedAtMs()); // a destination ledger read at V
      // A destination-quarantine row is released on its OWN ledger, covered at V.
      if (!passed) passed = S.fixRequest.destQuarantineReleasedFromReadLedger(request, read, await committedAtMs());
      try {
        if (!passed) passed = await fencePassed(request);
      } catch (error) {
        // REPORT: the safe direction is "not passed" — the next pass retries the probe.
        logger.warn(`[landing-fix-sessions] release-close fence probe for ${request.id} failed: ${codeRed.messageOf(error)}`);
        continue;
      }
      if (!passed) continue;
    }
    try {
      // An alarm names its own close (`row_absent_at_target`) and records the check; every other shape
      // keeps the byte-for-byte `released` close it has always had.
      const result = await S.fixRequest.closeFixRequest(root, codeRed.stringOf(request.id), alarmCheck
        ? { reason: S.fixRequest.ALARM_RELEASED_REASON, by: 'landing-fix-sessions', at: at.toISOString(), checked: alarmCheck }
        : { reason: 'released', by: 'landing-fix-sessions', at: at.toISOString() });
      // `released` claims no fix, so it is written byte-for-byte and can never be `claimed`.
      if (!result || result.code !== 'closed') continue;
      request.closed = result.closed;
      closed.push(codeRed.stringOf(request.id));
    } catch (error) {
      // REPORT: one request's close must never stop the pass or the timer; the next pass retries it.
      logger.warn(`[landing-fix-sessions] release-close ${request.id} failed: ${codeRed.messageOf(error)}`);
    }
  }
  return closed;
}

/** The tick's ONE claim read: `readClaimFacts` with this tick's own session-liveness lambda bound in. */
function readClaimFactsForPass(root, { deps, ledgerRowFor, nowMs, logger }) {
  return fixerSpawnGuard.readClaimFacts(root, {
    liveness: (sessionId) => fixerLiveness(deps, ledgerRowFor, sessionId), nowMs, logger,
  });
}

exports.isAncestor = isAncestor;
exports.isAncestorMemo = isAncestorMemo;
exports._resetAncestryMemoForTests = _resetAncestryMemoForTests;
exports._ancestryMemoSizeForTests = _ancestryMemoSizeForTests;
exports.utcDayOf = utcDayOf;
exports.spawnsTodayOf = spawnsTodayOf;
exports.lastSpawnAtOf = lastSpawnAtOf;
exports.fixerLiveness = fixerLiveness;
exports.idlePassesFor = idlePassesFor;
exports.idleNudgesFor = idleNudgesFor;
exports.nudgeIdleFixer = nudgeIdleFixer;
exports.plannerFacts = plannerFacts;
exports.reportCapDefer = reportCapDefer;
exports.deliverOverdueEscalations = deliverOverdueEscalations;
exports.releaseFenceProbe = releaseFenceProbe;
exports.needsFenceProbe = needsFenceProbe;
exports.landedPassDeps = landedPassDeps;
exports.releasedCloseDeps = releasedCloseDeps;
exports.closeReleasedQuarantineRequests = closeReleasedQuarantineRequests;
exports.readClaimFactsForPass = readClaimFactsForPass;
