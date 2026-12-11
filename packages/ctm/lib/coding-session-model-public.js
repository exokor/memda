'use strict';

/*
 *
 * The ONE bounded, PURE projection of the three public model-authority fields a client may consume:
 *
 *   { model_owner, model_observation_health, model_switch_event }
 *
 * It is deliberately dependency-free beyond the two existing leaves it reuses for validation
 * (the owner wire contract and the canonical switch-event validator) and it performs NO I/O: the
 * runtime's getter/signature callers are on the session-list hot path, so nothing here may read a
 * database, stat a provider file, adopt an owner, or mutate a model fact.
 *
 * Absolute rules encoded here:
 *   - the public owner object carries EXACTLY the four core fields; the internal route keys
 *     (profileFingerprint/factsRevision/routeId) are never published;
 *   - health carries EXACTLY {status, reason, owner, lastSuccessRevision}, an unknown/inconsistent
 *     schema degrades to a bounded generic unavailable (never raw error prose, a path or a stack);
 *   - an accepted switch event is re-validated through the canonical validator and reduced to its
 *     fixed key set plus the durable row id. `requestedModel: null` is a legitimate value and stays
 *     an explicit null.
 *
 * Transport split: this leaf ALSO carries the two other PURE transports that share the same owner
 * truth -- the `created` frame projection (the client's other ingestion path) and the phone standup
 * card's typed authority/label transport. Both are projections of objects already in hand: no database,
 * no filesystem, no environment read, and no second owner/health truth tree.
 */

const crypto = require('crypto');
const { OWNER_CORE_KEYS, buildOwner } = require('./coding-session-model-owner');
const { EVENT_KEYS, validateModelSwitchEvent } = require('./model-switch-event');
// The EXISTING agent-command detector (the same rule the server's payload/model-sync paths use) and the
// ONE shared owner/health/label presentation. Both are pure leaves; the shared presenter does not
// require this module, so there is no cycle.
const { detectAgentType } = require('./agent-capabilities');
const codingModelPresentation = require('../public/js/coding-session-model-presentation.js');

const PUBLIC_MODEL_FIELD_KEYS = Object.freeze(['model_owner', 'model_observation_health', 'model_switch_event']);
const HEALTH_STATUSES = Object.freeze(['current', 'restored', 'partial', 'unavailable']);
const HEALTH_REASONS = Object.freeze([
  'restored', 'owner_unavailable', 'scan_partial', 'no_model_evidence',
  'provider_read_failed', 'model_store_unavailable', 'invalid_observation', 'queue_full',
  // A LIVE OpenCode tab that has not been prompted yet — the publisher emits this
  // instead of `owner_unavailable`; the shared presenter words it "waiting for the first prompt".
  'opencode_presession',
  // The same word for a live dsh session whose ACP owner row is not
  // bound yet (the child is up, the config options have not landed).
  'dsh_presession',
]);
const PUBLIC_EVENT_KEYS = Object.freeze([...EVENT_KEYS, 'id']);
// The created-frame whitelist (server → client `created`), in its fixed order.
const CREATED_MODEL_FIELD_KEYS = Object.freeze([
  'model_id', 'model_provider', 'model_state', 'model_source', 'model_selected',
  'model_observed_at', 'model_last_turn', 'model_effort',
  'model_owner', 'model_observation_health', 'model_switch_event',
]);
/*
 * The signature is a SHA-256 over a COMPLETE, unambiguous, fixed-shape normalized tuple. Both halves of
 * that sentence are load-bearing:
 *   - COMPLETE: the owner contract legally allows 256-byte ids and 256-byte event strings, so a
 *     character PREFIX of the normalized text is LOSSY for legal input — two different accepted events
 *     (or two different owners) could share a prefix and the memo would then serve a stale payload
 *     inside its TTL. Nothing here is truncated; the hash is what bounds the output.
 *   - UNAMBIGUOUS: the tuple is JSON, so an id that itself contains a separator character can never be
 *     confused with a field boundary (`['a\u0001claude\u0001b','codex','c']` and
 *     `['a','claude','b\u0001codex\u0001c']` are different JSON strings).
 * The tuple carries ONLY the normalized owner/health/event scalars and the top-level ledger revision:
 * never ledger or transcript content, so this stays cheap on the broadcast hot path.
 */

// Exactly the four core owner fields, each valid under the owner wire contract, or null.
function coreOwner(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = {};
  for (const key of OWNER_CORE_KEYS) {
    if (!Object.hasOwn(value, key)) return null;
    candidate[key] = value[key];
  }
  const built = buildOwner(candidate);
  if (!built) return null;
  return {
    ctmSessionId: built.ctmSessionId,
    agentType: built.agentType,
    providerSessionId: built.providerSessionId,
    processGeneration: built.processGeneration,
  };
}

function sameCoreOwner(left, right) {
  return !!left && !!right && OWNER_CORE_KEYS.every((key) => left[key] === right[key]);
}

// The bounded generic degradation: never the rejected reason, never raw error content.
function unavailableHealth(owner) {
  return { status: 'unavailable', reason: 'owner_unavailable', owner: owner || null, lastSuccessRevision: null };
}

/*
 * Exactly {status, reason, owner, lastSuccessRevision}. The declared owner copy must agree with the
 * resolved canonical owner — a health annotation for a DIFFERENT owner is not this owner's health, so
 * it degrades to the bounded unavailable rather than being relabelled onto the current owner.
 */
function publicHealth(value, owner) {
  const declared = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  if (!declared) return unavailableHealth(owner);
  const status = HEALTH_STATUSES.includes(declared.status) ? declared.status : null;
  const reason = declared.reason === undefined ? null : declared.reason;
  const reasonConsistent = status === 'current' ? reason === null : HEALTH_REASONS.includes(reason);
  const revision = declared.lastSuccessRevision === undefined ? null : declared.lastSuccessRevision;
  const revisionOk = revision === null || (Number.isSafeInteger(revision) && revision >= 0);
  const declaredOwner = declared.owner === null || declared.owner === undefined ? null : coreOwner(declared.owner);
  const ownerMatches = owner ? sameCoreOwner(declaredOwner, owner) : declaredOwner === null;
  if (status === null || !reasonConsistent || !revisionOk || !ownerMatches) return unavailableHealth(owner);
  return { status, reason, owner: owner || null, lastSuccessRevision: revision };
}

/*
 * An accepted current-owner switch receipt, re-validated (the validator rejects any unknown key, so a
 * raw diagnostic/recipe/environment can never ride along) and reduced to its fixed key set plus the
 * positive durable row id. Anything else — a missing/foreign owner, a non-positive id, a malformed
 * field — publishes NO event rather than a partially trusted one.
 */
function publicSwitchEvent(value, owner) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!Number.isSafeInteger(value.id) || value.id <= 0) return null;
  const picked = {};
  for (const key of EVENT_KEYS) {
    if (!Object.hasOwn(value, key)) return null;
    picked[key] = value[key];
  }
  let canonical;
  try { canonical = validateModelSwitchEvent(picked); } catch { return null; }
  const eventOwner = coreOwner(canonical.owner);
  if (!eventOwner || !sameCoreOwner(eventOwner, owner)) return null;
  return {
    owner: eventOwner,
    hook: canonical.hook,
    providerSource: canonical.providerSource,
    fromModel: canonical.fromModel,
    toModel: canonical.toModel,
    requestedModel: canonical.requestedModel,
    receivedAtMs: canonical.receivedAtMs,
    observationRevision: canonical.observationRevision,
    evidenceId: canonical.evidenceId,
    id: value.id,
  };
}

// The public authority envelope. `owner` may be null (a native session whose canonical owner cannot
// be established) — the three keys are still present and explicit, which is what stops a client
// falling back to a stored/raw model id.
function publicModelFields({ owner, health, switchEvent } = {}) {
  const resolvedOwner = coreOwner(owner);
  return {
    model_owner: resolvedOwner,
    model_observation_health: publicHealth(health, resolvedOwner),
    model_switch_event: publicSwitchEvent(switchEvent, resolvedOwner),
  };
}

/*
 * The memo/broadcast identity of the envelope. It joins ONLY the already-normalized, already-bounded
 * scalars (never the ledger, never a transcript, never the session object), so an equal normalized
 * projection produces an equal signature despite a fresh object allocation, and a
 * health-only/event-only/owner-only change each moves it. The top-level ledger revision is included
 * because a revision bump alone is a real payload change (the qualified detail lines move with it).
 */
function ownerTupleValues(owner) {
  return owner ? [owner.ctmSessionId, owner.agentType, owner.providerSessionId, owner.processGeneration] : null;
}

function publicModelSignature(fields, ledgerRevision) {
  if (!fields || typeof fields !== 'object') return '';
  const owner = fields.model_owner || null;
  const health = fields.model_observation_health || null;
  const event = fields.model_switch_event || null;
  const tuple = [
    ownerTupleValues(owner),
    health ? [
      health.status === undefined ? null : String(health.status),
      health.reason === undefined ? null : health.reason,
      health.lastSuccessRevision === undefined ? null : health.lastSuccessRevision,
      ownerTupleValues(health.owner || null),
    ] : null,
    event ? [
      event.id,
      event.hook === undefined ? null : event.hook,
      event.providerSource === undefined ? null : event.providerSource,
      event.fromModel === undefined ? null : event.fromModel,
      event.toModel === undefined ? null : event.toModel,
      event.requestedModel === undefined ? null : event.requestedModel,
      event.receivedAtMs === undefined ? null : event.receivedAtMs,
      event.observationRevision === undefined ? null : event.observationRevision,
      event.evidenceId === undefined ? null : event.evidenceId,
    ] : null,
    Number.isSafeInteger(ledgerRevision) ? ledgerRevision : null,
  ];
  return crypto.createHash('sha256').update(JSON.stringify(tuple), 'utf8').digest('hex');
}

/*
 * The `created` frame is the client's other ingestion path. It copies the typed whitelist out of the
 * already-produced `_sessionPayload` object — an own key that is present is copied verbatim (an
 * explicit null stays an own null), an absent key stays absent, and nothing else (recipe, grant,
 * environment, checkpoint, local processing metadata) can ride along.
 */
function pickCreatedModelFields(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const picked = {};
  for (const key of CREATED_MODEL_FIELD_KEYS) if (Object.hasOwn(payload, key)) picked[key] = payload[key];
  return picked;
}

/*
 * The WHOLE `created` frame, as one fixed, pure transport projection -- the caller keeps the
 * `_sessionPayload` construction, the socket-readiness check, the send/stringify and the optimistic vs
 * startup-persistence ORDER; this function only shapes the frame (no send, no I/O).
 *
 * The math is deliberately literal:
 *   - the generic terminal processGeneration/resumeGeneration come from the RAW session's launch-plan
 *     counter (never from a model owner) and keep their own meaning;
 *   - the typed model fields come ONLY from the ALREADY-PRODUCED `sessionPayload` through the fixed
 *     whitelist above (`...pickCreatedModelFields`) -- an own key present on the payload is copied
 *     verbatim (an explicit null stays an own null), an absent key stays absent;
 *   - every other field is either an explicit caller argument or a bounded `sessionPayload`/raw-session
 *     scalar; the raw session is NEVER spread, and no grant/environment/recipe/checkpoint can ride along;
 *   - `agentCapabilities` falls back LAZILY through the injected callback (never an eager call);
 *   - `projectDirName` is computed by the caller (it owns the path module), so nothing here touches the
 *     filesystem.
 */
function buildCreatedSessionPayload({
  sessionPayload, session, id, pid, cwd, cmd, args, branch, createAgentType, projectDirName, getAgentCapabilities,
}) {
  return {
    type: 'created',
    id,
    pid,
    processGeneration: Number(session._launchPlanGeneration || 0),
    resumeGeneration: Number(session._launchPlanGeneration || 0),
    label: session.title || session.label,
    title: session.title || session.label,
    displayTitle: session.title || session.label,
    cwd,
    cmd,
    args,
    /*
     * The typed model authority is copied from the ALREADY-PRODUCED session payload (not
     * re-derived from the raw session or a fallback guess), through the fixed whitelist: an own
     * key present on the payload is copied verbatim (an explicit null stays an own null), an
     * absent key stays absent, and nothing private rides along. The generic terminal
     * processGeneration/resumeGeneration below keep their own meaning.
     */
    ...pickCreatedModelFields(sessionPayload),
    branch,
    userRenamed: !!session.userRenamed,
    claudeSessionId: sessionPayload.claudeSessionId || null,
    agentSessionId: sessionPayload.agentSessionId || null,
    agentSessions: sessionPayload.agentSessions || [],
    claudeProjectDir: projectDirName,
    modifiedAt: sessionPayload.modifiedAt || null,
    fileModifiedAt: sessionPayload.fileModifiedAt || null,
    fileSize: sessionPayload.fileSize || 0,
    agentType: sessionPayload.agentType || createAgentType,
    agentCapabilities: sessionPayload.agentCapabilities || getAgentCapabilities(createAgentType),
    resume: sessionPayload.resume || null,
    resumeLoading: !!session._resumeLoading,
    resumeLoadingFileSize: Number(session._resumeLoadingFileSize || 0),
    resumeLoadingStartedAt: Number(session._resumeLoadingStartedAt || 0),
  };
}

// The native CLI agents whose sessions have a LIVE-OWNER authority envelope. A durable startup-task
// placeholder for one of these has no live owner yet, which is stated explicitly.
const NATIVE_AGENT_TYPES = new Set(['claude', 'codex', 'gemini', 'opencode', 'dsh']);

/*
 * Resolve the ACTUAL CLI identity with the existing detector, applied to
 * the real command first (an executable path or a flag-bearing command line is what a startup task
 * carries) and only then to the declared agent field. A generic runtime type such as `'pty'` is NOT CLI
 * identity: `inferProviderFromAgent('pty')` normalizes to the bogus provider `pty`.
 */
function nativeAgentTypeFor(subject) {
  for (const candidate of [subject?.cmd, subject?.agentType, subject?.agent]) {
    const detected = detectAgentType(candidate || '');
    if (detected && NATIVE_AGENT_TYPES.has(detected)) return detected;
  }
  return '';
}

function isNativeAgentCommand(subject) {
  return nativeAgentTypeFor(subject) !== '';
}

/*
 * The card's ledger is resolved ONCE, with the classifier's established
 * precedence (`meta.model_state` first, then the top-level shapes). The visible model label and the
 * model provider are then derived from that SAME object through the SAME shared presentation, so a
 * meta-shaped session can never show a label from one ledger and a provider from another.
 */
function resolveCardLedger(subject) {
  const meta = subject?.meta && typeof subject.meta === 'object' ? subject.meta : null;
  return (meta && meta.model_state) || subject?.model_state || subject?.modelState || null;
}

// The declared typed authority, or null for a payload that omits all three keys (legacy shape).
function declaredModelAuthority(session) {
  try { return codingModelPresentation.authorityOfSession(session) ? codingModelPresentation : null; } catch { return null; }
}

// The native CLI agent type of a session that DECLARES a typed native authority, or '' -- a payload that
// omits the typed keys keeps the legacy provider inference untouched.
function declaredNativeAgentType(subject) {
  if (!declaredModelAuthority(subject)) return '';
  return nativeAgentTypeFor(subject);
}

/*
 * The phone standup card's whole typed model transport, resolved ONCE per subject in the classifier's
 * established order: the declared authority, its bounded own/null field projection, the single ledger
 * object and the ONE shared presentation of that ledger (label AND provider come from the same object).
 * Nothing here resolves a live owner, and nothing here reads a filesystem or a database.
 */
function resolveStandupModelPresentation(subject) {
  const declaredAuthority = declaredModelAuthority(subject);
  const typedAuthority = declaredAuthority ? declaredAuthority.boundedAuthorityFields(subject) : null;
  const cardLedger = resolveCardLedger(subject);
  const presentedModel = declaredAuthority ? declaredAuthority.presentLeadModel(cardLedger, null, null, subject) : null;
  return { typedAuthority, cardLedger, presentedModel };
}

/*
 * Publish the bounded authority OWN/null fields on the card (an absent key stays absent), then
 * derive the card's model text through the SAME shared cardModelLabel the other surfaces use. Doing
 * it here means the fields are set on the very object the shared helper reads, so a card can never
 * show one surface's owner and another surface's model. The SAME card object is returned.
 */
function applyStandupModelAuthority(card, typedAuthority, rawModel) {
  if (typedAuthority) {
    if (Object.hasOwn(typedAuthority, 'model_owner')) card.model_owner = typedAuthority.model_owner;
    if (Object.hasOwn(typedAuthority, 'model_observation_health')) card.model_observation_health = typedAuthority.model_observation_health;
    if (Object.hasOwn(typedAuthority, 'model_switch_event')) card.model_switch_event = typedAuthority.model_switch_event;
    card.model = codingModelPresentation.cardModelLabel(card, rawModel, null);
  }
  return card;
}

/*
 * A KNOWN NATIVE durable placeholder has no live owner at all, so it says so explicitly — the
 * three keys are present with an explicit null owner, which is what stops a client resurrecting a
 * stored/last-observed model for a session that is not running. Applicability comes from the command
 * (the same substring rule the server's own detectAgentType uses), NEVER from `task.type: 'pty'`
 * alone: a shell or Memda placeholder receives no envelope at all. The SAME placeholder is returned.
 */
function decorateNativePlaceholderModelAuthority(placeholder) {
  if (isNativeAgentCommand(placeholder)) {
    placeholder.model_owner = null;
    placeholder.model_observation_health = { status: 'unavailable', reason: 'owner_unavailable', owner: null, lastSuccessRevision: null };
    placeholder.model_switch_event = null;
  }
  return placeholder;
}

module.exports = {
  PUBLIC_MODEL_FIELD_KEYS,
  PUBLIC_EVENT_KEYS,
  CREATED_MODEL_FIELD_KEYS,
  HEALTH_STATUSES,
  HEALTH_REASONS,
  publicModelFields,
  publicModelSignature,
  pickCreatedModelFields,
  buildCreatedSessionPayload,
  nativeAgentTypeFor,
  isNativeAgentCommand,
  declaredModelAuthority,
  declaredNativeAgentType,
  resolveStandupModelPresentation,
  applyStandupModelAuthority,
  decorateNativePlaceholderModelAuthority,
};
