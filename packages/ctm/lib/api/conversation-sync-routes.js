'use strict';

// The CTM-served
// conversation-history feed. Unlike the brain/v2 family (lib/api/memory-sync-routes.js), these
// three routes are NOT proxies: transcription history lives in CTM's own task-manager.db, so the
// hub speaks to a member's CTM directly and no Memda hop is involved.
//
//   GET  /api/sync/conversation/v2/vector  -> { ok, instanceId, vector, seedDone }
//   POST /api/sync/conversation/v2/changes { since, limit } -> { ok, entries, more, seedDone }
//   POST /api/sync/conversation/v2/apply   { sourceInstanceId, entries } -> { ok, applied, skipped, vector }
//
// Auth is NOT evaluated here — lib/auth-rules.js carries the three rows (scope `sync`, no step-up,
// NOT peerControl: the pool credential the hub already dials `/api/sync/brain/v2/*` with authorizes
// them), and a route with no rule is 403 auth_rule_missing by design, so the rule rows and these
// registrations land together. A body over the 8 MiB cap is 413 before any DB work.
//
// The clock seed is driven from here rather than at boot: each `/vector` and
// `/changes` call advances THIS node's seed by one bounded page, so a member with pre-existing
// history finishes seeding over the first few hub ticks and boot stays free of the work.
//
// That seed page, the
// store DDL and every read/write below run in the DB-OWNER WORKER, never on this thread. Each
// handler awaits one closed owner action through the injected `runMutation`
// (`runMutation -> server.js _runCtmDbWorkerOp('runDbMutation', …) -> db.js
// DB_OWNER_MUTATION_ACTIONS -> lib/conversation-sync.js owner*`). Doing this work here is what
// made every member's /vector answer 500: the main-thread request-zone guard refuses a main-DB
// op inside a request (lib/main-db-census.js, CTM_MAIN_DB_REQUEST_FORBIDDEN). The three reply
// shapes are unchanged — only where the work runs changed.

const { registerApiRoutes } = require('../api-router');
// The fleet storage
// brand handshake. Every route below is gated on it — see _gated().
// The named code this leg's 409 carries when it refuses a brand the OPEN window names — the
// "this leg is excluded from the window" answer (see _gated). It is required from the ONE definition
// in packages/shared/storage-brand.js, never re-spelled here, so the gate and the dialling side that
// recognises it cannot drift apart. Closed (or flag off) it can never be sent: the window then names
// no brand at all.
const { enforceStorageBrand, resolveStorageBrand, CONVERSATION_LEG_EXCLUDED_FROM_WINDOW } = require('@memda/shared/storage-brand');
// The ACCEPTED SET the gate below
// compares against, from the brand-window control plane (never re-derived here and never read off the
// window record). With no window open — the state in every build until an owner opens one — this is
// exactly `[mine]`, so `_gated` refuses and admits precisely what it did before. The set is built from
// the brand table, so this file spells no brand of its own and reads correctly in either layout.
const { acceptedBrandsFor } = require('../brand-window-control');
// The ONE origin-selector contract lives in lib/conversation-sync.js, so the route's own
// pre-owner validation and the storage layer's refusal can never disagree about what is valid.
const conversationSync = require('../conversation-sync');
// The ONE shared receiver front. Each handler
// classifies the request against the pure population policy BEFORE it reads a body or runs an owner
// action; a CONFIGURED request is additionally whole-page inspected and bound to its durable origin
// before the owner action. The brand handshake (_gated) stays the outer wall.
const populationReceiver = require('../population-data-receiver');
// The raw typed-protocol header the replica note is keyed on (never a normalized value).
const POPULATION_ASSIGNMENT_HEADER = require('../population-data-policy').HEADER_ASSIGNMENT.toLowerCase();
// The ONE place the closed private custody context is derived — from the
// SERVER's own resolved principal, never from a body, a header, an actor label or a context field.
const { derivePairedServiceCustody } = require('../conversation-replica-custody');

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const BODY_TOO_LARGE = 'request_body_too_large';
const OWNER_UNAVAILABLE = 'conversation_sync_owner_unavailable';
const INVALID_ORIGIN_SELECTOR = 'invalid_origin_selector';
const SELECTOR_KEYS = Object.freeze(['scope', 'originInstanceId']);
const ACK_SELECTOR_KEY = 'responseOriginInstanceId';
const DOMAIN = 'conversation';

let _deps = null;

function configure({ dbModule, readJsonRequestBody, sendJsonResponse, seedPageLimit, runMutation, storageBrand, populationReceiver: injectedReceiver } = {}) {
  _deps = { dbModule, readJsonRequestBody, sendJsonResponse, seedPageLimit, runMutation, storageBrand, populationReceiver: injectedReceiver };
}

/**
 * The shared receiver — the injected one when wired, else the process-wide singleton (LEGACY
 * until init13 configures it, so a process with no population feature keeps today's behaviour).
 */
function _receiver() {
  const injected = _deps ? _deps.populationReceiver : undefined;
  return injected === undefined || injected === null ? populationReceiver : injected;
}

/**
 * The refusal BODY. Always `{ok:false, error:code}` — plus, for the two revision-fencing
 * answers, what a stale sender needs in order to act. Every other code is unchanged.
 */
function _refusalBody(decision, fallbackCode) {
  const code = (decision && decision.code) || fallbackCode;
  const body = { ok: false, error: code };
  if (code === 'population_moved' || code === 'population_assignment_newer') {
    if (code === 'population_moved') body.primaryInstanceId = (decision && decision.primaryInstanceId) || '';
    body.assignmentRevision = Number.isSafeInteger(decision && decision.assignmentRevision)
      ? decision.assignmentRevision
      : null;
  }
  return body;
}

/** Classify (configured traffic), refusing with the decision's own named status/code first. */
function _classifyOrRefuse(req, res) {
  const decision = _receiver().classify(req, DOMAIN);
  if (decision && decision.ok === true) return decision;
  _send(res, (decision && decision.status) || 409, _refusalBody(decision, 'population_setup_required'));
  return null;
}

/** The whole-page inspection + awaited binding, refused with its own named status/code. */
async function _inspectAndBindOrRefuse(req, res, decision, body) {
  const bound = await _receiver().inspectAndBind(req, decision, body);
  if (bound && bound.ok === true) return bound;
  _send(res, (bound && bound.status) || 409, _refusalBody(bound, 'population_binding_failed'));
  return null;
}

/**
 * A CONFIGURED read is classified BEFORE any owner action. An own-origin read
 * must name the exact `originInstanceId` (never the untyped `scope=local-origin` bulk selector) and
 * any existing source binding is only COMPARED — a read never creates one. A replica read is the
 * assignment's exact primary (already enforced by the policy), i.e. the ONE permitted full-vector
 * standby/offline read.
 */
/**
 * The configured READ guard, shared by /vector and /changes.
 *   * own-origin — exact `originInstanceId`, NO `scope`, a durable-binding compare (which
 *     re-checks the current digest/admission/ACK after its awaited owner read), and a `since` object
 *     with AT MOST ONE key that must BE that origin (so a leaf can never pull the whole home).
 *   * replica — the policy's permitted full read: no per-origin selector at all.
 */
async function _configuredReadSelector(req, res, decision, { origin, scope, since } = {}) {
  if (decision.mode === 'legacy') return true;
  const hasSelector = (value) => value !== undefined && value !== null && value !== '';
  if (decision.mode === 'own-origin') {
    if (!hasSelector(origin) || hasSelector(scope)) {
      _send(res, 400, { ok: false, error: 'population_read_selector_required' });
      return false;
    }
    const binding = await _receiver().readBinding(req, decision);
    if (!binding || binding.ok !== true) {
      _send(res, (binding && binding.status) || 503, { ok: false, error: (binding && binding.code) || 'population_origin_owner_unavailable' });
      return false;
    }
    if (binding.binding && binding.binding.originInstanceId !== origin) {
      _send(res, 409, { ok: false, error: 'population_origin_mismatch' });
      return false;
    }
    if (since !== undefined && since !== null) {
      if (typeof since !== 'object' || Array.isArray(since)) {
        _send(res, 400, { ok: false, error: 'population_read_selector_required' });
        return false;
      }
      const keys = Object.keys(since);
      if (keys.length > 1 || (keys.length === 1 && keys[0] !== origin)) {
        _send(res, 400, { ok: false, error: 'population_read_selector_required' });
        return false;
      }
    }
    return true;
  }
  if (hasSelector(scope) || hasSelector(origin)) {
    _send(res, 400, { ok: false, error: 'population_read_selector_required' });
    return false;
  }
  return true;
}

/** Record an ACTUAL replica apply — post-success only, raw header, explicit marker. */
function _noteReplicaApplied(domain, req, body) {
  try {
    const mod = require('../population-data');
    if (!mod || typeof mod.noteReplicaApplied !== 'function') return undefined;
    const digest = req && req.headers ? req.headers[POPULATION_ASSIGNMENT_HEADER] : undefined;
    return mod.noteReplicaApplied({
      domain,
      assignmentDigest: typeof digest === 'string' ? digest : '',
      complete: !!(body && body.populationMore === false),
    });
  } catch {
    return undefined; // expected: a note failure never fails the request
  }
}

// The one seam to the DB-owner worker. Unconfigured (or configured with a non-function) means the
// feed cannot run at all, so every route answers 503 rather than doing the work in-zone.
function _ownerRun() {
  const run = _deps && _deps.runMutation;
  return typeof run === 'function' ? run : null;
}

function _send(res, status, payload) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, payload || {});
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

// The GET /vector selector, read from the query. A duplicated, mixed, unknown or
// out-of-bounds value is refused HERE (400, before any owner action), and only the keys the caller
// sent are carried on — a legacy call sends none, so the owner never sees `{ scope: undefined }`.
function _querySelector(url) {
  const params = url && url.searchParams ? url.searchParams : null;
  const raw = {};
  for (const key of SELECTOR_KEYS) {
    const values = params && typeof params.getAll === 'function' ? params.getAll(key) : [];
    if (values.length > 1) throw conversationSync.invalidOriginSelectorError(`${key} must appear at most once`);
    if (values.length === 1) raw[key] = values[0];
  }
  return conversationSync.parseOriginSelector(raw) === null ? {} : raw;
}

// The selector fields a POST body actually carried (presence, not truthiness: an explicitly
// invalid value must reach the storage layer and be refused there).
function _presentFields(body) {
  const out = {};
  for (const key of [...SELECTOR_KEYS, ACK_SELECTOR_KEY]) {
    if (Object.prototype.hasOwnProperty.call(body, key)) out[key] = body[key];
  }
  return out;
}

// THIS node's storage brand — `settings.storage_brand` through the db module's getSetting,
// else the build brand. Production passes the control snapshot (the in-memory settings mirror, so no
// main-DB statement runs on the request thread); a test passes a stub dbModule; absent both, the
// build brand. Resolved per request (never cached) so a settings change is picked up on the next
// dial; the helper falls back to the build brand when the source is absent or the read fails.
function _storageBrand() {
  return resolveStorageBrand(_deps && (_deps.storageBrand !== undefined ? _deps.storageBrand : _deps.dbModule));
}

// The one gate every route in this family passes through. It ALWAYS stamps
// X-CTM-Storage-Brand on the response, and on a missing/foreign brand answers
// 409 { ok:false, error:'storage_brand_mismatch', mine, theirs } and stops — BEFORE any body read
// and before any owner action, so a foreign-brand peer never writes a conversation row here.
//
// This leg is EXCLUDED from a brand window, so `accepted` is `[mine]` and ONLY `[mine]`,
// window open or closed — an open window must never widen what this leg accepts. The two sibling
// gates (lib/api/memory-sync-routes.js, lib/api/population-history.js) keep `acceptedBrandsFor(mine)`
// and are unchanged. The reason is data, not policy: a turn's id is minted from a hash whose input
// carries the provider token RAW, and the canonical token is the brand word itself — so the SAME
// logical turn keys to two different ids on the two build families, and no reader-side normalisation
// can merge them. Admitting a peer here would store one turn twice: duplicated history, not lost
// history, and wrong. `mine` is resolved ONCE, so the set and the comparison it feeds can never
// disagree about which brand this node is.
//
// The window control plane is still READ, for exactly one purpose: to let a refused peer tell "this
// leg does not participate in the window" apart from "you are a foreign brand". A peer the open
// window NAMES is answered `conversation_leg_excluded_from_window`; a brand the window never named
// keeps the plain `storage_brand_mismatch`. With no window open (and in every state while the
// capability flag is off) the window set is exactly `[mine]`, which no refusal can name, so the
// response is byte-for-byte what it was before this change.
function _gated(handler) {
  return (req, res, url) => {
    const mine = _storageBrand();
    return enforceStorageBrand(req, res, {
      mine,
      sendJson: _send,
      accepted: [mine],
      windowExclusion: { brands: acceptedBrandsFor(mine), code: CONVERSATION_LEG_EXCLUDED_FROM_WINDOW },
    })
      ? handler(req, res, url)
      : undefined;
  };
}

async function _readBody(req) {
  const reader = _deps && _deps.readJsonRequestBody;
  if (typeof reader !== 'function') return { ok: true, body: undefined };
  try {
    return { ok: true, body: await reader(req, { limitBytes: MAX_BODY_BYTES }) };
  } catch (err) {
    return { ok: false, tooLarge: !!(err && err.message === BODY_TOO_LARGE) };
  }
}

async function _handleVector(req, res, url) {
  const decision = _classifyOrRefuse(req, res);
  if (!decision) return undefined;
  const run = _ownerRun();
  if (!run) return _send(res, 503, { ok: false, error: OWNER_UNAVAILABLE });
  const params = url && url.searchParams ? url.searchParams : null;
  if (!(await _configuredReadSelector(req, res, decision, {
    origin: params ? params.get('originInstanceId') : null,
    scope: params ? params.get('scope') : null,
  }))) return undefined;
  let selector;
  try {
    selector = _querySelector(url);
  } catch {
    // Refused before the owner action — nothing is seeded and nothing is read.
    return _send(res, 400, { ok: false, error: INVALID_ORIGIN_SELECTOR });
  }
  try {
    const vector = await run('conversationSyncVector', [{ seedPageLimit: _deps.seedPageLimit, ...selector }]);
    return _send(res, 200, { ok: true, ...vector });
  } catch (err) {
    return _send(res, 500, { ok: false, error: 'conversation_vector_failed', detail: String(err?.message || err).slice(0, 200) });
  }
}

async function _handleChanges(req, res, url) {
  const decision = _classifyOrRefuse(req, res);
  if (!decision) return undefined;
  const run = _ownerRun();
  if (!run) return _send(res, 503, { ok: false, error: OWNER_UNAVAILABLE });
  const params = url && url.searchParams ? url.searchParams : null;
  // The owner action receives the BODY fields, so a configured
  // request must name its selector in the BODY. A query selector is refused OUTRIGHT — otherwise a
  // query-only origin would clear the front guard while the owner ran the full/wrong feed.
  if (decision.mode !== 'legacy' && params && (params.has('originInstanceId') || params.has('scope'))) {
    return _send(res, 400, { ok: false, error: 'population_read_selector_required' });
  }
  const read = await _readBody(req);
  if (!read.ok) return _send(res, 413, { ok: false, error: 'payload_too_large' });
  const body = (read.body && typeof read.body === 'object') ? read.body : {};
  if (decision.mode !== 'legacy') {
    // A CONFIGURED changes read carries the SAME typed-origin guard as /vector, taken
    // from the BODY — the own-origin source names exactly ONE origin (no `scope`) and a single-key
    // `since` cursor; the replica page is the policy's permitted full read.
    const inBody = (key) => Object.prototype.hasOwnProperty.call(body, key);
    if (!(await _configuredReadSelector(req, res, decision, {
      origin: inBody('originInstanceId') ? body.originInstanceId : undefined,
      scope: inBody('scope') ? body.scope : undefined,
      since: body.since,
    }))) return undefined;
  }
  // A changes page neither binds an origin nor ACKs a sequence: it is a read, not an upload.
  try {
    const page = await run('conversationSyncChanges', [{
      since: body.since,
      limit: body.limit,
      seedPageLimit: _deps.seedPageLimit,
      ..._presentFields(body),
    }]);
    // The negotiation flag the page was actually read under travels with the page. It is a
    // statement about THIS store's schema, never a claim about the caller's authority.
    return _send(res, 200, {
      ok: true, entries: page.entries, more: page.more, seedDone: page.seedDone, origin_schema: page.origin_schema,
    });
  } catch (err) {
    if (err && err.code === 'CONVERSATION_SYNC_INVALID_ORIGIN_SELECTOR') {
      return _send(res, 400, { ok: false, error: INVALID_ORIGIN_SELECTOR, detail: String(err.message || err).slice(0, 200) });
    }
    return _send(res, 500, { ok: false, error: 'conversation_changes_failed', detail: String(err?.message || err).slice(0, 200) });
  }
}

async function _handleApply(req, res) {
  // Classification is FIRST (after the brand wall) — before any body read and before the
  // owner action, so a configured refusal costs zero apply/ACK/vector/seed/file mutations.
  const decision = _classifyOrRefuse(req, res);
  if (!decision) return undefined;
  const run = _ownerRun();
  if (!run) return _send(res, 503, { ok: false, error: OWNER_UNAVAILABLE });
  // The custody context comes from the ACTUAL server-resolved principal (`req.ctmAuth`, set by
  // the auth middleware) and from nothing else. `derivePairedServiceCustody` requires an authenticated
  // machine-pool/sync-peer principal with the sync scope and a bounded peer identity; a body field, a
  // header, an actor label or a request-supplied context can never choose the custody kind.
  const custody = derivePairedServiceCustody(req && req.ctmAuth);
  const read = await _readBody(req);
  if (!read.ok) return _send(res, 413, { ok: false, error: 'payload_too_large' });
  const body = (read.body && typeof read.body === 'object') ? read.body : {};
  if (decision.mode !== 'legacy') {
    // The page's ASSERTED source is compared with the principal THIS SERVER authenticated
    // BEFORE the durable origin binding is written and before any owner action — the same rule the
    // legacy path applies below, so a mismatched claim costs zero bindings and zero mutations on
    // BOTH paths. The configured path keeps the SOURCE ORIGINAL — no trim, no coercion; the policy's
    // own whole-page guard validated it byte-for-byte, and this comparison is on that exact value.
    const rawSource = typeof body.sourceInstanceId === 'string' ? body.sourceInstanceId : '';
    if (!rawSource) return _send(res, 400, { ok: false, error: 'source_instance_required' });
    if (custody && custody.peer_instance_id !== rawSource) {
      return _send(res, 403, { ok: false, error: 'sync_source_peer_mismatch' });
    }
    const bound = await _inspectAndBindOrRefuse(req, res, decision, body);
    if (!bound) return undefined;
    try {
      const result = await run('conversationSyncApply', [{
        sourceInstanceId: rawSource,
        entries: Array.isArray(body.entries) ? body.entries : [],
        ..._presentFields(body),
        // The private transport context (derived from `req.ctmAuth` alone) and the page's own
        // negotiated flag travel to the owner half as transport data. Neither is authority by itself:
        // the owner re-validates the closed context and admits an entry's stored document only for
        // the exact item it names.
        context: custody,
        originSchema: body.origin_schema,
      }]);
      const sent = _send(res, 200, { ok: true, applied: result.applied, skipped: result.skipped, vector: result.vector });
      // The note is taken ONLY after the ACTUAL awaited owner apply succeeded, and the
      // response carries ok:true. `complete` comes from the primary's own explicit marker.
      if (decision.mode === 'replica') _noteReplicaApplied('conversation', req, body);
      return sent;
    } catch (err) {
      const code = err && err.code;
      if (code === 'CONVERSATION_SYNC_ENTRIES_TOO_LARGE') return _send(res, 413, { ok: false, error: 'too_many_entries' });
      if (code === 'CONVERSATION_SYNC_INVALID_ORIGIN_SELECTOR') {
        return _send(res, 400, { ok: false, error: INVALID_ORIGIN_SELECTOR, detail: String(err.message || err).slice(0, 200) });
      }
      return _send(res, 500, { ok: false, error: 'conversation_apply_failed', detail: String(err?.message || err).slice(0, 200) });
    }
  }
  const rawSource = typeof body.sourceInstanceId === 'string' ? body.sourceInstanceId : '';
  const sourceInstanceId = String(body.sourceInstanceId || '').trim();
  if (!sourceInstanceId) return _send(res, 400, { ok: false, error: 'source_instance_required' });
  // A paired service attests the facts it SERVES, so the page it sends must name IT. This comparison
  // is on the EXACT asserted bytes — the page's untrimmed claim against the authenticated peer — and it
  // happens BEFORE any owner action (no DB work, no dispatch). A padding-only claim (`' box-2 '`) is
  // therefore a mismatch for a PAIRED caller: the trim below never normalizes a claim into another
  // principal's identity.
  if (custody && custody.peer_instance_id !== rawSource) {
    return _send(res, 403, { ok: false, error: 'sync_source_peer_mismatch' });
  }
  // An UNPAIRED caller keeps the historical legacy contract unchanged: the trimmed claim is what the
  // owner action receives (main's behaviour, pinned by the legacy-path test in this file).
  try {
    const result = await run('conversationSyncApply', [{
      sourceInstanceId,
      entries: Array.isArray(body.entries) ? body.entries : [],
      ..._presentFields(body),
      // The private transport context and the page's own negotiated flag. Neither is authority by
      // itself: the owner half re-validates the closed context and admits an entry's stored document
      // only for the exact item it names.
      context: custody,
      originSchema: body.origin_schema,
    }]);
    return _send(res, 200, { ok: true, applied: result.applied, skipped: result.skipped, vector: result.vector });
  } catch (err) {
    const code = err && err.code;
    if (code === 'CONVERSATION_SYNC_ENTRIES_TOO_LARGE') return _send(res, 413, { ok: false, error: 'too_many_entries' });
    // The coded origin-selector refusal is a 400 (never a 500) — the same mapping the
    // conversation feed's own GET query uses.
    if (code === 'CONVERSATION_SYNC_INVALID_ORIGIN_SELECTOR') {
      return _send(res, 400, { ok: false, error: INVALID_ORIGIN_SELECTOR, detail: String(err.message || err).slice(0, 200) });
    }
    return _send(res, 500, { ok: false, error: 'conversation_apply_failed', detail: String(err?.message || err).slice(0, 200) });
  }
}

// The route table, unwrapped. register() puts every one of them behind _gated() so a new route
// cannot be added here and silently skip the brand handshake.
const ROUTES = [
  { method: 'GET', path: '/api/sync/conversation/v2/vector', handler: (req, res, url) => _handleVector(req, res, url) },
  { method: 'POST', path: '/api/sync/conversation/v2/changes', handler: (req, res, url) => _handleChanges(req, res, url) },
  { method: 'POST', path: '/api/sync/conversation/v2/apply', handler: (req, res, url) => _handleApply(req, res, url) },
];

function register() {
  registerApiRoutes('conversation-sync', ROUTES.map((route) => ({ ...route, handler: _gated(route.handler) })));
}

module.exports = { configure, register };
