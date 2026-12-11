'use strict';

// Route-level coalescing for the JSON GET probe handlers.
//
// Why this module exists: the setup/probe GETs (GET /api/setup/test-key,
// /api/setup/detect-key, /api/setup/detect-claude-cli, /api/instance/migrate/export) each run a
// real, non-trivial side effect on EVERY request — a `claude auth status` / `codex login status`
// child, an outbound `/v1/messages` (or Memda `/api/models/test-connection`) probe, a shell-env
// read, or a DB VACUUM into a temp file. A page that fires the same probe twice (or five times, or
// a phone + a laptop at the same moment) repeats all of that work for a response that is identical
// by construction. This wrapper answers the repeats from ONE run:
//
//   * while a run for a key is in flight, later callers wait for it (single-flight);
//   * after it settles, callers within `reuseMs` get the same recorded response verbatim;
//   * `reuseMs: 0` keeps only the in-flight sharing (concurrent-only), which is what
//     /api/instance/migrate/export wants so two concurrent `?include_db=1` calls run ONE VACUUM;
//   * the key is `name` + the normalized (sorted) query string, so `?a=1&b=2` and `?b=2&a=1` share,
//     while `?provider=openai` and `?provider=zai` never do.
//
// Prior art: lib/api/landing.js `_probeCoalesced` (single-flight + a 3000 ms post-settle reuse
// window for one repository probe). This is the same shape, generalized to a route table and
// hardened with a response capture + a bounded deadline.
//
// SECRETS: the recorded response body is kept in memory ONLY (never logged, never persisted) and is
// dropped as soon as its reuse window closes. GET /api/setup/detect-key returns raw credentials, so
// that route is additionally loopback-only in lib/auth-rules/init/02.js — this module must never
// grow a log line, a metric label or an error message carrying the captured body.

const DEFAULT_REUSE_MS = 3000;
// The longest child/probe timeout any wrapped handler carries is 15000 ms (`claude auth status`);
// 30 s is the bound that says "this run is stuck", not "this run is slow".
const DEFAULT_DEADLINE_MS = 30000;
// Settled responses are tiny JSON scalars; the cap is here so a caller cannot mint unbounded keys
// (the query string is caller-controlled). Oldest evicted first.
const MAX_SETTLED_KEYS = 64;

/**
 * Normalize a URL query string into a stable key fragment: parameters sorted by name then value, so
 * `?b=2&a=1` and `?a=1&b=2` produce the same fragment. Percent-encoding is applied per component so
 * two different raw spellings of the same decoded pair also collapse.
 */
function normalizeQuery(search) {
  let params;
  try {
    params = new URLSearchParams(String(search || ''));
  } catch (error) {
    // HANDLE: a malformed query degrades to "no query" rather than throwing inside the router.
    return '';
  }
  const pairs = [];
  for (const [key, value] of params.entries()) pairs.push([key, value]);
  pairs.sort((left, right) => {
    if (left[0] !== right[0]) return left[0] < right[0] ? -1 : 1;
    if (left[1] === right[1]) return 0;
    return left[1] < right[1] ? -1 : 1;
  });
  return pairs.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
}

function defaultKeyOf(name, url) {
  return `${name}?${normalizeQuery(url && url.search)}`;
}

/**
 * The capture object a wrapped handler writes into instead of a real ServerResponse. It records the
 * status, the headers and the body so every waiter can be replayed the same response; `end()` is what
 * marks the run complete. `on`/`once`/`removeListener` are no-ops so a handler that attaches a
 * listener (or `res.on('close')` cleanup) does not blow up.
 */
function makeCapture() {
  const capture = {
    statusCode: 200,
    status: 200,
    headersSent: false,
    headers: {},
    body: undefined,
    ended: false,
    _onEnd: null,
  };
  capture.writeHead = function writeHead(status, headersOrMessage, maybeHeaders) {
    capture.status = status;
    capture.statusCode = status;
    capture.headersSent = true;
    const headers = headersOrMessage && typeof headersOrMessage === 'object' ? headersOrMessage : maybeHeaders;
    if (headers && typeof headers === 'object') capture.headers = { ...capture.headers, ...headers };
    return capture;
  };
  capture.setHeader = function setHeader(name, value) {
    capture.headers[name] = value;
    capture.headersSent = true;
    return capture;
  };
  capture.getHeader = function getHeader(name) {
    return capture.headers[name];
  };
  capture.removeHeader = function removeHeader(name) {
    delete capture.headers[name];
  };
  capture.end = function end(body) {
    if (body !== undefined && body !== null) capture.body = body;
    capture.ended = true;
    capture.headersSent = true;
    if (typeof capture._onEnd === 'function') capture._onEnd();
    return capture;
  };
  capture.on = function on() { return capture; };
  capture.once = function once() { return capture; };
  capture.off = function off() { return capture; };
  capture.removeListener = function removeListener() { return capture; };
  return capture;
}

/**
 * Wrap a JSON GET handler so identical requests share one run.
 *
 * @param {string} name        stable probe name; part of the coalescing key and exposed on the
 *                             returned function as `fn.coalescedProbe` so a route-table test can
 *                             assert the wiring without calling the handler.
 * @param {Function} handler   `(req, res, url)` — original handler, run against a capture object.
 * @param {object} [options]
 * @param {number} [options.reuseMs=3000]      post-settle reuse window; `0` = in-flight sharing only.
 * @param {number} [options.deadlineMs=30000]  a run that never ends answers 504 and releases the key.
 * @param {Function} [options.keyOf]           `(url) => string` override for the coalescing key.
 * @param {Function} [options.now]             clock, injectable for tests.
 * @returns {(req, res, url) => Promise<void>}
 */
function coalescedGet(name, handler, options = {}) {
  if (typeof handler !== 'function') throw new TypeError('coalescedGet: handler must be a function');
  const probeName = String(name || 'probe');
  const reuseMs = Number.isFinite(options.reuseMs) ? options.reuseMs : DEFAULT_REUSE_MS;
  const deadlineMs = Number.isFinite(options.deadlineMs) ? options.deadlineMs : DEFAULT_DEADLINE_MS;
  const keyOf = typeof options.keyOf === 'function' ? options.keyOf : null;
  const now = typeof options.now === 'function' ? options.now : Date.now;

  const inflight = new Map(); // key -> Promise<outcome>
  const settled = new Map(); // key -> { at, outcome }

  // Drop anything past its reuse window, then keep the map under the cap by evicting the oldest.
  function pruneSettled() {
    const at = now();
    for (const [key, entry] of settled) {
      if (at - entry.at > reuseMs) settled.delete(key);
    }
    while (settled.size > MAX_SETTLED_KEYS) {
      let oldestKey = null;
      let oldestAt = Infinity;
      for (const [key, entry] of settled) {
        if (entry.at < oldestAt) { oldestAt = entry.at; oldestKey = key; }
      }
      if (oldestKey === null) break;
      settled.delete(oldestKey);
    }
  }

  // One run: drive the handler against a capture and resolve exactly once — on `end()` (ok), on a
  // synchronous throw / rejected promise (error) or on the deadline (timeout).
  function beginRun(req, url) {
    const capture = makeCapture();
    let resolveOutcome;
    const outcome = new Promise((resolve) => { resolveOutcome = resolve; });
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolveOutcome(value);
    };
    const timer = setTimeout(() => finish({ kind: 'timeout' }), deadlineMs);
    capture._onEnd = () => finish({ kind: 'ok', status: capture.status, headers: capture.headers, body: capture.body });

    let returned;
    try {
      returned = handler(req, capture, url);
    } catch (error) {
      // HANDLE: a synchronous throw is a failed probe — every waiter gets probe_failed, and the run
      // is not kept for reuse (see runKey below).
      finish({ kind: 'error' });
      return outcome;
    }
    if (returned && typeof returned.then === 'function') {
      returned.then(undefined, () => {
        // HANDLE: a rejected probe promise is the async twin of the synchronous throw above.
        finish({ kind: 'error' });
      });
    }
    return outcome;
  }

  function runKey(key, req, url) {
    pruneSettled();
    if (reuseMs > 0) {
      const cached = settled.get(key);
      if (cached && now() - cached.at <= reuseMs) return Promise.resolve(cached.outcome);
    }
    const pending = inflight.get(key);
    if (pending) return pending;
    const promise = beginRun(req, url).then((value) => {
      inflight.delete(key);
      if (value.kind === 'ok') {
        if (reuseMs > 0) settled.set(key, { at: now(), outcome: value });
      } else {
        // A failed or timed-out probe is never reused: the next caller must get a fresh run.
        settled.delete(key);
      }
      pruneSettled();
      return value;
    });
    inflight.set(key, promise);
    return promise;
  }

  function replay(res, value) {
    if (!res || res.writableEnded || res.destroyed) return;
    if (value.kind === 'ok') {
      res.writeHead(value.status, value.headers);
      res.end(value.body);
      return;
    }
    const timeout = value.kind === 'timeout';
    res.writeHead(timeout ? 504 : 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: timeout ? 'probe_timeout' : 'probe_failed' }));
  }

  const wrapped = function coalescedProbeGet(req, res, url) {
    const key = keyOf ? (keyOf(url) || defaultKeyOf(probeName, url)) : defaultKeyOf(probeName, url);
    return runKey(key, req, url).then((value) => { replay(res, value); });
  };
  // The route-table seam: a census test reads this to prove a route is wrapped without invoking it.
  wrapped.coalescedProbe = probeName;
  wrapped.coalesceOptions = Object.freeze({ reuseMs, deadlineMs });
  return wrapped;
}

module.exports = { coalescedGet, normalizeQuery, DEFAULT_REUSE_MS, DEFAULT_DEADLINE_MS, MAX_SETTLED_KEYS };
