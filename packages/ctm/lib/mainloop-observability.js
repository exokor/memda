'use strict';

// Strangler-fig extraction of the four
// main-loop observability mechanisms that used to live inline in server.js —
//   1. the event-loop lag detector (was its own setInterval, ~100ms)
//   2. the on-demand V8 CPU profiler (SIGUSR2-toggled, zero cost until armed)
//   3. auto-capture of `(unknown)` high-CPU freezes (arms #2 from #1's or #4's verdict)
//   4. `_startMainWatchdog` — the SharedArrayBuffer heartbeat + worker-thread stall detector
//      (its `stamp()` callback was its own setInterval, default 50ms)
// into ONE tick host: the main-watchdog's heartbeat interval is now the SOLE main-thread
// setInterval in this path — it stamps the heartbeat AND runs the lag-detector's tick body on
// every fire. #2/#3 stay on-demand consumers triggered from that one tick's lag verdict (or via
// SIGUSR2 / the boot-profile one-shot); the worker-thread's own internal polling loop (in
// workers/watchdog-worker.js, a SEPARATE thread) is unaffected and is not a second main-thread
// timer. Behavior (thresholds, defaults, log formats, incident recording) is unchanged — only
// the ownership of the driving clock moved. `grep -n "setInterval" lib/mainloop-observability.js`
// shows exactly one.
//
// TDZ hazard (server.js:62848-class comment): every deps.* accessor below is called LATE, from
// inside a timer callback or an on-demand function — never at require-time — so a `let` binding
// in server.js that this module reads via a getter (sessions, _ctmReadPool, ...) is always fully
// initialized by the time it's actually read, even though createMainloopObservability() itself
// may be called before those bindings finish initializing.

const { stallInstance, stallLogPath, stallPort, DEFAULT_ROWS_PER_HOUR, blockedMsWithin } = require('./mainloop-stall-row');
const { workerOptions } = require('@memda/shared/worker-heap-options');

function createMainloopObservability(deps) {
  const {
    perfTracker,
    dbModule,
    getSessions,
    getMainDbCensus,
    eventLoopIncidents,
    getServerBootId,
    getCtmReadPool,
    getCtmWorktreeWorker,
    getCtmDbWorker,
    mainloopDiagLogger,
    onSuspectedSleep, // (now) => void — stamps server.js's _lastSuspectedSleepAt
    watchdogWorkerPath, // absolute path to workers/watchdog-worker.js
    logDir, // ~/.memda/logs
    dataDir = require('./data-dir').getDataDir(), // CTM_DATA_DIR — where the worker's one-shot native stall sample is written
    env = process.env,
    strFlag, // lib/env-flags.strFlag
  } = deps;

  // test-reach hub split: the three
  // block-evidence readers moved out of lib/perf-tracker.js into lib/mainloop-reporting.js.
  // `deps.perfTracker` stays the perf-tracker facade for everything else; a test double may
  // inject `mainloopReporting` to keep stubbing the three.
  const mainloopReporting = deps.mainloopReporting || require('./mainloop-reporting');

  const fs = require('node:fs');
  const path = require('node:path');
  const { invariant } = require('./kernel');

  // ---------------------------------------------------------------------------------------
  // On-demand CPU profiler (unchanged logic, moved verbatim from server.js)
  // ---------------------------------------------------------------------------------------
  let _cpuProfileSession = null;
  let _cpuProfileOutputPath = '';
  let _cpuInspectorSession = null;

  function _nextCpuProfilePath(label = '') {
    return path.join(logDir, `ctm-${label}${Date.now()}.cpuprofile`);
  }

  function _summarizeCpuProfileTopFrames(profile, limit = 8) {
    try {
      const nodes = profile && Array.isArray(profile.nodes) ? profile.nodes : null;
      const samples = profile && Array.isArray(profile.samples) ? profile.samples : null;
      const deltas = profile && Array.isArray(profile.timeDeltas) ? profile.timeDeltas : null;
      if (!nodes || !samples || !deltas) return [];
      const byId = new Map();
      for (const n of nodes) byId.set(n.id, n);
      const selfUsById = new Map();
      for (let i = 0; i < samples.length; i += 1) {
        const id = samples[i];
        const us = Number(deltas[i]) || 0;
        if (us <= 0) continue;
        selfUsById.set(id, (selfUsById.get(id) || 0) + us);
      }
      const byFrame = new Map();
      for (const [id, us] of selfUsById) {
        const node = byId.get(id);
        const cf = node && node.callFrame ? node.callFrame : null;
        if (!cf) continue;
        const name = cf.functionName || '(anonymous)';
        if (name === '(idle)' || name === '(root)') continue;
        const url = cf.url ? String(cf.url).replace(/^.*\//, '') : '';
        const line = Number(cf.lineNumber) >= 0 ? `:${Number(cf.lineNumber) + 1}` : '';
        const key = url ? `${name} (${url}${line})` : name;
        byFrame.set(key, (byFrame.get(key) || 0) + us);
      }
      return Array.from(byFrame.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
        .map(([frame, us]) => ({ frame, ms: Math.round(us / 1000) }));
    } catch { return []; }
  }

  function _stopCpuProfile(label, opts = {}) {
    if (!_cpuProfileSession) return;
    const session = _cpuProfileSession;
    const outputPath = _cpuProfileOutputPath || _nextCpuProfilePath(label || '');
    session.post('Profiler.stop', (err, res) => {
      _cpuProfileSession = null;
      _cpuProfileOutputPath = '';
      if (err || !res || !res.profile) {
        console.error('[cpu-profile] stop failed:', err && err.message);
        return;
      }
      try {
        if (opts.logTopFrames) {
          const top = _summarizeCpuProfileTopFrames(res.profile, 8);
          if (top.length) {
            console.warn(`[unknown-cpu] top self-time frames over the captured window: ${top.map((t) => `${t.frame} ${t.ms}ms`).join(' | ')}`);
          }
        }
        const dir = path.dirname(outputPath);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(outputPath, JSON.stringify(res.profile));
        console.warn(`[cpu-profile] wrote ${outputPath} — open in Chrome DevTools (Performance → Load profile) or speedscope`);
      } catch (e) {
        console.error('[cpu-profile] write failed:', e.message);
      }
    });
  }

  // Testability seam (tests/cpu-profile-persistent-inspector.test.js): defaults to the real
  // node:inspector module; a test can inject a fake { Session } to avoid touching the real V8
  // inspector protocol.
  const inspectorModule = deps.inspectorModule || require('node:inspector');

  function _ensureCpuInspectorSession(onReady, onError) {
    if (_cpuInspectorSession) { onReady(_cpuInspectorSession); return; }
    try {
      const session = new inspectorModule.Session();
      session.connect();
      session.post('Profiler.enable', (err) => {
        if (err) { onError(err); return; }
        _cpuInspectorSession = session;
        onReady(session);
      });
    } catch (e) {
      onError(e);
    }
  }

  // (hygiene): a public entry point so server.js can pre-connect + Profiler.enable at boot,
  // off the hot path -- _ensureCpuInspectorSession is idempotent (no-ops once a session exists),
  // so calling this before any real arm just moves that one-time cost earlier; it changes no
  // other behavior (still lazy-created on first use if boot warming is skipped/fails).
  function warmCpuInspectorSession() {
    _ensureCpuInspectorSession(() => {}, (e) => {
      console.error('[cpu-profile] could not warm inspector session at boot:', e.message);
    });
  }

  // perfTracker.runSyncProbed names a synchronous span for the block-attribution system
  // (server.js's runLagTick reads getAttributionState()/findRecentSynchronousBlockEvidence()) so
  // a block that overlaps it reads as this named op instead of `(unknown)`. Guarded because the
  // persistent-inspector test harness (tests/cpu-profile-persistent-inspector.test.js) injects a
  // perfTracker stub without this method.
  function _runNamedSync(name, fn) {
    if (typeof perfTracker.runSyncProbed === 'function') return perfTracker.runSyncProbed(name, fn);
    return fn();
  }

  function _startCpuProfile(onStarted, opts = {}) {
    if (_cpuProfileSession) return;
    try {
      _ensureCpuInspectorSession((session) => {
        _runNamedSync('profiler-start', () => {
          session.post('Profiler.start', (err) => {
            if (err) {
              console.error('[cpu-profile] start failed:', err.message);
              if (_cpuInspectorSession === session) _cpuInspectorSession = null;
              try { session.disconnect(); } catch { /* expected: best-effort teardown on a bad session */ }
              return;
            }
            _cpuProfileSession = session;
            _cpuProfileOutputPath = opts.outputPath || _nextCpuProfilePath(opts.label || '');
            if (onStarted) onStarted(_cpuProfileOutputPath);
          });
        });
      }, (e) => {
        console.error('[cpu-profile] could not start:', e.message);
      });
    } catch (e) {
      console.error('[cpu-profile] could not start:', e.message);
    }
  }

  function toggleCpuProfile() {
    if (_cpuProfileSession) { _stopCpuProfile(''); return; }
    _startCpuProfile(() => console.warn('[cpu-profile] started — reproduce the freeze, then `kill -USR2 ' + process.pid + '` again to stop & write'));
  }

  function maybeStartBootProfile() {
    let ms = Number(env.CTM_BOOT_PROFILE_MS) || (env.CTM_PROFILE_ON_BOOT === '1' ? 45000 : 0);
    try {
      const sentinel = env.DEV_CTM_PORT ? null : path.join(logDir, '.ctm-profile-next-boot');
      if (sentinel && fs.existsSync(sentinel)) {
        let fromFile = 0;
        try { fromFile = Number(String(fs.readFileSync(sentinel, 'utf8')).trim()); } catch { /* expected: unreadable sentinel -> use default */ }
        try { fs.unlinkSync(sentinel); } catch { /* expected: best-effort one-shot consume */ }
        if (!(ms > 0)) ms = (Number.isFinite(fromFile) && fromFile > 0) ? fromFile : 180000;
      }
    } catch { /* expected: never let profiling setup break boot */ }
    if (!(ms > 0)) return;
    _startCpuProfile(() => {
      console.warn(`[cpu-profile] BOOT profile armed for ${ms}ms — captures the restore/boot window; writes ctm-boot-*.cpuprofile (set CTM_PROFILE_ON_BOOT/CTM_BOOT_PROFILE_MS to control)`);
      const t = setTimeout(() => _stopCpuProfile(''), ms);
      if (t.unref) t.unref();
    }, { label: 'boot-' });
  }

  // Auto-capture of `(unknown)` high-CPU freezes was removed here: `profiler-start`
  // itself was the largest named main-loop blocker on the box — an arm every 15 min — while the
  // freezes it existed to explain were far smaller and invisible either way. On-demand profiling
  // (SIGUSR2 `toggleCpuProfile`, the boot profile) is unchanged.

  // ---------------------------------------------------------------------------------------
  // Event-loop lag tick — same body as the old standalone setInterval, now invoked FROM the
  // main watchdog's heartbeat callback instead of owning its own timer. `lagIntervalMs` is the
  // ACTUAL cadence this tick is driven at (the watchdog heartbeat interval), fed into
  // perfTracker.eventLoopBlockMs/recordEventLoopLagSample so "blocked beyond the expected
  // interval" math stays correct at the new (finer) cadence.
  // ---------------------------------------------------------------------------------------
  const _perfDebug = env.CTM_PERF_DEBUG === '1';
  const _lagThreshold = _perfDebug ? 150 : 200;
  const _unknownLagThreshold = _perfDebug ? _lagThreshold : 1000;
  let _lagCheckLast = Date.now();
  let _lagLastBusy = 0;
  let _lagEvidenceBaseline = mainloopReporting.captureEventLoopEvidenceBaseline();

  // Main-thread native stall sampler is gone. It ran ON
  // the main thread, so it could only ever fire after the stall had ended — on primary its
  // single per-process sample was spent on a 117 s macOS system sleep, with the main thread
  // idle in the sample. The sampler now lives in workers/watchdog-worker.js, where a
  // second thread is still ticking through the main thread's stall, and the one-shot
  // `[main-stall] native sample …` line below is printed from the worker's message.

  // The worker publishes { lastTickAt, suspendedFrom, suspendedTo } into this
  // 3-slot SharedArrayBuffer on every tick. Null until startMainWatchdog() allocates it, and
  // slot 0 stays 0 until the worker's first tick — either way "nothing measured yet", so the
  // legacy rule decides.
  let _mainWatchdogSelfSlots = null;

  function _readWatchdogSuspension(intervalMs) {
    if (!_mainWatchdogSelfSlots) return null;
    const lastTickAt = Number(Atomics.load(_mainWatchdogSelfSlots, 0));
    if (!(lastTickAt > 0)) return null;
    return {
      lastTickAt,
      suspendedFrom: Number(Atomics.load(_mainWatchdogSelfSlots, 1)),
      suspendedTo: Number(Atomics.load(_mainWatchdogSelfSlots, 2)),
      intervalMs,
    };
  }

  function runLagTick(lagIntervalMs) {
    const sessions = getSessions();
    const mainDbCensus = getMainDbCensus();
    const serverBootId = getServerBootId();
    const now = Date.now();
    const delta = now - _lagCheckLast;
    _lagCheckLast = now;
    let currentEvidence = _lagEvidenceBaseline;
    try { currentEvidence = mainloopReporting.captureEventLoopEvidenceBaseline(); } catch { /* expected: evidence collection must never break the detector */ }
    const _mainThreadCpuDeltaMs = Math.max(0,
      Number(currentEvidence.mainThreadCpuMicros || 0) - Number(_lagEvidenceBaseline.mainThreadCpuMicros || 0)) / 1000;
    const _processCpuDeltaMs = Math.max(0,
      Number(currentEvidence.processCpuMicros || 0) - Number(_lagEvidenceBaseline.processCpuMicros || 0)) / 1000;
    const blockedMs = perfTracker.eventLoopBlockMs(delta, lagIntervalMs);
    const _mainThreadCpuFrac = blockedMs > 0 ? (_mainThreadCpuDeltaMs / blockedMs) : 0;
    const _processCpuFrac = blockedMs > 0 ? (_processCpuDeltaMs / blockedMs) : 0;
    const _idleDuringGap = _processCpuFrac < 0.5;
    const _recentSyncEvidence = mainloopReporting.findRecentSynchronousBlockEvidence(blockedMs, { blockEndMs: now });
    const _attributionState = perfTracker.getAttributionState();
    const _activeAsyncOperation = _attributionState.activeAsyncOperation;
    const _activeSyncSegment = _attributionState.activeSyncSegment;
    const _activeSyncEvidence = _recentSyncEvidence || (_activeSyncSegment
      ? { name: _activeSyncSegment.name, dur: Math.max(0, now - _activeSyncSegment.start), start: _activeSyncSegment.start, end: now }
      : null);
    const _attributedOp = _recentSyncEvidence
      ? { name: _recentSyncEvidence.name, start: _recentSyncEvidence.start, active: false, exactOverlap: true }
      : _activeSyncSegment;
    // Name a block that has NO sync span from the async-local store of
    // the op that was running (perf-tracker's getAttributionState reads the same ALS store its
    // wrap() sets). `_activeAsyncOperation` is that store's {name,start}; when it is set the block
    // is `async-op`, and only a truly unattributed block stays `(unknown)`.
    const _asyncOpName = _activeAsyncOperation?.name ? String(_activeAsyncOperation.name) : '';
    const threshold = _attributedOp ? _lagThreshold : _unknownLagThreshold;
    const name = _attributedOp ? _attributedOp.name : (_asyncOpName || '(unknown)');
    // The watchdog worker's own measured suspension, read from shared memory.
    // It is the only in-process observer that is frozen by a suspension but not by a
    // main-thread block, so whenever it has ticked we decide sleep-vs-freeze from it and
    // never from CPU or timed work. Absent (CTM_MAIN_WATCHDOG=0, or no tick yet) the legacy
    // rule below applies unchanged.
    //
    // Read it BEFORE the evidence build so the suspension is available as an
    // input to the classifier — the ladder labels a mostly-suspended block `process-suspended`
    // instead of the inferential `off-cpu`/`main_descheduled`.
    const _watchdog = _readWatchdogSuspension(lagIntervalMs);
    const _suspendedMs = _watchdog
      ? Math.max(0, Math.min(_watchdog.suspendedTo, now) - Math.max(_watchdog.suspendedFrom, now - blockedMs))
      : 0;
    let _blockEvidence = null;
    try {
      if (blockedMs >= 200) {
        _blockEvidence = mainloopReporting.buildEventLoopBlockEvidence(
          _lagEvidenceBaseline,
          currentEvidence,
          {
            blockedMs,
            mainThreadCpuDeltaMs: _mainThreadCpuDeltaMs,
            processCpuDeltaMs: _processCpuDeltaMs,
            activeSyncEvidence: _activeSyncEvidence,
            suspendedMs: _suspendedMs,
          },
        );
      }
      _lagEvidenceBaseline = currentEvidence;
    } catch { /* expected: evidence collection must never break the detector */ }
    const _suspectedSleep = perfTracker.isSuspectedSleepBlock(blockedMs, {
      idleDuringGap: _idleDuringGap,
      recentSyncEvidence: _recentSyncEvidence,
      // Exact timed blocking work inside the gap: a suspended process cannot run syscalls,
      // so this is what stops our own blocking calls being filed as machine sleep.
      evidence: _blockEvidence,
      watchdog: _watchdog || undefined,
      gapStartMs: now - blockedMs,
    });
    let lagSample = null;
    try {
      lagSample = perfTracker.recordEventLoopLagSample(name, delta, {
        intervalMs: lagIntervalMs,
        recordThresholdMs: 200,
        reportThresholdMs: threshold,
        suspectedSleep: _suspectedSleep,
        evidence: _blockEvidence,
      });
    } catch { /* expected: must never break the detector */ }
    let eventLoopIncident = null;
    if (lagSample?.recorded && !_suspectedSleep) {
      try {
        const ctmReadPool = getCtmReadPool();
        const ctmWorktreeWorker = getCtmWorktreeWorker();
        const ctmDbWorker = getCtmDbWorker();
        eventLoopIncident = eventLoopIncidents.record({
          serverBootId,
          startedAt: now - blockedMs,
          endedAt: now,
          blockedMs,
          op: name,
          cpuDeltaMs: _mainThreadCpuDeltaMs,
          cpuFraction: _mainThreadCpuFrac,
          mainThreadCpuDeltaMs: _mainThreadCpuDeltaMs,
          mainThreadCpuFraction: _mainThreadCpuFrac,
          processCpuDeltaMs: _processCpuDeltaMs,
          processCpuFraction: _processCpuFrac,
          idleDuringGap: _mainThreadCpuFrac < 0.5,
          loadPerCore: perfTracker.loadPerCore(),
          attribution: _activeSyncEvidence ? 'active-sync-span' : (_asyncOpName ? 'async-op' : (_blockEvidence?.signal || 'unknown')),
          activeAsyncOperation: _activeAsyncOperation?.name || '',
          activeSyncSegment: _activeSyncEvidence?.name || '',
          evidence: {
            ...(_blockEvidence || {}),
            activeAsyncOperation: _activeAsyncOperation?.name || '',
            activeSyncSegment: _activeSyncEvidence?.name || '',
            recentMainDbOps: mainDbCensus.getRecentOps({ limit: 12 }),
            // The measured suspension overlap — the deciding number of the sleep
            // verdict, which used to be dropped before the incident was stored.
            suspendedMs: _suspendedMs,
          },
          processLanes: {
            readPool: ctmReadPool?.getStatus?.() || null,
            worktreeWorker: ctmWorktreeWorker?.getStatus?.() || null,
            dbOwner: ctmDbWorker?.getStatus?.() || null,
          },
        });
      } catch { /* expected: correlation storage must never break the detector */ }
    }
    if (lagSample && (lagSample.recorded || lagSample.shouldReport)) {
      const opDur = _attributedOp ? (now - _attributedOp.start) : 0;
      let profileSuffix = '';
      try {
        profileSuffix = perfTracker.eventLoopLagProfileSuffix({
          activeProfilePath: _cpuProfileSession ? _cpuProfileOutputPath : '',
          op: _attributedOp,
          idleDuringGap: _idleDuringGap,
          blockedMs,
        });
      } catch { /* expected: profiling diagnostics must never break the detector */ }
      if (_suspectedSleep) {
        try { onSuspectedSleep(now); } catch { /* expected: sleep-grace bookkeeping must never break the detector */ }
        if (perfTracker.perfLogsEnabled()) {
          // State what was measured. "idle ⇒ suspended" was an inference printed as a
          // finding, and it is the reason four 56-93s restart freezes read as machine
          // sleep while a sibling process logged straight through them.
          const _ev = _blockEvidence || {};
          console.warn(`[suspected-sleep] ${blockedMs}ms wall-clock gap, processCpu=${Math.round(_processCpuDeltaMs)}ms (${(_processCpuFrac * 100).toFixed(0)}%) syncIoMs=${Math.round(Number(_ev.syncIoMsDelta) || 0)} mainDbMs=${Math.round(Number(_ev.mainDbMsDelta) || 0)} offCpuUnexplainedMs=${Math.round(Number(_ev.offCpuUnexplainedMs) || blockedMs)} suspendedMs=${Math.round(_suspendedMs)} — ${_watchdog ? 'the watchdog worker measured a suspension covering this window, so it reads as suspension rather than a freeze' : 'no timed blocking work in the window, so this reads as suspension rather than a freeze'}`);
        }
        return;
      }
      if (blockedMs >= perfTracker.SLEEP_BLOCK_MS) {
        const reason = _recentSyncEvidence
          ? `sync=${_recentSyncEvidence.name}:${Math.round(_recentSyncEvidence.dur)}ms covers gap`
          : `main=${(_mainThreadCpuFrac * 100).toFixed(0)}% process=${(_processCpuFrac * 100).toFixed(0)}% CPU`;
        console.warn(`[freeze-long] ${blockedMs}ms event-loop block — active op: ${name} — mainCpu=${Math.round(_mainThreadCpuDeltaMs)}ms processCpu=${Math.round(_processCpuDeltaMs)}ms (${reason}, NOT a suspension) sessions=${sessions.size} incident=${eventLoopIncident?.id || 'none'}${profileSuffix}`);
        return;
      }
      if (blockedMs >= 2000) {
        try {
          const signal = _blockEvidence?.signal || 'uncaptured';
          const event = _attributedOp ? 'eventloop-block-named' : 'eventloop-block-unattributed';
          mainloopDiagLogger.maybeLog(event, { op: name, ms: blockedMs, signal });
        } catch { /* expected: diagnostic logging must never break the detector */ }
      }
      if (!lagSample.shouldReport) return;
      if (perfTracker.shouldLogPerf(blockedMs)) {
        let ctx = '';
        try {
          const busyNow = dbModule.getWriteLockStats().busy || 0;
          const busyDelta = Math.max(0, busyNow - _lagLastBusy);
          _lagLastBusy = busyNow;
          let loadCtx = '';
          const lpc = perfTracker.loadPerCore();
          if (lpc !== null) loadCtx = ` load=${lpc.toFixed(1)}x/core${lpc >= 2 ? ' OVERSUBSCRIBED' : ''}`;
          ctx = ` sessions=${sessions.size} lockBusyΔ=${busyDelta} mainCpu=${(_mainThreadCpuFrac * 100).toFixed(0)}% processCpu=${(_processCpuFrac * 100).toFixed(0)}%${loadCtx}`;
        } catch { /* expected: stats read must never break the detector */ }
        let trail = '';
        try {
          const { top } = perfTracker.getRecentSpans({ maxAgeMs: Math.max(3000, blockedMs + 1000), limit: 6 });
          if (top.length) trail = ` recent=[${top.map((s) => `${s.name}:${s.ms}ms`).join(', ')}]`;
        } catch { /* expected: trail must never break the detector */ }
        let evidence = '';
        try {
          const latest = _blockEvidence || perfTracker.getEventLoopStats().recentBlocks[0]?.evidence;
          if (latest) {
            evidence = ` attribution={signal:${latest.signal || 'uncaptured'},mainCpuPct:${latest.mainThreadCpuPct ?? 'na'},processCpuPct:${latest.processCpuPct ?? 'na'},gcMs:${latest.gcMsDelta ?? 'na'},majorFaults:${latest.majorPageFaultDelta ?? 'na'},minorFaults:${latest.minorPageFaultDelta ?? 'na'},involCtx:${latest.involuntaryContextSwitchDelta ?? 'na'},syncIoMs:${latest.syncIoMsDelta ?? 'na'},syncIoCalls:${latest.syncIoCallsDelta ?? 'na'},syncIoPct:${latest.syncIoPct ?? 'na'},mainDbMs:${latest.mainDbMsDelta ?? 'na'},offCpuMs:${latest.offCpuMs ?? 'na'},offCpuUnexplainedMs:${latest.offCpuUnexplainedMs ?? 'na'},freePagesPct:${latest.freePagesPct ?? 'na'},sync:${latest.syncSpan?.name || 'none'},overlapMs:${latest.syncSpan?.overlapMs ?? 'na'},owner:${latest.syncSpan?.owner || 'none'},sql:${latest.syncSpan?.sqlFingerprint || 'none'}} memory={rssMB:${Math.round(latest.rssBytes / 1048576)},heapMB:${Math.round(latest.heapUsedBytes / 1048576)},externalMB:${Math.round(latest.externalBytes / 1048576)},arrayBuffersMB:${Math.round(latest.arrayBuffersBytes / 1048576)},rssDeltaMB:${Math.round((latest.rssDeltaBytes || 0) / 1048576)}}`;
          }
        } catch { /* expected: evidence formatting must never break the detector */ }
        console.warn(`[perf-lag] Event loop blocked ${blockedMs}ms — active op: ${name} (${opDur}ms) incident=${eventLoopIncident?.id || 'none'}${ctx}${trail}${evidence}${profileSuffix}`);
      }
    }
  }

  // ---------------------------------------------------------------------------------------
  // Main watchdog — the SharedArrayBuffer heartbeat + worker-thread stall detector. Its
  // setInterval (`stamp`) is now the ONE main-thread liveness timer in this whole path: every
  // fire both stamps the heartbeat (cheap, unchanged) and runs the lag tick above.
  // ---------------------------------------------------------------------------------------
  let _mainWatchdog = null;
  let _mainWatchdogTimer = null;
  // The worker's latest MEASURED stall-span ring, straight off its `stall-spans`
  // message. Null until startMainWatchdog() allocates the worker, so a caller can tell "no
  // watchdog" (fall back to the incident store) from "watchdog up, nothing measured" (0).
  let _mainWatchdogSpans = null;
  const _mainWatchdogState = {
    enabled: false,
    startedAt: 0,
    lastHeartbeatAt: 0,
    lastStallAt: 0,
    lastStallMs: 0,
    records: 0,
    logPath: '',
    error: '',
  };

  function _cpuUsageMs() {
    const usage = process.cpuUsage();
    return Math.round((usage.user + usage.system) / 1000);
  }

  // A reader for the watchdog thread's measured stall spans, in the shape
  // lib/relay-box-meta.js's `mainLoopBlockedMs` reads (`blockedMsWithin(start, end)` sums only the
  // overlap of each measured span with the window). Null when no watchdog is running, so the box
  // meta falls back to the incident store rather than reporting a false 0.
  function stallSpans() {
    if (!_mainWatchdog || !_mainWatchdogState.enabled) return null;
    return {
      blockedMsWithin: (startMs, endMs) => blockedMsWithin(_mainWatchdogSpans || [], startMs, endMs),
      count: () => (_mainWatchdogSpans ? _mainWatchdogSpans.length : 0),
    };
  }

  function startMainWatchdog() {
    if (env.CTM_MAIN_WATCHDOG === '0' || _mainWatchdog) return;
    const heartbeatMs = Math.max(25, Number(env.CTM_MAIN_WATCHDOG_HEARTBEAT_MS || 50));
    try {
      const { Worker } = require('node:worker_threads');
      // 32 bytes / 4 BigInt64 slots. Slots [0]/[1] are the heartbeat as
      // before; [2]/[3] carry the op stamp — slot 2 the op's start (ms), slot 3 its interned code —
      // which lib/perf-tracker.js writes at span entry (setWatchdogOpStamp, wired below) and the
      // worker reads while this thread is wedged, naming the op from its opTable.
      const shared = new SharedArrayBuffer(32);
      const heartbeat = new BigInt64Array(shared);
      // The worker's measured suspension, 3 BigInt64 slots — see
      // _readWatchdogSuspension above. Allocated even when nothing reads it: it is the
      // worker's only write path and its cost is three stores per tick.
      const selfShared = new SharedArrayBuffer(24);
      _mainWatchdogSelfSlots = new BigInt64Array(selfShared);
      const stamp = () => {
        const now = Date.now();
        Atomics.store(heartbeat, 0, BigInt(now));
        Atomics.store(heartbeat, 1, BigInt(_cpuUsageMs()));
        _mainWatchdogState.lastHeartbeatAt = now;
        try { runLagTick(heartbeatMs); } catch { /* expected: the lag tick must never break the heartbeat */ }
      };
      stamp();
      // Only the primary instance writes the shared ~/.memda/logs; a dev or test
      // instance keeps its JSONL under its own data directory, and the row names which it was.
      const instance = stallInstance(env);
      const port = stallPort(env);
      const logPath = stallLogPath({ instance, dataDir, logDir });
      _mainWatchdog = new Worker(watchdogWorkerPath, workerOptions('mainWatchdog', {
        workerData: {
          shared,
          pid: process.pid,
          role: strFlag('CTM_PROCESS_ROLE', 'ctm-server'),
          intervalMs: heartbeatMs,
          thresholdMs: Math.max(100, Number(env.CTM_MAIN_WATCHDOG_THRESHOLD_MS || 500)),
          // The row threshold is 200 ms (floor 100), independent of the
          // 500 ms console/stall-file latch above. This is the change that makes the 200-2000 ms
          // band — 100 % of which was dropped before — reach the database.
          recordMs: Math.max(100, Number(env.CTM_MAIN_WATCHDOG_RECORD_MS || 200)),
          // While the row window is open on Linux the worker samples the main
          // thread's blocked syscall (+ wchan, state, fd target) into linux.waits. ON unless '0',
          // read beside the other CTM_MAIN_WATCHDOG_* knobs.
          waitSamples: env.CTM_MAIN_WATCHDOG_WAIT_SAMPLES !== '0',
          logPath,
          instance,
          port,
          rowsPerHour: Math.max(1, Number(env.CTM_MAINLOOP_STALL_ROWS_PER_HOUR) || DEFAULT_ROWS_PER_HOUR),
          selfShared,
          // The worker may take ONE native stack sample of this pid while the
          // main heartbeat is stale, into CTM_DATA_DIR. lib/host-self-truth-watchdog.js
          // deliberately passes none, so session-host processes are never sampled.
          nativeSample: { dir: dataDir },
          // No static opTable is passed. The session host can pass one because
          // its ops come from a fixed vocabulary (lib/headless-term-service's `setOpStampBuffer`,
          // the table at lib/host-self-truth-watchdog.js:30); this server's ops are the DYNAMIC
          // names lib/perf-tracker.js's wrap()/runSyncProbed() produce (`broadcast:buildPayloads`,
          // `readPool:postMessage:<op>`, ...), so no table known at spawn time could resolve them.
          // Instead the worker grows its table from `op-name` messages: perf-tracker interns each
          // name to a code on first sight and posts `{ type: 'op-name', code, name }` (wired just
          // below via setWatchdogOpStamp), and writes that code into slots [2]/[3] at span entry.
          // Until a wrapped op runs the row's `op` is '' (the worker's readOpStamp reports 'none').
        },
      }));
      // Hand perf-tracker the SAME buffer the worker reads, plus the poster that tells the
      // worker each interned name. Guarded because tests inject a partial perfTracker double; the
      // poster is defensive because a wrapped call must never be broken by a dead watchdog.
      if (perfTracker && typeof perfTracker.setWatchdogOpStamp === 'function') {
        perfTracker.setWatchdogOpStamp(shared, (code, name) => {
          try {
            _mainWatchdog.postMessage({ type: 'op-name', code, name });
          } catch { /* expected: op naming is diagnostic-only and must never break the wrapped call */ }
        });
      }
      _mainWatchdogState.enabled = true;
      _mainWatchdogState.startedAt = Date.now();
      _mainWatchdogState.logPath = logPath;
      // The worker is live: from here the span source EXISTS (empty until it measures one), so
      // stallSpans() returns a real reader and the box meta reports 0 rather than falling back.
      _mainWatchdogSpans = [];
      _mainWatchdog.on('message', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'stall-record') _mainWatchdogState.records += 1;
        // The worker's measured-span ring, on the SAME channel as its stall rows.
        if (msg.type === 'stall-spans') {
          _mainWatchdogSpans = Array.isArray(msg.spans) ? msg.spans : [];
        }
        // The row is persisted as a host-scoped diagnostic, the SAME
        // `__host__` home the threadpool snapshot uses (server/parts/01-ws-outbound.js:719) —
        // so a stall in a minute nobody typed into is still on disk. It is written
        // HERE, on the main thread's message path, never on the watchdog thread: dbModule is a
        // main-process DB handle, and this handler runs at stall end, when the loop is free.
        // Session-host processes write JSONL only (lib/host-self-truth-watchdog.js passes no db).
        if (msg.type === 'stall-row' && msg.row) {
          try {
            if (typeof dbModule?.addSessionDiagnostic === 'function') {
              // The owner-backed write may return a promise: route its rejection to the same log.
              Promise.resolve(dbModule.addSessionDiagnostic('__host__', 'mainloop-stall', msg.row))
                .catch((err) => console.error('[main-stall] row persist failed:', err && err.message));
            }
          } catch (e) {
            /* expected: a diagnostics write must never break the watchdog message path */
            console.error('[main-stall] row persist failed:', e && e.message);
          }
        }
        // The worker took the native sample while the stall was still open.
        if (msg.type === 'native-sample') {
          console.warn(`[main-stall] native sample pid=${process.pid} gapMs=${msg.gapMs} file=${msg.file}`);
        }
        if (msg.type === 'stall-end') {
          _mainWatchdogState.lastStallAt = Date.now();
          _mainWatchdogState.lastStallMs = Number(msg.durationMs || 0);
        }
      });
      _mainWatchdog.on('error', (err) => {
        _mainWatchdogState.error = err && err.message ? err.message : String(err || 'watchdog error');
      });
      if (typeof _mainWatchdog.unref === 'function') _mainWatchdog.unref();
      // This is the ONE main-thread liveness setInterval in the whole mainloop
      // observability path — it replaced what used to be TWO independent
      // intervals (this heartbeat + the event-loop lag detector's own). The invariant expresses
      // that consolidation directly: startMainWatchdog() must never be entered twice while a
      // timer is already live.
      invariant(!_mainWatchdogTimer, 'mainloop-observability: startMainWatchdog must not create a second heartbeat interval', { alreadyRunning: !!_mainWatchdogTimer });
      _mainWatchdogTimer = setInterval(stamp, heartbeatMs);
      if (_mainWatchdogTimer.unref) _mainWatchdogTimer.unref();
    } catch (e) {
      _mainWatchdogState.enabled = false;
      _mainWatchdogState.error = e.message;
    }
  }

  function mainWatchdogSnapshot() {
    return { ..._mainWatchdogState, now: Date.now() };
  }

  return {
    startMainWatchdog,
    mainWatchdogSnapshot,
    // The measured-stall-span reader for lib/relay-box-meta.js, or null when no
    // watchdog is running (see stallSpans above).
    stallSpans,
    toggleCpuProfile,
    maybeStartBootProfile,
    warmCpuInspectorSession,
    // Test-only seam (tests/cpu-profile-persistent-inspector.test.js — the persistent-
    // inspector-session behavior). Not part of the runtime wiring contract server.js uses.
    _test: {
      startCpuProfile: _startCpuProfile,
      stopCpuProfile: _stopCpuProfile,
      cpuProfileState: () => ({ capturing: !!_cpuProfileSession, hasInspector: !!_cpuInspectorSession }),
      // Drives the lag tick without a live watchdog worker / interval — the tick is
      // otherwise only reachable from stamp().
      runLagTick,
      // The worker's shared suspension slots, once startMainWatchdog() allocated them.
      watchdogSelfSlots: () => _mainWatchdogSelfSlots,
    },
  };
}

module.exports = { createMainloopObservability };
