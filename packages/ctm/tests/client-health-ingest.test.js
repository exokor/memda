'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createEventLoopIncidentStore, sanitizeProcessLanes } = require('../lib/event-loop-incidents');
const {
  sanitizeClientHealthEnvelope,
  correlateClientHealthIncident,
  summarizePerformanceEvidence,
  formatInputPerformanceHeadline,
  sanitizeClientHealthLifecycleEnvelope,
  createClientHealthLifecycleStore,
  CLIENT_INCIDENT_ACTIONS,
} = require('../lib/client-health-ingest');
const { getHttpAuthRule } = require('../lib/auth-rules');
const diagnosticsRoutes = require('../lib/api/diagnostics');

test('event-loop incidents have IDs, bounded retention, and overlap correlation', () => {
  const store = createEventLoopIncidentStore({ limit: 2, now: () => 10_000 });
  const first = store.record({
    startedAt: 1_000,
    endedAt: 2_000,
    blockedMs: 1_000,
    op: '(unknown)',
    serverBootId: 'boot-1',
    memory: { rss: 100, heapUsed: 50 },
    evidence: { gcMsDelta: 12, majorPageFaultDelta: 2 },
    processLanes: { readPool: null, worktreeWorker: { queued: 3 }, dbOwner: null },
  });
  store.record({ startedAt: 3_000, endedAt: 4_000, blockedMs: 1_000, op: 'git' });
  store.record({ startedAt: 5_000, endedAt: 6_000, blockedMs: 1_000, op: 'db' });
  assert.match(first.id, /^el-/);
  assert.equal(first.serverBootId, 'boot-1');
  assert.equal(first.memory.rss, 100);
  assert.equal(first.evidence.gcMsDelta, 12);
  assert.equal(first.processLanes.worktreeWorker.queued, 3);
  assert.equal(store.list().length, 2);
  assert.equal(store.correlate({ startedAt: 3_500, endedAt: 3_600 }).op, 'git');
  assert.equal(store.correlate({ startedAt: 8_000, endedAt: 9_000 }), null);
});

test('client-health ingest strips text and caps the versioned envelope', () => {
  const envelope = sanitizeClientHealthEnvelope({
    schemaVersion: 1,
    tabId: 'tab-1',
    runId: 'run-1',
    incident: { kind: 'renderer_main_stall', startedAt: 100, endedAt: 200, prompt: 'private prompt', terminalText: 'secret output' },
    performance: {
      longAnimationFrames: Array.from({ length: 100 }, (_, i) => ({
        duration: i,
        renderStart: 10,
        styleAndLayoutStart: 20,
        firstUIEventTimestamp: 30,
        pauseDuration: 40,
        scripts: [{
          source: 'https://example.com/private/path/app.js?token=secret',
          duration: 50,
          invoker: 'Window.requestAnimationFrame',
          invokerType: 'classic-script',
          sourceFunctionName: 'applyTerminalRows',
          sourceCharPosition: 1234,
          forcedStyleAndLayoutDuration: 12,
          text: 'drop me',
        }],
        text: 'drop me',
      })),
      renderSpans: [{ name: 'stream-view:apply', duration: 18, sessionId: 'secret-session', text: 'drop me' }],
      renderSpanCount: 17,
      msSinceLastPaint: 2500,
      collectorCpuPct: 0.25,
    },
    clientBuild: {
      loadedAsset: 'abc123def456',
      loadedVersion: '0.9.33',
      terminalText: 'drop me',
    },
  });
  assert.equal(envelope.schemaVersion, 1);
  assert.equal(envelope.incident.prompt, undefined);
  assert.equal(envelope.incident.terminalText, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(envelope)) <= 32 * 1024);
  assert.ok(envelope.performance.longAnimationFrames.length <= 20);
  assert.deepEqual(envelope.performance.longAnimationFrames.at(-1).scripts[0], {
    source: 'private/path/app.js',
    fn: 'applyTerminalRows',
    charPos: 1234,
    duration: 50,
    invoker: 'Window.requestAnimationFrame',
    invokerType: 'classic-script',
    forcedStyleAndLayoutDuration: 12,
  });
  assert.equal(envelope.performance.longAnimationFrames.at(-1).renderStart, 10);
  assert.deepEqual(envelope.performance.renderSpans, [{ name: 'stream-view:apply', at: 0, duration: 18 }]);
  assert.equal(envelope.performance.collector.p99Ms, 0);
  assert.equal(envelope.performance.collector.cpuPct, 0.25);
  assert.equal(envelope.performance.renderSpanCount, 17);
  assert.equal(envelope.performance.msSinceLastPaint, 2500);
  assert.equal(envelope.clientBuild.loadedAsset, 'abc123def456');
  assert.equal(envelope.clientBuild.terminalText, undefined);
});

test('client-health ingest retains the newest bounded sanitized error evidence', () => {
  const errors = Array.from({ length: 35 }, (_, index) => ({
    at: index,
    kind: `promise_${index}`,
    name: `Error${index}`,
    message: `failure-${index}\nFORGED=1\0${'x'.repeat(250)}`,
    stackHead: `Error${index}: stack-${index}\n    at private/location.js:1:1`,
    privatePayload: 'drop me',
  }));

  const envelope = sanitizeClientHealthEnvelope({ errors });

  assert.equal(envelope.errors.length, 30);
  assert.equal(envelope.errors[0].at, 5);
  assert.equal(envelope.errors[0].kind, 'promise_5');
  assert.equal(envelope.errors[0].name, 'Error5');
  assert.ok(envelope.errors[0].message.startsWith('failure-5 FORGED=1 '));
  assert.ok(envelope.errors[0].message.length <= 200);
  assert.equal(envelope.errors[0].message.includes('\n'), false);
  assert.equal(envelope.errors[0].message.includes('\0'), false);
  assert.equal(envelope.errors[0].stackHead, 'Error5: stack-5');
  assert.equal(envelope.errors[0].privatePayload, undefined);
});

test('client-health ingest redacts secrets, email addresses, and user paths from errors', () => {
  const envelope = sanitizeClientHealthEnvelope({
    errors: [{
      at: 1,
      kind: 'unhandledrejection',
      name: 'Error',
      message: 'token=definitely-not-a-real-secret alice@example.com /Users/example-alice/private.js',
      stackHead: 'Authorization: Bearer placeholder-credential at /Users/example-alice/private.js',
    }],
  });

  const serialized = JSON.stringify(envelope.errors);
  assert.doesNotMatch(serialized, /definitely-not-a-real-secret/);
  assert.doesNotMatch(serialized, /alice@example\.com/);
  assert.doesNotMatch(serialized, /\/Users\/example-alice/);
  assert.doesNotMatch(serialized, /placeholder-credential/);
  assert.match(serialized, /<email>/);
  assert.match(serialized, /<redacted>/);
  assert.match(serialized, /\/Users\/<user>/);
});

test('client-health ingest keeps LoAF function name + char position to pinpoint the blocking code', () => {
  // sourceURL alone names only the file; a renderer_main_stall attributed to a 3600-line file needs
  // the function to be actionable. fn/charPos must survive sanitization (bounded), and absence must
  // degrade to '' / -1 rather than leak an arbitrary value.
  const envelope = sanitizeClientHealthEnvelope({
    tabId: 't', runId: 'r', incidentId: 'i',
    performance: {
      longAnimationFrames: [{
        duration: 240, blockingDuration: 190,
        scripts: [
          { source: 'js/stream-view.js', fn: '_captureConversationScrollAnchor', charPos: 34210, duration: 238 },
          { source: 'js/stream-view.js', duration: 9 }, // no fn/charPos
        ],
      }],
    },
  });
  const [named, bare] = envelope.performance.longAnimationFrames[0].scripts;
  assert.equal(named.fn, '_captureConversationScrollAnchor');
  assert.equal(named.charPos, 34210);
  assert.equal(bare.fn, '');
  assert.equal(bare.charPos, -1);
});

test('performance summary reports the worst frame and its dominant sanitized evidence', () => {
  const summary = summarizePerformanceEvidence({
    longAnimationFrames: [
      {
        duration: 120,
        blockingDuration: 70,
        firstUIEventTimestamp: 55,
        scripts: [{ source: 'js/old.js', fn: 'oldWork', charPos: 10, duration: 90 }],
      },
      {
        duration: 615.4,
        blockingDuration: 565.2,
        pauseDuration: 480.7,
        firstUIEventTimestamp: 432.6,
        scripts: [
          {
            source: 'https://localhost/private/public/js/stream-view.js?token=secret',
            fn: 'applyTerminalRows()',
            charPos: 34210,
            duration: 42.3,
          },
          { source: 'public/js/other.js', fn: 'smallTask', charPos: 7, duration: 12 },
        ],
      },
    ],
    renderSpans: [
      { name: 'terminal:frame', duration: 18 },
      { name: 'stream-view:commit', duration: 31.8 },
    ],
    events: [
      { type: 'keydown', duration: 84.4 },
      { type: 'keydown', duration: 526.7 },
      { type: 'pointerdown', duration: 118.2 },
    ],
  });

  assert.deepEqual(summary, {
    loafMs: 615,
    blockingMs: 565,
    pauseMs: 481,
    scriptSource: 'public/js/stream-view.js',
    scriptFunction: 'applyTerminalRows',
    scriptCharPos: 34210,
    scriptMs: 42,
    renderSpan: 'stream-view:commit',
    renderSpanMs: 32,
    inputDelayMs: 527,
    inputEventCount: 3,
    firstUIEventTimestamp: 433,
  });
  assert.deepEqual(summarizePerformanceEvidence(), {
    loafMs: 0,
    blockingMs: 0,
    pauseMs: 0,
    scriptSource: '',
    scriptFunction: '',
    scriptCharPos: -1,
    scriptMs: 0,
    renderSpan: '',
    renderSpanMs: 0,
    inputDelayMs: 0,
    inputEventCount: 0,
    firstUIEventTimestamp: 0,
  });
  const hostile = summarizePerformanceEvidence({
    longAnimationFrames: [{
      duration: 1,
      scripts: [{ source: 'broken/\nFORGED=1.js?token=secret', duration: 1 }],
    }],
  });
  assert.match(hostile.scriptSource, /^[A-Za-z0-9_./:@-]*$/);
  assert.equal(hostile.scriptSource.includes('secret'), false);
});

test('nonzero input evidence is formatted into the client-health headline and obeys the flag', () => {
  const summary = summarizePerformanceEvidence({
    longAnimationFrames: [{ duration: 700, firstUIEventTimestamp: 432.6 }],
    events: [
      { type: 'keydown', duration: 526.7 },
      { type: 'keydown', duration: 84.4 },
    ],
  });

  assert.equal(
    formatInputPerformanceHeadline(summary),
    'input=527ms/2 firstUIEventTimestamp=433ms ',
  );
  assert.equal(formatInputPerformanceHeadline(summary, { enabled: false }), '');
});

test('client-health ingest accepts interaction stalls and retains bounded event evidence', () => {
  const envelope = sanitizeClientHealthEnvelope({
    tabId: 'tab-1',
    runId: 'run-1',
    incidentId: 'interaction-1',
    incident: {
      kind: 'interaction_stall',
      confidence: 'high',
      startedAt: 100,
    },
    performance: {
      events: [{ type: 'keydown<script>', duration: 612.8, interactionId: 4.9 }],
    },
  });

  assert.equal(envelope.incident.kind, 'interaction_stall');
  assert.deepEqual(envelope.performance.events, [{
    at: 0,
    type: 'keydownscript',
    duration: 612.8,
    interactionId: 4,
  }]);
});

test('state-sync telemetry retains bounded queue and provider attribution', () => {
  const envelope = sanitizeClientHealthEnvelope({
    stateSync: [{
      sessionId: 's1', clientId: 'c1', socketGeneration: 2,
      deliveredSeq: 7, receivedSeq: 7, applyStartedSeq: 7, appliedSeq: 7,
      renderedSeq: 7, paintedSeq: 7, ackSentSeq: 7, ackReceivedSeq: 7,
      queuedBytes: 8192, queueDepth: 3, frameKind: 'interactive-keyframe',
      agentType: 'codex', gridRevision: 11, activeLoafMs: 72,
    }],
  });
  assert.deepEqual(envelope.stateSync[0], {
    sessionId: 's1', clientId: 'c1', socketGeneration: 2,
    deliveredSeq: 7, receivedSeq: 7, applyStartedSeq: 7, appliedSeq: 7,
    renderedSeq: 7, paintedSeq: 7, ackSentSeq: 7, ackReceivedSeq: 7,
    bufferedAmount: 0, queuedBytes: 8192, queueDepth: 3,
    frameKind: 'interactive-keyframe', agentType: 'codex', gridRevision: 11,
    activeLoafMs: 72, receiptCounters: {},
    applySupervisor: null, lastRejectDisposition: '',
  });
});

// The client apply supervisor's own snapshot() and the client's last rejected disposition must survive
// sanitization as a bounded shape (or null/'' when absent), so the beacon row is a fixed-size
// fact regardless of what the client sends.
test('state-sync telemetry retains a bounded applySupervisor snapshot and lastRejectDisposition', () => {
  const envelope = sanitizeClientHealthEnvelope({
    stateSync: [{
      sessionId: 's1', clientId: 'c1', socketGeneration: 2,
      applySupervisor: {
        state: 'poisoned', generation: 3, currentAgeMs: 120,
        candidatePresent: true, candidateAgeMs: 40, reason: 'timed_out',
      },
      lastRejectDisposition: 'rejected-apply-owner-unavailable',
    }],
  });
  assert.deepEqual(envelope.stateSync[0].applySupervisor, {
    state: 'poisoned', generation: 3, currentAgeMs: 120,
    candidatePresent: true, candidateAgeMs: 40, reason: 'timed_out',
  });
  assert.equal(envelope.stateSync[0].lastRejectDisposition, 'rejected-apply-owner-unavailable');
});

test('state-sync telemetry: absent applySupervisor is null, an oversized reason/disposition is bounded, and a garbage shape is dropped', () => {
  const envelope = sanitizeClientHealthEnvelope({
    stateSync: [
      { sessionId: 's1' },
      {
        sessionId: 's2',
        applySupervisor: {
          state: 'x'.repeat(200), generation: '4', currentAgeMs: -5,
          candidatePresent: 'yes', candidateAgeMs: Infinity, reason: 'y'.repeat(200),
        },
        lastRejectDisposition: 'z'.repeat(200),
      },
      { sessionId: 's3', applySupervisor: 'not-an-object' },
    ],
  });
  assert.equal(envelope.stateSync[0].applySupervisor, null);
  assert.equal(envelope.stateSync[0].lastRejectDisposition, '');
  const bounded = envelope.stateSync[1].applySupervisor;
  assert.equal(bounded.state.length, 16);
  assert.equal(bounded.generation, 4);
  assert.equal(bounded.currentAgeMs, 0);
  assert.equal(bounded.candidatePresent, false);
  assert.equal(bounded.candidateAgeMs, 0);
  assert.equal(bounded.reason.length, 64);
  assert.equal(envelope.stateSync[1].lastRejectDisposition.length, 64);
  assert.equal(envelope.stateSync[2].applySupervisor, null);
});

test('client-health ingest retains a coerced renderer census (WebGL context count)', () => {
  // The renderer census confirms/refutes the WebGL-context-thrash hypothesis for a renderer_main_stall
  // (main blocked off-CPU on the GPU process). It must survive sanitization as bounded integers, and a
  // missing/garbage census must degrade to zeros rather than throw or leak an arbitrary value.
  const present = sanitizeClientHealthEnvelope({
    tabId: 'tab-1', runId: 'run-1', incidentId: 'i-1',
    renderer: {
      webglContexts: 39.9,
      webglActive: 8,
      webglHolders: 999,
      webglEvictions: 1_500_000,
      sessions: 41,
      visibleSessions: '2',
      activeTerminals: 1,
      hiddenTerminals: 39,
      extra: 'drop me',
    },
  });
  assert.deepEqual(present.renderer, {
    webglContexts: 39,
    webglActive: 1,
    webglHolders: 64,
    webglEvictions: 1_000_000,
    sessions: 41,
    visibleSessions: 2,
    activeTerminals: 1,
    hiddenTerminals: 39,
  });
  assert.equal(present.renderer.extra, undefined);

  const missing = sanitizeClientHealthEnvelope({ tabId: 'tab-1', runId: 'run-1', incidentId: 'i-1' });
  assert.deepEqual(missing.renderer, {
    webglContexts: 0,
    webglActive: 0,
    webglHolders: 0,
    webglEvictions: 0,
    sessions: 0,
    visibleSessions: 0,
    activeTerminals: 0,
    hiddenTerminals: 0,
  });

  const garbage = sanitizeClientHealthEnvelope({
    tabId: 'tab-1', runId: 'run-1', incidentId: 'i-1',
    renderer: { webglContexts: -5, sessions: NaN, visibleSessions: 'nonsense' },
  });
  assert.deepEqual(garbage.renderer, {
    webglContexts: 0,
    webglActive: 0,
    webglHolders: 0,
    webglEvictions: 0,
    sessions: 0,
    visibleSessions: 0,
    activeTerminals: 0,
    hiddenTerminals: 0,
  });
});

test('client-health ingest retains a bounded client delivery boundary without terminal content', () => {
  const envelope = sanitizeClientHealthEnvelope({
    tabId: 'tab-1',
    runId: 'run-1',
    incidentId: 'incident-1',
    deliveryGap: {
      sessionId: 'session-1<script>',
      clientId: 'client-1',
      socketGeneration: 7.8,
      boundary: 'terminal_render_gap',
      terminalText: 'secret',
    },
  });
  assert.deepEqual(envelope.deliveryGap, {
    sessionId: 'session-1script',
    clientId: 'client-1',
    socketGeneration: 7,
    boundary: 'terminal_render_gap',
  });
  assert.equal(envelope.deliveryGap.terminalText, undefined);
});

test('client-health ingest retains bounded wake correlation without session content', () => {
  const envelope = sanitizeClientHealthEnvelope({
    tabId: 'tab-1',
    runId: 'run-1',
    incidentId: 'incident-1',
    incident: { kind: 'renderer_main_stall', wake: 1 },
    wake: {
      at: 1234.8,
      hiddenForMs: 600001.4,
      wakeToInteractiveMs: 842.2,
      reason: 'visibility<script>',
      activeSessionId: 'private-session-id',
    },
  });
  assert.equal(envelope.incident.wake, 1);
  assert.deepEqual(envelope.wake, {
    at: 1234.8,
    hiddenForMs: 600001.4,
    wakeToInteractiveMs: 842.2,
    reason: 'visibilityscript',
  });
  assert.equal(envelope.wake.activeSessionId, undefined);
});

test('client-health ingest accepts paint drought and a final close envelope', () => {
  const envelope = sanitizeClientHealthEnvelope({
    schemaVersion: 1,
    tabId: 'tab-fresh-load',
    runId: 'run-fresh-load',
    incidentId: 'close-run-fresh-load',
    phase: 'close',
    incident: {
      kind: 'paint_drought',
      confidence: 'low',
      startedAt: 100,
      endedAt: 200,
    },
    paint: {
      count: 4,
      lastPresentedAtMs: 190,
      visibleSinceMs: 80,
    },
  });
  assert.equal(envelope.phase, 'close');
  assert.equal(envelope.incident.kind, 'paint_drought');
  assert.deepEqual(envelope.paint, {
    count: 4,
    lastPresentedAtMs: 190,
    visibleSinceMs: 80,
  });
});

test('lifecycle ingest accepts only the bounded V2 idempotent shape', () => {
  assert.deepEqual(sanitizeClientHealthLifecycleEnvelope({
    schemaVersion: 2,
    recordType: 'lifecycle',
    eventId: '0123456789abcdef',
    tabIdHash: '1111111111111111',
    runIdHash: '2222222222222222',
    sequence: 7,
    state: 'pagehide',
    observedAtMs: 1800000000000,
    persisted: true,
    tabId: 'raw-tab-secret',
    runId: 'raw-run-secret',
    reason: 'https://secret.example/token',
  }), {
    schemaVersion: 2,
    recordType: 'lifecycle',
    eventId: '0123456789abcdef',
    tabIdHash: '1111111111111111',
    runIdHash: '2222222222222222',
    sequence: 7,
    state: 'pagehide',
    observedAtMs: 1800000000000,
    persisted: true,
  });
  assert.equal(sanitizeClientHealthLifecycleEnvelope({
    schemaVersion: 2,
    recordType: 'lifecycle',
    eventId: 'fedcba9876543210',
    tabIdHash: '1111111111111111',
    runIdHash: '2222222222222222',
    sequence: 8,
    state: 'active',
    observedAtMs: 1800000000100,
    persisted: false,
  }).state, 'active');
  assert.equal(sanitizeClientHealthLifecycleEnvelope({
    schemaVersion: 2,
    recordType: 'lifecycle',
    eventId: 'not-a-hash',
  }), null);
  assert.equal(sanitizeClientHealthLifecycleEnvelope({
    schemaVersion: 2,
    recordType: 'lifecycle',
    eventId: 1111111111111111,
    tabIdHash: '1111111111111111',
    runIdHash: '2222222222222222',
    sequence: 7,
    state: 'hidden',
    observedAtMs: 1800000000000,
    persisted: false,
  }), null);
  for (const patch of [
    { sequence: '7' },
    { observedAtMs: '1800000000000' },
  ]) {
    assert.equal(sanitizeClientHealthLifecycleEnvelope({
      schemaVersion: 2,
      recordType: 'lifecycle',
      eventId: '0123456789abcdef',
      tabIdHash: '1111111111111111',
      runIdHash: '2222222222222222',
      sequence: 7,
      state: 'hidden',
      observedAtMs: 1800000000000,
      persisted: false,
      ...patch,
    }), null);
  }
});

test('legacy unknown renderer termination remains parseable but advisory-only', () => {
  const envelope = sanitizeClientHealthEnvelope({
    incident: { kind: 'renderer_terminated_unknown' },
  });
  assert.equal(envelope.incident.kind, 'renderer_terminated_unknown');
  assert.equal(CLIENT_INCIDENT_ACTIONS.renderer_terminated_unknown, 'banner');
});

test('lifecycle report store boundedly upserts sanitized envelopes by event ID', () => {
  let now = 1_800_000_000_000;
  const store = createClientHealthLifecycleStore({ limit: 2, now: () => now });
  const lifecycle = (eventId, sequence, state = 'hidden') => ({
    schemaVersion: 2,
    recordType: 'lifecycle',
    eventId,
    tabIdHash: '1111111111111111',
    runIdHash: '2222222222222222',
    sequence,
    state,
    observedAtMs: now,
    persisted: false,
  });

  assert.equal(store.upsert(lifecycle('aaaaaaaaaaaaaaaa', 1)).duplicate, false);
  now += 1;
  assert.equal(store.upsert(lifecycle('aaaaaaaaaaaaaaaa', 2, 'pagehide')).duplicate, true);
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].sequence, 2);
  assert.equal(store.list()[0].state, 'pagehide');
  assert.equal(store.list()[0].receivedAtMs, now);

  store.upsert(lifecycle('bbbbbbbbbbbbbbbb', 3));
  store.upsert(lifecycle('cccccccccccccccc', 4));
  assert.deepEqual(store.list().map(row => row.eventId), [
    'bbbbbbbbbbbbbbbb',
    'cccccccccccccccc',
  ]);
  assert.equal(store.has('aaaaaaaaaaaaaaaa'), false);
  assert.equal(store.has('cccccccccccccccc'), true);
});

test('correlation distinguishes overlapping server blocks from healthy-server renderer stalls', () => {
  const store = createEventLoopIncidentStore({ limit: 10 });
  const server = store.record({ startedAt: 1_000, endedAt: 7_000, blockedMs: 6_000, op: 'worktree' });
  const overlap = correlateClientHealthIncident({ kind: 'renderer_main_stall', startedAt: 2_000, endedAt: 6_000 }, store);
  assert.equal(overlap.kind, 'server_event_loop_block');
  assert.equal(overlap.domain, 'server');
  assert.equal(overlap.serverIncidentId, server.id);
  const renderer = correlateClientHealthIncident({ kind: 'renderer_main_stall', startedAt: 8_000, endedAt: 9_000 }, store);
  assert.equal(renderer.kind, 'renderer_main_stall');
  assert.equal(renderer.domain, 'browser');
  assert.equal(renderer.serverIncidentId, '');

  const activeDetection = correlateClientHealthIncident({
    kind: 'renderer_main_stall',
    startedAt: 2_000,
    endedAt: 0,
    mainGapMs: 4_000,
  }, store);
  assert.equal(activeDetection.kind, 'server_event_loop_block');
  assert.equal(activeDetection.serverIncidentId, server.id);
});

test('process-lane diagnostics retain counters but strip local paths and tolerate null evidence', () => {
  const lanes = sanitizeProcessLanes({
    readPool: null,
    worktreeWorker: { active: 'listRichWorktrees', queued: 2, workerPath: '/private/worker.js' },
    dbOwner: { ready: true, dbPath: '/Users/example-private/ctm.db', pending: 1 },
  });
  assert.equal(lanes.worktreeWorker.active, 'listRichWorktrees');
  assert.equal(lanes.worktreeWorker.queued, 2);
  assert.equal(lanes.dbOwner.ready, true);
  assert.equal(lanes.dbOwner.pending, 1);
  assert.equal(lanes.dbOwner.dbPath, undefined);
  assert.equal(JSON.stringify(lanes).includes('/Users/'), false);

  const store = createEventLoopIncidentStore();
  assert.doesNotThrow(() => store.record({ evidence: null, memory: null, processLanes: null }));
});

test('synthetic main-loop block route is loopback-only', () => {
  const rule = getHttpAuthRule('POST', '/api/diagnostics/test/block-main');
  assert.equal(rule?.loopbackOnly, true);
});

// Test-harness pairable-origins routes (test-diagnostics guard).

function pairableOriginsHarness(serverConfig) {
  const declared = new Set(['https://old.example.test']);
  const healthCache = { checkedAt: 123, payload: { stale: true }, inFlight: null };
  const sent = [];
  diagnosticsRoutes.configure({
    pairableOrigins: {
      serverConfig,
      declared,
      healthCache,
      readJsonBody: async (req) => req.body,
      sendJson: (res, status, payload) => { sent.push({ status, payload }); },
    },
  });
  return { declared, healthCache, sent };
}

const PAIRABLE_ON = { CTM_TEST_DIAGNOSTICS: '1', DEV_CTM_PORT: '41234' };

test('pairable-origins POST is 404 without CTM_TEST_DIAGNOSTICS and on the primary ports', async () => {
  for (const cfg of [{ DEV_CTM_PORT: '41234' }, { ...PAIRABLE_ON, DEV_CTM_PORT: '3456' }, { ...PAIRABLE_ON, DEV_CTM_PORT: '3457' }, { CTM_TEST_DIAGNOSTICS: '1' }]) {
    const h = pairableOriginsHarness(cfg);
    await diagnosticsRoutes.apiDiagnosticsTestPairableOriginsSet({ body: { origins: ['https://a.example.test'] } }, {}, null);
    assert.equal(h.sent[0].status, 404);
    assert.deepEqual([...h.declared], ['https://old.example.test'], 'a refused call changes nothing');
    await diagnosticsRoutes.apiDiagnosticsTestPairableOriginsClear({}, {}, null);
    assert.equal(h.sent[1].status, 404);
    assert.equal(h.declared.size, 1);
  }
});

test('pairable-origins POST rejects non-https and malformed origins with 400', async () => {
  for (const origins of [['http://a.example.test'], ['nope'], 'x', new Array(17).fill('https://a.example.test')]) {
    const h = pairableOriginsHarness(PAIRABLE_ON);
    await diagnosticsRoutes.apiDiagnosticsTestPairableOriginsSet({ body: { origins } }, {}, null);
    assert.equal(h.sent[0].status, 400);
    assert.deepEqual(h.sent[0].payload, { ok: false, error: 'invalid_origin' });
    assert.equal(h.declared.size, 1);
  }
});

test('pairable-origins POST replaces the set and zeroes the health cache; DELETE clears', async () => {
  const h = pairableOriginsHarness(PAIRABLE_ON);
  await diagnosticsRoutes.apiDiagnosticsTestPairableOriginsSet({ body: { origins: ['https://example7-3456.use.devtunnels.ms'] } }, {}, null);
  assert.equal(h.sent[0].status, 200);
  assert.deepEqual(h.sent[0].payload, { ok: true, origins: ['https://example7-3456.use.devtunnels.ms'] });
  assert.deepEqual([...h.declared], ['https://example7-3456.use.devtunnels.ms']);
  assert.equal(h.healthCache.checkedAt, 0);
  assert.equal(h.healthCache.payload, null);
  h.healthCache.checkedAt = 5; h.healthCache.payload = {};
  await diagnosticsRoutes.apiDiagnosticsTestPairableOriginsClear({}, {}, null);
  assert.equal(h.sent[1].status, 200);
  assert.equal(h.declared.size, 0);
  assert.equal(h.healthCache.payload, null);
});

// Session-access census: apiDiagnosticsClientHealth's interaction-stall branch resolves
// the offending session through the injected `getSession` accessor, not the raw `sessions` map.
// This harness deliberately hands the module an EMPTY `sessions` map and a `getSession` stub that
// alone knows the session, so the recorded `provider` proves which one the branch actually read.
async function ingestInteractionStall({ sessions = new Map(), getSession, activeSessionId = 'sess-1' } = {}) {
  const recorded = [];
  const sent = [];
  diagnosticsRoutes.configure({
    readJsonRequestBody: async () => ({
      tabId: 'tab-1', runId: 'run-1', incidentId: 'inc-1', phase: 'detected',
      activeSessionId,
      incident: { kind: 'interaction_stall', mainGapMs: 350 },
      stateSync: [],
    }),
    RESUME_CLIENT_BEACON_METRICS: new Set(),
    _clientHealthReports: new Map(),
    sanitizeClientHealthEnvelope,
    correlateClientHealthIncident,
    _eventLoopIncidents: createEventLoopIncidentStore({ limit: 10 }),
    _stateSyncClientLedger: { mergeClientSnapshot() {}, latestForSession() { return null; } },
    firstMissingStateSyncBoundary: () => null,
    sanitizeProcessLanes,
    summarizePerformanceEvidence,
    formatInputPerformanceHeadline,
    _providerIdFromCmd: (cmd) => (cmd ? `cmd:${cmd}` : ''),
    recordSessionDiagnostic: (sessionId, kind, detail) => recorded.push({ sessionId, kind, detail }),
    routeKeyboardIncidentToMainloopDiag() {},
    _mainloopDiagLogger: {},
    _typingInteractionTelemetryEnabled: false,
    _recentClientHealthIncidents: [],
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
    sessions,
    getSession,
  });
  await diagnosticsRoutes.apiDiagnosticsClientHealth({}, {}, null);
  return { recorded, sent };
}

test('interaction-stall diagnostic resolves its session through the injected getSession dep', async () => {
  const liveSession = { _providerId: 'x', cmd: 'codex' };
  const { recorded, sent } = await ingestInteractionStall({
    sessions: new Map(), // the raw map does NOT carry the session ...
    getSession: (id) => (id === 'sess-1' ? liveSession : undefined), // ... only getSession does
  });
  assert.equal(sent[0].status, 200);
  const row = recorded.find((r) => r.kind === 'interaction-stall');
  assert.ok(row, 'the interaction-stall diagnostic is recorded');
  assert.equal(row.sessionId, 'sess-1');
  assert.equal(row.detail.provider, 'x',
    'provider comes from the session getSession returned, not from the empty raw sessions map');
});
