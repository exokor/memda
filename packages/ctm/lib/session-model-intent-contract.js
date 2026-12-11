'use strict';

/*
/*
 * the approved
 * session-model-intent DTO contract.
 *
 * I/O-FREE BY CONSTRUCTION. This module is the ONE declaration of the approval / request / intent /
 * effort-action shapes and of the selection classifier and evidence builder. It opens no database,
 * reads no environment, consults no catalog, mints no action and starts no timer — storage and the
 * journal import it, never the other way round. Every validator returns a DETACHED, normalized copy
 * and throws on malformed input; the typed storage error codes are attached at the store/journal
 * boundary (lib/storage/session-model-intent-store.js), never here.
 *
 * Closed plain-object DTOs only: arrays, unknown keys, wrong primitive types, string/number
 * coercion, negative / fractional / NaN / infinite / overflowing numbers and oversized payloads are
 * all refused. Every model-request / approval / intent object is at most 4 KiB of UTF-8.
 */

const { createHash } = require('node:crypto');
const { CLAUDE_ALIASES } = require('./claude-model-selection-vocabulary');
// there is exactly ONE model-id
// rule, and it lives in lib/model-id-rule.js. A second copy here already diverged once.
const { isValidOverrideModel } = require('./model-id-rule');
// The owner agent-type list is the ONE declaration in lib/coding-session-model-owner.js.
const { OWNER_AGENT_TYPES } = require('./coding-session-model-owner');

const DTO_BYTE_LIMIT = 4 * 1024;
const OWNER_TEXT_MAX_BYTES = 256;
const EVIDENCE_MAX_BYTES = 256;
const TRANSITION_ID_MAX = 128;
const CLIENT_REQUEST_ID_MAX = 128;
const ROUTE_ID_MAX_BYTES = 256;
const TRANSITION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

// The existing journal effort grammar.
const EFFORT_RE = /^[a-z]{2,12}$/;
// The existing journal bounded ASCII reference grammar (transition ids, client request ids).
const BOUNDED_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Derived from the ONE owner declaration in lib/coding-session-model-owner.js.
const AGENT_TYPES = OWNER_AGENT_TYPES;
// The harness name a worker profile declares for each agent (lib/create/worker-role-profile.js).
// A dsh worker dispatches over ACP as 'dsh-acp'.
const HARNESS_AGENT_TYPES = Object.freeze({ 'claude-code': 'claude', 'codex-cli': 'codex', 'dsh-acp': 'dsh' });
const SELECTION_KINDS = Object.freeze(['concrete', 'alias', 'policy', 'default']);
const EFFORT_ACTIONS = Object.freeze(['none', 'set', 'delete']);
const OPERATIONS = Object.freeze(['set-selection', 'effort-only']);
const AUTHORITY = 'ctm-action';
const DEFAULT_SELECTION_MODEL_ID = 'default';
const CLAUDE_POLICY_IDS = Object.freeze(['opusplan']);

const APPROVAL_KEYS = Object.freeze([
  'version', 'expectedIntentRevision', 'sourceOwner', 'userActionId', 'clientRequestId', 'authority', 'operation', 'effortAction',
]);
const OWNER_CORE_KEYS = Object.freeze(['ctmSessionId', 'agentType', 'providerSessionId', 'processGeneration']);
const REQUEST_KEYS = Object.freeze(['modelId', 'effort', 'scope', 'effortOnly', 'approval']);
const INTENT_KEYS = Object.freeze([
  'revision', 'selection', 'selectionKind', 'routeId', 'effort', 'authority', 'evidenceId', 'userActionId', 'changedAtMs',
]);

function invalid(message) {
  const error = new TypeError(`session model intent contract: ${message}`);
  error.code = 'session_model_intent_contract_invalid';
  return error;
}

/*
 * A "plain object" here is exactly a JSON-shaped record: an object whose prototype is Object.prototype
 * (or null). Date, Map/Set, Buffer, RegExp and class instances are NOT plain records, so they are
 * refused rather than silently stringified into a DTO. Symbol and non-enumerable keys are deliberately
 * NOT policed: no reachable caller can smuggle durable evidence through one.
 */
function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requirePlainObject(value, label) {
  if (!isPlainObject(value)) throw invalid(`${label} must be a plain object`);
  return value;
}

function requireExactKeys(value, keys, label) {
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw invalid(`${label} contains an unapproved field: ${key}`);
  for (const key of keys) if (!Object.hasOwn(value, key)) throw invalid(`${label} is missing required field: ${key}`);
}

function requireBoundedJson(value, label) {
  let text;
  try { text = JSON.stringify(value); } catch { throw invalid(`${label} is not serializable`); }
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > DTO_BYTE_LIMIT) throw invalid(`${label} exceeds ${DTO_BYTE_LIMIT} bytes`);
}

function requireSafeInteger(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw invalid(`${label} must be a safe integer`);
  return value;
}

function requireRevision(value, label) {
  const revision = requireSafeInteger(value, label);
  if (revision < 0) throw invalid(`${label} must not be negative`);
  return revision;
}

function requireBoundedId(value, label, pattern, maxLength) {
  if (typeof value !== 'string' || value.length < 1 || value.length > maxLength || !pattern.test(value)) {
    throw invalid(`${label} is not a bounded reference`);
  }
  return value;
}

// Trimmed, non-empty, ≤256 UTF-8 bytes — the same rule lib/coding-session-model-owner.js applies to
// its core owner text.
function requireOwnerText(value, label) {
  if (typeof value !== 'string') throw invalid(`${label} must be a string`);
  const clean = value.trim();
  if (!clean || clean !== value || Buffer.byteLength(clean, 'utf8') > OWNER_TEXT_MAX_BYTES) {
    throw invalid(`${label} is not bounded owner text`);
  }
  return clean;
}

function requireModelId(value, label) {
  if (!isValidOverrideModel(value)) throw invalid(`${label} is not a bounded model id`);
  return value;
}

function requireNullableRouteId(value, label) {
  if (value === null) return null;
  if (typeof value !== 'string') throw invalid(`${label} must be a string or null`);
  const clean = value.trim();
  if (!clean || clean !== value || Buffer.byteLength(clean, 'utf8') > ROUTE_ID_MAX_BYTES) throw invalid(`${label} is not a bounded route id`);
  return clean;
}

function requireEffortLevel(value, label) {
  if (typeof value !== 'string' || !EFFORT_RE.test(value)) throw invalid(`${label} is not a valid effort level`);
  return value;
}

// The journal's own effort field: null (unknown), '' (explicit model default / drop) or a level.
function requireJournalEffort(value, label) {
  if (value === null) return null;
  if (value === '') return '';
  return requireEffortLevel(value, label);
}

function requireUserActionId(value, label) {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw invalid(`${label} is not a valid UUID`);
  return value;
}

function agentTypeForHarness(harness, label = 'harness') {
  const agentType = HARNESS_AGENT_TYPES[harness];
  if (!agentType) throw invalid(`${label} is not a supported harness`);
  return agentType;
}

function validateSessionModelEffortAction(value) {
  requirePlainObject(value, 'effortAction');
  requireExactKeys(value, ['action', 'value'], 'effortAction');
  if (typeof value.action !== 'string' || !EFFORT_ACTIONS.includes(value.action)) throw invalid('effortAction.action is not one of none|set|delete');
  if (value.action === 'set') return { action: 'set', value: requireEffortLevel(value.value, 'effortAction.value') };
  if (value.value !== null) throw invalid(`effortAction.value must be null for ${value.action}`);
  return { action: value.action, value: null };
}

// The EXACT four-key source-owner tuple. Route keys are deliberately NOT part of this DTO: the
// target route lives in the immutable target recipe, never in a second authority.
function validateSessionModelSourceOwner(value) {
  requirePlainObject(value, 'approval.sourceOwner');
  requireExactKeys(value, OWNER_CORE_KEYS, 'approval.sourceOwner');
  if (!AGENT_TYPES.includes(value.agentType)) throw invalid('approval.sourceOwner.agentType is not a supported agent type');
  return {
    ctmSessionId: requireOwnerText(value.ctmSessionId, 'approval.sourceOwner.ctmSessionId'),
    agentType: value.agentType,
    providerSessionId: requireOwnerText(value.providerSessionId, 'approval.sourceOwner.providerSessionId'),
    processGeneration: requireRevision(value.processGeneration, 'approval.sourceOwner.processGeneration'),
  };
}

function validateSessionModelApproval(value) {
  requirePlainObject(value, 'approval');
  requireExactKeys(value, APPROVAL_KEYS, 'approval');
  requireBoundedJson(value, 'approval');
  if (value.version !== 1) throw invalid('approval.version must be exactly 1');
  const expectedIntentRevision = requireRevision(value.expectedIntentRevision, 'approval.expectedIntentRevision');
  const sourceOwner = validateSessionModelSourceOwner(value.sourceOwner);
  const userActionId = requireUserActionId(value.userActionId, 'approval.userActionId');
  const clientRequestId = requireBoundedId(value.clientRequestId, 'approval.clientRequestId', BOUNDED_ID_RE, CLIENT_REQUEST_ID_MAX);
  if (value.authority !== AUTHORITY) throw invalid(`approval.authority must be exactly ${AUTHORITY}`);
  if (typeof value.operation !== 'string' || !OPERATIONS.includes(value.operation)) throw invalid('approval.operation is not one of set-selection|effort-only');
  const effortAction = validateSessionModelEffortAction(value.effortAction);
  return { version: 1, expectedIntentRevision, sourceOwner, userActionId, clientRequestId, authority: AUTHORITY, operation: value.operation, effortAction };
}

/*
 * A request either carries NO `approval` PROPERTY (the legacy journal shape, kept valid on its old
 * semantics) or exactly one validated approval. The distinction is property PRESENCE, not
 * truthiness: a request that presents `approval: null` (or `undefined`) is a malformed document, not
 * a legacy one — silently downgrading it would drop an approval that a caller really did write, and
 * would let a corrupted row bypass the commit CAS.
 *
 * `operation` must agree with `effortOnly`, and the request effort must agree with the immutable
 * effective action: `set` requires the exact level, `''` (an explicit model default / drop) requires
 * `delete`, and `null`/omitted permits an accepted `none` or a target-supported `delete`. The
 * request effort is never recomputed at recovery time.
 */
function validateSessionModelIntentRequest(value) {
  requirePlainObject(value, 'request');
  // `approval` is OPTIONAL BY ABSENCE (a legacy request keeps its old semantics); every other key is
  // required, and the ORIGINAL object is what the 4 KiB bound is measured against.
  for (const key of Object.keys(value)) if (!REQUEST_KEYS.includes(key)) throw invalid(`request contains an unapproved field: ${key}`);
  for (const key of ['modelId', 'scope', 'effortOnly']) if (!Object.hasOwn(value, key)) throw invalid(`request is missing required field: ${key}`);
  requireBoundedJson(value, 'request');
  const modelId = requireModelId(value.modelId, 'request.modelId');
  const effort = value.effort === undefined ? null : requireJournalEffort(value.effort, 'request.effort');
  if (!['session', 'session+default'].includes(value.scope)) throw invalid('request.scope is invalid');
  if (typeof value.effortOnly !== 'boolean') throw invalid('request.effortOnly must be a boolean');
  const request = { modelId, effort, scope: value.scope, effortOnly: value.effortOnly };
  if (!Object.hasOwn(value, 'approval')) return request;
  const approval = validateSessionModelApproval(value.approval);
  if ((approval.operation === 'effort-only') !== (value.effortOnly === true)) {
    throw invalid('approval.operation must agree with request.effortOnly');
  }
  const action = approval.effortAction.action;
  if (action === 'set') {
    if (effort !== approval.effortAction.value) throw invalid('request.effort must agree with the approved set action');
  } else if (effort === '') {
    if (action !== 'delete') throw invalid('request.effort may be empty only for the approved delete action');
  } else if (effort !== null) {
    throw invalid('request.effort must be null or empty for a none/delete action');
  }
  return { ...request, approval };
}

/*
 * Durable-read validation. Alias/policy strings are bounded by GRAMMAR and DTO consistency only — an
 * approved alias may legitimately outlive today's catalog, so no catalog membership is consulted and
 * no hardcoded alias list is duplicated here.
 */
function validateSessionModelIntent(value) {
  requirePlainObject(value, 'intent');
  requireExactKeys(value, INTENT_KEYS, 'intent');
  requireBoundedJson(value, 'intent');
  const revision = requireSafeInteger(value.revision, 'intent.revision');
  if (revision < 1) throw invalid('intent.revision must be at least 1');
  if (typeof value.selectionKind !== 'string' || !SELECTION_KINDS.includes(value.selectionKind)) throw invalid('intent.selectionKind is invalid');
  let selection;
  if (value.selectionKind === 'default') {
    // A durable default-following selection is {selection:null, routeId:null} and nothing else: a
    // default that still names a route is a contradictory document, not a routing hint.
    if (value.selection !== null) throw invalid('intent.selection must be null for a default selection');
    if (value.routeId !== null) throw invalid('intent.routeId must be null for a default selection');
    selection = null;
  } else {
    selection = requireModelId(value.selection, 'intent.selection');
  }
  const routeId = requireNullableRouteId(value.routeId, 'intent.routeId');
  const effort = requireJournalEffort(value.effort, 'intent.effort');
  if (value.authority !== AUTHORITY) throw invalid(`intent.authority must be exactly ${AUTHORITY}`);
  const evidenceId = requireEvidenceReference(value.evidenceId, 'intent.evidenceId');
  const userActionId = requireUserActionId(value.userActionId, 'intent.userActionId');
  const changedAtMs = requireRevision(value.changedAtMs, 'intent.changedAtMs');
  return { revision, selection, selectionKind: value.selectionKind, routeId, effort, authority: AUTHORITY, evidenceId, userActionId, changedAtMs };
}

function requireEvidenceReference(value, label) {
  if (typeof value !== 'string') throw invalid(`${label} must be a string`);
  if (Buffer.byteLength(value, 'utf8') > EVIDENCE_MAX_BYTES) throw invalid(`${label} exceeds ${EVIDENCE_MAX_BYTES} bytes`);
  const match = /^transition:(.*):([0-9a-f]{64})$/.exec(value);
  if (match) {
    if (match[1].length < 1 || match[1].length > TRANSITION_ID_MAX || !BOUNDED_ID_RE.test(match[1])) throw invalid(`${label} does not name a bounded transition id`);
    return value;
  }
  throw invalid(`${label} is not a derived transition evidence reference`);
}

// inspect the UNDECORATED classification value while preserving the original semantic string.
function undecoratedModelId(modelId) {
  return modelId.endsWith('[1m]') ? modelId.slice(0, -'[1m]'.length) : modelId;
}

/*
 * New-selection classification, from the ACTUAL validated target route context (never a token
 * sentinel):
 *   - native Claude with a null target route and the literal `default` model id → the PRESENT
 *     default-following selection {selection:null, selectionKind:'default'};
 *   - canonical Claude aliases (and their `[1m]` decoration) → alias, preserving the exact string;
 *   - the Claude `opusplan` policy (and its `[1m]` decoration) → policy;
 *   - every other harness / spelling → concrete, including a routed or Codex-literal `default` and
 *     `auto` / `auto[1m]`.
 */
function classifySessionModelIntentSelection({ agentType, modelId, routeId } = {}) {
  requirePlainObject({ agentType, modelId, routeId }, 'selection');
  if (!AGENT_TYPES.includes(agentType)) throw invalid('selection.agentType is not a supported agent type');
  const boundedModelId = requireModelId(modelId, 'selection.modelId');
  const boundedRouteId = requireNullableRouteId(routeId, 'selection.routeId');
  if (agentType !== 'claude') return { selection: boundedModelId, selectionKind: 'concrete' };
  if (boundedRouteId === null && boundedModelId === DEFAULT_SELECTION_MODEL_ID) return { selection: null, selectionKind: 'default' };
  const undecorated = undecoratedModelId(boundedModelId);
  if (CLAUDE_ALIASES.includes(undecorated)) return { selection: boundedModelId, selectionKind: 'alias' };
  if (CLAUDE_POLICY_IDS.includes(undecorated)) return { selection: boundedModelId, selectionKind: 'policy' };
  return { selection: boundedModelId, selectionKind: 'concrete' };
}

/*
 * Evidence is derived INTERNALLY from the actual loaded journal row: the bounded journal transition id
 * plus the sha256 of the EXACT accepted completedTurnId (never a trimmed substitute, and never
 * inferred from userActionId).
 */
function buildSessionModelIntentEvidenceId({ transitionId, completedTurnId } = {}) {
  const boundedTransitionId = requireBoundedId(transitionId, 'evidence.transitionId', TRANSITION_ID_RE, TRANSITION_ID_MAX);
  if (typeof completedTurnId !== 'string' || !completedTurnId.trim()) throw invalid('evidence.completedTurnId must be a non-empty string');
  const digest = createHash('sha256').update(completedTurnId, 'utf8').digest('hex');
  const reference = `transition:${boundedTransitionId}:${digest}`;
  if (Buffer.byteLength(reference, 'utf8') > EVIDENCE_MAX_BYTES) throw invalid('evidence reference exceeds its bound');
  return reference;
}

module.exports = {
  validateSessionModelApproval,
  validateSessionModelIntent,
  validateSessionModelIntentRequest,
  validateSessionModelEffortAction,
  validateSessionModelSourceOwner,
  classifySessionModelIntentSelection,
  buildSessionModelIntentEvidenceId,
  agentTypeForHarness,
  DTO_BYTE_LIMIT,
  INTENT_KEYS,
};
