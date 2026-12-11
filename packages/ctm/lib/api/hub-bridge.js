'use strict';

// the HTTP surface of
// the hub-bridge lane.
//
// BOX side (loopback only):
//     GET  /api/hub-bridge/status[?session=<ctmSessionId>]
//          -> { role:'box'|'none', hubs:[{hubInstanceId,hubDisplayName,connected}], poolMembers,
//               self:{instanceId,displayName}, session?:{hubInstanceId,hubDisplayName,connected}|null,
// chromeHost: boolean } (this machine's isChromeHost() verdict, read)
//     POST /api/hub-bridge/call    body { callerSessionId, op, args, deadlineMs? } -> 200 { ok, result|error }
//     POST /api/hub-bridge/put     body { callerSessionId, sourcePath, name?, machine?, overwrite?,
//                                       deadlineMs? } -> 200 the lib/hub-bridge-put.js envelope
// (CTM reads the file, chunks it through `fs.put`)
//
// PEER side (admin + peerControl,
//   registered by lib/api/hub-bridge-peer.js in its own router group):
//     POST /api/hub-bridge/peer   body { v, rid, target, callerSessionId, op, args, deadlineMs }
//                                 -> 200 the bridge reply frame, for a caller whose Ed25519 signature
//                                 over ("@method" "@path" "content-digest") verified against a current
//                                 pool member's stored member key. It never forwards (`relay.*` is
// refused by name) and it is the ONE route exempts from the
//                                 plugin-ingress refusal, and only with a `Signature-Input` header.
//
// HUB side (user principal only, lib/auth-rules.js rows are `admin` + stepUp 'remote'
// and deliberately carry NO peerControl, so the box's peer bearer can never mint a grant):
//     POST   /api/hub-bridge/members/:machine/relay-setup        body { invite?, code?, slug?,
//                                                machineName?, dnsToken?, revision?, deadlineMs?,
//                                                callerSessionId? } -> 200 the MEMBER's own
// relay response; the hub dispatches, the member runs
// and the hub writes no relay state at all.
//     GET    /api/hub-bridge/members/:machine/relay-setup-state  ?fresh=1 -> 200 the member's own
//                                                read-only state read.
//     GET    /api/hub-bridge/grants              -> { grants, pending }   (Grant rows carry scope/always)
//     POST   /api/hub-bridge/grants              body { machineId, callerSessionId, tier, ttlSec?, always? }
//                                                callerSessionId is a uuid — or '*' for every session of
// that machine; always:true is durable.
//     DELETE /api/hub-bridge/grants              body { machineId, callerSessionId, tier? }
//     POST   /api/hub-bridge/pending/:id/deny
// GET /api/hub-bridge/trust -> the trust file (incl. Its durable `grants`)
//     PUT    /api/hub-bridge/trust               body { default?, machines? }  (never writes `grants`)
// GET /api/hub-bridge/audit?machineId=&limit= -> { entries, summary } (digest+label only)
// GET /api/hub-bridge/chrome-status -> { ok, chromeHost, status } (THIS
//                                                machine's own enablement, for the Machines page's
//                                                Chrome row — the door's own /api/chrome-door/status
//                                                needs the shim's capability token, which a page has not)
// DELETE /api/hub-bridge/audit?machineId=|all=1 -> { ok, removed } (audited clear)
// GET /api/hub-bridge/machine-sessions?machineId=<id> -> { ok, sessions:[{id,title}] }
//                                                newest first, <= 50; the grant card's session picker)
//
// A BRIDGE error on status/call is DATA with HTTP 200; only a
// malformed JSON body is a 400. The hub-side admin routes answer 400 for a bad body and 200 otherwise.
//
// Same configure()/register() shape as lib/api/machine-pool.js; the handler bodies live in
// lib/hub-bridge-box.js's singleton (box side) and lib/hub-bridge-access.js's singleton (hub side).

const crypto = require('node:crypto');
const { registerApiRoutes } = require('../api-router');
// The pure half (the proof readers + the principal codes) comes from the LEAF core, so this module does
// not make lib/peer-identity.js's roster/db closure reachable for them.
// the relay actor is bound to the PROVEN
// caller, and the audit names the proven hub, never the body's `via.hubInstanceId`. `isPoolCoordinator`
// is defined in the leaf too (its one input, the pinned coordinator, is registered by
// lib/peer-identity.js at load) — see lib/api/hub-role.js for why the leaf, not peer-identity.
// `isOwnerMachine` comes from the SAME leaf and is the predicate the owner rows
// themselves decide with (lib/auth-rules/parts/01-rule.js, lib/program/owner-auth.js): the pinned pool
// coordinator OR this machine itself. The relay.setup owner assertion is accepted only from it.
const {
  isProvenRequest, canBindPeerBody, readJsonBodyBoundToProof, PEER_PRINCIPAL_CODES, isPoolCoordinator, isOwnerMachine,
} = require('../peer-sign');
const { peerProvenIdentityEnabled } = require('../env-flags');
// the on-demand lane's ONE receiving route, in its own module and its own router group so this file
// keeps its existing status/call/relay/admin surface untouched (no route is registered twice).
const demandApi = require('./hub-bridge-demand');
// the SIGNED direct
// peer lane's receiving route, in its own module and its own router group for the same reason — no
// route above gains a second handler and this composition entrypoint stays re-evaluable.
const peerApi = require('./hub-bridge-peer');
// the ONE hub-side
// dispatch behind the two Machines-page routes below. It requires nothing from this module (its
// production deps are resolved lazily inside it), so this is a leaf require, not a cycle.
const relaySetupOp = require('../relay-setup-op');
// the session-naming half of a browser grant — which sessions a machine has,
// and which real session a POSTed id (or its prefix) names. Its only requires are lazy (`../server-state`,
// `./remote-machine-catalog`), so this edge is leaf-ward and adds no cycle.
const browserAccess = require('../hub-bridge-browser-access');
// the proven old->new machine-id graph, so the relay pin below can
// treat a re-minted id as the same machine. A leaf (lib/machine-identity-continuity.js requires only
// lib/env-flags), so this adds no cycle.
const { canonicalMachineId } = require('../machine-identity-continuity');
// the refusal ring lib/hub-bridge.js feeds from the gate — a leaf module, so this
// edge adds no cycle and no index.
const { recentRefusals } = require('../hub-bridge-grant-hygiene');
// a relay refusal's
// PROSE names the machine by its label; its `machine` data field keeps the id. The actor's name rides
// the relay body (`actor.machineName`, already label-policy-clean via hub-bridge-relay-ops
// `_relayCallerName`), so `ownerNameOf` names it without a second registry read; `machineOwnerName`
// names the proven caller's own id. Both read lazily, so this edge is leaf-ward with no load cycle.
const { machineOwnerName, ownerNameOf } = require('../machine-owner-label');

let _deps = null;

function configure({
  status,
  call,
  put,
  readJsonRequestBody,
  sendJsonResponse,
  access,
  reconcile,
  // The on-demand lane's own dependencies. `db` is the server's db module (cached `machines` rows);
  // pool/directory/configuration/selfInstanceId/peerHeadersFor are the SAME facades the population
  // cluster already reads, and every one of them may be left unset — the demand module then resolves
  // its own lazy defaults and, with no configured population, answers `null` (today's WS refusal).
  db,
  pool,
  directory,
  configuration,
  selfInstanceId,
  peerHeadersFor,
  // the Machines page's own read of THIS machine's chrome-door enablement. Both are
  // UNSET in production — the handler then resolves lib/chrome-door/status.js and
  // lib/hub-bridge-ops.js#isChromeHost lazily — so server/init wiring stays untouched and a test (or
  // a dev instance with a stub Chrome host) injects its own verdict.
  chromeStatus,
  isChromeHost,
  // the hub-side relay-setup dispatch. UNSET in production — the handler then resolves
  // lib/relay-setup-op.js's own lazy production defaults (the machine registry, this machine's
  // identity, the peer HTTP leg and the local lane), so no boot wiring is required; a test injects
  // its own dispatcher here and asserts what was (and was not) reached.
  relaySetupDispatch,
  // `() => number`, the chrome-door ownership generation a browser grant's sharedPageIds
  // are pinned to (lib/chrome-door/policy.js PageOwnership.generation). Production does NOT wire it —
  // `_chromeOwnershipGeneration()` falls back to the one door executor's own generation — so
  // server/init/13.js stays at its file-size cap; a test injects its own, and an explicit `null`
  // clears the fallback.
  chromeOwnershipGeneration,
  // the CALLER-side observer of every
  // `/call` outcome. UNSET (no listener at all) in a process that never wired it — a test, or the
  // behaviour. Production passes one that feeds lib/program/lane-hub-asks.js's registry; the
  // return value is "this refusal was a program lane" signal, stamped onto the reply body.
  onCallResult,
} = {}) {
  // The dispatcher is the ONE dep a later partial configure() does not erase: a caller that wires only
  // `sendJsonResponse` (a test's response capture) must not silently unwire it. An explicit `null`
  // still CLEARS it, which is how a caller returns to lib/relay-setup-op.js's own lazy default.
  _deps = {
    status, call, put, readJsonRequestBody, sendJsonResponse, access, reconcile, chromeStatus, isChromeHost,
    relaySetupDispatch: relaySetupDispatch === undefined
      ? ((_deps && _deps.relaySetupDispatch) || null)
      : relaySetupDispatch,
    // Same sticky rule as the relay dispatcher: a later partial configure() must not silently unwire
    // the generation stamp. An explicit `null` clears it.
    chromeOwnershipGeneration: chromeOwnershipGeneration === undefined
      ? ((_deps && _deps.chromeOwnershipGeneration) || null)
      : chromeOwnershipGeneration,
    // Same sticky rule again: a partial reconfigure (a test wiring only the request/response seams for
    // an unrelated route) must not silently unwire the caller-side observer. An explicit `null` clears.
    onCallResult: onCallResult === undefined
      ? ((_deps && _deps.onCallResult) || null)
      : onCallResult,
  };
  // SPARSE by construction: an unset dep is omitted rather than forwarded as `undefined`, so a
  // second (partial) configure can never erase what an entrypoint already wired.
  const demandDeps = {};
  for (const [key, value] of Object.entries({
    db, pool, directory, configuration, selfInstanceId, peerHeadersFor, readJsonRequestBody, sendJsonResponse,
  })) {
    if (value != null) demandDeps[key] = value;
  }
  demandApi.configure(demandDeps);
  // The peer lane shares the SAME facades (it reads cached `machines` rows, the pool's membership
  // and this machine's own id). `readJsonRequestBody`/`sendJsonResponse` are deliberately not
  // forwarded: the peer route reads its body as RAW BYTES (the Content-Digest covers them), so it
  // takes only the response seam plus the row/pool/identity providers.
  const peerDeps = {};
  for (const [key, value] of Object.entries({ db, pool, selfInstanceId, sendJsonResponse })) {
    if (value != null) peerDeps[key] = value;
  }
  peerApi.configure(peerDeps);
}

/** The access/trust/grant store (lib/hub-bridge-access.js), injected at boot or lazily required. */
function _access() {
  if (_deps && _deps.access) return _deps.access;
  return require('../hub-bridge-access');
}

/** the chrome-door ownership generation a browser grant's `sharedPageIds` are pinned to.
 * An injected dep wins; otherwise it is read off the ONE door executor this process holds
 * (`lib/hub-bridge-ops.js chromeExecutorFor()`, lazily required INSIDE the handler so the require
 * graph stays acyclic at load — lib/hub-bridge-ops.js never requires this module). `null` when the
 * generation cannot be read, which lib/chrome-door/policy.js PageOwnership treats as "the current
 * generation": the grant still works, it is just not pinned to a process (the behaviour).
 */
function _chromeOwnershipGeneration() {
  if (_deps && typeof _deps.chromeOwnershipGeneration === 'function') return _deps.chromeOwnershipGeneration();
  try {
    const generation = require('../hub-bridge-ops').chromeExecutorFor().ownership.generation;
    return Number.isFinite(generation) ? generation : null;
  } catch {
    return null; // REPORT via null: an unreadable door generation is not a reason to refuse the grant
  }
}

/** the local machine's typed enablement verdict (lib/chrome-door/status.js), injectable. */
function _chromeStatusProbe() {
  if (_deps && typeof _deps.chromeStatus === 'function') return _deps.chromeStatus();
  return require('../chrome-door/status').chromeStatus();
}

/** is THIS machine the Chrome host? An unreadable role signal reads "not the host". */
function _isChromeHost() {
  if (_deps && typeof _deps.isChromeHost === 'function') return _deps.isChromeHost() !== false;
  try {
    return require('../hub-bridge-ops').isChromeHost() !== false;
  } catch {
    return false; // REPORT via false: an unreadable role signal is not proof this is the Chrome host
  }
}

function _send(res, statusCode, payload) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, statusCode, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function _readJson(req) {
  // 2 (BODY BINDING): a PROVEN peer's bytes must hash to the `content-digest` its
  // signature covered — the wall ran before the body was read, so it could only check the DECLARED
  // header. The guard also requires a READABLE request: an in-process dispatch hands this route a plain
  // object whose body the caller already parsed, so there are no bytes to bind and the injected reader
  // below owns it. Non-proven callers keep today's reader exactly.
  if (canBindPeerBody(req)) {
    return readJsonBodyBoundToProof(req).then((read) => {
      if (read && read.ok) return read.body;
      const error = new Error((read && read.code) || 'invalid_json');
      error.code = (read && read.code) || 'invalid_json';
      error.status = (read && read.status) || 400;
      throw error;
    });
  }
  if (_deps && typeof _deps.readJsonRequestBody === 'function') return _deps.readJsonRequestBody(req);
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

/** 2: sentinel returned by `_body` when a PROVEN caller's bytes did not match its
 * signed content-digest. `_body` has already answered 401 `peer_digest_mismatch`; the caller must stop
 * before any side effect (never fall through to the 400 "malformed body" branch).
 */
const _BODY_DIGEST_MISMATCH = Symbol('hub_bridge_body_digest_mismatch');

/** Read a JSON body, or null when it is malformed (the caller answers 400). */
async function _body(req, res) {
  try {
    const parsed = await _readJson(req);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (error) {
    if (String((error && error.code) || '') === PEER_PRINCIPAL_CODES.DIGEST_MISMATCH) {
      // Answered HERE (this helper owns the status), then signalled so the caller returns at once.
      _send(res, 401, {
        ok: false,
        error: {
          code: PEER_PRINCIPAL_CODES.DIGEST_MISMATCH,
          message: 'request body does not match the signed content-digest',
        },
      });
      return _BODY_DIGEST_MISMATCH;
    }
    return null;
  }
}

function _badRequest(res, code, message) {
  return _send(res, 400, { ok: false, error: { code, message } });
}

/** Map a named refusal thrown by lib/hub-bridge-access.js onto an HTTP status. */
function _accessFailure(res, error) {
  const code = String((error && error.code) || 'hub_bridge_error');
  // an unmatchable
  // grant key is a BAD REQUEST — the caller posted a key the gate can never read — exactly like the
  // other malformed-key refusals, never a 500.
  const status = code === 'trust_value_invalid' || code === 'grant_invalid' || code === 'grant_key_unmatchable' ? 400 : 500;
  return _send(res, status, { ok: false, error: { code, message: String((error && error.message) || code) } });
}

/** audit one API
 * mint/revoke row through the SAME access store every other row goes through (lib/hub-bridge-access.js
 * `audit`). Best-effort by construction: the row is written AFTER the write it describes already
 * happened, and a sink fault must never turn a successful mint into a 500.
 */
function _auditGrantRow(entry) {
  try {
    const sink = _access().audit;
    if (typeof sink === 'function') sink(entry);
  } catch {
    // expected: the audit sink is best-effort — the grant this row describes is already stored.
  }
}

/** translate the
 * dispatcher's reply frame into the `{ok, result|error}` JSON verdict this route has always answered
 * with — the SAME shape `runLocalOp` returned before the route was moved onto `handleRequest`.
 * The frame is the lane's own envelope (`{type, v, rid, ...}`); the route's caller never sees those
 * three keys. A truncated result keeps its `truncated` marker, and a refusal keeps the error
 * object the dispatcher built — structured fields included — byte for byte.
 */
function _relayVerdict(reply) {
  if (!reply || typeof reply !== 'object' || typeof reply.ok !== 'boolean') {
    return { ok: false, error: { code: 'relay_dispatch_failed', message: 'the bridge produced no reply' } };
  }
  if (reply.ok === true) {
    // carry the executor's `servedBy` (the dispatcher's own instance id) through
    // ADDITIVELY — present only when the reply named one, so a reply without it is byte-for-byte what
    // it was.
    const servedBy = typeof reply.servedBy === 'string' && reply.servedBy ? { servedBy: reply.servedBy } : {};
    return reply.truncated === true
      ? { ok: true, truncated: true, result: reply.result, ...servedBy }
      : { ok: true, result: reply.result, ...servedBy };
  }
  return {
    ok: false,
    error: reply.error && typeof reply.error === 'object' ? reply.error : { code: 'op_failed', message: 'relay failed' },
  };
}

/** the OWNER's own machine actions are
 * not agent ops. `relay.setup` is what the owner clicks on the FORWARDING hub's Machines page to turn a
 * member's internet access on; its authority is that step-up on the hub (`_runRelaySetupDispatch` below
 * forwards it with `callerSessionId: ''`), and THIS machine was never its gate — `lib/relay-setup-op.js`
 * registers it with the non-vocabulary tier `mutating` for exactly that reason. Naming it here keeps the
 * exposure (the `never` veto, then a direct `runLocalOp`) instead of turning the owner's own
 * action into `hub_bridge_denied`. Every other relayable op goes through `bridge.handleRequest` —
 * one authority. Hardening these with a verified owner assertion is separate work.
 */
const OWNER_MACHINE_RELAY_OPS = Object.freeze(['relay.setup']);

/** HARDENING (security review): the ACTION-SCOPED OWNER ASSERTION for the one
 * owner-machine op the target used to run on the hub's word alone.
 * The exception above is deliberate — `relay.setup` is the owner's own machine action, not an agent op
 * — but "the hub's route was behind an owner step-up" is a fact only the HUB can see. The TARGET ran it
 * with no owner-scoped evidence at all: a proven pool caller could relay `relay.setup` for any actor it
 * coordinates, and the frame's only authority was the hub's pair policy. This closes that hole the same
 * way the grant rows are closed (lib/program/owner-auth.js `ownerAssertValueFor`, the `x-ctm-owner-assert`
 * header): the hub MINTS a binding for the exact action, the target RE-DERIVES it and refuses anything
 * else. One definition, two call sites.
 * SHAPE — `v1:<op>:<target>:<expiresAtMs>`. The op is pinned so an assertion minted for another op
 * cannot be replayed here; the target is pinned to THIS machine's own id or display name (alias-aware,
 * the same `_namesThisMachine` the target pin above uses) so an assertion minted for member X is refused
 * on member Y; the absolute expiry is the "short expiry" the review asks for (5 minutes, no cross-machine
 * clock trust beyond that window — the frame is delivered synchronously by the hub that minted it). The
 * review's "single use" is NOT available: the existing assertion mechanism carries a path binding, not a
 * nonce store, and adding one here would be a second mechanism. Replay inside the 5-minute window is
 * bounded by the frame being signature-covered end to end (the relay body is bound to the hub's Ed25519
 * signature) and by the 5-minute cap.
 * CARRIER — `args.ownerAssert`. The relay body (`{v, op, args, actor, via}`) is what the hub's forwarder
 * already writes, and `args` is forwarded verbatim, so the binding travels inside the SIGNED body with no
 * new field on the wire and no change to the forwarder. The target STRIPS it before dispatch, so the op
 * never sees route metadata as an argument (lib/relay-setup-op.js `setupRequestBody` filters args anyway,
 * but the target must not depend on that).
 * WHO — the binding is only half of it, and the half that carries no secret. `v1:<op>:<target>:<expiry>`
 * can be written by any party that can read this file, so the value alone is NOT evidence that an owner
 * decided anything: the target additionally requires that the frame's PROVEN caller (the signature keyid,
 * `auth.provenInstanceId` — never a body field) is the machine this target has PINNED as its hub/
 * coordinator (`isOwnerMachine`, lib/peer-sign.js over lib/peer-identity.js `_rosterCoordinatorId`). That
 * is the party whose own local relay-setup route is the owner-gated one, so "the hub's route admitted an
 * owner" is now a fact the target can check instead of take on trust. A proven pool member that is not
 * the hub is refused `relay_owner_assert_not_hub` even with a well-formed, unexpired binding. The mint
 * itself stays where it was — inside `handleMemberRelaySetup`, i.e. behind the owner rule; no generic
 * relay op can mint it (the hub-side op registry registers `relay.<innerOp>` per relayable op and none of
 * them is `relay.setup`, so the only frames that reach here are the owner route's own or a hand-crafted
 * one, and the latter now fails the caller binding).
 * MIXED VERSION: an older hub sends no assertion, and the new target refuses with
 * `relay_owner_assert_required` — deliberately, because the whole point is that a target cannot tell an
 * owner-authorized relay from a member-forged one without it. The hub's own local (self) path never
 * reaches `handleRelay` at all, so the owner's own machine keeps working unchanged.
 */
const RELAY_SETUP_OWNER_ASSERT_ARG = 'ownerAssert';
const RELAY_SETUP_OWNER_ASSERT_TTL_MS = 5 * 60 * 1000;
// `op` and `target` are both non-empty, neither may contain a ':' at the END position the regex needs,
// and the expiry is digits — so a target that itself contains ':' still parses (greedy middle group).
const RELAY_SETUP_OWNER_ASSERT_RE = /^v1:(.+?):(.+):(\d+)$/;

/** The binding the HUB mints for `op` on `target` — the exact value the target re-derives. */
function relaySetupOwnerAssertValue(op, target, now = Date.now(), ttlMs = RELAY_SETUP_OWNER_ASSERT_TTL_MS) {
  return `v1:${String(op || '')}:${String(target || '')}:${Math.floor(Number(now) + Number(ttlMs))}`;
}

/**
 * The TARGET's half: may this frame run the owner's machine action? Refuses (with a NAMED code, before
 * anything is dispatched) a missing assertion, one carried by a caller whose identity is not PROVEN by
 * its signature, one carried by a proven caller that is not this machine's pinned hub/coordinator
 * (`relay_owner_assert_not_hub`), one that is malformed, minted for another op, minted for another
 * machine, or expired. Returns `{ok:true}` only for the exact action, asked by the party that owns it.
 */
function checkRelaySetupOwnerAssert(raw, { op, selfId, selfName, auth, now = Date.now() } = {}) {
  const refuse = (code, message) => ({ ok: false, code, message });
  const value = String(raw == null ? '' : raw).trim();
  if (!value) {
    return refuse('relay_owner_assert_required', 'relay.setup requires the owner assertion minted by the hub that admitted the owner');
  }
  // The binding is only evidence when the caller PROVED its identity: an unsigned pool bearer could
  // otherwise copy the string. `proven` is recorded by lib/auth-context.js in BOTH flag states (it is
  // the signature's verdict, not the CTM_PEER_PROVEN_IDENTITY policy), so this does not depend on the flag.
  const provenCaller = !!auth && auth.authenticated === true && auth.source === 'machine-pool' && auth.proven === true;
  if (!provenCaller) {
    return refuse('relay_owner_assert_unproven', 'relay.setup owner assertion must come from a proven pool caller');
  }
  // WHO ran the owner gate. The binding carries no secret, so ANY proven pool member can write the same
  // string; `proven` proves only who SENT the frame, never that an owner approved the action. The owner's
  // gate lives on the HUB (`handleMemberRelaySetup`, behind lib/auth-rules/init/02.js's `admin` +
  // step-up 'remote' rule), so the target accepts the frame only from the machine it has PINNED as its
  // hub/coordinator — a STORED roster read (lib/peer-identity.js `_rosterCoordinatorId` ->
  // lib/population-configuration.js `assignment.coordinatorIds[0]`, falling back to lib/hub-role.js's
  // stored intent), never a body field. `isOwnerMachine` is the repo's own predicate for exactly that
  // (lib/peer-sign.js: the pinned coordinator OR this machine itself), i.e. it can only ever name a party
  // whose own local route is the owner-gated one. Nothing pinned => nobody is the owner => refused.
  const provenId = String((auth && auth.provenInstanceId) || '').trim();
  if (!isOwnerMachine(provenId)) {
    return refuse(
      'relay_owner_assert_not_hub',
      `relay.setup is only accepted from this machine's own hub (${provenId ? machineOwnerName(provenId) : 'an unsigned caller'} is not it)`,
    );
  }
  const match = RELAY_SETUP_OWNER_ASSERT_RE.exec(value);
  if (!match) return refuse('relay_owner_assert_malformed', 'the relay.setup owner assertion is not a v1 binding');
  const [, assertOp, assertTarget, expiresText] = match;
  if (assertOp !== String(op || '')) {
    return refuse('relay_owner_assert_wrong_op', `the owner assertion was minted for '${assertOp}', not '${String(op || '')}'`);
  }
  const wanted = String(assertTarget || '');
  const namesThisMachine = wanted === String(selfId || '')
    || (!!selfName && wanted.toLowerCase() === String(selfName).toLowerCase())
    || _namesThisMachine(wanted, String(selfId || ''));
  if (!namesThisMachine) {
    return refuse('relay_owner_assert_wrong_target', 'the owner assertion was minted for another machine');
  }
  const expiresAt = Number(expiresText);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    return refuse('relay_owner_assert_expired', 'the relay.setup owner assertion has expired');
  }
  return { ok: true };
}

/** ((c)/): the TARGET half of
 * the box-to-box relay. A peer hub POSTs one relayable op here and THIS machine runs it LOCALLY —
 * the same op code, the same in-flight bound and the same audit row — so the op never runs on the hub
 * and this machine keeps its own record of the run.
 * "locally" now means through the SAME
 * dispatcher every other lane uses (`lib/hub-bridge.js handleRequest`, on a `{kind:'relay',
 * sessionAttested:true}` link — exactly the shape lib/api/hub-bridge-peer.js hands it). This machine's
 * own access decision therefore runs on the RELAYED call too, keyed on the same
 * (actor machine id, actor caller session, tier) the peer/control lanes use, and the refusal ring, the
 * refusal audit and the in-flight cap come from that one implementation. Before this, only the `never`
 * veto ran here and the hub's pair policy was the whole consent.
 * The caller is authenticated by the peer bearer (the auth row is `peerControl: true`): the body's
 * `actor` is this machine's decision PRINCIPAL (the hub attests it —) and the audit row's
 * machine/session, exactly as the control lane trusts its link id — never a witness to widen what the
 * peer credential may do.
 * Order: CTM_HUB_BRIDGE on -> v === 1 -> op in RELAYABLE_OPS -> actor.machineInstanceId non-empty ->
 * args <= ARGS_MAX_BYTES -> target veto (`never`) -> actor-vs-proven-caller binding ->
 * `OWNER_MACHINE_RELAY_OPS` (the owner's own action, its direct path) or handleRequest
 * (which re-runs the version/op/args guards, the identity + access decision, the in-flight bound and
 * the audit row). Every verdict is HTTP 200 JSON (like /api/hub-bridge/call) EXCEPT a malformed JSON
 * body (400) and the `relay_actor_untrusted` refusal (403); the audit's `relayedBy` is the
 * PROVEN caller, never the body's `via.hubInstanceId`.
 */
/** does `wanted` name THIS machine? True for the exact id, and for an
 * id the proven alias graph canonicalizes onto the same machine — a re-mint is the same box, so a frame
 * addressed to its retired id still belongs here. With no proof recorded the graph answers every id as
 * its own canonical id, so this is plain equality and the pin never widens on a guess.
 */
function _namesThisMachine(wanted, selfId) {
  if (!wanted || !selfId || wanted === selfId) return wanted === selfId;
  return canonicalMachineId(wanted) === canonicalMachineId(selfId);
}

async function handleRelay(req, res) {
  const body = await _body(req, res);
  if (body === _BODY_DIGEST_MISMATCH) return;
  if (body === null) {
    return _send(res, 400, { ok: false, error: { code: 'invalid_json', message: 'request body is not valid JSON' } });
  }
  // The hub-bridge singleton (lib/hub-bridge.js) is the same process-wide instance the lane and the
  // ops registry are configured on; requiring it here is how the route reaches its op registry.
  const bridge = require('../hub-bridge');
  if (!bridge.isEnabled()) {
    return _send(res, 200, { ok: false, error: { code: 'hub_bridge_disabled', message: 'CTM_HUB_BRIDGE=0 on this machine' } });
  }
  if (body.v !== 1) {
    return _send(res, 200, { ok: false, error: { code: 'bad_request', message: `unsupported bridge version: ${body.v}` } });
  }
  // (M4): the relay body NAMES its target (lib/hub-bridge-relay-ops.js
  // step (f) writes `target`). When it names a machine that is not THIS one, the frame was addressed
  // elsewhere — refuse 409 and run NOTHING, exactly as the peer lane pins its own target
  // (lib/api/hub-bridge-peer.js `peer_target_mismatch`). MIXED-VERSION SAFE: a body with NO `target`
  // (an older sender) keeps today's behaviour, so this check fires only when a target rode along.
  //
  // ALIAS-AWARE: a re-mint must be invisible on the wire, so a target
  // naming an id this machine was PROVEN to be (the durable old->new graph) passes exactly like its own
  // id. An exact match is still decided first, and an id the graph knows nothing about canonicalizes to
  // itself, so an unknown or foreign target is refused exactly as before.
  const selfId = String(bridge.selfIdentity().instanceId || '');
  if (Object.prototype.hasOwnProperty.call(body, 'target')) {
    const wanted = String(body.target);
    if (wanted !== selfId && !_namesThisMachine(wanted, selfId)) {
      return _send(res, 409, {
        ok: false,
        error: { code: 'relay_target_mismatch', message: `target must name this machine ('${selfId}') exactly` },
      });
    }
  }
  if (!bridge.RELAYABLE_OPS.includes(body.op)) {
    return _send(res, 200, { ok: false, error: { code: 'relay_op_not_allowed', message: `op ${String(body.op)} is not relayable on this machine` } });
  }
  const actor = body.actor && typeof body.actor === 'object' ? body.actor : {};
  const machineInstanceId = typeof actor.machineInstanceId === 'string' ? actor.machineInstanceId : '';
  // A-AGENT-7 / the actor's owner-facing label. The hub already resolved it into the relay
  // body (`actor.machineName`), so this names the caller without a second registry read; a body that
  // carries no usable name (or an id-shaped one) falls back to this machine's registry, then to the
  // policy's generic word — never the raw id in prose.
  const actorName = ownerNameOf({ machineName: actor.machineName, machineInstanceId });
  if (!machineInstanceId) {
    return _send(res, 200, { ok: false, error: { code: 'bad_request', message: 'actor.machineInstanceId must be a non-empty string' } });
  }
  const args = body.args || {};
  let argsText;
  try {
    argsText = JSON.stringify(args);
  } catch {
    return _send(res, 200, { ok: false, error: { code: 'bad_request', message: 'args is not JSON-serialisable' } });
  }
  if (Buffer.byteLength(argsText, 'utf8') > bridge.ARGS_MAX_BYTES) {
    return _send(res, 200, { ok: false, error: { code: 'args_too_large', message: `args exceeds ${bridge.ARGS_MAX_BYTES} bytes` } });
  }
  // (c): this machine's OWN veto, read before anything runs. A `never` on the actor is a NAMED
  // refusal with NO audit row and no op execution — exactly like every other gated refusal.
  if (_access().trustFor(machineInstanceId) === 'never') {
    // A-AGENT-7: the prose names the LABEL; the id rides the `machine` data field.
    return _send(res, 200, {
      ok: false,
      error: {
        code: 'relay_denied_by_target',
        message: `machine '${actorName}' is denied by this machine's trust policy`,
        machine: machineInstanceId, /* machine-id-ok: A-AGENT-7 X — the id stays in the machine-readable field; the prose above names the label */
      },
    });
  }
  const hubInstanceId = String((body.via && body.via.hubInstanceId) || '');
  // the caller is the HUB that relayed this frame; its identity is PROVEN by the
  // pool-bearer signature (`req.ctmAuth.provenInstanceId`), never the body's `via.hubInstanceId`. The
  // actor it says it is relaying FOR must be the proven caller itself or a machine the proven caller
  // coordinates (the hub relaying for its own lead) — anything else is `relay_actor_untrusted`. With
  // CTM_PEER_PROVEN_IDENTITY off, today's behaviour is kept and `relayedBy` stays the body's hub id.
  const auth = req && req.ctmAuth;
  const provenId = String((auth && auth.provenInstanceId) || '');
  const enforceProven = peerProvenIdentityEnabled();
  if (enforceProven) {
    const trustedActor = !!provenId && (machineInstanceId === provenId || isPoolCoordinator(provenId));
    if (!trustedActor) {
      return _send(res, 403, {
        ok: false,
        error: {
          code: 'relay_actor_untrusted',
          // A-AGENT-7: both ids in the prose read as their LABEL; the actor id stays in `machine`.
          message: `the relayed actor '${machineInstanceId ? actorName : '(none)'}' is neither the proven caller '${provenId ? machineOwnerName(provenId) : '(unsigned)'}' nor a machine it coordinates`,
          machine: machineInstanceId, /* machine-id-ok: A-AGENT-7 X — the id stays in the machine-readable field; the prose above names the label */
        },
      });
    }
  }
  const relayedBy = enforceProven ? (provenId || hubInstanceId) : hubInstanceId;
  // the OWNER's machine actions keep the direct path — the `never` veto above is
  // their whole target-side gate — while still recording the relay lane on this machine's own row, so
  // the Machines-page action that used to work keeps working and its run is still attributed.
  if (OWNER_MACHINE_RELAY_OPS.includes(body.op)) {
    // hardening: the owner's decision must REACH this machine, not just have been taken on the hub.
    // The hub mints the binding in its own `handleMemberRelaySetup`; here it is re-derived against THIS
    // machine and the exact op, and every failure is a named 403 BEFORE the op is dispatched. This runs
    // AFTER the target pin, the `never` veto and the actor-vs-proven-caller binding above — the review's
    // own order — so it is additive evidence, never a replacement for them.
    const selfDisplayName = String((bridge.selfIdentity() || {}).displayName || '');
    const ownerAssert = checkRelaySetupOwnerAssert(args[RELAY_SETUP_OWNER_ASSERT_ARG], {
      op: body.op,
      selfId,
      selfName: selfDisplayName,
      auth,
      now: Date.now(),
    });
    if (!ownerAssert.ok) {
      return _send(res, 403, {
        ok: false,
        error: {
          code: ownerAssert.code,
          message: ownerAssert.message,
          machine: machineInstanceId, /* machine-id-ok: A-AGENT-7 X — ids stay in the machine-readable field; the prose above names no id */
        },
      });
    }
    // The binding is ROUTE metadata, never an op argument: drop it so the op's own argument validation
    // (lib/relay-setup-op.js `setupRequestBody`) is not the only thing keeping it out.
    delete args[RELAY_SETUP_OWNER_ASSERT_ARG];
    const verdict = await bridge.runLocalOp(body.op, args, {
      machineInstanceId,
      callerSessionId: String(actor.callerSessionId || ''),
      via: `relay:${hubInstanceId}`,
      lane: 'relay',
      link: { kind: 'relay', relayedBy },
    });
    return _send(res, 200, verdict);
  }
  // THIS machine's OWN gate, on the relay lane. The frame is dispatched through the same
  // `handleRequest` the peer/control lanes call, with the hub-attested actor as the pinned link
  // identity, so a relayed call is decided exactly like a directly-reached one — and the target's
  // audit row names the relay path (`lane:'relay'` + `relayedBy:<hubInstanceId>`), which is how this
  // machine's record distinguishes a relayed run from its own local lane.
  let reply = null;
  await bridge.handleRequest(
    {
      kind: 'relay',
      machineInstanceId,
      machineName: String(actor.machineName || ''),
      sessionAttested: true,
      relayedBy,
    },
    {
      v: 1,
      // The hub's own relay body carries no `rid` (lib/hub-bridge-ops.js step (f) — the correlation id
      // is the hub's business, not this machine's), so one is minted here; it only has to be a bounded,
      // non-empty string for the dispatcher's own guard.
      rid: typeof body.rid === 'string' && body.rid ? body.rid : crypto.randomUUID(),
      op: body.op,
      args,
      callerSessionId: String(actor.callerSessionId || ''),
      deadlineMs: body.deadlineMs,
    },
    (frame) => { reply = frame; },
  );
  return _send(res, 200, _relayVerdict(reply));
}

/** the box status. An optional `?session=<ctmSessionId>` asks "is THIS session's creator
 * hub connected" — the box resolves the record and matches it against its live links. A missing/blank
 * query passes nothing through, so the body carries no `session` key at all (a reader tells "no
 * question" from "no record" by its presence). Never a 4xx for a bad id.
 */
async function handleStatus(req, res, url) {
  const session = String(url?.searchParams?.get('session') || '').trim();
  const status = _deps && typeof _deps.status === 'function'
    ? await _deps.status(session ? { session } : {})
    : { role: 'none', hubs: [] };
  // the role verdict this
  // machine would answer a chrome-door op with (`lib/hub-bridge-ops.js#isChromeHost`, the ONE role
  // signal — the same probe /api/hub-bridge/chrome-status already carries). It rides the status body
  // ADDITIVELY so an operator reads "is this machine the Chrome host?" off the machine itself, which is the
  // measurement asks for; the body keeps every key it had, in order. Never a decision
  // input for this route (and never a decision input anywhere else — it is a report, not a gate).
  if (status && typeof status === 'object') return _send(res, 200, { ...status, chromeHost: Boolean(_isChromeHost()) });
  // A provider that answered a non-object is passed through exactly as before (no status body to add a
  // field to); the production provider always answers the object shape above.
  return _send(res, 200, status);
}

async function handleCall(req, res) {
  const body = await _body(req, res);
  if (body === _BODY_DIGEST_MISMATCH) return;
  if (body === null) {
    return _send(res, 400, { ok: false, error: { code: 'invalid_json', message: 'request body is not valid JSON' } });
  }
  const result = typeof _deps?.call === 'function'
    ? await _deps.call({
      callerSessionId: body.callerSessionId,
      op: body.op,
      args: body.args,
      // the target machine rides the body TOP-LEVEL (an instance id or a display name),
      // never inside `op`'s args — the op args are the machine's business, not the router's.
      machine: body.machine,
      deadlineMs: body.deadlineMs,
      // the body's optional
      // sender marker is forwarded VERBATIM into the frame. Memda's memory client
      // (packages/agent/memory/hub-bridge-client.js `callHubBridge`) sends `'memda-tool'`; the chrome door
      // sets its own marker on the box lane directly. Diagnostic only — no decision reads it, and the
      // hub bounds whatever arrives into its closed vocabulary.
      source: body.source,
      // the caller's process evidence for an ext caller, passed VERBATIM to the box's call(). It travels
      // CLI -> loopback -> box only and never reaches the wire; the box re-runs the verifier
      // on it. `callerAttest` is deliberately NOT copied — only box code may set the vouch, so
      // a request body can never forge one.
      callerLead: body.callerLead,
    })
    : { ok: false, error: { code: 'hub_unreachable', message: 'bridge_not_wired' } };
  // the CALLER-side observer.
  // Wrapped so a listener fault is REPORTED and never changes the response (the refusal is DATA the
  // caller already has); a `true` answer means a program lane's ask was just recorded, so
  // the reply names the EM session as somewhere the owner can approve it. Every other field is
  // byte-identical to the body.
  if (typeof _deps?.onCallResult === 'function') {
    try {
      const recorded = _deps.onCallResult({ callerSessionId: body.callerSessionId, machine: body.machine, op: body.op, result });
      if (recorded === true && result && result.error && typeof result.error === 'object') result.error.programLane = true;
    } catch (thrown) {
      // REPORT: the observer is diagnostic — a throw here must never fail the bridge call it watched.
      console.warn(`[hub-bridge] onCallResult failed: ${(thrown && thrown.message) || thrown}`);
    }
  }
  return _send(res, 200, result);
}

/** `POST /api/hub-bridge/put` — the BOX-side route that hands ONE file to the target
 * machine. The body parsing is `handleCall`'s, byte for byte: a malformed JSON body is the only 400
 * and every refusal is DATA with HTTP 200 (the driver's own named envelope). The driver
 * (lib/hub-bridge-put.js) owns the source confinement, the chunking and the abort
 * this handler only unwires the body.
 */
async function handlePut(req, res) {
  const body = await _body(req, res);
  if (body === _BODY_DIGEST_MISMATCH) return;
  if (body === null) {
    return _send(res, 400, { ok: false, error: { code: 'invalid_json', message: 'request body is not valid JSON' } });
  }
  const result = typeof _deps?.put === 'function'
    ? await _deps.put({
      callerSessionId: body.callerSessionId,
      sourcePath: body.sourcePath,
      name: body.name,
      machine: body.machine,
      overwrite: body.overwrite,
      deadlineMs: body.deadlineMs,
    })
    : { ok: false, error: { code: 'hub_unreachable', message: 'bridge_not_wired' } };
  return _send(res, 200, result);
}

/** The dispatcher this process uses: the injected one, else lib/relay-setup-op.js's own defaults. */
function _relaySetupDispatch() {
  const injected = _deps && _deps.relaySetupDispatch;
  return typeof injected === 'function' ? injected : relaySetupOp.dispatchRelaySetupToMember;
}

/** `POST /api/hub-bridge/members/:machine/relay-setup` — the Machines page
 * turns on ONE member's internet access. The hub DISPATCHES and the member RUNS: the hub writes no
 * relay file, holds no code after the frame is dispatched to the member, and this handler does no
 * relay work of its own. The member's own response — the `{state, steps[], hostname,
 * caa_record, dns, policy}` shape, refusals included — is returned UNCHANGED.
 * Status conventions follow its `/call` and `/put` neighbours: a malformed JSON body is the only 400;
 * every refusal is DATA with HTTP 200 (`{ok:false, error:{code, message}}`), because the caller is a
 * page that must render the named code and its fix rather than a transport error.
 */
async function handleMemberRelaySetup(req, res, url, params) {
  const body = await _body(req, res);
  if (body === _BODY_DIGEST_MISMATCH) return;
  if (body === null) {
    return _send(res, 400, { ok: false, error: { code: 'invalid_json', message: 'request body is not valid JSON' } });
  }
  const machine = String((params && params.machine) || '').trim();
  if (!machine) {
    return _badRequest(res, 'machine_required', 'a member name or instance id is required in the path');
  }
  const args = {
    invite: body.invite,
    code: body.code,
    slug: body.slug,
    machineName: body.machineName === undefined ? body.machine_name : body.machineName,
    dnsToken: body.dnsToken === undefined ? body.dns_token : body.dnsToken,
    revision: body.revision,
  };
  // hardening: MINT the action-scoped owner assertion. This route is itself behind the owner/user
  // rule (`lib/auth-rules/init/02.js` — `admin` + stepUp 'remote'), so reaching this handler means an
  // owner stepped up on THIS hub; the target cannot see that rule, so the decision travels with the
  // frame as a binding for this exact op and this exact member. The target re-derives it
  // (`checkRelaySetupOwnerAssert`) and refuses a missing/foreign/expired one before dispatch. `machine`
  // is the member the page named (a display name or an instance id) — the target accepts either, or a
  // proven alias of its own id, so the binding never depends on which the page happened to send.
  args[RELAY_SETUP_OWNER_ASSERT_ARG] = relaySetupOwnerAssertValue(relaySetupOp.RELAY_SETUP_OP, machine);
  return _runRelaySetupDispatch(res, { machine, op: relaySetupOp.RELAY_SETUP_OP, args, callerSessionId: body.callerSessionId, deadlineMs: body.deadlineMs });
}

/** `GET /api/hub-bridge/members/:machine/relay-setup-state` — the read-only half the
 * card polls. Mutates nothing on either machine (the member runs its state machine with
 * `resume:false`), so the deadline and the refusal shape are the POST's minus the body.
 */
async function handleMemberRelaySetupState(req, res, url, params) {
  const machine = String((params && params.machine) || '').trim();
  if (!machine) {
    return _badRequest(res, 'machine_required', 'a member name or instance id is required in the path');
  }
  const fresh = String(url?.searchParams?.get('fresh') || '') === '1';
  const deadline = Number(url?.searchParams?.get('deadlineMs') || '');
  return _runRelaySetupDispatch(res, {
    machine,
    op: relaySetupOp.RELAY_SETUP_STATE_OP,
    args: { fresh },
    callerSessionId: '',
    deadlineMs: Number.isFinite(deadline) && deadline > 0 ? deadline : undefined,
  });
}

/** One dispatch, one answer: the member's body verbatim, or the dispatcher's named refusal. */
async function _runRelaySetupDispatch(res, request) {
  try {
    const result = await _relaySetupDispatch()(request);
    return _send(res, 200, result === undefined ? null : result);
  } catch (error) {
    const code = String((error && error.code) || 'relay_setup_failed');
    return _send(res, 200, { ok: false, error: { code, message: String((error && error.message) || code) } });
  }
}

async function handleListGrants(req, res, url) {
  const access = _access();
  const machineId = String(url?.searchParams?.get('machineId') || '');
  return _send(res, 200, {
    grants: access.listGrants(),
    pending: access.listPending(machineId ? { machineId } : {}),
    // the gate refusals THIS machine has served, newest first — the
    // serving machine's own answer to "what just bounced off the gate?", so a mislabelled or
    // wrong-store ask can be diagnosed from the machine that refused it. Memory only, bounded to 20.
    recentRefusals: recentRefusals(),
  });
}

async function handleCreateGrant(req, res) {
  const body = await _body(req, res);
  if (body === _BODY_DIGEST_MISMATCH) return;
  if (body === null) return _badRequest(res, 'invalid_json', 'request body is not valid JSON');
  // `always === true` is the durable answer; anything else is the in-memory hour grant.
  // `callerSessionId` may be '*' (every session of the machine). Both are async writes now.
  // a `tier:'browser'` grant also carries the door's fields — exact origins, mode,
  // developer, the owner-shared pageIds. All of them are normalized (or refused with 400
  // `grant_invalid`) inside lib/hub-bridge-access.js; this handler only unwires the body.
  const browser = String(body.tier || '') === 'browser';
  // a browser grant is consent for ONE session's browsing, so the id must name a session
  // that machine really has. A caller may store an 8-char PREFIX as if it were a session id, in which
  // case the grant matches nothing; resolve it here — an exact id, or an unambiguous >=8-char prefix — and store
  // only the full id. A refusal is 400 with NO grant written (nothing half-resolved).
  const postedSessionId = String(body.callerSessionId || '');
  let resolvedSessionId;
  if (browser && postedSessionId && postedSessionId !== String(_access().ALL_SESSIONS || '*')) {
    const resolution = browserAccess.resolveGrantSession(body.machineId, postedSessionId);
    if (resolution.ok !== true) {
      return _badRequest(
        res,
        resolution.code,
        resolution.code === 'grant_session_ambiguous'
          ? `callerSessionId ${postedSessionId} matches more than one session of machine '${machineOwnerName(String(body.machineId || ''))}' — post the full session id` /* machine-id-ok: A-AGENT-7 X — the id stays in the request data field (body.machineId); the prose names the label */
          : `callerSessionId ${postedSessionId} names no session of machine '${machineOwnerName(String(body.machineId || ''))}' — GET /api/hub-bridge/machine-sessions lists them` /* machine-id-ok: A-AGENT-7 X — the id stays in the request data field (body.machineId); the prose names the label */,
      );
    }
    if (resolution.sessionId !== postedSessionId) resolvedSessionId = resolution.sessionId;
  }
  try {
    const stampGeneration = _chromeOwnershipGeneration();
    const grant = await _access().grantGrants({
      machineId: body.machineId,
      callerSessionId: resolvedSessionId || postedSessionId,
      tier: body.tier,
      ttlSec: body.ttlSec,
      always: body.always === true,
      origins: body.origins,
      mode: body.mode,
      developer: body.developer,
      sharedPageIds: body.sharedPageIds,
      leadSessionId: body.leadSessionId,
      // review: a grant that shares existing tabs pins the MCP client generation those pageIds
      // were taken in (M6: pageIds are per server process), so a reconnect cannot silently re-point a
      // shared id at a different tab. Only a browser grant with sharedPageIds needs it.
      sharedGeneration: browser && Array.isArray(body.sharedPageIds) && body.sharedPageIds.length
        ? stampGeneration
        : undefined,
    });
    // one MINT row per successful grant — `kind:'grant'`, `surface:'api'`,
    // the triple, the scope and the TTL that were actually stored (`ttlSec:null` and no `persisted` on
    // the durable `always` path, whose trust row carries no such flag). Additive: it rides the same
    // audit() envelope every other row does, and it changes nothing the caller receives.
    const auditRow = {
      kind: 'grant',
      surface: 'api',
      ok: true,
      machineId: String(grant.machineId || ''),
      callerSessionId: String(grant.callerSessionId || ''),
      tier: String(grant.tier || ''),
      scope: String(grant.scope || ''),
      ttlSec: grant.ttlSec === undefined ? null : grant.ttlSec,
      always: grant.always === true,
    };
    if (grant.persisted !== undefined) auditRow.persisted = grant.persisted === true;
    _auditGrantRow(auditRow);
    // the answer names what was actually stored, but ONLY when that differs from what was posted —
    // an exact id (and every non-browser tier) answers byte for byte as before.
    return _send(res, 200, resolvedSessionId ? { ok: true, grant, resolvedSessionId } : { ok: true, grant });
  } catch (error) {
    return _accessFailure(res, error);
  }
}

async function handleRevokeGrant(req, res) {
  const body = await _body(req, res);
  if (body === _BODY_DIGEST_MISMATCH) return;
  if (body === null) return _badRequest(res, 'invalid_json', 'request body is not valid JSON');
  // drops the in-memory TTL rows AND the durable rows; the trust file is rewritten only when a
  // durable row was actually removed.
  const removed = await _access().revokeGrants({
    machineId: body.machineId,
    callerSessionId: body.callerSessionId,
    tier: body.tier,
  });
  // one REVOKE row — `kind:'revoke'`, `surface:'api'` — naming the triple
  // and how many grant rows actually went (0 is a real, informative answer: the revoke was a no-op).
  _auditGrantRow({
    kind: 'revoke',
    surface: 'api',
    ok: true,
    machineId: String(body.machineId || ''),
    callerSessionId: String(body.callerSessionId || ''),
    tier: String(body.tier || ''),
    removed: Math.max(0, Number(removed) || 0),
  });
  return _send(res, 200, { ok: true, removed });
}

async function handleDenyPending(req, res, url, params) {
  const id = String((params && params.id) || '');
  const denied = _access().denyPending(id);
  if (!denied) return _send(res, 404, { ok: false, error: { code: 'pending_not_found', message: `no pending request ${id}` } });
  return _send(res, 200, { ok: true, denied: true });
}

async function handleGetTrust(req, res) {
  return _send(res, 200, _access().readTrust());
}

/** a successful trust write is the moment the mesh's desired set can change, so the mesh
 * reconciles at once instead of waiting up to 30 s for its tick. Best-effort by construction: the
 * trust file is already written and answered, and a mesh fault must never turn that into a 500.
 */
function _reconcileMesh() {
  const reconcile = _deps && _deps.reconcile;
  if (typeof reconcile !== 'function') return;
  try {
    const pending = reconcile();
    if (pending && typeof pending.catch === 'function') {
      pending.catch(() => {
        // REPORT (console only): reconcile never rejects by contract; a rejection is a mesh bug, not
        // a trust-write failure, and the trust response has already been sent.
        console.warn('[hub-bridge] mesh reconcile after trust write failed');
      });
    }
  } catch (error) {
    console.warn(`[hub-bridge] mesh reconcile after trust write failed: ${error?.message || error}`);
  }
}

async function handlePutTrust(req, res) {
  const body = await _body(req, res);
  if (body === _BODY_DIGEST_MISMATCH) return;
  if (body === null) return _badRequest(res, 'invalid_json', 'request body is not valid JSON');
  try {
    const written = await _access().writeTrust({ default: body.default, machines: body.machines });
    _reconcileMesh();
    return _send(res, 200, written);
  } catch (error) {
    return _accessFailure(res, error);
  }
}

/** this machine's own chrome-door enablement, read by the Machines page.
 * `GET /api/chrome-door/status` already serves the same verdict, but it is the DOOR's route: its
 * caller is the `ctm-chrome` stdio shim and its credential is the per-session capability file,
 * which a browser page does not hold. The Machines page is a normal authenticated CTM surface, so the
 * SAME local read is exposed here under the user-principal auth row its `/grants` and `/trust`
 * neighbours carry — one status probe, two callers, no second implementation.
 * No lane: this is deliberately the LOCAL machine's answer. The row exists for the machine that IS
 * the Chrome host and reports `chromeHost:false` elsewhere, so the page can say which machine it is
 * talking about rather than showing another machine's Chrome as if it were this one's.
 * The probe never connects to Chrome; a probe fault is DATA with HTTP 200 (like every other read here).
 */
async function handleChromeStatus(req, res) {
  let status = null;
  try {
    status = await _chromeStatusProbe();
  } catch (error) {
    return _send(res, 200, {
      ok: false,
      error: { code: 'chrome_status_failed', message: String((error && error.message) || error) },
    });
  }
  return _send(res, 200, { ok: true, chromeHost: _isChromeHost(), status: status || null });
}

/** `GET /api/hub-bridge/machine-sessions?machineId=<id>` — the sessions of
 * ONE machine, `{id, title}`, newest first and capped at MACHINE_SESSIONS_LIMIT. It is what a grant
 * card's session picker needs, so the browser grant POST above can be given a REAL id instead of a
 * raw 8-char prefix.
 * THIS machine answers from its own runtime session list; any other machine answers from the hub's
 * cached catalog rows (the same source the Machines page draws). A machine with no rows — unknown,
 * disabled, or simply idle — is `{sessions: []}`, never an error: "this machine has no sessions" is
 * the honest answer, and the picker has nothing to offer either way.
 * No `machineId` is a 400 (`machine_required`): an un-scoped read would be every session of every
 * machine, which no caller has ever needed and which would leak the whole fleet's titles at once.
 */
async function handleMachineSessions(req, res, url) {
  const machineId = String(url?.searchParams?.get('machineId') || '').trim();
  if (!machineId) return _badRequest(res, 'machine_required', 'a machineId is required');
  return _send(res, 200, { ok: true, sessions: browserAccess.listMachineSessions(machineId) });
}

async function handleAudit(req, res, url) {
  const machineId = String(url?.searchParams?.get('machineId') || '');
  const limit = Number(url?.searchParams?.get('limit')) || undefined;
  const access = _access();
  const entries = await access.recentAudit({ machineId, limit });
  // (additive): a per-machine read also carries the 24 h summary the card renders. An
  // un-scoped read (no machineId) has no single machine to summarise, so it is `null`.
  const summary = machineId ? await access.auditSummary({ machineId }) : null;
  return _send(res, 200, { entries, summary });
}

/** clear the access history — one machine (`?machineId=<id>`) or everything (`?all=1`).
 * Exactly one of the two, user-principal only (the auth row carries NO peerControl). A bad parameter
 * set is a 400; an I/O failure is a 500 and leaves the file as it was (the store's rename is the
 * commit point).
 */
async function handleClearAudit(req, res, url) {
  const machineId = String(url?.searchParams?.get('machineId') || '').trim();
  const all = String(url?.searchParams?.get('all') || '') === '1';
  if (!machineId === !all) {
    return _badRequest(res, 'machineId_or_all_required', 'exactly one of machineId or all=1 is required');
  }
  try {
    const { removed } = await _access().clearAudit({ machineId, all });
    return _send(res, 200, { ok: true, removed });
  } catch (error) {
    return _send(res, 500, { ok: false, error: { code: 'audit_clear_failed', message: String((error && error.message) || error) } });
  }
}

function register() {
  registerApiRoutes('hub-bridge', [
    { method: 'GET', path: '/api/hub-bridge/status', handler: (req, res, url) => handleStatus(req, res, url) },
    { method: 'POST', path: '/api/hub-bridge/call', handler: (req, res) => handleCall(req, res) },
    // the box's own "hand this file to the target" route — loopback only, admin, like
    // its /call sibling (lib/auth-rules.js). The driver does the chunking; this route is the seam.
    { method: 'POST', path: '/api/hub-bridge/put', handler: (req, res) => handlePut(req, res) },
    // the TARGET half of the box-to-box relay — a peer hub runs one relayable op here.
    { method: 'POST', path: '/api/hub-bridge/relay', handler: (req, res) => handleRelay(req, res) },
    // the two Machines-page routes. A member is named in the PATH (`:machine`, a display
    // name or an instance id) and dispatched to over the relay lane; the hub runs no relay code
    // itself. Both are user-principal only (lib/auth-rules/init/02.js), like the hub-side
    // admin rows below — a box's peer bearer can neither read nor drive them.
    { method: 'POST', regex: /^\/api\/hub-bridge\/members\/(?<machine>[^/]+)\/relay-setup$/, handler: (req, res, url, params) => handleMemberRelaySetup(req, res, url, params) },
    { method: 'GET', regex: /^\/api\/hub-bridge\/members\/(?<machine>[^/]+)\/relay-setup-state$/, handler: (req, res, url, params) => handleMemberRelaySetupState(req, res, url, params) },
    // the hub-side admin surface. All user-principal only (auth-rules rows
    // carry NO peerControl), so a box's peer bearer can neither read nor mint a grant.
    { method: 'GET', path: '/api/hub-bridge/grants', handler: (req, res, url) => handleListGrants(req, res, url) },
    { method: 'POST', path: '/api/hub-bridge/grants', handler: (req, res) => handleCreateGrant(req, res) },
    { method: 'DELETE', path: '/api/hub-bridge/grants', handler: (req, res) => handleRevokeGrant(req, res) },
    { method: 'POST', regex: /^\/api\/hub-bridge\/pending\/(?<id>[^/]+)\/deny$/, handler: (req, res, url, params) => handleDenyPending(req, res, url, params) },
    // this machine's own chrome-door enablement, for the Machines page's Chrome row.
    { method: 'GET', path: '/api/hub-bridge/chrome-status', handler: (req, res) => handleChromeStatus(req, res) },
    // one machine's sessions, for the grant card's picker. Same user-principal
    // auth row as its chrome-status neighbour (lib/auth-rules/init/02.js) — never a peer bearer.
    { method: 'GET', path: '/api/hub-bridge/machine-sessions', handler: (req, res, url) => handleMachineSessions(req, res, url) },
    { method: 'GET', path: '/api/hub-bridge/trust', handler: (req, res) => handleGetTrust(req, res) },
    { method: 'PUT', path: '/api/hub-bridge/trust', handler: (req, res) => handlePutTrust(req, res) },
    { method: 'GET', path: '/api/hub-bridge/audit', handler: (req, res, url) => handleAudit(req, res, url) },
    // clearing the access history is itself a user-principal act — the auth row carries
    // no peerControl, so a box's peer bearer can never erase what the hub recorded about it.
    { method: 'DELETE', path: '/api/hub-bridge/audit', handler: (req, res, url) => handleClearAudit(req, res, url) },
  ]);
  // The on-demand lane registers in its OWN group (idempotently), so this composition entrypoint can
  // be evaluated more than once without a duplicate-route throw and without a second handler for any
  // row above. The signed peer route does the same, in its own group.
  demandApi.register();
  peerApi.register();
  // the chrome-door loopback
  // routes are the SAME loopback-local cluster as the hub-bridge rows above (their caller is the
  // `ctm-chrome` stdio shim on this machine), so the group is composed here rather than from a
  // server/init line — the composition entrypoint already runs before `pluginOpsApi.register()`.
  // Lazy require + its own idempotent `register()`, exactly like the two siblings above: this
  // function can be evaluated more than once (buildTable() in tools/generate-route-golden.js calls
  // every lib/api/*.js register() in turn) without a duplicate-route throw.
  require('./chrome-door').register();
  // the probe door's loopback route is
  // the same loopback-local cluster (its caller is the `ctm-probe-mcp` stdio shim on this machine),
  // so it is composed here too — lazy require, idempotent register(), no duplicate-route throw when
  // buildTable() walks every lib/api/*.js.
  //
  // lane-probe.js holds NO `../api-router` / `../../db` require of its own, because
  // tools/test-impact-graph.js counts every static require call site and that module's test file is the
  // one new reacher of the machine-pool hub family (test-reach-lint hubFilesOver25Pct 145 > 140 — see
  // lane-probe.js's header). Both deps are injected here, from the bindings THIS module already holds:
  // `registerApiRoutes` is its own import from `../api-router`, and the db module is
  // `require('../../db-owner-client')` — the main-thread Proxy, so `dbModule.insertProbeReceipt(row)`
  // routes the receipt WRITE to the db-owner worker (5,000 ms lock wait) while `dbFor` and every
  // other read member still forward to the raw `../../db` module (db-owner-client.js:88-96).
  require('./lane-probe').configure({ registerApiRoutes, dbModule: require('../../db-owner-client') });
  require('./lane-probe').register();
}

module.exports = {
  configure,
  register,
  demandApi,
  peerApi,
  handleStatus,
  handleCall,
  handlePut,
  handleRelay,
  // hardening: the owner-assertion pair, exported so the target's regression and any future
  // initiator share ONE definition (the hub mints, the target re-derives).
  relaySetupOwnerAssertValue,
  checkRelaySetupOwnerAssert,
  handleMemberRelaySetup,
  handleMemberRelaySetupState,
  handleListGrants,
  handleCreateGrant,
  handleRevokeGrant,
  handleDenyPending,
  handleChromeStatus,
  handleMachineSessions,
  handleGetTrust,
  handlePutTrust,
  handleAudit,
  handleClearAudit,
};
