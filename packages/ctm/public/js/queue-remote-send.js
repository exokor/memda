(function () {
  'use strict';
  // Queue remote send.
  //
  // ROOT CAUSE this exists to fix: a Queue item with a screenshot, sent to a session that runs
  // on another machine, moved the image bytes three more times AT SEND (hub→browser→hub→box) through a
  // fetch with no timeout or progress, pasted the plan with holds timed in the browser while ignoring
  // each step's result, and marked the item sent with no acknowledgement — the row said "pending".
  //
  // Fix:
  //   * copy the image to the owner at ATTACH, from the attach-time Blob, with XHR upload progress.
  //   * Send is ONE POST /api/sessions/:id/queue-send the owner runs through its own queue write path
  //        (box-local holds). The owner resolves images by sha256; a missing one is 409 image_missing,
  //        answered by copying exactly those images and repeating the SAME txnId once.
  //   * txnId = 'qs:<itemId>:<attempt>' minted once per user Send; the owner dedupes by it.
  //   * 'on-box' (= sent) only on 200 {delivered:true}. No answer within the budget, an abort after
  //        the request was written, or a 503 is 'unknown' (recovery: review). Never auto-retried.
  //   * the row shows copying image n% (ETA after 2 samples) → sending to <box> — can't cancel;
  //        Cancel aborts the copy, and is offered only before the queue-send request is written.
  //
  // Pure client module (no DOM writes; it hands the page an HTML string), shared with node tests via
  // module.exports, mirroring public/js/terminal-queue-plan.js.

  var HEX64_RE = /^[a-f0-9]{64}$/;
  var EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
  var TXN_SAFE_RE = /[^A-Za-z0-9_-]/g;
  var BUDGET_FLOOR_MS = 15000;
  var BUDGET_CEILING_MS = 120000;
  var COPY_STALL_MS = 60000;
  var MAX_COPY_RECORDS = 32;
  var RENDER_THROTTLE_MS = 200;
  // Server-side holds the owner sleeps through (terminal-queue-plan.js TEXT/IMAGE_PASTE_HOLD_MS); they
  // are added to the reply budget so a many-image item is not reported 'unknown' while it is pasting.
  var TEXT_HOLD_MS = 250;
  var IMAGE_HOLD_MS = 1200;

  var copies = new Map(); // hub image filename -> copy record
  var sends = new Map();  // queue item id -> { phase: 'copying'|'written', box, controller, keys }
  var renderTimer = null;
  var pendingRender = null;

  // The browser's fetch/setTimeout/clearTimeout must be called with the global as `this` (an unbound
  // copy throws "Illegal invocation"), so the defaults are wrappers, never the bare functions.
  function _env(input) {
    var g = typeof globalThis !== 'undefined' ? globalThis : {};
    return {
      fetch: (input && input.fetchImpl) || function (url, init) { return g.fetch(url, init); },
      xhr: (input && input.xhrFactory) || function () { return new g.XMLHttpRequest(); },
      now: (input && input.now) || function () { return Date.now(); },
      setTimeout: (input && input.setTimeoutFn) || function (fn, ms) { return g.setTimeout(fn, ms); },
      clearTimeout: (input && input.clearTimeoutFn) || function (handle) { return g.clearTimeout(handle); },
    };
  }

  function _basename(img) {
    var source = String((img && (img.filename || img.path || img.file_path)) || '');
    return source.split(/[\\/]/).filter(Boolean).pop() || '';
  }

  function _ext(name) {
    var m = EXT_RE.exec(String(name || ''));
    return m ? m[1].toLowerCase() : 'png';
  }

  function _boxName(session) {
    var meta = (session && session.meta) || session || {};
    var lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
    return String(lib ? lib.nameOf(meta, lib.ANOTHER) : (meta.machineName || 'the box'));
  }

  /** the client's reply budget, clamp(2·rto + 10 s, 15 s, 120 s), plus the item's own holds. */
  function budgetFor(session, imageCount) {
    var links = typeof globalThis !== 'undefined' ? globalThis.CTMRelayLinkState : null;
    var q = links && typeof links.tierForSession === 'function' ? links.tierForSession(session) : null;
    var rto = q && Number(q.rtoMs) > 0 ? Number(q.rtoMs) : 0;
    var base = Math.min(BUDGET_CEILING_MS, Math.max(BUDGET_FLOOR_MS, 2 * rto + 10000));
    var n = Math.max(0, Number(imageCount) || 0);
    return base + n * IMAGE_HOLD_MS + (n + 1) * TEXT_HOLD_MS;
  }

  function _scheduleRender(render) {
    if (typeof render !== 'function') return;
    pendingRender = render;
    if (renderTimer) return;
    var env = _env();
    if (typeof env.setTimeout !== 'function') { render(); return; }
    renderTimer = env.setTimeout(function () {
      renderTimer = null;
      var fn = pendingRender;
      pendingRender = null;
      try { if (fn) fn(); } catch (e) { console.warn('[queue-remote-send] render failed:', e && e.message); } // REPORT: a paint failure must not break the send
    }, RENDER_THROTTLE_MS);
  }

  /**
   * copy one image's bytes to the machine that owns `sessionId`, with upload progress.
   * Resolves { ok:true, sha256, path, filename } | { ok:false, code, message, retryable }.
   */
  function precopy(input) {
    input = input || {};
    var env = _env(input);
    var sessionId = String(input.sessionId || '');
    var filename = String(input.filename || 'queue-image.png');
    var blob = input.blob;
    var signal = input.signal;
    var stallMs = Number(input.stallMs) > 0 ? Number(input.stallMs) : COPY_STALL_MS;
    return new Promise(function (resolve) {
      if (signal && signal.aborted) return resolve({ ok: false, code: 'canceled', message: 'Copy canceled', retryable: true });
      var xhr = env.xhr();
      var settled = false;
      var stallTimer = null;
      var onAbort = null;
      function finish(result) {
        if (settled) return;
        settled = true;
        if (stallTimer != null) env.clearTimeout(stallTimer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        resolve(result);
      }
      var stalled = false;
      // once the whole body has been handed to the transport, "no progress for stallMs" no
      // longer means the copy is stuck — there is nothing left to send and the request is only waiting
      // for the reply. Clearing here (and never re-arming) mirrors the shared uploader (ctm-uploader.js)
      // the reply wait is then bounded by the request-level signal/budget only, never re-sent.
      var fullySent = false;
      function noteBodySent() {
        if (fullySent) return;
        fullySent = true;
        if (stallTimer != null) { env.clearTimeout(stallTimer); stallTimer = null; }
      }
      function armStall() {
        if (fullySent) return;
        if (stallTimer != null) env.clearTimeout(stallTimer);
        stallTimer = env.setTimeout(function () { stalled = true; xhr.abort(); }, stallMs);
      }
      var url = '/api/sessions/' + encodeURIComponent(sessionId) + '/images?filename=' + encodeURIComponent(filename)
        + '&token=' + encodeURIComponent(String(input.token || ''));
      xhr.open('POST', url, true);
      xhr.setRequestHeader('Content-Type', (blob && blob.type) || 'image/png');
      if (input.requestId) xhr.setRequestHeader('X-CTM-Upload-Request-Id', String(input.requestId));
      if (xhr.upload) {
        xhr.upload.onprogress = function (event) {
          var total = event && event.lengthComputable ? event.total : ((blob && blob.size) || 0);
          if (event && event.lengthComputable && event.loaded >= Math.max(1, event.total)) noteBodySent();
          armStall();
          if (typeof input.onProgress === 'function') input.onProgress(event ? event.loaded : 0, total);
        };
        xhr.upload.onload = function () { noteBodySent(); };
      }
      xhr.onload = function () {
        var body = null;
        try { body = JSON.parse(xhr.responseText || 'null'); } catch (e) { body = null; } /* expected: a non-JSON error body falls to the status mapping below */
        var status = Number(xhr.status) || 0;
        if (status >= 200 && status < 300 && body && HEX64_RE.test(String(body.sha256 || ''))) {
          return finish({ ok: true, sha256: body.sha256, path: String(body.path || ''), filename: String(body.filename || '') });
        }
        var message = (body && (body.error || body.message)) || ('Copy failed (' + status + ')');
        finish({ ok: false, code: (body && body.code) || (status === 503 ? 'machine_unreachable' : 'image_copy_failed'), message: message, retryable: status === 503 || status === 0 });
      };
      xhr.onerror = function () { finish({ ok: false, code: 'image_copy_failed', message: 'Network error while copying the image', retryable: true }); };
      xhr.onabort = function () {
        finish(stalled
          ? { ok: false, code: 'image_copy_stalled', message: 'The copy stopped moving', retryable: true }
          : { ok: false, code: 'canceled', message: 'Copy canceled', retryable: true });
      };
      if (signal) {
        onAbort = function () { xhr.abort(); };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      armStall();
      xhr.send(blob);
    });
  }

  function _evictCopies() {
    if (copies.size <= MAX_COPY_RECORDS) return;
    copies.forEach(function (rec, key) {
      if (copies.size > MAX_COPY_RECORDS && rec.state !== 'copying') copies.delete(key);
    });
  }

  /**
   * at attach: start (or join) the copy of the image the hub stored as `hubName`. The record keeps the
   * Blob, progress samples and, on success, owner = { machine, sha256, path, sessionId }.
   */
  function startCopy(input) {
    try {
      return _startCopy(input || {});
    } catch (error) {
      // REPORT: the attach-time copy is an optimisation — it must never fail the hub upload it rides on.
      // Send still works: the owner answers image_missing and the copy runs then.
      console.warn('[queue-remote-send] attach copy could not start:', error && error.message ? error.message : error);
      return null;
    }
  }

  function _startCopy(input) {
    var key = String(input.hubName || '');
    if (!key) return null;
    var sessionId = String(input.sessionId || '');
    var prior = copies.get(key);
    if (!input.force && prior && prior.sessionId === sessionId && (prior.state === 'copying' || prior.state === 'done')) return prior;
    if (prior && prior.state === 'copying' && prior.controller) prior.controller.abort(); // a forced copy replaces a stale one
    var env = _env(input);
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var rec = {
      key: key, sessionId: sessionId, machine: _boxName(input.session), state: 'copying',
      loaded: 0, total: (input.blob && input.blob.size) || 0, samples: [], blob: input.blob || (prior && prior.blob) || null,
      owner: null, error: null, controller: controller, render: input.render,
    };
    copies.set(key, rec);
    _evictCopies();
    rec.promise = precopy({
      sessionId: sessionId, blob: rec.blob, filename: input.filename || key, token: input.token,
      signal: controller && controller.signal, requestId: 'precopy:' + sessionId + ':' + key,
      xhrFactory: input.xhrFactory, setTimeoutFn: input.setTimeoutFn, clearTimeoutFn: input.clearTimeoutFn, stallMs: input.stallMs,
      onProgress: function (loaded, total) {
        rec.loaded = loaded;
        if (total) rec.total = total;
        rec.samples.push({ t: env.now(), loaded: loaded });
        if (rec.samples.length > 8) rec.samples.shift();
        _scheduleRender(rec.render);
      },
    }).then(function (result) {
      if (result.ok) {
        rec.state = 'done';
        rec.owner = { machine: rec.machine, sha256: result.sha256, path: result.path, sessionId: sessionId, ext: _ext(result.filename || key) };
      } else {
        rec.state = result.code === 'canceled' ? 'canceled' : 'failed';
        rec.error = result;
      }
      _scheduleRender(rec.render);
      return result;
    });
    _scheduleRender(rec.render);
    return rec;
  }

  /** The owner copy this image already has (attach-time record or a stored item.images[i].owner). */
  function ownerFor(img, sessionId) {
    if (!img) return null;
    if (img.owner && img.owner.sha256 && (!img.owner.sessionId || img.owner.sessionId === sessionId)) return img.owner;
    var rec = copies.get(_basename(img));
    if (rec && rec.state === 'done' && rec.owner && rec.sessionId === sessionId) {
      img.owner = rec.owner; // item.images[i].owner = { machine, sha256, path }
      return rec.owner;
    }
    return null;
  }

  function _copyLabel(recs) {
    var loaded = 0;
    var total = 0;
    var eta = null;
    recs.forEach(function (rec) {
      loaded += rec.loaded || 0;
      total += rec.total || 0;
      var s = rec.samples;
      if (s.length >= 2) {
        var rate = (s[s.length - 1].loaded - s[0].loaded) / Math.max(1, s[s.length - 1].t - s[0].t);
        if (rate > 0) eta = Math.max(eta || 0, ((rec.total || 0) - (rec.loaded || 0)) / rate);
      }
    });
    var pct = total ? Math.min(100, Math.floor((loaded / total) * 100)) : 0;
    return 'copying image ' + pct + '%' + (eta != null ? ' · ~' + Math.max(1, Math.ceil(eta / 1000)) + ' s left' : '');
  }

  /** the live state of a row, or null when nothing remote is in flight for it. */
  function rowState(item) {
    if (!item) return null;
    var images = Array.isArray(item.images) ? item.images : [];
    var copying = images.map(function (img) { return copies.get(_basename(img)); })
      .filter(function (rec) { return rec && rec.state === 'copying'; });
    var keys = copying.map(function (rec) { return rec.key; });
    var send = sends.get(String(item.id || ''));
    if (send && send.phase === 'written') return { label: 'sending to ' + send.box + ' — can\'t cancel', cancellable: false, keys: [] };
    if (copying.length) return { label: _copyLabel(copying), cancellable: true, keys: keys };
    if (send) return { label: 'sending to ' + send.box, cancellable: true, keys: [] };
    return null;
  }

  /** The row's state as HTML (the page passes its escHtml). Empty string when there is nothing to show. */
  function rowHtml(item, esc) {
    var st = rowState(item);
    if (!st) return '';
    var e = typeof esc === 'function' ? esc : function (v) { return String(v); };
    var cancel = st.cancellable
      ? ' <button type="button" class="qp-remote-cancel" data-qrs-item="' + e(String(item.id || '')) + '" data-qrs-copies="' + e(st.keys.join(',')) + '" onclick="QueueRemoteSend.cancelFromButton(this)" style="background:none;border:1px solid var(--border);color:var(--fg-dim);cursor:pointer;font-size:9px;padding:0 4px;border-radius:3px;">Cancel</button>'
      : '';
    return '<span class="qp-remote-state" data-qrs-state style="font-size:9px;color:var(--accent);margin-right:4px;">' + e(st.label) + '</span>' + cancel;
  }

  /** Cancel: abort the item's copies and its send, unless the queue-send request is already written. */
  function cancel(itemId, copyKeys) {
    var send = sends.get(String(itemId || ''));
    if (send && send.phase === 'written') return false;
    var did = false;
    (copyKeys || []).concat(send ? send.keys : []).forEach(function (key) {
      var rec = copies.get(key);
      if (rec && rec.state === 'copying' && rec.controller) { rec.controller.abort(); did = true; }
    });
    if (send && send.controller) { send.controller.abort(); did = true; }
    return did;
  }

  function cancelFromButton(button) {
    var ds = (button && button.dataset) || {};
    return cancel(ds.qrsItem, String(ds.qrsCopies || '').split(',').filter(Boolean));
  }

  /** one txnId per user Send; the attempt ordinal is kept on the item and a time suffix keeps a reload unique. */
  function mintTxnId(item, now) {
    var n = (Number(item && item._qsAttempt) || 0) + 1;
    if (item) item._qsAttempt = n;
    var id = String((item && item.id) || 'item').replace(TXN_SAFE_RE, '_').slice(0, 48);
    return 'qs:' + id + ':' + n + '-' + Number(now || Date.now()).toString(36);
  }

  async function _sourceBlob(img, token, env, signal) {
    var rec = copies.get(_basename(img));
    if (rec && rec.blob) return rec.blob;
    var res = await env.fetch('/api/images/file/' + encodeURIComponent(_basename(img)) + '?token=' + encodeURIComponent(token), { signal: signal });
    if (!res || !res.ok) return null;
    return res.blob();
  }

  /**
   * Makes sure the owner holds each image in `list`: joins an attach-time copy, or copies now (from the
   * kept Blob, else the hub's bytes). Resolves { ok:true, shas: Map(img -> {sha256, ext}) } or a verdict.
   */
  async function _ensureCopies(list, ctx, force) {
    var shas = new Map();
    for (var i = 0; i < list.length; i++) {
      var img = list[i];
      var name = _basename(img);
      var known = !force && ownerFor(img, ctx.sessionId);
      var rec = copies.get(name);
      if (!force && rec && rec.state === 'copying' && rec.sessionId === ctx.sessionId) {
        ctx.send.keys.push(name);
        ctx.onState('copying', {});
        var joined = await rec.promise;
        if (!joined.ok) return { ok: false, code: joined.code, message: joined.message, retryable: joined.retryable };
        known = ownerFor(img, ctx.sessionId);
      }
      if (!known && !force) {
        var stem = name.replace(EXT_RE, '');
        // The hub's store is content-addressed too: a 64-hex stem IS the sha256, so the owner can be
        // asked first and only a missing image is copied (have/want).
        if (HEX64_RE.test(stem)) { shas.set(img, { sha256: stem, ext: _ext(name) }); continue; }
      }
      if (!known) {
        if (ctx.signal && ctx.signal.aborted) return { ok: false, code: 'canceled', message: 'Send canceled', retryable: true };
        var blob = await _sourceBlob(img, ctx.token, ctx.env, ctx.signal).catch(function (e) {
          return { _error: e }; // HANDLE: a failed hub read is reported below as image_source_unavailable / canceled
        });
        if (ctx.signal && ctx.signal.aborted) return { ok: false, code: 'canceled', message: 'Send canceled', retryable: true };
        if (!blob || blob._error) return { ok: false, code: 'image_source_unavailable', message: 'The image is no longer available on this machine', retryable: false };
        var fresh = startCopy({ hubName: name, sessionId: ctx.sessionId, session: ctx.session, blob: blob, filename: name, token: ctx.token, render: ctx.render, xhrFactory: ctx.xhrFactory, setTimeoutFn: ctx.setTimeoutFn, clearTimeoutFn: ctx.clearTimeoutFn, force: true });
        if (!fresh) return { ok: false, code: 'image_copy_failed', message: 'The image copy could not start', retryable: true };
        ctx.send.keys.push(name);
        ctx.onState('copying', {});
        var copied = await fresh.promise;
        if (!copied.ok) return { ok: false, code: copied.code, message: copied.message, retryable: copied.retryable };
        known = ownerFor(img, ctx.sessionId);
      }
      shas.set(img, { sha256: known.sha256, ext: known.ext || _ext(name) });
    }
    return { ok: true, shas: shas };
  }

  function _post(ctx, body) {
    var env = ctx.env;
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    return new Promise(function (resolve) {
      var timer = env.setTimeout(function () {
        if (controller) controller.abort();
        resolve({ timeout: true });
      }, ctx.budgetMs);
      Promise.resolve().then(function () {
        return env.fetch('/api/sessions/' + encodeURIComponent(ctx.sessionId) + '/queue-send?token=' + encodeURIComponent(ctx.token), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ctx.token },
          body: JSON.stringify(body),
          signal: controller ? controller.signal : undefined,
        });
      }).then(function (res) {
        return Promise.resolve(res.json()).catch(function () { return null; }).then(function (json) { // HANDLE: a non-JSON body maps by status alone
          return { status: Number(res.status) || 0, body: json };
        });
      }, function (error) {
        return { error: error }; // HANDLE: a rejected fetch after the request was written is 'unknown'
      }).then(function (answer) {
        env.clearTimeout(timer);
        resolve(answer);
      });
    });
  }

  function _verdict(outcome, code, message, extra) {
    var out = { ok: outcome === 'on-box', delivered: outcome === 'on-box', outcome: outcome, code: code || '', message: message || '' };
    return Object.assign(out, extra || {});
  }

  /**
   * one owner-run send. Handles a single image_missing round, then gives up.
   * onState('copying'|'sending'|'on-box'|'unknown'|'not-sent', detail). Resolves a verdict
   * { ok, delivered, outcome: 'on-box'|'unknown'|'not-sent'|'canceled', code, message, txnId }.
   */
  async function send(input) {
    input = input || {};
    var env = _env(input);
    var item = input.item || {};
    var itemId = String(item.id || '');
    var session = input.session || null;
    var box = _boxName(session);
    var images = Array.isArray(input.images) ? input.images : (Array.isArray(item.images) ? item.images : []);
    var txnId = input.txnId || mintTxnId(item, env.now());
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (input.signal && controller) {
      if (input.signal.aborted) controller.abort();
      else input.signal.addEventListener('abort', function () { controller.abort(); }, { once: true });
    }
    var state = { phase: 'copying', box: box, controller: controller, keys: [] };
    sends.set(itemId, state);
    var userState = typeof input.onState === 'function' ? input.onState : function () {};
    var ctx = {
      env: env, sessionId: String(input.sessionId || ''), session: session, token: String(input.token || ''),
      signal: controller && controller.signal, send: state, render: input.render,
      budgetMs: Number(input.budgetMs) > 0 ? Number(input.budgetMs) : budgetFor(session, images.length),
      xhrFactory: input.xhrFactory, setTimeoutFn: input.setTimeoutFn, clearTimeoutFn: input.clearTimeoutFn,
      onState: function (name, detail) { userState(name, detail || {}); _scheduleRender(input.render); },
    };
    try {
      var forced = null;
      for (var round = 0; round < 2; round++) {
        var ensured = await _ensureCopies(forced || images, ctx, !!forced);
        if (!ensured.ok) {
          if (ensured.code === 'canceled') return _verdict('canceled', 'canceled', ensured.message, { txnId: txnId });
          ctx.onState('not-sent', ensured);
          return _verdict('not-sent', ensured.code, ensured.message, { txnId: txnId, retryable: ensured.retryable === true });
        }
        if (!forced) ctx.shas = ensured.shas;
        else ensured.shas.forEach(function (v, k) { ctx.shas.set(k, v); });
        if (ctx.signal && ctx.signal.aborted) return _verdict('canceled', 'canceled', 'Send canceled', { txnId: txnId });
        var body = {
          txnId: txnId,
          text: String(input.text == null ? item.text || '' : input.text),
          images: images.map(function (img, idx) {
            var s = ctx.shas.get(img);
            return { sha256: s.sha256, ext: s.ext, label: String(img.label || ('[Image #' + (idx + 1) + ']')) };
          }),
          includeEnter: input.includeEnter !== false,
        };
        // An owner-ask reply names the ask
        // row it answers and the surface it came from, so the box that RUNS the session records the
        // delivered answer on that row. Absent for a plain Queue send — the body is byte-identical then.
        if (input.ownerAsk && input.ownerAsk.id) {
          body.ownerAskId = String(input.ownerAsk.id);
          if (input.ownerAsk.via) body.ownerAskVia = String(input.ownerAsk.via);
        }
        state.phase = 'written'; // from here on Cancel cannot un-send
        ctx.onState('sending', { box: box });
        var answer = await _post(ctx, body);
        if (answer.timeout || answer.error) {
          ctx.onState('unknown', {});
          return _verdict('unknown', answer.timeout ? 'no_reply' : 'transport_error', 'delivery unknown — no answer from ' + box + '; check the session before resending', { txnId: txnId });
        }
        var json = answer.body || {};
        if (answer.status === 200 && json.delivered === true) {
          ctx.onState('on-box', { box: box, duplicate: json.duplicate === true });
          return _verdict('on-box', '', 'on ' + box, { txnId: txnId, deliveredAt: json.deliveredAt, duplicate: json.duplicate === true });
        }
        if (answer.status === 409 && json.code === 'image_missing' && round === 0 && Array.isArray(json.missing)) {
          // copy exactly the images the owner lacks, then repeat the SAME txnId once.
          var missing = json.missing;
          forced = images.filter(function (img) { var s = ctx.shas.get(img); return s && missing.indexOf(s.sha256) >= 0; });
          if (!forced.length) break;
          state.phase = 'copying';
          continue;
        }
        if (answer.status === 409 && json.code === 'image_missing') {
          ctx.onState('not-sent', json);
          return _verdict('not-sent', 'image_missing', 'the image is still missing on ' + box, { txnId: txnId, retryable: true });
        }
        var certifiedNoWrite = (answer.status === 409 && json.code === 'target_not_ready' && json.maybeWritten !== true)
          || answer.status === 400 || answer.status === 404 || answer.status === 413;
        if (certifiedNoWrite) {
          var reason = String(json.reason || json.code || ('HTTP ' + answer.status));
          ctx.onState('not-sent', json);
          return _verdict('not-sent', json.code || 'not_sent', 'not sent: ' + reason, { txnId: txnId, retryable: json.code === 'target_not_ready' });
        }
        // in_flight, maybeWritten, 503 and any other answer: the owner may have pasted.
        ctx.onState('unknown', json);
        return _verdict('unknown', json.code || ('http_' + answer.status), 'delivery unknown — ' + box + ' answered ' + (json.code || answer.status) + '; check the session before resending', { txnId: txnId });
      }
      ctx.onState('not-sent', {});
      return _verdict('not-sent', 'image_missing', 'the image is still missing on ' + box, { txnId: txnId, retryable: true });
    } finally {
      if (sends.get(itemId) === state) sends.delete(itemId);
      _scheduleRender(input.render);
    }
  }

  /**
   * Records a non-delivered verdict on the live item the way the panel's retry policy reads it. 'canceled'
   * leaves the item pending with no lastAttempt; 'unknown' is gated behind review; a
   * certified no-write is retry. Returns the toast text, or '' when nothing should be said.
   */
  function recordAttempt(liveItem, verdict, setStatus, now) {
    if (!liveItem || !verdict || verdict.delivered) return '';
    var at = Number(now) || Date.now();
    if (typeof setStatus === 'function') setStatus(liveItem, 'pending', at);
    else liveItem.status = 'pending';
    if (verdict.outcome === 'canceled') return '';
    delete liveItem._forceResend; // the explicit attempt was dispatched; it must not bypass the review gate
    if (verdict.outcome === 'unknown') {
      // The review gate (QueuePanelSubmissionReconcile.pendingReviewItem) keys on this identity.
      liveItem._submissionClientMessageId = verdict.txnId;
      liveItem.lastAttempt = { at: at, outcome: 'delivery_unknown', message: verdict.message, retryable: false, reason: verdict.code, recoveryAction: 'review' };
      return 'Delivery unknown — ' + verdict.message;
    }
    liveItem.lastAttempt = { at: at, outcome: 'not_sent', message: verdict.message, retryable: verdict.retryable === true, reason: verdict.code, recoveryAction: 'retry' };
    return 'Not sent — ' + verdict.message;
  }

  function _resetForTests() {
    copies.clear();
    sends.clear();
    renderTimer = null;
    pendingRender = null;
  }

  var api = {
    precopy: precopy, send: send, startCopy: startCopy, ownerFor: ownerFor, budgetFor: budgetFor,
    rowState: rowState, rowHtml: rowHtml, cancel: cancel, cancelFromButton: cancelFromButton,
    mintTxnId: mintTxnId, recordAttempt: recordAttempt, _resetForTests: _resetForTests,
  };
  if (typeof window !== 'undefined') window.QueueRemoteSend = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
