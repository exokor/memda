'use strict';

// The coordinator owns the phone URL, so when the coordinator moves, the phone URL stays the same
// while the CTM instance behind it changes. The phone's private namespace hash carries the instance
// id (public/js/private-state-scope.js), so a bare mismatch invalidates the lease and the queued,
// undelivered outbox rows become invisible. This module owns the WHOLE decision the phone makes on a
// WS `hello` whose instance is not the lease's:
//
//   1. MIGRATE — one raw, no-store /api/auth/me read still authenticates the SAME principal the old
//      lease belongs to: re-key the queue into the new instance's namespace
//      (CTMPrivateStateScope.migrateNamespace) and continue on the new instance, whose normal
//      startup binds the outbox to the new namespace and drains it.
//   2. REPAIR  — the machine refuses this device (401/403), or answers about a DIFFERENT principal:
//      show the phone's existing re-pair card with reason `instance_changed`
//      (`/m/claim?reason=instance_changed`). The old queue is left untouched on disk, never deleted.
//   3. DEFER   — no answer at all, a 5xx or a 429 is not an identity verdict: keep today's
//      invalidate-only behavior and let the phone's own recovery path retry, so a transport hiccup
//      can never talk a user into re-pairing.
//
// Like public/m/reachability-notice.js this is a classic script (public/m/index.html loads it before
// /m/app.js, public/m/sw.js precaches it, server/init/12.js names it in MOBILE_SHELL_FILES). It holds
// no DOM and no app state: the caller passes `state`, its renderer and the calls to make, so
// public/m/app.js keeps its file-size freeze — the mismatch branch stays ONE line and gains no
// second decision, no second renderer and no second identity read.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMPhoneInstanceChange = api;
})(typeof window !== 'undefined' ? window : globalThis, function createPhoneInstanceChangeModule() {
  'use strict';

  const REPAIR_REASON = 'instance_changed';
  const ORIGIN_REASON = 'origin_rotated';
  const REPAIR_TITLE = 'This phone URL now reaches a different machine';
  const REPAIR_COPY = 'Pair this phone again to continue.';
  const IDENTITY_PATH = '/api/auth/me';
  // Mirrors app.js's REMOTE_OUTBOX_DB_NAME / REMOTE_OUTBOX_DB_STORE / REMOTE_OUTBOX_DB_VERSION
  // (public/js/private-state-scope.js holds the same three names for the migration itself); a caller
  // may override them, and nothing here guesses a name it was not told.
  const OUTBOX_DATABASE_NAME = 'ctm-mobile-outbox';
  // The same bounded identity read the private scope uses: the decision may cost latency,
  // never the whole page.
  const IDENTITY_READ_TIMEOUT_MS = 10000;

  function object(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  /** True when this state is the instance-change card rather than the tunnel-origin one. */
  function isInstanceChange(migration) {
    return object(migration) && migration.reason === REPAIR_REASON;
  }

  /** The `reason` the re-pair link carries for this migration state (the tunnel-origin card's own default). */
  function claimReason(migration) {
    return isInstanceChange(migration) ? REPAIR_REASON : ORIGIN_REASON;
  }

  /**
   * The re-pair card for an instance change, in the SAME markup and classes as the tunnel-origin card
   * (the phone's stylesheet is unchanged), or null when this is not an instance change — the caller
   * then keeps its own literal. `esc` is app.js's escaper, always passed in.
   */
  function repairCardHtml(options = {}) {
    const migration = options.migration;
    if (!isInstanceChange(migration)) return null;
    const esc = typeof options.esc === 'function' ? options.esc : (value) => String(value == null ? '' : value);
    // The same shared dismissal store the tunnel-origin card carries; key = origin + reason.
    // The store is read directly here, and the markup is the caller's (app.js owns `esc` and
    // CTMSessionChrome).
    const store = (typeof globalThis !== 'undefined' && globalThis.CtmNoticeDismiss) || null;
    const dismissKey = `${migration.origin || ''}|${migration.reason || ''}`;
    if (store && typeof store.isDismissed === 'function' && store.isDismissed('origin-migration', dismissKey)) return '';
    const dismiss = options.dismiss == null ? '' : String(options.dismiss);
    return `
        <section id="phone-health-card" class="mobile-health-card phone-health-card full warning origin-migration-card" aria-label="Phone machine changed">
          <div class="mobile-health-header">
            <span class="mobile-health-dot" aria-hidden="true"></span>
            <div class="mobile-health-copy">
              <div class="mobile-health-kicker">Phone access</div>
              <h3>${REPAIR_TITLE}</h3>
              <p>${REPAIR_COPY}</p>
            </div>
          </div>
          <div class="mobile-health-group-body phone-health-rows">
            <div class="mobile-health-row">
              <span class="mobile-health-row-dot" aria-hidden="true"></span>
              <span class="mobile-health-row-copy"><strong>Phone URL</strong><span>${esc(migration.origin || '')}</span></span>
            </div>
          </div>
          <div class="mobile-health-footer">
            ${dismiss}<button type="button" class="mobile-health-link button-link primary-action" data-phone-health-action="re-pair-origin">Pair this phone again</button>
          </div>
        </section>
      `;
  }

  /**
   * The ONE decision, pure and total. A reachable machine that still authenticates the same
   * principal re-keys the queue; a machine that refuses this device (or answers about another
   * principal) re-pairs; everything else is not a verdict.
   */
  function decideInstanceChange(input = {}) {
    const status = Number.isInteger(input.status) ? input.status : 0;
    const ok = input.ok === true || status === 200;
    const instanceId = typeof input.instanceId === 'string' ? input.instanceId : '';
    if (ok && input.authenticated === true && input.samePrincipal === true && instanceId) {
      return Object.freeze({ action: 'migrate', reason: REPAIR_REASON, instanceId });
    }
    // The lease whose queue was at stake is gone (the phone already moved on): nothing here is a
    // verdict about this device, so the phone's own recovery path owns the next step.
    if (input.leaseCaptured !== true) return Object.freeze({ action: 'defer', reason: REPAIR_REASON, status });
    if (ok || status === 401 || status === 403) {
      return Object.freeze({ action: 'repair', reason: REPAIR_REASON, status });
    }
    return Object.freeze({ action: 'defer', reason: REPAIR_REASON, status });
  }

  /** The state the re-pair card renders from — the origin-migration card's own shape plus its reason. */
  function repairState(origin, now) {
    return {
      reason: REPAIR_REASON,
      method: 'instance-change',
      previous_origin: origin || '',
      origin: origin || '',
      mobile_url: '',
      at: Number.isFinite(now) ? now : Date.now(),
    };
  }

  /** ONE raw identity read: no cache, bounded, never throwing (a failure is status 0, never a verdict). */
  async function readIdentity(deps = {}) {
    const fetcher = typeof deps.fetch === 'function' ? deps.fetch
      : (typeof fetch === 'function' ? fetch : null);
    if (!fetcher) return { status: 0, ok: false, auth: null };
    const Controller = deps.AbortController || (typeof AbortController === 'function' ? AbortController : null);
    const setTimer = typeof deps.setTimeout === 'function' ? deps.setTimeout : setTimeout;
    const clearTimer = typeof deps.clearTimeout === 'function' ? deps.clearTimeout : clearTimeout;
    const controller = Controller ? new Controller() : null;
    const timer = controller
      ? setTimer(() => { try { controller.abort(); } catch { /* expected: an already-settled read may have aborted */ } }, IDENTITY_READ_TIMEOUT_MS)
      : null;
    try {
      const response = await fetcher(IDENTITY_PATH, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        ...(controller ? { signal: controller.signal } : {}),
      });
      const status = Number.isInteger(response?.status) ? response.status : 0;
      if (response?.ok !== true) return { status, ok: false, auth: null };
      let payload;
      try {
        payload = await response.json();
      } catch {
        return { status, ok: false, auth: null };
      }
      return { status, ok: true, auth: object(payload) && object(payload.auth) ? payload.auth : null };
    } catch {
      return { status: 0, ok: false, auth: null };
    } finally {
      if (timer !== null) clearTimer(timer);
    }
  }

  /**
   * Move the outbox rows out of the old namespace database. The source is named by the
   * database name the OLD lease computed — the phone's runtime exposes that name, not the instance id
   * behind it — and the target is named by the instance this hello belongs to.
   */
  async function migrateQueue(options = {}) {
    const { sourceDatabaseName, instanceId, auth, deps } = options;
    const scope = deps.scope || (typeof globalThis !== 'undefined' ? globalThis.CTMPrivateStateScope : null);
    if (typeof sourceDatabaseName !== 'string' || !sourceDatabaseName) return { ok: false, code: 'migration_source_unavailable' };
    if (typeof scope?.migrateNamespace !== 'function') return { ok: false, code: 'migration_unavailable' };
    const origin = deps.location?.origin || (typeof location !== 'undefined' ? location.origin : '');
    try {
      const result = await scope.migrateNamespace({
        fromDatabaseName: sourceDatabaseName,
        toInstanceId: instanceId,
        origin,
        principal: auth,
        crypto: deps.crypto || (typeof crypto !== 'undefined' ? crypto : null),
        indexedDB: deps.indexedDB || (typeof indexedDB !== 'undefined' ? indexedDB : null),
      });
      return result?.ok === true ? result : { ok: false, code: 'migration_failed' };
    } catch (error) {
      return { ok: false, code: error && typeof error.code === 'string' ? error.code : 'migration_failed' };
    }
  }

  function report(error) {
    try {
      const tail = typeof globalThis !== 'undefined' && globalThis.ClientErrors?.tail
        ? globalThis.ClientErrors.tail('mobile:instance-change') : null;
      if (typeof tail === 'function') tail(error);
    } catch {
      // expected: a client-error sink failure can never change the outcome of a re-key
    }
  }

  /** The facts captured while the OLD lease is still current (it is invalidated as soon as they are read). */
  function captureLease(options = {}) {
    const runtime = options.deps?.runtime;
    const lease = options.lease;
    let current = false;
    let sourceDatabaseName = '';
    let samePrincipal = false;
    try {
      current = Boolean(lease) && runtime?.isCurrent?.(lease) === true;
      if (!current) return null;
      sourceDatabaseName = runtime.databaseName(options.databaseName, lease);
      samePrincipal = object(options.auth) && runtime.matchesAuth(options.auth, lease) === true;
    } catch {
      return null;
    }
    return { sourceDatabaseName, samePrincipal };
  }

  async function runInstanceChange(options = {}) {
    const deps = options.deps || {};
    const instanceId = typeof options.instanceId === 'string' ? options.instanceId : '';
    const databaseName = deps.databaseName || OUTBOX_DATABASE_NAME;
    const read = await readIdentity(deps);
    // The comparison runs BEFORE the lease is retired: matchesAuth() answers about the lease the
    // phone was using, which is exactly the principal whose queue is at stake.
    const lease = captureLease({ deps, lease: options.lease, auth: read.auth, databaseName });
    const decision = decideInstanceChange({
      status: read.status,
      ok: read.ok,
      authenticated: read.auth?.authenticated === true,
      samePrincipal: lease?.samePrincipal === true,
      leaseCaptured: Boolean(lease),
      instanceId,
    });
    if (decision.action === 'migrate') {
      const migration = await migrateQueue({
        sourceDatabaseName: lease.sourceDatabaseName, instanceId, auth: read.auth, deps,
      });
      if (migration.ok) {
        deps.invalidate?.(options.lease);
        await deps.retryPreparation?.();
        deps.scheduleReconnect?.('instance_changed', 800);
        return Object.freeze({ ...decision, migration });
      }
      // The copy failed: the queue is still on disk under the old namespace (never dropped), but this
      // phone cannot reach it here — report it and defer, exactly like a non-verdict answer.
      report(new Error(`instance_change_migration_failed:${migration.code || 'unknown'}`));
      deps.invalidate?.(options.lease);
      deps.repaint?.();
      return Object.freeze({ action: 'defer', reason: REPAIR_REASON, status: read.status, migration });
    } else if (decision.action === 'repair') {
      if (deps.state) deps.state.originMigration = repairState(deps.location?.origin || options.origin, deps.now);
    }
    deps.invalidate?.(options.lease);
    deps.repaint?.();
    return decision;
  }

  /**
   * The ONE entry point from public/m/app.js's instance-mismatch branch. Synchronous by design: it
   * returns true the moment this module owns the outcome, so the caller keeps its own
   * invalidateMobilePrivateState() as the fallback when this script is not loaded.
   */
  function handleInstanceMismatch(options = {}) {
    runInstanceChange(options).catch(report);
    return true;
  }

  return Object.freeze({
    REPAIR_REASON,
    ORIGIN_REASON,
    REPAIR_TITLE,
    REPAIR_COPY,
    isInstanceChange,
    claimReason,
    repairCardHtml,
    repairState,
    decideInstanceChange,
    readIdentity,
    handleInstanceMismatch,
    runInstanceChange,
  });
});
