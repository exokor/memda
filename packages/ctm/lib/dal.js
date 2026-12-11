'use strict';

/*
 * lib/dal.js — a thin async facade over the two async DB-access clients, part of
 * the CTM main-loop / DB-lock consolidation. It keeps the standing guardrails:
 * a hard main-thread boundary, and
 * non-goals ("the DAL is a consolidation of existing clients, NOT a
 * scheduler on schedulers").
 *
 * WHAT THIS IS: a thin ASYNC facade over the two async DB-access clients that
 * already exist and are already in production use:
 *   - lib/read-pool-client.js      (off-thread reads;  CtmReadPoolClient)
 *   - lib/db-owner-worker-client.js (the serial write worker; CtmDbOwnerWorkerClient)
 *
 * WHAT THIS IS NOT: it does not open a database handle, does not manage a
 * worker/pool lifecycle, does not add a new queue, and does not change which
 * physical file/thread serves a request. Every call — read or write, any
 * domain — resolves to the SAME single read-pool and SAME single db-owner
 * worker that server.js already runs today. That only changes with the
 * physical domain split; today it adds a routing SEAM, not a routing DECISION.
 *
 * HOW A CALLER REACHES THE ACTIVE CLIENTS: dal.js never constructs its own
 * worker or pool (that would be exactly the "manager of managers" this module
 * rules out). Two ways to reach the real, already-running clients:
 *   1. `configure({ readPoolClient, dbOwnerClient, dbPath })` — explicit
 *      injection. Used by tests, and available to any process that wants to
 *      hand the DAL its own client instances.
 *   2. The "active client" registries — `requestOnActiveDbOwner` (already
 *      existed, lib/db-owner-worker-client.js, used today by
 *      lib/coding-agent-models.js) and `requestOnActiveReadPool` (added
 *      alongside this file, lib/read-pool-client.js, mirroring the exact
 *      same pattern). Both are single-slot/keyed registries populated when a
 *      client's start() succeeds — so if server.js's real singletons
 *      (`_ctmDbWorker`, `_ctmReadPool`) are already running, an unconfigured
 *      dal.js transparently reaches THEM. No new client is created.
 * server.js is not required to call configure() or route through dal.js yet:
 * no existing call site is required to route through it yet. This module is
 * safe to `require()` from anywhere (including a
 * process where no client is active yet — calls simply reject until one is).
 *
 * DOMAIN STAMPING: each request's `opts` gets a `domain` field resolved from
 * packages/shared/storage/contract.js's OP_META (the write-op domain tags, see
 * lib/db-domains.js). This is pure metadata for the future per-domain router
 * — physically inert today. See resolveDomain() below for exactly how
 * write ops dispatched via the generic `runDbMutation` wrapper are resolved
 * (the domain lives on payload.action, not on the wrapper op name — the one
 * non-obvious part of this file).
 *
 * THE FLAG — CTM_DAL_CONSOLIDATED (default off): this flag
 * gates "pass-through" vs "sanctioned path". Today that
 * distinction has NO effect on dispatch — both modes reach the exact same
 * worker/pool byte-for-byte (verified in tests/dal-parity.test.js). The flag
 * only changes the `dalMode` string stamped into `opts` (inert metadata,
 * exactly like `domain`) so later phases — starting with the boundary
 * burn-down — have a place to hang stricter behavior (e.g. asserting a
 * domain was resolved) without every call site changing again. Nothing in
 * the running server changes when this flag flips today.
 *
 * DOMAIN-SPLIT ADDENDUM — CTM_DB_DOMAIN_SPLIT (default off, separate flag):
 * write()/tx() now consult lib/domain-writer-router.js when this flag is on
 * AND a real (non-'unclassified') domain was resolved for the op — see the
 * inline comment in write() below. This is the one place the "WHAT THIS IS
 * NOT" paragraph above needs an asterisk: with CTM_DB_DOMAIN_SPLIT=1, dal.js
 * CAN cause a new per-domain owner-worker thread to be lazily started (via
 * the router, not directly) the first time a domain is written to — that is
 * the "three owner-worker threads" capability itself, not
 * a new scheduler; the router still only ever reuses the SAME
 * activeClientsByDbPath registry every client already registers into. With
 * the flag off (the default), none of this executes — dispatch is exactly
 * the single-worker path, byte-for-byte, verified in
 * tests/db-domain-split.test.js's flag-off parity case alongside
 * tests/dal-parity.test.js's existing CTM_DAL_CONSOLIDATED parity case (a
 * different, independent flag).
 */

let dbModule = null;
function _db() {
  if (!dbModule) dbModule = require('../db');
  return dbModule;
}

let _contractOpMeta = null;
let _contractLoadAttempted = false;
function _opMeta() {
  if (!_contractLoadAttempted) {
    _contractLoadAttempted = true;
    try {
      // packages/shared/storage/contract.js lives one level above packages/ctm/ (see
      // tests/domain-tagging-gate.test.js for the same relative path from tests/).
      _contractOpMeta = require('@memda/shared/storage/contract').OP_META || null;
    } catch {
      _contractOpMeta = null;
    }
  }
  return _contractOpMeta;
}

const {
  requestOnActiveDbOwner,
} = require('./db-owner-worker-client');
const {
  requestOnActiveReadPool,
} = require('./read-pool-client');
// Domain-aware routing,
// consulted ONLY when CTM_DB_DOMAIN_SPLIT=1. See lib/domain-writer-router.js's
// doc comment — flag off, these two calls are never reached (see write()/
// read() below), so requiring them here has zero effect on today's dispatch.
const { getDomainWriterClient } = require('./domain-writer-router');
const { isDomainSplitEnabled, resolveDomainDbPath } = require('./domain-db-paths');

const CTM_DAL_CONSOLIDATED = process.env.CTM_DAL_CONSOLIDATED === '1';

// --- injection (tests / any caller that wants to hand the DAL real client instances) ---
let _injected = { readPoolClient: null, dbOwnerClient: null, dbPath: null };

function configure(opts = {}) {
  if (Object.prototype.hasOwnProperty.call(opts, 'readPoolClient')) {
    _injected.readPoolClient = opts.readPoolClient || null;
  }
  if (Object.prototype.hasOwnProperty.call(opts, 'dbOwnerClient')) {
    _injected.dbOwnerClient = opts.dbOwnerClient || null;
  }
  if (Object.prototype.hasOwnProperty.call(opts, 'dbPath')) {
    _injected.dbPath = opts.dbPath || null;
  }
  return { ..._injected };
}

function reset() {
  _injected = { readPoolClient: null, dbOwnerClient: null, dbPath: null };
}

function _resolveDbPath() {
  if (_injected.dbPath) return _injected.dbPath;
  try {
    return _db().getDbPath();
  } catch {
    return null;
  }
}

// Resolve the write-domain (core/firehose/telemetry) for a request.
// Two shapes exist in the current write path (see the read-first survey):
//   - a bespoke worker-level op name (e.g. 'persistModelSelections') — look it up in
//     OP_META directly.
//   - the generic dispatch wrapper `runDbMutation`, whose payload is
//     `{ action, args }` — the domain lives on OP_META[payload.action], NOT on
//     OP_META['runDbMutation'] (which is untagged 'sqlite-only' routing plumbing).
// Returns null when no tag exists yet (most read ops — domain tagging for reads is a
// later concern, not built here) rather than guessing; callers must treat null as "unclassified".
function resolveDomain(op, payload) {
  const meta = _opMeta();
  if (!meta) return null;
  if (op === 'runDbMutation' && payload && typeof payload.action === 'string') {
    const actionMeta = meta[payload.action];
    if (actionMeta && actionMeta.domain) return actionMeta.domain;
  }
  const opMeta = meta[op];
  if (opMeta && opMeta.domain) return opMeta.domain;
  return null;
}

// Some ops are domain-tagged 'core'/'telemetry' purely for classification even
// though every table they touch is ALSO in BASE_RESIDENT_TABLES (lib/db-domains.js) —
// e.g. readMobileAuthStore's ctm_device_claims/ctm_device_tokens cluster. dbFor() already
// carries this exemption on the write side; reads must carry it too, or the flip-aware
// file rewrite below sends a base-resident read to a sibling file that never has the
// table. Checked independently of resolveDomain() so the domain tag itself (used for
// observability/opts.domain) is unaffected — only the FILE ROUTING decision changes.
function isBaseResidentOp(op, payload) {
  const meta = _opMeta();
  if (!meta) return false;
  if (op === 'runDbMutation' && payload && typeof payload.action === 'string') {
    const actionMeta = meta[payload.action];
    if (actionMeta) return !!actionMeta.baseResident;
  }
  const opMeta = meta[op];
  return !!(opMeta && opMeta.baseResident);
}

function _stampOpts(op, payload, opts) {
  const domain = resolveDomain(op, payload);
  return {
    ...opts,
    domain: domain || opts.domain || 'unclassified',
    dalMode: CTM_DAL_CONSOLIDATED ? 'consolidated' : 'passthrough',
  };
}

// dal.read(op, args, opts) — routes to the read-pool client (lib/read-pool-client.js),
// the same client server.js's `_offthreadRead`/`_runReadPoolOp` use via `pool.request()`.
// This calls `.request()` directly rather than reusing `_offthreadRead` verbatim: that
// helper lives inside server.js's closure (circuit breaker, onSuccess/onFail callback
// shape, restore-storm timeout scaling) and is caller-specific policy, not part of the
// client contract itself. dal.read is the client-contract seam `_offthreadRead` already
// calls into — same physical dispatch, without server.js's caller-side fallback policy.
// Domain routing (flag on only): read ops are NOT OP_META-domain-tagged
// today (see resolveDomain()'s doc comment — read-domain tagging is out of
// scope here), so `stamped.domain`
// only carries a real domain here when the CALLER explicitly passed
// `opts.domain` (the existing _stampOpts fallback). When that happens
// AND the caller didn't already set an explicit `args.dbPath`, default it to
// the domain-resolved file — the read-pool worker already opens whatever
// dbPath a payload carries (lazily, cached per path — workers/read-pool-worker.js
// `_readonlyDb`), so this is pure routing, not new read-worker plumbing.
//
// The read-side flip-awareness (the write side has its own): the file resolution itself is
// flip-aware via resolveFlipAwareReadDbPath() below (defined after _isDomainFlipped —
// hoisted, so the forward reference here is fine) — pre-flip, a domain's reads must keep
// hitting the base file (its real data hasn't moved there yet), exactly like write()'s
// resolveDbOwnerWriterClient. Before this fix, _domainRoutedReadArgs called
// resolveDomainDbPath() with no `flipped` option, which (per that module's own doc)
// always routes core/telemetry to the sibling file the instant the flag is on —
// silently reading an empty/stale sibling ahead of the real flip. That was the read-side
// gap the write-side flip-awareness already closed for writes.
function _domainRoutedReadArgs(domain, args) {
  if (!isDomainSplitEnabled() || !domain || domain === 'unclassified') return args;
  if (!args || typeof args !== 'object' || args.dbPath) return args;
  let dbPath;
  try {
    dbPath = _resolveDbPath();
  } catch {
    return args;
  }
  if (!dbPath) return args;
  return { ...args, dbPath: resolveFlipAwareReadDbPath(domain, dbPath) };
}

async function read(op, args = {}, opts = {}) {
  const stamped = _stampOpts(op, args, opts);
  const client = _injected.readPoolClient;
  const routedArgs = isBaseResidentOp(op, args) ? args : _domainRoutedReadArgs(stamped.domain, args);
  if (client) return client.request(op, routedArgs, stamped);
  return requestOnActiveReadPool(op, routedArgs, stamped);
}

// dal.write(op, args, opts) — routes to the db-owner-worker client
// (lib/db-owner-worker-client.js), the same client server.js's `_runCtmDbWorkerOp` uses
// via `worker.request()`. `op`/`args` are forwarded verbatim — the DAL does not rewrite
// a bare mutation name (e.g. 'setSetting') into the generic `{op:'runDbMutation',
// payload:{action,args}}` shape; that translation is the CALLER's choice today (some
// call sites use bespoke worker ops, some use runDbMutation) and inventing a rewrite
// here would be new routing logic, not consolidation. See resolveDomain() for how
// domain tagging looks through the runDbMutation wrapper regardless of which shape a
// caller uses.
// Worker-op
// domain routing: is `domain` authoritative in its OWN sibling file right now, or is
// it still pre-flip (base file authoritative)? Reads through to db.js's isDomainFlipped
// (same settings-key check getDomainDb() already uses on the main thread) — any failure
// to even ASK (db module unavailable, thrown error, etc.) reads as "not flipped", the
// safe default that keeps routing on the base file rather than risking a write landing
// on an empty/stale sibling.
function _isDomainFlipped(domain) {
  try {
    const dbMod = _db();
    return typeof dbMod.isDomainFlipped === 'function' ? !!dbMod.isDomainFlipped(domain) : false;
  } catch {
    return false;
  }
}

// Read-side counterpart to resolveDbOwnerWriterClient: which FILE should
// serve a read for `domain` right NOW — flip-aware. Pre-flip / not-flipped ⇒ the base
// file (the domain's real data still lives there until it flips); post-flip ⇒ the
// sibling. Same flip check (_isDomainFlipped -> db.isDomainFlipped) the write side uses.
// Never throws — any failure resolves to `baseDbPath` (safe: read today's authoritative
// file rather than risk an empty/stale sibling). Sync (resolveDomainDbPath is sync), so
// it's usable from the synchronous _domainRoutedReadArgs above.
function resolveFlipAwareReadDbPath(domain, baseDbPath) {
  try {
    return resolveDomainDbPath(domain, baseDbPath, { flipped: _isDomainFlipped(domain) });
  } catch {
    return baseDbPath;
  }
}

// Flip-aware resolution of "which owner-worker client should serve a write for
// `domain` RIGHT NOW" — the fix to the domain-writer-router, which
// (by design, see its own module doc) ignores flip state unless explicitly told.
// Exported so any dispatcher that maintains its OWN pinned worker client instead of
// going through dal.write() (server.js's `_runCtmDbWorkerOp`, for the worker ops it
// deferred — flushSessionMetadataUpdates, appendRuntimeEventsBatch, etc.) can reuse
// this exact decision rather than re-deriving flip-awareness by hand. Never throws —
// any resolution failure surfaces as `null` (caller falls back to its own default/base
// worker), matching write()'s own "a routing bug must never be worse than pre-split
// behavior" posture below.
async function resolveDbOwnerWriterClient(domain, baseDbPath) {
  try {
    const flipped = _isDomainFlipped(domain);
    return await getDomainWriterClient(domain, baseDbPath, { flipped });
  } catch {
    return null;
  }
}

async function write(op, args = {}, opts = {}) {
  const stamped = _stampOpts(op, args, opts);
  const client = _injected.dbOwnerClient;
  if (client) return client.request(op, args, stamped);
  const dbPath = _resolveDbPath();
  // Domain-aware routing and flip-aware
  // (see resolveDbOwnerWriterClient above). Flag OFF: this whole block is skipped —
  // dispatch is byte-identical to before this stage (the single
  // requestOnActiveDbOwner(dbPath, ...) call below, unchanged). Flag ON, a real
  // (non-'unclassified') domain was resolved, AND that domain has actually flipped:
  // route to that domain's own owner-worker client (lib/domain-writer-router.js),
  // lazily starting it if this is the first write to that domain. Flag ON but the
  // domain has NOT flipped yet: resolveDbOwnerWriterClient resolves back to the base
  // file (pre-flip, the base file is still authoritative), so this still falls through
  // to the identical requestOnActiveDbOwner(dbPath, ...) dispatch below. Any failure to
  // resolve/start a domain writer also falls through — a domain-routing bug must never
  // be worse than pre-split behavior.
  if (isDomainSplitEnabled() && stamped.domain && stamped.domain !== 'unclassified') {
    const domainClient = await resolveDbOwnerWriterClient(stamped.domain, dbPath);
    if (domainClient) return domainClient.request(op, args, stamped);
  }
  return requestOnActiveDbOwner(dbPath, op, args, stamped);
}

// dal.tx(op, args, opts) — delegates to the existing owner-worker transaction
// mechanism. Note (see non-goal: no scheduler on schedulers): the
// owner-worker path does not expose a generic "batch N named ops atomically" primitive
// today — atomicity is a property of an INDIVIDUAL op's implementation (many mutation
// functions already wrap their statements in a single `d.transaction()`, e.g.
// createTerminalDraftImage / purgeTerminalDraftImage / deleteCtmSession — see
// db.js's enqueueOwnerWrite call sites). So for a single atomic op, dal.tx(op, args,
// opts) is dal.write(op, args, opts) with `atomic: true` stamped into opts (inert
// metadata, same as domain/dalMode — it does not change dispatch). Passing an array
// (a request for a NEW multi-op atomic batch primitive) is explicitly out of scope for
// now and throws rather than silently running the ops non-atomically.
async function tx(op, args = {}, opts = {}) {
  if (Array.isArray(op)) {
    const err = new Error(
      'dal.tx: multi-op atomic batches are not implemented in P0 — the owner-worker has '
      + 'no generic batch-transaction primitive today (non-goal: no scheduler '
      + 'on schedulers). Use a single op whose implementation already wraps its statements '
      + 'in one d.transaction(), or wait for the physical-split work.',
    );
    err.code = 'CTM_DAL_TX_BATCH_NOT_IMPLEMENTED';
    throw err;
  }
  return write(op, args, { ...opts, atomic: true });
}

function isConsolidated() {
  return CTM_DAL_CONSOLIDATED;
}

module.exports = {
  read,
  write,
  tx,
  configure,
  reset,
  resolveDomain,
  isBaseResidentOp,
  resolveDbOwnerWriterClient,
  resolveFlipAwareReadDbPath,
  isConsolidated,
  CTM_DAL_CONSOLIDATED,
};
