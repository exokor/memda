'use strict';

// The
// LOCAL saved-tab OWNER HINTS, and the demand they justify.
//
// WHY THIS FILE EXISTS. The hub's session-list merge (`lib/remote-machine-catalog.js`) only knows a
// box session's owner while it holds one of three things: this process's in-memory create
// registrations (`lib/remote-machine-create.js` `_mirrorSessions`), a live catalog entry, or an
// at-rest sync-mirror row. A hub RESTART keeps none of the first and, in an UNCONFIGURED population
// (the default install: zero admitted ambient targets), pays for neither of the others — so the
// mirror rows the user still has open come back as NOTHING, and `machineHealth` never reaches
// `reachable`. Rebuilding them by polling the whole roster is exactly the O(N) ambient work the
// population work exists to avoid.
//
// The honest fix is to remember the user's OWN intent instead of everyone's roster. `ui_tab_order`
// is the browser's saved intent (ids only); this module persists the owner each of those ids
// RESOLVED to at the moment the user saved the tab, in ONE local settings key, and — only when a
// BROWSER asks for its list — re-reads that demand and restores exactly those owners.
//
// HINTS ARE INTENT, NEVER AUTHORITY. A hint says "the user had this id open and it resolved to this
// machine then". It is never ownership, never a permission, never a credential: every restore
// re-reads the CURRENT registry row, requires a CURRENT successful probe, and lets the catalog's own
// existing rules decide what may be listed. Nothing here mints identity, grants, pairings or PTYs.
//
// BOTH BOUNDS APPLY TO EVERY READ, NOT ONLY TO A WRITE. The saved order and the hint envelope are
// re-validated (strict v1, closed shape, every entry valid, conflicting duplicates refused, <= 1024
// entries BEFORE any loop, then the ACTUAL UTF-8 size of that state <= 64 KiB) on every capture,
// plan and dispatch-time fence. Invalid state is a NAMED refusal — never silently skipped,
// truncated, or reported as a valid empty answer; only a genuinely MISSING setting is "known empty".
//
// DI ONLY. No require of a DB handle, a module singleton, a timer or a logger: every read, write,
// probe, link acquire/release/liveness check and clock arrives through `deps`, so a unit test drives
// the whole thing with plain objects, deferred promises and a fake monotonic clock.

/** The ONE local settings key this module owns. Never a per-tab key, never a catalog copy. */
const SETTING_KEY = 'ui_remote_tab_owners';
/** The envelope version. A future shape must bump this rather than overload a field. */
const ENVELOPE_VERSION = 1;
/** Bound 1 of 2: at most this many saved ids are ever considered (checked BEFORE any loop). */
const MAX_SAVED_IDS = 1024;
/** Bound 2 of 2: the ACTUAL UTF-8 size of the state we read or write. */
const MAX_ENCODED_BYTES = 64 * 1024;
/** Strict id caps: a session id is a ctm_session_id, a machine id a minted instance id. */
const MAX_SESSION_ID = 200;
const MAX_MACHINE_ID = 160;
/** At most this many owner restoration tasks are ever in flight at once. */
const MAX_ACTIVE_RESTORES = 4;
/**
 * At most this many SEQUENTIAL passes one `restore()` may run, and only while the CURRENT plan
 * signature keeps changing under it (a coalesced call caught an intent that moved mid-pass). A
 * settled plan costs exactly one pass; a plan that never settles is reported, never polled.
 */
const MAX_RESTORE_PASSES = 3;
/**
 * At most this many SEQUENTIAL capture passes one `capture()` may run, and only while callers keep
 * arriving during a pending write. ONE writer at a time; a plan that never settles is reported.
 */
const MAX_CAPTURE_PASSES = 3;
/** A failed owner is retried no sooner than this, measured on the INJECTED monotonic clock. */
const RETRY_BACKOFF_MS = 15000;
/** The CLOSED shape of the persisted envelope — an unknown key is malformed, never ignored. */
const ENVELOPE_KEYS = Object.freeze(['v', 'tabs']);
const TAB_KEYS = Object.freeze(['id', 'machineInstanceId']);

/** The refusal codes. `partial: true` always rides beside them: the caller's write still applied. */
const CODES = Object.freeze({
  MALFORMED: 'remote_tab_hints_malformed',
  OVERFLOW: 'remote_tab_hints_overflow',
  OVERSIZE: 'remote_tab_hints_oversize',
  WRITE_FAILED: 'remote_tab_hints_write_failed',
  // A read fault is NOT malformed state: distinguish "the seam threw" from "the bytes are wrong", so
  // a broken read can never be reported as a hint-shape problem (and never silently swallowed).
  READ_FAILED: 'remote_tab_hints_read_failed',
  // The demand exists (a saved hint with a CURRENT accepted reach grant) but its machine is not
  // registered/reachable right now: a NAMED waiting state, with zero dials — never a silent no-op.
  OFFLINE: 'remote_tab_hints_offline',
  // The intent kept moving while this call was in flight (see MAX_RESTORE_PASSES): a NAMED pending
  // partial — never an unbounded poll and never a false success.
  PENDING: 'remote_tab_hints_pending',
});

/**
 * A strict id: a non-empty string within its cap, carrying no whitespace or control character and
 * no URL/credential shape. A hint is written to a settings row and read back by a later process, so
 * anything that could smuggle a header, a path or a secret is refused rather than trimmed (a trimmed
 * id would silently point at a DIFFERENT session).
 */
function strictId(value, max) {
  if (typeof value !== 'string') return '';
  if (!value || value.length > max) return '';
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return '';
  if (value.includes('://') || value.includes('@') || value.includes('/')) return '';
  return value;
}

/**
 * The EXACT UTF-8 byte length. Node's Buffer counts multi-byte characters; a `text.length` fallback
 * would under-count them and let an oversized state through.
 */
function byteLength(text) {
  return Buffer.byteLength(String(text == null ? '' : text), 'utf8');
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value, keys) {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) return false;
  }
  return true;
}

/** The actual serialized size; a value that cannot be serialized reads as oversized, never as small. */
function encodedBytes(value) {
  try {
    return byteLength(JSON.stringify(value));
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** The serialized payload itself (so it can be compared against what this module last wrote). */
function encodedJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return 'x'.repeat(MAX_ENCODED_BYTES + 1); // unserializable ⇒ refused as oversized, never written
  }
}

/**
 * Parse a persisted envelope. A MISSING setting is the known empty state; anything else that is not
 * exactly the closed v1 shape is a named refusal — an entry is never skipped and the remainder
 * reported as valid.
 */
function parseEnvelope(raw) {
  const byId = new Map();
  if (raw === null || raw === undefined) return { ok: true, byId, encoded: '' };
  if (!isPlainObject(raw)) return { ok: false, code: CODES.MALFORMED };
  if (raw.v !== ENVELOPE_VERSION) return { ok: false, code: CODES.MALFORMED };
  if (!hasOnlyKeys(raw, ENVELOPE_KEYS)) return { ok: false, code: CODES.MALFORMED };
  if (!Array.isArray(raw.tabs)) return { ok: false, code: CODES.MALFORMED };
  if (raw.tabs.length > MAX_SAVED_IDS) return { ok: false, code: CODES.OVERFLOW };
  for (const entry of raw.tabs) {
    if (!isPlainObject(entry) || !hasOnlyKeys(entry, TAB_KEYS)) return { ok: false, code: CODES.MALFORMED };
    const id = strictId(entry.id, MAX_SESSION_ID);
    const machine = strictId(entry.machineInstanceId, MAX_MACHINE_ID);
    if (!id || !machine) return { ok: false, code: CODES.MALFORMED };
    const prior = byId.get(id);
    // Two different owners for ONE id is contradictory intent: refuse the whole state rather than
    // silently pick one.
    if (prior !== undefined && prior !== machine) return { ok: false, code: CODES.MALFORMED };
    byId.set(id, machine);
  }
  // The ACTUAL bytes of the validated persisted envelope: the only thing a write elision may compare
  // against (a memo of what this module last WROTE would trust a state an external writer replaced).
  const encoded = encodedJson(raw);
  if (byteLength(encoded) > MAX_ENCODED_BYTES) return { ok: false, code: CODES.OVERSIZE };
  return { ok: true, byId, encoded };
}

/**
 * The pure-DI factory. Every dependency is injected by the composition root
 * (`server/init/03.js`); nothing here reaches for a singleton.
 */
/**
 * The production OWNER-LOOKUP ORDER, exported so the composition root and its contract test share ONE
 * implementation. The RAW current-create entry (`lib/remote-machine-create.js getLocalMirrorSession`)
 * is consulted FIRST, then the catalog getter. The catalog deliberately hides a mapping whose machine
 * is disabled/unregistered — and an id whose CURRENT create owner is disabled must NOT fall back to a
 * stale hint. The raw entry is INTENT ONLY: the factory still validates it against the CURRENT
 * registry (a disabled/unregistered owner yields no dial and no stale fallback), so this changes no
 * relay authority — it only stops the resolver from mistaking "hidden" for "unknown".
 */
function createMirrorSessionLookup(deps = {}) {
  const getLocalMirrorSession = typeof deps.getLocalMirrorSession === 'function' ? deps.getLocalMirrorSession : null;
  const getCatalogMirrorSession = typeof deps.getCatalogMirrorSession === 'function' ? deps.getCatalogMirrorSession : null;
  return (id) => {
    if (getLocalMirrorSession) {
      try {
        const entry = getLocalMirrorSession(id);
        if (entry && entry.machineInstanceId) return entry;
      } catch { /* expected: an unreadable create registry falls through to the catalog getter */ }
    }
    return getCatalogMirrorSession ? getCatalogMirrorSession(id) : null;
  };
}

function createRemoteTabInterests(deps = {}) {
  const readSavedTabOrder = typeof deps.readSavedTabOrder === 'function' ? deps.readSavedTabOrder : null;
  const readOwnerHints = typeof deps.readOwnerHints === 'function' ? deps.readOwnerHints : null;
  const writeOwnerHints = typeof deps.writeOwnerHints === 'function' ? deps.writeOwnerHints : null;
  const getMirrorSessionMachine = typeof deps.getMirrorSessionMachine === 'function' ? deps.getMirrorSessionMachine : null;
  const getLocalSession = typeof deps.getLocalSession === 'function' ? deps.getLocalSession : null;
  const findMachine = typeof deps.findMachine === 'function' ? deps.findMachine : null;
  const fetchCatalog = typeof deps.fetchCatalog === 'function' ? deps.fetchCatalog : null;
  const probeOwner = typeof deps.probeOwner === 'function' ? deps.probeOwner : null;
  const acquireLinkPurpose = typeof deps.acquireLinkPurpose === 'function' ? deps.acquireLinkPurpose : null;
  const releaseLinkPurpose = typeof deps.releaseLinkPurpose === 'function' ? deps.releaseLinkPurpose : null;
  const isLinkPurposeLive = typeof deps.isLinkPurposeLive === 'function' ? deps.isLinkPurposeLive : null;
  // "Is there a CURRENT persisted accepted reach grant naming this machine?" — the reach-links
  // PUBLIC list, live or not. It may only PRESERVE a hint this module already holds (and produce the
  // named offline state); it can never discover an owner, admit a target or widen any dial scope.
  const hasKnownReachGrant = typeof deps.hasKnownReachGrant === 'function' ? deps.hasKnownReachGrant : null;
  const now = typeof deps.now === 'function' ? deps.now : () => 0;
  const report = typeof deps.report === 'function' ? deps.report : () => {};

  // owner instance id -> this module's OWN release closure (the only hold it may ever drop).
  const holds = new Map();
  // owner instance id -> monotonic ms of its last failed attempt (the 15 s demand backoff).
  const failures = new Map();
  // The owner set whose restore fully succeeded — the cache a repeated `list` hits instead of
  // re-polling. Compared by VALUE, so a changed saved-owner set invalidates it by construction.
  let cacheKey = '';
  let inFlight = null;
  // ONE capture writer at a time: a capture that arrives while another is writing is QUEUED (never
  // concurrent), and each follow-up pass re-reads the CURRENT saved state when it actually runs.
  // EVERY concurrent caller shares the one `captureInFlight` promise — there is no waiter list and no
  // per-call promise — and the follow-up count is bounded (MAX_CAPTURE_PASSES). No timer, no poll.
  let captureInFlight = null;
  let captureDirty = false;

  /**
   * Diagnostics are a FIXED stage name plus, at most, a machine ERROR CODE (`CTM_…`-style identifier)
   * — never an error message, a URL or a token. The code is what makes a refused seam name itself
   * instead of being silenced into a vague refusal.
   */
  function note(stage, code) {
    try {
      report(stage, typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : '');
    } catch { /* expected: a reporter fault must never break a list reply */ }
  }

  /** The current saved tab ids, in saved order, deduped — or a NAMED refusal. */
  function readSavedIds() {
    let raw = null;
    try {
      raw = readSavedTabOrder ? readSavedTabOrder() : null;
    } catch (error) {
      note('saved-read-failed', error && error.code);
      return { ok: false, code: CODES.READ_FAILED, ids: [] };
    }
    if (raw === null || raw === undefined) return { ok: true, ids: [] };
    if (!Array.isArray(raw)) return { ok: false, code: CODES.MALFORMED, ids: [] };
    if (raw.length > MAX_SAVED_IDS) return { ok: false, code: CODES.OVERFLOW, ids: [] };
    const ids = [];
    const seen = new Set();
    for (const entry of raw) {
      const id = strictId(entry, MAX_SESSION_ID);
      if (!id) return { ok: false, code: CODES.MALFORMED, ids: [] };
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
    if (encodedBytes(raw) > MAX_ENCODED_BYTES) return { ok: false, code: CODES.OVERSIZE, ids: [] };
    return { ok: true, ids };
  }

  function currentHints() {
    try {
      return parseEnvelope(readOwnerHints ? readOwnerHints() : null);
    } catch (error) {
      note('hints-read-failed', error && error.code);
      return { ok: false, code: CODES.READ_FAILED };
    }
  }

  function isLocal(id) {
    if (!getLocalSession) return false;
    try {
      return !!getLocalSession(id);
    } catch {
      // A local-lookup fault must fail OPEN in the relay's direction (never claim a remote owner for
      // an id this instance might hold locally).
      return true;
    }
  }

  /** The RAW registry row — exists-but-disabled is a different answer from absent. */
  function rawMachineRow(instanceId) {
    if (!findMachine) return null;
    try {
      const row = findMachine(instanceId);
      return row || null;
    } catch {
      return null;
    }
  }

  /** The row this module may DIAL: an existing row that is enabled. */
  function machineRow(instanceId) {
    const row = rawMachineRow(instanceId);
    if (!row || row.enabled === false) return null;
    return row;
  }

  /** Is `instanceId` named by a CURRENT accepted reach grant (row absent; nothing dialable)? */
  function reachGrantKnown(instanceId) {
    if (!hasKnownReachGrant) return false;
    try {
      return hasKnownReachGrant(instanceId) === true;
    } catch {
      return false;
    }
  }

  /**
   * The ONE saved-owner resolver — used by capture, plan and every dispatch fence — so all three can
   * never disagree about who owns a saved id. Precedence per saved id:
   *   1. a LOCAL session wins outright (never a remote owner);
   *   2. the CURRENT catalog/relay mapping wins — but only for a validated, still-registered owner;
   *   3. ONLY with no current mapping at all does the previous VALID hint speak (which is also how a
   *      reach-only peer that has not re-attached yet keeps its hint);
   *   4. a mapping that names a DISABLED/unregistered owner is a KNOWN current answer — it never
   *      falls back to a stale hint owner (old writers cannot resurrect themselves);
   *   5. a lookup FAULT is a TYPED read partial — nothing is guessed, nothing is dialled.
   * Hints stay INTENT: this resolves WHICH owner a saved id names — never a permission, never a probe
   * result, and never a roster discovery (only saved ids with a known current mapping or a hint).
   */
  function resolveSavedOwners() {
    const saved = readSavedIds();
    if (!saved.ok) return { ok: false, code: saved.code, ids: [], entries: [] };
    const previous = currentHints();
    if (!previous.ok) return { ok: false, code: previous.code, ids: [], entries: [] };
    const entries = [];
    for (const id of saved.ids) {
      if (isLocal(id)) continue; // 1. local wins, never a remote hint
      let owner = '';
      let mappingKnown = false;
      let mappingUnusable = false;
      try {
        const mirror = getMirrorSessionMachine ? getMirrorSessionMachine(id) : null;
        const candidate = strictId(mirror && mirror.machineInstanceId, MAX_MACHINE_ID);
        if (candidate) {
          owner = candidate;
          mappingKnown = true;
        } else if (mirror && mirror.machineInstanceId) {
          mappingUnusable = true; // a current mapping we cannot trust — never fall back past it
        }
      } catch (error) {
        // 5. A fault is named, never guessed at.
        note('mirror-lookup-failed', error && error.code);
        return { ok: false, code: CODES.READ_FAILED, ids: [], entries: [] };
      }
      if (mappingUnusable) continue; // 4.
      if (!mappingKnown) {
        owner = previous.byId.get(id) || ''; // 3. no current mapping: the hint is the only truth
        if (!owner) continue;
      }
      const row = rawMachineRow(owner);
      if (row) {
        if (row.enabled === false) continue; // a KNOWN disabled owner wins: drop, never fall back
        entries.push({ id, owner, dialable: true, offline: false });
        continue;
      }
      // No registry row: only a CURRENT accepted reach grant preserves this owner — as WAITING
      // (named, zero dials), never as a dial target, and never as a new discovery.
      if (reachGrantKnown(owner)) entries.push({ id, owner, dialable: false, offline: true });
    }
    return { ok: true, ids: saved.ids, entries, previous };
  }

  /**
   * The demand plan: the distinct dialable owners, plus the owners preserved as WAITING (row absent,
   * current accepted reach grant on record). Never a silent empty answer for unreadable state.
   */
  function plan() {
    const resolved = resolveSavedOwners();
    if (!resolved.ok) return { ok: false, code: resolved.code, ids: [], owners: [], waiting: [] };
    const owners = [];
    const waiting = [];
    const seen = new Set();
    for (const entry of resolved.entries) {
      if (seen.has(entry.owner)) continue;
      seen.add(entry.owner);
      if (entry.dialable) owners.push(entry.owner);
      else waiting.push(entry.owner);
    }
    return { ok: true, ids: resolved.ids, owners, waiting };
  }

  function releaseOwner(owner) {
    const release = holds.get(owner);
    holds.delete(owner);
    if (!release || !releaseLinkPurpose) return;
    try {
      releaseLinkPurpose(release);
    } catch {
      note('release-failed');
    }
  }

  /**
   * Is OUR hold on `owner` still live RIGHT NOW? A map entry is not evidence: an external link close
   * leaves the closure in the map forever, so the injected root check (this module's own link
   * identity for the owner, not closed, `bridge` still held) decides — and an invalid entry is
   * pruned before any cache hit or retry (a reconnected link keeps its own holds).
   */
  function holdIsLive(owner) {
    const release = holds.get(owner);
    if (!release) return false;
    if (!isLinkPurposeLive) return true; // no probe injected: the map entry is all this module knows
    let live = false;
    try {
      live = isLinkPurposeLive(release, owner) === true;
    } catch {
      live = false;
    }
    if (!live) releaseOwner(owner);
    return live;
  }

  /**
   * Drop everything this module holds for owners that are no longer intended: the holds AND the
   * per-owner failure records — a FAILED owner has no hold at all, so a loop over `holds` alone
   * would keep its backoff entry (and the owner) forever.
   */
  function reconcileOwnerState(intendedOwners) {
    const keep = intendedOwners instanceof Set ? intendedOwners : new Set(intendedOwners || []);
    for (const owner of [...holds.keys()]) {
      if (!keep.has(owner)) releaseOwner(owner);
    }
    for (const owner of [...failures.keys()]) {
      if (!keep.has(owner)) failures.delete(owner);
    }
  }

  /**
   * Is `owner` STILL what a saved tab resolves to, right now? The SAME resolver as capture and plan
   * (so the three can never disagree) — re-read on every call, which is the fence that runs before a
   * dispatch, after the probe and after the fetch: a same-id target switch (A -> B) or a closed tab
   * cannot keep dispatching or holding A.
   */
  function stillIntended(owner) {
    const resolved = resolveSavedOwners();
    if (!resolved.ok) return false; // unreadable intent is never a licence to dial
    return resolved.entries.some((entry) => entry.owner === owner);
  }

  function dueForAttempt(owner) {
    const at = failures.get(owner);
    if (at === undefined) return true;
    return now() - at >= RETRY_BACKOFF_MS;
  }

  /** The value-comparable signature of a plan: a changed intent is what earns another pass. */
  function planSignature(demand) {
    if (!demand || demand.ok !== true) return `!${(demand && demand.code) || 'unknown'}`;
    return `${demand.owners.join(',')}|${(demand.waiting || []).join(',')}`;
  }

  /**
   * ONE capture pass: read the CURRENT saved ids, resolve owners, write the ONE local hint setting,
   * then reconcile against the CURRENT plan (re-read AFTER the write — a stale snapshot must never
   * release a newer hold, or claim a state the write no longer describes). Only ids saved right now
   * are considered; an owner comes from the CURRENT catalog/relay lookup, else from the previous
   * hint for that same saved id; a LOCAL session id is never a remote hint.
   */
  async function runCapturePass() {
    // The resolver already bounds the saved ids, validates the persisted envelope and picks each
    // owner by the CURRENT truth — the same answer plan()/stillIntended() give.
    const resolved = resolveSavedOwners();
    if (!resolved.ok) return { ok: false, code: resolved.code, partial: true };
    const tabs = [];
    const owners = new Set();
    for (const entry of resolved.entries) {
      tabs.push({ id: entry.id, machineInstanceId: entry.owner });
      owners.add(entry.owner);
    }
    const payload = { v: ENVELOPE_VERSION, tabs };
    const payloadJson = encodedJson(payload);
    if (byteLength(payloadJson) > MAX_ENCODED_BYTES) return { ok: false, code: CODES.OVERSIZE, partial: true };
    if (!writeOwnerHints) return { ok: false, code: CODES.WRITE_FAILED, partial: true };
    // ELIDE only when the ACTUAL CURRENT validated persisted envelope is byte-identical to this
    // payload. Never a memo of what this module last wrote: an external writer may have replaced the
    // row with a valid envelope this module never wrote, and that rewrite must happen.
    if (resolved.previous.encoded && resolved.previous.encoded === payloadJson) {
      const current = plan();
      if (!current.ok) return { ok: false, code: current.code, partial: true, count: tabs.length, owners: [...owners] };
      reconcileOwnerState(new Set(current.owners));
      cacheKey = '';
      return { ok: true, count: tabs.length, owners: [...owners] };
    }
    try {
      await writeOwnerHints(payload);
    } catch {
      note('write-failed');
      return { ok: false, code: CODES.WRITE_FAILED, partial: true };
    }
    // The intent may have moved while the write was in flight: reconcile against the CURRENT plan,
    // never the pre-write snapshot — and the plan resolves through the CURRENT catalog mapping first,
    // so an old writer committing its stale envelope can neither drop a newer owner's hold nor make
    // the next pass write the stale owner. A refused post-write read is a TYPED partial and
    // reconciles nothing (the module never guesses that a tab was closed).
    const current = plan();
    if (!current.ok) return { ok: false, code: current.code, partial: true, count: tabs.length, owners: [...owners] };
    reconcileOwnerState(new Set(current.owners));
    cacheKey = '';
    return { ok: true, count: tabs.length, owners: [...owners] };
  }

  /**
   * Capture the saved-tab owner hints. Every concurrent caller shares the ONE `captureInFlight`
   * promise (no waiter list, no per-call promise), so they all see the same final answer. Captures
   * are SERIALIZED (one writer at a time), each pass re-reads the CURRENT state when it runs, and the
   * follow-up count is bounded by MAX_CAPTURE_PASSES — a caller that arrived during a pending write
   * earns at most one bounded follow-up, and a payload identical to what was already written costs no
   * write at all. A state that never settles is reported, never polled.
   */
  function capture() {
    if (captureInFlight) {
      captureDirty = true;
      return captureInFlight; // the SAME promise for every concurrent caller
    }
    // The chain is PUBLISHED before any of its body runs: `Promise.resolve().then(...)` defers the
    // first statement to a microtask, so a writer that re-enters capture() from its OWN synchronous
    // pre-await body sees the in-flight promise and coalesces — never recurses (a host once failed
    // with `RangeError: Maximum call stack size exceeded` from exactly that synchronous re-entry.
    captureInFlight = Promise.resolve().then(async () => {
      try {
        let result = await runCapturePass();
        let passes = 1;
        while (captureDirty && passes < MAX_CAPTURE_PASSES) {
          captureDirty = false;
          result = await runCapturePass();
          passes += 1;
        }
        if (captureDirty) return { ...result, ok: false, code: CODES.PENDING, partial: true };
        return result;
      } catch {
        note('capture-failed');
        return { ok: false, code: CODES.WRITE_FAILED, partial: true };
      } finally {
        captureInFlight = null;
        captureDirty = false;
      }
    });
    return captureInFlight;
  }

  async function restoreOwner(owner) {
    if (!stillIntended(owner)) return { owner, ok: false, code: 'intent_revoked' };
    if (!probeOwner) return { owner, ok: false, code: 'probe_unavailable' };
    let probe = null;
    try {
      probe = await probeOwner(machineRow(owner));
    } catch {
      probe = { ok: false, code: 'probe_failed' };
    }
    if (!probe || probe.ok !== true) {
      note('probe-failed', probe && probe.code);
      failures.set(owner, now());
      releaseOwner(owner); // never retain a hold for a failed owner
      return { owner, ok: false, code: (probe && probe.code) || 'probe_unavailable' };
    }
    // AFTER the probe: a same-id target switch or a closed tab must stop THIS owner here.
    if (!stillIntended(owner)) {
      releaseOwner(owner);
      return { owner, ok: false, code: 'intent_revoked' };
    }
    if (!holdIsLive(owner)) {
      let acquired = null;
      try {
        acquired = acquireLinkPurpose ? acquireLinkPurpose(machineRow(owner)) : null;
      } catch {
        note('link-acquire-failed');
        acquired = null;
      }
      const release = acquired && typeof acquired.release === 'function' ? acquired.release : null;
      if (!release) {
        note('link-unavailable');
        failures.set(owner, now());
        return { owner, ok: false, code: 'link_unavailable' };
      }
      holds.set(owner, release);
    }
    let fetched = null;
    try {
      fetched = fetchCatalog ? await fetchCatalog(owner) : null;
    } catch {
      fetched = { ok: false, code: 'catalog_failed' };
    }
    // AFTER the fetch: a tab removed while the catalog was in flight releases THIS module's hold.
    if (!stillIntended(owner)) {
      releaseOwner(owner);
      return { owner, ok: false, code: 'intent_revoked' };
    }
    if (!fetched || fetched.ok !== true) {
      note('catalog-failed');
      failures.set(owner, now());
      releaseOwner(owner);
      return { owner, ok: false, code: (fetched && fetched.code) || 'catalog_failed' };
    }
    if (!holdIsLive(owner)) {
      failures.set(owner, now());
      return { owner, ok: false, code: 'link_not_live' };
    }
    failures.delete(owner);
    return { owner, ok: true, code: 'ok', rows: Number(fetched.rowCount) || 0 };
  }

  /** Run `worker` over `items` with at most `limit` in flight — a bounded scheduler, never a fan-out. */
  async function runBounded(items, limit, worker) {
    const results = new Array(items.length);
    let next = 0;
    const width = Math.max(1, Math.min(limit, items.length));
    const runners = [];
    for (let i = 0; i < width; i += 1) {
      runners.push((async () => {
        for (;;) {
          const index = next;
          next += 1;
          if (index >= items.length) return;
          results[index] = await worker(items[index]);
        }
      })());
    }
    await Promise.all(runners);
    return results;
  }

  async function runRestorePass(demand) {
    if (!demand.ok) {
      // Unreadable local intent is a NAMED refusal — dispatch nothing, and keep whatever holds we
      // already took (a read fault is not evidence that a tab was closed).
      return { ok: false, code: demand.code, partial: true, owners: [], waiting: [], restored: [], dispatched: 0, cached: false };
    }
    const waiting = demand.waiting || [];
    const key = demand.owners.join('\n');
    // Release ONLY this module's own holds (and its own failure records) for owners the current
    // intent dropped.
    reconcileOwnerState(new Set(demand.owners));
    if (!demand.owners.length && waiting.length) {
      // The demand is real and its grant is on record, but nothing is dialable: a NAMED waiting
      // state with ZERO dials — never a silent empty success, and never a target.
      cacheKey = '';
      return { ok: false, code: CODES.OFFLINE, partial: true, owners: [], waiting, restored: [], dispatched: 0, cached: false };
    }
    if (!demand.owners.length) {
      cacheKey = '';
      return { ok: true, owners: [], waiting: [], restored: [], dispatched: 0, cached: false };
    }
    // A waiting owner is never hidden by the cache: while one exists the pass is never "cached".
    if (!waiting.length && cacheKey && cacheKey === key && demand.owners.every((owner) => holdIsLive(owner))) {
      return { ok: true, owners: demand.owners, waiting: [], restored: demand.owners, dispatched: 0, cached: true };
    }
    // An owner whose own hold is still LIVE is already restored: its link's freshness belongs to the
    // existing control link (reconnect + catalog onLinkReady). Only owners with no live hold — and
    // past their retry backoff — are dispatched, so one failing box can never make the healthy
    // owners re-poll on every list.
    const due = demand.owners.filter((owner) => !holdIsLive(owner) && dueForAttempt(owner));
    await runBounded(due, MAX_ACTIVE_RESTORES, (owner) => restoreOwner(owner));
    // SATISFACTION is read from the CURRENT LIVE holds for the intended owners — never from the
    // number of fresh dispatch results (an owner already holding needs no new result: a capture that
    // cleared the cache must not turn a healthy owner into a failure) and never from `skipped`
    // (which also counts an owner parked in failure backoff, and that owner is NOT satisfied).
    const satisfied = demand.owners.filter((owner) => holdIsLive(owner));
    cacheKey = satisfied.length === demand.owners.length ? key : '';
    return {
      ok: waiting.length === 0 && satisfied.length === demand.owners.length,
      owners: demand.owners,
      waiting,
      restored: satisfied,
      dispatched: due.length,
      skipped: demand.owners.length - due.length,
      cached: false,
    };
  }

  /**
   * Restore demand for the current saved-owner intent. Triggered by a BROWSER's `handleList` ONLY
   * (never a peer/control/viewer catalog request, a role promotion, a whole-roster sweep or a
   * timer). Concurrent calls coalesce onto the ONE in-flight promise CHAIN — and that chain re-runs
   * (bounded, MAX_RESTORE_PASSES) while the CURRENT plan signature keeps changing under it, so a call
   * that arrived while the intent moved is still served without waiting for some third list. A
   * repeated `list` for an unchanged, fully-restored owner set is one pass from the cache: zero
   * network, never an unconditional timer or poll.
   */
  function restore() {
    if (inFlight) return inFlight;
    // Same rule as capture(): the shared chain is published BEFORE its body runs, so a probe that
    // re-enters restore() from its own synchronous pre-await body coalesces instead of recursing.
    const run = Promise.resolve().then(async () => {
      try {
        let result = null;
        // ATTEMPTS are accumulated across passes: a pass that dispatched the old owner and a pass
        // that then dispatched the new one is TWO owner tasks, not one. `dispatched` therefore counts
        // every owner task this call started, while `skipped`/`restored` keep their per-owner
        // meanings (a backoff-parked owner is never "restored" and never counted as an attempt).
        let dispatched = 0;
        for (let pass = 0; pass < MAX_RESTORE_PASSES; pass += 1) {
          const before = plan();
          result = await runRestorePass(before);
          dispatched += Number(result && result.dispatched) || 0;
          const after = plan();
          if (planSignature(before) === planSignature(after)) return { ...result, dispatched };
          if (pass === MAX_RESTORE_PASSES - 1) {
            // Still moving after three sequential passes: a NAMED pending partial, never a poll.
            return { ...result, dispatched, ok: false, code: CODES.PENDING, partial: true };
          }
        }
        return { ...result, dispatched };
      } catch {
        note('restore-failed');
        return { ok: false, code: 'remote_tab_restore_failed', partial: true, owners: [], waiting: [], restored: [], dispatched: 0, cached: false };
      } finally {
        inFlight = null;
      }
    });
    inFlight = run;
    return run;
  }

  return { SETTING_KEY, ENVELOPE_VERSION, capture, restore, plan };
}

module.exports = {
  createRemoteTabInterests,
  // The owner-lookup ORDER the composition root wires (raw current-create entry → catalog getter).
  createMirrorSessionLookup,
  SETTING_KEY,
  ENVELOPE_VERSION,
  MAX_SAVED_IDS,
  MAX_ENCODED_BYTES,
  RETRY_BACKOFF_MS,
  MAX_ACTIVE_RESTORES,
};
