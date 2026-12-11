'use strict';

// The
// PEER-LANE CLIENT of the phone-access orchestrator — the ONE file that talks to
// lib/hub-bridge-peer.js.
//
// Why a module of its own. The orchestrator has exactly two sanctioned network paths and
// they are different in kind: `callOverChannel` (lib/phone-access.js) is a LOOPBACK socket with a
// 127.0.0.1 tripwire, while this file is the SIGNED, member-authenticated cross-machine lane. Keeping
// the peer calls here means lib/phone-access.js holds no `hub-bridge-peer` edge at all — the
// orchestrator decides WHAT to ask and who holds the queue; this module knows HOW a peer is dialled
// and how its reply is read. tests/phone-access-peer-read.test.js pins both halves.
//
// Two calls, both this module's own:
//   readPending  `phone_access.pending`  — the holder's anchor-facts + its own queue, one round trip
//   decide       `phone_access.decide`   — the holder's own store mutation, taken AT the holder
//
// The callerSessionId (and the peer route's own `_validateFrame` rule: non-empty, <= 200 chars).
// A phone-access call is machine-originated — there is no owner session on the caller — so the frame
// carries a SYNTHETIC, self-describing id, `phone-access:<this machine's instance id>`. It is an
// attribution label for the callee's audit row, never a credential: admission on the receiving side
// is a current pool member's Ed25519 signature over the current pool secret, proved by
// lib/api/hub-bridge-peer.js before any op lookup, plus the machine-scoped ops' rule that the link
// must name the authenticated machine. See `registerBridgeOps` in lib/phone-access.js for why the
// receiving op is machine-scoped and tier `none`.
//
// No new trust: this module never dials an address of its own choosing. Every dial is
// lib/hub-bridge-peer.js's `peerCall`, which walks the row's own `peer` candidates (LAN TLS, the
// row's url, then the member's relay origins) and refuses loopback/`*.localhost` candidates.

const PEER_PENDING_OP = 'phone_access.pending';
const PEER_DECIDE_OP = 'phone_access.decide';
/** One peer round trip per machine per plan — an 8 s budget. */
const PEER_READ_DEADLINE_MS = 8000;
/** A decision is a single store mutation, so it gets the same 8 s as a read. */
const PEER_DECIDE_DEADLINE_MS = 8000;
/** The synthetic caller-session prefix; the peer route's cap is 200 characters (lib/hub-bridge-demand.js). */
const SESSION_PREFIX = 'phone-access:';
const SESSION_ID_MAX = 200;
/** A refusal code this module is willing to repeat: the bridge lane's own vocabulary, nothing else. */
// The two PURE answer readers live in their own require-free module, so the
// hub's push store (reached from the link router) does not pull this file's peer-bridge closure.
const { parsePendingAnswer, validatePendingRows } = require('./phone-access-pending-shape');
const SAFE_CODE_RE = /^[a-z][a-z0-9_]{0,47}$/;

/**
 * The deps bag one call reads its two seams from — lib/phone-access.js's configured object, forwarded
 * verbatim. Both fall back to the real module lazily, so a process that never plans over the peer lane
 * never loads lib/hub-bridge-peer.js.
 */
function _depsOf(deps) {
  return deps && typeof deps === 'object' ? deps : {};
}

/** lib/hub-bridge-peer.js — the ONE module this file talks to (the test asserts the single edge). */
function _hubBridgePeer() {
  // eslint-disable-next-line global-require
  return require('./hub-bridge-peer');
}

/**
 * The callerSessionId every peer call carries: `phone-access:<instanceId>`.
 *
 * Non-empty by construction (the peer route refuses an empty one with `bad_request` before dispatch —
 * lib/api/hub-bridge-peer.js `_validateFrame`), and truncated to the route's own 200-character cap so
 * an over-long registry id can never turn the call into a refusal.
 */
function sessionIdFor(instanceId) {
  const id = String(instanceId == null ? '' : instanceId).trim().slice(0, SESSION_ID_MAX - SESSION_PREFIX.length);
  return `${SESSION_PREFIX}${id}`;
}

/**
 * lib/hub-bridge-peer.js's `peerCandidates(row)` — the pure, synchronous "can this row be reached over
 * the signed peer lane at all?" test (a member key plus at least one non-loopback dial url). Injected
 * by a unit test; required lazily otherwise, so a process that never plans over the peer lane never
 * loads the module.
 */
function candidatesFor(row, deps) {
  const injected = _depsOf(deps).peerCandidates;
  try {
    if (typeof injected === 'function') return injected(row) || [];
    return _hubBridgePeer().peerCandidates(row) || [];
  } catch {
    return []; // expected: an unresolvable peer module is "no peer lane", never a thrown plan
  }
}

/** `hubBridgePeer.peerCall` — the ONE signed cross-machine call this module makes. */
function call(request, deps) {
  const injected = _depsOf(deps).peerCall;
  if (typeof injected === 'function') return Promise.resolve(injected(request));
  return Promise.resolve(_hubBridgePeer().peerCall(request));
}

/** The refusal code a peer reply carries, or this module's own fallback (never a credential-shaped string). */
function refusalCode(reply) {
  const error = reply && reply.error && typeof reply.error === 'object' ? reply.error : null;
  // Both refusal shapes are read: the bridge lane's `{ok:false, error:{code}}` (a thrown op) and the
  // resolved `{ok:true, result:{ok:false, code}}` a store-level refusal comes back as.
  const result = reply && reply.result && typeof reply.result === 'object' ? reply.result : null;
  const code = String((error && error.code) || (result && result.code) || '').trim().toLowerCase();
  return SAFE_CODE_RE.test(code) ? code : 'peer_unreachable';
}

/** The status a peer decision's refusal code answers with. */
function failureStatus(code) {
  if (code === 'request_unknown' || code === 'request_not_found') return 404;
  if (code === 'request_expired' || code === 'already_decided') return 409;
  return 502;
}

// ---------------------------------------------------------------------------------------------
// The warning ledger — instanceId -> the last code this module warned about for it
// ---------------------------------------------------------------------------------------------

/**
 * A machine that cannot be read is NAMED, never silently filtered — but the plan polls, so the
 * same failure must not re-log on every tick. One line per (instanceId, code) CHANGE; a machine that
 * starts answering clears its entry, so a later regression is reported again. It lives here, beside the
 * read that produces the codes; `_resetForTests()` is what gives each test file a clean one.
 */
const _warnedCodes = new Map();

/** Warn ONCE per (instanceId, code) change. `log` is the caller's logger (never a throw). */
function warnOnce(instanceId, code, message, log) {
  const id = String(instanceId || '');
  const key = String(code || '');
  if (_warnedCodes.get(id) === key) return;
  _warnedCodes.set(id, key);
  try {
    (log || console).warn(message);
  } catch { /* expected: a broken logger never fails a read */ }
}

/** This machine answered — forget its last failure so a later one is logged again. */
function clearWarn(instanceId) {
  _warnedCodes.delete(String(instanceId || ''));
}

/**
 * The warning ledger — `${instanceId}\u0000${field}` -> already warned. A SEPARATE map from
 * `_warnedCodes`, because a malformed row rides a read that otherwise SUCCEEDED: `_peerRead` clears
 * the reachability entry on every answer, so a shape drift must keep its own once-per-(instanceId,
 * field) memory or it would re-log on every poll.
 */
const _warnedMalformed = new Map();

/** Warn ONCE per (instanceId, field) — the field names the drift, the id names the holder. */
function warnMalformedOnce(instanceId, field, warn) {
  const id = String(instanceId || '');
  const name = String(field || '');
  const key = `${id}\u0000${name}`;
  if (_warnedMalformed.has(key)) return;
  _warnedMalformed.set(key, true);
  const line = `[phone-access] ${id} pairing read is malformed: ${name} missing or not a valid value`;
  try {
    if (typeof warn === 'function') warn(line);
    else console.warn(line);
  } catch { /* expected: a broken logger never fails a read */ }
}

// ---------------------------------------------------------------------------------------------
// The two calls
// ---------------------------------------------------------------------------------------------

/**
 * The `phone_access.pending` over the signed peer lane — the holder's own anchor-facts fields plus its
 * pending queue, in one round trip (the holder is the only authority, so nothing is copied here,
 * it is ASKED). `peerCall` never throws and never replays after the wire.
 *
 * @param {{machine:object, selfInstanceId:string, deps?:object}} request `machine` is one
 *        lib/phone-access.js row (its RAW registry row rides along as `machine.row`)
 * @returns {Promise<{ok:true, facts:object, pending:object[]}|{ok:false, code:string, message:string}>}
 */
async function readPending({ machine, selfInstanceId, deps } = {}) {
  const target = machine && typeof machine === 'object' ? machine : {};
  let reply = null;
  try {
    reply = await call({
      op: PEER_PENDING_OP,
      args: {},
      targetRow: target.row,
      deadlineMs: PEER_READ_DEADLINE_MS,
      callerSessionId: sessionIdFor(selfInstanceId),
    }, deps);
  } catch (error) {
    // REPORT via the caller's named refusal: `peerCall` documents that it never throws, so a rejection
    // here can only be an injected fake — it is still a transport failure, not a plan crash.
    return { ok: false, code: 'peer_unreachable', message: String((error && error.message) || error) };
  }
  if (!reply || reply.ok !== true || !reply.result || typeof reply.result !== 'object') {
    return { ok: false, code: refusalCode(reply), message: 'the peer answered without a pending payload' };
  }
  // The ONE projection, shared with the hub's push store (parsePendingAnswer above).
  const parsed = parsePendingAnswer(reply.result, target);
  return { ok: true, facts: parsed.facts, pending: parsed.pending };
}

// ---------------------------------------------------------------------------------------------
// The ONE projection per row. `phone_access.pending.pending[]` is ALREADY the hub's public plan
// shape (`lib/phone-access-read-budget.js` `pendingFromRequests` ran on the holder — the module split moved that
// helper out of lib/phone-access.js for its line cap), so the hub MERGES it — it must never run that
// projection over it a second time (its `id` guard would `continue` every row).
// The loopback route is the other shape (raw store rows) and keeps its single projection.
// ---------------------------------------------------------------------------------------------

/**
 * The merge contract: validate the holder's already-projected rows, drop the expired ones (the
 * holder's clock is a DIFFERENT machine, so the hub re-tests expiry and nothing else), and stamp
 * `isAnchor` — the holder cannot know the hub's anchor (lib/phone-access.js:1281-1283).
 *
 * @param {Array<object>} rows `phone_access.pending`'s `pending` array
 * @param {{instanceId?:string, anchorId?:string, machineName?:string, nowMs?:number,
 *          warn?:function}} opts `warn` is the caller's logger (a malformed row warns once per field)
 * @returns {{rows:object[], dropped:object, malformedField:(string|null)}}
 */
function mergePendingRows(rows, { instanceId, anchorId, machineName, nowMs, warn } = {}) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const name = String(machineName || '');
  const id = String(instanceId || '');
  const checked = validatePendingRows(rows);
  if (checked.malformedField) warnMalformedOnce(id, checked.malformedField, warn);
  const out = [];
  for (const row of checked.valid) {
    const expiresAt = Number(row.expiresAt);
    if (expiresAt && expiresAt <= now) { checked.dropped.expired = (checked.dropped.expired || 0) + 1; continue; }
    out.push({
      requestId: String(row.requestId),
      code: String(row.code || ''),
      label: String(row.label || ''),
      createdAt: Number(row.createdAt) || 0,
      expiresAt,
      instanceId: String(row.instanceId || id),
      machineName: String(row.machineName || name || ''),
      origin: String(row.origin || ''),
      deviceHint: String(row.deviceHint || ''),
      isAnchor: id === String(anchorId || ''),
    });
  }
  return { rows: out, dropped: checked.dropped, malformedField: checked.malformedField };
}

/**
 * The `machines[]` state for one peer read, DERIVED from the read it describes (never
 * stamped before it). A malformed queue is `'malformed'` + the offending field; an `ok` read with no
 * public url is still `ok` but carries `no_public_url` — the machine contributes no queue and the plan
 * says why instead of dropping it in silence.
 */
function stateFromPendingRead(read) {
  const facts = (read && read.facts) || {};
  const urls = Array.isArray(facts.publicUrls) ? facts.publicUrls : [];
  const checked = validatePendingRows(read && read.pending);
  if (checked.malformedField) return { pairingRead: 'malformed', pairingReadField: checked.malformedField };
  if (!urls.length) return { pairingRead: 'ok', pairingReadCode: 'no_public_url' };
  return { pairingRead: 'ok' };
}

/**
 * The `phone_access.decide` over the same lane the read used: the holder takes the decision
 * itself, nothing is copied. `scopes` is the LOOPBACK ROUTE'S OWN body — the caller maps its
 * `read`/`drive` word through lib/phone-access.js's `PAIRING_SCOPES` exactly as the loopback approve
 * route does, so the two lanes cannot drift.
 *
 * The op's own codes come back unmapped (`request_unknown` / `request_expired` / `already_decided`);
 * `failureStatus` is the status the caller answers with.
 *
 * @param {{machine:object, requestId:string, decision:'approve'|'reject', scopes?:string[],
 *          grantInstanceIds?:string[], selfInstanceId:string, deps?:object}} request
 * @returns {Promise<{ok:true, status:number, results:object[]}|{ok:false, status:number, code:string, message:string}>}
 */
async function decide({ machine, requestId, decision, scopes, grantInstanceIds, selfInstanceId, deps } = {}) {
  const target = machine && typeof machine === 'object' ? machine : {};
  const args = { requestId, decision };
  if (decision === 'approve') {
    args.scopes = Array.isArray(scopes) && scopes.length > 0 ? scopes.map((scope) => String(scope)) : ['read'];
  }
  if (Array.isArray(grantInstanceIds) && grantInstanceIds.length > 0) {
    args.grantInstanceIds = grantInstanceIds.map((id) => String(id));
  }
  let reply = null;
  try {
    reply = await call({
      op: PEER_DECIDE_OP,
      args,
      targetRow: target.row,
      deadlineMs: PEER_DECIDE_DEADLINE_MS,
      callerSessionId: sessionIdFor(selfInstanceId),
    }, deps);
  } catch (error) {
    return { ok: false, status: 502, code: 'machine_unreachable', message: String((error && error.message) || error) };
  }
  if (!reply || reply.ok !== true || !reply.result || typeof reply.result !== 'object' || reply.result.ok === false) {
    const code = refusalCode(reply);
    return { ok: false, status: failureStatus(code), code, message: 'the peer refused the decision' };
  }
  const results = Array.isArray(reply.result.results) && reply.result.results.length
    ? reply.result.results
    : [{ instanceId: target.instanceId, step: decision, ok: true }];
  return { ok: true, status: 200, results };
}

/** Tests only: drop the warning ledgers so the next file starts clean. */
function _resetForTests() {
  _warnedCodes.clear();
  _warnedMalformed.clear();
}

module.exports = {
  PEER_PENDING_OP,
  PEER_DECIDE_OP,
  PEER_READ_DEADLINE_MS,
  PEER_DECIDE_DEADLINE_MS,
  sessionIdFor,
  candidatesFor,
  call,
  refusalCode,
  failureStatus,
  warnOnce,
  clearWarn,
  warnMalformedOnce,
  parsePendingAnswer,
  validatePendingRows,
  mergePendingRows,
  stateFromPendingRead,
  readPending,
  decide,
  _resetForTests,
};
