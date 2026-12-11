'use strict';

const crypto = require('node:crypto');
const store = require('./remote-command-store');
const { SETTLE_DEADLINE_MS } = require('../public/js/core/remote-outcome-codes');
const { CARRIED_INPUT_ACTION, ROOT_PROMPT_ACTION, ROOT_DELIVERY_ACTION } = require('./remote-command-purpose');

// The receipts the completer must NEVER settle — the root prompt flow
// reconciles its own (lib/root-prompt-flow.js#reconcileMissingMarkers).
const SETTLE_EXCLUDED_ACTIONS = new Set([ROOT_PROMPT_ACTION, ROOT_DELIVERY_ACTION, CARRIED_INPUT_ACTION]);
// The replay's `pending` answer carries how long the phone should wait before re-asking.
const SETTLE_RETRY_CAP_MS = 5000;

const AUTH_FAILURE = Object.freeze({ ok: false, error: 'remote_command_auth_unavailable', code: 'remote_command_auth_unavailable', status: 503 });
const CONFLICT = Object.freeze({ ok: false, error: 'remote_command_conflict', code: 'remote_command_conflict', status: 409 });
const UNRESOLVED = Object.freeze({ ok: false, error: 'remote_command_unresolved', code: 'remote_command_unresolved', status: 503, retryable: false });
const DENIAL_CODES = new Set([
  'unauthorized', 'forbidden', 'insufficient_scope', 'remote_action_not_enabled',
  'device_mismatch', 'device_token_required', 'device_token_lookup_failed', 'device_not_found',
  'device_revoked', 'device_profile_mismatch', 'invalid_token', 'missing_token', 'token_revoked', 'token_expired',
  'owner_action_denied', 'owner_scope_required', 'owner_auth_required', 'owner_session_invalid',
  'owner_session_revoked', 'owner_session_expired', 'owner_auth_unavailable', 'remote_command_auth_unavailable',
  'trusted_target_unavailable', 'trusted_target_mismatch', 'message_replay_window_expired',
  'invalid_message_id', 'unknown_message_type', 'unsupported_message_version', 'handler_missing',
  'invalid_prompt_history_direction', 'auth_rule_missing', 'loopback_only', 'bootstrap_local_required',
]);
const IDENTITY_FIELDS = ['submission_id', 'message_id', 'messageId', 'input_id', 'inputId', 'clientMessageId', 'client_message_id'];

function invalid() {
  const error = new Error('Remote command input is invalid');
  error.code = 'CTM_REMOTE_COMMAND_INVALID';
  return error;
}

function isWellFormedUtf16(value) {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const low = value.charCodeAt(index + 1);
      if (!(low >= 0xdc00 && low <= 0xdfff)) return false;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function checkedString(value, max, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > max || (!allowEmpty && value.length === 0)
      || value.trim() !== value || !isWellFormedUtf16(value) || /[\u0000-\u001f\u007f]/u.test(value)) throw invalid();
  return value;
}

function cloneFrozenJson(root) {
  const copies = new WeakMap();
  function visit(value, depth) {
    if (depth > 64) throw invalid();
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') { if (!Number.isFinite(value)) throw invalid(); return value; }
    if (typeof value === 'string') return value;
    if (!value || typeof value !== 'object') throw invalid();
    if (copies.has(value)) return copies.get(value);
    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype : (proto !== Object.prototype && proto !== null)) throw invalid();
    const result = array ? [] : Object.create(null);
    copies.set(value, result);
    const keys = Reflect.ownKeys(value);
    if (array) {
      const length = value.length;
      if (keys.length !== length + 1) throw invalid();
      for (let i = 0; i < length; i += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw invalid();
        result.push(visit(descriptor.value, depth + 1));
      }
    } else {
      if (keys.some((key) => typeof key !== 'string')) throw invalid();
      for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw invalid();
        Object.defineProperty(result, key, { value: visit(descriptor.value, depth + 1), enumerable: true, configurable: false, writable: false });
      }
    }
    return Object.freeze(result);
  }
  return visit(root, 0);
}

function cloneCanonicalJson(value) {
  const digest = store.remoteCommandPayloadHash(value);
  const pinned = cloneFrozenJson(value);
  if (store.remoteCommandPayloadHash(pinned) !== digest) throw invalid();
  return pinned;
}

function safeDenial(value) {
  const code = DENIAL_CODES.has(value?.code) ? value.code : 'unauthorized';
  const status = [400, 401, 403, 404, 409, 429, 503].includes(value?.status) ? value.status : 403;
  return Object.freeze({ ok: false, error: code, code, status });
}

function projectIdentity(raw, receiptId, commandId) {
  const result = cloneCanonicalJson(raw);
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const mutable = Object.create(null);
  for (const key of Object.keys(result)) Object.defineProperty(mutable, key, {
    value: result[key], enumerable: true, configurable: true, writable: true,
  });
  for (const key of IDENTITY_FIELDS) {
    const value = mutable[key];
    if (typeof value !== 'string') continue;
    if (value === receiptId) mutable[key] = commandId;
    else if (key === 'input_id' || key === 'inputId') {
      if (value === `remote:${receiptId}`) mutable[key] = `remote:${commandId}`;
      else if (value === `web:${receiptId}`) mutable[key] = `web:${commandId}`;
    }
  }
  if (mutable.submission && typeof mutable.submission === 'object' && !Array.isArray(mutable.submission)) {
    const nested = Object.create(null);
    for (const key of Object.keys(mutable.submission)) Object.defineProperty(nested, key, {
      value: mutable.submission[key], enumerable: true, configurable: true, writable: true,
    });
    if (nested.message_id === receiptId) nested.message_id = commandId;
    mutable.submission = nested;
  }
  return cloneCanonicalJson(mutable);
}

function sameTuple(a, b) {
  return a.instanceId === b.instanceId && a.action === b.action
    && a.sessionId === b.sessionId && a.payloadHash === b.payloadHash;
}

function authResult(value) {
  if (value?.ok === true) return { ok: true };
  return { ok: false, denial: safeDenial(value) };
}

function receiptMatches(receipt, entry, receiptId, { claimNonce = false, state } = {}) {
  return !!receipt && receipt.receiptId === receiptId
    && receipt.namespaceHash === entry.namespaceHash && receipt.commandId === entry.commandId
    && receipt.instanceId === entry.instanceId && receipt.action === entry.action
    && receipt.sessionId === entry.sessionId && receipt.payloadHash === entry.payloadHash
    && (!claimNonce || receipt.claimNonce === entry.claimNonce)
    && (!state || receipt.state === state);
}

function completedResult(response, entry, receiptId, { claimNonce = false } = {}) {
  if (!response || response.state !== 'completed' || response.acquired !== false
      || !receiptMatches(response.receipt, entry, receiptId, { claimNonce, state: 'completed' })
      || !response.receipt.result || typeof response.receipt.result !== 'object'
      || !response.result || typeof response.result !== 'object') return null;
  try {
    const stored = cloneCanonicalJson(response.receipt.result);
    const returned = store.remoteCommandPayloadHash(response.result);
    if (store.remoteCommandPayloadHash(stored) !== returned) return null;
    return stored;
  } catch {
    return null;
  }
}

function createRemoteCommandCoordinator({ reserve, complete, markUnknown, lookupLegacyPresence, report, settleStaleReceipt, lookupSubmission, now = Date.now }) {
  for (const callback of [reserve, complete, markUnknown, lookupLegacyPresence]) {
    if (typeof callback !== 'function') throw new TypeError('Remote command store callbacks are required');
  }
  const inFlight = new Map();

  function joinedCompleted(value) {
    return value && typeof value === 'object' && typeof value.type === 'string'
      && value.result && typeof value.result === 'object';
  }

  async function authorize(authorizeCallback) {
    try {
      if (typeof authorizeCallback !== 'function') return { ok: false, denial: AUTH_FAILURE };
      return authResult(await authorizeCallback());
    } catch {
      return { ok: false, denial: AUTH_FAILURE };
    }
  }

  async function advisory(operation, code, entry) {
    if (operation === 'markUnknown') {
      try { await markUnknown(entry, code); } catch { /* expected: advisory unknown marker may be unavailable */ }
    }
    if (typeof report === 'function') {
      try { await report(Object.freeze({ operation, code })); } catch { /* expected: reporting is advisory */ }
    }
  }

  async function unresolved(entry, reason) {
    if (entry) await advisory('markUnknown', reason, entry);
    return Object.freeze({ ...UNRESOLVED, ...(entry ? { command_id: entry.commandId } : {}) });
  }

  async function deliver(value, authorizeCallback) {
    const check = await authorize(authorizeCallback);
    return check.ok ? value : check.denial;
  }

  // A replay that finds a `reserved`/`unknown` phone receipt (after the
  // reconcile attempt fails or is absent) settles it from the submission ledger once it is older than
  // SETTLE_DEADLINE_MS. Younger than the deadline it answers the existing `unresolved(...)` plus the
  // `retry_after_ms`, so the phone re-asks instead of reviewing. The settle function and the
  // submission lookup are injected (from the runtime) so tests can stub them; gates the excluded
  // root actions before the age is even read.
  async function settleReplay({ entry, receipt, receiptId, reason, authorize: authorizeCallback }) {
    const enabled = typeof settleStaleReceipt === 'function' && typeof lookupSubmission === 'function'
      && !SETTLE_EXCLUDED_ACTIONS.has(entry.action);
    const createdAt = enabled ? Number(receipt?.createdAt) : NaN;
    if (!enabled || !Number.isFinite(createdAt)) return unresolved(entry, reason);
    const age = now() - createdAt;
    if (age < SETTLE_DEADLINE_MS) {
      const base = await unresolved(entry, reason);
      return Object.freeze({ ...base, retry_after_ms: Math.min(SETTLE_RETRY_CAP_MS, SETTLE_DEADLINE_MS - age) });
    }
    let storedEntry;
    try {
      // Complete with the RECEIPT's own claimNonce (mirrors the reconcile proof path): the replay's
      // freshly minted nonce does not match the row the first attempt wrote.
      storedEntry = Object.freeze({ ...entry, claimNonce: checkedString(receipt.claimNonce, 160) });
    } catch { return unresolved(entry, reason); }
    let submission = null;
    try { submission = await lookupSubmission(entry.commandId); } catch { submission = null; }
    let wrapped;
    try { wrapped = settleStaleReceipt({ action: entry.action, commandId: entry.commandId, submission }); }
    catch { return unresolved(entry, reason); }
    let saved;
    try { saved = await complete(storedEntry, wrapped); } catch { return unresolved(entry, reason); }
    const stored = completedResult(saved, storedEntry, receiptId, { claimNonce: true });
    if (!stored || store.remoteCommandPayloadHash(stored) !== store.remoteCommandPayloadHash(wrapped)) {
      return unresolved(entry, reason);
    }
    const delivered = await deliver(stored, authorizeCallback);
    return delivered === stored ? Object.freeze({ ...stored, duplicate: true }) : delivered;
  }

  async function runLeader({ entry, receiptId, message, body, authorize: authorizeCallback, dispatch, reconcile }) {
    try {
      const reservation = await reserve(entry);
      if (!reservation || typeof reservation !== 'object') return unresolved(entry, 'dispatch_unresolved');
      if (reservation.acquired !== true && reservation.state === 'conflict') return CONFLICT;
      if (reservation.acquired !== true) {
        const receipt = reservation.receipt;
        // A `reserved`/`unknown` phone receipt the reconcile proof could
        // not resolve settles from the submission ledger once older than SETTLE_DEADLINE_MS; younger
        // than that it answers the existing `unresolved(...)` plus `retry_after_ms`. The
        // reconcile attempt (below) still runs first; `fallback` is where it lands on failure.
        const fallback = (targetEntry, reason) => settleReplay({
          entry: targetEntry, receipt, receiptId, reason, authorize: authorizeCallback,
        });
        if (reservation.state === 'completed') {
          const stored = completedResult(reservation, entry, receiptId);
          if (stored) {
            const delivered = await deliver(stored, authorizeCallback);
            return delivered === stored ? Object.freeze({ ...stored, duplicate: true }) : delivered;
          }
          return unresolved(entry, 'dispatch_unresolved');
        }
        if ((reservation.state === 'reserved' || reservation.state === 'unknown')
            && !receiptMatches(receipt, entry, receiptId, { state: reservation.state })) return unresolved(entry, 'dispatch_unresolved');
        if ((reservation.state === 'reserved' || reservation.state === 'unknown')
            && receiptMatches(receipt, entry, receiptId, { state: reservation.state })
            && receipt.reason !== 'reconciliation_required' && typeof reconcile === 'function') {
          let storedEntry;
          try {
            const claimNonce = checkedString(receipt.claimNonce, 160);
            storedEntry = Object.freeze({ ...entry, claimNonce });
          } catch {
            return fallback(entry, 'dispatch_unresolved');
          }
          const beforeLegacy = await authorize(authorizeCallback);
          if (!beforeLegacy.ok) return beforeLegacy.denial;
          let legacy;
          try { legacy = await lookupLegacyPresence(entry.commandId); }
          catch { return fallback(storedEntry, 'reconciliation_required'); }
          if (typeof legacy !== 'boolean' || legacy) return fallback(storedEntry, 'reconciliation_required');
          const beforeProof = await authorize(authorizeCallback);
          if (!beforeProof.ok) return beforeProof.denial;
          let trustedReceipt;
          try { trustedReceipt = cloneCanonicalJson(receipt); }
          catch { return fallback(storedEntry, 'dispatch_unresolved'); }
          let proven;
          let proofFailed = false;
          try {
            proven = await reconcile(Object.freeze({
              entry: storedEntry,
              namespace: Object.freeze({ namespaceHash: entry.namespaceHash, instanceId: entry.instanceId }),
              message,
              body,
              receipt: trustedReceipt,
            }));
          } catch { proofFailed = true; }
          const afterProof = await authorize(authorizeCallback);
          if (!afterProof.ok) return afterProof.denial;
          if (proofFailed) return fallback(storedEntry, 'dispatch_unresolved');
          let wrapped;
          try {
            if (!proven || typeof proven !== 'object' || Array.isArray(proven)) {
              return fallback(storedEntry, 'dispatch_unresolved');
            }
            const projected = projectIdentity(proven, receiptId, entry.commandId);
            wrapped = cloneCanonicalJson({ ok: true, type: message.type, result: projected });
          } catch {
            return fallback(storedEntry, 'dispatch_unresolved');
          }
          let saved;
          try { saved = await complete(storedEntry, wrapped); }
          catch { return fallback(storedEntry, 'completion_unavailable'); }
          const stored = completedResult(saved, storedEntry, receiptId, { claimNonce: true });
          if (!stored || store.remoteCommandPayloadHash(stored) !== store.remoteCommandPayloadHash(wrapped)) {
            return fallback(storedEntry, 'completion_unavailable');
          }
          const delivered = await deliver(stored, authorizeCallback);
          return delivered === stored ? Object.freeze({ ...stored, duplicate: true }) : delivered;
        }
        return fallback(entry, 'dispatch_unresolved');
      }
      const receipt = reservation.receipt;
      if (reservation.state !== 'reserved' || !receiptMatches(receipt, entry, receiptId, { claimNonce: true, state: 'reserved' })) {
        return unresolved(entry, 'dispatch_unresolved');
      }
      let legacy;
      try { legacy = await lookupLegacyPresence(entry.commandId); } catch { return unresolved(entry, 'reconciliation_required'); }
      if (typeof legacy !== 'boolean' || legacy) return unresolved(entry, 'reconciliation_required');
      const beforeDispatch = await authorize(authorizeCallback);
      if (!beforeDispatch.ok) {
        try {
          const saved = await complete(entry, beforeDispatch.denial);
          const stored = completedResult(saved, entry, receiptId, { claimNonce: true });
          if (stored) return deliver(stored, authorizeCallback);
        } catch { /* expected: failed denial persistence is marked unknown below */ }
        return unresolved(entry, 'completion_unavailable');
      }
      let raw;
      try { raw = await dispatch(Object.freeze({ ...message, id: receiptId, body }), entry.commandId); }
      catch { return unresolved(entry, 'dispatch_unresolved'); }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return unresolved(entry, 'dispatch_unresolved');
      let wrapped;
      try {
        const projected = projectIdentity(raw, receiptId, entry.commandId);
        wrapped = cloneCanonicalJson({ ok: !!raw.ok, type: message.type, result: projected });
      } catch { return unresolved(entry, 'dispatch_unresolved'); }
      let saved;
      try { saved = await complete(entry, wrapped); } catch { return unresolved(entry, 'completion_unavailable'); }
      const stored = completedResult(saved, entry, receiptId, { claimNonce: true });
      if (!stored) {
        return unresolved(entry, 'completion_unavailable');
      }
      return deliver(stored, authorizeCallback);
    } catch {
      return unresolved(entry, 'dispatch_unresolved');
    }
  }

  async function execute({ namespace, message, authorize: authorizeCallback, dispatch, reconcile }) {
    if (!namespace || typeof namespace !== 'object' || !message || typeof message !== 'object'
        || typeof dispatch !== 'function') throw invalid();
    const instanceId = checkedString(namespace.instanceId, 160);
    const namespaceHashValue = namespace.namespaceHash;
    if (typeof namespaceHashValue !== 'string' || !/^[a-f0-9]{64}$/u.test(namespaceHashValue)) throw invalid();
    const commandId = checkedString(message.id, 160);
    const action = checkedString(message.type, 128);
    if (message.version !== 1) throw invalid();
    const body = message.body;
    const payloadHash = store.remoteCommandPayloadHash(body);
    const pinnedBody = cloneFrozenJson(body);
    if (store.remoteCommandPayloadHash(pinnedBody) !== payloadHash) throw invalid();
    const sessionSource = body && (body.session_id || body.sessionId || body.id || '');
    const sessionId = checkedString(String(sessionSource), 160, true);
    const pinnedMessage = Object.freeze({ id: commandId, type: action, version: 1, body: pinnedBody });
    const initial = await authorize(authorizeCallback);
    if (!initial.ok) return initial.denial;
    const receiptId = store.remoteCommandReceiptId(namespaceHashValue, commandId);
    const tuple = { instanceId, action, sessionId, payloadHash };
    const current = inFlight.get(receiptId);
    if (current) {
      if (!sameTuple(current, tuple)) return CONFLICT;
      const value = await current.promise;
      const delivered = await deliver(value, authorizeCallback);
      return delivered === value && joinedCompleted(value)
        ? Object.freeze({ ...value, duplicate: true })
        : delivered;
    }
    const entry = Object.freeze({
      namespaceHash: namespaceHashValue, commandId, instanceId, action, sessionId, payloadHash,
      claimNonce: crypto.randomUUID(),
    });
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    const record = { ...tuple, promise };
    inFlight.set(receiptId, record);
    try {
      resolve(await runLeader({ entry, receiptId, message: pinnedMessage, body: pinnedBody, authorize: authorizeCallback, dispatch, reconcile }));
      return await promise;
    } finally {
      if (inFlight.get(receiptId) === record) inFlight.delete(receiptId);
    }
  }

  return Object.freeze({
    execute,
    authorizeAndDeliver(value, authorizeCallback) {
      return deliver(value, authorizeCallback);
    },
  });
}

module.exports = { createRemoteCommandCoordinator, projectIdentity };
