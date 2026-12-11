'use strict';

const METRICS = new Set([
  'ctm_resume_time_to_pixels',
  'ctm_resume_time_to_input',
  'ctm_resume_time_to_prompt',
  'ctm_switch_time_to_paint',
  'resume-input-refused',
  'activation-deadline-cause',
  'viewready-backstop-fired',
  'readiness-violation',
  // Additive diagnostic (no behavior change): captures the activation geometry the
  // client committed vs. what the post-activation fit corrected it to, plus the
  // canvas backing-vs-display ratio. Confirms whether the "big font / out of space"
  // switch transient is a premature geometry commit (fallbackUsed) whose small grid
  // is CSS-stretched on the WebGL renderer. See classifyGeometryAudit / TerminalGeometryStabilizer.
  'terminal-activation-geometry-audit',
  // Emitted when wheel-up hits a pane with empty scrollback and the client re-requests
  // the composed history seed. Diagnostic only — no behavior change server-side.
  'dead-wheel-snapshot-request',
  // A revoked geometry lease re-claims itself from the
  // rendered grid (visible now, or on the next visibility/switch-in) instead of waiting for the
  // server or a pointer event to re-offer authority. Emitted once per successful reclaim.
  'revoke-reclaim',
  // `_terminalGeometryCorrectionPreparingV2` is a
  // one-frame input veto whose only clearer has early returns that can leave it latched forever
  // (the 309s incident-2 wedge). Emitted when the TTL failsafe finds the flag still latched at
  // expiry and clears it itself.
  'grid-correction-ttl-expired',
  // The claim<->sample loop terminator. Emitted once per
  // terminator entry -- `kind: 'remint'` when the rendered-grid re-mint produced a fresh
  // measurement (one more claim cycle allowed), `kind: 'degraded'` when the re-mint also failed
  // and the transaction was cancelled so the wedge clock owns the state.
  'sample-reclaim-exhausted',
  // A stuck activation transaction expired by the
  // age decision (kind: 'ready-ack-gap' | 'phase-overage') and dispatched through the deadline
  // path. Caught missing by the live replay -- the beacon 400'd against this allowlist.
  'activation-transaction-expired',
  // The claim-ACK deadline's bound-exhaustion
  // beacon -- fired once when a claim awaiting its ACK for >5s cannot re-mint (the shared
  // revoke-reclaim budget is spent, or there is no rendered grid to re-mint from).
  'geometry-claim-ack-deadline-exhausted',
  // The state-sync-gap TTL -- fired once when
  // `_stateSyncFrameApplyPending` has been pending >10s and the readiness sweep force-clears it
  // and requests a fresh keyframe.
  'state-sync-gap-ttl-expired',
]);
const L0_OUTCOMES = new Set(['hit', 'miss', 'bypass', 'error', 'unreported',
  // The evicted-buffer rehydrate's own outcomes were stored as 'unreported'.
  'evicted-hit', 'evicted-stale-generation', 'evicted-stale-capture', 'evicted-empty', 'evicted-error']);
const SWITCH_PATHS = new Set([
  'hot', 'delta', 'unchanged', 'seed', 'deferred', 'coalesced', 'unreported',
]);
const HOT_REJECT_REASONS = new Set([
  '', 'truncated', 'serverDropped', 'dims', 'disposed', 'parked', 'noContent', 'other',
  'unrecorded', 'unreported',
  // The dominant hot-path veto — geometry
  // authority lost on hide (the input lease is not 'accepted') — used to collapse to
  // 'other'/'unreported' because it wasn't in this vocabulary. Restored so the real
  // cause is visible in the rollup instead of being hidden behind the generic bucket.
  'geometry-authority-pending',
]);
const UNLOCK_SOURCES = new Set([
  'server-ready', 'server-streaming', 'local-first-byte', 'stalled', 'backstop', 'prompt',
  // The
  // ctm_resume_time_to_input metric's re-keyed edge source -- the transport-only ownership
  // predicate (_terminalInputOwnershipForSession.rawTerminalInputEnabled) that already writes
  // disableStdin. Reuses this allowlisted field instead of adding a new one.
  'transport',
  'unreported',
]);
// The readiness-violation beacon's diagnostic
// fields. The client posts these but the sanitizer used to build a fixed-field output that
// silently dropped them, blinding a live incident. Restored additively/allowlisted below.
const PREDICATES = new Set(['viewport-empty', 'clock-stale', 'cover-over-content']);
const OBLIGATIONS = new Set(['none', 'apply-unrendered', 'activation', 'rescue-pending', 'legacy']);

function cleanId(value, limit = 64) {
  return String(value || '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, limit);
}

function clampInt(value, lo, hi) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return 0;
  return Math.max(lo, Math.min(hi, n));
}

// Pure classifier for the terminal-activation-geometry-audit payload. Given the grid the
// client committed during activation and the grid the post-activation fit corrected it to
// (plus the canvas backing-vs-display ratio), decide whether this switch exhibited the
// premature-commit transient that renders as "big font / out of space" until the fit lands.
//   corrected  : the committed grid differed from the fit-corrected grid (the visible re-flow).
//   stretched  : the canvas backing store is smaller than its CSS box (WebGL up-scaling → big font).
//   premature  : corrected AND the commit was low-confidence (250ms fallback, or a single sample).
// Total + side-effect free so it can run on the server sink and under node unit tests.
function classifyGeometryAudit(input) {
  const g = input && typeof input === 'object' ? input : {};
  const committedCols = clampInt(g.committedCols, 0, 100000);
  const committedRows = clampInt(g.committedRows, 0, 100000);
  const correctedCols = clampInt(g.correctedCols, 0, 100000);
  const correctedRows = clampInt(g.correctedRows, 0, 100000);
  const deltaCols = committedCols && correctedCols ? correctedCols - committedCols : 0;
  const deltaRows = committedRows && correctedRows ? correctedRows - committedRows : 0;
  const stretchPct = clampInt(g.stretchPct, 0, 100000); // (cssW*dpr backingW - 1) * 100, 0 when unknown/DOM
  const stableCount = clampInt(g.stableCount, 0, 100000);
  const fallbackUsed = g.fallbackUsed === true;
  const corrected = deltaCols !== 0 || deltaRows !== 0;
  const stretched = stretchPct >= 8;
  // cellH arrives already rounded to 2dp by the client; keep the fraction — a whole-pixel
  // clamp would erase exactly the 19.04-vs-18.28 distinction the metrics gate is judged by.
  const cellHRaw = Number(g.cellH);
  return {
    committedCols, committedRows, correctedCols, correctedRows,
    deltaCols, deltaRows, stretchPct, stableCount, fallbackUsed,
    renderer: cleanId(g.renderer, 12),
    containerW: clampInt(g.containerW, 0, 100000),
    containerH: clampInt(g.containerH, 0, 100000),
    cellH: Number.isFinite(cellHRaw) && cellHRaw > 0 && cellHRaw <= 1000
      ? Math.round(cellHRaw * 100) / 100 : 0,
    metricsReady: g.metricsReady === true,
    corrected,
    stretched,
    premature: corrected && (fallbackUsed || stableCount < 2),
  };
}

function sanitizeResumeClientMetric(input) {
  if (!input || typeof input !== 'object' || !METRICS.has(input.metric)) return null;
  const sessionId = cleanId(input.sessionId);
  if (!sessionId || !Number.isFinite(Number(input.ms))) return null;
  const l0Outcome = L0_OUTCOMES.has(input.l0Outcome) ? input.l0Outcome : 'unreported';
  const switchPath = SWITCH_PATHS.has(input.switchPath) ? input.switchPath : 'unreported';
  const hotRejectReason = HOT_REJECT_REASONS.has(input.hotRejectReason)
    ? input.hotRejectReason
    : 'unreported';
  const out = {
    metric: input.metric,
    sessionId,
    ms: Math.max(0, Math.round(Number(input.ms))),
    l0Outcome,
    switchPath,
    hotRejectReason,
    kind: cleanId(input.kind, 40),
    gates: (Array.isArray(input.gates) ? input.gates : []).slice(0, 20).map(gate => cleanId(gate, 50)).filter(Boolean),
  };
  if (typeof input.busyOnArrival === 'boolean') out.busyOnArrival = input.busyOnArrival;
  if (typeof input.cold === 'boolean') out.cold = input.cold;
  if (input.unlockSource != null) {
    out.unlockSource = UNLOCK_SOURCES.has(input.unlockSource) ? input.unlockSource : 'unreported';
  }
  if (input.awaitingUserMs != null) {
    out.awaitingUserMs = clampInt(input.awaitingUserMs, 0, 24 * 60 * 60 * 1000);
  }
  if (input.metric === 'resume-input-refused') {
    out.count = clampInt(input.count, 1, 100000);
    out.inputKinds = (Array.isArray(input.inputKinds) ? input.inputKinds : [])
      .slice(0, 8)
      .map(value => cleanId(value, 24))
      .filter(Boolean);
    out.firstAt = clampInt(input.firstAt, 0, Number.MAX_SAFE_INTEGER);
    out.lastAt = clampInt(input.lastAt, out.firstAt, Number.MAX_SAFE_INTEGER);
  }
  // Generic, not gated to a specific metric name — time-bounded diagnostics may include heldMs.
  if (input.heldMs != null) {
    out.heldMs = clampInt(input.heldMs, 0, 24 * 60 * 60 * 1000);
  }
  if (input.geometry && typeof input.geometry === 'object') {
    out.geometry = classifyGeometryAudit(input.geometry);
  }
  // Generic, not gated to a specific metric name —
  // like heldMs above, these ride on whichever beacon carries them (today,
  // readiness-violation; potentially others later without another sanitizer change).
  if (input.predicate != null) {
    out.predicate = PREDICATES.has(input.predicate) ? input.predicate : 'unreported';
  }
  if (input.obligation != null) {
    out.obligation = OBLIGATIONS.has(input.obligation) ? input.obligation : 'unreported';
  }
  if (input.oweAgeMs != null) {
    out.oweAgeMs = clampInt(input.oweAgeMs, 0, 86400000);
  }
  if (input.paintAnchorAgeMs != null) {
    out.paintAnchorAgeMs = clampInt(input.paintAnchorAgeMs, 0, 86400000);
  }
  if (input.appliedSeq != null) {
    out.appliedSeq = clampInt(input.appliedSeq, 0, 1e9);
  }
  // The deadline-degrade receipt. `deadlineMs` is the client's STRETCHED per-epoch
  // deadline and `pressure` the server's own verdict summary at the time -- together they let
  // the rollup below split "slow host" from "wedged activation" instead of lumping every
  // activation-deadline-cause into one unattributable bucket (the boot storm).
  // Generic (not gated to one metric name), like heldMs/predicate above.
  if (input.deadlineMs != null) {
    out.deadlineMs = clampInt(input.deadlineMs, 0, 10 * 60 * 1000);
  }
  if (input.pressure && typeof input.pressure === 'object') {
    out.pressure = {
      shedding: input.pressure.shedding === true,
      pauseBatch: input.pressure.pauseBatch === true,
      winningTerm: cleanId(input.pressure.winningTerm, 24) || 'none',
    };
  }
  if (typeof input.parked === 'boolean') out.parked = input.parked;
  if (typeof input.atBottom === 'boolean') out.atBottom = input.atBottom;
  if (input.metric === 'geometry-claim-ack-deadline-exhausted') {
    out.attempts = clampInt(input.attempts, 0, 1000);
    out.awaitingMs = clampInt(input.awaitingMs, 0, 24 * 60 * 60 * 1000);
    out.measurementId = clampInt(input.measurementId, 0, Number.MAX_SAFE_INTEGER);
  }
  if (input.metric === 'state-sync-gap-ttl-expired') {
    out.pendingMs = clampInt(input.pendingMs, 0, 24 * 60 * 60 * 1000);
  }
  return out;
}

function percentile(values, ratio) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))];
}

function increment(target, key) {
  if (!key) return;
  target[key] = (target[key] || 0) + 1;
}

class ResumeClientMetricRollup {
  constructor(options = {}) {
    this.limit = Math.max(10, Number(options.limit) || 2000);
    this.rows = [];
  }

  add(input, at = Date.now()) {
    const row = sanitizeResumeClientMetric(input);
    if (!row) return null;
    const stored = { ...row, at: Number(at) || Date.now() };
    this.rows.push(stored);
    if (this.rows.length > this.limit) this.rows.splice(0, this.rows.length - this.limit);
    return stored;
  }

  summary(options = {}) {
    const now = Number(options.now) || Date.now();
    const sinceMs = Math.max(0, Number(options.sinceMs) || 24 * 60 * 60 * 1000);
    const cutoff = now - sinceMs;
    const metrics = {};
    for (const row of this.rows) {
      if (row.at < cutoff || row.at > now) continue;
      const group = metrics[row.metric] || (metrics[row.metric] = {
        count: 0, values: [], l0Outcomes: {}, switchPaths: {}, hotRejectReasons: {}, kinds: {},
        unlockSources: {}, cold: {}, busyOnArrival: {},
      });
      group.count += 1;
      group.values.push(row.ms);
      increment(group.l0Outcomes, row.l0Outcome);
      increment(group.switchPaths, row.switchPath);
      increment(group.hotRejectReasons, row.hotRejectReason);
      increment(group.kinds, row.kind);
      increment(group.unlockSources, row.unlockSource);
      if (typeof row.cold === 'boolean') increment(group.cold, String(row.cold));
      if (typeof row.busyOnArrival === 'boolean') {
        increment(group.busyOnArrival, String(row.busyOnArrival));
      }
      // "slow host" vs "wedged activation". Only rows that actually CARRY a pressure
      // receipt are classified -- a beacon from a client that was never told (old build, or a
      // deadline before the first manifest) stays unattributed rather than being counted as a
      // wedge, which is how the boot-storm deadlines got misread as attachment failures.
      if (row.pressure) {
        const bucket = group.hostPressure || (group.hostPressure = { slowHost: 0, wedged: 0 });
        if (row.pressure.shedding || row.pressure.pauseBatch) bucket.slowHost += 1;
        else bucket.wedged += 1;
      }
    }
    for (const group of Object.values(metrics)) {
      group.p50Ms = percentile(group.values, 0.5);
      group.p95Ms = percentile(group.values, 0.95);
      delete group.values;
      for (const key of [
        'l0Outcomes', 'switchPaths', 'hotRejectReasons', 'kinds',
        'unlockSources', 'cold', 'busyOnArrival',
      ]) {
        if (Object.keys(group[key]).length === 0) delete group[key];
      }
    }
    return { sinceMs, generatedAt: now, metrics };
  }
}

module.exports = {
  METRICS,
  ResumeClientMetricRollup,
  sanitizeResumeClientMetric,
  classifyGeometryAudit,
};
