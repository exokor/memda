'use strict';
// THE ENDED-SESSION FINALIZER (the fix for duplicate and stale red-fixer sessions) —
// the half of "the attempt ended" that CLOSES THE SESSION. It lives in its own module (rather than in
// `lib/landing-fix-sessions/parts/02-is-ancestor.js`) because that part sits at its
// `lint/file-size.config.json` ceiling, and this module owns no state of the part's: every dependency
// (`deps`, the ledger row reader, `ownJobs`, `claimEndedAttempt`, the clock, the logger and the
// notifier) is handed in by the tick.
//
// ASYNC ONLY: this is CTM main-thread code (`bin/main-thread-lint.js` scans `lib/**`), and the writes
// below go through the injected effects/ledger — this module opens no file of its own.
const codeRed = require('../landing-fix-sessions/parts/01-code-red');
const fixRequest = require('./fix-request');
const oneOff = require('../oneoff/constants');

/**
 * THE ENDED-SESSION FINALIZER — the missing second half of "the attempt
 * ended".
 *
 * THE DEFECT. `endAttempt` settles the REQUEST (it writes the attempt record and deletes the `fixer`
 * stamp) and asks the one-off reaper to close the SESSION by moving its ledger row `running → ending`
 * (`deps.ledger.beginEnd`, `lib/oneoff/ledger.js:299`). Two live rows prove the session is not always
 * closed by that path:
 *
 *   * a stale session (`aaaa1111…`) is STILL `running`
 *     long after its attempt was settled `failed/budget` — the reaper's coupling
 *     (`lib/oneoff/reaper.js#endOnWorkItemClose`) only ends a `running` row once the work ITEM is
 *     `closed`, which this open request never was, and the 24 h `hard_cap` had not elapsed. Nothing
 *     moved the row to `ending`, so `terminalizeEnding` never dispositioned it and `closeSessionNow`
 *     never closed the session — pid <pid> ran on.
 *   * another stale session (`cccc3333…`) reached `landed`
 *     (`work_item_closed`) with `reaped_at: null` — the release step never completed and the pid ran on.
 *
 * THE FIX. The durable CLAIM names the session even after the `fixer` stamp is gone, so the tick can
 * FINALIZE it: `endClaimSession` drives the session's ledger row to `ending` through the SAME reaper path
 * (`beginEnd`), or — for a session the ledger has no row for — closes it through the one owner close
 * (`deps.closeSession`). `closeExpiredClaimSessions` calls it ONCE per expired claim, then, after the
 * bounded `FIXER_CLOSE_GRACE_MS`, escalates ONCE if the session is still not observed gone. NOTHING here
 * kills or signals a process; the reaper owns the close, exactly as for `budget`/`idle`.
 *
 * A TERMINAL-but-UNREAPED row is NOT "already closed". Row
 * `<session-id>` was `landed` with `reaped_at: null` and its session (pid <pid>) lived long past its settlement —
 * the incident itself. "Already closed" now requires the row to be REAPED (`state === 'reaped'` or a
 * non-null `reaped_at`, the field `lib/oneoff/ledger.js#markReaped` writes); a terminal row with no reap
 * falls through to the direct owner close, because `beginEnd` REFUSES a terminal row
 * (`lib/oneoff/ledger.js:320`: `oneoff_transition_invalid`) so the reaper path can never move it.
 */
async function endClaimSession(sessionId, { deps, logger }) {
  const ledger = deps.ledger;
  let row = null;
  if (ledger && typeof ledger.bySession === 'function') {
    try {
      row = ledger.bySession(sessionId) || null;
    } catch (error) {
      // REPORT: an unreadable ledger falls back to the direct close below.
      logger.warn(`[landing-fix-sessions] ledger lookup for ${sessionId} failed: ${codeRed.messageOf(error)}`);
    }
  }
  let terminalUnreaped = false;
  if (row) {
    const state = codeRed.stringOf(row.state);
    // REAPED is the only "already closed": `markReaped` released the worktree/branch and evidently
    // observed the session gone. A row that is still LIVE (`spawning`/`running`/`ending`) is moved to
    // `ending` through the ONE reaper path — idempotent, as `budget`/`idle` use it.
    if (isReapedRow(row, state)) return { closed: 'already', rowId: codeRed.stringOf(row.id) };
    terminalUnreaped = oneOff.ONEOFF_TERMINAL_STATES.includes(state);
    if (!terminalUnreaped && ledger && typeof ledger.beginEnd === 'function') {
      try {
        ledger.beginEnd(row.id, { why: 'expired' });
        logger.warn(`[landing-fix-sessions] fixer session ${sessionId} (row ${row.id}) moved to ending why:'expired'; the reaper closes it (nothing is signalled)`);
        return { closed: 'reaper', rowId: codeRed.stringOf(row.id) };
      } catch (error) {
        // REPORT: a row that could not be moved is retried next pass; the fallback below still runs.
        logger.warn(`[landing-fix-sessions] fixer row ${row.id} could not be moved to ending: ${codeRed.messageOf(error)}`);
      }
    }
  }
  if (typeof deps.closeSession === 'function') {
    try {
      // No ledger row (a fixer whose ledger could not be built), OR a
      // TERMINAL-but-UNREAPED row the reaper path cannot move (`beginEnd` throws on a terminal row — see
      // above): the one owner close, exactly as `endAttempt` does. This is the <request-id>
      // shape — nothing else would have closed it.
      await deps.closeSession(sessionId, { source: 'landing-fixer' });
      const how = terminalUnreaped ? `terminal-but-unreaped ledger row ${codeRed.stringOf(row.id)}` : 'no ledger row';
      logger.warn(`[landing-fix-sessions] fixer session ${sessionId} closed directly (${how})`);
      return { closed: terminalUnreaped ? 'direct-unreaped' : 'direct', rowId: row ? codeRed.stringOf(row.id) : '' };
    } catch (error) {
      logger.warn(`[landing-fix-sessions] closeSession ${sessionId} failed: ${codeRed.messageOf(error)}`);
      return { closed: 'failed', rowId: row ? codeRed.stringOf(row.id) : '' };
    }
  }
  logger.warn(`[landing-fix-sessions] no ledger row and no closeSession for ${sessionId}; the expired fixer session was left open`);
  return { closed: 'none', rowId: '' };
}

/**
 * Is this one-off ledger row REAPED? `markReaped`
 * (`lib/oneoff/ledger.js`) sets `state = 'reaped'` AND `reaped_at`; either is the durable positive that
 * the row's resources are gone and its session observed closed. A terminal state
 * (`landed`/`superseded`/`dropped`/`escalated`) is NOT this — a terminal row can sit unreaped for ever
 * (the incident row `<session-id>`, `landed`, `reaped_at: null`), which is exactly what let a
 * fixer session outlive its attempt. Module-level so the two callers (`endClaimSession`, `endAttempt`)
 * share ONE rule and neither counts against the tick's own-line budget.
 */
function isReapedRow(row, state) {
  return state === 'reaped' || (row.reaped_at !== null && row.reaped_at !== undefined);
}

/**
 * Finalize every session an EXPIRED claim hands off. `readClaimFacts`
 * returns each expired claim on every pass (the claim stays on disk, marked `expiredAt`), so this is
 * where the bounded wait lives: the session's end is requested ONCE, and `FIXER_CLOSE_GRACE_MS` later the
 * owner is told ONCE if it is still not gone. Module-level, so `createFixSessionTick` keeps its budget.
 *
 * @param {{expiredClaims: object[], requests: object[], deps: object, notifier: object|null,
 *          notifyOk: boolean, logger: object, nowMs: Function, state: object,
 *          skipSessionIds?: Set<string>|null}} input
 * @returns {Promise<string[]>} the request ids this step acted on
 */
async function closeExpiredClaimSessions({
  expiredClaims, requests, deps, notifier, notifyOk, logger, nowMs, state, skipSessionIds = null,
}) {
  const claims = Array.isArray(expiredClaims) ? expiredClaims : [];
  if (!claims.length) return [];
  const byId = new Map(
    (Array.isArray(requests) ? requests : []).map((request) => [codeRed.stringOf(request && request.id), request]),
  );
  const acted = [];
  for (const claim of claims) {
    const sessionId = codeRed.stringOf(claim && claim.sessionId);
    const ids = (claim && Array.isArray(claim.requests) ? claim.requests : []).map(codeRed.stringOf).filter(Boolean);
    if (!sessionId) { acted.push(...ids); continue; }
    // A session `plan.end` already ended THIS pass (the still-stamped `why:'expired'` attempt) is not
    // ended twice: `endAttempt` is the one path that closes it.
    if (skipSessionIds && skipSessionIds.has(sessionId)) continue;
    const first = state.claimClose.get(sessionId);
    if (first === undefined) {
      state.claimClose.set(sessionId, nowMs());
      await endClaimSession(sessionId, { deps, logger });
      acted.push(...ids);
      continue;
    }
    if (state.claimCloseEscalated.has(sessionId)) continue;
    if (nowMs() - first < codeRed.FIXER_CLOSE_GRACE_MS) continue;
    state.claimCloseEscalated.add(sessionId);
    const minutes = Math.round((nowMs() - first) / 60000);
    logger.warn(`[landing-fix-sessions] fixer session ${sessionId} still not observed gone ${minutes} min after its claim expired; escalating (nothing is signalled)`);
    const escalatedRequests = ids.map((id) => byId.get(id)).filter(Boolean);
    if (notifyOk && escalatedRequests.length && notifier && typeof notifier.escalated === 'function') {
      try {
        await notifier.escalated(escalatedRequests, 'expired_session_open');
      } catch (error) {
        // REPORT: the push is best-effort; the warn line above and the claim's on-disk `expiredAt` are the
        // durable record.
        logger.warn(`[landing-fix-sessions] expired-session escalation push failed: ${codeRed.messageOf(error)}`);
      }
    }
  }
  return acted;
}

/**
 * THE TICK'S STEP 2b: finalize the SESSIONS the EXPIRED claims handed
 * off. `endAttempt` only closes a session whose `fixer` stamp is still present; an attempt already
 * settled (or superseded) has no stamp, so its session otherwise outlives it — the failure
 * (a pid ran on long after its attempt settled `ok`). The session `plan.end` ended THIS pass (the
 * still-stamped `why:'expired'` attempt) is skipped: `endAttempt` is the one path that closes it. Nothing
 * is killed or signalled. Module-level so `tick` keeps its own-line budget.
 */
function finalizeExpiredClaims({ claimFacts, plan, requests, deps, notifier, notifyOk, logger, nowMs, state }) {
  const expiredClaims = claimFacts && Array.isArray(claimFacts.expiredClaims) ? claimFacts.expiredClaims : [];
  if (!expiredClaims.length) return [];
  const ended = plan && plan.end ? codeRed.stringOf(plan.end.sessionId) : '';
  return closeExpiredClaimSessions({
    expiredClaims, requests, deps, notifier, notifyOk, logger, nowMs, state,
    skipSessionIds: ended ? new Set([ended]) : null,
  });
}

/**
 * The attempt has ENDED — settle every request that carries its stamp. The rule decides
 * WHICH outcome: `'ok'` for a close on disk, `'awaiting'` for a claim the verifier has not proven yet
 * (the request stays OPEN and is NOT re-dispatched), and `'failed'` — with the end reason — otherwise.
 *
 * The session is the ONE-OFF REAPER's to close now. The fixer only moves
 * the attempt to `ending` with its own why (`gone`/`budget`/`idle`/`expired`); the reaper closes the
 * session (`oneoff_<state>`, gate-checked) and then releases the worktree and the branch — one closer for
 * every one-off, never a second close path. A session with NO ledger row (a fixer spawned before
 * the ledger existed, or a fixer whose ledger could not be built) keeps the old direct close here, so an
 * attempt can never be left open because the ledger was missing.
 *
 * The SAME hole as `endClaimSession`. The reaper seam is tried FIRST, but
 * `beginEnd` REFUSES any non-live row (`lib/oneoff/ledger.js:320` `oneoff_transition_invalid`), so a
 * TERMINAL-but-UNREAPED row (`landed`, `reaped_at: null` — the <request-id> / `<session-id>`
 * shape whose fixer lived far past it) throws here; before this the catch only warned and NOTHING closed
 * the session. The fall-through below closes it directly through the ONE owner close, exactly as the
 * no-row branch does. A REAPED row is already closed, so neither path runs for it.
 *
 * The tick's own readers (`ledgerRowFor`, `ownJobs`, `claimEndedAttempt`, `isoNow`) are handed IN: they
 * are closures over this process's effects and clock, and this module owns none of that.
 * @returns {Promise<string[]>} the request ids stamped
 */
async function endFixerAttempt({
  root, requests, end, deps, logger, ledgerRowFor, ownJobs, claimEndedAttempt, applyAttemptLocally, isoNow,
}) {
  const sessionId = end.sessionId;
  const row = ledgerRowFor(sessionId);
  let moved = false;
  if (row && !isReapedRow(row, codeRed.stringOf(row.state))) {
    try {
      deps.ledger.beginEnd(row.id, { why: codeRed.stringOf(end.why) });
      moved = true;
    } catch (error) {
      // REPORT: a row that could not be moved (terminal, or a write failure) falls through to the
      // direct close below — a terminal-but-unreaped row must never leave its session open.
      logger.warn(`[landing-fix-sessions] attempt ${row.id} could not be moved to ending: ${codeRed.messageOf(error)}`);
    }
  }
  if (!moved && !(row && isReapedRow(row, codeRed.stringOf(row.state)))) {
    if (typeof deps.closeSession === 'function') {
      try {
        // The LANDING pass names itself as the accepted-close source (reason/ledger unchanged).
        await deps.closeSession(sessionId, { source: 'landing-fixer' });
      } catch (error) {
        // REPORT: a session that could not be closed is a leaked slot, not a lost attempt — the records
        // below are still written, or the next pass would try to end the same attempt again.
        logger.warn(`[landing-fix-sessions] closeSession ${sessionId} failed: ${codeRed.messageOf(error)}`);
      }
    } else {
      logger.warn('[landing-fix-sessions] no closeSession effect wired; the ended fixer session was left open');
    }
  }
  const stamped = [];
  // ONE read of the commit this attempt landed — what a claiming close is proven against.
  const { commit: fixCommit } = await ownJobs(root, sessionId);
  for (const request of Array.isArray(requests) ? requests : []) {
    const stamp = request && request.fixer;
    if (!stamp || codeRed.stringOf(stamp.sessionId) !== sessionId) continue;
    // `ok` means "the call was processed", never "the request is closed". The old
    // `request.closed ? 'ok' : 'failed'` reported 'failed' for a fixer that only awaits a verdict.
    const { outcome } = await claimEndedAttempt(root, request, { fixCommit, at: isoNow() });
    const entry = {
      sessionId, attempt: stamp.attempt, at: isoNow(), outcome, why: outcome === 'failed' ? codeRed.stringOf(end.why) : '',
    };
    try {
      await fixRequest.recordAttempt(root, codeRed.stringOf(request.id), entry);
      applyAttemptLocally(request, entry);
      stamped.push(codeRed.stringOf(request.id));
    } catch (error) {
      // REPORT: one unwritable record must not stop the others; the next pass retries the end.
      logger.warn(`[landing-fix-sessions] attempt ${outcome} on ${request.id} not recorded: ${codeRed.messageOf(error)}`);
    }
  }
  return stamped;
}

module.exports = {
  endClaimSession,
  isReapedRow,
  closeExpiredClaimSessions,
  finalizeExpiredClaims,
  endFixerAttempt,
};
