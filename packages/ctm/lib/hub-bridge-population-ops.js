'use strict';

// The LINK
// transport for the population read-through and for the interest renewal.
//
// THE PROBLEM THIS SOLVES. A box (a non-primary population member) cannot open a TCP connection to
// its hub: only the hub dials boxes, so the hub owns the socket (lib/hub-bridge-box.js keeps one
// CONTROL link per dialing hub) and the box's registered address for the hub is not dialable at all
// (observed: `population_read_primary_missing` / connection refused). Both exits the box used for
// population traffic — `forwardToPrimary()` (lib/population-readthrough.js) and `sendInterest()`
// (lib/population-runtime.js) — dial the hub's registered URL directly, so neither ever reached it.
//
// THE FIX. The same hub-bridge lane `session.search` / `session.read` / `mcp.call` / `fs.read`
// already ride, in the same direction: the box puts ONE request frame on the link the hub dialed into
// it (lib/hub-bridge-box.js `call()`), and the hub's dispatcher (lib/hub-bridge.js `handleRequest` →
// `runLocalOp`) runs the op HERE, in this module.
//
//   box --hub-bridge-request{v,rid,op:'population.read',args:<read envelope>}--> hub
//   hub  --hub-bridge-response{v,rid,ok,result:<the read-through's own response body>}--> box
//
// IDENTITY IS THE LINK'S, NEVER THE BODY'S. `callCtx.machineInstanceId` is the id the hub
// pinned when the box connected; `args` is a read envelope ONLY and can never name a caller. The two
// ops are registered TIER 'none' — like `session.search` — because membership is what authorizes
// them, not a host grant: the read-through re-runs every one of its own guards (closed operation
// vocabulary, the pinned assignment digest, the known+enabled pool-member row, the 64 KiB request
// bound and the primary's serving authority) on the identity the link supplied, and `acceptInterest`
// re-runs its own (registered enabled source, constant three-field body, current digest).
//
// A LEAF, ON PURPOSE. This module requires nothing. The hub-bridge lane registers it at load
// (lib/hub-bridge.js), the two population modules install their own handles into it at load
// (`configureProviders`), and every dependency is overridable per registration — so the require graph
// gains no edge out of here and the dependency lint's `cycleScope` (lib/**) stays exactly as it was.
//
// WHAT IT IS NOT. No new flag, no second op registry, no generic dispatch: the op payload is
// the read-through's own closed envelope, refused BEFORE anything is dispatched when it steps outside
// it. Nothing here dials anything; the box-side helpers below only ever ASK the link.

const READ_OP = 'population.read';
const INTEREST_OP = 'population.interest';
// The MEMBER read a fan-out
// leg runs on the member it names. Registered here beside the home read so the lane's op vocabulary
// lives in one place.
const MEMBER_READ_OP = 'population.member_read';
// The
// DIRECTORY pair — the membership announcement and the paged read, the same two things
// `POST /api/pool/directory/member` and `GET /api/pool/directory` serve over HTTP. They ride this same
// lane for the same reason the interest round does: a member whose registered row for its coordinator
// is the HUB's ssh forward (`http://<hub>.localhost:<port>`) cannot dial it at all, and the row is
// dead forever — while the CONTROL link the hub dialed into the member is already up.
const DIRECTORY_ANNOUNCE_OP = 'population.directory_announce';
const DIRECTORY_READ_OP = 'population.directory_read';
// The link call's own deadline (the read-through's whole-request budget, lib/population-readthrough.js
// READ_DEADLINE_MS). The hub-bridge frame's own ceiling is 122 s (lib/hub-bridge-box.js) — this is
// deliberately far below it: a population read is a bounded query, not a host command.
const LINK_DEADLINE_MS = 15000;
// The bridge lane's result cap (lib/hub-bridge.js RESULT_MAX_BYTES), duplicated as a literal so this
// module needs no require of the lane (see "A LEAF, ON PURPOSE" above).
const LINK_RESULT_CAP_BYTES = 1024 * 1024;

/**
 * The hub-bridge refusal codes that PROVE the hub never ran the op — it refused the frame itself
 * (unknown op, closed set, malformed frame, capacity, no link/transport fault). Anything else is a
 * POST-DISPATCH answer: the hub took the call and ran it, so the read is never sent a second time
 * over another transport. `op_unknown` is deliberately in this set: a hub that predates
 * this op answers it, and the box then falls back to the pre-existing direct path.
 */
const LINK_PRE_DISPATCH_CODES = Object.freeze([
  'hub_bridge_disabled',
  'hub_bridge_not_on_reach',
  'hub_unreachable',
  'hub_ambiguous',
  'machine_required',
  'op_not_relayable',
  'op_unknown',
  'bad_request',
  'args_too_large',
  'hub_busy',
  'caller_session_not_on_machine',
  'hub_grant_required',
  'hub_bridge_denied',
  'internal_error',
]);

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** A refusal as the bridge lane speaks it: the code rides the error, never the message. */
function _namedError(code, message) {
  return Object.assign(new Error(message), { code });
}

/* ------------------------------------------------------------------------------------------------
 * THE INSTALLED HANDLES. Both population modules (and a test) install the objects they want the ops
 * and the link helpers to use; `registerPopulationOps(hubBridge, deps)` may override either per
 * registration. Nothing here requires anything, so a process that never loads this module is simply
 * a process with no population ops.
 * ---------------------------------------------------------------------------------------------- */

const providers = { readthrough: null, runtime: null, linkClient: null, directory: null };

/**
 * Install process-wide handles. `readthrough` is the read-through facade (`handleRead`),
 * `runtime` the population runtime (`acceptInterest`), `linkClient` the box-side hub-bridge client
 * (`call`/`listHubs` — lib/hub-bridge-box.js in production), `directory` the demand-only directory
 * surface (`receiveMemberAnnouncement`/`readLocalPage` — lib/api/population-directory.js in
 * production). A `null`/`undefined` value is left alone; only own keys are read.
 */
function configureProviders(next = {}) {
  if (!isPlainObject(next)) return { ...providers };
  for (const key of Object.keys(providers)) {
    if (next[key] !== undefined && next[key] !== null) providers[key] = next[key];
  }
  return { ...providers };
}

/** TEST ONLY: forget every installed handle. */
function _resetProvidersForTests() {
  providers.readthrough = null;
  providers.runtime = null;
  providers.linkClient = null;
  providers.directory = null;
}

/** The per-registration override when it is a live object, else the installed handle. */
function _resolve(deps, key) {
  const injected = deps && deps[key];
  return injected === undefined || injected === null ? providers[key] : injected;
}

/* ------------------------------------------------------------------------------------------------
 * THE HUB HALF — the two ops the hub runs for the box that holds the link.
 * ---------------------------------------------------------------------------------------------- */

/**
 * The caller context a LINK-delivered read carries: the read-through's OWN frozen template
 * (`LINK_CALLER_TEMPLATE`, lib/population-readthrough.js) with the id the LINK authenticated filled
 * in. Sharing the template is what keeps the two ends of the lane from drifting into two different
 * ideas of "a link caller"; the fallback below is only for a read-through that predates it.
 */
function linkCallerRequest(readthrough, peerInstanceId) {
  const template = readthrough && readthrough.LINK_CALLER_TEMPLATE;
  const base = isPlainObject(template) && isPlainObject(template.ctmAuth)
    ? template.ctmAuth
    : { authenticated: true, isLoopback: false, source: 'hub-bridge-link', scopes: ['peer-control', 'read'] };
  return { headers: {}, ctmAuth: { ...base, peerInstanceId: String(peerInstanceId == null ? '' : peerInstanceId) } };
}

/**
 * `population.read` — the box's read envelope, served by THIS machine's read-through
 * (`handleRead`) as the peer the LINK authenticated.
 *
 * The caller context is built from the read-through's own template (`linkCallerRequest`), so the two
 * ends of the lane can never disagree about what a link caller is; `args` is passed through untouched
 * and every guard in `handleRead` re-runs on it. The resolved value IS the read-through's response
 * body (success or typed refusal), so the box interprets a link answer with the exact code path it
 * already uses for the direct dial.
 */
function createPopulationReadOp(deps = {}) {
  return {
    tier: 'none',
    // Machine-scoped: this op has no caller SESSION — the link's authenticated machine id is the
    // whole identity (lib/hub-bridge.js `handleRequest` skips its caller-session ownership check for
    // an op that carries this flag; every other guard is unchanged).
    machineScoped: true,
    run: async (rawArgs, callCtx = {}) => {
      // Identity comes from the link and from nowhere else. `args` is never read for it.
      const peerId = String((callCtx && callCtx.machineInstanceId) || '');
      const readthrough = _resolve(deps, 'readthrough');
      if (!readthrough || typeof readthrough.handleRead !== 'function') {
        throw _namedError('population_read_transport_unavailable', 'the read-through is not configured on this machine');
      }
      const outcome = await readthrough.handleRead(linkCallerRequest(readthrough, peerId), isPlainObject(rawArgs) ? rawArgs : {}, {});
      // A read-through that answered without a body is its own named site. The link keeps the
      // refusal's own HTTP status when it has one, so the box can tell a hub-side shape fault from a
      // post-dispatch link fault.
      const payload = outcome && isPlainObject(outcome.body)
        ? outcome.body
        : {
            ok: false,
            code: 'population_read_failed',
            partial: true,
            cause: 'link_handler_no_body',
            ...(outcome && Number.isInteger(outcome.status) ? { upstreamStatus: outcome.status } : {}),
          };
      // The bridge lane truncates a result over its own 1 MiB cap (lib/hub-bridge.js `_capResult`),
      // and a TRUNCATED read is not an answer. The read-through's own response bound is 2 MiB
      // (RESPONSE_MAX_BYTES, enforced on the direct dial) — over the link the tighter cap is named
      // instead, so the box can fall back rather than publish half a result.
      let size = 0;
      try {
        size = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      } catch {
        // The named code is unchanged; `.cause_code` rides the thrown error for any caller that
        // reads it off the error object (the bridge lane's own conversion keeps `code`/`message`).
        throw Object.assign(
          _namedError('population_read_failed', 'the read answer is not JSON-serialisable'),
          { cause_code: 'link_not_serialisable' },
        );
      }
      if (size > LINK_RESULT_CAP_BYTES) {
        throw _namedError('population_read_response_too_large', `the read answer exceeds ${LINK_RESULT_CAP_BYTES} bytes`);
      }
      return payload;
    },
  };
}

/**
 * `population.member_read` — the fan-out LEG. A machine asks another pool member for one
 * operation served from THAT member's own co-located Memda brain. Same identity rule as
 * `population.read` (the link's pinned `machineInstanceId`, never a body field) and the same
 * closed envelope and result cap; `args` is passed through untouched and every guard in
 * `handleMemberRead` re-runs on it — including the FANOUT_OPERATIONS restriction, so a member read can
 * never name a write, a generic tool or a second fan-out.
 */
function createPopulationMemberReadOp(deps = {}) {
  return {
    tier: 'none',
    machineScoped: true,
    run: async (rawArgs, callCtx = {}) => {
      // Identity comes from the link and from nowhere else. `args` is never read for it.
      const peerId = String((callCtx && callCtx.machineInstanceId) || '');
      const readthrough = _resolve(deps, 'readthrough');
      if (!readthrough || typeof readthrough.handleMemberRead !== 'function') {
        throw _namedError('population_read_transport_unavailable', 'the read-through is not configured on this machine');
      }
      const outcome = await readthrough.handleMemberRead(linkCallerRequest(readthrough, peerId), isPlainObject(rawArgs) ? rawArgs : {}, {});
      const payload = outcome && isPlainObject(outcome.body)
        ? outcome.body
        : { ok: false, code: 'population_read_failed', partial: true };
      // The same 1 MiB link cap as the home read: the lane truncates over its own cap, and a
      // TRUNCATED member answer is not an answer (see createPopulationReadOp above).
      let size = 0;
      try {
        size = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      } catch {
        throw _namedError('population_read_failed', 'the member read answer is not JSON-serialisable');
      }
      if (size > LINK_RESULT_CAP_BYTES) {
        throw _namedError('population_read_response_too_large', `the member read answer exceeds ${LINK_RESULT_CAP_BYTES} bytes`);
      }
      return payload;
    },
  };
}

/**
 * `population.interest` — the box's constant three-field renewal, delivered to THIS
 * machine's own admission path (`acceptInterest`) with the peer id the LINK authenticated.
 *
 * The resolved value is the runtime's own outcome (`{ok:true, ack}` or its typed refusal), exactly
 * what `POST /api/population/interest` answers with, so the box reads one contract on both transports.
 */
function createPopulationInterestOp(deps = {}) {
  return {
    tier: 'none',
    machineScoped: true,
    run: async (rawArgs, callCtx = {}) => {
      const peerId = String((callCtx && callCtx.machineInstanceId) || '');
      const runtime = _resolve(deps, 'runtime');
      if (!runtime || typeof runtime.acceptInterest !== 'function') {
        throw _namedError('population_transport_unavailable', 'the population runtime is not configured on this machine');
      }
      const outcome = runtime.acceptInterest(peerId, isPlainObject(rawArgs) ? rawArgs : {});
      if (!isPlainObject(outcome)) throw _namedError('population_transport_failed', 'the interest was not answered');
      if (outcome.ok === true) return { ok: true, ack: outcome.ack };
      const code = typeof outcome.code === 'string' && outcome.code ? outcome.code : 'population_transport_failed';
      return { ok: false, code, status: Number(outcome.status) || 0 };
    },
  };
}

/**
 * `population.directory_announce` — the SAME bounded membership announcement
 * `POST /api/pool/directory/member` accepts, delivered to THIS machine's own receiver
 * (`lib/api/population-directory.js` `receiveMemberAnnouncement`) with the peer id the LINK
 * authenticated.
 *
 * The resolved value IS the receiver's own answer body (`{ok, code, directoryState}` — or its typed
 * refusal), so the box interprets a link answer with the exact code path it already uses for the
 * direct dial.
 *
 * The call is marked `requireOwnId`. A relay knows which box it is speaking for (the link, or
 * `actor.machineInstanceId` one hop back), so a directory announcement may only ever name THE MACHINE
 * THAT SENT IT: the relay can carry a member's own row to its coordinator, and never write a row for
 * a third party under the caller's identity.
 */
function createPopulationDirectoryAnnounceOp(deps = {}) {
  return {
    tier: 'none',
    machineScoped: true,
    run: async (rawArgs, callCtx = {}) => {
      // Identity comes from the link and from nowhere else. `args` is never read for it.
      const peerId = String((callCtx && callCtx.machineInstanceId) || '');
      const directory = _resolve(deps, 'directory');
      if (!directory || typeof directory.receiveMemberAnnouncement !== 'function') {
        throw _namedError('directory_transport_unavailable', 'the directory surface is not configured on this machine');
      }
      const outcome = await directory.receiveMemberAnnouncement(
        peerId,
        isPlainObject(rawArgs) ? rawArgs : {},
        { requireOwnId: true },
      );
      if (!isPlainObject(outcome)) throw _namedError('directory_transport_failed', 'the announcement was not answered');
      if (outcome.ok !== true) {
        const code = typeof outcome.code === 'string' && outcome.code ? outcome.code : 'directory_member_invalid';
        return { ok: false, code };
      }
      return {
        ok: true,
        code: String(outcome.code || ''),
        directoryState: isPlainObject(outcome.directoryState) ? outcome.directoryState : { state: 'ok' },
      };
    },
  };
}

/**
 * `population.directory_read` — ONE page of THIS machine's own directory snapshot, served
 * by the same `localPage` / `directoryEtag` helpers `GET /api/pool/directory` serves it from
 * (`lib/api/population-directory.js` `readLocalPage`) and under the same caller standard that route
 * holds a peer caller to (a known, enabled, registered pool-member row + a configured root).
 *
 * `args` is the read's own closed query (`{after, limit, ifNoneMatch}`) and the resolved value is the
 * page shape the box walks: `{status: 200, members, nextCursor, etag}`, or `{status: 304, etag}` when
 * the tag it sent is still current. A refusal is returned as `{ok: false, code}` — the receiver's own
 * named code, never an invented one — and an unusable page is a THROW, so a truncated read is never
 * mistaken for an answer.
 */
function createPopulationDirectoryReadOp(deps = {}) {
  return {
    tier: 'none',
    machineScoped: true,
    run: async (rawArgs, callCtx = {}) => {
      const peerId = String((callCtx && callCtx.machineInstanceId) || '');
      const directory = _resolve(deps, 'directory');
      if (!directory || typeof directory.readLocalPage !== 'function') {
        throw _namedError('directory_transport_unavailable', 'the directory surface is not configured on this machine');
      }
      const outcome = await directory.readLocalPage(peerId, isPlainObject(rawArgs) ? rawArgs : {});
      if (!isPlainObject(outcome)) throw _namedError('directory_transport_failed', 'the read was not answered');
      if (outcome.ok !== true) {
        const code = typeof outcome.code === 'string' && outcome.code ? outcome.code : 'directory_query_invalid';
        return { ok: false, code };
      }
      const payload = outcome.status === 304
        ? { status: 304, etag: String(outcome.etag || '') }
        : {
            status: 200,
            members: Array.isArray(outcome.members) ? outcome.members : [],
            nextCursor: String(outcome.nextCursor || ''),
            etag: String(outcome.etag || ''),
          };
      // The same 1 MiB link cap as the read-through ops: the lane truncates over its own cap, and a
      // TRUNCATED page is not an answer.
      let size = 0;
      try {
        size = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      } catch {
        throw _namedError('directory_response_invalid', 'the page is not JSON-serialisable');
      }
      if (size > LINK_RESULT_CAP_BYTES) {
        throw _namedError('directory_response_too_large', `the page exceeds ${LINK_RESULT_CAP_BYTES} bytes`);
      }
      return payload;
    },
  };
}

/**
 * Register both population ops on a hub bridge (lib/hub-bridge.js). `deps.readthrough` /
 * `deps.runtime` / `deps.directory` override the installed handles per registration (a test wires its
 * own instances); omitted, each op uses whatever `configureProviders` installed at load.
 */function registerPopulationOps(hubBridge, deps = {}) {
  if (!hubBridge || typeof hubBridge.registerOp !== 'function') {
    throw new TypeError('registerPopulationOps: hubBridge.registerOp must be a function');
  }
  hubBridge.registerOp(READ_OP, createPopulationReadOp(deps));
  hubBridge.registerOp(MEMBER_READ_OP, createPopulationMemberReadOp(deps));
  hubBridge.registerOp(INTEREST_OP, createPopulationInterestOp(deps));
  // The directory pair, registered HERE beside its siblings so every process that holds
  // the lane serves them with no second composition step and no new flag.
  hubBridge.registerOp(DIRECTORY_ANNOUNCE_OP, createPopulationDirectoryAnnounceOp(deps));
  hubBridge.registerOp(DIRECTORY_READ_OP, createPopulationDirectoryReadOp(deps));
  return hubBridge;
}

/* ------------------------------------------------------------------------------------------------
 * THE BOX HALF — asking the hub over the link it already holds.
 * ---------------------------------------------------------------------------------------------- */

/**
 * The box-side link client: whatever `configureProviders({linkClient})` installed (in production the
 * hub-bridge box client — the ONE sender over the hub-dialed CONTROL socket), or the per-call
 * `deps.linkClient`. `null` when neither is available — the caller then keeps its pre-existing
 * behaviour, never a second discovery path.
 */
function linkClientFor(deps = {}) {
  const client = _resolve(deps, 'linkClient');
  if (typeof client === 'function') {
    try {
      return client();
    } catch {
      return null; // expected: a resolver that cannot load its client is "no link" (fail closed)
    }
  }
  return client && typeof client.call === 'function' ? client : null;
}

/**
 * The hub ids this box currently holds a live hub-bridge CONTROL link to (`[]` when none). This is
 * the SAME view the box-side client uses to choose where `session.search` goes (lib/hub-bridge-box.js
 * `_connectedHubs()` / `listHubs()`), so "the linked hub" can never be two different machines in the
 * two lanes.
 */
function linkedHubIds(deps = {}) {
  const client = linkClientFor(deps);
  if (!client || typeof client.listHubs !== 'function') return [];
  try {
    const hubs = client.listHubs();
    if (!Array.isArray(hubs)) return [];
    return hubs.map((entry) => String((entry && entry.hubInstanceId) || '')).filter(Boolean);
  } catch {
    return []; // expected: an unreadable link view is "no linked hub" (the direct path is unchanged)
  }
}

/** True when `instanceId` IS the hub this box holds a live CONTROL link to. */
function isLinkedHub(instanceId, deps = {}) {
  const id = String(instanceId || '');
  if (!id) return false;
  return linkedHubIds(deps).includes(id);
}

/**
 * ONE call over the link. Resolves the bridge verdict verbatim — `{ok:true, result}` or
 * `{ok:false, error:{code,message}}` — and NEVER rejects: a client that is missing, throwing or
 * answering a non-object reads as the named transport refusal.
 */
async function callLinkedHub(op, args, machine, deadlineMs, deps = {}) {
  const client = linkClientFor(deps);
  if (!client || typeof client.call !== 'function') {
    return { ok: false, error: { code: 'hub_unreachable', message: 'no hub control link' } };
  }
  const budget = Number(deadlineMs);
  try {
    const verdict = await client.call({
      // Machine-scoped: a population call has no session; the link itself carries the identity.
      callerSessionId: '',
      op: String(op),
      args: args === undefined ? {} : args,
      machine: String(machine || ''),
      deadlineMs: Number.isFinite(budget) && budget > 0 ? Math.floor(budget) : LINK_DEADLINE_MS,
    });
    if (!isPlainObject(verdict)) {
      return { ok: false, error: { code: 'hub_unreachable', message: 'internal_error' } };
    }
    return verdict;
  } catch {
    // REPORT via the named refusal below: a link client fault is a transport failure, never a throw on
    // a read path.
    return { ok: false, error: { code: 'hub_unreachable', message: 'internal_error' } };
  }
}

/** The op-name prefix a relayed call carries on the wire (`population.interest` -> `relay.…`). */
const RELAY_PREFIX = 'relay.';

/**
 * ONE call over the link, RELAYED one hop: this box asks the hub it already holds a CONTROL link to
 * run `relay.<op>` with `{target, args}` (lib/hub-bridge-ops.js `createRelayOp`). The hub resolves the
 * name over ITS enabled member rows, applies its own pair policy, and forwards the inner op to that
 * target's `POST /api/hub-bridge/relay`, which runs it THERE with the ORIGINAL caller's machine id
 * (`actor.machineInstanceId` — this box). So a machine the box cannot dial directly is still reached,
 * and it is reached AS this box.
 *
 * WHY IT EXISTS. A member's registered row for a root it can reach only through the hub is the hub's
 * own ssh forward (lib/loopback-dial.js rewrites `<name>.localhost` to 127.0.0.1, where nothing on the
 * member listens), so a direct dial is a connection refusal, not a slow path. The POPULATION CALLER
 * keeps the direct dial first (it is the pre-existing, cheapest lane and the only one for a root that
 * is directly dialable); this is the second lane for the refusal case.
 *
 * Resolves the bridge verdict verbatim, exactly like `callLinkedHub`, and NEVER rejects: no linked hub,
 * a missing/throwing client or a non-object answer reads as the named transport refusal.
 */
async function callRelayed(op, args, machine, deadlineMs, deps = {}) {
  const target = String(machine || '');
  if (!target) {
    return { ok: false, error: { code: 'bad_request', message: `relay.${String(op)} requires a target machine` } };
  }
  const hubs = linkedHubIds(deps);
  if (!hubs.length) {
    return { ok: false, error: { code: 'hub_unreachable', message: `no hub control link for relay.${String(op)}` } };
  }
  return callLinkedHub(
    `${RELAY_PREFIX}${String(op)}`,
    { target, args: args === undefined ? {} : args },
    hubs[0],
    deadlineMs,
    deps,
  );
}

/** The named code on a link verdict (`op_failed` when the verdict carries none). */
function linkVerdictCode(verdict) {
  const error = isPlainObject(verdict) && isPlainObject(verdict.error) ? verdict.error : null;
  const code = error && typeof error.code === 'string' ? error.code : '';
  return code || 'op_failed';
}

/**
 * Did the hub take the call? `true` for any answer it produced — a result, an op-level refusal, or a
 * post-dispatch transport code — and `false` only for the closed set that proves the frame itself was
 * refused before dispatch (LINK_PRE_DISPATCH_CODES). The caller uses this to decide whether the direct
 * path may still be tried (never twice once the hub accepted the call).
 */
function linkCallAccepted(verdict) {
  if (!isPlainObject(verdict)) return false;
  if (verdict.ok === true) return true;
  return !LINK_PRE_DISPATCH_CODES.includes(linkVerdictCode(verdict));
}

module.exports = {
  READ_OP,
  INTEREST_OP,
  MEMBER_READ_OP,
  // The directory pair, in the same closed vocabulary as its siblings.
  DIRECTORY_ANNOUNCE_OP,
  DIRECTORY_READ_OP,
  LINK_DEADLINE_MS,
  LINK_RESULT_CAP_BYTES,
  LINK_PRE_DISPATCH_CODES,
  createPopulationReadOp,
  createPopulationMemberReadOp,
  createPopulationInterestOp,
  createPopulationDirectoryAnnounceOp,
  createPopulationDirectoryReadOp,
  registerPopulationOps,
  configureProviders,
  _resetProvidersForTests,
  linkClientFor,
  linkedHubIds,
  isLinkedHub,
  callLinkedHub,
  // The ONE-hop relayed call,
  // the second lane for a target the box cannot dial itself.
  callRelayed,
  linkVerdictCode,
  linkCallAccepted,
};
