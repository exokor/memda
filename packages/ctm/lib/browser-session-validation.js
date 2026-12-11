'use strict';

const crypto = require('node:crypto');

// Validation and public projections shared by browser broker operations.
const MAX_OBSERVATION_BYTES = 48 * 1024;
const MAX_OBSERVATION_FACTS = 100;

// Queue bookkeeping only needs predecessor settlement. The original promise is
// still returned to its caller, so its rejection remains observable there.
function waitForSettlement(promise) {
  return promise.then(() => undefined, () => undefined);
}

function browserError(code, message, status = 409, details = null) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  if (details) error.details = details;
  return error;
}

function required(value, name) {
  const text = String(value || '').trim();
  if (!text || text.length > 512) throw browserError(`BROWSER_${name.toUpperCase()}_REQUIRED`, `${name} is required`, 400);
  return text;
}

function requiredCorrelation(input) {
  return {
    providerTurnId: required(input?.providerTurnId, 'provider_turn_id'),
    toolCallId: required(input?.toolCallId, 'tool_call_id'),
  };
}

function normalizeBrowserUrl(value) {
  let parsed;
  try { parsed = new URL(required(value, 'url')); }
  catch (error) {
    if (error?.code) throw error;
    throw browserError('BROWSER_URL_NOT_ALLOWED', 'browser URL must be a valid HTTPS URL', 400);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw browserError('BROWSER_URL_NOT_ALLOWED', 'browser URL must be HTTPS and contain no credentials', 400);
  }
  parsed.hostname = parsed.hostname.toLowerCase();
  if (parsed.port === '443') parsed.port = '';
  return { url: parsed.href, origin: parsed.origin };
}

function normalizeOrigin(value) {
  const normalized = normalizeBrowserUrl(`${String(value || '').replace(/\/$/, '')}/`);
  if (new URL(normalized.url).pathname !== '/') throw browserError('BROWSER_ORIGIN_INVALID', 'origin must not include a path', 400);
  return normalized.origin;
}

function normalizeObservationHref(value) {
  const text = String(value || '');
  if (!text || text.length > 2_048) throw browserError('BROWSER_OBSERVATION_INVALID', 'managed browser observation is invalid', 502);
  let parsed;
  try { parsed = new URL(text); } catch { throw browserError('BROWSER_OBSERVATION_INVALID', 'managed browser observation is invalid', 502); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw browserError('BROWSER_OBSERVATION_INVALID', 'managed browser observation is invalid', 502);
  }
  parsed.search = '';
  parsed.hash = '';
  return parsed.href;
}

function publicRef(record) {
  const ref = {
    contextId: record.contextId,
    pageId: record.pageId,
    navigationEpoch: record.navigationEpoch,
    leaseGeneration: record.leaseGeneration,
    controlOwner: record.controlOwner,
  };
  if (record.authCycleId) ref.authCycleId = record.authCycleId;
  return ref;
}

function digestObject(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function safeCompletedActionResult(operation, value) {
  if (operation === 'download') return {
    kind: 'download', bytes: value.bytes, sha256: String(value.sha256), mimeType: String(value.mimeType),
  };
  return { kind: 'action', ok: value?.ok === true, documentChanged: value?.documentChanged === true };
}

function publicCompletedActionResult(value) {
  if (value?.kind === 'download') return { bytes: value.bytes, sha256: value.sha256, mimeType: value.mimeType };
  return { ok: value?.ok === true, documentChanged: value?.documentChanged === true };
}

function authActionReplay(record, identity) {
  if (!identity) return null;
  const receipt = record.authActionReceipts?.[identity.key];
  if (!receipt) return null;
  if (receipt.operationDigest !== identity.operationDigest) {
    throw browserError('BROWSER_IDEMPOTENCY_CONFLICT', 'browser auth action idempotency conflict', 409);
  }
  return { ...receipt.result, ref: { ...receipt.result.ref }, receiptId: receipt.receiptId, replayed: true };
}

function sameRef(record, input) {
  return record.pageId === input.pageId && record.navigationEpoch === Number(input.navigationEpoch)
    && record.leaseGeneration === input.leaseGeneration;
}

function requireGrant(record, origin, capability) {
  if (!(record.grants || []).some((grant) => grant.origin === origin && grant.capability === capability)) {
    throw browserError('BROWSER_ORIGIN_GRANT_REQUIRED', 'browser origin is not authorized', 409, { origin });
  }
}

function allowedOrigins(record) {
  return [...new Set((record.grants || []).filter((grant) => grant.capability === 'origin_read')
    .map((grant) => grant.origin))];
}

function requiredGrant(record) {
  const pending = record.pendingConsent;
  if (!pending) return null;
  return { origin: pending.origin, capability: pending.capability, requestDigest: pending.requestDigest };
}

function projectObservation(observed) {
  const invalid = () => { throw browserError('BROWSER_OBSERVATION_INVALID', 'managed browser observation is invalid', 502); };
  if (!observed || typeof observed !== 'object' || Array.isArray(observed)
    || !Array.isArray(observed.facts) || observed.facts.length > MAX_OBSERVATION_FACTS) invalid();
  const allowedTop = new Set(['url', 'documentGeneration', 'title', 'facts', 'blockedOrigin', 'screenshot']);
  if (Object.keys(observed).some((key) => !allowedTop.has(key))) invalid();
  const projected = {
    url: required(observed.url, 'url'),
    documentGeneration: required(observed.documentGeneration, 'document_generation'),
    title: String(observed.title || '').slice(0, 512),
    facts: [],
  };
  if (observed.blockedOrigin != null) projected.blockedOrigin = normalizeOrigin(observed.blockedOrigin);
  for (const fact of observed.facts) {
    if (!fact || typeof fact !== 'object' || Array.isArray(fact)
      || !['heading', 'text', 'link', 'button', 'textbox', 'select'].includes(fact.kind)
      || typeof fact.text !== 'string' || fact.text.length > 500) invalid();
    const allowed = new Set(['kind', 'text']);
    const safe = { kind: fact.kind, text: fact.text };
    if (fact.ref != null) {
      allowed.add('ref');
      if (!/^dom:[a-zA-Z0-9._:-]{1,240}$/.test(String(fact.ref))) invalid();
      safe.ref = String(fact.ref);
    }
    if (fact.kind === 'heading') {
      allowed.add('level');
      if (!Number.isSafeInteger(fact.level) || fact.level < 1 || fact.level > 6) invalid();
      safe.level = fact.level;
    }
    if (fact.kind === 'link') {
      allowed.add('href');
      if (fact.href != null) {
        if (typeof fact.href !== 'string' || fact.href.length > 2_048) invalid();
        safe.href = normalizeObservationHref(fact.href);
      }
    }
    if (Object.keys(fact).some((key) => !allowed.has(key))) invalid();
    projected.facts.push(safe);
  }
  if (observed.screenshot != null) {
    const screenshot = observed.screenshot;
    if (!screenshot || typeof screenshot !== 'object' || Array.isArray(screenshot)) invalid();
    if (screenshot.captured === false) {
      if (!['sensitive_controls_present', 'entered_values_present', 'inspection_incomplete',
        'same_document_privacy_unprovable'].includes(screenshot.reason)
        || Object.keys(screenshot).some((key) => !['captured', 'reason'].includes(key))) invalid();
      projected.screenshot = { captured: false, reason: screenshot.reason };
    } else {
      if (screenshot.mimeType !== 'image/png' || !Number.isSafeInteger(screenshot.bytes) || screenshot.bytes < 0
        || !/^[a-f0-9]{64}$/.test(String(screenshot.sha256 || ''))
        || typeof screenshot.capturedAt !== 'string' || !Number.isFinite(Date.parse(screenshot.capturedAt))
        || Object.keys(screenshot).some((key) => !['mimeType', 'bytes', 'sha256', 'capturedAt'].includes(key))) invalid();
      projected.screenshot = { mimeType: 'image/png', bytes: screenshot.bytes,
        sha256: screenshot.sha256, capturedAt: screenshot.capturedAt };
    }
  }
  if (Buffer.byteLength(JSON.stringify(projected)) > MAX_OBSERVATION_BYTES) invalid();
  return projected;
}

module.exports = {
  waitForSettlement, browserError, required, requiredCorrelation, normalizeBrowserUrl, normalizeOrigin,
  publicRef, digestObject, safeCompletedActionResult, publicCompletedActionResult,
  authActionReplay, sameRef, requireGrant, allowedOrigins, requiredGrant, projectObservation,
};
