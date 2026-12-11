'use strict';

// One synchronous browser task: no host/CDP dispatch timestamp can be confused
// with the time at which the DOM was actually observed.
function readSidebarBadgeReadinessSample({ sessionId, t0, clickAtMs }, environment = {}) {
  const root = environment.root || globalThis;
  const escaped = root.CSS?.escape ? root.CSS.escape(sessionId) : sessionId;
  const text = root.document.querySelector(`.session-item[data-session-id="${escaped}"] .status-tag`)?.textContent ?? null;
  const readyAt = root.__ctmReadyChipClearProbe?.[sessionId]?.readyAt;
  return {
    text,
    atMs: t0 == null ? Date.now() - clickAtMs : root.performance.now() - t0,
    readyAtMs: t0 != null && Number.isFinite(readyAt) ? readyAt - t0 : null,
  };
}

function classifySidebarBadgeReadinessSettlement({ text, atMs, readyAtMs }) {
  if (!Number.isFinite(atMs) || !Number.isFinite(readyAtMs) || atMs < readyAtMs) return null;
  return text === 'Running' || text === 'Idle' ? text : null;
}

module.exports = { readSidebarBadgeReadinessSample, classifySidebarBadgeReadinessSettlement };
