(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.StandupStaleFollowup = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // (session-overview freshness design): the standup materialized-snapshot
  // protocol is stale-while-revalidate — a response can come back with stale/refreshing true
  // while the server's background rebuild is still in flight. Follow up with a bounded,
  // backed-off refresh instead of rendering the stale payload and stopping there.
  // Pure state-transition function — no DOM/fetch/timers — so the schedule/reset
  // decision is independently testable; the caller (public/index.html
  // standupHandleStaleFollowup) is the thin side-effecting wrapper that calls
  // scheduleStandupRefresh with the returned delay.
  var BACKOFF_MS = [600, 1500, 3000, 6000];
  var MAX_ATTEMPTS = 5;

  // followupState: { count, baseRevision } — attempts scheduled so far in the current "stale
  // episode", and the revision the episode started (or last progressed) at.
  // data: the standup response; reads .stale, .refreshing, .revision only.
  // Returns { count, baseRevision, delayMs } — delayMs is null when no follow-up should be
  // scheduled (response is fresh, or the episode already used all its attempts).
  function nextStaleFollowup(followupState, data) {
    var state = followupState || { count: 0, baseRevision: '' };
    if (!data || (!data.stale && !data.refreshing)) {
      return { count: 0, baseRevision: '', delayMs: null };
    }
    var revision = String(data.revision || '');
    var count = state.count || 0;
    var baseRevision = state.baseRevision || '';
    // The server made progress (new revision) while still marked stale — restart the backoff
    // from the fast end instead of continuing to slow down toward a episode that never resets.
    if (revision !== baseRevision) {
      baseRevision = revision;
      count = 0;
    }
    if (count >= MAX_ATTEMPTS) {
      return { count: count, baseRevision: baseRevision, delayMs: null };
    }
    var delayMs = BACKOFF_MS[Math.min(count, BACKOFF_MS.length - 1)];
    return { count: count + 1, baseRevision: baseRevision, delayMs: delayMs };
  }

  return {
    BACKOFF_MS: BACKOFF_MS,
    MAX_ATTEMPTS: MAX_ATTEMPTS,
    nextStaleFollowup: nextStaleFollowup,
  };
});
