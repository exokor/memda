'use strict';

// The wire surface of the bounded population runtime.
//
//   POST /api/population/interest   the leaf's constant-size renewal (peer bearer: scope `read` +
//                                   peerControl, no step-up — lib/auth-rules.js owns the row; the
//                                   flag is what makes the route reachable by the paired machine,
//                                   and this handler is what limits it to a real peer identity)
//   GET  /api/population/status     an ordinary authorized read: the safe runtime snapshot plus the
//                                   partial application-byte traffic counters and the
//                                   bounded replication-outcome snapshot, for diagnostics only
//
// WHAT THIS MODULE IS NOT. It never writes an assignment (the owner routes in lib/api/hub-role.js
// own that), never enumerates a roster, never returns a catalog and never turns a body field into an
// identity. `peerId` comes from `req.ctmAuth.peerInstanceId` ONLY — a body/header/query "actor" is
// never read — and the handler independently requires an authenticated call with a non-empty peer
// instance id even when the caller is a local owner or a read principal.
//
// The response to an accepted interest is the FIXED ACK, nothing else: no snapshot, no roster, no
// configuration echo. The status read returns copies of the runtime's own state (see
// lib/population-runtime.js `snapshot()`), so a caller can never mutate what the runtime holds.

const { registerApiRoutes } = require('../api-router');
const runtimeModule = require('../population-runtime');
// The ONE spelling of the revision header (lib/population-data-policy.js owns it), so the
// interest route reads exactly what the transports write.
const { HEADER_REVISION } = require('../population-data-policy');
// The read-through
// surface `POST /api/population/read` is a SIBLING of this module (lib/api/population-read.js). It is
// wired through here — sparse pass of the reader/writer this entrypoint already owns — so
// server/init/13.js needs no new composition step and no second registration site exists for the
// population family.
const populationReadApi = require('./population-read');
// The bounded
// in-process replication-outcome recorder whose snapshot the status read publishes. It is a READ of
// module state — no I/O, no db, no socket — and the response's existing fields are untouched.
const replicationOutcomes = require('../replication-outcomes');

// The interest body is a constant 3-field object; the wire cap is generous next to it and
// deliberately far below any bulk payload.
const INTEREST_BODY_LIMIT_BYTES = 1024;

const SAFE_ERROR_FIELDS = Object.freeze(['field', 'peerInstanceId', 'primaryInstanceId']);

let _deps = {
  runtime: runtimeModule,
  readJsonRequestBody: null,
  sendJsonResponse: null,
  traffic: null,
  data: null,
  history: null,
  // The replication-outcome recorder (`.snapshot()`) and the legacy round's own last verdict
  // (`memorySyncStatus()`). Both default to the PRODUCTION modules at call time; a test injects its
  // own objects/functions, exactly as it already injects `runtime` and `traffic`.
  replication: null,
  legacyRound: null,
  // The owner db proxy (`db.populationHistoryMutate`, the same closed action
  // lib/api/population-history.js awaits) and this box's population configuration (for the pool id —
  // never a body field). Both default to a LAZY require at call time, so this file needs no new
  // composition step in server/init/13.js and a test can inject its own objects.
  db: null,
  population: null,
};

function _defaultDeps() {
  return {
    runtime: runtimeModule,
    readJsonRequestBody: null,
    sendJsonResponse: null,
    traffic: null,
    replication: null,
    legacyRound: null,
    data: null,
    history: null,
    db: null,
    population: null,
  };
}

function configure(deps = {}) {
  _deps = { ..._deps, ...(deps && typeof deps === 'object' ? deps : {}) };
  const shared = {};
  for (const key of ['readJsonRequestBody', 'sendJsonResponse']) {
    if (deps && deps[key] !== undefined && deps[key] !== null) shared[key] = deps[key];
  }
  if (Object.keys(shared).length) populationReadApi.configure(shared);
}

function _resetForTests() {
  _deps = _defaultDeps();
  runtimeModule._resetForTests();
  populationReadApi._resetForTests();
}

function sendJson(res, status, payload) {
  if (typeof _deps.sendJsonResponse === 'function') {
    _deps.sendJsonResponse(res, status, payload);
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

/** A refusal is its NAMED business code plus, at most, the closed fields below. */
function fail(res, code, extra) {
  const status = runtimeModule.statusForCode(code) || 500;
  const body = { ok: false, code: String(code) };
  for (const field of SAFE_ERROR_FIELDS) {
    const value = extra ? extra[field] : undefined;
    if (typeof value === 'string' && value) body[field] = value;
  }
  // The revision-fencing answers additionally carry the revision THIS machine holds — a
  // number, never a caller-supplied string, and never present on any other refusal.
  if (extra && Number.isSafeInteger(extra.assignmentRevision)
    && (code === 'population_moved' || code === 'population_assignment_newer')) {
    body.assignmentRevision = extra.assignmentRevision;
  }
  sendJson(res, status, body);
}

/**
 * A bounded JSON body read. The production reader (`handleMemda.readJsonRequestBody`) enforces the
 * limit and signals it with the plain `request_body_too_large` message; the local stream reader is
 * the same contract, so an oversize body is a 413 either way and never an empty success.
 */
function readJsonSafe(req) {
  if (typeof _deps.readJsonRequestBody === 'function') {
    return Promise.resolve()
      .then(() => _deps.readJsonRequestBody(req, { limitBytes: INTEREST_BODY_LIMIT_BYTES }))
      .then((body) => ({ ok: true, body: body && typeof body === 'object' ? body : {} }))
      .catch((error) => {
        const code = String((error && error.code) || '');
        const message = String((error && error.message) || '');
        if (code === 'request_body_too_large' || message === 'request_body_too_large' || Number(error && error.status) === 413) {
          return { ok: false, status: 413, code: 'population_request_too_large' };
        }
        return { ok: false, status: 400, code: 'population_request_invalid' };
      });
  }
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > INTEREST_BODY_LIMIT_BYTES) {
        chunks.length = 0; // stop buffering at the limit; the extra bytes are dropped
        finish({ ok: false, status: 413, code: 'population_request_too_large' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) { finish({ ok: true, body: {} }); return; }
      try {
        const parsed = JSON.parse(text);
        finish({ ok: true, body: parsed && typeof parsed === 'object' ? parsed : {} });
      } catch { finish({ ok: false, status: 400, code: 'population_request_invalid' }); }
    });
    req.on('error', () => finish({ ok: false, status: 400, code: 'population_request_invalid' }));
    req.on('aborted', () => finish({ ok: false, status: 400, code: 'population_request_invalid' }));
    req.on('close', () => { if (!req.complete) finish({ ok: false, status: 400, code: 'population_request_invalid' }); });
  });
}

/**
 * The caller's identity, from the AUTH CONTEXT only (lib/auth-context.js resolves the peer bearer
 * and its instance id). A local owner or a read principal is NOT a population source: the handler
 * requires `authenticated === true` AND a non-empty `peerInstanceId`, whatever else the auth context
 * says — the router's rule row is the wall, this is the independent second check.
 */
function authenticatedPeerId(req) {
  const auth = req && req.ctmAuth;
  if (!auth || auth.authenticated !== true) return '';
  return typeof auth.peerInstanceId === 'string' ? auth.peerInstanceId : '';
}

/**
 * The caller's RAW revision header, on its ORIGINAL value — the runtime owns the
 * canonical-decimal rule, so this only reads the name.
 */
function revisionHeader(req) {
  if (!req || !req.headers || typeof req.headers !== 'object') return undefined;
  const lower = HEADER_REVISION.toLowerCase();
  return Object.prototype.hasOwnProperty.call(req.headers, lower) ? req.headers[lower] : undefined;
}

async function handleInterest(req, res) {
  const peerId = authenticatedPeerId(req);
  if (!peerId) { fail(res, 'population_peer_required'); return; }
  const parsed = await readJsonSafe(req);
  if (!parsed.ok) { fail(res, parsed.code); return; }
  let result = null;
  // A mis-composed runtime (or a dependency that throws inside it) refuses — it never 500s and never
  // answers a success it cannot justify.
  try {
    result = _deps.runtime.acceptInterest(peerId, parsed.body, { assignmentRevision: revisionHeader(req) });
  } catch { result = null; }
  if (!result || result.ok !== true) {
    fail(res, (result && result.code) || 'population_request_invalid', result);
    return;
  }
  // The FIXED ACK, and nothing else.
  sendJson(res, 200, result.ack);
}

async function handleStatus(_req, res) {
  let runtime = null;
  try { runtime = _deps.runtime.snapshot(); } catch { runtime = null; } // expected: a mis-composed runtime answers an empty snapshot, never a 500
  let traffic = null;
  if (typeof _deps.traffic === 'function') {
    try { traffic = _deps.traffic(); } catch { traffic = null; } // expected: diagnostics never fail the read
  }
  // WHY replication is or is not moving becomes readable from the SAME ordinary status read —
  // the bounded per-{path, peer, domain} outcome rings/counters (lib/replication-outcomes.js) plus
  // the legacy round's own last verdict (lib/memory-sync.js `memorySyncStatus()`), so an operator can
  // tell "the legacy round was skipped because a population is configured" from "the native feed is
  // refused population_not_admitted". Both are COPIES of in-process state: no I/O on this thread, no
  // row content, and neither can ever fail the read (the existing fields stay byte-compatible).
  let replication = null;
  try {
    const recorder = _deps.replication && typeof _deps.replication.snapshot === 'function'
      ? _deps.replication
      : replicationOutcomes;
    replication = recorder.snapshot();
  } catch { replication = null; } // expected: diagnostics never fail the read
  let legacyRound = null;
  try {
    const reader = typeof _deps.legacyRound === 'function'
      ? _deps.legacyRound
      : () => require('../memory-sync').memorySyncStatus();
    legacyRound = reader() || null;
  } catch { legacyRound = null; } // expected: an unreadable legacy verdict never fails the read
  const replicationBlock = replication && typeof replication === 'object' ? replication : { ok: false };
  sendJson(res, 200, {
    ok: true, runtime, traffic, data: _dataSnapshot(), history: _historySnapshot(),
    replication: { ...replicationBlock, legacyRound },
  });
}

/**
 * The OWNER/LOCAL transcript
 * back-fill RE-ARM — `POST /api/population/history/rearm-transcripts`, body
 * `{ dryRun?: boolean (default true), limit?: number }`.
 *
 * WHY LOCAL-ONLY. The op recomputes THIS box's eligible session set and enqueues raw-file jobs into
 * THIS box's own journal work list; it is a maintenance action the owner runs on the box that holds
 * the transcripts, never something a pool peer or a shared reach link may drive. It is therefore NOT
 * a peer route: it has its own explicit auth-rule row
 * (`prule.exact('POST', '/api/population/history/rearm-transcripts', 'admin', true, 'remote',
 * { loopbackOnly: true })`, lib/auth-rules/init/02.js, next to the population-assignment rows), so the
 * dispatcher admits this box's own loopback/UI caller and refuses every non-loopback caller
 * `loopback_only` — an unruled route would instead be refused `auth_rule_missing` for EVERY caller
 * (lib/auth-rules/parts/01-rule.js:131). `localRefusal` below is the handler-side second wall,
 * matching this file's convention that the router is the wall and the handler re-checks the caller
 * class (see `authenticatedPeerId`).
 *
 * The pool is the BOX's own configuration (`lib/population-configuration.js#activePoolId`), never a
 * body field, and every decision is the owner store's (db.populationHistoryMutate), AWAITED because
 * the DB owner proxy is asynchronous.
 */
const REARM_PATH = '/api/population/history/rearm-transcripts';

/** This route's OWN status map; a code not here falls through to the store's BUSINESS_STATUS. */
const REARM_API_STATUS = Object.freeze({
  population_request_invalid: 400,
  population_request_too_large: 413,
  population_history_owner_unavailable: 503,
});

/** The store's OWN closed status table (BUSINESS_STATUS), loaded lazily so a unit test needs no store. */
function storeStatusFor(code) {
  const name = String(code || '');
  if (!name) return 0;
  try {
    const { BUSINESS_STATUS } = require('../storage/population-history-store');
    if (BUSINESS_STATUS && typeof BUSINESS_STATUS === 'object' && BUSINESS_STATUS[name]) return BUSINESS_STATUS[name];
  } catch { /* expected: a missing store module keeps the 500 fallback */ }
  return 0;
}

function rearmStatusFor(code) {
  const name = String(code || '');
  return REARM_API_STATUS[name] || storeStatusFor(name) || 500;
}

/** A refusal is its NAMED code plus the status that code maps to; nothing else is echoed. */
function failRearm(res, code) {
  const name = String(code || 'population_request_invalid');
  sendJson(res, rearmStatusFor(name), { ok: false, code: name });
}

/** The owner db proxy: an injected one wins, else the process db module (the lib/api/reach.js pattern). */
function resolveOwnerDb() {
  if (_deps.db && typeof _deps.db.populationHistoryMutate === 'function') return _deps.db;
  try {
    const db = require('../../db');
    return db && typeof db.populationHistoryMutate === 'function' ? db : null;
  } catch { return null; } // expected: no db module reachable (a unit-tier test)
}

/**
 * The handler-side LOCAL wall. A request the dispatcher resolved to a NON-loopback caller is refused
 * here too, whatever the (absent) rule row says; a request with no auth context at all (an in-process
 * or test caller) is not a resolved non-loopback caller and is admitted. Returns true when refused.
 */
function localRefusal(req, res) {
  const auth = req && req.ctmAuth;
  if (auth && auth.isLoopback === false) {
    sendJson(res, 403, { ok: false, code: 'loopback_only' });
    return true;
  }
  return false;
}

async function handleRearmTranscripts(req, res) {
  if (localRefusal(req, res)) return;
  // The pool is this box's OWN configuration, never a body field: a caller cannot name another pool.
  let poolId = '';
  try {
    const population = _deps.population || require('../population-configuration');
    poolId = String(population.activePoolId() || '');
  } catch { poolId = ''; } // expected: an unreadable configuration is "no pool"
  const parsed = await readJsonSafe(req);
  if (!parsed.ok) { failRearm(res, parsed.code); return; }
  const body = parsed.body || {};
  const args = { poolId };
  if (body.limit !== undefined) args.limit = body.limit;
  if (body.dryRun !== undefined) args.dryRun = body.dryRun;
  const db = resolveOwnerDb();
  if (!db) { failRearm(res, 'population_history_owner_unavailable'); return; }
  let result = null;
  try {
    result = await db.populationHistoryMutate('rearmTranscriptFiles', args);
  } catch (error) {
    const code = String((error && error.code) || '');
    failRearm(res, code || 'population_history_owner_unavailable');
    return;
  }
  if (!result || result.ok !== true) {
    failRearm(res, String((result && result.code) || 'population_history_owner_unavailable'));
    return;
  }
  sendJson(res, 200, result);
}

/**
 * The PRODUCER's own
 * bounded snapshot — the tick's role, per-domain refusal reasons and counters — or `null` when no
 * producer can be resolved. Without it, a switch copy phase that sends nothing is
 * invisible from outside the box: the reasons ledger existed but no route published it.
 *
 * The producer is INJECTED when the caller has one (the hosted population worker hands over the very
 * instance it drives) and LAZILY required otherwise, so this read never becomes a second composition
 * site for the population family and `server/init/13.js` stays untouched. Everything is read
 * defensively: an unresolved, throwing or mis-composed producer answers `null`, never a 500.
 */
function _dataSnapshot() {
  try {
    const injected = typeof _deps.data === 'function' ? _deps.data() : _deps.data;
    const producer = injected && typeof injected === 'object' ? injected : require('../population-data');
    return typeof producer.snapshot === 'function' ? producer.snapshot() : null;
  } catch { return null; } // expected: no producer composed (or no snapshot() on it) reads as "no snapshot"
}

/**
 * The HISTORY driver's own
 * bounded snapshot — its role, the named-reason ledger, the lifetime send totals and the last tick's
 * per-recipient results — or `null` when no driver can be resolved. Without it, the silent
 * history tick was invisible from outside the box: the old primary held fanout rows, the standby's
 * `population_history_replicas` was empty, and nothing anywhere named a skip.
 *
 * Same lazy-dep pattern as `_dataSnapshot` above: injected when the caller has the very instance it
 * drives, LAZILY required otherwise, so this read is never a second composition site for the population
 * family and `server/init/13.js` stays untouched. Everything is read defensively: an unresolved,
 * throwing or mis-composed driver answers `null`, never a 500.
 */
function _historySnapshot() {
  try {
    const injected = typeof _deps.history === 'function' ? _deps.history() : _deps.history;
    const driver = injected && typeof injected === 'object' ? injected : require('../population-history');
    return typeof driver.snapshot === 'function' ? driver.snapshot() : null;
  } catch { return null; } // expected: no driver composed (or no snapshot() on it) reads as "no snapshot"
}

function register() {
  registerApiRoutes('population', [
    { method: 'POST', path: '/api/population/interest', handler: handleInterest },
    { method: 'GET', path: '/api/population/status', handler: handleStatus },
    { method: 'POST', path: REARM_PATH, handler: handleRearmTranscripts },
  ]);
  populationReadApi.register();
}

module.exports = {
  configure,
  register,
  _resetForTests,
  authenticatedPeerId,
  readJsonSafe,
  // Exported so the status payload (including the producer snapshot) can be asserted in-process,
  // without a server and without importing lib/api-router (which would pull the whole router into a
  // unit-tier test).
  handleStatus,
  // The re-arm handler and its path, exported so its dry-run/apply/refusal
  // behaviour can be asserted in-process (no server, no port) like handleStatus above.
  handleRearmTranscripts,
  REARM_PATH,
  INTEREST_BODY_LIMIT_BYTES,
};
