'use strict';

const { sanitizeClientInfo } = require('./client-build-info');
const { sanitizeTelemetryText } = require('./error-sink');

const CLIENT_INCIDENT_KINDS = new Set([
  'renderer_main_stall',
  'browser_lifecycle_suspension',
  'terminal_delivery_gap',
  'terminal_apply_gap',
  'terminal_render_gap',
  'terminal_ack_send_gap',
  'terminal_ack_gap',
  'paint_drought',
  'interaction_stall',
  'renderer_terminated_unknown',
  'unknown',
]);
const TERMINAL_BOUNDARIES = new Set([
  'terminal_delivery_gap',
  'terminal_apply_gap',
  'terminal_render_gap',
  'terminal_ack_send_gap',
  'terminal_ack_gap',
]);
const CLIENT_INCIDENT_ACTIONS = Object.freeze({
  renderer_main_stall: 'rescue',
  browser_lifecycle_suspension: 'none-by-design', // Browser suspension ends through the visibility/wake path.
  terminal_delivery_gap: 'rescue',
  terminal_apply_gap: 'rescue',
  terminal_render_gap: 'rescue',
  terminal_ack_send_gap: 'rescue',
  terminal_ack_gap: 'rescue',
  paint_drought: 'reload',
  interaction_stall: 'rescue',
  renderer_terminated_unknown: 'banner', // Legacy parse compatibility is advisory-only during the V2 rollout.
  unknown: 'banner',
});

function finite(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function identifier(value, max = 120) {
  return String(value || '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, max);
}

function boundedErrorText(value, { max = 200, firstLine = false } = {}) {
  const raw = sanitizeTelemetryText(value, 2048);
  const selected = firstLine ? raw.split(/\r?\n/, 1)[0] : raw;
  return selected.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);
}

function sourceLabel(value) {
  const raw = String(value || '');
  let label;
  try {
    const url = new URL(raw, 'http://local.invalid');
    label = url.pathname.split('/').filter(Boolean).slice(-3).join('/');
  } catch {
    label = raw.replace(/[?#].*$/, '').split('/').filter(Boolean).slice(-3).join('/');
  }
  return label.replace(/[^A-Za-z0-9_./:@-]/g, '').slice(0, 160);
}

function sanitizePerformance(input = {}) {
  const frames = Array.isArray(input.longAnimationFrames) ? input.longAnimationFrames.slice(-20) : [];
  const tasks = Array.isArray(input.longTasks) ? input.longTasks.slice(-20) : [];
  const events = Array.isArray(input.events) ? input.events.slice(-30) : [];
  const renderSpans = Array.isArray(input.renderSpans) ? input.renderSpans.slice(-30) : [];
  return {
    longAnimationFrames: frames.map(frame => ({
      at: finite(frame.at),
      startTime: finite(frame.startTime),
      duration: Math.max(0, finite(frame.duration)),
      blockingDuration: Math.max(0, finite(frame.blockingDuration)),
      renderStart: Math.max(0, finite(frame.renderStart)),
      styleAndLayoutStart: Math.max(0, finite(frame.styleAndLayoutStart)),
      firstUIEventTimestamp: Math.max(0, finite(frame.firstUIEventTimestamp)),
      pauseDuration: Math.max(0, finite(frame.pauseDuration)),
      scripts: (Array.isArray(frame.scripts) ? frame.scripts : []).slice(0, 8).map(script => ({
        source: sourceLabel(script.source || script.sourceURL || script.name),
        fn: identifier(script.fn || script.sourceFunctionName, 80),
        charPos: Math.floor([script.charPos, script.sourceCharPosition]
          .map(Number)
          .find(value => Number.isFinite(value) && value >= 0) ?? -1),
        duration: Math.max(0, finite(script.duration)),
        invoker: identifier(script.invoker, 120),
        invokerType: identifier(script.invokerType, 80),
        forcedStyleAndLayoutDuration: Math.max(0, finite(script.forcedStyleAndLayoutDuration)),
      })),
    })),
    longTasks: tasks.map(task => ({ at: finite(task.at), duration: Math.max(0, finite(task.duration || task.ms)) })),
    events: events.map(event => ({
      at: finite(event.at),
      type: identifier(event.type, 40),
      duration: Math.max(0, finite(event.duration)),
      interactionId: Math.max(0, Math.floor(finite(event.interactionId))),
    })),
    renderSpans: renderSpans.map(span => ({
      name: identifier(span.name, 120),
      at: finite(span.at),
      duration: Math.max(0, finite(span.duration)),
    })),
    renderSpanCount: Math.max(0, Math.floor(finite(input.renderSpanCount))),
    msSinceLastPaint: Math.max(0, finite(input.msSinceLastPaint)),
    collector: {
      samples: Math.max(0, Math.floor(finite(input.collectorSamples))),
      p99Ms: Math.max(0, finite(input.collectorP99Ms)),
      maxMs: Math.max(0, finite(input.collectorMaxMs)),
      cpuPct: Math.max(0, finite(input.collectorCpuPct)),
    },
  };
}

function summarizePerformanceEvidence(input = {}) {
  const frames = Array.isArray(input.longAnimationFrames) ? input.longAnimationFrames : [];
  const renderSpans = Array.isArray(input.renderSpans) ? input.renderSpans : [];
  const events = Array.isArray(input.events) ? input.events : [];
  let worstFrame = null;
  for (const frame of frames) {
    if (!worstFrame || finite(frame?.duration) > finite(worstFrame.duration)) worstFrame = frame;
  }
  let dominantScript = null;
  for (const script of Array.isArray(worstFrame?.scripts) ? worstFrame.scripts : []) {
    if (!dominantScript || finite(script?.duration) > finite(dominantScript.duration)) dominantScript = script;
  }
  let worstRenderSpan = null;
  for (const span of renderSpans) {
    if (!worstRenderSpan || finite(span?.duration) > finite(worstRenderSpan.duration)) worstRenderSpan = span;
  }
  const scriptCharPos = [dominantScript?.charPos, dominantScript?.sourceCharPosition]
    .map(Number)
    .find(value => Number.isFinite(value) && value >= 0);
  return {
    loafMs: Math.round(Math.max(0, finite(worstFrame?.duration))),
    blockingMs: Math.round(Math.max(0, finite(worstFrame?.blockingDuration))),
    pauseMs: Math.round(Math.max(0, finite(worstFrame?.pauseDuration))),
    scriptSource: sourceLabel(dominantScript?.source || dominantScript?.sourceURL || dominantScript?.name),
    scriptFunction: identifier(dominantScript?.fn || dominantScript?.sourceFunctionName, 80),
    scriptCharPos: scriptCharPos === undefined ? -1 : Math.floor(scriptCharPos),
    scriptMs: Math.round(Math.max(0, finite(dominantScript?.duration))),
    renderSpan: identifier(worstRenderSpan?.name, 120),
    renderSpanMs: Math.round(Math.max(0, finite(worstRenderSpan?.duration))),
    inputDelayMs: Math.round(events.reduce(
      (maxDuration, event) => Math.max(maxDuration, Math.max(0, finite(event?.duration))),
      0,
    )),
    inputEventCount: events.length,
    firstUIEventTimestamp: Math.round(Math.max(0, finite(worstFrame?.firstUIEventTimestamp))),
  };
}

function formatInputPerformanceHeadline(summary = {}, options = {}) {
  if (options.enabled === false) return '';
  return `input=${Math.max(0, Math.round(finite(summary.inputDelayMs)))}ms/`
    + `${Math.max(0, Math.floor(finite(summary.inputEventCount)))} `
    + `firstUIEventTimestamp=${Math.max(0, Math.round(finite(summary.firstUIEventTimestamp)))}ms `;
}

// Bounded per-field caps for the
// client apply supervisor's own snapshot(), so the beacon row stays a fixed-size fact regardless
// of what the client sends.
function sanitizeApplySupervisor(input) {
  if (!input || typeof input !== 'object') return null;
  return {
    state: identifier(input.state, 16),
    generation: Math.max(0, Math.floor(finite(input.generation))),
    currentAgeMs: Math.max(0, Math.floor(finite(input.currentAgeMs))),
    candidatePresent: input.candidatePresent === true,
    candidateAgeMs: Math.max(0, Math.floor(finite(input.candidateAgeMs))),
    reason: identifier(input.reason, 64),
  };
}

function sanitizeStateSync(rows) {
  return (Array.isArray(rows) ? rows : []).slice(-20).map(row => {
    const receiptCounters = {};
    for (const [key, value] of Object.entries(row.receiptCounters || {}).slice(0, 8)) {
      receiptCounters[identifier(key, 64)] = Math.max(0, Math.floor(finite(value)));
    }
    return {
      sessionId: identifier(row.sessionId),
      clientId: identifier(row.clientId),
      socketGeneration: Math.max(0, Math.floor(finite(row.socketGeneration))),
      deliveredSeq: Math.max(0, Math.floor(finite(row.deliveredSeq))),
      receivedSeq: Math.max(0, Math.floor(finite(row.receivedSeq))),
      applyStartedSeq: Math.max(0, Math.floor(finite(row.applyStartedSeq))),
      appliedSeq: Math.max(0, Math.floor(finite(row.appliedSeq || row.renderedSeq))),
      renderedSeq: Math.max(0, Math.floor(finite(row.renderedSeq))),
      paintedSeq: Math.max(0, Math.floor(finite(row.paintedSeq))),
      ackSentSeq: Math.max(0, Math.floor(finite(row.ackSentSeq))),
      ackReceivedSeq: Math.max(0, Math.floor(finite(row.ackReceivedSeq))),
      bufferedAmount: Math.max(0, Math.floor(finite(row.bufferedAmount))),
      queuedBytes: Math.max(0, Math.floor(finite(row.queuedBytes))),
      queueDepth: Math.max(0, Math.floor(finite(row.queueDepth))),
      frameKind: identifier(row.frameKind, 64),
      agentType: identifier(row.agentType, 24),
      gridRevision: Math.max(0, Math.floor(finite(row.gridRevision))),
      activeLoafMs: Math.max(0, finite(row.activeLoafMs)),
      receiptCounters,
      applySupervisor: sanitizeApplySupervisor(row.applySupervisor),
      lastRejectDisposition: identifier(row.lastRejectDisposition, 64),
    };
  });
}

function sanitizeDeliveryGap(input) {
  if (!input || !TERMINAL_BOUNDARIES.has(input.boundary)) return null;
  return {
    sessionId: identifier(input.sessionId),
    clientId: identifier(input.clientId),
    socketGeneration: Math.max(0, Math.floor(finite(input.socketGeneration))),
    boundary: input.boundary,
  };
}

// Away-wake correlation: bounded timing so the server can tell "stall right after wake" apart
// from steady-state stalls, without retaining which session the user was looking at.
function sanitizeWake(input) {
  if (!input) return null;
  return {
    at: finite(input.at),
    hiddenForMs: Math.max(0, finite(input.hiddenForMs)),
    wakeToInteractiveMs: Math.max(0, finite(input.wakeToInteractiveMs)),
    reason: identifier(input.reason, 40),
  };
}

function sanitizePaint(input) {
  if (!input) return null;
  return {
    count: Math.max(0, Math.floor(finite(input.count))),
    lastPresentedAtMs: Math.max(0, finite(input.lastPresentedAtMs)),
    visibleSinceMs: Math.max(0, finite(input.visibleSinceMs)),
  };
}

function sanitizeClientHealthLifecycleEnvelope(input = {}) {
  const hashPattern = /^[0-9a-f]{16}$/;
  const eventId = input.eventId;
  const tabIdHash = input.tabIdHash;
  const runIdHash = input.runIdHash;
  const sequence = input.sequence;
  const observedAtMs = input.observedAtMs;
  const state = input.state;
  if (input.schemaVersion !== 2 || input.recordType !== 'lifecycle'
    || typeof eventId !== 'string' || !hashPattern.test(eventId)
    || typeof tabIdHash !== 'string' || !hashPattern.test(tabIdHash)
    || typeof runIdHash !== 'string' || !hashPattern.test(runIdHash)
    || !Number.isSafeInteger(sequence) || sequence < 0 || sequence > 1_000_000
    || !Number.isFinite(observedAtMs) || observedAtMs <= 0
    || typeof state !== 'string' || !['active', 'hidden', 'pagehide'].includes(state)
    || typeof input.persisted !== 'boolean') return null;
  return {
    schemaVersion: 2,
    recordType: 'lifecycle',
    eventId,
    tabIdHash,
    runIdHash,
    sequence,
    state,
    observedAtMs,
    persisted: input.persisted,
  };
}

const CLIENT_MEMORY_KINDS = new Set(['trend', 'uasm']);
const CLIENT_MEMORY_BYTE_MAX = 64 * 1024 * 1024 * 1024; // 64 GiB — generous clamp, never a free-form string

function clampByteCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(CLIENT_MEMORY_BYTE_MAX, Math.round(n));
}

const CLIENT_MEMORY_TERMINAL_CAP = 64;

// A single terminal entry from
// beacon v2's terminals[]. Every field coerced to a bounded non-negative integer; any
// unrecognized key on the incoming object is dropped by construction (only these five keys
// are ever read out).
function sanitizeClientMemoryTerminal(input) {
  if (!input || typeof input !== 'object') return null;
  const sessionId = identifier(input.sessionId, 120);
  if (!sessionId) return null;
  return {
    sessionId,
    cols: Math.max(0, Math.min(10_000, Math.round(Number(input.cols) || 0))),
    rows: Math.max(0, Math.min(10_000, Math.round(Number(input.rows) || 0))),
    scrollback: Math.max(0, Math.min(1_000_000, Math.round(Number(input.scrollback) || 0))),
    bufferBytes: clampByteCount(input.bufferBytes) ?? 0,
  };
}

// Sanitizes a Poisson-sampled
// renderer-memory beacon riding the existing client-health report channel. Every numeric
// field is clamped/rounded to an integer; nothing free-form from the page is retained.
// Extends this to schemaVersion 2, which adds terminals[]/evictedRecordBytes/
// savedScrollbackBytes -- schemaVersion 1 rows (an older cached page still running the v1
// client) are still accepted, just without those fields.
function sanitizeClientHealthMemorySample(input = {}) {
  const sessionId = identifier(input.sessionId, 120);
  const schemaVersion = input.schemaVersion;
  if ((schemaVersion !== 1 && schemaVersion !== 2) || input.recordType !== 'client-memory' || !sessionId) return null;
  const kind = CLIENT_MEMORY_KINDS.has(input.kind) ? input.kind : 'trend';
  const sample = {
    kind,
    usedJSHeapSize: clampByteCount(input.usedJSHeapSize),
    totalJSHeapSize: clampByteCount(input.totalJSHeapSize),
    jsHeapSizeLimit: clampByteCount(input.jsHeapSizeLimit),
    liveTerminals: Number.isFinite(Number(input.liveTerminals))
      ? Math.max(0, Math.min(1000, Math.round(Number(input.liveTerminals))))
      : null,
    cachedSnapshotBytes: clampByteCount(input.cachedSnapshotBytes),
  };
  if (input.uasmBytes != null) {
    const uasmBytes = clampByteCount(input.uasmBytes);
    if (uasmBytes != null) sample.uasmBytes = uasmBytes;
  }
  if (schemaVersion === 2) {
    if (Array.isArray(input.terminals)) {
      sample.terminals = input.terminals
        .slice(0, CLIENT_MEMORY_TERMINAL_CAP)
        .map(sanitizeClientMemoryTerminal)
        .filter(Boolean);
    }
    if (input.evictedRecordBytes != null) {
      const evictedRecordBytes = clampByteCount(input.evictedRecordBytes);
      if (evictedRecordBytes != null) sample.evictedRecordBytes = evictedRecordBytes;
    }
    if (input.savedScrollbackBytes != null) {
      const savedScrollbackBytes = clampByteCount(input.savedScrollbackBytes);
      if (savedScrollbackBytes != null) sample.savedScrollbackBytes = savedScrollbackBytes;
    }
  }
  return { sessionId, sample };
}

function createClientHealthLifecycleStore(options = {}) {
  const limit = Math.max(1, Math.min(1000, Number(options.limit) || 100));
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const events = new Map();
  return {
    has(eventId) {
      return typeof eventId === 'string' && events.has(eventId);
    },
    upsert(input) {
      const lifecycle = sanitizeClientHealthLifecycleEnvelope(input);
      if (!lifecycle) return { duplicate: false, record: null };
      const duplicate = events.has(lifecycle.eventId);
      const record = Object.freeze({
        ...lifecycle,
        receivedAtMs: now(),
      });
      if (duplicate) events.delete(lifecycle.eventId);
      events.set(lifecycle.eventId, record);
      while (events.size > limit) events.delete(events.keys().next().value);
      return { duplicate, record: { ...record } };
    },
    list() {
      return Array.from(events.values(), row => ({ ...row }));
    },
  };
}

function sanitizeClientHealthEnvelope(input = {}) {
  const rawIncident = input.incident || {};
  const kind = CLIENT_INCIDENT_KINDS.has(rawIncident.kind) ? rawIncident.kind : 'unknown';
  const clientBuild = sanitizeClientInfo(input.clientBuild, finite(input.clientBuild?.at));
  delete clientBuild.at;
  return {
    schemaVersion: 1,
    tabId: identifier(input.tabId),
    runId: identifier(input.runId),
    incidentId: identifier(input.incidentId || rawIncident.id),
    phase: ['detected', 'recovered', 'retry', 'close'].includes(input.phase) ? input.phase : 'detected',
    activeSessionId: identifier(input.activeSessionId),
    incident: {
      kind,
      confidence: ['high', 'medium', 'low'].includes(rawIncident.confidence) ? rawIncident.confidence : 'low',
      startedAt: finite(rawIncident.startedAt),
      endedAt: finite(rawIncident.endedAt),
      mainGapMs: Math.max(0, finite(rawIncident.mainGapMs)),
      workerTickDeltaMs: Math.max(0, finite(rawIncident.workerTickDeltaMs)),
      wake: rawIncident.wake ? 1 : 0,
    },
    lifecycle: {
      visibility: identifier(input.lifecycle?.visibility, 20),
      state: identifier(input.lifecycle?.state, 30),
      wasDiscarded: input.lifecycle?.wasDiscarded === true,
      navigationType: identifier(input.lifecycle?.navigationType, 30),
    },
    clock: {
      offsetMs: finite(input.clock?.offsetMs),
      rttMs: Math.max(0, finite(input.clock?.rttMs)),
      measuredAt: finite(input.clock?.measuredAt),
    },
    websocket: {
      readyState: Math.max(0, Math.floor(finite(input.websocket?.readyState))),
      bufferedAmount: Math.max(0, Math.floor(finite(input.websocket?.bufferedAmount))),
      clientId: identifier(input.websocket?.clientId),
      socketGeneration: Math.max(0, Math.floor(finite(input.websocket?.socketGeneration))),
    },
    clientBuild,
    stateSync: sanitizeStateSync(input.stateSync),
    deliveryGap: sanitizeDeliveryGap(input.deliveryGap),
    wake: sanitizeWake(input.wake),
    paint: sanitizePaint(input.paint),
    performance: sanitizePerformance(input.performance),
    renderer: {
      webglContexts: Math.max(0, Math.floor(finite(input.renderer?.webglContexts))),
      webglActive: Math.max(0, Math.min(1, Math.floor(finite(input.renderer?.webglActive)))),
      webglHolders: Math.max(0, Math.min(64, Math.floor(finite(input.renderer?.webglHolders)))),
      webglEvictions: Math.max(0, Math.min(1_000_000, Math.floor(finite(input.renderer?.webglEvictions)))),
      sessions: Math.max(0, Math.floor(finite(input.renderer?.sessions))),
      visibleSessions: Math.max(0, Math.floor(finite(input.renderer?.visibleSessions))),
      activeTerminals: Math.max(0, Math.floor(finite(input.renderer?.activeTerminals))),
      hiddenTerminals: Math.max(0, Math.floor(finite(input.renderer?.hiddenTerminals))),
    },
    errors: (Array.isArray(input.errors) ? input.errors : []).slice(-30).map(error => ({
      at: finite(error.at),
      kind: identifier(error.kind, 40),
      name: identifier(error.name, 80),
      message: boundedErrorText(error.message),
      stackHead: boundedErrorText(error.stackHead, { firstLine: true }),
    })),
  };
}

function correlateClientHealthIncident(incident, store, clock = {}) {
  const source = incident || {};
  const startedAt = finite(source.startedAt);
  const explicitEnd = finite(source.endedAt);
  const endedAt = explicitEnd > 0
    ? explicitEnd
    : startedAt + Math.max(0, finite(source.mainGapMs));
  const overlap = store?.correlate?.({
    startedAt,
    endedAt: Math.max(startedAt, endedAt),
    clockOffsetMs: finite(clock.offsetMs),
    clockUncertaintyMs: Math.max(0, finite(clock.rttMs) / 2),
  }) || null;
  if (overlap) return {
    ...source,
    kind: 'server_event_loop_block',
    domain: 'server',
    serverIncidentId: overlap.id,
  };
  return {
    ...source,
    kind: CLIENT_INCIDENT_KINDS.has(source.kind) ? source.kind : 'unknown',
    domain: 'browser',
    serverIncidentId: '',
  };
}

module.exports = {
  sanitizeClientHealthEnvelope,
  sanitizeClientHealthLifecycleEnvelope,
  sanitizeClientHealthMemorySample,
  createClientHealthLifecycleStore,
  correlateClientHealthIncident,
  summarizePerformanceEvidence,
  formatInputPerformanceHeadline,
  CLIENT_INCIDENT_KINDS,
  CLIENT_INCIDENT_ACTIONS,
};
