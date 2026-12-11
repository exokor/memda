'use strict';

// v2 publication policy (ControlV2).
//
// ControlV2 is the v1 record (contract 1) with controlVersion 2 and exactly one new key,
// `integration`. The integration record is the DURABLE local integration intent: which local ref
// may advance before certification (`ref`), which ref holds the last certified prefix
// (`validatedRef`), and — while an integration transaction is in flight — the exact OIDs it may
// move between (`expectedFrom` -> `expectedTo`), bound to `generation` and `intentId`.
//
// This module is PURE: no filesystem, no clock, no process, and no argument is ever mutated. It is
// required only by publication-policy.js (the façade that dispatches v1/v2), so it can never form a
// require cycle with it.
//
// The two permissions are authorization INTENT only, and they are deliberately separate:
//   * assertIntegrationAllowed        — LOCAL: does this ref move match the recorded intent?
//   * assertCertifiedPublishAllowed   — REMOTE: does this push match a certified promotion?
// A caller still owes the live queue lease and journal (local) and the publisher-side certificate
// content verification. A matching certificateDigest here is NOT evidence that tests
// passed, and passing either check grants nothing by itself.

const CONTROL_VERSION_V2 = 2;
const INTEGRATION_KEY = 'integration';
const INTEGRATION_KEYS = ['mode', 'ref', 'validatedRef', 'generation', 'intentId', 'expectedFrom', 'expectedTo'];
const INTEGRATION_MODES = ['optimistic-main', 'integration-ref'];
const BRANCH_PREFIX = 'refs/heads/';
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// git-check-ref-format: no control character, no space, and none of ~ ^ : ? * [ \ anywhere in a
// ref name; the structural rules (no "..", no "@{", no leading-dot or ".lock" component, ...) are
// applied per component by isBranchRef below.
const REF_FORBIDDEN = /[\u0000-\u0020\u007f~^:?*\[\\]/;

class ControlInvalidError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ControlInvalidError';
    this.code = 'control_invalid';
  }
}

function controlInvalid(message) {
  throw new ControlInvalidError(message);
}

function refusal(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isText(value) {
  return typeof value === 'string' && value.length > 0 && !CONTROL_CHARS.test(value);
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isOid(value) {
  return typeof value === 'string' && OID_PATTERN.test(value) && !/^0+$/.test(value);
}

function hasExactKeys(value, keys) {
  if (Object.keys(value).length !== keys.length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function isControlV2(control) {
  return isRecord(control) && control.controlVersion === CONTROL_VERSION_V2;
}

// A branch ref this policy is willing to move: fully qualified under refs/heads/ and safe per
// git-check-ref-format, so it can never be read as a revspec operator, a path or an option.
function isBranchRef(value) {
  if (typeof value !== 'string' || !value.startsWith(BRANCH_PREFIX)) return false;
  const name = value.slice(BRANCH_PREFIX.length);
  if (name === '' || name.startsWith('/') || name.endsWith('/') || name.endsWith('.') || name === '@') return false;
  if (name.includes('//') || name.includes('..') || name.includes('@{')) return false;
  if (REF_FORBIDDEN.test(name)) return false;
  return name.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'));
}

// intentId/expectedFrom/expectedTo are ONE intent: either all three are absent (no integration
// transaction is in flight) or all three are present, exact and the same OID width.
function validateIntent(integration) {
  const { intentId, expectedFrom, expectedTo } = integration;
  if (intentId === null && expectedFrom === null && expectedTo === null) return;
  if (!isText(intentId)) controlInvalid('integration intentId must be null or a non-empty id');
  if (!isOid(expectedFrom) || !isOid(expectedTo)) {
    controlInvalid('integration expectedFrom/expectedTo must be non-zero Git OIDs');
  }
  if (expectedFrom.length !== expectedTo.length) {
    controlInvalid('integration expectedFrom/expectedTo must have the same width');
  }
}

// Strict: exact own keys, no unknown keys, and every field checked. A v2 control that is `open`
// still owns a valid integration record — an open publication says nothing about integration, and
// never authorizes an uncertified push (see assertCertifiedPublishAllowed).
function validateIntegration(control) {
  const integration = control.integration;
  if (!isRecord(integration) || !hasExactKeys(integration, INTEGRATION_KEYS)) {
    controlInvalid('integration has missing or unknown fields');
  }
  if (!INTEGRATION_MODES.includes(integration.mode)) controlInvalid('unknown integration mode');
  if (!isBranchRef(integration.ref) || !isBranchRef(integration.validatedRef)) {
    controlInvalid('integration ref and validatedRef must be safe refs/heads/ refs');
  }
  if (integration.ref === integration.validatedRef) {
    controlInvalid('integration ref and validatedRef must differ');
  }
  // Optimistic local main IS the control target branch; mode integration-ref integrates a separate
  // ref instead, and only a certified promotion advances the target. The two modes are exclusive,
  // so an integration-ref control can never name the target branch as its integration ref.
  if (integration.mode === 'optimistic-main' && integration.ref !== BRANCH_PREFIX + control.target) {
    controlInvalid('optimistic-main integration ref must be the control target branch');
  }
  if (integration.mode === 'integration-ref' && integration.ref === BRANCH_PREFIX + control.target) {
    controlInvalid('integration-ref mode must integrate a ref other than the control target');
  }
  if (!isPositiveSafeInteger(integration.generation)) {
    controlInvalid('integration generation must be a positive safe integer');
  }
  validateIntent(integration);
  // The certified-push generation and the local integration generation are one counter: a
  // promotion written for another generation would otherwise authorize a stale publish.
  if (control.promotion !== null && control.promotion.generation !== integration.generation) {
    controlInvalid('promotion generation does not match the integration generation');
  }
  return control;
}

// --- permission checks -------------------------------------------------------------------------

function requireRequestRecord(request, label) {
  if (!isRecord(request)) throw refusal('publication_request_invalid', `${label} request must be a record`);
  return request;
}

function requirePushSha(request) {
  if (!isOid(request.sha)) {
    throw refusal('publication_request_invalid', 'push request carries no valid commit id');
  }
  return request;
}

function requirePublisher(control) {
  // Defensive: the facade already validates both identities, but an absent identity must never be
  // read as "the publisher" by accident (`undefined === undefined`).
  if (!isText(control.installationId) || !isText(control.publisherId)) {
    throw refusal('publisher_required', 'control has no publisher identity');
  }
  if (control.installationId !== control.publisherId) {
    throw refusal('publisher_required', 'control publisher is not the local installation');
  }
  return control;
}

function requireDestination(control, request) {
  const named = isText(request.remote) && isText(request.remoteUrl) && isText(request.remoteBranch);
  if (!named) throw refusal('publication_request_invalid', 'push request must name remote, remoteUrl and remoteBranch');
  const mismatched = request.remote !== control.remote || request.remoteUrl !== control.remoteUrl
    || request.remoteBranch !== control.remoteBranch;
  if (mismatched) throw refusal('publication_target_mismatch', 'push request must target the control remote');
  return request;
}

// LOCAL integration permission (v2 only). Works whatever the publication state is — integration is
// exactly what may happen while publication is held/holding — but only for a request that matches a
// recorded intent, so a move with no intent (or a stale one) is refused instead of guessed.
//
// INTERNAL entry point: publication-policy.js is the public API and validates the whole control
// before delegating here. A new caller must go through the facade rather than this module.
function assertIntegrationAllowed(control, request) {
  if (!isControlV2(control)) {
    throw refusal('integration_intent_required', 'a v2 publication control is required for local integration');
  }
  validateIntegration(control);
  const integration = control.integration;
  requirePublisher(control);
  const intent = requireRequestRecord(request, 'integration');
  if (integration.intentId === null) {
    throw refusal('integration_intent_required', 'no integration intent is recorded');
  }
  const matches = intent.oldOid === integration.expectedFrom && intent.newOid === integration.expectedTo
    && intent.generation === integration.generation && intent.intentId === integration.intentId
    && (intent.ref === undefined || intent.ref === integration.ref);
  if (!matches) throw refusal('integration_stale', 'integration request does not match the recorded intent');
  return { legacy: false };
}

// The protected refs of a v2 control that only a certified promotion may advance: the target branch
// (main) and the validated (certified-prefix) ref. In integration-ref mode neither of them is the
// integration ref, so local integration never reaches them; in optimistic-main mode the target IS
// the integration ref and takes the intent path instead (assertIntegrationAllowed).
function isCertifiedMainRef(control, ref) {
  return ref === BRANCH_PREFIX + control.target || ref === control.integration.validatedRef;
}

// A certified local main/validated move: held publication, a real promotion, and a request bound to
// it field for field — epoch, generation, certificate digest and promotion token, plus
// newOid === promotion.sha and oldOid === promotion.from. `open` grants NOTHING here: an
// uncertified local main move in integration-ref mode is exactly what the eventual boundary forbids.
//
// The ONE exemption is the initial creation of the validated ref, where the caller passes
// oldOid === null (the installed hook resolves a zero old oid against the actual ref first and
// passes null only for a genuine creation). Every other null/malformed/zero oldOid is refused, and
// the target branch has no creation exemption at all.
function assertCertifiedMainUpdateAllowed(control, request) {
  if (!isControlV2(control)) {
    throw refusal('main_frozen', 'a v2 publication control is required for a certified main update');
  }
  validateIntegration(control);
  requirePublisher(control);
  const update = requireRequestRecord(request, 'main update');
  if (update.oldOid !== null && !isOid(update.oldOid)) {
    throw refusal('publication_request_invalid', 'main update must carry null or a real old oid');
  }
  if (!isOid(update.newOid)) {
    throw refusal('publication_request_invalid', 'main update carries no valid commit id');
  }
  if (control.publication !== 'held' || control.promotion === null) {
    throw refusal('main_frozen', 'the protected ref advances only with a certified promotion');
  }
  const promotion = control.promotion;
  const creating = update.oldOid === null;
  if (creating && update.ref !== control.integration.validatedRef) {
    throw refusal('publication_request_invalid', 'only the validated ref may be created');
  }
  const matches = update.newOid === promotion.sha
    && update.epochId === promotion.epochId && update.epochId === control.activeEpochId
    && update.generation === promotion.generation
    && update.certificateDigest === promotion.certificateDigest
    && update.promotionToken === promotion.token
    && (creating || update.oldOid === promotion.from);
  if (!matches) throw refusal('promotion_stale', 'main update does not match the held certificate');
  return { legacy: false };
}

// REMOTE publication permission (v2 only): the certified-prefix gate. Authorization intent only —
// the certificate CONTENT (profiles, receipts, coverage) is produced and verified elsewhere, and a
// matching digest here never proves a test passed. An open or uncertified control never authorizes
// a push, so `open` no longer means "publish freely".
function assertCertifiedPublishAllowed(control, request) {
  if (!isControlV2(control)) {
    throw refusal('certificate_required', 'a v2 publication control is required for a certified push');
  }
  validateIntegration(control);
  const push = requirePushSha(requireRequestRecord(request, 'push'));
  requirePublisher(control);
  requireDestination(control, push);
  if (control.publication === 'holding') throw refusal('publication_held', 'publication is held for this epoch');
  if (control.publication !== 'held' || control.promotion === null) {
    throw refusal('certificate_required', 'no certified promotion is available for this publication');
  }
  const promotion = control.promotion;
  const matches = push.epochId === promotion.epochId && push.epochId === control.activeEpochId
    && push.generation === promotion.generation && push.sha === promotion.sha
    && push.certificateDigest === promotion.certificateDigest && push.promotionToken === promotion.token;
  if (!matches) throw refusal('promotion_stale', 'push certification intent does not match the held promotion');
  return { legacy: false };
}

module.exports = {
  CONTROL_VERSION_V2,
  INTEGRATION_KEY,
  INTEGRATION_KEYS,
  INTEGRATION_MODES,
  ControlInvalidError,
  isBranchRef,
  isControlV2,
  validateIntegration,
  assertIntegrationAllowed,
  isCertifiedMainRef,
  assertCertifiedMainUpdateAllowed,
  assertCertifiedPublishAllowed,
};
