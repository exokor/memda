'use strict';

(function exposeRootPrivateStateRuntime(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMRootPrivateStateRuntime = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  // The upload-authority verdict
  // facade, kept outside createRootPrivateStateRuntime so that function stays inside its own-line
  // budget (lint/file-size.config.json). The runtime supplies the scope, its current-lease predicate
  // and its recovery owner; this factory owns the waiters, the poll and the verdict table.
  function createUploadAuthorityFacade(options = {}) {
    const getScope = options.getScope;
    const isCurrent = options.isCurrent;
    const getActiveLease = options.getActiveLease;
    const isRecovering = options.isRecovering;
    const win = options.win || globalThis;
    const report = typeof options.report === 'function' ? options.report : () => {};
    const READY_POLL_MS = 250;
    const readyWaiters = new Set();

    // Wake every `whenReady` waiter on a scope state change; each re-checks its own isCurrent().
    function notify() {
      if (!readyWaiters.size) return;
      for (const wake of Array.from(readyWaiters)) {
        try { wake(); } catch (error) { report([error]); }
      }
    }

    // The lease's principal from the scope's own per-lease metadata; null for an unknown (retired) lease.
    function principalOf(candidate) {
      const scope = getScope();
      if (!candidate || !scope || typeof scope.leaseIdentity !== 'function') return null;
      const identity = scope.leaseIdentity(candidate);
      if (!identity || typeof identity.authSignature !== 'string') return null;
      return Object.freeze({ signature: identity.authSignature, instanceId: identity.instanceId });
    }

    // Tri-state verdict: only a proven principal/instance change is 'changed'; a check the scope cannot
    // answer, or a scope still recovering, is 'unverified'; 'none' is the caller's "not proven" case.
    function failureKind() {
      const scope = getScope();
      const snapshot = scope && typeof scope.snapshot === 'function' ? scope.snapshot() : null;
      const code = snapshot && snapshot.code;
      if (code === 'private_scope_principal_unavailable' || code === 'private_scope_identity_unavailable') return 'changed';
      if (snapshot && snapshot.status === 'ready') return 'unverified';
      if (code === 'private_scope_invalidated' && !isRecovering()) return 'changed';
      if (isRecovering()) return 'unverified';
      return 'none';
    }

    // Resolve the current lease once isCurrent() is true, or null on timeout/abort. Woken by notify()
    // with a 250 ms fallback poll; every timer and abort listener is cleared when the wait settles.
    function whenReady(opts = {}) {
      const signal = opts && opts.signal;
      const timeoutMs = Math.max(0, Number(opts && opts.timeoutMs) || 0);
      const setTimer = typeof win.setTimeout === 'function' ? win.setTimeout.bind(win) : setTimeout;
      const clearTimer = typeof win.clearTimeout === 'function' ? win.clearTimeout.bind(win) : clearTimeout;
      return new Promise((resolve) => {
        let settled = false;
        let timeoutTimer = null;
        let pollTimer = null;
        const wake = () => { if (isCurrent()) finish(getActiveLease()); };
        function cleanup() {
          readyWaiters.delete(wake);
          if (timeoutTimer !== null) clearTimer(timeoutTimer);
          if (pollTimer !== null) clearTimer(pollTimer);
          if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
        }
        function finish(value) {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        }
        function onAbort() { finish(null); }
        if (isCurrent()) { resolve(getActiveLease()); return; }
        if (signal && signal.aborted) { resolve(null); return; }
        readyWaiters.add(wake);
        if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
        if (timeoutMs > 0) timeoutTimer = setTimer(() => finish(null), timeoutMs);
        pollTimer = setTimer(function poll() {
          pollTimer = null;
          if (isCurrent()) { finish(getActiveLease()); return; }
          pollTimer = setTimer(poll, READY_POLL_MS);
        }, READY_POLL_MS);
      });
    }

    // The frozen access facade the runtime hands to callers: the scope passthroughs plus the verdict
    // table and the ready-wait, all wired to the runtime's own scope/current-lease/recovery state.
    const facade = Object.freeze({
      capture: () => isCurrent() ? getActiveLease() : null,
      isCurrent,
      verifyCurrent: options.verifyCurrent,
      // Owner scope: `owner.access.continuityKey(lease)` is the page's own stable
      // continuity hash over (origin + instance + principal signature); queue-draft-recovery.js refuses an
      // unloaded-save re-apply without it, so the frozen access facade must expose it beside verifyCurrent.
      continuityKey: options.continuityKey,
      storageFor: options.storageFor,
      registerDisposer: options.registerDisposer,
      principalOf,
      failureKind,
      whenReady,
    });

    return Object.freeze({ principalOf, failureKind, whenReady, notify, facade });
  }

  function createRootPrivateStateRuntime(options = {}) {
    const win = options.window || (typeof window !== 'undefined' ? window : globalThis);
    const scopeApi = options.scopeApi || win.CTMPrivateStateScope;
    const desktopAccess = options.desktopAccess || win.DesktopOwnerAccess;
    if (!scopeApi || typeof scopeApi.createPrivateStateScope !== 'function') {
      throw new Error('CTM private state scope is unavailable');
    }

    let scope;
    let activeLease = null;
    let operation = 0;
    let appPreparationOperation = 0;
    let preparation = null;
    let wakeStatusBatchOwner = null;
    const disposers = new Map();
    const leasePrefixes = new Map();
    // Exactly one automatic recovery owner. It is either a queued timer
    // (record.timer) or an in-flight bootstrap (record.timer === null while
    // record.promise runs); repeated transient triggers coalesce onto it.
    const RECOVERY_BASE_DELAY_MS = 500;
    const RECOVERY_MAX_DELAY_MS = 5000;
    // A 429 backoff must outlive the recovery record,
    // because a run that reaches connect drops the record and a fresh one would restart at the
    // base delay. The strike counter is therefore runtime-scoped.
    // Base: the first 429 waits 500..1000 ms (equal jitter of 1000).
    const RATE_LIMIT_BASE_DELAY_MS = 1000;
    // Cap exceeds the 12 s full-refill time of the per-device bucket (burst 120 / 10 tokens/s).
    const RATE_LIMIT_MAX_DELAY_MS = 30000;
    // Strikes reset once the limiter has been quiet this long (more than two full refills).
    const RATE_LIMIT_DECAY_MS = 30000;
    const rateLimit = { strikes: 0, lastAt: 0 };
    const clockNow = options.now || Date.now;
    const clockRandom = options.random || Math.random;
    let recovery = null;
    // Every recovery run still settling, including runs already fenced off by a
    // cancel. Manual/start takeover awaits this set so no fresh preparation starts
    // while obsolete work can still create factories or read private rows.
    const outstandingRuns = new Set();
    // Monotonic manual/start takeover generation. A newer takeover supersedes an
    // older one, so only the newest may start a fresh preparation.
    let takeoverOperation = 0;
    // True only while this runtime is lowering its own scope, so the synchronous
    // private_scope_invalidated notification is not mistaken for a terminal failure.
    let selfInvalidating = false;
    const STATIC_PAUSE_CODES = new Set([
      'private_scope_unavailable',
      'private_scope_auth_unavailable',
      'private_scope_identity_unavailable',
      'private_scope_principal_unavailable',
      'private_scope_hash_unavailable',
      'private_scope_invalidated',
    ]);

    function isCurrent(lease = activeLease) {
      return Boolean(lease && lease === activeLease && scope.isCurrent(lease));
    }

    function verifyCurrent(lease) {
      return scope.verifyCurrent(lease);
    }

    function continuityKey(lease) {
      return scope.continuityKey(lease);
    }

    function attemptRetirement(action, errors) {
      try { action(); } catch (error) { errors.push(error); }
    }

    function reportRetirementErrors(errors) {
      if (!errors.length) return;
      if (typeof options.onRetirementErrors === 'function') options.onRetirementErrors(errors);
      else win.console?.error?.('[private-state] retirement incomplete', errors);
    }

    function retireCurrent() {
      const previous = activeLease;
      activeLease = null;
      if (!previous) return;
      leasePrefixes.delete(previous);
      const owned = disposers.get(previous);
      disposers.delete(previous);
      const errors = [];
      if (owned) {
        for (const dispose of owned) attemptRetirement(dispose, errors);
      }
      attemptRetirement(retireRootResources, errors);
      reportRetirementErrors(errors);
      if (typeof options.onRetire === 'function') options.onRetire(previous);
    }

    function retireRootResources() {
      const app = options.rootResources;
      if (!app) return;
      for (const timer of (typeof app.getTimers === 'function' ? app.getTimers() : [])) {
        if (timer !== null && timer !== undefined) win.clearTimeout(timer);
      }
      const state = app.state;
      const errors = [];
      const socket = state && state.ws;
      if (socket && socket.readyState < (win.WebSocket?.CLOSING ?? 2)) {
        attemptRetirement(() => socket.close(4001, 'private state paused'), errors);
      }
      attemptRetirement(() => win.CTMPromptOutbox?.dispose?.(), errors);
      attemptRetirement(() => win.CTMPromptOutboxConfirm?.dispose?.(), errors);
      attemptRetirement(() => win.CTMPromptSubmission?.dispose?.(), errors);
      win.CTMPromptOutbox = null;
      win.CTMPromptOutboxConfirm = null;
      win.CTMPromptSubmission = null;
      app.promptOutboxTrayIds?.clear?.();
      win.document?.getElementById('prompt-submission-tray')?.remove();
      win.document?.getElementById('recent-session-list')?.replaceChildren();
      win.document?.getElementById('session-list')?.replaceChildren();
      attemptRetirement(clearSharedPrivateDom, errors);
      if (typeof app.clearPrivateRows === 'function') app.clearPrivateRows();
      if (state && state.sessions && typeof state.sessions.entries === 'function') {
        for (const [id, session] of state.sessions.entries()) {
          attemptRetirement(() => app.disposeSessionHistory?.(id), errors);
          attemptRetirement(() => app.disposeSessionClientSurface?.(session), errors);
        }
        state.sessions.clear();
      }
      if (state) {
        state.tabOrder = [];
        state.activeTab = '';
        state._wakeBatching = false;
        state.reviewingSessionId = null;
        state.splitRoot = null;
        state.savedSplitLayout = null;
        state.focusedPaneId = null;
        state._reviewRequestCounter = (Number(state._reviewRequestCounter) || 0) + 1;
        state._reviewLiveSubSid = null;
        state.sessionScrollbackRows = {};
        for (const key of ['_savedActiveSession', '_savedActiveNav', '_savedActivePrompt', '_savedTabOrder',
          '_savedReviewingSession', '_savedSplitLayout', '_savedFocusedPane']) delete state[key];
      }
      attemptRetirement(() => app.clearSharedPrivateUi?.(), errors);
      attemptRetirement(() => app.renderPrivateTabs?.(), errors);
      attemptRetirement(() => app.stopReconnect?.(), errors);
      // The reconnect FSM belonged to the retired lease. A fresh, verified
      // bootstrap owns the next connect, so the flags must not stay latched.
      if (state) {
        state._reconnecting = false;
        state._restarting = false;
      }
      reportRetirementErrors(errors);
    }

    function clearSharedPrivateDom() {
      const doc = win.document;
      for (const id of ['review-panel', 'review-info', 'review-actions', 'review-messages',
        'review-search-bar',
        'review-search-input', 'review-search-count', 'review-prompt-nav',
        'review-scroll-bottom', 'truncate-confirm', 'terminal-area']) {
        const el = doc?.getElementById(id);
        if (!el) continue;
        if (id === 'review-panel') el.classList.remove('active');
        else if (id === 'review-search-bar') el.style.display = 'none';
        else if (id === 'review-search-input') el.value = '';
        else if (id === 'truncate-confirm') el.classList.remove('active');
        else if (id === 'terminal-area') el.querySelectorAll('.split-container, .pane-leaf').forEach(node => node.remove());
        else if (id === 'review-prompt-nav') {
          const badge = el.querySelector('.prompt-nav-badge');
          if (badge) badge.textContent = '0 prompts';
          el.querySelectorAll('.prompt-nav-btn').forEach(button => { button.disabled = true; });
        } else if (id === 'review-scroll-bottom') el.style.display = 'none';
        else if (id === 'review-messages') {
          el.replaceChildren();
          for (const key of ['turnMode', 'sessionId', 'fetchId', 'projectEntry', 'reviewState', 'hasMore', 'olderCursor']) delete el.dataset[key];
          delete el._reviewTurnList;
          delete el._reviewCtx;
        } else if (id === 'review-info' || id === 'review-actions' || id === 'review-search-count') el.replaceChildren();
      }
      const title = doc?.getElementById('review-title');
      if (title) title.textContent = 'Session Review';
    }

    function backing(method, key, value) {
      let lease = null;
      for (const [candidate, prefix] of leasePrefixes) {
        if (String(key).startsWith(prefix)) { lease = candidate; break; }
      }
      const mutation = method !== 'getItem';
      const stale = () => { throw new Error('stale_private_scope'); };
      const unavailable = () => { throw new Error('private_scope_storage_unavailable'); };
      if (!lease) return mutation ? stale() : null;
      if (!scope.isCurrent(lease) || !isCurrent(lease)) return mutation ? stale() : null;
      let storage;
      try {
        if (!scope.isCurrent(lease) || !isCurrent(lease)) return mutation ? stale() : null;
        storage = win.localStorage;
      } catch {
        return mutation ? unavailable() : null;
      }
      if (!scope.isCurrent(lease) || !isCurrent(lease)) return mutation ? stale() : null;
      if (!storage || typeof storage[method] !== 'function') return mutation ? unavailable() : null;
      if (!scope.isCurrent(lease) || !isCurrent(lease)) return mutation ? stale() : null;
      const result = method === 'getItem'
        ? storage.getItem(key)
        : method === 'setItem' ? storage.setItem(key, value) : storage.removeItem(key);
      if (!scope.isCurrent(lease) || !isCurrent(lease)) return mutation ? stale() : null;
      return result === undefined ? null : result;
    }

    const uploadAuthority = createUploadAuthorityFacade({ getScope: () => scope, isCurrent, win,
      report: reportRetirementErrors, getActiveLease: () => activeLease, verifyCurrent, continuityKey, storageFor, registerDisposer,
      isRecovering: () => recovery !== null || Array.from(outstandingRuns).some((run) => !run.canceled) });

    scope = scopeApi.createPrivateStateScope({
      // The desktop opts into the phone's transient-verify rule — an ANSWERED 503/429
      // fails the operation (retryable); 401/403, malformed reply or a mismatch still reaches rejectFor.
      transientVerifyKeepsReady: true,
      fetch: (...args) => {
        const fetcher = desktopAccess && typeof desktopAccess.getRawFetch === 'function'
          ? desktopAccess.getRawFetch() : null;
        if (typeof fetcher !== 'function') {
          // A missing raw-fetch implementation is a configuration error, not a
          // transport outage: it carries a non-transient code and no status, and
          // the explicit discriminator survives the scope's blanket fetch catch.
          throw {
            code: 'private_scope_unavailable',
            privateScopeConfiguration: true,
            message: 'desktop raw fetch is unavailable',
          };
        }
        return fetcher(...args);
      },
      location: win.location,
      crypto: win.crypto,
      storage: {
        getItem: (key) => backing('getItem', key),
        setItem: (key, value) => backing('setItem', key, value),
        removeItem: (key) => backing('removeItem', key),
      },
      onStateChange: (snapshot) => {
        // A `whenReady` waiter must be woken before this handler's ready-snapshot early return.
        uploadAuthority.notify();
        if (!snapshot || snapshot.status === 'ready') return;
        // This runtime just lowered its own scope; that notification is ours, not a
        // terminal failure, so it must not cancel the transient retry we preserve.
        if (selfInvalidating) return;
        retireCurrent();
        // A transient (no-response or 5xx) scope block asks the one recovery owner
        // for a fresh bootstrap. A typed non-transient failure (401/403/malformed
        // identity/JSON/hash) cancels any queued retry: a raw-scope failure
        // bypasses the desktop-auth callback, so this is the only place a queued
        // transient retry learns the outage became terminal. A code-less
        // "preparing" notification neither requests nor cancels.
        if (transientScopeStatus(snapshot)) requestRecovery(rateLimitHint(snapshot, null));
        else if (snapshot.code) { cancelRecovery(); cancelTakeovers(); }
      },
    });

    async function prepare() {
      if (preparation) return preparation.promise;
      const currentOperation = ++operation;
      retireCurrent();
      const attempt = { promise: null };
      attempt.promise = Promise.resolve().then(() => scope.prepare()).then((lease) => {
        if (currentOperation !== operation || !lease || !scope.isCurrent(lease)) return null;
        activeLease = lease;
        return lease;
      }).finally(() => {
        if (preparation === attempt) preparation = null;
      });
      preparation = attempt;
      return attempt.promise;
    }

    function invalidate(options) {
      const recover = Boolean(options && options.recover === true) && recoveryEnabled();
      if (recover && recovery) {
        // The owner keeps ownership, but any lease it has just acquired belongs to
        // the failed attempt: retire it (runtime AND scope, so snapshot/key/
        // databaseName can no longer use it) and require one more transient attempt
        // so the retired lease can never be the one that connects.
        operation += 1;
        appPreparationOperation += 1;
        preparation = null;
        retireCurrent();
        // Only a ready scope has a lease to deny; an already-blocked scope keeps the
        // diagnostic that explains the outage.
        if (scope.snapshot().status === 'ready') lowerScope();
        recovery.pendingRetry = true;
        return;
      }
      operation += 1;
      appPreparationOperation += 1;
      preparation = null;
      if (recover) {
        // A ready scope is retired explicitly; an already-blocked scope keeps the
        // diagnostic that explains the outage.
        retireCurrent();
        if (scope.snapshot().status === 'ready') lowerScope();
        requestRecovery();
        return;
      }
      // Terminal invalidation: cancel the automatic owner first (priority over the
      // scope notification), then lower the scope and retire the runtime lease.
      cancelRecovery();
      cancelTakeovers();
      retireCurrent();
      lowerScope();
    }

    // Lower the scope exactly as the scope's own invalidate() does, but mark the
    // resulting synchronous notification as ours. Without the guard, our own
    // private_scope_invalidated would be read as a terminal failure and would cancel
    // the transient retry this call is preserving.
    function lowerScope() {
      selfInvalidating = true;
      try { scope.invalidate(); }
      finally { selfInvalidating = false; }
    }

    // --- automatic recovery owner -------------------------------------------
    // Exactly one record owns recovery: either a queued timer, or an in-flight
    // bootstrap run. Repeated transient triggers coalesce onto the active owner;
    // a non-transient (terminal) failure clears it without rescheduling.
    function recoveryEnabled() {
      return Boolean(options.bootstrap && typeof options.bootstrap.connect === 'function');
    }

    // The raw fetch is the private-state transport. Its absence is a configuration
    // error, not an outage: such a runtime must never schedule automatic recovery.
    function rawFetchAvailable() {
      try {
        const getter = desktopAccess && desktopAccess.getRawFetch;
        return typeof getter === 'function' && typeof getter.call(desktopAccess) === 'function';
      } catch {
        return false;
      }
    }

    function retryableHttpStatus(status) {
      return status === 0 || status === 429 || (Number.isInteger(status) && status >= 500 && status <= 599);
    }

    function transientScopeStatus(snapshot) {
      return retryableHttpStatus(snapshot && snapshot.httpStatus);
    }

    // The 429 hint for a recovery trigger: {retryAfterMs} when the current failure (else the
    // scope snapshot) is a 429, otherwise null.
    function rateLimitHint(snapshot, error) {
      const status = error ? error.status : snapshot && snapshot.httpStatus;
      if (status !== 429) return null;
      const source = error && error.retryAfterMs !== undefined ? error : snapshot;
      return { retryAfterMs: Number(source && source.retryAfterMs) || 0 };
    }

    function rateLimitDelay(hint) {
      const now = clockNow();
      if (now - rateLimit.lastAt > RATE_LIMIT_DECAY_MS) rateLimit.strikes = 0;
      rateLimit.strikes += 1;
      rateLimit.lastAt = now;
      const ceiling = Math.min(RATE_LIMIT_MAX_DELAY_MS, RATE_LIMIT_BASE_DELAY_MS * 2 ** (rateLimit.strikes - 1));
      const jittered = ceiling / 2 + clockRandom() * ceiling / 2;
      return Math.max(hint.retryAfterMs || 0, jittered);
    }

    function transientFailure(snapshot, error) {
      // A missing raw-fetch implementation is a configuration error: the scope
      // stamps that throw as transport status 0, so re-check the real availability
      // here instead of trusting the stamped status. Never transient.
      if (!rawFetchAvailable()) return false;
      if (typeof desktopAccess?.isMutationBlocked === 'function' && desktopAccess.isMutationBlocked()) return false;
      // A current failure takes precedence over the scope's earlier outage.
      // Unknown principal/configuration errors cannot inherit an old status 0.
      if (error) {
        const status = error.status;
        return retryableHttpStatus(status);
      }
      return transientScopeStatus(snapshot);
    }

    function recoveryDelayFor(attempts) {
      const scaled = RECOVERY_BASE_DELAY_MS * Math.pow(2, Math.max(0, attempts - 1));
      return Math.min(scaled, RECOVERY_MAX_DELAY_MS);
    }

    function clearRecoveryTimer(record) {
      if (!record) return;
      if (record.timer !== null && record.timer !== undefined) {
        try { win.clearTimeout(record.timer); } catch (error) { reportRetirementErrors([error]); }
      }
      record.timer = null;
    }

    // Mark every currently tracked outstanding run as no longer allowed to own
    // scheduling, WITHOUT dropping its promise: the drain set keeps the handle so a
    // manual/start takeover can still await real settlement.
    function fenceOutstandingRuns() {
      const record = recovery;
      if (!record) return;
      clearRecoveryTimer(record);
      record.canceled = true;
      record.generation += 1;
      if (record.run) record.run.canceled = true;
      for (const run of outstandingRuns) run.canceled = true;
    }

    // A promise that settles only once every outstanding recovery run has settled.
    // Ownership is fenced first, so the caller's fresh preparation cannot overlap an
    // obsolete run. This is what manual/start takeover awaits.
    function drainOutstandingRuns() {
      fenceOutstandingRuns();
      recovery = null;
      const pending = Array.from(outstandingRuns, run => run.promise);
      return pending.length ? Promise.all(pending) : null;
    }

    function cancelRecovery() {
      const hadOwner = recovery !== null;
      fenceOutstandingRuns();
      recovery = null;
      return hadOwner;
    }

    // A terminal invalidation ends any in-flight manual/start preparation too: its
    // queued await must resume "superseded" rather than restart after the cancel.
    function cancelTakeovers() {
      takeoverOperation += 1;
    }

    function requestRecovery(hint = null) {
      if (!recoveryEnabled()) return false;
      // A configuration error (no raw fetch) cannot be recovered by a reconnect.
      if (!rawFetchAvailable()) return false;
      // An authority that already refuses mutation cannot be recovered by a
      // reconnect: fail closed and schedule nothing.
      if (typeof desktopAccess?.isMutationBlocked === 'function' && desktopAccess.isMutationBlocked()) return false;
      if (recovery) {
        // One owner: coalesce, but require one more attempt so a lease acquired by
        // the ongoing run after this failure is retired rather than connected.
        recovery.pendingRetry = true;
        if (hint) recovery.rateLimit = hint;
        return false;
      }
      operation += 1;
      appPreparationOperation += 1;
      preparation = null;
      retireCurrent();
      const record = { timer: null, promise: null, canceled: false, pendingRetry: false, attempts: 0, generation: 0 };
      recovery = record;
      if (hint) record.rateLimit = hint;
      scheduleRecovery(record);
      return true;
    }

    function scheduleRecovery(record) {
      if (!record || record.canceled || recovery !== record) return null;
      record.attempts += 1;
      record.pendingRetry = false;
      const hint = record.rateLimit || null;
      record.rateLimit = null;
      // A queued attempt has no live run yet; the timer callback installs the
      // operation promise when it actually starts.
      record.promise = null;
      const generation = record.generation;
      // The scheduled callback returns the operation promise. A browser ignores a
      // timer's return value; the value exists so this run (and a test driving the
      // fake timer) can await the real operation instead of guessing microtask
      // counts. `record.promise` is the same handle held for ownership checks.
      record.timer = win.setTimeout(() => {
        if (recovery !== record || record.canceled || record.generation !== generation) return;
        record.timer = null;
        // `runRecovery` registers itself as outstanding and installs record.promise.
        return runRecovery(record, generation);
      }, hint ? rateLimitDelay(hint) : recoveryDelayFor(record.attempts));
      return record.timer;
    }

    // Take manual/start ownership. Fence obsolete operations and retire the scope
    // BEFORE awaiting: a held prepare/completeBootstrap can otherwise still create
    // prompt factories, read stored private rows, or fire onPrepared while we wait.
    // The returned promise settles only once every obsolete run has truly finished.
    function takeOverRecovery() {
      const hadOwner = recovery !== null;
      if (hadOwner && !outstandingRuns.size
        && recovery.timer === null && !recovery.pendingRetry) {
        // Queued-only owner: cancel the timer; nothing is live to await.
        cancelRecovery();
        return null;
      }
      if (!hadOwner && !outstandingRuns.size) return null;
      operation += 1;
      appPreparationOperation += 1;
      preparation = null;
      retireCurrent();
      lowerScope();
      return drainOutstandingRuns();
    }

    // Start one recovery run and register it as outstanding until it truly settles.
    // `run.canceled` is the per-run fence: a takeover or terminal cancel flips it
    // immediately, so the run can no longer schedule, connect, or publish — but the
    // run's promise stays in `outstandingRuns` so a takeover can await real
    // settlement instead of racing it.
    function runRecovery(record, generation) {
      // Capture the lifetimes already outstanding BEFORE adding this run: a new
      // automatic run must wait them out (a terminal cancel clears the owner but
      // keeps these handles), or it would start prepareForDesktopAccess on top of a
      // held obsolete read.
      const priors = Array.from(outstandingRuns, prior => prior.promise);
      const run = { canceled: false, promise: null, tails: [] };
      outstandingRuns.add(run);
      const body = executeRecovery(record, generation, run, priors);
      // The run's lifetime covers BOTH the execute body and any started tails
      // (prefs), so an owner that clears early cannot drop the drain handle while a
      // held tail is still touching private state.
      run.promise = (async () => {
        let value = false;
        try { value = await body; } catch (error) { reportRetirementErrors([error]); value = false; }
        const tails = await Promise.allSettled(run.tails);
        reportRetirementErrors(tails.filter(tail => tail.status === 'rejected').map(tail => tail.reason));
        outstandingRuns.delete(run);
        return value;
      })();
      record.run = run;
      record.promise = run.promise;
      return run.promise;
    }

    async function executeRecovery(record, generation, run, priors = []) {
      const stillOwner = () => !run.canceled && recovery === record
        && record.canceled !== true && record.generation === generation;
      const flow = options.bootstrap || {};
      let reschedule = false;
      // The owner record exists across the whole run, so `runRecovery` reports
      // what really happened: TRUE means the run reached connect, FALSE means it
      // was canceled or ended terminal. The scheduled callback returns this.
      let reachedConnect = false;
      try {
        // Wait every earlier lifetime, then re-check ownership: the earlier work may
        // have been fenced (terminal cancel) while we waited.
        if (priors.length) await Promise.all(priors);
        if (!stillOwner()) return reachedConnect;
        record.promise = null;
        record.pendingRetry = false;
        const prepared = await prepareForDesktopAccess();
        if (!stillOwner()) return reachedConnect;
        if (!isPreparedCurrent(prepared)) {
          reschedule = transientFailure(scope.snapshot(), prepared && prepared.error);
          if (reschedule) record.rateLimit = rateLimitHint(scope.snapshot(), prepared && prepared.error);
          return reachedConnect;
        }
        if (flow.state) {
          // The prefs tail is part of this run's outstanding lifetime even though the
          // connect below runs in parallel: prefs may depend on the socket.
          const prefs = completeBootstrap(prepared)
            .catch(error => reportPreparedBootstrapFailure(prepared, flow, error));
          run.tails.push(prefs);
          flow.state._prefsLoaded = prefs;
        }
        try { await flow.startClientHealth?.(prepared.lease); }
        catch (error) {
          if (!stillOwner()) return reachedConnect;
          if (isPreparedCurrent(prepared)) {
            try { flow.onClientHealthError?.(error); }
            catch { if (isPreparedCurrent(prepared)) win.console?.error?.('[private bootstrap] health error callback failed'); }
          }
        }
        if (!stillOwner()) return reachedConnect;
        if (!isPreparedCurrent(prepared)) {
          reschedule = transientFailure(scope.snapshot(), null);
          if (reschedule) record.rateLimit = rateLimitHint(scope.snapshot(), null);
          return reachedConnect;
        }
        connectPrepared(prepared, flow);
        reachedConnect = true;
        if (!isPreparedCurrent(prepared)) {
          reschedule = stillOwner() && transientFailure(scope.snapshot(), null);
          if (reschedule) record.rateLimit = rateLimitHint(scope.snapshot(), null);
        }
      } catch (error) {
        if (!stillOwner()) return reachedConnect;
        reschedule = transientFailure(scope.snapshot(), error);
        if (reschedule) record.rateLimit = rateLimitHint(scope.snapshot(), error);
      } finally {
        if (stillOwner()) {
          // A transient trigger that arrived mid-run (a retired fresh lease) sets
          // `pendingRetry`; honor it so the run queues exactly one next attempt.
          // `stillOwner()` already excludes a canceled/terminal record, preserving
          // terminal-cancel precedence. `scheduleRecovery` clears the flag.
          if (reschedule || record.pendingRetry) scheduleRecovery(record);
          else { recovery = null; clearRecoveryTimer(record); }
        }
      }
      return reachedConnect;
    }

    function staticPauseCode(snapshot, error) {
      const code = String(error && error.code || snapshot && snapshot.code || '');
      return STATIC_PAUSE_CODES.has(code) ? code : 'private_scope_unavailable';
    }

    function storageFor(lease) {
      if (!isCurrent(lease)) return null;
      const probe = '__root_private_storage_probe__';
      const scopedProbe = scope.key(probe, lease);
      leasePrefixes.set(lease, scopedProbe.slice(0, -probe.length));
      return scope.storageFor(lease);
    }

    function registerDisposer(lease, dispose) {
      if (!isCurrent(lease) || typeof dispose !== 'function') return false;
      let owned = disposers.get(lease);
      if (!owned) disposers.set(lease, owned = new Set());
      owned.add(dispose);
      return true;
    }

    function createWakeLifetime(state, getSocket) {
      if (!state || typeof getSocket !== 'function') return null;
      const wakeOwners = new WeakMap();
      let idleOwner = null;
      let scheduledDrainRecord = null;
      const clearTimer = typeof win.clearTimeout === 'function' ? win.clearTimeout.bind(win) : globalThis.clearTimeout;

      function ownerFor(wakeState) {
        return wakeState && typeof wakeState === 'object' ? wakeOwners.get(wakeState) || null : idleOwner;
      }

      function isOwnerCurrent(owner) {
        try {
          return !!owner && isCurrent(owner.lease) && getSocket() === owner.socket
            && win._ws === owner.socket && state._wakeState === owner.wakeState
            && Number(state._wakeIdleGeneration || 0) === owner.idleGeneration;
        } catch (_) { return false; }
      }

      function capture(wakeState = state._wakeState, lease = activeLease, socket = getSocket()) {
        if (!lease || !isCurrent(lease) || !socket || getSocket() !== socket || win._ws !== socket
            || state._wakeState !== wakeState) return null;
        const idleGeneration = Number(state._wakeIdleGeneration || 0);
        const previous = ownerFor(wakeState);
        if (previous && previous.lease === lease && previous.socket === socket
            && previous.wakeState === wakeState && previous.idleGeneration === idleGeneration
            && isOwnerCurrent(previous)) return previous;
        const owner = { lease, socket, wakeState, idleGeneration };
        if (wakeState && typeof wakeState === 'object') wakeOwners.set(wakeState, owner);
        else idleOwner = owner;
        return owner;
      }

      function currentOwner() {
        const owner = ownerFor(state._wakeState);
        return isOwnerCurrent(owner) ? owner : null;
      }

      function advance(owner, nextWakeState) {
        if (!isOwnerCurrent(owner)) return false;
        if (owner.wakeState && typeof owner.wakeState === 'object') wakeOwners.delete(owner.wakeState);
        owner.wakeState = nextWakeState;
        owner.idleGeneration = Number(state._wakeIdleGeneration || 0);
        state._wakeState = nextWakeState;
        if (nextWakeState && typeof nextWakeState === 'object') wakeOwners.set(nextWakeState, owner);
        else idleOwner = owner;
        return isOwnerCurrent(owner);
      }

      function clearIdleTasks() {
        const clearedTasks = Array.isArray(state._wakeIdleTasks) ? state._wakeIdleTasks.splice(0) : [];
        state._wakeIdleTasks = [];
        state._wakeIdleGeneration = Number(state._wakeIdleGeneration || 0) + 1;
        scheduledDrainRecord = null;
        state._wakeIdleDrainScheduled = false;
        for (const task of clearedTasks) {
          try { task?._ctmOnWakeIdleQueueClear?.(); }
          catch (error) { win.console?.warn?.('[wake-idle] queue-clear callback failed:', error); }
        }
      }

      function clear(owner) {
        if (!isOwnerCurrent(owner)) return false;
        clearTimeout(owner);
        state._wakeState = null;
        state._wakeManifest = null;
        state._wakeActiveRenderedFrame = null;
        clearIdleTasks();
        win.__ctmAwayWakeActive = false;
        if (owner.wakeState && typeof owner.wakeState === 'object') wakeOwners.delete(owner.wakeState);
        if (idleOwner === owner) idleOwner = null;
        return true;
      }

      function clearTimeout(owner) {
        if (!isOwnerCurrent(owner)) return false;
        const timer = state._wakeTimeoutTimer;
        if (timer !== null && timer !== undefined) clearTimer(timer);
        state._wakeTimeoutTimer = null;
        return true;
      }

      function retire(lease) {
        const owner = ownerFor(state._wakeState);
        if (!owner || owner.lease !== lease || state._wakeState !== owner.wakeState) return false;
        const timer = state._wakeTimeoutTimer;
        if (timer !== null && timer !== undefined) clearTimer(timer);
        state._wakeTimeoutTimer = null;
        state._wakeState = null;
        state._wakeManifest = null;
        state._wakeActiveRenderedFrame = null;
        clearIdleTasks();
        win.__ctmAwayWakeActive = false;
        if (owner.wakeState && typeof owner.wakeState === 'object') wakeOwners.delete(owner.wakeState);
        if (idleOwner === owner) idleOwner = null;
        return true;
      }

      function queueTask(task, owner) {
        if (typeof task !== 'function' || !isOwnerCurrent(owner)) return false;
        if (!Array.isArray(state._wakeIdleTasks)) state._wakeIdleTasks = [];
        const guardedTask = async () => {
          if (!isOwnerCurrent(owner)) return;
          return task();
        };
        if (typeof task._ctmOnWakeIdleQueueClear === 'function') {
          guardedTask._ctmOnWakeIdleQueueClear = task._ctmOnWakeIdleQueueClear;
        }
        state._wakeIdleTasks.push(guardedTask);
        return true;
      }

      function scheduleDrain(owner, requestIdle, sliceMs, now, onDrained) {
        if (!isOwnerCurrent(owner) || scheduledDrainRecord) return false;
        const record = { owner, generation: owner.idleGeneration };
        scheduledDrainRecord = record;
        state._wakeIdleDrainScheduled = true;
        requestIdle(async deadline => {
          if (scheduledDrainRecord !== record || !isOwnerCurrent(owner)) return;
          scheduledDrainRecord = null;
          state._wakeIdleDrainScheduled = false;
          const startedAt = now();
          while (isOwnerCurrent(owner) && state._wakeIdleTasks?.length) {
            if (now() - startedAt >= sliceMs) break;
            if (!deadline.didTimeout && deadline.timeRemaining() <= 0) break;
            const task = state._wakeIdleTasks.shift();
            try { await task(); }
            catch (error) { if (isOwnerCurrent(owner)) win.console?.warn?.('[away-wake] deferred task failed:', error?.message || error); }
            if (!isOwnerCurrent(owner)) return;
            if (scheduledDrainRecord) return;
          }
          if (!isOwnerCurrent(owner) || scheduledDrainRecord) return;
          if (state._wakeIdleTasks?.length) {
            scheduleDrain(owner, requestIdle, sliceMs, now, onDrained);
            return;
          }
          onDrained?.(owner);
        });
        return true;
      }

      return Object.freeze({ capture, currentOwner, isCurrent: isOwnerCurrent, advance, clearIdleTasks, clearTimeout, clear, retire, queueTask, scheduleDrain });
    }

    function createClientHealthContext(lease) {
      if (!isCurrent(lease)) return null;
      return Object.freeze({
        isCurrent: () => isCurrent(lease),
        databaseName: logicalName => scope.databaseName(logicalName, lease),
        sessionStorageKey: logicalName => scope.key(logicalName, lease),
        registerDisposer: dispose => registerDisposer(lease, dispose),
      });
    }

    function startClientHealth(lease, state, healthCallbacks = {}) {
      const privateContext = createClientHealthContext(lease);
      if (!privateContext) {
        const error = new Error('private_scope_unavailable');
        error.code = 'private_scope_unavailable';
        throw error;
      }
      if (!win.ClientHealth) return Promise.resolve(null);
      const diagnosticTransport = win.DesktopOwnerAccess.getDiagnosticTransport();
      return win.ClientHealth.start({
        privateContext,
        token: diagnosticTransport ? '' : state.token,
        diagnosticTransport,
        inputLatencyTelemetryEnabled: true,
        getWebSocket: () => state.ws,
        getClientId: () => state._clientId || '',
        getSocketGeneration: () => Number(state._socketGeneration || 0),
        getActiveSessionId: () => state.activeTab || '',
        getSession: sessionId => state.sessions.get(sessionId) || null,
        getOverlayFlapCount: () => 0,
        getLastWebSocketMessageAt: () => Number(state._lastWebSocketMessageAt || 0),
        getClientBuild: healthCallbacks.getClientBuild,
        getRendererStats: healthCallbacks.getRendererStats,
      });
    }

    function settleSessionsListOperation(listDone, ownsRoot, onRejected, resolveBarrier) {
      return Promise.resolve(listDone).then(
        () => ownsRoot(),
        error => {
          if (ownsRoot()) onRejected(error);
          return false;
        },
      ).finally(resolveBarrier);
    }

    function queueOwnedWakeBatch(queue, state, ownsWake, work, render) {
      queue(async () => {
        if (!ownsWake()) return;
        const batchOwner = {};
        wakeStatusBatchOwner = batchOwner;
        state._wakeBatching = true;
        let projection;
        try { projection = await work(ownsWake); }
        finally {
          if (wakeStatusBatchOwner === batchOwner) {
            state._wakeBatching = false;
            wakeStatusBatchOwner = null;
          }
        }
        if (ownsWake()) render(projection);
      });
    }

    function ownedWakeQueue(queue, ownsWake) {
      return task => queue(() => ownsWake() ? task() : undefined);
    }

    async function prepareForDesktopAccess() {
      const currentOperation = ++appPreparationOperation;
      let phase = 'principal';
      try {
        const principal = await desktopAccess.prepareDesktopAccess();
        if (currentOperation !== appPreparationOperation) return { blocked: true, stale: true };
        phase = 'scope';
        const lease = await prepare();
        if (currentOperation !== appPreparationOperation || !lease || !isCurrent(lease)) {
          if (currentOperation === appPreparationOperation && !lease && typeof options.onPrepareBlocked === 'function') {
            options.onPrepareBlocked(scope.snapshot(), phase);
          }
          return { blocked: true, stale: currentOperation !== appPreparationOperation };
        }
        const verified = await scope.verifyCurrent(lease);
        if (currentOperation !== appPreparationOperation || !verified || !isCurrent(lease)) {
          if (currentOperation === appPreparationOperation && !desktopAccess.isMutationBlocked()
            && typeof options.onPrepareBlocked === 'function') options.onPrepareBlocked(scope.snapshot(), phase);
          return { blocked: true, stale: currentOperation !== appPreparationOperation };
        }
        try { win.CTMPromptOutbox?.dispose?.(); } catch (error) {
          reportRetirementErrors([error]);
        }
        try { win.CTMPromptSubmission?.dispose?.(); } catch (error) {
          reportRetirementErrors([error]);
        }
        createPromptFactories(lease, options.promptFactories);
        if (typeof options.onPrepared === 'function' && options.onPrepared(lease) === false) {
          return { blocked: true, stale: true };
        }
        return { blocked: false, mode: principal && principal.mode, lease, operation: currentOperation };
      } catch (error) {
        if (currentOperation !== appPreparationOperation) return { blocked: true, stale: true };
        if (phase !== 'principal' && !desktopAccess.isMutationBlocked()
          && typeof options.onPrepareBlocked === 'function') options.onPrepareBlocked(scope.snapshot(), phase, error);
        return { blocked: true, error, operation: currentOperation };
      }
    }

    function isPreparedCurrent(prepared) {
      return Boolean(prepared && !prepared.blocked
        && prepared.operation === appPreparationOperation && isCurrent(prepared.lease));
    }

    function showPausedStatus(code) {
      const banner = win.document && win.document.getElementById('desktop-owner-auth-required');
      const message = win.document && win.document.getElementById('desktop-owner-auth-message');
      const link = win.document && win.document.getElementById('desktop-owner-auth-link');
      if (message) message.textContent = `Private session data is paused (${String(code || 'unavailable').replace(/[^a-z0-9_-]/giu, '').slice(0, 48)}). Your stored data is kept.`;
      if (link) {
        link.textContent = 'Retry private access';
        link.href = '#';
        link.onclick = (event) => { event.preventDefault(); void retryBootstrap(); };
      }
      if (banner) banner.style.display = 'flex';
    }

    function showBlockedStatus(snapshot, error) {
      showPausedStatus(staticPauseCode(snapshot, error));
    }

    function reportPreparedBootstrapFailure(prepared, flow, error) {
      if (!isPreparedCurrent(prepared)) return null;
      try { flow.showPrefsLoadError?.(error); }
      catch { if (isPreparedCurrent(prepared)) win.console?.error?.('[private bootstrap] preferences error affordance failed'); }
      return null;
    }

    function connectPrepared(prepared, flow) {
      if (!isPreparedCurrent(prepared)) return false;
      try { flow.connect?.(); }
      catch { if (isPreparedCurrent(prepared)) win.console?.error?.('[private bootstrap] connect continuation failed'); }
      return isPreparedCurrent(prepared);
    }

    async function completeBootstrap(prepared) {
      const flow = options.bootstrap || {};
      if (!isPreparedCurrent(prepared)) return null;
      try { await flow.loadPrefs(prepared.lease); }
      catch (error) {
        if (!isPreparedCurrent(prepared)) return null;
        flow.showPrefsLoadError?.(error);
      }
      if (!isPreparedCurrent(prepared)) return null;
      flow.handleHashRoute?.();
      if (!isPreparedCurrent(prepared)) return null;
      if (flow.prefersFastPanel?.()) flow.scheduleSidebar?.();
      else flow.runSidebar?.(prepared.lease);
      if (!isPreparedCurrent(prepared)) return null;
      win.__ctmBootReady = true;
      win.document?.getElementById('boot-error-overlay')?.classList.remove('active');
      flow.markBootReady?.();
      flow.loadInstanceManifestBadge?.();
      return true;
    }

    async function retryBootstrap() {
      // Manual ownership: supersede any queued automatic retry, and wait out an
      // in-flight automatic run before starting a fresh preparation, so the two
      // never overlap as live principal/scope preparations.
      const token = ++takeoverOperation;
      const superseded = takeOverRecovery();
      if (superseded) await superseded;
      // A newer takeover (another manual/start) owns the next preparation.
      if (token !== takeoverOperation) return { ok: false, blocked: true };
      const prepared = await prepareForDesktopAccess();
      if (!isPreparedCurrent(prepared)) return { ok: false, blocked: true };
      const flow = options.bootstrap || {};
      if (flow.state) flow.state._prefsLoaded = completeBootstrap(prepared);
      try { await flow.startClientHealth?.(prepared.lease); }
      catch (error) {
        if (isPreparedCurrent(prepared)) {
          try { flow.onClientHealthError?.(error); }
          catch { if (isPreparedCurrent(prepared)) win.console?.error?.('[private bootstrap] health error callback failed'); }
        }
      }
      connectPrepared(prepared, flow);
      return { ok: isPreparedCurrent(prepared) };
    }

    async function submitPrompt(sessionId, text, promptOptions) {
      const lease = isCurrent() ? activeLease : null;
      const manager = win.CTMPromptSubmission;
      if (!manager || !isCurrent(lease) || !await verifyCurrent(lease)
        || !isCurrent(lease) || manager !== win.CTMPromptSubmission) {
        return { ok: false, status: 'needs_attention', reason: 'private_state_paused' };
      }
      return manager.submit(sessionId, text, promptOptions);
    }

    function startBootstrap() {
      const flow = options.bootstrap || {};
      // Take ownership once: cancel a queued automatic retry and wait out an
      // in-flight automatic run before the fresh preparation starts.
      const token = ++takeoverOperation;
      const superseded = takeOverRecovery();
      const ready = (superseded || Promise.resolve()).then(() =>
        token === takeoverOperation ? prepareForDesktopAccess() : { blocked: true, stale: true });
      const clientHealth = ready.then(async (prepared) => {
        if (!isPreparedCurrent(prepared)) return null;
        try {
          await flow.startClientHealth?.(prepared.lease);
        } catch (error) {
          if (isPreparedCurrent(prepared)) {
            try { flow.onClientHealthError?.(error); }
            catch { if (isPreparedCurrent(prepared)) win.console?.error?.('[private bootstrap] health error callback failed'); }
          }
        }
        return isPreparedCurrent(prepared) ? prepared : null;
      });
      clientHealth.then(prepared => connectPrepared(prepared, flow), () => null);
      const prefs = ready.then(prepared => {
        if (!isPreparedCurrent(prepared)) return null;
        return completeBootstrap(prepared).catch(error => reportPreparedBootstrapFailure(prepared, flow, error));
      });
      if (flow.state) flow.state._prefsLoaded = prefs;
      return { ready, clientHealth, prefs };
    }

    function readRecentSessionsLastGood(lease, key) {
      if (!isCurrent(lease)) return [];
      try {
        const storage = storageFor(lease);
        if (!isCurrent(lease) || !storage) return [];
        const raw = storage.getItem(key);
        if (!isCurrent(lease)) return [];
        const value = JSON.parse(raw || 'null');
        return Array.isArray(value && value.sessions) ? value.sessions : [];
      } catch (error) {
        options.onStorageError?.(error);
        return [];
      }
    }

    function writeRecentSessionsLastGood(lease, key, sessions) {
      if (!isCurrent(lease) || !Array.isArray(sessions) || sessions.length === 0) return false;
      try {
        const storage = storageFor(lease);
        if (!isCurrent(lease) || !storage) return false;
        storage.setItem(key, JSON.stringify({ savedAt: Date.now(), sessions }));
        return isCurrent(lease);
      } catch (error) {
        options.onStorageError?.(error);
        return false;
      }
    }

    function createPromptFactories(lease, config = {}) {
      config = Object.assign({
        deniedStorage: { getItem: () => null, setItem: () => null, removeItem: () => null },
        outboxView: {
          trayIds: win._ctmPromptOutboxTrayIds,
          getViewedId: () => win.CTMViewedSessionId || '',
          isSingleOwner: () => win.CTM_OUTBOX_SINGLE_OWNER !== false,
          renderTrayRow: win._renderPromptOutboxTrayRow,
        },
        toast: win.toast,
        onDiagnosticError: (_lease, error) => win.console?.warn?.('[prompt-outbox] diagnostic unavailable:', error && error.message || error),
        send: (_lease, frame) => typeof win.send === 'function' ? win.send(frame) : false,
        getSessionType: win._promptSubmissionSessionType,
        sendMemda: (_lease, sessionId, text, sendOptions) => win.MemdaSession?.sendExternalMessage?.(
          sessionId, text, sendOptions.attachments || [], { messageUuid: sendOptions.clientMessageId },
        ),
        onManagerChange: (_lease, record) => win._renderPromptSubmissionStatus?.(record),
        onDismiss: (_lease, record) => win.document?.getElementById('prompt-submission-' + record.clientMessageId)?.remove(),
      }, config);
      const active = Boolean(lease && isCurrent(lease));
      let outbox = null;
      const current = () => active && isCurrent(lease) && (!outbox || win.CTMPromptOutbox === outbox)
        && win.CTMPromptSubmission === manager;
      const storage = active ? storageFor(lease) : config.deniedStorage;
      outbox = win.CTMPromptOutboxFactory.createPromptOutbox({
        storage: storage || config.deniedStorage,
        keyPrefix: active ? 'promptOutbox.' : 'ctm.promptOutbox.inert.',
        privateContinuityKey: active ? continuityKey(lease) : undefined,
        isCurrent: () => current(),
        delayFor: win.CTMNetReliability && win.CTMNetReliability.delayFor,
        truthEnabled: () => current() && win.CTM_OUTBOX_TRUTH !== false,
        onDiagnostic: (diagnostic) => {
          if (!current()) return;
          if (diagnostic.reason === 'storage_unavailable') {
            config.toast?.('Prompt safety net unavailable in this browser. Keep this tab open until delivery is confirmed.', {
              type: 'warning', key: 'prompt-outbox-storage-unavailable', duration: 0,
            });
          }
          try { if (current()) config.send?.(lease, { type: 'client-diag', id: diagnostic.sessionId || '', event: 'prompt-outbox', details: diagnostic }); }
          catch (error) { config.onDiagnosticError?.(lease, error); }
        },
      });
      let manager = null;
      manager = win.PromptSubmissionClient.createManager({
        timeoutMs: win.PromptSubmissionClient.DEFAULT_INACTIVITY_MS,
        legacyTimeoutMs: win.PromptSubmissionClient.LEGACY_DEADLINE_MS,
        isCurrent: () => current(),
        isAckTruthEnabled: () => current() && win.CTM_SUBMIT_ACK_TRUTH !== false,
        transport: async frame => {
          if (!current() || !await verifyCurrent(lease) || !current()) return false;
          return current() && config.send ? config.send(lease, frame) : false;
        },
        getSessionType: config.getSessionType,
        sendMemda: async (sessionId, text, sendOptions) => {
          if (!current() || !await verifyCurrent(lease) || !current()) return false;
          if (typeof config.sendMemda !== 'function') return false;
          const result = await config.sendMemda(lease, sessionId, text, sendOptions);
          return current() ? result : false;
        },
        onChange: record => { if (current() && config.onManagerChange) config.onManagerChange(lease, record); },
        onDismiss: record => { if (current() && config.onDismiss) config.onDismiss(lease, record); },
        onLateConfirmation: record => {
          if (!current()) return;
          if (config.onLateConfirmation) return config.onLateConfirmation(lease, record);
          config.send?.(lease, {
            type: 'client-error-rollup',
            errors: [{ kind: 'prompt-submission-late-confirmation', name: 'SubmissionLateConfirmation',
              message: 'A prompt was confirmed after an earlier terminal alarm.', count: 1 }],
          });
          if (current()) config.send?.(lease, {
            type: 'client-diag', id: record.sessionId,
            event: 'prompt-submission-late-confirmation',
            details: { source: record.source || 'unknown' },
          });
        },
      });
      if (win.CTMPromptOutboxConfirm && typeof win.CTMPromptOutboxConfirm.dispose === 'function') win.CTMPromptOutboxConfirm.dispose();
      win.CTMPromptOutbox = outbox;
      win.CTMPromptSubmission = manager;
      win.CTMPromptOutboxConfirm = active && win.CTMPromptOutboxConfirmFactory
        && typeof win.CTMPromptOutboxConfirmFactory.install === 'function'
        ? win.CTMPromptOutboxConfirmFactory.install(win, outbox, storage || config.deniedStorage)
        : null;
      if (active) {
        const onChange = typeof config.onOutboxChange === 'function'
          ? config.onOutboxChange(lease, outbox) : createPromptOutboxChangeHandler(lease, outbox, config.outboxView);
        if (onChange) outbox.onChange(onChange);
        registerDisposer(lease, () => outbox.dispose());
        registerDisposer(lease, () => manager.dispose());
      }
      return { outbox, manager };
    }

    function createPromptOutboxChangeHandler(lease, outbox, view = {}) {
      return function onRootPromptOutboxChange(sessionId, rows) {
        if (!isCurrent(lease) || win.CTMPromptOutbox !== outbox) return;
        win.MemdaSession?.renderPromptOutboxEntries?.(sessionId, rows);
        rows.filter(row => row.state === 'failed' && row.verifiedAbsentAt).forEach(row => {
          if (isCurrent(lease)) win.MemdaSession?.restoreOutboxPrompt?.(sessionId, row, { focus: false });
        });
        const viewedId = typeof view.getViewedId === 'function' ? view.getViewedId() : '';
        Array.from(view.trayIds || []).forEach(id => {
          if (id !== viewedId) view.renderTrayRow?.(id, []);
        });
        const singleOwner = typeof view.isSingleOwner !== 'function' || view.isSingleOwner();
        const verifiedFailed = singleOwner && sessionId === viewedId
          ? rows.filter(row => row.state === 'failed' && row.verifiedAbsentAt) : [];
        view.renderTrayRow?.(sessionId, verifiedFailed);
      };
    }

    return Object.freeze({
      prepare,
      invalidate,
      retire: retireCurrent,
      capture: () => isCurrent() ? activeLease : null,
      isCurrent,
      storageFor,
      key: (name, lease) => scope.key(name, lease),
      databaseName: (name, lease) => scope.databaseName(name, lease),
      continuityKey: (lease) => scope.continuityKey(lease),
      verifyCurrent: (lease) => scope.verifyCurrent(lease),
      matchesAuth: (auth, lease) => scope.matchesAuth(auth, lease),
      matchesInstance: (instanceId, lease) => scope.matchesInstance(instanceId, lease),
      registerDisposer,
      createAccessFacade: () => uploadAuthority.facade,
      createClientHealthContext,
      createWakeLifetime,
      startClientHealth,
      settleSessionsListOperation,
      queueOwnedWakeBatch,
      ownedWakeQueue,
      retireRootResources,
      prepareForDesktopAccess,
      isPreparedCurrent,
      staticPauseCode,
      completeBootstrap,
      retryBootstrap,
      submitPrompt,
      startBootstrap,
      showPausedStatus,
      showBlockedStatus,
      readRecentSessionsLastGood,
      writeRecentSessionsLastGood,
      createPromptFactories,
      createPromptOutboxChangeHandler,
      snapshot: () => scope.snapshot(),
    });
  }

  function createStreamStatusRuntime(options = {}) {
    const win = options.window || globalThis;
    const access = options.access;
    const getSocket = options.getSocket;
    const reconcilerApi = options.reconcilerApi;
    const qosApi = options.qosApi;
    if (!access || typeof access.capture !== 'function' || typeof access.isCurrent !== 'function'
        || typeof access.registerDisposer !== 'function' || typeof getSocket !== 'function'
        || typeof reconcilerApi?.createStreamStatusReconciler !== 'function') return null;
    const contexts = new WeakMap();

    function current(owner, callerCurrent = null) {
      try {
        return !owner.retired && access.isCurrent(owner.lease) === true
          && getSocket() === owner.socket && win._ws === owner.socket
          && (!callerCurrent || callerCurrent() === true);
      } catch (_) { return false; }
    }

    function retire(owner) {
      if (!owner || owner.retired) return;
      owner.retired = true;
      if (owner.timeout !== null) clearTimeout(owner.timeout);
      owner.timeout = null;
      owner.controller?.abort?.();
      owner.controller = null;
      if (owner.renderTimer !== null) clearTimeout(owner.renderTimer);
      owner.renderTimer = null;
      for (const job of owner.jobs) job.abort();
      owner.jobs.clear();
      const sockets = contexts.get(owner.lease);
      if (sockets?.get(owner.socket) === owner) sockets.delete(owner.socket);
      if (sockets && sockets.size === 0) contexts.delete(owner.lease);
    }

    function ownedView(owner, callerCurrent) {
      return {
        lease: owner.lease,
        socket: owner.socket,
        reconciler: owner.reconciler,
        qos: owner.qos,
        jobs: owner.jobs,
        get renderTimer() { return owner.renderTimer; },
        set renderTimer(value) { owner.renderTimer = value; },
        isCurrent: () => current(owner, callerCurrent),
        schedule: (key, priority, work) => owner.schedule(key, priority, work, callerCurrent),
      };
    }

    function capture(opts = {}) {
      const lease = Object.prototype.hasOwnProperty.call(opts, 'lease') ? opts.lease : access.capture();
      const socket = Object.prototype.hasOwnProperty.call(opts, 'socket') ? opts.socket : getSocket();
      if (!lease || !socket || access.isCurrent(lease) !== true || getSocket() !== socket || win._ws !== socket) return null;
      let sockets = contexts.get(lease);
      const existing = sockets?.get(socket);
      if (existing && !existing.retired) return existing;
      if (sockets) for (const oldOwner of sockets.values()) retire(oldOwner);
      sockets = contexts.get(lease) || new Map();
      const owner = {
        lease, socket, retired: false, controller: null, timeout: null, renderTimer: null,
        inflight: null, lastRefreshAt: 0, jobs: new Set(),
        reconciler: reconcilerApi.createStreamStatusReconciler(), qos: null, schedule: null,
      };
      owner.isCurrent = () => current(owner);
      owner.qos = qosApi?.createBrowserQosScheduler?.({
        budgetMs: 8,
        onError: (error, metadata) => { if (current(owner)) options.reportError?.('stream-status-qos', error, metadata); },
      }) || null;
      owner.schedule = (key, priority, work, callerCurrent = null) => {
        if (!current(owner, callerCurrent) || !owner.qos) return null;
        const wrap = next => typeof next !== 'function' ? next : budget => {
          if (!current(owner, callerCurrent) || budget.aborted()) return null;
          return wrap(next(budget));
        };
        const job = owner.qos.schedule(key, priority, budget => {
          if (!current(owner, callerCurrent) || budget.aborted()) return null;
          return wrap(work(budget));
        });
        owner.jobs.add(job);
        job.done.then(() => owner.jobs.delete(job));
        return job;
      };
      sockets.set(socket, owner);
      contexts.set(lease, sockets);
      if (access.registerDisposer(lease, () => retire(owner)) !== true) {
        retire(owner);
        return null;
      }
      return owner;
    }

    function refresh(opts = {}) {
      const owner = capture(opts);
      if (!owner) return false;
      const callerCurrent = typeof opts.isCurrent === 'function' ? opts.isCurrent : null;
      const isCurrent = () => current(owner, callerCurrent);
      if (!isCurrent()) return false;
      if (owner.inflight) return owner.inflight;
      const now = Date.now();
      if (!opts.force && now - owner.lastRefreshAt < 5000) return false;
      owner.lastRefreshAt = now;
      const view = ownedView(owner, callerCurrent);
      let inFlight;
      inFlight = Promise.resolve().then(async () => {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timeout = controller ? setTimeout(() => controller.abort(), opts.timeoutMs || 3000) : null;
        owner.controller = controller;
        owner.timeout = timeout;
        try {
          if (!isCurrent()) return false;
          const response = await (options.fetch || win.fetch.bind(win))('/api/stream/status', {
            signal: controller ? controller.signal : undefined,
            cache: 'no-store',
          });
          if (!isCurrent()) return false;
          if (!response.ok) {
            options.reportError?.('stream-status-poll', new Error('HTTP ' + response.status), { status: response.status });
            return false;
          }
          const parseStartedAt = (win.performance || globalThis.performance).now();
          const body = await response.text();
          if (!isCurrent()) return false;
          const data = JSON.parse(body);
          if (!isCurrent()) return false;
          options.recordSpan?.('stream_status.response_parse', parseStartedAt, {
            sessions: Array.isArray(data.sessions) ? data.sessions.length : 0,
          });
          let changed = false;
          const statuses = Array.isArray(data.sessions) ? data.sessions : [];
          const reconcileStartedAt = (win.performance || globalThis.performance).now();
          if (owner.qos && win.CTM_STREAM_STATUS_PATCH_V2 !== false) {
            let index = 0;
            const reconcile = budget => {
              while (index < statuses.length) {
                if (!isCurrent() || budget.aborted()) return null;
                if (options.applyStatus?.(statuses[index++], view)) changed = true;
                if (budget.shouldYield()) return reconcile;
              }
              return null;
            };
            const job = owner.schedule('stream-status-reconcile', 'background', reconcile, callerCurrent);
            if (!job) return false;
            const result = await job.done;
            if (!isCurrent() || result.error) return false;
          } else {
            for (const status of statuses) {
              if (!isCurrent()) return false;
              if (options.applyStatus?.(status, view)) changed = true;
            }
          }
          if (!isCurrent()) return false;
          options.recordSpan?.('stream_status.reconcile', reconcileStartedAt, { sessions: statuses.length });
          if (changed && opts.render !== false) options.queueRender?.(view);
          return changed;
        } catch (error) {
          if (isCurrent()) options.reportError?.('stream-status-poll', error);
          return false;
        } finally {
          if (owner.timeout === timeout) {
            if (timeout !== null) clearTimeout(timeout);
            owner.timeout = null;
          }
          if (owner.controller === controller) owner.controller = null;
          if (owner.inflight === inFlight) owner.inflight = null;
        }
      });
      owner.inflight = inFlight;
      return inFlight;
    }

    function refreshConversationPrompt(sessionId, container) {
      if (!sessionId || !container || !options.document) return false;
      const lease = access.capture();
      const socket = getSocket();
      const ownsView = () => {
        try {
          return !!lease && access.isCurrent(lease) === true && getSocket() === socket
            && win._ws === socket
            && options.document.querySelector(`.term-container[data-session-id="${CSS.escape(sessionId)}"]`) === container;
        } catch (_) { return false; }
      };
      if (!ownsView()) return false;
      const result = refresh({ force: true, render: true, timeoutMs: 2000, lease, socket, isCurrent: ownsView });
      const bounded = typeof options.boundResult === 'function' ? options.boundResult(result, { timeoutMs: 2000 }) : result;
      Promise.resolve(bounded).then(() => {
        if (ownsView() && options.isConversationActive?.(sessionId) === true) options.refreshPrompt?.(sessionId);
      }).catch(error => { if (ownsView()) options.reportError?.('stream-status-poll', error); });
      return true;
    }

    function applyWebSocketStatus(message, rootOperation) {
      const owner = capture(rootOperation || {});
      const view = owner && ownedView(owner, typeof rootOperation?.isCurrent === 'function' ? rootOperation.isCurrent : null);
      if (!view?.isCurrent() || options.applyStatus?.(message, view) !== true) return false;
      options.queueRender?.(view);
      return view.isCurrent();
    }

    function refreshBounded(opts, boundResult) {
      const result = refresh(opts);
      return result && typeof result.then === 'function' && typeof boundResult === 'function'
        ? boundResult(result, opts) : result;
    }

    return Object.freeze({
      capture: opts => {
        const owner = capture(opts);
        if (!owner) return null;
        return ownedView(owner, typeof opts?.isCurrent === 'function' ? opts.isCurrent : null);
      },
      refresh,
      refreshBounded,
      refreshConversationPrompt,
      applyWebSocketStatus,
      retire,
    });
  }

  return { createRootPrivateStateRuntime, createStreamStatusRuntime };
});
