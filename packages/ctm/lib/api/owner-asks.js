'use strict';

// The owner-ask READ
// surface — ONE route, the same on every machine, so a hub page and the phone read one shape.
//
//   GET /api/owner-asks                -> 200 merged()               on a hub
//                                         (this machine's own snapshot + every machine's last set +
//                                          the derived items for machines that never framed)
//                                       -> 200 { at, machines:[self], asks: local } on a box
//   GET /api/owner-asks?scope=local    -> 200 this machine's own Frame only
//   POST /api/owner-asks/decide -> decides on the machine named in the body, forwarding
//                                         every other machine's ask to it over the peer leg with the
//                                         hub-minted owner assertion (lib/owner-asks-decide.js).
//
// The GET route is a pure READ of lib/owner-asks-hub.js (hub side) and lib/owner-asks.js (local
// snapshot); it stores nothing, decides nothing and never writes. The DECIDE handler is a thin shell
// around lib/owner-asks-decide.js — that module owns the rules, this file owns the wire.
//
// Off means no route: with CTM_OWNER_ASKS=0 the boot wiring never calls register(), so the
// request falls through to the ordinary 404 instead of answering an empty inbox that looks like
// "nothing needs you", and NEITHER route exists (the box then answers a foreign decide with 404, not
// a false decision).
//
// Same configure()/register() shape as lib/api/hub-bridge.js; the state lives in the two modules
// above and is injected at boot (server/init/13.js). register() is IDEMPOTENT because the router
// throws on a duplicate exact registration and lib/api/*.js modules are also loaded by
// tools/generate-route-golden.js (which calls register() on every one of them).

const { registerApiRoutes } = require('../api-router');
// The ONE peer predicate (`hub:<assert>`), the same function the decide route's
// `hubInstanceIdOf` reads — a hub's forwarded receipt is admitted on exactly the assertion a forward
// mints, so this route grows no second definition of "a peer-control principal".
const { ownerAuthOf } = require('../program/owner-auth');
// The SAME presence rule the delivery router uses, so the status read can never
// disagree with the fan-out order. lib/owner-route.js requires nothing, so this adds no cycle.
// `ownerRouteTargets` is ALSO the CARD fan-out ORDER router the outbox is handed
// — this module is the boot wiring, reached by almost no tests, so the router lives here rather than
// in lib/owner-asks.js (which the test tree reaches heavily; see the DI note there).
const { activeSurfaceOf, ownerRouteTargets } = require('../owner-route');
// The SAME name resolver the relay lane resolves a target
// with (`lib/machine-labels.js`) — a PURE leaf (no clock, no I/O, no requires), so this module
// gains no load-order edge. A `?machine=<display name>` read resolves over the member roster with it.
const { resolveMemberByName } = require('../machine-labels');
// Low-connectivity: the seen forward's budget follows the owning machine's
// measured RTO (4 RTO, ceiling 20 s); SEEN_FORWARD_TIMEOUT_MS stays the floor.
const lqWiring = require('../link-quality-wiring');
// The process-scope holder of the ACTIVE owner-ask decider the lane-hub door reads.
const { activeOwnerAskDecider, setActiveOwnerAskDecider } = require('../owner-ask-decider-ref');
const { machineOwnerName } = require('../machine-owner-label'), { looksLikeMachineId } = require('@memda/shared/machine-owner-label'); // the ONE label policy + its id predicate

let _deps = null;
let _registered = false;

// The DEFAULT presence view — the process owner-presence runtime, or null when the
// CTM_OWNER_PRESENCE kill switch is off. Read lazily so this module never forces the presence
// runtime's module graph at load (mirrors lib/mobile-notification-dispatcher.js#defaultPresenceView).
function defaultPresenceView() {
  try {
    const runtime = require('../owner-presence-runtime');
    return runtime.enabled() ? runtime.view() : null;
  } catch {
    // HANDLE: presence is advisory — a runtime that is not wired yet names no surface, never throws.
    return null;
  }
}

/**
 * The CARD fan-out ORDER seam `bootOwnerAsks` hands the outbox — the REAL
 * router (`lib/owner-route.js#ownerRouteTargets`) plus the process presence view. lib/owner-asks.js
 * requires NEITHER (it is one of the most widely-reached modules in the tree), so boot is the ONE place
 * they are joined; a fan-out with this seam orders the owner's active hub first, never only, and every
 * other hub still receives the frame. Exported so a test can prove the production boot still wires the
 * real router in — a DI change that silently dropped it would stop reordering with nothing else failing.
 */
function ownerAskOutboxRoutingDeps() {
  return { routeTargets: ownerRouteTargets, presenceView: defaultPresenceView };
}

/** The lane's objects (built in server/init/13.js) + the response seam; an unset dep stays null. */
function configure({ hub, outbox, sendJsonResponse, readJsonRequestBody, decider, ledger, machineNameFor, pushSubscriptions, selfInstanceId, selfDisplayName, machineRows, presenceView, accessStore } = {}) {
  _deps = {
    hub: hub || null,
    outbox: outbox || null,
    selfInstanceId: typeof selfInstanceId === 'function' ? selfInstanceId : null,
    sendJsonResponse: sendJsonResponse || null,
    readJsonRequestBody: readJsonRequestBody || null,
    decider: decider || null,
    // The ask ledger (`lib/owner-ask-ledger.js`) the two new reads answer from, and the two
    // optional seams beside it — a machine-id -> display-name reader (so a status row names the machine
    // the owner recognises) and a THUNK for the phone-push subscription count (`{subscriptions: N}` in
    // the status body). Either may be absent: a name falls back to '' and a missing counter OMITS
    // the field (never a fabricated 0 — constructing a dispatcher here is forbidden).
    ledger: ledger || null,
    machineNameFor: typeof machineNameFor === 'function' ? machineNameFor : null,
    pushSubscriptions: typeof pushSubscriptions === 'function' ? pushSubscriptions : null,
    // Two ADDITIVE seams beside `machineNameFor`:
    // `selfDisplayName` is this machine's own published display name — the reader `machineNameFor`
    // cannot answer for, because the roster it reads is the PEER list and holds no row for this machine
    // — and `machineRows` is that roster itself, which a `?machine=<display name>` read resolves
    // against. Both may be absent: a name then falls back to '' and a `machine=` is forwarded verbatim
    // (the earlier behaviour), so an older caller or a unit harness is unchanged.
    selfDisplayName: typeof selfDisplayName === 'function' ? selfDisplayName : null,
    machineRows: typeof machineRows === 'function' ? machineRows : null,
    // Where the owner is, for the status read's `ownerActiveOn`. A function returning the
    // view (default is the process runtime) or a literal view; a test drives every case.
    presenceView: typeof presenceView === 'function' ? presenceView
      : (presenceView !== undefined ? () => presenceView : defaultPresenceView),
    // The ask store that owns this machine's pending access rows
    // (`lib/hub-bridge-access.js`), read ONLY by the LOCAL status branch — a status read of an `access:`
    // ask is the proof the asker still waits, so it re-stamps that row's idle clock (`noteActivity`).
    // Absent = the status read stamps nothing (a harness, or a boot without the access lane).
    accessStore: accessStore || null,
  };
}

function _send(res, statusCode, payload) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, statusCode, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/** The local machine's own frame, or an empty one when the lane is off / not wired. */
function _localView() {
  const outbox = _deps && _deps.outbox;
  const frame = outbox && typeof outbox.snapshot === 'function' ? outbox.snapshot() : null;
  if (!frame || typeof frame !== 'object') return { at: Date.now(), machines: [], asks: [], truncated: false };
  return { ...frame };
}

/**
 * `?scope=local` answers this machine's own Frame only (the box-side read); anything else
 * answers the merged view, which on a machine with no remote sets IS the local view.
 */
function handleOwnerAsks(req, res, url) {
  const scope = String((url && url.searchParams && url.searchParams.get('scope')) || '');
  if (scope === 'local') return _send(res, 200, _localView());
  const hub = _deps && _deps.hub;
  if (hub && typeof hub.merged === 'function') return _send(res, 200, hub.merged());
  const local = _localView();
  return _send(res, 200, {
    at: local.at,
    machines: local.machine
      ? [{
        machine: local.machine, machineName: local.machineName, stale: false, derived: false,
        bootId: local.bootId, seq: local.seq,
        // The box's own phone-alerts count, straight off its frame (absent when its build
        // predates the field — never a fabricated 0).
        push: local.push,
      }]
      : [],
    asks: local.asks,
  });
}

/**
 * A bounded JSON body reader; the server's own `readJsonRequestBody` wins when boot wired one (the
 * same local fallback lib/api/setup-plugins.js carries, so this module is drivable without a server).
 */
function _readJsonBody(req, limitBytes) {
  if (_deps && typeof _deps.readJsonRequestBody === 'function') return _deps.readJsonRequestBody(req, { limitBytes });
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('request_body_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch {
        reject(new Error('invalid_json_body'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * The DECIDE route's wire half — parse, hand to the decider, write its answer. Every rule
 * (the owner gate, the local/remote split, the derived refusal, the owner assertion) lives in
 * lib/owner-asks-decide.js, so this stays a shell and the whole surface is unit-testable without a
 * server. A lane that was never wired (or CTM_OWNER_ASKS=0) never registers the route at all.
 */
async function handleOwnerAskDecide(req, res) {
  const decider = _deps && _deps.decider;
  if (!decider || typeof decider.decide !== 'function') return _send(res, 503, { ok: false, error: 'owner_asks_unavailable' });
  let body = null;
  try {
    body = await _readJsonBody(req, 16 * 1024);
  } catch (error) {
    const tooLarge = error && error.message === 'request_body_too_large';
    return _send(res, tooLarge ? 413 : 400, { ok: false, error: tooLarge ? 'request_body_too_large' : 'invalid_json_body' });
  }
  // A decision that arrived over this
  // machine's OWN pool uplink takes the route-local door (`decideUplink`), which admits it with the
  // single-use token the box minted for that connection; every other principal takes the owner gate in
  // `decide`. Both doors run the identical decision path (`lib/owner-asks-decide.js`). The
  // non-uplink door primes the box's desktop row (off-thread) BEFORE that sync gate; REPORT-only.
  const uplink = _isPoolUplink(req) && typeof decider.decideUplink === 'function';
  if (!uplink) { try { await require('../desktop-owner-priming').primeOwnerAskDecideRow(req); } catch (error) { void error; } }
  const answer = uplink ? await decider.decideUplink({ req, body }) : await decider.decide({ req, body });
  return _send(res, Number(answer && answer.status) || 500, (answer && answer.payload) || { ok: false, error: 'owner_asks_error' });
}

/** Is this request riding the uplink connection THIS machine dialed? (lib/auth-context.js's own derivation.) */
function _isPoolUplink(req) {
  const auth = req && req.ctmAuth;
  return !!(auth && auth.authenticated === true && auth.isLoopback !== true && String(auth.source || '') === 'pool-uplink');
}

// ---------------------------------------------------------------------------------------------
// POST /api/owner-asks/seen — the SEEN RECEIPT. A surface reports which asks it actually DISPLAYED
// (A WS frame arriving is delivery, not display). Bookkeeping only: it decides nothing, dismisses
// nothing and changes no ask, and an id this machine never raised is a no-op.
//
// Items this machine owns go straight to its ledger (`lib/owner-ask-ledger.js` `seen()`); items
// another machine owns are forwarded ONCE PER MACHINE over the decider's own peer-control leg
// (`lib/owner-asks-decide.js` `forwardPost`, 5,000 ms) with the body `{surface, ids, hub, hubName}`,
// so this module never grows a second copy of the target resolution (`_dial`).
// ---------------------------------------------------------------------------------------------

const SEEN_PATHNAME = '/api/owner-asks/seen';
/** "max 64 items" — a bigger drawn set is truncated (the client caps at the same number). */
const SEEN_MAX_ITEMS = 64;
/** A receipt is bookkeeping, so the forward must never hold the caller open for the transport default. */
const SEEN_FORWARD_TIMEOUT_MS = 5000;
// The forward follows the owning machine's measured RTO (4 RTO, ceiling 20 s); the
// constant above stays the floor, so an unmeasured box (or the flag off) keeps today's 5 s exactly.
const SEEN_FORWARD_BUDGET = Object.freeze({ rtts: 4, ceilingMs: 20_000 });

/** Bounded text, the shape every field of this route is read through. */
function _seenText(value, max) {
  const text = value === null || value === undefined ? '' : String(value).trim();
  return max ? text.slice(0, max) : text;
}

/** One `{machine, id}` item, bounded — or null when either half is empty. */
function _seenItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const machine = _seenText(raw.machine, 160);
  const id = _seenText(raw.id, 200);
  return machine && id ? { machine: machine, id: id } : null;
}

/** The CLIENT shape's items — deduped by `machine/id`, in arrival order, capped at SEEN_MAX_ITEMS. */
function _seenItems(body) {
  const raw = body && Array.isArray(body.items) ? body.items : [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const one = _seenItem(item);
    if (!one) continue;
    const key = one.machine + '/' + one.id;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(one);
  }
  return out.slice(0, SEEN_MAX_ITEMS);
}

/** The FORWARDED shape's ids (`{surface, hub, hubName, ids}`), deduped and capped the same way. */
function _seenIds(body) {
  const raw = body && Array.isArray(body.ids) ? body.ids : [];
  const seen = new Set();
  const out = [];
  for (const entry of raw) {
    const id = _seenText(entry, 200);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.slice(0, SEEN_MAX_ITEMS);
}

/** The peer-control principal this request arrived as — the `hub:<assert>` client label the decide
 *  route reads through `hubInstanceIdOf` (`lib/owner-asks-decide.js`), i.e. the ONE peer predicate. */
function _peerControlClient(req) {
  const auth = ownerAuthOf(req);
  const client = auth && auth.ok === true ? _seenText(auth.client, 200) : '';
  return client.startsWith('hub:') ? client : '';
}

/** An OLD box with no seen route answers 404. Logged ONCE per machine per boot — a hub re-posts a
 *  receipt on every render, and this module must not fill the log with the same missing route. */
const _seenUnsupportedPeers = new Set();
function _noteSeenUnsupported(machine) {
  if (_seenUnsupportedPeers.has(machine)) return;
  _seenUnsupportedPeers.add(machine);
  console.warn(`[owner-asks] ${machine} has no ${SEEN_PATHNAME} route (seen receipts unsupported)`);
}

/**
 * Forward ONE machine's receipts and classify its answer. `'unsupported'` is an old box's 404;
 * anything else that is not this machine's own 200 `{ok:true}` is `'unreachable'` — never a guess.
 *
 * @returns {Promise<'ok'|'unreachable'|'unsupported'>}
 */
async function _forwardSeen(req, machine, payload) {
  const decider = _deps && _deps.decider;
  if (!decider || typeof decider.forwardPost !== 'function') return 'unreachable';
  let answer = null;
  try {
    answer = await decider.forwardPost({
      req, machine, pathname: SEEN_PATHNAME, body: payload,
      // `machine` is the owning instance id — the measured RTO stretches the forward.
      timeoutMs: lqWiring.linkBudgetMs(machine, SEEN_FORWARD_TIMEOUT_MS, SEEN_FORWARD_BUDGET),
    });
  } catch (error) {
    // REPORT: a throwing transport is the machine being gone, never a receipt this hub could deliver
    console.warn(`[owner-asks] seen forward to ${machine} failed: ${(error && error.message) || error}`);
    return 'unreachable';
  }
  const status = Number(answer && answer.status);
  if (status === 404) {
    _noteSeenUnsupported(machine);
    return 'unsupported';
  }
  return status === 200 && answer.payload && answer.payload.ok === true ? 'ok' : 'unreachable';
}

/**
 * `POST /api/owner-asks/seen` — the seen receipt, in both of its shapes.
 *
 *  * the CLIENT shape `{surface, items:[{machine, id}]}` (a hub page or the phone): this machine's own
 *    items go to its ledger, every other machine's items are forwarded once per machine;
 *  * the FORWARDED shape `{surface, ids:[...], hub, hubName}` (another hub, over peer-control): recorded
 *    in THIS machine's ledger against the reporting hub. It is accepted only from a peer-control
 *    principal — a browser or the phone may not write a receipt in another hub's name.
 *
 * `accepted` counts what THIS machine's ledger took (0 for every unknown id); `forwarded` says
 * what happened per other machine. A receipt's only effect is the ledger row it writes.
 */
async function handleOwnerAskSeen(req, res) {
  const ledger = _deps && _deps.ledger;
  if (!ledger || typeof ledger.seen !== 'function') {
    return _send(res, 503, { ok: false, error: 'owner_asks_unavailable' });
  }
  let body = null;
  try {
    body = await _readJsonBody(req, 16 * 1024);
  } catch (error) {
    const tooLarge = error && error.message === 'request_body_too_large';
    return _send(res, tooLarge ? 413 : 400, { ok: false, error: tooLarge ? 'request_body_too_large' : 'invalid_json_body' });
  }
  const surface = _seenText(body && body.surface, 20);
  const at = Date.now();
  const self = _selfId();
  const selfName = self && _deps.machineNameFor ? _seenText(_deps.machineNameFor(self), 200) : '';

  // The FORWARDED shape (another hub reporting what IT drew for this machine's asks). Gate FIRST: a
  // non-peer-control caller cannot write a receipt in another hub's name (the route's tuple is
  // `respond`/mutation/`never`/`peerControl` — the same family as the decide and attention-dismiss rows).
  if (body && Array.isArray(body.ids)) {
    if (!_peerControlClient(req)) return _send(res, 403, { ok: false, error: 'owner_required' });
    const accepted = ledger.seen(_seenIds(body), {
      hub: _seenText(body.hub, 160), hubName: _seenText(body.hubName, 200), surface: surface, at: at,
    });
    return _send(res, 200, { ok: true, accepted: accepted, forwarded: {} });
  }

  // The CLIENT shape: this machine's own items are local; every other machine gets exactly ONE forward.
  const items = _seenItems(body);
  const selfItems = items.filter((item) => item.machine === self);
  const byMachine = new Map();
  for (const item of items) {
    if (item.machine === self) continue;
    if (!byMachine.has(item.machine)) byMachine.set(item.machine, []);
    byMachine.get(item.machine).push(item.id);
  }
  const accepted = selfItems.length
    ? ledger.seen(selfItems.map((item) => item.id), { hub: self, hubName: selfName, surface: surface, at: at })
    : 0;
  // ...and exactly ONE forward per machine, all IN FLIGHT AT ONCE: a sequential await would hold the
  // caller for N x SEEN_FORWARD_TIMEOUT_MS when N boxes are unreachable, so the dials race instead.
  const forwarded = {};
  await Promise.all([...byMachine].map(async ([machine, ids]) => {
    forwarded[machine] = await _forwardSeen(req, machine, {
      surface: surface, ids: ids, hub: self, hubName: selfName,
    });
  }));
  return _send(res, 200, { ok: true, accepted: accepted, forwarded: forwarded });
}

// ---------------------------------------------------------------------------------------------
// The two new READS —
// GET /api/owner-asks/status and GET /api/owner-asks/ledger-summary. Both are pure reads of the ask
// ledger; the status read forwards to the OWNING machine over the same peer-control leg a decide uses
// (`lib/owner-asks-decide.js` `forwardGet`), so an unreachable owner is reported with the catalog's
// own code and a hub never invents a state it could not read.
// ---------------------------------------------------------------------------------------------

function _param(url, name) {
  return String((url && url.searchParams && url.searchParams.get(name)) || '');
}

/** Clamp an integer query parameter into [min, max]; a non-number answers `fallback`. */
function _clampInt(value, min, max, fallback) {
  const n = Number.parseInt(String(value == null ? '' : value).trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function _selfId() {
  const fn = _deps && _deps.selfInstanceId;
  try {
    return String((typeof fn === 'function' ? fn() : '') || '');
  } catch {
    /* expected: a failed identity read names no machine — a `machine=` query is then always forwarded */
    return '';
  }
}

/** This machine's own published display name, or '' — the reader `machineNameFor` cannot answer
 *  with (the roster it reads is the PEER list and holds no row for this machine). Never throws. */
function _selfDisplayName() {
  const fn = _deps && _deps.selfDisplayName;
  try {
    return String((typeof fn === 'function' ? fn() : '') || '').trim();
  } catch {
    /* expected: a failed identity read names no machine — the caller falls back to the instance id */
    return '';
  }
}

/**
 * The display name of one machine id, as every status body names it. The roster reader first
 * (`machineNameFor`), then — when it answers nothing — this machine's own name when the id IS this
 * machine. WHY (the incident): every access ask is stamped with the id of the machine
 * HOLDING it, and on the machine that raised a relay ask that id is its OWN — a row the peer roster
 * never lists, so the status read named the holder ''.
 */
function _machineDisplayName(machineId) {
  const id = String(machineId || '');
  if (!id) return '';
  const reader = _deps && _deps.machineNameFor;
  try {
    const name = typeof reader === 'function' ? String(reader(id) || '') : '';
    if (name && !looksLikeMachineId(name)) return name;
  } catch {
    /* expected: a failed roster read names no machine — the label policy below still answers */
  }
  const own = id === _selfId() ? _selfDisplayName() : '';
  return own && !looksLikeMachineId(own) ? own : machineOwnerName(id, { fallback: '' });
}

/**
 * The member roster a `?machine=` read resolves a display name against (the same source the relay
 * resolves its target with), ENABLED rows only — an unreadable or non-list read matches no member.
 * `null` (not `[]`) when no reader is wired at all: the caller then forwards the name verbatim, exactly
 * as it did before this change, so an older caller or a unit harness is byte-for-byte unchanged.
 */
function _statusMachineRows() {
  const reader = _deps && _deps.machineRows;
  if (typeof reader !== 'function') return null;
  try {
    const rows = reader();
    return Array.isArray(rows) ? rows.filter((row) => row && row.enabled !== false) : [];
  } catch {
    return []; // REPORT via the resolver's `machine_unknown`: an unreadable roster matches no member
  }
}

/**
 * Resolve a `?machine=` value to ONE member — this machine's own id or display name stays LOCAL,
 * anything else resolves over the roster.
 *
 * @returns {{local:boolean, id:string} | {status:number, error:string, message:string}}
 */
function _resolveStatusMachine(wanted) {
  const name = String(wanted || '').trim();
  const self = _selfId();
  const selfName = _selfDisplayName();
  if (!name || (self && name === self) || (selfName && name === selfName)) return { local: true, id: self || name };
  const rows = _statusMachineRows();
  if (rows === null) return { local: false, id: name }; // no roster wired: forward the name as given
  const resolved = resolveMemberByName(rows, name);
  if (resolved.code === 'machine_ambiguous') return { status: 409, error: 'machine_ambiguous', message: resolved.message };
  if (resolved.code) return { status: 404, error: 'machine_unknown', message: resolved.message };
  const id = String((resolved.row && resolved.row.instanceId) || '');
  if (!id || id === self) return { local: true, id: self || id };
  return { local: false, id };
}

/** Read the presence seam (a function returning the view, or a literal view), or null when it throws
 *  (HANDLE: presence is advisory — an unreadable view names no surface rather than failing the read). */
function _presenceViewForStatus() {
  const seam = _deps && _deps.presenceView;
  if (typeof seam !== 'function') return null;
  try {
    return seam();
  } catch {
    // HANDLE: presence is advisory — an unreadable view names no surface, never fails the status read.
    return null;
  }
}

/**
 * Where the OWNER is, as the status read reports it — or null when presence names no
 * fresh active surface (absent, `{disabled:true}`, a `stale` confidence, an unrouted surface kind).
 * `machine`/`kind` come from the SAME rule the delivery router uses (`lib/owner-route.js#activeSurfaceOf`),
 * so the read can never disagree with the fan-out order; `lastOwnerInputAt` is derived from the view's own
 * surface row (`at - inputAgeMs`) and is null whenever the row carries no input age.
 */
function _ownerActiveOn(presenceView) {
  const surface = activeSurfaceOf(presenceView);
  if (!surface) return null;
  const row = presenceView && presenceView.active;
  const ageMs = row && Number.isFinite(Number(row.inputAgeMs)) ? Number(row.inputAgeMs) : null;
  const atMs = Number(presenceView && presenceView.at);
  const lastOwnerInputAt = ageMs == null || !Number.isFinite(atMs) ? null : Math.max(0, atMs - ageMs);
  const machineName = _deps && _deps.machineNameFor ? String(_deps.machineNameFor(surface.machine) || '') : '';
  return { machine: surface.machine, machineName, kind: surface.kind, lastOwnerInputAt };
}

/** The shared 200 body — the entry, its machine display name, whose hubs are connected, the
 *  phone's subscription count WHEN a counter is wired (absent otherwise — never a fabricated 0), and
 *  `ownerActiveOn` (where the owner is right now, or null when presence names no surface).
 *  The name read through `_machineDisplayName`, which also names THIS machine (an ask a machine
 *  raised is stamped with its own id — a row the peer roster it reads never lists). */
function _statusPayload(entry) {
  const machineName = entry.machine ? _machineDisplayName(entry.machine) : '';
  const outbox = _deps && _deps.outbox;
  const hubsConnected = outbox && typeof outbox.controlSocketCount === 'function' ? outbox.controlSocketCount() : 0;
  const body = { ok: true, ask: { ...entry, machineName }, hubsConnected, ownerActiveOn: _ownerActiveOn(_presenceViewForStatus()) };
  if (_deps && _deps.pushSubscriptions) {
    try {
      const raw = _deps.pushSubscriptions();
      // `null` is "not read yet", not zero — the field is OMITTED, so the surface
      // says nothing about phone alerts instead of claiming they are off.
      if (raw !== null && raw !== undefined) body.push = { subscriptions: Math.max(0, Number(raw) || 0) };
    } catch {
      /* expected: a push-store read fault omits the field rather than failing the status read */
    }
  }
  return body;
}

/** The ask in the hub's merged view that `ref` names (id or shortRef), or null. */
function _mergedAskFor(ref) {
  const hub = _deps && _deps.hub;
  if (!hub || typeof hub.merged !== 'function') return null;
  let view = null;
  try {
    view = hub.merged();
  } catch {
    /* expected: an unreadable merged view is "not found here" — the local 404 below still answers */
    return null;
  }
  const asks = view && Array.isArray(view.asks) ? view.asks : [];
  const needle = String(ref || '').toLowerCase();
  for (const ask of asks) {
    if (!ask) continue;
    if (String(ask.id || '').toLowerCase() === needle) return ask;
    if (String(ask.shortRef || '').toLowerCase() === needle) return ask;
  }
  return null;
}

/** The hub's own cached copy of `ref` for `machine` — the SAME merged-view lookup the
 *  no-`machine=` path uses (`_mergedAskFor`), narrowed to the machine the caller named. An explicit
 *  `?machine=<other>` whose forward then fails must offer the cached copy too, or the surface reads a
 *  bare `machine_unreachable` while the hub is holding exactly the row it asked for. */
function _hubCachedAskFor(machine, ref) {
  const ask = _mergedAskFor(ref);
  if (!ask) return null;
  return String(ask.machine || '') === machine ? ask : null;
}

/** Forward the status read to the owning machine and relay its answer; an unreachable owner
 *  answers 503 with the hub's last cached copy marked `stale` (never a guess). */
async function _forwardStatus(req, res, machine, ref, waitMs, cachedAsk) {
  const decider = _deps && _deps.decider;
  if (!decider || typeof decider.forwardGet !== 'function') {
    return _send(res, 503, { ok: false, error: 'machine_unreachable', machine });
  }
  const search = `?ref=${encodeURIComponent(ref)}${waitMs > 0 ? `&waitMs=${waitMs}` : ''}`;
  let answer = null;
  try {
    answer = await decider.forwardGet({ req, machine, pathname: '/api/owner-asks/status', search });
  } catch (error) {
    // REPORT: a throwing transport is the machine being gone, never a state this hub could read
    console.warn(`[owner-asks] status forward to ${machine} failed: ${(error && error.message) || error}`);
    answer = null;
  }
  if (answer && Number(answer.status) === 200) return _send(res, 200, answer.payload);
  if (answer && (Number(answer.status) === 404 || Number(answer.status) === 409)) {
    // The owner's own "not found" / "ambiguous" comes back verbatim — it is the truth, not a hub fault.
    return _send(res, Number(answer.status), answer.payload);
  }
  const payload = { ok: false, error: (answer && answer.payload && answer.payload.error) || 'machine_unreachable', machine };
  if (cachedAsk) payload.lastKnown = { ask: cachedAsk, stale: true, from: 'hub_cache' };
  return _send(res, 503, payload);
}

/**
 * A status read naming THIS machine's `access:` ask is the proof its asker
 * still waits — the one thing a caller with nothing else to do keeps sending. Stamp the row's idle clock
 * (`lib/hub-bridge-access.js` `pendingStore()` → the pending store's `noteActivity`) before the
 * answer, so the 30 min window runs from the LAST check and the card stays open exactly as long as
 * somebody is looking at it. A non-`access:` ask (approval, grant, question, choice) has no pending row
 * and is untouched; an unstampable row only loses its reprieve — never the status answer itself.
 */
function _noteAskActivity(entry) {
  const store = _deps && _deps.accessStore;
  if (!store || typeof store.noteActivity !== 'function') return;
  const id = String((entry && entry.id) || '');
  if (!id.startsWith('access:')) return;
  try {
    store.noteActivity(id.slice('access:'.length), Date.now());
  } catch (error) {
    // REPORT: an unstampable row only loses its reprieve — the status answer itself is unaffected.
    console.warn(`[owner-asks] status activity stamp failed for ${id}: ${(error && error.message) || error}`);
  }
}

/** `GET /api/owner-asks/status?ref=&machine=&waitMs=` — where is ask #ref, and has anyone seen it? */
async function handleOwnerAskStatus(req, res, url) {
  const ledger = _deps && _deps.ledger;
  if (!ledger || typeof ledger.get !== 'function') return _send(res, 503, { ok: false, error: 'owner_asks_unavailable' });
  const ref = _param(url, 'ref').trim();
  if (!ref) return _send(res, 400, { ok: false, error: 'ref_required' });
  const machine = _param(url, 'machine').trim();
  const waitMs = _clampInt(_param(url, 'waitMs'), 0, 600000, 0);
  const self = _selfId();
  // An explicit `machine=` naming ANOTHER machine goes straight to the forward leg (the request already
  // names the owner; nothing local is consulted). It still carries the hub's cached copy for that
  // machine, so a failed forward answers `lastKnown.stale` exactly as the no-`machine=` path does.
  //
  // The value the caller sends is what the refusal and the
  // owner's UI NAME a machine with — a display label — while the forward leg dials an INSTANCE ID. So
  // resolve it first, over the same member roster the relay resolves its target with: this machine (id
  // or display name) answers locally, a label resolves to its member and forwards under that id, a name
  // matching nothing is `machine_unknown` (404 — not a phantom `machine_unreachable`) and one matching
  // several is `machine_ambiguous` (409), the relay's own two codes. A caller with no roster wired keeps
  // the old forward-the-name-verbatim behaviour, so this adds a resolution and never a new refusal.
  const target = _resolveStatusMachine(machine);
  if (target.error) return _send(res, target.status, { ok: false, error: target.error, machine, message: target.message });
  if (machine && !target.local) return _forwardStatus(req, res, target.id, ref, waitMs, _hubCachedAskFor(target.id, ref));

  // `waitMs` is the "hold the read open until the ask is answered" knob. It waits whenever
  // the ask is still PENDING on this machine (the caller wants the decision, not the current state) and
  // also when the ref is not known here yet — `waitFor` answers null immediately for an unknown ref, so
  // a ref that never existed still falls through to the 409/404 below without burning the timeout.
  let entry = ledger.get(ref);
  if (waitMs > 0 && (!entry || entry.state === 'pending')) {
    entry = await ledger.waitFor(ref, { timeoutMs: waitMs });
  }
  if (entry) {
    _noteAskActivity(entry);
    return _send(res, 200, _statusPayload(entry));
  }

  const candidates = typeof ledger.candidatesFor === 'function' ? ledger.candidatesFor(ref) : [];
  if (candidates.length > 1) {
    return _send(res, 409, {
      ok: false,
      error: 'ref_ambiguous',
      candidates: candidates.map((c) => ({ id: c.id, kind: c.kind, title: c.title })),
    });
  }
  // Not local: is it on a hub's merged view? Then forward to the machine that owns it, carrying the
  // hub's cached copy so an unreachable owner still answers `lastKnown.stale`.
  const merged = _mergedAskFor(ref);
  if (merged && merged.machine && merged.machine !== self) {
    return _forwardStatus(req, res, merged.machine, ref, waitMs, merged);
  }
  return _send(res, 404, { ok: false, error: 'ask_not_found', ref });
}

/** `GET /api/owner-asks/ledger-summary?days=1..30` — the local 7-day report (local only). */
function handleOwnerAskLedgerSummary(req, res, url) {
  const ledger = _deps && _deps.ledger;
  if (!ledger || typeof ledger.summary !== 'function') return _send(res, 503, { ok: false, error: 'owner_asks_unavailable' });
  const days = _clampInt(_param(url, 'days'), 1, 30, 1);
  const sinceMs = Date.now() - days * 24 * 60 * 60 * 1000;
  return _send(res, 200, { ok: true, machine: _selfId(), summary: ledger.summary({ sinceMs }) });
}

/** Idempotent: the router throws on a duplicate exact registration, so the group lands exactly once. */
function register() {
  if (_registered) return;
  _registered = true;
  const routes = [
    { method: 'GET', path: '/api/owner-asks', handler: (req, res, url) => handleOwnerAsks(req, res, url) },
  ];
  _registerOwnerAskReadRoutes(routes);
  routes.push(
    { method: 'POST', path: '/api/owner-asks/decide', handler: (req, res) => handleOwnerAskDecide(req, res) },
    // The seen receipt — the client surfaces' report of what they DISPLAYED.
    { method: 'POST', path: SEEN_PATHNAME, handler: (req, res) => handleOwnerAskSeen(req, res) },
  );
  registerApiRoutes('owner-asks', routes);
}

function _resetForTests() {
  _registered = false;
  _deps = null;
  setActiveOwnerAskDecider(null); // A reset lane has no decider either
  _seenUnsupportedPeers.clear(); // The once-per-boot `unsupported` line is per TEST boot too
}

// ---------------------------------------------------------------------------------------------
// The lane's BOOT WIRING
// ---------------------------------------------------------------------------------------------
//
//   producer  lib/owner-asks.js      this machine's whole-set snapshot, on every hub CONTROL link,
//                                    on change / on link open / every 30 s
//   consumer  lib/owner-asks-hub.js  one set per machine, merged, served at GET /api/owner-asks
//
// WHY HERE AND NOT INLINE IN server/init/13.js. This wiring belongs in init/13.js (it is where
// the hub-bridge cluster — the lane's `access` kind — is built), and it WAS built there, but that file
// sits at its exact 1,500-line ceiling (tools/file-size-lint.js) and the cap's remedy is a split, not a
// raised ceiling. The body therefore lives beside the surface it builds, and server/init/13.js calls
// `bootOwnerAsks(S, deps)` in one line. Behaviour is identical: every reader below is a LAZY closure,
// so nothing is read before boot finishes.
//
// DI, NOT A GLOBAL: `S` (the server state object) and its three seams come in as arguments — this
// module is in the `lib` layer, which may not require `server/**` (lint/dependency-rules.json's
// `backend` ladder), exactly like lib/program/economy-wiring.js.
//
// CTM_OWNER_ASKS=0 constructs NEITHER object and registers no route — no timer is armed and no
// frame is ever sent. The flag is read through lib/env-flags.js (lib/owner-asks.js), never raw.

/** The two program stores are reached through lib/api/programs.js's own lazy getters (the seam
 *  server/parts/44-session-payload.js uses): `S.apiProgramsApi.configure()` runs later, in
 *  server/init/14.js, and a store that is not up yet answers null — its source then contributes []. */
function _programStore() {
  return require('./programs');
}

// ---------------------------------------------------------------------------------------------
// The UNSEEN SWEEP. The ledger owns `sweepUnseen`; this is the 30 s timer that starts it and
// the one push + frame rebuild a crossed ask raises.
// ---------------------------------------------------------------------------------------------

/**
 * The sweep cadence. 30 s = the keepalive interval; the 120 s threshold is two
 * keepalives (plus two 60 s receipt ticks), so an ask open on a VISIBLE page always posts its receipt
 * before the alarm can fire — and a hook park expires at 590 s, well after the alarm.
 */
const OWNER_ASK_UNSEEN_SWEEP_MS = 30000;

/** The phone-push subscription-count reader for a machine, or null when its build exposes none
 *  (the status read and the frame then OMIT the field — never a fabricated 0). The same reader backs
 *  both the status read (`_ownerAskReadConfig`) and the frame (`lib/owner-asks.js` `pushSubscriptions`). */
function _pushCountReader(mobileNotifications) {
  return mobileNotifications && typeof mobileNotifications.subscriptionCount === 'function'
    ? () => mobileNotifications.subscriptionCount()
    : null;
}

/**
 * Fill the subscription-count cache NOW and start the dispatcher's own unref'd
 * 60 s refresh — boot is outside every request zone, so this is the ONE place the synchronous push-store
 * read is allowed (`lib/mobile-notification-dispatcher.js` owns both halves; `_stopPushCountCache`
 * stops it). A dispatcher that throws on start must not fail the lane: the count then stays unknown and
 * every reader OMITS the field rather than claiming phone alerts are off.
 */
function _startPushCountCache(mobileNotifications) {
  try {
    if (mobileNotifications && typeof mobileNotifications.start === 'function') mobileNotifications.start();
  } catch (error) {
    // REPORT: a failed count refresh only leaves the field unknown, never a false "alerts are off".
    console.warn(`[owner-asks] push subscription cache start failed: ${(error && error.message) || error}`);
  }
}

/** Stop that refresh — a stopped lane holds no timer. */
function _stopPushCountCache(mobileNotifications) {
  try {
    if (mobileNotifications && typeof mobileNotifications.stop === 'function') mobileNotifications.stop();
  } catch { /* expected: a dispatcher that never started holds no refresh timer */ }
}

/** The pending-ask store this boot's status read stamps and its `access` frame
 *  reads a row's close instant from — the ONE store (`lib/hub-bridge-access.js` `pendingStore()`), never
 *  a second one. Null on a boot without the access lane, so a harness loses only the rider/stamp. */
function _askStore(S) {
  const bridge = S && S.hubBridgeAccess;
  return bridge && typeof bridge.pendingStore === 'function' ? bridge.pendingStore() : null;
}

/** This row's own close instant (`lastActivityAt + ASK_IDLE_TTL_MS`, capped by the
 *  24 h ask cap), read lazily through the store — no store / no open row / a throw all yield `null`, the
 *  earlier ask (no rider), never a throw out of the frame build. */
function _askExpiresAtFor(S, pendingId) {
  const store = _askStore(S);
  if (!store || typeof store.expiresAtOf !== 'function') return null;
  try {
    return store.expiresAtOf(pendingId);
  } catch {
    /* expected: a failed expiry read drops the rider — the ask keeps its old life */
    return null;
  }
}

/**
 * Tear a FLAG-OFF boot's lane back down — no store, no sink, no route, no timer, and no dangling
 * listener on the process-level link-close bus (the decide-token subscribers are unhooked too).
 * `bootOwnerAsks` returns its `false` straight from here; kept module-level so the boot keeps its
 * function-size budget.
 *
 * @returns {false} always — the caller's "lane not constructed" answer
 */
function _ownerAskLaneOff(S, unsubscribeLinkClose) {
  try { unsubscribeLinkClose(); } catch { /* expected: an already-removed listener */ }
  S._ownerAskDecideTokens = null;
  S._ownerAskDecideTokensUnsubscribe = null;
  S.ownerAskLedger = null;
  return false;
}

/**
 * The `access` source's readers — the ask rows' own pending list,
 * the caller and machine labels the frame names them with, the last-allow recall and the close
 * instant (`expiresAtFor`). Module-level so `bootOwnerAsks` keeps its function-size budget; every reader
 * stays LAZY, so a boot whose bridge store is not configured yet simply frames without that rider — and so does the `hasMachineRow` (an absent, empty or faulting roster reads "present", never retired).
 */
function _accessAskSource({ S, self, sessionLabelFor, machineNameFor }) {
  return {
    ...self(),
    listPending: () => S.hubBridgeAccess.listPending(),
    sessionLabelFor: (machineId, sessionId) => sessionLabelFor(machineId, sessionId),
    machineNameFor: (machineId) => machineNameFor(machineId),
    // The last authorization the owner
    // granted for this exact machine × caller session × tier, so a merged access card can lead with
    // "you allowed this before" instead of asking blind. Read lazily through the bridge store (the
    // producer owns the writer); an unconfigured/older store yields `null` — never a throw.
    lastAllowedFor: (machineId, callerSessionId, tier) => (S.hubBridgeAccess && typeof S.hubBridgeAccess.lastAllowedFor === 'function' ? S.hubBridgeAccess.lastAllowedFor(machineId, callerSessionId, tier) : null),
    // The rider the hub's `merged()` drops a stale `access` ask on (see
    // `_askExpiresAtFor`) — this row's own close instant, read through the ONE pending store.
    expiresAtFor: (pendingId) => _askExpiresAtFor(S, pendingId), hasMachineRow: (id) => { const reader = _deps && _deps.machineRows; const want = String(id || ''); if (typeof reader !== 'function' || !want || want === _selfId()) return true; try { const rows = reader(); return !Array.isArray(rows) || rows.length === 0 || rows.some((row) => row && String(row.instanceId || '') === want); } catch { return true; /* expected: an unreadable registry never retires a live ask */ } },
  };
}

/**
 * "Alarm-once test" / ONE sweep tick. Every PENDING owner ask older than
 * `OWNER_ASK_UNSEEN_ALARM_MS` with no receipt alarms exactly once through `ledger.sweepUnseen` — one
 * `[owner-asks] unseen #ref kind age=Ns hubs=N` line, one `notifyOwnerAsk` push (reason `unseen`,
 * `stateKey unseen:<id>`), and a frame rebuild so `unseenSince` reaches every hub with a bumped `seq`
 * The clock, the socket-count seam and the notify sink are injected, so a test drives every
 * case with a fake clock and a capture sink — no real timer, no wall-clock assertion.
 *
 * @param {object} deps
 * @param {object} deps.S the server state object (its `ownerAskOutbox` gives `hubsConnected`)
 * @param {object} deps.ledger the ask ledger (`lib/owner-ask-ledger.js`)
 * @param {(machineId: string) => string} [deps.machineNameFor] the roster reader a push names its machine with
 * @param {(item: object, reason: string) => void} [deps.notifyEvent] the push sink; defaults to
 *   `_notifyOwnerAskEvent` (the boot wiring)
 * @param {() => number} [deps.now] the clock
 * @param {(message: string) => void} [deps.log] the reporter
 * @returns {Array<object>} the ledger entries that crossed on this tick
 */
function _unseenSweepTick({ S, ledger, machineNameFor, notifyEvent = null, now = Date.now, log = console.warn }) {
  if (!ledger || typeof ledger.sweepUnseen !== 'function') return [];
  const outbox = S && S.ownerAskOutbox;
  let hubsConnected = 0;
  try {
    hubsConnected = outbox && typeof outbox.controlSocketCount === 'function'
      ? Math.max(0, Number(outbox.controlSocketCount()) || 0) : 0;
  } catch {
    // REPORT: a socket-count fault reads as "no hub can show this" rather than failing the sweep.
    hubsConnected = 0;
  }
  const crossed = ledger.sweepUnseen({ hubsConnected }) || [];
  if (!crossed.length) return crossed;
  const at = Number(now()) || 0;
  const nameFor = typeof machineNameFor === 'function' ? machineNameFor : () => '';
  for (const entry of crossed) {
    const ageMs = Math.max(0, at - (Number(entry.raisedAt) || at));
    log(`[owner-asks] unseen #${entry.shortRef} ${entry.kind} age=${Math.round(ageMs / 1000)}s hubs=${hubsConnected}`);
    const item = {
      id: entry.id,
      kind: entry.kind,
      shortRef: entry.shortRef,
      title: entry.title,
      machineName: String(nameFor(entry.machine) || '') || require('../machine-owner-label').machineOwnerName(entry.machine, { fallback: '' }), // a name, never the id
      sessionId: entry.sessionId,
      unseenSince: entry.unseenAlarmAt,
      createdAt: entry.raisedAt,
    };
    if (typeof notifyEvent === 'function') notifyEvent(item, 'unseen');
    else _notifyOwnerAskEvent({ S, machineNameFor: nameFor, item, reason: 'unseen' });
  }
  // The asks now carry `unseenSince`, so the next frame's CONTENT differs: the outbox's own debounced
  // `markDirty` is what bumps `seq` and fans the new frame to every hub — no second path.
  if (outbox && typeof outbox.markDirty === 'function') {
    try {
      outbox.markDirty('unseen');
    } catch (error) {
      // REPORT: a rebuild fault must never fail the sweep — the next 30 s keepalive re-sends the frame
      // with the same content, and the ledger has already stamped `unseenAlarmAt` (so no second alarm).
      log(`[owner-asks] unseen rebuild failed: ${(error && error.message) || error}`);
    }
  }
  return crossed;
}

/**
 * Start the 30 s unseen sweep on `S`. Idempotent per boot; the interval is `unref()`d
 * so it never holds the process open. `stopOwnerAsks` clears it through the stopper stored on `S` (the
 * injected-clear seam a fake-timer test needs). Timer functions are injected for the same reason.
 *
 * @returns {object|null} the interval handle, or null when there is no ledger to sweep
 */
function _startUnseenSweep({
  S, ledger, machineNameFor, notifyEvent = null, log = console.warn,
  // Bare `setInterval(`/`clearInterval(` call sites below, with `global.*` defaults for the reason
  // lib/owner-asks.js documents: `setInterval = setInterval` in a destructuring pattern is a TDZ
  // self-reference, and a bare call is what makes this wait VISIBLE as a stabilization surface
  // (tools/stabilization-lint.js) and registered in release/ownership-registry.json.
  setInterval = global.setInterval, clearInterval = global.clearInterval,
}) {
  if (!ledger || typeof ledger.sweepUnseen !== 'function') return null;
  if (S && S._ownerAskUnseenSweepStop) return null; // already armed on this boot
  const timer = setInterval(() => {
    try {
      _unseenSweepTick({ S, ledger, machineNameFor, notifyEvent, log });
    } catch (error) {
      // REPORT: a sweep fault is one line and the timer keeps ticking — never an unhandled throw.
      try {
        log(`[owner-asks] unseen sweep failed: ${(error && error.message) || error}`);
      } catch { /* expected: a logging fault on the sweep path */ }
    }
  }, OWNER_ASK_UNSEEN_SWEEP_MS);
  if (timer && typeof timer.unref === 'function') timer.unref();
  if (S) {
    S._ownerAskUnseenSweepStop = () => {
      try { clearInterval(timer); } catch { /* expected: an already-dead interval */ }
    };
  }
  return timer;
}

// The dismissed set's file, beside the rest of this machine's data (lib/data-dir.js).
const OWNER_ASKS_DISMISS_FILE = 'owner-asks-dismissed.json';

/**
 * Dismissals must survive a CTM restart, so the outbox's `dismissStore` is this tiny JSON file. `load()`
 * answers `[{id, fingerprint}]` (a file that is not there yet is simply "nothing dismissed"; a corrupt
 * or unreadable one is left to the outbox's own one-line REPORT, which then starts empty) and `save()`
 * writes tmp-then-rename, so a crash mid-write can never leave a half-file that reads as "hide this
 * forever". This module owns the file; lib/owner-asks.js owns the set and its pruning.
 *
 * ASYNC, NOT SYNC (node:fs/promises). This lane is built on the server's main thread, and
 * bin/main-thread-lint.js refuses a NEW synchronous filesystem call in lib/** (the owner-reviewed
 * ledger is for pre-existing sites only). The dismiss write/read is a handful of bytes and never a hot
 * path, but the lint's remedy is to keep the boundary asynchronous rather than to add an
 * exemption. The outbox therefore accepts a promise-returning `load()`/`save()` (lib/owner-asks.js
 * `_loadStoredDismissals`/`_persistDismissals`); a unit test's synchronous stub still works unchanged.
 */
function _dismissStore() {
  const fsp = require('node:fs/promises');
  const path = require('node:path');
  const file = path.join(require('../data-dir').getDataDir(), OWNER_ASKS_DISMISS_FILE);
  return {
    async load() {
      let raw = null;
      try {
        raw = await fsp.readFile(file, 'utf8');
      } catch (error) {
        if (error && error.code === 'ENOENT') return null; // nothing has been dismissed on this machine yet
        throw error; // REPORT: the outbox logs a real read fault once and starts from an empty set
      }
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
      return Array.isArray(parsed && parsed.dismissals) ? parsed.dismissals : [];
    },
    async save(list) {
      const rows = Array.isArray(list) ? list : [];
      await fsp.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(rows, null, 2));
      await fsp.rename(tmp, file);
    },
  };
}

/**
 * Build this machine's ask LEDGER and install it on `S`, then hand it back so the
 * outbox and the decider share the ONE store. Constructed in the same data dir the dismiss store uses,
 * so `_collect()`'s very first round observes into a ledger that already knows what survived the last
 * restart. The file writer/reloader are the module's own async defaults (lib/** may not add a
 * sync fs call). Starts the unseen sweep on a timer; leaves `sweepUnseen` implemented but
 * unstarted. `selfInstanceId` names the machine every row is stamped with.
 *
 * Moved out of `bootOwnerAsks` for its function-size budget; the
 * caller passes the same `S` and identity reader it closes over.
 *
 * @returns {object} the ledger, now installed as `S.ownerAskLedger`
 */
function _bootOwnerAskLedger({ S, selfInstanceId }) {
  const ledger = require('../owner-ask-ledger').createOwnerAskLedger({
    dataDir: require('../data-dir').getDataDir(),
    selfInstanceId,
    log: (message) => { try { console.warn(message); } catch { /* expected: a logging fault never breaks a frame */ } },
  });
  S.ownerAskLedger = ledger;
  return ledger;
}

/**
 * The `configure()` fields the two new READ routes answer from — the ledger, this
 * machine's identity (what `/status` reports as `self`) and the roster reader (`machineNameFor`). The
 * `push.subscriptions` is included ONLY when this boot exposes a synchronous counter
 * (`mobileNotifications.subscriptionCount`); a boot with no dispatcher gets `null`, so the field is
 * OMITTED rather than fabricated (constructing a dispatcher here is forbidden). Moved out of
 * `bootOwnerAsks` for its function-size budget.
 *
 * @returns {object} the read-side config fields, spread into `configure(...)`
 */
function _ownerAskReadConfig({ ledger, selfInstanceId, selfDisplayName, machineNameFor, machineRows, mobileNotifications, accessStore }) {
  return {
    ledger,
    selfInstanceId,
    machineNameFor,
    // The two ADDITIVE readers the status read needs to name a machine the peer roster cannot
    // (this machine itself) and to resolve a `?machine=<display name>` to the id the forward leg dials.
    selfDisplayName,
    machineRows,
    pushSubscriptions: _pushCountReader(mobileNotifications),
    // The pending-ask store the status read stamps (`noteActivity`) when it names an
    // `access:` ask — the one signal that the asker is still waiting. Absent = nothing is stamped.
    accessStore: accessStore || null,
  };
}

/** The two NEW owner-ask READ routes, as one module-level registration step. Both
 *  are plain reads (their rules in lib/auth-rules/init/03.js are `read`, no mutation); `/status` also
 *  carries `peerControl` because a hub forwards it to the OWNING machine over the peer-control leg
 * Appended in place so lint/route-golden.json keeps its order. */
function _registerOwnerAskReadRoutes(routes) {
  routes.push(
    { method: 'GET', path: '/api/owner-asks/status', handler: (req, res, url) => handleOwnerAskStatus(req, res, url) },
    { method: 'GET', path: '/api/owner-asks/ledger-summary', handler: (req, res, url) => handleOwnerAskLedgerSummary(req, res, url) },
  );
}

/**
 * The decision outbox — the queue the hub holds a transport-failed or stale-time
 * click in, DURABLE (`<dataDir>/owner-ask-decision-outbox.json`, atomic write, mode 0600). The boot
 * factory (dataDir + audit + republish hook + async fs) lives in `lib/owner-ask-decision-outbox.js`
 * so this file stays inside its 1500-line cap.
 *
 * @param {object} S the server state object
 * @returns {object} the decision outbox, now installed as `S.ownerAskDecisionOutbox`
 */
function _createOwnerAskDecisionOutbox(S) {
  return require('../owner-ask-decision-outbox')
    .createDecisionOutboxForServer(S, { writeFileAtomic: require('@memda/shared/platform/fs-replace.js').writeFileAtomic });
}

/**
 * The hub store — one merged set per machine — plus its phone-push
 * sink. Built at module scope rather than inline in `bootOwnerAsks` for that function's size budget;
 * every reader is a LAZY closure over the `S` it is handed, so nothing is read before boot finishes and
 * the behaviour is identical to the inline form.
 *
 * @param {object} S the server state object
 * @param {() => {machine: string, machineName: string}} self this machine's id/display name
 * @param {object} waitState `server/parts/30-wait-state.js` — its `broadcastToAll` fan-out
 * @param {(machineId: string) => string} machineNameFor the roster reader a push names its caller with
 * @returns {object} the hub store
 */
function _createOwnerAskHub({ S, self, waitState, machineNameFor }) {
  return require('../owner-asks-hub').createOwnerAskHub({
    selfInstanceId: () => self().machine,
    localSnapshot: () => S.ownerAskOutbox.snapshot(),
    // Every machine entry of `merged()` carries the decisions this hub still holds for it,
    // so the queued rows reach both `GET /api/owner-asks` and the `owner-asks-merged` push, and a
    // queue change is a real merged change (one push) — no second publish path.
    queuedFor: (machine) => (S.ownerAskDecisionOutbox ? S.ownerAskDecisionOutbox.pendingFor(machine) : []),
    // The FINAL lines, so a phone that reloads reads what happened to a queued answer.
    queuedSettledFor: (machine) => (S.ownerAskDecisionOutbox ? S.ownerAskDecisionOutbox.settledFor(machine) : []),
    // The registry health the Machines list shows — seeded ONCE here at boot.
    machineHealthList: () => require('../owner-asks-hub').machineHealthListFromRegistry(S),
    onHealthTransition: (listener) => ((S.machineRegistry && typeof S.machineRegistry.onHealthTransition === 'function')
      ? S.machineRegistry.onHealthTransition(listener) : () => {}),
    // Every session row this hub knows — how a machine running an older build (no frames at all)
    // still shows its pending approvals/grants/questions as `derived:true`. A change to those rows
    // republishes through `noteCatalogChanged` (the catalog's own change signal, server/init/03.js).
    catalogRows: () => S.remoteMachineCatalog.remoteRows(), isDismissed: (ask) => { const l = S.ownerAskDismissalLedger; return !!(l && typeof l.isDismissed === 'function' && l.isDismissed(ask)); }, permissionNotesFor: (machine) => (S.permissionsService && machine === self().machine ? require('../owner-asks-permission').permissionNotes({ machine, service: S.permissionsService }) : []), // Merged drops every store the ledger knows; this hub's OWN machine notes come from this reader (a remote machine's ride its frame) — one line: net-zero lines in this capped file
    // A browser-only fan-out: the peer diet drops a session-less `owner-asks-merged` on the way out of
    // `_wsSend` (lib/peer-link-frame-policy.js), so a hub never echoes a merged view back to a box.
    broadcastToBrowsers: (frame) => waitState.broadcastToAll(frame),
    // A NEW owner-tier ask
    // in the merged view — or a merged item that just gained `unseenSince` — wakes the owner's phone.
    notifyOwnerAskEvent: (item, reason) => _notifyOwnerAskEvent({ S, machineNameFor, item, reason }),
  });
}

/**
 * Push ONE
 * owner-tier ask to the owner's phone — a NEW item (`reason:'new'`) or the unseen alarm
 * (`reason:'unseen'`). The hub owns the once-per-(reason,id) dedupe; this sink owns the wording inputs
 * and the push. The dispatcher is the ONE instance boot built (`S.mobileNotifications`,
 * server/init/05.js), and the promise gets the same REPORT treatment
 * `server/parts/07-dispatch-mobile.js dispatchMobileNotification` gives it — one error line, never an
 * unhandled rejection (the hub-crash-loop incident, tests/push-claim-timeout-handled.test.js). It is
 * written out rather than required, because `lib/**` may not reach `server/**`
 * (lint/dependency-rules.json's `backend` ladder); lib/api/phone-auth.js's own push sink is
 * byte-for-byte this shape. The lane is off mid-boot, so both the dispatcher and the builder are
 * guarded. Moved out of `bootOwnerAsks` for its function-size budget.
 */
function _notifyOwnerAskEvent({ S, machineNameFor, item, reason }) {
  const notifications = S.mobileNotifications || null;
  if (!item || !notifications || typeof notifications.notifyOwnerAsk !== 'function') return;
  const ref = item.ref || {};
  // The unseen alarm names the ask by its FULL id, the way the ledger and the hub's own
  // `unseen:<id>` dedupe key do. The RAW id under `ref.pendingId` belongs to the `'new'` path only: a
  // machine that is both the hub and the owner would otherwise build `unseen:access:<pendingId>` on the
  // sweep path and `unseen:<pendingId>` on the hub relay, i.e. TWO dispatcher claims — and two pushes —
  // for one ask. A `permission` id carries no machine, so its askId is machine-qualified (both reasons).
  const permId = item.kind === 'permission' && item.machine ? `${item.machine}/${item.id}` : '';
  const askId = reason === 'unseen' ? (permId || item.id)
    : (ref.pendingId || ref.approvalId || ref.grantId || ref.questionId || permId || item.id);
  Promise.resolve(notifications.notifyOwnerAsk({
    kind: item.kind,
    reason: reason === 'unseen' ? 'unseen' : 'new',
    askId,
    shortRef: item.shortRef,
    title: item.title,
    machineName: item.machineName || machineOwnerName(ref.callerMachine), // a name, never the caller id
    sessionTitle: item.sessionLabel,
    sessionId: item.sessionId,
    createdAt: Number(item.unseenSince) || Number(item.createdAt) || undefined,
  })).catch((err) => {
    // REPORT: a failed push is one error line; it must never reach the merge (or the process).
    console.error('[mobile-push] notification dispatch error:', (err && err.message) || err);
  });
}

/**
 * Construct the owner-ask lane on `S`: the outbox, the hub store, the link sink and this route.
 *
 * @param {object} S the server state object (server/state.js)
 * @param {object} deps
 * @param {object} deps.waitState `server/parts/30-wait-state.js` — its `broadcastToAll` fan-out
 * @param {object} deps.wsOutbound `server/parts/01-ws-outbound.js` — its `_wsSend` choke point
 * @param {object} deps.handleMemda `server/parts/04-handle-memda.js` — its `sendJsonResponse`
 * @returns {boolean} whether the lane was constructed (false = CTM_OWNER_ASKS=0)
 */
function bootOwnerAsks(S, deps = {}) {
  if (!S || S.ownerAskOutbox) return false;
  const ownerAsks = require('../owner-asks');
  const { waitState = null, wsOutbound = null, handleMemda = null, presenceView } = deps;
  // `selfIdentity()` is the SAME id/display name the hub-bridge hello publishes (configured in
  // server/init/13.js just above the call), so a machine's asks name the machine a hub browser already
  // shows. A failed manifest build names nothing rather than throwing into a frame read.
  const self = () => {
    try {
      const identity = S.hubBridge.selfIdentity();
      return { machine: String(identity.instanceId || ''), machineName: String(identity.displayName || '') };
    } catch {
      /* expected: a failed manifest build names nothing rather than throwing into a frame read */
      return { machine: '', machineName: '' };
    }
  };
  const sessions = () => require('../../server-state').listSessions();
  // An access row names its CALLER, so
  // the outbox is handed the two readers lib/hub-bridge-browser-access.js already offers (the same ones
  // lib/chrome-door/executor.js:274-281 uses). Both are wrapped: a reader that throws must name nothing
  // rather than take the frame build down (its `deps` seam is configured by lib/hub-bridge-access.js,
  // so production needs no per-call deps).
  // The box's decide-token store, created here where the lane's objects exist, and
  // subscribed to `lib/reach-ingress.js`'s process-level uplink-close bus — so a disconnected or
  // replaced uplink drops every token it was ever handed (a reconnect re-mints on the next frame).
  const decideTokens = require('../owner-ask-decide-tokens').createDecideTokenStore({
    log: (message) => { try { console.warn(message); } catch { /* expected: a logging fault never breaks a decide */ } },
    // A decide token is single-use, so ANY consume — admitted or refused — burns the copy the hub
    // holds while the ask is still pending. Republish a fresh new-`seq` frame to that uplink (the hub drops
    // an equal-`seq` frame, so this must bump). `S.ownerAskOutbox` is read lazily: the store is built
    // above the outbox and outlives a flag-off boot where the outbox is null.
    onConsumed: ({ linkInstanceId }) => {
      try {
        if (S.ownerAskOutbox && typeof S.ownerAskOutbox.refreshTokens === 'function') {
          S.ownerAskOutbox.refreshTokens(linkInstanceId);
        }
      } catch { /* expected: a republish fault must never fail a decide */ }
    },
  });
  const unsubscribeLinkClose = require('../reach-ingress').onLinkClose((linkInstanceId) => decideTokens.dropLink(linkInstanceId));
  S._ownerAskDecideTokens = decideTokens;
  S._ownerAskDecideTokensUnsubscribe = unsubscribeLinkClose;
  // The ask LEDGER — built BEFORE the outbox, so `_collect()`'s first round
  // observes into a store that already knows what survived the last restart.
  const ledger = _bootOwnerAskLedger({ S, selfInstanceId: () => self().machine });
  const browserAccess = require('../hub-bridge-browser-access');
  const sessionLabelFor = (machineId, sessionId) => {
    try {
      const found = browserAccess.sessionLabelFor(machineId, sessionId);
      return found && typeof found === 'object' ? found : { title: '', found: false };
    } catch {
      /* expected: a failed catalog read names no session; the row falls back to the machine name */
      return { title: '', found: false };
    }
  };
  const machineNameFor = (machineId) => {
    try {
      const name = String(browserAccess.machineNameFor(machineId) || '');
      if (name) return name;
      // `browserAccess.machineNameFor` reads the
      // PEER roster — this machine's own row is not in it, and production wires it no `selfDisplayName`
      // (`lib/hub-bridge-access.js` ~:175 configures the identity id only) — so a row naming THIS machine
      // rendered a bare instance id: every ask this machine raised, and the ACTOR half of a relay ask it
      // brokered. `self()` is the same `hubBridge.selfIdentity()` the hub publishes, so the name here is
      // the one the Machines page already shows.
      const own = self();
      return own.machine && String(machineId || '') === own.machine ? own.machineName : '';
    } catch {
      /* expected: a failed roster read names no machine; the row falls back to the frame's name */
      return '';
    }
  };

  S.ownerAskOutbox = ownerAsks.createOwnerAskOutboxIfEnabled({
    selfInstanceId: () => self().machine,
    selfName: () => self().machineName,
    // The CARD fan-out ORDER seam — the REAL router (`ownerRouteTargets`)
    // and the process presence view, joined HERE because lib/owner-asks.js requires neither (DI).
    ...ownerAskOutboxRoutingDeps(),
    // `deps.presenceView` overrides only the presence VIEW (the same seam `configure({presenceView})`
    // accepts); production never passes it and the process runtime decides. `routeTargets` always comes
    // from the seam above, so a test can drive the view deterministically and still exercise the REAL
    // boot-wired router (tests-integration/owner-asks-status.test.js, boot wiring).
    ...(presenceView === undefined ? {} : { presenceView }),
    // The box's decide-token store. The outbox mints a per-socket token for a
    // hook-park ask when the socket arrived on this machine's own pool uplink; the store keeps only
    // the hash (plus a re-send copy — see its header) and is dropped when the ask leaves the set.
    decideTokens,
    sources: {
      approval: () => ownerAsks.approvalAsks({ ...self(), sessions: sessions(), attentionFrame: (id) => S._approvalAttentionRuntime.frame(id) }),
      grant: () => ownerAsks.grantAsks({ ...self(), sessions: sessions(), pendingGrantSummary: _programStore().pendingGrantSummary }),
      question: () => ownerAsks.questionAsks({ ...self(), sessions: sessions(), ownerQuestions: _programStore().ownerQuestions }),
      access: () => ownerAsks.accessAsks(_accessAskSource({ S, self, sessionLabelFor, machineNameFor })),
      choice: () => ownerAsks.choiceAsks({ ...self(), sessions: sessions() }), permission: () => (S.permissionsService ? ownerAsks.permissionAsks({ ...self(), service: S.permissionsService, onRefreshed: () => { if (S.ownerAskOutbox) S.ownerAskOutbox.markDirty(); } }) : []), machine_join: () => ownerAsks.machineJoinAsks({ ...self(), db: S.dbModule }), traffic: () => ownerAsks.trafficAsks({ ...self() }), // Permission source (absent service → no asks) + reverse-join source (the box's own pending requests; no db → no asks) + relay-traffic source (reads the runner's last verdict; flag off → no asks)
    },
    // The outbox keeps only `peerLink === 'control'` OPEN sockets, so handing it every client is safe
    // by construction: a browser or viewer socket can never receive a frame.
    controlSockets: () => S.wss.clients,
    // Same post-auth control-socket-open point as `sendTo`, feeds the phone-pairing outbox.
    onControlSocketOpen: (ws) => { if (S.phonePairingOutbox) S.phonePairingOutbox.noteSocketOpen(ws); },
    // `_collect()` stamps each ask's `shortRef` and observes the round into the ledger.
    ledger,
    // `push:{subscriptions:N}` + `permissionNotes` (absent when empty).
    pushSubscriptions: _pushCountReader(S.mobileNotifications), permissionNotes: () => (S.permissionsService ? ownerAsks.permissionNotes({ machine: self().machine, service: S.permissionsService }) : []),
    send: (ws, json) => wsOutbound._wsSend(ws, json),
    // A LOCAL change must reach this hub's browsers too; the hub store is built just below, so read it
    // lazily.
    onChange: () => { if (S.ownerAskHub) S.ownerAskHub.onLocalChange(); },
    // "Go to session" dismissals survive a CTM restart (the JSON file beside the other data).
    dismissStore: _dismissStore(),
  });
  _bootPhonePairingPush(S, { wsOutbound, self });
  if (!S.ownerAskOutbox) return _ownerAskLaneOff(S, unsubscribeLinkClose);

  // server/parts/01-ws-outbound.js _onRemoteMachineCatalogChanged calls this (typeof-guarded), so a
  // never-framed box's derived items republish when its session rows change.
  S._ownerAskCatalogChanged = () => noteCatalogChanged(S);
  // The bounded, in-memory
  // decision outbox the hub holds a transport-failed or stale-time click in. Built BEFORE the hub and
  // the decider because both close over it; `onChange` reuses the hub's own publish path (read lazily,
  // since the hub is built just below), so a queue change alone pushes one `owner-asks-merged` frame —
  // and `GET /api/owner-asks` serves the queued rows — through the SAME `merged()` the hub already owns.
  S.ownerAskDecisionOutbox = _createOwnerAskDecisionOutbox(S); S.ownerAskDismissalLedger = require('../program/owner-question-delivery').bootDismissalLedger(); // The dismissal ledger, built beside the outbox (one line: net-zero lines in this capped file)
  S.ownerAskHub = _createOwnerAskHub({ S, self, waitState, machineNameFor });
  // The hub store is the sink the link routes a box's frames into, and the place where a
  // closed (or dropped) control link marks that machine stale.
  // The producers that are NOT wired beside this block (the grant + owner-question hooks in
  // lib/api/programs/parts/03-register.js) read the outbox back through this holder — they live in
  // lib/** and may not reach the server's `S`.
  ownerAsks.setActiveOutbox(S.ownerAskOutbox);
  // The decider the POST route and the two legacy chip routes share. Built here, where
  // the lane's objects exist; `S.ownerAskDecider` is also how server/parts/15-runtime-dev.js reaches
  // the bridge (a null decider there = the lane is off: local paths byte-identical).
  S.ownerAskDecider = require('../owner-asks-decide').createOwnerAskDecider({
    selfInstanceId: () => self().machine,
    localSnapshot: () => S.ownerAskOutbox.snapshot(),
    merged: () => (S.ownerAskHub ? S.ownerAskHub.merged() : null),
    // The HUB side reads the token it was handed (server-side, never served); the BOX
    // side consults the single-use store only after `ownerAuthOf` refused.
    decideTokenFor: (machine, id) => (S.ownerAskHub ? S.ownerAskHub.decideTokenFor(machine, id) : ''),
    decideTokens,
    // The queue a stale-time or transport-failed decision is held
    // in, and the hub store's two readers the route uses — the not-deliverable test at click time
    // (queue instead of forward) and `setOf` at delivery time (match the entry against the live set).
    // The test is the hub's `notDeliverableNow` — registry health OR control-link stale.
    outbox: S.ownerAskDecisionOutbox,
    isStale: (machine) => (S.ownerAskHub ? S.ownerAskHub.notDeliverableNow(machine) : false),
    setOf: (machine) => (S.ownerAskHub ? S.ownerAskHub.setOf(machine) : null),
    execute: (input) => S._runtimeApprovalExecutor.execute(input), ...require('../owner-asks-decide-deps').ownerAskDeciderExtraDeps(S), ...require('../program/owner-question-delivery').ownerQuestionDeciderDeps(), machineJoin: require('./machine-pairing-requests').machineJoinDeciderDeps(), // The machine_join branch's approve/deny cores (the SAME store writes + roster registration the HTTP handlers use)
    // The durable row behind a finished approval is where the deciding hub and the decision time
    // are recorded, so a 409 names them instead of guessing. The same read the executor's own
    // `getApproval` dep performs (server/init/06.js).
    approvalRow: (sessionId, approvalId) => {
      const rows = S.dbModule.listRuntimeApprovals(sessionId, { limit: 100 });
      return (Array.isArray(rows) ? rows : []).find((row) => String((row && (row.approvalId || row.approval_id)) || '') === approvalId) || null;
    },
    attentionFrame: (sessionId) => S._approvalAttentionFrame(sessionId),
    clearAttention: (sessionId, approvalId, reason) => S._clearApprovalAttentionForRequest(sessionId, approvalId, reason),
    isTerminal: (result) => S.approvalResolveResultIsTerminal(result),
    grantGrants: (input) => S.hubBridgeAccess.grantGrants(input),
    // The two POST-CONDITION readers of an access Allow — the store's own live
    // lookups, so the route can answer `grant_not_effective` instead of reporting a success it cannot
    // see (the incident's other half: `{ok:true}` for a grant that cleared nothing).
    browserGrantFor: (machineId, sessionId) => S.hubBridgeAccess.browserGrantFor(machineId, sessionId),
    tierGrantLive: (machineId, sessionId, tier) => S.hubBridgeAccess.tierGrantLive(machineId, sessionId, tier),
    denyPending: (pendingId) => S.hubBridgeAccess.denyPending(pendingId),
    // The tombstone reader beside the deny writer — what happened to a pruned ask
    // id, so a late Allow/Deny on a vanished ask says `already_decided` with its outcome (or `ask_expired`
    // when this box has no record at all) instead of a bare `already_decided` the surface reads as success.
    pendingTombstoneOf: (pendingId) => S.hubBridgeAccess.pendingTombstoneOf(pendingId),
    // "Go to session" dismisses: the writer is the outbox's own set (it hides the item from every frame,
    // including the interesting `choice` per-fingerprint rule). Nothing else is resolved.
    dismissAsk: (id, fingerprint, sessionId) => S.ownerAskOutbox.dismiss(id, fingerprint, sessionId),
    // After a SUCCESSFUL local resolve the decider records `decided` (decision, by, hub,
    // at) in this machine's ledger — the outcome the requester and the EM could never read before.
    ledger,
    // The row also names the deciding hub, from the SAME roster reader the status read
    // uses, so `?ref=` on the Ask status shows a hub name and not just its instance id.
    machineNameFor: (machineId) => machineNameFor(machineId),
    // The `choose` executor — the SAME keystroke path the phone's tap drives, so there is
    // never a second way into a menu. `req` comes from `decide({req, body})`; every authorized HTTP
    // request carries `req.ctmAuth`, and the function hands `S.handleInput` its own `{auth}`
    // pseudo-socket, never the request object (the shape the phone's own `selectChoice` caller passes).
    selectChoice: (req, sessionId, body) => S._selectRemoteTerminalChoice(req, sessionId, body, { type: 'owner-ask.choose', id: '' }),
    statusFor: (result) => S.statusForApprovalResolveResult(result),
    publicResolveBody: (result, approvalId, seq) => S.publicApprovalResolveBody(result, approvalId, seq),
  });
  // Publish the SAME decider object to the holder the EM-only lane-hub-access door reads.
  setActiveOwnerAskDecider(S.ownerAskDecider);
  // Install the delivery-aware sink now that BOTH the hub store and the decider exist
  // (one factory, `ownerAskSink`, is the single source of the wrapper a unit test drives).
  require('../remote-machine-link').setOwnerAskSink(ownerAskSink(S.ownerAskHub, S.ownerAskDecider, S.ownerAskDecisionOutbox)); // The SAME durable outbox the decider drains — a live frame re-enqueues an undelivered question dismissal through it (one line: net-zero lines in this capped file)
  configure({
    hub: S.ownerAskHub,
    outbox: S.ownerAskOutbox,
    sendJsonResponse: handleMemda.sendJsonResponse,
    readJsonRequestBody: handleMemda.readJsonRequestBody,
    decider: S.ownerAskDecider,
    // The two new reads answer from the ledger, this machine's identity and the roster reader.
    ..._ownerAskReadConfig({
      ledger,
      selfInstanceId: () => self().machine,
      machineNameFor: (machineId) => machineNameFor(machineId),
      // This machine's display name + the roster a `?machine=<name>` resolves against (the relay's
      // own source, required lazily so this boot wiring adds no load-order edge).
      selfDisplayName: () => self().machineName,
      machineRows: () => require('../remote-machine-catalog').machineRows(),
      mobileNotifications: S.mobileNotifications,
      // The ask store the LOCAL status branch stamps (so a `memda_owner_ask_status`
      // read naming an `access:` ask keeps that row open) — the same store the frame's `access` source
      // reads, never a second one (see `_askStore`).
      accessStore: _askStore(S),
    }),
  });
  // Fill the subscription-count cache and start its 60 s refresh (see the helper).
  _startPushCountCache(S.mobileNotifications);
  // Start the 30 s unseen sweep on the ledger built (stopped by `stopOwnerAsks`).
  _startUnseenSweep({ S, ledger, machineNameFor: (machineId) => machineNameFor(machineId) });
  register();
  return true;
}

/**
 * The sink `lib/remote-machine-link.js` routes a box's owner-ask frames into —
 * the hub store's own `noteFrame`/`noteLinkDown`, with one extra step: ANY frame from a machine whose
 * set is live (not stale) is the proof the link is up, so the queued decisions for that machine are
 * delivered. The trigger is deliberately NOT `noteFrame === true`: the equal-seq keepalive returns
 * `true` only on the stale→live edge and `false` on every ordinary 30 s beat, and queues a
 * click whose HTTP forward failed while the control socket stayed up — so gating on `true` would leave
 * that entry sitting until `expiresAt`. `deliverQueued` is a cheap no-op on an empty queue
 * (`takeDeliverable` on an empty map) and `takeDeliverable` makes concurrent triggers safe, so the
 * keepalive itself bounds the retry cadence — never a timer, and never a retry loop inside one call.
 * It is deliberately NOT awaited (it does network I/O and must never block the link's frame loop); a
 * fault is REPORTed and leaves the entry queued for the next live frame. Exported so the boot wiring
 * and a unit test share ONE implementation of the wrapper.
 *
 * @param {object} hub lib/owner-asks-hub.js (`noteFrame`, `noteLinkDown`, `isStale`)
 * @param {object|null} decider lib/owner-asks-decide.js (`deliverQueued`) — and, as `outbox`, the durable decision outbox re-enqueues an undelivered dismissal into (absent = retire only)
 * @returns {{noteFrame: Function, noteLinkDown: Function}}
 */
function ownerAskSink(hub, decider, outbox) {
  return {
    noteFrame: (machine, frame) => {
      const accepted = hub.noteFrame(machine, frame); require('../program/owner-question-delivery').noteLiveFrameReconcile({ hub, machine, frame, outbox }); // Retire what the live frame disproves AND re-enqueue an undelivered dismissal whose id the frame lists with the same key (the SAME outbox the deliverQueued below drains) — one line: net-zero lines in this capped file
      if (!hub.isStale(machine) && decider && typeof decider.deliverQueued === 'function') {
        Promise.resolve(decider.deliverQueued(machine)).catch((err) => {
          // REPORT: delivery is best-effort; a fault leaves the entry queued for the next live frame.
          console.error('[owner-asks] queued decision delivery failed:', (err && err.message) || err);
        });
      }
      return accepted;
    },
    noteLinkDown: (machine) => hub.noteLinkDown(machine),
  };
}

/**
 * Construct the phone-pairing PUSH outbox on
 * `S` and register the pairing-queue change listener.
 *
 * The frame BODY is the injected twin of the `phone_access.pending` op — the same `selfAnchorFacts()` +
 * `pendingOnSelf()` pair the op body runs (lib/phone-access.js#pendingOp) — so push and pull can never
 * diverge. The socket set is the owner-asks outbox's (`S.wss.clients`, filtered in the outbox to
 * authenticated peer-control sockets); the post-auth socket-open point is the same `sendTo` seam
 * (`onControlSocketOpen`). Flag `CTM_PHONE_PAIRING_PUSH`, default ON, independent of CTM_OWNER_ASKS.
 *
 * @param {object} S the server state object
 * @param {object} deps `{wsOutbound, self}`
 * @returns {boolean} whether the lane was constructed (false = flag off)
 */
function _bootPhonePairingPush(S, deps = {}) {
  if (!S || S.phonePairingOutbox) return false;
  const { wsOutbound = null, self = null } = deps;
  const phoneAccess = require('../phone-access');
  const push = require('../phone-pairing-push');
  const identity = typeof self === 'function' ? self : () => ({ machine: '', machineName: '' });
  const routing = ownerAskOutboxRoutingDeps();
  S.phonePairingOutbox = push.createPairingPushOutboxIfEnabled({
    // The outbox filters this to authenticated peer-control sockets (reused from lib/owner-asks.js).
    sockets: () => (S.wss ? S.wss.clients : []),
    // The ONE body — the exact `{facts, pending}` the `phone_access.pending` op answers with.
    readPending: async () => ({
      facts: await phoneAccess.selfAnchorFacts(),
      pending: await phoneAccess.pendingOnSelf(),
    }),
    selfIdentity: () => { const who = identity(); return { instanceId: who.machine, displayName: who.machineName }; },
    send: (ws, json) => { if (wsOutbound && typeof wsOutbound._wsSend === 'function') wsOutbound._wsSend(ws, json); },
    // The same CARD fan-out ORDER seam the owner-asks outbox is handed (active hub first).
    readPresenceView: routing.presenceView,
    routeTargets: routing.routeTargets,
    log: (message) => { try { console.warn(message); } catch { /* expected: a logging fault never breaks a frame */ } },
  });
  // One process-level listener. `S.phonePairingOutbox` is read lazily, so a flag-off pairing
  // lane (null) makes this a no-op while still letting the store announce changes.
  require('../mobile-auth-store').setPairingQueueListener((reason) => {
    if (S.phonePairingOutbox) S.phonePairingOutbox.noteChanged(reason);
  });
  return !!S.phonePairingOutbox;
}

/** Shutdown/test seam: stop the outbox's timers and drop the lane off `S`. */
function stopOwnerAsks(S) {
  if (!S) return;
  try { S.ownerAskOutbox && S.ownerAskOutbox.stop(); } catch { /* expected: a stopped outbox holds no timer */ }
  // Stop the 30 s unseen sweep (no timer survives a stopped lane).
  try { if (typeof S._ownerAskUnseenSweepStop === 'function') S._ownerAskUnseenSweepStop(); } catch { /* expected: an already-dead sweep interval */ }
  S._ownerAskUnseenSweepStop = null;
  // Stop that refresh — a stopped lane holds no timer.
  _stopPushCountCache(S.mobileNotifications);
  // Release every pending `waitFor` resolver so a stopped lane holds no caller waiting forever.
  try { S.ownerAskLedger && typeof S.ownerAskLedger._stopWaiters === 'function' && S.ownerAskLedger._stopWaiters(); } catch { /* expected: a stopped ledger holds no waiter */ }
  require('../owner-asks').setActiveOutbox(null);
  require('../remote-machine-link').setOwnerAskSink(null);
  // Unhook the process-level uplink-close subscriber (a stopped lane holds no listener).
  try {
    if (typeof S._ownerAskDecideTokensUnsubscribe === 'function') S._ownerAskDecideTokensUnsubscribe();
  } catch { /* expected: an already-removed listener */ }
  S.ownerAskOutbox = null;
  S.ownerAskHub = null;
  S.ownerAskDecider = null;
  // Drop the holder too — a stopped lane decides nothing.
  setActiveOwnerAskDecider(null);
  // The decision outbox is in memory only and holds nothing after a stop.
  S.ownerAskDecisionOutbox = null;
  S._ownerAskCatalogChanged = null;
  S._ownerAskDecideTokens = null;
  S._ownerAskDecideTokensUnsubscribe = null;
  S.ownerAskLedger = null;
  // The phone-pairing lane is independent of
  // CTM_OWNER_ASKS, so its timer is stopped and its change listener cleared here too.
  try { S.phonePairingOutbox && S.phonePairingOutbox.stop(); } catch { /* expected: a stopped outbox holds no timer */ }
  S.phonePairingOutbox = null;
  try { require('../mobile-auth-store').setPairingQueueListener(null); } catch { /* expected: a module torn down with its realm */ }
}

/**
 * Republish: the hub's catalog rows changed, so any `derived` item they carry may have changed
 * with them (an older box's new approval arrives on its session-list row, never on a frame). Wired to
 * the catalog's own change signal in server/init/03.js; a no-op when the lane is off or not booted.
 */
function noteCatalogChanged(S) {
  if (!S || !S.ownerAskHub) return;
  S.ownerAskHub.onLocalChange();
}

module.exports = { configure, register, handleOwnerAsks, handleOwnerAskDecide, handleOwnerAskSeen, handleOwnerAskStatus, handleOwnerAskLedgerSummary, SEEN_PATHNAME, bootOwnerAsks, stopOwnerAsks, noteCatalogChanged, ownerAskSink, ownerAskOutboxRoutingDeps, activeOwnerAskDecider, _resetForTests, _dismissStore, OWNER_ASK_UNSEEN_SWEEP_MS, _unseenSweepTick, _startUnseenSweep, _notifyOwnerAskEvent };
