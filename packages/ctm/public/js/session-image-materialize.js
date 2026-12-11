(function () {
  'use strict';
  // Session image materializer — moves a queued attached image onto the owning machine.
  //
  // ROOT CAUSE this exists to fix: the Queue panel stores an attached image on the
  // machine that serves the browser, then pastes that machine's absolute path into the session.
  // When the session runs on ANOTHER machine, the pasted path names no file there (e.g.
  // a hub session's image pasted into a box session), so the agent wastes a turn on a failed Read.
  //
  // Fix: never hand a session an image path whose bytes its host does not hold. Before the paste
  // plan is built, copy each image's bytes to the host that owns the session
  // (POST /api/sessions/:id/images) and use the OWNER's returned path. Bytes travel over
  // HTTP; the PTY only ever receives the final path string. Failure is visible and never a
  // dead path: the caller pastes nothing and the item stays pending with a reason.
  //
  // Pure client module (no DOM, no globals beyond fetch); shared with node tests via module.exports,
  // mirroring public/js/terminal-queue-plan.js.

  var HEX64_RE = /^[a-f0-9]{64}$/;
  var WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;

  // Same basename rule as qpImageUrl (public/index.html): last segment of path || file_path || filename.
  function _basenameOf(img) {
    var source = String((img && (img.path || img.file_path || img.filename)) || '');
    return source.split(/[\\/]/).filter(Boolean).pop() || '';
  }

  function _stemOf(basename) {
    var idx = basename.lastIndexOf('.');
    return idx > 0 ? basename.slice(0, idx) : basename;
  }

  // Absolute means POSIX-rooted or Windows drive-rooted. A relative path (or a missing body.path)
  // means the owner answered something we cannot paste — treated as a bad response, never a paste.
  function _isAbsolutePath(value) {
    return typeof value === 'string' && value.length > 0
      && (value.charAt(0) === '/' || WINDOWS_ABS_RE.test(value));
  }

  function _messageOf(body, fallback) {
    if (body && typeof body === 'object') {
      var text = body.error || body.message;
      if (typeof text === 'string' && text) return text;
    }
    return fallback;
  }

  /**
   * Copy each image's bytes from this host's store to the host that owns `sessionId`, and return
   * copies whose path/file_path/filename are the OWNER's. Never partially succeeds.
   * @param {{ sessionId: string, images: Array<object>, token: string,
   *           fetchImpl?: typeof fetch, signal?: AbortSignal, budgetMs?: number }} input
   *   signal/budgetMs: the caller's Cancel and an
   *   overall deadline; either aborts the in-flight fetch and returns a retryable verdict (nothing was pasted).
   * @returns {Promise<{ ok: true, images: Array<object> }
   *                 | { ok: false, code: string, message: string, label: string, retryable: boolean }>}
   */
  async function materializeImages(input) {
    input = input || {};
    var sessionId = String(input.sessionId || '');
    var images = Array.isArray(input.images) ? input.images : [];
    var token = String(input.token || '');
    var fetchImpl = input.fetchImpl || (typeof globalThis !== 'undefined' ? globalThis.fetch : undefined);
    var budgetMs = Number(input.budgetMs) > 0 ? Number(input.budgetMs) : 0;
    var controller = (input.signal || budgetMs) && typeof AbortController === 'function' ? new AbortController() : null;
    var timedOut = false;
    var timer = null;
    if (controller && input.signal) {
      if (input.signal.aborted) controller.abort();
      else input.signal.addEventListener('abort', function () { controller.abort(); }, { once: true });
    }
    if (controller && budgetMs) timer = setTimeout(function () { timedOut = true; controller.abort(); }, budgetMs);
    try {
      return await _materialize(sessionId, images, token, fetchImpl, controller ? controller.signal : null, function () { return timedOut; });
    } finally {
      if (timer != null) clearTimeout(timer);
    }
  }

  async function _materialize(sessionId, images, token, fetchImpl, signal, timedOut) {

    // basename -> the owner's { path, file_path, filename }; images sharing a basename are copied
    // once and all receive the same result.
    var copied = new Map();

    for (var i = 0; i < images.length; i++) {
      var img = images[i] || {};
      var label = typeof img.label === 'string' ? img.label : '';
      var basename = _basenameOf(img);
      if (copied.has(basename)) continue;

      var ownerFields;
      try {
        // 1. Read the bytes this host already holds (the Queue panel's own upload store).
        var sourceUrl = '/api/images/file/' + encodeURIComponent(basename) + '?token=' + encodeURIComponent(token);
        var sourceRes = await (signal ? fetchImpl(sourceUrl, { signal: signal }) : fetchImpl(sourceUrl));
        if (!sourceRes || !sourceRes.ok) {
          // The hub copy is missing or unreadable — retrying the same send cannot help until the
          // hub store changes, so this is not retryable.
          return {
            ok: false,
            code: 'image_source_unavailable',
            message: 'The image is no longer available on this machine',
            label: label,
            retryable: false,
          };
        }
        var blob = await sourceRes.blob();

        // 2. Copy those bytes to the owner. When the file name's stem is 64 hex, hand the digest
        // over so the owner's content-addressed store can de-duplicate and verify it.
        var stem = _stemOf(basename);
        var digestParam = HEX64_RE.test(stem) ? '&sha256=' + stem : '';
        var targetUrl = '/api/sessions/' + encodeURIComponent(sessionId) + '/images?filename='
          + encodeURIComponent(basename) + digestParam + '&token=' + encodeURIComponent(token);
        var copyInit = {
          method: 'POST',
          headers: {
            'Content-Type': (blob && blob.type) || 'image/png',
            'X-CTM-Upload-Request-Id': 'materialize:' + sessionId + ':' + basename,
          },
          body: blob,
        };
        if (signal) copyInit.signal = signal;
        var copyRes = await fetchImpl(targetUrl, copyInit);

        var body = null;
        try { body = await copyRes.json(); } catch (e) { body = null; } /* expected: a non-JSON error body is handled by the code fallbacks below */

        if (copyRes.status === 503) {
          // The owner's machine is down or restarting: the bytes were stored nowhere, so the
          // user can simply resend once the box is back. No automatic retry, by design.
          return {
            ok: false,
            code: (body && body.code) || 'machine_unreachable',
            message: _messageOf(body, "The session's machine is not reachable"),
            label: label,
            retryable: true,
          };
        }
        if (!copyRes.ok) {
          return {
            ok: false,
            code: (body && body.code) || 'image_copy_failed',
            message: _messageOf(body, 'The image could not be copied to the session\'s machine'),
            label: label,
            retryable: false,
          };
        }
        if (!_isAbsolutePath(body && body.path)) {
          // A 2xx whose path is not absolute would paste a path that names nothing on the box —
          // exactly the bug this module exists to prevent. Refuse it.
          return {
            ok: false,
            code: 'image_copy_bad_response',
            message: 'The session\'s machine returned an unusable image path',
            label: label,
            retryable: false,
          };
        }
        ownerFields = { path: body.path, file_path: body.path, filename: body.filename };
      } catch (e) {
        // RETHROW: no — the caller needs a typed verdict, not an exception, to leave the item
        // pending. A rejected fetch is a transient transport failure, so it is retryable.
        if (signal && signal.aborted) {
          // HANDLE: the caller's Cancel or the budget ended the copy; nothing was pasted, so a resend is safe.
          return {
            ok: false,
            code: timedOut() ? 'image_copy_timeout' : 'image_copy_canceled',
            message: timedOut() ? 'Copying the image to the session\'s machine took too long' : 'The image copy was canceled',
            label: label,
            retryable: true,
          };
        }
        return {
          ok: false,
          code: 'image_copy_failed',
          message: String((e && e.message) || e || 'The image could not be copied'),
          label: label,
          retryable: true,
        };
      }

      copied.set(basename, ownerFields);
    }

    // All copies succeeded; hand back new image objects carrying the owner's path. The caller's
    // objects (and the stored queue item) are never mutated: the hub copy stays the item's record.
    var materialized = images.map(function (img) {
      var fields = copied.get(_basenameOf(img)) || {};
      return Object.assign({}, img, fields);
    });
    return { ok: true, images: materialized };
  }

  // The copy budget for a session's machine, the stream forward's linkBudgetMs(machine, 30 s,
  // {rtts: 8, ceilingMs: 120 s}) read from the browser's own per-box estimate; 0 (no deadline) for a
  // local or untiered session.
  function copyBudgetMs(session) {
    var links = typeof globalThis !== 'undefined' ? globalThis.CTMRelayLinkState : null;
    var q = links && typeof links.tierForSession === 'function' ? links.tierForSession(session) : null;
    if (!q) return 0;
    return Math.min(120000, Math.max(30000, 8 * (Number(q.rtoMs) || 0)));
  }

  var api = { materializeImages: materializeImages, copyBudgetMs: copyBudgetMs };
  if (typeof window !== 'undefined') window.SessionImageMaterialize = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
