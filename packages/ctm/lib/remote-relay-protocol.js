'use strict';

const relayStore = require('./remote-relay-store');
const ownerPolicy = require('./owner-policy');
const { getOwnerActionRule } = require('./owner-action-manifest');
// The peer-admission branch below asks the ONE relay-peer predicate, exactly as every other
// box-side peer branch does — it never compares auth.source to a peer source literal itself.
// lib/remote-command-context.js requires only lib/auth-context.js, lib/auth-rules.js and
// lib/owner-policy.js, none of which requires this module, so this adds no cycle to lib/**.
const { isRelayPeer } = require('./remote-command-context');
// A pool may carry machines of both build families (this build's brand and the open-source
// export's). The phone's envelope TYPE is brand-spelled (`memda.send_message` here, the destination's
// own spelling after the export renames the sender), so an envelope arriving from the other family
// spells a type this registry has never heard of. `familySpellings` returns that type's spelling in
// every family, THIS build's own first; `normalizeMessageType` below picks the one this registry
// knows, and the routed-type set and the dispatch switch then see exactly that spelling.
const { familySpellings } = require('@memda/shared/brand-family');

const REPLAY_WINDOW_MS = 5 * 60 * 1000;
const OWNER_SOURCE = 'microsoft-owner-session';

// AUTHORIZATION LAYERING (not a duplicate of lib/auth-rules.js).
//
// This is the LOCAL envelope relay (`POST /api/remote/messages`) that the phone
// uses for typed, idempotent message delivery with the durable submission ledger
// (ctm_remote_submissions). It is active and current — distinct from the
// deprecated *hosted* "Memda Relay" product.
//
// Authorization is intentionally two-layered, at two different granularities:
//   1. lib/auth-rules.js gates the `/api/remote/messages` HTTP ROUTE
//      (scope=respond) — the transport-level gate every request passes.
//   2. MESSAGE_REGISTRY below gates each ENVELOPE MESSAGE TYPE (scope, risk,
//      step-up, enabled) — finer-grained policy for the action the envelope
//      carries (e.g. high-risk admin types are disabled). The route gate cannot
//      express per-message-type policy, so this layer is additive
//      defense-in-depth, not a second copy of the same rules.
// Keep both in sync conceptually: message types that perform privileged control
// changes require step-up here just as their WS/HTTP equivalents do in
// auth-rules.js. Low-friction paired-device mutations — sending input, waking an
// asleep session, and answering the exact approval request the Mac is showing
// (approval.respond) — stay scope-gated, device-bound, idempotent and audited,
// without a fresh biometric, just like the desktop.
const MESSAGE_REGISTRY = Object.freeze({
  'instance.status': rule('read', 'low', false),
  'sessions.list': rule('read', 'low', false),
  'sessions.get': rule('read', 'low', false),
  'sessions.subscribe': rule('read', 'low', false, { enabled: false }),
  'memda.status': rule('read', 'low', false),

  'session.send_message': rule('respond', 'low', false),
  // Reviving an EXISTING deferred
  // (post-restart, no-PTY) session wakes an already-known CTM session and optionally drains
  // queued phone text; cwd/cmd/args/model come from the stored row (server/parts/55-set-deferred.js
  // :747-752), never from the caller. It is therefore a REPLY-level act, like send_message —
  // `respond`, idempotent and audited (risk high) but no fresh biometric step-up. `create` stays
  // required for every act whose launch parameters come from the caller (WS `create`,
  // POST /api/sessions/resume, resume-deferred, attach).
  'session.activate': rule('respond', 'high', false),
  'session.submit_input': rule('respond', 'medium', false),
  // The two SCREEN input envelopes. They
  // carry exactly the authority of typing today — `respond`, medium risk, no fresh biometric, device
  // bound, idempotent, audited — and are closed-vocabulary: named keys from a fixed table, or text
  // with every control character stripped. `redactBody` is the envelope's OWN statement that a
  // receipt, ledger row or diagnostic must never carry the field in the clear; the store honours it
  // (lib/remote-command-store.js#redactRemoteCommandBodyFields), so a pasted login code is not
  // persisted and no call site has to remember the rule.
  //
  // Every screen envelope's body is `seen_validator` plus its own payload — `keys` (screen_keys),
  // `text`/`enter` (screen_text) or `row`/`col` (screen_click) — and MAY carry the optional integer
  // `after_input_seq`: the `input_seq` the phone's last ack returned, which the step 5b guard reads
  // to tell a deliberate next input on an unchanged frame (Close → "Still open" → Interrupt)
  // from two envelopes minted from one frame. It is never required; the rows declare no body-field
  // schema, so there is nothing to validate here.
  //
  // The proof field is `seen_validator`, not `seen_fingerprint` — the weak validator the
  // phone read off its frame. `seen_fingerprint` is still ACCEPTED and IGNORED for one release (the
  // client and the server ship in the same boot), so it is not rejected here either.
  'session.screen_keys': rule('respond', 'medium', false),
  'session.screen_text': rule('respond', 'medium', false, { redactBody: ['text'] }),
  // The click envelope. Same authority as its siblings and no `redactBody` — a
  // click carries two viewport coordinates, never screen content.
  'session.screen_click': rule('respond', 'medium', false),
  // The terminal-size BORROW the
  // phone sends while its prompt card shows the terminal pane. Same authority class as its screen
  // siblings — `respond`, medium risk, no fresh biometric, device bound, idempotent and audited — and
  // no `redactBody`: the body is a session id, an op and a column count, never screen content. The
  // borrow is server-authoritative (lib/session-geometry-borrow.js) and never touches the geometry
  // lease, so this row grants no new authority over the session — only a temporary width.
  'session.screen_geometry': rule('respond', 'medium', false),
  'session.cancel_stream': rule('respond', 'medium', false),
  'session.prompt_history': rule('respond', 'medium', false),
  'session.select_choice': rule('respond', 'medium', false),
  'memda.send_message': rule('respond', 'low', false),
  'memda.set_model': rule('respond', 'low', false),

  'approval.respond': rule('respond', 'high', false),
  'session.kill': rule('admin', 'high', true, { enabled: false }),
  'session.close': rule('admin', 'high', true, { enabled: false }),
  'network.setup_change': rule('admin', 'high', true, { enabled: false }),
  'ctm.restart': rule('admin', 'high', false, { enabled: false }),
});

// The phone commands that act on ONE
// session and are routed to that session's OWNER. The anchor authorizes the phone's device/step-up
// first and forwards the whole envelope to the box's own POST /api/remote/messages; the box admits
// the pool peer bearer for exactly this closed set and nothing else (`peer_action_not_routable`
// otherwise), and still enforces each type's own `enabled`. One constant, shared by both machines.
const PHONE_OWNER_ROUTED_TYPES = Object.freeze(new Set([
  'sessions.get', 'session.send_message', 'session.activate', 'session.submit_input', 'session.cancel_stream',
  'session.prompt_history', 'session.select_choice', 'approval.respond', 'memda.set_model',
  // The three screen input envelopes act on ONE
  // session, so they belong on the box that owns it, exactly like `session.submit_input` beside them.
  'session.screen_keys', 'session.screen_text', 'session.screen_click',
  // The borrow acts on ONE session — the PTY lives on the box that runs it — so it
  // belongs on that box, exactly like the three screen envelopes above.
  'session.screen_geometry',
  // The
  // phone's Memda chat send. A `chat-*` thread owned by a BOX is a session the box runs, so the
  // send belongs on the box; without this row the hub answered hub-locally for it. Flag only —
  // its own MESSAGE_REGISTRY entry is `respond`/low/enabled, exactly like the `memda.set_model`
  // neighbour, and a hub-LOCAL `chat-*` id is not a mirror, so routePhoneMessage still returns null
  // and the anchor's own sendMemdaMessage runs unchanged.
  'memda.send_message',
]));

function rule(scope, risk, stepUp, extra = {}) {
  const config = {
    scope,
    risk,
    stepUp: !!stepUp,
    enabled: extra.enabled !== false,
  };
  // Only a type that declares a redacted field carries `redactBody`, so every other row (and
  // every public registry payload built from one — `publicRegistry` spreads this object) is
  // byte-identical to before this change.
  if (Array.isArray(extra.redactBody) && extra.redactBody.length) {
    config.redactBody = Object.freeze(extra.redactBody.slice());
  }
  return Object.freeze(config);
}

function publicRegistry() {
  return Object.keys(MESSAGE_REGISTRY).sort().map((type) => ({
    type,
    ...MESSAGE_REGISTRY[type],
  }));
}

function scopeSet(auth) {
  if (auth?.scopes instanceof Set) return auth.scopes;
  return new Set(Array.isArray(auth?.scopes) ? auth.scopes : []);
}

function hasScope(auth, required) {
  const scopes = scopeSet(auth);
  return scopes.has('admin') || scopes.has(required);
}

function safeError(code, message, extra = {}) {
  return { ok: false, error: code, message: message || code, ...extra };
}

/**
 * The ONE normalisation point for an incoming envelope type. A type spelt with the OTHER
 * build family's brand is read as this build's own spelling, so validateEnvelope's registry lookup,
 * PHONE_OWNER_ROUTED_TYPES, the owner-action rule and dispatchMessage's switch all see one spelling.
 *
 * The candidate whose entry this registry KNOWS wins — the destination brand's rename is many-to-one,
 * so a single incoming spelling can stand for several of this build's, and the registry is the oracle
 * that picks between them. A type carrying no brand spelling (every `session.*`/`instance.*`/
 * `approval.*` type) and a type no family knows (`nope.status`) both come back as themselves (the
 * first candidate) and are still refused by validateEnvelope.
 */
function normalizeMessageType(rawType) {
  const raw = String(rawType || '');
  if (!raw) return raw;
  const candidates = familySpellings(raw);
  return candidates.find((candidate) => MESSAGE_REGISTRY[candidate]) || candidates[0];
}

function normalizeEnvelope(raw) {
  const message = raw && typeof raw === 'object' ? raw : {};
  return {
    id: String(message.id || ''),
    type: normalizeMessageType(message.type),
    version: Number(message.version || 1),
    account_id: String(message.account_id || message.accountId || ''),
    instance_id: String(message.instance_id || message.instanceId || ''),
    device_id: String(message.device_id || message.deviceId || ''),
    created_at: message.created_at || message.createdAt || '',
    body: message.body && typeof message.body === 'object' ? message.body : {},
  };
}

function bindTrustedEnvelope(raw, trusted) {
  const descriptor = trusted && typeof trusted === 'object' ? trusted : {};
  if (typeof descriptor.accountId !== 'string' || !descriptor.accountId.trim()
    || typeof descriptor.instanceId !== 'string' || !descriptor.instanceId.trim()
    || (descriptor.deviceId != null && typeof descriptor.deviceId !== 'string')) {
    return safeError('trusted_target_unavailable');
  }
  const message = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const expected = {
    account_id: descriptor.accountId,
    accountId: descriptor.accountId,
    instance_id: descriptor.instanceId,
    instanceId: descriptor.instanceId,
    device_id: descriptor.deviceId || '',
    deviceId: descriptor.deviceId || '',
  };
  for (const key of Object.keys(expected)) {
    const value = message[key];
    if (value == null) continue;
    if (typeof value !== 'string') return safeError('trusted_target_mismatch');
    if (value.trim() && value !== expected[key]) return safeError('trusted_target_mismatch');
  }
  const bound = {
    ...message,
    account_id: descriptor.accountId,
    instance_id: descriptor.instanceId,
    device_id: descriptor.deviceId || '',
  };
  delete bound.accountId;
  delete bound.instanceId;
  delete bound.deviceId;
  return { ok: true, message: bound };
}

function createdAtMs(value, now = Date.now()) {
  if (!value) return now;
  const parsed = Date.parse(value);
  if (Number.isFinite(parsed)) return parsed;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

function validateEnvelope(message, now = Date.now()) {
  if (!message.id || message.id.length > 160) return safeError('invalid_message_id');
  if (!message.type || !MESSAGE_REGISTRY[message.type]) return safeError('unknown_message_type');
  if (message.version !== 1) return safeError('unsupported_message_version');
  const created = createdAtMs(message.created_at, now);
  if (!created || Math.abs(now - created) > REPLAY_WINDOW_MS) {
    return safeError('message_replay_window_expired');
  }
  return { ok: true, created_at_ms: created };
}

function authDecision(message, ruleConfig, auth) {
  if (!auth?.authenticated) return safeError('unauthorized');
  if (auth.source === OWNER_SOURCE || auth.principal?.kind === 'owner') {
    const actionInput = { remoteType: message.type };
    const decision = ownerPolicy.authorizeOwner(auth, getOwnerActionRule(actionInput), actionInput);
    if (!decision.ok) {
      return safeError(decision.code || 'owner_action_denied', decision.code || 'owner_action_denied', {
        status: decision.status,
      });
    }
    if (!ruleConfig?.enabled) return safeError('remote_action_not_enabled');
    if (message.device_id && (!auth.deviceId || message.device_id !== auth.deviceId)) {
      return safeError('device_mismatch');
    }
    return { ok: true };
  }
  // The POOL PEER branch.
  // A forwarded phone command arrives on a peer bearer (either credential class — the env sync peer
  // token or a pool member dialled with the pool secret), which carries no device id (device
  // tokens are the anchor's) — so the device checks below would refuse every routed command with
  // `device_token_required`. The peer is already trusted with the same class of act (`submit-prompt`
  // over the relay), the anchor has ALREADY authorized the phone's device scope/step-up before it
  // forwarded, and this branch still enforces each type's own `enabled`. Everything a peer
  // may reach beyond this closed set is `peer_action_not_routable`.
  if (isRelayPeer(auth)) {
    // A type this machine has switched OFF answers `remote_action_not_enabled` (its own,
    // truthful reason — `session.kill`), and only an ENABLED type outside the routed set is
    // `peer_action_not_routable`. Both are the same 403 class; the order is what makes each refusal
    // name the right reason.
    if (!ruleConfig?.enabled) return safeError('remote_action_not_enabled');
    if (!PHONE_OWNER_ROUTED_TYPES.has(message.type)) return safeError('peer_action_not_routable');
    return { ok: true };
  }
  if (!auth.isLoopback) {
    if (!auth.deviceId) return safeError('device_token_required');
    if (message.device_id && message.device_id !== auth.deviceId) return safeError('device_mismatch');
  }
  // (RFC 6750): a scope refusal names
  // the missing scope machine-readably, so the phone can render its copy from the server's answer
  // ("This phone needs <Scope> access…") instead of hard-coding it.
  if (!hasScope(auth, ruleConfig.scope)) return safeError('insufficient_scope', undefined, { required_scope: ruleConfig.scope });
  // ruleConfig.stepUp was retired (by design decision): a non-loopback caller holding the scope is
  // authorized without a passkey ceremony.
  if (!ruleConfig.enabled) return safeError('remote_action_not_enabled');
  return { ok: true };
}

function sessionIdFromBody(body) {
  return String(body.session_id || body.sessionId || body.id || '');
}

function promptHistoryDirection(body) {
  const direction = String(body.direction || body.history || '').toLowerCase();
  if (direction === 'previous' || direction === 'prev' || direction === 'up') return 'previous';
  if (direction === 'next' || direction === 'down') return 'next';
  return '';
}

async function dispatchMessage(message, context = {}) {
  const handlers = context.handlers || {};
  switch (message.type) {
    case 'instance.status':
      return handlers.instanceStatus ? handlers.instanceStatus(message.body) : { ok: true };
    case 'sessions.list':
      return handlers.listSessions ? handlers.listSessions(message.body) : { ok: true, sessions: [] };
    case 'sessions.get':
      return handlers.getSession ? handlers.getSession(sessionIdFromBody(message.body), message.body) : safeError('handler_missing');
    case 'memda.status':
      return handlers.memdaStatus ? handlers.memdaStatus(message.body) : { ok: true, status: 'unknown' };
    case 'session.send_message':
      return handlers.sendSessionMessage
        ? handlers.sendSessionMessage(sessionIdFromBody(message.body), String(message.body.text || message.body.message || ''), message.body, message)
        : safeError('handler_missing');
    case 'session.activate':
      return handlers.activateSession
        ? handlers.activateSession(sessionIdFromBody(message.body), message.body, message)
        : safeError('handler_missing');
    case 'session.submit_input':
      return handlers.submitSessionInput
        ? handlers.submitSessionInput(sessionIdFromBody(message.body), message.body, message)
        : safeError('handler_missing');
    case 'session.screen_keys':
      return handlers.screenKeys
        ? handlers.screenKeys(sessionIdFromBody(message.body), message.body, message)
        : safeError('handler_missing');
    case 'session.screen_text':
      return handlers.screenText
        ? handlers.screenText(sessionIdFromBody(message.body), message.body, message)
        : safeError('handler_missing');
    case 'session.screen_click':
      return handlers.screenClick
        ? handlers.screenClick(sessionIdFromBody(message.body), message.body, message)
        : safeError('handler_missing');
    case 'session.screen_geometry':
      return handlers.screenGeometry
        ? handlers.screenGeometry(sessionIdFromBody(message.body), message.body, message)
        : safeError('handler_missing');
    case 'session.cancel_stream':
      return handlers.cancelSessionStream
        ? handlers.cancelSessionStream(sessionIdFromBody(message.body), message.body, message)
        : safeError('handler_missing');
    case 'session.prompt_history': {
      const direction = promptHistoryDirection(message.body);
      if (!direction) return safeError('invalid_prompt_history_direction');
      return handlers.navigatePromptHistory
        ? handlers.navigatePromptHistory(sessionIdFromBody(message.body), direction, message.body)
        : safeError('handler_missing');
    }
    case 'session.select_choice':
      return handlers.selectChoice
        ? handlers.selectChoice(sessionIdFromBody(message.body), message.body, message)
        : safeError('handler_missing');
    case 'memda.send_message':
      return handlers.sendMemdaMessage
        ? handlers.sendMemdaMessage(sessionIdFromBody(message.body), String(message.body.text || message.body.message || ''), message.body, message)
        : safeError('handler_missing');
    case 'memda.set_model':
      return handlers.setMemdaModel
        ? handlers.setMemdaModel(sessionIdFromBody(message.body), message.body)
        : safeError('handler_missing');
    case 'approval.respond':
      return handlers.respondApproval
        ? handlers.respondApproval(sessionIdFromBody(message.body), String(message.body.decision || message.body.action || ''), message.body, message)
        : safeError('handler_missing');
    default:
      return safeError('remote_action_not_enabled');
  }
}

function authorizeRemoteEnvelope(rawMessage, auth, now = Date.now()) {
  const message = normalizeEnvelope(rawMessage);
  const validation = validateEnvelope(message, now);
  if (!validation.ok) return { ...validation, status: 400 };
  const decision = authDecision(message, MESSAGE_REGISTRY[message.type], auth || {});
  if (decision.ok) return { ok: true, message };
  const status = Number(decision.status) || (decision.error === 'unauthorized' ? 401 : [
    'insufficient_scope', 'remote_action_not_enabled', 'device_mismatch',
    'device_token_required', 'owner_action_denied', 'owner_scope_required',
    // A peer bearer asking for a type outside PHONE_OWNER_ROUTED_TYPES is refused, not
    // silently unknown — the same 403 class as the other "this caller may not do this" codes.
    'peer_action_not_routable',
  ].includes(decision.error) ? 403 : 400);
  return { ...decision, status };
}

async function handleRemoteMessage(db, rawMessage, context = {}) {
  const message = normalizeEnvelope(rawMessage);
  const now = Number(context.now || Date.now());
  const ruleConfig = MESSAGE_REGISTRY[message.type];
  const validation = validateEnvelope(message, now);
  if (!validation.ok) return validation;

  const auth = context.auth || {};
  const decision = authDecision(message, ruleConfig, auth);
  if (!decision.ok) {
    await relayStore.insertAudit(db, {
      accountId: message.account_id,
      instanceId: message.instance_id,
      deviceId: auth.deviceId || message.device_id,
      sessionId: sessionIdFromBody(message.body),
      action: message.type,
      risk: ruleConfig.risk,
      result: decision.error,
      metadata: { message_id: message.id },
    });
    return decision;
  }

  // Cached receipts are private results: authorize this request before either the
  // request-zone read-pool path or the direct-store fallback can inspect one.
  const duplicate = context.lookupIdempotentResult
    ? await context.lookupIdempotentResult(message.id)
    : relayStore.getIdempotentResult(db, message.id);
  if (duplicate) return { ...duplicate.result, duplicate: true };

  let result;
  try {
    result = await dispatchMessage(message, context);
  } catch (err) {
    result = safeError('handler_failed', err && err.message ? err.message : 'handler_failed');
  }
  const finalResult = {
    ok: !!result?.ok,
    type: message.type,
    result,
  };
  await relayStore.insertAudit(db, {
    accountId: message.account_id,
    instanceId: message.instance_id,
    deviceId: auth.deviceId || message.device_id,
    sessionId: sessionIdFromBody(message.body),
    action: message.type,
    risk: ruleConfig.risk,
    result: finalResult.ok ? 'allow' : (result?.error || 'deny'),
    metadata: { message_id: message.id },
  });
  await relayStore.storeIdempotentResult(db, message, finalResult, now);
  return finalResult;
}

module.exports = {
  MESSAGE_REGISTRY,
  // The closed set of phone commands the owner runs, shared by the anchor's forwarder
  // and the box's peer admission branch.
  PHONE_OWNER_ROUTED_TYPES,
  authorizeRemoteEnvelope,
  bindTrustedEnvelope,
  dispatchMessage,
  handleRemoteMessage,
  normalizeEnvelope,
  publicRegistry,
  validateEnvelope,
};
