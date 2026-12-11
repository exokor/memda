'use strict';
const S = require('../state');
const superAgent = require('./01-super-agent');
const handlePost = require('./02-handle-post');
// the ONE reader of the closed-lane runtime pair, so this table and
// programOpsDeps cannot disagree about "is it a function".
const { laneRuntimeDeps } = require('../../../program/lane-close');
// The in-memory summary of one
// session's pending grants. Built here, beside the grants store it is kept in step by, and exposed on
// this module's surface exactly as `ownerQuestions` is (see exposePendingGrantSummary below).
const { createPendingGrantSummary } = require('../../../program/pending-grant-summary');
// The read-your-writes
// seam `productionOwnerEvidence` calls before it reads the owner's words. The module is a LEAF (all I/O
// injected) whose production instance is published by server/parts/20-api-session.js at load — so lib/**
// keeps its "never requires server/**" edge and this file needs no server wiring site of its own.
const { ensureTranscriptFreshForSession } = require('../../../program/grant-evidence-fresh');
// the program and lane reads the follow-up/owner-question/ruling-sweep wiring
// needs — the same readers lib/program/rulings.js and lib/program/report.js already use.
const { getProgram, getLane } = require('../../../program/store-read');

/** a program's active EM session id, or null (the watchdog's own `emTargetOf` rule). */
function emTargetForProgram(dbModule, programId) {
  const program = getProgram(handlePost.coreHandle(dbModule), programId);
  return program && program.state === 'active' && program.emCtmSessionId ? String(program.emCtmSessionId) : null;
}

/** `openForRuling`: a program's `open`/`escalated` lane questions, each with its lane's slug. */
function programLaneQuestionsFor(dbModule) {
  return (programId) => {
    const db = handlePost.coreHandle(dbModule);
    if (!db || typeof db.prepare !== 'function' || !programId) return [];
    try {
      return db.prepare(`SELECT q.id, q.question, q.asked_at, l.slug AS lane_slug
          FROM program_questions q JOIN program_lanes l ON l.ticket_id = q.ticket_id
          WHERE l.program_id = ? AND q.state IN ('open','escalated')
          ORDER BY q.asked_at ASC, q.rowid ASC`).all(String(programId));
    } catch {
      /* expected: no program tables yet — nothing is open to list */
      return [];
    }
  };
}

/** A lane's slug for the sweep's "(from lane <slug>)" line, or null. */
function laneSlugForTicket(dbModule) {
  return (ticketId) => {
    if (!ticketId) return null;
    try {
      const lane = getLane(handlePost.coreHandle(dbModule), ticketId);
      return lane ? lane.slug : null;
    } catch {
      /* expected: no program_lanes table yet — the line falls back to the ticket id */
      return null;
    }
  };
}

// The ruling open-items sweep, built on first use over the shared follow-ups
// instance (and the watchdog's own program-event writer), so a caller that only delivers deltas pays
// nothing and a wiring fault degrades to "no sweep" rather than failing the ruling write. Extracted
// from configure() so that function stays inside its own-line budget (tools/function-size-lint.js).
function rulingOpenItemsFor(dbModule) {
  return () => S.createRulingOpenItems({
    store: handlePost.programMutate,
    enqueueProgramEvent: require('../../../program/watchdog').enqueueProgramEvent,
    emTargetFor: (programId) => emTargetForProgram(dbModule, programId),
    followups: S._deps && S._deps.followups,
    now: () => Date.now(),
  });
}

// the program follow-up record and the owner-question store, built
// together here (not lazily) beside the other program stores — the SAME owner mutation the report/
// ruling/grant doors write through (lib/program/followups.js and lib/program/owner-questions.js own
// every line of behaviour). The two reference each other (`ownerQuestionsRef` is bound after both
// exist), so they are built in one place; a caller may inject either (a unit test). Extracted from
// configure() so that function stays inside its own-line budget.
function createFollowupStores(dbModule, deps, grants, onOwnerAskChange) {
  let ownerQuestionsRef = null;
  const followups = deps.followups || S.createFollowups({
    store: handlePost.programMutate,
    now: () => Date.now(),
    ownerQuestions: () => ownerQuestionsRef,
    emSessionOf: (programId) => emTargetForProgram(dbModule, programId),
    laneQuestionsFor: programLaneQuestionsFor(dbModule),
    laneSlugFor: laneSlugForTicket(dbModule),
  });
  const ownerQuestions = deps.ownerQuestions || S.createOwnerQuestions({
    store: handlePost.programMutate,
    db: () => handlePost.coreHandle(dbModule),
    nowMs: () => Date.now(),
    ownerEvidence: deps.ownerEvidence === undefined ? productionOwnerEvidence : deps.ownerEvidence,
    listPendingGrants: (input) => (typeof grants.listPendingGrants === 'function' ? grants.listPendingGrants(input) : []),
    // An open/closed owner question is an owner ask (reason 'question').
    onChange: () => onOwnerAskChange('question'),
    // A close tells the linked follow-up (answered unblocks, owner_dismissed dismisses).
    followups,
  });
  ownerQuestionsRef = ownerQuestions;
  return { followups, ownerQuestions };
}

// `ownerQuestions` is reachable as `require('..../lib/api/programs').ownerQuestions` through the
// getter lib/api/programs/init/01.js puts on the entry's exports, reading `S._deps`. The same getter is
// installed HERE (once, on the first configure()) rather than by a second edit to that init file: this
// file already owns the module's exports contract (`return S.__module.exports`), and configure() always
// runs after init/01.js has assigned them.
function exposePendingGrantSummary() {
  const exportsObject = S.__module && S.__module.exports;
  if (!exportsObject || Object.getOwnPropertyDescriptor(exportsObject, 'pendingGrantSummary')) return;
  Object.defineProperty(exportsObject, 'pendingGrantSummary', {
    enumerable: true, configurable: true,
    get: () => (S._deps && S._deps.pendingGrantSummary) || null,
  });
}



// The handle the EM's own restatement rows are read through. `conversation_text_items_v2`
// is classified `firehose` — the BASE file, never the `core` domain — so the grant's own core handle
// cannot see it; the dbModule's flip-aware router resolves it (lib/db-domain-tables.js). A caller whose
// dbModule has no `dbFor` (a unit fixture, a standalone process), or whose table is unclassified, keeps
// the core handle, where the read simply finds no rows and the implicit go fails closed to the card.
function transcriptHandleFor(dbModule) {
  if (dbModule && typeof dbModule.dbFor === 'function') {
    try {
      return dbModule.dbFor('conversation_text_items_v2');
    } catch {
      // expected: an unclassified conversation table has no dedicated handle — the core handle is the
      // best available and the read then finds no EM restatement (fail closed, never a wrong bind)
    }
  }
  return handlePost.coreHandle(dbModule);
}

// sa: the TL forward's two thin bindings — the hook deps and the home-side runner.
// The mechanism (allow-list, hook, refusal mapping) is lib/program/tl-forward.js; both bindings read
// their readers at DISPATCH time, so a late configure() is seen.
function dispatchInternal(args) {
  return S.programTlForward.dispatchInternal(args, () => ({
    dispatchApi: S.dispatchApi,
    db: () => handlePost.coreHandle(S._deps && S._deps.dbModule),
    readBody: (req) => handlePost.readBody(req, S._deps),
    respond: handlePost.respond,
  }));
}

// Returns the registered {method, path} pairs so a unit test can assert the surface WITHOUT requiring
// lib/api-router (which would drag the file into the integration tier).
function register() {
  const forward = (routes) => S.programTlForward.wrapRoutes(routes, S.programTlForward.createForwardDeps({
    enabled: superAgent.superAgentEnabled, getDeps: () => S._deps, coreHandle: handlePost.coreHandle,
    readBody: handlePost.readBody, respond: handlePost.respond, productionPeerDeps: S.productionPeerDeps,
  }));
  S.registerApiRoutes('programs', S.STAFFING_ROUTES);
  S.registerApiRoutes('programs', forward(S.PROGRAM_ROUTES));
  S.registerApiRoutes('programs', S.RULING_ROUTES);
  S.registerApiRoutes('programs', forward(S.GRANT_ROUTES));
  S.registerApiRoutes('programs', S.GRANT_PENDING_ROUTES);
  // The four owner-question rows. Registered UNCONDITIONALLY — the flag is read by the
  // handlers, so the route table never flips under CTM_OWNER_QUESTIONS (the grant rows' own rule).
  S.registerApiRoutes('programs', S.OWNER_QUESTION_ROUTES);
  S.registerApiRoutes('programs', S.LANE_ROUTES);
  S.registerApiRoutes('programs', forward(S.OPS_ROUTES));
  S.registerApiRoutes('programs', S.createBatchRoutes(handlePost.batchDoorDeps));
  return S.STAFFING_ROUTES.map(({ method, path }) => ({ method, path }));
}

// ---: the production owner-words evidence -----------------------------------------------
//
// The implementation lives in lib/api/session-asks.js now (this file sits at its line ceiling) — the
// /sa watch doors' consent reader is reader, so it lives beside the routes that inject it.
// Re-exported below in its historical 3-argument form, bound to THIS module's deps so a caller that
// configured only lib/api/programs.js — the grants default in configure() and
// lib/program/events-wiring.js — keeps reading its own dbModule, exactly as before.
//
// The reader is ASYNC now (it goes through the read pool) and every consumer awaits it
// lib/api/landing.js, lib/program/watch.js#ownerQuoteFor and lib/program/grants.js#attemptOwnerWords.
function productionOwnerEvidence(emSessionId, sinceIso, programId) {
  return S.readProductionOwnerEvidence(S._deps, emSessionId, sinceIso, programId);
}

// The two seams createGrants needs to re-attest a pending row — the route's own
// `routeGrantIssued` (so a re-attested activation tells the lane exactly as the request path does) and
// read-your-writes reader the backstop tick runs before it reads. Both default to this module's
// production bindings; a caller or a unit test may inject either. Folded into one helper and spread
// below (configure() sits at its own-line ceiling) so the grant deps object grows by a single line.
function reattestSeams(deps = {}) {
  return {
    routeGrantIssued: typeof deps.routeGrantIssued === 'function' ? deps.routeGrantIssued : handlePost.routeGrantIssued,
    ensureTranscriptFresh: typeof deps.ensureTranscriptFresh === 'function' ? deps.ensureTranscriptFresh : ensureTranscriptFreshForSession,
  };
}

// The deps object `S.createGrants` is built with — the SAME owner mutation the report and
// ruling doors write through (behind the pending-grant summary's `wrapStore` seam), the
// owner-words reader, and own EM-restatement handle. Folded out of configure(which sits at
// its own-line ceiling) so this object can grow without pushing the caller over the function-size limit.
function grantsSurfaceDeps({ dbModule, pendingGrantSummary, deps, onOwnerAskChange }) {
  return {
    store: pendingGrantSummary.wrapStore ? pendingGrantSummary.wrapStore(handlePost.programMutate) : handlePost.programMutate,
    // An EM idle on its grant triggers no other list broadcast, so the change itself announces
    // the row. The store seam above already spliced this committed write into the summary in memory, so
    // no rebuild is scheduled here — a per-write refresh would be redundant with `track` and would put a
    // main-thread SQL read back on the write path. One injected callback, never a direct require.
    onPendingChanged: deps.onPendingChanged || (() => { if (typeof deps.broadcastSessionList === 'function') deps.broadcastSessionList(false, { reason: 'program-grant-pending' }); onOwnerAskChange('grant'); }),
    db: () => handlePost.coreHandle(dbModule),
    // The EM restatement read needs its OWN handle (see `transcriptHandleFor` above).
    transcriptDb: () => transcriptHandleFor(dbModule),
    now: () => Date.now(),
    ownerEvidence: deps.ownerEvidence === undefined ? productionOwnerEvidence : deps.ownerEvidence,
    ...reattestSeams(deps), // RouteGrantIssued (the lane is told) + read-your-writes seam
  };
}

/**
 * The production pending-grant summary, kept WARM: rebuilt outside the request zone once at boot, so
 * no request-zone reader -- the status overlay on /ws/message -- ever builds the map with a
 * main-thread SQLite read. After boot the committed grant WRITES keep it current in memory through the
 * `wrapStore` seam installed below, so no per-write rebuild is scheduled here.
 */
function warmPendingGrantSummary(dbModule) {
  const summary = createPendingGrantSummary({
    db: () => handlePost.coreHandle(dbModule),
    now: () => Date.now(),
    outsideRequestZone: (fn) => require('../../../main-db-census').runOutsideRequestZone(fn),
  });
  setImmediate(() => { const db = handlePost.coreHandle(dbModule); if (db && db.open !== false) refreshPendingGrantSummary(summary); });
  return summary;
}

/** Rebuild an injected or production summary now when it can, else drop it for a lazy rebuild. */
function refreshPendingGrantSummary(summary) {
  if (typeof summary.refresh === 'function') summary.refresh();
  else summary.invalidate();
}

// deps: { dbModule, readJsonRequestBody?, sendJsonResponse?, listModelOptions?, loadCatalogItems?,
//         programStore?, ownerMessageAfter?, sessionStatusFor?, rulings?, eventRouter?, grants?,
//         ownerEvidence?, ensureTranscriptFresh?, offthreadRead?, pendingGrantSummary?, onPendingChanged? }
//
// (correction): the pending-grant summary is WARMED here, at boot — off every request path — and the
// grants store is handed its `wrapStore` seam, so a committed grant write splices the summary in memory
// and no reader (the payload row, the status overlay's count) re-reads program_grants on a request thread.
// An injected summary that carries no seam of its own (a unit double) is used raw. See
// lib/program/pending-grant-summary.js (module header + wrapStore).
function configure(deps = {}) {
  const dbModule = deps.dbModule || null;
  const getSetting = deps.getSetting || (dbModule && ((key, def) => dbModule.getSetting(key, def)));
  const setSetting = deps.setSetting || (dbModule && ((key, value) => dbModule.setSetting(key, value)));
  if (typeof getSetting !== 'function' || typeof setSetting !== 'function') {
    throw new TypeError('lib/api/programs: configure({ dbModule }) (or explicit getSetting/setSetting) is required');
  }
  // The module surface carries the shared summary (see exposePendingGrantSummary above).
  exposePendingGrantSummary();
  // The store is only needed by the program doors; a caller that never reaches them (or a
  // test that injects programStoreMutate on its db double) is not forced to build one.
  const programStore = deps.programStore || (dbModule ? S.createProgramStore({
    getCoreDb: () => handlePost.coreHandle(dbModule),
    flushWal: () => { if (typeof dbModule.flushWal === 'function') dbModule.flushWal(); },
  }) : null);
  // The spawn path's program-lane fallback for
  // a lane whose in-process marker a CTM restart dropped. lib/lead-session-policy.js requires no program
  // code and reads no DB — it is handed the resolver here, built from the read cache the board
  // already fills (`programFieldFor`, whole-table, 30 s TTL). Only a real dbModule installs one: a test
  // double without a db must not leave a resolver behind in the shared policy module.
  if (dbModule) {
    const leadPolicy = require('../../../lead-session-policy');
    leadPolicy.setProgramLaneResolver(leadPolicy.laneResolverFromProgramField(
      require('../../../program/payload-program').programFieldFor, { dbModule }));
  }
  // The rulings surface. Built here (not lazily) so the store binding is the SAME owner
  // mutation the report door writes through, with `router` late-bound to whatever setEventRouter()
  // hands in later. A caller may inject its own (a unit test, or a hub that owns one).
  const rulings = deps.rulings || S.createRulings({
    store: handlePost.programMutate,
    db: () => handlePost.coreHandle(dbModule),
    router: () => S._deps && S._deps.eventRouter,
    now: () => Date.now(),
    openItemsFor: rulingOpenItemsFor(dbModule),
  });
  // The ONE shared pending-grant summary, built where the grants store lives — the payload row
  // (server/parts/44-session-payload.js) and the status overlay's count (server/init/07.js) both read
  // THIS instance through the module getter, so neither touches SQL on a broadcast. A caller may inject
  // its own (a unit test). (correction) warms it at boot through `refreshPendingGrantSummary`
  // (off the request path); the store seam below keeps it current in memory after that.
  const pendingGrantSummary = deps.pendingGrantSummary || warmPendingGrantSummary(dbModule);
  // The owner-ask outbox's dirty
  // hook for the two producer sites this file owns (a pending GRANT and an owner QUESTION). A caller
  // may inject its own; the default reads the process's outbox LAZILY through lib/owner-asks.js's own
  // holder — `S` here is THIS module's state (lib/api/programs/state.js), never the server's, and lib/**
  // may not require `server/**`, so the boot wiring publishes the outbox instead (server/init/13.js).
  // Null when the lane is off (CTM_OWNER_ASKS=0) or before boot finishes: the hook is then a no-op.
  const onOwnerAskChange = typeof deps.onOwnerAskChange === 'function'
    ? deps.onOwnerAskChange
    : (reason) => { const outbox = require('../../../owner-asks').activeOutbox(); if (outbox) outbox.markDirty(reason || 'owner-ask'); };
  // The grants surface, built on the SAME owner mutation the report and ruling doors write
  // through. A caller may inject its own (a unit test, or a hub that owns one). adds the
  // owner-words seam: the production `ownerEvidence` reader below, or whatever a caller injects.
  const grants = deps.grants || S.createGrants(grantsSurfaceDeps({ dbModule, pendingGrantSummary, deps, onOwnerAskChange }));
  // the follow-up record and the owner-question store, built together (their mutual
  // reference is internal to the helper). See createFollowupStores above.
  const { followups, ownerQuestions } = createFollowupStores(dbModule, deps, grants, onOwnerAskChange);
  S._deps = {
    dbModule,
    programStore,
    rulings,
    grants,
    ownerQuestions,
    followups,
    pendingGrantSummary,
    readJsonRequestBody: deps.readJsonRequestBody || null,
    sendJsonResponse: deps.sendJsonResponse || null,
    loadCatalogItems: deps.loadCatalogItems || null,
    // The read-pool seam the evidence reader uses. Left null, the reader binds
    // lib/read-pool-client.js#requestOnActiveReadPool itself — no server wiring site is required.
    offthreadRead: typeof deps.offthreadRead === 'function' ? deps.offthreadRead : null,
    ensureTranscriptFresh: typeof deps.ensureTranscriptFresh === 'function' ? deps.ensureTranscriptFresh : ensureTranscriptFreshForSession, // The read-your-writes seam productionOwnerEvidence calls FIRST (production instance published in server/parts/20-api-session.js; injectable by a caller/test)
    getSetting,
    setSetting,
    listModelOptions: deps.listModelOptions || ((harness) => superAgent.defaultListModelOptions(harness, S._deps)),
    ownerMessageAfter: deps.ownerMessageAfter || null,
    sessionStatusFor: deps.sessionStatusFor || null,
    // The watchdog's activity reader
    // (lib/program/watchdog-wiring.js#createProductionLastActivityAt), so the board's `idle_since` is
    // the same clock the idle_done nudge ages a lane by. Absent → `idle_since` stays null.
    lastActivityAt: typeof deps.lastActivityAt === 'function' ? deps.lastActivityAt : null,
    // The runtime session getter and
    // the ONE wake primitive, both server scope and both injected by server/init/14.js. The lane
    // liveness reader and the resume door are derived from them in parts/02-handle-post.js, so this
    // module keeps its single deps table (no second copy of the park-stamp predicates).
    getSession: typeof deps.getSession === 'function' ? deps.getSession : null,
    wakeSession: typeof deps.wakeSession === 'function' ? deps.wakeSession : null,
    // The DETAILED wake (server/parts/26-record-lifecycle.js
    // #_wakeLifecycleSessionDetailed), injected by server/init/14.js beside `wakeSession`. Absent, the
    // resume door falls back to the boolean primitive above and a refusal keeps today's bare sentence.
    wakeSessionDetailed: typeof deps.wakeSessionDetailed === 'function' ? deps.wakeSessionDetailed : null,
    // The dead-lead relauncher the resume door runs when the lane's
    // session is LIVE but flagged `_leadRouteAdoptFailed` (server/parts/27-state-sync.js
    // #relaunchDeadLeadSession), injected by server/init/14.js beside `resumeLaneRuntime`. Absent, an
    // unhealable lane is refused `resume_launch_failed` rather than answered a bare `{state:'live'}`.
    relaunchDeadLead: typeof deps.relaunchDeadLead === 'function' ? deps.relaunchDeadLead : null,
    // The resume-BLOCK store (server/parts/33-fire-resume.js
    // #getSessionResumeBlocked), injected by server/init/14.js beside the two wake primitives above. The
    // board's liveness reader (parts/04-board-deps.js) hands it to lib/program/lane-liveness.js, so a
    // quarantined lane reads `blocked` instead of `parked`; absent, every verdict is today's.
    resumeBlockOf: typeof deps.resumeBlockOf === 'function' ? deps.resumeBlockOf : null,
    // The key door's four
    // server-scope functions, injected by server/init/14.js — `readDialog` (a fresh viewport read),
    // `writeLifecyclePty` (the ONE PTY write leaf, server/parts/26-record-lifecycle.js) and
    // `scheduleWaitEvaluation` (re-evaluate the pending wait after the keystroke). `getSession` above is
    // the fourth. Null when unwired: lib/api/programs/init/01.js#laneKeyDeps resolves null and the door
    // refuses with its own typed code (write_unavailable/read_unavailable) rather than guessing.
    readDialog: typeof deps.readDialog === 'function' ? deps.readDialog : null,
    writeLifecyclePty: typeof deps.writeLifecyclePty === 'function' ? deps.writeLifecyclePty : null,
    scheduleWaitEvaluation: typeof deps.scheduleWaitEvaluation === 'function' ? deps.scheduleWaitEvaluation : null,
    // The close primitive
    // `lane_end` parks through, injected by server/init/14.js from `S.sessionPark.parkSession` — the
    // same server-scope writer the lifecycle pressure path uses. Null for a caller that has no parker:
    // the end still stands and reports `park_unavailable`.
    parkSession: typeof deps.parkSession === 'function' ? deps.parkSession : null,
    // the closed-lane runtime
    // pair, injected by server/init/14.js exactly like the parker above — `closeLaneRuntime` is the ONE
    // owner close `lane_end` closes through (server/parts/39-handle-kill.js) and `resumeLaneRuntime`
    // relaunches a closed lane under its own id (server/parts/34-api-resume.js). Read by the ONE rule
    // (lane-close.js#laneRuntimeDeps), null when unwired: the end still stands and a closed-lane resume
    // is refused rather than half-done.
    ...laneRuntimeDeps(deps),
    // Economy lanes + escalation (lib/program/economy-wiring.js#buildEconomyDeps). Absent →
    // every lane stays on the TL default and escalation never switches (fail safe).
    delegateDefault: deps.delegateDefault || null,
    routeHealth: deps.routeHealth || null,
    switchLeadModel: deps.switchLeadModel || null,
    // The two durable convergence readers
    // (`reconcileLaneModel`'s running-vs-recorded comparison). `buildEconomyDeps(S)` already carries
    // them (server/init/14.js spreads it into this configure call); the allow-list simply never copied
    // them, so the report door at init/01.js could not reach them through `S._deps` and a lane whose
    // switch failed asynchronously had no convergence. Absent → both readers answer "unknown" and the
    // report boundary keeps its pre- behaviour (fail safe).
    leadRunningModel: typeof deps.leadRunningModel === 'function' ? deps.leadRunningModel : null,
    leadSwitchPending: typeof deps.leadSwitchPending === 'function' ? deps.leadSwitchPending : null,
    // The routing-RULE read (lib/program/economy-wiring.js
    // #buildEconomyDeps). Absent → lane model choice keeps today's class gate and never marks
    // `rules_unavailable`, exactly as before the wiring.
    fetchRoutingRules: deps.fetchRoutingRules || null,
    // The report boundary reads the lane's jobs.
    readLandingJob: deps.readLandingJob || null,
    // The event router (lib/program/events.js). Optional — a caller that never delivers
    // program events simply does not pass one, and the report route behaves exactly as before.
    eventRouter: deps.eventRouter || null,
    // The lane door's production deps. The internal session create and the internal submission
    // path live in server scope (server/init/14.js passes them on its existing programs line); the
    // machine facts come from the local host's own readers. A caller may inject any of them.
    createSession: deps.createSession || null,
    submitPrompt: deps.submitPrompt || null,
    // the lane
    // launch's submission row and its delivery watch, both built in server scope by
    // server/init/14.js. They ride THIS table so lib/api/programs/parts/02-handle-post.js#laneLaunchDeps
    // reads one deps source — an unforwarded dep is a silently unwritten row.
    recordBriefSubmission: deps.recordBriefSubmission || null,
    watchBriefDelivery: deps.watchBriefDelivery || null,
    writeLeadRoute: deps.writeLeadRoute || null,
    newSessionId: deps.newSessionId || null,
    machines: deps.machines || null,
    createWorktree: deps.createWorktree || null,
    // The folder root a lane with no `repo_root` gets its own folder under
    // (<CTM data dir>/program-lanes). Null on a caller that wired none: an omitted repo_root is then
    // refused with the explicit `repo_root is required on this server.` rather than an invented path.
    laneFolderRoot: deps.laneFolderRoot || null,
    hostSample: deps.hostSample || null,
    scorecard: deps.scorecard || null,
    lastChosenAt: deps.lastChosenAt || null,
    // The tier-1 rename op (CTM's existing db-owner `renameSession`, the writer
    // POST /api/sessions/rename uses). Server scope, so it is injected; a caller without one still
    // starts programs (the response reports title_set:false) rather than opening a second title writer.
    renameSession: deps.renameSession || null,
    now: deps.now || null,
    // sa: the cross-machine peer bundle (lib/program/peer-handlers.js#productionPeerDeps)
    // the adopt saga branches on. Absent → production's own readers, so the doors work untouched; a
    // caller that hands one in (a route test with an in-process transport, or a future embedding)
    // replaces the whole bundle rather than one reader at a time.
    peerDeps: deps.peerDeps || null,
  };
  return S.__module.exports;
}

// Test seam: the handlers, without the router.
function _handlers() {
  return {
    handleGetStaffing: handlePost.handleGetStaffing, handlePutStaffing: handlePost.handlePutStaffing, handleGetBoard: handlePost.handleGetBoard, handlePostReport: handlePost.handlePostReport,
    handlePostRuling: handlePost.handlePostRuling, handlePostRulingRevoke: handlePost.handlePostRulingRevoke, superAgentEnabled: superAgent.superAgentEnabled,
    handlePostGrantRequest: handlePost.handlePostGrantRequest, handleGetGrantCheck: handlePost.handleGetGrantCheck, handlePostGrantConsume: handlePost.handlePostGrantConsume, handlePostGrantRevoke: handlePost.handlePostGrantRevoke,
    handleGetGrantCard: handlePost.handleGetGrantCard, handlePostGrantDecision: handlePost.handlePostGrantDecision, handleGetPendingGrants: handlePost.handleGetPendingGrants, grantsEnabled: superAgent.grantsEnabled,
    handlePostOwnerQuestion: handlePost.handlePostOwnerQuestion, handlePostOwnerQuestionClose: handlePost.handlePostOwnerQuestionClose,
    handleGetMyOwnerQuestions: handlePost.handleGetMyOwnerQuestions, handleGetOwnerQuestions: handlePost.handleGetOwnerQuestions,
    handlePostLaneCreate: handlePost.handlePostLaneCreate,
    handlePostProgramStart: handlePost.handlePostProgramStart, handlePostLaneMessage: handlePost.handlePostLaneMessage, handlePostLaneResume: handlePost.handlePostLaneResume, handlePostLaneEnd: handlePost.handlePostLaneEnd, handlePostAdopt: handlePost.handlePostAdopt,
    handleGetMyBoard: handlePost.handleGetMyBoard,
    // The EM's follow-up door (lib/api/programs/followups-route.js), reachable from the test seam
    // without the router (its route row lives in init/01.js).
    handlePostFollowups: require('../followups-route').handlePostFollowups,
  };
}

// Server/init/14.js builds the event router AFTER this module's configure line (the router
// needs deps that line's statement range must not grow), so it hands the router in here.
function setEventRouter(router) {
  if (S._deps) S._deps.eventRouter = router || null;
  return S.__module.exports;
}
exports.register = register;
exports.productionOwnerEvidence = productionOwnerEvidence;
exports.configure = configure;
exports._handlers = _handlers;
exports.setEventRouter = setEventRouter;
exports.dispatchInternal = dispatchInternal;
