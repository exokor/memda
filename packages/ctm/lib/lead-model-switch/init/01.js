'use strict';
const S = require('../state');
const pstripBrackets = require('../parts/01-strip-brackets');
const createLead = require('../parts/02-create-lead');



// Lead-model switch service: changes a Claude Code / Codex session's lead model for real, using
// the ONLY mechanism the live proof found reliable: park the session's PTY, then restore it with a
// ONE-SHOT model flag on that single launch, and settle the request only when the first turn
// after the relaunch is observed on that model.
//
//   queued -> relaunching -> awaiting_turn -> applied
//                                           -> failed{model_mismatch | turn_failed}
//             -> failed{relaunch_failed}                (park refused / restore did not start / deadline)
//   queued -> cancelled{superseded | user}
//   applied + scope 'session+default' (codex) -> reason 'default_write_failed' when the default
//   write fails; the session switch itself stays applied.
//   An optional `effort` rides the same request: a request may change the model, the
//   effort, or both (effort-only = the session's current model, relaunched WITHOUT a model flag).
//   An effort difference is NEVER a switch failure: Claude Code ranks an in-session /effort above --effort, so the first turn
//   after the restart names the user's own newer choice. The request settles `applied` at the
//   effort that RAN (the effort plan becomes set -> observed, never the requested value) and the
//   detail names both. There is no `failed{effort_mismatch}`. An observation with no effort (null)
//   cannot confirm effort, so the request still settles on the model match. Default effort ('')
//   skips the check. The effort is stored (session_lead_effort) only when the request reaches
//   `applied` (a failed switch never sticks); Default deletes the row; a model-only request leaves
//   it unless the stored effort is not supported by the new model (then it is deleted and the
//   relaunch carries no effort flag).
//
//   The pivot. The first SUCCESSFUL turn of the target process (Claude: any turn
//   that was not refused; Codex: an explicit `completed`) is the point of no return. From then on
//   the switch is never compensated: a turn on another model settles `failed{model_mismatch}` with
//   "The session is running <model>; CTM keeps it.", an in-session /model settles
//   `failed{native_selection_changed}` with "The session was switched to <model> in the session;
//   CTM keeps it.", and CTM keeps the session exactly as it runs (no park, no relaunch back).
//   `recoverAbandonedSource` -- and its idle-edge retry -- runs ONLY for a target that never served
//   a turn: a permanent API refusal, a relaunch that never started, or a cancel before turn one.
//
// Hard rules this module enforces (and tests/claude-model-truth.test.js pins):
//   - CTM never types into the lead: this module has no PTY dependency at all.
//   - Never restart a busy lead: a busy session queues the request; it fires on the next idle edge
//     One pending request per session; a new pick supersedes a queued one and gets 409
//     `lead_switch_in_flight` while `relaunching`.
//   - A transient park refusal that carries a `retryAt` (the `restore` protection ends on a clock)
//     arms ONE wake-up timer per request, so a request queued by the boot restore storm re-checks
//     itself when the storm ends instead of waiting for a status edge that never comes.
//   - `applied` needs an observation with a TURN source (Claude `transcript:turn`, Codex
//     `codex:turn-context`), observedAtMs strictly after relaunched_at, and a model equal to the
//     requested id. `hook:PostModelSwitch` (or any non-turn source) never settles.
//   - The override is passed to `restore()` for this one launch only and is never stored here.
//
// Everything impure is injected (see createLeadModelSwitch) so the state machine is unit-testable
// without a server. lib/lead-model-switch-runtime.js builds the real deps from server.js.


{ const __split_t = require('../../session-history'); S.extractResumeTarget = __split_t.extractResumeTarget; }
{ const __split_t = require('../../launch-model-override'); S.ensureCodexResumeTarget = __split_t.ensureCodexResumeTarget; }
{ const __split_t = require('../../memda-session-model-catalog'); S.canonicalModelId = __split_t.canonicalModelId; }
{ const __split_t = require('../../launch-model-override'); S.isValidOverrideModel = __split_t.isValidOverrideModel; S.isValidEffort = __split_t.isValidEffort; }
{ const __split_t = require('../../claude-model-selection-vocabulary'); S.CLAUDE_ALIASES = __split_t.CLAUDE_ALIASES; }
{ const __split_t = require('../../session-model-action-preconditions'); S.normalizeSessionModelAction = __split_t.normalizeSessionModelAction; S.sessionModelActionKey = __split_t.sessionModelActionKey; S.readSessionModelActionIntent = __split_t.readSessionModelActionIntent; S.projectSessionModelConflictContext = __split_t.projectSessionModelConflictContext; S.buildSessionModelActionApproval = __split_t.buildSessionModelActionApproval; S.buildRecoveredSessionModelDescriptor = __split_t.buildRecoveredSessionModelDescriptor; S.reconstructSessionModelTransitionSource = __split_t.reconstructSessionModelTransitionSource; S.publicSessionModelRequest = __split_t.publicSessionModelRequest; S.historyPreparationMessage = __split_t.historyPreparationMessage; S.parkRefusalDetail = __split_t.parkRefusalDetail; S.PARK_REFUSAL_SENTENCES = __split_t.PARK_REFUSAL_SENTENCES; S.sameCoreOwner = __split_t.sameCoreOwner; S.coreOwnerTuple = __split_t.coreOwnerTuple; S.normalizeActionRefusal = __split_t.normalizeActionRefusal; }

S.SUPPORTED_AGENTS = Object.freeze(['claude', 'codex']);
S.SCOPES = Object.freeze(['session', 'session+default']);
// The ONLY observation sources that may settle a request, per agent.
S.TURN_SOURCES = Object.freeze({ claude: 'transcript:turn', codex: 'codex:turn-context' });
S.NATIVE_SELECTION_SOURCES = new Set(['hook:PostModelSwitch', 'codex:thread-settings']);
// park refusals that mean "the session is busy right now": the request goes back to `queued`
// instead of failing. Anything else (draft, not resumable, not parkable, ...) fails with its detail.
// Derived from lib/park-relaunch-policy.js so the refusal set and the relaunch table can
// never drift apart.
S.NON_TRANSIENT_PROTECTIONS = require('../../park-relaunch-policy').RELAUNCH_REFUSING_PROTECTIONS;
S.REQUEUE_PARK_CODES = new Set(['session_protected', 'park_race_protected']);
// Park codes whose refusal is reported as the not-resumable sentence -- park refused because
// neither a resume spec nor a fresh relaunch was available (lib/park-fresh-relaunch.js).
S.NOT_RESUMABLE_PARK_CODES = new Set(['session_not_resumable']);
// The park refusal sentences and their projector now live in the approved helper (moved verbatim);
// this module re-exports the history message projector so no import path changes.

S.ACTIVE_JOURNAL_STATES = new Set(['queued', 'preparing', 'compacting', 'verified', 'handing_off', 'awaiting_turn']);
// Provider statuses that mean "this target can never serve a turn as configured" (model
// access, bad request, auth). Everything else -- 408/409/429/5xx/529, or no status at all -- is
// transient, so the switch keeps waiting for a later successful turn instead of undoing the pick.
S.PERMANENT_TURN_FAILURE_STATUSES = new Set([400, 401, 403, 404, 422]);

S.__module.exports = {
  createLeadModelSwitch: createLead.createLeadModelSwitch,
  modelsMatch: pstripBrackets.modelsMatch,
  isSwitchableModel: pstripBrackets.isSwitchableModel,
  CLAUDE_ALIASES: S.CLAUDE_ALIASES,
  TURN_SOURCES: S.TURN_SOURCES,
  SCOPES: S.SCOPES,
  historyPreparationMessage: S.historyPreparationMessage,
};