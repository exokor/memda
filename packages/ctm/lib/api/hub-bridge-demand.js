'use strict';

// The RECEIVING half of the on-demand tool path.
//
//   POST /api/hub-bridge/demand   (read + peerControl — NOT loopback-only)
//
// A peer box that has no CONTROL WebSocket link to this machine posts ONE already-laid-out bridge
// request here, carrying the id of the machine it is addressing. This handler never runs an op
// itself: it validates the envelope, proves WHERE the call came from, and then calls the EXISTING
// dispatcher — lib/hub-bridge.js `handleRequest` — with a link-shaped identity object, so
// ownership (`_ownerMachine` + its one catalog refresh), the access decision (grants/trust), the
// in-flight bound and the audit row are exactly the WS lane's. There is no second op registry and no
// `runLocalOp` call from here.
//
// IDENTITY. `req.ctmAuth` is the ONLY identity source: the body's actor/owner/trust/url/hop fields
// are refused outright, and a claim in them can never bypass the current-pool secret check or the
// receiver's own registry. The caller must additionally be a VERIFIED, ENABLED pool member this
// machine knows — resolved from the cached rows, or through exactly ONE exact directory lookup whose
// answer is cached with the ONE awaited metadata upsert before anything is dispatched.

const { registerApiRoutes } = require('../api-router');
const { PEER_CONTROL_SCOPE } = require('../auth-rules');
const bridge = require('../hub-bridge');
const demand = require('../hub-bridge-demand');
// The durable old->new id
// graph, so a peer that presents a retired instance id still resolves to the row and pool member now
// pinned under its current id. A leaf module — no cycle.
const { canonicalMachineId } = require('../machine-identity-continuity');

const BODY_LIMIT_BYTES = bridge.ARGS_MAX_BYTES + 4 * 1024;
// A frame may carry ONLY these keys. Everything else — in particular an actor/owner/trust/url or a
// hop field — is refused before dispatch, so no body field can ever become authority. `callerAttest`
// is the SOURCE machine CTM's ext-caller vouch;
// it is believed only because the source machine is the authenticated peer below, and only for an ext op.
const FRAME_FIELDS = Object.freeze(['v', 'rid', 'callerSessionId', 'op', 'args', 'deadlineMs', 'targetInstanceId', 'callerAttest']);
const FORBIDDEN_FIELDS = Object.freeze(['actor', 'trust', 'owner', 'url', 'hop', 'hops', 'via']);

let _deps = _defaultDeps();
let _registered = false;

function _defaultDeps() {
  return {
    db: null,
    pool: null,
    directory: null,
    configuration: null,
    selfInstanceId: null,
    peerHeadersFor: null,
    readJsonRequestBody: null,
    sendJsonResponse: null,
    logger: console,
  };
}

function configure(deps = {}) {
  _deps = { ..._deps, ...(deps && typeof deps === 'object' ? deps : {}) };
  // ONE configuration source for both halves of the demand path: the module that owns the route and
  // the helper that dials it read the same pool/rows/assignment/identity facades.
  _sibling();
  return _deps;
}

function _resetForTests() {
  _deps = _defaultDeps();
}

/** The demand helper's own resolution rules, shared so sender and receiver can never drift. */
function _sibling() {
  // SPARSE: only what this entrypoint actually wired, so the helper's own lazy defaults survive.
  const shared = {};
  for (const key of ['db', 'pool', 'configuration', 'selfInstanceId', 'directory', 'peerHeadersFor']) {
    if (_deps[key] != null) shared[key] = _deps[key];
  }
  demand.configure(shared);
  return demand;
}

function _db() {
  if (_deps.db) return _deps.db;
  try {
    // The OWNER-PROXIED read handle, exactly like lib/hub-bridge-demand.js: this handler runs on the
    // serving thread, so a bare `require('../../db')` would hand it the raw writer. Injected db wins.
    return require('../../db-owner-client');
  } catch {
    return null; // expected: no db module in this process — every row read fails closed
  }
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
    return null;
  }
}

function _directory() {
  if (_deps.directory) return _deps.directory;
  return require('../population-directory');
}

function _configuration() {
  const injected = _deps.configuration;
  if (typeof injected === 'function') {
    try {
      const view = injected();
      if (view && typeof view === 'object') return view;
    } catch {
      /* expected: an unreadable configuration admits nothing (setup-required below) */
    }
    return { configured: false, assignment: null };
  }
  try {
    return require('../population-configuration').currentPopulationConfiguration();
  } catch {
    return { configured: false, assignment: null };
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

function _peerHeadersFor(instanceId) {
  const injected = _deps.peerHeadersFor;
  if (typeof injected === 'function') {
    try {
      return injected(instanceId) || {};
    } catch {
      return {}; // expected: no credential configured — the call goes out anonymous and is refused
    }
  }
  try {
    return require('../remote-machine-create').buildPeerControlHeaders(process.env, { instanceId }) || {};
  } catch {
    return {};
  }
}

function _send(res, status, payload) {
  if (typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

/**
 * A refusal. Auth refusals are 403; protocol/data refusals are 200 (the bridge lane's own shape).
 * Once the request has a correlatable `rid`, the refusal carries `v`/`rid` too, so the sender can
 * report the NAMED refusal instead of degrading it to `outcome_unknown`.
 */
function _fail(res, code, message, status = 200, rid = '') {
  const payload = { ok: false, error: { code: String(code), message: String(message == null ? code : message) } };
  if (typeof rid === 'string' && rid) {
    payload.v = demand.BRIDGE_VERSION;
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
 * The non-negotiable local guards, checked INDEPENDENTLY of one another: an AUTHENTICATED principal
 * with a non-empty peer instance id and the peer-control capability, presenting the pool secret this
 * machine is CURRENTLY rotating on (never the rotation grace, an env token or an owner credential).
 */
function _refuseNonPeer(req, res) {
  const auth = req && req.ctmAuth;
  if (auth?.authenticated !== true || !_hasPeerControl(auth) || !String(auth.peerInstanceId || '')) {
    _fail(res, 'demand_peer_required', 'an authenticated peer-control principal is required', 403);
    return true;
  }
  const pool = _pool();
  if (!pool || typeof pool.isCurrent !== 'function' || !pool.isCurrent(_bearer(req))) {
    _fail(res, 'demand_secret_stale', 'the presented pool secret is not the current one', 403);
    return true;
  }
  return false;
}

/** A bounded JSON body read: over the cap is a named 413, never an empty success. */
function _readJson(req) {
  if (typeof _deps.readJsonRequestBody === 'function') {
    return Promise.resolve()
      .then(() => _deps.readJsonRequestBody(req, { limitBytes: BODY_LIMIT_BYTES }))
      .then((body) => ({ ok: true, body: body && typeof body === 'object' ? body : {} }))
      .catch((error) => {
        const code = String((error && error.code) || '');
        const message = String((error && error.message) || '');
        if (code === 'request_body_too_large' || message === 'request_body_too_large' || Number(error && error.status) === 413) {
          return { ok: false, code: 'request_too_large' };
        }
        return { ok: false, code: 'invalid_json' };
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
      size += chunk.length;
      if (size > BODY_LIMIT_BYTES) {
        chunks.length = 0;
        finish({ ok: false, code: 'request_too_large' });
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
      try {
        const parsed = JSON.parse(text);
        finish({ ok: true, body: parsed && typeof parsed === 'object' ? parsed : {} });
      } catch {
        finish({ ok: false, code: 'invalid_json' });
      }
    });
    req.on('error', () => finish({ ok: false, code: 'invalid_json' }));
    req.on('aborted', () => finish({ ok: false, code: 'invalid_json' }));
  });
}

/**
 * Validate the envelope into the frame the dispatcher consumes, or return a named refusal.
 * `known`: the current op registry (`bridge.listOps()`), so an unregistered op is refused here and
 * never reaches a dispatch. `targetHeader`: the TARGET_HEADER value EXACTLY as it arrived — the
 * header, not the body, is the framed identity, so it must be the string this machine calls itself
 * (no trim, no coercion) and must agree with the body's own `targetInstanceId`.
 */
function _validateFrame(body, known, selfId, targetHeader) {
  if (typeof targetHeader !== 'string' || targetHeader !== selfId) {
    return { code: 'demand_target_mismatch', message: `the ${demand.TARGET_HEADER} header must name this machine ('${selfId}') exactly` };
  }
  if (typeof body.targetInstanceId !== 'string' || body.targetInstanceId !== targetHeader) {
    return { code: 'demand_target_mismatch', message: 'the body targetInstanceId must repeat the target header exactly' };
  }
  for (const field of FORBIDDEN_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(body, field)) {
      return { code: 'demand_field_not_allowed', message: `${field} is not accepted on this endpoint` };
    }
  }
  for (const key of Object.keys(body)) {
    if (!FRAME_FIELDS.includes(key)) return { code: 'demand_field_not_allowed', message: `${key} is not a bridge frame field` };
  }
  if (Number(body.v) !== demand.BRIDGE_VERSION) return { code: 'bad_request', message: `unsupported bridge version: ${body.v}` };
  const rid = typeof body.rid === 'string' ? body.rid : '';
  if (!rid || rid.length > demand.RID_MAX) return { code: 'bad_request', message: `rid must be a non-empty string of at most ${demand.RID_MAX} characters` };
  const callerSessionId = typeof body.callerSessionId === 'string' ? body.callerSessionId : '';
  if (callerSessionId.length > demand.CALLER_SESSION_ID_MAX) return { code: 'bad_request', message: 'callerSessionId is too long' };
  const requested = Number(body.deadlineMs);
  if (body.deadlineMs !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
    return { code: 'bad_request', message: 'deadlineMs must be a positive finite number' };
  }
  const deadlineMs = demand.clampDeadline(body.deadlineMs);
  const op = typeof body.op === 'string' ? body.op : '';
  if (!op || op.length > demand.OP_MAX) return { code: 'bad_request', message: 'op must be a non-empty string' };
  if (op.startsWith('relay.')) return { code: 'relay_op_not_allowed', message: 'the demand path never relays' };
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
  const callerAttest = typeof body.callerAttest === 'string' ? body.callerAttest.slice(0, 32) : '';
  return { frame: { type: 'hub-bridge-request', v: demand.BRIDGE_VERSION, rid, callerSessionId, op, args, deadlineMs, ...(callerAttest ? { callerAttest } : {}) } };
}

/**
 * The caller's row, from this machine's cached registry, else through exactly ONE exact directory
 * lookup whose (validated) member is written with the awaited metadata upsert — the caller then has
 * to be readable off the ACTUAL cache. An unknown, disabled, stale or unresolvable source is refused
 * by name; nothing here ever reads the body's actor for identity.
 */
async function _resolveSourceRow(rawSourceId) {
  // The row/trust lookup and the exact directory lookup are keyed on the caller's
  // CURRENT id, so a peer that presents a retired one is canonicalised first (idempotent).
  const sourceId = canonicalMachineId(String(rawSourceId || ''));
  const known = demand.knownRow(sourceId);
  if (known) return { ok: true, row: known };
  const view = _configuration();
  const assignment = view && view.assignment ? view.assignment : null;
  const roots = assignment && Array.isArray(assignment.coordinatorIds) ? assignment.coordinatorIds : [];
  const primaryId = String(roots[0] || '');
  const directory = _directory();
  const db = _db();
  const pool = _pool();
  if (!primaryId || !directory || typeof directory.lookupMember !== 'function' || !db || !pool) {
    return { ok: false, code: 'demand_source_unknown' };
  }
  let lookup = null;
  try {
    lookup = await directory.lookupMember(sourceId, { headers: _peerHeadersFor(primaryId) });
  } catch {
    lookup = null; // expected: a transport fault is "unknown source" (a named refusal below)
  }
  if (!lookup || lookup.ok !== true || !lookup.member) return { ok: false, code: 'demand_source_unknown' };
  const member = typeof directory.normalizeMember === 'function' ? directory.normalizeMember(lookup.member) : null;
  if (!member || String(member.instanceId) !== String(sourceId)) return { ok: false, code: 'demand_source_unknown' };
  try {
    await directory.applyMemberUpsert({ member, db, pool, noteRegistryChanged: () => {} });
  } catch {
    return { ok: false, code: 'demand_source_unknown' };
  }
  const after = demand.knownRow(sourceId);
  if (!after) return { ok: false, code: 'demand_source_unknown' };
  return { ok: true, row: after };
}

/**
 * The demand lane's one handler. Guards, envelope, source attestation, then the EXISTING dispatcher.
 */
async function handleDemand(req, res) {
  if (_refuseNonPeer(req, res)) return;
  const read = await _readJson(req);
  if (!read.ok) {
    return read.code === 'request_too_large'
      ? _fail(res, 'request_too_large', `request body exceeds ${BODY_LIMIT_BYTES} bytes`, 413)
      : _fail(res, 'invalid_json', 'request body is not valid JSON', 400);
  }
  const body = read.body;
  const selfId = _selfInstanceId();
  // The configuration must be the receiver's OWN current one, and the caller's digest — presented in
  // the HEADER, never in the body — must match it exactly: the ORIGINAL assignment object, never a
  // normalized copy.
  const configuration = _configuration();
  const assignment = configuration && configuration.configured === true ? configuration.assignment : null;
  if (!assignment || !selfId) return _fail(res, 'population_setup_required', 'this machine has no current population assignment');
  // The AUTHORITY digest the configuration view carried; else today's hash.
  const expectedDigest = require('../population-contract').storedAssignmentDigest(configuration) || '';
  // The digest is the HEADER's alone: the body is never consulted for it, so no body field can
  // carry (or override) the assignment claim.
  const presented = String((req && req.headers && req.headers[demand.ASSIGNMENT_HEADER]) || '');
  if (!expectedDigest || presented !== expectedDigest) {
    return _fail(res, 'population_assignment_mismatch', 'the presented assignment digest is not this machine\'s current one');
  }
  const targetHeader = req && req.headers ? req.headers[demand.TARGET_HEADER] : undefined;
  const validated = _validateFrame(body, bridge.listOps(), selfId, targetHeader);
  if (!validated.frame) return _fail(res, validated.code, validated.message, 200, typeof body.rid === 'string' ? body.rid : '');
  const rid = validated.frame.rid;

  // A peer that presents a RETIRED id is the SAME box under its current id, so resolve
  // the caller through the durable alias graph before the row/trust lookup and the dispatch identity.
  // No proof recorded -> canonicalMachineId(id) is id, so the attested id is used unchanged.
  const sourceId = canonicalMachineId(String((req.ctmAuth && req.ctmAuth.peerInstanceId) || ''));
  const source = await _resolveSourceRow(sourceId);
  if (!source.ok) return _fail(res, source.code, `source machine '${sourceId}' is not a verified, enabled pool member here`, 200, rid);
  // AFTER the awaited source attestation, and BEFORE the dispatcher: everything the frame claimed is
  // re-pinned against the receiver's CURRENT configuration, identity and credential. Anything that
  // moved is a named refusal with ZERO execution — never a dispatch under a stale claim.
  const current = _configuration();
  const currentDigest = current && current.configured === true
    ? (require('../population-contract').storedAssignmentDigest(current) || '')
    : '';
  if (!currentDigest || currentDigest !== expectedDigest) {
    return _fail(res, 'population_assignment_mismatch', 'this machine\'s population assignment changed during the request', 200, rid);
  }
  if (_selfInstanceId() !== selfId || targetHeader !== selfId) {
    return _fail(res, 'demand_target_mismatch', 'this machine\'s identity changed during the request', 200, rid);
  }
  const pool = _pool();
  if (!pool || typeof pool.isCurrent !== 'function' || !pool.isCurrent(_bearer(req))) {
    return _fail(res, 'demand_secret_stale', 'the presented pool secret is no longer the current one', 403, rid);
  }
  if (!demand.knownRow(sourceId)) {
    return _fail(res, 'demand_source_unknown', `source machine '${sourceId}' is no longer a verified, enabled pool member here`, 200, rid);
  }

  // The access decision/the audit row: the EXISTING dispatcher, with the caller's attested
  // identity as the pinned link identity. `_ownerMachine(callerSessionId)` and its ONE bounded
  // catalog refresh therefore work unchanged, and this handler never runs an op itself.
  let reply = null;
  await bridge.handleRequest(
    { kind: 'control', machineInstanceId: sourceId, machineName: String(source.row.displayName || '') },
    validated.frame,
    (frame) => {
      reply = frame;
    },
  );
  if (!reply) return _fail(res, 'demand_dispatch_failed', 'the bridge produced no reply');
  // A client that has already gone cannot be told the outcome; the row stays recorded locally
  // and the SENDER answers `outcome_unknown` — a possibly executed command is never replayed.
  try {
    return _send(res, 200, reply);
  } catch (error) {
    if (_deps.logger && typeof _deps.logger.warn === 'function') {
      _deps.logger.warn(`[hub-bridge] demand reply could not be delivered: ${(error && error.message) || error}`);
    }
    return res;
  }
}

/** Idempotent: the router throws on a duplicate exact registration, so the group lands exactly once. */
function register() {
  if (_registered) return;
  _registered = true;
  _sibling();
  registerApiRoutes('hub-bridge-demand', [
    { method: 'POST', path: demand.DEMAND_PATH, handler: (req, res) => handleDemand(req, res) },
  ]);
}

function _resetRegistrationForTests() {
  _registered = false;
}

module.exports = {
  BODY_LIMIT_BYTES,
  FRAME_FIELDS,
  FORBIDDEN_FIELDS,
  configure,
  register,
  _resetForTests,
  _resetRegistrationForTests,
  handleDemand,
};
