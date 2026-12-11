'use strict';

// Probe (mouse-mode handoff): a host's `{ type: 'host-diagnostic', sessionId, event, details }` frame ->
// the manager's optional `onSessionDiagnostic(sessionId, event, details)` hook (server.js's
// recordSessionDiagnostic). `details` is bounded to a few hundred bytes. Report-only: it never
// mutates host or session state and never throws into the host-message path.
const MAX_DETAILS_BYTES = 600;

function hostDiagnosticFrame(manager, sessionId, msg) {
  const hook = manager && manager._onSessionDiagnostic;
  if (!hook || !msg || typeof msg !== 'object') return;
  const event = String(msg.event || '').slice(0, 64);
  if (!event) return;
  let details = msg.details && typeof msg.details === 'object' ? msg.details : {};
  try {
    const bytes = Buffer.byteLength(JSON.stringify(details));
    if (bytes > MAX_DETAILS_BYTES) details = { truncated: true, bytes };
  } catch { details = { truncated: true, unserializable: true }; /* expected: a cyclic details object is reported, not thrown */ }
  try {
    hook(String(sessionId || msg.sessionId || ''), event, details);
  } catch (err) {
    manager.logger?.warn?.(`[session-host-pool] onSessionDiagnostic hook threw: ${err?.message || err}`);
  }
}

module.exports = { hostDiagnosticFrame, MAX_DETAILS_BYTES };
