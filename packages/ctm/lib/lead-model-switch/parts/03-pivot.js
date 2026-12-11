'use strict';

/*
 * The pivot
 * rule's small pure helpers. They live here -- NOT in parts/02-create-lead.js, which sits exactly at
 * the 1500-line file cap -- and are required plainly (`./03-pivot`), the way 01-strip-brackets.js is.
 *
 *   An effort difference on a model-confirmed turn is the USER's own newer choice: Claude Code
 *        resolves effort "env var -> a level you pick in the session (/effort, /model picker) ->
 *        --effort -> settings -> model default" (model-config docs), so the switch is APPLIED at the
 *        effort that actually ran and the settled detail names both values. The failure reason
 *        `effort_mismatch` no longer exists anywhere in the controller.
 *   A successful turn on another model is still reported `model_mismatch`, but CTM keeps what
 *        the session is running instead of relaunching the captured source over it.
 *   The first SUCCESSFUL turn of the target process is the pivot (saga): after it the source is
 *        never recovered. `isSuccessfulTurn` is the one definition of "successful" for both agents.
 *
 * Every function below is pure, except `effortPlanFor`, which writes into the caller's own plan Map.
 */

// What the relaunch's effort plan becomes once the first post-restart turn named ANOTHER
// effort. The requested plan is REPLACED by the effort that ran (never failed); a plan that does not
// differ -- or a request that named no effort at all -- is returned exactly as the request left it.
function effortPlanFor(req, observedEffort, effortPlans) {
  if (req.effort && observedEffort && observedEffort !== req.effort) {
    effortPlans.set(req.id, { action: 'set', value: observedEffort });
  }
  return effortPlans.get(req.id) || { action: 'none' };
}

// The bounded clause the settled `applied` request carries when the effort differed ('' when the
// turn ran at the requested effort, or reported none at all -- an unconfirmable effort is not a
// difference).
function effortNote(req, observedEffort) {
  if (!req.effort || !observedEffort || observedEffort === req.effort) return '';
  return `; ran at ${observedEffort} effort (changed in the session), not ${req.effort}`;
}

function appliedDetail(note) {
  return `confirmed by the first turn after the restart${note || ''}`;
}

// Did this observation prove the target process SERVED a turn? Claude records a refused first
// turn as `outcome:'failed'` and everything else carries no outcome at all; Codex writes its turn
// context BEFORE the API call, so only an explicit 'completed' counts there.
function isSuccessfulTurn(agent, obs) {
  return agent === 'codex' ? obs?.outcome === 'completed' : obs?.outcome !== 'failed';
}

// "this session's lead model is being changed right now" -- the one query the launch-record
// reconciler needs. Every pending state counts, plus a source recovery that is running or waiting for
// its next idle edge (both would move the process under a reconciler).
const PENDING_SWITCH_STATES = Object.freeze(['preparing', 'queued', 'relaunching', 'awaiting_turn']);

function hasPendingSwitch(entries, sessionId) {
  const entry = entries.get(String(sessionId || ''));
  if (!entry) return false;
  return PENDING_SWITCH_STATES.includes(entry.req.state)
    || entry.recoveryRunning === true
    || entry.recoveryAwaitingIdle === true;
}

// The WINDOW in which a lead-model switch OWNS the placeholder it parked: the request is in
// `relaunching` (claimed synchronously in tryFire, immediately before runRelaunch parks the
// session) and its own restore has not started yet. No OTHER wake may start the placeholder in
// this window -- a `queued-input` wake that started here would run on the OLD model, and the
// switch's own restore would then dedupe onto that in-flight `_activationStartPromise` and fail
// `relaunch_failed` (a retried backstop message can race a switch inside its park window and steal
// the wake, while a lead with nothing queued does not race and switches fine).
//
// Narrower than `hasPendingSwitch` on purpose: that is ALSO true for the states where the session
// is not parked by the switch (`preparing`/`queued`/`awaiting_turn`) and for the switch's own
// SOURCE RECOVERY. A recovery runs its own nested restore of the captured source, so it must be
// let through -- hence recoveryRunning/recoveryAwaitingIdle are excluded here.
function ownsParkedSession(entries, sessionId) {
  const entry = entries.get(String(sessionId || ''));
  if (!entry) return false;
  if (entry.req.state !== 'relaunching') return false;
  if (entry.recoveryRunning === true || entry.recoveryAwaitingIdle === true) return false;
  return true;
}

module.exports = {
  effortPlanFor, effortNote, appliedDetail, isSuccessfulTurn, hasPendingSwitch, ownsParkedSession,
  PENDING_SWITCH_STATES,
};
