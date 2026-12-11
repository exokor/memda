'use strict';
/*
 * auth-recovery-trace.js — the bounded, sanitized local recovery trace.
 *
 * It records recovery transitions so that a missing-cookie
 * failure has evidence for the next occurrence,
 * and it is deliberately incapable of recording a credential, a URL, a cookie value, an approval
 * code, raw error text, a user agent or an IP.
 *
 * Contract:
 *   createRecoveryTrace({ storage = null, now = Date.now, maxEntries = 32,
 *                         retentionMs = 86400000 }) -> { record, read, clear }
 *   key: ctm.authRecoveryTrace.v1
 *
 * Properties this module is required to keep:
 *   - allowlisted projection: only the documented keys survive, and a record with no known event
 *     name is discarded outright;
 *   - sanitized on BOTH sides — a value read back from storage is re-projected exactly like one
 *     just handed in, so hand-edited or hostile storage cannot introduce a canary;
 *   - at most 32 records and 24 h, whatever the deps say (limits are clamped, not trusted);
 *   - the stored copy is kept honest: when a read prunes an expired record, re-projects a hostile
 *     one or replaces unreadable bytes, the sanitized result is written back, so a stale or
 *     malicious store cannot outlive the read that saw it;
 *   - a storage failure degrades to memory and can never change auth behavior (record/read/clear
 *     never throw, whatever the storage accessors do);
 *   - the code field is validated by the ONE shared policy (CTMAuthRecoveryPolicy). This module
 *     has no code vocabulary of its own: without the policy loaded the field is simply empty,
 *     never an older or looser classifier.
 *
 * UMD: CommonJS for `require()`, `window.CTMAuthRecoveryTrace` in the browser.
 */
(function initCtmAuthRecoveryTrace(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(loadPolicyFromCommonJs());
  } else if (root) {
    root.CTMAuthRecoveryTrace = factory(root.CTMAuthRecoveryPolicy || null);
  }

  function loadPolicyFromCommonJs() {
    try { return require('./auth-recovery-policy'); }
    catch { /* expected: the one shared code vocabulary is optional; the code field then stays ''. */ return null; }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildAuthRecoveryTrace(policy) {
  'use strict';

  const STORAGE_KEY = 'ctm.authRecoveryTrace.v1';
  const RECORD_VERSION = 1;
  const DEFAULT_MAX_ENTRIES = 32;
  // The bounded diagnostic policy: at most 32 records and only 24 h are a policy choice,
  // not a measured service limit — so a caller may lower them and can never raise them.
  const MAX_ENTRIES_CEILING = 32;
  const DEFAULT_RETENTION_MS = 86_400_000;
  const MAX_STRING_LENGTH = 128;

  const EVENTS = new Set([
    'identity', 'socket-close', 'retry-scheduled', 'pairing-request', 'pairing-poll',
    'explicit-logout', 'automatic-recovery', 'navigate', 'storage-unavailable',
  ]);
  const PHASES = new Set(['dashboard', 'claim', 'owner-login']);
  // Identity sources a real authenticated runtime can observe (lib/auth-context.js resolveAuthContext).
  const SOURCES = new Set([
    'device-token', 'microsoft-owner-session', 'loopback',
    'env-scoped-token', 'machine-pool', 'sync-peer-token', 'reach-grant',
  ]);

  // An instance id / asset version is a short opaque label, never a URL or a sentence. The grammar
  // is deliberately as wide as the real producers need — a CTM instance label (`box-a-3456`,
  // `ctm-hosted-primary`, `ctm-<host>-<port>-<6hex>`) and a git asset SHA both stay legal — so
  // this is NOT a provenance check. What the caller chose to put in these fields stays the
  // caller's responsibility; the trace only refuses the shapes a credential actually takes.
  const LABEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u;
  // Defence in depth on top of the shape test: nothing credential-named is retained, even when it
  // happens to be a legal label.
  const CREDENTIAL_SHAPED = /(?:token|secret|bearer|password|authorization)/iu;
  // A JWT/JWE (or a bare base64url JSON header) is a bearer credential, not a label. `eyJ` is
  // base64url for `{"`, so no CTM instance label and no hex asset SHA can start with it.
  const JWT_SHAPED = /^eyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*){0,2}$/u;

  const normalizeCode = policy && typeof policy.normalizeAuthCode === 'function'
    ? policy.normalizeAuthCode
    : () => '';

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function count(value) {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : 0;
  }

  function boundedLabel(value) {
    if (typeof value !== 'string') return '';
    if (!value || value.length > MAX_STRING_LENGTH) return '';
    if (!LABEL_SHAPE.test(value) || CREDENTIAL_SHAPED.test(value) || JWT_SHAPED.test(value)) return '';
    return value;
  }

  function enumValue(set, value) {
    return typeof value === 'string' && set.has(value) ? value : '';
  }

  function clampEntries(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return DEFAULT_MAX_ENTRIES;
    return Math.min(Math.max(Math.trunc(numeric), 1), MAX_ENTRIES_CEILING);
  }

  function clampRetention(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return DEFAULT_RETENTION_MS;
    return Math.min(Math.max(Math.trunc(numeric), 1), DEFAULT_RETENTION_MS);
  }

  function usableStorage(candidate) {
    if (!candidate || typeof candidate !== 'object') return null;
    if (typeof candidate.getItem !== 'function' || typeof candidate.setItem !== 'function') return null;
    return candidate;
  }

  // Even reading `storage` can throw (a blocked Web Storage object, a hostile shim), and a
  // diagnostic must never be the reason a page fails to boot.
  function safeStorage(candidate) {
    try { return usableStorage(candidate); } catch { return null; }
  }

  // The allowlist projection. An unknown/absent event discards the whole record; every other
  // unknown value is either dropped (code/source/phase) or zeroed (numbers).
  function project(input, at) {
    if (!isPlainObject(input)) return null;
    const event = enumValue(EVENTS, input.event);
    if (!event) return null;
    const source = enumValue(SOURCES, input.source);
    return {
      v: RECORD_VERSION,
      at,
      event,
      phase: enumValue(PHASES, input.phase),
      status: count(input.status),
      wsCode: count(input.wsCode),
      code: normalizeCode(input.code),
      authenticated: input.authenticated === true,
      source: source || null,
      lastKnownInstanceId: boundedLabel(input.lastKnownInstanceId) || null,
      assetVersion: boundedLabel(input.assetVersion),
      generation: count(input.generation),
    };
  }

  function createRecoveryTrace(options = {}) {
    const deps = isPlainObject(options) ? options : {};
    const storage = safeStorage(deps.storage);
    const clock = typeof deps.now === 'function' ? deps.now : Date.now;
    const maxEntries = clampEntries(deps.maxEntries);
    const retentionMs = clampRetention(deps.retentionMs);
    let entries = null; // null until the first load
    let storedJson = null; // the bytes the store is believed to hold (null = nothing stored)
    let storageUsable = !!storage;

    function timestamp() {
      let value = NaN;
      try { value = Number(clock()); } catch { value = NaN; }
      return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
    }

    function prune(list, at) {
      const floor = at - retentionMs;
      const kept = [];
      for (const record of list) {
        if (record && record.at >= floor && record.at <= at) kept.push(record);
      }
      return kept.length > maxEntries ? kept.slice(kept.length - maxEntries) : kept;
    }

    // Reads and re-projects the store. `raw` is the exact text found (null when nothing is
    // stored / unreadable), so the caller can tell whether the store still needs rewriting.
    function readStorage() {
      if (!storageUsable || !storage) return { list: [], raw: null };
      let raw = null;
      try { raw = storage.getItem(STORAGE_KEY); }
      catch { /* expected: an unavailable/blocked store falls back to memory, never to a throw. */ storageUsable = false; return { list: [], raw: null }; }
      if (typeof raw !== 'string' || !raw) return { list: [], raw: null };
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { return { list: [], raw }; }
      if (!Array.isArray(parsed)) return { list: [], raw };
      const kept = [];
      for (const item of parsed) {
        // Re-projected exactly like a fresh write: storage is evidence, never authority.
        const record = project(item, count(item?.at));
        if (record && record.at > 0) kept.push(record);
      }
      return { list: kept, raw };
    }

    // Writes only when what we hold differs from what the store holds, so a READ that pruned an
    // expired record, re-projected a hostile one or replaced unreadable bytes leaves the store
    // clean (24 h is a property of the store, not just of this page's memory). A read that
    // found nothing stored and has nothing to write never creates the key.
    function syncStorage() {
      const serialized = JSON.stringify(entries);
      if (serialized === storedJson) return;
      if (entries.length === 0 && storedJson === null) return;
      storedJson = serialized;
      if (!storageUsable || !storage) return;
      try { storage.setItem(STORAGE_KEY, serialized); }
      catch { /* expected: quota/private-mode refusal keeps the in-memory copy authoritative. */ storageUsable = false; }
    }

    function current() {
      const at = timestamp();
      if (entries === null) {
        const stored = readStorage();
        storedJson = stored.raw;
        entries = prune(stored.list, at);
      } else {
        entries = prune(entries, at);
      }
      syncStorage();
      return entries;
    }

    function record(event) {
      const at = timestamp();
      const projected = project(event, at);
      if (!projected) return null;
      const list = current();
      list.push(projected);
      entries = prune(list, at);
      syncStorage();
      return { ...projected };
    }

    function read() {
      return current().map((entry) => ({ ...entry }));
    }

    function clear() {
      const previouslyStored = storedJson;
      entries = [];
      storedJson = null;
      if (!storageUsable || !storage) return;
      try {
        // The accessor itself may throw (a blocked store, a hostile shim): a diagnostic must never
        // be able to break the caller's logout path.
        if (typeof storage.removeItem === 'function') { storage.removeItem(STORAGE_KEY); return; }
      } catch { /* expected: the memory copy is already cleared; the next write replaces the bytes. */ }
      // No usable remover: the next sync rewrites the empty list over whatever the store still
      // holds, so a stale copy can never outlive the clear.
      storedJson = previouslyStored;
    }

    return { record, read, clear };
  }

  return { createRecoveryTrace };
});
