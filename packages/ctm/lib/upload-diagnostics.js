'use strict';

// Pure helpers for GET /api/diagnostics/uploads (server.js), factored out so they're testable
// without booting a server.

const CANARY_SESSION_PREFIX = '__ctm_image_canary__:';

// 'error' when uploads themselves are unhealthy (canary failing, or real upload
// failures observed) -- these are the only cases that should look alarming. 'warning' is
// reserved for the upload-latency SLI. 'info' is a deliberately calm tier for a lag/deferral
// that is a KNOWN, self-healing side effect of load shedding -- not a failure.
// '' means not degraded at all.
function computeUploadSeverity({ canaryFailing = false, failureCount = 0, degraded = false, degradedReasons = [] } = {}) {
  if (canaryFailing || Number(failureCount) > 0) return 'error';
  const reasons = Array.isArray(degradedReasons) ? degradedReasons : [];
  if (reasons.includes('upload-p95')) return 'warning';
  if (degraded) return 'info';
  return '';
}

// the identity of one
// degraded RUN, folded with its severity. A steady run keeps one key (so a dismissal survives
// polling), while a new run (new episodeId) or an escalation (info -> warning -> error) produces a
// different key, which is what re-shows a dismissed banner. Pure; '' means "not degraded".
function uploadEpisodeKey({ episodeId = 0, severity = '' } = {}) {
  const id = Number(episodeId);
  if (!Number.isFinite(id) || id <= 0 || !severity) return '';
  return `${id}:${severity}`;
}

// The upload canary runs against the real store with a synthetic session
// (`__ctm_image_canary__:<bootId>`) so its rows share real operator surfaces. Strip those
// sessions out of imageDraftAges and recompute alarmedCount from the remaining entries so a
// canary alarm crossing never inflates the operator-facing count.
function filterCanaryFromAgeSummary(ageSummary, canaryPrefix = CANARY_SESSION_PREFIX) {
  if (!ageSummary || typeof ageSummary !== 'object') return ageSummary;
  const sessions = ageSummary.sessions || {};
  const filteredSessions = {};
  let alarmedCount = 0;
  for (const [sessionId, summary] of Object.entries(sessions)) {
    if (String(sessionId).startsWith(canaryPrefix)) continue;
    filteredSessions[sessionId] = summary;
    alarmedCount += Number(summary && summary.alarmedCount) || 0;
  }
  return { ...ageSummary, sessions: filteredSessions, alarmedCount };
}

// Mark canary-originated timeline rows as synthetic without mutating the ring buffer
// entries the timeline module owns -- callers get shallow copies.
function markSyntheticTimeline(rows, canaryPrefix = CANARY_SESSION_PREFIX) {
  if (!Array.isArray(rows)) return rows;
  return rows.map(row => {
    const sessionId = String((row && row.sessionId) || '');
    if (!sessionId.startsWith(canaryPrefix)) return row;
    return { ...row, synthetic: true };
  });
}

module.exports = {
  CANARY_SESSION_PREFIX,
  computeUploadSeverity,
  uploadEpisodeKey,
  filterCanaryFromAgeSummary,
  markSyntheticTimeline,
};
