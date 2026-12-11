'use strict';

/*
 * upload-banner-state.js — single source of truth for what the "Uploads degraded" banner
 * (#upload-degraded-banner) says, and whether it is dismissed for the current EPISODE.
 *
 * index.html's pollUploadDegradedStatus only fetches and paints; this file owns the decision and
 * the wording, so the copy has exactly one home and the transitions are unit-testable. Two facts
 * bracket the right behavior:
 *
 *   - A dismissal is per EPISODE, never permanent. The server's `episodeKey`
 *     ("<episodeId>:<severity>") is stable for one degraded run and changes on a new run or on an
 *     escalation (info -> warning -> error), so a dismissal stored against one key stops
 *     suppressing the moment the fact changes. There is no TTL and no "suppress" flag; a healthy
 *     status clears the stored key (the same shape as the provider-routing banner).
 *
 *   - A failed poll is not a cleared fact. One or two failed polls keep whatever the banner already
 *     says ('keep'); only THREE consecutive failures (>= 45 s at the 15 s cadence) hide it, and the
 *     next successful poll is authoritative again.
 *
 * Pure: no DOM, no fetch, no clock, no storage. index.html owns the wiring;
 * tests/upload-banner-state.test.js pins the decision table.
 */

(function initUploadBanner(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CTMUploadBanner = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildUploadBanner() {
  const FAILED_POLL_LIMIT = 3; // Three consecutive failed polls (>= 45 s) hide the banner
  const KEEP = 'keep';         // "no new fact" — leave the DOM exactly as it is
  const CANARY_FALLBACK_CODE = 'CTM_IMAGE_CANARY_FAILED';

  function _hidden(severity, episodeKey, clearDismissed) {
    return {
      show: false,
      severity: severity,
      title: '',
      message: '',
      episodeKey: episodeKey,
      clearDismissed: clearDismissed,
    };
  }

  // The five copy branches, in precedence order (the same branches index.html inlined before).
  // `severity` alone cannot pick the copy: a failing canary is an 'error' fact whose
  // message is the canary's, and a host stall is an 'info' fact with its own calm wording.
  function copyFor(status, severity, hostStall) {
    const canary = status.canary || {};
    const infoTitle = hostStall ? 'Mac is busy' : 'Image indexing catching up';
    if (canary.state === 'failing') {
      return {
        title: severity === 'info' ? infoTitle : 'Uploads degraded',
        message: `Image upload self-check failed (${canary.code || CANARY_FALLBACK_CODE}). `
          + 'Uploads may fail until the service recovers.',
      };
    }
    if (hostStall) {
      const n = (status.hostStall && status.hostStall.samples) || 0;
      const maxMs = (status.hostStall && status.hostStall.maxMs) || 0;
      return {
        title: infoTitle,
        message: `${n} image upload${n === 1 ? '' : 's'} ${n === 1 ? 'was' : 'were'} delayed by up `
          + `to ${(maxMs / 1000).toFixed(1)} s by a host stall and succeeded.`,
      };
    }
    if (severity === 'info') {
      return { title: 'Image indexing catching up', message: 'The system is busy; image indexing is catching up. Uploads are working normally.' };
    }
    if (severity === 'error') {
      return { title: 'Uploads degraded', message: 'Recent image uploads failed. Retry or check diagnostics.' };
    }
    return { title: 'Uploads degraded', message: 'Image uploads are slower or less reliable than expected.' };
  }

  /*
   * decide({ status, dismissedKey, consecutiveFailures }) -> { show, severity, title, message, episodeKey, clearDismissed }
   *
   *   status == null (failed poll)                  -> show: consecutiveFailures < 3 ? 'keep' : false
   *   !status.degraded || !severity                 -> show:false, clearDismissed:true
   *   status.episodeKey === dismissedKey            -> show:false (this episode is dismissed)
   *   otherwise                                     -> show:true with the branch's title/message
   *
   * `severity` falls back to 'warning' for an older server that reports degraded without a tier;
   * `episodeKey` falls back to "<episodeId>:<severity>" for an older server that reports the id
   * but not the folded key, so dismissal still works there.
   */
  function decide({ status, dismissedKey, consecutiveFailures } = {}) {
    // A failed poll (network error, non-2xx, or a body that is not an object) carries no fact.
    // 1-2 in a row -> keep the DOM as is; 3 in a row -> hide. A failure never clears the
    // stored dismissal, because it is not evidence of recovery.
    if (!status || typeof status !== 'object') {
      // An unknown count (omitted/NaN) is read as the FIRST failure: hiding the banner takes
      // positive evidence of three failures, never a missing argument.
      const failures = Number(consecutiveFailures) || 0;
      return {
        show: failures < FAILED_POLL_LIMIT ? KEEP : false,
        severity: '',
        title: '',
        message: '',
        episodeKey: '',
        clearDismissed: false,
      };
    }

    const severity = status.severity || (status.degraded ? 'warning' : '');
    // Healthy (or a server that cannot name a tier): the run is over. Drop the stored dismissal so
    // the NEXT episode shows instead of staying silently suppressed.
    if (!status.degraded || !severity) return _hidden('', '', true);

    const episodeKey = String(status.episodeKey || (status.episodeId ? `${status.episodeId}:${severity}` : ''));
    // Dismissed for exactly this episode: stay hidden. A new episodeId or an escalated severity
    // produces a different key, so it re-shows on its own.
    if (episodeKey && episodeKey === String(dismissedKey || '')) return _hidden(severity, episodeKey, false);

    const hostStall = severity === 'info'
      && Array.isArray(status.degradedReasons)
      && status.degradedReasons.includes('host-stall');
    const copy = copyFor(status, severity, hostStall);
    return {
      show: true,
      severity: severity,
      title: copy.title,
      message: copy.message,
      episodeKey: episodeKey,
      clearDismissed: false,
    };
  }

  return {
    decide,
    copyFor,
    FAILED_POLL_LIMIT,
    KEEP,
  };
});
