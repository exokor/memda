'use strict';

/*
/*
 * the ONE cohesive
 * bounded helper for the conditional model-Apply boundary.
 *
 * owns exactly the approved roles and nothing else
 *   1. normalizeSessionModelAction              - the strict 4 KiB public body -> normalized ORIGINAL action
 *   2. sessionModelActionKey                    - deterministic semantic identity of that ORIGINAL action
 *   3. readSessionModelActionIntent             - the injected ASYNC durable-intent precondition read
 *   4. buildSessionModelActionApproval          - the immutable, server-authored approval document
 *   5. buildRecoveredSessionModelDescriptor     - PURE validated recovery descriptor (data only)
 *   6. publicSessionModelRequest                - the bounded, whitelisted public projection
 *   plus the two PURE existing message projectors moved here verbatim (bounded public refusal
 *   presentation) and the one PURE canonical park precondition predicate.
 *
 * It owns NO session/request map, queue, timer, SQL, AbortController, revision counter, independent
 * owner resolver, I/O or write authority. The state machine, its maps and every durable write stay
 * in lib/lead-model-switch.js; the only await here is the caller-supplied async intent read.
 */

const {
  validateSessionModelApproval,
  validateSessionModelIntent,
  validateSessionModelIntentRequest,
  DTO_BYTE_LIMIT,
} = require('./session-model-intent-contract');
// The owner agent-type list is the ONE declaration in lib/coding-session-model-owner.js.
const { OWNER_AGENT_TYPES } = require('./coding-session-model-owner');

// The EXACT public request body: the four retained target/precondition fields plus the THREE
// preconditions (client id, owner, revision). `scope` is NOT a precondition: a missing/invalid scope
// keeps the existing target-layer `invalid_scope` 400 classification.
const ACTION_KEYS = Object.freeze([
  'model_id', 'route_id', 'scope', 'effort', 'client_request_id', 'expected_owner', 'expected_intent_revision',
]);
const PRECONDITION_KEYS = Object.freeze(['client_request_id', 'expected_owner', 'expected_intent_revision']);
const OWNER_KEYS = Object.freeze(['ctmSessionId', 'agentType', 'providerSessionId', 'processGeneration']);
// Derived from the ONE owner declaration (never a private copy of the four-agent literal).
const AGENT_TYPES = OWNER_AGENT_TYPES;
const SCOPES = Object.freeze(['session', 'session+default']);
const CLIENT_REQUEST_ID_MAX = 128;
// The ACTUAL accepted approval reference grammar (lib/session-model-intent-contract.js
// BOUNDED_ID_RE): a bounded ASCII reference, never truncated.
const CLIENT_REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
// the route id is a
// Memda model_providers id (or the built-in proxy alias), so it is BOUNDED and printable. The
// alphabet is the shape of TRANSITION_ID_RE; a control character, space or 129+ char id is refused
// at 400 before the raw value can reach the `[lead-model] route refused ... route=${routeId}` line.
const ROUTE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const OWNER_TEXT_MAX_BYTES = 256;
const EFFORT_RE = /^[a-z]{2,12}$/;

// The public projection's whitelist. Every field the controller legitimately publishes today, plus
// the added authority/revision fields. Nothing else can reach a response.
const PUBLIC_REQUEST_KEYS = Object.freeze([
  'id', 'ctm_session_id', 'client_request_id', 'agent', 'model_id', 'effort', 'effort_only', 'scope',
  'state', 'phase', 'reason', 'detail', 'cancellable', 'requested_at', 'revision', 'source_generation',
  'relaunched_at', 'settled_at', 'observed_model', 'observed_effort', 'observed_source', 'route_id',
  'route_display', 'failure_detail', 'recovery_reason', 'park_code', 'protections',
  'source_owner', 'target_owner', 'expected_intent_revision', 'intent_revision', 'intent',
]);

// The bounded public refusal sentences (moved here verbatim from the controller; the controller
// re-exports them, so no external import path changes).
const PARK_REFUSAL_SENTENCES = Object.freeze({
  draft: 'Send or clear the draft in this tab, then try again.',
  pinned: 'This session is pinned; unpin it to restart.',
  'not-resumable': 'This session cannot be restarted because it has no resumable conversation yet.',
});

function parkRefusalDetail(protections) {
  const known = protections.filter((p) => PARK_REFUSAL_SENTENCES[p]).map((p) => PARK_REFUSAL_SENTENCES[p]);
  if (known.length) return known.join(' ');
  return 'The session could not be restarted right now. Try again in a moment.';
}

// A refusal code with no hand-written sentence still gets a family sentence that NAMES
// the code, so no refusal can reach the person as a generic line. Checked after the explicit map and
// before any caller-supplied message.
const HISTORY_REFUSAL_FAMILIES = Object.freeze([
  [/^unsupported_native_/, 'This history carries a record type that has not been qualified for transfer.'],
  [/^native_world_state_/, 'The native Codex world state could not be replayed safely.'],
  [/^native_history_/, 'The native Codex history could not be prepared for transfer.'],
  [/^tool_call_/, 'This history has an incomplete tool exchange, so it cannot be transferred safely.'],
  [/^history_/, 'The source history could not be verified for this provider change.'],
  [/^source_/, 'The source session could not be verified for this provider change.'],
  [/^target_/, 'The target session could not be verified for this provider change.'],
  [/^fork_/, 'The native fork could not be verified in Codex history.'],
  [/^native_(?:rpc|process|fork|adapter|readback|initialize)_/, 'The native Codex process could not complete the handoff.'],
]);

function historyRefusalFamilyMessage(reason, tail) {
  for (const [pattern, sentence] of HISTORY_REFUSAL_FAMILIES) {
    if (pattern.test(reason)) return `${sentence} (code: ${reason}) ${tail}`;
  }
  return '';
}

// History checks run before the source is parked. Keep their bounded reason codes useful to the
// person making the change without exposing scanner records, paths, or provider credentials.
function historyPreparationMessage(reason, suppliedMessage = '', { postPark = false } = {}) {
  if (postPark) {
    const recovery = 'The source was parked; CTM is restoring the captured source session.';
    const messages = {
      transition_cancelled: `The handoff was cancelled after parking. ${recovery}`,
      source_writer_not_parked: `The source lifetime could not be confirmed as stopped. ${recovery}`,
      source_checkpoint_changed_after_park: `The source checkpoint changed during handoff verification. ${recovery}`,
      source_config_policy_unqualified: `The captured Codex configuration changed during handoff verification. ${recovery}`,
      native_history_control_failed: `Codex could not create the native history checkpoint. ${recovery}`,
      native_handoff_inject_failed: `The handoff summary could not be written into the new Codex thread. ${recovery}`,
      fork_target_handoff_missing: `The new Codex thread does not prove it received the handoff summary for its encrypted history. ${recovery}`,
      fork_readback_unverified: `The native fork could not be verified in Codex history. ${recovery}`,
      fork_journal_owner_changed: `The transition owner changed during handoff. ${recovery}`,
    };
    return messages[reason] || historyRefusalFamilyMessage(reason, recovery)
      || `The target handoff could not be verified. ${recovery}`;
  }
  const messages = {
    native_target_profile_unavailable: 'The native Codex model does not publish the context limits needed to verify this history move. The current session is still running unchanged.',
    source_policy_override_unqualified: 'This source session uses a Codex policy override that cannot yet be reproduced safely for history transfer. The current session is still running unchanged.',
    source_config_policy_unqualified: 'The source Codex configuration could not be verified against the captured session. The current session is still running unchanged.',
    native_current_policy_mismatch: 'Current Codex permissions or workspace settings differ from the last completed turn, so this history move cannot be verified safely. The current session is still running unchanged.',
    native_current_policy_unknown: 'Current Codex permissions or workspace settings could not be compared with the last completed turn. The current session is still running unchanged.',
    native_current_model_mismatch: 'The current Codex model setting differs from the captured source model. The current session is still running unchanged.',
    source_harness_unsupported: 'This source provider has no qualified history handoff yet. The current session is still running unchanged.',
    opaque_history_not_portable: 'This history contains content that cannot be safely checked for transfer. The current session is still running unchanged.',
 // the name stays; the copy
    // now says what the user actually has (an encrypted summary) and what did NOT happen to them.
    encrypted_history_not_portable: 'Earlier history exists only as an encrypted summary that the target model cannot read, so it cannot be carried over. The current session is still running unchanged.',
    source_compaction_unqualified: 'The source history is too large for the target, and safely compacting it is not supported yet. The current session is still running unchanged.',
    history_estimate_unknown: 'The source history size could not be verified safely. The current session is still running unchanged.',
    target_compaction_hash_unknown: 'The target profile cannot verify the source history compaction settings. The current session is still running unchanged.',
    source_compaction_hash_unknown: 'The source history compaction settings could not be verified against the target. The current session is still running unchanged.',
    history_kind_unsupported: 'This history contains a record type that has not been qualified for transfer. The current session is still running unchanged.',
    unpaired_tool_history: 'This history has an incomplete tool exchange, so it cannot be transferred safely. The current session is still running unchanged.',
    source_origin_unknown: 'The source provider could not be verified. The current session is still running unchanged.',
    source_origin_unsupported: 'This source provider has no qualified history handoff yet. The current session is still running unchanged.',
    transition_cancelled: 'The history check was cancelled before it finished. The current session is still running unchanged.',
    history_scan_incomplete: 'The source history scan did not finish, so nothing was moved. The current session is still running unchanged.',
    source_checkpoint_unknown: 'The source history has no verified checkpoint to carry over. The current session is still running unchanged.',
    source_previous_model_mismatch: 'The model recorded on the source history does not match the captured source model. The current session is still running unchanged.',
    source_model_changed: 'The source model changed while the history was being prepared. The current session is still running unchanged.',
    lead_source_changed: 'The source session this switch started from is no longer the live one. The current session is still running unchanged.',
    provider_identity_unknown: 'The source or target provider for this history move could not be identified. The current session is still running unchanged.',
    target_budget_unknown: 'The target model does not publish the context budget needed to carry this history over. The current session is still running unchanged.',
    history_estimate_evidence_unknown: 'The source history size was measured, but not in a way that can be verified for this move. The current session is still running unchanged.',
    compaction_hash_mismatch: 'The source and target history compaction settings disagree, so the move cannot be verified safely. The current session is still running unchanged.',
    native_transition_policy_unknown: 'The Codex permission policy for the source or the target could not be read. The current session is still running unchanged.',
    native_transition_policy_mismatch: 'The Codex permission policy on the target differs from the source, so the history cannot be moved safely. The current session is still running unchanged.',
    native_fork_adapter_unqualified: 'The Codex adapter or version metadata this history move needs is unavailable, so it cannot be carried over. The current session is still running unchanged.',
    native_policy_override_unqualified: 'This source session uses a Codex policy override that cannot yet be reproduced safely for history transfer. The current session is still running unchanged.',
    native_token_usage_record_invalid: 'The Codex usage record for this session could not be verified, so the history size cannot be trusted. The current session is still running unchanged.',
    history_media_not_portable: 'This history contains an image, and the target model cannot receive images. The current session is still running unchanged.',
    history_configuration_not_portable: 'This history contains Codex configuration records that the target model cannot carry over. The current session is still running unchanged.',
 // the
    // encrypted-compaction path. The source model writes a plaintext handoff before the switch, and
    // each way that handoff can fail says which one it was.
    encrypted_compaction_multiple: 'This history holds more than one encrypted compaction, and only one of them can be replaced by a handoff summary. The current session is still running unchanged.',
    encrypted_compaction_handoff_unavailable: 'This history exists only as an encrypted summary, and the model that wrote it cannot be asked to write a plaintext handoff for this provider change. The current session is still running unchanged.',
    handoff_fork_failed: 'The handoff summary could not be started from this session\'s history. The current session is still running unchanged.',
    handoff_turn_failed: 'The source model did not finish writing the handoff summary. The current session is still running unchanged.',
    handoff_empty: 'The source model returned a handoff summary that is too short to carry this history over. The current session is still running unchanged.',
    handoff_too_long: 'The source model returned a handoff summary that is too long to carry this history over. The current session is still running unchanged.',
    handoff_marker_in_text: 'The handoff summary contains text reserved for this move, so it cannot be trusted. The current session is still running unchanged.',
    handoff_timeout: 'The source model did not finish writing the handoff summary in time. The current session is still running unchanged.',
    // Raised while the forked target is being written, but the code is enumerated from its own
    // source file, so it carries a sentence on both paths rather than falling back to the generic one.
    native_handoff_inject_failed: 'The handoff summary could not be written into the new Codex thread. The current session is still running unchanged.',
  };
  const safe = typeof suppliedMessage === 'string' ? suppliedMessage.trim().slice(0, 240) : '';
  return messages[reason]
    || historyRefusalFamilyMessage(reason, 'The current session is still running unchanged.')
    || safe || 'History could not be verified for this provider change. The current session is still running unchanged.';
}

function refusal(status, code, extra) {
  return { ok: false, status, code, ...(extra || {}) };
}

// A helper refusal is already `{ok:false,status,code,...context}`; the controller's own shape is the
// same object, so the extra context (a typed conflict's validated intent, for example) is carried
// through unchanged rather than dropped.
function normalizeActionRefusal(result) {
  const { ok, status, code, ...extra } = result;
  void ok;
  return refusal(status, code, extra);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function boundedOwnerText(value) {
  if (typeof value !== 'string') return null;
  if (!value || value.trim() !== value) return null;
  if (Buffer.byteLength(value, 'utf8') > OWNER_TEXT_MAX_BYTES) return null;
  return value;
}

// The EXACT four-key core owner. Generation 0 is a real owner; every missing/null/string/negative or
// fractional value is malformed rather than silently coerced.
function normalizeCoreOwner(value) {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) if (!OWNER_KEYS.includes(key)) return null;
  for (const key of OWNER_KEYS) if (!Object.hasOwn(value, key)) return null;
  if (!AGENT_TYPES.includes(value.agentType)) return null;
  const ctmSessionId = boundedOwnerText(value.ctmSessionId);
  const providerSessionId = boundedOwnerText(value.providerSessionId);
  if (!ctmSessionId || !providerSessionId) return null;
  if (!Number.isSafeInteger(value.processGeneration) || value.processGeneration < 0) return null;
  return {
    ctmSessionId, agentType: value.agentType, providerSessionId, processGeneration: value.processGeneration,
  };
}

function sameCoreOwner(a, b) {
  return !!a && !!b && a.ctmSessionId === b.ctmSessionId && a.agentType === b.agentType
    && a.providerSessionId === b.providerSessionId && a.processGeneration === b.processGeneration;
}

function coreOwnerTuple(owner) {
  if (!owner) return null;
  return {
    ctmSessionId: owner.ctmSessionId, agentType: owner.agentType,
    providerSessionId: owner.providerSessionId, processGeneration: owner.processGeneration,
  };
}

/*
 * Role 1. The strict public body normalizer.
 *
 * Only THREE preconditions exist: client request id, expected owner and expected intent revision. An
 * unapproved field is a MALFORMED body (400) and a missing precondition an INCOMPLETE one (409); the
 * retained target-layer rules (model/route/scope/effort) keep their existing classifications. A
 * supplied `model_id`/`route_id` must be a non-empty string. An omitted or null `effort` is absent;
 * an explicit empty string is the model default / drop; a concrete string is a level.
 */
function normalizeSessionModelAction(body) {
  if (!isPlainObject(body)) return refusal(400, 'model_preconditions_invalid');
  let serialized;
  try { serialized = JSON.stringify(body); } catch { return refusal(400, 'model_preconditions_invalid'); }
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > DTO_BYTE_LIMIT) {
    return refusal(400, 'model_preconditions_invalid');
  }
  for (const key of Object.keys(body)) if (!ACTION_KEYS.includes(key)) return refusal(400, 'model_preconditions_invalid');
  for (const key of PRECONDITION_KEYS) if (!Object.hasOwn(body, key)) return refusal(409, 'model_preconditions_required');
  const expectedOwner = normalizeCoreOwner(body.expected_owner);
  if (!expectedOwner) return refusal(400, 'model_preconditions_invalid');
  if (!Number.isSafeInteger(body.expected_intent_revision) || body.expected_intent_revision < 0) {
    return refusal(400, 'model_preconditions_invalid');
  }
  const clientRequestId = typeof body.client_request_id === 'string'
    && body.client_request_id.length >= 1 && body.client_request_id.length <= CLIENT_REQUEST_ID_MAX
    && CLIENT_REQUEST_ID_RE.test(body.client_request_id) ? body.client_request_id : null;
  if (!clientRequestId) return refusal(400, 'model_preconditions_invalid');
  if (!SCOPES.includes(body.scope)) return refusal(400, 'invalid_scope', { scopes: SCOPES });

  let modelId = null;
  if (Object.hasOwn(body, 'model_id')) {
    if (typeof body.model_id !== 'string') return refusal(400, 'invalid_model_id', { model_id: '' });
    const trimmed = body.model_id.trim();
    if (!trimmed) return refusal(400, 'invalid_model_id', { model_id: trimmed });
    modelId = trimmed;
  }
  let routeId = null;
  if (Object.hasOwn(body, 'route_id')) {
    if (typeof body.route_id !== 'string') return refusal(400, 'invalid_route_id');
    const trimmed = body.route_id.trim();
    // The trimmed value must BE a provider/route id — a bounded printable ASCII token.
    if (!trimmed || !ROUTE_ID_RE.test(trimmed)) return refusal(400, 'invalid_route_id');
    routeId = trimmed;
  }
  const effortPresent = Object.hasOwn(body, 'effort') && body.effort !== null;
  if (effortPresent && typeof body.effort !== 'string') {
    return refusal(400, 'effort_unsupported', { message: 'The effort must be a level name or empty for the model default.' });
  }
  return {
    ok: true,
    action: {
      modelId, routeId, scope: body.scope,
      effort: { present: effortPresent, value: effortPresent ? body.effort.trim() : null },
      effortOnly: !modelId,
      clientRequestId,
      expectedOwner,
      expectedIntentRevision: body.expected_intent_revision,
    },
  };
}

/*
 * Role 2. The deterministic semantic identity of the ORIGINAL action.
 *
 * Computed BEFORE an effort-only request adopts the observed model and BEFORE a route fills from the
 * stored source row, and it never normalizes an explicit empty effort to the absent meaning. The JSON
 * array makes the key unambiguous for any bounded field content.
 */
function sessionModelActionKey(action) {
  const effort = action.effort || { present: false, value: null };
  return JSON.stringify([
    action.modelId === null || action.modelId === undefined ? null : String(action.modelId),
    action.routeId === null || action.routeId === undefined ? null : String(action.routeId),
    String(action.scope || ''),
    effort.present ? ['set', String(effort.value)] : ['absent'],
    [action.expectedOwner.ctmSessionId, action.expectedOwner.agentType,
      action.expectedOwner.providerSessionId, action.expectedOwner.processGeneration],
    action.expectedIntentRevision,
  ]);
}

// The durable read reply: EXACTLY `{revision:0,intent:null}` or a full validated nine-field document
// whose own revision matches the envelope. A missing intent field is corruption, never absence.
function validateIntentReadReply(reply) {
  if (!isPlainObject(reply)) return null;
  if (!Object.hasOwn(reply, 'revision')) return null;
  const revision = reply.revision;
  if (!Number.isSafeInteger(revision) || revision < 0) return null;
  if (revision === 0) return reply.intent === null && Object.hasOwn(reply, 'intent') ? { revision: 0, intent: null } : null;
  if (!isPlainObject(reply.intent)) return null;
  let intent;
  try { intent = validateSessionModelIntent(reply.intent); } catch { return null; }
  if (intent.revision !== revision) return null;
  return { revision, intent };
}

/*
 * Role 3. The injected ASYNC durable-intent check.
 *
 * The ONLY read path is the caller-supplied `readModelIntent`; there is deliberately no synchronous
 * getter fallback. Unavailable reads are a typed 503, corruption a typed 500 (a THROWN typed
 * `session_model_intent_invalid` included), an owner that moved across the await a 409, and a
 * revision that moved a 409 carrying the validated `{intent_revision,intent}` context.
 */
async function readSessionModelActionIntent({ sessionId, expectedIntentRevision, readModelIntent, isCurrent } = {}) {
  if (typeof readModelIntent !== 'function') return refusal(503, 'session_model_intent_unavailable');
  let reply;
  try { reply = await readModelIntent(sessionId); }
  catch (error) {
    return error && error.code === 'session_model_intent_invalid'
      ? refusal(500, 'session_model_intent_invalid')
      : refusal(503, 'session_model_intent_unavailable');
  }
  const parsed = validateIntentReadReply(reply);
  if (!parsed) return refusal(500, 'session_model_intent_invalid');
  if (typeof isCurrent === 'function' && isCurrent() !== true) return refusal(409, 'model_owner_changed');
  if (expectedIntentRevision !== undefined && parsed.revision !== expectedIntentRevision) {
    return refusal(409, 'model_revision_changed', { intent_revision: parsed.revision, intent: parsed.intent });
  }
  return { ok: true, revision: parsed.revision, intent: parsed.intent };
}

/*
 * A typed conflict reply (`{code,intent_revision,intent}`) is only published when its intent context
 * is a VALIDATED pair: revision 0 with an explicit null document, or a full nine-field document whose
 * own revision agrees. An unvalidated or inconsistent pair is dropped rather than echoed.
 */
function projectSessionModelConflictContext(reply) {
  if (!isPlainObject(reply)) return {};
  const hasRevision = Object.hasOwn(reply, 'intent_revision');
  const hasIntent = Object.hasOwn(reply, 'intent');
  if (!hasRevision && !hasIntent) return {};
  const parsed = validateIntentReadReply({ revision: reply.intent_revision, intent: hasIntent ? reply.intent : null });
  if (!parsed) return {};
  return { intent_revision: parsed.revision, intent: parsed.intent };
}

/*
 * Role 4. The immutable approval, authored by CTM. The server's own request id IS the action id; the
 * browser supplies neither. The accepted effective effort action is frozen in, never recomputed.
 */
function buildSessionModelActionApproval({ action, requestId, effortAction } = {}) {
  const approval = {
    version: 1,
    expectedIntentRevision: action.expectedIntentRevision,
    sourceOwner: coreOwnerTuple(action.expectedOwner),
    userActionId: String(requestId || ''),
    clientRequestId: action.clientRequestId,
    authority: 'ctm-action',
    operation: action.effortOnly ? 'effort-only' : 'set-selection',
    effortAction: { action: effortAction.action, value: effortAction.value },
  };
  return validateSessionModelApproval(approval);
}

// The ORIGINAL effort meaning, preserved exactly: null/omitted is absent, an explicit empty string is
// the model default / drop (never collapsed with `|| null`), a concrete string is a level.
function originalEffortMeaning(effort) {
  if (effort === null || effort === undefined) return { present: false, value: null };
  return { present: true, value: String(effort) };
}

function effortPlanFromAction(effortAction) {
  if (effortAction.action === 'set') return { launch: effortAction.value, action: 'set', value: effortAction.value };
  if (effortAction.action === 'delete') return { launch: '', action: 'delete', value: null };
  return { launch: undefined, action: 'none', value: null };
}

/*
 * The PURE source-recipe / launch-context reconstruction (role 5's data half). The caller retains
 * getSessionInfo/getLeadRoute and its read-failure diagnostic and supplies the already-read values;
 * this function performs no lookup and no I/O and is never published.
 */
function reconstructSessionModelTransitionSource({ sessionId, source, sourceLaunchContext, currentInfo, leadRoute, liveOwner = null } = {}) {
  if (!source || !source.providerThreadId) return null;
  const agent = source.harness === 'codex-cli' ? 'codex' : source.harness === 'claude-code' ? 'claude' : null;
  const modelId = source.wireModelId || source.sourceModelId || '';
  if (!agent || !modelId) return null;
  // A RAW nonnegative safe integer is the only acceptable source generation -- 0 included, and a
  // missing/null/string/unsafe value is never coerced to 0.
  const sourceGeneration = source.processGeneration;
  if (!Number.isSafeInteger(sourceGeneration) || sourceGeneration < 0) return null;
  // ONLY an actually-current live owner (resolved through the SAME injected capture, full
  // CTM-id/agent/thread/raw-generation agreement) may lend its private launch context and
  // environment. An unknown/stale owner means NO live-source material: legacy info is never a
  // fallback, and an approved-source tuple is never treated as proof about the session in the slot.
  const exactSourceOwner = !!liveOwner
    && liveOwner.processGeneration === sourceGeneration
    && String(liveOwner.providerSessionId || '') === String(source.providerThreadId)
    && String(liveOwner.ctmSessionId || '') === String(sessionId)
    && liveOwner.agentType === agent;
  const bindContext = (context) => {
    if (!context || context.processGeneration !== sourceGeneration
        || String(context.providerThreadId || '') !== String(source.providerThreadId)
        || typeof context.executablePath !== 'string' || !context.executablePath
        || typeof context.workingDirectory !== 'string' || !context.workingDirectory
        || !Array.isArray(context.args)) return null;
    let args = [...context.args];
    if (agent === 'codex') {
      const rebound = require('./launch-model-override').ensureCodexResumeTarget(args, source.providerThreadId);
      if (!rebound.ok) return null;
      args = rebound.args;
    } else if (agent === 'claude') {
      // The SAME canonical normalization for a native Claude source: the recorded capture may name its
      // own thread through an explicit `--session-id` (the identity CTM injected at startup) and may
      // still carry that launch's original positional prompt. Only the canonical owner's own
      // `--resume <source thread>` is the source recipe, so the existing extractor below reads a
      // rebound argv instead of rejecting the capture outright.
      const rebound = require('./launch-model-override').ensureClaudeResumeTarget(args, source.providerThreadId);
      if (!rebound.ok) return null;
      args = rebound.args;
    }
    if ((require('./session-history').extractResumeTarget(agent, args)?.sessionId || '') !== String(source.providerThreadId)) return null;
    return { ...context, args };
  };
  const launchContext = bindContext(sourceLaunchContext)
    || (exactSourceOwner ? bindContext(currentInfo?.launchContext) : null);
  const liveEnvironment = exactSourceOwner ? currentInfo?.launchEnvironment : null;
  const launchEnvironment = liveEnvironment?.state === 'captured' ? liveEnvironment
    : source.sourceEnvironmentReference === 'captured-empty'
      ? Object.freeze({ state: 'captured', values: Object.freeze({}) })
      : Object.freeze({ state: 'unknown', values: null });
  let resolvedRoute = null;
  if (source.routeId) {
    if (!leadRoute || String(leadRoute.route_id || leadRoute.routeId || '') !== String(source.routeId)
        || String(leadRoute.model || '') !== String(modelId)) resolvedRoute = null;
    else resolvedRoute = leadRoute;
  }
  return { agent, modelId, routeId: source.routeId || null,
    processGeneration: sourceGeneration, providerThreadId: String(source.providerThreadId),
    resumeId: String(source.providerThreadId), profileFingerprint: source.profileFingerprint || null,
    factsRevision: source.factsRevision || null, effort: source.sourceEffort ?? null,
    launchEnvironment, launchContext, leadRoute: resolvedRoute };
}

/*
 * Role 5. The PURE validated recovered-transition descriptor.
 *
 * Input is data only: the requested sessionId, the persisted journal row, the actual host receipt, the
 * route ownership (routed actions), the already-read session info and a timestamp. Output is either a
 * refusal reason or a validated descriptor; this function creates/modifies no entry, revision map,
 * AbortController, journal write or diagnostic, and performs no lookup.
 *
 * The ORIGINAL action is reconstructed under the CURRENT producer grammar: an effort-only action had
 * no model and no route (the controller rejects a route without a model), so it recovers
 * `modelId:null, routeId:null`; every other action uses its validated persisted modelId and the exact
 * target route. A request that PRESENTS an approval is validated as a whole closed document through
 * the accepted contract, and its action id/source owner are bound to this transition and its SOURCE
 * recipe before any authority is published. A request without an approval keeps the legacy shape.
 */
function buildRecoveredSessionModelDescriptor({ sessionId, persisted, actual, routeOwnership = null, info, nowMs } = {}) {
  const id = String(sessionId || '');
  const source = persisted?.source_recipe || persisted?.sourceRecipe;
  const target = persisted?.target_recipe || persisted?.targetRecipe;
  const request = persisted?.request;
  const transitionId = String(persisted?.transition_id || persisted?.transitionId || '');
  // RAW row generations: no numeric coercion anywhere on the recovery path.
  const targetGeneration = persisted?.target_generation ?? persisted?.targetGeneration;
  const sourceGeneration = persisted?.source_generation ?? persisted?.sourceGeneration;
  const targetThreadId = String(target?.providerThreadId || '');
  const routeId = target?.routeId || null;
  if (!info || !persisted || persisted.state !== 'awaiting_turn' || !transitionId
      || !Number.isSafeInteger(targetGeneration) || targetGeneration < 0
      || !Number.isSafeInteger(sourceGeneration) || sourceGeneration < 0
      // An admitted TARGET reservation is always positive and strictly newer than its source.
      || targetGeneration <= sourceGeneration
      || !targetThreadId || !request || typeof request.modelId !== 'string' || !request.modelId
      || (routeId && request.modelId !== target.wireModelId)
      || (!routeId && target.wireModelId !== null)
      || !SCOPES.includes(request.scope) || typeof request.effortOnly !== 'boolean'
      || (request.effort !== null && request.effort !== undefined && request.effort !== ''
        && (typeof request.effort !== 'string' || !EFFORT_RE.test(request.effort)))) {
    return { ok: false, reason: 'transition_request_unavailable' };
  }
  // The decoded target recipe's own generation must agree with the row's target generation.
  if (target?.processGeneration !== targetGeneration) return { ok: false, reason: 'transition_request_unavailable' };
  const receiptMatches = actual?.processGeneration === targetGeneration
    && String(actual?.sessionId || actual?.ctmSessionId || '') === id
    && String(actual?.providerThreadId || '') === targetThreadId
    && String(actual?.transitionId || '') === transitionId
    && (actual?.routeId || null) === routeId
    && (routeId
      ? (String(actual?.wireModelId || '') === String(target.wireModelId || '')
        && String(actual?.profileFingerprint || '') === String(target.profileFingerprint || '')
        && String(actual?.factsRevision || '') === String(target.factsRevision || ''))
      : (!actual?.wireModelId && !actual?.profileFingerprint && !actual?.factsRevision));
  if (!receiptMatches || info.agent !== (target.harness === 'codex-cli' ? 'codex' : 'claude')
      || info.processGeneration !== targetGeneration || String(info.providerThreadId || info.resumeId || '') !== targetThreadId
      || (routeId && (!routeOwnership || routeOwnership.staged !== true
        || routeOwnership.transitionId !== transitionId || routeOwnership.processGeneration !== targetGeneration
        || routeOwnership.providerThreadId !== targetThreadId || routeOwnership.routeId !== routeId
        || routeOwnership.model !== target.wireModelId || routeOwnership.profileFingerprint !== target.profileFingerprint
        || routeOwnership.factsRevision !== target.factsRevision))) return { ok: false, reason: 'transition_host_receipt_mismatch' };

  const legacy = !Object.hasOwn(request, 'approval');
  let approval = null;
  if (!legacy) {
    let validated;
    try { validated = validateSessionModelIntentRequest(request); } catch { return { ok: false, reason: 'transition_approval_invalid' }; }
    if (!validated.approval) return { ok: false, reason: 'transition_approval_invalid' };
    approval = validated.approval;
    // The action id IS the transition id, and the approved SOURCE owner must be THIS source recipe.
    if (approval.userActionId !== transitionId) return { ok: false, reason: 'transition_approval_mismatch' };
    const harnessAgent = source?.harness === 'codex-cli' ? 'codex' : source?.harness === 'claude-code' ? 'claude' : null;
    if (approval.sourceOwner.ctmSessionId !== id
        || !harnessAgent || approval.sourceOwner.agentType !== harnessAgent
        || String(source?.providerThreadId || '') !== approval.sourceOwner.providerSessionId
        || !Number.isSafeInteger(source?.processGeneration) || source.processGeneration < 0
        || source.processGeneration !== approval.sourceOwner.processGeneration
        // The source ROW generation and its own decoded recipe generation must agree; a foreign row
        // generation is never adopted under this approval.
        || source.processGeneration !== sourceGeneration) {
      return { ok: false, reason: 'transition_approval_mismatch' };
    }
  }
  const effort = request.effort === undefined ? null : request.effort;
  const originalAction = approval ? {
    // effortOnly: the ORIGINAL body had no model and no route (a route without a model is refused);
    // every other action keeps its validated persisted model and the exact target route.
    modelId: request.effortOnly === true ? null : request.modelId,
    routeId: request.effortOnly === true ? null : routeId,
    scope: request.scope,
    effort: originalEffortMeaning(effort),
    effortOnly: request.effortOnly === true,
    clientRequestId: approval.clientRequestId,
    expectedOwner: approval.sourceOwner,
    expectedIntentRevision: approval.expectedIntentRevision,
  } : null;
  const effortPlan = approval
    ? effortPlanFromAction(approval.effortAction)
    : (effort === null
      ? { launch: undefined, action: 'none', value: null }
      : { launch: effort, action: effort ? 'set' : 'delete', value: effort || null });

  const routeTransition = {
    transitionId, revision: Number(persisted.revision), state: 'awaiting_turn',
    sourceGeneration, targetGeneration,
    sourceRecipeId: persisted.source_recipe_id || source?.id, sourceRecipe: source,
    targetRecipeId: persisted.target_recipe_id || target?.id, targetRecipe: target,
    profileFingerprint: persisted.profile_fingerprint || target?.profileFingerprint || null,
  };
  const targetOwner = {
    processGeneration: targetGeneration, providerThreadId: targetThreadId,
    profileFingerprint: target?.profileFingerprint || null, factsRevision: target?.factsRevision || null, routeId,
  };
  const timestamp = Number.isFinite(Date.parse(persisted.updated_at || '')) ? Date.parse(persisted.updated_at) : nowMs;
  const requestedAt = Number.isFinite(Date.parse(persisted.created_at || '')) ? Date.parse(persisted.created_at) : timestamp;
  const req = {
    id: transitionId, ctm_session_id: id,
    client_request_id: approval ? approval.clientRequestId : null,
    agent: info.agent, model_id: request.modelId, effort: effort === '' ? '' : (effort || null),
    effort_only: request.effortOnly === true, scope: request.scope,
    state: 'awaiting_turn', phase: 'awaiting_turn', reason: null,
    detail: 'Resumed candidate provider ownership; awaiting a matching successful root turn.',
    cancellable: true, requested_at: requestedAt, source_generation: sourceGeneration,
    relaunched_at: timestamp, settled_at: null, observed_model: null, observed_effort: null, observed_source: null,
    source_owner: approval ? coreOwnerTuple(approval.sourceOwner) : null,
    target_owner: { ctmSessionId: id, agentType: info.agent, providerSessionId: targetThreadId, processGeneration: targetGeneration },
    expected_intent_revision: approval ? approval.expectedIntentRevision : null,
    ...(routeId ? { route_id: routeId, route_display: target.wireModelId } : {}),
  };
  const routePlan = routeId ? {
    routeId, model: target.wireModelId, contextWindow: target.contextTokens || null,
    deployment: { factsRevision: target.factsRevision || null },
    metadataRevision: target.metadataRevision || target.factsRevision || null,
    profileFingerprint: target.profileFingerprint || null, factsRevision: target.factsRevision || null,
    processGeneration: targetGeneration, providerThreadId: targetThreadId,
    targetGeneration, display: target.wireModelId, ownership: routeOwnership,
  } : null;
  return {
    ok: true, legacy, approval, transition: routeTransition, req, targetOwner, routePlan,
    effortPlan, actionKey: originalAction ? sessionModelActionKey(originalAction) : null,
    originalAction, sourceOwner: approval ? approval.sourceOwner : null,
  };
}

/*
 * Role 6. The bounded public projection. Private captures, approvals, recipes, launch environments
 * and session objects can never reach a response: the whitelist is the only writer.
 */
function publicSessionModelRequest(req) {
  const out = {};
  if (!isPlainObject(req)) return out;
  for (const key of PUBLIC_REQUEST_KEYS) if (Object.hasOwn(req, key)) out[key] = req[key];
  return out;
}

/*
 * The ONE pure canonical park precondition predicate. No lookup, no inference: an ABSENT precondition
 * (property presence is the caller's `Object.hasOwn`) is always satisfied, while a PRESENT one must be
 * a nonnegative safe integer matching the SAME canonical runtime owner's generation and, when a source
 * thread is supplied, its exact provider session id.
 */
function matchesSessionModelParkPrecondition({ provided, expectedGeneration, expectedThreadId, owner } = {}) {
  if (provided !== true) return true;
  if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) return false;
  if (!owner || owner.processGeneration !== expectedGeneration) return false;
  if (expectedThreadId && String(owner.providerSessionId || '') !== String(expectedThreadId)) return false;
  return true;
}

module.exports = {
  normalizeSessionModelAction,
  sessionModelActionKey,
  readSessionModelActionIntent,
  projectSessionModelConflictContext,
  buildSessionModelActionApproval,
  buildRecoveredSessionModelDescriptor,
  reconstructSessionModelTransitionSource,
  publicSessionModelRequest,
  matchesSessionModelParkPrecondition,
  normalizeActionRefusal,
  historyPreparationMessage,
  parkRefusalDetail,
  PARK_REFUSAL_SENTENCES,
  normalizeCoreOwner,
  sameCoreOwner,
  coreOwnerTuple,
  validateIntentReadReply,
  originalEffortMeaning,
  ACTION_KEYS,
  PRECONDITION_KEYS,
  PUBLIC_REQUEST_KEYS,
};
