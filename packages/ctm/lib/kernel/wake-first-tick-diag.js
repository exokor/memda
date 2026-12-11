'use strict';

//
// Server half of the wake-first-tick beacon: the client (public/js/core/wake-first-tick.js) sends
// one `client-diag` row per visible transition carrying the per-observer breakdown of the first
// sweep tick, the LoAF entry that overlapped it, and the tab's heap before/after. This module
// bounds every field, routes one summary line to the mainloop-diag channel, and returns the
// sanitized object for the session diagnostic ring.
//
// Pure/injectable (the logger is passed in) — same reason lib/perf-tracker.js's
// buildEventLoopBlockEvidence is: a fake `{ maybeLog }` proves the routing without a server.
const { sanitizeLoafBurstEntries } = require('./diag-log');

const MAX_OBSERVERS = 8;
// The client's rAF backlog
// accounting keeps at most 24 distinct call sites per episode; the server re-applies that ceiling so
// a hostile client cannot grow the row.
const MAX_RAF_SITES = 24;
const MAX_SITE_CHARS = 80;

function nonNegSafeInt(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function sanitizeMemorySample(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const used = raw.used;
  const total = raw.total;
  if (!Number.isSafeInteger(used) || used < 0) return null;
  if (!Number.isSafeInteger(total) || total < 0) return null;
  return { used, total };
}

function sanitizeObservers(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list.slice(0, MAX_OBSERVERS).map((observer) => {
    const o = observer && typeof observer === 'object' ? observer : {};
    return {
      name: typeof o.name === 'string' ? o.name.slice(0, 64) : '',
      ms: nonNegSafeInt(o.ms),
    };
  });
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// The client's wake timeline, every field bounded to a non-negative safe int, plus
// receivedAt — the server's own arrival stamp, which is the only clock the server controls.
function sanitizeTimeline(raw, receivedAt) {
  const t = isPlainObject(raw) ? raw : {};
  return {
    hiddenAt: nonNegSafeInt(t.hiddenAt),
    resumeAt: nonNegSafeInt(t.resumeAt),
    visibleObservedAt: nonNegSafeInt(t.visibleObservedAt),
    visibleHandlerAt: nonNegSafeInt(t.visibleHandlerAt),
    firstRafAt: nonNegSafeInt(t.firstRafAt),
    firstWsMessageAt: nonNegSafeInt(t.firstWsMessageAt),
    lastWsMessageAtVisible: nonNegSafeInt(t.lastWsMessageAtVisible),
    sentAt: nonNegSafeInt(t.sentAt),
    receivedAt: nonNegSafeInt(receivedAt),
  };
}

// The tab-nav call site's own request/frame counters. Allow-list only — an unknown
// key is dropped, every known key is clamped through nonNegSafeInt.
function sanitizeTabNavStats(r) {
  return {
    requests: nonNegSafeInt(r.requests),
    requestsHidden: nonNegSafeInt(r.requestsHidden),
    runs: nonNegSafeInt(r.runs),
    runMsMax: nonNegSafeInt(r.runMsMax),
    runMsSum: nonNegSafeInt(r.runMsSum),
  };
}

// The page-wide hidden rAF accounting. `sites` is capped at MAX_RAF_SITES, each entry
// must be a well-formed [string(<=80), non-negative safe int] pair, and a malformed entry is dropped
// rather than counted (a site name is the evidence; a placeholder would be a lie).
function sanitizeRafHidden(r) {
  const rawSites = Array.isArray(r.sites) ? r.sites : [];
  const sites = [];
  for (const entry of rawSites) {
    if (sites.length >= MAX_RAF_SITES) break;
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [site, count] = entry;
    if (typeof site !== 'string') continue;
    if (!Number.isSafeInteger(count) || count < 0) continue;
    sites.push([site.slice(0, MAX_SITE_CHARS), count]);
  }
  return {
    calls: nonNegSafeInt(r.calls),
    hiddenCalls: nonNegSafeInt(r.hiddenCalls),
    sampled: nonNegSafeInt(r.sampled),
    sitesOverflow: nonNegSafeInt(r.sitesOverflow),
    sites,
  };
}

function sanitizeWakeFirstTick(raw, opts = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const o = isPlainObject(opts) ? opts : {};
  const loafEntries = r.loaf ? sanitizeLoafBurstEntries([r.loaf]) : [];
  const sanitized = {
    hiddenForMs: nonNegSafeInt(r.hiddenForMs),
    tickMs: nonNegSafeInt(r.tickMs),
    observers: sanitizeObservers(r.observers),
    loaf: loafEntries.length ? loafEntries[0] : null,
    memBefore: sanitizeMemorySample(r.memBefore),
    memAfter: sanitizeMemorySample(r.memAfter),
    liveTerminals: nonNegSafeInt(r.liveTerminals),
    demotedTerminals: nonNegSafeInt(r.demotedTerminals),
  };
  // Present only when the beacon carries one, so a legacy row keeps its exact shape (see
  // tests/kernel-diag-log-characterization.test.js).
  if (isPlainObject(r.timeline)) {
    sanitized.timeline = sanitizeTimeline(r.timeline, o.receivedAt);
  }
  // Same rule for the two hidden-episode backlog sections — present only when the beacon
  // carried them (a legacy row keeps its exact shape), and then allow-listed and clamped.
  if (isPlainObject(r.tabNav)) {
    sanitized.tabNav = sanitizeTabNavStats(r.tabNav);
  }
  if (isPlainObject(r.rafHidden)) {
    sanitized.rafHidden = sanitizeRafHidden(r.rafHidden);
  }
  return sanitized;
}

// Returns the sanitized object (so the caller can record it) or null when there was nothing to
// route — callers use null to skip the diagnostic row entirely, matching every other
// malformed-beacon-is-dropped branch in handleClientDiag.
function routeWakeFirstTickToMainloopDiag(mainloopDiagLogger, raw, opts) {
  const sanitized = sanitizeWakeFirstTick(raw, opts);
  if (sanitized.tickMs === 0 && sanitized.observers.length === 0) return null;
  mainloopDiagLogger.maybeLog('client-wake-first-tick', {
    op: (sanitized.observers[0] && sanitized.observers[0].name) || '(none)',
    ms: sanitized.tickMs,
    count: sanitized.observers.length,
  });
  return sanitized;
}

module.exports = {
  MAX_OBSERVERS,
  sanitizeWakeFirstTick,
  routeWakeFirstTickToMainloopDiag,
};
