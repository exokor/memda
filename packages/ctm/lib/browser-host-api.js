'use strict';

const crypto = require('node:crypto');

const MAX_BODY_BYTES = 128 * 1024;
const SAFE_ERRORS = Object.freeze({
  BROWSER_BODY_TOO_LARGE: [413, 'managed browser request body is too large'],
  BROWSER_INVALID_JSON: [400, 'managed browser request body must be valid JSON'],
  BROWSER_UNAUTHORIZED: [401, 'managed browser authentication required'],
  BROWSER_SESSION_REQUIRED: [400, 'CTM session is required'],
  BROWSER_CORRELATION_REQUIRED: [400, 'browser call correlation is required'],
  BROWSER_CORRELATION_MISMATCH: [409, 'browser call correlation does not match execution context'],
  BROWSER_METHOD_NOT_ALLOWED: [405, 'managed browser method is not allowed'],
  BROWSER_ROUTE_NOT_FOUND: [404, 'managed browser route not found'],
  BROWSER_CONTEXT_NOT_FOUND: [404, 'browser context not found'],
  BROWSER_URL_REQUIRED: [400, 'browser URL is required'],
  BROWSER_URL_NOT_ALLOWED: [400, 'browser URL must be a valid credential-free HTTPS URL'],
  BROWSER_ORIGIN_INVALID: [400, 'browser origin is invalid'],
  BROWSER_ORIGIN_GRANT_REQUIRED: [409, 'browser origin is not authorized'],
  BROWSER_ORIGIN_CONSENT_INVALID: [409, 'approved browser origin consent is required'],
  BROWSER_CAPABILITY_INVALID: [400, 'browser capability is invalid'],
  BROWSER_CONTROL_NOT_AGENT: [409, 'agent does not control this page'],
  BROWSER_CONTROL_LEASE_STALE: [409, 'browser control lease is stale'],
  BROWSER_PAGE_STALE: [409, 'browser page reference is stale'],
  BROWSER_NAVIGATION_STALE: [409, 'browser navigation reference is stale'],
  BROWSER_RECOVERED_REFERENCE_STALE: [409, 'browser recovered with a new page reference'],
  BROWSER_IDEMPOTENCY_CONFLICT: [409, 'browser operation idempotency conflict'],
  BROWSER_IDEMPOTENCY_KEY_INVALID: [400, 'browser idempotency key is invalid'],
  BROWSER_IDEMPOTENCY_KEY_REQUIRED: [400, 'browser idempotency key is required'],
  BROWSER_PROCESS_LOST: [503, 'managed browser process is unavailable'],
  BROWSER_PROCESS_OWNER_STALE: [409, 'browser context is owned by another CTM process'],
  BROWSER_RUNTIME_UNAVAILABLE: [503, 'managed browser runtime is unavailable'],
  BROWSER_DOCUMENT_GENERATION_UNAVAILABLE: [503, 'managed browser document identity is unavailable'],
  BROWSER_OBSERVATION_INVALID: [502, 'managed browser observation is invalid'],
  BROWSER_OPERATION_TIMEOUT: [504, 'managed browser operation timed out'],
  BROWSER_NAVIGATION_TIMEOUT: [504, 'browser navigation timed out'],
  BROWSER_NAVIGATION_FAILED: [502, 'browser navigation failed'],
  BROWSER_REGISTRY_CORRUPT: [503, 'managed browser registry is unavailable'],
  BROWSER_REGISTRY_VERSION_UNSUPPORTED: [503, 'managed browser registry is unavailable'],
  BROWSER_REGISTRY_UNAVAILABLE: [503, 'managed browser registry is unavailable'],
  BROWSER_REGISTRY_LOCKED: [503, 'managed browser registry is busy'],
  BROWSER_REGISTRY_LIMIT: [409, 'managed browser registry size limit reached'],
  BROWSER_SESSION_CONTEXT_LIMIT: [409, 'managed browser session context limit reached'],
  BROWSER_GLOBAL_CONTEXT_LIMIT: [409, 'managed browser global context limit reached'],
  BROWSER_GRANT_LIMIT: [409, 'managed browser grant limit reached'],
  BROWSER_AUTH_EVIDENCE_INVALID: [409, 'authoritative authentication evidence is required'],
  BROWSER_AUTH_PREDICATE_INVALID: [400, 'authentication completion predicate is invalid'],
  BROWSER_AUTH_DETECTOR_UNAVAILABLE: [503, 'browser authentication detector is unavailable'],
  BROWSER_AUTH_STATE_INVALID: [409, 'browser authentication handoff state is invalid'],
  BROWSER_AUTH_HANDOFF_STALE: [409, 'browser authentication handoff reference is stale'],
  BROWSER_DOM_REF_STALE: [409, 'browser DOM reference is stale'],
  BROWSER_ACTION_INVALID: [400, 'browser action is invalid'],
  BROWSER_ACTION_LIMIT: [413, 'browser action input exceeds its bound'],
  BROWSER_ACTION_APPROVAL_REQUIRED: [409, 'consequential browser action requires explicit approval'],
  BROWSER_ACTION_OUTCOME_UNKNOWN: [409, 'browser action outcome is unknown and requires explicit user retry'],
  BROWSER_SENSITIVE_INPUT_FORBIDDEN: [409, 'sensitive authentication input is unavailable to the agent'],
  BROWSER_ACTION_UNAVAILABLE: [503, 'browser action is unavailable'],
  BROWSER_UPLOAD_PATH_NOT_ALLOWED: [400, 'browser upload path is not allowed'],
  BROWSER_UPLOAD_LIMIT: [413, 'browser upload exceeds the allowed size'],
  BROWSER_UPLOAD_CHANGED: [409, 'browser upload changed while it was being staged'],
  BROWSER_UPLOAD_QUARANTINE_UNAVAILABLE: [503, 'browser upload cannot be atomically quarantined'],
  BROWSER_DOWNLOAD_LIMIT: [413, 'browser download exceeds the allowed size'],
  BROWSER_DOWNLOAD_INVALID: [502, 'browser download result is invalid'],
  BROWSER_CONTEXT_REVOKED: [409, 'browser context was revoked'],
  BROWSER_EXTERNAL_CONSENT_REQUIRED: [409, 'explicit one-tab attachment is required'],
  BROWSER_EXTERNAL_UNAVAILABLE: [503, 'external browser attachment is unavailable'],
  BROWSER_EXTERNAL_INVALID: [502, 'external browser attachment is invalid'],
  BROWSER_EXTERNAL_OUTCOME_UNKNOWN: [409, 'external browser attachment outcome requires reconciliation'],
  BROWSER_EXTERNAL_REVOKE_OUTCOME_UNKNOWN: [409, 'external browser revocation outcome requires reconciliation'],
});

function equalToken(left, right) {
  if (!left || !right) return false;
  const a = crypto.createHash('sha256').update(String(left)).digest();
  const b = crypto.createHash('sha256').update(String(right)).digest();
  return crypto.timingSafeEqual(a, b);
}

function send(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
  return true;
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('request body too large'), { status: 413, code: 'BROWSER_BODY_TOO_LARGE' });
    chunks.push(chunk);
  }
  try { return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; }
  catch { throw Object.assign(new Error('request body must be valid JSON'), { status: 400, code: 'BROWSER_INVALID_JSON' }); }
}

function createBrowserHostApi({ broker, interactionStore = null, token } = {}) {
  if (!broker) throw new TypeError('browser session broker is required');
  if (!token) throw new TypeError('browser API token is required');

  async function handle(req, res, url) {
    if (!url.pathname.startsWith('/api/internal/browser')) return false;
    try {
      const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!equalToken(bearer, token)) throw Object.assign(new Error('authentication required'), { status: 401, code: 'BROWSER_UNAUTHORIZED' });
      const ctmSessionId = String(req.headers['x-ctm-session-id'] || '').trim();
      if (!ctmSessionId || ctmSessionId.length > 512) throw Object.assign(new Error('CTM session is required'), { status: 400, code: 'BROWSER_SESSION_REQUIRED' });
      const providerTurnId = String(req.headers['x-ctm-provider-turn-id'] || '').trim();
      const toolCallId = String(req.headers['x-ctm-tool-call-id'] || '').trim();
      if (!providerTurnId || !toolCallId || providerTurnId.length > 512 || toolCallId.length > 512) {
        throw Object.assign(new Error('browser call correlation is required'), { code: 'BROWSER_CORRELATION_REQUIRED' });
      }
      if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'BROWSER_METHOD_NOT_ALLOWED' });
      const body = await readBody(req);
      for (const [field, authoritative] of [['providerTurnId', providerTurnId], ['toolCallId', toolCallId]]) {
        if (body[field] != null && String(body[field]) !== authoritative) {
          throw Object.assign(new Error('browser call correlation mismatch'), { code: 'BROWSER_CORRELATION_MISMATCH' });
        }
      }
      if (body.callId != null) throw Object.assign(new Error('model callId is not accepted'), { code: 'BROWSER_CORRELATION_MISMATCH' });
      const correlation = { providerTurnId, toolCallId };
      if (url.pathname === '/api/internal/browser/contexts') {
        const result = await broker.createContext({ ...body, ...correlation, ctmSessionId });
        return send(res, 200, { ok: true, result });
      }
      if (url.pathname === '/api/internal/browser/external/attach') {
        const idempotencyKey = `browser_action_${crypto.createHash('sha256').update(JSON.stringify({
          providerTurnId, toolCallId, action: 'attach_external',
        })).digest('hex')}`;
        const result = await broker.attachExternal({ ...body, ...correlation, ctmSessionId, idempotencyKey });
        return send(res, 200, { ok: true, result });
      }
      const match = url.pathname.match(/^\/api\/internal\/browser\/contexts\/([^/]+)\/(navigate|observe|grant-origin|request-capability|action|detect-auth|take-control|hand-back|revoke)$/);
      if (!match) return send(res, 404, { ok: false, code: 'BROWSER_ROUTE_NOT_FOUND' });
      const input = { ...body, ...correlation, contextId: decodeURIComponent(match[1]), ctmSessionId };
      if (match[2] === 'action' && ['click', 'type', 'select', 'download', 'upload'].includes(String(body.operation || ''))) {
        input.idempotencyKey = `browser_action_${crypto.createHash('sha256').update(JSON.stringify({
          providerTurnId, toolCallId, action: body.operation,
        })).digest('hex')}`;
      }
      if (match[2] === 'revoke') input.idempotencyKey = `browser_action_${crypto.createHash('sha256').update(JSON.stringify({
        providerTurnId, toolCallId, action: 'revoke_external',
      })).digest('hex')}`;
      let result;
      if (match[2] === 'navigate') result = await broker.navigate(input);
      else if (match[2] === 'observe') result = await broker.observe(input);
      else if (match[2] === 'action') result = await broker.action(input);
      else if (match[2] === 'detect-auth') result = await broker.beginAuthHandoff(input);
      else if (match[2] === 'take-control') result = await broker.takeUserControl(input);
      else if (match[2] === 'hand-back') result = await broker.completeAuthHandoff(input);
      else if (match[2] === 'revoke') result = await broker.revokeExternal(input);
      else if (match[2] === 'request-capability') result = await broker.requestCapability(input);
      else {
        const invalidConsent = () => Object.assign(new Error('approved browser origin consent is required'), {
          code: 'BROWSER_ORIGIN_CONSENT_INVALID', status: 409,
        });
        if (!interactionStore?.getExternalInteraction || !interactionStore?.getSnapshot) throw invalidConsent();
        let interaction;
        let snapshot;
        try {
          interaction = await interactionStore.getExternalInteraction(String(body.interactionId || ''), { ctmSessionId });
          snapshot = await interactionStore.getSnapshot(interaction.goalId);
        } catch (error) { throw invalidConsent(); }
        const continuation = interaction?.resolution?.continuation;
        const capability = String(body.capability || 'origin_read');
        const origin = String(body.origin || '');
        const requestDigest = String(interaction?.browser?.pendingRequestDigest || '');
        const valid = interaction?.ctmSessionId === ctmSessionId
          && interaction.kind === 'pending_origin_consent' && interaction.status === 'resolved'
          && interaction.resolution?.action === 'approve'
          && interaction.origin === origin && interaction.browser?.contextId === input.contextId
          && interaction.browser?.requiredCapability === capability
          && /^[a-f0-9]{64}$/.test(requestDigest)
          && interaction.contractVersion === snapshot?.goal?.contractVersion && snapshot?.goal?.status === 'active'
          && interaction.providerTurnId === providerTurnId && interaction.toolCallId === toolCallId
          && /^browser\.(?:navigate|click|type|select|scroll|waitFor|download|upload)$/.test(String(continuation?.operationName || ''))
          && continuation.callIdentity?.providerTurnId === providerTurnId
          && continuation.callIdentity?.toolCallId === toolCallId;
        if (!valid) throw invalidConsent();
        const consentProof = { interactionId: interaction.interactionId, contractVersion: interaction.contractVersion,
          action: 'approve', contextId: input.contextId, origin, capability, requestDigest,
          ctmSessionId, providerTurnId, toolCallId };
        const granted = await broker.grantOrigin({ ...input, consentProof });
        result = { ref: granted.ref, origin,
          grant: { origin, capability } };
      }
      return send(res, 200, { ok: true, result });
    } catch (error) {
      const requestedCode = String(error?.code || '');
      const known = SAFE_ERRORS[requestedCode];
      if (!known) return send(res, 500, { ok: false, code: 'BROWSER_INTERNAL_ERROR', error: 'managed browser request failed' });
      const details = {};
      if (['BROWSER_ORIGIN_GRANT_REQUIRED'].includes(requestedCode) && error?.details?.origin) {
        let safeOrigin = '';
        try { safeOrigin = new URL(String(error.details.origin)).origin; }
        catch { safeOrigin = ''; }
        if (safeOrigin) details.origin = safeOrigin;
      }
      if (['BROWSER_ORIGIN_GRANT_REQUIRED', 'BROWSER_RECOVERED_REFERENCE_STALE', 'BROWSER_NAVIGATION_STALE',
        'BROWSER_PROCESS_OWNER_STALE', 'BROWSER_CONTROL_NOT_AGENT', 'BROWSER_CONTROL_LEASE_STALE',
        'BROWSER_PAGE_STALE', 'BROWSER_ACTION_APPROVAL_REQUIRED'].includes(requestedCode)) {
        const ref = error?.details?.ref;
        if (ref && typeof ref === 'object') {
          details.ref = {};
          for (const field of ['contextId', 'pageId', 'leaseGeneration', 'controlOwner']) {
            if (typeof ref[field] === 'string') details.ref[field] = ref[field].slice(0, 512);
          }
          if (Number.isSafeInteger(ref.navigationEpoch)) details.ref.navigationEpoch = ref.navigationEpoch;
        }
      }
      if (requestedCode === 'BROWSER_ACTION_APPROVAL_REQUIRED'
        && /^[a-f0-9]{64}$/.test(String(error?.details?.operationDigest || ''))
        && /^[a-f0-9]{64}$/.test(String(error?.details?.targetFingerprint || ''))
        && /^(?:browser_|snapshot_)[a-zA-Z0-9._:-]+$/.test(String(error?.details?.snapshotRevision || ''))
        && /^(?:click|type|select|download|upload)$/.test(String(error?.details?.operation || ''))) {
        details.operationDigest = String(error.details.operationDigest);
        details.targetFingerprint = String(error.details.targetFingerprint);
        details.snapshotRevision = String(error.details.snapshotRevision).slice(0, 512);
        details.operation = String(error.details.operation);
        let approvalOrigin = '';
        try { approvalOrigin = new URL(String(error.details.origin || '')).origin; }
        catch { approvalOrigin = ''; }
        if (approvalOrigin) details.origin = approvalOrigin;
      }
      if (requestedCode === 'BROWSER_ORIGIN_GRANT_REQUIRED'
        && /^[a-f0-9]{64}$/.test(String(error?.details?.requiredGrant?.requestDigest || ''))) {
        details.requiredGrant = {
          origin: details.origin,
          capability: 'origin_read',
          requestDigest: String(error.details.requiredGrant.requestDigest),
        };
      }
      return send(res, known[0], { ok: false, code: requestedCode, error: known[1],
        ...(Object.keys(details).length ? { details } : {}) });
    }
  }

  return { handle };
}

module.exports = { createBrowserHostApi };
