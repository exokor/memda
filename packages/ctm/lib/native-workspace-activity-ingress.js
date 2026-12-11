'use strict';

// The narrow native workspace-activity ingress, extracted from server.js as a
// dependency-injected responsibility split (not a whitespace compaction). One native record arrives
// from the stream's side channel; this module re-applies the STRICT current provider→CTM mapping (a
// declared CTM id that disagrees with the provider's live mapping is refused, never trusted) and the
// canonical-live-source check before the runtime binds the owner generation. Only the reason code,
// IDs and byte position are ever logged — never commands, output or full paths.
//
// Constructor dependencies — every one is lazy (a getter or a forwarder callback), so building the
// ingress invokes no getter and no runtime callback. That is what lets server.js construct it just
// above `_workspaceTrackingRuntime` and hand that runtime its own `isCurrentNativeActivity` guard:
// ordinary dependency injection, no TDZ and no construction-time side effect.
//   getSession(id)              → the live session object, or null
//   findLiveSessionByAnyId(id)  → the live session for a CTM id OR a provider thread id, or null
//   getSessionStream()          → the live SessionStream (lazy; null until boot wires it)
//   recordSessionDiagnostic(sessionId, event, details)
//   scheduleBranchRecheck(sessionId, delayMs)
//   observeNativeActivity(session, input) → owner/runtime observation promise (lazy forwarder)
const { isBakTranscriptPath } = require('./transcript-source-identity');

// Closed disposition set. Normal traffic (an unrelated record, a duplicate, a source-position
// replay) must NOT write a diagnostic at all, and a repeated identical disposition for one session
// is coalesced — a busy session can otherwise emit one diagnostic per record.
// Only a disposition that names a real mapping/source/capacity problem is reported, exactly once
// per session. Normal traffic — an unrelated record, a duplicate item, a source-position replay,
// an internal session fence — writes nothing at all.
const WORKSPACE_ACTIVITY_REASONS = new Set([
  'unmapped_provider_session', 'ctm_mapping_mismatch', 'provider_thread_mismatch',
  'session_not_live', 'archive_source', 'unmapped_source_path',
  'source_binding_changed', 'source_capacity',
]);

// A native completion can be READ from the canonical rollout before the CTM<->provider
// mapping or the live stream link is installed — the transcript is tailed by the ordinary
// watcher/reconcile lane, while `linkSession` lands later (lib/codex-restore-linker.js:232, the
// restore/link path, or the diagnostic POST route lib/api/session-stream.js:35). Dropping such a
// record loses the workspace it proved until some LATER completion rewrites the transcript, so the
// sidebar badge keeps the old branch. The disposition is still reported exactly as before (the
// guard contract in tests/agent-native-event-pipeline.test.js is unchanged); ADDITIONALLY, a refusal
// that only means "not installed YET" is RETAINED — one record per (declared CTM, provider) pair,
// latest wins — and re-attempted the moment the missing precondition lands, which the stream already
// announces: `SessionStream.linkSession` emits `'link'` (lib/session-stream.js:530). No timer and no
// poll is needed, and the boot wiring (server/parts/60-run-boot.js:922) is untouched. A reason the
// record cannot outgrow (`ctm_mapping_mismatch`, `archive_source`, `unmapped_provider_session`) is
// never retained, and each retained record is re-attempted at most NATIVE_RETRY_ATTEMPTS times.
const NATIVE_RETRY_REASONS = new Set([
  'provider_thread_mismatch', 'session_not_live', 'unmapped_source_path',
]);
const NATIVE_RETRY_ATTEMPTS = 8;
const NATIVE_DEFERRED_CAP = 32;

function createNativeWorkspaceActivityIngress({
  getSession, findLiveSessionByAnyId, getSessionStream, recordSessionDiagnostic,
  scheduleBranchRecheck, observeNativeActivity,
}) {
  // Bounded (256) coalescing map: one diagnostic per (session, reason) pair, never a per-record
  // storm. Instance-scoped, so the ingress owns its own disposition memory.
  const workspaceActivityRejectionSeen = new Map();

  function workspaceActivityRejection(sessionId, reason, details = {}) {
    const code = String(reason || 'unknown');
    if (!WORKSPACE_ACTIVITY_REASONS.has(code)) return;
    const key = `${sessionId || ''}\u0000${code}`;
    if (workspaceActivityRejectionSeen.has(key)) return;
    workspaceActivityRejectionSeen.set(key, code);
    if (workspaceActivityRejectionSeen.size > 256) {
      workspaceActivityRejectionSeen.delete(workspaceActivityRejectionSeen.keys().next().value);
    }
    recordSessionDiagnostic(sessionId || '', 'workspace-activity-rejected', {
      reason: code,
      provider: String(details.provider || ''),
      providerSessionId: String(details.providerSessionId || '').slice(0, 128),
      sourceId: String(details.sourceId || '').slice(0, 200),
      byteStart: Number.isSafeInteger(details.byteStart) ? details.byteStart : null,
      byteEnd: Number.isSafeInteger(details.byteEnd) ? details.byteEnd : null,
    });
  }

  // The canonical native source authority is the live SessionStream's own CURRENT
  // link for this CTM <-> provider pair, exposed by `getLinkedSource`. It is NOT the legacy
  // broadcast/file-info cache that `_activeSessionStreamPath` reads — that function is left
  // untouched for its existing configuration/restore callers. Returns the exact linked file path, or
  // '' when the pair is not linked right now: a read lane that arrives before the live stream link
  // exists is refused rather than accepted from a historical/launch path.
  function linkedNativeSourcePath(ctmSessionId, providerSessionId) {
    const sessionStream = getSessionStream();
    if (!sessionStream || typeof sessionStream.getLinkedSource !== 'function') return '';
    const linked = sessionStream.getLinkedSource(ctmSessionId, providerSessionId);
    return linked && typeof linked.filePath === 'string' ? linked.filePath : '';
  }

  // A native delivery can span an owner/Git await, so the CURRENT provider mapping is
  // re-checked at each async boundary — the tab must still be linked to this provider thread and
  // still own this canonical transcript, or the record is not attributed to it.
  function isCurrentNativeActivity(session, { providerSessionId, sourceFilePath } = {}) {
    if (!session || getSession(session.id) !== session) return false;
    if (providerSessionId && String(session._claudeSessionId || '') !== String(providerSessionId)) return false;
    if (sourceFilePath) {
      // The canonical source authority is the live stream's own CURRENT link for this
      // CTM <-> provider pair — never the legacy broadcast/file-info cache that
      // `_activeSessionStreamPath` reads (that function stays untouched for its existing
      // configuration/restore callers).
      const linkedPath = linkedNativeSourcePath(session.id, providerSessionId || session._claudeSessionId);
      if (!linkedPath || linkedPath !== sourceFilePath) return false;
    }
    return true;
  }

  // The narrow ingress every native activity passes through, whichever lane produced it. The
  // provider thread must be the session's CURRENT native provider mapping (`_claudeSessionId`), the
  // declared CTM id must be that session, and the bytes must come from the session's canonical live
  // transcript — never an executor directory, archive or `.bak` rotation.
  function nativeActivityIngress(providerSessionId, declaredCtmId, sourceFilePath) {
    if (!providerSessionId) return { ok: false, reason: 'unmapped_provider_session' };
    const mapped = findLiveSessionByAnyId(providerSessionId);
    if (!mapped || !mapped.id) return { ok: false, reason: 'unmapped_provider_session' };
    // A direct CTM-id lookup is not a provider-thread claim: the live session must currently be
    // linked to THIS provider thread.
    if (String(mapped._claudeSessionId || '') !== String(providerSessionId)) {
      return { ok: false, reason: 'provider_thread_mismatch', sessionId: mapped.id };
    }
    const declaredId = String(declaredCtmId || '').trim();
    if (declaredId && mapped.id !== declaredId) {
      return { ok: false, reason: 'ctm_mapping_mismatch', sessionId: mapped.id };
    }
    const session = getSession(mapped.id);
    if (!session) return { ok: false, reason: 'session_not_live', sessionId: mapped.id };
    if (isBakTranscriptPath(sourceFilePath)) {
      return { ok: false, reason: 'archive_source', sessionId: session.id };
    }
    // The live stream's own current link for THIS pair is the source authority — exact equality
    // only. Until the link exists the record is unmapped, not accepted from an older path.
    const linkedPath = linkedNativeSourcePath(session.id, providerSessionId);
    if (!linkedPath || linkedPath !== sourceFilePath) {
      return { ok: false, reason: 'unmapped_source_path', sessionId: session.id };
    }
    return { ok: true, session, providerSessionId };
  }

  // The accepted lane: hand the record to the owner/runtime once the mapping and canonical source
  // are PROVEN. Shared by the first attempt and every retained re-attempt.
  function deliverNativeActivity(session, payload) {
    const { activity, provenance } = payload;
    const providerSessionId = String(payload.providerSessionId || payload.agentSessionId || '');
    const result = observeNativeActivity(session, {
      eventId: activity.eventId, actorId: activity.actorId, actorRole: activity.actorRole,
      sourceId: provenance.sourceId, sourceFingerprint: provenance.sourceFingerprint,
      sourceResetReason: provenance.sourceResetReason || null,
      sourceFilePath: provenance.sourceFilePath,
      ino: provenance.ino, readerId: provenance.readerId, resetSerial: provenance.resetSerial,
      providerSessionId,
      // The reader's descriptor/path fence proved the bytes belong to this canonical transcript.
      identityVerified: provenance.identityVerified === true,
      path: activity.path, evidenceKind: activity.evidenceKind, orderingKind: activity.orderingKind,
      phase: activity.phase, observedAt: activity.observedAt, sourceSeq: activity.sourceSeq,
    });
    Promise.resolve(result).then((outcome) => {
      if (outcome?.accepted) scheduleBranchRecheck(session.id, 250);
      // A transient owner/Git failure is retained by the runtime for the next normal drain — it is
      // not a disposition worth reporting on every attempt.
      else if (!outcome?.transient) workspaceActivityRejection(session.id, outcome?.reason || 'not_accepted', { ...payload, providerSessionId });
    }).catch((error) => {
      recordSessionDiagnostic(session.id, 'workspace-tracking-unavailable', { code: error?.code || 'observation_failed' });
    });
  }

  // Retention: at most ONE record per (declared CTM, provider) pair, latest wins. Nothing here
  // holds command text or output — the payload is the narrow envelope the stream emitted. The
  // re-attempt is driven by the stream's own `'link'` announcement, never by a timer or a poll, so
  // the ingress subscribes lazily and detaches again as soon as it holds nothing.
  const deferredNativeActivity = new Map();
  let deferredLinkStream = null;
  let deferredLinkHandler = null;

  function deferredKey(ctmSessionId, providerSessionId) {
    return `${String(ctmSessionId || '')}\u0000${String(providerSessionId || '')}`;
  }

  function detachDeferredLinkListener() {
    if (deferredLinkStream && deferredLinkHandler && typeof deferredLinkStream.off === 'function') {
      deferredLinkStream.off('link', deferredLinkHandler);
    }
    deferredLinkStream = null;
    deferredLinkHandler = null;
  }

  function dropDeferredNativeActivity(key) {
    deferredNativeActivity.delete(key);
    if (deferredNativeActivity.size === 0) detachDeferredLinkListener();
  }

  function attemptDeferredNativeActivity(key) {
    const entry = deferredNativeActivity.get(key);
    if (!entry) return;
    const payload = entry.payload;
    const providerSessionId = String(payload.providerSessionId || payload.agentSessionId || '');
    const attempt = nativeActivityIngress(providerSessionId, payload.ctmSessionId, payload.provenance?.sourceFilePath);
    if (attempt.ok) {
      deferredNativeActivity.delete(key);
      if (deferredNativeActivity.size === 0) detachDeferredLinkListener();
      return deliverNativeActivity(attempt.session, payload);
    }
    entry.attempts += 1;
    // Give up on exhaustion, or the moment the disposition stops being a held-record reason. The
    // refusal was already reported when it happened; the coalescing map makes any further call a
    // no-op unless the reason genuinely changed.
    if (entry.attempts >= NATIVE_RETRY_ATTEMPTS || !NATIVE_RETRY_REASONS.has(attempt.reason)) {
      deferredNativeActivity.delete(key);
      if (deferredNativeActivity.size === 0) detachDeferredLinkListener();
      return workspaceActivityRejection(attempt.sessionId || payload.ctmSessionId, attempt.reason, { ...payload, providerSessionId });
    }
    entry.reason = attempt.reason;
  }

  function flushDeferredNativeActivity() {
    for (const key of [...deferredNativeActivity.keys()]) attemptDeferredNativeActivity(key);
  }

  // Lazily bind to the live stream's `'link'` announcement — the exact write that installs the
  // missing precondition (`linkSession`, lib/session-stream.js:530). One listener, re-bound only if
  // the live stream itself is replaced, and released the moment nothing is retained.
  function ensureDeferredLinkListener() {
    const sessionStream = getSessionStream();
    if (!sessionStream || typeof sessionStream.on !== 'function') return;
    if (deferredLinkStream === sessionStream && deferredLinkHandler) return;
    detachDeferredLinkListener();
    deferredLinkStream = sessionStream;
    deferredLinkHandler = () => flushDeferredNativeActivity();
    sessionStream.on('link', deferredLinkHandler);
  }

  function deferNativeActivity(payload, reason) {
    const providerSessionId = String(payload.providerSessionId || payload.agentSessionId || '');
    const key = deferredKey(payload.ctmSessionId, providerSessionId);
    dropDeferredNativeActivity(key);
    if (deferredNativeActivity.size >= NATIVE_DEFERRED_CAP) {
      const oldest = deferredNativeActivity.keys().next().value;
      dropDeferredNativeActivity(oldest);
    }
    deferredNativeActivity.set(key, { payload, reason, attempts: 0 });
    ensureDeferredLinkListener();
  }

  function observeNativeWorkspaceActivity(payload = {}) {
    const { agentSessionId, ctmSessionId, activity, provenance } = payload;
    if (!activity || !provenance) return;
    const providerSessionId = String(payload.providerSessionId || agentSessionId || '');
    // The record's own native thread must BE the mapped provider session: a record from another
    // thread can never select this tab's foreground workspace.
    if (provenance.nativeThreadId !== providerSessionId) {
      return workspaceActivityRejection(ctmSessionId, 'provider_thread_mismatch', { ...payload, providerSessionId });
    }
    const ingress = nativeActivityIngress(providerSessionId, ctmSessionId, provenance.sourceFilePath);
    if (!ingress.ok) {
      // The disposition is reported exactly as before (coalesced per session+reason)...
      workspaceActivityRejection(ingress.sessionId || ctmSessionId, ingress.reason, { ...payload, providerSessionId });
      // ... and a "not installed YET" refusal ALSO retains the record so the bounded
      // re-attempt can still deliver the workspace it proved once the mapping/link lands.
      if (NATIVE_RETRY_REASONS.has(ingress.reason)) {
        deferNativeActivity({ ...payload, ctmSessionId }, ingress.reason);
      }
      return undefined;
    }
    dropDeferredNativeActivity(deferredKey(ctmSessionId, providerSessionId));
    return deliverNativeActivity(ingress.session, payload);
  }

  return {
    linkedNativeSourcePath, isCurrentNativeActivity, observeNativeWorkspaceActivity,
    workspaceActivityRejection, deferredNativeActivityCount: () => deferredNativeActivity.size,
  };
}

module.exports = { createNativeWorkspaceActivityIngress };
