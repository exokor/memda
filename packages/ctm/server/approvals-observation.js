'use strict';
// Hand-split under the file-size cap: the approval-OBSERVATION
// subsystem — shadow-approver observation ledger, admission telemetry, drift alarm and the
// per-session debug ring — moved verbatim out of server/approvals.js. PURE move: the code
// below is byte-identical to its former position inside `createApprovals`, with every
// closed-over dependency passed in explicitly by the caller. `approverDebugRings` is
// returned as the raw Map so the single shared identity survives.

function createApprovalObservation(deps) {
  const {
    crypto,
    env = process.env,
    approvalAgent,
    dbModule,
    sessions,
    approvalObsBatcher,
    detachOwnerMutation,
    recordSessionDiagnostic,
    isStartupMaintenanceQuiet,
    // The Codex version probe is a main-thread process-launch site with its own exemption ledger
    // entry (lib/main-thread-lint-exemptions.json) keyed to server/approvals.js, so it stays there
    // and is injected — the drift alarm calls it through this parameter.
    cachedCodexVersion,
    logger = console,
  } = deps;

  // Debug ring buffer: last N VTerm screen snapshots per session for debugging missed approvals.
  // Exposed via GET /api/approver/debug/:sessionId
  const APPROVER_DEBUG_RING_SIZE = 5;
  const approverDebugRings = new Map(); // sessionId -> Array<{ ts, hasApproval, text, debugLines }>
  const APPROVER_OBSERVATION_DEDUP_MS = 5000;
  const approverObservationDedup = new Map(); // `${session}:${fingerprint}:${decision}:${gate}` -> ts

  function _redactApprovalObservationText(text) {
    let out = String(text || '');
    const home = env.HOME || '';
    if (home) out = out.split(home).join('~');
    out = out
      .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, 'sk-...[redacted]')
      .replace(/\b(xox[baprs]-[A-Za-z0-9-]{12,})\b/g, 'xox...[redacted]')
      .replace(/\b(gh[pousr]_[A-Za-z0-9_]{20,})\b/g, 'gh...[redacted]')
      .replace(/\b([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, '[email-redacted]');
    return out.slice(-4000);
  }

  function _redactApprovalObservationDebugLines(lines) {
    const list = Array.isArray(lines) ? lines : (lines ? [lines] : []);
    return list.slice(-10).map(line => _redactApprovalObservationText(line).slice(-200));
  }

  function _approvalObservationFingerprint(text, providerId) {
    const normalized = String(text || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(-2000);
    return crypto.createHash('sha256')
      .update(`${providerId || ''}\n${normalized}`)
      .digest('hex')
      .slice(0, 16);
  }

  function _approvalObservationParseStatus(text, providerId) {
    if (!text) return 'not_checked';
    try {
      const ctx = approvalAgent.parseApprovalContext(text, providerId);
      return ctx ? 'parsed' : 'parse_failed';
    } catch (e) {
      return `parse_error:${String(e.message || e).slice(0, 80)}`;
    }
  }

  function _recordApprovalObservation(sessionId, msg, defaults = {}) {
    if (!sessionId || typeof dbModule.addApprovalObservation !== 'function') return null;
    // During the boot-quiet window (restore in progress + grace) the scrollback
    // replay re-detects OLD approvals from restored output, flooding the
    // single db-owner worker with diagnostic writes that contend on the cold synced
    // WAL → the worker degrades ("last op: addApprovalObservation") → interactive
    // writes + read-pool ops fall back to the main thread → boot stalls.
    // These boot-replay observations are noise (not real new approvals), so skip them.
    if (isStartupMaintenanceQuiet()) return null;
    const rawText = msg.rawText || msg.text || defaults.rawText || '';
    const providerId = msg.providerId || defaults.providerId || '';
    const rawDetected = !!(msg.rawDetected || msg.hasApproval || defaults.rawDetected);
    const gated = !!(msg.hasApproval || msg.gated || defaults.gated);
    const gateReason = msg.gateReason || msg.reason || defaults.gateReason || '';
    const policyDecision = defaults.policyDecision || msg.policyDecision || (gated ? 'detected' : (rawDetected ? 'gate_miss' : 'none'));
    if (!rawDetected && !gateReason && !policyDecision) return null;
    const fingerprint = _approvalObservationFingerprint(rawText || JSON.stringify(msg.debugLines || []), providerId);
    const dedupKey = `${sessionId}:${fingerprint}:${policyDecision}:${gateReason}`;
    const now = Date.now();
    const last = approverObservationDedup.get(dedupKey) || 0;
    if (now - last < APPROVER_OBSERVATION_DEDUP_MS) return null;
    approverObservationDedup.set(dedupKey, now);
    if (approverObservationDedup.size > 500) {
      for (const [key, ts] of approverObservationDedup) {
        if (now - ts > 60_000) approverObservationDedup.delete(key);
      }
    }
    const parseStatus = defaults.parseStatus || msg.parseStatus || _approvalObservationParseStatus(rawText, providerId);
    let parsedContext = null;
    try {
      parsedContext = rawText ? approvalAgent.parseApprovalContext(rawText, providerId) : null;
    } catch {}
    const sessionCommand = sessions.get(sessionId)?.cmd || '';
    const observation = {
      sessionId,
      providerId,
      source: defaults.source || msg.source || '',
      approvalTool: _redactApprovalObservationText(parsedContext?.toolName || '').slice(-100),
      networkHost: _redactApprovalObservationText(parsedContext?.networkHost || '').trim().toLowerCase().slice(-255),
      commandSummary: _redactApprovalObservationText(parsedContext?.command || '').replace(/\s+/g, ' ').trim().slice(-500),
      sessionCommand: _redactApprovalObservationText(sessionCommand).replace(/\s+/g, ' ').trim().slice(-500),
      rawDetected,
      gated,
      gateReason,
      parseStatus,
      policyDecision,
      decidedBy: defaults.decidedBy || msg.decidedBy || '',
      keystrokeStatus: defaults.keystrokeStatus || msg.keystrokeStatus || '',
      screenFingerprint: fingerprint,
      redactedScreenTail: _redactApprovalObservationText(rawText),
      debugLines: _redactApprovalObservationDebugLines(msg.debugLines || defaults.debugLines || []),
      reasonCode: defaults.reasonCode || msg.reasonCode || '', // in-memory/broadcast only, no DB column
    };
    // This is a very high-frequency main-thread write and is best-effort and
    // fire-and-forget (no caller uses the returned rowid). COALESCE it: enqueue into the
    // approval-observation batcher, which flushes N inserts as ONE db-owner-worker op per window
    // (instead of one op + write-lock acquire per event), holds off while the worker is degraded,
    // and flushes on shutdown. Direct-write fallback only if the enqueue itself throws.
    try {
      approvalObsBatcher.enqueue(observation);
    } catch (e) {
      void detachOwnerMutation('approval-observation-fallback', () => dbModule.addApprovalObservation(observation));
    }
    return null;
  }

  function _recordApprovalAdmissionTelemetry(event) {
    if (!event || event.schemaVersion !== 1) return;
    // The rollout event is deliberately projected onto the existing bounded,
    // batched approval telemetry store. Empty session id is intentional: this
    // privacy contract forbids full session identifiers and content-bearing
    // fields. Each V1 field maps to a bounded categorical column.
    const observation = {
      sessionId: '',
      providerId: event.providerId,
      source: event.source,
      rawDetected: event.frameChanged,
      gated: event.userActive,
      gateReason: event.reasonCode,
      parseStatus: event.interactionKind,
      policyDecision: `approval_admission_event_v1:${event.event}`,
      decidedBy: event.latencyBucket,
      keystrokeStatus: event.outcome,
      screenFingerprint: event.promptIdPrefix,
    };
    try { approvalObsBatcher.enqueue(observation); }
    catch {
      void detachOwnerMutation(
        'approval-admission-telemetry-fallback',
        () => dbModule.addApprovalObservation(observation),
      );
    }
  }

  // Drift alarm: a live approval menu matched NO provider. Make it OBSERVABLE (the whole
  // point — detection drift used to fail silently) via the idiomatic session-diagnostic
  // channel + a throttled warn. Deduped per prompt fingerprint so one parked prompt records
  // once, not per recheck poll.
  const _approvalDriftDedup = new Map(); // `${sessionId}:${fingerprint}` -> ts
  function _recordApprovalDrift(sessionId, drift) {
    if (!sessionId || !drift) return;
    const now = Date.now();
    const key = `${sessionId}:${drift.fingerprint}`;
    if (now - (_approvalDriftDedup.get(key) || 0) < 60_000) return;
    _approvalDriftDedup.set(key, now);
    if (_approvalDriftDedup.size > 500) {
      for (const [k, ts] of _approvalDriftDedup) if (now - ts > 300_000) _approvalDriftDedup.delete(k);
    }
    // Codex is the realistic scrape-drift source (volatile TUI; Claude uses the structured
    // hook), so we version-stamp with the Codex binary. The captured `tail` disambiguates if
    // some other CLI ever drifts.
    const codexVersion = cachedCodexVersion();
    recordSessionDiagnostic(sessionId, 'unrecognized-approval-prompt', {
      source: 'auto-approval-drift',
      kind: drift.kind,
      optionCount: drift.optionCount,
      fingerprint: drift.fingerprint,
      codexVersion,
      tail: drift.tail,
    });
    logger.warn(`[approval-drift] session=${sessionId.slice(0, 8)} a live ${drift.kind} approval menu (${drift.optionCount} options) matched NO provider — likely a CLI prompt-UI change (codex=${codexVersion}). Recognized as a choice, punted to the user.`);
  }

  function _pushDebugSnapshot(sessionId, msg) {
    let ring = approverDebugRings.get(sessionId);
    if (!ring) { ring = []; approverDebugRings.set(sessionId, ring); }
    ring.push({
      ts: Date.now(),
      hasApproval: msg.hasApproval,
      rawDetected: !!msg.rawDetected,
      providerId: msg.providerId || null,
      gateReason: msg.gateReason || msg.reason || null,
      parseStatus: msg.parseStatus || null,
      text: _redactApprovalObservationText(msg.text || '').slice(-2000),
      rawText: _redactApprovalObservationText(msg.rawText || '').slice(-2000),
      debugLines: _redactApprovalObservationDebugLines(msg.debugLines || []),
    });
    if (ring.length > APPROVER_DEBUG_RING_SIZE) ring.shift();
  }
  return {
    approverDebugRings,
    APPROVER_DEBUG_RING_SIZE,
    pushDebugSnapshot: _pushDebugSnapshot,
    recordApprovalObservation: _recordApprovalObservation,
    recordApprovalDrift: _recordApprovalDrift,
    recordApprovalAdmissionTelemetry: _recordApprovalAdmissionTelemetry,
  };
}

module.exports = { createApprovalObservation };
