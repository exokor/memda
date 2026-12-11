/* CTMNet — the page's client network scheduler for BULK reads.
 *
 * Every browser path to CTM is
 * HTTP/1.1 (localhost plain HTTP, LAN TLS, relay with ALPN http/1.1), so the browser
 * allows 6 sockets per origin and one is the app WebSocket. Bulk fan-outs (per-session
 * prompt reads, conversation pages, history pages) must not occupy the pool, and a
 * deadline must not burn while a request waits for a slot.
 *
 * A classic (non-module) script, no bundler, no dependency. It never branches on
 * hostname or path kind: it schedules, measures and reports only.
 *
 * window.CTMNet = createNetScheduler({ fetchImpl, now, setTimeoutImpl, clearTimeoutImpl })
 *   CTMNet.bulk(url, init, { timeoutMs, signal }) -> Promise<Response>
 *   CTMNet.stats() -> { [origin]: { inflight, queued, pausedUntil, queueMsP95, served } }
 *   CTMNet.recordPing(rttMs) / CTMNet.recordIdentity(ms) / CTMNet.pathSnapshot()
 *   CTMNet.createNetPathTelemetry({ sendDiag, ... }) -> { start, stop, emit }
 */
(function () {
  'use strict';

  // 6 browser sockets − 1 WebSocket − 2 reserved for interactive/critical reads.
  var BULK_MAX_INFLIGHT = 3;

  // Bound the per-origin queue-wait sample ring so stats() memory is fixed.
  var QUEUE_SAMPLE_CAP = 256;
  var DEFAULT_TIMEOUT_MS = 20000;

  // Bound the ping-RTT and identity dispatch→response sample rings the same way.
  var RTT_SAMPLE_CAP = 256;
  // One per-path telemetry beacon every 10 min while the page is visible.
  var NET_PATH_TELEMETRY_MS = 600000;

  // Nearest-rank percentile over a bounded sample ring. `null` for an empty ring (the
  // snapshot reports "no data" rather than a fake 0), unlike stats()'s queueMsP95 which stays 0.
  function nearestRank(samples, p) {
    if (!samples.length) return null;
    var sorted = samples.slice().sort(function (a, b) { return a - b; });
    var idx = Math.ceil(sorted.length * p) - 1;
    if (idx < 0) idx = 0;
    if (idx > sorted.length - 1) idx = sorted.length - 1;
    return sorted[idx];
  }

  // Classify a hostname for telemetry only. PURE table lookup, and it knows nothing
  // about any particular relay domain: the relay path is just a WAN origin, so it lands in
  // 'remote' with every other non-local host. Core page code must never carry or match a relay
  // base domain (the relay is moving to a plugin; packages/shared/product-identity.js says core never
  // matches on it). No caller may branch application behaviour on this answer.
  function pathKindOf(hostname) {
    var host = String(hostname == null ? '' : hostname).trim().toLowerCase();
    if (host.charAt(0) === '[' && host.charAt(host.length - 1) === ']') host = host.slice(1, -1);
    if (!host) return 'remote';
    if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1'
      || /^127\./.test(host) || /\.localhost$/.test(host)) return 'loopback';
    if (/^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
      || /^169\.254\./.test(host) || /\.local$/.test(host) || /^f[cd][0-9a-f]{2}:/i.test(host)) return 'lan';
    return 'remote';
  }

  function createNetScheduler(options) {
    var opts = options || {};
    var fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : null;
    var now = typeof opts.now === 'function'
      ? opts.now
      : function () {
        return (typeof performance !== 'undefined' && performance && typeof performance.now === 'function')
          ? performance.now()
          : Date.now();
      };
    var setTimeoutImpl = typeof opts.setTimeoutImpl === 'function' ? opts.setTimeoutImpl : setTimeout;
    var clearTimeoutImpl = typeof opts.clearTimeoutImpl === 'function' ? opts.clearTimeoutImpl : clearTimeout;
    var maxInflight = (Number.isFinite(opts.maxInflight) && opts.maxInflight > 0)
      ? Math.floor(opts.maxInflight)
      : BULK_MAX_INFLIGHT;
    // The base for a relative URL; the page passes absolute URLs, but a caller may not.
    var baseHref = (typeof location !== 'undefined' && location && location.href)
      ? location.href
      : 'http://localhost/';

    // origin -> { origin, inflight, queue[], pausedUntil, samples[], served, resumeTimer }
    var states = Object.create(null);

    // Bounded rings of the page's own path samples — the app-ping RTT and the identity
    // read's dispatch→response time. Telemetry only: nothing reads these to change behaviour.
    var pingSamples = [];
    var identitySamples = [];

    function pushSample(ring, value) {
      var n = Number(value);
      if (!Number.isFinite(n) || n < 0) return;
      ring.push(n);
      if (ring.length > RTT_SAMPLE_CAP) ring.splice(0, ring.length - RTT_SAMPLE_CAP);
    }

    function originOf(url) {
      try {
        return new URL(String(url), baseHref).origin;
      } catch (err) {
        /* expected: a malformed URL is bucketed by its raw text, never thrown here */
        return String(url);
      }
    }

    function stateFor(origin) {
      var st = states[origin];
      if (!st) {
        st = states[origin] = {
          origin: origin,
          inflight: 0,
          queue: [],
          pausedUntil: 0,
          samples: [],
          served: 0,
          resumeTimer: null,
        };
      }
      return st;
    }

    function abortError(message) {
      var text = message || 'CTMNet: bulk request aborted by its caller';
      if (typeof DOMException === 'function') return new DOMException(text, 'AbortError');
      var err = new Error(text);
      err.name = 'AbortError';
      return err;
    }

    function timeoutError(message) {
      var text = message || 'CTMNet: bulk request timed out';
      if (typeof DOMException === 'function') return new DOMException(text, 'TimeoutError');
      var err = new Error(text);
      err.name = 'TimeoutError';
      return err;
    }

    function normalizeTimeout(value) {
      var number = Number(value);
      if (Number.isFinite(number) && number > 0) return number;
      return DEFAULT_TIMEOUT_MS;
    }

    // Nearest-rank p95 over the bounded sample ring (an empty ring is 0).
    function percentile95(samples) {
      var value = nearestRank(samples, 0.95);
      return value === null ? 0 : value;
    }

    // Retry-After: either a delta-seconds value or an HTTP-date. Returns a delay in ms
    // (>= 0) or null when the header is absent/unparseable. The scheduler pauses the whole origin.
    function retryAfterDelayMs(value) {
      if (value === null || value === undefined) return null;
      var text = String(value).trim();
      if (text === '') return null;
      if (/^\d+(\.\d+)?$/.test(text)) return Math.max(0, Math.round(parseFloat(text) * 1000));
      var when = Date.parse(text);
      if (!Number.isNaN(when)) return Math.max(0, when - Date.now());
      return null;
    }

    function detachSignal(job) {
      if (job.signal && job.onCallerAbort) {
        try { job.signal.removeEventListener('abort', job.onCallerAbort); } catch (err) { /* expected: a foreign signal stub */ }
        job.onCallerAbort = null;
      }
    }

    function removeFromQueue(st, job) {
      var i = st.queue.indexOf(job);
      if (i >= 0) st.queue.splice(i, 1);
    }

    function abortReason(job) {
      if (job.signal && job.signal.reason instanceof Error) return job.signal.reason;
      return abortError('CTMNet: bulk request aborted by its caller');
    }

    // A caller abort for a job that has not been dispatched yet: drop it, never fetch it.
    function handleAbort(st, job) {
      if (job.settled) return;
      if (!job.dispatched) {
        removeFromQueue(st, job);
        job.settled = true;
        detachSignal(job);
        job.reject(abortReason(job));
        return;
      }
      // Dispatched: abort the fetch (its slot is freed in settle) and settle now so a
      // fetch stub that ignores the signal cannot strand the queue.
      var reason = abortReason(job);
      try { job.controller.abort(reason); } catch (err) { /* expected: the fetch may already have settled */ }
      job.settle(job.reject, reason);
    }

    function scheduleResume(st) {
      if (st.resumeTimer !== null) return;
      var delay = st.pausedUntil - now();
      if (delay < 0) delay = 0;
      st.resumeTimer = setTimeoutImpl(function () {
        st.resumeTimer = null;
        st.pausedUntil = 0;
        drain(st);
      }, delay);
    }

    function dispatch(st, job) {
      if (job.settled) return;
      job.dispatched = true;

      var waited = now() - job.enqueuedAt;
      if (waited < 0) waited = 0;
      st.samples.push(waited);
      if (st.samples.length > QUEUE_SAMPLE_CAP) st.samples.splice(0, st.samples.length - QUEUE_SAMPLE_CAP);
      st.inflight += 1;

      var controller = new AbortController();
      job.controller = controller;
      var timer = null;

      function cleanup() {
        if (timer !== null) {
          clearTimeoutImpl(timer);
          timer = null;
        }
        detachSignal(job);
      }

      // Single settle gate: the timer, the caller's abort and the fetch's own outcome
      // race; exactly one wins, and the slot is released once.
      function settle(fn, value) {
        if (job.settled) return;
        job.settled = true;
        cleanup();
        st.inflight -= 1;
        fn(value);
        drain(st);
      }
      job.settle = settle;

      // If the caller already aborted before we could dispatch, never start the fetch.
      if (job.signal && job.signal.aborted) {
        handleAbort(st, job);
        return;
      }

      // The deadline is created HERE, at dispatch — time spent queued is reported
      // in queueMsP95 but never consumes timeoutMs.
      timer = setTimeoutImpl(function () {
        var err = timeoutError('CTMNet: bulk request timed out after ' + job.timeoutMs + 'ms');
        try { controller.abort(err); } catch (abortErr) { /* expected: the fetch may already have settled */ }
        settle(job.reject, err);
      }, job.timeoutMs);

      var fetchInit = {};
      var init = job.init || {};
      for (var key in init) {
        if (Object.prototype.hasOwnProperty.call(init, key)) fetchInit[key] = init[key];
      }
      fetchInit.signal = controller.signal;

      var promise;
      try {
        promise = fetchImpl(job.url, fetchInit);
      } catch (err) {
        settle(job.reject, err);
        return;
      }

      Promise.resolve(promise).then(function (response) {
        st.served += 1;
        // A 429 with Retry-After pauses the whole bulk class for this origin; the
        // 429 Response is still returned to its caller unchanged.
        if (response && response.status === 429) {
          var header = response.headers && typeof response.headers.get === 'function'
            ? response.headers.get('Retry-After')
            : null;
          var delay = retryAfterDelayMs(header);
          if (delay !== null && delay > 0) {
            if (st.resumeTimer !== null) {
              clearTimeoutImpl(st.resumeTimer);
              st.resumeTimer = null;
            }
            st.pausedUntil = now() + delay;
          }
        }
        settle(job.resolve, response);
      }, function (err) {
        settle(job.reject, err);
      });
    }

    function drain(st) {
      if (st.pausedUntil > now()) {
        scheduleResume(st);
        return;
      }
      if (st.resumeTimer !== null) {
        clearTimeoutImpl(st.resumeTimer);
        st.resumeTimer = null;
      }
      st.pausedUntil = 0;
      while (st.queue.length && st.inflight < maxInflight) {
        dispatch(st, st.queue.shift());
      }
    }

    function bulk(url, init, options) {
      var callOpts = options || {};
      var timeoutMs = normalizeTimeout(callOpts.timeoutMs);
      var signal = callOpts.signal || null;
      if (!fetchImpl) return Promise.reject(new Error('CTMNet: no fetchImpl was provided'));

      var st = stateFor(originOf(url));

      return new Promise(function (resolve, reject) {
        var job = {
          url: url,
          init: init || {},
          timeoutMs: timeoutMs,
          signal: signal,
          resolve: resolve,
          reject: reject,
          enqueuedAt: now(),
          dispatched: false,
          settled: false,
          controller: null,
          onCallerAbort: null,
          settle: null,
        };

        if (signal) {
          if (signal.aborted) {
            job.settled = true;
            reject(abortReason(job));
            return;
          }
          job.onCallerAbort = function () { handleAbort(st, job); };
          signal.addEventListener('abort', job.onCallerAbort);
        }

        st.queue.push(job);
        drain(st);
      });
    }

    function stats() {
      var out = {};
      var current = now();
      Object.keys(states).forEach(function (origin) {
        var st = states[origin];
        out[origin] = {
          inflight: st.inflight,
          queued: st.queue.length,
          pausedUntil: st.pausedUntil > current ? st.pausedUntil : 0,
          queueMsP95: Math.round(percentile95(st.samples)),
          served: st.served,
        };
      });
      return out;
    }

    // The app WebSocket's ping RTT (ms), fed from the pong handler.
    function recordPing(rttMs) {
      pushSample(pingSamples, rttMs);
    }

    // An identity read's dispatch→response time (ms). Identity reads stay on the DIRECT
    // fetch — this only samples their timing.
    function recordIdentity(dispatchToResponseMs) {
      pushSample(identitySamples, dispatchToResponseMs);
    }

    // The per-path observability snapshot. A metric with no samples is `null` (unknown, not
    // 0); bulkQueueMsP95 is the WORST origin's p95 queue wait over the bulk queue ring.
    function pathSnapshot() {
      var bulkQueueMsP95 = null;
      Object.keys(states).forEach(function (origin) {
        var st = states[origin];
        if (!st.samples.length) return;
        var p95 = Math.round(percentile95(st.samples));
        if (bulkQueueMsP95 === null || p95 > bulkQueueMsP95) bulkQueueMsP95 = p95;
      });
      var pingP50 = nearestRank(pingSamples, 0.5);
      var pingP99 = nearestRank(pingSamples, 0.99);
      var identityP99 = nearestRank(identitySamples, 0.99);
      return {
        pingRttP50: pingP50 === null ? null : Math.round(pingP50),
        pingRttP99: pingP99 === null ? null : Math.round(pingP99),
        bulkQueueMsP95: bulkQueueMsP95,
        identityDispatchToResponseP99: identityP99 === null ? null : Math.round(identityP99),
      };
    }

    return {
      bulk: bulk,
      stats: stats,
      recordPing: recordPing,
      recordIdentity: recordIdentity,
      pathSnapshot: pathSnapshot,
    };
  }

  // The per-path telemetry tick. ONE interval timer; each tick is a no-op unless the page is
  // visible, and the beacon rides the caller's existing client-diag sender — no new HTTP request.
  // Pure wiring: it never branches on path kind to change behaviour. Returns null-safe
  // start()/stop()/emit() so a harness can drive it with a fake clock and a fake sender.
  function createNetPathTelemetry(options) {
    var opts = options || {};
    var ctmNet = opts.ctmNet !== undefined
      ? opts.ctmNet
      : (typeof window !== 'undefined' ? window.CTMNet : null);
    var sendDiag = typeof opts.sendDiag === 'function' ? opts.sendDiag : null;
    var doc = opts.documentImpl !== undefined
      ? opts.documentImpl
      : (typeof document !== 'undefined' ? document : null);
    var hostname = opts.hostname !== undefined
      ? opts.hostname
      : (typeof location !== 'undefined' && location ? location.hostname : '');
    var intervalMs = (Number.isFinite(opts.intervalMs) && opts.intervalMs > 0)
      ? opts.intervalMs : NET_PATH_TELEMETRY_MS;
    var setIntervalImpl = typeof opts.setIntervalImpl === 'function' ? opts.setIntervalImpl : setInterval;
    var clearIntervalImpl = typeof opts.clearIntervalImpl === 'function' ? opts.clearIntervalImpl : clearInterval;
    var timer = null;

    function visible() {
      if (!doc) return false;
      if (typeof doc.visibilityState === 'string' && doc.visibilityState) return doc.visibilityState === 'visible';
      if (typeof doc.hidden === 'boolean') return !doc.hidden;
      return true;
    }

    // One beacon: `{ pathKind, pingRttP50, pingRttP99, bulkQueueMsP95, identityDispatchToResponseP99 }`.
    function emit() {
      if (!ctmNet || !sendDiag || !visible()) return false;
      var snapshot = typeof ctmNet.pathSnapshot === 'function' ? (ctmNet.pathSnapshot() || {}) : {};
      var details = { pathKind: pathKindOf(hostname) };
      Object.keys(snapshot).forEach(function (key) { details[key] = snapshot[key]; });
      sendDiag('net-path', details);
      return true;
    }

    function start() {
      if (!ctmNet || !sendDiag || timer !== null) return false;
      timer = setIntervalImpl(emit, intervalMs);
      return true;
    }

    function stop() {
      if (timer === null) return false;
      clearIntervalImpl(timer);
      timer = null;
      return true;
    }

    return { start: start, stop: stop, emit: emit };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      createNetScheduler: createNetScheduler,
      createNetPathTelemetry: createNetPathTelemetry,
      pathKindOf: pathKindOf,
      BULK_MAX_INFLIGHT: BULK_MAX_INFLIGHT,
    };
  }
  // A browser page installs the singleton only when fetch exists and nothing else claimed
  // the name; a harness that loads the classic script without fetch still gets the factory.
  if (typeof window !== 'undefined' && typeof window.fetch === 'function' && !window.CTMNet) {
    window.CTMNet = createNetScheduler({
      // Late-bound on purpose: read window.fetch at dispatch time, not at load time, so a
      // page wrapper or a spec mock installed after this script still intercepts bulk reads.
      fetchImpl: function (url, init) { return window.fetch(url, init); },
      now: function () {
        return (window.performance && typeof window.performance.now === 'function')
          ? window.performance.now()
          : Date.now();
      },
      setTimeoutImpl: window.setTimeout.bind(window),
      clearTimeoutImpl: window.clearTimeout.bind(window),
    });
    // The telemetry tick factory rides the same page global; index.html starts it once.
    window.CTMNet.createNetPathTelemetry = createNetPathTelemetry;
  }
})();
