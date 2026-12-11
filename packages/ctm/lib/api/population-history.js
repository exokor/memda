'use strict';

// The CTM WIRE SURFACE of the linear history protocol.
//
// POST /api/population/history (the ONE closed endpoint — no URL selector exists to classify)
//
// WHO CALLS IT. Another pool member's CTM: a leaf uploading its OWN origin to this box, or the primary
// feeding this box's replica. There is no local, owner, read or reach-grant path: the caller is
// INDEPENDENTLY proven to be an authenticated peer carrying this box's CURRENT pool secret and
// resolving to a known, enabled, registered source, whatever the auth rule row says.
//
// COMPOSITION ONLY. HTTP mechanics and the caller proof live here; every POPULATION decision is
// lib/population-data-receiver.js's, taken BEFORE a single body byte is read, and its PIN comes from
// the receiver's OWN `contextFor(decision)` (a copy out of its private WeakMap — null for a forged,
// unwired or legacy decision). The decision object itself carries NO poolId/assignmentDigest, so this
// file never reads a phantom field off it. Every WRITE is the owner's bound action
// (`db.populationHistoryMutate(op, args)`) — AWAITED, because the DB owner proxy is asynchronous — with
// a CLOSED op name this file owns; no SQL, table or method name travels through the wire.
//
// FENCES (A/C). `checkCurrent` runs BEFORE and AFTER every await — the body read, the cursor read, the
// upload apply and the replica apply — so a configuration, admission or ACK that moved mid-flight can
// never be answered with a fresh ACK. A success response carries the PINNED assignment digest, and a
// write is reported only when the the rule states `committed === true` with a safe-integer `throughSeq >= 0`.

const { registerApiRoutes } = require('../api-router');
const historyTransport = require('../population-history-transport');
const receiverModule = require('../population-data-receiver');
// The advertised capability list comes from the DRIVER, so this
// route can never drift from the set the driver's own intersection publishes. No cycle: the driver's
// top-level requires are population-data-native + population-history-transport, neither of which reaches
// api-router or this file.
const historyDriver = require('../population-history');
// lib/api/ is ONE level deeper than lib/, so the shared tree is three levels up (lead review: the
// original two-level path did not resolve and killed the whole file at load time).
const { enforceStorageBrand, resolveStorageBrand } = require('@memda/shared/storage-brand');
// The ACCEPTED SET the brand gate in
// `handlePopulationHistory` compares against, from the brand-window control plane (never re-derived
// here and never read off the window record). With no window open — the state in every build until an
// owner opens one — this is exactly `[mine]`, so the gate refuses precisely what it did before. The set
// is built from the brand table, so this file spells no brand of its own and reads in either layout.
const { acceptedBrandsFor } = require('../brand-window-control');

const HISTORY_PATH = historyTransport.HISTORY_PATH;
const BODY_LIMIT_BYTES = historyTransport.MAX_HTTP_BODY_BYTES;
const MAX_PAGE_ENTRIES = 100;
const WIRE_VERSION = 1;
// `afterSeq` is the cursor the SENDER paged from, echoed onto the page so the receiver can
// tell a pruned hole from a missed page. It is OPTIONAL — a page without it is an old sender, and keeps
// the exact `cursor + 1` rule (see the store's `planUploadPage`/`applyReplica`).
//
// `manifests` (a legacy `transcriptWants` request) and `chunks` (a legacy `transcriptChunk`
// request) were the two sender-pushed chunk-transport fields. REMOVED the transport: no code ships a
// transcript file, chunk or manifest between machines any more. The ops stay in the CLOSED set — and the
// fields stay in the envelope — so a not-yet-upgraded peer's frame is still ACKNOWLEDGED (its outbox
// drains) instead of 400-ing, but both ops now do NO file work and write nothing (see the handlers below).
const ENVELOPE_FIELDS = Object.freeze(['v', 'op', 'targetInstanceId', 'entries', 'more', 'seedDone', 'afterSeq', 'manifests', 'chunks']);
const CLOSED_OPS = Object.freeze(['cursor', 'upload', 'replica', 'transcriptWants', 'transcriptChunk']);
// The legacy chunk-transport bounds, kept as LOCAL literals (their one-time owner module no longer exists):
// a wants request names at most 100 manifests (the same page bound the protocol uses) and a chunk request
// carries at most the sender planner's own per-request bound. Validated on the ORIGINAL value, never coerced.
const MAX_WANT_MANIFESTS = 100;
const MAX_CHUNKS_PER_CHUNK_REQUEST = 4;
const ID_RE = /^\S{1,160}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
// One chunk slice is 1 MiB, base64-encoded with a little slack.
const MAX_CHUNK_B64_CHARS = Math.ceil((1 << 20) / 3) * 4 + 8;
// The capabilities THIS build advertises in a cursor answer. It IS the driver's own set
// aliased, not copied, so the wire field and the driver's intersection can never disagree. removed
// 'transcript_manifest_v1' from that set (no manifest is ever requested or shipped).
const NODE_CAPABILITIES = historyDriver.OWN_CAPABILITIES;
const MAX_CAPABILITY_LEN = 64;

// This route's OWN refusals. The owner's coded refusals keep the store's own status (see statusFor),
// so a 409 stays a 409 and an unknown code is the only thing that reads as 500.
const API_STATUS = Object.freeze({
  population_setup_required: 409,
  population_source_cursor_unavailable: 409,
  population_history_receiver_unavailable: 503,
  population_history_owner_unavailable: 503,
  population_history_request_invalid: 400,
  population_history_request_too_large: 413,
  population_history_peer_required: 401,
  population_history_secret_stale: 403,
  population_history_source_unknown: 403,
  population_history_scope_mismatch: 409,
  population_history_target_mismatch: 409,
  population_history_source_mismatch: 409,
  population_history_owner_refused: 409,
  population_history_response_invalid: 502,
});

let _deps = null;
let _registered = false;

function _defaultDeps() {
  return {
    db: null,
    populationReceiver: null,
    readJsonRequestBody: null,
    sendJsonResponse: null,
    storageBrand: null,
    historyProducer: null,
    pool: null,
    machineRegistry: null,
    selfInstanceId: null,
    bearerOf: null,
  };
}

_deps = _defaultDeps();

/** SPARSE: only the keys a caller actually passes are applied, so a default cache survives churn. */
function configure(deps = {}) {
  if (deps && typeof deps === 'object') {
    for (const key of Object.keys(_deps)) {
      if (deps[key] !== undefined && deps[key] !== null) _deps[key] = deps[key];
    }
  }
  return _deps;
}

function _resetForTests() {
  _deps = _defaultDeps();
}

/** TEST ONLY: forget that the route was registered (the router throws on a duplicate registration). */
function _resetRegistrationForTests() {
  _registered = false;
}

/** Idempotent: the router throws on a duplicate exact registration, so the route lands exactly once. */
function register() {
  if (_registered) return;
  _registered = true;
  registerApiRoutes('population-history', [
    { method: 'POST', path: HISTORY_PATH, handler: (req, res, url, params) => handlePopulationHistory(req, res, url, params) },
  ]);
}

/** The store's OWN closed status table, loaded safely: a missing module degrades to this file's map. */
function storeStatusMap() {
  try {
    const { BUSINESS_STATUS } = require('../storage/population-history-store');
    return BUSINESS_STATUS && typeof BUSINESS_STATUS === 'object' ? BUSINESS_STATUS : {};
  } catch {
    return {};
  }
}

function statusFor(code) {
  const name = String(code || '');
  if (API_STATUS[name]) return API_STATUS[name];
  const receiverStatus = receiverModule.RECEIVER_STATUS;
  if (receiverStatus && receiverStatus[name]) return receiverStatus[name];
  const store = storeStatusMap();
  if (store[name]) return store[name];
  // The owner reports a NAMED refusal we do not know: it is a refusal, never a retryable 500.
  return /^[a-z][a-z0-9_]*$/.test(name) ? 409 : 500;
}

function sendJson(res, status, payload) {
  if (typeof _deps.sendJsonResponse === 'function') {
    _deps.sendJsonResponse(res, status, payload);
    return;
  }
  const body = JSON.stringify(payload || {});
  res.writeHead(status, {
    'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store',
  });
  res.end(body);
}

function refuse(res, code, extra = {}) {
  sendJson(res, statusFor(code), { ok: false, code: String(code), ...extra });
  return false;
}

/**
 * Refuse with a POLICY DECISION, carrying the revision-fencing fields a stale sender needs
 * `primaryInstanceId` (only for `population_moved` — where the population moved to) and
 * `assignmentRevision` (the revision this receiver holds). Any other code refuses exactly as before.
 */
function refuseDecision(res, decision, fallbackCode) {
  const code = (decision && decision.code) || fallbackCode;
  const extra = {};
  if (code === 'population_moved' || code === 'population_assignment_newer') {
    if (code === 'population_moved') extra.primaryInstanceId = (decision && decision.primaryInstanceId) || '';
    extra.assignmentRevision = Number.isSafeInteger(decision && decision.assignmentRevision)
      ? decision.assignmentRevision
      : null;
  }
  // A history refusal names the entry it refused — bounded ids and integers only.
  const detail = decision && typeof decision.detail === 'object' ? boundedDetail(decision.detail) : {};
  if (Object.keys(detail).length) extra.detail = detail;
  return refuse(res, code, extra);
}

/* ------------------------------------------------------------------------------------------------
 * The independent caller proof.
 * ---------------------------------------------------------------------------------------------- */

/**
 * Resolve ONE seam to its VALUE. An injected dependency may be the value ITSELF (tests, and the
 * registry module the boot passes) or a LAZY ZERO-ARG FACTORY — the boot injects
 * `pool: () => require('../machine-pool').getMachinePool()` precisely so nothing is held at
 * composition time, and returning that closure as if it were the pool left EVERY request reading a
 * pool it could not call (so every peer secret looked stale). A factory that throws is UNAVAILABLE,
 * never a stale fallback.
 */
function _resolveSeam(injected, loader) {
  let value = injected;
  if (value === undefined || value === null) {
    try {
      value = loader();
    } catch {
      return null;
    }
  }
  if (typeof value === 'function') {
    try {
      value = value();
    } catch {
      return null;
    }
  }
  return value === undefined ? null : value;
}

function heldPool() {
  const pool = _resolveSeam(_deps.pool, () => require('../machine-pool').getMachinePool());
  return pool && typeof pool === 'object' ? pool : null;
}

function machineRows() {
  const registry = _resolveSeam(_deps.machineRegistry, () => require('../machine-registry'));
  if (!registry || typeof registry.listMachines !== 'function') return [];
  try {
    // The ACTUAL `lib/machine-registry.listMachines(deps)` answers `{ machines, hubNetworkSuspect }`;
    // a bare ARRAY is the legacy/test DI shape. Anything else is "no rows", never a crash.
    const rows = registry.listMachines({ db: _deps.db });
    if (Array.isArray(rows)) return rows;
    if (rows && typeof rows === 'object' && Array.isArray(rows.machines)) return rows.machines;
    return [];
  } catch {
    return [];
  }
}

function bearerOf(req) {
  if (typeof _deps.bearerOf === 'function') {
    const value = _deps.bearerOf(req);
    return typeof value === 'string' ? value : '';
  }
  const header = String((req && req.headers && req.headers.authorization) || '');
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : '';
}

function selfId() {
  if (typeof _deps.selfInstanceId === 'function') return String(_deps.selfInstanceId() || '');
  if (typeof _deps.selfInstanceId === 'string') return _deps.selfInstanceId;
  try {
    return String(require('../instance-identity-access').getCachedInstanceId() || '');
  } catch {
    return '';
  }
}

function hasPeerControl(auth) {
  const scopes = auth && auth.scopes;
  if (scopes instanceof Set) return scopes.has('peer-control');
  if (Array.isArray(scopes)) return scopes.includes('peer-control');
  return false;
}

/** A known, ENABLED, registered member of the pool this box holds — read off the cached rows. */
function knownEnabledPoolSource(instanceId) {
  if (!ID_RE.test(String(instanceId || ''))) return false;
  const pool = heldPool();
  if (!pool || typeof pool.isMember !== 'function') return false;
  let member = false;
  try {
    member = pool.isMember(instanceId) === true;
  } catch {
    return false;
  }
  if (!member) return false;
  const row = machineRows().find((candidate) => String((candidate && candidate.instanceId) || '') === instanceId) || null;
  if (!row) return false;
  return Number(row.enabled ?? 1) !== 0;
}

function classifyCaller(req) {
  const auth = req && req.ctmAuth;
  if (!auth || auth.authenticated !== true) return { ok: false, code: 'population_history_peer_required' };
  if (String(auth.source || '') === 'reach-grant') return { ok: false, code: 'population_history_peer_required' };
  const peerId = typeof auth.peerInstanceId === 'string' ? auth.peerInstanceId : '';
  if (!ID_RE.test(peerId)) return { ok: false, code: 'population_history_peer_required' };
  if (!hasPeerControl(auth)) return { ok: false, code: 'population_history_peer_required' };
  const pool = heldPool();
  let current = false;
  if (pool && typeof pool.isCurrent === 'function') {
    try {
      current = pool.isCurrent(bearerOf(req)) === true;
    } catch {
      current = false;
    }
  }
  if (!current) return { ok: false, code: 'population_history_secret_stale' };
  if (!knownEnabledPoolSource(peerId)) return { ok: false, code: 'population_history_source_unknown' };
  return { ok: true, peerId };
}

/* ------------------------------------------------------------------------------------------------
 * The receiver front and its PIN.
 * ---------------------------------------------------------------------------------------------- */

function receiver() {
  const injected = _deps.populationReceiver;
  return injected && typeof injected.classify === 'function' ? injected : receiverModule;
}

/**
 * The decision's REAL pin, straight out of the receiver's private WeakMap. A front that does not
 * expose `contextFor`, or a decision it never produced, yields NO pin — never a phantom field read off
 * the decision object, and never a guessed pool or digest.
 */
function receiverPin(decision) {
  const front = receiver();
  if (!front || typeof front.contextFor !== 'function') return null;
  let pin = null;
  try {
    pin = front.contextFor(decision);
  } catch {
    return null;
  }
  if (!pin || typeof pin.poolId !== 'string' || typeof pin.assignmentDigest !== 'string') return null;
  if (!pin.poolId || !pin.assignmentDigest) return null;
  // `sourceInstanceId` / `primaryInstanceId` are the POLICY's own decision fields (the authenticated
  // caller, and the assignment's primary) — never a phantom the decision does not carry.
  return {
    poolId: pin.poolId,
    assignmentDigest: pin.assignmentDigest,
    sourceInstanceId: typeof decision.sourceInstanceId === 'string' ? decision.sourceInstanceId : '',
    primaryInstanceId: typeof decision.primaryInstanceId === 'string' ? decision.primaryInstanceId : '',
  };
}

/**
 * The CLOSED, BOUNDED identity of a
 * refused entry — ids (≤160 chars) and safe integers ONLY, never an entry payload. The store tags every
 * conflict/gap refusal with these facts; the refusal must name them end to end or the live
 * `history_entry_conflict` is unattributable.
 */
const DETAIL_KEYS = Object.freeze([
  'check', 'sourceInstanceId', 'sourceSeq', 'fanoutSeq', 'expectedSeq', 'actualSeq',
]);
const DETAIL_MARKER = ' detail=';

/** Keep only present, bounded values (absent keys are OMITTED, never defaulted). */
function boundedDetail(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const key of DETAIL_KEYS) {
    const value = raw[key];
    if (typeof value === 'string') {
      if (value.length > 0 && value.length <= 160) out[key] = value;
    } else if (Number.isSafeInteger(value) && value >= 0) {
      out[key] = value;
    }
  }
  return out;
}

/** The store's trailing ` detail=<json>` marker, parsed back — the only string channel the IPC keeps. */
function markerDetail(message) {
  const text = String(message || '');
  const at = text.lastIndexOf(DETAIL_MARKER);
  if (at < 0) return null;
  try {
    const parsed = JSON.parse(text.slice(at + DETAIL_MARKER.length).trim());
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The bounded refusal detail off an owner rejection. The store's own extra properties win when they are
 * there (an in-process owner); the message marker covers the DB-owner WORKER, whose IPC rebuilds the
 * rejection from `{message, code}` and drops every other property. `null` when nothing is present, so a
 * refusal that names no entry keeps its exact old body.
 */
function historyDetail(error) {
  const merged = { ...(markerDetail(error && error.message) || {}), ...(error && typeof error.detail === 'object' ? error.detail : {}), ...(error || {}) };
  const out = boundedDetail(merged);
  return Object.keys(out).length ? out : null;
}

/** The owner surface: the ONE bound action, AWAITED (the DB owner proxy is asynchronous). */
async function callOwner(op, args) {
  const db = _deps.db;
  if (!db || typeof db.populationHistoryMutate !== 'function') return { ok: false, code: 'population_history_owner_unavailable' };
  try {
    const result = await db.populationHistoryMutate(op, args);
    return result && typeof result === 'object' ? result : { ok: false, code: 'population_history_response_invalid' };
  } catch (error) {
    const code = String((error && error.code) || '');
    if (code) {
      const detail = historyDetail(error);
      return detail ? { ok: false, code, refused: true, detail } : { ok: false, code, refused: true };
    }
    return { ok: false, code: 'population_history_owner_unavailable' };
  }
}

/** A safe non-negative sequence, or null — never a coerced value. */
function safeSeq(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/* ------------------------------------------------------------------------------------------------
 * The body reader — one bounded read.
 * ---------------------------------------------------------------------------------------------- */

function readJsonSafe(req) {
  if (typeof _deps.readJsonRequestBody === 'function') {
    return Promise.resolve()
      .then(() => _deps.readJsonRequestBody(req, { limitBytes: BODY_LIMIT_BYTES }))
      .then((body) => ({ ok: true, body: body && typeof body === 'object' && !Array.isArray(body) ? body : {} }))
      .catch((error) => {
        const code = String((error && error.code) || '');
        const message = String((error && error.message) || '');
        if (code === 'request_body_too_large' || message === 'request_body_too_large' || Number(error && error.status) === 413) {
          return { ok: false, code: 'population_history_request_too_large' };
        }
        return { ok: false, code: 'population_history_request_invalid' };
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
      if (size > BODY_LIMIT_BYTES) {
        chunks.length = 0; // stop buffering at the limit; the extra bytes are dropped
        finish({ ok: false, code: 'population_history_request_too_large' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        finish({ ok: true, body: {} });
        return;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        finish({ ok: false, code: 'population_history_request_invalid' });
        return;
      }
      finish({ ok: true, body: parsed });
    });
    req.on('error', () => finish({ ok: false, code: 'population_history_request_invalid' }));
    req.on('aborted', () => finish({ ok: false, code: 'population_history_request_invalid' }));
    req.on('close', () => {
      if (!req.complete) finish({ ok: false, code: 'population_history_request_invalid' });
    });
  });
}

/** Validate the CLOSED envelope on its ORIGINAL values; a key outside the set is never ignored. */
function validateEnvelope(body, actualSelf) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, code: 'population_history_request_invalid' };
  }
  for (const key of Object.keys(body)) {
    if (!ENVELOPE_FIELDS.includes(key)) return { ok: false, code: 'population_history_request_invalid', field: key };
  }
  if (body.v !== WIRE_VERSION) return { ok: false, code: 'population_history_request_invalid', field: 'v' };
  if (typeof body.op !== 'string' || !CLOSED_OPS.includes(body.op)) {
    return { ok: false, code: 'population_history_request_invalid', field: 'op' };
  }
  if (typeof body.targetInstanceId !== 'string' || !ID_RE.test(body.targetInstanceId)) {
    return { ok: false, code: 'population_history_request_invalid', field: 'targetInstanceId' };
  }
  if (!actualSelf || body.targetInstanceId !== actualSelf) {
    return { ok: false, code: 'population_history_target_mismatch' };
  }
  if (body.more !== undefined && typeof body.more !== 'boolean') {
    return { ok: false, code: 'population_history_request_invalid', field: 'more' };
  }
  if (body.seedDone !== undefined && typeof body.seedDone !== 'boolean') {
    return { ok: false, code: 'population_history_request_invalid', field: 'seedDone' };
  }
  // A cursor echo is zero or a positive SAFE integer, validated on its original value — a
  // numeric string, a float or a negative is a malformed frame, never coerced into a cursor.
  if (body.afterSeq !== undefined && (typeof body.afterSeq !== 'number' || !Number.isSafeInteger(body.afterSeq) || body.afterSeq < 0)) {
    return { ok: false, code: 'population_history_request_invalid', field: 'afterSeq' };
  }
  const entries = body.entries === undefined ? [] : body.entries;
  if (!Array.isArray(entries)) return { ok: false, code: 'population_history_request_invalid', field: 'entries' };
  if (entries.length > MAX_PAGE_ENTRIES) {
    return { ok: false, code: 'population_history_request_too_large', count: entries.length };
  }
  // The two sender-pushed fields, each validated on its ORIGINAL values and bounded.
  const manifests = body.manifests === undefined ? [] : body.manifests;
  if (!Array.isArray(manifests)) return { ok: false, code: 'population_history_request_invalid', field: 'manifests' };
  if (manifests.length > MAX_WANT_MANIFESTS) return { ok: false, code: 'population_history_request_too_large', count: manifests.length };
  for (const manifest of manifests) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return { ok: false, code: 'population_history_request_invalid', field: 'manifests' };
    if (!ID_RE.test(String(manifest.agentSessionId || '')) || !SHA256_RE.test(String(manifest.sha256 || ''))) {
      return { ok: false, code: 'population_history_request_invalid', field: 'manifests' };
    }
  }
  const chunks = body.chunks === undefined ? [] : body.chunks;
  if (!Array.isArray(chunks)) return { ok: false, code: 'population_history_request_invalid', field: 'chunks' };
  if (chunks.length > MAX_CHUNKS_PER_CHUNK_REQUEST) return { ok: false, code: 'population_history_request_too_large', count: chunks.length };
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) return { ok: false, code: 'population_history_request_invalid', field: 'chunks' };
    if (!ID_RE.test(String(chunk.agentSessionId || '')) || !SHA256_RE.test(String(chunk.sha256 || ''))
      || !Number.isSafeInteger(chunk.index) || chunk.index < 0
      || typeof chunk.b64 !== 'string' || chunk.b64.length > MAX_CHUNK_B64_CHARS) {
      return { ok: false, code: 'population_history_request_invalid', field: 'chunks' };
    }
  }
  return {
    ok: true, op: body.op, entries, more: body.more === true, seedDone: body.seedDone === true,
    afterSeq: body.afterSeq, manifests, chunks,
  };
}

/**
 * The handler: brand -> decision -> pin -> caller -> body -> envelope -> (fence) -> owner, with a
 * `checkCurrent` on BOTH sides of every await.
 */
async function handlePopulationHistory(req, res) {
  const actualSelf = selfId();
  const mine = resolveStorageBrand(_deps.storageBrand);
  // (1) Brand before the body read: a divergent fleet is refused without buffering.
  // `accepted` is the brand-window control plane's set for THIS node's brand; closed (the only
  // state this build reaches) it is exactly `[mine]`, so the verdict is byte-for-byte the old one.
  const brandOk = enforceStorageBrand(req, res, {
    mine,
    sendJson: (r, status, payload) => sendJson(r, status, payload),
    accepted: acceptedBrandsFor(mine),
  });
  if (!brandOk) return true;
  // (2) The population decision, on the CURRENT cached context and never on a body.
  const decision = receiver().classify(req, 'legacy');
  if (!decision || decision.ok !== true) return refuseDecision(res, decision, 'population_setup_required');
  if (decision.mode === 'legacy') return refuse(res, 'population_setup_required');
  // (3) The receiver's OWN pin — the only source of the pool and the pinned digest.
  const pin = receiverPin(decision);
  if (!pin) return refuse(res, 'population_history_receiver_unavailable');
  // (4) The independent caller proof.
  const caller = classifyCaller(req);
  if (!caller.ok) return refuse(res, caller.code);
  // (5) Fence BEFORE the body await.
  const preRead = receiver().checkCurrent(req, 'legacy', decision);
  if (!preRead || preRead.ok !== true) return refuseDecision(res, preRead, 'population_classification_changed');
  const read = await readJsonSafe(req);
  // (6) Fence AFTER the body await.
  const postRead = receiver().checkCurrent(req, 'legacy', decision);
  if (!postRead || postRead.ok !== true) return refuseDecision(res, postRead, 'population_classification_changed');
  if (!read.ok) return refuse(res, read.code);
  const envelope = validateEnvelope(read.body, actualSelf);
  if (!envelope.ok) return refuse(res, envelope.code, envelope.field ? { field: envelope.field } : {});
  // (7) op-to-decision agreement: an upload is only ever own-origin, a replica only ever a feed.
  if (envelope.op === 'upload' && decision.mode !== 'own-origin') return refuse(res, 'population_history_scope_mismatch');
  if (envelope.op === 'replica' && decision.mode !== 'replica') return refuse(res, 'population_history_scope_mismatch');
  if (envelope.op === 'cursor') return handleCursor(req, res, { decision, pin, caller });
  if (envelope.op === 'upload') {
    return handleUpload(req, res, { decision, pin, caller, entries: envelope.entries, afterSeq: envelope.afterSeq });
  }
  // The sender-pushed chunk transport is RETIRED. Both legacy ops are still accepted (the
  // frame is acked so an older peer's outbox drains) but do NO file work: no sync-inbox `.part`, no
  // landed file, no `sync_transcript_replicas`/`agent_sessions` row. The reply names the retirement.
  if (envelope.op === 'transcriptWants') {
    return handleTranscriptWants(req, res, { decision });
  }
  if (envelope.op === 'transcriptChunk') {
    return handleTranscriptChunk(req, res, { decision });
  }
  return handleReplica(req, res, {
    decision, pin, entries: envelope.entries, more: envelope.more, seedDone: envelope.seedDone, afterSeq: envelope.afterSeq,
  });
}

/**
 * The EFFECTIVE pool capability set this box would publish — only the driver knows the
 * roster it has heard from (a primary's intersection), so it is read off the injected producer. A
 * missing/throwing producer is `[]` (never a fabricated capability), and every value is bounded.
 */
function poolCapabilitiesOf(producer) {
  if (!producer || typeof producer.poolCapabilities !== 'function') return [];
  let value = null;
  try {
    value = producer.poolCapabilities();
  } catch {
    return []; // expected: an unreadable capability set is "none"
  }
  return Array.isArray(value)
    ? value.filter((cap) => typeof cap === 'string' && cap.length > 0 && cap.length <= MAX_CAPABILITY_LEN)
    : [];
}

async function handleCursor(req, res, { decision, pin, caller }) {
  const before = receiver().checkCurrent(req, 'legacy', decision);
  if (!before || before.ok !== true) return refuseDecision(res, before, 'population_classification_changed');
  // An own-origin cursor asks for the AUTHENTICATED CALLER's cursor; the policy's source and the
  // proven caller must agree, or the read is a named refusal (never another machine's cursor).
  if (decision.mode === 'own-origin' && pin.sourceInstanceId !== caller.peerId) {
    return refuse(res, 'population_history_source_mismatch');
  }
  const result = await callOwner('status', decision.mode === 'own-origin'
    ? { poolId: pin.poolId, sourceInstanceId: pin.sourceInstanceId }
    : { poolId: pin.poolId });
  const after = receiver().checkCurrent(req, 'legacy', decision);
  if (!after || after.ok !== true) return refuseDecision(res, after, 'population_classification_changed');
  if (!result || result.ok !== true) return refuseDecision(res, result, 'population_history_owner_unavailable');
  if (decision.mode === 'replica') {
    const through = safeSeq(result.replicaThrough);
    if (through === null) return refuse(res, 'population_history_response_invalid');
    return sendJson(res, 200, {
      ok: true, throughSeq: through, assignmentDigest: pin.assignmentDigest, capabilities: [...NODE_CAPABILITIES],
    });
  }
  // The authenticated SOURCE's cursor is the store's `sourceThrough` scalar. When the store cannot
  // answer for that source the read is a NAMED refusal — never this box's own cursor in its place.
  if (result.sourceInstanceId !== pin.sourceInstanceId) return refuse(res, 'population_source_cursor_unavailable');
  const through = safeSeq(result.sourceThrough);
  if (through === null) return refuse(res, 'population_source_cursor_unavailable');
  // An own-origin cursor is answered BY THE PRIMARY, so its answer also carries the pool-wide
  // intersection over the roster it has heard from; a leaf records this verbatim.
  return sendJson(res, 200, {
    ok: true, throughSeq: through, assignmentDigest: pin.assignmentDigest,
    capabilities: [...NODE_CAPABILITIES], poolCapabilities: poolCapabilitiesOf(_deps.historyProducer),
  });
}

/** One own-origin page from an AUTHENTICATED source, applied by the owner against the pinned digest. */
async function handleUpload(req, res, { decision, pin, caller, entries, afterSeq }) {
  const before = receiver().checkCurrent(req, 'legacy', decision);
  if (!before || before.ok !== true) return refuseDecision(res, before, 'population_classification_changed');
  const result = await callOwner('applyUpload', {
    poolId: pin.poolId,
    sourceInstanceId: caller.peerId,
    assignmentDigest: pin.assignmentDigest,
    entries,
    // Absent for an old sender (the store then keeps the exact `cursor + 1` rule); present, it is the
    // cursor the sender paged from and the store refuses a mismatch with `history_page_mismatch`.
    ...(afterSeq === undefined ? {} : { afterSeq }),
  });
  const after = receiver().checkCurrent(req, 'legacy', decision);
  if (!after || after.ok !== true) return refuseDecision(res, after, 'population_classification_changed');
  if (!result || result.ok !== true) return refuseDecision(res, result, 'population_history_owner_unavailable');
  // A write is ACKed only when the owner COMMITTED it and named a real sequence.
  if (result.committed !== true) return refuse(res, 'population_history_response_invalid');
  const through = safeSeq(result.throughSeq);
  if (through === null) return refuse(res, 'population_history_response_invalid');
  return sendJson(res, 200, { ok: true, throughSeq: through, assignmentDigest: pin.assignmentDigest });
}

/**
 * One primary fanout page. `complete` is true only for `more === false && seedDone === true`, and the
 * producer is told about EVERY committed page — a later incomplete page invalidates an earlier
 * completion instead of leaving a stale one in place.
 */
async function handleReplica(req, res, { decision, pin, entries, more, seedDone, afterSeq }) {
  const complete = more === false && seedDone === true;
  const before = receiver().checkCurrent(req, 'legacy', decision);
  if (!before || before.ok !== true) return refuseDecision(res, before, 'population_classification_changed');
  const result = await callOwner('applyReplica', {
    poolId: pin.poolId,
    primaryInstanceId: pin.primaryInstanceId,
    assignmentDigest: pin.assignmentDigest,
    entries,
    complete,
    // Same optional echo as `handleUpload`: absent means an old sender and the `cursor + 1` rule.
    ...(afterSeq === undefined ? {} : { afterSeq }),
  });
  const after = receiver().checkCurrent(req, 'legacy', decision);
  if (!after || after.ok !== true) return refuseDecision(res, after, 'population_classification_changed');
  if (!result || result.ok !== true) return refuseDecision(res, result, 'population_history_owner_unavailable');
  if (result.committed !== true) return refuse(res, 'population_history_response_invalid');
  const through = safeSeq(result.throughSeq);
  if (through === null) return refuse(res, 'population_history_response_invalid');
  const producer = _deps.historyProducer;
  if (producer && typeof producer.noteReplicaApplied === 'function') {
    try {
      await producer.noteReplicaApplied({
        primaryInstanceId: pin.primaryInstanceId,
        poolId: pin.poolId,
        assignmentDigest: pin.assignmentDigest,
        throughSeq: through,
        complete,
      });
    } catch {
      /* expected: the marker is a cache, never a reason to fail a committed replica page */
    }
  }
  return sendJson(res, 200, { ok: true, throughSeq: through, assignmentDigest: pin.assignmentDigest });
}

/**
 * A legacy `transcriptWants` request is ACKNOWLEDGED and DROPPED. The receiver
 * used to answer with the chunk indices it lacked (and touch its sync-inbox); that transport is removed,
 * so this returns the retirement marker with an empty `wants` — no file, no `.part`, no row.
 */
async function handleTranscriptWants(req, res, { decision }) {
  const before = receiver().checkCurrent(req, 'legacy', decision);
  if (!before || before.ok !== true) return refuseDecision(res, before, 'population_classification_changed');
  const after = receiver().checkCurrent(req, 'legacy', decision);
  if (!after || after.ok !== true) return refuseDecision(res, after, 'population_classification_changed');
  return sendJson(res, 200, { ok: true, retired: 'transcript_copy_removed', wants: [] });
}

/**
 * A legacy `transcriptChunk` page is ACKNOWLEDGED and DROPPED. No chunk is
 * verified or landed — nothing is written to the sync-inbox, the filesystem or any table.
 */
async function handleTranscriptChunk(req, res, { decision }) {
  const before = receiver().checkCurrent(req, 'legacy', decision);
  if (!before || before.ok !== true) return refuseDecision(res, before, 'population_classification_changed');
  const after = receiver().checkCurrent(req, 'legacy', decision);
  if (!after || after.ok !== true) return refuseDecision(res, after, 'population_classification_changed');
  return sendJson(res, 200, { ok: true, retired: 'transcript_copy_removed', applied: 0, complete: [] });
}

module.exports = {
  HISTORY_PATH,
  BODY_LIMIT_BYTES,
  MAX_PAGE_ENTRIES,
  ENVELOPE_FIELDS,
  CLOSED_OPS,
  API_STATUS,
  configure,
  register,
  _resetForTests,
  _resetRegistrationForTests,
  handlePopulationHistory,
  validateEnvelope,
  readJsonSafe,
  classifyCaller,
  receiverPin,
  statusFor,
};
