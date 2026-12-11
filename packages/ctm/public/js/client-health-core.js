(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ClientHealthCore = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  // Floor
  // lowered 500ms -> 200ms. A 100-400ms typing stall was invisible below the old floor;
  // classifyInteractionTiming's default keeps the recovery hold/recover semantics unchanged.
  const KEYBOARD_INTERACTION_INCIDENT_MS = 200;

  function finite(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  // A count/ms field that is already a non-negative integer passes through untouched; a
  // non-finite value (absent key, NaN, a string) falls back; anything else clamps/rounds. Used for
  // the true-over-all-scripts fields so a caller can never push a negative or fractional count into
  // the beacon (the server allow-list would clamp it to 0 anyway — this keeps the client honest).
  function nonNegativeRounded(value, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.max(0, Math.round(number));
  }

  // A field that is already a safe integer passes through; anything else (absent key, NaN, a
  // string, a float) falls back. Used for the probe fields whose "unknown" sentinel is -1.
  function safeIntOr(value, fallback) {
    return Number.isSafeInteger(value) ? value : fallback;
  }

  function boundedPush(array, value, limit) {
    const max = Math.max(1, Math.floor(finite(limit, 1)));
    array.push(value);
    if (array.length > max) array.splice(0, array.length - max);
    return array;
  }

  function boundedNearestRankP99(values) {
    const samples = Array.isArray(values) ? values : [];
    if (!samples.length) return 0;
    let largest = 0;
    let secondLargest = 0;
    for (const value of samples) {
      const sample = Math.max(0, finite(value, 0));
      if (sample >= largest) {
        secondLargest = largest;
        largest = sample;
      } else if (sample > secondLargest) {
        secondLargest = sample;
      }
    }
    // With the collector's 120-sample cap, nearest-rank p99 is either the
    // maximum (<100 samples) or the second-largest value (100-120 samples).
    return samples.length < 100 ? largest : secondLargest;
  }

  function classifyWatchdogTick(sample, options) {
    const opts = options || {};
    const now = finite(sample && sample.now, Date.now());
    const heartbeatAt = finite(sample && sample.lastMainHeartbeatAt, 0);
    if (heartbeatAt <= 0) return null;
    // Leave enough time for a one-second worker tick and the ingest request to
    // arrive while a five-second main-thread stall is still in progress.
    const mainStallMs = Math.max(1000, finite(opts.mainStallMs, 3000));
    const workerGapMs = Math.max(1000, finite(opts.workerGapMs, 3000));
    const mainGapMs = Math.max(0, now - heartbeatAt);
    if (mainGapMs < mainStallMs) return null;
    const visibility = String(sample && sample.visibility || 'unknown');
    const lifecycle = String(sample && sample.lifecycle || 'unknown');
    const workerTickDeltaMs = Math.max(0, finite(sample && sample.workerTickDeltaMs, Number.POSITIVE_INFINITY));
    const workerWasSuspended = workerTickDeltaMs > workerGapMs;
    const lifecycleWasSuspended = ['frozen', 'pagehide'].includes(lifecycle);
    // A visible, active page with a stale main heartbeat is a renderer/main-thread
    // stall even if this particular worker tick was also delayed. The worker delta
    // remains advisory evidence; letting it override foreground lifecycle facts
    // hid the exact whole-page freezes this sentinel exists to classify.
    if (visibility === 'visible' && lifecycle === 'active') {
      return {
        kind: 'renderer_main_stall',
        confidence: 'high',
        mainGapMs,
        workerTickDeltaMs,
        workerWasSuspended,
      };
    }
    if (workerWasSuspended || lifecycleWasSuspended) {
      return {
        kind: 'browser_lifecycle_suspension',
        confidence: workerWasSuspended ? 'high' : 'medium',
        mainGapMs,
        workerTickDeltaMs,
      };
    }
    // Hidden tabs intentionally heartbeat every ten seconds. Their expected
    // cadence must not produce an incident every three seconds.
    return null;
  }

  function classifyPaintLiveness(sample, options) {
    const opts = options || {};
    if (!sample || sample.visible !== true || sample.lifecycleActive !== true) return null;
    const now = finite(sample.now, Date.now());
    const progressAt = finite(sample.lastPaintProgressAt, 0);
    if (progressAt <= 0) return null;
    const droughtMs = Math.max(1000, finite(opts.droughtMs, 15000));
    const ageMs = Math.max(0, now - progressAt);
    // A sleeping display never
    // fires visibilitychange, so a suspended page resumes `visible`/`active` with a paint-progress
    // anchor minutes old and this classifier would call it a drought on the very first tick back.
    // The worker is suspended alongside the page, so its own tick delta measures exactly the
    // interval nobody could have painted in — subtract it. Discriminating, not blanket: a worker
    // ticking at its normal 1s cadence (the dead-compositor case, and every existing fixture)
    // subtracts nothing and behaves byte-identically. Reuses the workerGapMs threshold and the
    // `workerWasSuspended` notion already used by classifyWatchdogTick above.
    const workerGapMs = Math.max(1000, finite(opts.workerGapMs, 3000));
    const workerTickDeltaMs = Math.max(0, finite(sample.workerTickDeltaMs, 0));
    const unobservedMs = workerTickDeltaMs > workerGapMs ? workerTickDeltaMs : 0;
    if (ageMs - unobservedMs < droughtMs) return null;
    return {
      kind: 'paint_drought',
      confidence: 'high',
      mainGapMs: 0,
      workerTickDeltaMs: Math.max(0, finite(sample.workerTickDeltaMs, 0)),
      paintDroughtMs: ageMs,
    };
  }


  function classifyInteractionTiming(interaction, options) {
    if (!interaction || interaction.visibility !== 'visible') return null;
    if (!String(interaction.type || '').startsWith('key')) return null;

    const opts = options || {};
    const stallMs = Math.max(0, finite(opts.interactionStallMs, KEYBOARD_INTERACTION_INCIDENT_MS));
    const recoveryMs = Math.max(0, finite(opts.interactionRecoveryMs, 200));
    const durationMs = Math.max(0, finite(interaction.duration, 0));
    const at = Math.max(0, finite(interaction.at, 0));

    if (durationMs >= stallMs) {
      return {
        action: 'open',
        kind: 'interaction_stall',
        confidence: 'high',
        durationMs,
        at,
      };
    }
    if (durationMs < recoveryMs) {
      return {
        action: 'recover',
        kind: 'interaction_stall',
        durationMs,
        at,
      };
    }
    return {
      action: 'hold',
      kind: 'interaction_stall',
      durationMs,
      at,
    };
  }

  function createKeyboardInteractionTracker(options) {
    const opts = options || {};
    const schedule = typeof opts.schedule === 'function'
      ? opts.schedule
      : callback => setTimeout(callback, 0);
    const onInteraction = typeof opts.onInteraction === 'function'
      ? opts.onInteraction
      : function () {};
    const pending = [];

    function capture(sample) {
      const candidate = {
        at: Math.max(0, finite(sample && sample.at, 0)),
        startTime: Math.max(0, finite(sample && sample.startTime, 0)),
        visibility: String(sample && sample.visibility || 'unknown'),
        settled: false,
      };
      boundedPush(pending, candidate, 8);
      schedule(function () {
        if (candidate.settled) return;
        candidate.settled = true;
        onInteraction({
          at: candidate.at,
          startTime: candidate.startTime,
          type: 'keydown',
          duration: 0,
          interactionId: 0,
          visibility: candidate.visibility,
        });
      });
    }

    function observe(interaction) {
      const startTime = Math.max(0, finite(interaction && interaction.startTime, 0));
      let best = null;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (const candidate of pending) {
        if (candidate.settled) continue;
        const distance = Math.abs(candidate.startTime - startTime);
        if (distance <= 50 && distance < bestDistance) {
          best = candidate;
          bestDistance = distance;
        }
      }
      if (best) best.settled = true;
      onInteraction(interaction);
    }

    return { capture, observe };
  }

  // Frame-stall probe: two pure helpers that turn a LoAF entry's OWN window into the answer a
  // single burst row could not give — "the renderer main thread was idle and Chrome never sent a
  // frame" vs "the main thread itself was not running". Both take plain numbers, never `performance`.
  // Given the main-thread heartbeat ticks (performance.now() samples, ascending) and one frame
  // window [startTime, startTime + duration], report how many ticks landed inside the window and the
  // LARGEST gap between consecutive ticks across it. The last tick BEFORE the window seeds the first
  // gap (a thread that stopped running before the frame began shows up as a leading gap) and the
  // window end closes the last one, so a window with no ticks at all reports ~duration.
  // Interpretation: many ticks with gaps at the tick cadence mean the main thread was free and the
  // frame was starved upstream (compositor/GPU/browser), even though the frame lasted seconds; a
  // maxGap near the frame duration means the main thread itself was not running. Hidden tabs throttle
  // timers, so read `visibility` next to it — a throttled page is not a blocked one.
  function summarizeHeartbeatGap(ticks, startTime, duration) {
    const list = Array.isArray(ticks) ? ticks : [];
    const start = Math.max(0, finite(startTime, 0));
    const end = start + Math.max(0, finite(duration, 0));
    let cursor = start;
    let count = 0;
    let maxGapMs = 0;
    for (const tick of list) {
      const value = Number(tick);
      if (!Number.isFinite(value)) continue;
      if (value < start) { cursor = value; continue; }
      if (value > end) break;
      maxGapMs = Math.max(maxGapMs, value - cursor);
      cursor = value;
      count += 1;
    }
    return { ticks: count, maxGapMs: Math.round(Math.max(maxGapMs, end - cursor)) };
  }

  // The visibility state as it was DURING the frame. The burst row's own visibility/
  // sinceVisibleMs are read when the burst is REPORTED — after the frame — so they describe the
  // wrong instant. Reconstructed from the single run-scoped visibilitychange timestamp: a change
  // inside the window means the state at startTime was the opposite of the current state, none
  // inside it means the state at startTime was the current state.
  function resolveVisibilityInWindow(input) {
    const frame = input || {};
    const start = Math.max(0, finite(frame.startTime, 0));
    const end = start + Math.max(0, finite(frame.duration, 0));
    const changedAt = finite(frame.lastChangeAt, -1);
    const current = String(frame.current || '').slice(0, 16);
    const changedInWindow = changedAt >= start && changedAt <= end;
    return {
      visibilityChangedInFrame: changedInWindow ? 1 : 0,
      visibilityAtStart: changedInWindow ? (current === 'visible' ? 'hidden' : 'visible') : current,
    };
  }

  // Pure
  // burst-detection so it's unit-testable without a PerformanceObserver/DOM (client-health-
  // main.js owns the observer + the actual send; this owns only "when does a burst fire").
  // Never mutates the pre-existing 20-entry LoAF ring — additive-only, same evidence stream.
  function createLoafBurstTracker(options) {
    const opts = options || {};
    const minEntryMs = Math.max(0, finite(opts.minEntryMs, 100));
    const minCount = Math.max(1, Math.floor(finite(opts.minCount, 3)));
    const windowMs = Math.max(0, finite(opts.windowMs, 5000));
    const cooldownMs = Math.max(0, finite(opts.cooldownMs, 30000));
    const maxEntries = Math.max(1, Math.floor(finite(opts.maxEntries, 10)));
    const candidateCap = Math.max(minCount, Math.floor(finite(opts.candidateCap, 50)));
    // Threshold:
    // lowered 5000 -> 1000 — a single
    // frame this long is a freeze by itself. 5s left every 1-4.9s wake frame unreported,
    // and a single long incident frame would otherwise be dropped for lack of the old 3-frame cluster.
    const soloEntryMs = Math.max(0, finite(opts.soloEntryMs, 1000));
    const getVisibility = typeof opts.getVisibility === 'function' ? opts.getVisibility : null;
    const getSinceVisibleMs = typeof opts.getSinceVisibleMs === 'function' ? opts.getSinceVisibleMs : null;
    // getWsTypes(startTime,
    // duration) -> "sessions-delta:7,frame-v2:1" joins this frame's window with the ws-dispatch ring in
    // public/js/client-ws-dispatch-rollup.js. The core never reads `performance` itself; the caller
    // passes the frame's own window through.
    const getWsTypes = typeof opts.getWsTypes === 'function' ? opts.getWsTypes : null;
    let candidates = [];
    let cooldownUntil = 0;

    // Entry shape shared with lib/kernel/diag-log.js's sanitizeLoafBurstEntries: scalars
    // only, all integers, so the server-side cap/sanitizer is a pure no-op on a well-formed row.
    function entryFields(frame) {
      const scripts = Array.isArray(frame && frame.scripts) ? frame.scripts : [];
      // LoAF lists scripts in execution order, not by cost, so scripts[0] names an
      // arbitrary one. The dominant script is the one with the largest FINITE duration (ties ->
      // earliest index); with no finite duration at all, fall back to scripts[0] (old behaviour).
      let dominant = null;
      let dominantMs = -1;
      for (const script of scripts) {
        if (!script || typeof script !== 'object') continue;
        const scriptDuration = Number(script.duration);
        if (!Number.isFinite(scriptDuration)) continue;
        if (scriptDuration > dominantMs) {
          dominantMs = scriptDuration;
          dominant = script;
        }
      }
      if (!dominant) dominant = scripts.length ? scripts[0] : null;
      // Script time vs the rest of the frame (dur − scriptsTotalMs is render/paint work).
      let scriptsTotalMs = 0;
      for (const script of scripts) {
        const scriptDuration = Number(script && script.duration);
        if (Number.isFinite(scriptDuration)) scriptsTotalMs += Math.max(0, scriptDuration);
      }
      const duration = Math.max(0, finite(frame && frame.duration, 0));
      // scriptCount/scriptsTotalMs
      // describe only the scripts the recorder KEPT (client-health-main.js slices `scripts` to 8), so
      // a 23,439ms frame whose scripts were one rAF callback queued many times read as
      // `scriptCount 8, scriptsTotalMs 117`. client-health-main.js now pre-computes the true totals
      // over the RAW list; this is the carry-through (with the kept-list sum as the fallback for any
      // older caller that does not set them). Additive only: the fields above keep their values.
      const scriptsAllCount = nonNegativeRounded(frame && frame.scriptsAllCount, scripts.length);
      const scriptsAllSumMs = nonNegativeRounded(frame && frame.scriptsAllSumMs, Math.round(scriptsTotalMs));
      const dominantRepeat = nonNegativeRounded(frame && frame.dominantRepeat, 0);
      // The frame's own timeline, so a 35s frame reads as idle-and-starved rather than
      // busy from one row. renderStart > 0 is the browser's own "rendering had begun" marker; with
      // it, renderDelayMs is the time from frame start until rendering began (script time is NOT in
      // it — a 35,000ms delay with scriptsAllSumMs 73 is a starved frame, not a busy main thread).
      // wallStartAt lines the frame up with host logs without a second beacon (the core never reads
      // `performance`; client-health-main.js puts its `timeOrigin` on the frame).
      const frameStart = Math.max(0, finite(frame && frame.startTime, 0));
      const renderStart = Math.max(0, finite(frame && frame.renderStart, 0));
      const renderDelayMs = renderStart > 0 ? Math.round(renderStart - frameStart) : -1;
      const firstUIEvent = Math.max(0, finite(frame && frame.firstUIEventTimestamp, 0));
      const firstUIEventMs = firstUIEvent > 0 ? Math.round(firstUIEvent) : -1;
      const wallStartAt = frame && Number.isFinite(frame.timeOrigin)
        ? Math.round(frame.timeOrigin + frameStart)
        : -1;
      return {
        fn: String((dominant && dominant.fn) || '').slice(0, 80),
        src: String((dominant && dominant.source) || '').slice(0, 160),
        dur: Math.round(duration),
        scriptMs: Math.round(Math.max(0, finite(dominant && dominant.duration, 0))),
        scriptCount: scripts.length,
        scriptsTotalMs: Math.round(scriptsTotalMs),
        scriptsAllCount,
        scriptsAllSumMs,
        dominantRepeat,
        styleLayoutStartMs: Math.round(Math.max(0, finite(frame && frame.styleAndLayoutStart, 0))),
        forcedLayoutMs: Math.round(Math.max(0, finite(dominant && dominant.forcedStyleAndLayoutDuration, 0))),
        pauseMs: Math.round(Math.max(0, finite(frame && frame.pauseDuration, 0))),
        blockingMs: Math.round(Math.max(0, finite(frame && frame.blockingDuration, 0))),
        frameDurMs: Math.round(duration),
        renderStartMs: Math.round(Math.max(0, finite(frame && frame.renderStart, 0))),
        invoker: String((dominant && dominant.invoker) || '').slice(0, 80),
        invokerType: String((dominant && dominant.invokerType) || '').slice(0, 24),
        charPos: Number.isSafeInteger(dominant && dominant.charPos) ? dominant.charPos : -1,
        visibility: getVisibility ? String(getVisibility()).slice(0, 16) : '',
        // The wire types that ran inside THIS frame's window ("sessions-delta:7,frame-v2:1"),
        // '' when no getWsTypes was supplied (a caller without the dispatch ring). Scalar string, capped
        // here as well as at the producer so the server's cap is a no-op on a well-formed row.
        wsTypes: getWsTypes
          ? String(getWsTypes(frameStart, duration) || '').slice(0, 120)
          : '',
        sinceVisibleMs: (() => {
          if (!getSinceVisibleMs) return -1;
          const value = Number(getSinceVisibleMs());
          return Number.isFinite(value) && value >= 0 ? Math.floor(value) : -1;
        })(),
        // The frame timeline, carried through verbatim when the caller measured it
        // (-1 = not measured). The visibility pair is carried the same way.
        startMs: frameStart,
        renderDelayMs,
        firstUIEventMs,
        wallStartAt,
        heartbeatTicks: safeIntOr(frame && frame.heartbeatTicks, -1),
        heartbeatMaxGapMs: safeIntOr(frame && frame.heartbeatMaxGapMs, -1),
        visibilityChangedInFrame: nonNegativeRounded(frame && frame.visibilityChangedInFrame, 0),
        visibilityAtStart: String((frame && frame.visibilityAtStart) || '').slice(0, 16),
      };
    }

    // Returns { entries: [<entry shape above>, ...] } when this frame completes a burst and the
    // cooldown has elapsed; otherwise null (nothing to send).
    function record(frame, now) {
      const at = Math.max(0, finite(now, 0));
      const duration = Math.max(0, finite(frame && frame.duration, 0));
      if (duration > minEntryMs) {
        boundedPush(candidates, { at, ...entryFields(frame) }, candidateCap);
      }
      candidates = candidates.filter(candidate => at - candidate.at <= windowMs);
      if (at < cooldownUntil) return null;
      // A solo frame (>= soloEntryMs) completes a burst alone; the 999ms frame still needs
      // minCount. candidates.length > 0 keeps this from ever emitting an empty burst.
      const solo = candidates.length > 0 && duration >= soloEntryMs;
      if (candidates.length < minCount && !solo) return null;
      cooldownUntil = at + cooldownMs;
      const entries = candidates.slice(-maxEntries).map(candidate => {
        const entry = {};
        for (const [key, value] of Object.entries(candidate)) {
          if (key !== 'at') entry[key] = value;
        }
        return entry;
      });
      return { entries };
    }

    return { record };
  }

  function sameWatchdogGap(activeIncident, sample) {
    const incidentHeartbeatAt = finite(activeIncident && activeIncident.heartbeatAt, 0);
    const sampledHeartbeatAt = finite(sample && sample.lastMainHeartbeatAt, 0);
    return incidentHeartbeatAt > 0 && incidentHeartbeatAt === sampledHeartbeatAt;
  }

  function sequence(value) {
    return Math.max(0, Math.floor(finite(value, 0)));
  }

  function classifyTerminalBoundary(row) {
    const delivered = sequence(row && row.deliveredSeq);
    const received = sequence(row && row.receivedSeq);
    const applyStarted = sequence(row && row.applyStartedSeq);
    const rendered = sequence(row && row.renderedSeq);
    const ackSent = sequence(row && row.ackSentSeq);
    const ackReceived = sequence(row && row.ackReceivedSeq);
    if (delivered > received) return 'terminal_delivery_gap';
    if (received > applyStarted) return 'terminal_apply_gap';
    if (applyStarted > rendered) return 'terminal_render_gap';
    if (rendered > ackSent) return 'terminal_ack_send_gap';
    if (ackSent > ackReceived) return 'terminal_ack_gap';
    return '';
  }

  function firstTerminalBoundary(rows) {
    for (const row of Array.isArray(rows) ? rows : []) {
      const boundary = classifyTerminalBoundary(row);
      if (!boundary) continue;
      return {
        sessionId: String(row && row.sessionId || ''),
        clientId: String(row && row.clientId || ''),
        socketGeneration: sequence(row && row.socketGeneration),
        boundary,
      };
    }
    return null;
  }

  function rendererModeForSession(sessionId, activeSessionId, visibleSessionIds) {
    const id = String(sessionId || '');
    if (id && id === String(activeSessionId || '')) return 'webgl';
    const visible = visibleSessionIds instanceof Set
      ? visibleSessionIds.has(id)
      : Array.isArray(visibleSessionIds) && visibleSessionIds.includes(id);
    return visible ? 'canvas' : 'parked';
  }

  function resolveTabIdentity(input) {
    const createId = typeof input.createId === 'function' ? input.createId : function () {
      return 'tab-' + Math.random().toString(36).slice(2);
    };
    const storedTabId = String(input.storedTabId || '') || createId();
    const runId = String(input.runId || '');
    const startedAt = finite(input.startedAt, Date.now());
    const claims = Array.isArray(input.claims) ? input.claims : [];
    const losesLease = claims.some(function (claim) {
      if (!claim || String(claim.tabId || '') !== storedTabId || String(claim.runId || '') === runId) return false;
      const peerStartedAt = finite(claim.startedAt, 0);
      if (peerStartedAt < startedAt) return true;
      return peerStartedAt === startedAt && String(claim.runId || '') < runId;
    });
    return {
      tabId: losesLease ? createId() : storedTabId,
      runId,
      startedAt,
      rotated: losesLease,
    };
  }

  function previousRunRecoveryCandidate(input) {
    const prior = input && input.priorRun;
    if (!prior || finite(prior.openedAt, 0) <= 0 || finite(prior.closedAt, 0) > 0) return null;
    const priorLifecycle = prior.lifecycle || {};
    const rawLifecycleState = String(priorLifecycle.state || priorLifecycle.visibility || '');
    const lifecycleState = ['active', 'hidden', 'frozen', 'pagehide'].includes(rawLifecycleState)
      ? rawLifecycleState
      : '';
    return {
      priorRunUnclosed: true,
      runOpenedAtMs: finite(prior.openedAt, 0),
      runClosedAtMs: 0,
      lifecycleState,
      lifecyclePersisted: priorLifecycle.persisted === true,
    };
  }

  return {
    boundedPush,
    boundedNearestRankP99,
    classifyWatchdogTick,
    classifyPaintLiveness,
    classifyInteractionTiming,
    createKeyboardInteractionTracker,
    createLoafBurstTracker,
    summarizeHeartbeatGap,
    resolveVisibilityInWindow,
    sameWatchdogGap,
    classifyTerminalBoundary,
    firstTerminalBoundary,
    rendererModeForSession,
    resolveTabIdentity,
    previousRunRecoveryCandidate,
    KEYBOARD_INTERACTION_INCIDENT_MS,
  };
});
