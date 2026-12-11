'use strict';

// Production wiring of the
// program event drain loop. server/init/14.js calls startProgramEvents(S) on its existing programs line,
// so that file keeps the statement count its split plan maps (a new top-level statement there breaks
// every test that slices the logical server source).
//
// Producers write `program_events` rows (the report door, the rulings, the watchdog); the loop
// claims them under a lease, coalesces every due row for one target session into ONE prompt, and
// delivers it through the SAME internal submission path the phone and the queue autosend use — NOT
// submitPromptToSession(), whose submitWs() refuses without a live client socket (`current()` is false
// for a null ws). `clientMessageId = 'pe-' + first_event_id` makes a redelivery after a lease expiry
// the same logical message. The loop runs only while programs are enabled (CTM_SUPER_AGENT, default
// ON); the timer is unref'd inside startDrainLoop.

const path = require('node:path');
// The canonical session accessor.
// `S` has NO `listSessions` member in production — server/init/02.js sets S.sessions / S.sessionEvents /
// S.getSession / S.requireSession only — so every listSessions read taken off `S` answered `undefined` and the
// landing sweep, the ask surface's `byTitle` and `listRecentlyResumed` all saw an empty list.
// lib/agent-memory-bootstrap.js:63-67 makes this same import for the same reason.
const serverState = require('../../server-state');
const programEvents = require('./events');
// The hold/release trace, a module
// of its own because createEventRouter/drainOnce are at their own-line budget. It is injected below.
const { createHoldTrace } = require('./event-hold-trace');
// The screen confirmation
// of the DRAFT fact — its pure composer parser and the rate-limited check the drain asks for.
const { createDraftCheck, composerTextFromScreen } = require('./draft-screen');
// The block renderer and its flag gate, both from the module the routes
// write through — the block text lives in exactly one place, and this file only feeds it rows.
const { ownerQuestionBlock, ownerQuestionsEnabled } = require('./owner-questions');
const programsApi = require('../api/programs');
const sessionAsksApi = require('../api/session-asks');
const realLifeApprovalsApi = require('../real-life/approvals-route');
const landingQueue = require('../landing/queue');
const landingGit = require('../landing/git');
// The readers the cross-machine branch needs. All lazy in effect — none of them boots
// anything, and none of them is reached at all on a machine without a program or without the flag.
const { getLane, getMember, getProgram, getProgramLabel } = require('./store-read');
// The ONE sender resolver. Two
// readers in this file used to answer `runtime.session.title || ''` (and null) for a LIVE session and
// never read the `ctm_sessions` row whose title IS set — the source of the mis-routed name.
const { senderTitle } = require('./sender-identity');
// The lane readers of the drain's parked
// path — the pure liveness classifier and the lane rule below, both read at call time.
const { laneLiveness } = require('./lane-liveness');
// The board's lane-approval chip registry (lib/program/lane-approvals.js).
const laneApprovals = require('./lane-approvals');
const { programPoolEnabled } = require('./pool-flag');
// The ONE flag read
// and the interrupted-verdict predicate the drain's idle gate below is built from.
const { laneSilenceEnabled, isInterruptedVerdict } = require('./lane-silence');
// The ONE "no turn is
// running" predicate (also read by lib/stop-compact.js), so the drain's busy gate stops treating a
// turn-closed session with declared background work as busy.
const { verdictIsTurnless } = require('../session-verdict');
// `machineDisplayName` rides along with
// `selfInstanceId` — the ONE machines-registry name reader a remote footnote prints beside its id.
const { selfInstanceId, machineDisplayName } = require('./peer-handlers');
// The reply leg's stapler — the SAME
// primitive lib/program/session-asks.js runs on the ask leg, over this drain's own handle, mutation
// and transport (`claimContextFor` is the home reader the ask leg uses too).
const { collectAttestations, storeReaders } = require('../object-attestation');
const { claimContextFor } = require('./membership');
// The two holder sweeps and
// the landing readers they need. All of the fs/git/S work lives in that module, so this file stays a
// wiring file.
const { createAttentionSweeps, createLandingReads, createWaitersOf, loadMarkHoldEscalated, loadParkConflictHold } = require('./attention-sweeps');
// The ONE waiting-job rule, handed to the
// waiter reader below. It cannot be required FROM attention-sweeps.js: watchdog.js requires events.js,
// which requires that module — this file is where both sides are reachable acyclically.
const { landingJobIdOf, WATCHDOG } = require('./watchdog');
// The RESTORE holder and the two
// lib primitives it reads a transcript with. See detectLostTaskOffThread below for why the tail read
// goes through the lib read-pool client rather than the server's `_offthreadRead` wrapper.
const { createLostTaskAttention } = require('./lost-task-attention');
const restoreDetector = require('../restore-interruption-detector');
const { requestOnActiveReadPool } = require('../read-pool-client');
const { intFlag, laneLandingEmEnabled, codexNoticeContextFragmentEnabled } = require('../env-flags');
// The Codex contextual
// fragment the local PTY sink wraps a notice in for a Codex recipient.
const { wrapCodexContextFragment } = require('./events-render');
// The per-session
// inbox the `inbox-watch` hook watches, and the flag that turns the whole wake-budget behaviour on.
const sessionInboxWatch = require('../session-inbox-watch');
const { getDataDir } = require('../data-dir');
const { wakeBudgetEnabled } = require('./delivery-class');

// The same span the restore path allows its own tail read — the SAME flag
// server/parts/17-schedule-recent.js reads (CTM_RESTORE_INTERRUPTION_TIMEOUT_MS, default 15000), so
// an operator who widened the restore read widens this one too. Called from the drain tick, never on
// the restore critical path.
const LOST_TASK_TAIL_TIMEOUT_MS = Math.max(3000, Number(intFlag('CTM_RESTORE_INTERRUPTION_TIMEOUT_MS', 15_000)) || 15_000);

// The `lane.landing`
// sweep's reader helpers — the per-session landing view (the SAME reader the sidebar chip renders)
// and the landed-commit file list. They live in lib/program/lane-landing-sweep.js so this factory stays
// inside its own-line budget, and the router call below passes its deps literal through
// `withLaneLandingReaders` so the readers reach the router WITHOUT adding a line to it.
const laneLandingSweep = require('./lane-landing-sweep');

/**
 * The agent type the detector resolves its transcript with. The restore path derives it from
 * the startup task's `cmd` (S.detectAgentType); a LIVE session already carries the detected value.
 */
function _sessionAgentType(S, session) {
  const declared = String((session && (session.agentType || session._providerId)) || '');
  const raw = declared
    || (typeof S.detectAgentType === 'function' ? String(S.detectAgentType((session && session.cmd) || '') || '') : '');
  if (!raw) return '';
  return typeof S.normalizeAgentType === 'function' ? (S.normalizeAgentType(raw) || raw) : raw;
}

// The session facts the ask
// surface reads, all of them the SAME readers the drain below uses — a session is askable exactly when
// it is a session this process can wake (that is the whole point of "another session, as data").
// `idleSince` reads the SAME status-ledger verdict the drain's own idle gate reads (the router below
// keeps its own `isIdle` for that gate), narrowed to the one thing the ask sweep may act on: the instant
// the target's last turn ENDED, or null while it is not idle. A delivery happens only when the target is
// idle, so on the next tick an idle reading alone cannot mean the target has seen the ask — only a
// verdict `since` strictly LATER than the ask's delivery proves a turn closed after it arrived
// (lib/program/session-asks.js#sweepAsks).
//
// The session LIST is injected, not
// read off `S` — `S` carries no `listSessions` member in production, so `byTitle` has always
// answered [] there (read from the code; no live ask-by-title was measured).
/** The domain handle the program store lives on, resolved the same way `db()` below resolves it. */
function coreDbOf(S) {
  try {
    return typeof S.dbModule.dbFor === 'function' ? S.dbModule.dbFor('programs') : S.dbModule.getDomainDb('core');
  } catch {
    return null; // expected: no db module wired (a bare S, or a test) -> no durable row to read
  }
}

/** The `ctm_sessions` row, with the `user_renamed` the resolver's first candidate needs. */
function ctmSessionRow(db, id) {
  if (!db || typeof db.prepare !== 'function' || !id) return null;
  try {
    return db.prepare('SELECT id, title, user_renamed FROM ctm_sessions WHERE id = ?').get(String(id)) || null;
  } catch {
    return null; // expected: a database with no ctm_sessions table has no row to read
  }
}

function sessionFactsOf(S, listSessions) {
  const live = (id) => S.getSession(String(id)) || null;
  // The DURABLE half of a
  // session's name — the `ctm_sessions` row, whose title IS set (`user_renamed=1`) for the senders
  // this reader serves. The old reader answered '' for any LIVE session and never reached this row,
  // which is what put a raw 36-char id into the ask/reply envelopes. A process with no db module (or a
  // test that passes only `getSession`) reads no row and keeps exactly the old answer.
  const rowFor = (id) => ctmSessionRow(coreDbOf(S), id);
  return {
    exists: (id) => {
      const session = live(id);
      return Boolean(session) && session.status !== 'exited' && session.status !== 'closed';
    },
    // Still null when the session is unknown BOTH at runtime and in the DB: the callers' own
    // `session <id8>` fallback owns that case (lib/program/session-asks.js#senderTitleOf).
    title: (id) => {
      const session = live(id);
      const row = rowFor(id);
      if (!session && !row) return null;
      return senderTitle(id, { runtimeSession: live, dbRow: rowFor });
    },
    byTitle: (title) => {
      const wanted = String(title || '');
      return listSessions()
        .filter((session) => session && String(session.title || '') === wanted)
        .map((session) => ({ ctmSessionId: String(session.id), title: wanted }));
    },
    // First release is same-CTM only; a box session is a mirror here (lib/remote-machine-catalog.js).
    isRemote: (id) => {
      try {
        const mirror = require('../remote-machine-catalog').getMirrorSessionMachine(String(id), {});
        return Boolean(mirror && (mirror.machineInstanceId || mirror.instanceId));
      } catch {
        return false; // expected: a catalog fault must not turn a local session into a remote refusal
      }
    },
    // A worker reports to its lead and may not open asks (lib/session-class.js#isWorkerSession).
    isWorker: (id) => {
      const session = live(id);
      return Boolean(session) && session.agentRole === 'worker';
    },
    idleSince: (id) => {
      const session = live(id);
      if (!session) return null;
      const verdict = S._statusLedgerVerdict(session, Date.now());
      if (!verdict || verdict.status !== 'idle') return null;
      const since = Number(verdict.since);
      return Number.isFinite(since) ? since : null;
    },
  };
}

/**
 * The LANE RULE. A target is a program lane
 * — the only kind of target the drain may WAKE instead of settling `target_gone` — when ALL of these
 * hold, read fresh at drain time:
 *   * the session has a `program_members` row with role 'tl' (a lane lead; the EM and a plain session
 *     are not lanes), and
 *   * its program is not ended (`programs.state` / `ended_at`), and
 *   * its lane has not ended (`program_lanes.ended_json IS NULL`), and
 *   * the lane is LOCAL (`machine_id` empty). A remote lane's liveness is the MEMBER machine's verdict
 *     (`createPoolWiring#sessionAlive` answers null for it), so cross-machine wake is deliberately NOT
 *     built here.
 * Everything else — no member row, a corrupt/unreadable store, no program tables at all — answers
 * null, i.e. exactly today's behaviour for that target.
 *
 * @param {Function} db () => an open program-domain handle (the same reader `startProgramEvents` uses)
 * @returns {Function} (sessionId) => {ticketId, programId, slug, emSessionId}|null
 */
function createLaneOf(db) {
  return (sessionId) => {
    const id = sessionId === undefined || sessionId === null ? '' : String(sessionId);
    if (!id) return null;
    try {
      const member = getMember(db(), id);
      if (!member || member.role !== 'tl' || !member.ticketId) return null;
      const lane = getLane(db(), member.ticketId);
      if (!lane || lane.ended) return null;
      if (String(lane.machineId || '')) return null;
      const program = getProgram(db(), lane.programId);
      if (!program || program.ended || program.state === 'ended') return null;
      return {
        ticketId: lane.ticketId,
        programId: String(lane.programId),
        slug: lane.slug,
        emSessionId: program.emCtmSessionId || null,
      };
    } catch {
      // expected: a database that never ran a program has no program tables — the target is not a lane
      // and the drain keeps its earlier path (unreachable is unknown, never a claim)
      return null;
    }
  };
}

/**
 * The LANE EM a
 * landing escalation is DELIVERED to — `createAttentionSweeps`'s `laneOfJob(jobId) => {programId,
 * target}|null`, the dep production passed neither of until now, so `laneOfJob` defaulted to
 * `async () => null` and EVERY escalation silently took the owner surface (which is `mark and drop`
 * on a box with no push wired: the escalation was recorded as delivered and reached nobody).
 *
 * The rule is the one `createWaitersOf` already reads, INVERTED: the local, un-ended program lanes
 * whose newest report names the job (`landingJobIdOf`) — and `createLaneOf` names the lane's program
 * and its EM session. Nothing new is asked of the store, so the two readers cannot drift.
 *
 * A lane with no EM session answers null rather than a target-less lane: `deliverToLane` throws on a
 * lane it cannot address, and a throw is "the escalation is still owed" (retry forever) — the honest
 * answer is "no lane to deliver through", which falls through to the owner surface.
 *
 * A landing attention must NEVER join the cross-box delivery path — `machineOf` /
 * `memberMachineOf` resolve a machine only for a PROGRAM MEMBER, and a landing submitter is not one, so a
 * notice addressed to another box's session reads as "local here", nothing answers it, and the row settles
 * `target_gone` soon after. A remote landing notice is a notice nobody receives.
 *
 * @param {Function} waitersOf async (jobId) => string[]  the sessions waiting (createWaitersOf)
 * @param {Function} laneOf (sessionId) => lane|null      the lane a session owns (createLaneOf)
 * @returns {(jobId:string) => Promise<{programId:string, target:string}|null>}
 */
function createLaneOfJob(waitersOf, laneOf) {
  const waitersOfFn = typeof waitersOf === 'function' ? waitersOf : async () => [];
  const laneOfFn = typeof laneOf === 'function' ? laneOf : () => null;
  return async (jobId) => {
    try {
      for (const session of await waitersOfFn(jobId)) {
        const lane = laneOfFn(session);
        if (lane && lane.programId && lane.emSessionId) {
          return { programId: String(lane.programId), target: String(lane.emSessionId) };
        }
      }
    } catch (error) {
      // REPORT: an unreadable program store is "no lane this tick" — the escalation then takes the owner
      // surface, which is still a delivery. A mute escalation is the bug this change exists to end, never a
      // late one.
      console.error('[program-events] escalation lane lookup failed:', (error && error.message) || error);
    }
    return null;
  };
}

/**
 * The
 * drain's LOCAL submit — the one site that decides how a rendered delivery reaches a local session.
 *
 * Today it is a PTY paste plus Enter (`_sendRemoteTerminalSubmission`), which in a Claude session IS a
 * user prompt: it shows as a `❯` band in the Term tab and a `user` turn in the transcript, i.e. the
 * program's words are indistinguishable from the owner's own. That is replaced, for a Claude session
 * whose `inbox-watch` watcher is live, with an append to that session's inbox file — the watcher prints
 * the text to stderr and exits 2, and Claude Code wakes the session with a system notice instead.
 *
 * The branch is taken only when ALL THREE hold, and every other case keeps today's behaviour
 * byte-for-byte:
 *   - the wake budget is on (`CTM_WAKE_BUDGET !== '0'`, read at CALL time so a flip needs no restart);
 *   - the target is a Claude session — no other harness has the asyncRewake hook (Codex keeps PTY);
 *   - `inboxWatchLive` says a watcher is there (a lock older than its own deadline, or one whose
 *     pid is gone, reads NOT live — so a dead watcher costs the inbox path, never the fact).
 *
 * The answer returned to the drain is the same `{ok:true}` shape `deliverText` already settles rows
 * `delivered` on (lib/program/events-remote.js:171-182); `deliveredVia` rides that SAME answer object,
 * so the channel is recorded without adding a key to the drain summary or a column to `program_events`.
 *
 * @param {object} S the server state object (`getSession`, `remoteSessionsApi`, `detectAgentType`)
 * @param {{stateDir?:string}} [opts] the CTM data dir; production passes nothing and resolves it at
 *   call time (`getDataDir()`), so a dev instance's CTM_DATA_DIR override is honoured.
 * @returns {(args:{sessionId:string,text:string,clientMessageId:string,noTyping?:boolean}) => Promise<object>}
 */
function createLocalSubmit(S, { stateDir = null } = {}) {
  const root = () => stateDir || getDataDir();
  return async ({ sessionId, text, clientMessageId, programId, noTyping = false }) => {
    let session = null;
    try {
      session = S.getSession(String(sessionId));
    } catch {
      /* expected: no session map (a boot mid-flight, or a test double) reads as "no agent type", so
         the delivery keeps today's PTY path rather than being lost */
      session = null;
    }
    if (wakeBudgetEnabled() && _sessionAgentType(S, session) === 'claude') {
      try {
        if (await sessionInboxWatch.inboxWatchLive(sessionId, { stateDir: root() })) {
          await sessionInboxWatch.appendInbox(sessionId, text, { stateDir: root() });
          return { ok: true, deliveredVia: 'inbox-watch' };
        }
      } catch (error) {
        // REPORT: an inbox write that failed must never cost the fact — fall through to the PTY
        // typing below, which is the path every other case already takes.
        console.error('[program-events] inbox-watch delivery failed:', (error && error.message) || error);
      }
    }
    // `noTyping` — the drain asked for
    // the inbox transport because the owner has a draft open (a `user_driving` hold it is allowed to
    // bypass). If the watcher is not live (or the append threw), NEVER type: answer a refusal the
    // drain settles `pending` with code `user_driving`, so a later tick retries the inbox path.
    if (noTyping) return { ok: false, code: 'user_driving' };
    // A Codex
    // recipient reads a CTM notice as a Codex contextual fragment, which remote compaction DROPS
    // instead of retaining verbatim in its 64k user-message budget. The recipient's
    // agent family is the SAME `_sessionAgentType(S, session)` read the inbox branch above takes; the
    // wrap is PTY-only and gated by the flag, so the inbox path, a Claude recipient and the `text`
    // handed to the ledger/board stay byte-identical. Owner prompts and `/compact` never reach
    // this sink. This one sink serves program-event AND session-ask AND the worker-terminal
    // backstop's `[CTM]` notice (all call createLocalSubmit), so each is wrapped by the same rule.
    const outbound = codexNoticeContextFragmentEnabled() && _sessionAgentType(S, session) === 'codex'
      ? wrapCodexContextFragment(text)
      : text;
    return S.remoteSessionsApi._sendRemoteTerminalSubmission(
      { ctmAuth: {} }, sessionId, outbound, {
        messageId: clientMessageId,
        source: 'program-events',
        action: 'submit-prompt',
        // a program-event
        // delivery is NOT the owner typing, so its provenance row says so: 'session-ask' for the ask
        // program's envelope (lib/program/session-asks.js#ASK_PROGRAM_ID), 'program-event' otherwise.
        // Both are application doors, so the label is `automation` (a relayed hub may still claim
        // one of the program sources, which provenanceLabel then renders as `session`).
        deliveryPath: programId === 'session-asks' ? 'session-ask' : 'program-event',
      },
    );
  };
}

/**
 * The drain's transport predicate for
 * the `user_driving` hold. True only when a `user_driving` row for `target` WILL be delivered through
 * the session's live inbox watcher — which types nothing — so the hold is not needed. It is the exact
 * conjunction `createLocalSubmit` above takes the inbox branch on (`wakeBudgetEnabled()` and a Claude
 * session whose `inboxWatchLive` is true), plus the `CTM_LANE_LANDING_EM` kill switch, so a flag-off
 * machine answers false and keeps today's `user_driving` hold.
 *
 * The state dir is the SAME one `createLocalSubmit(S)` reads (production passes no `stateDir`, so both
 * resolve `getDataDir()` at call time — one override, one inbox). Any fault reads false: a probe that
 * cannot prove the inbox is live leaves the draft standing, never types.
 *
 * @param {object} S the server state object (`getSession`, `detectAgentType`, `normalizeAgentType`)
 * @returns {(target:string) => Promise<boolean>}
 */
function createDraftDeliverable(S) {
  return async (target) => {
    if (!laneLandingEmEnabled()) return false;
    if (!wakeBudgetEnabled()) return false;
    let session = null;
    try {
      session = S.getSession(String(target));
    } catch {
      /* expected: no session map (a test double) reads as "no agent type" -> not deliverable by inbox */
      session = null;
    }
    if (_sessionAgentType(S, session) !== 'claude') return false;
    try {
      return await sessionInboxWatch.inboxWatchLive(target, { stateDir: getDataDir() });
    } catch (error) {
      // REPORT: a probe fault answers false — the draft STANDS and the row keeps its hold.
      console.error('[program-events] draftDeliverable probe failed:', (error && error.message) || error);
      return false;
    }
  };
}

/**
 * The screen confirmation of
 * the DRAFT fact — the check the drain asks for while it holds a row as `user_driving`.
 *
 * `readComposer` reads the SAME viewport and provider id server/parts/30-wait-state.js
 * (`reconcileSessionWaitState`, ~673) reads: the session's provider id (`session._providerId`, else
 * `providerIdFromCmd(session.cmd)`) and `S._statusBindings.currentWaitViewport(session, await
 * S._statusBindings.readWaitViewport(session, readViewportText, session))`. Both readers are threaded in
 * as opts from `startProgramEvents` because neither is assigned on `S` in production: they are
 * `getHeadless._getHeadlessViewportText` and `completeRestore._providerIdFromCmd` — module locals of
 * server/init/14.js, exactly as its sibling `readDialog` dep spells them. A missing reader fails CLOSED
 * (readComposer resolves `{read:'none'}`, the draft STANDS) and logs ONCE per process. A read that is
 * not `ok`, a target that is not Claude Code, or a composer that is not empty likewise resolve a
 * non-`ok`/non-empty answer, so the draft stands. `clearDraft` is the caller's ONE owner-hold instance
 * — never a second.
 *
 * Each answer is an outcome `{read, branch, text}` (never the text itself in the
 * diagnostic) recorded through `S.dbModule.addSessionDiagnostic`, with the open draft's
 * `{opened_at_ms, open_class}` from the SAME owner-hold instance — see lib/program/draft-screen.js.
 *
 * @param {object} S the server state object (reads `dbModule.addSessionDiagnostic` for the diagnostics)
 * @param {object|null} ownerHold the process's owner-hold instance (lib/owner-hold.js)
 * @param {{readViewportText?:Function, providerIdFromCmd?:Function}} [readers] server/init/14.js module locals
 * @returns {(target:string) => (Promise<void>|undefined)} see lib/program/draft-screen.js#createDraftCheck
 */
let draftCheckUnavailableLogged = false;
function createComposerScreenCheck(S, ownerHold, { readViewportText, providerIdFromCmd } = {}) {
  const missing = typeof readViewportText !== 'function' ? 'readViewportText'
    : (typeof providerIdFromCmd !== 'function' ? 'providerIdFromCmd' : null);
  if (missing && !draftCheckUnavailableLogged) {
    draftCheckUnavailableLogged = true;
    console.error(`[program-events] draft check unavailable: ${missing}`);
  }
  // The session-diagnostic writer, best-effort. `S.dbModule.addSessionDiagnostic`
  // is the SAME production writer em-lane-work.js's `_diagnosticsWriter` falls back to; absent (a
  // test double, or early boot) the draft check falls back to its own console line per change.
  const recordDiagnostic = S && S.dbModule && typeof S.dbModule.addSessionDiagnostic === 'function'
    ? (sessionId, event, details) => S.dbModule.addSessionDiagnostic(sessionId, event, details)
    : null;
  return createDraftCheck({
    readComposer: async (id) => {
      if (missing) return { read: 'none', branch: 'no_reader', text: null };
      const session = S.getSession(String(id));
      if (!session) return { read: 'none', branch: 'no_session', text: null };
      const providerId = session._providerId || providerIdFromCmd(session.cmd || '');
      if (String(providerId) !== 'claude-code') return { read: 'none', branch: 'not_claude', text: null };
      const obs = S._statusBindings.currentWaitViewport(
        session, await S._statusBindings.readWaitViewport(session, readViewportText, session),
      );
      if (!obs || obs.read !== 'ok') return { read: obs ? String(obs.read) : 'none', branch: obs && obs.branch ? String(obs.branch) : 'viewport_not_ok', text: null };
      return { read: 'ok', branch: 'composer', text: composerTextFromScreen(obs.text, providerId) };
    },
    clearDraft: (id) => (ownerHold ? ownerHold.clearDraft(id) : false),
    recordDiagnostic,
    draftInfoOf: (id) => (ownerHold && typeof ownerHold.draftInfo === 'function' ? ownerHold.draftInfo(id) : null),
  });
}

/**
 * The cross-machine half of the wiring, in ONE place. `startProgramEvents`
 * calls it with production's readers; tests/program-events-relay.test.js calls it with two in-process
 * machines and a fake transport, so the behaviour those tests prove IS the behaviour production runs
 * (rather than a second copy of the mapping that could drift).
 *
 * deps:
 *   db             () => handle    the program-domain READ handle (members, lanes, programs)
 *   poolEnabled    () => boolean   the pool flag; absent/off = today's local-only wiring
 *   isLocalAlive   (id) => boolean this machine's own liveness verdict for a LOCAL session
 *   isLocalIdle    (id) => boolean this machine's own idle verdict for a LOCAL session
 *   localSubmit    ({sessionId,text,clientMessageId,programId}) => answer
 *   sendToMachine  ({machineInstanceId,callerSessionId,op,args}) => Promise<answer>
 *   selfInstanceId () => string
 */
function createPoolWiring(deps = {}) {
  const db = deps.db;
  const poolOn = typeof deps.poolEnabled === 'function' ? deps.poolEnabled : () => false;
  const isLocalAlive = typeof deps.isLocalAlive === 'function' ? deps.isLocalAlive : () => false;
  const isLocalIdle = typeof deps.isLocalIdle === 'function' ? deps.isLocalIdle : () => true;
  const localSubmit = typeof deps.localSubmit === 'function' ? deps.localSubmit : () => ({ ok: false, error: 'no_submit' });
  // The LOCAL transport's draft predicate, passed in beside `localSubmit` (both
  // read the same session inbox). Absent -> null, so the drain's owner gate keeps today's hold.
  const draftDeliverable = typeof deps.draftDeliverable === 'function' ? deps.draftDeliverable : null;
  const send = typeof deps.sendToMachine === 'function' ? deps.sendToMachine : null;
  const selfId = typeof deps.selfInstanceId === 'function' ? deps.selfInstanceId : () => '';
  const sendOp = async (req) => (send ? send(req) : { ok: false, code: 'bridge_not_wired' });

  // The member's lane machine_id ('' = this machine, or no lane — the EM itself).
  const memberMachineOf = (id) => {
    if (!poolOn()) return '';
    try {
      const member = getMember(db(), String(id));
      if (!member || !member.ticketId) return '';
      const lane = getLane(db(), member.ticketId);
      return lane && lane.machineId ? String(lane.machineId) : '';
    } catch {
      return ''; // expected: no program tables / no lane -> the target is local (today's path)
    }
  };
  // The caller a peer op speaks for is the program's EM session — the home IS the EM's machine,
  // so the member's own caller check resolves it the same way a direct call would.
  const emOf = (programId) => {
    if (!programId) return '';
    try {
      const program = getProgram(db(), String(programId));
      return program && program.emCtmSessionId ? String(program.emCtmSessionId) : '';
    } catch {
      return ''; // expected: no programs table -> no EM to name (the op is refused, never mis-addressed)
    }
  };
  return {
    memberMachineOf,
    draftDeliverable,
    machineOf: (id) => (poolOn() ? memberMachineOf(id) : ''),
    // A remote target's liveness and idleness are the MEMBER's verdicts, so this side
    // answers null for both and the row waits on the member's own idle gate.
    sessionAlive: (id) => (memberMachineOf(id) ? null : isLocalAlive(id)),
    isIdle: (id) => (memberMachineOf(id) ? null : isLocalIdle(id)),
    // A remote lane is delivered by the MEMBER — one `program.deliver` op carrying the text
    // this side rendered. `{terminal:'target_gone'}` is the member's own verdict (there is no claim
    // for that session here); every other failure stays pending with the existing backoff.
    submit: ({ sessionId, text, clientMessageId, programId, noTyping = false }) => (memberMachineOf(sessionId)
      ? sendOp({
        machineInstanceId: memberMachineOf(sessionId),
        callerSessionId: emOf(programId),
        op: 'program.deliver',
        args: { delivery_id: `${selfId()}:deliver:${clientMessageId}`, target: sessionId, text, program_id: programId },
      }).then((answer) => {
        const result = answer && answer.ok === true && answer.result && typeof answer.result === 'object' ? answer.result : null;
        if (result && result.accepted === true) return { ok: true };
        if (result && result.code === 'not_a_member_here') return { ok: false, terminal: 'target_gone' };
        return { ok: false, error: String((answer && answer.code) || 'deliver_failed') };
      })
      : localSubmit({ sessionId, text, clientMessageId, programId, noTyping })),
    sendToMachine: send ? (req) => send(req) : null,
    selfInstanceId: () => selfId(),
  };
}

/**
 * The drain's
 * LOCAL idle verdict, extracted as a factory so tests drive the very function `startProgramEvents`
 * wires (tests/program-events-turnless-delivery.test.js) rather than a second copy that could drift.
 *
 * The gate is "no TURN is open", not "the verdict is exactly idle": an IDLE verdict passes, and so
 * does a `running` verdict whose reason is declared BACKGROUND work (`background:monitor|shell|mixed`)
 * — the ledger marks such a session `turnOpen: false` (lib/session-status-ledger.js:773-780), so a
 * Claude EM sitting at its prompt with a passive artifact-comment monitor still receives its lane's
 * questions. Every turn-shaped verdict (`running/turn:*`, `running/tool:*`, `running/probable:*`,
 * `stalled`, `needs_you`, `unknown`, `exited`) refuses. The one extra exception is the existing
 * CTM_LANE_SILENCE `waiting:interrupted` window:
 * a restart-cut turn leaves a NON-blocking wait while the session SITS AT ITS PROMPT, so the row is not
 * held `target_busy` for half an hour. With CTM_LANE_SILENCE=0 this is exactly `verdictIsTurnless`.
 *
 * @param {object} S the server state (getSession, _statusLedgerVerdict)
 * @param {{now?:() => number}} [deps]
 * @returns {(id:string) => boolean} the local idle predicate (`null`-free: a missing/unreadable
 *   verdict answers false, the safe "busy" direction)
 */
function createLocalIdle(S, { now = () => Date.now() } = {}) {
  return (id) => {
    const session = S.getSession(id);
    if (!session) return false;
    const verdict = S._statusLedgerVerdict(session, now());
    if (!verdict) return false;
    if (verdictIsTurnless(verdict)) return true;
    return laneSilenceEnabled() && isInterruptedVerdict(verdict);
  };
}

/**
 * The SIBLING of `createLocalIdle`: the status VERDICT the idle gate judged, not its boolean. A caller
 * that must NAME why a delivery waits (the `lead_status` the lane-message door answers with, the
 * delivery-stuck notice) reads the SAME `_statusLedgerVerdict` — one reader, so the word an EM is told
 * and the word the gate refused on can never disagree. `isIdle`'s contract stays boolean.
 *
 * @param {object} S the server state (getSession, _statusLedgerVerdict)
 * @param {{now?:() => number}} [deps]
 * @returns {(id:string) => ({status:string, reason:string}|null)} null for a missing/unreadable verdict
 */
function createLocalIdleVerdict(S, { now = () => Date.now() } = {}) {
  return (id) => {
    const session = S.getSession(String(id));
    if (!session) return null;
    const verdict = S._statusLedgerVerdict(session, now());
    return verdict ? { status: verdict.status, reason: verdict.reason } : null;
  };
}

/**
 * lead-model-switch (T4 relaunch): the drain's "is this session's lead model being switched RIGHT NOW?"
 * reader — the SAME question lib/program/economy-wiring.js#leadSwitchPending asks, over the switch
 * service's own lib/lead-model-switch/parts/03-pivot.js#hasPendingSwitch (states preparing | queued |
 * relaunching | awaiting_turn, plus a source recovery running/awaiting its next idle edge).
 *
 * A lead model switch RELAUNCHES the session's process UNDER THE SAME ctm session id, and the service
 * takes the session OUT of the live map while it does — so the drain's `sessionAlive` verdict reads
 * false for a session that is about to come back, and any row claimed in that window (a T4
 * `[CTM takeover]` handoff, an EM answer, a correction) was dropped forever with zero attempts. The
 * drain checks THIS reader before its `sessionAlive === false` terminal branch and, when it answers
 * true, HOLDS the rows pending (lib/program/events.js#drainOnce, code `lead_relaunching`) instead of
 * settling them target_gone. A switch that ends FAILED or committed clears the hold by itself (this
 * reader answers false) and the next tick's existing rules deliver or settle the row.
 *
 * Extracted as a factory — like `createLocalIdle` above — so a test drives the very function
 * `startProgramEvents` wires rather than a second copy that could drift. `S.leadModelSwitch` is read at
 * CALL time (it is assigned in server/init/13.js, after this module loads); a host with no such service
 * answers false, so the drain behaves exactly as it did before.
 *
 * @param {object} S the server state object (`leadModelSwitch` — lib/lead-model-switch-runtime.js)
 * @returns {(id:string) => boolean}
 */
function createLeadSwitchPending(S) {
  return (sessionId) => {
    const id = String(sessionId == null ? '' : sessionId).trim();
    if (!id) return false;
    const service = S && S.leadModelSwitch;
    if (!service || typeof service.hasPendingSwitch !== 'function') return false;
    try {
      return service.hasPendingSwitch(id) === true;
    } catch {
      // expected: an unreadable registry is "not pending"; the drain then takes the ordinary liveness
      // path for this target rather than holding a row forever.
      return false;
    }
  };
}

/**
 * The ONE dialer shape the program transport requires — the box
 * dialer (lib/hub-bridge-box.js, `S.hubBridgeBox`), never the local `S.hubBridge` dispatcher, which
 * exports no `call` and would refuse every op `bridge_not_wired` before a lane was chosen.
 *
 * A named helper rather than a second inline literal for two reasons: the two callers cannot drift
 * apart, and the file keeps exactly ONE `sendToMachine: (req) => require('./peer-transport')…` site —
 * the drain's own — which is what tests/program-peer-transport.test.js reads (it scans the file's
 * first occurrence to prove the DRAIN's dep is the dialer, so a second literal earlier in the file
 * would shadow it).
 *
 * @param {object} hubBridgeBox the dialer (`{call}`), from `S.hubBridgeBox`
 * @returns {Function} `(req) => Promise<answer>`
 */
function hubBridgeDialer(hubBridgeBox) {
  return (req) => require('./peer-transport').sendToMachine(req, { hubBridgeBox });
}

/**
 * The REPLY leg's stapler — the SAME
 * primitive lib/program/session-asks.js#attestationDeps runs on the ask leg, over this drain's own
 * handle, mutation, identity and transport. `ask.settle` carries the origin-signed records for the ids
 * the answer cites, built at EACH send attempt (lib/program/events-remote.js#deliverAskSettle), so a
 * retry restamps rather than replays. Wired beside `sendToMachine` for the same reason: no stapler, no
 * `ref_attestations`, and the settle is exactly the envelope it was before.
 *
 * Built as its own function so the boot's own size stays where it was: `selfInstanceId` is the machine
 * that owns the session (so the record's origin is never the reader), `claimHomeFor` is the caller's
 * own program claim (lib/program/membership.js#claimContextFor — the home it asks), and every
 * reader is resolved at CALL time through the handle, exactly as the drain's other readers are.
 *
 * @param {{db:Function, store:Function, selfInstanceId:Function|string, hubBridgeBox:object}} deps
 * @returns {Function} `(text, info) => Promise<Array<object>>` — `collectAttestations`'s own signature
 */
function attestationStapler({ db, store, selfInstanceId, hubBridgeBox }) {
  return (text, info) => collectAttestations(text, info, {
    readers: storeReaders({ db, store, now: () => Date.now() }),
    selfInstanceId,
    claimHomeFor: (ctmSessionId) => {
      const claim = claimContextFor(db(), String(ctmSessionId));
      return claim ? claim.home : '';
    },
    sendToMachine: hubBridgeDialer(hubBridgeBox),
    now: () => Date.now(),
  });
}

/**
 * The RESTORE holder's off-thread reader. A
 * background task the previous process killed leaves a task-notification envelope with status
 * stopped/killed/failed as a USER row and sends no request behind it, so a transcript tail read
 * is the only way CTM can hear about it — and that is what lib/restore-interruption-detector.js now
 * classifies as `background_task_lost`.
 *
 * The read is the SAME lib primitive pair the restore path uses (server/parts/57-pid-command.js):
 * `resolveRestoreInterruptionTarget` on main (one indexed agent_sessions SELECT — cheap) and
 * `detectRestoreInterruptionFromTail` on the result, with only the 2MB tail dispatched to the read
 * pool. lib/ may not require server/ (lint/dependency-rules.json's backend ladder), so the op is
 * called straight through the lib read-pool client: for `restoreInterruptionTail` the payload is
 * `{path}` — no dbPath — so the server wrapper's domain routing is a no-op and this is the same op
 * with the same payload.
 *
 * Its own function rather than a closure inside the boot: the reader captures only `S` (this machine's
 * session facts), so the boot reads it as one named dep instead of growing another inlined arrow. The
 * primitive is looked up at CALL time off the module — no second copy of the detector.
 *
 * @param {object} S the server state object (`getSession`, `dbModule`)
 * @returns {Function} `(id) => Promise<{interrupted:boolean, reason?:string}>`
 */
function createLostTaskDetector(S) {
  return async (id) => {
    const session = S.getSession(String(id));
    const agentType = _sessionAgentType(S, session);
    const target = restoreDetector.resolveRestoreInterruptionTarget({
      db: S.dbModule.getDomainDb('core'),
      task: {
        ctm_session_id: String(id),
        session_id: String(id),
        type: agentType,
        cwd: session ? session.cwd : '',
        worktree_path: session ? session.worktree_path : '',
      },
      agentType,
    });
    if (target.skip) return { interrupted: false, reason: target.reason };
    const tail = await requestOnActiveReadPool(
      'restoreInterruptionTail',
      { path: target.filePath },
      { timeoutMs: LOST_TASK_TAIL_TIMEOUT_MS },
    );
    return restoreDetector.detectRestoreInterruptionFromTail(target, tail || {}, Date.now());
  };
}

/**
 * The ONE
 * production boot of the program drain.
 *
 * @param {object} S the server state object (the same one `createPoolWiring` reads: dbModule, getSession,
 *   _statusLedgerVerdict, remoteSessionsApi, hubBridge)
 * @param {{wakeSession?:Function, listSessions?:Function, broadcastToAll?:Function,
 *   dispatchMobileNotification?:Function, mobileNotifications?:object}} [opts] the wake primitive — the lifecycle
 *   cluster's `_wakeLifecycleSession` (server/parts/26-record-lifecycle.js:396). It is NOT reachable from
 *   this module: no lib file may require `server/parts/*`, the lifecycle cluster keeps its `_deps` map
 *   private (lib/ws/lifecycle.js), and server-state.js carries no wake capability, so the OWNER of
 *   server/init/14.js must pass it in (a one-argument change to the existing statement there, not a new
 *   statement). Until it does, `wakeSession` is null and the drain's lane branch is inert — today's
 *   behaviour, with the explanations on. A future init that parks it on `S.wakeLifecycleSession`
 *   works too, so both wirings are honoured.
 *   `opts.listSessions` is a TEST seam only: production passes NOTHING and the canonical
 *   `server-state` accessor below is used.
 */
// The worker-ownership reader the EM-owed-wait predicate compares a `worker` wait against —
// ONE readers object per router handle, built from lib/program/em-owed-wait.js#createEmOwedReaders, the
// SAME reader the ledger and the EM Stop hook use (so "who owns this worker" has one implementation).
// Module scope, keyed by the `db` thunk, because `startProgramEvents` sits at its function-size ceiling.
const _emOwedReaders = new WeakMap();
function emOwedReadersFor(db) {
  let readers = _emOwedReaders.get(db);
  if (!readers) {
    readers = require('./em-owed-wait').createEmOwedReaders(db);
    _emOwedReaders.set(db, readers);
  }
  return readers;
}

// The real-life approvals door: three rows, mounted the SAME way (and on the same router) as the ask
// surface, and bound to the SAME production owner-evidence reader, so "the user approved this" is
// decided by one source of truth. `register()` is idempotent. Returns the router it mounted on.
function mountRealLifeApprovals(S, router) {
  realLifeApprovalsApi.configure({
    dbModule: S.dbModule,
    router,
    ownerEvidence: programsApi.productionOwnerEvidence,
  });
  realLifeApprovalsApi.register();
  return router;
}

function startProgramEvents(S, opts = {}) {
  if (!programsApi.superAgentEnabled()) return null;
  // The ONE session list every
  // surface below reads — the landing roots, the ask surface's `byTitle` and
  // `listRecentlyResumed`. `S` carries no `listSessions` member in production (see the require above), so
  // reading it off `S` silently answered [] on every tick. One read, at boot.
  const listSessions = typeof opts.listSessions === 'function' ? opts.listSessions : serverState.listSessions;
  // The wake primitive, from the injected host deps (see the docblock). Read once at boot —
  // the function identity is stable for the process's life.
  const wakeSession = typeof opts.wakeSession === 'function'
    ? opts.wakeSession
    : (typeof S.wakeLifecycleSession === 'function' ? S.wakeLifecycleSession : null);
  // The DETAILED sibling (server/parts/26-record-lifecycle.js
  // #_wakeLifecycleSessionDetailed), threaded by server/init/14.js on the same statement as
  // `wakeSession`. The drain uses it to tell "asleep" from "quarantined"; absent, the boolean above.
  const wakeSessionDetailed = typeof opts.wakeSessionDetailed === 'function' ? opts.wakeSessionDetailed : null;
  // The SAME surface the report door writes through (lib/api/programs.js#programMutate): db.js's
  // owner-routed `programStoreMutate`, then the name-based owner entry. Never a second store.
  const store = (op, args) => {
    if (typeof S.dbModule.programStoreMutate === 'function') return S.dbModule.programStoreMutate(op, args);
    return S.dbModule.runDbOwnerMutationAction('programStoreMutate', [op, args]);
  };
  // Programs are domain 'core' (lib/migrations/v64-program-store.js), read as programs.js#coreHandle does.
  const db = () => (typeof S.dbModule.dbFor === 'function' ? S.dbModule.dbFor('programs') : S.dbModule.getDomainDb('core'));
  // The cross-machine half, behind the pool flag.
  const poolOn = () => {
    try {
      return programPoolEnabled() === true;
    } catch {
      return false; // expected: no flag reader -> today's local-only wiring
    }
  };
  // The cross-machine half — `memberMachineOf`/`emOf`/`machineOf`, the remote
  // `submit`, the null liveness/idleness verdicts for a remote lane, and the release op's transport —
  // ALL of it in createPoolWiring() above, so the two-machine tests drive this same code.
  const pool = createPoolWiring({
    db,
    poolEnabled: poolOn,
    isLocalAlive: (id) => {
      const session = S.getSession(id);
      return Boolean(session) && session.status !== 'exited' && session.status !== 'closed';
    },
    // A TUI's retention of a prompt typed mid-turn is unmeasured, so rows for a busy target
    // are held until it is idle instead of risking a lost wake (see lib/program/events.js's header).
    // The gate is "no
    // TURN is open" — `verdictIsTurnless` (idle, or running whose reason starts with `background:`),
    // plus the existing CTM_LANE_SILENCE `waiting:interrupted` exception. See createLocalIdle above.
    isLocalIdle: createLocalIdle(S),
    localSubmit: createLocalSubmit(S), draftDeliverable: createDraftDeliverable(S),
    // The dep is the DIALER
    // (lib/hub-bridge-box.js, `S.hubBridgeBox` — assigned beside `S.hubBridge` in server/init/13.js
    // and the module lib/program/peer-handlers.js#productionPeerDeps already calls). `S.hubBridge` is
    // the LOCAL dispatcher and exports no `call`, so naming it here made every op the drain sends
    // refuse `bridge_not_wired` before any lane was chosen (lib/program/peer-transport.js:132) — for
    // `ask.settle` that code is in NO_ROUTE_CODES, so the verdict went terminal on its FIRST attempt
    // and never reached the asker's machine. Pinned by tests/program-peer-transport.test.js.
    sendToMachine: (req) => require('./peer-transport').sendToMachine(req, { hubBridgeBox: S.hubBridgeBox }),
    selfInstanceId,
  });
  // The ONE
  // owner-hold instance, the same object server/init/14.js hands lib/terminal-input-prepared.js — so a
  // hold stamped by a raw keystroke is the hold this drain reads (one fact, no second copy).
  const ownerHold = S.ownerHold;
  // The three facts the hold trace reads, named once so the trace and the
  // router's own gates share ONE owner-hold instance and ONE verdict reader — never a second copy.
  const ownerHoldOf = (id) => (ownerHold ? ownerHold.get(id) : null);
  const draftOpen = (id) => (ownerHold ? ownerHold.draftOpen(id) === true : false);
  const requestDraftCheck = createComposerScreenCheck(S, ownerHold, opts); // See the factory above
  // The holder sweeps are passed as a MUTABLE array, filled in once the router
  // exists (each sweep needs it). Nothing ticks before startDrainLoop below, so the array is complete
  // by the time tickOnce reads it.
  const sweeps = [];
  const router = programEvents.createEventRouter(laneLandingSweep.withLaneLandingReaders({
    store,
    db, workerParentOf: (workerId) => emOwedReadersFor(db).workerParentOf(workerId), // The worker-ownership reader `onReport`'s EM-owed-wait check compares a `worker` wait against
    ownerHoldOf,
    noteOwnerHeld: (id, n) => (ownerHold ? ownerHold.noteHeld(id, n) : 0),
    // A delivery blocked on the lane's pending approval marks the lane's board chip.
    noteLaneApproval: (ticketId) => laneApprovals.noteLaneApproval(ticketId, { tier: 'owner' }),
    draftOpen,
    requestDraftCheck, // The screen check asked for on a `user_driving` hold
    // The hold trace. `verdictOf` is the SAME `_statusLedgerVerdict` the
    // idle gate above reads (`isLocalIdle`), so the code a 2 h hold logs is the code the drain actually
    // gated on; `draftOpen`/`ownerHoldOf` are the SAME owner-hold readers — one instance, no second copy.
    holdTrace: createHoldTrace({ verdictOf: createLocalIdleVerdict(S), draftOpen, ownerHoldOf }),
    ...pool, idleVerdict: createLocalIdleVerdict(S), stallIdleMs: WATCHDOG.stallIdleMs,
    // The REPLY leg's stapler, built above this boot (see `attestationStapler`).
    collectAttestations: attestationStapler({ db, store, selfInstanceId, hubBridgeBox: S.hubBridgeBox }),
    // The lane readers and the wake primitive. `laneOf` is the
    // LANE RULE above (local, un-ended lane of an un-ended program), `laneLiveness` classifies the
    // runtime record the SAME map the liveness reader uses (a parked placeholder reads 'parked'), and
    // `sessionStatus` is the status that reader saw, so the rule can name `exited`/`closed` instead of
    // guessing. All four are read at CALL time, so a flip of CTM_PROGRAM_LANE_WAKE needs no restart.
    laneOf: createLaneOf(db),
    laneLiveness: (id) => laneLiveness(S.getSession(String(id)) || null),
    sessionStatus: (id) => {
      const session = S.getSession(String(id));
      return session ? String(session.status || '') : null;
    },
    // lead-model-switch (T4 relaunch): a target whose lead model is being switched is RELAUNCHED under
    // the same ctm session id, not gone — the drain HOLDS its rows (lib/program/events.js#drainOnce)
    // instead of settling them target_gone. See `createLeadSwitchPending` above; read at CALL time.
    leadSwitchPending: createLeadSwitchPending(S),
    wakeSession,
    // The detailed wake beside it, so the drain settles a quarantined lane's
    // rows with the block's code instead of spending its wake budget on a session that cannot start.
    wakeSessionDetailed,
    // The target's title for the "your ask could not be delivered" reply envelope.
    // Through the ONE sender resolver, so this reader too reads the `ctm_sessions`
    // row and never falls back to a raw 36-char id (ask-undeliverable.js#titleFor's own `|| id`).
    sessionTitle: (id) => senderTitle(id, { runtimeSession: (value) => S.getSession(String(value)) || null, dbRow: (value) => ctmSessionRow(db(), value) }),
    // `<git common dir>/landing`, as lib/landing/rewake-watch.js#landingRootFor resolves it. A lane with
    // no repo root has no queue to read: answer null (no event) rather than guess the server's cwd.
    readLandingJob: (jobId, lane) => (lane && lane.repoRoot
      ? landingQueue.readJob(path.join(landingGit.commonDir(lane.repoRoot), 'landing'), jobId)
      : null),
    // The grant row a `grant.issued` line renders from. The reader is the SAME
    // grants surface the grant doors write through (lib/api/programs.js#readGrantForEvent), so the
    // line a lane reads is the row CTM would answer a `program_grant_check` with.
    readGrant: (grantId) => programsApi.readGrantForEvent(grantId),
    // The scope LABEL reader a
    // checked-reference footnote prints (`program "<label>"`). lib/program/store-read.js#getProgramLabel
    // is the same reader every other label in this file already resolves through, over this drain's own
    // `db()`. The ruling ROW reader is the router's own rulings surface (lib/program/events.js reads it
    // beside `rulingsDelta`): lib/api/programs.js exposes `readGrantForEvent` but no ruling reader, so
    // reaching the API's surface would need an export this file may not add — see the task report.
    programLabelOf: (scope) => getProgramLabel(db(), scope),
    // The machine NAME a remote footnote prints beside the verifier's id —
    // the SAME machines-registry reader lib/program/peer-handlers.js#machineDisplayName already serves
    // the ask/reply envelopes with, so a footnote and a header name one machine the same way. Read at
    // CALL time; it is the ONE label helper: no row reads "another machine".
    machineName: (machineInstanceId) => machineDisplayName(machineInstanceId),
    // The "Waiting on the owner" block every delivery to this target carries.
    // Read per target from the SAME owner-question instance the routes write through
    // (`programsApi.ownerQuestions`, a getter — configure() runs after this module loads) and the
    // SAME grants surface the grant card reads (`owner-questions.js#pendingGrants`), so neither fact
    // is stored twice. With the flag off, no store configured, or ANY fault at all, the
    // block is '' and the delivery is exactly the one this machine sent before.
    ownerBlockFor: (target, at) => {
      try {
        if (!ownerQuestionsEnabled()) return '';
        const oq = programsApi.ownerQuestions;
        if (!oq || typeof oq.listOpen !== 'function') return '';
        return ownerQuestionBlock({
          questions: oq.listOpen(target),
          pendingGrants: typeof oq.pendingGrants === 'function' ? oq.pendingGrants(target) : [],
          nowMs: at,
        });
      } catch (error) {
        // REPORT: a delivery is never failed by the block; the reader's fault is logged here.
        console.error('[program-events] owner-question block read failed:', (error && error.message) || error);
        return '';
      }
    },
    // The ask sweep, once per tick — a delivered ask whose target went idle and never
    // replied, and every expired ask, settle their rows and tell the asker. Lazy so the surface below
    // is configured after the router exists.
    sweepAsks: () => sessionAsksApi.sweep(),
    sweeps,
    now: () => Date.now(),
  }, S));
  // The holder sweeps — the changed-job-file watch and the hold deadline —
  // over this machine's own landing readers (async git/fs only; the zone's synchronous git helper
  // would block the main thread) and the escalation writer when it is present.
  const waitersOf = createWaitersOf(db, landingJobIdOf); // the local lanes waiting on a job
  const laneOf = createLaneOf(db); // ...and the lane each owns; `laneOfJob` below inverts the two
  const attentionSweeps = createAttentionSweeps({
    router,
    // The spread carries `sessionsWithCwd` too — the tripwire input reaches the sweep this way.
    ...createLandingReads(S, { listSessions }),
    waitersOf,
    // See `createLaneOfJob` above — without this dep every escalation took the unwired
    // owner surface, i.e. was recorded as delivered and reached nobody on this box.
    laneOfJob: createLaneOfJob(waitersOf, laneOf),
    markHoldEscalated: loadMarkHoldEscalated(),
    parkConflictHold: loadParkConflictHold(), // The conflict-hold expiry writer
    now: () => Date.now(),
  });
  sweeps.push(attentionSweeps.sweepLandingAttention, attentionSweeps.sweepAttentionDeadlines);
  // The RESTORE holder — its off-thread reader is `createLostTaskDetector` above.
  // The drain's idle gate, the raise surface and the recently-resumed list are wired here.
  const detectLostTaskOffThread = createLostTaskDetector(S);
  S._lostTaskAttention = createLostTaskAttention({
    detectOffThread: detectLostTaskOffThread,
    raiseAttention: (attention) => router.raiseAttention(attention),
    // The drain's own idle gate. `pool.isIdle` answers null for a remote lane (the member decides),
    // which is not `=== true`, so this sweep never raises for a session another machine owns.
    isIdle: (id) => pool.isIdle(id) === true,
    // The fallback: every session that finished a resume, with the instant it did.
    listRecentlyResumed: () => {
      const sessions = listSessions();
      return (Array.isArray(sessions) ? sessions : [])
        .filter((session) => session && Number(session._lastResumeReadyAt) > 0)
        .map((session) => ({ id: String(session.id), readyAt: Number(session._lastResumeReadyAt) }));
    },
    now: () => Date.now(),
  });
  sweeps.push(S._lostTaskAttention.sweep);
  programsApi.setEventRouter(router);
  // The ask surface's five rows — four session-ask doors plus the lane release.
  // Registered HERE, never by a new statement in server/init/14.js (that file's split plan maps every
  // statement, and a new top-level line breaks the logical-source tests). Configured with the same
  // facts the drain uses, so an ask is deliverable exactly when a program event is.
  sessionAsksApi.configure({
    dbModule: S.dbModule, sessions: sessionFactsOf(S, listSessions), router,
    // The watch doors' consent reader is the evidence reader — the
    // one the grants attest with — so "the owner named that session" is decided by the same source of
    // truth in both places, and a caller with no reader refuses `owner_words_missing`.
    ownerEvidence: programsApi.productionOwnerEvidence,
  });
  sessionAsksApi.register();
  S._sessionAsksApi = sessionAsksApi;
  S._programEvents = mountRealLifeApprovals(S, router);
  S._programEventsDrain = router.startDrainLoop({
    intervalMs: 2_000,
    onError: (error) => console.error('[program-events] drain tick failed:', (error && error.message) || error),
  });
  // The watchdog rides the same router, so its alerts reach the EM through the drain.
  // The owner-question reminder tick rides the same watchdog beat, so its two
  // owner-facing deliveries are threaded through from this caller — neither is a member of `S` (see
  // watchdog-wiring.js#ownerQuestionReminderDeps), exactly as `wakeSession` is threaded in above.
  S._programWatchdog = require('./watchdog-wiring').startProgramWatchdog(S, router, {
    broadcastToAll: opts.broadcastToAll,
    dispatchMobileNotification: opts.dispatchMobileNotification,
    mobileNotifications: opts.mobileNotifications,
  });
  return router;
}

module.exports = {
  startProgramEvents, createPoolWiring, createLaneOf, createLaneOfJob, sessionFactsOf, createLocalSubmit,
  createLocalIdle, createLocalIdleVerdict, createComposerScreenCheck, createLeadSwitchPending, createDraftDeliverable,
};
