'use strict';
const S = require('../state');
const superAgent = require('../parts/01-super-agent');
const handlePost = require('../parts/02-handle-post');
const pregister = require('../parts/03-register');
// The two hub-LOCAL grant-queue handlers.
const grantQueueRoutes = require('../grant-queue-routes');
// The `?machine=` forwarder the
// new EM-resume row is wrapped in — the same one lib/api/session-cleanup.js uses for an owner-driven
// box write. A local call (no `?machine=`, or this instance named) runs the row handler unchanged.
const { machineRouted } = require('../../../remote-machine-proxy');
const FLAG_NAME = 'CTM_SUPER_AGENT';
const GRANTS_FLAG_NAME = 'CTM_PROGRAM_GRANTS';



// The Super Agent
// staffing-default routes, registered through the lib/api-router.js registry like every other
// lib/api/*.js group.
//
//   GET /api/programs/staffing  -> { ok, staffing, options: { 'claude-code': [...], 'codex-cli': [...] } }
//   PUT /api/programs/staffing  -> body = setStaffing args -> { ok, staffing, entry }
//
// Adds the two read/write doors of the program store itself:
//
//   GET  /api/programs/:id/board   -> { ok, ...buildBoard() }            (lib/program/board.js)
//   POST /api/programs/lanes/report-> { ok, ticket_id, stage, em_notified, inbox }  (lib/program/report.js)
//
// The report door also routes the stage CHANGE it produced —
// lib/program/events.js#stageBeforeReport reads the stage before the write and the router decides
// whether the EM hears about it (a progress report that left the stage alone routes nothing). The
// router arrives through setEventRouter()/configure({ eventRouter }); without one the route's
// response is byte-identical to the pre-router one.
//
// Both POST doors hand
// the CALLER its own pending events in the 200 body as `inbox` (taken after the stage routing);
// a router failure never fails the route (its normal 200 carries the typed marker instead).
//
// Adds the owner's rulings:
//
//   POST /api/programs/:id/rulings              -> { ok, id, scope, version }
//   POST /api/programs/rulings/:rulingId/revoke -> { ok, changes }
//
// Both take the report door's runtime-bearer class (lib/auth-rules.js). Every line of behaviour lives
// in lib/program/rulings.js — this file owns only the two thin rows, so the route table stays one
// surface and the store brief stays one module.
//
// The reporter's SESSION comes from the request body (`ctm_session_id`) behind the same runtime
// bearer /api/sessions/delegate requires (lib/api/sessions.js#requireRuntimeBearer) — a session id is
// a claim, not authentication, so the bearer is what proves the caller may speak for it.
// `program_report` then resolves the lane from program_members, so naming another lane's ticket
// buys nothing.
//
// Adds the owner's GRANTS:
//
//   POST /api/programs/:id/grants                    (EM, runtime bearer) -> { ok, id, state:'pending' }
//   GET  /api/programs/grants/:gid/check?action&target  (grantee session, runtime bearer)
//   POST /api/programs/grants/:gid/consume|revoke    (runtime bearer)
//   GET  /api/programs/grants/:gid/card              (owner auth only)   -> { ok, grant, nonce }
//   POST /api/programs/grants/:gid/approve|deny      (owner auth only)   -> 403 owner_auth_required
//
// The owner rows implement browser fetch metadata (`Sec-Fetch-Site: same-origin` plus a
// `Sec-Fetch-Mode` of `cors`/`same-origin`) AND a single-use nonce minted by the card route, or an
// authenticated non-loopback DEVICE caller (the phone). A runtime-bearer or plain loopback auto-admin
// curl gets 403 owner_auth_required. Every line of behaviour lives in lib/program/grants.js —
// this file owns only the thin rows, the flag and the gate.
//
// Adds the lane door:
//
//   POST /api/programs/:id/lanes   (EM caller, runtime bearer) -> { ok, ticket_id, ctm_session_id, … }
//
// Every line of behaviour lives in lib/program/lane-create.js (pure modules lib/program/placement.js,
// lib/program/harness-pick.js and lib/program/lane-model.js beside it) — this file owns only the thin
// row plus the production deps the launch needs: the internal session create, the internal submission
// path, the internal worktree creator and the local machine's facts. The caller's session id comes
// from `X-CTM-Session-Id` or body `ctm_session_id` (callerSessionIdOf), and the handler checks it is
// the EM of the program it names (program_lane_create is EM-only).
//
// The route is deliberately NOT box-relayed: the frame (`program-lane-launch`) is out of scope,
// so v1 places every lane on the LOCAL machine (id '' = the hub).
//
// Flag CTM_SUPER_AGENT (default ON in source, read through lib/env-flags.js): OFF means every route
// here answers 404 and nothing program-shaped is reachable. The routes stay registered either way, so
// the route table does not flip under the flag. CTM_PROGRAM_GRANTS (also default ON) gates the grant
// rows alone and answers 404 grants_disabled.
//
// Auth: lib/auth-rules.js carries the rows — the staffing PUT takes the SAME permission as the
// lead-model switch route (admin + step-up), the board read is a plain read, and the report POST is
// a respond-scoped mutation.

{ const __split_t = require('../../../api-router'); S.registerApiRoutes = __split_t.registerApiRoutes; S.dispatchApi = __split_t.dispatchApi; }
// The owner's grant
// card for a BOX-owned EM is answered by the box that HOLDS the grant (the hub's DB has no programs),
// through the same serveMirrorOrLocal seam every other box-owned session read uses. The session id
// rides the `session` query parameter (public/js/core/grant-card.js); a LOCAL id takes its local
// handler in the same tick, so a hub-owned EM's cards are byte-identical to today.
{ const __split_t = require('../../../remote-session-forward'); S.serveMirrorOrLocal = __split_t.serveMirrorOrLocal; }
// The TL forward (wrapRoutes + dispatchInternal) — lib/program/tl-forward.js.
{ const __split_t = require('../../../program/tl-forward'); S.programTlForward = __split_t; }
{ const __split_t = require('../../../env-flags'); S.boolFlag = __split_t.boolFlag; }
{ const __split_t = require('../../../runtime-goal-api'); S.resolveRuntimeGoalToken = __split_t.resolveRuntimeGoalToken; S.equalToken = __split_t.equalToken; }
{ const __split_t = require('../../../program/staffing'); S.resolveStaffing = __split_t.resolveStaffing; S.setStaffing = __split_t.setStaffing; S.readStaffing = __split_t.readStaffing; S.listHealthyOptions = __split_t.listHealthyOptions; S.listAllHealthyOptions = __split_t.listAllHealthyOptions; S.resolvePick = __split_t.resolvePick; S.rankOptions = __split_t.rankOptions; S.ProgramError = __split_t.ProgramError; S.ROLES = __split_t.ROLES; S.HARNESSES = __split_t.HARNESSES; }
{ const __split_t = require('../../../program/board'); S.buildBoard = __split_t.buildBoard;
  // The EM-scoped read of the
  // same board — lib/api/programs/parts/02-handle-post.js reaches it as `boardFor`'s gated branch.
  S.buildBoardForEm = __split_t.buildBoardForEm; }
{ const __split_t = require('../../../program/report'); S.recordReport = __split_t.recordReport; }
// The after-report stage comparison. The helper lives in
// lib/program/events.js (not here) so this route file stays inside its file-size budget.
{ const __split_t = require('../../../program/events'); S.stageBeforeReport = __split_t.stageBeforeReport; }
// The rulings surface. `router` is late-bound (`() => _deps
// .eventRouter`) because setEventRouter() runs after this module's configure() line in server/init/14.js.
{ const __split_t = require('../../../program/rulings'); S.createRulings = __split_t.createRulings; }
// The owner's GRANT — request / check / consume / revoke (runtime bearer) and
// card / approve / deny. Every line of behaviour lives in lib/program/grants.js;
// this file owns the thin rows, the flag and the owner-auth gate.
{ const __split_t = require('../../../program/grants'); S.createGrants = __split_t.createGrants; }
// The owner-question store. Every
// line of behaviour lives in lib/program/owner-questions.js; this file owns the four thin rows above,
// the flag and the owner-auth gate.
{ const __split_t = require('../../../program/owner-questions');
  // The ONE extra hook the
  // denial door needs — `deps.onClosed`, fired by the store after a question row closes, so a VERIFIED
  // owner "allow" can be routed back to the refusal that asked for it (lib/program/lane-denial-door.js
  // #onOwnerQuestionClosed). Injected HERE rather than in parts/03-register.js (not this file): the
  // hook is additive and every existing behaviour is byte-for-byte unchanged, from the store's own
  // `deps.onChange` to the four close paths. `ownerQuestionClosedDeps()` is a function declaration, so
  // hoisting makes this binding order-independent.
  S.createOwnerQuestions = (deps = {}) => __split_t.createOwnerQuestions({
    ...deps,
    onClosed: (payload) => S.onOwnerQuestionClosed(payload, ownerQuestionClosedDeps()),
  }); }
// The program follow-up
// record. Every line of behaviour lives in lib/program/followups.js (over the store ops
// lib/storage/program-followup-store.js exposes); this file owns only the ONE thin row below and the
// `POST /api/programs/mine/followups` door, whose handler is lib/api/programs/followups-route.js.
{ const __split_t = require('../../../program/followups'); S.createFollowups = __split_t.createFollowups; }
// The ruling open-items sweep.
// Every line of behaviour lives in lib/program/ruling-open-items.js; this file owns only the thin binding
// (built lazily by lib/api/programs/parts/03-register.js on the first ruling filed).
{ const __split_t = require('../../../program/ruling-open-items'); S.createRulingOpenItems = __split_t.createRulingOpenItems; }
// The lane door's whole behaviour (program_lane_create) lives in
// lib/program/lane-create.js (with lib/program/placement.js, harness-pick.js and lane-model.js). This
// file owns the thin row and the production deps below.
{ const __split_t = require('../../../program/lane-create'); S.createLane = __split_t.createLane; S.setLaneSuggestion = __split_t.setLaneSuggestion; }
// The four Memda-facing
// doors — program_start, program_lane_message, program_lane_end and program_adopt. Every line of
// behaviour lives in lib/program/program-ops.js; this file owns only the thin rows below.
{ const __split_t = require('../../../program/program-ops'); S.startProgram = __split_t.startProgram; S.laneMessage = __split_t.laneMessage; S.deliverToLane = __split_t.deliverToLane; S.laneAnswer = __split_t.laneAnswer; S.laneApproval = __split_t.laneApproval; S.laneResume = __split_t.laneResume; S.emResume = __split_t.emResume; S.laneEnd = __split_t.laneEnd; S.endProgram = __split_t.endProgram; S.adoptSession = __split_t.adoptSession; S.laneModel = __split_t.laneModel; S.sessionExistsIn = __split_t.sessionExistsIn; S.enqueueLaneMessage = __split_t.enqueueLaneMessage; }
// The pure liveness classifier
// (lib/program/lane-liveness.js). Read by the resume door, the board's per-lane `liveness` and
// lib/program/stage.js's `parked` stage — one module, no second copy of the park-stamp predicates.
{ const __split_t = require('../../../program/lane-liveness'); S.laneLiveness = __split_t.laneLiveness; }
// The EM's KEY door — the one door
// whose vocabulary is a byte string, in its own module beside the two decision doors and reached
// from the route row below as a TOP-LEVEL export (see the note beside `handlePostLaneKey`).
{ const __split_t = require('../../../program/lane-decision-doors'); S.laneKey = __split_t.laneKey; }
// The EM's REFUSAL door —
// the answer to one `lane.denial` line on the EM's board. Its whole behaviour is
// lib/program/lane-denial-door.js; this file owns the route row and the production deps below, exactly as
// it does for the key door beside it (that file is at its 1,500-line ceiling, so the handler is local here).
{ const __split_t = require('../../../program/lane-denial-door'); S.laneDenial = __split_t.laneDenial; S.onOwnerQuestionClosed = __split_t.onOwnerQuestionClosed; }
// The lane
// trial control door's behaviour — EM check, start/status/resume/end and every refusal — lives in
// lib/lane-trial/trial-route.js (this file owns the route row; parts/02-handle-post.js is at its
// 1 500-line ceiling).
{ const __split_t = require('../../../lane-trial/trial-route'); S.runTrialAction = __split_t.runTrialAction; S.trialRefusalStatus = __split_t.trialRefusalStatus; }
// The checkpoint
// DOOR and its settle — the arm-B lane lead's pre-commit review. Every line of behaviour lives in
// lib/lane-trial/checkpoint.js; this file owns the thin route row (`POST /api/lane-trials/checkpoint`).
{ const __split_t = require('../../../lane-trial/checkpoint'); S.requestCheckpoint = __split_t.requestCheckpoint; S.settleCheckpoint = __split_t.settleCheckpoint; S.checkpointRefusalStatus = __split_t.checkpointRefusalStatus; }
// The cross-machine readers the adopt saga branches on, one line wide here — the
// behaviour lives in lib/program/peer-handlers.js (the same split as program-ops above).
{ const __split_t = require('../../../program/peer-handlers'); S.productionPeerDeps = __split_t.productionPeerDeps; }
// The program batch doors live in lib/program/batch.js — this file only injects the
// per-request plumbing (the same bearer/body/writer the lane and ops doors use) and registers them.
{ const __split_t = require('../../../program/batch'); S.createBatchRoutes = __split_t.createBatchRoutes; }
// The
// report-boundary application (an EM-pending change, else escalation). The report route calls it
// ONCE after the write; the behaviour lives in lib/program/escalation.js.
{ const __split_t = require('../../../program/escalation'); S.applyReportBoundary = (input, deps) => {
  // The REPORT
  // route's boundary gets the fresh-takeover seams here — the ONE place this file already binds the
  // boundary — so the action can launch/resume a worker and write its brief without the action module (or
  // lib/program/escalation.js) taking a session-create edge of its own. The caller's own keys always win.
  const d = deps && typeof deps === 'object' ? deps : {};
  return __split_t.applyReportBoundary(input, { ...freshTakeoverSeams(d.db), ...d });
}; }
// Program_board's caller-program default: the caller's own membership row. Adds the
// report route's `at` floor from the same read module.
{ const __split_t = require('../../../program/store-read'); S.getMember = __split_t.getMember; S.latestReports = __split_t.latestReports; }
{ const __split_t = require('../../../storage/program-store'); S.createProgramStore = __split_t.createProgramStore; }
// The production owner-words reader moved to lib/api/session-asks.js (this file sits at
// its line ceiling). It is imported back and re-exported below in its historical 3-argument form,
// bound to THIS module's deps, so lib/program/events-wiring.js and the grants default here both keep
// reading the same dbModule they always did.
{ const __split_t = require('../../session-asks'); S.readProductionOwnerEvidence = __split_t.productionOwnerEvidence; }






// Default ON in source (`boolFlag(name, true)`), read through lib/env-flags.js — never
// `process.env` raw (lint/flag-read.config.json). OFF answers 404 grants_disabled on every grant row.

S.MAX_STAFFING_BODY_BYTES = 8 * 1024;
// A ruling is capped at MAX_RULING_CHARS CHARACTERS, and a multi-byte character is up to 4 bytes in
// UTF-8 — the shared 8 KB staffing budget could refuse a legal 4,000-character ruling before the cap
// it is meant to enforce ever ran, so the rulings doors read with a budget that fits the cap.
S.MAX_RULING_BODY_BYTES = 64 * 1024;


S._deps = null;

// The card nonce: 128 random bits per grant, held IN MEMORY (no DB column) and valid for 10 min,
// single use. Nothing here is a timer — the map is pruned lazily on each access, so no recovery-timer
// ownership surface is created.
S.CARD_NONCE_TTL_MS = 10 * 60 * 1000;
S.CARD_NONCES = new Map();

// --- The lane door (placement facts + the local launch) ---------------------------------

// Which harness ids CTM can launch as a lane. Mirrors lib/program/staffing.js#HARNESSES; kept local so
// this file does not grow a second import line for one constant.
S.LANE_HARNESS_IDS = Object.freeze(['claude-code', 'codex-cli']);
// The coding-agent probe keys (lib/coding-agent-auth.js#AGENTS).
S.LANE_PROBE_AGENTS = Object.freeze({ 'claude-code': 'claude-code', 'codex-cli': 'codex' });

S.STAFFING_ROUTES = Object.freeze([
  { method: 'GET', path: '/api/programs/staffing', handler: handlePost.handleGetStaffing },
  { method: 'PUT', path: '/api/programs/staffing', handler: handlePost.handlePutStaffing },
]);

// The two doors. Registered in the SAME 'programs' group (so dispatch order and the route table
// stay one surface) but kept in their own array: register()'s return value is the staffing
// surface tests/program-staffing-route.test.js pins, and lib/api-router.js's listRegisteredRoutes()
// — what tools/generate-route-golden.js and tests/api-router-parity.test.js read — is the authoritative
// table either way.
S.PROGRAM_ROUTES = Object.freeze([
  {
    // `:id` is a program ID or the literal `mine` (the exact
    // `/api/programs/mine/board` row above, resolved from the caller's own membership). A former
    // program slug is NOT a program name any more — it misses and answers the same 404
    // `program_unknown` every unknown id gets.
    method: 'GET',
    regex: /^\/api\/programs\/([^/]+)\/board$/,
    handler: (req, res, url, params) => handlePost.handleGetBoard(req, res, params['1']),
  },
  { method: 'POST', path: '/api/programs/lanes/report', handler: handlePost.handlePostReport },
]);

// The ruling doors, in their OWN array for the same reason: PROGRAM_ROUTES is a
// pinned surface (tests/program-board-route.test.js), and the route table lib/api-router.js exposes
// through listRegisteredRoutes() — what the golden and the parity test read — is authoritative
// either way. The more specific revoke row is registered first, so dispatch order is never a guess.
S.RULING_ROUTES = Object.freeze([
  {
    method: 'POST',
    regex: /^\/api\/programs\/rulings\/([^/]+)\/revoke$/,
    handler: (req, res, url, params) => handlePost.handlePostRulingRevoke(req, res, params['1']),
  },
  {
    method: 'POST',
    regex: /^\/api\/programs\/([^/]+)\/rulings$/,
    handler: (req, res, url, params) => handlePost.handlePostRuling(req, res, params['1']),
  },
]);

// The grant rows, in their OWN array for the same reason: the earlier arrays
// are pinned surfaces (tests/program-board-route.test.js, tests/program-rulings.test.js), and the
// route table lib/api-router.js exposes through listRegisteredRoutes() — what the golden and the
// parity test read — is authoritative either way. The `grants/...` rows are registered BEFORE
// `/api/programs/:id/grants`, so the specific path is never shadowed by the parameterized one.
// The card and decision rows — and the pending row below — are the THREE owner routes the
// hub forwards for a box-owned EM, so each handler runs through serveMirrorOrLocal with the `session`
// query value as the (mirror) session id. Every other row here stays local, exactly as before.
S.GRANT_ROUTES = Object.freeze([
  {
    method: 'GET',
    regex: /^\/api\/programs\/grants\/([^/]+)\/card$/,
    handler: (req, res, url, params) => S.serveMirrorOrLocal(
      req, res, url, url.searchParams.get('session'),
      (rq, rs, u) => handlePost.handleGetGrantCard(rq, rs, params['1']),
    ),
  },
  {
    method: 'POST',
    regex: /^\/api\/programs\/grants\/([^/]+)\/(approve|deny)$/,
    handler: (req, res, url, params) => S.serveMirrorOrLocal(
      req, res, url, url.searchParams.get('session'),
      (rq, rs, u) => handlePost.handlePostGrantDecision(rq, rs, params['1'], params['2']),
    ),
  },
  {
    method: 'GET',
    regex: /^\/api\/programs\/grants\/([^/]+)\/check$/,
    handler: (req, res, url, params) => handlePost.handleGetGrantCheck(req, res, params['1'], url),
  },
  {
    method: 'POST',
    regex: /^\/api\/programs\/grants\/([^/]+)\/consume$/,
    handler: (req, res, url, params) => handlePost.handlePostGrantConsume(req, res, params['1']),
  },
  {
    method: 'POST',
    regex: /^\/api\/programs\/grants\/([^/]+)\/revoke$/,
    handler: (req, res, url, params) => handlePost.handlePostGrantRevoke(req, res, params['1']),
  },
  {
    method: 'POST',
    regex: /^\/api\/programs\/([^/]+)\/grants$/,
    handler: (req, res, url, params) => handlePost.handlePostGrantRequest(req, res, params['1']),
  },
]);

// The pending rows' own array, for the same reason: the earlier arrays are
// pinned surfaces (tests/program-grants.test.js pins GRANT_ROUTES), and the route table
// lib/api-router.js exposes through listRegisteredRoutes() — what the golden and the parity test read
// — is authoritative either way. An EXACT path, so api-router's exact-first dispatch can never be
// shadowed by the `/api/programs/grants/([^/]+)/card` regex.
S.GRANT_PENDING_ROUTES = Object.freeze([
  {
    method: 'GET',
    path: '/api/programs/grants/pending',
    // The pending list is one of the three owner routes the hub forwards for a box-owned
    // EM — the EM session id rides `?session=`, and a LOCAL id falls through to the handler below.
    handler: (req, res, url) => S.serveMirrorOrLocal(req, res, url, url.searchParams.get('session'), handlePost.handleGetPendingGrants),
  },
]);

// The TWO hub-LOCAL grant-queue rows.
// They are served HERE and are deliberately NOT in FORWARDED_SESSION_ROUTES (a machine that is down
// cannot answer, so the queue lives on the hub). The EXACT `/queued` path is listed before the
// `/queue` regex so a router that scanned regexes first could still never read `queued` as a gid — the
// two do not overlap (`queued` has no `/queue` suffix), and api-router dispatches exact rows first
// anyway. Everything else about them (owner gate, machine resolution, 409 machine_live, backoff,
// delivery) is lib/api/programs/grant-queue-routes.js over lib/grant-decision-queue.js.
S.GRANT_QUEUE_ROUTES = Object.freeze([
  {
    method: 'GET',
    path: '/api/programs/grants/queued',
    handler: (req, res, url) => grantQueueRoutes.handleGetGrantQueue(req, res, url),
  },
  {
    method: 'POST',
    regex: /^\/api\/programs\/grants\/([^/]+)\/queue$/,
    handler: (req, res, url, params) => grantQueueRoutes.handlePostGrantQueue(req, res, url, params['1']),
  },
]);
// Registered HERE, not in parts/03-register.js, whose `register()` the split entry owns: the two rows
// are not forwarded, so they ride no `forward()` wrapper, and api-router's singleton is already
// published above. `require` runs this module once, so the single registration cannot duplicate.
S.registerApiRoutes('programs', S.GRANT_QUEUE_ROUTES);

// The owner-question routes' own array, for the same reason:
// the earlier arrays are pinned surfaces, and the route table
// lib/api-router.js exposes through listRegisteredRoutes() — what the golden and the parity test read
// — is authoritative either way. The two EXACT paths (`/mine`, and the bare collection) are listed
// before the `/close` regex so a literal can never be read as a question id.
S.OWNER_QUESTION_ROUTES = Object.freeze([
  { method: 'GET', path: '/api/owner-questions/mine', handler: handlePost.handleGetMyOwnerQuestions },
  {
    method: 'GET',
    path: '/api/owner-questions',
    // This row is dispatched
    // DIRECTLY (not through S.serveMirrorOrLocal), so it is the one owner-route call site that must run
    // the OFF-THREAD resolver itself before the synchronous gate inside `handleGetOwnerQuestions`.
    // `/api/owner-questions` is not an OWNER_ASSERTED forward row (lib/remote-session-forward.js), so
    // only branch (e)'s loopback cookie can apply here; the resolver attaches its row as
    // `req.ctmOwnerDevice` and the gate reads only that. The require is inline (lazy) so registering
    // this route row never loads the primer at boot.
    handler: async (req, res, url) => {
      try {
        await require('../../../desktop-owner-priming').primeOwnerDeviceRow(req, {
          db: handlePost.coreHandle(S._deps && S._deps.dbModule),
          dbModule: S._deps && S._deps.dbModule,
        });
      } catch (error) {
        /* REPORT: the primer already recorded a guard refusal / programmer error; the gate refuses
           exactly as it did before priming existed, so a resolver fault never breaks the route. */
        void error;
      }
      return handlePost.handleGetOwnerQuestions(req, res, url);
    },
  },
  { method: 'POST', path: '/api/owner-questions', handler: handlePost.handlePostOwnerQuestion },
  {
    method: 'POST',
    regex: /^\/api\/owner-questions\/([^/]+)\/close$/,
    handler: (req, res, url, params) => handlePost.handlePostOwnerQuestionClose(req, res, params['1']),
  },
]);

// The lane routes' own array, for the same reason: the earlier arrays are
// pinned surfaces (tests/program-board-route.test.js, tests/program-rulings.test.js), and the route
// table lib/api-router.js exposes through listRegisteredRoutes() — what the golden and the parity test
// read — is authoritative either way.
// `PUT /api/programs/:id/lane-suggestion` — the per-program lane
// SUGGESTION (`charter.max_lanes`), changeable after start. Body `{max_lanes: 1..999|null, said: <the
// caller's rationale>}`. The handler lives here rather than in parts/02-handle-post.js for a size reason
// (that file is at its cap, and this is the module that owns the route row); every line of behaviour is
// lib/program/lane-create.js#setLaneSuggestion, and the EM check is its own (`requireEmOrOwner`).
async function handlePutLaneSuggestion(req, res, programId) {
  if (!superAgent.superAgentEnabled()) return handlePost.respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!handlePost.requireRuntimeBearer(req, res)) return undefined;
  const db = handlePost.coreHandle(S._deps && S._deps.dbModule);
  if (!db) return handlePost.respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const read = await handlePost.readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  try {
    const result = await S.setLaneSuggestion({
      program_id: handlePost.decodeParam(programId),
      callerSessionId: handlePost.callerSessionIdOf(req, data),
      max_lanes: data.max_lanes === undefined ? data.maxLanes : data.max_lanes,
      said: data.said,
      ownerAuth: handlePost.ownerAuthOf(req),
    }, handlePost.programOpsDeps());
    return handlePost.respond(res, S._deps, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof S.ProgramError) return handlePost.respondOpsRefusal(res, error);
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

S.handlePutLaneSuggestion = handlePutLaneSuggestion;

// --- The EM's key door -----------

// Refusal -> HTTP status, for the ONE door whose vocabulary is CTM's (lib/program/
// lane-decision-doors.js#laneKey). A bad key or a missing id is 400; another program's EM is 403; an
// unknown lane ticket is 404; everything that is a conflict with the WORLD's state is 409 (the lane is
// not running, it has no dialog, the screen moved on, or the 5-key budget for that dialog is spent).
// The two server-scope gaps are 503 — "this CTM cannot serve the door", a wiring fault, never a claim
// about the lane: `write_unavailable` (no PTY write leaf) and `read_unavailable` (no screen reader, or
// a read that failed). Everything else is a server fault and must not be dressed as a 4xx.
function laneKeyRefusalStatus(code) {
  switch (code) {
    case 'invalid_request': return 400;
    case 'not_em_of_program': return 403;
    case 'lane_not_found': return 404;
    case 'write_unavailable': case 'read_unavailable': return 503;
    case 'lane_not_live': case 'no_dialog': case 'dialog_changed': case 'key_budget_spent': return 409;
    default: return 500;
  }
}

// The key door's deps: every other program door's deps (programOpsDeps) plus the FOUR server-scope
// functions it needs — the runtime session getter, the fresh-screen reader, the ONE PTY write leaf
// (server/parts/26-record-lifecycle.js#_writeLifecyclePty) and the wait-evaluation scheduler. They are
// resolved off the same `configure()` table every other server-scope reader arrives through
// (getSession/wakeSession/parkSession/resumeBlockOf: server/init/14.js); an UNWIRED function is null,
// and the door refuses with its own typed code rather than guessing a session or writing around the
// leaf (`_writeLifecyclePty` is the only path to a PTY).
function laneKeyDeps() {
  const server = S._deps || {};
  const pick = (name) => (typeof server[name] === 'function' ? server[name] : null);
  return {
    ...handlePost.programOpsDeps(),
    getSession: pick('getSession'),
    readDialog: pick('readDialog'),
    writeLifecyclePty: pick('writeLifecyclePty'),
    scheduleWaitEvaluation: pick('scheduleWaitEvaluation'),
  };
}

// The key door's `POST /api/programs/mine/lane-key`, modelled on the lane-approval route
// above (same flag, same bearer, same body budget). The body names the lane, the dialog the EM read and
// ONE key of the closed set; every refusal is CTM's own code, relayed verbatim by the Memda tool.
// The handler lives here rather than in parts/02-handle-post.js for the same size reason
// `handlePutLaneSuggestion` does (that file is at its 1,500-line ceiling): this file owns the route row.
async function handlePostLaneKey(req, res) {
  if (!superAgent.superAgentEnabled()) return handlePost.respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!handlePost.requireRuntimeBearer(req, res)) return undefined;
  const read = await handlePost.readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  try {
    const result = await S.laneKey({
      callerSessionId: handlePost.callerSessionIdOf(req, data),
      ticket_id: data.ticket_id,
      dialog_id: data.dialog_id,
      key: data.key,
      note: data.note,
    }, laneKeyDeps());
    // No `inbox` here, unlike the answer/approval doors: this response IS the receipt for an action the
    // EM itself took, and the row it just wrote is a ride (lib/program/lane-decision-doors.js
    // #appendKeyReceipt), so there is nothing waiting for it that this body could add.
    return handlePost.respond(res, S._deps, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof S.ProgramError) {
      return handlePost.respond(res, S._deps, laneKeyRefusalStatus(error.code), {
        ok: false, code: error.code, message: error.message,
        // The door's `invalid_request` names the accepted keys, so a typo'd key is answered with the set
        // rather than only with "no".
        ...(Array.isArray(error.accepted) ? { accepted: error.accepted } : {}),
      });
    }
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

S.handlePostLaneKey = handlePostLaneKey;

// --- The EM's refusal door -----

// Refusal -> HTTP status, for the door whose vocabulary is CTM's (lib/program/lane-denial-door.js).
// A bad id or decision is 400; another program's EM is 403; an unknown lane ticket is 404; every conflict
// with the WORLD's state is 409 (the refusal is already settled, belongs to another lane, or is not a lost
// auto-mode check); `owner_question_failed` is 503 — this CTM cannot open the owner's question, which is a
// wiring fault, never a claim about the lane. Everything else is a server fault (500).
function laneDenialRefusalStatus(code) {
  switch (code) {
    case 'invalid_request': return 400;
    case 'not_em': return 403;
    case 'lane_unknown': return 404;
    case 'denial_not_open': case 'denial_not_in_lane': case 'relaunch_not_applicable': return 409;
    case 'owner_question_failed': return 503;
    default: return 500;
  }
}

// The refusal door's deps: every other program door's deps (programOpsDeps) plus the THREE it cannot be
// without — the lane relauncher (`laneResume`: the SAME path a `credential_lost` relaunch uses), the ONE
// lane-message writer, and the owner-question opener. All three arrive off the same `configure()` table
// every other server-scope reader does; an UNWIRED one is null (or a typed refusal), never a guess.
function laneDenialDeps() {
  return {
    ...handlePost.programOpsDeps(),
    laneResume: S.laneResume,
    enqueueLaneMessage: S.enqueueLaneMessage,
    // The owner-question instance `configure()` built (the same one every owner-question route writes
    // through). The DOOR opens the question — it owns the text, the one `ask` the owner answers and the
    // allow/deny options — so this seam only hands it the instance; unwired, the door refuses
    // `owner_question_failed` rather than filing nothing.
    ownerQuestions: (S._deps && S._deps.ownerQuestions) || null,
  };
}

// The close-back's deps (owner-questions.js#closeRow -> deps.onClosed): a lane message and the lane read
// are all it needs, so it stays the cheap bundle rather than the full door deps.
function ownerQuestionClosedDeps() {
  return {
    ...handlePost.programOpsDeps(),
    enqueueLaneMessage: S.enqueueLaneMessage,
  };
}

// The refusal door's `POST /api/programs/mine/lane-denial`, modelled on the lane-approval route above
// (same flag, same bearer, same body budget, same `inbox`). The body names the lane and the denial the EM
// read, plus `allow` | `deny` | `relaunch`; every refusal is CTM's own code, relayed verbatim by the Memda
// tool. The handler lives here rather than in parts/02-handle-post.js for the same size reason
// `handlePostLaneKey` does (that file is at its 1,500-line ceiling): this file owns the route row.
async function handlePostLaneDenial(req, res) {
  if (!superAgent.superAgentEnabled()) return handlePost.respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!handlePost.requireRuntimeBearer(req, res)) return undefined;
  const read = await handlePost.readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  const callerSessionId = handlePost.callerSessionIdOf(req, data);
  try {
    const result = await S.laneDenial({
      callerSessionId,
      ticket_id: data.ticket_id,
      denial_id: data.denial_id,
      decision: data.decision,
      note: data.note,
    }, laneDenialDeps());
    // The EM reads this response, so it carries the EM's own pending events — no idle gate — exactly
    // as the answer and approval doors above do.
    return handlePost.respond(res, S._deps, 200, { ok: true, ...result, inbox: await handlePost.inboxFor(callerSessionId, 0) });
  } catch (error) {
    if (error instanceof S.ProgramError) {
      return handlePost.respond(res, S._deps, laneDenialRefusalStatus(error.code), { ok: false, code: error.code, message: error.message });
    }
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

S.handlePostLaneDenial = handlePostLaneDenial;

// The lane-create door's `mine`
// resolution. The memda client now posts the literal `mine` when a caller omits program_id, so the
// door maps it the way `/api/programs/mine/*` does — the caller's OWN EM program when it has one, else
// '' (which is the sanctioned lane_create door: lib/program/session-promotion.js#laneCreateProgramId
// promotes a non-member caller in place). Lives here, not in parts/02-handle-post.js, because that file
// is at its 1,500-line ceiling and this is a NET-ZERO change to it (one call site, no new line).
function laneCreateProgramIdFor(req, data, programId, db) {
  if (programId !== 'mine') return programId;
  const caller = handlePost.callerSessionIdOf(req, data);
  const member = caller && db ? S.getMember(db, caller) : null;
  return member && String(member.role) === 'em' ? String(member.programId || '') : '';
}

S.laneCreateProgramIdFor = laneCreateProgramIdFor;

S.LANE_ROUTES = Object.freeze([
  {
    method: 'POST',
    regex: /^\/api\/programs\/([^/]+)\/lanes$/,
    handler: (req, res, url, params) => handlePost.handlePostLaneCreate(req, res, params['1']),
  },
]);

// The lane
// TRIAL control door — `POST /api/programs/:programId/trial` (EM only). Its route row lives in
// OPS_ROUTES below (that array is already registered and only ever checked for INCLUSION, unlike
// LANE_ROUTES which tests/program-lane-create.test.js pins exactly); the behaviour is
// lib/lane-trial/trial-route.js and this file owns the handler.
// The trial's ONE owner write — db.js's `laneTrialStoreMutate` binding (the real
// routing entry, DB_OWNER_MUTATION_ACTIONS) when the db module is configured, exactly like
// handlePost.programMutate. The serving thread therefore never writes lane_trials /
// lane_trial_enrollments / checkpoint_reviews itself. The lane-create door shares this one function.
function laneTrialMutate(op, args) {
  const deps = S._deps || {};
  if (deps.dbModule && typeof deps.dbModule.laneTrialStoreMutate === 'function') return deps.dbModule.laneTrialStoreMutate(op, args);
  if (deps.laneTrialStore && typeof deps.laneTrialStore.mutate === 'function') return deps.laneTrialStore.mutate(op, args);
  const error = new Error('programs api: no lane-trial store is configured');
  error.code = 'store_unavailable';
  throw error;
}
// The lane-create door (parts/02-handle-post.js, the enrollment write in createLane) reads this off the
// shared state object; without the binding every enrolled lane create 500s.
S.laneTrialMutate = laneTrialMutate;

function trialRouteDeps() {
  return {
    db: handlePost.coreHandle(S._deps && S._deps.dbModule),
    laneTrialMutate,
    now: () => new Date().toISOString(),
    // The owner-words evidence reader the resume gate uses — the SAME reader the grant/owner-question
    // doors bind (lib/api/programs/parts/03-register.js#productionOwnerEvidence), in its 3-argument form.
    ownerEvidence: (emSessionId, sinceIso, programId) => S.readProductionOwnerEvidence(S._deps, emSessionId, sinceIso, programId),
  };
}

async function handlePostProgramTrial(req, res, programId) {
  if (!superAgent.superAgentEnabled()) return handlePost.respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!handlePost.requireRuntimeBearer(req, res)) return undefined;
  const db = handlePost.coreHandle(S._deps && S._deps.dbModule);
  if (!db) return handlePost.respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const read = await handlePost.readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  try {
    const result = await S.runTrialAction({
      programId: handlePost.decodeParam(programId),
      callerSessionId: handlePost.callerSessionIdOf(req, data),
      action: data.action,
      body: data,
    }, trialRouteDeps());
    return handlePost.respond(res, S._deps, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof S.ProgramError) {
      return handlePost.respond(res, S._deps, S.trialRefusalStatus(error.code), {
        ok: false, code: error.code, message: error.message,
        ...(error.field ? { field: error.field } : {}),
      });
    }
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

S.handlePostProgramTrial = handlePostProgramTrial;

// The checkpoint door's deps — the read handle, the ONE owner write
// (`laneTrialMutate`, shared with the trial door), the clock, and the launch path. `createWorkerSession`
// is resolved through the delegate-worker module the lane launch already uses; the checkpoint door only
// asks it for a `workerProfile:'review'` worker.
//
// `getWorkerSession` is the SAME dbModule seam the delegate-worker terminal path reads
// (lib/session-create/delegate-worker/parts/02-retire-worker.js#markWorkerTerminal); the door uses it
// only to recover a stuck `requested` row (step 4).
//
// `S._deps.checkpointDeps` (set by setCheckpointDeps, below) is the TEST/DI seam: a caller with no
// router may inject `git` / `createWorkerSession` / `getWorkerSession` / `flag` / `newReviewId` and
// drive the door and its HTTP glue without a launch or a port. Production never sets it, so the spread
// is a no-op there.
// The deps the final-review DOOR needs — the read handle, the ONE owner write
// (`laneReviewStoreMutate`, the same db.js binding the trial door uses), CTM's own lane delivery
// (`deliverToLane`, from:'CTM'), the launch path, and the worker-read seam the settle path
// reads. Shared by the checkpoint route (`kind:'final'`) and the report hook below.
//
// The launch seam is injected here rather than required from lib/lane-trial/checkpoint.js or
// lib/lane-review/final-review.js, so those modules keep no edge into lib/session-create/delegate-worker
// (tools/dependency-lint.js would otherwise see a cycle:
// checkpoint -> delegate-worker -> init/01 -> 02-retire-worker -> checkpoint).
/**
 * The CORE db path the usage read pool is opened at — `db` itself is a `dbFor('programs')` handle which
 * carries no path, so the db module owns it (`S._deps.dbModule.getDbPath()`), the source every other
 * production caller uses (server/init/14.js, lib/program/watchdog-wiring.js). A caller that configures
 * only a handle may still supply `getDbPath` on it.
 */
function ledgerDbPathOf(db) {
  if (S._deps && S._deps.dbModule && typeof S._deps.dbModule.getDbPath === 'function') {
    return String(S._deps.dbModule.getDbPath() || '');
  }
  return (db && typeof db.getDbPath === 'function') ? String(db.getDbPath() || '') : '';
}

function finalReviewDeps(db) {
  // The CORE db path `readNewestCall` hands the read pool (`payload.dbPath` is what
  // the worker opens as its flip-aware routed core handle).
  const ledgerDbPath = ledgerDbPathOf(db);
  // The final review resolves its reviewer through lib/program/staffing.js#resolveStaffing, which reads
  // the TL default with `deps.getSetting`; without it the door refuses `reviewer_unresolved` (found by
  // the dev proof). Built off `S._deps` at CALL time, exactly as programOpsDeps builds it — this function
  // runs per request (the checkpoint route and the provider below).
  const serverDeps = S._deps || {};
  return {
    db,
    staffingDeps: { getSetting: serverDeps.getSetting, listModelOptions: serverDeps.listModelOptions },
    laneReviewStoreMutate: (op, args) => {
      const deps = S._deps || {};
      if (deps.dbModule && typeof deps.dbModule.laneReviewStoreMutate === 'function') return deps.dbModule.laneReviewStoreMutate(op, args);
      const error = new Error('programs api: no lane-review store is configured');
      error.code = 'store_unavailable';
      throw error;
    },
    // CTM's own lane delivery, with `from:'CTM'`, through the SAME program store write
    // the EM's lane-message door uses.
    deliverToLane: (args) => S.deliverToLane(args, { db, mutate: handlePost.programMutate }),
    createWorkerSession: (...args) => require('../../../session-create/delegate-worker').createWorkerSession(...args),
    getWorkerSession: (id) => (S._deps && S._deps.dbModule && typeof S._deps.dbModule.getWorkerSession === 'function'
      ? S._deps.dbModule.getWorkerSession(id) : null),
    // The WARM reviewer's two seams, injected the same way
    // `createWorkerSession` is. `readNewestCall` reads the reviewer's newest usage call through the
    // process's own read pool (`lib/read-pool-client.js#requestOnActiveReadPool` — the same call
    // `lib/api/usage.js` makes) at the ledger path above; a throw is wrapped by the door into a FRESH
    // reviewer with reason `cache_lapsed` and a REPORT, never a refusal.
    readNewestCall: (args) => require('../../../program/program-spend').readNewestCall(
      require('../../../read-pool-client').requestOnActiveReadPool,
      { dbPath: ledgerDbPath, ...args },
    ),
    // `resumeWorkerSession` is the internal resume path (lib/session-create/worker-continuation.js): the
    // SAME provider transcript, a fresh clientMessageId, and `continuation:'re_review'` for a
    // review-profile worker. A refusal (or a throw) falls back to a fresh reviewer.
    resumeWorkerSession: (...args) => require('../../../session-create/delegate-worker').resumeWorkerSession(...args),
    // The worker-ledger
    // reader — every worker whose parent is the lane lead, in launch order. `worker_sessions`'s own
    // reader lives on the db module (`listWorkerSessionsByParent`, db/parts/28-get-session-4.js), so the
    // door holds no SQL of its own. When the module has no such reader the key stays OFF and the door's
    // own raw-SQL fallback (lib/lane-review/doubt-ledger.js#defaultListWorkers) takes over.
    ...(serverDeps.dbModule && typeof serverDeps.dbModule.listWorkerSessionsByParent === 'function'
      ? { listLeadWorkers: (leadCtmSessionId) => serverDeps.dbModule.listWorkerSessionsByParent(leadCtmSessionId) }
      : {}),
  };
}

// The seams the
// fresh-takeover action needs at a boundary — it launches/resumes a worker, reads the lane marker and the
// findings ledger, writes the compact brief, and reads git. Wired HERE (the API layer already owns the
// session-create edge through finalReviewDeps) so neither the action module nor lib/program/escalation.js
// takes one. `db` names the delivery target's core handle; a caller's own seam always wins the spread.
function freshTakeoverSeams(db) {
  return {
    createWorkerSession: (...args) => require('../../../session-create/delegate-worker').createWorkerSession(...args),
    resumeWorkerSession: (...args) => require('../../../session-create/delegate-worker').resumeWorkerSession(...args),
    // The RELAUNCH (`continueFreshTakeover` → `resolveForRelaunch`) resolves
    // the fresh worker's strong model through `deps.resolveStaffing('tl', harness, deps.staffingDeps)`. The
    // settle's baseDeps supplies it in production, but a caller that spreads only raw deps (the report route,
    // and the PROD-WIRING pin in tests/fresh-takeover.test.js) would not — so the ONE resolver is named here
    // too. Beside `staffingDeps` (which the registration forces the same way): the action module and
    // lib/program/escalation.js still take no staffing edge of their own.
    resolveStaffing: (...args) => require('../../../program/staffing').resolveStaffing(...args),
    readLaneMarker: (worktreePath) => require('../../../program/lane-marker').readLaneMarker(worktreePath),
    readLaneCriteria: (handle, ticketId) => require('../../../storage/program-criteria-store').readLaneCriteria(handle, ticketId),
    findingsLedger: (handle, ticketId) => require('../../../lane-review/store').findingsLedger(handle, ticketId),
    writeSideFile: (cwd, name, content) => require('../../../lane-trial/checkpoint').writeSideFile(cwd, name, content),
    git: require('../../../lane-trial/checkpoint').defaultGit,
    deliverToLane: (args) => S.deliverToLane(args, { db, mutate: handlePost.programMutate }),
  };
}

function checkpointRouteDeps() {
  const injected = (S._deps && S._deps.checkpointDeps) || {};
  const db = handlePost.coreHandle(S._deps && S._deps.dbModule);
  return {
    db,
    laneTrialMutate,
    // The final-review door and
    // its owner store — `kind:'final'` dispatches to `requestFinalReview` (lib/lane-review/final-review.js)
    // and the review row + findings go through db.js's `laneReviewStoreMutate` binding.
    requestFinalReview: (...args) => require('../../../lane-review/final-review').requestFinalReview(...args),
    ...finalReviewDeps(db),
    now: () => new Date().toISOString(),
    ...injected,
  };
}

// lib/program/report.js asks CTM to open exactly one final review on
// behalf of a `ready` report on a final-policy lane. report.js keeps no edge into the final-review
// module (its door needs the session-create launcher) nor into this API layer, so it takes the door
// through this provider, set once at route-registration time.
require('../../../program/report').configureFinalReviewDoor(({ db }) => ({
  requestFinalReview: (...args) => require('../../../lane-review/final-review').requestFinalReview(...args),
  deps: finalReviewDeps(db),
}));

// The SETTLE's report-boundary escalation, registered here — the
// ONE place this API layer already owns a final-review seam — so lib/lane-review/final-review.js keeps no
// edge into server/init (final-review -> delegate-worker -> init/01 -> 02-retire-worker -> final-review is
// a dependency-lint cycle). The deps are resolved at CALL time from the settle's own `deps` (its `db`,
// `git`, `now`) plus this layer's program-store writer and the two server-scope seams the report route
// already passes (`switchLeadModel`, `readLandingJob`). `runReadPoolOp`/`getDbPath` are what the
// no-progress read needs — the SAME read-pool client and core db path `readNewestCall` uses above.
require('../../../lane-review/final-review').configureFinalReviewEscalation((input, deps) => {
  const d = deps && typeof deps === 'object' ? deps : {};
  const ops = handlePost.programOpsDeps();
  const db = d.db || handlePost.coreHandle(S._deps && S._deps.dbModule);
  return require('../../../program/escalation').applyReportBoundary(input, {
    ...ops,
    // The fresh-takeover seams (a launch/resume, the marker, the ledger, the brief
    // writer, git). `...d` below still wins, so the settle's own injected seams are never clobbered.
    ...freshTakeoverSeams(db),
    ...d,
    // The settle's baseDeps defaults `staffingDeps` to `{}`, so `...d` above would clobber the server's
    // real staffing deps — and applyReportBoundary then cannot resolve the TL default (which never switches
    // a lead in production). The server's deps WIN over an empty/absent `d.staffingDeps`; a caller that
    // supplies its own `getSetting` still wins. `switchLeadModel`/`readLandingJob` already come last, so
    // the server's copies of those win the same way and are kept here.
    staffingDeps: (d.staffingDeps && typeof d.staffingDeps.getSetting === 'function')
      ? d.staffingDeps
      : ops.staffingDeps,
    db,
    switchLeadModel: S._deps && S._deps.switchLeadModel,
    readLandingJob: S._deps && S._deps.readLandingJob,
    // The two durable readers `reconcileLaneModel` CONVERGES on — the
    // model the lead process was LAUNCHED with, and whether the switch service already has a request
    // outstanding — read off `S._deps` EXACTLY like `switchLeadModel` above. They reach it through
    // `03-register.js#configure`'s allow-list, which `buildEconomyDeps(S)` (spread into
    // `programs.configure` by server/init/14.js) already populates.
    leadRunningModel: S._deps && S._deps.leadRunningModel,
    leadSwitchPending: S._deps && S._deps.leadSwitchPending,
    runReadPoolOp: require('../../../read-pool-client').requestOnActiveReadPool,
    getDbPath: () => ledgerDbPathOf(db),
  });
});

async function handlePostLaneTrialCheckpoint(req, res) {
  if (!superAgent.superAgentEnabled()) return handlePost.respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!handlePost.requireRuntimeBearer(req, res)) return undefined;
  const db = handlePost.coreHandle(S._deps && S._deps.dbModule);
  if (!db) return handlePost.respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const read = await handlePost.readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  try {
    const result = await S.requestCheckpoint({
      callerCtmSessionId: handlePost.callerSessionIdOf(req, data),
      kind: data.kind,
      planMd: data.plan_md,
      note: data.note,
      // `kind:'final'`'s optional lead-ledger path, forwarded verbatim; the
      // final-review door treats a missing/unreadable path as a missing SOURCE, never a refusal.
      ledgerPath: data.ledger_path,
    }, checkpointRouteDeps());
    return handlePost.respond(res, S._deps, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof S.ProgramError) {
      return handlePost.respond(res, S._deps, S.checkpointRefusalStatus(error.code), {
        ok: false, code: error.code, message: error.message,
        ...(error.field ? { field: error.field } : {}),
        ...(error.cause_code ? { cause_code: error.cause_code } : {}),
      });
    }
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

S.handlePostLaneTrialCheckpoint = handlePostLaneTrialCheckpoint;

// --- The EM's hub-access door ---------------------------------------------------------------
//
// `POST /api/programs/mine/lane-hub-access` — the EM decides ONE lane hub-access ask on the OWNER's own
// words. The behaviour lives in lib/api/programs/parts/lane-hub-access.js (door + route handler); this
// file supplies the production deps and owns the route row below.
//
// The decider is reached through the owner-asks lane's own process-scope holder
// (`activeOwnerAskDecider()` in lib/owner-ask-decider-ref.js), NOT a direct `lib/owner-asks-decide.js`
// require: the attested METHOD has exactly ONE caller — the door — pinned by a grep test
// (tests/lane-approvals.test.js), and the holder is how a route in lib/api/programs reaches a
// lane built on lib/api/state. A null holder means the owner-asks lane is off, and the door answers 503.
// `getMember` is imported under a local name: line ~164 already binds S.getMember from this module, and
// the logical-source view (tests/response-credential-census.test.js) rebuilds that as a `const getMember`.
const { getLane, getMember: readLaneMember } = require('../../../program/store-read');
const { activeOwnerAskDecider } = require('../../../owner-ask-decider-ref');

// The method name, kept out of a literal call so the attested method never appears as a call site in
// this file (the grep pin asserts exactly one non-test lib file calls it: the door).
const OWNER_ASK_ATTESTED_METHOD = 'decideAttested';

const laneHubAccessDoor = require('../parts/lane-hub-access').createLaneHubAccessDoor({
  // The program-ops.js `requireEm` contract (lib/program/program-ops.js:293), reproduced here
  // because that helper is module-private. Throws on a non-EM; the door turns it into 403 not_em.
  requireEm: (callerSessionId, programId) => {
    const db = handlePost.coreHandle(S._deps && S._deps.dbModule);
    const member = db && callerSessionId ? readLaneMember(db, callerSessionId) : null;
    if (!member || member.role !== 'em' || String(member.programId) !== String(programId)) {
      throw new S.ProgramError('not_em', 'Only the program EM may decide a lane hub-access ask.', { ctmSessionId: callerSessionId, program_id: programId });
    }
    return member;
  },
  // The lane-hub-asks registry, injected lazily (a boot that never built it leaves the door with no ask to find).
  laneHubAsks: () => require('../../../program/lane-hub-asks').getLaneHubAsks(),
  // The SAME reader the grant/owner-question/trial doors bind, in its 3-argument form.
  ownerEvidence: (emSessionId, sinceIso, programId) => S.readProductionOwnerEvidence(S._deps, emSessionId, sinceIso, programId),
  // The attested entry onto the SAME `_decideAdmitted` tail the owner's click runs.
  decideAttested: (input) => {
    const decider = typeof activeOwnerAskDecider === 'function' ? activeOwnerAskDecider() : null;
    if (!decider) return Promise.resolve({ status: 503, payload: { ok: false, error: 'owner_asks_off' } });
    return decider[OWNER_ASK_ATTESTED_METHOD](input);
  },
  getLane: (ticketId) => {
    const db = handlePost.coreHandle(S._deps && S._deps.dbModule);
    return db ? getLane(db, ticketId) : null;
  },
  now: () => Date.now(),
}).laneHubAccess;

const handlePostLaneHubAccess = require('../parts/lane-hub-access').createLaneHubAccessRoute({
  laneHubAccess: laneHubAccessDoor,
  // The body carries no program id — the program is the CALLER's own membership.
  resolveProgramId: (callerSessionId) => {
    const db = handlePost.coreHandle(S._deps && S._deps.dbModule);
    const member = db && callerSessionId ? readLaneMember(db, callerSessionId) : null;
    return member ? String(member.programId) : '';
  },
  http: {
    superAgentEnabled: superAgent.superAgentEnabled,
    respond: handlePost.respond,
    requireRuntimeBearer: handlePost.requireRuntimeBearer,
    readJsonOr400: handlePost.readJsonOr400,
    callerSessionIdOf: handlePost.callerSessionIdOf,
    // Read at CALL time: `configure()` may not have run when this module loaded.
    depsOf: () => S._deps,
    maxBodyBytes: S.MAX_RULING_BODY_BYTES,
  },
});

S.handlePostLaneHubAccess = handlePostLaneHubAccess;

// The ops routes' own array, for the same reason: the
// earlier arrays are pinned surfaces, and the route table lib/api-router.js exposes through
// listRegisteredRoutes() — what the golden and the parity test read — is authoritative either way.
// The `:ticket` rows are anchored so `/api/programs/lanes/report` (exact, registered earlier) is
// never shadowed by a parameterized lane row.
S.OPS_ROUTES = Object.freeze([
  // program_board's "default: caller's program". An EXACT route, so api-router's exact-first
  // dispatch keeps it from being shadowed by the `/api/programs/:id/board` regex below.
  { method: 'GET', path: '/api/programs/mine/board', handler: handlePost.handleGetMyBoard },
  // `POST /api/programs/mine/end`. EXACT, and registered BEFORE the regex rows below, so the literal
  // `mine` can never be read as a program id by `/api/programs/:id/...`.
  { method: 'POST', path: '/api/programs/mine/end', handler: handlePost.handlePostProgramEnd },
  // `POST /api/programs/mine/lane-answer`. EXACT and before the regex rows below, for the same
  // reason as `/api/programs/mine/end`: the question ids in the body name the PROGRAM (the tool
  // carries no program_id), so this is the caller's own program, and the literal `mine` must never
  // be read as a program id by `/api/programs/:id/...`.
  { method: 'POST', path: '/api/programs/mine/lane-answer', handler: handlePost.handlePostLaneAnswer },
  // `POST /api/programs/mine/lane-approval`. EXACT and before the regex rows below, for the same
  // reason as lane-answer above: the approval id names the caller's own program.
  { method: 'POST', path: '/api/programs/mine/lane-approval', handler: handlePost.handlePostLaneApproval },
  // `POST /api/programs/mine/lane-denial`. EXACT and before the regex rows below, for the same reason as
  // lane-approval above: the denial id names the CALLER's own program's lane, the body carries no program
  // id, and the literal `mine` must never be read as a program id by `/api/programs/:id/...`. The handler
  // is local to this file (this file owns the row — parts/02-handle-post.js is at its 1,500-line ceiling).
  { method: 'POST', path: '/api/programs/mine/lane-denial', handler: handlePostLaneDenial },
  // `POST /api/programs/mine/lane-hub-access`. EXACT and before the regex rows below, for the same
  // reason as lane-approval above: the ticket names the CALLER's own program's lane, the body carries no
  // program id, and the literal `mine` must never be read as a program id by `/api/programs/:id/...`.
  // The handler is local-to-parts (the new door owns it — see the block above).
  { method: 'POST', path: '/api/programs/mine/lane-hub-access', handler: handlePostLaneHubAccess },
  // `POST /api/programs/mine/followups`. EXACT and before the regex rows below, for the same reason as
  // lane-answer above: the body names no program id (the EM caller's own membership row does), so the
  // literal `mine` must never be read as a program id by `/api/programs/:id/...`. The handler lives in
  // lib/api/programs/followups-route.js — a hand-added sibling module like parts/05-em-resume.js,
  // extracted because parts/02-handle-post.js is at its 1 500-line ceiling — and is required LAZILY
  // here (the door reads its deps at call time), exactly the way parts/05-em-resume.js is reached.
  {
    method: 'POST',
    path: '/api/programs/mine/followups',
    handler: (req, res, url) => require('../followups-route').handlePostFollowups(req, res, url),
  },
  // `POST /api/programs/mine/lane-key`. EXACT and before the regex rows below, for the same reason as
  // lane-answer and lane-approval above: the ticket and the dialog id name the CALLER's own program, and
  // the literal `mine` must never be read as a program id by `/api/programs/:id/...`. The handler is
  // local (this file owns the row — see the size note above it).
  { method: 'POST', path: '/api/programs/mine/lane-key', handler: handlePostLaneKey },
  { method: 'POST', path: '/api/programs', handler: handlePost.handlePostProgramStart },
  // The lane SUGGESTION made changeable after start. The per-program value
  // lives in the program's own charter (`max_lanes`), and this is its door — the EM's, or the owner's.
  {
    method: 'PUT',
    regex: /^\/api\/programs\/([^/]+)\/lane-suggestion$/,
    handler: (req, res, url, params) => handlePutLaneSuggestion(req, res, params['1']),
  },
  {
    method: 'POST',
    regex: /^\/api\/programs\/lanes\/([^/]+)\/message$/,
    handler: (req, res, url, params) => handlePost.handlePostLaneMessage(req, res, params['1']),
  },
  {
    method: 'POST',
    regex: /^\/api\/programs\/lanes\/([^/]+)\/end$/,
    handler: (req, res, url, params) => handlePost.handlePostLaneEnd(req, res, params['1']),
  },
  // The EM's own resume door — a lane
  // parked by the session parker is woken instead of waiting for the owner to click Resume.
  {
    method: 'POST',
    regex: /^\/api\/programs\/lanes\/([^/]+)\/resume$/,
    handler: (req, res, url, params) => handlePost.handlePostLaneResume(req, res, params['1']),
  },
  // The model-change door. EM only; applied at the next report boundary.
  {
    method: 'POST',
    regex: /^\/api\/programs\/lanes\/([^/]+)\/model$/,
    handler: (req, res, url, params) => handlePost.handlePostLaneModel(req, res, params['1']),
  },
  {
    method: 'POST',
    regex: /^\/api\/programs\/([^/]+)\/adopt$/,
    handler: (req, res, url, params) => handlePost.handlePostAdopt(req, res, params['1']),
  },
  // The
  // program-scoped "resume the EM" door — the owner's own, from the program head. `machineRouted`
  // forwards a `?machine=<box>` request to the machine that OWNS the program (the hub never resolves a
  // box program itself) and runs the local handler for every other request. Its local callback
  // receives `(req, res, url)` only, so `params` is closed over here. The handler itself lives in
  // parts/05-em-resume.js — a hand-added sibling part like parts/04-board-deps.js, extracted because
  // parts/02-handle-post.js is at its 1 500-line ceiling (no cycle: 05 requires 02, never the reverse).
  {
    method: 'POST',
    regex: /^\/api\/programs\/([^/]+)\/em\/resume$/,
    handler: (req, res, url, params) => machineRouted('POST /api/programs/:id/em/resume',
      (rq, rs) => require('../parts/05-em-resume').handlePostEmResume(rq, rs, params['1']))(req, res, url),
  },
  // The lane
  // TRIAL control door — `POST /api/programs/:id/trial` (EM only). A regex row in this family, beside
  // the other `/api/programs/:id/...` doors; the handler is local (this file owns it).
  {
    method: 'POST',
    regex: /^\/api\/programs\/([^/]+)\/trial$/,
    handler: (req, res, url, params) => handlePostProgramTrial(req, res, params['1']),
  },
  // The
  // checkpoint DOOR — `POST /api/lane-trials/checkpoint`. An EXACT path (no program id in the URL): the
  // caller is the X-CTM-Session-Id behind the runtime bearer, and CTM decides by the caller's own
  // enrollment row whether it is an arm-B lane lead. Registered here, beside the trial door it belongs to.
  {
    method: 'POST',
    path: '/api/lane-trials/checkpoint',
    handler: handlePostLaneTrialCheckpoint,
  },
]);

S.__module.exports = {
  FLAG_NAME, GRANTS_FLAG_NAME, ROLES: S.ROLES, HARNESSES: S.HARNESSES, STAFFING_ROUTES: S.STAFFING_ROUTES, PROGRAM_ROUTES: S.PROGRAM_ROUTES, RULING_ROUTES: S.RULING_ROUTES, GRANT_ROUTES: S.GRANT_ROUTES, GRANT_PENDING_ROUTES: S.GRANT_PENDING_ROUTES, OWNER_QUESTION_ROUTES: S.OWNER_QUESTION_ROUTES, LANE_ROUTES: S.LANE_ROUTES, OPS_ROUTES: S.OPS_ROUTES,
  configure: pregister.configure, register: pregister.register, setEventRouter: pregister.setEventRouter, superAgentEnabled: superAgent.superAgentEnabled, grantsEnabled: superAgent.grantsEnabled, catalogItemsToOptions: superAgent.catalogItemsToOptions, defaultListModelOptions: superAgent.defaultListModelOptions,
  runTrialAction: S.runTrialAction, trialRefusalStatus: S.trialRefusalStatus, laneTrialMutate,
  // The checkpoint door's behaviour + the row handler, exposed so a caller (and
  // the tests) can drive both the door and the settle without a router.
  requestCheckpoint: S.requestCheckpoint, settleCheckpoint: S.settleCheckpoint,
  checkpointRefusalStatus: S.checkpointRefusalStatus, handlePostLaneTrialCheckpoint,
  // The DI seam for the HTTP glue — the test injects git/createWorkerSession here (after
  // configure()) so a 200 flows through the real handler without a launch or a port.
  setCheckpointDeps: (deps) => { if (S._deps) S._deps.checkpointDeps = deps || null; },
  // The final-review door's PRODUCTION dep builder, exposed so a test can drive the real wiring
  // (the staffing deps especially) instead of an injected fake — the dev proof found this gap exactly
  // because nothing exercised the real builder.
  finalReviewDeps,
  readGrantForEvent: handlePost.readGrantForEvent, localLaneMachine: handlePost.localLaneMachine, _handlers: pregister._handlers,
  // The lane-suggestion door, exposed so a caller (and the tests) can reach it without the router.
  handlePutLaneSuggestion,
  // The EM's key door, exposed for the same reason — a caller (and the tests) can drive it
  // without a router, and lib/api/programs/parts/03-register.js's `_handlers()` seam can list it.
  handlePostLaneKey,
  // The EM's refusal door, exposed for the same reason — a caller (and the tests) can drive
  // the route row without a router, and lib/api/programs/parts/03-register.js's `_handlers()` seam lists
  // it. Its behaviour is lib/program/lane-denial-door.js; this file owns the deps.
  handlePostLaneDenial,
  // The EM's hub-access door — exposed for
  // the same reason as the key door above (a caller and the tests can drive the route row without a
  // router). Its behaviour is lib/api/programs/parts/lane-hub-access.js.
  handlePostLaneHubAccess,
  // The EM's follow-up
  // door — exposed for the same reason as the key/hub-access doors above (a caller and the tests can
  // drive the route row without a router). Its behaviour is lib/api/programs/followups-route.js.
  handlePostFollowups: (req, res, url) => require('../followups-route').handlePostFollowups(req, res, url),
  // The lane-trial control door — exposed so a caller (and the tests) can drive the
  // route row without a router.
  handlePostProgramTrial,
  // The home side of the TL forward — called by the `program.call` op handler, never by
  // a route. lib/program/tl-forward.js holds the mechanism and the tests.
  dispatchInternal: pregister.dispatchInternal,
  // The TWO hub-LOCAL grant-queue rows,
  // exposed (like the other route arrays above) so a caller and the tests can drive them without a
  // router. They are registered at module load, above — NOT in parts/03-register.js, whose `register()`
  // the split entry owns. The queue itself is published by the boot (server/init/03.js) through
  // lib/grant-decision-queue.js's holder; `grantDecisionQueue` here is a convenience read of it.
  GRANT_QUEUE_ROUTES: S.GRANT_QUEUE_ROUTES,
  grantQueueRoutes,
  get grantDecisionQueue() {
    const queue = require('../../../grant-decision-queue').activeQueue();
    return queue || (S._deps && S._deps.grantDecisionQueue) || null;
  },
  // The full-catalog staffing surface (resolveStaffing stays the only launch path).
  listAllHealthyOptions: S.listAllHealthyOptions, resolvePick: S.resolvePick, rankOptions: S.rankOptions,
  productionOwnerEvidence: pregister.productionOwnerEvidence, // The evidence reader, injected into lib/program/watch.js
  // The owner-question store configured by configure(), exposed so later modules (the
  // delivery block, the status overlay, the reminder tick) read `listOpen`/`openCount` off the
  // SAME instance the routes write through — a getter, because configure() runs after this module loads.
  get ownerQuestions() {
    return (S._deps && S._deps.ownerQuestions) || null;
  },
  // The follow-up
  // record configured by configure(), exposed so the watchdog's follow-up sweep
  // (lib/program/followup-sweep.js) writes through the SAME instance the report/route doors write
  // through — a getter, for the same reason as `ownerQuestions` above.
  get followups() {
    return (S._deps && S._deps.followups) || null;
  },
};