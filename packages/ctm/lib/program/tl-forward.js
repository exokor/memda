'use strict';

// The TL's program calls, forwarded to the machine that holds the program.
//
// WHY THIS MODULE EXISTS. On the machine that owns an adopted TL there is no `program_members` row and
// no `program_lanes` row (the home keeps both) — so every program route the TL calls would answer
// `not_a_program_session` locally (measures exactly that). The TL's own truth here is its
// ACTIVE `program_member_claims` row, and that row names the home (`home_instance_id`). So the
// route hook forwards the call over the op `program.call` to that machine, where the route runs for
// real and the answer comes back unchanged.
//
// TWO HALVES, ONE FILE:
//   * MEMBER side — `wrapRoutes()` wraps the program route descriptors lib/api/programs.js registers.
//     It decides SYNCHRONOUSLY and from the `X-CTM-Session-Id` HEADER alone, because a hook that
//     consumed the request body to decide would leave the local handler nothing to read on the
//     fall-through path. No local member row + an active claim + a forwardable route ⇒ forward; every
//     other case ⇒ the original handler, unchanged (this is what keeps the flag-off path byte-identical
//     and the unfixed watch routes working).
//   * HOME side — `dispatchInternal()`, the receiver the `program.call` op handler calls. It is NOT
//     reachable from HTTP: it is registered as no route, it takes no request/response, and both the
//     caller identity and the forwarding machine are ARGUMENTS. The synthetic request it builds for the
//     real route carries `ctmProgramVia`, the one field that lets a program route run without the
//     runtime bearer — and nothing reads that field off a request that came from a socket
//     (tests/program-tl-forward.test.js proves a forged header grants nothing).
//
// FAIL CLOSED. A forward that cannot be made — the home is unreachable, the pool flag is off,
// the home does not know the op — is a REFUSAL, never a local fallback (the anti-goal: "Do not fall
// back to local handling when a peer is unreachable"). `readRemoteGrants()` returns `{ok:false}` on
// every such path, which the push guard reads as "no matching grant", i.e. a denial.

const crypto = require('node:crypto');
const { Readable } = require('node:stream');

const { programPoolEnabled } = require('./pool-flag');
// The receive-side family note for the home's `program.call` answer (below).
const { appendFamilyNote } = require('./peer-family-note');
const { getMember } = require('./store-read');
const { activeClaim } = require('./peer-handlers');
const { listReadyPushTargets } = require('./report');
const { toGrantRow, standingGrantee } = require('./grants');
// The box's report-delivery buffer. A leaf module (schema ensure + DML only) — like the launch
// receipt store beside it, it holds no hub require, so adding it here keeps the program suite out of the
// `db.js` forward closure (tools/test-reach-lint.js).
const { ensureForwardOutboxStore, enqueueForwardOutbox } = require('../storage/program-forward-outbox-store');

/** The TL routes that cross to the home. Frozen — the allow-list IS the authority boundary, so a
 *  route that is not named here is never forwarded, whatever a caller asks for. */
const PROGRAM_TL_FORWARDABLE = Object.freeze([
  ['POST', /^\/api\/programs\/lanes\/report$/],
  ['POST', /^\/api\/programs\/[^/]+\/grants$/],
  ['GET', /^\/api\/programs\/grants\/[^/]+\/check$/],
  ['POST', /^\/api\/programs\/grants\/[^/]+\/(?:consume|revoke)$/],
  ['POST', /^\/api\/programs\/mine\/watches$/],
  ['DELETE', /^\/api\/programs\/mine\/watches\/[^/]+$/],
]);

/** The home-side internal read the member's push guard asks through (`readRemoteGrants`). It is served
 *  by `dispatchInternal` ONLY — a path no route table contains, so no HTTP caller can reach it. */
const MEMBER_GRANTS_PATH = '/api/programs/_internal/member-grants';

/** The home-side internal CONSUME the member's push guard asks through
 *  (`consumeRemoteGrant`) when a standing grant covers the push. Same protection as the read above —
 *  served by `dispatchInternal` ONLY, never a route table — and it runs the home's REAL consume route,
 *  so the grant row still has exactly ONE owner mutation (lib/storage/program-store.js
 *  `programGrantConsume`) instead of a second SQL copy here. */
const MEMBER_GRANT_CONSUME_PATH = '/api/programs/_internal/member-grant-consume';

/** The real, route-registered consume door the internal op above delegates to on the home. */
const GRANT_CONSUME_ROUTE = (grantId) => `/api/programs/grants/${encodeURIComponent(String(grantId))}/consume`;

/** Remote-lane placement: the home-side internal RAISE a box forwards over `program.call` when
 *  an EM-tier approval or a blocking dialog belongs to a LAUNCHED lane whose session runs on that box.
 *  Both are served by `dispatchInternal` ONLY — no route table contains them — and the lane is re-derived
 *  from the hub-attested frame, never from the forwarded body. */
const {
  handleInternalLaneApprovalRaised, handleInternalLaneDialogRaised,
  LANE_APPROVAL_RAISED_PATH, LANE_DIALOG_RAISED_PATH,
} = require('./lane-approvals');

/** The program API namespace. `dispatchInternal` refuses anything else, so it can never become a
 *  general-purpose internal router for the other groups' routes. */
const PROGRAM_PATH_PREFIX = '/api/programs/';

/** The ONE forwardable route whose failure is BUFFERED rather than refused outright — a TL report.
 *  The home is the only writer of reports (the row is its own), so a report the home could not receive is
 *  queued on the box and replayed, never handled locally (the anti-goal). */
const REPORT_FORWARD_PATH = '/api/programs/lanes/report';
/** The transport refusals that mean "the home is not reachable" — the two names.
 *  Every other failure (a route the home refused, an unrenderable answer) is a REFUSAL the TL must see. */
const UNREACHABLE_CODES = Object.freeze(new Set(['machine_unreachable', 'hub_unreachable']));

/** The transport refusals, mapped onto the status the TL sees. `machine_unreachable` is the
 *  "home is asleep" case that must read as a refusal rather than as an empty answer. */
const REFUSAL_STATUS = Object.freeze({
  machine_unreachable: 503,
  bridge_not_wired: 503,
  program_pool_disabled: 503,
  op_not_allowed: 503,
  peer_without_program_pool: 501,
  caller_not_verified: 403,
  args_too_large: 413,
});

function refusalStatus(code) {
  const status = REFUSAL_STATUS[String(code || '')];
  return Number.isFinite(status) ? status : 502;
}

/** True when (method, pathname) is one of the forwardable rows. PURE. */
function matchesForwardable(method, pathname) {
  const verb = String(method || '').toUpperCase();
  const path = String(pathname || '');
  return PROGRAM_TL_FORWARDABLE.some(([rowMethod, regex]) => rowMethod === verb && regex.test(path));
}

function selfIdOf(deps) {
  try {
    return typeof deps.selfInstanceId === 'function' ? String(deps.selfInstanceId() || '') : '';
  } catch {
    return ''; // expected: no identity yet -> '' (the id is still unique through its random tail)
  }
}

/** `url.searchParams` as a plain object of first values (repeat keys become arrays). */
function queryOf(url) {
  const out = {};
  if (!url || !url.searchParams || typeof url.searchParams.forEach !== 'function') return out;
  url.searchParams.forEach((value, key) => {
    if (out[key] === undefined) out[key] = value;
    else if (Array.isArray(out[key])) out[key].push(value);
    else out[key] = [out[key], value];
  });
  return out;
}

function headerOf(req, name) {
  const headers = (req && req.headers) || {};
  const raw = headers[name];
  return String(Array.isArray(raw) ? raw[0] : raw || '').trim();
}

/**
 * The one decision this hook makes, SYNCHRONOUSLY (see the header): forward, or run the local handler.
 * @returns {Promise|null} a promise once the forward is under way, or null to fall through.
 */
function beforeRoute({ req, res, url, deps }) {
  const d = deps && typeof deps === 'object' ? deps : {};
  if (typeof d.enabled !== 'function' || d.enabled() !== true) return null;
  // One flag. Off ⇒ the hook is not even reached by a wiring that never passes one, and this
  // second read keeps a caller that wires a hook unconditionally honest.
  if (programPoolEnabled() !== true) return null;
  if (!matchesForwardable(req && req.method, url && url.pathname)) return null;
  const callerSessionId = headerOf(req, 'x-ctm-session-id');
  if (!callerSessionId) return null;
  const db = typeof d.db === 'function' ? d.db() : d.db;
  if (!db || typeof db.prepare !== 'function') return null;
  // A LOCAL member row means this machine already serves the caller — today's path, untouched.
  let member = null;
  try {
    member = getMember(db, callerSessionId);
  } catch {
    member = null; // expected: no program_members table -> nothing local serves this caller
  }
  if (member) return null;
  const claim = activeClaim(db, callerSessionId);
  if (!claim || !claim.homeInstanceId) return null;
  // The report buffer is the LAUNCHED lane's (v103's `origin='launched'`). An adopted
  // (`origin='joined'`) lane keeps the earlier `machine_unreachable` refusal byte for byte — its
  // existing tests pin that, and a joined lane's home is still the only writer of its reports.
  return forwardCall({ req, res, url, deps: d, callerSessionId, claim, launchedRemote: claimOriginOf(db, callerSessionId) === 'launched' });
}

/** v103's claim `origin` for this session, or '' when the column/row is absent (an old database reads
 *  as "not launched", i.e. the earlier refusal). NEVER THROWS. */
function claimOriginOf(db, sessionId) {
  if (!db || typeof db.prepare !== 'function' || !sessionId) return '';
  try {
    const row = db.prepare("SELECT origin FROM program_member_claims WHERE ctm_session_id = ? AND state = 'active'")
      .get(String(sessionId));
    return row ? String(row.origin || '') : '';
  } catch {
    return ''; // expected: a pre-v103 database has no origin column -> not a launched lane
  }
}

/** How deep the family note walks an answer payload (a program route answers a handful of
 *  levels; a runaway structure is left alone rather than walked forever). */
const FAMILY_NOTE_MAX_DEPTH = 6;
/** Only PROSE fields an agent reads take the note; a machine-read value (an id, a tool name in a
 *  `tool` field, a status) is never touched, even when it equals a registered tool name. */
const FAMILY_NOTE_FIELDS = new Set(['brief_text', 'text', 'question', 'answer', 'message']);

/**
 * `appendFamilyNote` over the prose fields of an answer payload, structurally identical
 * otherwise. The HOME rendered this text in its own spelling of every tool name, and this machine (the
 * member's TL) has to read those names, so the note rides on the text the agent is about to read. A
 * payload with nothing to note comes back as the SAME value, uncopied.
 */
function noteAnswerPayload(value, depth = 0, key = '') {
  if (typeof value === 'string') return FAMILY_NOTE_FIELDS.has(key) ? appendFamilyNote(value) : value;
  if (value === null || typeof value !== 'object' || depth >= FAMILY_NOTE_MAX_DEPTH) return value;
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const next = noteAnswerPayload(item, depth + 1, key);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? mapped : value;
  }
  let changed = false;
  const out = {};
  for (const [field, item] of Object.entries(value)) {
    const next = noteAnswerPayload(item, depth + 1, field);
    if (next !== item) changed = true;
    out[field] = next;
  }
  return changed ? out : value;
}

/**
 * Buffer ONE report forward the home could not receive. The row is keyed by the SAME `delivery_id`
 * the failed `program.call` used, so the drain re-sends the original request and the home's
 * `program_inbox` answers its stored result instead of appending a second report. A store that cannot be
 * reached answers `false` (the caller then refuses as before — a report is never silently dropped).
 * @returns {boolean} true when the row is buffered (or was already there)
 */
function queueReportForward(deps, { deliveryId, homeInstanceId, method, path, callerSessionId, body }) {
  let db = null;
  try {
    db = typeof deps.db === 'function' ? deps.db() : deps.db;
  } catch {
    db = null; // expected: no program handle resolves -> nothing to buffer into
  }
  if (!db || typeof db.prepare !== 'function') return false;
  try {
    ensureForwardOutboxStore(db);
    enqueueForwardOutbox(db, {
      deliveryId, homeInstanceId, method, path, callerSessionId, body,
      nextRetryAtMs: Date.now(), createdAtMs: Date.now(),
    });
    return true;
  } catch (error) {
    // REPORT: a buffer we could not write means the report is REFUSED, not silently lost — the caller
    // answers the transport refusal unchanged, so the TL retries.
    console.error('[program-tl-forward] could not buffer a report forward:', (error && error.message) || error);
    return false;
  }
}

/**
 * ONE `program.call` for this request, answered with the home's `{status, payload}`. Every
 * failure path answers a REFUSAL — never a local retry — EXCEPT the one that buffers: a REPORT
 * (`POST /api/programs/lanes/report`) the home could not receive is written to the box's outbox and
 * answered `{ok:true, queued:true}`.
 */
async function forwardCall({ req, res, url, deps, callerSessionId, claim, launchedRemote = false }) {
  const method = String((req && req.method) || '').toUpperCase();
  let body = {};
  if (method !== 'GET' && method !== 'HEAD') {
    try {
      body = (await deps.readBody(req)) || {};
    } catch (error) {
      // The local handler's own 400 for an unreadable body — the forward never invents a body.
      void error;
      return deps.respond(res, 400, { ok: false, code: 'invalid_request', message: 'Invalid JSON body.' });
    }
  }
  const path = String((url && url.pathname) || '');
  // The delivery id is minted ONCE here so a buffered report re-sends the SAME id (the home's inbox
  // dedupes on it) — the row and the inline request carry one id.
  const deliveryId = `${selfIdOf(deps)}:call:${crypto.randomUUID()}`;
  const answer = await sendCall({
    deps,
    machineInstanceId: claim.homeInstanceId,
    callerSessionId,
    args: { delivery_id: deliveryId, method, path, query: queryOf(url), body },
  });
  if (answer && answer.ok === true) {
    // The home rendered this payload; the note is appended to the text of the answer before
    // this machine's TL reads it (nothing else about the answer moves).
    return deps.respond(res, Number(answer.result.status) || 502, noteAnswerPayload(answer.result.payload) || {});
  }
  const code = String((answer && answer.code) || 'call_failed');
  // The ONE buffered failure — a LAUNCHED remote lane's report whose home is unreachable. Every
  // other path (a local lane, an adopted joined lane, a non-report route) refuses exactly as before.
  if (launchedRemote && method === 'POST' && path === REPORT_FORWARD_PATH && UNREACHABLE_CODES.has(code)
    && queueReportForward(deps, { deliveryId, homeInstanceId: claim.homeInstanceId, method, path, callerSessionId, body })) {
    return deps.respond(res, 200, { ok: true, queued: true });
  }
  return deps.respond(res, refusalStatus(code), {
    ok: false, code, message: String((answer && answer.message) || code),
    next_step: 'The program lives on another machine and it could not be reached; retry once it is up.',
  });
}

/** One op send, never rejecting: a missing transport is a named refusal, not a throw into a route. */
async function sendCall({ deps, machineInstanceId, callerSessionId, args }) {
  if (typeof deps.sendToMachine !== 'function') {
    return { ok: false, code: 'bridge_not_wired', message: 'no peer transport is wired on this machine' };
  }
  try {
    const answer = await deps.sendToMachine({ machineInstanceId, callerSessionId, op: 'program.call', args });
    if (!answer || answer.ok !== true) return answer || { ok: false, code: 'call_failed', message: 'no answer' };
    // The home answers `{status, payload}` (lib/program/peer-handlers.js#callHandler). Anything else is
    // a peer that does not speak this op.
    const result = answer.result && typeof answer.result === 'object' ? answer.result : null;
    if (!result || !Number.isFinite(Number(result.status))) {
      return { ok: false, code: 'call_failed', message: 'the peer answered no status' };
    }
    return { ok: true, result: { status: Number(result.status), payload: result.payload } };
  } catch (error) {
    // REPORT: the transport is documented never to reject; a reject is still a named refusal here.
    return { ok: false, code: 'call_failed', message: String((error && error.message) || error) };
  }
}

/**
 * The production deps object for `wrapRoutes`, built from lib/api/programs.js's own bindings —
 * kept HERE so that file (at its line ceiling) needs one line rather than a six-field literal. Every
 * reader is taken lazily: `getDeps()` is the api module's live `_deps`, so a late `configure()` is
 * seen, and `productionPeerDeps()` is only called when no injected peer bundle exists.
 * @param {{enabled:Function, getDeps:Function, coreHandle:Function, readBody:Function, respond:Function,
 *   productionPeerDeps:Function}} bindings
 */
function createForwardDeps(bindings) {
  const b = bindings || {};
  const deps = (typeof b.getDeps === 'function' ? b.getDeps() : null) || {};
  const peer = deps.peerDeps && typeof deps.peerDeps === 'object' ? deps.peerDeps : null;
  const peerOf = () => peer || b.productionPeerDeps();
  return {
    enabled: b.enabled,
    db: () => b.coreHandle((b.getDeps() || {}).dbModule),
    readBody: (req) => b.readBody(req, b.getDeps()),
    respond: (res, status, payload) => b.respond(res, status, payload),
    // Lazy: `productionPeerDeps()` (and the hub-bridge require behind it) is only reached on a request
    // that actually forwards — never on the local path.
    sendToMachine: (req) => peerOf().sendToMachine(req),
    selfInstanceId: () => peerOf().selfInstanceId(),
  };
}

/**
 * Wrap a route array so the forward is checked FIRST and the original handler runs untouched
 * when it is not. `deps` is a thunk (read at dispatch time, so a late `configure()` is seen) or an
 * object:
 *   { enabled, db, readBody, respond, sendToMachine, selfInstanceId }
 * The route descriptors' `method`/`path`/`regex` are preserved verbatim — only `handler` is wrapped —
 * so every pinned route surface and the api-router golden are unchanged.
 */
function wrapRoutes(routes, deps) {
  const depsOf = () => (typeof deps === 'function' ? deps() : deps) || {};
  return (Array.isArray(routes) ? routes : []).map((route) => ({
    ...route,
    handler: (req, res, url, params) => {
      const pending = beforeRoute({ req, res, url, deps: depsOf() });
      return pending === null ? route.handler(req, res, url, params) : pending;
    },
  }));
}

/** The internal read's own SQL: the caller's `git_push` rows plus the program's ACTIVE standing rows.
 *  The LOCAL twin is lib/api/permissions.js#readPushGrants (same two statements) — and it is the twin
 *  this one must MATCH ROW FOR ROW: push-guard decides on the `toGrantRow` shape (camelCase
 *  `programId`/`granteeSessionId`/`expiresAtMs`/`target`), so a raw snake_case row would read as "not
 *  this program" / "not this grantee" and every forwarded grant would silently never match. Every
 *  failure is an EMPTY list (a denial, never an allow). */
function localGrantRows(db, sessionId, programId) {
  if (!db || typeof db.prepare !== 'function' || !sessionId) return [];
  const rows = [];
  try {
    rows.push(...db.prepare("SELECT * FROM program_grants WHERE grantee_session_id = ? AND action = 'git_push'")
      .all(String(sessionId)).map(toGrantRow).filter(Boolean));
  } catch {
    return []; // expected: no program_grants table yet (a CTM that never ran a program) -> no grant
  }
  if (programId) {
    try {
      rows.push(...db.prepare("SELECT * FROM program_grants WHERE grantee_session_id = ? AND action = 'git_push' AND state = 'active'")
        .all(standingGrantee(programId)).map(toGrantRow).filter(Boolean));
    } catch {
      void 0; // expected: same — no program_grants table, so no standing grant exists
    }
  }
  return rows;
}

/**
 * Member side: the grant rows the push guard needs, read from the HOME through the same forward
 * (`program.call` → the internal path). `{ok:true, grants, readyTargets}` or `{ok:false, code}` — the
 * caller refuses the push on `ok:false` (fail closed, which is today's rule for a missing grant).
 *
 * `readyTargets` is the answer's second half and NOT decoration: a program-wide STANDING grant is only
 * spendable against a sha the lane declared READY first (push-guard's), and that report row — like
 * the grant row — lives on the home (the lane writes it through this same forward). Read
 * locally, a claim-backed lane would see no READY report and every standing grant would answer
 * `standing_grant_needs_ready_report` forever, which is the gap this closes.
 */
async function readRemoteGrants({ claim, callerSessionId, programId, deps }) {
  const machineInstanceId = String((claim && claim.homeInstanceId) || '');
  if (!machineInstanceId) return { ok: false, code: 'no_home' };
  const answer = await sendCall({
    deps,
    machineInstanceId,
    callerSessionId,
    args: {
      delivery_id: `${selfIdOf(deps)}:call:${crypto.randomUUID()}`,
      method: 'POST',
      path: MEMBER_GRANTS_PATH,
      query: { program_id: String(programId || '') },
      body: {},
    },
  });
  if (!answer.ok) return { ok: false, code: answer.code };
  if (Number(answer.result.status) !== 200) return { ok: false, code: 'grants_unavailable' };
  const payload = answer.result.payload && typeof answer.result.payload === 'object' ? answer.result.payload : {};
  const grants = Array.isArray(payload.grants) ? payload.grants : [];
  const readyTargets = Array.isArray(payload.ready_push_targets) ? payload.ready_push_targets : [];
  return { ok: true, grants, readyTargets };
}

/**
 * Member side: spend ONE use of a STANDING grant that lives on the home. The row is
 * the home's, so the spend is the home's — through the internal consume op, which runs the home's real
 * consume route and its single owner mutation. `{ok:true, consumed_uses}` or `{ok:false, code}`: every
 * failure — unreachable home, no such grant, already spent, a malformed answer — is a DENY at the push
 * guard (fail closed; a grant must never be usable twice).
 */
async function consumeRemoteGrant({ claim, callerSessionId, grantId, use, deps }) {
  const machineInstanceId = String((claim && claim.homeInstanceId) || '');
  if (!machineInstanceId) return { ok: false, code: 'no_home' };
  const id = String(grantId || '');
  if (!id) return { ok: false, code: 'grant_required' };
  const answer = await sendCall({
    deps,
    machineInstanceId,
    callerSessionId,
    args: {
      delivery_id: `${selfIdOf(deps)}:call:${crypto.randomUUID()}`,
      method: 'POST',
      path: MEMBER_GRANT_CONSUME_PATH,
      query: {},
      body: { grant_id: id, result: use && typeof use === 'object' ? use : {} },
    },
  });
  if (!answer.ok) return { ok: false, code: answer.code };
  const payload = answer.result.payload && typeof answer.result.payload === 'object' ? answer.result.payload : {};
  if (Number(answer.result.status) !== 200 || payload.ok !== true) {
    return { ok: false, code: String(payload.code || 'consume_failed') };
  }
  return { ok: true, consumed_uses: Number(payload.consumed_uses) || 0 };
}

/**
 * HOME side: run ONE forwarded call through the real program routes. NOT reachable from HTTP —
 * no route is registered for it, it takes no request object, and `callerSessionId`/`viaMachine` are
 * arguments the op handler passes from the hub-attested `callCtx`. A request-shaped object can
 * therefore never name the caller or the forwarding machine.
 *
 * @param {{method:string, path:string, query?:object, body?:object, callerSessionId:string, viaMachine:string}} args
 * @param {{dispatchApi:Function, readBody:Function, respond:Function, db:Function}} deps
 * @returns {Promise<{status:number, payload:object}>} never rejects
 */
async function dispatchInternal(args = {}, depsOrThunk = {}) {
  const deps = typeof depsOrThunk === 'function' ? depsOrThunk() : depsOrThunk;
  let method = String(args.method || '').toUpperCase();
  let path = String(args.path || '');
  let body = args.body;
  const callerSessionId = String(args.callerSessionId || '');
  const viaMachine = String(args.viaMachine || '');
  if (!callerSessionId) return { status: 400, payload: { ok: false, code: 'caller_required' } };
  // The namespace guard: this can never run another group's route, whatever it is asked for.
  if (!path.startsWith(PROGRAM_PATH_PREFIX)) {
    return { status: 404, payload: { ok: false, code: 'route_unknown' } };
  }
  if (path === MEMBER_GRANTS_PATH) {
    const db = typeof deps.db === 'function' ? deps.db() : deps.db;
    const programId = (args.query && args.query.program_id) || '';
    return {
      status: 200,
      payload: {
        ok: true,
        grants: localGrantRows(db, callerSessionId, programId),
        // The lane's READY push targets, read HERE because the report rows are the home's.
        ready_push_targets: listReadyPushTargets(db, programId, { laneSessionId: callerSessionId }),
      },
    };
  }
  if (path === MEMBER_GRANT_CONSUME_PATH) {
    // The internal consume REWRITES itself onto the home's real consume route and falls through
    // to the same runner below — so the grant's single owner mutation stays the store's, the caller is
    // still the hub-attested `callerSessionId`, and this op remains a path no route table contains.
    const grantId = String((body && body.grant_id) || '');
    if (!grantId) return { status: 400, payload: { ok: false, code: 'grant_required' } };
    method = 'POST';
    path = GRANT_CONSUME_ROUTE(grantId);
    body = { result: body && body.result };
  }
  if (path === LANE_APPROVAL_RAISED_PATH || path === LANE_DIALOG_RAISED_PATH) {
    // The HOME half of a LAUNCHED remote lane's EM-tier approval or blocking dialog. The box
    // forwards the RAISE here; the home raises the SAME `lane.approval`/owner question
    // (lib/program/lane-approvals.js#handleInternalLaneApprovalRaised / #handleInternalLaneDialogRaised)
    // a local lane raises, and re-derives the lane from the hub-attested `(viaMachine, callerSessionId)`
    // — the body names ids only, never the caller.
    if (path === LANE_DIALOG_RAISED_PATH) {
      return handleInternalLaneDialogRaised(body && typeof body === 'object' ? body : {}, {
        callerSessionId, viaMachine, seams: deps.seams,
      });
    }
    return handleInternalLaneApprovalRaised(body && typeof body === 'object' ? body : {}, {
      callerSessionId, viaMachine, seams: deps.seams,
    });
  }
  if (typeof deps.dispatchApi !== 'function') {
    return { status: 503, payload: { ok: false, code: 'router_unavailable' } };
  }
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(args.query && typeof args.query === 'object' ? args.query : {})) {
    for (const one of Array.isArray(value) ? value : [value]) {
      if (one !== undefined && one !== null) search.append(key, String(one));
    }
  }
  const url = new URL(`${path}${search.toString() ? `?${search}` : ''}`, 'http://ctm.internal');
  const req = Readable.from([Buffer.from(JSON.stringify(body && typeof body === 'object' ? body : {}), 'utf8')]);
  req.method = method;
  req.url = `${url.pathname}${url.search}`;
  req.headers = { 'x-ctm-session-id': callerSessionId, 'content-type': 'application/json' };
  // STAMPED HERE, never read off a request: the one field that lets a program route run without the
  // runtime bearer (lib/api/programs.js#requireRuntimeBearer).
  req.ctmProgramVia = viaMachine;
  const captured = { status: 0, payload: null };
  const res = {
    headersSent: false,
    statusCode: 0,
    writeHead(status) { captured.status = Number(status) || 0; this.statusCode = captured.status; this.headersSent = true; },
    end(payload) {
      this.headersSent = true;
      if (payload === undefined || payload === null || captured.payload !== null) return;
      try {
        captured.payload = JSON.parse(String(payload));
      } catch {
        captured.payload = { ok: false, code: 'call_unrenderable' }; // expected: a non-JSON answer
      }
    },
  };
  let handled = false;
  try {
    handled = await deps.dispatchApi(req, res, url);
  } catch (error) {
    // REPORT: a throwing route is the caller's 500 with a typed code — never a rejected op.
    console.error('[program-tl-forward] forwarded call failed:', (error && error.message) || error);
    return { status: 500, payload: { ok: false, code: 'call_failed' } };
  }
  if (!handled) return { status: 404, payload: { ok: false, code: 'route_unknown' } };
  return { status: captured.status || 200, payload: captured.payload || {} };
}

module.exports = {
  noteAnswerPayload,
  PROGRAM_TL_FORWARDABLE,
  MEMBER_GRANTS_PATH,
  MEMBER_GRANT_CONSUME_PATH,
  REPORT_FORWARD_PATH,
  matchesForwardable,
  createForwardDeps,
  wrapRoutes,
  beforeRoute,
  dispatchInternal,
  readRemoteGrants,
  consumeRemoteGrant,
  localGrantRows,
  refusalStatus,
};
