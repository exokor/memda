'use strict';

(function exposePrivateStateScope(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMPrivateStateScope = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  const STALE_ERROR = 'stale_private_scope';
  const INVALID_NAME_ERROR = 'invalid_private_scope_name';
  const STORAGE_ERROR = 'private_scope_storage_unavailable';
  const MAX_ID_LENGTH = 160;
  const MAX_NAME_LENGTH = 256;
  const MAX_ORIGIN_LENGTH = 2048;
  // Every identity read gets a deadline that cancels the request. The
  // value must exceed the slowest bounded server path on these routes — the ps
  // snapshot cap of 5000 ms (PS_SNAPSHOT_TIMEOUT_MS, lib/memda-supervisor.js:183)
  // — 2 × PS_SNAPSHOT_TIMEOUT_MS, and well under the 60 s test timeout.
  const PRIVATE_SCOPE_READ_TIMEOUT_MS = 10000;
  // A 429 on an identity read is the server's read bucket asking for time,
  // not a rejected identity. The read waits the response's `Retry-After` and
  // re-reads — the SAME read, so identity is still re-read at this await
  // boundary instead of being reused from an earlier result. At most this many
  // retries per read, and the wait is clamped so a missing or hostile header
  // cannot park a page boot.
  const IDENTITY_READ_MAX_RETRIES = 3;
  const IDENTITY_READ_RETRY_AFTER_DEFAULT_MS = 1000;
  const IDENTITY_READ_RETRY_AFTER_MAX_MS = 5000;

  // The server codes that mean "this
  // answer is a retryable availability fact, not a rejected identity". `device_token_lookup_failed` is
  // the server's transient auth-failure source (server/init/06.js TRANSIENT_AUTH_FAILURE_SOURCES,
  // server/parts/11-authorize-ws.js:122); `machine_restarting` is the planned-restart flavour.
  const TRANSIENT_VERIFY_CODES = new Set(['device_token_lookup_failed', 'machine_restarting']);

  // A verifyCurrent that
  // SETTLED OK for the same candidate and epoch is reusable for this window, so the phone's
  // pre-fetch/post-fetch verify pair (and a burst of push pokes) collapses to at most one identity
  // read per window. Only an OK verdict is ever remembered — a failure is never reused — and any
  // 401/403/identity-mismatch (invalidateVerifyReuse) or epoch change clears the window, so the next
  // verify always reads.
  //
  // OPT-IN, per scope instance (`options.verifyReuseWindow === true`), and OFF by default. The window
  // trades one second of identity staleness for the read bound, which is safe only where the caller
  // re-reads on every 401/403/mismatch (the phone transport, public/m/private-api.js) AND its owner
  // identity cannot change without one. The desktop root runtime deliberately does NOT opt in: it
  // switches owners synchronously (a new owner's prepare() bumps the epoch) and must reject the old
  // owner's lease on the very next verifyCurrent, so its staleness would only weaken owner isolation
  // (tests/gws-account-health-ui.test, tests/gws-connect-mismatch-recovery.test).
  const VERIFY_REUSE_MS = 1000;

  // Identity reads stay
  // on the DIRECT fetch — they are NEVER routed through the client bulk scheduler. This
  // optional sink only reports each read's dispatch→response time (ms), so "do WAN round
  // trips approach the fixed deadlines?" is answerable from the field. Unset by default, so every
  // other caller's behaviour is unchanged; the page wires it to the network-telemetry recorder.
  let identityReadTimingSink = null;
  function setIdentityReadTimingSink(sink) {
    identityReadTimingSink = typeof sink === 'function' ? sink : null;
  }
  function identityReadNowMs() {
    return (typeof performance !== 'undefined' && performance && typeof performance.now === 'function')
      ? performance.now()
      : Date.now();
  }
  function noteIdentityReadTiming(dispatchedAt) {
    if (!identityReadTimingSink) return;
    try {
      identityReadTimingSink(identityReadNowMs() - dispatchedAt);
    } catch (error) {
      /* expected: a timing sink is advisory; its failure must never break an identity read */
    }
  }

  // The phone's
  // queued outbox lives in a database whose name carries the namespace hash, and the hash carries
  // the instance id — so the coordinator moving the phone URL to another machine strands it.
  // migrateNamespace moves those rows. The three names below mirror public/m/app.js
  // (REMOTE_OUTBOX_DB_NAME / _STORE / _VERSION) and public/m/outbox-persistence.js's own upgrade
  // path, so the migrated database is exactly the one the new lease's persistence opens.
  const OUTBOX_DATABASE_NAME = 'ctm-mobile-outbox';
  const OUTBOX_STORE_NAME = 'remoteOutbox';
  const OUTBOX_DATABASE_VERSION = 1;
  // Owner partitions carry a generation number (['owner', 4]); device/env partitions carry the id.
  const MAX_PARTITION_PARTS = 8;
  const MAX_DATABASE_NAME_LENGTH = 512;

  // Mirrors public/m/app.js parseRetryAfterMs (RFC 9110 Retry-After): delay-seconds or an
  // HTTP-date. Unlike the mobile helper, an absent or invalid value is null (omit the field)
  // rather than 0, so a caller can tell "no hint" from "retry now".
  function parseRetryAfterMs(value) {
    const raw = String(value === null || value === undefined ? '' : value).trim();
    if (/^\d+$/.test(raw)) return Number(raw) * 1000;
    if (!raw) return null;
    const dateMs = Date.parse(raw);
    return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : null;
  }

  function object(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function validExactString(value, maxLength) {
    if (typeof value !== 'string' || value.length === 0 || value.length > maxLength
      || value.trim().length === 0 || value !== value.trim()) return false;
    if (/[\u0000-\u001f\u007f-\u009f]/u.test(value)) return false;
    for (let i = 0; i < value.length; i += 1) {
      const unit = value.charCodeAt(i);
      if (unit >= 0xd800 && unit <= 0xdbff) {
        const next = value.charCodeAt(i + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
        i += 1;
      } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
    }
    return true;
  }

  function validOrigin(location) {
    const origin = location && location.origin;
    if (typeof origin !== 'string' || !origin || origin.length > MAX_ORIGIN_LENGTH) return null;
    try {
      const parsed = new URL(origin);
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
        || parsed.username || parsed.password || parsed.origin !== origin
        || parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
      return origin;
    } catch {
      return null;
    }
  }

  function encodedName(name) {
    if (!validExactString(name, MAX_NAME_LENGTH)) throw new Error(INVALID_NAME_ERROR);
    return encodeURIComponent(name).replace(/[.!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  }

  function principalFor(auth) {
    if (!object(auth) || auth.authenticated !== true) return null;
    const hasOwnerMarker = ['ownerSessionId', 'ownerGeneration', 'ownerExpiresAt', 'ownerIdleExpiresAt']
      .some(key => Object.prototype.hasOwnProperty.call(auth, key));
    if (auth.source === 'microsoft-owner-session' && auth.isLoopback === false
      && object(auth.principal) && auth.principal.kind === 'owner'
      && validExactString(auth.ownerSessionId, MAX_ID_LENGTH)
      && Number.isSafeInteger(auth.ownerGeneration) && auth.ownerGeneration >= 0) {
      return {
        kind: 'owner',
        signature: ['owner', auth.source, auth.isLoopback, auth.ownerSessionId, auth.ownerGeneration],
        partition: ['owner', auth.ownerGeneration],
      };
    }
    if (hasOwnerMarker || auth.principal?.kind === 'owner') return null;
    if (auth.source === 'env-scoped-token' && auth.isLoopback === false
      && typeof auth.privateStatePrincipalId === 'string'
      && /^[a-f0-9]{64}$/.test(auth.privateStatePrincipalId)) {
      return {
        kind: 'env',
        signature: ['env', auth.source, auth.isLoopback, auth.privateStatePrincipalId],
        partition: ['env', auth.privateStatePrincipalId],
      };
    }
    if (auth.source === 'device-token' && auth.isLoopback === false
      && validExactString(auth.deviceId, MAX_ID_LENGTH)) {
      return {
        kind: 'device',
        signature: ['device', auth.source, auth.isLoopback, auth.deviceId],
        partition: ['device', auth.deviceId],
      };
    }
    if (auth.source === 'loopback' && auth.isLoopback === true) {
      return {
        kind: 'local',
        signature: ['local', auth.source, auth.isLoopback],
        partition: ['local', 'loopback'],
      };
    }
    return null;
  }

  // The ONE canonical string whose hash names a private-state namespace. Both the scope's own
  // prepare path and migrateNamespace spell it here, so a migrated database is byte-identical to
  // the one the new lease computes.
  function stateNamespaceCanonical(origin, instanceId, partition) {
    return JSON.stringify(['ctm-private-state-v1', origin, instanceId, partition]);
  }

  function namespacePrefix(hash) {
    return `ctm-private-v1-${hash}-`;
  }

  function validPartitionPart(part) {
    if (typeof part === 'string') return validExactString(part, MAX_ID_LENGTH);
    return Number.isSafeInteger(part) && part >= 0;
  }

  /**
   * The partition half of a principal: accepts the partition array itself, a principal from
   * principalFor(), or the raw /api/auth/me auth payload (the one shape the phone actually holds).
   */
  function partitionOf(principal) {
    if (!Array.isArray(principal) && object(principal) && !Array.isArray(principal.partition)) {
      const derived = principalFor(principal);
      if (!derived) return null;
      return derived.partition.slice();
    }
    const candidate = Array.isArray(principal) ? principal
      : (object(principal) && Array.isArray(principal.partition) ? principal.partition : null);
    if (!candidate || candidate.length === 0 || candidate.length > MAX_PARTITION_PARTS) return null;
    return candidate.every(validPartitionPart) ? candidate.slice() : null;
  }

  function sha256Hex(subtleApi, canonical) {
    if (!subtleApi || typeof subtleApi.digest !== 'function') throw { code: 'private_scope_hash_unavailable' };
    let result;
    try {
      result = subtleApi.digest('SHA-256', new TextEncoder().encode(canonical));
    } catch {
      throw { code: 'private_scope_hash_unavailable' };
    }
    return Promise.resolve(result).then((digested) => {
      const bytes = digested instanceof ArrayBuffer
        ? new Uint8Array(digested)
        : ArrayBuffer.isView(digested) ? new Uint8Array(digested.buffer, digested.byteOffset, digested.byteLength) : null;
      if (!bytes || bytes.byteLength !== 32) throw { code: 'private_scope_hash_unavailable' };
      return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
    }, () => {
      throw { code: 'private_scope_hash_unavailable' };
    });
  }

  function migrationError(code) {
    const error = new Error(code);
    error.code = code;
    return error;
  }

  async function hashCanonical(subtleApi, canonical) {
    try {
      return await sha256Hex(subtleApi, canonical);
    } catch (error) {
      throw migrationError(error && typeof error.code === 'string' ? error.code : 'private_scope_hash_unavailable');
    }
  }

  /**
   * The namespace plan for a move between two instances behind the SAME origin and principal: the old
   * and new database names for the outbox store, plus whether anything moves at all. Pure — no
   * IndexedDB, no page state; migrates nothing by itself.
   *
   * The source is named by instance id or by its already-computed database
   * name. Both are accepted because the phone's runtime exposes `databaseName(name, lease)` for the
   * lease it holds, not the instance id that lease was hashed for; a caller that passes both must
   * pass a consistent pair.
   */
  async function planNamespaceMigration(options = {}) {
    const origin = typeof options.origin === 'string' && validOrigin({ origin: options.origin }) === options.origin
      ? options.origin : null;
    if (!origin) throw migrationError('invalid_migration_origin');
    const toInstanceId = options.toInstanceId;
    if (!validExactString(toInstanceId, MAX_ID_LENGTH)) throw migrationError('invalid_migration_instance');
    const partition = partitionOf(options.principal);
    if (!partition) throw migrationError('invalid_migration_principal');
    const databaseName = encodedName(typeof options.databaseName === 'string' && options.databaseName
      ? options.databaseName : OUTBOX_DATABASE_NAME);
    const subtleApi = options.crypto && options.crypto.subtle;
    const toHash = await hashCanonical(subtleApi, stateNamespaceCanonical(origin, toInstanceId, partition));
    const fromInstanceId = validExactString(options.fromInstanceId, MAX_ID_LENGTH) ? options.fromInstanceId : null;
    const fromHash = fromInstanceId
      ? await hashCanonical(subtleApi, stateNamespaceCanonical(origin, fromInstanceId, partition))
      : null;
    const hashedFromDatabaseName = fromHash ? `${namespacePrefix(fromHash)}${databaseName}` : null;
    const declaredFromDatabaseName = validExactString(options.fromDatabaseName, MAX_DATABASE_NAME_LENGTH)
      ? options.fromDatabaseName : null;
    if (!fromInstanceId && !declaredFromDatabaseName) throw migrationError('invalid_migration_instance');
    if (fromInstanceId && declaredFromDatabaseName && declaredFromDatabaseName !== hashedFromDatabaseName) {
      throw migrationError('invalid_migration_instance');
    }
    const to = Object.freeze({
      instanceId: toInstanceId,
      hash: toHash,
      namespace: `ctm.private.v1.${toHash}.`,
      prefix: namespacePrefix(toHash),
      databaseName: `${namespacePrefix(toHash)}${databaseName}`,
    });
    const from = Object.freeze({
      instanceId: fromInstanceId,
      hash: fromHash,
      prefix: fromHash ? namespacePrefix(fromHash) : null,
      databaseName: hashedFromDatabaseName || declaredFromDatabaseName,
    });
    return Object.freeze({
      changed: from.databaseName !== to.databaseName,
      origin, partition: Object.freeze(partition), from, to,
    });
  }

  function ensureOutboxStore(db, transaction, storeName) {
    const store = db.objectStoreNames.contains(storeName)
      ? transaction.objectStore(storeName)
      : db.createObjectStore(storeName, { keyPath: 'id' });
    if (!store.indexNames.contains('sessionId')) store.createIndex('sessionId', 'sessionId');
    if (!store.indexNames.contains('nextAttemptAt')) store.createIndex('nextAttemptAt', 'nextAttemptAt');
    return store;
  }

  function openDatabase(idb, name, version, storeName) {
    return new Promise((resolve, reject) => {
      let request;
      let settled = false;
      const fail = (code, db) => {
        if (settled) return;
        settled = true;
        try { db?.close?.(); } catch { /* expected: a failed open may have no usable handle */ }
        reject(migrationError(code));
      };
      try {
        request = idb.open(name, version);
      } catch {
        fail('indexeddb_open_failed');
        return;
      }
      request.onupgradeneeded = () => {
        try {
          ensureOutboxStore(request.result, request.transaction, storeName);
        } catch {
          try { request.transaction?.abort?.(); } catch { /* expected: the upgrade transaction may already be aborting */ }
          fail('indexeddb_upgrade_failed', request.result);
        }
      };
      request.onsuccess = () => {
        if (settled) {
          try { request.result?.close?.(); } catch { /* expected: a late open result is closed at once */ }
          return;
        }
        settled = true;
        resolve(request.result);
      };
      request.onerror = () => fail('indexeddb_open_failed');
      request.onblocked = () => fail('indexeddb_blocked');
    });
  }

  /** Every row of a namespaced outbox database; [] when the database (or its store) never existed. */
  function readOutboxEntries(idb, name, version, storeName) {
    return openDatabase(idb, name, version, storeName).then((db) => new Promise((resolve, reject) => {
      let transaction;
      let rows = [];
      let settled = false;
      const finish = (value, error) => {
        if (settled) return;
        settled = true;
        try { db.close(); } catch { /* expected: close may race a terminal IndexedDB callback */ }
        if (error) reject(error);
        else resolve(value);
      };
      try {
        transaction = db.transaction(storeName, 'readonly');
      } catch {
        finish([]); // no such store ⇒ nothing was ever queued under this namespace
        return;
      }
      let request;
      try {
        request = transaction.objectStore(storeName).getAll();
      } catch {
        finish([]);
        return;
      }
      request.onsuccess = () => { rows = Array.isArray(request.result) ? request.result : []; };
      request.onerror = () => finish(null, migrationError('indexeddb_read_failed'));
      transaction.oncomplete = () => {
        try { finish(rows.filter(entry => object(entry))); }
        catch { finish(null, migrationError('indexeddb_read_failed')); }
      };
      transaction.onerror = () => finish(null, migrationError('indexeddb_read_failed'));
      transaction.onabort = () => finish(null, migrationError('indexeddb_read_failed'));
    }));
  }

  /** Put every entry whose id is absent from `present`. Resolves only once the write transaction committed. */
  function writeMissingOutboxEntries(idb, name, version, storeName, entries, present) {
    return openDatabase(idb, name, version, storeName).then((db) => new Promise((resolve, reject) => {
      let transaction;
      let settled = false;
      const finish = (value, error) => {
        if (settled) return;
        settled = true;
        try { db.close(); } catch { /* expected: close may race a terminal IndexedDB callback */ }
        if (error) reject(error);
        else resolve(value);
      };
      let copied = 0;
      let skipped = 0;
      try {
        transaction = db.transaction(storeName, 'readwrite');
      } catch {
        finish(null, migrationError('indexeddb_open_failed'));
        return;
      }
      try {
        const store = transaction.objectStore(storeName);
        for (const entry of entries) {
          const id = String(entry.id);
          if (!id || present.has(id)) { skipped += 1; continue; }
          store.put(entry);
          copied += 1;
        }
      } catch {
        try { transaction.abort?.(); } catch { /* expected: the write transaction may already be aborting */ }
        finish(null, migrationError('indexeddb_write_failed'));
        return;
      }
      transaction.oncomplete = () => finish({ copied, skipped });
      transaction.onerror = () => finish(null, migrationError('indexeddb_write_failed'));
      transaction.onabort = () => finish(null, migrationError('indexeddb_write_failed'));
    }));
  }

  /** Resolves false (never rejects) when the old database could not be removed — the copy already landed. */
  function deleteDatabase(idb, name) {
    return new Promise((resolve) => {
      let request;
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      try {
        request = idb.deleteDatabase(name);
      } catch {
        finish(false);
        return;
      }
      request.onsuccess = () => finish(true);
      request.onerror = () => finish(false);
      request.onblocked = () => finish(false);
    });
  }

  /**
   * Move the phone's queued outbox entries from the old instance's namespace database into the new
   * one, then delete the old database. Idempotent: entries whose id is already present
   * are skipped, a completed run leaves nothing behind to move, and the source database is only
   * deleted after the target write COMMITTED — a failed copy never drops an entry.
   */
  async function migrateNamespace(options = {}) {
    const version = Number.isInteger(options.version) && options.version > 0 ? options.version : OUTBOX_DATABASE_VERSION;
    const storeName = typeof options.storeName === 'string' && options.storeName ? options.storeName : OUTBOX_STORE_NAME;
    const plan = await planNamespaceMigration(options);
    if (!plan.changed) {
      return Object.freeze({ ok: true, migrated: false, reason: 'same_namespace', copied: 0, skipped: 0, sourceDeleted: false, databaseName: plan.to.databaseName });
    }
    const idb = options.indexedDB || (typeof indexedDB !== 'undefined' ? indexedDB : null);
    if (!idb || typeof idb.open !== 'function' || typeof idb.deleteDatabase !== 'function') throw migrationError('indexeddb_unavailable');
    const present = new Set((await readOutboxEntries(idb, plan.to.databaseName, version, storeName)).map(entry => String(entry.id)));
    const entries = await readOutboxEntries(idb, plan.from.databaseName, version, storeName);
    const { copied, skipped } = entries.length
      ? await writeMissingOutboxEntries(idb, plan.to.databaseName, version, storeName, entries, present)
      : { copied: 0, skipped: 0 };
    const sourceDeleted = await deleteDatabase(idb, plan.from.databaseName);
    return Object.freeze({
      ok: true, migrated: true, reason: 'instance_changed', entries: entries.length,
      copied, skipped, sourceDeleted, databaseName: plan.to.databaseName,
    });
  }

  function createPrivateStateScope(options = {}) {
    const fetcher = options.fetch;
    const location = options.location;
    const subtle = options.crypto && options.crypto.subtle;
    const storage = options.storage || null;
    const callback = typeof options.onStateChange === 'function' ? options.onStateChange : null;
    // Production passes neither option. Tests inject a short readTimeoutMs, and
    // an AbortSignal-like object with .timeout(ms) when the runtime lacks one.
    const readTimeoutMs = Number.isFinite(options.readTimeoutMs) && options.readTimeoutMs > 0
      ? options.readTimeoutMs : PRIVATE_SCOPE_READ_TIMEOUT_MS;
    // The identity VERIFICATION read —
    // and ONLY it — may be sized by the caller through this getter, so a phone in a return epoch reads
    // its identity on the return-sized deadline clamp(3·rto+1000, 4000, 10000) instead of the fixed
    // 10 s (the client retries the same read once, so a dead socket then costs ≤ 2 × the clamp ≈ 8-20 s rather than
    // the fixed 2 × 10 s = 20 s the page measured). It is a getter because the epoch is live state the
    // does not own, and it is NOT the shared readTimeoutMs above because that 10000 ms floor is
    // justified by 2 × PS_SNAPSHOT_TIMEOUT_MS — a preparation read may legitimately take 5 s, whereas a
    // verification identity read is a small, fast GET. Absent (every other caller, the desktop runtime
    // and every unit test that passes none): the 10000 ms default applies to verification unchanged.
    const verificationReadTimeoutMs = typeof options.verificationReadTimeoutMs === 'function'
      ? options.verificationReadTimeoutMs : null;
    // The PHONE page opts in here (its
    // scopeFactory, public/m/app.js). An ANSWERED availability failure on a verification read is then the
    // same kind of fact as a no-response one — the check failed, the identity did not change — so the
    // scope stays ready and the page's own copy/retry rules own it. The desktop opts in too (a3ac7d3df8d,
    // root-private-state-runtime.js): an answered 503/429 on verify fails the operation, not the page.
    // The DEFAULT still retires on a response-bearing transient; on the desktop every OTHER 5xx and a
    // preparation-time 429 still reach the root runtime's one recovery owner and its bounded backoff
    // (tests/boot-gates.test.js).
    const transientVerifyKeepsReady = options.transientVerifyKeepsReady === true;
    const abortSignalApi = options.AbortSignal
      || (typeof globalThis !== 'undefined' ? globalThis.AbortSignal : null);
    function readSignal(timeoutMs = readTimeoutMs) {
      // No AbortSignal.timeout in this runtime: send no signal rather than throw.
      if (!abortSignalApi || typeof abortSignalApi.timeout !== 'function') return null;
      return abortSignalApi.timeout(timeoutMs);
    }
    // The deadline a verification read gets NOW: the caller's getter when it answers a finite positive
    // number, otherwise the scope default. A throwing or unusable answer falls back instead of removing
    // the bound, so a caller's bug can never turn a bounded read into an unbounded one.
    function verificationDeadlineMs() {
      if (!verificationReadTimeoutMs) return readTimeoutMs;
      let value = null;
      try { value = verificationReadTimeoutMs(); }
      catch { /* expected: a caller's deadline getter is advisory — a throw must not break the read */ return readTimeoutMs; }
      return Number.isFinite(value) && value > 0 ? value : readTimeoutMs;
    }
    // Production passes no `timers`; tests inject one so the 429 backoff wait is
    // observable without real delays. The default is the plain host timer.
    const injectedTimers = object(options.timers) ? options.timers : null;
    const setTimeoutFn = typeof injectedTimers?.setTimeout === 'function'
      ? injectedTimers.setTimeout : (fn, ms) => setTimeout(fn, ms);
    const clearTimeoutFn = typeof injectedTimers?.clearTimeout === 'function'
      ? injectedTimers.clearTimeout : (timer) => clearTimeout(timer);
    // Production passes no `now`; tests inject one so the VERIFY_REUSE_MS window is driven by
    // simulated time instead of the host clock. The default is the module's own monotonic reader.
    const nowFn = typeof options.now === 'function' ? options.now : identityReadNowMs;
    // The settled-ok verify reuse window is opt-in per scope (see VERIFY_REUSE_MS). 0 = off.
    const verifyReuseWindowMs = options.verifyReuseWindow === true ? VERIFY_REUSE_MS : 0;
    let epoch = 0;
    let ready = false;
    let lease = null;
    let leaseMetadata = new WeakMap();
    let principalKind = null;
    let code = null;
    let httpStatus = null;
    let retryAfterMs = null;
    let inFlight = null;
    let verificationInFlight = null;
    // The settled-ok verify reuse record — `{ candidate, epoch, at }` — or null. Cleared by
    // invalidateVerifyReuse(), by an epoch change (prepare/invalidate) and by a failed verify.
    let verifyReuse = null;

    function snapshot() {
      const value = { status: ready ? 'ready' : 'blocked', epoch, principalKind };
      if (code) value.code = code;
      if (httpStatus !== null) value.httpStatus = httpStatus;
      if (retryAfterMs !== null) value.retryAfterMs = retryAfterMs;
      return Object.freeze(value);
    }

    function notify() {
      if (!callback) return;
      try {
        const result = callback(snapshot());
        if (result && typeof result.then === 'function') {
          Promise.resolve(result).catch(() => { /* expected: state notifications are advisory; a rejected observer must not escape */ });
        }
      } catch {
        // expected: a synchronous advisory observer cannot change private-state readiness
      }
    }

    function staleError() {
      return new Error(STALE_ERROR);
    }

    function isCurrent(candidate) {
      return Boolean(candidate && candidate === lease && ready && candidate.epoch === epoch
        && leaseMetadata.has(candidate));
    }

    function assertCurrent(candidate) {
      if (!isCurrent(candidate)) throw staleError();
      return leaseMetadata.get(candidate);
    }

    function checkEpoch(expectedEpoch) {
      return expectedEpoch === epoch;
    }

    // Wakes every read that is waiting out a 429 the moment this epoch stops
    // being current, so a superseded read does not keep sleeping. Lazily armed by
    // the first waiter and released by prepare/invalidate/rejectFor.
    let supersession = null;

    function supersessionGate() {
      if (!supersession) {
        let resolve;
        const promise = new Promise((settle) => { resolve = settle; });
        supersession = { promise, resolve };
      }
      return supersession.promise;
    }

    function releaseSupersession() {
      const gate = supersession;
      supersession = null;
      if (gate) gate.resolve();
    }

    // Settles when the read's own deadline/abort fires; null when the runtime
    // gave the read no signal at all.
    function abortGate(signal) {
      if (!signal || typeof signal.addEventListener !== 'function') return null;
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }

    function responseRetryAfterMs(response) {
      let raw = null;
      try {
        const headers = response && response.headers;
        if (headers && typeof headers.get === 'function') raw = headers.get('retry-after');
      } catch {
        // expected: an unreadable header carries no instruction, so use the default
        raw = null;
      }
      const seconds = Number.parseFloat(raw === null || raw === undefined ? '' : String(raw));
      if (!Number.isFinite(seconds) || seconds < 0) return IDENTITY_READ_RETRY_AFTER_DEFAULT_MS;
      return Math.min(Math.round(seconds * 1000), IDENTITY_READ_RETRY_AFTER_MAX_MS);
    }

    /**
     * Wait out a 429 before re-reading the same identity. Resolves true when the
     * caller should retry, false when this read was superseded (a newer epoch, or
     * a rejection that already retired the state) or its deadline fired — the
     * caller then stops rather than re-reading into a lease that no longer exists.
     */
    async function waitBeforeRetry(ms, signal, stillCurrent) {
      if (!(ms > 0)) return stillCurrent();
      if (signal && signal.aborted) return false;
      let timer = null;
      const racers = [
        new Promise((resolve) => { timer = setTimeoutFn(() => resolve(), ms); }),
        supersessionGate(),
      ];
      const aborted = abortGate(signal);
      if (aborted) racers.push(aborted);
      try {
        await Promise.race(racers);
      } finally {
        if (timer !== null) clearTimeoutFn(timer);
      }
      return stillCurrent();
    }

    function rejectFor(expectedEpoch, errorCode, status, retryAfter) {
      if (!checkEpoch(expectedEpoch)) return false;
      ready = false;
      lease = null;
      principalKind = null;
      code = errorCode;
      httpStatus = Number.isInteger(status) && status >= 0 && status <= 599 ? status : null;
      retryAfterMs = Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : null;
      releaseSupersession();
      notify();
      return true;
    }

    // The server's own reason for a non-ok answer, bounded and shape-checked. Only the VERIFY path
    // asks for it (readJSON's `surfaceErrorCode`), and only a transient value replaces the failure code
    // (see the guard where it is applied); the prepare path is untouched either way.
    async function readFailureCode(response) {
      if (!response || typeof response.json !== 'function') return '';
      try {
        const body = await response.json();
        const raw = object(body) ? (body.auth_error || body.authError || body.code || body.error) : '';
        const value = typeof raw === 'string' ? raw.trim() : '';
        return /^[A-Za-z0-9_-]{1,64}$/u.test(value) ? value : '';
      } catch {
        return ''; // expected: a body that is not JSON simply carries no code
      }
    }

    async function readJSON(path, expectedEpoch, failureCode, candidate = null, deadlineMs = readTimeoutMs, surfaceErrorCode = false) {
      const stillCurrent = () => candidate
        ? isCurrent(candidate) && candidate.epoch === expectedEpoch
        : checkEpoch(expectedEpoch);
      if (typeof fetcher !== 'function') throw { code: failureCode };
      // One deadline covers the read and every 429 retry of it, so backpressure
      // cannot stretch a single identity read past its own timeout.
      const signal = readSignal(deadlineMs);
      let response;
      for (let attempt = 0; ; attempt += 1) {
        const dispatchedAt = identityReadNowMs();
        try {
          response = await fetcher(path, {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
            ...(signal ? { signal } : {}),
          });
        } catch (error) {
          // An explicit configuration-error discriminator is not a network outage:
          // pass its specific typed code through with NO HTTP status, so it stays
          // non-transport and can never look retryable. The marker is structural —
          // arbitrary rejections (including a generic TypeError) never carry it, so
          // a real transport failure is never reclassified by its message.
          if (object(error) && error.privateScopeConfiguration === true && typeof error.code === 'string') {
            throw { code: error.code };
          }
          // A rejected raw fetch means no response reached the page at all: the
          // existing desktop-auth protocol value for "no response" is 0. Preserving
          // the status lets a caller distinguish a transport outage (0) from
          // successful-but-unusable identity/JSON, which must never look transient.
          throw { code: failureCode, status: 0 };
        } finally {
          // Sample THIS dispatch→response, regardless of outcome. Telemetry only.
          noteIdentityReadTiming(dispatchedAt);
        }
        if (!stillCurrent()) return null;
        // Read-bucket backpressure is not an identity verdict. Wait the
        // server's `Retry-After` and re-read the same route, so a throttled
        // identity read costs latency instead of the whole private state.
        if (response && response.status === 429 && attempt < IDENTITY_READ_MAX_RETRIES
          && await waitBeforeRetry(responseRetryAfterMs(response), signal, stillCurrent)) {
          continue;
        }
        break;
      }
      if (!response || response.ok !== true) {
        const failure = { code: failureCode, status: response && response.status };
        if (surfaceErrorCode) {
          // A TRANSIENT body code
          // is the only server-named reason the verification path needs — `transientAnswer` consults
          // exactly `TRANSIENT_VERIFY_CODES` (`device_token_lookup_failed`, `machine_restarting`) and
          // nothing else, so only those may replace the failure code here. Every other answered failure
          // keeps the scope's own classification, so a 401/403/malformed answer identifies exactly as it
          // did before (tests/client-error-handling.test/init/01.js) and the desktop root
          // runtime's STATIC_PAUSE_CODES / blocked-state consumers keep matching (root-private-state-runtime.js:52).
          const bodyCode = await readFailureCode(response);
          if (bodyCode && TRANSIENT_VERIFY_CODES.has(bodyCode)) failure.code = bodyCode;
        }
        if (failure.status === 429 || failure.status === 503) {
          let header = null;
          try { header = response.headers.get('Retry-After'); }
          catch { /* expected: a response without a readable headers object simply carries no Retry-After */ }
          const parsed = parseRetryAfterMs(header);
          if (parsed !== null) failure.retryAfterMs = parsed;
        }
        throw failure;
      }
      let payload;
      try {
        payload = await response.json();
      } catch (error) {
        // The same signal covers the body read, so an aborted body is a
        // transport failure: report it as "no response" (0), exactly like a
        // rejected fetch. Any other body failure stays status-less/non-transport.
        if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
          throw { code: failureCode, status: 0 };
        }
        throw { code: failureCode };
      }
      if (!stillCurrent()) return null;
      if (!object(payload)) throw { code: failureCode };
      return payload;
    }

    async function digestKey(canonical, expectedEpoch) {
      const hash = await sha256Hex(subtle, canonical);
      if (!checkEpoch(expectedEpoch)) return null;
      return hash;
    }

    async function runPreparation(expectedEpoch) {
      try {
        const origin = validOrigin(location);
        if (!origin) throw { code: 'private_scope_identity_unavailable' };
        if (!checkEpoch(expectedEpoch)) return null;

        // The server computes the auth context and the manifest inside ONE
        // request handler, from the same req.ctmAuth, so a principal change
        // between the two reads is impossible — the second bracketing
        // /api/auth/me read is no longer needed.
        const payload = await readJSON('/api/auth/identity', expectedEpoch, 'private_scope_auth_unavailable');
        if (!checkEpoch(expectedEpoch)) return null;
        const principal = principalFor(payload && payload.auth);
        if (!principal) throw { code: 'private_scope_principal_unavailable' };

        const manifest = payload && object(payload.manifest) ? payload.manifest : null;
        const manifestIdentity = manifest && object(manifest.identity) ? manifest.identity : null;
        const instanceId = manifestIdentity && manifestIdentity.instanceId;
        if (!manifest || manifest.ok !== true || !manifestIdentity || manifest.cloneDetected === true
          || manifestIdentity.cloneDetected === true
          || !validExactString(instanceId, MAX_ID_LENGTH) || manifest.instanceId !== instanceId) {
          throw { code: 'private_scope_identity_unavailable' };
        }

        const canonical = stateNamespaceCanonical(origin, instanceId, principal.partition);
        const hash = await digestKey(canonical, expectedEpoch);
        if (!checkEpoch(expectedEpoch)) return null;
        if (!hash) throw { code: 'private_scope_hash_unavailable' };

        const continuityCanonical = JSON.stringify([
          'ctm-private-continuity-v1', origin, instanceId, principal.signature,
        ]);
        const continuityHash = await digestKey(continuityCanonical, expectedEpoch);
        if (!checkEpoch(expectedEpoch)) return null;
        if (!continuityHash) throw { code: 'private_scope_hash_unavailable' };

        const namespace = `ctm.private.v1.${hash}.`;
        const nextLease = Object.freeze({ epoch: expectedEpoch, principalKind: principal.kind });
        leaseMetadata.set(nextLease, {
          namespace,
          databasePrefix: namespacePrefix(hash),
          continuityHash,
          authSignature: JSON.stringify(principal.signature),
          instanceId,
          origin,
        });
        lease = nextLease;
        principalKind = principal.kind;
        ready = true;
        code = null;
        httpStatus = null;
        retryAfterMs = null;
        notify();
        return checkEpoch(expectedEpoch) && isCurrent(nextLease) ? nextLease : null;
      } catch (error) {
        if (!checkEpoch(expectedEpoch)) return null;
        const safeCode = error && typeof error.code === 'string' ? error.code : 'private_scope_auth_unavailable';
        rejectFor(expectedEpoch, safeCode, error && error.status, error && error.retryAfterMs);
        return null;
      }
    }

    function prepare() {
      if (inFlight) return inFlight.promise;
      epoch += 1;
      verifyReuse = null; // An epoch change clears the settled-ok verify reuse window
      ready = false;
      lease = null;
      principalKind = null;
      code = null;
      httpStatus = null;
      retryAfterMs = null;
      leaseMetadata = new WeakMap();
      releaseSupersession();
      const attempt = { epoch };
      attempt.promise = Promise.resolve().then(() => runPreparation(attempt.epoch)).finally(() => {
        if (inFlight === attempt) inFlight = null;
      });
      inFlight = attempt;
      notify();
      return attempt.promise;
    }

    function invalidate() {
      epoch += 1;
      verifyReuse = null; // An epoch change clears the settled-ok verify reuse window
      ready = false;
      lease = null;
      principalKind = null;
      code = 'private_scope_invalidated';
      httpStatus = null;
      retryAfterMs = null;
      leaseMetadata = new WeakMap();
      inFlight = null;
      releaseSupersession();
      notify();
    }

    async function runVerification(candidate, metadata) {
      const expectedEpoch = candidate.epoch;
      const stillCurrent = () => isCurrent(candidate) && candidate.epoch === epoch;
      const requireOrigin = () => {
        if (validOrigin(location) !== metadata.origin) throw { code: 'private_scope_identity_unavailable' };
      };
      // status 0 is readJSON's "no response reached the page" (an aborted timeout, or a
      // rejected fetch/body read) — a transport miss, never an identity verdict.
      const noResponse = error => object(error) && error.status === 0;
      // Where the page opts in with
      // `transientVerifyKeepsReady`, an ANSWERED availability failure is the same kind of fact as the
      // no-response case — the check failed, the identity did not change — so it fails the OPERATION too,
      // and the scope stays ready. A 401, a 403, another 5xx, malformed JSON, and every
      // principal/instance/origin mismatch still reach rejectFor below: that is the security boundary.
      const transientAnswer = error => {
        if (!object(error)) return false;
        if (error.status === 503 || error.status === 429) return true;
        return typeof error.code === 'string' && TRANSIENT_VERIFY_CODES.has(error.code);
      };
      // The verification read takes the caller-sized deadline (a phone in a return epoch sizes it
      // to the clamp). It is re-evaluated per invocation, so the retry gets its own fresh bound just as
      // readJSON already gives it a fresh AbortSignal — the pair is bounded by 2 × the clamp, never more.
      const readIdentity = () => readJSON('/api/auth/identity', expectedEpoch, 'private_scope_auth_unavailable', candidate, verificationDeadlineMs(), true);
      try {
        requireOrigin();
        if (!stillCurrent()) return false;

        // One atomic server read replaces the auth/manifest/auth fan-out,
        // so no bracketing read is needed to detect a mid-read principal change.
        // A verification
        // read of an already-ready lease can be starved behind clean-copy traffic and abort with
        // no response. That is not a rejected identity, so retry the SAME read ONCE immediately —
        // readJSON calls readSignal() per invocation, so the retry gets a fresh AbortSignal.timeout.
        let payload;
        try {
          payload = await readIdentity();
        } catch (error) {
          if (!noResponse(error) || !stillCurrent()) throw error;
          payload = await readIdentity();
        }
        if (!stillCurrent()) return false;
        requireOrigin();
        const principal = principalFor(payload && payload.auth);
        if (!principal || JSON.stringify(principal.signature) !== metadata.authSignature) {
          throw { code: 'private_scope_principal_unavailable' };
        }

        const manifest = payload && object(payload.manifest) ? payload.manifest : null;
        const manifestIdentity = manifest && object(manifest.identity) ? manifest.identity : null;
        const instanceId = manifestIdentity && manifestIdentity.instanceId;
        if (!manifest || manifest.ok !== true || !manifestIdentity || manifest.cloneDetected === true
          || manifestIdentity.cloneDetected === true
          || !validExactString(instanceId, MAX_ID_LENGTH) || manifest.instanceId !== instanceId
          || instanceId !== metadata.instanceId) {
          throw { code: 'private_scope_identity_unavailable' };
        }
        return stillCurrent();
      } catch (error) {
        // A verification read that still has no response after its one
        // retry fails the OPERATION, not the session — return false WITHOUT rejectFor, so the
        // scope stays ready, no notify() fires and nothing is retired. Every other failure
        // (401/403/5xx, 429 exhausted, malformed JSON, principal/instance/origin change)
        // keeps calling rejectFor below, exactly as before.
        if (noResponse(error)) return false;
        // 503/429, or a retryable body code — an operation failure, not a session one — where the page
        // opted in. Without the opt-in this falls through to rejectFor exactly as it always has.
        if (transientVerifyKeepsReady && transientAnswer(error)) return false;
        if (!stillCurrent()) return false;
        const safeCode = error && typeof error.code === 'string' ? error.code : 'private_scope_auth_unavailable';
        rejectFor(expectedEpoch, safeCode, error && error.status, error && error.retryAfterMs);
        return false;
      }
    }

    // Clear the settled-ok
    // verify reuse window so the very next verifyCurrent reads the identity for real. `reason` is
    // diagnostic only ('auth_401' | 'auth_403' | 'identity_mismatch' | 'epoch'); it never alters the
    // clear. Called by the phone transport at every 401/403 and identity/instance-mismatch site, and
    // internally on any epoch change (prepare/invalidate clear it directly).
    function invalidateVerifyReuse(reason) {
      // `reason` is diagnostic only (a later telemetry hook may read it); the clear is unconditional.
      verifyReuse = null;
    }

    // A verify that SETTLED OK recently enough for this exact candidate and epoch is reused with no
    // request. Anything else — window off, no record, a different candidate/epoch, a retired scope, or
    // one older than VERIFY_REUSE_MS — is a miss (and drops a stale record).
    function reusableVerify(candidate) {
      if (verifyReuseWindowMs <= 0 || !verifyReuse) return false;
      if (verifyReuse.candidate !== candidate || verifyReuse.epoch !== epoch) return false;
      if (!isCurrent(candidate) || nowFn() - verifyReuse.at > verifyReuseWindowMs) { verifyReuse = null; return false; }
      return true;
    }

    function verifyCurrent(candidate) {
      if (!isCurrent(candidate)) return Promise.resolve(false);
      if (reusableVerify(candidate)) return Promise.resolve(true);
      if (verificationInFlight && verificationInFlight.candidate === candidate) {
        return verificationInFlight.promise;
      }
      const record = { candidate, promise: null };
      record.promise = Promise.resolve().then(() => runVerification(candidate, leaseMetadata.get(candidate)))
        .then((ok) => {
          // Remember ONLY a settled-ok verdict, and only where the reuse window is opted in; a
          // failed verify is never reused.
          if (ok === true && verifyReuseWindowMs > 0) verifyReuse = { candidate, epoch: candidate.epoch, at: nowFn() };
          return ok;
        })
        .finally(() => {
          if (verificationInFlight === record) verificationInFlight = null;
        });
      verificationInFlight = record;
      return record.promise;
    }

    function scopedKey(name, candidate) {
      const metadata = assertCurrent(candidate);
      return `${metadata.namespace}${encodedName(name)}`;
    }

    function databaseName(name, candidate) {
      const metadata = assertCurrent(candidate);
      return `${metadata.databasePrefix}${encodedName(name)}`;
    }

    function matchesAuth(auth, candidate) {
      if (!isCurrent(candidate)) return false;
      try {
        const principal = principalFor(auth);
        return Boolean(principal && JSON.stringify(principal.signature) === leaseMetadata.get(candidate).authSignature);
      } catch {
        return false;
      }
    }

    function matchesInstance(instanceId, candidate) {
      if (!isCurrent(candidate) || !validExactString(instanceId, MAX_ID_LENGTH)) return false;
      return instanceId === leaseMetadata.get(candidate).instanceId;
    }

    function continuityKey(candidate) {
      return assertCurrent(candidate).continuityHash;
    }

    // Read-only per-lease identity for a caller that must compare one principal with another.
    // Returns null for an unknown lease — including a lease retired by invalidate()/prepare(),
    // whose entries the
    // fresh `leaseMetadata` WeakMap no longer holds. Never throws, unlike assertCurrent.
    function leaseIdentity(candidate) {
      if (!candidate || !leaseMetadata.has(candidate)) return null;
      const metadata = leaseMetadata.get(candidate);
      return Object.freeze({ authSignature: metadata.authSignature, instanceId: metadata.instanceId });
    }

    function storageFor(candidate) {
      assertCurrent(candidate);
      return Object.freeze({
        getItem(name) {
          if (!isCurrent(candidate)) return null;
          if (!storage || typeof storage.getItem !== 'function') return null;
          return storage.getItem(scopedKey(name, candidate));
        },
        setItem(name, value) {
          const key = scopedKey(name, candidate);
          if (!storage || typeof storage.setItem !== 'function') throw new Error(STORAGE_ERROR);
          storage.setItem(key, value);
        },
        removeItem(name) {
          const key = scopedKey(name, candidate);
          if (!storage || typeof storage.removeItem !== 'function') throw new Error(STORAGE_ERROR);
          storage.removeItem(key);
        },
      });
    }

    return Object.freeze({
      prepare,
      invalidate,
      capture: () => ready ? lease : null,
      isCurrent,
      snapshot,
      key: scopedKey,
      databaseName,
      storageFor,
      matchesAuth,
      matchesInstance,
      continuityKey,
      leaseIdentity,
      verifyCurrent,
      invalidateVerifyReuse,
    });
  }

  return {
    createPrivateStateScope,
    migrateNamespace,
    planNamespaceMigration,
    setIdentityReadTimingSink,
    OUTBOX_DATABASE_NAME,
    OUTBOX_STORE_NAME,
    OUTBOX_DATABASE_VERSION,
    PRIVATE_SCOPE_READ_TIMEOUT_MS,
  };
});
