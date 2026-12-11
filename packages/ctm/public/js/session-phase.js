'use strict';

/*
 * session-phase.js — the single source of truth for "what phase is this session in?"
 *
 * Redesign goal: replace the patch-on-patch
 * web of ~40 heuristics across 5 engines with ONE model:
 *
 *   1. Raw signals are mapped to independent CONDITIONS, each carrying a CONFIDENCE
 *      tier ({value, at, source, confidence}). The only condition the server maps is the
 *      ledger verdict (plus a weakest idle floor).
 *   2. derivePhase() is the ONLY producer of a phase string. It ranks conditions by
 *      confidence, never letting a weaker signal demote a stronger one.
 *
 * Two design rules encode the operator's guidance:
 *   - "Rank signals by confidence; don't trust a signal 100% if unsure." → CONFIDENCE
 *     tiers; PTY-silence and the garble-prone Codex "Working" footer are LOW.
 *   - "Don't miss events." → an authoritative `idle` (e.g. a Stop hook) may still be
 *     PROMOTED by strictly-newer liveness evidence, and every such promotion is logged
 *     via opts.log so a genuinely-missed lifecycle event can be learned from later.
 *
 * Isomorphic: same dual node/browser export as session-status-precedence.js. The
 * client no longer derives (renderFromRow reads the server verdict row); the server
 * seeds derivePhase with the ledger verdict (server.js _sessionPhaseProjection).
 */

(function initSessionPhase(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.SessionPhase = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildSessionPhase() {
  // ---- confidence tiers ---------------------------------------------------
  const CONFIDENCE = { HIGH: 3, MEDIUM: 2, LOW: 1 };

  // ---- freshness windows ----------------------------------------------------
  const WAITING_INPUT_STALE_MS = 30 * 60 * 1000;
  const OBSERVED_TIME_FUTURE_SKEW_MS = 60 * 1000;

  // ---- phases -------------------------------------------------------------
  // Strength = priority WITHIN one confidence tier. An actionable prompt outranks
  // an in-progress turn, which outranks a transient resume, etc.
  const PHASE_STRENGTH = { needs_you: 5, resuming: 4, running: 3, review: 2, idle: 1 };
  const PHASE_TEXT = {
    running: 'Running',
    needs_you: 'Needs You',
    resuming: 'Resuming',
    review: 'Review',
    idle: 'Idle',
    exited: 'Exited',
  };
  // Legacy status class the existing UI/CSS understands.
  const PHASE_TO_CLS = {
    running: 'running',
    needs_you: 'waiting',
    resuming: 'resuming',
    review: 'review',
    idle: 'idle',
    exited: 'exited',
  };
  const LIVENESS_PHASES = new Set(['running', 'needs_you', 'resuming']);

  function phaseToCls(phase) { return PHASE_TO_CLS[phase] || ''; }

  // ---- time helpers (shared with the legacy module's semantics) -----------
  function parseTimeMs(value, fallback = 0, parser) {
    if (value == null || value === '') return fallback || 0;
    if (typeof parser === 'function') {
      const parsed = parser(value);
      if (parsed) return parsed;
    }
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? parsed : (fallback || 0);
  }

  function normalizeObservedTimeMs(value, fallback = 0, parser, now = Date.now()) {
    const parsed = parseTimeMs(value, fallback, parser);
    if (!parsed) return 0;
    if (parsed > now + OBSERVED_TIME_FUTURE_SKEW_MS) return 0; // impossible future → ignore
    return parsed > now ? now : parsed; // small skew clamps to now
  }

  function isBlockingWaitingReason(reason) {
    const text = String(reason || '').toLowerCase();
    // A generic `dialog` wait is
    // blocking — the screen is holding a tool call until a key is pressed. The server's own arm is
    // server/parts/19-mark-server.js `_standupIsBlockingWaitingReason`.
    return text === 'approval' || text === 'choice' || text === 'plan' || text === 'dialog' ||
      /\bapproval\b/.test(text) || /\bpermission\b/.test(text);
  }

  // ------------------------------------------------------------------------
  // derivePhase — the ONLY place a phase is decided.
  // ------------------------------------------------------------------------
  function condition(phase, confidence, at, source, extra) {
    return Object.assign({ phase, confidence, at: at || 0, source: source || phase }, extra || {});
  }

  function stronger(a, b) {
    // returns the dominant of two conditions (higher confidence, then phase
    // strength, then freshest evidence).
    if (!a) return b;
    if (!b) return a;
    if (a.confidence !== b.confidence) return a.confidence > b.confidence ? a : b;
    const sa = PHASE_STRENGTH[a.phase] || 0;
    const sb = PHASE_STRENGTH[b.phase] || 0;
    if (sa !== sb) return sa > sb ? a : b;
    return (a.at || 0) >= (b.at || 0) ? a : b;
  }

  function derivePhase(conditions, options = {}) {
    const now = options.now || Date.now();
    const log = typeof options.log === 'function' ? options.log : null;
    const list = (conditions || []).filter(Boolean);

    // Terminal state is absolute.
    const exited = list.find((c) => c.phase === 'exited');
    if (exited) {
      return { phase: 'exited', source: exited.source, confidence: exited.confidence, at: exited.at, reason: 'exited' };
    }
    if (!list.length) {
      return { phase: '', source: 'none', confidence: 0, at: 0, reason: 'no-conditions' };
    }

    let best = null;
    for (const c of list) best = stronger(best, c);

    let winner = best;
    let reason = best.source;

    // "Don't miss events": an authoritative idle (Stop hook etc.) must not bury a
    // genuinely-newer sign of life. Promote — but only upward, only when strictly
    // newer — and log it, because if events were complete this should not happen.
    if (best.phase === 'idle') {
      let promotion = null;
      for (const c of list) {
        if (!LIVENESS_PHASES.has(c.phase)) continue;
        if ((c.at || 0) <= (best.at || 0)) continue; // must be strictly newer than the idle
        promotion = stronger(promotion, c);
      }
      if (promotion) {
        winner = promotion;
        reason = `idle-promoted:${promotion.source}`;
        if (log) {
          log({
            event: 'phase:idle-promoted',
            from: { phase: best.phase, source: best.source, confidence: best.confidence, at: best.at },
            to: { phase: promotion.phase, source: promotion.source, confidence: promotion.confidence, at: promotion.at },
            now,
            note: 'newer liveness evidence overrode an authoritative idle — possible missed lifecycle event',
          });
        }
      }
    }

    return {
      phase: winner.phase,
      source: winner.source,
      confidence: winner.confidence,
      at: winner.at,
      reason,
    };
  }

  // ------------------------------------------------------------------------
  // renderFromRow — the CLIENT half of the contract.
  // A pure read of the server's verdict row: status / statusReason. No local signal is
  // consulted. Staleness is per CONNECTION: if no session-activity frame (a keepalive with
  // `sessions: []` counts) has arrived for > 15 s (9 s keepalive + 3 s heartbeat + 3 s slack),
  // every row renders "Stale" (never Running). row.verdictAt is tooltip-only.
  // `unknown` renders grey "Unknown".
  // Wire spelling: needs_you travels as `waiting_input`.
  // ------------------------------------------------------------------------
  const STALE_FRAME_MS = 15000;
  const WIRE_STATUS_TO_PHASE = {
    running: 'running',
    waiting_input: 'needs_you',
    needs_you: 'needs_you',
    waiting: 'needs_you',
    stalled: 'needs_you',
    idle: 'idle',
    unknown: 'idle',
    resuming: 'resuming',
    exited: 'exited',
  };

  // Same buckets as SessionActivityUtils.formatRecency (now | Nm | Nh | Nd).
  function formatAgentAge(ms) {
    const d = Math.max(0, Number(ms) || 0);
    if (d < 60000) return 'now';
    if (d < 3600000) return Math.floor(d / 60000) + 'm';
    if (d < 172800000) return Math.floor(d / 3600000) + 'h';
    return Math.floor(d / 86400000) + 'd';
  }

  function renderFromRow(row, now, opts) {
    now = Number(now) || Date.now();
    const r = row || {};
    const wire = String(r.status || '').toLowerCase();
    const reason = String(r.statusReason || r.reason || '');
    const phase = WIRE_STATUS_TO_PHASE[wire] || 'idle';
    const stalledVerdict = phase === 'needs_you'
      && (wire === 'stalled' || r.stalled === true || /^stalled/.test(reason));
    const unknownVerdict = wire === 'unknown';
    let cls = phaseToCls(phase);
    let label = stalledVerdict ? 'Stalled' : unknownVerdict ? 'Unknown' : (PHASE_TEXT[phase] || 'Idle');
    const lastFrameAt = Number(opts && opts.lastStatusFrameAt) || 0;
    const frameAgeMs = lastFrameAt ? Math.max(0, now - lastFrameAt) : 0;
    const stale = phase !== 'exited' && !!lastFrameAt && frameAgeMs > STALE_FRAME_MS;
    if (stale) { cls = 'stale'; label = 'Stale'; }
    const outAt = Number(r.lastAgentOutputAt) || 0;
    return {
      phase,
      cls,
      label,
      stale,
      unknown: unknownVerdict,
      stalled: stalledVerdict,
      frameAgeMs,
      verdictAt: Number(r.verdictAt) || 0,
      reason,
      ageLabel: outAt ? formatAgentAge(now - outAt) : '',
    };
  }

  // ------------------------------------------------------------------------
  // DISPLAY-ONLY quiet-time annotation for a memda session chip currently
  // reading "Running". This never feeds derivePhase —
  // it is metadata a chip renderer may use to degrade "Running" to an amber
  // "Running? · quiet Nm" once evidence goes stale (from "Running · active
  // 8s ago" to "Running? · quiet 12m"). The actual phase
  // flip to Needs You stays the server watchdog's job (turn_terminal + boot
  // sweep) — this is a faster, purely cosmetic client-side cue ahead of it.
  // ------------------------------------------------------------------------
  const MEMDA_QUIET_THRESHOLD_MS = 90 * 1000;

  function formatLivenessAge(ms) {
    const totalSeconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    if (totalSeconds < 60) return `${totalSeconds}s`;
    const minutes = Math.floor(totalSeconds / 60);
    if (minutes < 60) return `${minutes}m`;
    return `${Math.floor(minutes / 60)}h`;
  }

  function describeMemdaLiveness(lastActivityAt, now, thresholdMs) {
    now = now || Date.now();
    thresholdMs = Number.isFinite(thresholdMs) ? thresholdMs : MEMDA_QUIET_THRESHOLD_MS;
    const at = Number(lastActivityAt) || 0;
    if (!at || at > now) return { quiet: false, ageMs: 0, label: '' };
    const ageMs = now - at;
    const quiet = ageMs >= thresholdMs;
    return {
      quiet,
      ageMs,
      label: quiet ? `quiet ${formatLivenessAge(ageMs)}` : `active ${formatLivenessAge(ageMs)} ago`,
    };
  }

  // A `running` liveStatus must not end the restore narration while THIS client's terminal
  // bootstrap for the session is still pending. The server ends its restore-starting state
  // when the provider paints its ready frame (restoreRuntime.markProviderReady), but the
  // browser's own terminal seed can lag far behind it under host load —
  // a badge can read 'Running' well before terminal-bootstrap-ready. The badge follows
  // the terminal being ready, not the provider being busy. Shared by every liveStatus-driven
  // clear of the narration in index.html (server-ready, session-activity, authoritative-status).
  function hasOutstandingRestoreRoute(session) {
    return !!(session && (session._terminalBootstrapPending === true || session._terminalBootstrapAwaitingLive));
  }

  function shouldRetainRestoreNarration(session, liveStatus) {
    if (!session || liveStatus !== 'running' || !hasOutstandingRestoreRoute(session)) return false;
    const meta = session.meta || {};
    return !!(session._restoreResuming || session._restoreStarting || session._restoreDeferredStarting
      || meta.restoreResuming || meta.restore_resuming
      || meta.restoreStarting || meta.restore_starting);
  }

  return {
    CONFIDENCE,
    PHASE_STRENGTH,
    PHASE_TEXT,
    PHASE_TO_CLS,
    WAITING_INPUT_STALE_MS,
    OBSERVED_TIME_FUTURE_SKEW_MS,
    MEMDA_QUIET_THRESHOLD_MS,
    phaseToCls,
    isBlockingWaitingReason,
    normalizeObservedTimeMs,
    parseTimeMs,
    condition,
    derivePhase,
    hasOutstandingRestoreRoute,
    shouldRetainRestoreNarration,
    STALE_FRAME_MS,
    renderFromRow,
    formatLivenessAge,
    describeMemdaLiveness,
  };
});
