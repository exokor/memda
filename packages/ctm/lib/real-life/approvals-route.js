'use strict';

// The real-life approvals HTTP surface — three thin rows over
// lib/real-life/approval-basis.js (the gate) and lib/real-life/approvals-store.js (the store).
//
//   POST /api/real-life/approvals             {repo_root, path, family, value_sha256, owner_words}
//        -> 201 {id, basis, basis_ref}
//        -> 200 with the EXISTING {id, basis, basis_ref} when an identical ACTIVE key is re-requested
//        -> 409 {error:'approval_unbased', reason}  reason in quote_not_found | programmatic_match |
//                                                    quote_names_no_example | no_basis
//        -> 503 {error:'approval_evidence_unavailable', cause}
//        -> 400 {error:'invalid_request', field}
//   GET  /api/real-life/approvals/:id         -> 200 {id, repo_root, path, family, value_sha256, revoked}
//                                              | 404 (NEVER returns owner_words)
//   POST /api/real-life/approvals/:id/revoke  {reason, owner_words}
//        -> 200 {id, revoked:true} | 409 like POST (the same two bases must name the path or the value)
//
// Flag CTM_REAL_LIFE_APPROVALS (lib/env-flags.js#boolFlag, default ON). OFF: every route answers
// 404 {error:'not_enabled'}, before the bearer check.
//
// AN AGENT CAN NEVER SELF-APPROVE. The caller's session is the runtime bearer's own claim
// (`X-CTM-Session-Id`), canonicalised through the SAME resolver the delegate door uses; it is NEVER a
// field the body may name (`requested_by_session` / `caller` in the body is ignored). The basis lives in
// approval-basis.js, which reads no body field for the caller.
//
// Registration rides lib/program/events-wiring.js (the file that already binds `programsApi.productionOwnerEvidence`
// for the ask surface): lib/api/session-asks.js#configure documents why, and this module takes its deps bag
// the SAME way. Mounting the route table and binding the production reader need ONE line each in a file
// this worker does not own — see the report.

const { registerApiRoutes } = require('../api-router');
const { boolFlag } = require('../env-flags');
const { resolveRuntimeGoalToken, equalToken } = require('../runtime-goal-api');
const basis = require('./approval-basis');
const store = require('./approvals-store');

const FLAG = 'CTM_REAL_LIFE_APPROVALS';
const MAX_BODY_BYTES = 64 * 1024;

let _deps = null;

/** Flag: default ON; only an explicit falsy token ('0'/false/no/off) turns the surface off. */
function approvalsEnabled() {
  return boolFlag(FLAG, true);
}

function writeJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function respond(res, status, payload) {
  const deps = _deps || {};
  if (typeof deps.sendJsonResponse === 'function') return deps.sendJsonResponse(res, status, payload);
  return writeJson(res, status, payload);
}

async function readBody(req, limitBytes = MAX_BODY_BYTES) {
  const deps = _deps || {};
  if (typeof deps.readJsonRequestBody === 'function') return deps.readJsonRequestBody(req, { limitBytes });
  const chunks = [];
  let size = 0;
  await new Promise((resolve, reject) => {
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) { reject(Object.assign(new Error('request_body_too_large'), { code: 'request_body_too_large' })); return; }
      chunks.push(chunk);
    });
    req.on('end', resolve);
    req.on('error', reject);
  });
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

async function readJsonOr400(req, res) {
  try {
    return { ok: true, data: await readBody(req) };
  } catch (error) {
    /* expected: an unreadable/oversized body is the caller's 400, not a server fault */
    respond(res, 400, { error: 'invalid_request', field: 'body' });
    return { ok: false };
  }
}

// The CTM runtime bearer, required even for loopback auto-admin callers — the same door
// lib/api/session-asks.js#requireRuntimeBearer guards.
function requireRuntimeBearer(req, res) {
  const bearer = String((req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '');
  if (!equalToken(bearer, resolveRuntimeGoalToken(process.env))) {
    respond(res, 401, { error: 'caller_unauthenticated' });
    return false;
  }
  return true;
}

/** The canonical CTM session id for a presented caller id, or the input verbatim. */
function canonicalCallerSessionId(raw, deps = null) {
  const value = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!value) return '';
  try {
    const resolveParent = require('../session-create/delegate-worker').resolveParentCtmSessionId;
    const resolved = resolveParent(deps || callerIdentityDeps(), value);
    const owner = resolved && resolved.parent_ctm_session_id ? String(resolved.parent_ctm_session_id) : '';
    return owner || value;
  } catch (error) {
    // an identity that cannot be canonicalised is used verbatim; it is never emptied
    console.error('[real-life-approvals] caller identity resolution failed:', (error && error.message) || error);
    return value;
  }
}

function callerIdentityDeps() {
  const deps = _deps || {};
  return { getSession: typeof deps.getSession === 'function' ? deps.getSession : null, dbModule: deps.dbModule || null };
}

/** @returns {{raw:string, canonical:string}} the bearer's own session claim, canonicalised. */
function callerSessionIdOf(req, deps = null) {
  const headers = (req && req.headers) || {};
  const raw = String(headers['x-ctm-session-id'] || '').trim();
  return { raw, canonical: canonicalCallerSessionId(raw, deps) };
}

/** The core handle the approvals store writes on ('real_life_approvals' is classified 'core'). */
function resolveDb() {
  const deps = _deps || {};
  if (deps.db && typeof deps.db.prepare === 'function') return deps.db;
  const dbModule = deps.dbModule;
  if (!dbModule) return null;
  if (typeof dbModule.dbFor === 'function') return dbModule.dbFor('programs');
  if (typeof dbModule.getDomainDb === 'function') return dbModule.getDomainDb('core');
  return null;
}

/** The gate's deps: the bearer-resolved caller plus every injected reader. */
function basisDeps(callerSessionId) {
  const deps = _deps || {};
  return {
    callerSessionId,
    db: deps.db || null,
    dbModule: deps.dbModule || null,
    ownerEvidence: typeof deps.ownerEvidence === 'function' ? deps.ownerEvidence : null,
    rulingsFor: typeof deps.rulingsFor === 'function' ? deps.rulingsFor : null,
  };
}

/** Map a failed gate result to its HTTP status + body. */
function respondGateFailure(res, result) {
  if (result.error === 'invalid_request') return respond(res, 400, { error: 'invalid_request', field: result.field });
  if (result.error === 'approval_unbased') return respond(res, 409, { error: 'approval_unbased', reason: result.reason });
  return respond(res, 503, { error: 'approval_evidence_unavailable', cause: result.cause || 'unknown' });
}

async function handlePostApproval(req, res) {
  if (!approvalsEnabled()) return respond(res, 404, { error: 'not_enabled' });
  if (!requireRuntimeBearer(req, res)) return;
  const parsed = await readJsonOr400(req, res);
  if (!parsed.ok) return;
  const data = parsed.data;
  const caller = callerSessionIdOf(req);
  const result = await basis.approvalBasis(data, basisDeps(caller.canonical));
  if (!result.ok) return respondGateFailure(res, result);
  const db = resolveDb();
  if (!db) return respond(res, 503, { error: 'approval_evidence_unavailable', cause: 'store_unavailable' });
  store.ensureApprovalsSchema(db);
  const existing = store.findActiveApproval(db, result.fields);
  if (existing) return respond(res, 200, { id: existing.id, basis: existing.basis, basis_ref: existing.basis_ref });
  let row;
  try {
    row = store.insertApproval(db, { ...result.fields, basis: result.basis, basis_ref: result.basis_ref, requested_by_session: caller.canonical });
  } catch (error) {
    // A racing identical insert loses the unique index: read the winner instead of minting a second row.
    const raced = store.findActiveApproval(db, result.fields);
    if (raced) return respond(res, 200, { id: raced.id, basis: raced.basis, basis_ref: raced.basis_ref });
    throw error; // RETHROW: an unexpected store failure is a server fault, never a silent 4xx
  }
  return respond(res, 201, { id: row.id, basis: row.basis, basis_ref: row.basis_ref });
}

async function handleGetApproval(req, res, id) {
  if (!approvalsEnabled()) return respond(res, 404, { error: 'not_enabled' });
  if (!requireRuntimeBearer(req, res)) return;
  const db = resolveDb();
  if (!db) return respond(res, 404, { error: 'not_found' });
  const row = store.getApprovalById(db, id);
  if (!row) return respond(res, 404, { error: 'not_found' });
  return respond(res, 200, store.publicRow(row));
}

async function handlePostRevoke(req, res, id) {
  if (!approvalsEnabled()) return respond(res, 404, { error: 'not_enabled' });
  if (!requireRuntimeBearer(req, res)) return;
  const parsed = await readJsonOr400(req, res);
  if (!parsed.ok) return;
  const data = parsed.data;
  const db = resolveDb();
  const row = db ? store.getApprovalById(db, id) : null;
  if (!row || row.revoked_at) return respond(res, 404, { error: 'not_found' });
  const caller = callerSessionIdOf(req);
  const result = await basis.approvalBasis({
    repo_root: row.repo_root, path: row.path, family: row.family, value_sha256: row.value_sha256, owner_words: data.owner_words,
  }, basisDeps(caller.canonical));
  if (!result.ok) return respondGateFailure(res, result);
  store.revokeApproval(db, id, { by_session: caller.canonical, reason: data.reason });
  return respond(res, 200, { id, revoked: true });
}

const APPROVAL_ROUTES = Object.freeze([
  { method: 'POST', path: '/api/real-life/approvals', handler: handlePostApproval },
  // The `:id` rows are anchored regexes so the collection path is never shadowed, exactly as
  // lib/api/session-asks.js anchors its own parameterized rows.
  {
    method: 'GET',
    regex: /^\/api\/real-life\/approvals\/([^/]+)$/,
    handler: (req, res, url, params) => handleGetApproval(req, res, params['1']),
  },
  {
    method: 'POST',
    regex: /^\/api\/real-life\/approvals\/([^/]+)\/revoke$/,
    handler: (req, res, url, params) => handlePostRevoke(req, res, params['1']),
  },
]);

// deps: { db?, dbModule?, readJsonRequestBody?, sendJsonResponse?, getSession?, ownerEvidence?, rulingsFor?, router? }
function configure(deps = {}) {
  _deps = {
    db: deps.db || null,
    dbModule: deps.dbModule || null,
    readJsonRequestBody: deps.readJsonRequestBody || null,
    sendJsonResponse: deps.sendJsonResponse || null,
    getSession: typeof deps.getSession === 'function' ? deps.getSession : null,
    ownerEvidence: typeof deps.ownerEvidence === 'function' ? deps.ownerEvidence : null,
    rulingsFor: typeof deps.rulingsFor === 'function' ? deps.rulingsFor : null,
    router: deps.router || null,
  };
  return module.exports;
}

let _registered = false;

/** Register the three rows; lib/api-router.js throws on a duplicate EXACT registration, so a repeat is a no-op. */
function register() {
  if (!_registered) {
    _registered = true;
    registerApiRoutes('real-life-approvals', APPROVAL_ROUTES);
  }
  return APPROVAL_ROUTES.map(({ method, path, regex }) => ({ method, path, regex }));
}

// Test seam: the handlers, without the router.
function _handlers() {
  return {
    handlePostApproval, handleGetApproval, handlePostRevoke,
    approvalsEnabled, callerSessionIdOf, resolveDb, configure,
  };
}

module.exports = {
  FLAG,
  APPROVAL_ROUTES,
  approvalsEnabled,
  configure,
  register,
  _handlers,
};
