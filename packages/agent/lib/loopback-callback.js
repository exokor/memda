'use strict';

// The one OAuth redirect-listener both interactive
// flows use (tools/slack-mcp.js, skills/mcp-client.js).
//
// Three properties this file exists to guarantee, none of which the inline servers
// it replaces had:
//
//   1. Loopback-only bind, both families. The redirect URI is the literal host
//      `localhost` (a registered contract in both flows), which may resolve to
//      either family, so both 127.0.0.1 and [::1] are bound. A family the host
//      does not implement (EADDRNOTAVAIL / EAFNOSUPPORT on ::1) is skipped with
//      one log line; any other bind failure on either family (EADDRINUSE, EACCES)
//      fails the flow BEFORE the browser is opened, naming the port. At least one
//      family must bind. Nothing here ever binds a wildcard address, so a page on
//      the LAN cannot reach the listener at all.
//
//   2. One consumed-state latch per flow, shared by every listener, set
//      SYNCHRONOUSLY (before the first await) by the single request that is
//      structurally complete: callback path, matching `state`, and a non-empty
//      `code` (success) or an `error` parameter (a genuine OAuth cancellation).
//      Everything else -- wrong path, wrong/missing state, matching state with
//      neither code nor error -- is a 400 and the flow keeps waiting. After the
//      latch is set every later request, on any family, is a 400 "already used".
//      A wrong-state or code-less request therefore can no longer cancel a pending
//      login, and two callbacks racing can never both start a token exchange.
//
//   3. Every terminal path -- completion, OAuth error, exchange failure, timeout --
//      clears the timer and closes every listener.
//
// Everything is injectable (clock, server factory, browser opener, pages, fetch
// caller) so both flows are testable against real loopback listeners with no
// external network and no real `open`.

const http = require('http');

// RFC 8252: bind the loopback IP literals rather than a name, and try
// both families. Order matters only for logs: the IPv4 literal is the one that
// exists on a v4-only host.
const DEFAULT_FAMILIES = ['127.0.0.1', '::1'];

// A host that simply does not implement a family. Skipping these is the
// compatibility half of the pair; everything else is fatal (rule 1 above).
const FAMILY_UNAVAILABLE_CODES = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT']);

function defaultPage(title, message) {
  return '<html><body style="font-family:system-ui;text-align:center;padding:48px">'
    + '<h2>' + title + '</h2><p>' + message + '</p></body></html>';
}

/**
 * Run one interactive OAuth redirect flow against loopback listeners.
 *
 * @param {object} options
 * @param {number}   options.port            Redirect port; the redirect URI stays
 *                                           `http://localhost:<port><path>`.
 * @param {string}   [options.path]          Callback path (default '/callback').
 * @param {string}   options.expectedState   The `state` the authorize URL carried.
 * @param {number}   [options.timeoutMs]     How long the flow waits (default 300000).
 * @param {string}   [options.timeoutMessage]Rejection message for the timeout.
 * @param {Function} options.onComplete      `async ({code, error, params}) => result`,
 *                                           the code exchange + token write. Called
 *                                           at most once, exactly on the latched request.
 * @param {Function} [options.openBrowser]   Called with no arguments, only after at
 *                                           least one family bound (and no fatal bind
 *                                           error). Default: no-op.
 * @param {object}   [options.respond]       `{ success(result) -> html, error(err) -> html }`.
 * @param {Function} [options.createServer]  `(handler, host) -> server`; default `http.createServer`.
 * @param {Function} [options.setTimeout]    Injected timer (fake clocks in tests).
 * @param {Function} [options.clearTimeout]  Injected timer cancel.
 * @param {Function} [options.log]           Log sink; default `console.log`.
 * @param {string}   [options.logPrefix]     Log prefix, so both flows keep their own
 *                                           `[slack-mcp]` / `[mcp-client]` lines.
 * @param {string[]} [options.families]      Loopback literals to bind.
 * @param {Function} [options.onBound]       Observer `(bound) => void` with
 *                                           `[{ host, address }]` right after binding.
 * @returns {Promise<any>} onComplete's result; rejects on bind failure, OAuth
 *                         cancellation (`err.code === 'OAUTH_CANCELLED'`), timeout
 *                         (`OAUTH_TIMEOUT`) or exchange failure (the thrown error).
 */
function startLoopbackCallback(options) {
  const opts = options || {};
  const port = opts.port;
  const callbackPath = opts.path || '/callback';
  const expectedState = opts.expectedState;
  const timeoutMs = opts.timeoutMs === undefined ? 300000 : opts.timeoutMs;
  const timeoutMessage = opts.timeoutMessage
    || 'OAuth flow timed out (' + Math.round(timeoutMs / 1000) + 's). Click Connect again.';
  const onComplete = opts.onComplete;
  const openBrowser = opts.openBrowser || function noBrowser() {};
  const respond = opts.respond || {};
  const createServer = opts.createServer || http.createServer;
  const startTimer = opts.setTimeout || setTimeout;
  const clearTimer = opts.clearTimeout || clearTimeout;
  const log = opts.log || console.log;
  const logPrefix = opts.logPrefix || '[loopback-callback]';
  const families = opts.families || DEFAULT_FAMILIES;
  const onBound = opts.onBound || null;

  if (typeof onComplete !== 'function') {
    throw new TypeError('startLoopbackCallback: onComplete is required');
  }
  if (!Number.isInteger(port) || port <= 0) {
    throw new TypeError('startLoopbackCallback: a numeric port is required');
  }

  return new Promise(function run(resolve, reject) {
    let consumed = false;
    let settled = false;
    let timer = null;
    const bound = [];

    function writePage(res, status, contentType, body) {
      try {
        res.writeHead(status, { 'Content-Type': contentType });
        res.end(body);
      } catch (err) {
        // expected: the browser tab may already be gone (client closed the socket
        // before the redirect completed); answering it is best-effort and the
        // flow's own settlement below is unaffected.
        log(logPrefix + ' could not answer the callback request:', err.message);
      }
    }

    // A page renderer may return a bare html string (200), or `{ status, html }`
    // when the flow's historical status differs (mcp-client answered 500 for a
    // failed token exchange).
    function writeRendered(res, pageFn, arg, title, message, defaultStatus) {
      let rendered = defaultPage(title, message);
      if (typeof pageFn === 'function') {
        try {
          rendered = pageFn(arg);
        } catch (err) {
          // expected: a caller-supplied page renderer must never take down the flow;
          // fall back to the built-in page (the exchange result is already decided).
          log(logPrefix + ' page renderer failed:', err.message);
          rendered = defaultPage(title, message);
        }
      }
      if (rendered && typeof rendered === 'object') {
        writePage(res, rendered.status || defaultStatus, 'text/html', rendered.html);
      } else {
        writePage(res, defaultStatus, 'text/html', rendered);
      }
    }

    function closeListeners() {
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      for (const entry of bound.splice(0)) {
        try {
          entry.server.close();
        } catch (err) {
          // expected: close() throws ERR_SERVER_NOT_RUNNING only when the handle was
          // never listening (or already closed); there is nothing left to release.
          log(logPrefix + ' loopback listener on ' + entry.host + ' already closed:', err.message);
        }
      }
    }

    function settle(err, value) {
      if (settled) return;
      settled = true;
      closeListeners();
      if (err) reject(err);
      else resolve(value);
    }

    async function handleRequest(req, res) {
      let url;
      try {
        url = new URL(req.url, 'http://localhost:' + port);
      } catch (err) {
        // expected: a malformed request-target from something that is not a browser
        // (or from a LAN scanner in the pre-fix shape) is answered 400, not thrown.
        writePage(res, 400, 'text/plain', 'Bad request');
        return;
      }

      if (url.pathname !== callbackPath) {
        writePage(res, 400, 'text/plain', 'Not found');
        return;
      }
      if (consumed) {
        writePage(res, 400, 'text/plain', 'This authorization link was already used.');
        return;
      }

      const returnedState = url.searchParams.get('state');
      const code = url.searchParams.get('code');
      const oauthError = url.searchParams.get('error');

      if (returnedState === null || returnedState !== expectedState) {
        writePage(res, 400, 'text/plain', 'Invalid OAuth state.');
        return;
      }
      if (!code && !oauthError) {
        writePage(res, 400, 'text/plain', 'Missing authorization code.');
        return;
      }

      // The latch. Set synchronously, before the first await below, so a second
      // callback arriving on either family while the exchange is in flight is
      // rejected instead of starting a second exchange.
      consumed = true;

      if (oauthError) {
        const err = new Error('OAuth authorization failed: ' + oauthError);
        err.code = 'OAUTH_CANCELLED';
        err.oauthError = oauthError;
        writeRendered(res, respond.error, err, 'Connection cancelled',
          'Authorization was not granted: ' + oauthError, 200);
        settle(err);
        return;
      }

      let result;
      try {
        result = await onComplete({ code, error: null, params: url.searchParams });
      } catch (err) {
        writeRendered(res, respond.error, err, 'Connection failed', err.message, 200);
        settle(err);
        return;
      }

      writeRendered(res, respond.success, result, 'Connected', 'You can close this tab.', 200);
      settle(null, result);
    }

    function bindOne(host) {
      return new Promise(function attempt(bindResolve) {
        const server = createServer(handleRequest, host);
        function onError(err) {
          server.removeListener('listening', onListening);
          bindResolve({ host, server, err });
        }
        function onListening() {
          server.removeListener('error', onError);
          // A listener that fails AFTER binding (accept-time EMFILE/EACCES, or a
          // socket error) must not become an unhandled 'error' event and take the
          // process down. Drop it, and fail the flow only once no family is left.
          server.on('error', function onLateError(err) {
            const index = bound.findIndex((entry) => entry.server === server);
            if (index >= 0) bound.splice(index, 1);
            log(logPrefix + ' loopback listener on ' + host + ' failed after binding:', err.message);
            if (!settled && bound.length === 0) {
              const failure = new Error('OAuth callback server failed on port ' + port + ': ' + err.message);
              failure.code = err.code || 'OAUTH_BIND_FAILED';
              failure.host = host;
              settle(failure);
            }
          });
          bound.push({ host, server });
          bindResolve({ host, server });
        }
        server.once('error', onError);
        server.once('listening', onListening);
        try {
          server.listen(port, host);
        } catch (err) {
          server.removeListener('listening', onListening);
          server.removeListener('error', onError);
          bindResolve({ host, server, err });
        }
      });
    }

    async function bindAll() {
      const results = await Promise.all(families.map(bindOne));

      // Any failure other than an unimplemented family is fatal, on either family,
      // and is reported before the browser opens -- with the port named.
      const fatal = results.find((r) => r.err && !FAMILY_UNAVAILABLE_CODES.has(r.err.code));
      if (fatal) {
        const message = fatal.err.code === 'EADDRINUSE'
          ? 'Port ' + port + ' is in use. Close any other OAuth flows and try again.'
          : 'OAuth callback server failed on port ' + port + ': ' + fatal.err.message;
        const err = new Error(message);
        err.code = fatal.err.code || 'OAUTH_BIND_FAILED';
        err.host = fatal.host;
        settle(err);
        return;
      }

      for (const skipped of results) {
        if (!skipped.err) continue;
        log(logPrefix + ' loopback family ' + skipped.host + ' unavailable ('
          + skipped.err.code + ') — continuing on the remaining family');
      }

      if (!bound.length) {
        const err = new Error('OAuth callback server could not bind any loopback family on port ' + port);
        err.code = 'OAUTH_BIND_FAILED';
        settle(err);
        return;
      }

      if (onBound) {
        try {
          onBound(bound.map((entry) => ({ host: entry.host, address: entry.server.address() })));
        } catch (err) {
          // expected: an observer must never break the flow -- the listeners are
          // already up and the flow below is unaffected.
          log(logPrefix + ' onBound observer failed:', err.message);
        }
      }

      log(logPrefix + ' OAuth callback listening on port ' + port + ' ('
        + bound.map((entry) => entry.host).join(', ') + ')');

      timer = startTimer(function onTimeout() {
        timer = null;
        const err = new Error(timeoutMessage);
        err.code = 'OAUTH_TIMEOUT';
        settle(err);
      }, timeoutMs);

      try {
        openBrowser();
      } catch (err) {
        // expected: opening a browser is best-effort (headless host, no opener
        // binary); the listener stays up so a pasted redirect still completes it.
        log(logPrefix + ' failed to open browser:', err.message);
      }
    }

    bindAll().catch(function onBindFailure(err) {
      // A throw from the bind phase itself (not a per-family listen error, which
      // bindOne reports as a value) must reject the flow rather than escape as an
      // unhandled rejection.
      settle(err);
    });
  });
}

module.exports = {
  startLoopbackCallback,
  DEFAULT_FAMILIES: Object.freeze(DEFAULT_FAMILIES),
  FAMILY_UNAVAILABLE_CODES,
};
