'use strict';

/*
 * session-home-buckets.js — the ONE place a session row is assigned to a Home section.
 * Running, Needs you, Recent, Inactive. Pure functions of
 * the status-ledger verdict row plus lifecycle and recency; `now` is always passed in.
 * Dual node/browser export (browser global: SessionHomeBuckets).
 */
(function (root, factory) {
  const sessionPhase = (typeof module !== 'undefined' && module.exports)
    ? require('./session-phase.js')
    : (root && root.SessionPhase);
  const api = factory(sessionPhase);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.SessionHomeBuckets = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (SessionPhase) {
  const BUCKETS = ['running', 'needs_you', 'recent', 'inactive'];
  const BUCKET_TITLES = { running: 'Running', needs_you: 'Needs you', recent: 'Recent', inactive: 'Inactive' };
  const INACTIVE_AFTER_MS = 48 * 60 * 60 * 1000;
  // a deferred session active within 6 h is Recent, not Inactive.
  const DEFERRED_RECENT_MS = 6 * 60 * 60 * 1000;
  const INACTIVE_LIFECYCLES = new Set(['deferred', 'parked', 'exited']);
  const NEEDS_YOU_STATUSES = new Set(['waiting_input', 'waiting', 'needs_you', 'stalled']);

  function toMs(value) {
    if (value == null || value === '') return 0;
    if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function bucketId(row, now, inactiveAfterMs, deferredRecentMs) {
    const r = row || {};
    const status = String(r.status || '').toLowerCase();
    const lifecycle = String(r.lifecycleState || '').toLowerCase();
    if (status === 'resuming' || lifecycle === 'waking') return 'running';
    const deferred = lifecycle === 'deferred' || r.restoreDeferred === true;
    if (deferred && status !== 'exited' && lifecycle !== 'parked' && lifecycle !== 'exited') {
      const at = toMs(r.lastActivity);
      if (at && (now - at) <= deferredRecentMs) return 'recent';
    }
    if (status === 'exited' || INACTIVE_LIFECYCLES.has(lifecycle)
      || r.restoreDeferred === true || r.terminalLive === false) return 'inactive';
    if (status === 'running') return 'running';
    if (NEEDS_YOU_STATUSES.has(status)) return r.attentionDismissedActive ? 'recent' : 'needs_you';
    const last = toMs(r.lastActivity);
    return last && (now - last) <= inactiveAfterMs ? 'recent' : 'inactive';
  }

  function bucketForRow(row, now, opts = {}) {
    const inactiveAfterMs = Number.isFinite(opts && opts.inactiveAfterMs) ? opts.inactiveAfterMs : INACTIVE_AFTER_MS;
    const deferredRecentMs = Number.isFinite(opts && opts.deferredRecentMs) ? opts.deferredRecentMs : DEFERRED_RECENT_MS;
    const bucket = bucketId(row, now, inactiveAfterMs, deferredRecentMs);
    // No lastStatusFrameAt is passed: a missing frame time never renders "Stale".
    const rendered = SessionPhase.renderFromRow(row || {}, now);
    return { bucket, rank: BUCKETS.indexOf(bucket), cls: rendered.cls, label: rendered.label };
  }

  function byDesc(a, b) { return b - a; }

  function compareWithinBucket(bucket, a, b) {
    const x = a || {};
    const y = b || {};
    let d = 0;
    if (bucket === 'running') {
      d = byDesc(toMs(x.lastAgentOutputAt), toMs(y.lastAgentOutputAt));
    } else if (bucket === 'needs_you') {
      d = byDesc(toMs(x.waitingForInputAt), toMs(y.waitingForInputAt));
    }
    if (d) return d;
    d = byDesc(toMs(x.lastActivity), toMs(y.lastActivity));
    if (d) return d;
    const ta = String(x.title || '');
    const tb = String(y.title || '');
    return ta < tb ? -1 : ta > tb ? 1 : 0;
  }

  function countBuckets(rows, now, opts = {}) {
    const counts = { running: 0, needs_you: 0, recent: 0, inactive: 0 };
    for (const row of rows || []) counts[bucketForRow(row, now, opts).bucket] += 1;
    return counts;
  }

  return { BUCKETS, BUCKET_TITLES, INACTIVE_AFTER_MS, DEFERRED_RECENT_MS, bucketForRow, compareWithinBucket, countBuckets };
});
