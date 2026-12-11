'use strict';

// The fleet fan-out primitive. A session-LIST route (Recent, session search, PE conversations,
// standup search) answered with `?scope=fleet` returns THIS machine's rows plus every dialable
// pool member's rows, de-duplicated, stamped with provenance, and carrying a per-machine status
// map. The route wiring lives in ./fleet-session-list-routes.js — this module owns the primitive, the merge rules and
// the census seam.
//
// Adds the FUNCTION-LEVEL twin of `fleetRouted` for a route that calls a search function
// rather than a ServerResponse handler — `searchFleet` (the standup deep search). It runs the
// local search and the same fan-out CONCURRENTLY and merges through the same `mergeMemberLists` +
// `dedupeFleetRows` the route flow uses, so the two can never drift.
//
// Hard rules implemented here (never re-derived elsewhere):
//   Only a hub fans out, and never twice: every forwarded leg carries NO `scope`, and a
//        request arriving with `X-CTM-Forwarded-By`/`X-CTM-Machine` is never a fleet request.
//   dedup: the local id wins; a box row whose non-empty `ownerInstanceId` names another
//        machine is dropped; among box rows with the same id the owner's wins.
//   One deadline per fan-out (`FLEET_LIST_MEMBER_DEADLINE_MS`); a late answer never rewrites
//        the result (snapshot on settle — the same shape lib/session-context-locator.js used).
//   The fleet body is the local route's own envelope with its row array replaced, plus
//        `machines` (self first) and `partial`.
//   stale-if-error for UNFILTERED lists only, keyed `${route}\0${machine_id}\0${limit}`.
//   Every surviving box row is a NEW object stamped `machine`/`machineName`.
//
// Module graph (no cycle): this module requires lib/session-context-locator.js (for `otherMembers`/
// `isDialable`/`skipReasonOf`/`machineLabel`/`productionLocalIdentity`/`poolEnabled` — never re-typed), the leaf
// lib/fleet-fanout.js and the leaf lib/peer-direct-rows.js; the locator requires the leaves.
// None requires the other back.

const {
  poolEnabled,
  otherMembers,
  isDialable,
  skipReasonOf,
  machineLabel,
  productionLocalIdentity,
  // The ONE pure live-member trust filter — reused, never re-typed, so a hub's own
  // connected id is admitted by its peer-control link and a roster-only id still needs pool membership.
  liveMemberRows,
} = require('./session-context-locator');
// The ONE reach rule, for the `isDialable` arm of the fan-out (a connected member whose
// row is `unreachable` is dialled over the hub link).
const { isReachableMember } = require('./live-member-reach');
// The one program-membership read used to stamp `program` on a fleet list's rows.
const { annotateProgramRows } = require('./program/payload-program');
// The same box-side row presentation lib/session-context-locator.js uses — a sibling
// whose `url` is the hub forward is dialled at its pinned LAN address instead (a coordinator's rows
// are handed back unchanged).
const { directRows } = require('./peer-direct-rows');
// The ONE demand probe a fleet
// list runs before it fans out — a LEAF module (it requires nothing), so this stays a one-way edge and
// the lib cycle count is unchanged (dependency-lint ceiling 0). The default instance's in-flight
// promise and 60 s gap stamp are process state on purpose.
const demandProbeModule = require('./fleet-demand-probe');
// The ONE rule that rewrites a LINK-SERVED row for the dial — `linkedRow`/`linkDialRow`
// (moved to their one home in lib/member-dial-candidates.js so every dial site shares the spelling;
// this module keeps its behaviour byte-for-byte and simply imports them).
const { linkedRow, linkDialRow } = require('./member-dial-candidates');

const FLEET_LIST_MEMBER_DEADLINE_MS = 2_000;
// Low-connectivity: the member
// deadline follows each member's measured RTO — the deadline above stays the floor (4 RTO, ceiling 15 s),
// so a box 2.2 s away is listed instead of always reading "timeout".
const FLEET_LIST_MEMBER_BUDGET = Object.freeze({ rtts: 4, ceilingMs: 15_000 });
// The ceiling on the replica leg of a fleet search — a replica read that
// overruns it contributes no rows, so an offline box's replica can never delay the live fan-out.
const REPLICA_SEARCH_DEADLINE_MS = 5_000;
const lqWiring = require('./link-quality-wiring');
// The ONE revalidating cache every fleet-list forward revalidates through,
// and the member-side conditional writer the forwarded leg is answered with.
const { createRevalidatingCache } = require('./revalidating-cache');
const { fleetListEtagBody, sendConditionalFleetList } = require('./api/fleet-session-lists');

// Module-level so a hub keeps each member's last list between requests (the point of the cache). Keyed
// `${instanceId} GET ${pathname}${search}`, so two routes or two limits never share an entry.
const fleetListCache = createRevalidatingCache();

/** One member's leg budget (`floorMs` = the fan-out's resolved deadline). */
function memberDeadlineMs(floorMs, machineId) {
  return lqWiring.linkBudgetMs(machineId, floorMs, FLEET_LIST_MEMBER_BUDGET);
}

/** The ONE fan-out deadline — the slowest dialled member's budget, never below the floor. */
function fanoutDeadlineMs(floorMs, machines) {
  const floor = Number(floorMs);
  if (!(floor > 0)) return floorMs;
  return (Array.isArray(machines) ? machines : []).reduce(
    (max, row) => Math.max(max, memberDeadlineMs(floor, row && row.instanceId)),
    floor,
  );
}
const FLEET_SCOPE_PARAM = 'scope';
const FLEET_SCOPE_VALUE = 'fleet';
const FLEET_STATUSES = Object.freeze(['ok', 'stale', 'timeout', 'unreachable', 'error', 'skipped']);
/** Tags a handler with the route key it was built for (census reads this). */
const FLEET_ROUTED = Symbol.for('ctm.fleetRouted');

// The one session-search path the standup deep search fans out over. Its route KEY is the
// FLEET_LIST_ROUTES key lib/fleet-session-list-routes.js registers the search spec under.
const SESSION_SEARCH_PATHNAME = '/api/sessions/search';
const SESSION_SEARCH_ROUTE = `GET ${SESSION_SEARCH_PATHNAME}`;

// The ONE op a fleet
// fan-out asks a peer-keyed member over the SIGNED peer lane, with args `{route, query}` — `route` is
// the fleet route key (a FLEET_LIST_ROUTES key) and `query` the forwarded leg's query string. It is
// registered READ-ONLY by lib/fleet-session-list-routes.js, next to the specs it serves.
//
// WHY A LANE CHOICE AT ALL. Across a relay origin the terminator DROPS every `x-ctm-*` header
// (plugins/relay/src/client.js PROXY_HEADER_RE) and lib/auth-context.js refuses a peer credential that
// arrives on the relay ingress (`peer-via-phone-ingress`), so a plain pool-header HTTP leg — today's
// only leg — can never answer for a member whose only address is a relay origin. The two exemptions
// are the pool-uplink attach and `POST /api/hub-bridge/peer` carrying a signature: the lane this
// module dials whenever the member row pins a `peer.memberKey`. A row WITHOUT a key keeps `d.forward`
// (plain pool-header HTTP) byte for byte.
//
// A LINK-REACHED ROW IS NEVER A PEER-LANE ROW AND NEVER DIALS ITS OWN PINS, whatever it pins. A
// live link overlays the row's view with its own loopback egress and its own transport
// (`lib/machine-registry-reach.js` `viewFields`: `'reach'` for the grant tunnel, `'uplink'` for the pool
// tunnel), while the row keeps whatever direct-path pins it carried BEFORE the link existed. Neither pin
// can reach the machine the link is serving: the peer lane cannot dial a loopback address at all (a
// loopback host is not a peer address — `lib/member-dial-candidates.js` `_isLoopbackHostname`), and a
// pinned LAN listener dialled by `d.forward` answers `403 lan_listener_machines_only`, which
// short-circuits the walk before it reaches the link's egress. The link's transport therefore decides
// the lane AND the dial address FIRST, and a pinned key only decides either for a row no link serves —
// see `linkedRow`/`linkDialRow`/`forwardFleetLeg` for the measured regression (a row that pinned the
// member's own peer block and LAN listener from a manifest probe that ran BEFORE the link existed).
const FLEET_LIST_OP = 'fleet.list';

/**
 * Filled by (Recent + session search) and (PE conversations) with
 * `{ 'GET /api/...': spec }`. A plain exported object on purpose — later changes assign into it.
 */
const FLEET_LIST_ROUTES = {};

// A leg is only ever a READ of a peer's own list, so the two headers the relay sets on a
// forwarded request are the no-recursion markers.
const FORWARDED_BY_HEADER = 'x-ctm-forwarded-by';
const MACHINE_HEADER = 'x-ctm-machine';

/** Headers arrive either as a Node plain object (lower-cased keys) or a fetch-like `Headers`. */
function headerValue(req, name) {
  const headers = req && req.headers;
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '');
  const direct = headers[name];
  if (direct !== undefined) return String(direct || '');
  const upper = name.toUpperCase();
  for (const key of Object.keys(headers)) {
    if (String(key).toLowerCase() === name) return String(headers[key] || '');
    if (key === upper) return String(headers[key] || '');
  }
  return '';
}

/**
 * Is this request a fleet fan-out request for THIS machine? True iff `scope=fleet`, the
 * pool flag is ON (`CTM_SESSION_CONTEXT_POOL`, default ON — the ONE kill switch for fleet reads),
 * and the request is neither a forwarded leg nor a single-box proxy (`?machine=`).
 */
function isFleetRequest(req, url, env = process.env) {
  if (!url || !url.searchParams) return false;
  if (url.searchParams.get(FLEET_SCOPE_PARAM) !== FLEET_SCOPE_VALUE) return false;
  if (!poolEnabled(env)) return false;
  if (headerValue(req, FORWARDED_BY_HEADER)) return false;
  if (headerValue(req, MACHINE_HEADER)) return false;
  if (url.searchParams.get('machine')) return false;
  return true;
}

/**
 * The query string for one forwarded leg. Route-level params (`scope`, `token`,
 * `machine`, `owner`) are dropped, `owner=self` is set, and everything else the caller asked for
 * rides along unchanged (so each box answers ITS OWN top-N — the union of per-owner top-N lists is
 * what contains the global top-N).
 */
function forwardSearchFor(url) {
  const params = new URLSearchParams(url && url.searchParams ? url.searchParams : undefined);
  for (const key of ['scope', 'token', 'machine', 'owner']) params.delete(key);
  params.set('owner', 'self');
  return `?${params.toString()}`;
}

/**
 * One member's forwarded answer -> `{ error: false, rows, body }` | `{ error: true, status }`.
 *
 * A transport failure is named by TYPE: `machine_unreachable` with `error === 'timeout'` is a
 * member that did not answer in time, any other unreachable reason is `unreachable`, and anything
 * else (unknown code, non-2xx, non-JSON, a body without the expected rows array) is `error`.
 * Never throws, never returns a silent empty list.
 */
function parseListLeg(result, spec) {
  if (!result || result.ok !== true) {
    if (result && result.code === 'machine_unreachable') {
      return { error: true, status: result.error === 'timeout' ? 'timeout' : 'unreachable' };
    }
    return { error: true, status: 'error' };
  }
  if (!(Number(result.status) >= 200 && Number(result.status) < 300)) return { error: true, status: 'error' };
  let body;
  try {
    body = JSON.parse(String(result.text == null ? '' : result.text));
  } catch {
    /* expected: a non-JSON member body is a named per-machine 'error', never thrown at the caller */
    return { error: true, status: 'error' };
  }
  const rows = spec && spec.rowsKey ? (body ? body[spec.rowsKey] : undefined) : body;
  if (!Array.isArray(rows)) return { error: true, status: 'error' };
  return { error: false, rows, body };
}

/**
 * The scatter-gather lives in the leaf lib/fleet-fanout.js; this wrapper only supplies the
 * locator's `machineLabel`, so every caller labels members by the one rule.
 */
function fanOutMembers(machines, request, d = {}) {
  return require('./fleet-fanout').fanOutMembers(machines, request, {
    label: machineLabel,
    ...d,
    // The fan-out waits for its slowest MEASURED member, floor = today's deadline.
    deadlineMs: fanoutDeadlineMs(d.deadlineMs, machines),
  });
}

// ---------------------------------------------------------------------------------------------
// The per-member lane
// ---------------------------------------------------------------------------------------------

/**
 * The fleet fan-out's dialable gate. It is the shared `isDialable` rule plus
 * the ONE reach rule — a member a live hub control link reaches is dialled over that link whatever its
 * `machines` row's health. A disabled row is never dialled (the link does not enable a machine the
 * owner turned off); the health arm is `isDialable`'s own, so a `reachable` row is unchanged and only a
 * non-`reachable` row with an up link is added.
 */
function dialableMember(row) {
  if (isDialable(row)) return true;
  if (!row || row.enabled === false || row.enabled === 0) return false;
  try {
    return isReachableMember(row);
  } catch {
    // expected: an unreadable reach map is no evidence of a link ⇒ keep the row's own health answer
    return false;
  }
}

/** Was this member dialled over the hub control link (rather than its own pins/peer lane)? */
function dialedOverLink(machine) {
  if (!machine) return false;
  return machine.via === 'hub_link'
    || (String(machine.health || '') !== 'reachable' && isReachableMember(machine));
}

/** The member's pinned peer key — '' when the row pins none (today's pool-header HTTP leg). */
function peerMemberKeyOf(row) {
  const peer = row && typeof row.peer === 'object' && row.peer ? row.peer : null;
  return peer ? textOf(peer.memberKey).trim() : '';
}

/**
 * One peer-lane reply -> the `{ok, status, text}` | `{ok:false, code, error}` shape
 * `parseListLeg` already reads, so a signed leg and a pool-header leg land in the SAME per-machine
 * status vocabulary and neither can invent a status the fleet envelope does not have.
 *
 * A PRE-WIRE refusal — the lane proved the dial never reached the wire — is `machine_unreachable`,
 * i.e. the fleet's `unreachable`. We split the one code this lane used to report that with
 * (`peer_unreachable`) into four (`peer_no_key` | `peer_no_candidate` | `peer_dial_failed` |
 * `peer_unreachable`), so the test is the lane's OWN marker (`error.preWire === true`) rather than one
 * code string: every pre-wire code, today's and any future one, maps here. A bare legacy
 * `peer_unreachable` (a lane reply that predates the flag — e.g. `lib/hub-bridge-box.js`
 * `_peerUnreachable`, pre-wire by construction but unmarked) is honoured too, so a caller that has not
 * yet adopted the marker does not silently lose its retryability. Every other code — `outcome_unknown`
 * (it reached the box and the reply was lost), a named op refusal (`fleet_route_unknown`,
 * `fleet_caller_refused`, …), a truncated reply — is the fleet's `error`: the member did not refuse to
 * be dialled, it failed to answer. The reported `error` keeps naming the lane's own code.
 */
function peerLegResult(reply) {
  if (reply && reply.ok === true) {
    const result = reply.result && typeof reply.result === 'object' ? reply.result : null;
    if (!result) return { ok: false, code: 'peer_reply_malformed', error: 'peer_reply_malformed' };
    return { ok: true, status: Number(result.status) || 0, text: textOf(result.text) };
  }
  const error = reply && typeof reply.error === 'object' && reply.error ? reply.error : {};
  const code = textOf(error.code);
  const preWire = error.preWire === true || (error.preWire === undefined && code === 'peer_unreachable');
  if (preWire) return { ok: false, code: 'machine_unreachable', error: code || 'peer_unreachable' };
  return { ok: false, code: code || 'peer_call_failed', error: code || 'peer_call_failed' };
}

/**
 * Dial ONE member for ONE fleet route, on the lane its row allows.
 *
 * A row that pins a `peer.memberKey` is dialled over the SIGNED peer lane (`peerCall`, op
 * `FLEET_LIST_OP`, args `{route, query}`) — the only lane that crosses a relay terminator; a row with
 * no key keeps `d.forward` (plain pool-header HTTP) exactly as before. NEVER throws: a lane that
 * rejects is a named per-member failure (`error`), like every other leg.
 *
 * First: a row a LIVE LINK serves (`linkedRow`) is dialled over that link — `d.forward` on the
 * link's own egress (`linkDialRow`), whatever direct-path pins the row still carries. See `linkedRow`
 * for both measured failures and the pin's own writer.
 *
 * `self` is this hub's own identity (`{instanceId, displayName}`), used only for the lane's
 * caller marker: the peer frame requires a callerSessionId, and a fleet fan-out is hub work for no
 * session — `fleet:<hub instance id>` says exactly that, and the op it carries is machine-scoped, so
 * no session is ever claimed.
 */
function forwardFleetLeg(route, request, d, self) {
  const machine = request && request.machine;
  if (linkedRow(machine)) return d.forward({ ...request, machine: linkDialRow(machine) });
  // A member a LIVE HUB CONTROL LINK reaches is dialled over that link, exactly
  // the lane lib/session-context-locator.js `laneFor` picks for its own link members. Two shapes: a
  // link-only member the union stamped `via:'hub_link'` (no registry row — it pins no dial address and
  // no peer key, so no other lane could reach it), and a registry row whose own health is NOT reachable
  // but the link is (`isReachableMember`) — the row keeps its stale pins, yet the link is what answers.
  if (dialedOverLink(machine)) {
    const relay = typeof d.relayForward === 'function' ? d.relayForward : productionFleetRelayForward;
    const deadlineMs = memberDeadlineMs(d.deadlineMs, machine && machine.instanceId);
    return Promise.resolve().then(() => relay({ ...request, machine, route: route || request.route, deadlineMs }));
  }
  if (!peerMemberKeyOf(machine) || typeof d.peerCall !== 'function') return d.forward(request);
  const callerSessionId = `fleet:${textOf(self && self.instanceId)}`;
  return Promise.resolve()
    .then(() => d.peerCall({
      callerSessionId,
      op: FLEET_LIST_OP,
      args: { route, query: textOf(request.search) },
      targetRow: machine,
      deadlineMs: memberDeadlineMs(d.deadlineMs, machine && machine.instanceId),
    }))
    .then(peerLegResult, (error) => ({
      // HANDLE: an injected lane that rejects is one member's failure, never the fan-out's.
      ok: false,
      code: textOf(error && error.code) || 'peer_call_failed',
      error: textOf(error && error.message) || 'peer_call_failed',
    }));
}

/**
 * A minimal ServerResponse stand-in for the LOCAL leg of a fleet request, so the wrapper can
 * run the route's own handler to completion (it is the only always-authoritative leg) and then
 * decide whether to merge into it or to re-emit it verbatim.
 *
 * Resolves `{ status, headers, raw, json }` when `end()` is called — `json` is `JSON.parse(raw)`,
 * or `null` for a body that is not JSON (the wrapper then writes the captured bytes verbatim).
 * Rejects if `local` throws (or its returned promise rejects) before `end()`.
 */
function captureLocal(local, req, url) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    // Header NAMES keep the local leg's own casing, so the verbatim re-emit is faithful; the
    // lowercase index is only how getHeader/removeHeader/setHeader find them again.
    const headers = {};
    const byLower = new Map();
    let sent = false;
    let done = false;
    const setHeaderValue = (key, value) => {
      const name = String(key);
      const lower = name.toLowerCase();
      const previous = byLower.get(lower);
      if (previous !== undefined && previous !== name) delete headers[previous];
      headers[name] = value;
      byLower.set(lower, name);
    };
    const push = (chunk) => {
      if (chunk === undefined || chunk === null) return;
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    };
    const shim = {
      statusCode: 200,
      get headersSent() { return sent; },
      writeHead(status, hdrs) {
        shim.statusCode = Number(status) || 200;
        sent = true;
        if (hdrs && typeof hdrs === 'object') {
          for (const key of Object.keys(hdrs)) setHeaderValue(key, hdrs[key]);
        }
        return shim;
      },
      setHeader(key, value) { if (!sent) setHeaderValue(key, value); return shim; },
      getHeader(key) { return headers[byLower.get(String(key).toLowerCase())]; },
      removeHeader(key) {
        const name = byLower.get(String(key).toLowerCase());
        if (name !== undefined) { delete headers[name]; byLower.delete(String(key).toLowerCase()); }
      },
      write(chunk) { push(chunk); sent = true; return true; },
      end(chunk) {
        if (done) return shim;
        done = true;
        sent = true;
        push(chunk);
        const raw = Buffer.concat(chunks);
        let json = null;
        try {
          json = JSON.parse(raw.toString('utf8'));
        } catch {
          /* expected: a non-JSON local body is reported as json === null — the wrapper then writes
             the captured bytes verbatim, with no merge */
          json = null;
        }
        resolve({ status: shim.statusCode, headers, raw, json });
        return shim;
      },
    };
    let outcome;
    try {
      outcome = local(req, shim, url);
    } catch (err) {
      reject(err);
      return;
    }
    if (outcome && typeof outcome.then === 'function') outcome.catch(reject);
  });
}

/** Default key when a route does not supply `rowId`. */
function defaultRowId(row) {
  return String((row && (row.sessionId || row.id || row.session_id || row.ctm_session_id)) || '');
}

function textOf(value) {
  return String(value == null ? '' : value);
}

/**
 * Exported for tests. Local rows come first and are kept AS IS (same objects — this
 * machine's row is authoritative); each surviving box row is a NEW object stamped
 * `machine`/`machineName`. A box row is dropped when its id is a local id, and when its non-empty
 * `ownerInstanceId` is one of `localOwnerIds` (this hub's own id + lineage): it is then a box's COPY
 * of one of OUR sessions — copies of the hub's rows — even if this hub no longer lists it.
 * A box row owned by any other id is kept: a box answering `owner=self` filters by its OWN lineage,
 * so an owner id that differs from the box's registry id is that box's older lineage id, not a
 * foreign row. Among box rows sharing an id the one whose `ownerInstanceId` is its own source
 * machine wins, else the first seen. Rows with an empty id are never merged. Pure: no input mutated.
 */
function dedupeFleetRows(localRows, lists, rowId, localOwnerIds) {
  const ours = localOwnerIds instanceof Set ? localOwnerIds : new Set(localOwnerIds || []);
  const idOf = typeof rowId === 'function' ? rowId : defaultRowId;
  const local = Array.isArray(localRows) ? localRows : [];
  const localIds = new Set();
  for (const row of local) {
    const id = textOf(idOf(row));
    if (id) localIds.add(id);
  }
  const out = local.slice();
  const seen = new Map();
  const order = [];
  for (const list of Array.isArray(lists) ? lists : []) {
    if (!list || typeof list !== 'object') continue;
    const machineId = textOf(list.machine_id);
    const rows = Array.isArray(list.rows) ? list.rows : [];
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const owner = textOf(row.ownerInstanceId).trim();
      if (owner && ours.has(owner)) continue; // a box's copy of one of OUR sessions never enters the answer
      const placed = { ...row, machine: list.machine_id, machineName: list.machine_name };
      const id = textOf(idOf(row));
      if (!id) {
        out.push(placed);
        continue;
      }
      if (localIds.has(id)) continue; // This machine's own row wins the id
      const isOwnerRow = owner !== '' && owner === machineId;
      const existing = seen.get(id);
      if (!existing) {
        seen.set(id, { row: placed, ownerRow: isOwnerRow });
        order.push(id);
        continue;
      }
      if (isOwnerRow && !existing.ownerRow) {
        existing.row = placed;
        existing.ownerRow = true;
      }
    }
  }
  for (const id of order) out.push(seen.get(id).row);
  return out;
}

/** `${route}\0${machine_id}\0${limit}`. */
function lastGoodKey(route, machineId, limit) {
  return `${route}\u0000${machineId}\u0000${limit}`;
}

/**
 * Per-(route, machine, limit) last-`ok` row list, in memory only.
 * `get(key)` -> `{rows, at}|null`, `set(key, rows)` stamps `at` from the injected clock,
 * `prune(liveMachineIds)` drops every entry whose machine is no longer in `machineRows()`.
 */
function createFleetLastGood({ now = () => Date.now() } = {}) {
  const store = new Map();
  return {
    get(key) {
      const entry = store.get(String(key));
      return entry ? { rows: entry.rows, at: entry.at } : null;
    },
    set(key, rows) {
      store.set(String(key), { rows: Array.isArray(rows) ? rows : [], at: Number(now()) });
    },
    prune(liveMachineIds) {
      const live = liveMachineIds instanceof Set ? liveMachineIds : new Set(liveMachineIds || []);
      for (const key of [...store.keys()]) {
        const parts = String(key).split('\u0000');
        if (!live.has(parts.length >= 2 ? parts[1] : '')) store.delete(key);
      }
    },
  };
}

// Module-level default stale cache, so a hub keeps a member's last good list between requests.
const defaultLastGood = createFleetLastGood();

/** The literal response body is emitted with the local leg's status/headers and no merge. */
function writeVerbatim(res, captured) {
  if (captured.headers && Object.keys(captured.headers).length) res.writeHead(captured.status, captured.headers);
  else res.writeHead(captured.status);
  res.end(captured.raw);
}

function writeJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/**
 * Is this request a hub's FORWARDED fleet-list leg (rather than a local caller)?
 * The hub stamps `X-CTM-Forwarded-By` on every `forwardMachineHttp` dial (its one-hop loop guard); a
 * machine-routed read that this machine is the target of (`X-CTM-Machine`/`?machine=` — the picker
 * and the peer lane) is the same forwarded answer by the time `machineRouted` runs the local handler.
 * Either marker means "this is the answer a peer will hold and revalidate", never a browser's.
 */
function isForwardedListRead(req) {
  return !!headerValue(req, FORWARDED_BY_HEADER) || !!headerValue(req, MACHINE_HEADER);
}

/**
 * The `res` stand-in a FORWARDED fleet-list leg is answered through. It buffers
 * whatever the route's own local handler writes and, on `end()`, re-emits it to the REAL response as
 * a CONDITIONAL 200 — the full body plus an ETag over the churn-stripped shape — or a bodiless 304
 * when the caller already holds those exact bytes. A non-2xx or non-JSON local answer (the catalog's
 * 202 pending buffer, a 400/404) is re-emitted VERBATIM, never reshaped into an error.
 *
 * WHY A BUFFERING SHIM, NOT `captureLocal`: the wrapper hands this shim straight to `local`, so the
 * handler runs with the SAME call shape and returns the SAME value it does for a local caller (a
 * promise, or the handler's own result), and every write is re-emitted at `end()`. The surface mirrors
 * `captureLocal`'s own (the two catalog writers use `writeHead` + `end`, and `sendJsonResponse` adds
 * `Content-Length`), so no route sees a different `res`.
 */
function conditionalMemberRes(req, realRes, spec) {
  let statusCode = 200;
  const headers = {};
  const byLower = new Map();
  const chunks = [];
  let sent = false;
  let ended = false;
  const setHeaderValue = (key, value) => {
    const name = String(key);
    const lower = name.toLowerCase();
    const previous = byLower.get(lower);
    if (previous !== undefined && previous !== name) delete headers[previous];
    headers[name] = value;
    byLower.set(lower, name);
  };
  const push = (chunk) => {
    if (chunk === undefined || chunk === null) return;
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  };
  const flush = () => {
    const raw = Buffer.concat(chunks);
    let json = null;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      /* expected: a non-JSON local body is re-emitted verbatim — never reshaped into an error */
      json = null;
    }
    // Only a 200 is revalidatable — the cache holds nothing else, so a 202 "catalog still building"
    // (or any error body) keeps its own status and bytes, and gains NO validator a later 304 could
    // fold into a false 200. A non-JSON body is re-emitted verbatim for the same reason.
    if (statusCode !== 200 || json == null) {
      if (Object.keys(headers).length) realRes.writeHead(statusCode, headers);
      else realRes.writeHead(statusCode);
      realRes.end(raw);
      return;
    }
    // The 200 body is emitted whole; only the TAG ignores the per-read fields, so an unchanged list
    // still folds to a 304 (lib/api/fleet-session-lists.js). The local headers are deliberately NOT
    // forwarded: they carry a Content-Length for the full body, which is wrong on a 304.
    const etagBody = typeof spec.etagBodyOf === 'function' ? spec.etagBodyOf(json) : fleetListEtagBody(json);
    sendConditionalFleetList(req, realRes, statusCode, json, {}, { etagBody });
  };
  const shim = {
    get statusCode() { return statusCode; },
    set statusCode(value) { statusCode = Number(value) || 200; },
    get headersSent() { return sent; },
    writeHead(status, hdrs) {
      statusCode = Number(status) || 200;
      sent = true;
      if (hdrs && typeof hdrs === 'object') {
        for (const key of Object.keys(hdrs)) setHeaderValue(key, hdrs[key]);
      }
      return shim;
    },
    setHeader(key, value) { if (!sent) setHeaderValue(key, value); return shim; },
    getHeader(key) { return headers[byLower.get(String(key).toLowerCase())]; },
    removeHeader(key) {
      const name = byLower.get(String(key).toLowerCase());
      if (name !== undefined) { delete headers[name]; byLower.delete(String(key).toLowerCase()); }
    },
    write(chunk) { push(chunk); sent = true; return true; },
    end(chunk) {
      if (ended) return shim;
      ended = true;
      sent = true;
      push(chunk);
      flush();
      return shim;
    },
  };
  return shim;
}

/**
 * Run the route's own local handler for a FORWARDED fleet-list leg and answer
 * conditionally, so a repeat read of an unchanged list is a bodiless 304. Delegates: `local` runs
 * with the shim in place of `res` and its own return value is passed through unchanged.
 */
function runConditionalMemberRead(local, spec, req, res, url) {
  return local(req, conditionalMemberRes(req, res, spec), url);
}

/**
 * The production demand probe — the `{probe, sessionScopeIds}` pair the server wiring
 * registered at boot (server/parts/47-refresh-session.js, which owns the db, the per-target credential
 * and the population runtime the ambient sweep is built from). Read LAZILY per request, so a fleet
 * request served before boot finished simply does no demand work; a node that registered nothing gets
 * `null` and the fan-out runs on the stored rows, exactly as it did before this change.
 */
function defaultProbe() {
  const context = demandProbeModule.productionContext();
  return context && typeof context.probe === 'function' ? context.probe : null;
}

function defaultSessionScopeIds() {
  const context = demandProbeModule.productionContext();
  return context && typeof context.sessionScopeIds === 'function' ? context.sessionScopeIds : null;
}

/**
 * The live hub-link members the fleet fan-out also dials. `otherMembers` owns the UNION
 * (registry rows ∪ these); this only supplies its `liveMembers` dep, read exactly the way
 * lib/session-context-locator.js `productionLiveMembers` reads it — `hub-bridge-box.liveHubMembers()`
 * through the SHARED `liveMemberRows` trust filter (a connected hub's OWN id is trusted by its
 * peer-control link; a roster-only id still needs `machine-pool.isMember`), self and registry rows
 * de-duped. Every source is lazily required and fails soft: an unavailable hub map, pool or catalog
 * contributes no link-only member (never a throw — the fan-out is advisory coverage). The locator's own
 * production dep is intentionally not exported, so this mirrors its three reads rather than rebuilding
 * the union, which stays in `otherMembers`.
 */
function productionLiveMembers() {
  let raw = [];
  try {
    raw = require('./hub-bridge-box').liveHubMembers() || [];
  } catch {
    // REPORT via the empty list: no readable hub map means no link-only member this read.
    raw = [];
  }
  let isMember = () => false;
  try {
    const pool = require('./machine-pool').getMachinePool();
    if (pool && typeof pool.isMember === 'function') isMember = (id) => pool.isMember(id) === true;
  } catch {
    // REPORT via the false predicate: an unavailable pool means no link-only member is enumerable.
    isMember = () => false;
  }
  let registryIds = new Set();
  try {
    registryIds = new Set((require('./remote-machine-catalog').machineRows() || [])
      .map((row) => String((row && row.instanceId) || '')));
  } catch {
    // REPORT via the empty set: an unreadable registry means every live member stands alone.
    registryIds = new Set();
  }
  return liveMemberRows(raw, { selfId: productionLocalIdentity().instanceId, registryIds, isMember });
}

/**
 * Dial ONE `via:'hub_link'` member for ONE fleet route over the hub control link — the
 * same `hub-bridge-box.call` lane lib/session-context-locator.js `productionRelayForward` takes for its
 * own link members, carrying the fleet op `FLEET_LIST_OP` (`{route, query}`; registered READ-ONLY by
 * lib/fleet-session-list-routes.js). The answer is normalized to the `{ok, status, text}` |
 * `{ok:false, code, error}` shape `parseListLeg` already reads, so a link leg lands in the same
 * per-machine status vocabulary as every other leg. Never throws.
 */
function productionFleetRelayForward(request) {
  const machine = request && request.machine;
  const instanceId = String((machine && machine.instanceId) || '');
  return require('./hub-bridge-box').call({
    op: FLEET_LIST_OP,
    machine: instanceId,
    args: { route: textOf(request && request.route), query: textOf(request && request.search) },
    deadlineMs: Number(request && request.deadlineMs) > 0 ? Number(request.deadlineMs) : undefined,
  }).then((answer) => {
    if (answer && answer.ok === true) {
      const result = answer.result && typeof answer.result === 'object' ? answer.result : {};
      return { ok: true, status: Number(result.status) || 0, text: textOf(result.text) };
    }
    const error = (answer && answer.error) || {};
    return {
      ok: false,
      code: textOf(error.code) || 'machine_unreachable',
      error: textOf(error.message) || textOf(error.code) || 'hub link failed',
    };
  });
}

/**
 * Wrap a raw member `forward` so each dial revalidates — it asks the
 * member with the ETag it last saw for this exact `(machine, path pathname, path search)` and folds a
 * 304 back into the held 200, so an unchanged list moves no body. `ifNoneMatch`/`etag` are
 * lib/remote-machine-proxy.js's own (`forwardMachineHttp` already supports the validator).
 * Exported so a unit test drives the EXACT production wiring with no network.
 *
 * @param {(request:object)=>Promise<object>} rawForward  the un-cached dial
 * @param {ReturnType<typeof createRevalidatingCache>} cache
 * @param {number} deadline  the fan-out's resolved member budget, for this machine
 */
function createRevalidatingForward(rawForward, cache, deadline) {
  return (request) => {
    const machine = request && request.machine;
    const cacheKey = cache.key(machine && machine.instanceId, 'GET', request && request.pathname, request && request.search);
    const validator = cache.validatorFor(cacheKey);
    return Promise.resolve()
      .then(() => rawForward({
        ...request,
        method: 'GET',
        purpose: 'fleet-list',
        ...(validator ? { ifNoneMatch: validator } : {}),
        deps: { timeoutMs: memberDeadlineMs(deadline, machine && machine.instanceId) },
      }))
      .then((response) => cache.settle(cacheKey, response));
  };
}

/** Every dependency of a fleet request, injectable so a unit test never touches the network or a DB. */
function resolveFleetDeps(deps = {}) {
  const deadline = Number(deps.deadlineMs) > 0 ? Number(deps.deadlineMs) : FLEET_LIST_MEMBER_DEADLINE_MS;
  const machineRows = deps.machineRows || (() => directRows(require('./remote-machine-catalog').machineRows()));
  return {
    // Production rows through `directRows` (see lib/session-context-locator.js resolveDeps); an
    // injected `machineRows` keeps its behaviour byte for byte.
    machineRows,
    // The demand probe's CANDIDATE read is the SAME registry read the fan-out uses — one
    // source of truth for "which rows exist", so a row can never be probed as one shape and dialled as
    // another. Injected separately (the contract's `d.rows`) so a test can differ the two.
    rows: deps.rows || machineRows,
    localIdentity: deps.localIdentity || productionLocalIdentity,
    // This hub's own id + lineage — a box row owned by one of these is a copy of OUR session.
    localOwnerIds: deps.localOwnerIds || (() => {
      const identity = require('./instance-identity-access').getInstanceIdentity({ required: false });
      return new Set([...(identity && identity.lineage ? identity.lineage : [])]);
    }),
    // Relay-traffic: the production forward revalidates through the module cache.
    forward: deps.forward || createRevalidatingForward(
      (request) => require('./remote-machine-proxy').forwardMachineHttp(request),
      fleetListCache,
      deadline,
    ),
    // The signed peer lane, for a member row that pins a `peer.memberKey`. Required
    // lazily for the same reason `forward` is: only a fan-out that actually dials a peer-keyed member
    // pays for it, and the module graph stays flat (lib/hub-bridge-peer.js reaches neither this file
    // nor lib/fleet-session-list-routes.js — dependency-lint `cycles: 0`).
    peerCall: deps.peerCall || ((call) => require('./hub-bridge-peer').peerCall(call)),
    // The live hub-link members the fan-out also dials (unioned into the
    // registry rows by `otherMembers`) and the lane they are dialled over — the same `hub-bridge-box.call`
    // relay lib/session-context-locator.js `productionRelayForward` takes. Lazy-required for the same
    // reason `forward`/`peerCall` are: only a fan-out with a link member pays for it.
    liveMembers: deps.liveMembers || productionLiveMembers,
    relayForward: deps.relayForward || productionFleetRelayForward,
    setTimeoutFn: deps.setTimeoutFn || ((fn, ms) => setTimeout(fn, ms)),
    clearTimeoutFn: deps.clearTimeoutFn || ((timer) => clearTimeout(timer)),
    deadlineMs: deadline,
    env: deps.env || process.env,
    lastGood: deps.lastGood || defaultLastGood,
    now: deps.now || (() => Date.now()),
    // The demand probe, its candidate rows, this node's ambient session scope and its
    // fault sink. All four default to the production wiring; `probe: null` (nothing registered) makes
    // the demand probe a no-op, so every earlier caller — including every pure unit test — keeps
    // today's behaviour byte for byte.
    probe: deps.probe === undefined ? defaultProbe() : deps.probe,
    sessionScopeIds: deps.sessionScopeIds || defaultSessionScopeIds(),
    demandProbe: deps.demandProbe || demandProbeModule.demandProbe,
    report: deps.report || ((what, error) => console.warn(
      `[fleet-session-lists] demand probe ${what}: ${(error && error.message) || error}`,
    )),
    // OPT-IN, so a caller that passes no program deps (every pure test) keeps today's
    // rows byte for byte. `{}` means "use the production program store"; `{db}`/`{dbModule}` names
    // one. See lib/program/payload-program.js.
    programDeps: deps.programDeps,
    // The REPLICA leg of a
    // fleet search — a box that did not answer live is found in the coordinator's read-only replica of
    // its DB instead (lib/box-replica-sessions.js). `null` (the flag off, or nothing injected and
    // MEMDA_BOX_DB_REPLICA=0) means no replica rows, today's behaviour byte for byte. Kept as a
    // `(query, limit) => Promise<{boxes}>` seam so a unit test injects rows with no DB and no worker.
    replicaSearch: deps.replicaSearch === undefined
      ? (replicaSearchEnabled() ? (query, limit) => defaultReplicaSearch(query, limit, deps.getDb) : null)
      : deps.replicaSearch,
    // The coordinator core handle for the replica leg. This file has no db require — verified,
    // and it must stay that way (the db module is a test-reach hub). When a caller injects `getDb`
    // it is used; otherwise the call passes undefined and lib/box-replica-sessions.js `_coreDb` falls
    // back to the SHARED getter installed once at boot by
    // `api/pool-replica-sessions.register({ getDb })` (server/init/13.js), so the production fleet
    // leg reads the real ledger.
    getDb: deps.getDb,
  };
}

/** The `MEMDA_BOX_DB_REPLICA !== '0'` gate, through the one flag parser (lib/env-flags.js). */
function replicaSearchEnabled() {
  try {
    return require('./box-identity').boxDbReplicaEnabled();
  } catch {
    return true; // expected: no flag module in this tree ⇒ the default-ON polarity
  }
}

/** The production replica search — enumerate the coordinator's replicas, then read them on the
 * dedicated worker (lib/box-replica-sessions.js). Never throws: a fault is `{ boxes: [] }`. The core
 * handle is `deps.getDb` when injected, else lib/box-replica-sessions.js's shared getter (installed
 * at boot by the route registration). */
function defaultReplicaSearch(query, limit, getDb) {
  return require('./box-replica-sessions').searchLiveReplicaSessions({ query, limit, getDb });
}

/** Only an unfiltered list (`/api/recent-sessions`, `/api/conversations`) is cache-eligible. */
function isUnfiltered(spec, url) {
  if (typeof spec.unfiltered !== 'function') return false;
  try {
    return spec.unfiltered(url) === true;
  } catch {
    /* expected: a spec that cannot evaluate its own filter predicate is simply not cache-eligible */
    return false;
  }
}

function limitOf(spec, url) {
  if (typeof spec.limitOf === 'function') {
    const n = Number(spec.limitOf(url));
    if (Number.isFinite(n) && n >= 0) return Math.trunc(n);
  }
  return 0;
}

/**
 * Turn the fan-out's per-member answers into ONE deduped row list plus the
 * per-member status entries of the `machines` envelope. Shared by the route flow (`runFleetUnguarded`)
 * and the function-level `searchFleet` so the two can never drift — a member is dialled only
 * when `isDialable`, an undialled one is `skipped`, and only a `cacheable` route writes/reads the
 * last good copy.
 *
 * @param {{members:object[], fanout:{lists:object[],statuses:Map,counts:Map}, localRows:object[],
 *          rowId:Function, ours:Set<string>, cacheable:boolean, route:string, limit:number, d:object}} input
 * @returns {{rows:object[], entries:object[]}} `rows` = the deduped union (local rows first),
 *   `entries` = one `{machine_id, machine_name, status, count, as_of?}` per member, in the order
 *   `machineRows()` returned them (the caller prepends this machine's own `ok` entry).
 */
function mergeMemberLists({ members, fanout, localRows, rowId, ours, cacheable, route, limit, d, replica }) {
  const lists = [];
  const entries = [];
  // Replica rows are appended AFTER the live member lists, so `dedupeFleetRows`' local-first,
  // live-before-replica order makes a live row win for the same session id. A box already named by a
  // live entry is re-labelled in place (status `replica`) rather than given a second machine entry.
  const replicaEntries = Array.isArray(replica && replica.boxes) ? replica.boxes : [];
  for (const row of members) {
    const id = textOf(row.instanceId);
    const name = machineLabel(row);
    if (!dialableMember(row)) {
      // Never dialled (disabled/unreachable, and no live link) is `skipped`, exactly like the context
      // probe's `searched` — the cache covers it with the stale copy when one is held.
      const entry = fillFromLastGood(d, cacheable, route, id, name, limit, 'skipped', 0, lists);
      // A truly skipped entry names its reason; a last-good `stale` entry is its own reason.
      if (entry.status === 'skipped') Object.assign(entry, skipReasonOf(row));
      entries.push(entry);
      continue;
    }
    const status = fanout.statuses.get(row.instanceId) || 'timeout';
    const count = fanout.counts.get(row.instanceId) || 0;
    if (status === 'ok') {
      const answered = fanout.lists.find((entry) => entry.machine_id === id);
      const rows = answered ? answered.rows : [];
      if (cacheable) d.lastGood.set(lastGoodKey(route, id, limit), rows);
      lists.push({
        machine_id: id,
        machine_name: name,
        owner: false,
        rows,
        body: answered ? answered.body : undefined,
      });
      // A member reached over the hub control link is named `via:'hub_link'`, the
      // same marker lib/session-context-locator.js uses, so a caller can tell the lane apart.
      entries.push({ machine_id: id, machine_name: name, status, count, ...(dialedOverLink(row) ? { via: 'hub_link' } : {}) });
      continue;
    }
    entries.push(fillFromLastGood(d, cacheable, route, id, name, limit, status, count, lists));
  }
  // One list + one entry per box that answered only in its replica.
  for (const box of replicaEntries) {
    const id = textOf(box && box.box_uuid);
    const name = textOf(box && box.box_name);
    const rows = Array.isArray(box && box.rows) ? box.rows : [];
    if (!rows.length) continue;
    lists.push({ machine_id: id, machine_name: name, owner: false, rows, replica: true, as_of: box.as_of });
    const existing = entries.find((entry) => entry.machine_id === id || (name && entry.machine_name === name));
    const entry = { machine_id: id, machine_name: name, status: 'replica', count: rows.length, as_of: box.as_of };
    if (existing) Object.assign(existing, entry);
    else entries.push(entry);
  }
  return { rows: dedupeFleetRows(localRows, lists, rowId, ours), entries };
}

/**
 * The fleet request itself: the local leg and the fan-out run CONCURRENTLY (the local leg is
 * never cut by the member deadline), then either the local answer is re-emitted verbatim (not 2xx,
 * not JSON, or no rows array to merge into) or the merged envelope is written with the local
 * leg's status.
 */
async function runFleet(route, local, spec, deps, req, res, url) {
  try {
    return await runFleetUnguarded(route, local, spec, deps, req, res, url);
  } catch (error) {
    // REPORT: the local handler threw before answering. Answer 500 like any route error rather
    // than leaving the request open or rejecting into the router.
    console.warn(`[fleet-session-lists] ${route} local leg failed: ${(error && error.message) || error}`);
    if (!res.headersSent) writeJson(res, 500, { error: 'fleet_local_failed' });
    return undefined;
  }
}

async function runFleetUnguarded(route, local, spec, deps, req, res, url) {
  const d = resolveFleetDeps(deps);
  const self = d.localIdentity();
  const limit = limitOf(spec, url);
  // The local leg starts FIRST — it is never cut by a member deadline — then the
  // ONE demand probe runs and the member list is read only AFTER it, because the fan-out must see the
  // rows the probe just refreshed (health, url and LAN pin), never a list captured before it. The
  // local leg carries its own handler meanwhile, so it can never reject unobserved while we await.
  const capturedLeg = captureLocal(local, req, url);
  capturedLeg.catch(() => { /* expected: the rejection is re-read below by Promise.all — see runFleet */ });
  await d.demandProbe(d);
  const members = otherMembers({ localIdentity: d.localIdentity, machineRows: d.machineRows, liveMembers: d.liveMembers }, '');
  const [captured, fanout] = await Promise.all([
    capturedLeg,
    fanOutMembers(members.filter(dialableMember), {
      route,
      pathname: url.pathname,
      search: forwardSearchFor(url),
      parse: (result) => parseListLeg(result, spec),
    }, {
      forward: d.forward,
      // The per-member lane — the signed peer lane for a member that pins a peer key, today's
      // pool-header HTTP for every other one.
      legFor: (machine) => (legRequest) => forwardFleetLeg(route, legRequest, d, self),
      setTimeoutFn: d.setTimeoutFn,
      clearTimeoutFn: d.clearTimeoutFn,
      deadlineMs: d.deadlineMs,
    }),
  ]);

  const ok = Number(captured.status) >= 200 && Number(captured.status) < 300;
  const localRows = captured.json == null ? null : (spec.rowsKey ? captured.json[spec.rowsKey] : captured.json);
  if (!ok || captured.json == null || !Array.isArray(localRows)) {
    writeVerbatim(res, captured);
    return undefined;
  }

  const cacheable = spec.lastGood === true && isUnfiltered(spec, url);
  // An entry whose machine left the registry is dropped on every fleet call.
  d.lastGood.prune(new Set(members.map((row) => textOf(row.instanceId))));

  const ours = new Set(d.localOwnerIds());
  if (self && self.instanceId) ours.add(textOf(self.instanceId));
  const { rows: merged, entries: memberEntries } = mergeMemberLists({
    members,
    fanout,
    localRows,
    rowId: spec.rowId,
    ours,
    cacheable,
    route,
    limit,
    d,
  });

  const select = typeof spec.select === 'function' ? spec.select : ((rows) => rows);
  const rows = select(merged, { limit, url });
  // A fleet list's rows carry the same `program` value a local row does. A box's rows
  // Keep the program that box delivered — they are NOT looked up in this host's
  // membership table, which knows only local programs. ONE membership read for the whole list.
  if (d.programDeps) annotateProgramRows(rows, d.programDeps);
  const machines = [{
    machine_id: textOf(self.instanceId),
    machine_name: textOf(self.displayName),
    status: 'ok',
    count: localRows.length,
  }, ...memberEntries];

  const body = spec.rowsKey ? { ...captured.json, [spec.rowsKey]: rows } : { [spec.fleetRowsKey]: rows };
  body.machines = machines;
  body.partial = machines.some((entry) => entry.status !== 'ok');
  if (spec.rowsKey && Object.prototype.hasOwnProperty.call(captured.json, 'total')) body.total = rows.length;
  writeJson(res, captured.status, body);
  return undefined;
}

/**
 * A member that did not answer `ok` contributes its last good rows with `stale: true` on every
 * row and reports status `stale` + `as_of`; with no entry (or a non-cacheable route) the member is
 * named with its own failure status and contributes nothing.
 */
function fillFromLastGood(d, cacheable, route, id, name, limit, status, count, lists) {
  if (cacheable) {
    const entry = d.lastGood.get(lastGoodKey(route, id, limit));
    if (entry) {
      lists.push({
        machine_id: id,
        machine_name: name,
        owner: false,
        rows: entry.rows.map((row) => ({ ...row, stale: true })),
      });
      return {
        machine_id: id, machine_name: name, status: 'stale', count: entry.rows.length, as_of: entry.at,
      };
    }
  }
  return { machine_id: id, machine_name: name, status, count };
}

/**
 * The replica leg of a fleet search. A box whose live leg answered `ok`
 * keeps its live rows; every OTHER box with a replica (failed / timed out / offline) is read from that
 * replica, labelled with its name and `as_of`. Returns `{ boxes }` for `mergeMemberLists`, or `null`
 * when there is nothing to add (flag off, no replica, or a read fault — never a failed fleet search).
 */
async function collectReplicaBoxes(d, members, fanout, query, limit) {
  if (typeof d.replicaSearch !== 'function') return null;
  const liveOk = new Set();
  for (const row of members) {
    if (fanout.statuses.get(row.instanceId) !== 'ok') continue;
    const id = textOf(row.instanceId);
    const name = machineLabel(row);
    if (id) liveOk.add(id);
    if (name) liveOk.add(name.toLowerCase());
  }
  let result;
  let deadline = null;
  try {
    // Bound the leg — a replica read that overruns REPLICA_SEARCH_DEADLINE_MS contributes
    // nothing (its worker call carries its own timeout too), so a fleet search never waits on a
    // slow/huge replica. The timer is CLEARED on settle (win or lose), so a fleet search leaks none.
    const expiry = new Promise((resolve) => {
      deadline = d.setTimeoutFn(() => resolve(null), REPLICA_SEARCH_DEADLINE_MS);
      if (deadline && typeof deadline.unref === 'function') deadline.unref();
    });
    try {
      result = await Promise.race([Promise.resolve(d.replicaSearch(textOf(query), limit)), expiry]);
    } finally {
      if (deadline) { try { d.clearTimeoutFn(deadline); } catch { /* expected: an already-cleared deadline needs no second clear */ } }
    }
  } catch {
    return null; // expected: a dead replica worker is no replica legs, never a failed fleet search
  }
  const boxes = Array.isArray(result && result.boxes) ? result.boxes : [];
  const kept = boxes.filter((box) => {
    const id = textOf(box && box.box_uuid);
    const name = textOf(box && box.box_name).toLowerCase();
    return !(id && liveOk.has(id)) && !(name && liveOk.has(name));
  });
  return kept.length ? { boxes: kept } : null;
}

/**
 * The FUNCTION-LEVEL fleet search, for the one fleet caller that is not a ServerResponse
 * route — the standup deep search (`server.js` `apiStandupSearch`), which calls a search function
 * and serialises the object itself. It runs `localSearch(query, options)` (today's
 * `buildSessionSearchResponse` shape `{ results, total?, sources, … }`) CONCURRENTLY with the same
 * fan-out the route flow uses (the local leg is never cut by the member deadline).
 *
 * The forwarded leg is `GET /api/sessions/search?q=<query>&limit=<options.limit>&owner=self` — NO
 * `scope`, so a box answers its own top-N and never fans out again. The merged rows are
 * deduped by the search spec's `rowId` (a box's copy of one of OUR sessions is dropped),
 * ordered by the search spec's own `select` (`SessionSearchUtils.compareSearchHits`) and
 * sliced to the search spec's own clamp — so a merged fleet order equals single-DB order by
 * construction.
 *
 * @param {(query:string, options:object) => Promise<object>} localSearch  today's search function
 * @param {string} query
 * @param {{limit?:number}} [options]  passed through to `localSearch` untouched
 * @param {object} [deps]  `resolveFleetDeps` keys (machineRows, localIdentity, forward, timers,
 *                         deadlineMs, env, localOwnerIds, …) plus `spec` — the search route's spec
 *                         (defaults to the one lib/fleet-session-list-routes.js registers in
 *                         FLEET_LIST_ROUTES; read from the map because requiring that module here
 *                         would form a lib cycle).
 * @returns {Promise<object>} `{ ...localResult, results, machines, partial, total? }` — `total`
 *   only when the local result carried one. NEVER stale-if-error (search is never cached) and
 *   NO cache write. The pool kill switch (or a missing spec) returns `localSearch(query, options)`
 *   untouched; a `localSearch` rejection PROPAGATES (the standup adapter owns the `degraded`
 *   contract).
 */
async function searchFleet(localSearch, query, options = {}, deps = {}) {
  const d = resolveFleetDeps(deps);
  const spec = deps.spec || FLEET_LIST_ROUTES[SESSION_SEARCH_ROUTE];
  if (!poolEnabled(d.env) || !spec) return localSearch(query, options);

  const params = new URLSearchParams();
  params.set('q', textOf(query));
  if (options.limit != null) params.set('limit', String(options.limit));
  params.set('owner', 'self');
  const search = `?${params.toString()}`;
  const legUrl = new URL(`${SESSION_SEARCH_PATHNAME}${search}`, 'http://base.invalid');
  // The limit is the search spec's own clamp, applied to the caller's `limit` (default 50).
  const limit = limitOf(spec, legUrl);

  const self = d.localIdentity();
  const ours = new Set(d.localOwnerIds());
  if (self && self.instanceId) ours.add(textOf(self.instanceId));

  // Identical rule to the route flow — the local search starts first, the ONE
  // demand probe settles, and only THEN is the member list read, so the fan-out dials the health and
  // the LAN pin the probe just wrote. The early handler keeps a rejecting local search from surfacing
  // as an unhandled rejection while the probe is in flight; `Promise.all` below still propagates it.
  const localLeg = localSearch(query, options);
  localLeg.catch(() => { /* expected: the rejection is re-read below by Promise.all — the adapter owns it */ });
  await d.demandProbe(d);
  const members = otherMembers({ localIdentity: d.localIdentity, machineRows: d.machineRows, liveMembers: d.liveMembers }, '');

  const [localResult, fanout] = await Promise.all([
    localLeg,
    fanOutMembers(members.filter(dialableMember), {
      route: SESSION_SEARCH_ROUTE,
      pathname: SESSION_SEARCH_PATHNAME,
      search,
      parse: (result) => parseListLeg(result, spec),
    }, {
      forward: d.forward,
      legFor: (machine) => (legRequest) => forwardFleetLeg(SESSION_SEARCH_ROUTE, legRequest, d, self),
      setTimeoutFn: d.setTimeoutFn,
      clearTimeoutFn: d.clearTimeoutFn,
      deadlineMs: d.deadlineMs,
    }),
  ]);

  const localRows = localResult && Array.isArray(localResult.results) ? localResult.results : [];
  // A box that did NOT answer live is found in the coordinator's replica of its
  // DB instead. `replica.boxes` carries that box's rows labelled with its name and `as_of`; the merge
  // below appends them after the live legs, so a live row wins for the same session id.
  const replica = await collectReplicaBoxes(d, members, fanout, query, limit);
  const { rows: merged, entries } = mergeMemberLists({
    members,
    fanout,
    localRows,
    rowId: spec.rowId,
    ours,
    // A search hit list is query-keyed with a low hit rate — never read from, never written to,
    // the last-good store.
    cacheable: false,
    route: SESSION_SEARCH_ROUTE,
    limit,
    d,
    replica,
  });

  const select = typeof spec.select === 'function' ? spec.select : ((rows) => rows);
  const results = select(merged, { limit, url: legUrl });
  const machines = [{
    machine_id: textOf(self.instanceId),
    machine_name: textOf(self.displayName),
    status: 'ok',
    count: localRows.length,
  }, ...entries];

  const body = { ...localResult, results, machines, partial: machines.some((entry) => entry.status !== 'ok') };
  if (localResult && Object.prototype.hasOwnProperty.call(localResult, 'total')) body.total = results.length;
  return body;
}

/**
 * The route wrapper. `!isFleetRequest` returns `local(req, res, url)` UNCHANGED (the same
 * return value — every non-fleet caller keeps today's behaviour byte for byte).
 *
 * @param {string} route  `'GET /api/recent-sessions'` etc. — the key of FLEET_LIST_ROUTES
 * @param {(req:any, res:any, url:URL) => any} local  today's handler, untouched
 * @param {object} spec see the module docblock typedef
 * @param {object} deps  machineRows, localIdentity, forward, setTimeoutFn, clearTimeoutFn,
 *                       deadlineMs, env, lastGood, now (all injectable for tests)
 * @returns {(req:any, res:any, url:URL) => any} tagged with `handler[FLEET_ROUTED] = route`
 */
function fleetRouted(route, local, spec, deps = {}) {
  // A missing or partial spec is a wiring bug (a misspelled export once made this route answer
  // `{"undefined": [...]}` with no limit and no stale copy) — refuse it where the route is built,
  // never degrade it to `{}` at request time.
  assertFleetSpec(route, spec);
  const handler = (req, res, url) => {
    const requestUrl = url || safeUrl(req);
    if (!isFleetRequest(req, requestUrl, deps.env || process.env)) {
      // A hub's forwarded leg (`X-CTM-Forwarded-By`, or a machine-routed read that
      // this machine is the target of) is answered CONDITIONALLY, so a repeat read of an unchanged
      // list is a bodiless 304. Every OTHER local caller — the browser, the picker — keeps today's
      // response byte for byte.
      if (isForwardedListRead(req)) return runConditionalMemberRead(local, spec, req, res, requestUrl);
      return local(req, res, requestUrl);
    }
    return runFleet(route, local, spec, deps, req, res, requestUrl);
  };
  handler[FLEET_ROUTED] = route;
  return handler;
}

/** Spec contract: the four functions every merge needs, and a key the merged rows go under. */
function assertFleetSpec(route, spec) {
  const missing = [];
  if (!spec || typeof spec !== 'object') missing.push('spec');
  else {
    for (const fn of ['rowId', 'select', 'limitOf']) if (typeof spec[fn] !== 'function') missing.push(fn);
    if (spec.lastGood === true && typeof spec.unfiltered !== 'function') missing.push('unfiltered');
    if (!spec.rowsKey && !spec.fleetRowsKey) missing.push('rowsKey|fleetRowsKey');
  }
  if (missing.length) throw new TypeError(`fleetRouted(${route}): incomplete spec (${missing.join(', ')})`);
}

function safeUrl(req) {
  try {
    return new URL((req && req.url) || '/', 'http://localhost');
  } catch {
    /* expected: an unparseable req.url can only fall back to a root URL, never throw into the route */
    return new URL('/', 'http://localhost');
  }
}

module.exports = {
  FLEET_LIST_MEMBER_DEADLINE_MS,
  FLEET_LIST_MEMBER_BUDGET,
  memberDeadlineMs,
  fanoutDeadlineMs,
  FLEET_SCOPE_PARAM,
  FLEET_STATUSES,
  FLEET_ROUTED,
  FLEET_LIST_ROUTES,
  FLEET_LIST_OP,
  SESSION_SEARCH_ROUTE,
  // The demand probe's two constants and its ONE coalesced entry point, re-exported
  // so the fleet module is the single name a caller (or a test) reads them from.
  FLEET_DEMAND_PROBE_MS: demandProbeModule.FLEET_DEMAND_PROBE_MS,
  FLEET_DEMAND_PROBE_DIAL_MS: demandProbeModule.FLEET_DEMAND_PROBE_DIAL_MS,
  FLEET_DEMAND_PROBE_MIN_GAP_MS: demandProbeModule.FLEET_DEMAND_PROBE_MIN_GAP_MS,
  MACHINE_STATS_STALE_MS: demandProbeModule.MACHINE_STATS_STALE_MS,
  demandProbe: demandProbeModule.demandProbe,
  isFleetRequest,
  forwardSearchFor,
  parseListLeg,
  fanOutMembers,
  dialableMember,
  dialedOverLink,
  productionLiveMembers,
  productionFleetRelayForward,
  peerMemberKeyOf,
  peerLegResult,
  forwardFleetLeg,
  captureLocal,
  dedupeFleetRows,
  mergeMemberLists,
  searchFleet,
  createFleetLastGood,
  fleetRouted,
  assertFleetSpec,
  // The module-level forward cache, exported so a test can reset/inspect it (and so the
  // the member-side helper is reachable from one require).
  fleetListCache,
  createRevalidatingForward,
  isForwardedListRead,
  runConditionalMemberRead,
  conditionalMemberRes,
  fleetListEtagBody,
};
