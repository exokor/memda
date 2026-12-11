'use strict';
// Memda client transport.
//
// This module is the ONE place the Memda client is allowed to touch the
// network. The view-boundary lint (bin/memda-view-boundary-lint.js) forbids
// `fetch(`/`XMLHttpRequest`/`MD.api`/`window.api` everywhere under
// public/js/memda/** EXCEPT this file, so any future view must take its
// `api` from the shell ctx rather than reaching for a global.
//
// UMD wrapper mirrors public/js/memda/shell.js: usable as a browser
// global (`window.MemdaTransport`) and via Node `require` for unit tests.
(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaTransport = api;
})(typeof window !== 'undefined' ? window : globalThis, function() {
  'use strict';

  // Same base URL the legacy client used: memda-core.js resolves
  // `memdaBase` to '' (relative, through the CTM proxy at /api/memda/*)
  // when the direct daemon port is unreachable, which is the normal case.
  var DEFAULT_BASE = '';

  function authToken() {
    try {
      var state = (typeof window !== 'undefined' && window._ctmState) || null;
      return state && state.token ? String(state.token) : '';
    } catch (error) {
      // Cross-origin / sandboxed reads of window._ctmState can throw; an
      // unauthenticated request is the correct fallback.
      void error;
      return '';
    }
  }

  function authHeaders() {
    var headers = {};
    var token = authToken();
    if (token) headers.Authorization = 'Bearer ' + token;
    return headers;
  }

  function copyOwnProps(err, data) {
    if (!data || typeof data !== 'object') return err;
    for (var key in data) {
      if (Object.prototype.hasOwnProperty.call(data, key) && !(key in err)) err[key] = data[key];
    }
    return err;
  }

  function parseError(response) {
    return response.json().catch(function(error) {
      void error;
      return {};
    }).then(function(data) {
      var message = (data && data.error) || response.statusText || ('HTTP ' + response.status);
      var err = new Error(message);
      err.status = response.status;
      return copyOwnProps(err, data);
    }).then(function(err) {
      throw err;
    });
  }

  // The streaming failure path. Unlike parseError this reads the
  // body as TEXT first — a streaming endpoint rejects with a JSON error object
  // (412 MODEL_CAPABILITY_MISSING carries `alternatives`/`missing`/
  // `currentProvider`) but a crashed daemon answers with a bare HTML/text body,
  // and the old inline `_streamChat` surfaced that raw text as the message.
  function parseStreamError(response) {
    return response.text().then(function(text) {
      var data = null;
      try {
        data = JSON.parse(text);
      } catch (error) {
        // expected: a non-JSON error body (HTML/proxy text) is reported through
        // its raw text below.
        void error;
        data = null;
      }
      var message = (data && (data.message || data.error)) || text || response.statusText || ('HTTP ' + response.status);
      var err = new Error(message);
      err.status = response.status;
      return copyOwnProps(err, data);
    }).then(function(err) {
      throw err;
    });
  }

  function streamEventError(event) {
    var err = new Error((event && (event.message || event.error)) || 'Stream error');
    return copyOwnProps(err, event);
  }

  // POST `base + '/api/memda' + path` and read the SSE frames the
  // Memda chat endpoint emits (`data: {json}\n`). `onEvent` is called for every
  // progress frame; `done` resolves with the final reply, `error` rejects with
  // the parsed error object. This is the ONE streaming parser — the moved
  // conversation must not grow a second copy.
  function requestStream(base, path, body, opts) {
    opts = opts || {};
    var token = authToken();
    var sep = path.indexOf('?') >= 0 ? '&' : '?';
    var url = base + '/api/memda' + path + (token ? sep + 'token=' + encodeURIComponent(token) : '');
    var init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' },
      signal: opts.signal,
    };
    if (body !== undefined && body !== null) init.body = JSON.stringify(body);
    return fetch(url, init).then(function(response) {
      if (!response.ok) return parseStreamError(response);
      var reader = response.body.getReader();
      var decoder = new TextDecoder();
      var buffer = '';
      return new Promise(function(resolve, reject) {
        function readChunk() {
          reader.read().then(function(result) {
            if (result.done) {
              resolve({ reply: null, data: null, complete: false });
              return;
            }
            buffer += decoder.decode(result.value, { stream: true });
            // Keep an incomplete trailing line in the buffer.
            var lines = buffer.split('\n');
            buffer = lines.pop();
            for (var i = 0; i < lines.length; i += 1) {
              var line = lines[i];
              if (line.indexOf('data: ') !== 0) continue;
              var event = null;
              try {
                event = JSON.parse(line.slice(6));
              } catch (error) {
                // expected: a partial/keepalive frame; the next chunk completes it.
                void error;
                console.warn('[MEMDA] Failed to parse SSE event:', line);
                continue;
              }
              if (event && event.type === 'done') {
                // The reply is here — stop reading.
                reader.cancel().catch(function(error) { void error; });
                resolve({ reply: event.reply || 'No response', data: event.data || event, complete: true });
                return;
              }
              if (event && event.type === 'error') {
                reader.cancel().catch(function(error) { void error; });
                reject(streamEventError(event));
                return;
              }
              if (typeof opts.onEvent === 'function') opts.onEvent(event);
            }
            readChunk();
          }).catch(function(error) {
            // AbortError must stay identifiable: the conversation treats a
            // user cancel differently from a transport failure.
            reject(error);
          });
        }
        readChunk();
      });
    });
  }

  function request(base, method, path, body, opts) {
    opts = opts || {};
    var url = base + '/api/memda' + path;
    var init = {
      method: method,
      headers: authHeaders(),
      signal: opts.signal,
    };
    if (body !== undefined && body !== null) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return fetch(url, init).then(function(response) {
      if (!response.ok) return parseError(response);
      if (response.status === 204) return null;
      return response.json();
    });
  }

  function desktop(options) {
    options = options || {};
    var base = options.base == null ? DEFAULT_BASE : String(options.base);
    return {
      base: base,
      get: function(path, opts) { return request(base, 'GET', path, undefined, opts); },
      post: function(path, body, opts) { return request(base, 'POST', path, body, opts); },
      // The Memory surface's per-fact verdicts (confirm/dispute/retract/
      // restore) are `PUT /api/memda/knowledge/:id` — the one verb the moved
      // Knowledge logic used that the transport did not yet expose.
      put: function(path, body, opts) { return request(base, 'PUT', path, body, opts); },
      patch: function(path, body, opts) { return request(base, 'PATCH', path, body, opts); },
      del: function(path, opts) { return request(base, 'DELETE', path, undefined, opts); },
      // The SSE streaming transport the moved conversation uses.
      // `path` may carry its own query (`'/chat?stream=1'`); the token is
      // appended by the transport, never by the caller.
      stream: function(path, body, opts) { return requestStream(base, path, body, opts); },
    };
  }

  function abortError() {
    var err;
    if (typeof DOMException === 'function') err = new DOMException('Aborted', 'AbortError');
    else { err = new Error('Aborted'); err.name = 'AbortError'; }
    return err;
  }

  function codeError(code, message) {
    var err = new Error(message || code);
    err.code = code;
    return err;
  }

  function sleep(ms, signal) {
    return new Promise(function(resolve, reject) {
      if (signal && signal.aborted) { reject(abortError()); return; }
      var timer = setTimeout(function() { cleanup(); resolve(); }, Math.max(0, Number(ms) || 0));
      function onAbort() { cleanup(); reject(abortError()); }
      function cleanup() {
        clearTimeout(timer);
        if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
      }
      if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  // A cancel must land even when the request underneath is still in flight: the
  // phone's private API forwards the signal, but the outbox write and the history
  // poll are both awaited here, so each one races the caller's abort too.
  function withAbort(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise(function(resolve, reject) {
      function cleanup() {
        if (typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
      }
      function onAbort() { cleanup(); reject(abortError()); }
      if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
      promise.then(function(value) { cleanup(); resolve(value); }, function(error) { cleanup(); reject(error); });
    });
  }

  // ── The phone transport ─────────────────────────────────────
  //
  // The phone reaches Memda through CTM's OWN leased private API
  // (public/m/private-api.js: `request(path, {method, body, signal, timeoutMs})`
  // → parsed JSON, throwing on `!res.ok`), not through `fetch`. The phone is
  // also the only surface whose chat send goes through the durable relay outbox
  // (`memda.send_message`), so `stream()` maps onto that instead of SSE.

  // A phone chat turn is queued, not synchronous: `relaySend` (the phone's
  // `enqueueRemoteReply`) resolves with the DURABLE OUTBOX ENTRY as soon as the
  // command has been accepted for delivery — the server's `reply` arrives later,
  // on the outbox drain. So the reply is normally read back by polling the
  // thread's history. A caller that hands us a relaySend which *does* carry the
  // server payload (an already-delivered `{reply}` / `{result:{reply}}`) is
  // short-circuited: that is the server handler's own reply, and polling for it
  // would only race with the row it came from.
  function relayReply(result) {
    if (!result || typeof result !== 'object') return null;
    var candidates = [result, result.result, result.response, result.response && result.response.result];
    for (var i = 0; i < candidates.length; i += 1) {
      var candidate = candidates[i];
      if (!candidate || typeof candidate !== 'object') continue;
      var reply = candidate.reply;
      if (typeof reply === 'string' && reply.length > 0) {
        return { reply: reply, data: candidate.data || candidate, complete: true };
      }
    }
    return null;
  }

  // The durable row identity of an assistant turn, used to decide whether a
  // history read contains a NEWER reply than the baseline taken at send time.
  function assistantKey(message) {
    if (!message || typeof message !== 'object') return '';
    var id = message.uuid || message.id || message.message_id || message.messageId;
    if (id) return String(id);
    return [String(message.created_at || message.timestamp || ''), String(message.text || message.content || '').length].join('|');
  }

  function assistantKeys(messages) {
    var seen = {};
    (Array.isArray(messages) ? messages : []).forEach(function(message) {
      if (String(message && message.role || '') !== 'assistant') return;
      var key = assistantKey(message);
      if (key) seen[key] = true;
    });
    return seen;
  }

  function historyRows(payload) {
    if (!payload) return [];
    if (Array.isArray(payload)) return payload;
    if (Array.isArray(payload.data)) return payload.data;
    if (Array.isArray(payload.messages)) return payload.messages;
    return [];
  }

  // The reply node in the SAME shape `chat-conversation.js` reads from a desktop
  // SSE `done` frame (`echo.messageId`, `context_sources`, `stop_reason`,
  // `parts`) — it never has to know which surface it is on.
  function replyEcho(message) {
    var echo = { messageId: assistantKey(message) || undefined };
    if (Array.isArray(message.parts)) echo.parts = message.parts;
    if (Array.isArray(message.context_sources)) echo.context_sources = message.context_sources;
    if (message.stop_reason != null) echo.stop_reason = message.stop_reason;
    return echo;
  }

  // Mirrors the relay handler's normalization (server.js `_sendRemoteMemdaThreadMessage`):
  // the default aliases are ONE thread in Memda's brain, so polling must look in
  // the same place the send wrote to.
  function normalizeThreadId(id) {
    var value = String(id == null ? '' : id).trim();
    var lower = value.toLowerCase();
    if (!value || lower === 'default' || lower === 'memda-default' || lower === 'memda-default-chat') return 'default';
    return value;
  }

  function phoneRelayBody(body) {
    body = body || {};
    var relayBody = { session_id: normalizeThreadId(body.session_id), text: body.message == null ? '' : String(body.message) };
    if (Array.isArray(body.attachments) && body.attachments.length > 0) relayBody.attachments = body.attachments;
    ['model', 'provider', 'model_registry_id', 'model_provider_id'].forEach(function(key) {
      if (body[key] != null && body[key] !== '') relayBody[key] = body[key];
    });
    return relayBody;
  }

  function phone(privateApi, options) {
    options = options || {};
    var relaySend = typeof options.relaySend === 'function' ? options.relaySend : null;
    // Optional: (relaySend result) → Promise of the delivery outcome — `{reply}`,
    // `null` (delivered, reply not carried) or a rejection with the server's
    // error. Raced against the history poll so a failed turn surfaces at once.
    var relayOutcome = typeof options.relayOutcome === 'function' ? options.relayOutcome : null;
    var pollMs = Number(options.pollMs) > 0 ? Number(options.pollMs) : 2000;
    var replyTimeoutMs = Number(options.replyTimeoutMs) > 0 ? Number(options.replyTimeoutMs) : 600000;

    function request(method, path, body, opts) {
      opts = opts || {};
      if (!privateApi || typeof privateApi.request !== 'function') {
        return Promise.reject(new Error('MemdaTransport.phone: a private API with request() is required'));
      }
      return Promise.resolve()
        .then(function() {
          return privateApi.request('/api/memda' + path, { method: method, body: body, signal: opts.signal });
        })
        .catch(function(err) {
          // Match desktop()'s error shape: the JSON body's own properties
          // (`code`, `alternatives`, `missing`, …) sit on the thrown error, so a
          // 412 MODEL_CAPABILITY_MISSING reads the same on both surfaces. The
          // phone's private API carries them on `.payload`.
          if (err && typeof err === 'object' && err.payload && typeof err.payload === 'object') copyOwnProps(err, err.payload);
          throw err;
        });
    }

    function streamChat(body, opts) {
      opts = opts || {};
      var signal = opts.signal;
      var threadId = phoneRelayBody(body).session_id;
      var baseline = null;

      function readHistory() {
        return withAbort(
          request('GET', '/chat/history?session_id=' + encodeURIComponent(threadId) + '&limit=50', undefined, { signal: signal }),
          signal,
        );
      }

      return readHistory()
        .catch(function(error) {
          if (error && error.name === 'AbortError') throw error;
          // expected: a failed baseline read only costs a possible false
          // positive on an OLD assistant turn; the send must still go out.
          return null;
        })
        .then(function(payload) {
          baseline = assistantKeys(historyRows(payload));
          if (!relaySend) throw new Error('MemdaTransport.phone: relaySend is required to stream on the phone');
          return withAbort(relaySend('memda.send_message', phoneRelayBody(body)), signal);
        })
        .then(function(result) {
          var immediate = relayReply(result);
          if (immediate) return immediate;
          var outcome = relayOutcome ? relayOutcome(result) : null;
          var decided = false;
          // Settles only on a decisive outcome (a carried reply or a failure); a
          // `null` outcome (delivered, no reply carried) leaves the poll to find it.
          var decisive = outcome && typeof outcome.then === 'function'
            ? new Promise(function(resolve, reject) {
              outcome.then(function(value) {
                var carried = relayReply(value);
                if (carried) resolve(carried);
              }, reject);
            })
            : null;
          // Once the outcome decides, the pending poll sleep is cancelled so no
          // timer outlives the turn (it would keep a page or a test process busy).
          var pollStop = decisive ? new AbortController() : null;
          if (pollStop && signal && typeof signal.addEventListener === 'function') {
            if (signal.aborted) pollStop.abort();
            else signal.addEventListener('abort', function() { pollStop.abort(); }, { once: true });
          }
          var deadline = Date.now() + replyTimeoutMs;
          function poll() {
            if (decided) return null;
            if (Date.now() >= deadline) {
              throw codeError('relay_reply_timeout', 'Memda did not answer this phone message in time.');
            }
            return sleep(pollMs, pollStop ? pollStop.signal : signal).then(function() { return decided ? null : readHistory(); }).then(function(payload) {
              if (decided) return null;
              var rows = historyRows(payload);
              var fresh = null;
              rows.forEach(function(message) {
                if (String(message && message.role || '') !== 'assistant') return;
                var key = assistantKey(message);
                if (!key || baseline[key]) return;
                fresh = message;
              });
              if (fresh) return { reply: String(fresh.text != null ? fresh.text : (fresh.content || '')), data: replyEcho(fresh), complete: true };
              return poll();
            });
          }
          var polling = poll();
          if (!decisive) return polling;
          function decide() {
            decided = true;
            pollStop.abort();
          }
          return Promise.race([polling, decisive]).then(function(value) {
            decide();
            return value;
          }, function(error) {
            decide();
            throw error;
          });
        });
    }

    return {
      get: function(path, opts) { return request('GET', path, undefined, opts); },
      post: function(path, body, opts) { return request('POST', path, body, opts); },
      put: function(path, body, opts) { return request('PUT', path, body, opts); },
      patch: function(path, body, opts) { return request('PATCH', path, body, opts); },
      del: function(path, opts) { return request('DELETE', path, undefined, opts); },
      // Only the chat conversation streams on the phone: the relay outbox is the
      // one send path, and a view that asks for anything else gets a
      // typed refusal instead of a silent hang.
      stream: function(path, body, opts) {
        var pathOnly = String(path || '').split('?')[0];
        if (pathOnly !== '/chat') {
          return Promise.reject(codeError('stream_unsupported_on_phone', 'Streaming ' + pathOnly + ' is not available on the phone.'));
        }
        return streamChat(body, opts);
      },
    };
  }

  return { desktop: desktop, phone: phone, DEFAULT_BASE: DEFAULT_BASE };
});
