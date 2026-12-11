'use strict';

// THE TIER TABLE AND THE EM ROUTE FOR LANE TOOL PROMPTS. A program lane's tool prompt is decided in
// exactly one of three places, and this module is the ONE place that says which:
//
//   * auto  — today's allow decisions (the verifier/approval-agent already said yes, so nothing parks).
//   * em    — the remaining `ask` of a LANE (verifier off-goal, sandbox escalation, medium-risk
//             unverifiable command, an out-of-worktree write inside the program's repos). CTM enqueues
//             a `lane.approval` event to the program's EM and waits LANE_APPROVAL_EM_TIMEOUT_MS.
//   * owner — harm, credentials, destructive class, protected-path writes, non-allowlisted network
//             egress, and anything a GRANT governs (push/publish/restart). These never reach the EM;
// the owner's existing card/phone path raises immediately and the EM is NOT messaged at
// all — an owner-tier approval is not the EM's to act on, so a line about it would only
// wake the EM for a turn it cannot use.
//
// NO SILENT WAITS. An EM-tier approval unanswered after LANE_APPROVAL_EM_TIMEOUT_MS falls
// through to TODAY's owner path — the same card and phone push the owner-tier asks use. The EM is not
// messaged about the fall-through either, for the same reason. A timer is the only new
// process-side handle; it is INJECTED
// (deps.setTimer/deps.clearTimer/deps.now) so a test advances a fake clock instead of sleeping.
//
// THE FLAG. `tlDecisionsEnabled()` (lib/program/tl-decisions-flag.js) gates the whole thing: with
// CTM_PROGRAM_TL_DECISIONS=0 every ask is owner-tier, i.e. today's behaviour exactly.
//
// THE TWO ASK PATHS. Claude lanes park through the PreToolUse hook (server/parts/30-wait-state.js
// `_parkHookApproval`, whose resolve door also carries the EM's answer); Codex lanes park in the
// shadow approver (server/approvals.js, verdict `escalated`), whose owner click is
// `humanApprovalResolver.resolveHumanApproval` — so `codexApprovalDelivery` below hands the EM the
// SAME call with source 'em', and the EM's answer is recorded `decidedBy: 'em'` by whichever
// executor that call reaches. Both paths make exactly ONE call into this module.
//
// CALLER IDENTITY IS NEVER AN ARGUMENT. `laneOfSession` reads program_members; `laneApproval` requires
// the caller to be the EM of the lane's own program (via program-ops#requireEm) and the approval to be
// the lane's current pending one.
//
// THE ONE ROUTER. The store-backed `lane.approval` writer is built ONCE, at boot, by
// `installLaneEventRouter(S)` below (server/init/08.js) and kept on the shared server state as
// `S._laneEventRouter`. Both ask sites read THAT property — the Codex escalation through the approvals
// deps and the Claude park through server/parts/30-wait-state.js `_parkHookApproval` — so there is one
// router and never a second event channel. `deps.db` may be a core handle OR a db module
// (server/init/08.js hands in `S.dbModule`); asDb() resolves the module to its core handle.

const crypto = require('node:crypto');

const { getLane, getProgram, getMember } = require('./store-read');
const { tlDecisionsEnabled } = require('./tl-decisions-flag');
// The home's ONE `program.lane_control` sender (the same primitive the remote lifecycle
// resumes/ends through), reused for the EM's `approval_answer` — never a second transport spelling.
const { sendControl, controlArgsFor } = require('./lane-remote-lifecycle');

// Remote-lane placement the two INTERNAL raise paths a BOX forwards over `program.call`.
// Neither is ever a route-table entry (they are served by lib/program/tl-forward.js#dispatchInternal
// only), so no HTTP caller can reach them and the caller identity is always the hub-attested frame.
const LANE_APPROVAL_RAISED_PATH = '/api/programs/_internal/lane-approval-raised';
const LANE_DIALOG_RAISED_PATH = '/api/programs/_internal/lane-dialog-raised';

// The boot-installed seams the home's internal raise writes and answers through. Published
// once per process by `installLaneEventRouter(S)`; a test (or a second machine in one process) passes
// its own bundle as `ctx.seams`, so nothing here reads process globals when it is given one.
let bootSeams = null;

// The fixed owner list, in code. A reason code or risk class on either list is never the EM's.
const OWNER_REASON_CODES = Object.freeze(['verifier_real_world_harm', 'protected_path_write']);
const OWNER_CLASSES = Object.freeze(['destructive', 'credential_exposure', 'network_egress_external']);

// The EM's window. Re-exported so the EM tool description and the watchdog can name the same
// number.
const LANE_APPROVAL_EM_TIMEOUT_MS = 600000;

// One process-wide registry of the lane approvals currently parked on an EM. Keyed by approval id (the
// EM's tool names it) AND indexed by ticket so the board can read a lane's tier in O(1). A pending row
// holds the DELIVERY callback its own ask site supplied — the same function the owner's click uses —
// so the EM's answer is delivered identically and this module never learns a provider's internals.
const pendingByApprovalId = new Map();
const pendingByTicket = new Map();

// ONE process is ONE machine in production, so the two maps above ARE that machine's pending
// registry. A test that runs TWO machines in ONE process (tests-integration/helpers/two-machine-lane.js)
// passes its own `{byId, byTicket}` — as `deps.approvals` on the ask side and as `seams.approvals` on the
// home side — so a BOX's pending row and its HOME's never share a map. Default = this process's, so
// production is byte-for-byte unchanged.
const DEFAULT_APPROVALS = Object.freeze({ byId: pendingByApprovalId, byTicket: pendingByTicket });

/** The pending-approval registry this call works in: the caller's own, or this process's default. */
function approvalsOf(holder) {
  const a = holder && holder.approvals;
  return a && a.byId instanceof Map && a.byTicket instanceof Map ? a : DEFAULT_APPROVALS;
}

/** The pending row for `approvalId` in `holder`'s registry (`holder` = deps, or `{approvals}`). */
function pendingLaneApprovalIn(holder, approvalId) {
  return approvalsOf(holder).byId.get(String(approvalId == null ? '' : approvalId)) || null;
}

/** Forget a pending approval in `holder`'s registry. Returns the entry it dropped, or null. */
function clearLaneApprovalIn(holder, approvalId) {
  const approvals = approvalsOf(holder);
  const key = String(approvalId == null ? '' : approvalId);
  const entry = approvals.byId.get(key);
  if (!entry) return null;
  approvals.byId.delete(key);
  if (approvals.byTicket.get(entry.ticketId) === entry) approvals.byTicket.delete(entry.ticketId);
  return entry;
}

// (dialog half): ONE process-wide registry of the lane BLOCKING DIALOGS currently raised on an
// EM/owner, exactly shaped like the approval registry above and keyed by the dialog's own `dialog_id`.
// A pending row holds the `resolve(answer)` callback its ask site supplied, so the HOME's
// `program.lane_control dialog_answer` runs the box's own resolution once and this module never learns a
// provider's internals. `DEFAULT_DIALOGS` is this process's map (one machine per process); a two-machine
// test passes its own `{byId, byTicket}` as `deps.dialogs` / `seams.dialogs`.
const pendingDialogById = new Map();
const pendingDialogByTicket = new Map();
const DEFAULT_DIALOGS = Object.freeze({ byId: pendingDialogById, byTicket: pendingDialogByTicket });

/** The pending-dialog registry this call works in: the caller's own, or this process's default. */
function dialogsOf(holder) {
  const d = holder && holder.dialogs;
  return d && d.byId instanceof Map && d.byTicket instanceof Map ? d : DEFAULT_DIALOGS;
}

/** The pending dialog entry for `dialogId` in `holder`'s registry (`holder` = deps, or `{dialogs}`). */
function pendingLaneDialogIn(holder, dialogId) {
  return dialogsOf(holder).byId.get(String(dialogId == null ? '' : dialogId)) || null;
}

/** Forget a pending dialog in `holder`'s registry. Returns the entry it dropped, or null. */
function clearLaneDialogIn(holder, dialogId) {
  const dialogs = dialogsOf(holder);
  const key = String(dialogId == null ? '' : dialogId);
  const entry = dialogs.byId.get(key);
  if (!entry) return null;
  dialogs.byId.delete(key);
  if (dialogs.byTicket.get(entry.ticketId) === entry) dialogs.byTicket.delete(entry.ticketId);
  return entry;
}

function asDb(deps) {
  const raw = typeof deps.db === 'function' ? deps.db() : deps.db;
  if (!raw) return null;
  // An already-open core handle (a test's in-memory SQLite, a caller that holds one) is used as-is.
  if (typeof raw.prepare === 'function') return raw;
  // BOTH production ask sites hand in a db MODULE (server/init/08.js's `dbModule: S.dbModule`)
  // so the module is resolved to its core handle here — the same shape and the same order
  // lib/api/programs/parts/02-handle-post.js#coreHandle resolves (dbFor('programs') then
  // getDomainDb('core'); the program tables are classified 'core' in lib/db-domain-tables.js).
  try {
    if (typeof raw.dbFor === 'function') return raw.dbFor('programs');
    if (typeof raw.getDomainDb === 'function') return raw.getDomainDb('core');
  } catch {
    /* expected: an uninitialized (or absent) database has no program tables — the session is not a lane */
    return null;
  }
  return null;
}

/** This box's ACTIVE claim for a session, or null. NEVER THROWS. */
function activeClaimOf(db, sessionId) {
  if (!db || typeof db.prepare !== 'function' || !sessionId) return null;
  try {
    const row = db.prepare('SELECT ctm_session_id, home_instance_id, program_id, ticket_id, lane_slug, origin '
      + "FROM program_member_claims WHERE ctm_session_id = ? AND state = 'active'").get(String(sessionId));
    if (!row) return null;
    return {
      homeInstanceId: String(row.home_instance_id || ''),
      programId: String(row.program_id || ''),
      ticketId: String(row.ticket_id || ''),
      laneSlug: String(row.lane_slug || ''),
      origin: String(row.origin || ''),
    };
  } catch {
    return null; // expected: a pre-v103 database has no origin column -> no claim, never a throw
  }
}

/**
 * The lane a session plays TL in, or null. Role 'tl' members only (an EM is not a lane; a
 * session with no program is not a lane). A session whose lane row has ended is not a lane any more.
 *
 * A session with NO local member row may still be a lane — a LAUNCHED lane whose session runs
 * on THIS box while the home holds the `program_members`/`program_lanes` rows. This box's own truth is
 * its ACTIVE `program_member_claims` row (v103 `origin='launched'`); the returned lane carries
 * `remote:{homeInstanceId}` so `routeLaneApproval` forwards the raise to the home instead of enqueueing
 * locally. An ADOPTED (`origin='joined'`) lane keeps today's behaviour (null here, so the ask site
 * raises the owner card exactly as before).
 * @param {string} sessionId
 * @param {{db?:object|Function}} [deps]
 * @returns {{ticketId:string, programId:string, slug:string, emSessionId:string|null,
 *   remote?:{homeInstanceId:string}}|null}
 */
function laneOfSession(sessionId, deps = {}) {
  const id = sessionId === undefined || sessionId === null ? '' : String(sessionId);
  if (!id) return null;
  const db = asDb(deps);
  if (!db) return null;
  try {
    const member = getMember(db, id);
    if (member && member.role === 'tl' && member.ticketId) {
      const lane = getLane(db, member.ticketId);
      if (!lane || lane.ended) return null;
      const program = getProgram(db, lane.programId);
      if (!program || program.ended || program.state === 'ended') return null;
      return {
        ticketId: lane.ticketId,
        programId: String(lane.programId),
        slug: lane.slug,
        emSessionId: program.emCtmSessionId || null,
      };
    }
    // No local lane row — a LAUNCHED lane running on this box reads through its claim.
    const claim = activeClaimOf(db, id);
    if (claim && claim.origin === 'launched' && claim.ticketId) {
      return {
        ticketId: claim.ticketId,
        programId: claim.programId,
        slug: claim.laneSlug,
        emSessionId: null,
        remote: { homeInstanceId: claim.homeInstanceId },
      };
    }
    return null;
  } catch {
    /* expected: a database that never ran a program has no program tables — the session is not a lane */
    return null;
  }
}

function classesOf(verdict) {
  const raw = verdict && (verdict.cls !== undefined ? verdict.cls : verdict.classes);
  if (Array.isArray(raw)) return raw.map((c) => String(c));
  if (typeof raw === 'string' && raw.trim()) return raw.split(/[\s,]+/).filter(Boolean);
  return [];
}

/**
 * The table. Owner when the reason code or a risk class is on the fixed owner list; EM for any other
 * lane `ask`; auto otherwise. With the flag off, an `ask` is owner-tier — today's behaviour, byte for
 * byte (there is no EM decider).
 *
 * `escalated` counts as an ask: the shadow approver's own park verdict (server/approvals.js) IS a
 * prompt waiting on a human — the Codex half of the same decision. Nothing else about the table moves.
 * @param {{verdict?:object, lane?:object|null}} args
 * @returns {'auto'|'em'|'owner'}
 */
function approvalTier({ verdict = {}, lane = null } = {}) {
  const reasonCode = String(verdict.reasonCode || verdict.reason_code || '');
  if (OWNER_REASON_CODES.includes(reasonCode)) return 'owner';
  const classes = classesOf(verdict);
  if (classes.some((c) => OWNER_CLASSES.includes(c))) return 'owner';
  if ((verdict.decision === 'ask' || verdict.decision === 'escalated') && lane) {
    if (!tlDecisionsEnabled()) return 'owner';
    return 'em';
  }
  return 'auto';
}

/**
 * Is the entry still outstanding? An armed EM timer is proof of life on its own; otherwise the ask
 * site's own probe decides (the Codex path passes "the owner's card is still this session's live
 * approval request") and a missing probe means "unchanged" — the Claude park drops its entry on its
 * single resolve door instead (server/parts/30-wait-state.js `_resolveHookApproval`).
 */
function laneApprovalLive(entry) {
  if (entry.timer) return true;
  if (typeof entry.probe !== 'function') return true;
  try {
    return entry.probe() === true;
  } catch {
    /* expected: a probe that throws is not evidence the approval is gone — keep the chip */
    return true;
  }
}

/** The board's per-lane approval chip, or null. Age is computed against `now` (injected). A
 * resolved approval is dropped here, so the chip can never outlive the card it names. */
function readLaneApproval(ticketId, now = Date.now()) {
  const entry = pendingByTicket.get(String(ticketId || ''));
  if (!entry) return null;
  if (!laneApprovalLive(entry)) { clearLaneApproval(entry.approvalId); return null; }
  const ageMs = Math.max(0, Number(now) - entry.sinceMs);
  return { tier: entry.tier, approval_id: entry.approvalId, age_s: Math.round(ageMs / 1000) };
}

/** The pending entry for an approval id (the EM's tool reads this to validate before delivering). */
function pendingLaneApproval(approvalId) {
  return pendingLaneApprovalIn(null, approvalId);
}

/** Forget a pending approval (delivered, denied, timed out or superseded). */
function clearLaneApproval(approvalId) {
  return clearLaneApprovalIn(null, approvalId);
}

/**
 * Bind THE ONE store-backed lane event router to the shared server state. Called once
 * at boot (server/init/08.js); both ask sites then read `S._laneEventRouter`. The db module is read
 * late (inside `enqueue`), so boot order is never a hazard. Idempotent — a second call rebinds.
 *
 * @param {object} S the shared server state (server/state.js)
 * @returns {{enqueue:Function}|null}
 */
function installLaneEventRouter(S) {
  if (!S) return null;
  S._laneEventRouter = {
    enqueue: ({ programId, target, kind, payload }) => {
      const dbModule = S.dbModule;
      const at = Date.now();
      const args = { programId, targetCtmSessionId: target, kind, payloadJson: JSON.stringify(payload === undefined ? {} : payload), nextRetryAtMs: at, createdAtMs: at };
      if (typeof dbModule.programStoreMutate === 'function') {
        return dbModule.programStoreMutate('programEventEnqueue', args);
      }
      return dbModule.runDbOwnerMutationAction('programStoreMutate', ['programEventEnqueue', args]);
    },
    // ONE `program.call` to the home. The transport is read off the shared state that OWNS it
    // (`S.productionPeerDeps`), lazily — this module never requires peer-transport / hub-bridge-box
    // (tools/test-reach-lint.js). Never rejects: an unwired transport is a named refusal.
    callHome: ({ machineInstanceId, callerSessionId, path, body, deliveryId } = {}) => {
      const peer = readPeerDeps(S);
      if (!peer || typeof peer.sendToMachine !== 'function') {
        return Promise.resolve({ ok: false, code: 'bridge_not_wired', message: 'no peer transport is wired on this machine' });
      }
      const id = String(deliveryId || `${String(selfSeamId(S))}:call:${crypto.randomUUID()}`);
      return Promise.resolve()
        .then(() => peer.sendToMachine({
          machineInstanceId: String(machineInstanceId || ''),
          callerSessionId: String(callerSessionId || ''),
          op: 'program.call',
          args: { delivery_id: id, method: 'POST', path: String(path || ''), query: {}, body: body && typeof body === 'object' ? body : {} },
        }))
        .then((answer) => (answer && typeof answer === 'object' ? answer : { ok: false, code: 'call_failed', message: 'no answer' }))
        .catch((error) => ({ ok: false, code: 'call_failed', message: String((error && error.message) || error) }));
    },
  };
  // The home's internal raise writes a `lane.approval`/owner-question and answers the box
  // through these same seams, so publish them once (production is one machine per process; a test passes
  // its own bundle). `openOwnerQuestion` is the HOME's owner-question producer, read OFF the shared state
  // at call time (`S._deps.ownerQuestions`, the same bag lib/api/programs/parts/03-register.js#configure
  // fills and lib/api/programs.js's `ownerQuestions` getter exposes) — a late `configure()` is honoured
  // and this module requires no `lib/api/**` file (tools/test-reach-lint.js's seam rule).
  bootSeams = {
    db: () => asDb({ db: S.dbModule }),
    openOwnerQuestion: (args) => {
      const store = (S && S._deps && S._deps.ownerQuestions)
        || (S && S._programsApi && S._programsApi.ownerQuestions)
        || null;
      if (!store || typeof store.open !== 'function') {
        return Promise.resolve({ ok: false, code: 'store_unavailable' });
      }
      // A PASS-THROUGH, not a producer: the caller's `args` carries the ONE ask (and question /
      // how_to_answer) built by lib/program/lane-dialog-owner.js#laneDialogOwnerAsk and friends, and this
      // seam only forwards it to the store — it composes no ask of its own.
      return Promise.resolve(store.open(args));
    },
    mutate: storeMutateOf(S),
    sendToMachine: (req) => {
      const peer = readPeerDeps(S);
      if (!peer || typeof peer.sendToMachine !== 'function') {
        return Promise.resolve({ ok: false, code: 'bridge_not_wired', message: 'no peer transport is wired on this machine' });
      }
      return Promise.resolve(peer.sendToMachine(req));
    },
    selfInstanceId: () => selfSeamId(S),
  };
  return S._laneEventRouter;
}

/** The peer bundle from the shared state that owns it, or null. Lazy; NEVER requires the transport. */
function readPeerDeps(S) {
  try {
    const bundle = S && S.productionPeerDeps;
    const resolved = typeof bundle === 'function' ? bundle() : bundle;
    if (resolved && typeof resolved.sendToMachine === 'function') return resolved;
  } catch {
    /* expected: no production peer bundle yet -> fall through to the probe seam below */
  }
  try {
    if (S && typeof S.programLaneProbeSender === 'function') return { sendToMachine: S.programLaneProbeSender };
  } catch {
    /* expected: no probe seam -> no transport */
  }
  return null;
}

/** The ONE program store mutation (`db.js#programStoreMutate`), or null when no db module is wired. */
function storeMutateOf(S) {
  const dbModule = S && S.dbModule;
  if (!dbModule) return null;
  return (op, args) => (typeof dbModule.programStoreMutate === 'function'
    ? dbModule.programStoreMutate(op, args)
    : dbModule.runDbOwnerMutationAction('programStoreMutate', [op, args]));
}

/** This process's own pool instance id, or '' before the identity is ready. NEVER THROWS. */
function selfSeamId(S) {
  try {
    const bridge = S && S.hubBridge;
    if (bridge && typeof bridge.selfIdentity === 'function') {
      const id = String(((bridge.selfIdentity() || {}).instanceId) || '');
      if (id) return id;
    }
  } catch {
    /* expected: no hub-bridge identity yet -> fall through */
  }
  try {
    const access = S && S._instanceIdentityAccess;
    return String((access && typeof access.getCachedInstanceId === 'function' ? access.getCachedInstanceId() : '') || '');
  } catch {
    return ''; // expected: identity not wired yet -> '' (a random tail still makes the id unique)
  }
}

function defaultEnqueue(deps, { programId, target, kind, payload }) {
  const router = deps.router;
  if (router && typeof router.enqueue === 'function') {
    return router.enqueue({ programId, target, kind, payload });
  }
  return null;
}

/**
 * Ask the tier and route accordingly. Returns `{tier, routed, approvalId}` — the caller
 * raises the owner card itself when `tier !== 'em'` (or, for an EM-tier park, only after the timeout).
 *
 * @param {{session:object, approvalId:string, verdict:object, command?:string, provider?:string,
 *   deliver?:Function, deps?:object}} args
 *   `deliver(decision, {source, note})` is the SAME delivery the owner's click uses for this provider.
 *   `deps.probe()` (optional) is the ask site's "still live?" reader, consulted by `readLaneApproval`
 *   once no EM timer is armed — the Codex path passes one; the Claude park needs none.
 * @returns {{tier:'auto'|'em'|'owner', routed:boolean, approvalId:string|null}}
 */
function routeLaneApproval(args = {}) {
  const deps = args.deps || {};
  const approvals = approvalsOf(deps);
  const session = args.session || {};
  const sessionId = session.id === undefined || session.id === null ? '' : String(session.id);
  const verdict = args.verdict || {};
  const approvalId = String(args.approvalId || '');
  const lane = deps.lane || laneOfSession(sessionId, deps);
  const tier = approvalTier({ verdict, lane });
  // An EM-tier approval on a LAUNCHED remote lane is not this box's to answer — the EM lives on
  // the home. Register the pending row HERE (so the home's `lane_control approval_answer` can run its
  // `deliver`) and forward the raise to the home over the internal path.
  if (tier === 'em' && lane && lane.remote) {
    return routeRemoteLaneApproval({ deps, sessionId, verdict, approvalId, lane, args, approvals });
  }
  if (tier !== 'em' || !lane) {
    if (tier === 'owner' && lane) {
      // The owner path raises the card, and that is the whole of it — the EM is sent NOTHING. An
      // owner-tier approval is never the EM's decision, so an FYI line only woke it for a turn it could
      // not use; the owner rule: cross-session messages
      // only when required).
      noteLaneApprovalFor(lane.ticketId, { tier: 'owner', approvalId, programId: lane.programId, slug: lane.slug, probe: deps.probe }, approvals);
    }
    return { tier, routed: false, approvalId: approvalId || null };
  }

  const setTimer = typeof deps.setTimer === 'function' ? deps.setTimer : setTimeout;
  const clearTimer = typeof deps.clearTimer === 'function' ? deps.clearTimer : clearTimeout;
  const now = typeof deps.now === 'function' ? deps.now : Date.now;

  // A REPEAT of an approval id already parked on
  // the EM is not a new park. The Codex screen-approval path re-evaluates the SAME
  // `runtimeEpisode.approvalId` on every pass (server/approvals.js), and re-parking it here produces an
  // event storm — and, worse, each re-park replaces
  // the entry, so the replaced timers bail out and the approval never reaches the owner. So: keep the
  // entry and its ONE armed timer, refresh only the delivery, and send no second event. An empty
  // approval id and a DIFFERENT approval id on the same lane both keep today's behaviour.
  const existing = approvalId ? approvals.byId.get(approvalId) : null;
  if (existing && existing.tier === 'em' && laneApprovalLive(existing)) {
    if (typeof args.deliver === 'function') existing.deliver = args.deliver;
    return { tier: 'em', routed: true, approvalId, duplicate: true };
  }

  const entry = {
    tier: 'em',
    approvalId,
    ticketId: lane.ticketId,
    programId: lane.programId,
    slug: lane.slug,
    provider: String(args.provider || verdict.provider || ''),
    command: String(args.command || verdict.command || ''),
    reason: String(verdict.reason || ''),
    reasonCode: String(verdict.reasonCode || ''),
    risk: String(verdict.riskLevel || verdict.risk || ''),
    deliver: typeof args.deliver === 'function' ? args.deliver : null,
    probe: typeof deps.probe === 'function' ? deps.probe : null,
    sinceMs: Number(now()),
    timer: null,
  };
  approvals.byId.set(approvalId, entry);
  approvals.byTicket.set(lane.ticketId, entry);

  // ONE `lane.approval` event to the EM, carrying everything the answer tool needs.
  Promise.resolve(defaultEnqueue(deps, {
    programId: lane.programId,
    target: lane.emSessionId,
    kind: 'lane.approval',
    payload: {
      approval_id: approvalId,
      ticket_id: lane.ticketId,
      slug: lane.slug,
      command: entry.command,
      reason: entry.reason,
      reasonCode: entry.reasonCode,
      risk: entry.risk,
      provider: entry.provider,
    },
  })).catch((error) => {
    // REPORT: a failed enqueue is not a silent wait — the timer still escalates to the owner.
    console.error('[lane-approval] EM event enqueue failed:', (error && error.message) || error);
  });

  // Bounded wait. On expiry the approval falls through to today's owner path — and the EM is told
  // NOTHING: the decision has left the EM, so a line about it can only wake it for a turn it cannot use
  entry.timer = setTimer(() => {
    if (approvals.byId.get(approvalId) !== entry) return;
    clearLaneApprovalIn(deps, approvalId);
    if (typeof deps.onTimeout === 'function') {
      try {
        deps.onTimeout({ approvalId, ticketId: lane.ticketId, lane, entry });
      } catch (error) {
        console.error('[lane-approval] owner escalation failed:', (error && error.message) || error);
      }
    }
  }, LANE_APPROVAL_EM_TIMEOUT_MS);
  if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();

  return { tier: 'em', routed: true, approvalId };
}

/**
 * The BOX half of a LAUNCHED remote lane's EM-tier approval.
 *
 * The pending row — holding the ask site's OWN `deliver` — is registered HERE so the home's
 * `program.lane_control approval_answer` can run it on this box; the raise is forwarded to the home over
 * `program.call` on the internal path, where the home raises the SAME `lane.approval` a local lane
 * raises. NO EM timer is armed here: the home owns the EM's window and its owner fallback, and a
 * TL never asks the owner. A forward that cannot be made is REPORTED (a lane left blocked, never a local
 * fallback — the anti-goal), and never silently auto-approved.
 */
function routeRemoteLaneApproval({ deps, sessionId, verdict, approvalId, lane, args, approvals = DEFAULT_APPROVALS }) {
  const existing = approvalId ? approvals.byId.get(approvalId) : null;
  if (existing && existing.tier === 'em' && laneApprovalLive(existing)) {
    if (typeof args.deliver === 'function') existing.deliver = args.deliver;
    return { tier: 'em', routed: true, approvalId, duplicate: true, remote: true };
  }
  const entry = {
    tier: 'em',
    approvalId,
    ticketId: lane.ticketId,
    programId: lane.programId,
    slug: lane.slug,
    provider: String(args.provider || verdict.provider || ''),
    command: String(args.command || verdict.command || ''),
    reason: String(verdict.reason || ''),
    reasonCode: String(verdict.reasonCode || ''),
    risk: String(verdict.riskLevel || verdict.risk || ''),
    deliver: typeof args.deliver === 'function' ? args.deliver : null,
    probe: null,
    sinceMs: Date.now(),
    timer: null,
    remote: true,
    homeInstanceId: String((lane.remote && lane.remote.homeInstanceId) || ''),
  };
  approvals.byId.set(approvalId, entry);
  approvals.byTicket.set(lane.ticketId, entry);
  const router = deps.router;
  const forwarded = router && typeof router.callHome === 'function'
    ? router.callHome({
      machineInstanceId: entry.homeInstanceId,
      callerSessionId: sessionId,
      path: LANE_APPROVAL_RAISED_PATH,
      body: {
        ticket_id: lane.ticketId,
        approval_id: approvalId,
        tier: 'em',
        summary: entry.reason || entry.command || '',
        tool: entry.command || '',
        input_digest: String(verdict.actionHash || ''),
      },
    })
    : { ok: false, code: 'bridge_not_wired', message: 'no lane event router is wired on this box' };
  Promise.resolve(forwarded).then((answer) => {
    if (!answer || answer.ok !== true) {
      console.error('[lane-approval] remote raise forward failed:', (answer && answer.code) || 'no answer');
      return;
    }
    const result = answer.result && typeof answer.result === 'object' ? answer.result : null;
    if (!result || Number(result.status) !== 200) {
      console.error('[lane-approval] remote raise refused by the home:',
        (result && result.status) || 'no status', (result && result.payload && result.payload.code) || '');
    }
  }).catch((error) => {
    console.error('[lane-approval] remote raise forward threw:', (error && error.message) || error);
  });
  return { tier: 'em', routed: true, approvalId, remote: true };
}

/**
 * (dialog half), BOX side: a BLOCKING DIALOG on a LAUNCHED remote lane is not this box's to
 * raise to an owner — the owner and the EM live on the home. Register the pending row HERE (so the home's
 * `program.lane_control dialog_answer` can run its `resolve`) and forward the raise to the home over the
 * internal path, where the home opens the ONE owner question in ITS OWN store.
 *
 * The dialogs are deduped by `dialog_id`, so a re-raise of the same
 * dialog only refreshes the `resolve` callback and never forwards a second time. A forward that cannot be
 * made is REPORTED (a lane left on its dialog, never a local fallback), and never a silent success.
 *
 * @param {{deps?:object, sessionId:string, lane:object, dialog:object, ownerArgs?:object,
 *   resolve?:Function, dialogs?:object}} args
 *   `ownerArgs` is the already-composed owner question (`question`/`ask`/`howToAnswer`), built on the box
 *   by lib/program/lane-dialog-owner.js#laneDialogOwnerText and friends.
 * @returns {{routed:boolean, remote?:boolean, duplicate?:boolean, dialogId:string|null}}
 */
function routeRemoteLaneDialogRaise({ deps = {}, sessionId, lane, dialog = {}, ownerArgs = {}, resolve = null, dialogs = null } = {}) {
  const map = dialogs || dialogsOf(deps);
  const dialogId = String(dialog && dialog.dialog_id ? dialog.dialog_id : '').trim();
  if (!dialogId || !lane) return { routed: false, dialogId: dialogId || null };
  const homeInstanceId = String((lane.remote && lane.remote.homeInstanceId) || '');
  const existing = map.byId.get(dialogId);
  if (existing) {
    if (typeof resolve === 'function') existing.resolve = resolve;
    return { routed: true, remote: true, duplicate: true, dialogId };
  }
  const entry = {
    dialogId,
    ticketId: String(lane.ticketId || ''),
    programId: String(lane.programId || ''),
    slug: String(lane.slug || ''),
    homeInstanceId,
    resolve: typeof resolve === 'function' ? resolve : null,
    provider: String((ownerArgs && ownerArgs.provider) || ''),
    sinceMs: Date.now(),
    remote: true,
  };
  map.byId.set(dialogId, entry);
  map.byTicket.set(entry.ticketId, entry);
  const router = deps.router;
  const forwarded = router && typeof router.callHome === 'function'
    ? router.callHome({
      machineInstanceId: homeInstanceId,
      callerSessionId: String(sessionId || ''),
      path: LANE_DIALOG_RAISED_PATH,
      body: {
        ticket_id: entry.ticketId,
        dialog_id: dialogId,
        slug: entry.slug,
        excerpt: String((dialog && dialog.excerpt) || ''),
        screen_kind: String((dialog && dialog.screen_kind) || ''),
        screen_reason: String((dialog && dialog.screen_reason) || ''),
        question: String((ownerArgs && ownerArgs.question) || ''),
        ask: String((ownerArgs && ownerArgs.ask) || ''),
        how_to_answer: String((ownerArgs && ownerArgs.howToAnswer) || ''),
      },
    })
    : { ok: false, code: 'bridge_not_wired', message: 'no lane event router is wired on this box' };
  Promise.resolve(forwarded).then((answer) => {
    if (!answer || answer.ok !== true) {
      console.error('[lane-dialog] remote raise forward failed:', (answer && answer.code) || 'no answer');
      return;
    }
    const result = answer.result && typeof answer.result === 'object' ? answer.result : null;
    if (!result || Number(result.status) !== 200 || !result.payload || result.payload.ok !== true) {
      console.error('[lane-dialog] remote raise refused by the home:',
        (result && result.status) || 'no status', (result && result.payload && result.payload.code) || '');
    }
  }).catch((error) => {
    console.error('[lane-dialog] remote raise forward threw:', (error && error.message) || error);
  });
  return { routed: true, remote: true, dialogId };
}

/**
 * (dialog half), HOME side: open ONE owner question for a blocking dialog on a lane whose
 * session runs on `viaMachine`. Served by lib/program/tl-forward.js#dispatchInternal ONLY — never a route
 * table, so no HTTP caller reaches it and the caller identity is always the hub-attested frame.
 *
 * The lane is RE-DERIVED from `(viaMachine, callerSessionId)`: the ticket the body names must be a lane
 * whose session IS the caller and whose box IS the caller's machine, else `not_lane_lead`. The owner
 * question is opened in the HOME's store through the boot seam
 * (lib/program/lane-approvals.js#installLaneEventRouter's `openOwnerQuestion`), and the home's
 * `program_inbox` is the delivery commit point, so a replayed `program.call` opens no second question.
 *
 * @param {object} args `{ ticket_id, dialog_id, question, ask, how_to_answer, ... }`
 * @param {{callerSessionId:string, viaMachine:string, seams?:object}} ctx
 * @returns {Promise<{status:number, payload:object}>}
 */
async function handleInternalLaneDialogRaised(args = {}, ctx = {}) {
  const a = args && typeof args === 'object' ? args : {};
  const callerSessionId = String(ctx.callerSessionId || '');
  const viaMachine = String(ctx.viaMachine || '');
  if (!callerSessionId || !viaMachine) return { status: 400, payload: { ok: false, code: 'caller_required' } };
  const ticketId = String(a.ticket_id || '');
  const dialogId = String(a.dialog_id || '');
  if (!ticketId || !dialogId) return { status: 400, payload: { ok: false, code: 'invalid_request' } };
  const seams = ctx.seams || bootSeams;
  const db = seams && typeof seams.db === 'function' ? seams.db() : null;
  if (!db) return { status: 503, payload: { ok: false, code: 'store_unavailable' } };
  let lane = null;
  try { lane = getLane(db, ticketId); } catch { lane = null; }
  if (!lane) return { status: 404, payload: { ok: false, code: 'lane_unknown' } };
  if (String(lane.ctmSessionId || '') !== callerSessionId || String(lane.machineId || '') !== viaMachine) {
    return { status: 403, payload: { ok: false, code: 'not_lane_lead' } };
  }
  const openOwnerQuestion = seams && typeof seams.openOwnerQuestion === 'function' ? seams.openOwnerQuestion : null;
  if (!openOwnerQuestion) return { status: 503, payload: { ok: false, code: 'store_unavailable' } };
  const program = getProgram(db, lane.programId);
  const emSessionId = program && program.emCtmSessionId ? String(program.emCtmSessionId) : '';
  let opened = null;
  try {
    opened = await openOwnerQuestion({
      // The EM owned the window, so the row points at the EM's session; a program with no EM row falls
      // back to the lane's own session (the tab the dialog is actually on).
      askerSessionId: emSessionId || callerSessionId,
      programId: lane.programId,
      question: String(a.question || ''),
      ask: String(a.ask || ''),
      howToAnswer: String(a.how_to_answer || ''),
    });
  } catch (error) {
    // REPORT: a throwing producer is a 500 with a typed code — never a rejected op, never a silent ask.
    console.error('[lane-dialog] remote owner question failed:', (error && error.message) || error);
    return { status: 500, payload: { ok: false, code: 'open_failed' } };
  }
  if (!opened || opened.ok !== true) {
    return { status: 200, payload: { ok: false, code: (opened && opened.code) || 'open_failed', reused: Boolean(opened && opened.reused) } };
  }
  const question = opened.question && typeof opened.question === 'object' ? opened.question : {};
  return {
    status: 200,
    payload: {
      ok: true, dialog_id: dialogId, question_id: String(question.id || ''), reused: Boolean(opened.reused),
    },
  };
}

/**
 * (dialog half), the ANSWER path: the HOME sends the owner's key to the BOX that holds the
 * dialog, over the SAME `program.lane_control` op the lifecycle uses. The box's pending row
 * (`routeRemoteLaneDialogRaise` above) runs its own `resolve` once; the `delivery_id` is the box's
 * `program_inbox` dedupe key, so a re-sent answer delivers exactly once.
 *
 * @param {{deps?:object, machineId:string, programId:string, ticketId:string, dialogId:string,
 *   answer:string, note?:string, callerSessionId?:string}} args
 * @returns {Promise<{ok:boolean, code?:string, result?:object}>}
 */
async function answerRemoteLaneDialog({ deps = {}, machineId, programId, ticketId, dialogId, answer, note = '', callerSessionId = '' } = {}) {
  const controlArgs = {
    ...controlArgsFor({ programId, homeInstanceId: String((deps && deps.selfInstanceId && deps.selfInstanceId()) || '') }, { ticketId, action: 'dialog_answer' }),
    dialog_id: String(dialogId || ''),
    answer: String(answer || ''),
    note: String(note || ''),
  };
  return sendControl(
    { callerSessionId: String(callerSessionId || ''), programId, deps: { sendToMachine: deps && deps.sendToMachine } },
    { machineId, args: controlArgs },
  );
}

/**
 * HOME side: raise ONE `lane.approval` for a lane whose session runs on `viaMachine`. Served
 * by lib/program/tl-forward.js#dispatchInternal ONLY — never a route table, so no HTTP caller reaches it.
 *
 * The lane is RE-DERIVED from the hub-attested frame `(viaMachine, callerSessionId)`: the ticket the body
 * names must be a lane whose session IS the caller and whose box IS the caller's machine, else
 * `not_lane_lead`. Nothing is trusted from the forwarded body beyond the ticket/approval ids.
 *
 * The registered row's `deliver` answers the box with `program.lane_control approval_answer`; the EM
 * settles the row through the SAME `laneApproval` door (lib/program/lane-decision-doors.js) a local lane
 * uses, so the home raises and answers exactly what it does locally.
 *
 * @param {object} args `{ ticket_id, approval_id, tier, summary, tool, input_digest }`
 * @param {{callerSessionId:string, viaMachine:string, seams?:object}} ctx
 * @returns {Promise<{status:number, payload:object}>}
 */
async function handleInternalLaneApprovalRaised(args = {}, ctx = {}) {
  const a = args && typeof args === 'object' ? args : {};
  const callerSessionId = String(ctx.callerSessionId || '');
  const viaMachine = String(ctx.viaMachine || '');
  if (!callerSessionId || !viaMachine) return { status: 400, payload: { ok: false, code: 'caller_required' } };
  const ticketId = String(a.ticket_id || '');
  const approvalId = String(a.approval_id || '');
  if (!ticketId || !approvalId) return { status: 400, payload: { ok: false, code: 'invalid_request' } };
  const seams = ctx.seams || bootSeams;
  const approvals = approvalsOf(seams);
  const db = seams && typeof seams.db === 'function' ? seams.db() : null;
  if (!db) return { status: 503, payload: { ok: false, code: 'store_unavailable' } };
  let lane = null;
  try { lane = getLane(db, ticketId); } catch { lane = null; }
  if (!lane) return { status: 404, payload: { ok: false, code: 'lane_unknown' } };
  if (String(lane.ctmSessionId || '') !== callerSessionId || String(lane.machineId || '') !== viaMachine) {
    return { status: 403, payload: { ok: false, code: 'not_lane_lead' } };
  }
  const program = getProgram(db, lane.programId);
  const emSessionId = program && program.emCtmSessionId ? String(program.emCtmSessionId) : '';
  const selfId = seams && typeof seams.selfInstanceId === 'function' ? String(seams.selfInstanceId() || '') : '';
  // b: the SAME delivery shape the local park/Codex path hands the EM door — here it answers the box.
  const deliver = async (decision, opts = {}) => {
    const controlArgs = {
      ...controlArgsFor({ programId: lane.programId, homeInstanceId: selfId }, { ticketId, action: 'approval_answer' }),
      approval_id: approvalId,
      decision: String(decision),
      note: (opts && typeof opts.note === 'string') ? opts.note : '',
    };
    const peer = await sendControl(
      { callerSessionId: emSessionId || callerSessionId, programId: lane.programId, deps: { sendToMachine: seams && seams.sendToMachine } },
      { machineId: lane.machineId, args: controlArgs },
    );
    return !!(peer && peer.ok === true && peer.result && peer.result.ok === true && peer.result.delivered !== false);
  };
  approvals.byId.set(approvalId, {
    tier: 'em', approvalId, ticketId, programId: lane.programId, slug: lane.slug,
    provider: '', command: String(a.tool || ''), reason: String(a.summary || ''), reasonCode: '', risk: '',
    deliver, probe: null, sinceMs: Date.now(), timer: null, remote: true,
  });
  approvals.byTicket.set(ticketId, approvals.byId.get(approvalId));
  // ONE `lane.approval` row to the EM, through the ONE store-backed writer — the same event a local
  // lane's park enqueues (lib/program/lane-approvals.js#installLaneEventRouter#enqueue).
  if (emSessionId && seams && typeof seams.mutate === 'function') {
    const at = Date.now();
    try {
      await seams.mutate('programEventEnqueue', {
        programId: lane.programId,
        targetCtmSessionId: emSessionId,
        kind: 'lane.approval',
        payloadJson: JSON.stringify({
          approval_id: approvalId,
          ticket_id: ticketId,
          slug: lane.slug,
          command: String(a.tool || ''),
          reason: String(a.summary || ''),
          remote: true,
        }),
        nextRetryAtMs: at,
        createdAtMs: at,
      });
    } catch (error) {
      // REPORT: the pending row is registered and the EM door can still settle it; a failed event row is
      // the EM's board missing the line, never a lost approval.
      console.error('[lane-approval] remote raise event enqueue failed:', (error && error.message) || error);
    }
  }
  return { status: 200, payload: { ok: true, approval_id: approvalId } };
}

/**
 * b for the CODEX ask path. The owner's click on a Codex escalation card is
 * `humanApprovalResolver.resolveHumanApproval({sessionId, approvalId, decision, source})`
 * (lib/human-approval-resolver.js), which routes by the live attention frame: a raised card resolves
 * its row, an EM-tier approval (no card yet) resolves the runtime episode by id. Both are that one
 * call, so the EM's answer rides it with source 'em' — one delivery, two deciders — and the lane
 * board entry is dropped first, whichever decider answered: the approval is no longer pending here.
 *
 * @param {{resolver?:object, sessionId:string, approvalId:string, source?:string}} args
 * @returns {(decision:'allow'|'deny', opts?:{source?:string, decidedBy?:string, note?:string}) => Promise<boolean>}
 *   the `deliver` shape `program-ops#laneApproval` already awaits (`false` counts as not delivered).
 */
function codexApprovalDelivery({ resolver, sessionId, approvalId, source = 'em' } = {}) {
  const id = String(approvalId || '');
  return async (decision, opts = {}) => {
    clearLaneApproval(id);
    if (!resolver || typeof resolver.resolveHumanApproval !== 'function') return false;
    const out = await resolver.resolveHumanApproval({
      sessionId, approvalId: id, decision, source: (opts && (opts.source || opts.decidedBy)) || source,
    });
    return !!(out && out.ok !== false);
  };
}

function noteLaneApprovalFor(ticketId, { tier, approvalId = '', programId = null, slug = null, probe = null } = {}, approvals = DEFAULT_APPROVALS) {
  const entry = {
    tier,
    approvalId: String(approvalId || ''),
    ticketId: String(ticketId),
    programId,
    slug,
    sinceMs: Date.now(),
    deliver: null,
    probe: typeof probe === 'function' ? probe : null,
    timer: null,
  };
  approvals.byTicket.set(entry.ticketId, entry);
  // An owner-tier entry registers under its id too, so the resolution path (the owner's click) can
  // clear it by the same id it named.
  if (entry.approvalId) approvals.byId.set(entry.approvalId, entry);
}

module.exports = {
  laneOfSession,
  approvalTier,
  routeLaneApproval,
  installLaneEventRouter,
  codexApprovalDelivery,
  readLaneApproval,
  pendingLaneApproval,
  clearLaneApproval,
  // The registry-scoped readers, so a two-machine test's box and home never share a map.
  approvalsOf,
  pendingLaneApprovalIn,
  clearLaneApprovalIn,
  // (dialog half): the dialog registry + the box/home halves of the blocking-dialog channel.
  dialogsOf,
  pendingLaneDialogIn,
  clearLaneDialogIn,
  activeClaimOf,
  noteLaneApproval: noteLaneApprovalFor,
  OWNER_REASON_CODES,
  OWNER_CLASSES,
  LANE_APPROVAL_EM_TIMEOUT_MS,
  // The box half (route the raise to the home) and the home half (raise the same lane.approval
  // a local lane raises), plus the two INTERNAL paths — dispatched by lib/program/tl-forward.js only.
  routeRemoteLaneApproval,
  handleInternalLaneApprovalRaised,
  routeRemoteLaneDialogRaise,
  handleInternalLaneDialogRaised,
  answerRemoteLaneDialog,
  LANE_APPROVAL_RAISED_PATH,
  LANE_DIALOG_RAISED_PATH,
};
