'use strict';

// Pure classification of a NACK
// disposition string into one of two bounded-cardinality buckets. BASELINE dispositions are
// expected protocol churn (grid/content resync, verification failures, reseed) that the
// server already treats as routine; CLIENT_FAULT dispositions point at a client-side apply
// pipeline problem (owner unavailable, projection recovery stuck, stale generation/epoch) that
// later work will branch on to fence/backoff. This module does NOT branch on this classification
// — it only records it as a fact (recordSessionDiagnostic / episodeTelemetry), so this module has
// zero dependencies and zero side effects: safe to import from both hot-path handlers and tests.
// The browser frame-apply path
// stopped sending content NACKs, the dims/content-surface-grid rejections and the detached-
// projection-recovery/QoS-admission dispositions -- report-only verification and the simpler
// resize-or-adopt rule replace them. Entries removed here (never re-add without a real sender):
// 'base_mismatch', 'surface_degraded', 'verification_error', 'rejected-content-surface-grid',
// 'rejected-apply-owner-unavailable', 'rejected-projection-recovery-started',
// 'rejected-projection-recovery-unavailable', 'rejected-client-unavailable',
// 'rejected-missing-session'.
const BASELINE = Object.freeze(new Set([
  'dimensions_mismatch', 'content_mismatch', 'cursor_mismatch',
  'codec_unavailable', 'rejected-grid', 'rejected-desync', 'rejected-dims',
  'reseed', 'rejected-stale-seed',
]));

const CLIENT_FAULT = Object.freeze(new Set([
  'rejected-apply-error', 'rejected-transform-error',
  'rejected-local-restore',
  'rejected-stale-generation', 'rejected-stale-epoch',
]));

// Unknown/empty dispositions default to 'client-fault' — the conservative bucket for a signal we
// cannot yet explain, so later work's backoff logic never silently treats an unrecognized string as
// routine baseline churn.
function classifyNackDisposition(disposition) {
  const key = String(disposition || '');
  if (BASELINE.has(key)) return 'baseline';
  return 'client-fault';
}

// Exported: how long a client-fault disposition squelches automatic recovery pushes
// once it starts repeating for the same (client, session).
const CLIENT_FAULT_SQUELCH_MS = 10_000;

// Exported for the throttle in lib/ws/state-sync.js handleNack: minimum interval between
// two 'state-sync-nack-blocked' diagnostic rows for the same (clientId, sessionId) when the
// disposition has not changed.
const NACK_DIAG_THROTTLE_MS = 60_000;

module.exports = {
  BASELINE,
  CLIENT_FAULT,
  classifyNackDisposition,
  CLIENT_FAULT_SQUELCH_MS,
  NACK_DIAG_THROTTLE_MS,
};
