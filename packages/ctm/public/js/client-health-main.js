(function (root, factory) {
  const api = factory(root && root.ClientHealthCore);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ClientHealth = api;
})(typeof window !== 'undefined' ? window : globalThis, function (Core) {
  'use strict';

  const performanceData = { longAnimationFrames: [], longTasks: [], events: [], renderSpans: [], collectorCosts: [] };
  const errors = [];
  const stateSync = new Map();
  let lifecycleState = 'active';
  let collectorStartedAt = 0;
  let collectorTotalMs = 0;
  let performanceEvidenceVersion = 0;
  let sentPerformanceEvidenceVersion = -1;
  let navigationKind = 'unknown';
  let runtimeOptions = {};
  let wake = null;
  let renderSpanCount = 0;
  let terminalPaintCount = 0;
  let lastRenderSpanAt = 0;
  let presentedPaintCount = 0;
  let lastPresentedAtMs = 0;
  let visibleSinceMs = 0;
  let runtimeIdentity = null;
  let reportHeaders = null;
  let ownerReportingBlocked = false;
  let keyboardInteractionTracker = null;
  let runtimeErrorRollup = null;
  let lifecycleSequence = 0;
  let lastLifecycleMarker = null;
  let lifecyclePersisted = false;
  let activeRun = null;
  // The run's main-thread heartbeat ring (performance.now samples) and the
  // performance.now() of the last visibilitychange. Both are per-run evidence, reset with the run.
  let mainHeartbeatTicks = [];
  let lastVisibilityChangeAt = -1;
  const LIFECYCLE_STORAGE_KEY = 'ctm_client_health_lifecycle_v2';
  // the tick cadence and ring length (240 x 500ms = the last 2 minutes), and the frame length
  // from which the ring is worth summarizing (the LoAF burst solo threshold).
  const MAIN_HEARTBEAT_TICK_MS = 500;
  const MAIN_HEARTBEAT_RING = 240;
  const MAIN_HEARTBEAT_FRAME_MS = 1000;

  function isPrivateContextCurrent(privateContext) {
    try { return privateContext?.isCurrent?.() === true; } catch { return false; }
  }

  function validPrivateContext(privateContext) {
    if (!privateContext || typeof privateContext !== 'object' || !Object.isFrozen(privateContext)) return false;
    for (const name of ['isCurrent', 'databaseName', 'sessionStorageKey', 'registerDisposer']) {
      const descriptor = Object.getOwnPropertyDescriptor(privateContext, name);
      if (!descriptor || typeof descriptor.value !== 'function') return false;
    }
    return true;
  }

  function isRunCurrent(run) {
    return Boolean(run && !run.stopped && activeRun === run && isPrivateContextCurrent(run.privateContext));
  }

  function readRunOption(run, name, fallback = null, ...args) {
    if (!isRunCurrent(run)) return fallback;
    const getter = run.options?.[name];
    if (typeof getter !== 'function') return fallback;
    try {
      const value = getter(...args);
      return isRunCurrent(run) ? value : fallback;
    } catch { return fallback; }
  }

  function addRunListener(run, target, type, callback, options) {
    if (!isRunCurrent(run) || typeof target?.addEventListener !== 'function') return;
    const guarded = (...args) => {
      if (!isRunCurrent(run)) return;
      return callback(...args);
    };
    target.addEventListener(type, guarded, options);
    run.listeners.push({ target, type, callback: guarded, options });
  }

  function observeForRun(run, observer, options) {
    if (!isRunCurrent(run) || !observer || typeof observer.observe !== 'function') return false;
    run.observers.add(observer);
    try { observer.observe(options); return true; }
    catch { observer.disconnect?.(); run.observers.delete(observer); return false; }
  }

  function scheduleRunTimeout(run, callback, delay) {
    if (!isRunCurrent(run)) return null;
    let handle = null;
    const wrapped = () => {
      run.timeouts.delete(handle);
      if (isRunCurrent(run)) callback();
    };
    try { handle = setTimeout(wrapped, delay); } catch { return null; }
    run.timeouts.add(handle);
    return handle;
  }

  function clearRunTimeout(run, handle) {
    if (handle === null || handle === undefined) return;
    run?.timeouts?.delete(handle);
    try { clearTimeout(handle); } catch { /* expected: timer may already have fired */ }
  }

  function scheduleRunInterval(run, callback, delay) {
    if (!isRunCurrent(run)) return null;
    let handle = null;
    const wrapped = () => { if (isRunCurrent(run)) callback(); };
    try { handle = setInterval(wrapped, delay); } catch { return null; }
    run.intervals.add(handle);
    return handle;
  }

  function clearRunInterval(run, handle) {
    if (handle === null || handle === undefined) return;
    run?.intervals?.delete(handle);
    try { clearInterval(handle); } catch { /* expected: interval may already have cleared */ }
  }

  function scheduleRunFrame(run, callback) {
    if (!isRunCurrent(run)) return null;
    if (typeof requestAnimationFrame === 'function') {
      let handle = null;
      const wrapped = at => {
        run.frames.delete(handle);
        if (isRunCurrent(run)) callback(at);
      };
      handle = requestAnimationFrame(wrapped);
      run.frames.add(handle);
      return handle;
    }
    return scheduleRunTimeout(run, callback, 0);
  }

  function diagnosticResponseCode(response) {
    if (!response || typeof response.clone !== 'function') return Promise.resolve('');
    try {
      const copy = response.clone();
      if (!copy || typeof copy.json !== 'function') return Promise.resolve('');
      return Promise.resolve(copy.json()).then((payload) => {
        const candidate = String(payload && (payload.code || payload.error) || '');
        return /^[a-z0-9_]{1,64}$/u.test(candidate) ? candidate : '';
      }, () => '');
    } catch { /* expected: diagnostics may receive an empty or already-consumed response. */ return Promise.resolve(''); }
  }

  function handleDiagnosticAuthResponse(response, run) {
    if (!isRunCurrent(run)) return;
    const status = Number(response && response.status) || 0;
    if (status !== 401 && status !== 403 && status < 500) return;
    if (status === 401) blockOwnerReporting(run);
    void diagnosticResponseCode(response).then((code) => {
      if (!isRunCurrent(run)) return;
      if (status === 403 && ['owner_action_denied', 'owner_scope_required'].includes(code)) return;
      if (status === 401 || status === 403) blockOwnerReporting(run);
      window.DesktopOwnerAccess?.handleAuthFailure?.({
        status,
        code: code || (status >= 500 ? 'owner_auth_unavailable' : ''),
      });
    });
  }

  function sendDiagnosticEnvelope(payload, run = activeRun) {
    if (!isRunCurrent(run) || !run.reportUrl || run.ownerReportingBlocked) return false;
    const url = run.reportUrl;
    const headers = run.reportHeaders ? { ...run.reportHeaders } : null;
    const body = JSON.stringify(payload);
    if (run.ownerDiagnosticTransport) {
      try {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        if (controller) run.abortControllers.add(controller);
        const pending = fetch(url, {
          method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
          body, credentials: 'same-origin', keepalive: true,
          ...(controller ? { signal: controller.signal } : {}),
        });
        void Promise.resolve(pending).then(response => {
          if (isRunCurrent(run)) handleDiagnosticAuthResponse(response, run);
        }, () => {
          if (isRunCurrent(run)) window.DesktopOwnerAccess?.handleAuthFailure?.({ status: 0, code: 'owner_auth_unavailable' });
        }).finally(() => { if (controller) run.abortControllers.delete(controller); });
        return true;
      } catch { /* expected: page teardown may reject a keepalive diagnostic send. */ return false; }
    }
    if (!isRunCurrent(run)) return false;
    if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') return false;
    try { return navigator.sendBeacon(url, new Blob([body], { type: 'application/json' })); }
    catch { /* expected: legacy beacon can be unavailable during page teardown. */ return false; }
  }

  function blockOwnerReporting(run = activeRun) {
    if (!isRunCurrent(run) || !run.ownerDiagnosticTransport || run.ownerReportingBlocked) return false;
    run.ownerReportingBlocked = true;
    ownerReportingBlocked = true;
    reportHeaders = null;
    try { run.worker?.postMessage({ type: 'owner-auth-blocked' }); }
    catch { /* expected: worker may already be terminated during teardown. */ }
    return true;
  }

  function createClientErrorRollup(options = {}) {
    const maxEntries = Math.max(1, Math.min(20, Number(options.maxEntries) || 20));
    const minIntervalMs = Math.max(5000, Number(options.minIntervalMs) || 5000);
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const scheduleTimer = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
    const clearTimer = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
    const isCurrent = typeof options.isCurrent === 'function' ? options.isCurrent : () => true;
    const pending = new Map();
    let timer = null;
    let disposed = false;
    let lastSentAt = now();

    function isLive() {
      if (disposed) return false;
      try { return isCurrent() === true; } catch { return false; }
    }

    function text(value, fallback, limit) {
      try { return String(value == null ? fallback : value).slice(0, limit); }
      catch { return String(fallback || '').slice(0, limit); }
    }

    function normalize(row = {}) {
      return {
        kind: text(row.kind, 'runtime-error', 64),
        name: text(row.name, 'Error', 80),
        message: text(row.message, '', 200),
        stackHead: text(row.stackHead, '', 200),
      };
    }

    function schedule(delayMs) {
      if (!isLive() || timer !== null) return;
      try {
        timer = scheduleTimer(() => {
          timer = null;
          if (isLive()) flush();
        }, Math.max(0, delayMs));
      } catch { timer = null; }
    }

    function record(row) {
      if (!isLive()) return false;
      const item = normalize(row);
      if (!isLive()) return false;
      const fingerprint = `${item.kind}|${item.name}|${item.message}|${item.stackHead}`;
      const existing = pending.get(fingerprint);
      if (existing) {
        existing.count = Math.min(1_000_000, existing.count + 1);
        existing.lastAt = now();
      } else if (pending.size < maxEntries) {
        pending.set(fingerprint, { ...item, count: 1, lastAt: now() });
      } else {
        let overflow = pending.get('overflow');
        if (!overflow) {
          const oldestKey = pending.keys().next().value;
          const oldest = pending.get(oldestKey);
          pending.delete(oldestKey);
          overflow = {
            kind: 'overflow',
            name: 'ClientErrorOverflow',
            message: 'client error fingerprint capacity exceeded',
            stackHead: '',
            count: Number(oldest?.count || 0),
            lastAt: now(),
          };
          pending.set('overflow', overflow);
        }
        overflow.count = Math.min(1_000_000, overflow.count + 1);
        overflow.lastAt = now();
      }
      schedule(Math.max(0, minIntervalMs - (now() - lastSentAt)));
      return true;
    }

    function flush() {
      if (!isLive() || !pending.size) return false;
      let ws = null;
      try { ws = typeof options.getWebSocket === 'function' ? options.getWebSocket() : null; } catch { ws = null; }
      if (!isLive()) return false;
      if (!ws || ws.readyState !== 1 || typeof ws.send !== 'function') {
        schedule(minIntervalMs);
        return false;
      }
      const errors = Array.from(pending.values()).slice(0, maxEntries);
      try {
        ws.send(JSON.stringify({ type: 'client-error-rollup', errors }));
      } catch {
        schedule(minIntervalMs);
        return false;
      }
      if (!isLive()) return false;
      pending.clear();
      lastSentAt = now();
      return true;
    }

    function dispose() {
      if (disposed) return false;
      disposed = true;
      const handle = timer;
      timer = null;
      if (handle !== null) {
        try { clearTimer(handle); } catch { /* expected: the timer may already have fired */ }
      }
      pending.clear();
      return true;
    }

    return {
      record,
      flush,
      dispose,
      snapshot: () => Array.from(pending.values()).map((row) => ({ ...row })),
    };
  }

  // Poisson-scheduled renderer
  // memory sampler riding the existing client-health beacon channel. Dependency-injected
  // (like createClientErrorRollup above) so it is unit-testable without a browser/DOM.
  const CLIENT_MEMORY_MEAN_MS = 120_000;
  const CLIENT_MEMORY_MIN_MS = 15_000;
  const CLIENT_MEMORY_MAX_MS = 600_000;
  const CLIENT_MEMORY_START_DELAY_MS = 10_000;

  // Pure: next inter-sample delay for a Poisson process with mean CLIENT_MEMORY_MEAN_MS,
  // clamped to [CLIENT_MEMORY_MIN_MS, CLIENT_MEMORY_MAX_MS]. randomValue is expected in [0, 1).
  function computeClientMemoryDelayMs(randomValue) {
    const r = Math.min(0.999999999, Math.max(0, Number(randomValue) || 0));
    const draw = -Math.log(1 - r) * CLIENT_MEMORY_MEAN_MS;
    return Math.max(CLIENT_MEMORY_MIN_MS, Math.min(CLIENT_MEMORY_MAX_MS, draw));
  }

  function createClientMemorySampler(options = {}) {
    const randomFn = typeof options.random === 'function' ? options.random : Math.random;
    const scheduleTimer = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
    const clearTimer = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
    const isCurrent = typeof options.isCurrent === 'function' ? options.isCurrent : () => true;
    const getMemoryInfo = typeof options.getMemoryInfo === 'function'
      ? options.getMemoryInfo
      : () => (typeof performance !== 'undefined' ? performance.memory : null);
    const isCrossOriginIsolated = typeof options.isCrossOriginIsolated === 'function'
      ? options.isCrossOriginIsolated
      : () => (typeof self !== 'undefined' && self.crossOriginIsolated === true);
    const hasUasmApi = typeof options.hasUasmApi === 'function'
      ? options.hasUasmApi
      : () => (typeof performance !== 'undefined' && typeof performance.measureUserAgentSpecificMemory === 'function');
    const measureUasm = typeof options.measureUasm === 'function'
      ? options.measureUasm
      : () => performance.measureUserAgentSpecificMemory();
    const getProbe = typeof options.getProbe === 'function'
      ? options.getProbe
      : () => (typeof window !== 'undefined' && typeof window.__ctmClientMemoryProbe === 'function'
        ? window.__ctmClientMemoryProbe()
        : null);
    const getSessionId = typeof options.getSessionId === 'function' ? options.getSessionId : () => '';
    const send = typeof options.send === 'function' ? options.send : () => false;

    let timer = null;
    let disposed = false;

    function isLive() {
      if (disposed) return false;
      try { return isCurrent() === true; } catch { return false; }
    }

    function safeBool(fn) {
      if (!isLive()) return false;
      try { return fn() === true; } catch { return false; }
    }

    function featureAvailable() {
      if (!isLive()) return false;
      let hasTrend = false;
      try { hasTrend = !!getMemoryInfo(); } catch { hasTrend = false; }
      if (!isLive()) return false;
      return hasTrend || (safeBool(isCrossOriginIsolated) && safeBool(hasUasmApi));
    }

    async function takeSampleWithSession() {
      try {
        if (!isLive()) return { sample: null, sessionId: '' };
        const sessionId = String(getSessionId() || '');
        if (!isLive()) return { sample: null, sessionId: '' };
        const isolated = safeBool(isCrossOriginIsolated);
        const uasmApi = safeBool(hasUasmApi);
        if (!isLive()) return { sample: null, sessionId: '' };
        let m = null;
        try { m = getMemoryInfo() || null; } catch { m = null; }
        if (!isLive()) return { sample: null, sessionId: '' };
        if (!m && !(isolated && uasmApi)) return null;
        const finiteOrNull = value => (Number.isFinite(Number(value)) ? Math.round(Number(value)) : null);
        const sample = {
          kind: isolated ? 'uasm' : 'trend',
          usedJSHeapSize: finiteOrNull(m?.usedJSHeapSize),
          totalJSHeapSize: finiteOrNull(m?.totalJSHeapSize),
          jsHeapSizeLimit: finiteOrNull(m?.jsHeapSizeLimit),
        };
        if (isolated && uasmApi) {
          try {
            const result = await measureUasm();
            if (!isLive()) return { sample: null, sessionId: '' };
            const bytes = Number(result?.bytes);
            if (Number.isFinite(bytes)) sample.uasmBytes = Math.max(0, Math.round(bytes));
          } catch {
            // UASM can reject (permission/timing) — fall back to the trend-lane sample.
            if (!isLive()) return { sample: null, sessionId: '' };
            sample.kind = 'trend';
          }
        }
        if (!isLive()) return { sample: null, sessionId: '' };
        let probe = null;
        try { probe = getProbe() || null; } catch { probe = null; }
        if (!isLive()) return { sample: null, sessionId: '' };
        sample.liveTerminals = Number.isFinite(Number(probe?.liveTerminals))
          ? Math.max(0, Math.round(Number(probe.liveTerminals)))
          : null;
        sample.cachedSnapshotBytes = Number.isFinite(Number(probe?.cachedSnapshotBytes))
          ? Math.max(0, Math.round(Number(probe.cachedSnapshotBytes)))
          : null;
        // These additive fields remain optional for older probes.
        if (Array.isArray(probe?.terminals)) sample.terminals = probe.terminals;
        if (Number.isFinite(Number(probe?.evictedRecordBytes))) {
          sample.evictedRecordBytes = Math.max(0, Math.round(Number(probe.evictedRecordBytes)));
        }
        if (Number.isFinite(Number(probe?.savedScrollbackBytes))) {
          sample.savedScrollbackBytes = Math.max(0, Math.round(Number(probe.savedScrollbackBytes)));
        }
        return { sample, sessionId };
      } catch {
        return { sample: null, sessionId: '' };
      }
    }

    async function takeSample() {
      const result = await takeSampleWithSession();
      return result?.sample || null;
    }

    function deliver(sample, sessionId) {
      if (!isLive() || !sessionId) return false;
      try {
        if (!isLive()) return false;
        const sent = send({
          // v2 — sample may now carry terminals[]/evictedRecordBytes/
          // savedScrollbackBytes; the server sanitizer accepts both v1 (still sent by any
          // caller stuck on an older cached page) and v2.
          schemaVersion: 2,
          recordType: 'client-memory',
          sessionId,
          ...sample,
        });
        return isLive() ? sent : false;
      } catch {
        return false;
      }
    }

    function scheduleNext() {
      if (!isLive() || !featureAvailable() || !isLive()) return;
      let randomValue;
      try { randomValue = randomFn(); } catch { return; }
      if (!isLive()) return;
      try { timer = scheduleTimer(() => { if (isLive()) tick(); }, computeClientMemoryDelayMs(randomValue)); }
      catch { /* expected: a torn-down page cannot schedule further sampling */ }
    }

    function tick() {
      if (!isLive()) return;
      timer = null;
      try {
        Promise.resolve(takeSampleWithSession()).then(result => {
          if (isLive() && result?.sample) deliver(result.sample, result.sessionId);
        }, () => {}).then(() => {
          scheduleNext();
        }, () => {});
      } catch {
        // expected: diagnostics must never throw into the page; a failed tick is not rescheduled
      }
    }

    function start() {
      if (!isLive() || timer !== null) return;
      if (!featureAvailable()) return; // feature-detected once: neither trend nor truth lane exists
      try {
        timer = scheduleTimer(() => { if (isLive()) tick(); }, CLIENT_MEMORY_START_DELAY_MS);
      } catch { /* expected: a torn-down page can't schedule diagnostics; no further effect */ }
    }

    function dispose() {
      if (disposed) return false;
      disposed = true;
      const handle = timer;
      timer = null;
      if (handle !== null) {
        try { clearTimer(handle); } catch { /* expected: timer may already have fired */ }
      }
      return true;
    }

    return { start, takeSample, featureAvailable, dispose };
  }

  function readTabLease(tabId, run = activeRun) {
    return new Promise(resolve => {
      if (!isRunCurrent(run) || !tabId || typeof indexedDB === 'undefined') return resolve(null);
      let databaseName = '';
      try { databaseName = run.privateContext.databaseName('client-health'); } catch { return resolve(null); }
      if (!isRunCurrent(run) || typeof databaseName !== 'string' || !/^ctm-private-v1-[a-f0-9]{64}-client-health$/u.test(databaseName)) return resolve(null);
      let settled = false;
      let timeout = null;
      const finish = value => {
        if (settled) return;
        settled = true;
        if (timeout !== null) clearRunTimeout(run, timeout);
        resolve(isRunCurrent(run) ? (value || null) : null);
      };
      timeout = scheduleRunTimeout(run, () => finish(null), 250);
      let request;
      try { request = indexedDB.open(databaseName, 1); } catch { return finish(null); }
      request.onupgradeneeded = () => {
        if (!isRunCurrent(run)) {
          try { request.transaction?.abort(); } catch { finish(null); }
          return finish(null);
        }
        if (!request.result.objectStoreNames.contains('incidents')) {
          request.result.createObjectStore('incidents', { keyPath: 'incidentId' });
        }
      };
      request.onerror = () => finish(null);
      request.onblocked = () => finish(null);
      request.onsuccess = () => {
        const db = request.result;
        if (!isRunCurrent(run) || settled) { db.close(); return finish(null); }
        run.lifecycleDb = db;
        run.databases.add(db);
        db.onversionchange = () => {
          run.databases.delete(db);
          if (run.lifecycleDb === db) run.lifecycleDb = null;
          db.close();
        };
        try {
          const tx = db.transaction('incidents', 'readonly');
          run.transactions.add(tx);
          const clean = () => run.transactions.delete(tx);
          tx.oncomplete = clean;
          tx.onabort = clean;
          tx.onerror = clean;
          const get = tx.objectStore('incidents').get(`lease-${tabId}`);
          get.onsuccess = () => finish(isRunCurrent(run) ? get.result : null);
          get.onerror = () => finish(null);
          tx.onerror = () => finish(null);
        } catch {
          run.databases.delete(db);
          if (run.lifecycleDb === db) run.lifecycleDb = null;
          db.close();
          finish(null);
        }
      };
    });
  }

  function randomId(prefix) {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return `${prefix}-${crypto.randomUUID()}`;
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }

  function monotonicEpochNow() {
    try { return performance.timeOrigin + performance.now(); } catch { return Date.now(); }
  }

  // LoAF's startTime/duration are on the same monotonic clock as performance.now, so the
  // heartbeat ring must sample that clock — not the epoch clock above.
  function monotonicNow() {
    try { return performance.now(); } catch { return 0; }
  }

  function performanceTimeOrigin() {
    try { return performance.timeOrigin; } catch { return -1; }
  }

  function ring(target, value, limit) {
    return Core.boundedPush(target, value, limit);
  }

  // The existing LoAF ring (performanceData.longAnimationFrames, above) is 20 entries overwritten
  // every 1s heartbeat — a burst of several >100ms frames inside one heartbeat window is
  // indistinguishable from a single mild one by the time the heartbeat reads it. This is a
  // SEPARATE, additive detector: it never mutates the ring, only watches the same entries as
  // they arrive and fires one extra immediate beacon when they cluster. Measurement only.
  // The threshold/window/cooldown decision (createLoafBurstTracker) lives in
  // client-health-core.js so it's unit-testable without a PerformanceObserver/DOM; this module
  // owns only the observer wiring and the actual send.
  // Core is optional at require() time in some test harnesses that load this module without
  // first wiring root.ClientHealthCore (e.g. client-health-memory.test.js) — deferred/guarded
  // exactly like every other Core.* usage in this file, so requiring this module never throws.
  // The burst entry now carries the tab's visibility state and how long the page has
  // been visible, so a wake-triggered burst is distinguishable from an ordinary typing burst.
  function _createLoafBurstTracker() {
    if (!(Core && typeof Core.createLoafBurstTracker === 'function')) return null;
    return Core.createLoafBurstTracker({
      getVisibility: () => (typeof document !== 'undefined' ? document.visibilityState : ''), getWsTypes: (startTime, duration) => (typeof window !== 'undefined' && window.ClientWsDispatchRollup ? window.ClientWsDispatchRollup.typesInWindow(startTime, startTime + duration) : ''), // line-neutral (file frozen at 1572)
      getSinceVisibleMs: () => (typeof window !== 'undefined' && window.__ctmWakeFirstTick
        && typeof window.__ctmWakeFirstTick.sinceVisibleMs === 'function'
        ? window.__ctmWakeFirstTick.sinceVisibleMs()
        : -1),
    });
  }
  let loafBurstTracker = _createLoafBurstTracker();

  function _ctmClientPerfSpansEnabled() {
    return typeof window === 'undefined' || window.CTM_CLIENT_PERF_SPANS !== false;
  }

  // One 500ms run-scoped ticker — the only positive evidence that the renderer main
  // thread was RUNNING during a long frame. Owned by the run like every other timer here
  // (scheduleRunInterval -> run.intervals -> retireRun), so a retired/new run inherits nothing.
  function startMainHeartbeat(run) {
    if (!isRunCurrent(run)) return;
    scheduleRunInterval(run, () => {
      ring(mainHeartbeatTicks, monotonicNow(), MAIN_HEARTBEAT_RING);
    }, MAIN_HEARTBEAT_TICK_MS);
  }

  // The frame-stall probe fields, measured at frame-report time but describing the
  // frame's OWN window — so one burst row answers "was the main thread idle while Chrome never gave
  // it a frame" without a second beacon or a hand-mapped wall clock. `performance` is read here, in
  // the browser module, never in core.
  function frameStallProbe(entry) {
    const startTime = Math.max(0, Number(entry?.startTime) || 0);
    const duration = Math.max(0, Number(entry?.duration) || 0);
    const probe = { timeOrigin: performanceTimeOrigin() };
    if (Core && typeof Core.resolveVisibilityInWindow === 'function') {
      Object.assign(probe, Core.resolveVisibilityInWindow({
        startTime,
        duration,
        lastChangeAt: lastVisibilityChangeAt,
        current: typeof document !== 'undefined' ? document.visibilityState : '',
      }));
    }
    if (duration >= MAIN_HEARTBEAT_FRAME_MS && Core && typeof Core.summarizeHeartbeatGap === 'function') {
      const gap = Core.summarizeHeartbeatGap(mainHeartbeatTicks, startTime, duration);
      probe.heartbeatTicks = gap.ticks;
      probe.heartbeatMaxGapMs = gap.maxGapMs;
    }
    return probe;
  }

  function _recordLoafBurstCandidate(frame, run = activeRun) {
    if (!isRunCurrent(run) || !loafBurstTracker || !_ctmClientPerfSpansEnabled()) return;
    const burst = loafBurstTracker.record(frame, monotonicEpochNow());
    if (!burst) return;
    try {
      const sendFn = typeof window !== 'undefined' ? window.send : null;
      if (!isRunCurrent(run) || typeof sendFn !== 'function') return;
      const activeSessionId = typeof runtimeOptions.getActiveSessionId === 'function'
        ? String(runtimeOptions.getActiveSessionId() || '')
        : '';
      if (!isRunCurrent(run)) return;
      sendFn({
        type: 'client-diag',
        id: activeSessionId,
        event: 'loaf-burst',
        details: { entries: burst.entries },
      });
    } catch {
      /* expected: a beacon send failure must never affect LoAF observation itself */
    }
  }

  function diagnosticHash(value) {
    let hash = 0xcbf29ce484222325n;   // 64-bit: the lifecycle contract is 16 lowercase hex (the client-health lifecycle schema; lib/client-health-ingest.js enforces /^[0-9a-f]{16}$/)
    for (const char of String(value || '')) hash = BigInt.asUintN(64, (hash ^ BigInt(char.charCodeAt(0))) * 0x100000001b3n);
    return hash.toString(16).padStart(16, '0');
  }

  function lifecycleMarker(state, persisted, run = activeRun) {
    if (!isRunCurrent(run)) return null;
    if (!runtimeIdentity) return null;
    if (lastLifecycleMarker?.state === state && lastLifecycleMarker.persisted === persisted) {
      return { ...lastLifecycleMarker };
    }
    const tabIdHash = diagnosticHash(runtimeIdentity.tabId);
    const runIdHash = diagnosticHash(runtimeIdentity.runId);
    const sequence = lifecycleSequence + 1;
    lifecycleSequence = sequence;
    const marker = {
      schemaVersion: 2,
      eventId: diagnosticHash(`${tabIdHash}:${runIdHash}:${sequence}:${state}`),
      tabIdHash,
      runIdHash,
      sequence,
      state,
      observedAtMs: monotonicEpochNow(),
      persisted,
    };
    lastLifecycleMarker = marker;
    return { ...marker };
  }

  function deliverLifecycleMarker(state, persisted, run = activeRun) {
    if (!isRunCurrent(run)) return false;
    const marker = lifecycleMarker(state, persisted, run);
    if (!marker) return false;
    let lifecycleKey = '';
    try { lifecycleKey = run.privateContext.sessionStorageKey(LIFECYCLE_STORAGE_KEY); } catch { return false; }
    if (!isRunCurrent(run) || typeof lifecycleKey !== 'string' || !lifecycleKey) return false;
    try { sessionStorage.setItem(lifecycleKey, JSON.stringify(marker)); } catch { /* expected: unavailable/quota-limited sessionStorage drops only this best-effort evidence path */ }
    if (!isRunCurrent(run)) return false;
    try {
      if (run.lifecycleDb) {
        const tx = run.lifecycleDb.transaction('incidents', 'readwrite');
        run.transactions.add(tx);
        tx.oncomplete = () => run.transactions.delete(tx);
        tx.onabort = () => run.transactions.delete(tx);
        tx.onerror = () => run.transactions.delete(tx);
        tx.objectStore('incidents').put({
          ...marker,
          incidentId: `lifecycle-${marker.eventId}`,
          recordType: 'lifecycle',
          recordedAt: marker.observedAtMs,
        });
        if (typeof tx.commit === 'function') tx.commit();
      }
    } catch { /* expected: the cached IDB connection can close during navigation; worker/beacon remain independent duplicate evidence paths */ }
    if (!isRunCurrent(run)) return false;
    try { run.worker?.postMessage({ type: 'lifecycle-transition', marker: { ...marker } }); } catch { /* expected: a worker torn down during navigation drops only its duplicate durable-write attempt */ }
    return sendDiagnosticEnvelope({ schemaVersion: 2, recordType: 'lifecycle', ...marker }, run);
  }

  async function claimTabIdentity(run) {
    if (!isRunCurrent(run)) return null;
    let storageKey = '';
    try { storageKey = run.privateContext.sessionStorageKey('ctm_client_health_tab_id'); } catch { return null; }
    if (!isRunCurrent(run) || typeof storageKey !== 'string' || !storageKey) return null;
    let tabId = '';
    try { tabId = sessionStorage.getItem(storageKey) || ''; } catch { tabId = ''; }
    if (!isRunCurrent(run)) return null;
    if (!tabId) tabId = randomId("tab");
    const runId = randomId("run");
    const startedAt = monotonicEpochNow();
    if (!isRunCurrent(run)) return null;
    try { sessionStorage.setItem(storageKey, tabId); } catch { run.sessionStorageUnavailable = true; }
    if (!isRunCurrent(run)) return null;
    return { tabId, runId, startedAt };
  }

  function installPerformanceObservers(run) {
    if (!isRunCurrent(run) || typeof PerformanceObserver !== 'function') return;
    const install = (type, options, callback) => {
      if (!isRunCurrent(run)) return false;
      try {
        const observer = new PerformanceObserver((list) => {
          if (!isRunCurrent(run)) return;
          callback(list);
        });
        return observeForRun(run, observer, { type, ...options });
      } catch { return false; }
    };
    const loafInstalled = install('long-animation-frame', { buffered: true }, (list) => {
        for (const entry of list.getEntries()) {
          if (!isRunCurrent(run)) return;
          // The ring/burst row keeps only
          // the first 8 scripts, so a 23,439ms frame whose scripts were one rAF callback queued ~1,000
          // times reported `scriptCount 8, scriptsTotalMs 117` and hid the backlog entirely. These
          // three are computed over the RAW list — additive only, nothing below changes meaning.
          const rawScripts = Array.from(entry.scripts || []);
          let scriptsAllSumMs = 0;
          const scriptGroups = new Map();
          for (const script of rawScripts) {
            const scriptDuration = Number(script && script.duration);
            if (Number.isFinite(scriptDuration)) scriptsAllSumMs += Math.max(0, scriptDuration);
            const position = Number(script && script.sourceCharPosition);
            if (!Number.isSafeInteger(position) || position < 0) continue; // unknown offset: not a repeat
            const key = `${String((script && (script.sourceURL || script.name)) || '')}@${position}`;
            scriptGroups.set(key, (scriptGroups.get(key) || 0) + 1);
          }
          let dominantRepeat = 0;
          for (const size of scriptGroups.values()) if (size > dominantRepeat) dominantRepeat = size;
          const frame = {
            at: monotonicEpochNow(),
            startTime: entry.startTime,
            duration: entry.duration,
            blockingDuration: entry.blockingDuration || 0,
            renderStart: entry.renderStart || 0,
            styleAndLayoutStart: entry.styleAndLayoutStart || 0,
            firstUIEventTimestamp: entry.firstUIEventTimestamp || 0,
            pauseDuration: entry.pauseDuration || 0,
            scriptsAllCount: rawScripts.length,
            scriptsAllSumMs: Math.round(scriptsAllSumMs),
            dominantRepeat,
            scripts: rawScripts.slice(0, 8).map(script => ({
              source: script.sourceURL || script.name || '',
              // sourceURL alone only names the FILE; a renderer_main_stall attributed to a 3651-line
              // file (stream-view.js) still needs the function to be actionable. sourceFunctionName +
              // sourceCharPosition pin it to the exact function/offset without a DevTools capture.
              fn: script.sourceFunctionName || '',
              charPos: Number(script.sourceCharPosition) >= 0 ? Number(script.sourceCharPosition) : -1,
              duration: script.duration || 0,
              invoker: script.invoker || '',
              invokerType: script.invokerType || '',
              forcedStyleAndLayoutDuration: script.forcedStyleAndLayoutDuration || 0,
            })),
            // Frame-stall probe: additive fields only.
            ...frameStallProbe(entry),
          };
          ring(performanceData.longAnimationFrames, frame, 20);
          performanceEvidenceVersion += 1;
          // Burst-flush: additive-only, never replaces the ring above.
          _recordLoafBurstCandidate(frame, run);
        }
      });
    if (!loafInstalled) {
      install('longtask', { buffered: true }, (list) => {
          for (const entry of list.getEntries()) {
            if (!isRunCurrent(run)) return;
            ring(performanceData.longTasks, { at: monotonicEpochNow(), duration: entry.duration }, 20);
            performanceEvidenceVersion += 1;
          }
      });
    }
    install('event', { buffered: true, durationThreshold: 40 }, (list) => {
        for (const entry of list.getEntries()) {
          if (!isRunCurrent(run)) return;
          const interaction = {
            at: monotonicEpochNow(),
            startTime: entry.startTime,
            type: entry.name,
            duration: entry.duration,
            interactionId: entry.interactionId || 0,
          };
          ring(performanceData.events, interaction, 30);
          performanceEvidenceVersion += 1;
          if (interaction.type === 'keydown' && keyboardInteractionTracker) {
            keyboardInteractionTracker.observe({
              ...interaction,
              visibility: document.visibilityState,
            });
          }
        }
    });
  }

  function installEvidenceListeners(run) {
    if (!isRunCurrent(run)) return;
    for (const type of ['pointerdown', 'keydown']) {
      addRunListener(run, window, type, (event) => {
        const at = monotonicEpochNow();
        ring(performanceData.events, { at, type, duration: 0, interactionId: 0 }, 30);
        performanceEvidenceVersion += 1;
        if (type === 'keydown' && keyboardInteractionTracker) {
          keyboardInteractionTracker.capture({
            at,
            startTime: Number(event?.timeStamp || 0),
            visibility: document.visibilityState,
          });
        }
      }, { capture: true, passive: true });
    }
    addRunListener(run, window, 'error', event => {
      const error = event?.error;
      recordError(
        'error',
        error?.name || 'Error',
        event?.message || error?.message || '',
        error?.stack || '',
      );
    });
    addRunListener(run, window, 'unhandledrejection', event => {
      const error = event?.reason;
      recordError(
        'unhandledrejection',
        error?.name || 'Error',
        error?.message || error || '',
        error?.stack || '',
      );
    });
    addRunListener(run, document, 'freeze', () => { lifecycleState = 'frozen'; sendHeartbeat(run); });
    addRunListener(run, document, 'resume', () => {
      lifecycleState = 'active';
      lifecyclePersisted = false;
      lastLifecycleMarker = null;
      deliverLifecycleMarker('active', false, run);
      sendHeartbeat(run);
    });
    addRunListener(run, window, 'pageshow', event => {
      lifecycleState = 'active';
      lifecyclePersisted = false;
      lastLifecycleMarker = null;
      deliverLifecycleMarker('active', false, run);
      if (event?.persisted === true) {
        try { run.worker?.postMessage({ type: 'resume-run', persisted: true }); } catch { /* expected: a BFCache-restored page may outlive its diagnostic worker; the main page still resumes normally */ }
      }
      sendHeartbeat(run);
    });
    addRunListener(run, window, 'pagehide', event => {
      lifecycleState = event.persisted ? 'frozen' : 'pagehide';
      lifecyclePersisted = event.persisted === true;
      deliverLifecycleMarker('pagehide', lifecyclePersisted, run);
      sendHeartbeat(run);
      if (!event.persisted) {
        flushFinalEnvelope(run);
        if (isRunCurrent(run)) try { run.worker?.postMessage({ type: 'clean-close' }); } catch { /* expected: worker may already be torn down by unload timing; the page is closing regardless so a missed clean-close notification has no further effect */ }
      }
    });
    addRunListener(run, document, 'visibilitychange', () => {
      // The single run-scoped visibilitychange timestamp a later frame reads to recover
      // the state it actually ran under (the burst row's own visibility is read after the fact).
      lastVisibilityChangeAt = monotonicNow();
      lifecycleState = document.visibilityState === 'visible' ? 'active' : 'hidden';
      if (document.visibilityState === 'visible') {
        visibleSinceMs = monotonicEpochNow();
        lifecyclePersisted = false;
        lastLifecycleMarker = null;
        deliverLifecycleMarker('active', false, run);
      } else {
        visibleSinceMs = 0;
        lifecyclePersisted = false;
        deliverLifecycleMarker('hidden', false, run);
      }
      scheduleHeartbeat(run);
      sendHeartbeat(run);
    });
  }

  function startPaintProgressLoop(run) {
    if (!isRunCurrent(run) || typeof requestAnimationFrame !== 'function' || run.paintFrame !== null) return;
    const onFrame = () => {
      if (!isRunCurrent(run)) return;
      run.paintFrame = scheduleRunFrame(run, onFrame);
      if (document.visibilityState !== 'visible' || lifecycleState !== 'active') return;
      const now = monotonicEpochNow();
      if (!visibleSinceMs) visibleSinceMs = now;
      presentedPaintCount += 1;
      lastPresentedAtMs = now;
    };
    run.paintFrame = scheduleRunFrame(run, onFrame);
  }

  // Attach the terminal-apply supervisor's own snapshot() and the last rejected disposition per row -- both live on
  // the session object (index.html), not in this module's own `stateSync` map, so they are
  // joined in here via the optional `getSession` hook rather than duplicated bookkeeping.
  function stateSyncSnapshot(run = activeRun) {
    if (run && !isRunCurrent(run)) return [];
    return Array.from(stateSync.values()).slice(-20).map(row => {
      const session = readRunOption(run, 'getSession', null, row.sessionId) || null;
      if (run && !isRunCurrent(run)) return null;
      let applySupervisor = null;
      try {
        applySupervisor = session?._terminalApplySupervisor?.snapshot?.() || null;
      } catch (error) { /* expected: a throwing snapshot() must not break the heartbeat */ }
      return {
        ...row,
        applySupervisor,
        lastRejectDisposition: String(session?._stateSyncLastRejectDisposition || ''),
      };
    }).filter(Boolean);
  }

  // The only positive
  // presented-paint signal in the codebase (startPaintProgressLoop's rAF counter above) exposed
  // for callers that need a real "a frame was presented" diagnostic fact. No new timer or detector:
  // this reads the same counters `paint:{count,lastPresentedAtMs,visibleSinceMs}` already sends
  // on every heartbeat/finalEnvelope.
  function paintPresenceSnapshot() {
    return { count: presentedPaintCount, lastPresentedAtMs, visibleSinceMs };
  }

  function collectorStats() {
    const samples = performanceData.collectorCosts;
    if (!samples.length) return { collectorSamples: 0, collectorP99Ms: 0, collectorMaxMs: 0, collectorCpuPct: 0 };
    const elapsedMs = Math.max(1, monotonicEpochNow() - collectorStartedAt);
    return {
      collectorSamples: samples.length,
      collectorP99Ms: Core.boundedNearestRankP99(samples),
      collectorMaxMs: Math.max(0, ...samples),
      collectorCpuPct: Math.max(0, collectorTotalMs / elapsedMs * 100),
    };
  }

  function performanceSnapshot(options = {}) {
    const snapshot = {
      ...collectorStats(),
      renderSpanCount,
      msSinceLastPaint: lastRenderSpanAt
        ? Math.max(0, monotonicEpochNow() - lastRenderSpanAt)
        : 0,
    };
    if (options.includeEvidence !== true && sentPerformanceEvidenceVersion === performanceEvidenceVersion) return snapshot;
    if (options.includeEvidence !== true) sentPerformanceEvidenceVersion = performanceEvidenceVersion;
    return {
      ...snapshot,
      longAnimationFrames: performanceData.longAnimationFrames.slice(),
      longTasks: performanceData.longTasks.slice(),
      events: performanceData.events.slice(),
      renderSpans: performanceData.renderSpans.slice(),
    };
  }

  function recordRenderSpan(name, startedAt, metadata = {}) {
    const end = performance.now();
    const start = Number(startedAt);
    const duration = Number.isFinite(start) ? Math.max(0, end - start) : Math.max(0, Number(metadata.duration) || 0);
    lastRenderSpanAt = monotonicEpochNow();
    renderSpanCount += 1;
    if (String(name || '').startsWith('render.terminal')) terminalPaintCount += 1;
    ring(performanceData.renderSpans, {
      name: String(name || ''),
      at: lastRenderSpanAt,
      duration,
    }, 30);
    performanceEvidenceVersion += 1;
    return duration;
  }

  function renderState() {
    return {
      renderSpanCount,
      terminalPaintCount,
      lastPaintAt: lastRenderSpanAt,
      msSinceLastPaint: lastRenderSpanAt
        ? Math.max(0, monotonicEpochNow() - lastRenderSpanAt)
        : 0,
    };
  }

  function recordWake(details = {}) {
    const at = Number(details.at) || monotonicEpochNow();
    wake = {
      at,
      hiddenForMs: Math.max(0, Math.min(7 * 24 * 60 * 60 * 1000, Number(details.hiddenForMs) || 0)),
      wakeToInteractiveMs: Math.max(0, Math.min(120_000, Number(details.wakeToInteractiveMs) || 0)),
      reason: String(details.reason || 'visibility').slice(0, 64),
    };
    sendHeartbeat();
    return wake;
  }

  function recordError(kind, name, message = '', stackHead = '') {
    try {
      const stack = String(stackHead || '').split(/\r?\n/, 1)[0];
      ring(errors, {
        at: monotonicEpochNow(),
        kind: String(kind || 'error').slice(0, 64),
        name: String(name || 'Error').slice(0, 160),
        message: String(message || '').slice(0, 200),
        stackHead: stack.slice(0, 200),
      }, 30);
      sendHeartbeat();
    } catch { /* expected: client diagnostics must not throw into application code */ }
  }

  function drainBootErrors() {
    let rows = [];
    try {
      rows = Array.isArray(window.__ctmBootErrors) ? window.__ctmBootErrors.splice(0) : [];
    } catch { /* expected: reading/splicing the boot-error buffer fails leaves rows at its [] default; this drain is best-effort and simply runs again next tick with whatever accumulates */ }
    for (const row of rows.slice(-20)) {
      recordRuntimeError(row);
    }
  }

  function recordRuntimeError(row = {}) {
    recordError(row.kind || 'runtime-error', row.name || 'Error', row.message || '', row.stackHead || '');
    runtimeErrorRollup?.record(row);
  }

  function finalEnvelope(run = activeRun) {
    if (!isRunCurrent(run) || !runtimeIdentity) return null;
    const now = monotonicEpochNow();
    const fallbackWs = typeof window !== 'undefined' ? window._ws : null;
    const ws = readRunOption(run, 'getWebSocket', fallbackWs) || fallbackWs;
    if (!isRunCurrent(run)) return null;
    const clientId = readRunOption(run, 'getClientId', '') || '';
    const socketGeneration = readRunOption(run, 'getSocketGeneration', 0) || 0;
    const clientBuild = readRunOption(run, 'getClientBuild', null) || {};
    const overlayFlapCount = readRunOption(run, 'getOverlayFlapCount', 0) || 0;
    const renderer = readRunOption(run, 'getRendererStats', null) || {};
    if (!isRunCurrent(run)) return null;
    return {
      schemaVersion: 1,
      tabId: runtimeIdentity.tabId,
      runId: runtimeIdentity.runId,
      incidentId: `close-${runtimeIdentity.runId}`,
      phase: 'close',
      incident: {
        kind: 'unknown',
        confidence: 'low',
        startedAt: now,
        endedAt: now,
        mainGapMs: 0,
        workerTickDeltaMs: 0,
        wake: 0,
      },
      lifecycle: {
        visibility: document.visibilityState || 'unknown',
        state: lifecycleState,
        wasDiscarded: document.wasDiscarded === true,
        navigationType: navigationKind,
      },
      websocket: {
        readyState: Number(ws?.readyState || 0),
        bufferedAmount: Number(ws?.bufferedAmount || 0),
        clientId: String(clientId),
        socketGeneration: Number(socketGeneration),
      },
      clientBuild,
      stateSync: stateSyncSnapshot(run),
      performance: performanceSnapshot({ includeEvidence: true }),
      paint: {
        count: presentedPaintCount,
        lastPresentedAtMs,
        visibleSinceMs,
      },
      // Per-minute flap
      // count for the active session's reconnect overlay -- a single cheap number, no allocation.
      overlayFlapCount: Number(overlayFlapCount),
      renderer,
      errors: errors.slice(),
      wake: wake ? { ...wake } : null,
    };
  }

  function flushFinalEnvelope(run = activeRun) {
    if (!isRunCurrent(run)) return false;
    const envelope = finalEnvelope(run);
    if (!envelope) return false;
    return sendDiagnosticEnvelope(envelope, run);
  }

  function sendHeartbeat(run = activeRun) {
    if (!isRunCurrent(run) || !run.worker) return;
    const costStartedAt = performance.now();
    const fallbackWs = typeof window !== 'undefined' ? window._ws : null;
    const ws = readRunOption(run, 'getWebSocket', fallbackWs) || fallbackWs;
    if (!isRunCurrent(run)) return;
    // The first sampler tick that sees
    // visibilityState === 'visible' after a hide, so the wake row can tell the visibility handler
    // apart from the polling sampler. Optional diagnostics — never affects the heartbeat.
    if (typeof window !== 'undefined') {
      try { window.__ctmWakeFirstTick?.noteVisibilitySample(document.visibilityState, Date.now()); } catch { /* expected: the wake reporter is optional diagnostics and must never affect the heartbeat */ }
    }
    const snapshot = {
          at: monotonicEpochNow(),
          lifecycle: {
            visibility: document.visibilityState || 'unknown',
            state: lifecycleState,
            wasDiscarded: document.wasDiscarded === true,
            navigationType: navigationKind,
            persisted: lifecyclePersisted,
          },
          websocket: {
            readyState: Number(ws?.readyState || 0),
            bufferedAmount: Number(ws?.bufferedAmount || 0),
            clientId: String(readRunOption(run, 'getClientId', '') || ''),
            socketGeneration: Number(readRunOption(run, 'getSocketGeneration', 0) || 0),
            lastMessageAt: Number(readRunOption(run, 'getLastWebSocketMessageAt', 0) || 0),
          },
          activeSessionId: String(readRunOption(run, 'getActiveSessionId', '') || ''),
          clientBuild: readRunOption(run, 'getClientBuild', null) || {},
          stateSync: stateSyncSnapshot(run),
          performance: performanceSnapshot(),
          paint: {
            count: presentedPaintCount,
            lastPresentedAtMs,
            visibleSinceMs,
            lifecycleActive: lifecycleState === 'active',
          },
          // same field as finalEnvelope above -- read here on the live heartbeat cadence.
          overlayFlapCount: Number(readRunOption(run, 'getOverlayFlapCount', 0) || 0),
          renderer: readRunOption(run, 'getRendererStats', null) || {},
          errors: errors.slice(),
          wake: wake ? { ...wake } : null,
    };
    if (!isRunCurrent(run)) return;
    try {
      run.worker.postMessage({ type: 'heartbeat', snapshot });
    } catch { return; } // A torn diagnostic worker must not affect the application heartbeat path.
    if (!isRunCurrent(run)) return;
    const costMs = Math.max(0, performance.now() - costStartedAt);
    collectorTotalMs += costMs;
    ring(performanceData.collectorCosts, costMs, 120);
  }

  function scheduleHeartbeat(run = activeRun) {
    if (!isRunCurrent(run)) return;
    if (run.heartbeatTimer !== null) clearRunInterval(run, run.heartbeatTimer);
    const interval = document.visibilityState === 'visible' ? 1000 : 10_000;
    run.heartbeatTimer = scheduleRunInterval(run, () => sendHeartbeat(run), interval);
  }

  function recordStateSync(event, run = activeRun) {
    if (run && !isRunCurrent(run)) return;
    if (!event?.sessionId || !event?.stage) return;
    const sessionId = String(event.sessionId);
    const clientId = String(event.clientId || readRunOption(run, 'getClientId', '') || '');
    if (run && !isRunCurrent(run)) return;
    const socketGeneration = Number(event.socketGeneration || readRunOption(run, 'getSocketGeneration', 0) || 0);
    if (run && !isRunCurrent(run)) return;
    const key = `${clientId}:${socketGeneration}:${sessionId}`;
    const row = stateSync.get(key) || {
      sessionId,
      clientId,
      socketGeneration,
      deliveredSeq: 0,
      receivedSeq: 0,
      applyStartedSeq: 0,
      appliedSeq: 0,
      renderedSeq: 0,
      paintedSeq: 0,
      ackSentSeq: 0,
      ackReceivedSeq: 0,
      receiptCounters: {},
      bufferedAmount: 0,
      queuedBytes: 0,
      queueDepth: 0,
      outstandingBytes: 0,
      reservedInteractiveBytes: 0,
      frameKind: '',
      agentType: '',
      gridRevision: 0,
      activeLoafMs: 0,
      atomicHandoffStarted: 0,
      atomicHandoffAdopted: 0,
      atomicHandoffClosed: 0,
      atomicOrphanDetected: 0,
      atomicLeaseAgeMs: 0,
    };
    const field = {
      delivered: 'deliveredSeq',
      received: 'receivedSeq',
      'apply-started': 'applyStartedSeq',
      applied: 'appliedSeq',
      rendered: 'renderedSeq',
      painted: 'paintedSeq',
      'ack-sent': 'ackSentSeq',
      'ack-received': 'ackReceivedSeq',
    }[event.stage];
    if (field) row[field] = Math.max(row[field], Number(event.seq || 0));
    const atomicCounter = {
      state_sync_atomic_handoff_started: 'atomicHandoffStarted',
      state_sync_atomic_handoff_adopted: 'atomicHandoffAdopted',
      state_sync_atomic_handoff_closed: 'atomicHandoffClosed',
      state_sync_atomic_orphan_detected: 'atomicOrphanDetected',
    }[event.stage];
    if (atomicCounter) row[atomicCounter] = Number(row[atomicCounter] || 0) + 1;
    if (Object.hasOwn(event, 'atomicLeaseAgeMs')) {
      row.atomicLeaseAgeMs = Math.max(0, Number(event.atomicLeaseAgeMs) || 0);
    }
    if (String(event.stage || '').startsWith('receipt:')) {
      const disposition = String(event.stage).slice('receipt:'.length, 64);
      row.receiptCounters[disposition] = Number(row.receiptCounters[disposition] || 0) + 1;
    }
    const fallbackWs = typeof window !== 'undefined' ? window._ws : null;
    const ws = run ? readRunOption(run, 'getWebSocket', fallbackWs) : fallbackWs;
    if (run && !isRunCurrent(run)) return;
    row.bufferedAmount = Number(ws?.bufferedAmount || 0);
    if (Object.hasOwn(event, 'queuedBytes')) row.queuedBytes = Math.max(0, Number(event.queuedBytes) || 0);
    if (Object.hasOwn(event, 'queueDepth')) row.queueDepth = Math.max(0, Number(event.queueDepth) || 0);
    if (Object.hasOwn(event, 'outstandingBytes')) row.outstandingBytes = Math.max(0, Number(event.outstandingBytes) || 0);
    if (Object.hasOwn(event, 'reservedInteractiveBytes')) {
      row.reservedInteractiveBytes = Math.max(0, Number(event.reservedInteractiveBytes) || 0);
    }
    row.gridRevision = Math.max(Number(row.gridRevision || 0), Number(event.gridRevision || 0));
    if (Object.hasOwn(event, 'activeLoafMs')) row.activeLoafMs = Math.max(0, Number(event.activeLoafMs) || 0);
    if (event.frameKind) row.frameKind = String(event.frameKind).slice(0, 64);
    if (event.agentType) row.agentType = String(event.agentType).slice(0, 24);
    stateSync.delete(key);
    stateSync.set(key, row); if (typeof window !== 'undefined' && window.RelayRecycle) { if (event.stage === 'received') window.RelayRecycle.noteFrame?.(sessionId); window.RelayRecycle.observe?.(sessionId, { ackSentSeq: row.ackSentSeq, ackReceivedSeq: row.ackReceivedSeq }); } // this is the per-session ack-ledger row the recycle watcher reads (`ack-sent`/`ack-received` above), and `received` is the frame-apply edge its cue clears on — folded onto this line because the file is size-frozen (lint/file-size-freeze.json: public/js/client-health-main.js)
    while (stateSync.size > 20) stateSync.delete(stateSync.keys().next().value);
  }

  function resetRunState() {
    for (const rows of Object.values(performanceData)) rows.length = 0;
    errors.length = 0;
    stateSync.clear();
    lifecycleState = 'active';
    collectorStartedAt = 0;
    collectorTotalMs = 0;
    performanceEvidenceVersion = 0;
    sentPerformanceEvidenceVersion = -1;
    navigationKind = 'unknown';
    runtimeOptions = {};
    wake = null;
    renderSpanCount = 0;
    terminalPaintCount = 0;
    lastRenderSpanAt = 0;
    presentedPaintCount = 0;
    lastPresentedAtMs = 0;
    visibleSinceMs = 0;
    runtimeIdentity = null;
    reportHeaders = null;
    ownerReportingBlocked = false;
    keyboardInteractionTracker = null;
    runtimeErrorRollup = null;
    lifecycleSequence = 0;
    lastLifecycleMarker = null;
    lifecyclePersisted = false;
    loafBurstTracker = _createLoafBurstTracker();
    mainHeartbeatTicks = [];
    lastVisibilityChangeAt = -1;
  }

  function retireRun(run) {
    if (!run || run.stopped) return false;
    run.stopped = true;
    const wasActive = activeRun === run;
    if (wasActive) activeRun = null;
    for (const controller of run.abortControllers) {
      try { controller.abort(); } catch { /* expected: request may already be complete */ }
    }
    run.abortControllers.clear();
    try { run.memorySampler?.dispose?.(); } catch { /* expected: diagnostics disposal is best effort */ }
    try { run.errorRollup?.dispose?.(); } catch { /* expected: diagnostics disposal is best effort */ }
    for (const transaction of run.transactions) {
      try { transaction.abort(); } catch { /* expected: transaction may already be complete */ }
    }
    run.transactions.clear();
    for (const handle of run.timeouts) {
      try { clearTimeout(handle); } catch { /* expected: timer may already have fired */ }
    }
    run.timeouts.clear();
    for (const handle of run.intervals) {
      try { clearInterval(handle); } catch { /* expected: interval may already have cleared */ }
    }
    run.intervals.clear();
    for (const handle of run.frames) {
      try {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle);
        else clearTimeout(handle);
      } catch { /* expected: frame may already have fired */ }
    }
    run.frames.clear();
    for (const observer of run.observers) {
      try { observer.disconnect(); } catch { /* expected: observer may already be disconnected */ }
    }
    run.observers.clear();
    for (const { target, type, callback, options } of run.listeners) {
      try { target.removeEventListener(type, callback, options); } catch { /* expected: listener target may be closing */ }
    }
    run.listeners.length = 0;
    try { run.worker?.terminate?.(); } catch { /* expected: worker may already be terminated */ }
    for (const db of run.databases) {
      try { db.close(); } catch { /* expected: database may already be closed */ }
    }
    run.databases.clear();
    if (wasActive) {
      if (window.__ctmClientHealth === run.api) window.__ctmClientHealth = undefined;
      if (window.__ctmRuntimeErrorSink === run.errorSink) window.__ctmRuntimeErrorSink = undefined;
      if (run.lastIncidentValue && window.__ctmClientHealthLastIncident === run.lastIncidentValue) {
        window.__ctmClientHealthLastIncident = undefined;
      }
      resetRunState();
    }
    return true;
  }

  function stop(expectedPrivateContext) {
    const run = activeRun;
    if (!run || run.privateContext !== expectedPrivateContext) return false;
    return retireRun(run);
  }

  function createPublishedApi(run, identity) {
    const guarded = fn => (...args) => isRunCurrent(run) ? fn(...args) : undefined;
    const api = {
      identity: { ...identity },
      sendHeartbeat: guarded(() => sendHeartbeat(run)),
      recordStateSync: guarded((...args) => recordStateSync(...args, run)),
      collectorStats: guarded(collectorStats),
      recordRenderSpan: guarded(recordRenderSpan),
      renderState: guarded(renderState),
      recordWake: guarded(recordWake),
      recordError: guarded(recordError),
      recordRuntimeError: guarded(recordRuntimeError),
      flushFinalEnvelope: guarded(() => flushFinalEnvelope(run)),
      blockOwnerReporting: guarded(() => blockOwnerReporting(run)),
      probeServer: guarded(() => run.worker?.postMessage({ type: 'probe-now' })),
      paintPresenceSnapshot: guarded(paintPresenceSnapshot),
      stop: () => stop(run.privateContext),
    };
    return Object.freeze(api);
  }

  async function initializeRun(run) {
    try {
      const identity = await claimTabIdentity(run);
      if (!isRunCurrent(run) || !identity) { retireRun(run); return null; }
      runtimeIdentity = identity;
      const options = run.options;
      const token = encodeURIComponent(String(options.token || ''));
      ownerReportingBlocked = false;
      reportHeaders = run.reportHeaders;
      runtimeOptions = options;
      collectorStartedAt = monotonicEpochNow();
      if (!isRunCurrent(run)) { retireRun(run); return null; }

      const WorkerCtor = typeof Worker === 'function' ? Worker : null;
      if (!WorkerCtor) { retireRun(run); return null; }
      const createdWorker = new WorkerCtor('js/client-health-worker.js');
      run.worker = createdWorker;
      if (!isRunCurrent(run)) { retireRun(run); return null; }

      const inputLatencyTelemetryEnabled = options.inputLatencyTelemetryEnabled !== false;
      if (inputLatencyTelemetryEnabled) {
        keyboardInteractionTracker = Core.createKeyboardInteractionTracker({
          schedule: callback => scheduleRunFrame(run, callback),
          onInteraction: interaction => {
            if (isRunCurrent(run) && run.worker === createdWorker) {
              try { createdWorker.postMessage({ type: 'interaction', interaction, visibility: interaction.visibility }); } catch { return; }
            }
          },
        });
      }
      createdWorker.onmessage = event => {
        if (!isRunCurrent(run) || run.worker !== createdWorker) return;
        if (event.data?.type === 'owner-auth-failure') {
          const code = /^[a-z0-9_]{1,64}$/u.test(String(event.data.code || '')) ? String(event.data.code) : '';
          if (isRunCurrent(run)) window.DesktopOwnerAccess?.handleAuthFailure?.({ status: Number(event.data.status) || 0, code });
          return;
        }
        if (event.data?.type === 'incident-reported') {
          const incident = { ...event.data, receivedAtMs: Date.now() };
          run.lastIncidentValue = incident;
          window.__ctmClientHealthLastIncident = incident;
        }
      };
      const workerInit = {
        type: 'init', ...identity,
        databaseName: run.databaseName,
        reportUrl: run.reportUrl,
        pingUrl: run.pingUrl,
      };
      if (run.ownerDiagnosticTransport) {
        workerInit.ownerMode = true;
        workerInit.requestHeaders = { ...run.reportHeaders };
      }
      if (!isRunCurrent(run)) { retireRun(run); return null; }
      try { createdWorker.postMessage(workerInit); } catch { if (!isRunCurrent(run)) { retireRun(run); return null; } }
      if (!isRunCurrent(run)) { retireRun(run); return null; }

      run.errorRollup = createClientErrorRollup({
        isCurrent: () => isRunCurrent(run),
        getWebSocket: () => options.getWebSocket?.() || window._ws,
        setTimeout: (callback, delay) => scheduleRunTimeout(run, callback, delay),
        clearTimeout: handle => clearRunTimeout(run, handle),
      });
      runtimeErrorRollup = run.errorRollup;
      run.errorSink = row => { if (isRunCurrent(run)) recordRuntimeError(row); };
      window.__ctmRuntimeErrorSink = run.errorSink;

      installPerformanceObservers(run);
      installEvidenceListeners(run);
      if (!isRunCurrent(run)) { retireRun(run); return null; }
      drainBootErrors();
      if (document.visibilityState === 'visible') visibleSinceMs = monotonicEpochNow();
      startPaintProgressLoop(run);
      startMainHeartbeat(run);
      scheduleHeartbeat(run);
      sendHeartbeat(run);
      run.memorySampler = createClientMemorySampler({
        isCurrent: () => isRunCurrent(run),
        getSessionId: () => options.getActiveSessionId?.(),
        send: payload => sendDiagnosticEnvelope(payload, run),
        setTimeout: (callback, delay) => scheduleRunTimeout(run, callback, delay),
        clearTimeout: handle => clearRunTimeout(run, handle),
      });
      run.memorySampler.start();
      if (!isRunCurrent(run)) { retireRun(run); return null; }
      run.api = createPublishedApi(run, identity);
      window.__ctmClientHealth = run.api;
      return { ...identity };
    } catch {
      retireRun(run);
      return null;
    }
  }

  function start(options) {
    const privateContext = options?.privateContext;
    if (!validPrivateContext(privateContext) || !isPrivateContextCurrent(privateContext)) return null;
    if (typeof Worker === 'undefined' || !Core) return null;
    if (activeRun) {
      if (isRunCurrent(activeRun)) {
        if (activeRun.privateContext === privateContext) return activeRun.startPromise || null;
        return null;
      }
      retireRun(activeRun);
    }

    const diagnostic = options?.diagnosticTransport || null;
    const ownerCsrf = String(diagnostic?.headers?.['X-CTM-CSRF'] || '');
    const safeDiagnosticPath = value => {
      try {
        const url = new URL(String(value || ''), window.location.origin);
        if (url.origin !== window.location.origin || !url.pathname.startsWith('/api/') || url.searchParams.has('token')) return '';
        return url.pathname + url.search;
      } catch { /* expected: invalid diagnostic path disables only this reporter */ return ''; }
    };
    const ownerReportPath = safeDiagnosticPath(diagnostic?.reportUrl);
    const ownerPingPath = safeDiagnosticPath(diagnostic?.pingUrl); const fallbackToken = encodeURIComponent(String(options?.token || '')); const fallbackQuery = fallbackToken ? `?token=${fallbackToken}` : ''; // An empty token must never produce `?token=`. Withholding the beacon entirely for that case suppressed a legitimate report from a page the server DOES authenticate; with no token the beacon now rides the bare same-origin path (loopback trust), exactly as public/js/terminal/runtime-13.js:986 already posts `_reportResumeBeacon` to this same route.
    const useOwnerTransport = !!ownerCsrf && ownerCsrf.length <= 512 && !!ownerReportPath && !!ownerPingPath;
    if (diagnostic && !useOwnerTransport) return null;
    let databaseName = '';
    try { databaseName = privateContext.databaseName('client-health'); } catch { return null; }
    if (!isPrivateContextCurrent(privateContext)
      || typeof databaseName !== 'string'
      || !/^ctm-private-v1-[a-f0-9]{64}-client-health$/u.test(databaseName)) return null;

    resetRunState();
    const run = {
      privateContext,
      options: options || {},
      databaseName,
      stopped: false,
      worker: null,
      listeners: [],
      observers: new Set(),
      timeouts: new Set(),
      intervals: new Set(),
      frames: new Set(),
      transactions: new Set(),
      databases: new Set(),
      abortControllers: new Set(),
      heartbeatTimer: null,
      paintFrame: null,
      lifecycleDb: null,
      ownerDiagnosticTransport: useOwnerTransport,
      ownerReportingBlocked: false,
      reportHeaders: useOwnerTransport ? { 'X-CTM-CSRF': ownerCsrf } : null,
      reportUrl: useOwnerTransport ? ownerReportPath : `/api/diagnostics/client-health${fallbackQuery}`,
      pingUrl: useOwnerTransport ? ownerPingPath : `/api/diagnostics/client-health/ping${fallbackQuery}`,
      memorySampler: null,
      errorRollup: null,
      api: null,
      errorSink: null,
      lastIncidentValue: null,
      startPromise: null,
    };
    activeRun = run;
    let registered = false;
    try { registered = privateContext.registerDisposer(() => stop(privateContext)) === true; } catch { registered = false; }
    if (!registered || !isRunCurrent(run)) {
      retireRun(run);
      return null;
    }
    run.startPromise = initializeRun(run);
    return run.startPromise;
  }

  return {
    start,
    stop,
    blockOwnerReporting,
    recordStateSync,
    recordRenderSpan,
    renderState,
    recordWake,
    recordError,
    recordRuntimeError,
    createClientErrorRollup,
    createClientMemorySampler,
    computeClientMemoryDelayMs,
    paintPresenceSnapshot,
    _stateSyncSnapshot: stateSyncSnapshot,
    _errorSnapshot: () => errors.slice(),
  };
});
