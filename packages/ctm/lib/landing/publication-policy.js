'use strict';

// Publication control policy (epoch publication).
// validateControl is pure: it validates a control record and returns it unchanged.

const v2 = require('./publication-policy-v2');

const CONTROL_KEYS = [
  'contract', 'controlVersion', 'revision', 'installationId', 'publisherId', 'target',
  'remote', 'remoteUrl', 'remoteBranch', 'activeEpochId', 'publication', 'owner',
  'reason', 'promotion',
];
// ControlV2 = the v1 keys plus exactly one new key. The key NAME comes from the v2 module so the
// two lists cannot drift; the rest of the v1 key set stays the single source of truth here.
const CONTROL_V2_KEYS = CONTROL_KEYS.concat([v2.INTEGRATION_KEY]);

const PROMOTION_KEYS = ['epochId', 'generation', 'from', 'sha', 'certificateDigest', 'token'];
const PUBLICATION_STATES = ['open', 'holding', 'held'];
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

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

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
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

function isPromotion(promotion) {
  if (!isRecord(promotion) || !hasExactKeys(promotion, PROMOTION_KEYS)) return false;
  if (!isNonEmptyString(promotion.epochId)) return false;
  if (!isPositiveSafeInteger(promotion.generation)) return false;
  if (!isOid(promotion.from) || !isOid(promotion.sha)) return false;
  if (promotion.from.length !== promotion.sha.length) return false;
  if (typeof promotion.certificateDigest !== 'string' || !DIGEST_PATTERN.test(promotion.certificateDigest)) return false;
  if (typeof promotion.token !== 'string' || !DIGEST_PATTERN.test(promotion.token)) return false;
  return true;
}

function validateControl(control) {
  if (!isRecord(control)) controlInvalid('control must be a record');
  const isV2 = control.controlVersion === 2;
  if (!hasExactKeys(control, isV2 ? CONTROL_V2_KEYS : CONTROL_KEYS)) {
    controlInvalid('control has missing or unknown fields');
  }
  if (control.contract !== 1) controlInvalid('unsupported contract version');
  if (control.controlVersion !== 1 && control.controlVersion !== 2) controlInvalid('unsupported control version');
  if (!isPositiveSafeInteger(control.revision)) controlInvalid('revision must be a positive safe integer');
  const identities = ['installationId', 'publisherId', 'target', 'remote', 'remoteUrl', 'remoteBranch'];
  for (const key of identities) {
    if (!isNonEmptyString(control[key])) controlInvalid(`${key} must be a non-empty string`);
  }
  if (control.activeEpochId !== null && !isNonEmptyString(control.activeEpochId)) {
    controlInvalid('activeEpochId must be null or a non-empty string');
  }
  if (!PUBLICATION_STATES.includes(control.publication)) controlInvalid('unknown publication state');
  if (control.owner !== null && !isNonEmptyString(control.owner)) controlInvalid('owner must be null or a non-empty string');
  if (control.reason !== null && !isNonEmptyString(control.reason)) controlInvalid('reason must be null or a non-empty string');
  if (control.promotion !== null && !isPromotion(control.promotion)) controlInvalid('promotion is malformed');
  if (control.publication === 'open') {
    const carriesIntent = control.activeEpochId !== null || control.owner !== null
      || control.reason !== null || control.promotion !== null;
    if (carriesIntent) controlInvalid('an open control must not carry epoch, owner, reason or promotion');
  } else {
    if (control.activeEpochId === null || control.owner === null || control.reason === null) {
      controlInvalid(`${control.publication} control requires epoch, owner and reason`);
    }
    if (control.promotion !== null) {
      if (control.publication !== 'held') controlInvalid('promotion is only valid while held');
      if (control.promotion.epochId !== control.activeEpochId) {
        controlInvalid('promotion epoch does not match the active epoch');
      }
    }
  }
  // v2 only: the integration intent is validated against the record it belongs to (target branch,
  // and the promotion generation it may authorize). v1 behavior above is untouched.
  if (isV2) v2.validateIntegration(control);
  return control;
}

// Policy scope: this module only answers "may this push / main update pass the
// epoch-control gate?". It is ADDITIONAL to — never a substitute for — the live lease
// the caller already holds before mutating a workspace, and the final certificate
// validation on the pushed tip. Failing here refuses; passing here grants nothing.

const AUTHORIZATION_FIELDS = ['epochId', 'generation', 'certificateDigest', 'promotionToken'];

function refusal(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isIntentSupplied(value) {
  return value !== null && value !== undefined;
}

function hasIntent(request, fields) {
  return fields.some((field) => isIntentSupplied(request[field]));
}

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

function requireDestination(control, request) {
  const named = isNonEmptyString(request.remote) && isNonEmptyString(request.remoteUrl)
    && isNonEmptyString(request.remoteBranch);
  if (!named) throw refusal('publication_request_invalid', 'push request must name remote, remoteUrl and remoteBranch');
  const mismatched = request.remote !== control.remote || request.remoteUrl !== control.remoteUrl
    || request.remoteBranch !== control.remoteBranch;
  if (mismatched) throw refusal('publication_target_mismatch', 'push request must target the control remote');
  return request;
}

function requirePublisher(control) {
  if (control.installationId !== control.publisherId) {
    throw refusal('publisher_required', 'control publisher is not the local installation');
  }
  return control;
}

function requireMainRef(request) {
  if (!isNonEmptyString(request.ref)) {
    throw refusal('publication_request_invalid', 'main update request carries no ref');
  }
  return request;
}

function assertPublishPromotion(control, request) {
  const promotion = control.promotion;
  const matches = request.epochId === promotion.epochId && request.epochId === control.activeEpochId
    && request.generation === promotion.generation && request.sha === promotion.sha
    && request.certificateDigest === promotion.certificateDigest
    && request.promotionToken === promotion.token;
  if (!matches) throw refusal('promotion_stale', 'push promotion intent does not match the held certificate');
  return control;
}

function assertMainPromotion(control, request) {
  const promotion = control.promotion;
  const matches = request.oldOid === promotion.from && request.newOid === promotion.sha
    && request.epochId === promotion.epochId && request.epochId === control.activeEpochId
    && request.generation === promotion.generation && request.promotionToken === promotion.token;
  if (!matches) throw refusal('promotion_stale', 'main promotion intent does not match the held certificate');
  return control;
}

function assertPublishAllowed(control, request) {
  if (control === null) {
    const legacyRequest = requirePushSha(requireRequestRecord(request, 'push'));
    if (hasIntent(legacyRequest, AUTHORIZATION_FIELDS)) {
      throw refusal('epoch_not_initialized', 'no epoch control exists on this installation');
    }
    return { legacy: true };
  }
  validateControl(control);
  // A v2 control separates local integration (assertIntegrationAllowed) from remote publication;
  // here it can only ever authorize a certified publish, and an open v2 control authorizes nothing.
  if (control.controlVersion === 2) return v2.assertCertifiedPublishAllowed(control, request);
  const pushRequest = requirePushSha(requireRequestRecord(request, 'push'));
  requirePublisher(control);
  requireDestination(control, pushRequest);
  if (control.publication === 'open') {
    if (hasIntent(pushRequest, AUTHORIZATION_FIELDS)) throw refusal('promotion_stale', 'an open control cannot carry promotion intent');
    return { legacy: false };
  }
  if (control.publication === 'holding' || control.promotion === null) {
    throw refusal('publication_held', 'publication is held for this epoch');
  }
  assertPublishPromotion(control, pushRequest);
  return { legacy: false };
}

function assertMainUpdateAllowed(control, request) {
  if (control === null) return { legacy: true };
  validateControl(control);
  const mainRequest = requireMainRef(requireRequestRecord(request, 'main update'));
  // v2 dispatch: when the target ref IS the integration ref (optimistic main), the local move is
  // authorized by the recorded integration intent — never by the v1 freeze/promotion rules, which
  // would freeze the very ref eventual mode is meant to advance. Every OTHER protected v2 ref (the
  // target in integration-ref mode, and the validated/certified-prefix ref) requires the exact
  // certified promotion: `open` authorizes nothing there, which the v1 branch below would allow.
  if (control.controlVersion === 2 && mainRequest.ref === control.integration.ref) {
    return v2.assertIntegrationAllowed(control, {
      oldOid: mainRequest.oldOid,
      newOid: mainRequest.newOid,
      generation: mainRequest.generation,
      intentId: mainRequest.intentId,
      ref: mainRequest.ref,
    });
  }
  if (control.controlVersion === 2 && v2.isCertifiedMainRef(control, mainRequest.ref)) {
    return v2.assertCertifiedMainUpdateAllowed(control, mainRequest);
  }
  if (mainRequest.ref !== `refs/heads/${control.target}`) return { legacy: false };
  if (control.publication === 'open') return { legacy: false };
  if (control.publication === 'holding' || control.promotion === null) {
    throw refusal('main_frozen', 'main is frozen for this epoch');
  }
  requirePublisher(control);
  assertMainPromotion(control, mainRequest);
  return { legacy: false };
}

// Local integration permission (v2 only). The caller still owes the live queue lease and the
// fsynced journal intent; this answers only "does the request match what was recorded?".
function assertIntegrationAllowed(control, request) {
  if (control === null || control === undefined) {
    throw refusal('epoch_not_initialized', 'no publication control exists on this installation');
  }
  validateControl(control);
  return v2.assertIntegrationAllowed(control, request);
}

// Remote publication permission for a sealed certificate (v2 only). Authorization intent only:
// certificate content production/verification is done elsewhere, and this never substitutes for the caller's
// own publisher-side push admission.
function assertCertifiedPublishAllowed(control, request) {
  if (control === null || control === undefined) {
    throw refusal('epoch_not_initialized', 'no publication control exists on this installation');
  }
  validateControl(control);
  return v2.assertCertifiedPublishAllowed(control, request);
}

module.exports = {
  validateControl,
  assertPublishAllowed,
  assertMainUpdateAllowed,
  assertIntegrationAllowed,
  assertCertifiedPublishAllowed,
};
