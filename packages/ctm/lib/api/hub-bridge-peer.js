'use strict';

// The
// RECEIVING half of the box-to-box DIRECT peer lane.
//
//   POST /api/hub-bridge/peer
//   Authorization: Bearer ctmpool1_<poolId>.<secret>          admission (the CURRENT pool secret)
//   Content-Digest: sha-256=:<base64 sha256(body)>:           RFC 9530
//   Signature-Input: peer=("@method" "@path" "content-digest");created=…;nonce="…";keyid="<member>";alg="ed25519"
//   Signature: peer=:<base64 ed25519 signature over the signature base>:
//
//   { v, rid, target, callerSessionId, op, args, deadlineMs }   closed field set
//
// WHAT IT IS. A pool member posts ONE already-laid-out bridge request here, signed with its own
// Ed25519 key (lib/peer-identity.js). The callee verifies WHO is calling from the signature — the
// keyid names a CURRENT pool member and the key comes from that member's stored `machines.peer`
// block — and then calls the EXISTING dispatcher (lib/hub-bridge.js `handleRequest`) with a
// link-shaped identity `{kind:'peer', machineInstanceId: keyid, sessionAttested: true}`, so the
// access decision (grants/trust), the in-flight bound, `runLocalOp` and the audit row (plus its
// additive `lane:'peer'`) are exactly the ones every other lane already runs.
//
// WHAT IT IS NOT. It NEVER forwards: `relay.*` is refused by name before any dispatch, and there is
// no proxy leg, no hop field and no body-supplied actor/owner/trust/url. That is precisely why it is
// the ONE route exempted from the plugin-ingress refusal (lib/auth-context.js): the refusal
// because the relay strips the one-hop `x-ctm-*` loop guard on FORWARDING routes, and this route does
// not forward — identity comes from the signature, not from a stripped header.
//
// IDENTITY. `req.ctmAuth` proves admission (an authenticated peer-control principal presenting the
// pool secret this machine is CURRENTLY rotating on) and the signature proves the caller machine.
// Neither the body nor a header can name an actor: every forbidden field is refused before dispatch.

const { registerApiRoutes } = require('../api-router');
const { PEER_CONTROL_SCOPE } = require('../auth-rules');
const bridge = require('../hub-bridge');
// The demand lane's own resolution rules (frame spellings, `clampDeadline`, the caller-id cap): the
// two receiving routes are the same protocol family, so reusing them is what keeps them from drifting.
const demand = require('../hub-bridge-demand');
const { peerDirectEnabled } = require('../peer-direct-flag');
const { verifyRequest, proofForRequest, contentDigestMatches, PEER_PRINCIPAL_CODES } = require('../peer-sign');
// The one display-title bound — a leaf module (it requires nothing), so this adds no edge.
const { boundTitle } = require('../hub-bridge-grant-hygiene');

// The one path this module serves. Spelled here because lib/auth-context.js's exemption keys on
// the exact route; both read this constant so they can never drift.
const PEER_PATH = '/api/hub-bridge/peer';
const BODY_LIMIT_BYTES = bridge.ARGS_MAX_BYTES + 4 * 1024;
// A frame may carry ONLY these keys. Everything else — in particular an actor/owner/trust/url
// or a hop field — is refused before dispatch, so no body field can ever become authority.
const FRAME_FIELDS = Object.freeze(['v', 'rid', 'target', 'callerSessionId', 'op', 'args', 'deadlineMs', 'callerSessionTitle', 'callerAttest']);
const FORBIDDEN_FIELDS = Object.freeze(['actor', 'trust', 'owner', 'url', 'hop', 'hops', 'via']);
// The ops admitted on this lane with
// an EMPTY callerSessionId — a MACHINE-level caller (the population fan-out/rounds, the session-group
// replica trio, the daily launchd/systemd session-index refresh) has NO CTM session to prove, so it
// sends `callerSessionId: ''` by design. It is admitted because every one of these ops takes its
// identity from the SIGNATURE-verified keyid (handed to the dispatcher as the link's
// `machineInstanceId`), never from a caller session, so an empty id widens no authority. The set is
// DERIVED from lib/hub-bridge.js `MACHINE_SCOPED_RELAY_OPS` — the ONE list the link lane and the relay
// lane already admit session-less — so the rule is defined ONCE and the three lanes cannot drift
// apart. It is NOT "every op registered machineScoped": that list is the authority, and any op it does
// not name keeps today's non-empty requirement. No op (the listed ones included) may present an
// OVER-LONG id — the length check runs first.
const PEER_SESSIONLESS_OPS = new Set(bridge.MACHINE_SCOPED_RELAY_OPS);

// The RECEIVER ASK. A
// signed call from a CURRENT pool member whose key this receiver does not hold makes ONE bounded
// lookup to the coordinator — the issuer of record — instead of a permanent 401. The ask is
// single-flight per keyid, a MISS is remembered for NEGATIVE_TTL_MS, and the whole thing is bounded
// by the request's own deadline. Only a pool-secret holder can reach it, and only for a listed
// member id, so it widens no authority.
const NEGATIVE_TTL_MS = 60_000;
// keyid -> Promise<string>: one in-flight ask per keyid, so N concurrent calls collapse into one dial.
const _learnInFlight = new Map();
// keyid -> untilMs: a MISS (or a failed ask) is not retried inside this window.
const _learnNegative = new Map();

let _deps = _defaultDeps();
let _registered = false;

function _defaultDeps() {
  return {
    pool: null,
    db: null,
    rows: null,
    selfInstanceId: null,
    peerDirectEnabled: null,
    bridge: null,
    readRawRequestBody: null,
    sendJsonResponse: null,
    logger: console,
    // Seams: the coordinator lookup (`lookupMember`), the one row writer (`applyMemberUpsert`),
    // the population configuration (for `assignment.coordinatorIds[0]`, the pinned coordinator the
    // ask is authenticated TO), the peer-control header builder, and the clock — all injectable so a
    // test drives them without a network or a db. The lazy production defaults below are the SAME
    // ones lib/api/hub-bridge-demand.js uses for its own exact member lookup.
    lookupMember: null,
    applyMemberUpsert: null,
    configuration: null,
    peerHeadersFor: null,
    noteRegistryChanged: null,
    now: null,
    // The budget timer `_withinBudget` arms. Injectable so a test drives the deadline expiry itself
    // instead of waiting out a real (short) time budget; production always uses the globals.
    setTimeoutFn: null,
    clearTimeoutFn: null,
  };
}

function configure(deps = {}) {
  _deps = { ..._deps, ...(deps && typeof deps === 'object' ? deps : {}) };
  return _deps;
}

function _resetForTests() {
  _deps = _defaultDeps();
  _learnInFlight.clear();
  _learnNegative.clear();
}

function _bridge() {
  return _deps.bridge || bridge;
}

/** The lane flag, read at CALL time so a test can flip CTM_PEER_DIRECT per-process. */
function _peerDirectOn() {
  const injected = _deps.peerDirectEnabled;
  if (typeof injected === 'function') {
    try {
      return injected() !== false;
    } catch {
      return false; // expected: an unreadable flag admits nothing (fail closed)
    }
  }
  return peerDirectEnabled();
}

function _pool() {
  const injected = _deps.pool;
  if (typeof injected === 'function') {
    try {
      return injected() || null;
    } catch {
      return null; // expected: an unreadable pool is "no pool" (fail closed)
    }
  }
  if (injected) return injected;
  try {
    return require('../machine-pool').getMachinePool();
  } catch {
    return null; // expected: no pool module in this process ⇒ every membership check fails closed
  }
}

/**
 * This machine's registry rows — the SAME shape lib/hub-bridge-demand.js reads (DB rows expose
 * `row.peer = { memberKey, relayOrigins }`). An injected array/function wins; otherwise the
 * owner-proxied read handle, so a bare `require('../../db')` never hands this thread the writer.
 */
function _rows() {
  const injected = _deps.rows;
  if (typeof injected === 'function') {
    try {
      const value = injected();
      return Array.isArray(value) ? value : [];
    } catch {
      return []; // expected: an unreadable registry admits no member (fail closed)
    }
  }
  if (Array.isArray(injected)) return injected;
  const db = _deps.db || (() => {
    try {
      return require('../../db-owner-client');
    } catch {
      return null; // expected: no db module in this process — every row read fails closed
    }
  })();
  if (!db || typeof db.listMachineRows !== 'function') return [];
  try {
    const value = db.listMachineRows();
    return Array.isArray(value) ? value : [];
  } catch {
    return []; // expected: an unreadable registry is "no verified row", never a fallback
  }
}

function _selfInstanceId() {
  const injected = _deps.selfInstanceId;
  if (typeof injected === 'function') {
    try {
      return String(injected() || '');
    } catch {
      return ''; // expected: an unready identity is "unnamed" (fail closed)
    }
  }
  if (typeof injected === 'string') return injected;
  try {
    return String(require('../instance-identity-access').getCachedInstanceId() || '');
  } catch {
    return '';
  }
}

function _send(res, status, payload) {
  if (typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

/**
 * A refusal in one of the two shapes:
 *   * HTTP 200 — the BRIDGE-style body (`{ok:false,error:{code,message}}`), because everything the
 *     handler could answer past admission is data on the bridge lane. Once a correlatable `rid` is
 *     known it rides the body (`v`/`rid`) so the caller can name the refusal instead of degrading it
 *     to `outcome_unknown`.
 *   * any other status — the protocol envelope printed for this route
 *     (`{code, message}`: 403 `peer_secret_stale`, 409 `peer_target_mismatch`, 413
 *     `request_too_large`, 404 `peer_direct_disabled`). Nothing is dispatched on these paths.
 */
function _fail(res, code, message, status = 200, rid = '') {
  const text = String(message == null ? code : message);
  if (status !== 200) return _send(res, status, { code: String(code), message: text });
  const payload = { ok: false, error: { code: String(code), message: text } };
  if (typeof rid === 'string' && rid) {
    payload.v = bridge.BRIDGE_VERSION;
    payload.rid = rid;
  }
  return _send(res, status, payload);
}

/** The current bearer a caller presented, verbatim ('' when none). */
function _bearer(req) {
  const header = String((req && req.headers && req.headers.authorization) || '');
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : '';
}

function _hasPeerControl(auth) {
  const scopes = auth && auth.scopes;
  if (!scopes) return false;
  if (scopes instanceof Set) return scopes.has(PEER_CONTROL_SCOPE);
  if (Array.isArray(scopes)) return scopes.includes(PEER_CONTROL_SCOPE);
  return false;
}

/**
 * Admission: an AUTHENTICATED principal with the peer-control capability, presenting the pool
 * secret this machine is CURRENTLY rotating on (never the rotation grace, an env token or an owner
 * credential — `isCurrent` is what proves the "from the pool credential" half).
 *
 * Unlike the demand route this does NOT require `req.ctmAuth.peerInstanceId`: on the relay ingress
 * the box's own terminator drops every `x-ctm-*` header, so the caller machine is proved by
 * the SIGNATURE, never by a header. Both failure modes answer the `peer_secret_stale` 403 —
 * there is exactly one admission refusal on this route — with a message naming
 * which half failed.
 */
function _refuseNonPeer(req, res) {
  const auth = req && req.ctmAuth;
  if (auth?.authenticated !== true || !_hasPeerControl(auth)) {
    _fail(res, 'peer_secret_stale', 'an authenticated peer-control principal is required', 403);
    return true;
  }
  const pool = _pool();
  if (!pool || typeof pool.isCurrent !== 'function' || !pool.isCurrent(_bearer(req))) {
    _fail(res, 'peer_secret_stale', 'the presented pool secret is not the current one', 403);
    return true;
  }
  return false;
}

/**
 * The raw body bytes, bounded: over the cap is a named 413, never an empty success. The bytes are
 * what the Content-Digest covers, so this reader cannot go through a JSON parse.
 */
function _readRaw(req) {
  if (typeof _deps.readRawRequestBody === 'function') {
    return Promise.resolve()
      .then(() => _deps.readRawRequestBody(req, { limitBytes: BODY_LIMIT_BYTES }))
      .then((raw) => ({ ok: true, raw: Buffer.isBuffer(raw) ? raw : Buffer.from(raw === undefined || raw === null ? '' : String(raw), 'utf8') }))
      .catch((error) => {
        const code = String((error && error.code) || '');
        const message = String((error && error.message) || '');
        if (code === 'request_body_too_large' || message === 'request_body_too_large' || Number(error && error.status) === 413) {
          return { ok: false, code: 'request_too_large' };
        }
        return { ok: false, code: 'unreadable_body' };
      });
  }
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    req.on('data', (chunk) => {
      if (settled) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      size += bytes.length;
      if (size > BODY_LIMIT_BYTES) {
        chunks.length = 0;
        finish({ ok: false, code: 'request_too_large' });
        return;
      }
      chunks.push(bytes);
    });
    req.on('end', () => finish({ ok: true, raw: Buffer.concat(chunks) }));
    req.on('error', () => finish({ ok: false, code: 'unreadable_body' }));
    req.on('aborted', () => finish({ ok: false, code: 'unreadable_body' }));
  });
}

/**
 * The caller's ENABLED machine row for a CURRENT pool member id, or null. `keyFor` below reads the
 * stored `memberKey` off exactly this row, so a keyid that is not a current, enabled member can
 * never resolve a key — and no row is ever read for identity that the pool does not back.
 */
function _memberRow(instanceId) {
  const id = String(instanceId || '');
  if (!id) return null;
  const pool = _pool();
  if (!pool || typeof pool.isMember !== 'function' || !pool.isMember(id)) return null;
  const row = _rows().find((candidate) => String((candidate && candidate.instanceId) || '') === id) || null;
  if (!row) return null;
  if (Number(row.enabled ?? 1) === 0) return null;
  return row;
}

/** `keyFor`: the stored member key of a current, enabled pool member — '' for anything else. */
function _keyFor(keyid) {
  const row = _memberRow(keyid);
  const key = row && row.peer && typeof row.peer.memberKey === 'string' ? row.peer.memberKey : '';
  return key;
}

/** A stored member key's machine row, or null — the identity the dispatcher pins for this request. */
function _callerRow(keyid) {
  return _memberRow(keyid);
}

/** Is `id` a CURRENT pool member? The gate: a keyid the pool does not list never triggers an ask. */
function _isPoolMember(id) {
  const pool = _pool();
  return Boolean(pool && typeof pool.isMember === 'function' && pool.isMember(id));
}

/** The clock (injectable, so the 60 s negative cache is testable without waiting). */
function _now() {
  const injected = _deps.now;
  if (typeof injected === 'function') {
    try {
      const value = Number(injected());
      if (Number.isFinite(value)) return value;
    } catch {
      /* expected: an unreadable clock falls back to the wall clock */
    }
  }
  return Date.now();
}

/** One log line, through the injected logger (console by default). A logger that throws logs nothing. */
function _log(line) {
  const logger = _deps.logger;
  if (!logger || typeof logger.log !== 'function') return;
  try {
    logger.log(line);
  } catch {
    /* expected: a throwing logger must never turn a learned key into a refusal */
  }
}

/**
 * The keyid the caller PRESENTED, read straight off `Signature-Input`, or '' when it cannot be read
 * exactly. This is only the trigger for the ask — `verifyRequest` still parses and validates the
 * whole header, so a header this reader cannot parse simply skips the ask and takes today's refusal.
 */
function _presentedKeyId(headers) {
  const raw = headers && (headers['signature-input'] || headers['Signature-Input']);
  const match = /;\s*keyid="([^"]*)"/.exec(String(raw || ''));
  return match ? match[1] : '';
}

/** One header, case-insensitively (Node lower-cases incoming names; a test may not). */
function _headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const direct = headers[name];
  if (direct !== undefined && direct !== null) return String(direct);
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) {
      const value = headers[key];
      return value === undefined || value === null ? '' : String(value);
    }
  }
  return '';
}

/**
 * The request's OWN budget ("bounded by the request's own deadline"). The frame is not yet
 * validated at this point, so the deadline is read TOLERANTLY: an absent or unreadable `deadlineMs`
 * falls back to the lane's default. `clampDeadline` is the demand lane's own bound, reused verbatim.
 */
function _deadlineBudgetMs(raw) {
  try {
    const text = raw.toString('utf8');
    if (!text.trim()) return demand.DEFAULT_DEADLINE_MS;
    const body = JSON.parse(text);
    return demand.clampDeadline(body && body.deadlineMs);
  } catch {
    return demand.DEFAULT_DEADLINE_MS; // expected: an unreadable body is bounded by the lane default
  }
}

/**
 * Resolve `promise` within `budgetMs`, or `null` on expiry. A single-flight flight is shared between
 * callers, so the budget is applied PER CALLER here: a caller whose own deadline passes gives up (and
 * answers today's 401) while the shared dial keeps running for the others. The timer is injectable
 * (`setTimeoutFn`/`clearTimeoutFn`) so a test can expire the budget itself rather than wait it out.
 */
function _withinBudget(promise, budgetMs) {
  const budget = Math.max(1, Math.floor(Number(budgetMs) || demand.DEFAULT_DEADLINE_MS));
  const arm = _deps.setTimeoutFn;
  const disarm = _deps.clearTimeoutFn;
  let timer = null;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      const fire = () => resolve(null);
      // Production arms the global timer; a test injects `setTimeoutFn` to expire the budget itself.
      timer = typeof arm === 'function' ? arm(fire, budget) : setTimeout(fire, budget);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }),
  ]).finally(() => {
    if (!timer) return;
    try {
      if (typeof disarm === 'function') disarm(timer);
      else clearTimeout(timer);
    } catch {
      /* expected: an already-fired or foreign timer handle needs no clear */
    }
  });
}

/**
 * The population configuration (injected, else this machine's own `currentPopulationConfiguration()`),
 * read for the assignment's coordinator — the issuer of record. Mirrors lib/api/hub-bridge-demand.js.
 */
function _configuration() {
  const injected = _deps.configuration;
  if (typeof injected === 'function') {
    try {
      const view = injected();
      if (view && typeof view === 'object') return view;
    } catch {
      /* expected: an unreadable configuration names no coordinator (the ask is skipped below) */
    }
    return { configured: false, assignment: null };
  }
  try {
    return require('../population-configuration').currentPopulationConfiguration();
  } catch {
    return { configured: false, assignment: null }; // expected: no configuration module ⇒ no coordinator
  }
}

/** The pinned coordinator the ask is made TO (`assignment.coordinatorIds[0]`), or '' when unset. */
function _coordinatorId() {
  const view = _configuration();
  const roots = view && view.assignment && Array.isArray(view.assignment.coordinatorIds)
    ? view.assignment.coordinatorIds
    : [];
  return String(roots[0] || '');
}

/**
 * The peer-control credential this machine presents TO the coordinator — the ONE exported builder
 * lib/api/hub-bridge-demand.js's own exact lookup already uses, never a copied secret read.
 */
function _peerHeadersFor(instanceId) {
  const injected = _deps.peerHeadersFor;
  if (typeof injected === 'function') {
    try {
      return injected(instanceId) || {};
    } catch {
      return {}; // expected: no credential configured — the ask goes out anonymous and is refused
    }
  }
  try {
    return require('../remote-machine-create').buildPeerControlHeaders(process.env, { instanceId }) || {};
  } catch {
    return {};
  }
}

/** The coordinator lookup (`lookupMember`): the injected dep wins, else the real directory module. */
function _lookupMemberDep() {
  if (typeof _deps.lookupMember === 'function') return _deps.lookupMember;
  try {
    const directory = require('../population-directory');
    return typeof directory.lookupMember === 'function' ? directory.lookupMember : null;
  } catch {
    return null; // expected: no directory module in this process ⇒ the ask simply cannot be made
  }
}

/** The one row writer (`applyMemberUpsert`): the injected dep wins, else the real directory module. */
function _applyMemberUpsertDep() {
  if (typeof _deps.applyMemberUpsert === 'function') return _deps.applyMemberUpsert;
  try {
    const directory = require('../population-directory');
    return typeof directory.applyMemberUpsert === 'function' ? directory.applyMemberUpsert : null;
  } catch {
    return null; // expected: no directory module in this process ⇒ a learned row is not written
  }
}

/**
 * ONE ask: `lookupMember(keyid, { headers })` on the PINNED COORDINATOR — authenticated with this
 * machine's peer-control credential for that coordinator's id, exactly as lib/api/hub-bridge-demand.js
 * does it — then write the issued row through the ONE writer, then hand back its `peer.memberKey`
 * ('' for anything short of a usable row). No coordinator id means no ask at all.
 *
 * A FAILED WRITE: the row is not in the registry, so `_callerRow(keyid)` could not resolve it
 * anyway — the ask answers '' and the request is REFUSED with today's 401 `peer_sig_unknown_key`
 * (the same code, and the same single lookup, as a coordinator that does not know the member). The
 * failure is logged once and the miss is negative-cached; the learned row converges on the next pull
 * (Rollout adds, never removes).
 */
async function _lookupAndStore(keyid) {
  const lookup = _lookupMemberDep();
  if (typeof lookup !== 'function') return '';
  const coordinatorId = _coordinatorId();
  if (!coordinatorId) return '';
  const answer = await lookup(keyid, { headers: _peerHeadersFor(coordinatorId) });
  const member = answer && answer.ok === true && answer.member ? answer.member : null;
  const key = member && member.peer && typeof member.peer.memberKey === 'string' ? member.peer.memberKey : '';
  if (!key) return '';
  const upsert = _applyMemberUpsertDep();
  if (typeof upsert === 'function') {
    try {
      await upsert({ member, db: _deps.db, pool: _pool(), noteRegistryChanged: _deps.noteRegistryChanged });
    } catch (error) {
      _log(`[hub-bridge-peer] learned key write failed for ${keyid}: ${(error && error.message) || error}`
        + ' — the call is refused; the row converges on the next pull');
      return '';
    }
  }
  _log(`[hub-bridge-peer] learned key for ${keyid} from the coordinator`);
  return key;
}

/**
 * Ask, single-flight per keyid with a 60 s negative cache: `keyFor(keyid) || await _learnKey(keyid)`.
 * A keyid that is not a current pool member answers '' with no dial at all.
 */
async function _learnKey(keyid, budgetMs) {
  const id = String(keyid || '');
  if (!id || !_isPoolMember(id)) return '';
  const until = _learnNegative.get(id);
  if (until && until > _now()) return '';
  let flight = _learnInFlight.get(id);
  if (!flight) {
    flight = _lookupAndStore(id)
      .then((key) => {
        if (!key) _learnNegative.set(id, _now() + NEGATIVE_TTL_MS);
        return key;
      })
      .catch(() => {
        _learnNegative.set(id, _now() + NEGATIVE_TTL_MS);
        return '';
      })
      .then((key) => {
        _learnInFlight.delete(id);
        return key;
      });
    _learnInFlight.set(id, flight);
  }
  const outcome = await _withinBudget(flight, budgetMs);
  return typeof outcome === 'string' ? outcome : '';
}

/**
 * Validate the envelope into the frame the dispatcher consumes, or a named refusal. `known` is the
 * live op registry, so an unregistered op is refused here and never reaches a dispatch; `relay.*` is
 * refused by name because this route has no relay leg at all.
 */
function _validateFrame(body, known, selfId) {
  for (const field of FORBIDDEN_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(body, field)) {
      return { code: 'bad_request', message: `${field} is not accepted on this endpoint` };
    }
  }
  for (const key of Object.keys(body)) {
    if (!FRAME_FIELDS.includes(key)) return { code: 'bad_request', message: `${key} is not a bridge frame field` };
  }
  if (Number(body.v) !== bridge.BRIDGE_VERSION) return { code: 'bad_request', message: `unsupported bridge version: ${body.v}` };
  const rid = typeof body.rid === 'string' ? body.rid : '';
  if (!rid || rid.length > demand.RID_MAX) return { code: 'bad_request', message: `rid must be a non-empty string of at most ${demand.RID_MAX} characters` };
  const callerSessionId = typeof body.callerSessionId === 'string' ? body.callerSessionId : '';
  // An EMPTY callerSessionId is admitted for the machine-scoped ops in
  // PEER_SESSIONLESS_OPS (the ONE list shared with the link and relay lanes) and refused for every
  // other op. A MISSING id and a non-string both normalise to '' above and take this same path, so
  // every other op keeps today's refusal exactly. An over-LONG id is still refused for every op
  // (the length test runs first). The op check below is untouched: an unknown op is still refused by
  // whichever of this check / `op_unknown` caught it before, and the refusal order is unchanged.
  const sessionlessOp = typeof body.op === 'string' && PEER_SESSIONLESS_OPS.has(body.op);
  if (callerSessionId.length > demand.CALLER_SESSION_ID_MAX || (!callerSessionId && !sessionlessOp)) {
    return { code: 'bad_request', message: `callerSessionId must be a non-empty string of at most ${demand.CALLER_SESSION_ID_MAX} characters` };
  }
  // The caller's own session title — DISPLAY ONLY, bounded to 120 characters
  // with control characters stripped by the one shared bound. It is carried onto the pending row so
  // the owner recognises the session, and it is never consulted by any authorization step (a missing
  // or hostile value can only mislabel an ask, never grant one).
  const callerSessionTitle = boundTitle(body.callerSessionTitle);
  // The box's per-frame vouch for a caller CTM did not start, carried
  // through VERBATIM (bounded to a token). It is not authority on this lane — the signature already
  // named the machine — and the hub's attested branch reads only the op, but the frame is
  // rebuilt here, so the key is dropped unless it is named. Written only when set: an ordinary frame
  // carries no such key and dispatches exactly as before.
  const callerAttest = typeof body.callerAttest === 'string' ? body.callerAttest.slice(0, 32) : '';
  const requested = Number(body.deadlineMs);
  if (body.deadlineMs !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
    return { code: 'bad_request', message: 'deadlineMs must be a positive finite number' };
  }
  const deadlineMs = demand.clampDeadline(body.deadlineMs);
  // The body's `target` names THIS machine. The id is this machine's own, never a value the
  // caller supplied, and a mismatch is the 409 (refused before any op lookup).
  if (typeof body.target !== 'string' || body.target !== selfId) {
    return { code: 'peer_target_mismatch', message: `target must name this machine ('${selfId}') exactly`, status: 409 };
  }
  const op = typeof body.op === 'string' ? body.op : '';
  if (!op || op.length > demand.OP_MAX) return { code: 'bad_request', message: 'op must be a non-empty string' };
  if (op.startsWith('relay.')) return { code: 'relay_op_not_allowed', message: 'the peer path never relays' };
  if (!known.includes(op)) return { code: 'op_unknown', message: `unknown bridge op: ${op}` };
  const args = body.args === undefined ? {} : body.args;
  let argsText = '';
  try {
    argsText = JSON.stringify(args);
  } catch {
    return { code: 'bad_request', message: 'args is not JSON-serialisable' };
  }
  if (Buffer.byteLength(argsText, 'utf8') > bridge.ARGS_MAX_BYTES) {
    return { code: 'args_too_large', message: `args exceeds ${bridge.ARGS_MAX_BYTES} bytes` };
  }
  return { frame: { type: 'hub-bridge-request', v: bridge.BRIDGE_VERSION, rid, callerSessionId, op, args, deadlineMs, callerSessionTitle, ...(callerAttest ? { callerAttest } : {}) } };
}

/**
 * The peer lane's one handler, in order, every failure a NAMED refusal with ZERO execution:
 *
 *   flag -> admission (principal + current pool secret) -> raw body -> signature -> envelope ->
 *   target -> op -> dispatch.
 */
async function handlePeer(req, res) {
  if (!_peerDirectOn()) {
    return _send(res, 404, { code: 'peer_direct_disabled', message: 'CTM_PEER_DIRECT=0 on this machine' });
  }
  if (_refuseNonPeer(req, res)) return;
  const read = await _readRaw(req);
  if (!read.ok) {
    return read.code === 'request_too_large'
      ? _fail(res, 'request_too_large', `request body exceeds ${BODY_LIMIT_BYTES} bytes`, 413)
      : _fail(res, 'invalid_json', 'request body could not be read', 400);
  }
  const raw = read.raw;
  // A caller that passed ADMISSION (the current pool secret) but whose key this receiver
  // does not hold may be a member the coordinator has issued a row for and this machine has not yet
  // pulled. Ask the coordinator ONCE, bounded by this request's own deadline, and write the issued
  // row through the ONE writer. A keyid the pool does not list never reaches the ask; a miss is
  // negative-cached. `verifyRequest` is synchronous, so the key is resolved here, BEFORE it, and
  // handed over as a constant — one await, and every refusal code below is byte-for-byte unchanged.
  const presentedKeyId = _presentedKeyId(req && req.headers);
  let learnedKey = '';
  if (presentedKeyId && _isPoolMember(presentedKeyId) && !_keyFor(presentedKeyId)) {
    learnedKey = await _learnKey(presentedKeyId, _deadlineBudgetMs(raw));
  }
  // The signature over `("@method" "@path" "content-digest")` — the keyid must be a CURRENT pool
  // member with an enabled machine row and a stored member key, so an unknown/stale/disabled member
  // can never resolve a key. Every failure is the 401 `{error:'unauthorized', code}` with the
  // lib/peer-identity.js code, and nothing beyond this point runs.
  // Double verify = replay: the auth wall (lib/auth-context.js
  // `resolveSyncPeerToken`, the pool-bearer branch) already proved THIS request object — a
  // `ctmpool1_` bearer on this route keeps its signature — and recorded its nonce. Re-running the
  // SAME verification here would read its own nonce as a REPLAY and refuse a legitimate call. So the
  // wall's proof is REUSED when it exists; this route verifies itself (raw body, learned key)
  // only when the wall produced none.
  const wallProof = proofForRequest(req);
  const verified = (wallProof && wallProof.ok === true)
    ? wallProof
    : verifyRequest({
      method: 'POST',
      path: PEER_PATH,
      headers: req && req.headers,
      body: raw,
      keyFor: learnedKey ? () => learnedKey : _keyFor,
    });
  if (!verified.ok) {
    return _send(res, 401, { error: 'unauthorized', code: verified.code });
  }
  // Body binding: the wall could only trust the DECLARED `content-digest`
  // (it ran before this route read the stream). The bytes exist here, so they are bound to the
  // (signed) declared digest before the frame is dispatched. Checked unconditionally — on the
  // self-verify path `verifyRequest` already compared them, and this makes the two paths identical.
  if (!contentDigestMatches(_headerValue(req && req.headers, 'content-digest'), raw)) {
    return _send(res, 401, { error: 'unauthorized', code: PEER_PRINCIPAL_CODES.DIGEST_MISMATCH });
  }
  const keyid = String(verified.keyid || '');
  const row = _callerRow(keyid);
  if (!row) return _send(res, 401, { error: 'unauthorized', code: 'peer_sig_unknown_key' });

  let body = {};
  const text = raw.toString('utf8');
  if (text.trim()) {
    try {
      const parsed = JSON.parse(text);
      body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return _fail(res, 'invalid_json', 'request body is not valid JSON', 400);
    }
  }
  const rid = typeof body.rid === 'string' ? body.rid : '';
  const validated = _validateFrame(body, _bridge().listOps(), _selfInstanceId());
  if (!validated.frame) return _fail(res, validated.code, validated.message, validated.status || 200, rid);

  // The EXISTING dispatcher, with the SIGNATURE-verified caller as the pinned link identity.
  // `sessionAttested` tells handleRequest the caller machine's sessions are not mirrored here (a
  // sibling never mirrors), so it attributes the caller session instead of demanding a mirror —
  // while the access decision, the in-flight cap, `runLocalOp` and the audit row stay unchanged.
  let reply = null;
  await _bridge().handleRequest(
    {
      kind: 'peer',
      machineInstanceId: keyid,
      machineName: String(row.displayName || ''),
      sessionAttested: true,
    },
    validated.frame,
    (frame) => {
      reply = frame;
    },
  );
  if (!reply) return _fail(res, 'peer_dispatch_failed', 'the bridge produced no reply');
  // A client that has already gone cannot be told the outcome; the row stays recorded locally
  // and the caller answers `outcome_unknown` — a possibly executed command is never replayed.
  try {
    return _send(res, 200, reply);
  } catch (error) {
    if (_deps.logger && typeof _deps.logger.warn === 'function') {
      _deps.logger.warn(`[hub-bridge] peer reply could not be delivered: ${(error && error.message) || error}`);
    }
    return res;
  }
}

/** Idempotent: the router throws on a duplicate exact registration, so the group lands exactly once. */
function register() {
  if (_registered) return;
  _registered = true;
  registerApiRoutes('hub-bridge-peer', [
    { method: 'POST', path: PEER_PATH, handler: (req, res) => handlePeer(req, res) },
  ]);
}

function _resetRegistrationForTests() {
  _registered = false;
}

module.exports = {
  PEER_PATH,
  BODY_LIMIT_BYTES,
  FRAME_FIELDS,
  FORBIDDEN_FIELDS,
  configure,
  register,
  handlePeer,
  // The SAME caller-row key lookup
  // the peer route verifies with, exported under a public name so the tunnel route (lib/peer-tunnel.js)
  // reuses it — identity admission must never be computed two ways. Behaviour is unchanged.
  callerMemberKey: _keyFor,
  // The session-less allowlist itself, exported (frozen view) so the op-admission contract is
  // asserted directly rather than inferred from a route round trip — the same shape
  // lib/hub-bridge.js exports `RELAYABLE_OPS` / `MACHINE_SCOPED_RELAY_OPS` in.
  PEER_SESSIONLESS_OPS,
  _resetForTests,
  _resetRegistrationForTests,
};
