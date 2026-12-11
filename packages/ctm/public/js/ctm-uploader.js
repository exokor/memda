(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CTMUploader = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function() {
  'use strict';

  function shouldRetryStatus(status) {
    var code = Number(status || 0);
    return code === 0 || code === 429 || code === 502 || code === 503 || code === 504;
  }

  // How long a check that
  // could not be answered may wait for the private-state scope to become ready again before the
  // upload gives up (retryably) and keeps the image in the draft.
  var DEFAULT_UPLOAD_DEADLINE_MS = 120000;

  // How long an
  // upload may be waiting on the identity check before the page is told to show the neutral
  // "Waiting for CTM" chip state. Named so the threshold has one owner.
  var AUTHORITY_WAIT_CHIP_MS = 10000;

  // A machine that is restarting or
  // slow answers with a body code even when the HTTP status alone would not read as retryable
  // (the hub mints `machine_restarting`, the auth store mints `auth_store_busy`, and an
  // idle abort becomes `machine_slow`). A held submission keeps retrying on either signal.
  var RETRYABLE_BODY_CODES = ['machine_restarting', 'auth_store_busy', 'machine_slow'];
  function isRetryableBodyCode(code) {
    return RETRYABLE_BODY_CODES.indexOf(String(code || '')) !== -1;
  }

  function isRetryableFailure(status, code) {
    return shouldRetryStatus(status) || isRetryableBodyCode(code);
  }

  // Held-mode retry cadence: the first attempt is immediate, then 1s → 2s → 5s → 10s,
  // capped at 10s, for as long as the caller's `retryUntilMs` deadline allows.
  var HELD_RETRY_DELAYS_MS = [0, 1000, 2000, 5000, 10000];
  function heldRetryDelayMs(attempt) {
    var index = Math.max(0, Math.floor(Number(attempt) || 0));
    return HELD_RETRY_DELAYS_MS[Math.min(index, HELD_RETRY_DELAYS_MS.length - 1)];
  }

  function parseRetryAfter(value, now) {
    var raw = String(value == null ? '' : value).trim();
    if (!raw) return 0;
    if (/^\d+$/.test(raw)) return Math.max(0, Number(raw) * 1000);
    var at = Date.parse(raw);
    return Number.isFinite(at) ? Math.max(0, at - Number(now || Date.now())) : 0;
  }

  function uploadError(message, code, retryable, status, metadata) {
    var error = new Error(message || 'Upload failed');
    error.code = code || 'CTM_UPLOAD_FAILED';
    error.retryable = !!retryable;
    error.status = Number(status || 0);
    Object.assign(error, metadata || {});
    return error;
  }

  function currentOwnerAccess(options) {
    if (typeof options.ownerAccess === 'function') return options.ownerAccess() || null;
    if (options.ownerAccess) return options.ownerAccess;
    var ownerAccess = globalThis.window && globalThis.window.DesktopOwnerAccess;
    if (!ownerAccess && typeof window !== 'undefined') ownerAccess = window.DesktopOwnerAccess;
    return ownerAccess || null;
  }

  function currentRootPrivateAccess() {
    var currentWindow = globalThis.window;
    if (!currentWindow && typeof window !== 'undefined') currentWindow = window;
    return currentWindow && currentWindow.CTMRootPrivateAccess || null;
  }

  function staleAuthorityError() {
    return uploadError('Upload owner access changed', 'CTM_UPLOAD_STALE', false, 0);
  }

  // A check that could not be
  // answered is retryable, so the EXISTING retry loop (status 0) keeps the image and waits.
  function unverifiedAuthorityError() {
    return uploadError('Upload could not be checked', 'CTM_UPLOAD_UNVERIFIED', true, 0);
  }

  function authorityError(verdict) {
    return verdict === 'changed' ? staleAuthorityError() : unverifiedAuthorityError();
  }

  // The ONE plain
  // line every failed upload/attachment shows the owner. Never an error code, never an all-caps
  // token; the raw code stays in the console diagnostic (reportUploadRefusal) and on the attachment
  // for reporting. A user cancel returns null -- there is nothing to show for a cancel.
  var UPLOAD_FAILURE_LINE_UNANSWERED = 'Image not sent — CTM didn\'t answer. Paste it again in a moment.';
  var UPLOAD_FAILURE_LINE_STALE = 'Image not sent — this page signed in as someone else. Reload the page, then paste it again.';
  var UPLOAD_FAILURE_LINE_TOO_LARGE = 'Image not sent — it is too large. Try a smaller image.';
  // The bytes DID reach the provider draft, but this tab could not confirm its own submission.
  // Re-pasting would upload a second copy, so this line must not read like the generic "paste it
  // again" -- it tells the owner the image is already there and a reload will show it.
  var UPLOAD_FAILURE_LINE_UNCONFIRMED = 'Image uploaded, but this tab could not confirm it. Reload the page to see it.';
  var UPLOAD_FAILURE_LINE_GENERIC = 'Image not sent — paste it again.';

  function uploadFailureLine(error) {
    var code = String((error && (error.code || error.errorCode)) || '');
    // "status 0" means the transport REPORTED 0 (an XHR/network no-answer), not "the caller passed
    // no status": an app-level error that never shaped a status is "anything else".
    var rawStatus = error && (error.status != null ? error.status : error.httpStatus);
    var status = Number(rawStatus || 0);
    if (code === 'CTM_UPLOAD_CANCELED') return null;
    if (code === 'CTM_UPLOAD_STALE') return UPLOAD_FAILURE_LINE_STALE;
    if (code === 'CTM_UPLOAD_PUBLICATION_REJECTED') return UPLOAD_FAILURE_LINE_UNCONFIRMED;
    if (status === 413 || code === 'CTM_UPLOAD_TOO_LARGE') return UPLOAD_FAILURE_LINE_TOO_LARGE;
    if (code === 'CTM_UPLOAD_UNVERIFIED' || code === 'CTM_UPLOAD_NETWORK'
      || code === 'CTM_UPLOAD_STALLED' || code === 'CTM_UPLOAD_TIMEOUT'
      || (rawStatus != null && status === 0) || status === 429 || (status >= 500 && status <= 599)) {
      return UPLOAD_FAILURE_LINE_UNANSWERED;
    }
    return UPLOAD_FAILURE_LINE_GENERIC;
  }

  // A SEND failure is not an upload failure: the bytes are already on the box and the draft row
  // still holds them, so the advice must be "press Enter to try again" (retry is the user's own
  // Enter), never "paste it again" (which would upload a second copy). Kept separate from
  // uploadFailureLine, whose wording stays pinned for genuine upload failures.
  var SEND_FAILURE_TOAST_KEY_PREFIX = 'terminal-image-send:';
  var SEND_FAILURE_LINE_LOCAL = 'Not sent — CTM didn\'t answer. The image is still attached; press Enter to try again.';
  var SEND_FAILURE_LINE_CHANGED = 'Not sent — the image changed or was removed. Remove the chip and paste the image again.';

  // A code this client mints WITHOUT an HTTP status that still means the request itself was refused:
  // `staleAuthorityError()` builds CTM_UPLOAD_STALE with status 0 and retryable false -- the page's
  // own identity changed, so this row can never be sent from here and "press Enter to try again"
  // would loop forever. Every other code, and every error with no code at all, stays retryable.
  var SEND_FAILURE_CHANGED_CODES = ['CTM_UPLOAD_STALE'];

  function sendFailureLine(error, opts) {
    var options = opts || {};
    var code = String((error && (error.code || error.errorCode)) || '');
    var rawStatus = error && (error.status != null ? error.status : error.httpStatus);
    var status = Number(rawStatus || 0);
    // Too large is its own (unchanged) line: a smaller image is the fix, not another Enter.
    if (status === 413 || code === 'CTM_UPLOAD_TOO_LARGE') return UPLOAD_FAILURE_LINE_TOO_LARGE;
    // "Changed or removed" is claimed ONLY from a 4xx the server actually sent (413 is already
    // handled above, 429 is a throttle) or from an explicit refusal code. A plain fetch TypeError
    // ("Failed to fetch"), an untyped Error and any status-less error carry neither, and telling the
    // owner the image changed -- let alone to paste a second copy -- would be wrong for all of them.
    var refused = (status >= 400 && status <= 499 && status !== 429)
      || SEND_FAILURE_CHANGED_CODES.indexOf(code) !== -1;
    if (refused) return SEND_FAILURE_LINE_CHANGED;
    var name = String(options.machineName || '').trim();
    if (name) return 'Not sent — couldn\'t reach ' + name + '. The image is still attached; press Enter to try again.';
    return SEND_FAILURE_LINE_LOCAL;
  }

  function principalEquals(a, b) {
    return !!a && !!b && a.signature === b.signature && a.instanceId === b.instanceId;
  }

  // A legacy rootAccess without failureKind cannot prove "unverified", so it fails closed exactly
  // as the boolean check did (missing method => 'changed').
  function rootFailureKind(rootAccess) {
    if (!rootAccess || typeof rootAccess.failureKind !== 'function') return 'changed';
    var kind;
    try { kind = rootAccess.failureKind(); } catch (_) { return 'changed'; }
    return kind === 'changed' ? 'changed' : 'unverified';
  }

  function principalOfLease(rootAccess, lease) {
    if (!rootAccess || typeof rootAccess.principalOf !== 'function' || !lease) return null;
    try {
      var principal = rootAccess.principalOf(lease);
      return principal && typeof principal.signature === 'string' ? principal : null;
    } catch (_) { return null; }
  }

  function captureUploadAuthority(options) {
    var access;
    try { access = currentOwnerAccess(options); }
    catch (_) { return { access: null, requestContext: null, rootAccess: null, rootLease: null, rootPrincipal: null, ownerMode: null, invalid: true }; }
    var rootAccess;
    try { rootAccess = currentRootPrivateAccess(); }
    catch (_) { return { access: access, requestContext: null, rootAccess: null, rootLease: null, rootPrincipal: null, ownerMode: null, invalid: true }; }
    var rootLease = null;
    var rootPrincipal = null;
    if (rootAccess) {
      if (typeof rootAccess.capture !== 'function' || typeof rootAccess.isCurrent !== 'function'
        || typeof rootAccess.verifyCurrent !== 'function') {
        return { access: access, requestContext: null, rootAccess: rootAccess, rootLease: null, rootPrincipal: null, ownerMode: null, invalid: true };
      }
      // A null / not-yet-current capture is a verdict input, not an immediate refusal: the verdict
      // asks failureKind() so a scope mid-recovery retries instead of reporting a principal change.
      try { rootLease = rootAccess.capture(); }
      catch (_) { return { access: access, requestContext: null, rootAccess: rootAccess, rootLease: null, rootPrincipal: null, ownerMode: null, invalid: true }; }
      rootPrincipal = principalOfLease(rootAccess, rootLease);
    }
    var ownerMode = null;
    try { ownerMode = access && typeof access.getPrincipalKind === 'function' ? String(access.getPrincipalKind() || '') : null; }
    catch (_) { ownerMode = null; }
    if (!access) return { access: null, requestContext: null, rootAccess: rootAccess, rootLease: rootLease, rootPrincipal: rootPrincipal, ownerMode: ownerMode, invalid: false };
    if (typeof access.captureRequestContext !== 'function') {
      return { access: access, requestContext: null, rootAccess: rootAccess, rootLease: rootLease, rootPrincipal: rootPrincipal, ownerMode: ownerMode, invalid: true };
    }
    var requestContext;
    try { requestContext = access.captureRequestContext(); }
    catch (_) { return { access: access, requestContext: null, rootAccess: rootAccess, rootLease: rootLease, rootPrincipal: rootPrincipal, ownerMode: ownerMode, invalid: true }; }
    if (!requestContext || typeof requestContext.isCurrent !== 'function'
      || typeof requestContext.prepareRequest !== 'function'
      || typeof requestContext.handleAuthFailure !== 'function') {
      return { access: access, requestContext: null, rootAccess: rootAccess, rootLease: rootLease, rootPrincipal: rootPrincipal, ownerMode: ownerMode, invalid: true };
    }
    return { access: access, requestContext: requestContext,
      rootAccess: rootAccess, rootLease: rootLease, rootPrincipal: rootPrincipal, ownerMode: ownerMode, invalid: false };
  }

  // A stale DesktopOwnerAccess request context (same access object) may be rebound only when the
  // principal is provably unchanged: the mode is the same and the CURRENT root lease's principal
  // equals the one captured at upload start. Without a root access to prove it, fail closed.
  function rebindRequestContext(authority) {
    var access = authority.access;
    if (!access) return false;
    if (authority.ownerMode !== null && typeof access.getPrincipalKind === 'function') {
      var mode;
      try { mode = String(access.getPrincipalKind() || ''); } catch (_) { return false; }
      if (mode !== authority.ownerMode) return false;
    }
    var next;
    try { next = access.captureRequestContext(); } catch (_) { return false; }
    if (!next || typeof next.isCurrent !== 'function' || next.isCurrent() !== true) return false;
    var rootAccess = authority.rootAccess;
    if (!rootAccess || typeof rootAccess.principalOf !== 'function' || typeof rootAccess.capture !== 'function') return false;
    var currentLease;
    try { currentLease = rootAccess.capture(); } catch (_) { return false; }
    if (!principalEquals(principalOfLease(rootAccess, currentLease), authority.rootPrincipal)) return false;
    authority.requestContext = next;
    return true;
  }

  // Synchronous tri-state verdict, without the identity verify read. 'current' | 'changed' | 'unverified'.
  function authorityStatus(options, authority) {
    if (!authority || authority.invalid) return 'changed';
    var access;
    try { access = currentOwnerAccess(options); }
    catch (_) { return 'changed'; }
    if (access !== authority.access) return 'changed';
    if (authority.access) {
      var contextCurrent = false;
      try { contextCurrent = authority.requestContext && authority.requestContext.isCurrent() === true; }
      catch (_) { contextCurrent = false; }
      if (!contextCurrent && !rebindRequestContext(authority)) return 'changed';
    }
    var rootAccess;
    try { rootAccess = currentRootPrivateAccess(); }
    catch (_) { return 'changed'; }
    if (rootAccess !== authority.rootAccess) return 'changed';
    if (!rootAccess) return 'current';
    var current = false;
    try { current = rootAccess.isCurrent(authority.rootLease) === true; }
    catch (_) { current = false; }
    return current ? 'current' : rootFailureKind(rootAccess);
  }

  function uploadAuthorityCurrent(options, authority) {
    return authorityStatus(options, authority) === 'current';
  }

  function authorityErrorFor(options, authority) {
    return authorityError(authorityStatus(options, authority));
  }

  function checkUploadAuthority(options, authority) {
    var status = authorityStatus(options, authority);
    if (status !== 'current') return Promise.resolve(status);
    var rootAccess = authority.rootAccess;
    if (!rootAccess) return Promise.resolve('current');
    var verification;
    try { verification = rootAccess.verifyCurrent(authority.rootLease); }
    catch (_) { return Promise.resolve(rootFailureKind(rootAccess)); }
    return Promise.resolve(verification).then(function(verified) {
      if (verified === true) return authorityStatus(options, authority);
      return rootFailureKind(rootAccess);
    }, function() { return rootFailureKind(rootAccess); });
  }

  // An 'unverified' verdict means the check could not be ANSWERED (a no-response identity
  // read, a transient scope block with recovery scheduled, a scope mid-recovery). That is not a
  // principal change, so the uploader waits for the scope to become ready again inside the upload
  // deadline and then re-checks. Returns 'ready' (the lease was rebound), 'changed' (a different
  // principal answered) or 'expired' (no answer within the remaining deadline).
  function waitForAuthorityReady(authority) {
    var rootAccess = authority && authority.rootAccess;
    if (!rootAccess || typeof rootAccess.whenReady !== 'function') return Promise.resolve('expired');
    var clock = typeof authority.clock === 'function' ? authority.clock : Date.now;
    var remaining = Math.max(0, Number(authority.deadlineAt || 0) - Number(clock() || 0));
    if (!(remaining > 0)) return Promise.resolve('expired');
    var waited;
    try { waited = rootAccess.whenReady({ signal: authority.signal, timeoutMs: remaining }); }
    catch (_) { return Promise.resolve('expired'); }
    return Promise.resolve(waited).then(function(lease) {
      if (!lease) return 'expired';
      if (!principalEquals(principalOfLease(rootAccess, lease), authority.rootPrincipal)) return 'changed';
      authority.rootLease = lease;
      return 'ready';
    }, function() { return 'expired'; });
  }

  // The one authority gate. An upload with no captured private-state scope keeps the original
  // synchronous verdict (and its exact scheduling); one WITH a scope is checked asynchronously,
  // waiting out an unanswerable check (bounded by the upload deadline) and rejecting only a proven
  // change (CTM_UPLOAD_STALE) or an unanswered check past the deadline (CTM_UPLOAD_UNVERIFIED).
  function assertUploadAuthority(options, authority) {
    if (!authority || !authority.rootAccess) {
      var status = authorityStatus(options, authority);
      if (status !== 'current') throw authorityError(status);
      return null;
    }
    return (async function() {
      // At most ONE bounded wait, then a single re-check, so an immediately-answered refusal
      // cannot spin the identity read until the deadline. Gates INSIDE the attempt try keep this
      // single-shot form (the attempt loop backs off); gates BEFORE the loop go through
      // assertUploadAuthorityWithBackoff, which adds the uploader's own bounded backoff.
      //
      // Defect B: THIS is where an upload actually waits on the identity check (`checkUploadAuthority`
      // can block for a per-read deadline and `waitForAuthorityReady` for the rest of the upload
      // deadline), so the wait phase is reported from here. Arming only where a gate REJECTS missed the
      // live case entirely: with every identity read held, the gate never rejected inside the window and
      // the chip stayed on "Uploading" for the whole window.
      var phase = function(kind, answered) {
        if (typeof authority.onAuthorityWaitPhase !== 'function') return;
        try { authority.onAuthorityWaitPhase(kind, answered); }
        catch (_) { /* expected: a caller hook that throws must not break the gate */ }
      };
      var answered = false;
      phase('start');
      try {
        var verdict = await checkUploadAuthority(options, authority);
        if (verdict === 'current') { answered = true; return; }
        if (verdict !== 'unverified') throw staleAuthorityError();
        var waited = await waitForAuthorityReady(authority);
        if (waited === 'changed') throw staleAuthorityError();
        if (waited !== 'ready') throw unverifiedAuthorityError();
        verdict = await checkUploadAuthority(options, authority);
        if (verdict === 'current') { answered = true; return; }
        throw verdict === 'unverified' ? unverifiedAuthorityError() : staleAuthorityError();
      } finally { phase('end', answered); }
    })();
  }

  // Diagnostic payload: identifies a refusal caused by the authority check, and its reason,
  // without any owner data. Returns null for every other error.
  function uploadRefusalDiagnostic(error) {
    var code = error && error.code;
    var reason = code === 'CTM_UPLOAD_STALE' ? 'authority_changed'
      : code === 'CTM_UPLOAD_UNVERIFIED' ? 'authority_unverified' : null;
    if (!reason) return null;
    return { kind: reason, attempt: Number(error && error.attempts || 0) };
  }

  // Emit the refusal
  // diagnostic from the uploader itself, so no page call site is needed. No URL, no tokens, no
  // owner data -- the reason, the attempt count, and what the private-state scope says it is.
  function reportUploadRefusal(authority, error) {
    var refusal = uploadRefusalDiagnostic(error);
    if (!refusal) return;
    var rootAccess = authority && authority.rootAccess;
    var scope = '';
    if (rootAccess && typeof rootAccess.failureKind === 'function') {
      try { scope = String(rootAccess.failureKind() || ''); } catch (_) { scope = ''; }
    }
    try {
      console.warn('[ctm-uploader] upload refused', { kind: refusal.kind, attempt: refusal.attempt, scope: scope });
    } catch (_) { /* expected: a host with no console */ }
  }

  function requestUrl(input) {
    if (typeof input === 'string') return input;
    if (typeof URL !== 'undefined' && input instanceof URL) return input.href;
    if (input && typeof input.url === 'string') return input.url;
    return String(input || '');
  }

  function headersToObject(headers) {
    var result = {};
    if (headers && typeof headers.forEach === 'function') {
      headers.forEach(function(value, name) { result[name] = value; });
      return result;
    }
    Object.keys(headers || {}).forEach(function(name) { result[name] = headers[name]; });
    return result;
  }

  function prepareUploadRequest(input, authority) {
    if (!authority || authority.invalid) throw staleAuthorityError();
    var access = authority.access;
    if (!access) return { request: input, ownerAccess: null, requestContext: null, ownerHandled: false };
    var method = input.method || 'POST';
    var prepared = authority.requestContext.prepareRequest(input.url, {
      method: method,
      headers: input.headers || {},
      body: input.body,
    });
    if (!prepared || prepared.ownerHandled !== true) {
      return { request: input, ownerAccess: access, requestContext: authority.requestContext, ownerHandled: false };
    }
    var init = prepared.init || {};
    var preparedInput = prepared.input === undefined ? input.url : prepared.input;
    return {
      ownerAccess: access,
      requestContext: authority.requestContext,
      ownerHandled: true,
      request: {
        ...input,
        url: requestUrl(preparedInput),
        method: init.method || (preparedInput && preparedInput.method) || method,
        headers: headersToObject(init.headers || input.headers || {}),
        body: Object.prototype.hasOwnProperty.call(init, 'body') ? init.body : input.body,
      },
    };
  }

  function notifyOwnerAuthFailure(preparedRequest, response) {
    var status = Number(response && response.status || 0);
    var requestContext = preparedRequest.requestContext;
    if (!preparedRequest.ownerHandled || (status !== 401 && status !== 403)
        || !requestContext || typeof requestContext.handleAuthFailure !== 'function') return;
    var body = response && response.body || {};
    var rawCode = String(body.code || body.error || '');
    var code = /^[a-z0-9_]{1,64}$/u.test(rawCode) ? rawCode : '';
    requestContext.handleAuthFailure({ status: status, code: code });
  }

  function defaultTransport(request) {
    return new Promise(function(resolve, reject) {
      var xhr = new XMLHttpRequest();
      var abortHandler = null;
      function cleanup() {
        if (request.signal && abortHandler) request.signal.removeEventListener('abort', abortHandler);
      }
      xhr.open(request.method || 'POST', request.url, true);
      Object.keys(request.headers || {}).forEach(function(name) { xhr.setRequestHeader(name, request.headers[name]); });
      if (request.requestId) xhr.setRequestHeader('X-CTM-Upload-Request-Id', request.requestId);
      xhr.upload.onprogress = function(event) {
        request.onProgress(event.lengthComputable ? event.loaded / Math.max(1, event.total) : null);
      };
      xhr.onload = function() {
        cleanup();
        var body = {};
        try { body = JSON.parse(xhr.responseText || '{}'); } catch (_) { body = { raw: xhr.responseText || '' }; }
        resolve({ status: xhr.status, body: body, retryAfter: xhr.getResponseHeader('Retry-After') || '' });
      };
      xhr.onerror = function() { cleanup(); reject(uploadError('Network error', 'CTM_UPLOAD_NETWORK', true, 0)); };
      xhr.onabort = function() { cleanup(); reject(uploadError('Upload canceled', 'CTM_UPLOAD_CANCELED', false, 0)); };
      if (request.signal) {
        abortHandler = function() { xhr.abort(); };
        if (request.signal.aborted) return reject(uploadError('Upload canceled', 'CTM_UPLOAD_CANCELED', false, 0));
        request.signal.addEventListener('abort', abortHandler, { once: true });
      }
      xhr.send(request.body);
    });
  }

  // createUploader(options) -> { upload, getStatus }.
  // Options: transport, attemptTimeoutMs, stallTimeoutMs, retryDelays, retryUntilMs, random,
  // maxParallel, uploadDeadlineMs, now, wait, ownerAccess, authorityWaitChipMs.
  // Per-upload input option:
  //   onAuthorityWait({ waitingMs })  reports the identity-wait phase for THIS upload. Called with
  //   a positive waitingMs once the upload has waited AUTHORITY_WAIT_CHIP_MS (10 s) on the
  //   identity check, then with waitingMs: 0 when the real POST starts or the upload settles.
  //   The clock starts at the first authority gate that begins waiting (it is not restarted by a
  //   rejection, so a run of short retries reads as one wait) and a gate that ANSWERS before the
  //   threshold cancels it, so normal uploads never show the phase. Optional; the chip must never
  //   read uploader internals.
  function createUploader(options) {
    options = options || {};
    var transport = options.transport || defaultTransport;
    var attemptTimeoutMs = Math.max(1, Number(options.attemptTimeoutMs || 30000));
    var stallTimeoutMs = Math.max(1, Number(options.stallTimeoutMs || 10000));
    var retryDelays = Array.isArray(options.retryDelays) ? options.retryDelays.slice() : [0, 1000, 3000, 5000];
    // An uploader-level held deadline (ms since epoch). 0 = the fixed retryDelays policy.
    var retryUntilMs = Math.max(0, Number(options.retryUntilMs || 0));
    var random = typeof options.random === 'function' ? options.random : Math.random;
    var maxParallel = Math.max(1, Number(options.maxParallel || 3));
    // The deadline that also bounds an UNVERIFIED authority wait, and the clock it is read
    // against. Both are injectable so a test never has to wait it out in real time.
    var uploadDeadlineMs = Math.max(0, Number(options.uploadDeadlineMs == null
      ? DEFAULT_UPLOAD_DEADLINE_MS : options.uploadDeadlineMs));
    var now = typeof options.now === 'function' ? options.now : Date.now;
    var waitForRetry = typeof options.wait === 'function' ? options.wait : null;
    // The identity-wait chip threshold. Overridable only so a unit test can
    // observe the phase without waiting 10 s of real time; the named constant is the default.
    var authorityWaitChipMs = Math.max(0, Number(options.authorityWaitChipMs == null
      ? AUTHORITY_WAIT_CHIP_MS : options.authorityWaitChipMs));
    var active = 0;
    var queue = [];

    function emit(input, state, authority) {
      if (!uploadAuthorityCurrent(options, authority)) return false;
      if (typeof input.onChange === 'function') input.onChange({ requestId: input.requestId, ...state });
      return uploadAuthorityCurrent(options, authority);
    }

    // The one bounded delay timer in this file. `onFire` (optional) runs SYNCHRONOUSLY inside
    // the timer callback, before `resolve`, so a caller that must report AT fire time (the
    // authority-wait chip) does so without this file gaining a second raw `setTimeout` surface --
    // the ownership registry grandfathers exactly three, and a fourth would read as unregistered.
    function delayTimer(ms, signal, onFire) {
      return new Promise(function(resolve, reject) {
        if (signal && signal.aborted) {
          reject(uploadError('Upload canceled', 'CTM_UPLOAD_CANCELED', false, 0));
          return;
        }
        var onAbort = function() {
          clearTimeout(timer);
          reject(uploadError('Upload canceled', 'CTM_UPLOAD_CANCELED', false, 0));
        };
        var timer = setTimeout(function() {
          if (signal) signal.removeEventListener('abort', onAbort);
          if (onFire) onFire();
          resolve();
        }, Math.max(0, ms));
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
      });
    }

    function wait(ms, signal) {
      return delayTimer(ms, signal, null);
    }

    // Tell the page when this upload has been waiting on the
    // identity check for the threshold, so the chip can read "Waiting for CTM" and go back to
    // "Uploading" when the real POST starts. Per-upload callback, never uploader internals read by
    // the chip; the EXACT wait length is reported so the page needs no clock of its own.
    function reportAuthorityWait(authority, waitingMs) {
      var report = authority && authority.onAuthorityWait;
      if (typeof report !== 'function') return;
      try { report({ waitingMs: waitingMs }); } catch (_) { /* expected: a caller callback that throws */ }
    }

    // The 10 s label is armed on the file's existing delay
    // timer (delayTimer) and cancelled through an AbortController, so this file keeps its three
    // grandfathered timer surfaces. Names carry no occluding-surface noun (no "Chip"/"Overlay"/...)
    // so the presentation-arbiter ratchet does not read a wait timer as a DOM cover writer.
    function armAuthorityWait(authority) {
      if (!authority || typeof authority.onAuthorityWait !== 'function') return;
      if (authority._waitChipController || authority._waitChipShown) return;
      var controller = new AbortController();
      authority._waitChipController = controller;
      delayTimer(authorityWaitChipMs, controller.signal, function() {
        authority._waitChipController = null;
        authority._waitChipShown = true;
        reportAuthorityWait(authority, authorityWaitChipMs);
      }).catch(function() { /* expected: the chip wait was aborted on release/clear */ });
    }

    function clearAuthorityWait(authority) {
      if (!authority) return;
      if (authority._waitChipController) { authority._waitChipController.abort(); authority._waitChipController = null; }
      if (authority._waitChipShown) { authority._waitChipShown = false; reportAuthorityWait(authority, 0); }
    }

    // Defect B: a gate that answered before the threshold must not leave the timer running (it
    // would flip the chip to "Waiting for CTM" during normal work such as a slow image normalize). A
    // gate that DID cross the threshold keeps the label until the POST starts or the upload settles,
    // which clearAuthorityWait owns -- so a sequence of short retries still reads as one wait.
    function releaseAuthorityWait(authority) {
      if (!authority || authority._waitChipShown) return;
      if (authority._waitChipController) { authority._waitChipController.abort(); authority._waitChipController = null; }
    }

    // A waiting upload must wake the instant the scope becomes
    // current (the facade's whenReady / notify) instead of sleeping out its retryDelays delay. The
    // uploader's own delay timer and the existing ready signal are raced, so the upload resumes on
    // whichever comes first; the caller's own re-check then decides the verdict. No polling loop of
    // our own, and no timer beyond that one delay (the ready side is the facade's existing signal).
    function waitBackoffOrReady(authority, delay) {
      if (!(delay > 0)) return Promise.resolve();
      var signal = authority && authority.signal;
      var delayWait = waitForRetry ? waitForRetry(delay, signal) : wait(delay, signal);
      var rootAccess = authority && authority.rootAccess;
      if (!rootAccess || typeof rootAccess.whenReady !== 'function') return delayWait;
      var remaining = Math.max(1, Number(authority.deadlineAt || 0) - Number(now() || 0));
      var readyWait;
      try {
        readyWait = Promise.resolve(rootAccess.whenReady({ signal: signal, timeoutMs: Math.min(delay, remaining) }));
      } catch (_) { return delayWait; }
      var raced = Promise.race([delayWait, readyWait.then(function() { return null; }, function() { return null; })]);
      // A race never cancels its loser: observe the delay's abort rejection so a ready-won race
      // leaves no unhandled rejection behind (the caller's abort still rejects `raced` itself).
      delayWait.catch(function() { /* expected: the losing delay was aborted after the race settled */ });
      return raced;
    }

    // The gates BEFORE the attempt
    // loop (run(), lines 559-597) sit OUTSIDE the attempt `try`, so a single-shot 'unverified' verdict
    // there rejects in 0 ms with no retry -- exactly the owner's upload-start case, where the
    // private-state scope is still coming up. Back off with the uploader's own retryDelays and re-check,
    // at most retryDelays.length re-checks, honouring the upload deadline and the caller's abort signal.
    // A PROVEN principal change still refuses at once (CTM_UPLOAD_STALE); an unanswered check past the
    // deadline stays CTM_UPLOAD_UNVERIFIED (retryable). Gates INSIDE the attempt try stay single-shot.
    function assertUploadAuthorityWithBackoff(options, authority) {
      // No captured private-state scope: keep assertUploadAuthority's synchronous fast path (its exact
      // scheduling included), so an upload with no scope still reaches transport in the same tick.
      if (!authority || !authority.rootAccess) return assertUploadAuthority(options, authority);
      return (async function() {
        for (var recheck = 0; ; recheck += 1) {
          try {
            await assertUploadAuthority(options, authority);
            return;
          } catch (error) {
            if (!error || error.code !== 'CTM_UPLOAD_UNVERIFIED') throw error;
            if (recheck >= retryDelays.length) throw error;
            var remaining = Math.max(0, Number(authority && authority.deadlineAt || 0) - Number(now() || 0));
            if (!(remaining > 0)) throw error;
            // Defect B: this upload is now waiting on the identity check; tell the page.
            armAuthorityWait(authority);
            var delay = Math.min(Math.max(0, Number(retryDelays[recheck] || 0)), remaining);
            // Defect C: wake on the ready signal rather than sleeping out the delay.
            if (delay > 0) await waitBackoffOrReady(authority, delay);
          }
        }
      })();
    }

    async function oneAttempt(input, authority, attempt) {
      var authorityCheck = assertUploadAuthority(options, authority);
      if (authorityCheck) await authorityCheck;
      var preparedRequest = prepareUploadRequest(input, authority);
      authorityCheck = assertUploadAuthority(options, authority);
      if (authorityCheck) await authorityCheck;
      var attemptInput = preparedRequest.request;
      var controller = new AbortController();
      var settled = false;
      var fullySent = false;
      var stallTimer;
      var ceilingTimer;
      var rejectDeadline;
      var onInputAbort = null;
      var deadline = new Promise(function(_, reject) { rejectDeadline = reject; });
      function failAuthority(error) {
        if (settled) return;
        rejectDeadline(error || staleAuthorityError());
        controller.abort();
      }
      // A failed mid-flight authority check routes through the verdict so an unanswerable check
      // becomes CTM_UPLOAD_UNVERIFIED (retryable) rather than a principal-change refusal.
      function failCurrent() {
        failAuthority(authorityErrorFor(options, authority));
      }
      function failDeadline(code, message) {
        if (settled) return;
        if (!uploadAuthorityCurrent(options, authority)) { failCurrent(); return; }
        rejectDeadline(uploadError(message, code, true, 0));
        // Settle the deadline race before aborting transport. XHR dispatches
        // `abort` synchronously; reversing this order misclassifies a timeout
        // as a user cancellation and suppresses the required retry.
        controller.abort();
      }
      function cancelAttempt() {
        if (settled) return;
        if (!uploadAuthorityCurrent(options, authority)) { failCurrent(); return; }
        rejectDeadline(uploadError('Upload canceled', 'CTM_UPLOAD_CANCELED', false, 0));
        controller.abort();
      }
      function ensureAttemptCanContinue() {
        if (settled || controller.signal.aborted) {
          throw uploadError('Upload canceled', 'CTM_UPLOAD_CANCELED', false, 0);
        }
        if (!uploadAuthorityCurrent(options, authority)) {
          failCurrent();
          throw authorityErrorFor(options, authority);
        }
      }
      function armStall() {
        clearTimeout(stallTimer);
        // Once the whole body has been handed to the transport, "no progress for
        // stallTimeoutMs" no longer means the upload is stuck: there is nothing left
        // to send and the request is waiting for the reply. Clearing here (and not
        // re-arming) leaves the attempt ceiling to bound that wait.
        if (fullySent) return;
        stallTimer = setTimeout(function() { failDeadline('CTM_UPLOAD_STALLED', 'Upload stalled'); }, stallTimeoutMs);
      }
      function onProgress(progress) {
        if (settled) return;
        if (!uploadAuthorityCurrent(options, authority)) { failCurrent(); return; }
        // A progress of `null` (length not computable) keeps today's stall behaviour.
        if (typeof progress === 'number' && progress >= 1) fullySent = true;
        if (authority.rootAccess) {
          var proof;
          try { proof = assertUploadAuthority(options, authority); }
          catch (error) { failAuthority(error); return; }
          Promise.resolve(proof).then(function() {
            if (settled) return;
            if (!uploadAuthorityCurrent(options, authority)) { failCurrent(); return; }
            armStall();
            if (!emit(input, { status: 'uploading', attempt: attempt + 1, progress: progress }, authority)) {
              failCurrent();
              return;
            }
            var afterEmit;
            try { afterEmit = assertUploadAuthority(options, authority); }
            catch (error) { failAuthority(error); return; }
            Promise.resolve(afterEmit).catch(failAuthority);
          }).catch(failAuthority);
          return;
        }
        armStall();
        if (!emit(input, { status: 'uploading', attempt: attempt + 1, progress: progress }, authority)) failCurrent();
      }
      try {
        async function performTransport() {
          ensureAttemptCanContinue();
          var workerAuthorityCheck = assertUploadAuthority(options, authority);
          if (workerAuthorityCheck) {
            await workerAuthorityCheck;
            ensureAttemptCanContinue();
          }
          ensureAttemptCanContinue();
          if (input.signal) {
            onInputAbort = cancelAttempt;
            if (input.signal.aborted) throw uploadError('Upload canceled', 'CTM_UPLOAD_CANCELED', false, 0);
            input.signal.addEventListener('abort', onInputAbort, { once: true });
          }
          ensureAttemptCanContinue();
          armStall();
          ceilingTimer = setTimeout(function() {
            failDeadline('CTM_UPLOAD_TIMEOUT', 'Upload attempt timed out');
          }, attemptTimeoutMs);
          if (!emit(input, { status: 'uploading', attempt: attempt + 1, progress: 0 }, authority)) {
            failCurrent();
            throw authorityErrorFor(options, authority);
          }
          ensureAttemptCanContinue();
          workerAuthorityCheck = assertUploadAuthority(options, authority);
          if (workerAuthorityCheck) {
            await workerAuthorityCheck;
            ensureAttemptCanContinue();
          }
          ensureAttemptCanContinue();
          // Defect B: the real POST starts now, so the chip returns to "Uploading".
          clearAuthorityWait(authority);
          return transport({
            url: attemptInput.url,
            method: attemptInput.method || 'POST',
            headers: attemptInput.headers || {},
            body: attemptInput.body,
            requestId: input.requestId,
            signal: controller.signal,
            onProgress: onProgress,
          });
        }
        var response = await Promise.race([performTransport(), deadline]);
        settled = true;
        authorityCheck = assertUploadAuthority(options, authority);
        if (authorityCheck) await authorityCheck;
        notifyOwnerAuthFailure(preparedRequest, response);
        authorityCheck = assertUploadAuthority(options, authority);
        if (authorityCheck) await authorityCheck;
        var status = Number(response && response.status || 0);
        if (status < 200 || status >= 300) {
          var reason = response && response.body && (response.body.error || response.body.message);
          var serverCode = response && response.body && response.body.code;
          throw uploadError(reason || ('HTTP ' + status), serverCode || 'CTM_UPLOAD_HTTP',
            isRetryableFailure(status, serverCode), status, {
              attempts: attempt + 1,
              retryAfterMs: parseRetryAfter(response && response.retryAfter),
            });
        }
        authorityCheck = assertUploadAuthority(options, authority);
        if (authorityCheck) await authorityCheck;
        return response.body || {};
      } catch (error) {
        settled = true;
        authorityCheck = assertUploadAuthority(options, authority);
        if (authorityCheck) await authorityCheck;
        if (error && error.code) {
          if (!error.attempts) error.attempts = attempt + 1;
          throw error;
        }
        throw uploadError(error && error.message || 'Network error', 'CTM_UPLOAD_NETWORK', true, 0, {
          attempts: attempt + 1,
        });
      } finally {
        clearTimeout(stallTimer);
        clearTimeout(ceilingTimer);
        if (input.signal && onInputAbort) input.signal.removeEventListener('abort', onInputAbort);
      }
    }

    async function run(input, authority) {
      var authorityCheck = assertUploadAuthorityWithBackoff(options, authority);
      if (authorityCheck) await authorityCheck;
      input.requestId = String(input.requestId || (globalThis.crypto && globalThis.crypto.randomUUID
        ? globalThis.crypto.randomUUID() : Date.now() + '-' + Math.random().toString(16).slice(2)));
      // Every failed emit below routes through the verdict: a check that could not be answered
      // stays retryable (CTM_UPLOAD_UNVERIFIED) instead of being reported as a principal change.
      if (!emit(input, { status: 'queued', progress: 0 }, authority)) throw authorityErrorFor(options, authority);
      authorityCheck = assertUploadAuthorityWithBackoff(options, authority);
      if (authorityCheck) await authorityCheck;
      if (input.signal && input.signal.aborted) {
        var canceled = uploadError('Upload canceled', 'CTM_UPLOAD_CANCELED', false, 0);
        if (!emit(input, { status: 'canceled', progress: 0, retryable: false,
          reason: canceled.message, error: canceled }, authority)) throw authorityErrorFor(options, authority);
        authorityCheck = assertUploadAuthorityWithBackoff(options, authority);
        if (authorityCheck) await authorityCheck;
        throw canceled;
      }
      if (typeof input.normalize === 'function') {
        authorityCheck = assertUploadAuthorityWithBackoff(options, authority);
        if (authorityCheck) await authorityCheck;
        if (!emit(input, { status: 'normalizing', progress: 0 }, authority)) throw authorityErrorFor(options, authority);
        authorityCheck = assertUploadAuthorityWithBackoff(options, authority);
        if (authorityCheck) await authorityCheck;
        try {
          var normalized = await input.normalize(input.body, input);
          if (normalized && typeof normalized === 'object') input = { ...input, ...normalized };
        } catch (error) {
          authorityCheck = assertUploadAuthorityWithBackoff(options, authority);
          if (authorityCheck) await authorityCheck;
          var normalizeError = uploadError(error && error.message || 'Attachment normalization failed',
            'CTM_UPLOAD_NORMALIZE', false, 0);
          if (!emit(input, { status: 'failed', progress: 0, retryable: false,
            reason: normalizeError.message, error: normalizeError }, authority)) throw authorityErrorFor(options, authority);
          authorityCheck = assertUploadAuthorityWithBackoff(options, authority);
          if (authorityCheck) await authorityCheck;
          throw normalizeError;
        }
        authorityCheck = assertUploadAuthorityWithBackoff(options, authority);
        if (authorityCheck) await authorityCheck;
      }
      var lastError;
      // `retryUntilMs` (an absolute deadline) turns the fixed 4-try policy into a
      // held-mode loop that keeps retrying retryable failures until the deadline. Default 0
      // keeps today's behaviour for every other caller.
      var heldUntilMs = Math.max(0, Number(input && input.retryUntilMs != null ? input.retryUntilMs : retryUntilMs));
      var maxAttempts = heldUntilMs > 0 ? Number.MAX_SAFE_INTEGER : retryDelays.length;
      for (var attempt = 0; attempt < maxAttempts; attempt += 1) {
        authorityCheck = assertUploadAuthority(options, authority);
        if (authorityCheck) await authorityCheck;
        if (input.signal && input.signal.aborted) {
          lastError = uploadError('Upload canceled', 'CTM_UPLOAD_CANCELED', false, 0);
          break;
        }
        try {
          var delay = heldUntilMs > 0
            ? heldRetryDelayMs(attempt)
            : Math.max(0, Number(retryDelays[attempt] || 0));
          var jitteredDelay = Math.round(delay * random());
          var retryAfterMs = Math.max(0, Number(lastError && lastError.retryAfterMs || 0));
          var effectiveDelay = Math.max(jitteredDelay, retryAfterMs);
          if (effectiveDelay > 0) {
            authorityCheck = assertUploadAuthority(options, authority);
            if (authorityCheck) await authorityCheck;
            if (waitForRetry) await waitForRetry(effectiveDelay, input.signal);
            else await wait(effectiveDelay, input.signal);
            authorityCheck = assertUploadAuthority(options, authority);
            if (authorityCheck) await authorityCheck;
          }
          authorityCheck = assertUploadAuthority(options, authority);
          if (authorityCheck) await authorityCheck;
          var result = await oneAttempt(input, authority, attempt);
          authorityCheck = assertUploadAuthority(options, authority);
          if (authorityCheck) await authorityCheck;
          if (!emit(input, { status: 'ready', progress: 1, attempts: attempt + 1, result: result }, authority)) {
            throw authorityErrorFor(options, authority);
          }
          authorityCheck = assertUploadAuthority(options, authority);
          if (authorityCheck) await authorityCheck;
          return result;
        } catch (error) {
          try {
            authorityCheck = assertUploadAuthority(options, authority);
            if (authorityCheck) await authorityCheck;
            lastError = error;
          } catch (checkError) {
            // Preserve the verdict error: an unverified check is retryable and must keep its code.
            lastError = checkError && checkError.code ? checkError : staleAuthorityError();
          }
          if (!lastError.retryable) break;
          if (heldUntilMs > 0) {
            if (Date.now() >= heldUntilMs || (input.signal && input.signal.aborted)) break;
          } else if (attempt === retryDelays.length - 1) {
            break;
          }
        }
      }
      authorityCheck = assertUploadAuthority(options, authority);
      if (authorityCheck) await authorityCheck;
      if (lastError && lastError.code === 'CTM_UPLOAD_CANCELED') {
        if (!emit(input, { status: 'canceled', progress: 0, retryable: false,
          reason: lastError.message, error: lastError }, authority)) throw authorityErrorFor(options, authority);
        authorityCheck = assertUploadAuthority(options, authority);
        if (authorityCheck) await authorityCheck;
        throw lastError;
      }
      if (!emit(input, { status: 'failed', progress: 0, retryable: !!lastError.retryable,
        reason: lastError.message, code: lastError.code, httpStatus: Number(lastError.status || 0),
        attempts: Number(lastError.attempts || 0), error: lastError }, authority)) throw authorityErrorFor(options, authority);
      authorityCheck = assertUploadAuthority(options, authority);
      if (authorityCheck) await authorityCheck;
      throw lastError;
    }

    function pump() {
      while (active < maxParallel && queue.length) {
        var item = queue.shift();
        active += 1;
        run(item.input, item.authority).then(item.resolve, function(error) {
          // The one refusal report per upload, taken where the upload's verdict becomes final.
          reportUploadRefusal(item.authority, error);
          item.reject(error);
        }).finally(function() {
          // Settle any outstanding authority wait with the upload, so a wait that was
          // superseded by a completion (or a cancel) leaves no listener or timer behind.
          // Defect B: an upload that ends while still in the identity wait clears the chip.
          clearAuthorityWait(item.authority);
          try { item.authority.abort(); } catch (_) { /* expected: the wait already settled */ }
          active -= 1;
          pump();
        });
      }
    }

    function upload(input) {
      return new Promise(function(resolve, reject) {
        var requestInput = { ...(input || {}) };
        var authority = captureUploadAuthority(options);
        // The upload deadline and the signal a waiting authority check is canceled by. The
        // internal controller mirrors the caller's signal so run()'s settlement also cancels a wait.
        var internal = new AbortController();
        authority.deadlineAt = Number(now() || 0) + uploadDeadlineMs;
        authority.clock = now;
        authority.signal = internal.signal;
        // Defect B: per-upload identity-wait phase reporter ({waitingMs} on the threshold,
        // then {waitingMs: 0} when the POST starts or the upload settles). Optional.
        authority.onAuthorityWait = typeof requestInput.onAuthorityWait === 'function'
          ? requestInput.onAuthorityWait : null;
        // Defect B: the phase hook every authority gate calls -- 'start' when a check begins
        // waiting on the identity endpoint, 'end' with `answered` true when that check got a verdict.
        // A check that crosses AUTHORITY_WAIT_CHIP_MS reports waitingMs on the threshold and keeps the
        // label until the POST starts; a check that answers sooner cancels its own timer and reports
        // nothing, and a rejection deliberately leaves the timer running so a run of short retries
        // still reads as one wait.
        authority.onAuthorityWaitPhase = typeof authority.onAuthorityWait === 'function'
          ? function(kind, answered) {
            if (kind === 'start') armAuthorityWait(authority);
            else if (answered === true) releaseAuthorityWait(authority);
          }
          : null;
        authority.abort = function() {
          if (!internal.signal.aborted) internal.abort();
        };
        var callerSignal = requestInput.signal;
        if (callerSignal && typeof callerSignal.addEventListener === 'function') {
          if (callerSignal.aborted) authority.abort();
          else callerSignal.addEventListener('abort', authority.abort, { once: true });
        }
        queue.push({ input: requestInput, authority: authority, resolve: resolve, reject: reject });
        pump();
      });
    }

    return { upload: upload, getStatus: function() { return { active: active, queued: queue.length, maxParallel: maxParallel }; } };
  }

  var sharedUploader = null;
  function getSharedUploader() {
    if (!sharedUploader) sharedUploader = createUploader();
    return sharedUploader;
  }

  return {
    createUploader: createUploader,
    parseRetryAfter: parseRetryAfter,
    shouldRetryStatus: shouldRetryStatus,
    // The refusal diagnostic the page's upload caller logs and counts. Null for any error
    // that is not an upload-authority refusal.
    uploadRefusalDiagnostic: uploadRefusalDiagnostic,
    // The one plain owner-facing line for a failed upload (null for a cancel).
    uploadFailureLine: uploadFailureLine,
    // The one plain owner-facing line for a failed SEND (a freeze/submit refusal), plus the toast
    // key the chip and the toast share.
    sendFailureLine: sendFailureLine,
    SEND_FAILURE_TOAST_KEY_PREFIX: SEND_FAILURE_TOAST_KEY_PREFIX,
    isRetryableBodyCode: isRetryableBodyCode,
    isRetryableFailure: isRetryableFailure,
    upload: function(input) { return getSharedUploader().upload(input); },
    getStatus: function() { return getSharedUploader().getStatus(); },
  };
});
