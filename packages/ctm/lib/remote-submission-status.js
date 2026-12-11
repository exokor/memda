'use strict';

const { normalizeRecoveryAction } = require('./prompt-submission-contract');

// A status write REBUILDS
// `result` from the fixed key set below, which would otherwise DROP the enqueuer's origin stamp — the one
// written when the submission record was created (lib/api/remote-sessions/parts/01-functions.js
// #_createSubmissionRecordWithProvenance) and threaded through every status write of that submission
// (#storeStatus). Carrying it forward is what lets the queue-autosend drain read `row.result.originStamp`
// back and name the surface the owner typed on (server/parts/13-remote-terminal.js). A stamp is DATA,
// never authority: only a plain object that serializes inside ORIGIN_STAMP_MAX_BYTES is kept, and
// anything else (a string, an array, an oversized or unserializable value) is dropped, exactly as if the
// key had never been passed. Returns a spread fragment so every other caller's `result` is byte-identical.
const ORIGIN_STAMP_MAX_BYTES = 2048;
function originStampPassThrough(stamp) {
  if (!stamp || typeof stamp !== 'object' || Array.isArray(stamp)) return {};
  try {
    return JSON.stringify(stamp).length <= ORIGIN_STAMP_MAX_BYTES ? { originStamp: stamp } : {};
  } catch {
    /* expected: an unserializable value is not a stamp -> the row is written without it */
    return {};
  }
}

function createRemoteSubmissionStatusWriter(deps = {}) {
  const required = ['getDb', 'getDbPath', 'getInstanceId', 'getSession', 'updateRemoteSubmission',
    'publicSubmission', 'remoteSubmissionIdentity', 'broadcastSubmissionStatus',
    'broadcastLegacyLoopbackStatus', 'isWebPromptSubmission', 'submitterMap', 'redact',
    'buildPromptStatus', 'broadcastPromptStatus', 'counters', 'runtimeResultForStatus',
    'recordRuntimeInputResult', 'recordSessionDiagnostic', 'send', 'clients', 'broadcastAll', 'errorSink',
    'isRootDeliveryJobLifetimeCurrent'];
  for (const name of required) {
    if (typeof deps[name] === 'undefined' || deps[name] === null) throw new TypeError(`Remote submission status writer requires ${name}`);
  }
  for (const name of ['getDb', 'getDbPath', 'getInstanceId', 'getSession', 'updateRemoteSubmission',
    'publicSubmission', 'remoteSubmissionIdentity', 'broadcastSubmissionStatus',
    'broadcastLegacyLoopbackStatus', 'isWebPromptSubmission', 'redact', 'buildPromptStatus',
    'broadcastPromptStatus', 'runtimeResultForStatus', 'recordRuntimeInputResult',
    'recordSessionDiagnostic', 'send', 'broadcastAll', 'isRootDeliveryJobLifetimeCurrent']) {
    if (typeof deps[name] !== 'function') throw new TypeError(`Remote submission status writer requires ${name}`);
  }
  const isCurrentLifetime = (hasLifetime, lifetime, sessionId, messageId, db, dbPath, instanceId, session) => {
    if (deps.getDb() !== db || deps.getDbPath() !== dbPath || deps.getInstanceId() !== instanceId
        || deps.getSession(sessionId) !== session) return false;
    if (!hasLifetime) return true;
    if (!lifetime) return false;
    return deps.isRootDeliveryJobLifetimeCurrent(lifetime, sessionId, messageId)
      && lifetime.databaseHandle === db && lifetime.instanceId === instanceId
      && lifetime.sessionId === sessionId && lifetime.parentReceiptId === messageId
      && lifetime.session === session;
  };

  return async function storeRemoteSubmissionStatus(sessionId, messageId, status, details = {}, rootJobLifetime) {
    const cleanMessageId = String(messageId || '').trim();
    if (!cleanMessageId) return null;
    let db;
    let dbPath;
    let instanceId;
    let session;
    const hasRootJobLifetime = rootJobLifetime !== undefined;
    try {
      db = deps.getDb();
      dbPath = deps.getDbPath();
      instanceId = deps.getInstanceId();
      session = deps.getSession(sessionId);
    } catch { return null; }
    let stale = false;
    const isCurrent = () => {
      if (stale) return false;
      let current = false;
      try { current = isCurrentLifetime(hasRootJobLifetime, rootJobLifetime, sessionId,
        cleanMessageId, db, dbPath, instanceId, session) === true; }
      catch { current = false; }
      if (!current) stale = true;
      return current;
    };
    // A write refused by its delivery
    // lifetime names itself, so a dropped status is never silent. Only a refusal whose lifetime still
    // holds THIS SAME DB/instance (`committed: true`) is reported: if the identity itself moved, the
    // record would be written into the wrong database, so that refusal stays silent (and an
    // unavailable explain() is silent for the same reason). The writer's own `!isCurrent()` refusals
    // (the identity moved mid-write) stay silent for exactly that reason. No return, status or timing
    // changes; a throwing sink can never alter the write's outcome.
    const stopped = (exit, extra) => {
      try {
        deps.recordSessionDiagnostic(sessionId, 'remote-submission-observe-stopped',
          Object.assign({ messageId: cleanMessageId, attempt: Number.isInteger(details.attempts) ? details.attempts : 0, exit }, extra || {}));
      } catch { /* expected: diagnostics never alter delivery */ }
    };
    if (hasRootJobLifetime) {
      let validLifetime = false;
      try { validLifetime = !!rootJobLifetime
        && deps.isRootDeliveryJobLifetimeCurrent(rootJobLifetime, sessionId, cleanMessageId) === true; }
      catch { validLifetime = false; }
      if (!validLifetime) {
        let lifetime;
        try { lifetime = rootJobLifetime && typeof rootJobLifetime.explain === 'function' ? rootJobLifetime.explain() : undefined; }
        catch { lifetime = undefined; } // expected: diagnostics never alter delivery
        if (lifetime && lifetime.committed === true) stopped('write_lifetime_refused', { status, lifetime });
        return null;
      }
    }
    if (!isCurrent()) return null;

    let row = null;
    let storeError = false;
    const result = {
      reason: details.reason || '',
      message: details.message || '',
      retryable: details.retryable === true,
      // Persisted next to `retryable` so a reloaded row (or any later
      // frame built from `row.result`) carries the same recovery verdict the
      // direct reply carried. Same normalization as publicSubmissionStatus.
      recoveryAction: normalizeRecoveryAction(details.recoveryAction, details.retryable === true),
      source: details.source || '',
      evidence_source: details.evidenceSource || details.evidence_source || '',
      observed_at: Date.now(),
      // The runtime's own refusal code beside the client-contract `reason` (root-prompt-flow's
      // unresolved branch). Only a bounded token is kept, and only when one was given, so every
      // other caller's row is unchanged.
      ...(typeof details.runtime_code === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(details.runtime_code)
        ? { runtime_code: details.runtime_code } : {}),
      // The enqueuer's origin stamp survives this rebuild (validated, bounded, data
      // only — see originStampPassThrough) so the queue-autosend drain can still name the owner surface.
      ...originStampPassThrough(details.originStamp),
    };
    try {
      if (!isCurrent()) return null;
      // `accepted_at` means "the TRANSCRIPT shows the brief", which
      // stamps as `durable_user_message_seen`. A launch-class status (`launched_with_prompt`) is
      // deliberately NOT in this set: the row stays non-final with `accepted_at` NULL until a
      // transcript turn proves the TL read the brief.
      const accepted = status === 'accepted_by_terminal' || status === 'durable_user_message_seen'
        || status === 'response_started' || status === 'queued_by_agent';
      row = await deps.updateRemoteSubmission(db, cleanMessageId, {
        status, result, attempts: details.attempts,
        acceptedAt: accepted ? Date.now() : null,
        lastError: status === 'failed' || status === 'needs_attention' || status === 'blocked'
          ? (details.message || details.reason || status) : '',
      });
    } catch (error) {
      if (!isCurrent()) return null;
      storeError = true;
      deps.recordSessionDiagnostic(sessionId, 'remote-submission-status-store-error', {
        messageId: cleanMessageId, status, storeError: true,
        error: error && error.message ? error.message : String(error || ''),
      });
    }
    if (!isCurrent()) return null;

    const payload = deps.redact({ type: 'remote-submission-status', sessionId,
      messageId: cleanMessageId, status, result, submission: deps.publicSubmission(row) });
    const privateRemoteId = cleanMessageId.startsWith('remote-v2:');
    let privateIdentity = null;
    if (privateRemoteId) {
      if (/^remote-v2:[a-f0-9]{64}$/u.test(cleanMessageId)) {
        if (!isCurrent()) return null;
        privateIdentity = await deps.remoteSubmissionIdentity(cleanMessageId, sessionId, row,
          { dbPath, isCurrent });
        if (!isCurrent()) return null;
      }
      if (privateIdentity) {
        if (!isCurrent()) return null;
        await deps.broadcastSubmissionStatus({ identity: privateIdentity, sessionId, status, result, row,
          clients: deps.clients(), send: deps.send, redact: deps.redact,
          buildRootPromptStatus: deps.buildPromptStatus, isCurrent });
        if (!isCurrent()) return null;
      }
    } else if (deps.isWebPromptSubmission(row) || deps.submitterMap.has(cleanMessageId)) {
      if (!isCurrent()) return null;
      try { deps.broadcastAll(payload); }
      catch (error) {
        if (isCurrent()) deps.errorSink.report('broadcast:remote-submission-status', error, { sessionId });
      }
      if (!isCurrent()) return null;
    } else {
      if (!isCurrent()) return null;
      deps.broadcastLegacyLoopbackStatus(payload, deps.clients(), deps.send);
      if (!isCurrent()) return null;
    }

    if (!isCurrent()) return null;
    if (deps.isWebPromptSubmission(row) || deps.submitterMap.has(cleanMessageId)) {
      const publicPayload = privateRemoteId
        ? deps.buildPromptStatus(sessionId, cleanMessageId, status, result,
          privateIdentity ? { ...row, _remoteCommand: privateIdentity } : row)
        : deps.broadcastPromptStatus(sessionId, cleanMessageId, status, result, row, payload);
      if (!isCurrent()) return null;
      if (privateRemoteId && (status === 'received' || publicPayload.status !== 'accepted')) {
        deps.counters.increment(result.source || 'unknown', publicPayload.status);
      }
      const runtimeResult = deps.runtimeResultForStatus(publicPayload.status);
      if (runtimeResult && isCurrent()) {
        deps.recordRuntimeInputResult(sessionId, session, {
          inputId: `web:${cleanMessageId}`, source: result.source || 'unknown', action: 'submit-prompt',
          metadata: { clientMessageId: cleanMessageId, signal: publicPayload.signal || '' },
        }, runtimeResult, result.reason || publicPayload.status);
      }
    }
    if (!isCurrent()) return null;
    deps.recordSessionDiagnostic(sessionId, 'remote-submission-status', {
      messageId: cleanMessageId, status, reason: result.reason, source: result.source, storeError,
    });
    return row;
  };
}

module.exports = { createRemoteSubmissionStatusWriter };
