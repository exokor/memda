'use strict';

const { dispatchOwnerMutation } = require('./owner-mutation-disposition');

function cleanText(value, max = 500) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function runtimeTurnDbStatusForCompletion(status, options = {}) {
  const goalProjection = options.goalProjection && typeof options.goalProjection === 'object'
    ? options.goalProjection
    : null;
  const clean = cleanText(status, 80).toLowerCase();
  // Terminal statuses win: a failed/cancelled turn is closed even when its goal stays active.
  if (clean === 'cancelled' || clean === 'canceled') return 'cancelled';
  if (clean === 'failed' || clean === 'error') return 'failed';
  if (goalProjection && String(goalProjection.status || '').toLowerCase() === 'active') return 'open';
  return 'closed';
}

function completeRuntimeTurnRecord(dbModule, opts = {}) {
  if (!dbModule || typeof dbModule.upsertRuntimeTurn !== 'function') return null;
  const ctmSessionId = cleanText(opts.ctmSessionId || opts.sessionId, 160);
  const turnId = cleanText(opts.turnId, 200);
  if (!ctmSessionId || !turnId) return null;
  const completionStatus = cleanText(opts.status || 'completed', 120).toLowerCase() || 'completed';
  const summary = cleanText(opts.summary || completionStatus, 500);
  const goalProjection = opts.goalProjection && typeof opts.goalProjection === 'object'
    ? opts.goalProjection
    : null;
  const terminalCompletion = ['failed', 'error', 'cancelled', 'canceled'].includes(completionStatus);
  const activeGoalOwnsTurn = !terminalCompletion && goalProjection
    && String(goalProjection.status || '').toLowerCase() === 'active'
    && (!goalProjection.activationTurnId || goalProjection.activationTurnId === turnId);
  const persistedCompletionStatus = activeGoalOwnsTurn ? 'attempt_finished' : completionStatus;
  const closedAtMs = activeGoalOwnsTurn
    ? 0
    : (Number.isFinite(Number(opts.closedAtMs)) ? Number(opts.closedAtMs) : Date.now());
  let existingMetadata = {};
  try {
    const existing = typeof dbModule.getRuntimeTurn === 'function' ? dbModule.getRuntimeTurn(ctmSessionId, turnId) : null;
    if (existing && existing.metadata && typeof existing.metadata === 'object' && !Array.isArray(existing.metadata)) {
      existingMetadata = existing.metadata;
    }
  } catch {}
  const metadata = {
    ...existingMetadata,
    ...(opts.metadata && typeof opts.metadata === 'object' && !Array.isArray(opts.metadata) ? opts.metadata : {}),
    completionStatus: persistedCompletionStatus,
    completionSummary: summary,
    ...(goalProjection ? {
      goalId: cleanText(goalProjection.goalId, 200),
      goalVersion: Number(goalProjection.version || 0),
      goalStatus: cleanText(goalProjection.status, 40),
      goalPhase: cleanText(goalProjection.phase, 60),
    } : {}),
  };
  try {
    return dispatchOwnerMutation(dbModule, 'upsertRuntimeTurn', [{
      ctmSessionId,
      agentSessionId: cleanText(opts.agentSessionId, 200),
      turnId,
      status: runtimeTurnDbStatusForCompletion(completionStatus, { goalProjection }),
      closedAtMs,
      metadata,
    }], 'runtime-turn-completion');
  } catch (err) {
    if (opts.logger && typeof opts.logger.warn === 'function') {
      opts.logger.warn('[runtime-turn] failed to persist terminal turn state:', err && err.message ? err.message : err);
    }
    return null;
  }
}

// Background: runtimeTurnDbStatusForCompletion / completeRuntimeTurnRecord
// above intentionally keep a ctm_runtime_turns row status='open',
// closed_at_ms=0 while the goal that owns it is 'active'. Nothing re-closes
// that row when the goal LATER reaches a terminal status through a
// *different* request — e.g. `_reconcileUnsupportedDurableAdmission`
// (coding-run-controller.js) → GoalController.cancel() → CTM's cancel HTTP
// route → publishGoalChange → onGoalChanged in server.js, which is this
// function's caller. The source turn row is then left 'open' until this
// function closes it.
//
// The real GoalStatus enum (packages/agent/coding/goal/goal-state.js) has exactly
// two states with NO outgoing transitions — 'completed' and 'cancelled' —
// so those are the only truly terminal ones; 'blocked' and 'paused' can both
// still resume (back to 'active') or later cancel, so closing the turn on
// those would risk closing a row the goal is going to keep using. There is
// no 'failed' status in this enum at all.
//
// This intentionally does NOT duplicate the in-band completion at
// packages/ctm/lib/memda/turn.js:679-708 (completeRuntimeTurn) — that
// path already closes the turn correctly when the SAME request's turn
// finishes; this function only backstops the out-of-band case where a turn
// is left open because a *different* request terminalized the goal that
// owned it.
function closeTerminalGoalRuntimeTurns(dbModule, sessionId, goal, { logger = null } = {}) {
  const cleanSessionId = cleanText(sessionId, 160);
  const status = cleanText(goal?.status, 40).toLowerCase();
  const closed = [];
  if (!dbModule || typeof dbModule.getRuntimeTurn !== 'function' || !cleanSessionId || !goal) return closed;
  if (status !== 'cancelled' && status !== 'completed') return closed;
  const turnIds = new Set();
  if (goal.currentActivationTurnId) turnIds.add(cleanText(goal.currentActivationTurnId, 200));
  if (goal.sourceRuntimeTurnId) turnIds.add(cleanText(goal.sourceRuntimeTurnId, 200));
  for (const turnId of turnIds) {
    if (!turnId) continue;
    let existing = null;
    try {
      existing = dbModule.getRuntimeTurn(cleanSessionId, turnId);
    } catch (err) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn('[runtime-turn] failed to read turn before terminal-goal close:', err && err.message ? err.message : err);
      }
      continue;
    }
    // Idempotent: only ever close a row that is still open. Never reopen or
    // overwrite a row that already reached a terminal DB status.
    if (!existing || existing.status !== 'open') continue;
    const result = completeRuntimeTurnRecord(dbModule, {
      ctmSessionId: cleanSessionId,
      agentSessionId: existing.agentSessionId || existing.agent_session_id || '',
      turnId,
      status,
      summary: `goal_${status}`,
      // The goal is terminal now, so it must never be treated as still
      // actively owning the turn (that would leave closed_at_ms at 0 again).
      goalProjection: null,
      logger,
    });
    if (result) closed.push(result);
  }
  return closed;
}

module.exports = {
  runtimeTurnDbStatusForCompletion,
  completeRuntimeTurnRecord,
  closeTerminalGoalRuntimeTurns,
};
