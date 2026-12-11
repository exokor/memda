'use strict';

// `lib/oneoff/ladder.js`: the UNBLOCK LADDER — what CTM does with a running one-off attempt
// that has made no progress for ONEOFF_NO_PROGRESS_MS (20 min).
//
// WHY A LADDER AND NOT A DEADLINE: a running attempt may be half way and stuck, and closing
// it for age would throw that work away. So a running attempt is never ended for age — CTM first tries
// to UNBLOCK it, keyed on the session's observed state (the status-ledger
// verdict plus the attempt's hook facts, lib/oneoff/hook-facts.js), and only when every rung for that
// state has been tried does the attempt end — `dropped/stuck:<last rung>` — through its own
// disposition/release path (lib/oneoff/reaper.js#terminalizeEnding), so its commits are archived, its
// transcript stays resumable and a dirty tree is never destroyed.
//
// THE RUNGS (in order):
//   loop_stop        ≥ ONEOFF_REPEAT_FAIL_LIMIT identical (tool, inputDigest, errorDigest) failures →
//                    end `dropped/loop:<tool>` at once (reason names the tool; the error digest rides
//                    the ladder's own log). Wins over everything.
//   approval_ai      the verdict is `needs_you`/`waiting:approval`: record the rung and wait one more
//                    full no-progress window for the EXISTING approver (the AI fallback runs on its own
//                    path; the queue permission policy is not applied here).
//   approval_owner   still pending after that window → ONE owner card, then wait for ever (only the
//                    24 h hard cap ends an attempt that is waiting on the owner).
//   question_answer  the verdict is `needs_you`/`waiting:choice`: one nudge with the queue's own answer.
//   question_owner   a SECOND question in the same episode (the verdict's wait is newer than the nudge)
//                    → ONE owner card.
//   provider_wait    a StopFailure newer than the last progress: wait ONEOFF_PROVIDER_BACKOFF_MS
//                    (5, 15, 45, 60 min, then hourly). A provider wait NEVER ends an attempt.
//   provider_resume  the wait elapsed → ONE resume nudge ("Continue your task.") to the SAME session,
//                    then the next wait in the backoff ladder.
//   stalled          the existing stalled-turn auto-nudge (server/parts/19-mark-server.js) acts first;
//                    CTM records the rung and treats the attempt as idle on the next window.
//   idle_nudge       idle (or any other state): ONE nudge — "Continue your task. If something blocks
//                    you, say what in one line."
//   end_stuck        another full no-progress window after that nudge was DELIVERED → end
//                    `dropped/stuck:idle_nudge`.
//
// ONCE PER EPISODE. Every rung fires at most once per no-progress episode, recorded in the attempt's
// `ladder_json`; any new progress starts a new episode and clears the record. A nudge that the
// guard REFUSES is not consumed — it is recorded as `skipped:<why>` and retried on the next tick, so
// nothing is ever typed over the owner and no rung is silently burnt.
//
// NO LLM IN THE LOOP. The only outward signals are the ladder's own nudges TO the one-off
// session (through the same guarded submit path every automated prompt uses) and the once-per-kind
// owner card through the existing notifier. No program_events row, no EM wake, no lane.

const { ONEOFF_NO_PROGRESS_MS, ONEOFF_REPEAT_FAIL_LIMIT, ONEOFF_PROVIDER_BACKOFF_MS } = require('./constants');

/** The queue answer to a question, verbatim. */
const QUESTION_NUDGE_TEXT = 'Use your best judgment within your brief. If you cannot continue, write what blocks you in one line and stop.';
/** The idle nudge, verbatim. */
const IDLE_NUDGE_TEXT = 'Continue your task. If something blocks you, say what in one line.';
/** The provider-resume nudge, verbatim. */
const PROVIDER_RESUME_TEXT = 'Continue your task.';

/** The ladder's own log is a bounded ring: the durable record is the ledger row's own reason. */
const LOG_MAX = 8;

/** The ladder's card kinds (one card per kind per episode, the "once per attempt"). */
const CARD_KINDS = Object.freeze({ approval_owner: 'approval', question_owner: 'question' });

function stringOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

function intOf(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : fallback;
}

/** The backoff for the n-th provider wait (the last entry repeats — "then hourly"). */
function providerBackoffAt(index) {
  const list = ONEOFF_PROVIDER_BACKOFF_MS;
  const i = Math.max(0, Math.min(intOf(index, 0), list.length - 1));
  return list[i];
}

/**
 * The loop rung: the newest group of identical failures in the ring, when it holds
 * ONEOFF_REPEAT_FAIL_LIMIT members. PURE.
 * @returns {{tool: string, errorDigest: string, count: number}|null}
 */
function repeatedFailureOf(hookFailures) {
  const failures = hookFailures && Array.isArray(hookFailures.failures) ? hookFailures.failures : [];
  if (failures.length < ONEOFF_REPEAT_FAIL_LIMIT) return null;
  const groups = new Map();
  for (const failure of failures) {
    if (!failure) continue;
    const key = `${stringOf(failure.tool)}|${stringOf(failure.inputDigest)}|${stringOf(failure.errorDigest)}`;
    const entry = groups.get(key) || { tool: stringOf(failure.tool), errorDigest: stringOf(failure.errorDigest), count: 0, at: 0 };
    entry.count += 1;
    entry.at = Math.max(entry.at, intOf(failure.at, 0));
    groups.set(key, entry);
  }
  let worst = null;
  for (const entry of groups.values()) {
    if (entry.count < ONEOFF_REPEAT_FAIL_LIMIT) continue;
    if (!worst || entry.at > worst.at) worst = entry;
  }
  if (!worst) return null;
  return { tool: worst.tool, errorDigest: worst.errorDigest, count: worst.count };
}

function firedAt(ladder, rung) {
  const fires = ladder && ladder.fires && typeof ladder.fires === 'object' ? ladder.fires : {};
  const value = Number(fires[rung]);
  return Number.isFinite(value) ? value : null;
}

/**
 * The DECISION TABLE — PURE. Given the attempt row, the session's status-ledger verdict, the
 * attempt's ladder record and its hook facts, answer what (if anything) is due now.
 *
 * @param {{row?: object, verdict?: object|null, ladder?: object, hookFailures?: object|null, now?: number}} args
 * @returns {{rung: string, text?: string, kind?: string, tool?: string, wait?: string, untilMs?: number,
 *            nextWaitMs?: number}|null}
 */
function nextRung({ row = {}, verdict = null, ladder = null, hookFailures = null, now = Date.now() } = {}) {
  const at = intOf(now, Date.now());
  const state = ladder && typeof ladder === 'object' ? ladder : {};
  const status = verdict && verdict.status ? stringOf(verdict.status) : '';
  const reason = verdict && verdict.reason ? stringOf(verdict.reason) : '';
  const waitKind = reason.startsWith('waiting:') ? reason.slice('waiting:'.length) : '';

  // (0) the loop rung wins over everything: a session repeating one failing step is not "waiting".
  const repeated = repeatedFailureOf(hookFailures);
  if (repeated) {
    return {
      rung: 'loop_stop',
      tool: repeated.tool,
      errorDigest: repeated.errorDigest,
      text: `Repeated failing tool call ${repeated.tool || '(unknown)'} (error ${repeated.errorDigest || '(unknown)'}) ${repeated.count}×`,
    };
  }

  // (1) waiting on the approver: one window for the existing approver, then ONE owner card.
  if (status === 'needs_you' && waitKind === 'approval') {
    if (state.card && state.card.kind === CARD_KINDS.approval_owner) return { wait: 'owner' };
    const aiAt = firedAt(state, 'approval_ai');
    if (aiAt === null) return { rung: 'approval_ai', wait: 'approver', untilMs: at + ONEOFF_NO_PROGRESS_MS };
    if (at - aiAt < ONEOFF_NO_PROGRESS_MS) return { wait: 'approver', untilMs: aiAt + ONEOFF_NO_PROGRESS_MS };
    return {
      rung: 'approval_owner',
      kind: CARD_KINDS.approval_owner,
      text: `${attemptLabel(row)} has been waiting on your approval and has made no progress for ${Math.round((at - aiAt) / 60_000)} min.`,
    };
  }

  // (2) waiting on a choice: the queue answers once, then the owner is told once.
  if (status === 'needs_you' && waitKind === 'choice') {
    if (state.card && state.card.kind === CARD_KINDS.question_owner) return { wait: 'owner' };
    const askedAt = firedAt(state, 'question_answer');
    if (askedAt === null) return { rung: 'question_answer', text: QUESTION_NUDGE_TEXT };
    // "a second question in the same episode": the session entered a NEW wait after our answer was sent.
    const since = intOf(verdict && verdict.since, 0);
    if (since > askedAt) {
      return {
        rung: 'question_owner',
        kind: CARD_KINDS.question_owner,
        text: `${attemptLabel(row)} asked again after the queue's own answer and made no progress for ${Math.round((at - askedAt) / 60_000)} min.`,
      };
    }
    return { wait: 'answer', untilMs: askedAt + ONEOFF_NO_PROGRESS_MS };
  }

  // (3) the turn ended on a provider error (StopFailure): wait, then resume. Never ends.
  const stop = hookFailures && hookFailures.lastStopFailure ? hookFailures.lastStopFailure : null;
  if (stop && intOf(stop.at, 0) > intOf(state.episodeStartedAt, 0)) {
    const provider = state.provider && typeof state.provider === 'object' ? state.provider : {};
    const resumes = intOf(provider.resumes, 0);
    const untilMs = intOf(provider.untilMs, 0);
    if (!untilMs) return { rung: 'provider_wait', wait: 'provider', untilMs: at + providerBackoffAt(0) };
    if (at < untilMs) return { wait: 'provider', untilMs };
    return { rung: 'provider_resume', text: PROVIDER_RESUME_TEXT, nextWaitMs: providerBackoffAt(resumes) };
  }

  // (4) stalled (mid-turn, no agent evidence): the existing stalled-turn auto-nudge owns this window.
  if (status === 'stalled' && firedAt(state, 'stalled') === null) return { rung: 'stalled', wait: 'stalled' };

  // (5) idle — or any state CTM cannot read: one nudge, then end after another full window.
  const nudgedAt = firedAt(state, 'idle_nudge');
  if (nudgedAt === null) return { rung: 'idle_nudge', text: IDLE_NUDGE_TEXT };
  if (at - nudgedAt >= ONEOFF_NO_PROGRESS_MS) {
    return {
      rung: 'end_stuck',
      text: `${attemptLabel(row)} made no progress for ${Math.round((at - nudgedAt) / 60_000)} min after a nudge.`,
      why: 'stuck:idle_nudge',
    };
  }
  return { wait: 'idle', untilMs: nudgedAt + ONEOFF_NO_PROGRESS_MS };
}

/** The human-facing name of an attempt — never a path, never a machine name. */
function attemptLabel(row = {}) {
  const label = stringOf(row.work_label);
  if (label) return label;
  const kind = stringOf(row.work_kind);
  return kind ? `One-off attempt for ${kind}` : 'A one-off attempt';
}

/** The ladder record on an attempt row, read safe, with the episode rule applied. */
function ladderStateOf(raw, prog, previous = null) {
  let parsed = null;
  const source = previous && typeof previous === 'object' ? previous : null;
  if (source) parsed = source;
  else if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw || '{}');
    } catch {
      // HANDLE: a torn ladder_json is an empty record — the ladder restarts the episode, which is the
      // conservative answer (every rung available again, nothing ended).
      parsed = {};
    }
  } else if (raw && typeof raw === 'object') {
    parsed = raw;
  }
  const state = parsed && typeof parsed === 'object' ? parsed : {};
  const out = {
    episodeStartedAt: intOf(state.episodeStartedAt, 0),
    fires: state.fires && typeof state.fires === 'object' ? { ...state.fires } : {},
    provider: state.provider && typeof state.provider === 'object'
      ? { resumes: intOf(state.provider.resumes, 0), untilMs: intOf(state.provider.untilMs, 0) }
      : { resumes: 0, untilMs: 0 },
    card: state.card && typeof state.card === 'object' ? { ...state.card } : null,
    log: Array.isArray(state.log) ? state.log.slice(-LOG_MAX) : [],
  };
  const start = Math.max(out.episodeStartedAt, intOf(prog && prog.progressAt, 0));
  if (start > out.episodeStartedAt) {
    // "Any new progress resets the episode." Every rung becomes available again.
    out.episodeStartedAt = start;
    out.fires = {};
    out.provider = { resumes: 0, untilMs: 0 };
    out.card = null;
    out.log = [];
  }
  return out;
}

/**
 * The ladder's effects, performed through the injected callbacks. Both answer the SAME shape —
 * `true`/`undefined` when the delivery happened, `{sent: false, why}` when a guard refused it — so a
 * refusal is never mistaken for a delivery.
 */
function wasSent(answer) {
  if (answer === undefined || answer === null) return { sent: true, why: '' };
  if (answer === true) return { sent: true, why: '' };
  if (answer === false) return { sent: false, why: 'refused' };
  if (typeof answer === 'object') {
    const sent = answer.sent === true || answer.ok === true;
    return { sent, why: stringOf(answer.why || answer.reason || 'refused') };
  }
  return { sent: true, why: '' };
}

/**
 * The stateful ladder. PURE decisions, one effect each, and the record written back through
 * `ledger.setLadder` — the ladder owns no store of its own.
 *
 * @param {object} deps
 *   ledger        lib/oneoff/ledger.js — REQUIRED (the record and the end)
 *   effects.nudge(sessionId, text)             guarded submit; `{sent:false, why}` when refused
 *   effects.ownerCard(row, kind, text)         the existing owner notifier, once per kind per episode
 *   readVerdict(sessionId)                     `S._statusLedgerVerdict`-shaped, or null
 *   readHookFacts(sessionId)                   lib/oneoff/hook-facts.js#read
 *   now / logger                               the knobs
 * @returns {{step: (row: object, prog: object) => Promise<{rung: string|null, result: string}>}}
 */
function createLadder({
  ledger = null,
  effects = {},
  readVerdict = null,
  readHookFacts = null,
  now = Date.now,
  logger = console,
} = {}) {
  if (!ledger || typeof ledger.open !== 'function') throw new TypeError('createLadder: a ledger is required');

  function warn(line) {
    if (logger && typeof logger.warn === 'function') logger.warn(line);
  }

  function effect(name) {
    const fn = effects ? effects[name] : null;
    return typeof fn === 'function' ? fn : null;
  }

  function verdictOf(sessionId) {
    if (typeof readVerdict !== 'function' || !sessionId) return null;
    try {
      return readVerdict(sessionId) || null;
    } catch (error) {
      // REPORT: an unreadable verdict is "no observed state" — the ladder then treats the attempt as
      // idle, which nudges (never ends) on the first rung.
      warn(`[oneoff] verdict read for ${sessionId} failed: ${(error && error.message) || error}`);
      return null;
    }
  }

  function hookFactsOf(sessionId) {
    if (typeof readHookFacts !== 'function' || !sessionId) return null;
    try {
      return readHookFacts(sessionId) || null;
    } catch (error) {
      // REPORT: the hook-fact store is in-memory bookkeeping; a failed read is "no hook evidence".
      warn(`[oneoff] hook-fact read for ${sessionId} failed: ${(error && error.message) || error}`);
      return null;
    }
  }

  /**
   * Perform ONE rung. Everything that reaches the outside world goes through an injected effect; a
   * missing effect REFUSES the rung (`skipped:unwired`) rather than faking a delivery, and a refusal
   * is never consumed — the next tick retries it.
   * @returns {Promise<{consumed: boolean, result: string}>}
   */
  async function perform(row, decision, sessionId) {
    const rung = decision.rung;
    if (rung === 'loop_stop' || rung === 'end_stuck') {
      // The ladder does not release anything itself. It moves the attempt to `ending` with
      // the reason the disposition keeps, and its own finalizer archives/removes nothing until the
      // row is terminal (commits archived, dirty tree kept, transcript resumable).
      const why = rung === 'loop_stop' ? `loop:${stringOf(decision.tool)}` : 'stuck:idle_nudge';
      ledger.beginEnd(row.id, { why });
      return { consumed: true, result: rung === 'loop_stop' ? `ended:${why}` : 'ended:stuck:idle_nudge' };
    }
    if (rung === 'approval_ai' || rung === 'provider_wait' || rung === 'stalled') {
      // Recorded only: the wait is derived from the record on the next call (`fires[rung]` /
      // `provider.untilMs`), so no effect is due now.
      return { consumed: true, result: 'recorded' };
    }
    if (rung === 'approval_owner' || rung === 'question_owner') {
      const card = effect('ownerCard');
      if (!card) return { consumed: false, result: 'skipped:card_unwired' };
      const answer = wasSent(await card(row, decision.kind, decision.text));
      return { consumed: answer.sent, result: answer.sent ? 'carded' : `skipped:${answer.why}` };
    }
    // The three nudges: guarded submit to the attempt's OWN session.
    const nudge = effect('nudge');
    if (!nudge) return { consumed: false, result: 'skipped:nudge_unwired' };
    if (!sessionId) return { consumed: false, result: 'skipped:no_session' };
    const answer = wasSent(await nudge(sessionId, decision.text, { rung, row }));
    return { consumed: answer.sent, result: answer.sent ? 'sent' : `skipped:${answer.why}` };
  }

  /**
   * One ladder step for one no-progress attempt. Never throws: a failed rung is REPORTED, recorded as
   * `skipped:<why>` and retried next tick.
   * @returns {Promise<{rung: string|null, result: string}>}
   */
  async function step(row, prog) {
    const at = intOf(now(), Date.now());
    const sessionId = stringOf(row && row.ctm_session_id);
    const state = ladderStateOf(row ? row.ladder_json : '{}', prog);
    const decision = nextRung({
      row,
      verdict: verdictOf(sessionId),
      ladder: state,
      hookFailures: hookFactsOf(sessionId),
      now: at,
    });
    if (!decision || !decision.rung) {
      // A pure WAIT: nothing is due, and the record is unchanged — no write, no log (a 60 s tick must
      // not grow ladder_json while an attempt waits on its approver).
      return { rung: null, result: decision && decision.wait ? `wait:${decision.wait}` : 'none' };
    }
    let outcome;
    try {
      outcome = await perform(row, decision, sessionId);
    } catch (error) {
      // REPORT: one rung must never stop the reaper tick; the attempt keeps running and retries.
      warn(`[oneoff] ladder rung ${decision.rung} for ${stringOf(row && row.id)} failed: ${(error && error.message) || error}`);
      outcome = { consumed: false, result: 'error' };
    }
    if (outcome.consumed) {
      state.fires[decision.rung] = at;
      if (decision.kind) state.card = { kind: decision.kind, at };
      if (decision.rung === 'provider_resume') {
        state.provider.resumes = intOf(state.provider.resumes, 0) + 1;
        state.provider.untilMs = at + intOf(decision.nextWaitMs, providerBackoffAt(state.provider.resumes));
      }
      if (decision.rung === 'provider_wait') state.provider.untilMs = intOf(decision.untilMs, at + providerBackoffAt(0));
    }
    state.log.push({ rung: decision.rung, at, result: outcome.result });
    if (state.log.length > LOG_MAX) state.log.splice(0, state.log.length - LOG_MAX);
    try {
      ledger.setLadder(row.id, state);
    } catch (error) {
      // REPORT: the ladder record is diagnostics (the durable record is the row's own state/reason);
      // a failed write must not undo the nudge/resume this step just delivered.
      warn(`[oneoff] ladder record for ${stringOf(row && row.id)} failed: ${(error && error.message) || error}`);
    }
    return { rung: decision.rung, result: outcome.result };
  }

  return { step };
}

module.exports = {
  nextRung,
  createLadder,
  ladderStateOf,
  repeatedFailureOf,
  providerBackoffAt,
  attemptLabel,
  QUESTION_NUDGE_TEXT,
  IDLE_NUDGE_TEXT,
  PROVIDER_RESUME_TEXT,
  LOG_MAX,
};
