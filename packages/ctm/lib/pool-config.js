'use strict';

// The pool-shared configuration module — the
// per-machine half — the local CAPTURE loop, the peer APPLY path and the
// hub FAN-OUT sweep. EMPTY IS BOTTOM: an empty value never takes a real rev, never travels,
// never applies over a set value, never beats a set value at any rev, and seeds are rev 0
// on EVERY machine (no hub privilege).
//
// This is lib/notify-prefs-pool.js generalized from one key to N. One register row per
// registry key, a hybrid-logical-clock rev, adapters that read/apply/clear the store, a 15 s
// tick that captures store changes into registers, and — on the ONE hub — a sweep that reads every
// member's registers, adopts any that are newer and pushes its own newer ones back (one hop).
//
// CAPTURE. Every machine runs the tick. For each pool key WITHOUT an override, adapter.read() is
// normalized and compared with the register's `store_json` (the value the STORE read back right after
// this machine last wrote or captured it; falling back to `value_json` when it is NULL). A difference
// is a local edit and is written with `rev = hlc.next()`, `origin = self`. Comparing against
// `store_json` — never `value_json` — is what stops a store that reads back a differently-normalized
// value (the delegate GET fills `display`) from being captured as an edit and ping-ponged forever.
// This captures EVERY existing writer (UI, MCP, wizard, direct API) by reading the store, never by
// hooking the writers.
//
// SEED RULE. The FIRST capture writes `rev=0` on EVERY machine — there is no
// hub privilege (three machines answer isHub() true, so the hub-first-capture-at-hlc.next() rule
// is removed; it stamped an empty value at a real rev and let it overwrite real values pool-wide).
// `isHub()` stays only as "do I sweep". A rev-0 seed loses to any real rev (a genuine edit uses
// `hlc.next()`); ties between two rev-0 seeds of SET values break by origin. There is NO exception and
// NO capture ever creates an override (no capture is an exception). When an adopt
// REPLACES a different non-null value this machine held, that value is recorded in `status_detail` as
// `seeded: replaced <old value>`.
//
// EMPTY. A local empty capture is LOCAL-ONLY: when a register already holds a set value, capture
// moves `store_json` only — never `value_json`/`rev`/`origin` — so the sweep never sees (and never
// pushes) the emptiness.
//
// APPLY. Adopting a value runs the store's OWN validating writer (adapters.apply). A 4xx
// refusal is `unservable` with the refusal's own code and the store is CLEARED (the role must read as
// unset, never keep a divergent value); a 5xx / no answer is `pending`, retried next tick (never
// unservable).
//
// ONE HOP, NEVER A LOOP. A member never dials anyone and `applyIncoming` never fans out. Only the
// hub's sweep fans out, and it skips the member it just read (same rev+origin ⇒ not newer).
//
// PARTICIPANT. `participant` defaults true. When false the instance is a NON-PARTICIPANT
// (server/init/09.js passes `participant: !flags.ctmDevInstance()`): `start()` runs no boot tick and
// arms no timer, and `tickLocal()`/`sweepMembers()` return immediately, so a dev instance built from a
// primary snapshot never captures or sweeps the live pool. `snapshot()`/`applyIncoming()` are NOT
// gated here — the route below answers 409 and in-module callers (tests) stay callable.
//
// NO CYCLE, NO TIMER OWNERSHIP. This module requires no db.js (dependency-rules.json's cycleScope
// covers lib/** + db.js) and creates no interval of its own: `db`, `registry`, `adapters`, `forward`
// and both timer functions are injected, which is also what keeps it unit-testable with no server, no
// port and no real timer. tickLocal()/sweepMembers() never throw, and one pass never overlaps the
// next (an in-flight boolean per loop).
//
// DISCOVERY.
// `_runLocalPass` iterates the TRAVEL SET built each tick from `adapters.listCtmSettings()` +
// `adapters.memdaKv.list()` (a family whose list throws contributes nothing that tick and logs once
// per failure streak, `pool_config_discovery_failed`; the v1 rows always run). The registry caps the
// discovered rows and this module logs `pool_config_discovery_cap` once per process. A
// discovered value over 16 KiB is refused at capture (`value_too_large`). `applyIncoming` on a
// discovery instance also accepts a peer's discovered pool key it never listed itself ("shared by
// default"); a v1-shaped instance stays default-deny.

const { createHlc } = require('./pool-config-hlc');
const { normalizeValue, isEmptyValue } = require('./pool-config-adapters');
const { ensurePoolConfigRegistersSchema } = require('./migrations/v79-pool-config-registers');
// Low-connectivity mode: the
// member call's budget and the per-member cadence follow the member's measured link. A dependency leaf
// (env-flags, link-quality, relay-link-state) — no db.js, no cycle.
const lqWiring = require('./link-quality-wiring');
// The process-wide
// shutdown latch. A member sweep that starts after closeDb has no identity to sign with, so it is
// skipped here rather than dialled (the signer would otherwise have no key id).
const { shuttingDown } = require('./shutdown-latch');

// Every register write below is a MAIN-thread statement, so it shares the 0 ms fail-fast CTM write
// lock (db/parts/03-write-lock.js `CTM_SQLITE_WRITE_LOCK_TIMEOUT_MS` default). While the db-owner
// worker holds core.db's write lock for one of its own steps (a checkpoint `pragma` — routine under
// load) the statement is refused with SQLITE_WRITE_LOCK_BUSY BEFORE it runs. That refusal is transient
// and every statement this wraps is replay-safe (a lock-acquisition failure precedes the write, and
// each is an idempotent UPDATE or the INSERT of a row that does not exist yet), so it is replayed
// exactly as lib/api/pool-config.js replays the override writes. Without the replay the boot capture
// drops a declared key for a whole tick — the GET then lists a partial catalog — and a peer's PUT
// answers `write_failed` / `applied: []` for a lock that is about to be free.
const { retryOnWriteLockBusy } = require('@memda/shared/sqlite-write-retry');
// The budget: a hold is short (one db-owner step) but it lands during BOOT, when the whole box is
// writing, so the wait is sized for a real checkpoint rather than for one interactive request (the
// override route's 4 x 50 ms). A free lock costs nothing — the first attempt just succeeds.
const REGISTER_WRITE_RETRY = Object.freeze({ retries: 20, backoffMs: 100 });

// `retryOnWriteLockBusy` replays ONLY the lock-acquisition codes (SQLITE_WRITE_LOCK_BUSY / SQLITE_BUSY /
// SQLITE_LOCKED — see @memda/shared/sqlite-write-retry), and its own header states that a lock-acquisition
// failure precedes the protected write. Every statement routed through it here is therefore replay-safe
// by construction: each is an idempotent UPDATE, or the INSERT of a row that does not exist yet.
function _writeLockSafe(write) {
  return retryOnWriteLockBusy(write, REGISTER_WRITE_RETRY);
}

// The sweep interval. The same 15 s notify-prefs uses (lib/notify-prefs-pool.js:41).
const TICK_MS = 15000;
// A member call is bounded so one sleeping box cannot hold the sweep (lib/notify-prefs-pool.js:48).
const FORWARD_TIMEOUT_MS = 5000;
// The member call's budget shape — FORWARD_TIMEOUT_MS is the floor.
const FORWARD_BUDGET = Object.freeze({ rtts: 4, ceilingMs: 20_000 });
// The peer route the hub's fan-out dials (lib/api/pool-config.js registers it).
const FORWARD_PATH = '/api/pool/config';
// An incoming rev further than a day ahead of this machine's clock is refused (rev_from_future) —
// a skewed or corrupt peer must not pin a key forever.
const FUTURE_SKEW_MS = 86_400_000;
// A register's DB columns in the order the writers bind them; kept beside the SQL so a dropped column
// is a test failure, not a silent drift. Both SELECTs below are composed from this one list, so the
// keyed read can never drift from the full read.
const REGISTER_COLUMNS = 'key, value_json, store_json, rev, origin_instance_id, override, override_json, status, status_code, status_detail, updated_at';
const REGISTER_SELECT = `SELECT ${REGISTER_COLUMNS} FROM pool_config_registers ORDER BY key`;
// ONE key (a PRIMARY KEY lookup: one row), the same columns. `_readOne` uses this instead of re-running
// the whole-table SELECT — a single-register lookup (the sweep's per-register compare, the peer apply
// path) must not cost a full read per register.
const REGISTER_SELECT_ONE = `SELECT ${REGISTER_COLUMNS} FROM pool_config_registers WHERE key = ?`;

// A DISCOVERED value whose
// normalized JSON exceeds this many bytes is refused at capture — recorded on the row as
// `unservable`/`value_too_large` and never written into value_json, so the sweep never carries it.
const MAX_DISCOVERED_VALUE_BYTES = 16384;

// A local pass deletes at most this many non-servable register rows, in ONE transaction,
// so a table left with a large backlog of stale rows drains over a few passes instead of
// holding the tick on one big delete. A row deleted here is only the POOL COPY; the source settings row on
// its own machine is untouched.
const MAX_PRUNE_PER_PASS = 500;

// The cap warning is emitted at most ONCE per process — the discovery pass runs every
// tick, and a pool with more than the cap of discovered keys must not log on each one.
let discoveryCapLogged = false;

// ── Sandbox participation
// ────────────────────────────────────────────────────────────────────────────────────
// A dev instance (CTM_DEV_INSTANCE=1) is a pool non-participant so a snapshot catalog can never
// reach a live peer. There is ONE exception for the two-dev-instance proof: a dev
// instance may join ONLY when CTM_DEV_POOL_SANDBOX is set AND every machine row's dial origin is
// loopback. The two helpers and the guard below are module scope, so both engines (lib/pool-config.js
// and lib/pool-credentials.js, via a function-valued `participant`) and server/init/09.js share ONE
// decision, and it is unit-testable with no server, no port and no env.

// Hostnames that are unambiguously THIS host's loopback. A machine row's dial origin may be a full URL
// (`http://127.0.0.1:4131`), a bare `host[:port]` (`127.0.0.1:3456`, no scheme — NOT a valid URL), or a
// bracketed/bare IPv6 literal. `127.0.0.0/8` is the IPv4 loopback block; `::1` (in any spelling) is
// IPv6 loopback; `localhost`/`*.localhost` resolve to loopback.
const _LOOPBACK_V4_RE = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

// Strip a scheme/port off a raw dial origin, leaving a bare host. A bare `host:port` is NOT parseable by
// `new URL` (it reads `host` as the scheme), so it is handled by hand.
function _bareHost(text) {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)) {
    try { return new URL(text).hostname; } catch { return ''; }
  }
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    return end === -1 ? '' : text.slice(1, end);
  }
  // A bare IPv6 literal has more than one ':'; a `host:port` has exactly one, with a numeric tail.
  const colon = text.lastIndexOf(':');
  if (colon !== -1 && text.indexOf(':') === colon && /^\d+$/.test(text.slice(colon + 1))) {
    return text.slice(0, colon);
  }
  return text;
}

function _hostIsLoopback(host) {
  const h = String(host == null ? '' : host).replace(/^\[|\]$/g, '').toLowerCase();
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (_LOOPBACK_V4_RE.test(h)) return true;
  // IPv6: canonicalise through URL (`::1` and `0:0:0:0:0:0:0:1` both read back as `[::1]`).
  try { return new URL(`http://[${h}]/`).hostname === '[::1]'; } catch { return false; }
}

/** True when `raw` is a loopback dial origin (127.0.0.0/8, ::1, localhost, *.localhost). */
function isLoopbackOrigin(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return false;
  return _hostIsLoopback(_bareHost(text));
}

// Every dial origin a machine row carries: the pinned `url`, a bare `origin`, and the `urls` /
// `dialUrls` lists. `S.reach.viewFields` overlays `url`/`urls` on a live row, so this reads the same
// addresses the forward would dial.
function rowOrigins(row) {
  if (!row || typeof row !== 'object') return [];
  const out = [];
  if (typeof row.url === 'string' && row.url) out.push(row.url);
  if (typeof row.origin === 'string' && row.origin) out.push(row.origin);
  for (const key of ['urls', 'dialUrls', 'dial_urls']) {
    const list = row[key];
    if (Array.isArray(list)) for (const url of list) if (typeof url === 'string' && url) out.push(url);
  }
  return out;
}

/**
 * True only when EVERY machine row is provably loopback. A row that carries no readable dial
 * origin is NOT provably loopback (fail closed — the guard must never mistake an unreadable address
 * for a safe one). An empty list is loopback (a --fresh dev instance has no rows until it pairs).
 */
function allRowsLoopback(rows) {
  const list = Array.isArray(rows) ? rows : [];
  for (const row of list) {
    const origins = rowOrigins(row);
    if (origins.length === 0) return false; // no provable origin → refuse
    for (const origin of origins) if (!isLoopbackOrigin(origin)) return false;
  }
  return true;
}

/**
 * The two-engine participation guard. Returns `{ isParticipant }`; `isParticipant()` is
 * RE-EVALUATED on every call (each tick/sweep and each route read), so a non-loopback row added later
 * also drops participation. Once refused it is STICKY for the process: a dev instance never re-joins a
 * pool after it has seen a non-loopback row, and `pool_sandbox_refused` is logged exactly ONCE.
 *
 *   - not a dev instance         → participant (unchanged for a real instance)
 *   - dev, sandbox off           → non-participant (today's default)
 *   - dev, sandbox on, loopback  → participant
 *   - dev, sandbox on, non-loop  → non-participant + one `pool_sandbox_refused` log line
 */
function createPoolSandboxGuard({ devInstance = false, sandbox = false, machineRows = () => [], log = console, now = () => Date.now() } = {}) {
  let refused = false;
  let logged = false;
  function isParticipant() {
    if (!devInstance) return true;
    if (refused) return false;
    if (!sandbox) return false;
    let rows = [];
    try { rows = machineRows(); } catch { rows = []; /* expected: a catalog that cannot answer reads as no rows */ }
    if (allRowsLoopback(rows)) return true;
    refused = true;
    if (!logged) {
      logged = true;
      try {
        log.warn(`[pool-config] pool_sandbox_refused: a dev sandbox pool is refused — a machine row's dial origin is not loopback (at ${now()})`);
      } catch { /* expected: a throwing injected log must not change the verdict */ }
    }
    return false;
  }
  return { isParticipant };
}

// Collapse the `participant` option — a boolean (legacy) or a FUNCTION (the sandbox guard,
// re-evaluated on every call) — to a boolean predicate. A throwing predicate reads as "not a
// participant" (fail closed: a pool loop must never run on an unreadable verdict). Module scope on
// purpose: both engines share the shape and `createPoolConfig` is at its own-line budget.
function _makeParticipantGate(participant) {
  return () => {
    if (typeof participant === 'function') {
      try { return participant() === true; } catch { return false; /* expected: fail closed */ }
    }
    return participant !== false;
  };
}

// The credential engine's per-machine LOCAL capture rides THIS 15 s tick. Best-effort:
// an injected engine with no `tickLocal`, or one that throws, never fails the config pass (`capture()`
// re-checks participation internally, so a non-participant is already a no-op). Module scope on purpose:
// `createPoolConfig` is at its own-line budget; `noteError` is injected so this stays self-contained.
async function _tickCredentialsLocally(credentials, noteError) {
  if (!credentials || typeof credentials.tickLocal !== 'function') return;
  try {
    await credentials.tickLocal();
  } catch (error) {
    noteError('__credentials_tick__', error);
  }
}

// A module-shaped error carrying the `code`/`status`/`upstreamCode` the route and the tests read. Module
// scope on purpose (see above).
function _err(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  for (const [name, value] of Object.entries(extra)) error[name] = value;
  return error;
}

// ── v2 discovery helpers ──────────────────────────────────────────────────────────────────────
// Module scope on purpose: each takes exactly the per-instance deps it needs, so the capture loop's
// `createPoolConfig` body stays under the repo's function-size budget (tools/file-size-lint.js).

// Does an instance run discovery? It is the presence of the discovery face on its adapters — the
// bundle createAdapters() returns in production. A v1-shaped test double (just read/apply/clear) is
// not a discovery instance, so it stays default-deny on adopting a key it never listed.
function _discoveryEnabled(adapters) {
  return typeof adapters.listCtmSettings === 'function'
    || !!(adapters.memdaKv && typeof adapters.memdaKv.list === 'function');
}

// The ONE serve/sweep/prune predicate. It lives in the PURE registry leaf (no db,
// no server, no timer), which this module requires lazily so a registry that somehow cannot load reads
// as "nothing is servable" rather than throwing a tick or a snapshot. Memoized after the first call.
let _servablePredicate = null;
let _servablePredicateUnavailable = false;
function _isServableRegisterKey(key) {
  if (!_servablePredicate) {
    try { _servablePredicate = require('./pool-config-registry').isServableRegisterKey; }
    catch { // expected: no registry → serve nothing, and the prune refuses to run (never delete on unknown)
      _servablePredicateUnavailable = true;
      _servablePredicate = () => false;
    }
  }
  return _servablePredicate(key);
}

// Delete the local register rows whose key fails isServableRegisterKey. `rows` is the pass's own
// read of the table; a row captured AFTER that read is not considered until the next pass, so a stale
// row is deleted at most one pass after it is first seen. Only the pool copy is removed — the source
// settings row on its own machine is untouched. Module-scope (not nested in createPoolConfig) so the
// factory's own-line budget does not carry it; `deps` = { handle, noteError, now, log }.
function _pruneNonServableRows(rows, deps) {
  // Fail safe: when the registry could not load, "not servable" means "unknown", never "delete".
  _isServableRegisterKey('');
  if (_servablePredicateUnavailable) return 0;
  const doomed = [];
  for (const row of rows.values()) {
    if (doomed.length >= MAX_PRUNE_PER_PASS) break;
    if (_isServableRegisterKey(row.key)) continue;
    doomed.push(row.key);
  }
  if (doomed.length === 0) return 0;
  try {
    const handle = deps.handle();
    const del = handle.prepare('DELETE FROM pool_config_registers WHERE key = ?');
    const runAll = () => { for (const key of doomed) del.run(key); };
    if (typeof handle.transaction === 'function') handle.transaction(runAll)();
    else runAll();
  } catch (error) {
    deps.noteError('__prune__', error); // a prune failure never fails the tick
    return 0;
  }
  try {
    deps.log.info(`[pool-config] pool_config_pruned_non_servable: ${doomed.length} row(s) deleted (at ${deps.now()})`);
  } catch {
    // expected: a throwing injected log must not fail the tick
  }
  return doomed.length;
}

// The v1 static rows, synchronously — what a non-discovery instance iterates (and the discovery pass's
// fallback). Kept sync so a v1-shaped pool's boot tick reads its stores synchronously.
function _staticKeys(registry) {
  try {
    const rows = registry.poolKeys();
    return Array.isArray(rows) ? rows : [];
  } catch {
    return []; // expected: a registry that cannot answer yields no keys this tick
  }
}

// One line per family per failure STREAK — a store that stays down logs once, not once per tick.
function _noteDiscovery({ state, log, now }, family, error) {
  if (!error) {
    if (state.delete(family)) {
      try {
        log.info(`[pool-config] pool_config_discovery_recovered ${family} (at ${now()})`);
      } catch {
        // expected: a throwing injected log must not fail the tick
      }
    }
    return;
  }
  const message = (error && (error.message || String(error))) || 'failed';
  if (state.get(family) === message) return;
  state.set(family, message);
  try {
    log.warn(`[pool-config] pool_config_discovery_failed ${family}: ${message} (at ${now()})`);
  } catch {
    // expected: a throwing injected log must not fail the tick
  }
}

// The two read-only discovery listings, one per store. A family whose list throws contributes no
// discovered keys THIS tick (the v1 rows still run) and logs one line per failure streak.
async function _discoverKeys(deps) {
  const { adapters } = deps;
  const ctmSettings = [];
  const memdaKv = [];
  if (typeof adapters.listCtmSettings === 'function') {
    try {
      const keys = await adapters.listCtmSettings();
      if (Array.isArray(keys)) for (const key of keys) ctmSettings.push(key);
      _noteDiscovery(deps, 'ctm', null);
    } catch (error) {
      _noteDiscovery(deps, 'ctm', error);
    }
  }
  if (adapters.memdaKv && typeof adapters.memdaKv.list === 'function') {
    try {
      const listed = await adapters.memdaKv.list();
      const keys = Array.isArray(listed) ? listed : (listed && Array.isArray(listed.keys) ? listed.keys : []);
      for (const key of keys) memdaKv.push(key);
      _noteDiscovery(deps, 'memdaKv', null);
    } catch (error) {
      _noteDiscovery(deps, 'memdaKv', error);
    }
  }
  return { ctmSettings, memdaKv };
}

// The travel set for this tick: the v1 rows plus every discovered pool key, via the registry's
// travelSet(). Falls back to the static v1 rows when discovery or the registry is unavailable, so the
// capture pass always has something to iterate.
async function _travelEntries(deps) {
  const { registry, log, now, noteError } = deps;
  const discovered = await _discoverKeys(deps);
  let result = null;
  try {
    if (typeof registry.travelSet === 'function') result = registry.travelSet({ discovered });
  } catch (error) {
    noteError('__discovery__', error);
    result = null;
  }
  if (result && result.capped && !discoveryCapLogged) {
    discoveryCapLogged = true; // once per process
    const cap = (registry && registry.MAX_DISCOVERED_KEYS) || 'the cap';
    try {
      log.warn(`[pool-config] pool_config_discovery_cap: more than ${cap} discovered pool keys; the extras are skipped (at ${now()})`);
    } catch {
      // expected: a throwing injected log must not fail the tick
    }
  }
  if (result && Array.isArray(result.rows) && result.rows.length > 0) return result.rows;
  return _staticKeys(registry);
}

// The map key for a member row: its instance id, falling back to the URL for a row the registry has
// not named yet (the sweep's answer is keyed by "which member", not by "which row object").
function _memberKey(machine) {
  const id = machine && (machine.instanceId || machine.instance_id);
  if (id) return String(id);
  const url = machine && machine.url;
  return url ? String(url) : 'unknown';
}

function _displayNameOf(machine) {
  const name = machine && (machine.displayName || machine.display_name);
  return name ? String(name) : '';
}

// The credential half of one hub-sweep member. The engine dials the member's own
// /api/pool/credentials peer route, adopts its originated envelopes and pushes the hub's, filling a
// missing wrap from a holder. Best-effort: a failure is recorded on the member status, never thrown.
async function _sweepMemberCredentials(credentials, machine, { forward, forwardTimeoutMs, noteStatus }) {
  if (!credentials || typeof credentials.sweepMember !== 'function') return;
  try {
    await credentials.sweepMember(machine, { forward, forwardTimeoutMs });
  } catch (error) {
    noteStatus(_memberKey(machine), `error:${(error && (error.code || error.message)) || 'credentials_failed'}`);
  }
}

// The hub's view of one member after a sweep — the shape stored in `memberViews`.
function _memberViewFor(machine, key, { reachable, readAt, registers }) {
  return {
    instanceId: (machine && (machine.instanceId || machine.instance_id)) || null,
    displayName: _displayNameOf(machine),
    reachable,
    readAt,
    registers,
    roleServing: [],
  };
}

// The stored JSON string as a value, or null for "unset"/"never written".
function _jsonOrNull(valueJson) {
  return valueJson == null ? null : JSON.parse(valueJson);
}

// A member push is packed by measured bytes, not by row count. The
// receiver's own cap is lib/api/pool-config.js MAX_BODY_BYTES (64 KiB); 48 KiB leaves 16 KiB of
// JSON-escaping headroom; this is PUSH_BATCH_MAX_BYTES. One register is
// ≤ 16 KiB (MAX_DISCOVERED_VALUE_BYTES), so the over-bound branch in `_pushBatches` is
// defensive only.
const PUSH_BATCH_MAX_BYTES = 48 * 1024;

// The body envelope around the joined, already-serialized registers. `JSON.stringify({registers: batch})`
// is exactly PREFIX + batch.map(JSON.stringify).join(',') + SUFFIX, so the size can be tracked
// arithmetically instead of re-stringifying the growing batch for every register (which is O(n²) bytes:
// re-serializing the whole registry on the main thread every 15 s sweep).
const PUSH_ENVELOPE_PREFIX = '{"registers":[';
const PUSH_ENVELOPE_SUFFIX = ']}';
const PUSH_ENVELOPE_BYTES = Buffer.byteLength(PUSH_ENVELOPE_PREFIX, 'utf8') + Buffer.byteLength(PUSH_ENVELOPE_SUFFIX, 'utf8');

/**
 * Pack the push set into serialized PUT bodies, `JSON.stringify({ registers: batch })`, each ≤
 * PUSH_BATCH_MAX_BYTES measured with `Buffer.byteLength(..., 'utf8')`. Registers stay in `toPush`
 * order and each appears exactly once. A single register whose envelope alone exceeds the bound is
 * sent alone (never dropped, never split). Each register is serialized ONCE; the running body size is
 * kept by arithmetic (envelope + each register's byte length + one comma between registers).
 */
function _pushBatches(toPush) {
  const bodies = [];
  let parts = [];
  let bytes = PUSH_ENVELOPE_BYTES;
  for (const reg of toPush) {
    const serialized = JSON.stringify(reg);
    const regBytes = Buffer.byteLength(serialized, 'utf8');
    // A batch with no comma yet is `ENVELOPE + reg`; after one part each further register adds `,reg`.
    if (parts.length > 0 && bytes + 1 + regBytes > PUSH_BATCH_MAX_BYTES) {
      bodies.push(PUSH_ENVELOPE_PREFIX + parts.join(',') + PUSH_ENVELOPE_SUFFIX);
      parts = [];
      bytes = PUSH_ENVELOPE_BYTES;
    }
    bytes += regBytes + (parts.length > 0 ? 1 : 0);
    parts.push(serialized);
  }
  if (parts.length > 0) bodies.push(PUSH_ENVELOPE_PREFIX + parts.join(',') + PUSH_ENVELOPE_SUFFIX);
  return bodies;
}

// Section 5: ONE sweep's shared view of the hub's own registers — read ONCE for the whole
// sweep (keyed by register key) instead of once per member per register, with each row's value_json
// parsed once (`value`). Module scope on purpose: it keeps `createPoolConfig`'s body under the repo's
// function-size budget (tools/file-size-lint.js). `readAll`/`readOne`/`jsonOrNull` are injected so the
// view is a plain value here and the pool's own readers stay in `createPoolConfig`.
//
// `refresh(key)` folds a row the sweep just WROTE back into the shared Map — the only re-read a sweep
// does beyond its single full read. It is what keeps the one-hop fan-out intact: a later member
// must be served a value an earlier member supplied in the SAME sweep, so the rows this
// sweep changes are re-read (keyed, one row) exactly as they change.
//
// FAILURE SEMANTICS (unchanged from the pre-change code): when the full read throws, `rows()` rethrows
// rather than degrading to an empty view — an empty view would let the sweep push or adopt against a
// table the hub could not read. The throw reaches `sweepMembers`' per-member try/catch, which records
// `error:sweep_failed` and pushes nothing (0 PUTs), exactly as the per-member `_readAll()` did. The
// failure is CACHED for the sweep, so a later member rethrows the same error without a second read.
function createSweepView(readAll, readOne, jsonOrNull) {
  let hubRows = null;
  let read = false;
  let failure = null;
  const parsedValues = new WeakMap();
  return {
    rows: () => {
      if (failure) throw failure;
      if (!read) {
        try {
          hubRows = readAll();
        } catch (error) {
          failure = error; // expected: an unreadable store surfaces as sweep_failed, never an empty view
          throw error;
        }
        read = true;
      }
      return hubRows;
    },
    value: (row) => {
      let parsed = parsedValues.get(row);
      if (parsed === undefined) {
        parsed = jsonOrNull(row.value_json);
        parsedValues.set(row, parsed);
      }
      return parsed;
    },
    refresh: (key) => {
      const row = readOne(key);
      if (row) hubRows.set(key, row);
      else hubRows.delete(key);
    },
  };
}

/**
 * Fold one member GET through its validator. A 304 becomes the held 200 (502 when
 * nothing is held — a 304 we never asked for); a 200 with an ETag is remembered; anything else forgets.
 */
function _revalidated(validators, key, held, response, noteValidator) {
  if (response.ok && Number(response.status) === 304) {
    return held ? { ...response, status: 200, text: held.text } : { ...response, status: 502 };
  }
  const ok200 = Boolean(response.ok) && Number(response.status) === 200;
  const etag = ok200 && typeof response.etag === 'string' ? response.etag : '';
  if (etag) validators.set(key, { etag, text: String(response.text || '') });
  else validators.delete(key);
  // A 200 with no validator reaches `_noteValidator`, which logs once per transition, never per tick.
  if (ok200 && typeof noteValidator === 'function') noteValidator(key, Boolean(etag));
  return response;
}

// The handle a pool-config read/write must use, WITH the register table ensured on it, memoized per
// HANDLE (not one process-wide boolean): a domain split flips dbFor('pool_config_registers') to its own
// file (core.db), and a table ensured only on the pre-flip file was the intermittent
// `no such table: pool_config_registers` 500 on PUT /api/pool/config.
function ensureRegistersOn(memo, handle) {
  if (memo.handle !== handle) {
    ensurePoolConfigRegistersSchema({ getDb: () => handle });
    memo.handle = handle;
  }
  return handle;
}

// Is `rev`/`originInstanceId`
// newer than the local `existing` register? EMPTY IS BOTTOM at ANY rev — a SET incoming beats an
// empty local register whatever the revs (this is what repairs the poisoned ones), an EMPTY incoming
// never beats a SET local one, and with no local row only a SET incoming is newer. Otherwise the
// rev / origin-string rule is unchanged. `existing` is a register ROW (`value_json`) or a member
// REGISTER (`value`), so read the value column either way; `incomingValueJson` may be raw or JSON.
function _isNewer(rev, originInstanceId, existing, incomingValueJson) {
  const incomingEmpty = isEmptyValue(incomingValueJson);
  if (!existing) return !incomingEmpty;
  const existingValue = existing.value_json !== undefined ? existing.value_json : existing.value;
  const existingEmpty = isEmptyValue(existingValue);
  if (!incomingEmpty && existingEmpty) return true;
  if (incomingEmpty && !existingEmpty) return false;
  const localRev = Number(existing.rev) || 0;
  if (rev > localRev) return true;
  if (rev === localRev) {
    return String(originInstanceId == null ? '' : originInstanceId)
      > String(existing.origin_instance_id == null ? '' : existing.origin_instance_id);
  }
  return false;
}

// The register row helpers — the three readers and the seven one-statement
// writers over the authoritative core-db handle. They live at module scope (not inside
// createPoolConfig) so that factory stays under the function-size ceiling. `getHandle` is the
// caller's `_handle()` — it ensures the table on whichever handle is authoritative RIGHT NOW —
// and `selfInstanceId` is the local origin stamped on an override row. Pure over their inputs:
// no loop state, no timers.
function _createRegisterRows({ getHandle, registry, adapters, selfInstanceId }) {
  function _readAll() {
    const rows = getHandle().prepare(REGISTER_SELECT).all() || [];
    const byKey = new Map();
    for (const row of rows) byKey.set(row.key, row);
    return byKey;
  }

  function _readOne(key) {
    try {
      // A KEYED read: one indexed row, never the whole table. Before this it re-ran `_readAll` for every
      // single-register lookup — the sweep compared each member register against a fresh full-table read
      // (~4% of the primary's main thread; see sweepMembers, which now reads the table once per sweep).
      return getHandle().prepare(REGISTER_SELECT_ONE).get(key) || null;
    } catch {
      return null; // expected: an unreadable store reads as "no local register yet"
    }
  }

  // The registry entry for a key, or null when the key is not a pool key. A registry that cannot
  // answer reads as "unknown key", never a thrown call. On a
  // discovery instance a peer may push a DISCOVERED pool key this machine has not listed locally yet,
  // so a key whose spelling resolves to a pool-scoped discovery adapter is accepted — but only when
  // this instance carries that family's discovery adapter (it must be able to read the key back).
  function _entryByKey(key) {
    try {
      const staticEntry = registry.poolKeys().find((entry) => entry && entry.key === key) || null;
      if (staticEntry) return staticEntry;
      if (!_discoveryEnabled(adapters)) return null;
      const entry = typeof registry.travellingEntry === 'function' ? registry.travellingEntry(key) : null;
      if (!entry) return null;
      if (entry.adapter === 'memdaKv') {
        return adapters.memdaKv && typeof adapters.memdaKv.list === 'function' ? entry : null;
      }
      return typeof adapters.listCtmSettings === 'function' ? entry : null;
    } catch {
      return null;
    }
  }

  function _insertRegister({ key, valueJson, storeJson, rev, originInstanceId }) {
    getHandle().prepare(
      `INSERT INTO pool_config_registers (key, value_json, store_json, rev, origin_instance_id, override, status, status_code, status_detail, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, 'served', '', '', datetime('now'))`
    ).run(key, valueJson, storeJson, rev, originInstanceId);
  }

  // A local edit: value, store baseline, a fresh rev, self origin, served, no code/detail.
  function _updateCaptured({ key, valueJson, storeJson, rev, originInstanceId }) {
    getHandle().prepare(
      `UPDATE pool_config_registers
         SET value_json = ?, store_json = ?, rev = ?, origin_instance_id = ?, status = 'served', status_code = '', status_detail = '', updated_at = datetime('now')
       WHERE key = ?`
    ).run(valueJson, storeJson, rev, originInstanceId, key);
  }

  // An adopted value: recorded as `pending` until section 4's apply resolves it. `store_json`
  // is left untouched here — the apply sets it from the store read-back.
  function _writeIncoming({ key, valueJson, rev, originInstanceId, existing }) {
    if (existing) {
      getHandle().prepare(
        `UPDATE pool_config_registers
           SET value_json = ?, rev = ?, origin_instance_id = ?, status = 'pending', status_code = '', status_detail = '', updated_at = datetime('now')
         WHERE key = ?`
      ).run(valueJson, rev, originInstanceId, key);
      return;
    }
    getHandle().prepare(
      `INSERT INTO pool_config_registers (key, value_json, store_json, rev, origin_instance_id, override, status, status_code, status_detail, updated_at)
       VALUES (?, ?, NULL, ?, ?, 0, 'pending', '', '', datetime('now'))`
    ).run(key, valueJson, rev, originInstanceId);
  }

  // A NO-OP status/store write must not touch the row, so `updated_at` means "last real change".
  function _updateStatus({ key, status, statusCode = '', statusDetail = '' }) {
    getHandle().prepare(
      `UPDATE pool_config_registers SET status = ?, status_code = ?, status_detail = ?, updated_at = datetime('now')
       WHERE key = ? AND (status IS NOT ? OR status_code IS NOT ? OR status_detail IS NOT ?)`
    ).run(status, statusCode, statusDetail, key, status, statusCode, statusDetail);
  }

  function _updateStoreJson({ key, storeJson }) {
    getHandle().prepare(
      `UPDATE pool_config_registers SET store_json = ?, updated_at = datetime('now') WHERE key = ? AND store_json IS NOT ?`
    ).run(storeJson, key, storeJson);
  }

  // The owner's per-machine override row. On a fresh key the row is inserted with the pool
  // columns EMPTY (value_json NULL, rev 0, origin = self) — an override is the machine's own value,
  // never a pool value. On an existing row only the override columns, the store read-back and the
  // status move; value_json/rev/origin_instance_id are the pool's and are left exactly as they are.
  function _upsertOverride({ key, overrideJson, storeJson }) {
    getHandle().prepare(
      `INSERT INTO pool_config_registers (key, value_json, store_json, rev, origin_instance_id, override, override_json, status, status_code, status_detail, updated_at)
       VALUES (?, NULL, ?, 0, ?, 1, ?, 'override', '', '', datetime('now'))
       ON CONFLICT(key) DO UPDATE SET
         override = 1,
         override_json = excluded.override_json,
         store_json = excluded.store_json,
         status = 'override',
         status_code = '',
         status_detail = '',
         updated_at = datetime('now')
       WHERE override IS NOT 1 OR override_json IS NOT excluded.override_json OR store_json IS NOT excluded.store_json
          OR status IS NOT 'override' OR status_code IS NOT '' OR status_detail IS NOT ''`
    ).run(key, storeJson, selfInstanceId, overrideJson);
  }

  function _clearOverrideRow(key) {
    getHandle().prepare(
      `UPDATE pool_config_registers SET override = 0, override_json = NULL, updated_at = datetime('now') WHERE key = ?`
    ).run(key);
  }
  return {
    _readAll, _readOne, _entryByKey, _insertRegister, _updateCaptured, _writeIncoming,
    _updateStatus, _updateStoreJson, _upsertOverride, _clearOverrideRow,
  };
}

function createPoolConfig({
  db,
  registry,
  adapters,
  selfInstanceId,
  machineRows,
  forward,
  credentials = null, // Engine (lib/pool-credentials.js), injected by server/init/09.js
  now = () => Date.now(),
  // No raw setInterval default: production injects the named-interval registry (server/init/09.js),
  // tests inject fakes; with no timer function the pool runs no tick (stabilization-lint surface).
  setIntervalFn = null,
  clearIntervalFn = null,
  tickMs = TICK_MS,
  forwardTimeoutMs = FORWARD_TIMEOUT_MS,
  participant = true,
  log = console,
} = {}) {
  let timer = null;
  const schemaMemo = { handle: null, repaired: false }; // the handle the table was last ensured on (ensureRegistersOn)
  // An in-flight boolean per loop; a firing that lands while a pass is still running is skipped.
  let localInFlight = false;
  let sweepInFlight = false;
  let passInFlight = false;
  const hlc = createHlc({ now });
  const _isParticipant = _makeParticipantGate(participant); // Bool or guard fn
  // One line per key per ERROR TRANSITION, never one per tick — a store that stays
  // down for hours logs once, not 240 times.
  const lastError = new Map();
  // Per member, the last 200 body + ETag (`_revalidated`) and the last sweep time.
  const memberValidators = new Map(); // member key -> { etag, text }
  const memberSweptAt = new Map(); // member key -> epoch ms
  // The same once-per-transition posture for the member fan-out (lib/notify-prefs-pool.js:124).
  const lastMemberStatus = new Map();
  // Bounded like `_logOriginVerdictChange` — one line per validator-presence TRANSITION, not per tick.
  const validatorMissing = new Set(); // member key -> logged a 200 that carried no validator
  function _noteValidator(key, present) {
    if (present) { validatorMissing.delete(key); return; }
    if (validatorMissing.has(key)) return;
    validatorMissing.add(key);
    try { log.warn(`[pool-config] validator missing machine=${key} status=200`); } catch { /* expected: a logging fault never breaks the sweep */ }
  }
  // One line per discovery family per failure STREAK — a store that stays down logs
  // once, not once per tick.
  const discoveryError = new Map();
  // The hub holds the LAST read per member in memory; a member it could not reach keeps its
  // previous view with `readAt` unchanged and `reachable:false`.
  const memberViews = new Map();

  // The core-db handle the registers live on. In production `db` is S.dbModule (dbFor/getDb); a unit
  // test may pass a raw better-sqlite3 handle (it exposes `prepare`). Fail-loud on none: a capture
  // loop with no store must never look like "nothing changed".
  function _resolveHandle() {
    if (db && typeof db.prepare === 'function') return db;
    if (db && typeof db.dbFor === 'function') return db.dbFor('pool_config_registers');
    if (db && typeof db.getDb === 'function') return db.getDb();
    throw new Error('pool-config: no database handle');
  }

  function _handle() { return ensureRegistersOn(schemaMemo, _resolveHandle()); }
  function _ensureSchema() {
    _handle(); // creates the table on whichever handle is authoritative RIGHT NOW
    // The schema repair runs once per process
    if (schemaMemo.repaired) return;
    schemaMemo.repaired = true;
    // The once-per-process boot repair — a `''` settings row left by the earlier clear path
    // reads as "no value" now, so delete it (the adapter walks the registry's own pool keys).
    // The first _ensureSchema of a process can be a request (a box's first GET /api/pool/config after a
    // restart), so the sweep runs outside the request zone: the response never depends on it -- a `''` row
    // already reads as "no value" -- and inside the zone the guard throws on its main-DB settings reads.
    try {
      if (typeof adapters.repairEmptyRows === 'function') {
        require('./main-db-census').runOutsideRequestZone(() => adapters.repairEmptyRows());
      }
    } catch (error) {
      _noteError('repairEmptyRows', error); // a boot repair failure never fails a tick
    }
  }

  function isHub() {
    try {
      const rows = machineRows();
      return Array.isArray(rows) && rows.length > 0;
    } catch {
      return false; // expected: a catalog that cannot answer is "not the hub", never a thrown tick
    }
  }

  // The enabled, non-reach member rows the hub fans out to. A `transport:'reach'` row is a reach link
  // (the route is not reach-tagged), so dialling it would be a guaranteed refusal — skip it, exactly
  // as the notify-prefs sweep does.
  function _members() {
    let listed;
    try {
      listed = machineRows();
    } catch {
      return []; // expected: a catalog that cannot answer is "no members", never a thrown sweep
    }
    if (!Array.isArray(listed)) return [];
    return listed.filter((machine) => machine && machine.enabled !== false && machine.transport !== 'reach');
  }

  function _noteError(key, error) {
    const message = (error && (error.message || String(error))) || 'failed';
    if (lastError.get(key) === message) return;
    lastError.set(key, message);
    try {
      log.warn(`[pool-config] ${key} capture failed: ${message} (at ${now()})`);
    } catch {
      // expected: an injected log that throws must not fail the tick (never throw past here)
    }
  }

  function _noteRecovered(key) {
    if (lastError.delete(key)) {
      try {
        log.info(`[pool-config] ${key} capture recovered (at ${now()})`);
      } catch {
        // expected: a throwing injected log must not fail the tick
      }
    }
  }

  function _noteMemberStatus(key, status) {
    const previous = lastMemberStatus.get(key);
    lastMemberStatus.set(key, status);
    if (!String(status).startsWith('error:') || status === previous) return;
    try {
      log.warn(`[pool-config] member ${key} ${status} (at ${now()})`);
    } catch {
      // expected: an injected log that throws must not fail the sweep (never throw past here)
    }
  }

  // The register row helpers (three readers + seven writers) over the authoritative core-db
  // handle; defined at module scope (_createRegisterRows, above) so this factory stays under the
  // function-size ceiling. `_handle` ensures the table on whichever handle is authoritative RIGHT
  // NOW; `selfInstanceId` is the local origin stamped on an override row.
  const {
    _readAll, _readOne, _entryByKey, _insertRegister, _updateCaptured, _writeIncoming,
    _updateStatus, _updateStoreJson, _upsertOverride, _clearOverrideRow,
  } = _createRegisterRows({ getHandle: _handle, registry, adapters, selfInstanceId });

  // The OWNER sets a value on THIS machine. The store's own validating writer runs first
  // (adapters.apply, or adapters.clear for null), so an unservable value is refused here and never
  // becomes an override. A 4xx refusal is `override_refused` (the writer's own code rides along); any
  // other throw is `override_apply_failed`. The register is unchanged in both failure cases — the row
  // write only happens after the writer accepted. An override never travels to another machine.
  //
  // Registry `override: false`: a key whose registry entry carries `override === false` is
  // OWNER-WRITTEN — its one writer is the owner's own route, so the generic override route is refused
  // HERE, before the adapter runs, with `override_refused`/`owner_written`. This is what keeps
  // `PUT /api/pool/config/pool.plugins.expected/override` a 422 without making the ADAPTER
  // refuse the ordinary replicated apply (which would leave every peer's store empty).
  async function setOverride(key, value) {
    const entry = _entryByKey(key);
    if (!entry) throw _err('unknown_key', `pool-config: unknown pool key ${key}`);
    if (entry.override === false) {
      throw _err('override_refused', `pool-config: ${key} is owner-written and is never overridden`, { status: 422, upstreamCode: 'owner_written' });
    }
    try {
      await _writeLockSafe(() => (value === null ? adapters.clear(entry) : adapters.apply(entry, value)));
    } catch (error) {
      const status = Number(error && error.status);
      if (Number.isInteger(status) && status >= 400 && status <= 499) {
        const upstreamCode = (error.upstream && (error.upstream.code || error.upstream.error)) || error.status;
        throw _err('override_refused', `pool-config: the store refused the override for ${key}`, { status: 422, upstreamCode });
      }
      throw _err('override_apply_failed', `pool-config: the store could not apply the override for ${key}`, { status: 503 });
    }
    const overrideJson = normalizeValue(value);
    const read = await _readStore(entry);
    const storeJson = read === undefined ? overrideJson : normalizeValue(read);
    _upsertOverride({
      key,
      overrideJson: overrideJson === undefined ? null : overrideJson,
      storeJson: storeJson === undefined ? null : storeJson,
    });
    return _toRegister(_readOne(key));
  }

  // Clearing the override re-applies the CURRENT pool value on the SAME call by
  // running the ordinary `_applyEntry` — which sets served/unservable/pending and the store read-back.
  // Idempotent: a row with no override (or no row at all) is returned untouched.
  //
  // No `entry.override === false` guard is needed here. Clearing only writes when the row is
  // ALREADY overridden (`Number(existing.override) === 1`), and `setOverride` above refuses to create
  // such a row for an owner-written key — so this path is a no-op for `pool.plugins.expected` and the
  // ordinary `_applyEntry` it would run never fires for it.
  async function clearOverride(key) {
    const entry = _entryByKey(key);
    if (!entry) throw _err('unknown_key', `pool-config: unknown pool key ${key}`);
    const existing = _readOne(key);
    if (!existing || Number(existing.override) !== 1) {
      return existing ? _toRegister(existing) : null; // idempotent: nothing is overridden
    }
    _clearOverrideRow(key);
    await _applyEntry(entry, _jsonOrNull(existing.value_json));
    return _toRegister(_readOne(key));
  }

  async function _readStore(entry) {
    try {
      return await adapters.read(entry);
    } catch {
      return undefined; // expected: a store that cannot be read is "unknown", never a thrown pass
    }
  }

  async function _clearStore(entry) {
    try {
      await _writeLockSafe(() => adapters.clear(entry));
    } catch (error) {
      _noteError(`${entry.key}:clear`, error); // A clear failure is logged once, never thrown
    }
  }

  // Section 4: run the store's validating writer and record servability. Never throws.
  // `seed` is true only when the adopt replaces this machine's rev-0 seed (or a key it never registered):
  // The `seeded: replaced …` detail names THAT replacement, never an ordinary later pool edit.
  async function _applyEntry(entry, value, { seed = false } = {}) {
    // The seeded detail names the value this machine held BEFORE the apply; read it first.
    const previousValue = await _readStore(entry);
    const incomingNorm = normalizeValue(value);
    try {
      await _writeLockSafe(() => (value === null ? adapters.clear(entry) : adapters.apply(entry, value)));
    } catch (error) {
      const status = Number(error && error.status);
      if (Number.isInteger(status) && status >= 400 && status <= 499) {
        // A refusal: record the refusing writer's OWN code, then clear the store so the role reads unset.
        const code = (error.upstream && (error.upstream.code || error.upstream.error)) || status;
        await _writeLockSafe(() => _updateStatus({
          key: entry.key,
          status: 'unservable',
          statusCode: String(code),
          statusDetail: String((error && error.message) || '').slice(0, 500),
        }));
        await _clearStore(entry);
        await _writeLockSafe(() => _updateStoreJson({ key: entry.key, storeJson: 'null' }));
        return;
      }
      // 5xx / no status / network: a transient failure, NOT unservable — retried next tick (section 2).
      await _writeLockSafe(() => _updateStatus({
        key: entry.key,
        status: 'pending',
        statusCode: 'apply_retry',
        statusDetail: String((error && error.message) || '').slice(0, 500),
      }));
      return;
    }
    // Success: re-read the store; store_json is the read-back (value_json when the store is unreadable).
    const read = await _readStore(entry);
    const storeJson = read === undefined ? incomingNorm : normalizeValue(read);
    const oldNorm = previousValue === undefined || previousValue === null ? undefined : normalizeValue(previousValue);
    const detail = seed && oldNorm !== undefined && oldNorm !== incomingNorm
      ? `seeded: replaced ${String(oldNorm).slice(0, 200)}`
      : '';
    await _writeLockSafe(() => _updateStatus({ key: entry.key, status: 'served', statusCode: '', statusDetail: detail }));
    await _writeLockSafe(() => _updateStoreJson({ key: entry.key, storeJson: storeJson == null ? 'null' : storeJson }));
  }

  // Section 2: the per-key capture rule, in order.
  async function _captureEntry(entry, existing) {
    if (existing && Number(existing.override) === 1) return; // An override wins; never captured over
    if (existing && existing.status === 'pending') {
      // A value a previous tick could not serve: retry the apply and skip capture this tick.
      await _applyEntry(entry, _jsonOrNull(existing.value_json));
      return;
    }
    const value = await adapters.read(entry); // a throw here is a per-key failure the pass logs once
    if (value === undefined) return; // Unreadable store never creates or changes a register
    const normalized = normalizeValue(value);
    if (normalized === undefined) return; // a value that cannot serialize is treated as unreadable
    // A DISCOVERED value above the 16 KiB cap is refused at capture. The refusal is
    // recorded on the row (unservable/value_too_large) and the oversized value never reaches
    // value_json, so the sweep never carries it. A v1 owner-policy row is never size-checked.
    if (entry.policyRef === 'discovered' && Buffer.byteLength(normalized, 'utf8') > MAX_DISCOVERED_VALUE_BYTES) {
      if (!existing) {
        await _writeLockSafe(() => _insertRegister({ key: entry.key, valueJson: null, storeJson: null, rev: 0, originInstanceId: selfInstanceId }));
      }
      await _writeLockSafe(() => _updateStatus({
        key: entry.key,
        status: 'unservable',
        statusCode: 'value_too_large',
        statusDetail: `${Buffer.byteLength(normalized, 'utf8')} bytes > ${MAX_DISCOVERED_VALUE_BYTES}`,
      }));
      return;
    }
    if (!existing) {
      // The FIRST capture is a rev-0 seed on EVERY machine (there is no hub privilege). A
      // rev-0 seed loses to any real rev; ties between two rev-0 set seeds break by origin.
      await _writeLockSafe(() => _insertRegister({ key: entry.key, valueJson: normalized, storeJson: normalized, rev: 0, originInstanceId: selfInstanceId }));
      return;
    }
    // Compare the store against `store_json` (its read-back), falling back to value_json when it is NULL.
    // An `unservable` row has store_json='null', so a cleared store reads null === 'null' → no edit.
    const baseline = existing.store_json == null ? existing.value_json : existing.store_json;
    if (normalized !== baseline) {
      if (isEmptyValue(normalized)) {
        // An empty value never takes a real rev and is local-only. The register keeps its
        // value_json/rev/origin; only the store read-back moves, so the sweep never pushes this
        // emptiness. This is what stops a store that turns empty from CLEARING the pool value.
        await _writeLockSafe(() => _updateStoreJson({ key: entry.key, storeJson: normalized }));
      } else {
        await _writeLockSafe(() => _updateCaptured({ key: entry.key, valueJson: normalized, storeJson: normalized, rev: hlc.next(), originInstanceId: selfInstanceId }));
      }
    }
  }

  // One capture pass over the whole registry. Never throws; a per-key failure is logged once per
  // transition and the other keys still run. No overlap with a previous pass.
  async function tickLocal() {
    if (!_isParticipant() || localInFlight) return; // A non-participant never captures
    localInFlight = true;
    try {
      await _runLocalPass();
    } finally {
      localInFlight = false;
    }
  }

  // The discovery listings live at module scope (`_discoverKeys`/`_travelEntries`/
  // `_staticKeys`); the per-instance state they need travels in the `deps` object built below.
  async function _runLocalPass() {
    let rows;
    try {
      // The pass's FIRST write is the register table itself (`_ensureSchema` → `_handle()`, a
      // CREATE TABLE IF NOT EXISTS `exec`). A refusal there aborts the WHOLE tick, so not one declared
      // row is written and the GET lists nothing at all until the next 15 s tick — replay it exactly
      // like a row write (see _writeLockSafe).
      await _writeLockSafe(() => _ensureSchema());
      rows = _readAll();
    } catch (error) {
      _noteError('__schema__', error);
      return;
    }
    // (pool-config-route flake): the DECLARED registry rows are captured FIRST, and every
    // declared read is STARTED in this same turn. Why both halves of that matter:
    //
    //  * The declared keys are the catalog a route may be asked about (`GET /api/pool/config` lists
    //    them; a peer's PUT of one must find it). They were previously captured only inside the travel
    //    set, i.e. behind `_travelEntries` — and that awaits the Memda discovery listing, a real API
    //    round-trip that is slow or refused while the box is still booting
    //    (`pool_config_discovery_failed memdaKv` in the boot log). The fixture's first GET lands the
    //    moment readiness is observed, so a catalog still queued behind that dial was listed EMPTY (the
    //    flake's first observed run: `ctm.ui_notify_prefs` missing until the next 15 s tick).
    //  * Starting them together (not one `await` at a time) keeps the CTM-store half synchronous. The
    //    ctmSetting / ctmUiSetting / poolShareSwitch / poolPluginsExpected adapters read better-sqlite3
    //    directly, so their value resolves in the first microtask drain — inside the turn `start()` fired
    //    this pass in, before lib/server-listeners.js binds the listener and before any request can be
    //    dispatched. The Memda-routed declared keys (memda.model_default.* / memda.delegate_default.*) do
    //    dial the Memda API (server/parts/02-get-memda.js `memdaOwnerWrite` →
    //    `requestMemdaJsonWithTimeout`) and can lag; awaited in sequence they parked every later declared
    //    key for one event-loop turn each, which is long enough for a request to be answered in between.
    //    Started together, their latency cannot delay a single CTM-store row.
    //
    // Nothing here blocks boot: this pass is the fire-and-forget boot tick, and the pass still
    // awaits every declared read before it moves on.
    const declared = _staticKeys(registry);
    await Promise.all(declared.map(async (entry) => {
      try {
        await _captureEntry(entry, rows.get(entry.key) || null);
        _noteRecovered(entry.key);
      } catch (error) {
        _noteError(entry.key, error);
      }
    }));
    let entries;
    try {
      // Discovery only ever ADDS keys to the declared set, so it still runs — but it runs SECOND, and
      // the declared keys are skipped below: the pass's `rows` snapshot was taken once, above, so
      // re-capturing a key this loop already inserted would compare against a stale (null) `existing`
      // and try the INSERT a second time.
      // A v1-shaped instance (no discovery face) skips discovery entirely: no awaiting, so the boot
      // tick still performs its first store read synchronously, and the module-level travel set is not
      // clobbered with a static-only list.
      const discoveryDeps = { adapters, registry, log, now, noteError: _noteError, state: discoveryError };
      entries = _discoveryEnabled(adapters) ? await _travelEntries(discoveryDeps) : [];
    } catch (error) {
      _noteError('__registry__', error);
      return; // the declared rows above are already captured; the discovered half is simply skipped
    }
    const declaredKeys = new Set(declared.map((entry) => entry.key));
    for (const entry of entries) {
      if (declaredKeys.has(entry.key)) continue; // already captured above, in this same pass
      try {
        await _captureEntry(entry, rows.get(entry.key) || null);
        _noteRecovered(entry.key);
      } catch (error) {
        _noteError(entry.key, error);
      }
    }
    // Drain the register rows that no longer travel (rows a build before this wrote). Capped at
    // MAX_PRUNE_PER_PASS per pass, one transaction, one log line. Never fails the tick.
    _pruneNonServableRows(rows, { handle: _handle, noteError: _noteError, now, log });
  }

  // Section 3: apply incoming peer registers. Never throws and NEVER fans out. Returns the keys
  // applied and the refused keys with the refusal code (a store failure on one register: `write_failed`).
  async function applyIncoming(registers) {
    const applied = [];
    const refused = [];
    const list = Array.isArray(registers) ? registers : [];
    try { await _writeLockSafe(() => _ensureSchema()); } catch (error) { _noteError('__schema__', error); } // the table on THIS handle (ensureRegistersOn)
    for (const reg of list) {
      const key = reg && typeof reg.key === 'string' ? reg.key : null;
      try {
        if (!key) {
          refused.push({ key: reg && reg.key, code: 'unknown_key' });
          continue;
        }
        // Resolve through _entryByKey, so a discovery instance also accepts a peer's
        // DISCOVERED pool key it never listed locally ("shared by default"). A v1-shaped instance
        // (no discovery face) still resolves only the static rows, so an unknown `ctm.*` key stays
        // `unknown_key`. An admin/machine/secret key never resolves at all.
        const entry = _entryByKey(key);
        if (!entry) {
          refused.push({ key, code: 'unknown_key' });
          continue;
        }
        const existing = _readOne(key);
        const rev = Number(reg.rev);
        if (!Number.isFinite(rev)) {
          refused.push({ key, code: 'stale_rev' });
          continue;
        }
        // Refuse an empty incoming BEFORE the skew/override/write branches — nothing written, nothing
        // cleared. Empty is bottom at ANY rev, so this precedes the future-skew check too.
        const incomingValue = reg.value === undefined ? null : reg.value;
        if (isEmptyValue(normalizeValue(incomingValue))) {
          refused.push({ key, code: 'empty_value' });
          continue;
        }
        if (rev > now() + FUTURE_SKEW_MS) {
          refused.push({ key, code: 'rev_from_future' });
          continue;
        }
        if (!_isNewer(rev, reg.origin_instance_id, existing, normalizeValue(incomingValue))) {
          refused.push({ key, code: 'stale_rev' });
          continue;
        }
        if (existing && Number(existing.override) === 1) {
          // An overridden key still TRACKS the pool — a newer incoming pool value updates the
          // pool columns (value_json/rev/origin) so clearOverride can re-apply a fresh value — but it is
          // refused for SERVING: never `_applyEntry`, never status/store_json/override* touched, and the
          // store keeps the override value.
          hlc.observe(rev);
          await _writeLockSafe(() => _handle().prepare(
            `UPDATE pool_config_registers
               SET value_json = ?, rev = ?, origin_instance_id = ?, updated_at = datetime('now')
             WHERE key = ?`
          ).run(
            normalizeValue(incomingValue),
            rev,
            String(reg.origin_instance_id == null ? '' : reg.origin_instance_id),
            key,
          ));
          refused.push({ key, code: 'override_active' });
          continue;
        }
        const value = reg.value === undefined ? null : reg.value;
        hlc.observe(rev); // fold the peer's rev in so this machine's next value sorts above it
        await _writeLockSafe(() => _writeIncoming({
          key,
          valueJson: normalizeValue(value),
          rev,
          originInstanceId: String(reg.origin_instance_id == null ? '' : reg.origin_instance_id),
          existing,
        }));
        await _applyEntry(entry, value, { seed: !existing || Number(existing.rev) === 0 }); // section 4, awaited
        applied.push(key);
      } catch (error) {
        _noteError(key || '__register__', error); // REPORT
        refused.push({ key, code: 'write_failed' }); // a refusal, never a thrown batch
      }
    }
    return { applied, refused };
  }

  // A bounded forward. Never throws: a rejected/failed call is a `{ok:false, code}` result.
  async function _forwardOnce(request) {
    if (typeof forward !== 'function') return { ok: false, code: 'forward_unavailable' };
    try {
      // The member's measured RTO stretches the budget; the constant stays the floor.
      const memberId = request && request.machine ? (request.machine.instanceId || request.machine.instance_id || '') : '';
      const timeoutMs = lqWiring.linkBudgetMs(memberId, forwardTimeoutMs, FORWARD_BUDGET);
      const response = await forward({ ...request, deps: { timeoutMs } });
      if (!response || response.ok !== true) return { ok: false, code: (response && response.code) || 'machine_unreachable' };
      return response;
    } catch (error) {
      return { ok: false, code: (error && (error.code || error.message)) || 'forward_failed' };
    }
  }

  // Section 5: one member of the hub's sweep. Reads the member's snapshot, adopts any newer
  // register locally, then pushes the hub's newer ones back; then the credential exchange.
  async function _sweepMember(machine, hubView) {
    // A clean exit has begun ⇒ no dial starts (identity is gone, so there is no key id). The
    // member keeps its previous view; the sweep records nothing new for it.
    if (shuttingDown()) return;
    // `hubView` is sweepMembers' shared view of the hub's own registers — read ONCE for the whole sweep
    // (see createSweepView, which owns the lazy read, the per-row value_json memo and the fold-back).
    // Every row this member makes the sweep WRITE is folded back with `hubView.refresh`, so a later
    // member still sees it in the same sweep. The view is the sweep's freshness: an earlier member's
    // adopt is visible; a writer OUTSIDE the sweep (a concurrent tickLocal landing in an await) is
    // seen on the next tick.
    // The credential exchange over the SAME bounded forward, then the config
    // exchange. Runs first so it still happens on a config early-return (e.g. nothing newer to push).
    await _sweepMemberCredentials(credentials, machine, { forward, forwardTimeoutMs, noteStatus: _noteMemberStatus });
    const key = _memberKey(machine);
    // Ask with the last ETag; a 304 reuses that body and is read exactly as a 200.
    const held = memberValidators.get(key) || null;
    const response = _revalidated(memberValidators, key, held, await _forwardOnce({
      machine, pathname: FORWARD_PATH, method: 'GET', purpose: 'pool-config', ...(held ? { ifNoneMatch: held.etag } : {}),
    }), _noteValidator);
    const failed = (code) => {
      const previous = memberViews.get(key);
      // Keep the previous registers and readAt; only `reachable` flips.
      memberViews.set(key, _memberViewFor(machine, key, {
        reachable: false,
        readAt: previous ? previous.readAt : 0,
        registers: previous ? previous.registers : [],
      }));
      _noteMemberStatus(key, `error:${code}`);
    };
    if (!response.ok) {
      failed(response.code || 'machine_unreachable');
      return;
    }
    if (Number(response.status) !== 200) {
      failed(`http_${response.status}`);
      return;
    }
    let snap = null;
    try {
      snap = JSON.parse(response.text || 'null');
    } catch {
      snap = null; // expected: a member that answers non-JSON is a failed read
    }
    if (!snap || !Array.isArray(snap.registers)) {
      failed('invalid_json');
      return;
    }
    const memberRegisters = snap.registers;
    memberViews.set(key, _memberViewFor(machine, key, {
      reachable: true,
      readAt: now(),
      registers: memberRegisters,
    }));
    _noteMemberStatus(key, 'reachable');
    // The hub's registers for this sweep, shared by every member. Taken HERE (not at sweep start) so a
    // member that fails its read costs no full read, exactly as before.
    const hubRows = hubView.rows();
    // Adopt: every member register that is newer than the hub's copy of that key. A key the hub has
    // overridden still adopts the newer POOL value into its pool columns (applyIncoming's override
    // branch) — the hub's store keeps the override, its value_json/rev track the pool, so the
    // key's pool value is never frozen for the whole pool by a hub-side override.
    for (const reg of memberRegisters) {
      // An empty register never travels, at ANY rev (the poisoned real-rev nulls included).
      if (!reg || isEmptyValue(reg.value)) continue;
      // Never adopt a key that does not travel — a member on an older build cannot re-infect a
      // fixed hub with an internal / per-session / node-local row.
      if (!_isServableRegisterKey(reg.key)) continue;
      if (!_isNewer(Number(reg.rev), reg.origin_instance_id, hubRows.get(reg.key) || null, normalizeValue(reg.value))) continue;
      await applyIncoming([{
        key: reg.key,
        value: reg.value,
        rev: Number(reg.rev),
        origin_instance_id: reg.origin_instance_id,
      }]);
      // The adopt (or its override-branch pool update) wrote the hub's row: fold it back so the push
      // below — and every later member — sees it, exactly as the old per-member `_readAll()` did.
      hubView.refresh(reg.key);
    }
    // Push: every hub register that is newer than the member's copy of that key, or that the member
    // lacks. An override on either side changes nothing here — the push carries the POOL value only
    // (built from value_json, never override_json/override/status*), and the receiving override row
    // refuses the adopt for serving. The member this value came from shares the hub's rev+origin
    // now, so it is not pushed back (one hop).
    const toPush = [];
    for (const hubReg of hubRows.values()) {
      // The hub pushes nothing for an empty register (its value_json is 'null'/'""' or a NULL
      // override row), at any rev — pushing it would clear a real value on the member.
      if (isEmptyValue(hubReg.value_json)) continue;
      // Never push a key that does not travel (internal / per-session / node-local rows).
      if (!_isServableRegisterKey(hubReg.key)) continue;
      const memberReg = memberRegisters.find((candidate) => candidate && candidate.key === hubReg.key) || null;
      if (!_isNewer(Number(hubReg.rev), hubReg.origin_instance_id, memberReg, hubReg.value_json)) continue;
      toPush.push({
        key: hubReg.key,
        value: hubView.value(hubReg),
        rev: Number(hubReg.rev),
        origin_instance_id: hubReg.origin_instance_id,
      });
    }
    if (toPush.length === 0) return;
    // Send the push in ≤ 48 KiB PUTs, sequentially, and never abandon the rest because one
    // batch was refused. The status is `pushed` only when EVERY batch answered ok + 200; otherwise the
    // FIRST failing batch's code, in today's `error:<code|http_status>` format.
    let pushed = true;
    let firstError = null;
    for (const body of _pushBatches(toPush)) {
      const put = await _forwardOnce({ machine, pathname: FORWARD_PATH, method: 'PUT', purpose: 'pool-config-put', body });
      if (put.ok && Number(put.status) === 200) continue;
      if (pushed) {
        pushed = false;
        firstError = put.code || `http_${put.status}`;
      }
    }
    _noteMemberStatus(key, pushed ? 'pushed' : `error:${firstError}`);
  }

  // Section 5: the hub's fan-out pass. No-op when there are no member rows (a box never dials anyone).
  async function sweepMembers() {
    if (!_isParticipant() || sweepInFlight) return; // A non-participant never dials a member
    const members = _members();
    if (members.length === 0) return;
    if (typeof forward !== 'function') return;
    sweepInFlight = true;
    const current = new Set(members.map(_memberKey));
    for (const key of [...memberSweptAt.keys()]) if (!current.has(key)) memberSweptAt.delete(key);
    for (const key of [...memberValidators.keys()]) if (!current.has(key)) memberValidators.delete(key); // bounded by the member set
    // The sweep's ONE view of the hub's own registers, taken lazily by the first member whose read
    // succeeds (`_sweepMember` asks for it) — a sweep where every member is cadence-parked reads
    // nothing. The old shape read the table once per member (the push loop's `_readAll`) AND once per
    // member register (`_readOne` re-ran `_readAll`): with N members and R registers each, N·(R+1) full
    // reads every 15 s tick. Rows this sweep writes are re-read one at a time by `hubView.refresh`.
    // `value` parses a row's value_json ONCE per row per sweep for the same reason: the push loop runs
    // once per member, and keyed by row IDENTITY a refreshed row (a new object) simply parses afresh.
    // A full read that throws is cached inside the view and rethrown to every later member (no empty
    // view), so each still records `error:sweep_failed` with 0 PUTs and none re-reads the table.
    const hubView = createSweepView(_readAll, _readOne, _jsonOrNull);
    try {
      for (const machine of members) {
        // Swept when due — every tick on a good link (today's count), every 2nd/4th on fair/poor.
        const key = _memberKey(machine);
        const at = now();
        // Pass the ROW so a
        // long-silent `unreachable` member is parked (its interval stretches with its silence, capped
        // at 5 min); every other row, and an unmeasured box, keeps today's cadence.
        if (!lqWiring.cadenceDue(machine && (machine.instanceId || machine.instance_id), memberSweptAt.get(key) || 0, at, tickMs, undefined, { row: machine, now: at })) continue;
        memberSweptAt.set(key, at);
        try {
          await _sweepMember(machine, hubView);
        } catch (error) {
          _noteMemberStatus(_memberKey(machine), `error:${(error && (error.code || error.message)) || 'sweep_failed'}`);
        }
      }
    } finally {
      sweepInFlight = false;
    }
  }

  function _toRegister(row) {
    return {
      key: row.key,
      value: row.value_json == null ? null : JSON.parse(row.value_json),
      rev: Number(row.rev),
      origin_instance_id: row.origin_instance_id,
      override: Number(row.override) === 1 ? 1 : 0,
      override_value: row.override_json == null ? null : JSON.parse(row.override_json),
      status: row.status,
      status_code: row.status_code,
      status_detail: row.status_detail,
      updated_at: row.updated_at,
    };
  }

  // The read a GET /api/pool/config answers with. A missing table reads as "no registers yet"
  // rather than a 500 (the route is the owner's window into a machine that may not have ticked). The
  // hub's in-memory member views ride along as `members`; a box has none.
  function snapshot() {
    // Serve only what travels. One predicate — isServableRegisterKey — covers the
    // internal rows AND the per-session / node-local families an older build wrote; it answers
    // for the REGISTER spelling (`ctm.<raw>`), which is what a snapshot row carries.
    // A registry that cannot answer reads as "serve nothing", never a thrown snapshot.
    let rows = [];
    try {
      _ensureSchema();
      rows = Array.from(_readAll().values()).filter((row) => _isServableRegisterKey(row.key));
    } catch {
      rows = []; // expected: an unreadable store reads as "no registers yet"
    }
    const snap = {
      instanceId: selfInstanceId,
      isHub: isHub(),
      registers: rows.map(_toRegister),
    };
    if (snap.isHub) {
      // The same filter applies to every member's carried registers, so a peer on an older build
      // cannot show (or re-serve) a row this hub would never serve itself.
      snap.members = Array.from(memberViews.values()).map((view) => ({
        instanceId: view.instanceId,
        displayName: view.displayName,
        reachable: view.reachable,
        readAt: view.readAt,
        registers: Array.isArray(view.registers)
          ? view.registers.filter((reg) => reg && _isServableRegisterKey(reg.key))
          : view.registers,
        roleServing: view.roleServing,
      }));
    }
    return snap;
  }

  // One tick pass: capture locally (the config registers, then the credential groups), then fan out.
  async function _tickPass() {
    await tickLocal();
    await _tickCredentialsLocally(credentials, _noteError); // Driver (module scope)
    await sweepMembers();
  }

  // A tick must never become an unhandled rejection, and a firing that lands while a pass is still
  // running is skipped.
  function _tickSafely() {
    if (passInFlight) return undefined;
    passInFlight = true;
    const finish = () => { passInFlight = false; };
    let running;
    try {
      running = _tickPass();
    } catch {
      finish();
      return undefined; // expected: a synchronous failure is a failed pass, not a crash
    }
    if (running && typeof running.then === 'function') running.then(finish, finish);
    else finish();
    return undefined;
  }

  function start() {
    if (timer || !_isParticipant()) return; // A non-participant runs no boot tick and arms no timer
    _tickSafely(); // one pass at boot, then the interval
    if (typeof setIntervalFn !== 'function') return;
    timer = setIntervalFn(_tickSafely, tickMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (!timer) return;
    if (typeof clearIntervalFn === 'function') clearIntervalFn(timer);
    timer = null;
  }

  return {
    start, stop, tickLocal, sweepMembers, applyIncoming, snapshot, setOverride, clearOverride,
    get participant() { return _isParticipant(); }, // per-read; a legacy bool reads as itself
  };
}

module.exports = {
  createPoolConfig, TICK_MS, FORWARD_TIMEOUT_MS, FORWARD_BUDGET, FORWARD_PATH,
  // The sandbox participant guard and its pure predicates, for server/init/09.js and tests.
  isLoopbackOrigin, rowOrigins, allRowsLoopback, createPoolSandboxGuard,
};
