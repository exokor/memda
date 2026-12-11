(function(global) {
  'use strict';

  function create(deps) {
    deps = deps || {};
    var fetchFn = deps.fetchFn || global.fetch;
    var sleep = deps.sleep || function(delayMs) {
      return new Promise(function(resolve) { global.setTimeout(resolve, delayMs); });
    };
    var random = deps.random || Math.random;
    var now = deps.now || Date.now;

    function parseBody(response) {
      return response.text().then(function(text) {
        if (!text) return null;
        try { return JSON.parse(text); } catch (_) { return null; }
      });
    }

    function retryAfterMs(response) {
      if (!response || !response.headers || typeof response.headers.get !== 'function') return null;
      var raw = response.headers.get('Retry-After');
      if (raw === null || raw === undefined || raw === '') return null;
      var seconds = Number(raw);
      if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
      var atMs = Date.parse(raw);
      return Number.isFinite(atMs) ? Math.max(0, atMs - now()) : null;
    }

    function delayFor(attempt, response, baseMs, capMs, backoffMs) {
      var protocolDelay = retryAfterMs(response);
      var configured = Array.isArray(backoffMs) && backoffMs.length
        ? Math.max(0, Number(backoffMs[Math.min(attempt - 1, backoffMs.length - 1)]) || 0)
        : null;
      var clientDelay = configured === null
        ? Math.max(0, Math.min(capMs, Math.round(
          Math.min(capMs, baseMs * Math.pow(2, Math.max(0, attempt - 1))) * (0.7 + (random() * 0.6))
        )))
        : configured;
      return Math.max(clientDelay, protocolDelay === null ? 0 : protocolDelay);
    }

    function failure(status, body, fallbackMessage) {
      var error = new Error(
        (body && (body.error || body.message || body.code))
        || fallbackMessage
        || (status ? ('HTTP ' + status) : 'Network request failed'),
      );
      error.status = Number(status) || 0;
      error.code = body && body.code ? String(body.code) : '';
      error.serverMessage = body && (body.error || body.message)
        ? String(body.error || body.message)
        : '';
      error.deferred = !!(body && body.deferred === true);
      return error;
    }

    function reliableJsonFetch(url, opts) {
      opts = opts || {};
      var method = String(opts.method || 'GET').toUpperCase();
      var retries = Math.max(0, Number.isFinite(Number(opts.retries)) ? Number(opts.retries) : 3);
      var baseMs = Math.max(0, Number.isFinite(Number(opts.retryBaseMs)) ? Number(opts.retryBaseMs) : 400);
      var capMs = Math.max(baseMs, Number.isFinite(Number(opts.retryCapMs)) ? Number(opts.retryCapMs) : 5000);
      var onRetry = typeof opts.onRetry === 'function' ? opts.onRetry : null;
      var onAttemptFailure = typeof opts.onAttemptFailure === 'function' ? opts.onAttemptFailure : null;
      var retryOn = typeof opts.retryOn === 'function'
        ? opts.retryOn
        : function(status) { return status === 0 || status === 503; };
      var backoffMs = Array.isArray(opts.backoffMs) ? opts.backoffMs.slice() : null;
      var timeoutMs = Math.max(0, Number(opts.timeoutMs) || 0);
      var init = {};
      Object.keys(opts).forEach(function(key) {
        if ([
          'retries', 'retryBaseMs', 'retryCapMs', 'onRetry', 'onAttemptFailure',
          'retryOn', 'backoffMs', 'timeoutMs',
        ].indexOf(key) === -1) init[key] = opts[key];
      });
      var attempt = 0;

      function run() {
        var response = null;
        var timer = null;
        var requestInit = init;
        if (timeoutMs > 0 && typeof global.AbortController === 'function') {
          var controller = new global.AbortController();
          requestInit = Object.assign({}, init, { signal: controller.signal });
          timer = global.setTimeout(function() { controller.abort(); }, timeoutMs);
        }
        var request = Promise.resolve()
          .then(function() { return fetchFn(url, requestInit); })
          .then(function(res) {
            response = res;
            return parseBody(res).then(function(body) {
              if (res.ok) return body;
              throw failure(res.status, body);
            });
          });
        return request
          .then(function(body) {
            if (timer !== null) global.clearTimeout(timer);
            return body;
          }, function(error) {
            if (timer !== null) global.clearTimeout(timer);
            throw error;
          })
          .catch(function(error) {
            var status = Number(error && error.status) || 0;
            var retryable = method === 'GET' && retryOn(status, error) === true;
            var willRetry = retryable && attempt < retries;
            if (onAttemptFailure) onAttemptFailure(error, attempt + 1, willRetry);
            if (!willRetry) {
              if (error && Object.prototype.hasOwnProperty.call(error, 'status')) throw error;
              throw failure(0, null, error && error.message);
            }
            attempt += 1;
            var delayMs = delayFor(attempt, response, baseMs, capMs, backoffMs);
            if (onRetry) onRetry(attempt, delayMs, status === 503 ? 'http_503' : 'network_error');
            return sleep(delayMs).then(run);
          });
      }

      return run();
    }

    function renderPaneError(container, spec) {
      if (!container) return null;
      spec = spec || {};
      while (container.firstChild) container.removeChild(container.firstChild);

      var card = global.document.createElement('div');
      card.className = 'ctm-load-error';
      card.setAttribute('role', 'alert');

      var title = global.document.createElement('strong');
      title.className = 'ctm-load-error-title';
      title.textContent = spec.title || 'Could not load';
      card.appendChild(title);

      if (spec.detail) {
        var detail = global.document.createElement('div');
        detail.className = 'ctm-load-error-detail';
        detail.textContent = String(spec.detail);
        card.appendChild(detail);
      }

      var retry = global.document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn small ctm-load-error-retry';
      retry.textContent = 'Retry';
      retry.addEventListener('click', function() {
        if (typeof spec.onRetry === 'function') spec.onRetry();
      });
      card.appendChild(retry);
      container.appendChild(card);
      return retry;
    }

    return {
      delayFor: delayFor,
      reliableJsonFetch: reliableJsonFetch,
      renderPaneError: renderPaneError,
    };
  }

  var api = create();
  global.CTMNetReliability = { create: create, delayFor: api.delayFor };
  global.reliableJsonFetch = api.reliableJsonFetch;
  global.renderPaneError = api.renderPaneError;
})(window);
