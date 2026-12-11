'use strict';
const S = require('../state');
const RIDE_EXPIRED = 'ride_expired';
const RIDE_NOTICE_MAX = 8;
const RIDE_NOTICE_TEXT_MAX = 8_000;
const RIDE_NOTICE_LINE_MAX = 400;
const RIDE_LEASE_OWNER = 'program-ride';
const RIDE_OVERFLOW = 'ride_overflow';



function stageBeforeReport({ db, ctmSessionId, ownerMessageAfter = null, sessionStatusFor = null } = {}) {
  const handle = typeof db === 'function' ? db() : db;
  if (!handle || !ctmSessionId) return null;
  let member;
  let lane;
  let reports;
  try {
    member = S.getMember(handle, ctmSessionId);
    if (!member || !member.ticketId) return null;
    lane = S.getLane(handle, member.ticketId);
    if (!lane) return null;
    reports = S.latestReports(handle, lane.ticketId, 5);
  } catch {
    /* expected: the program tables do not exist yet on a database that has never run a program — the
       report this read precedes is what creates them, and "no lane" is the honest answer until then */
    return null;
  }
  const stage = S.computeLaneStage(
    lane,
    reports,
    typeof ownerMessageAfter === 'function' ? ownerMessageAfter : (() => false),
    typeof sessionStatusFor === 'function' ? sessionStatusFor(ctmSessionId) : null,
  );
  return { programId: member.programId, ticketId: lane.ticketId, stage };
}

/**
 * A program that is not `active` has NO EM
 * target. Every EM-bound producer (onReport, onRulingChanged, onWatchdogAlert) reads its recipient
 * through emTargetFor, so ending a program silences all of them at one point, and a producer added
 * later cannot bypass it. ('paused' is refused too: nothing writes it today.)
 */
function activeEmTarget(program) {
  if (!program || program.state !== 'active') return null;
  return program.emCtmSessionId ? { program, target: program.emCtmSessionId } : null;
}

/**
 * Build the router over injected deps.
 * @param {object} deps
 * @param {Function} deps.store the program store's single owner mutation: store(op, args)
 * @param {object|Function} deps.db a READ handle, or a getter returning one
 * @param {Function} [deps.submit] async ({sessionId, text, clientMessageId, programId}) => result
 * @param {Function} [deps.sessionAlive] (sessionId) => boolean
 * @param {Function} [deps.isIdle] (sessionId) => boolean  (the idle gate — see the header)
 * @param {Function} [deps.readLandingJob] (jobId, lane) => job|null
 * @param {Function} [deps.noteLaneApproval] (ticketId) => void
 * @param {Function} [deps.readGrant] (grantId) => grant row|null  (renders `grant.issued`)
 * @param {Function} [deps.ownerBlockFor] (targetSessionId, nowMs) => string  (the
 *   "Waiting on the owner" block this target's delivery carries; '' when it has none. A throwing
 *   reader is handled here — the delivery still goes out, without the block.)
 * @param {Function} [deps.sweepAsks] async () => summary  (the session-ask sweep, once per tick)
 * @param {Function} [deps.machineOf] (sessionId) => string  (the lane's machine_id, '' =
 *   this machine). Absent ⇒ every target is local — the behaviour of a machine with the feature
 *   off, which is what a flag-off machine and every unit test written before it get.
 * @param {Function} [deps.sendToMachine] async ({machineInstanceId, callerSessionId, op, args}) => answer
 *   (lib/program/peer-transport.js#sendToMachine — the peer op transport). Absent ⇒ no peer op.
 * @param {Function} [deps.selfInstanceId] () => string  (this machine's pool instance id, for
 *   stable delivery ids)
 * @param {Function} [deps.now] () => Date | number
 * @param {object} [deps.rulings] the rulings collaborator (lib/program/rulings.js#createRulings);
 *   defaults to one built from this router's own store/db/now
 */
// The claim returns the row's payload as the stored TEXT; the prompt builder wants the object.
function withPayload(event) {
  let payload = null;
  try {
    payload = JSON.parse(String(event.payloadJson == null ? '' : event.payloadJson));
  } catch {
    /* expected: a hand-edited payload_json still has a row to deliver — the line falls back to
       the event's kind and target rather than the whole prompt failing */
    payload = null;
  }
  return { ...event, payload: payload && typeof payload === 'object' ? payload : {} };
}

/**
 * A DELIVERED `session.ask` moves its row queued → delivered, so the ask's own clock
 * starts at the moment the target was actually woken (which is what the sweep's `unanswered` reading
 * compares against). `store`/`at` are the router's. Best-effort: a row that cannot be updated never fails a delivered prompt.
 */
async function markAsksDelivered(store, at, events) {
  for (const event of events) {
    if (event.kind !== 'session.ask') continue;
    const askId = event.payload && event.payload.ask_id;
    if (!askId) continue;
    try {
      await store('sessionAskMarkDelivered', { id: String(askId), deliveredAtMs: at, askEventId: event.id });
    } catch (error) {
      // REPORT: the prompt went out; a lost delivery stamp degrades the sweep's timing evidence, and
      // the storage error is logged rather than swallowed silently.
      console.error('[program-events] sessionAskMarkDelivered failed:', (error && error.message) || error);
    }
  }
}

/**
 * The role the delivery's target
 * holds in its own program ('em'/'tl' → 'EM'/'TL'), or null when it is not a member (or the store
 * cannot answer). The read is the ONE membership reader lib/program/store-read.js already exports —
 * never a second copy of that SQL. Lives at module scope, beside the other helpers `createEventRouter`
 * had to give up for its function-size budget.
 */
function memberRoleOf(db, target) {
  try {
    const member = S.getMember(db, target);
    const role = member && member.role ? String(member.role).trim().toLowerCase() : '';
    return role === 'em' || role === 'tl' ? role.toUpperCase() : null;
  } catch {
    return null; // expected: no program tables / no member row -> the header keeps its old shape
  }
}

/**
 * Is this the landing attention `lane-wake.js#settleLandingNotLive` owns?
 * `kind === 'attention'` with `payload.source === 'landing'` is exactly the shape
 * lib/program/attention.js#buildAttention writes, and the same test the landing gate applies.
 * @param {object} event
 * @returns {boolean}
 */
function isLandingAttention(event) {
  return Boolean(event) && event.kind === 'attention' && Boolean(event.payload)
    && event.payload.source === 'landing';
}

/**
 * The RIDE rows a drain claimed ON THEIR OWN. A batch that carries
 * any PUSH row is a delivery the target is owed anyway, so its ride rows ride along in the same prompt;
 * a batch of ride rows alone means their 24 h hold has passed, and a ride fact never
 * resumes a parked session or starts a turn — so it is settled terminal HERE, before the wake
 * branch below, and never reaches a submit. One word explains every such row (`ride_expired`).
 *
 * Carves out ONE ride producer: a landing attention is delivered to a LIVE target (the landing
 * gate calls it RIDE, but the "never wakes anyone" half is the landing gate's, not this rule's — the
 * liveness verdict decides it). Those rows are left in the batch so `settleLandingNotLive`, further
 * down, settles a non-live target's rows `landing_not_live` or delivers a live one's, exactly as if
 * this rule did not exist. Every other ride row is unchanged.
 *
 * Module scope, like `dropStaleAddressees`: the drain's own-line budget, and the store is the caller's.
 * @param {{events:Array<object>, settleTerminal:Function, summary:object}} args
 * @returns {Promise<Array<object>>} the rows still to deliver ([] when the batch was ride-only)
 */
async function settleExpiredRides({ events, settleTerminal, summary, env }) {
  if (!events.length || !S.wakeBudgetEnabled(env)) return events;
  const rides = events.filter((event) => !isLandingAttention(event));
  if (!rides.length) return events;
  if (rides.some((event) => S.verdictFor(event.kind, event.payload) !== 'ride')) return events;
  await settleTerminal(rides, 'target_gone', RIDE_EXPIRED);
  summary.gone += rides.length;
  const settled = new Set(rides.map((event) => event.id));
  return events.filter((event) => !settled.has(event.id));
}

/**
 * Is this row a RIDE fact — one the target is owed but that must never wake it? The
 * SAME test `settleExpiredRides` applies: the pure producer registry's verdict, with the landing
 * attention carved out (its "never wakes anyone" half belongs to the landing gate, not to this rule).
 * PURE.
 * @param {object} event
 * @returns {boolean}
 */
function isRideEvent(event) {
  if (!event) return false;
  return !isLandingAttention(event) && S.verdictFor(event.kind, event.payload) === 'ride';
}

/**
 * One compact notice line for one ride row — the SAME renderer `buildPrompt` composes with
 * (`eventLine`), reduced to its first non-empty line so a row that renders as a block still costs one
 * line here. PURE.
 * @param {object} event a row carrying a parsed `payload`
 * @param {number} nowMs
 * @returns {string}
 */
function rideNoticeLine(event, nowMs) {
  const rendered = String(S.eventLine(event, { nowMs }) || '');
  const first = rendered.split('\n').map((line) => line.trim()).find((line) => line !== '');
  return `Program info: ${(first || String(event.kind || '')).slice(0, RIDE_NOTICE_LINE_MAX)}`;
}

/**
 * The RIDE carrier — the hook-notice half of "info rides, it
 * never wakes". The target's OWN next call is handed the ride rows it is owed, one compact line each,
 * oldest-first and bounded; they are settled `delivered` (the same "handed over, not proven read"
 * semantics `takeInbox` has always had), and NOTHING here wakes a session, types into a PTY or starts
 * a turn. Rows past the bound go back to `pending` on their own retry clock, for the target's
 * next call — and a row whose session never calls again is still settled `ride_expired` by
 * `settleExpiredRides` when its 24 h hold passes.
 *
 * THE READ IS THE EXISTING ONE — `programEventClaimForTarget`, the op `takeInbox` (the MCP half of the
 * same carrier, and the drain's whole-queue claim) already uses. No second notice store, no new table:
 * `program_events` stays the one queue. The CLAIM is what makes "no row is delivered twice"
 * true — the lease is the mutual exclusion against a concurrent drain.
 *
 * IT TAKES ONLY RIDE ROWS. The claim carries `rideClaim` — the exact ride predicate
 * lib/program/delivery-class.js derives from the producer registry — so a row that is not this
 * carrier's fact is never leased at all: no `attempt_count` bump, no lease, no release. That matters
 * because this runs on EVERY Claude hook (a PostToolUse per tool call): the earlier shape claimed the
 * target's whole queue and released the non-ride rows back, which moved their `attempt_count` — and
 * raced the drain — on every tool call. A `kind` list alone would not have been enough to fix it
 * (four of the five ride kinds mix verdicts inside one `kind`); `rideClaim()` is the narrowest
 * predicate that matches `verdictFor` exactly, and `isRideEvent` below stays as the JS half of it.
 *
 * With CTM_WAKE_BUDGET=0 this is INERT (no claim, no settle): the flag-off door writes those rows due
 * now, so they are ordinary push rows the drain delivers — today's behaviour, byte for byte.
 *
 * Module scope, like `settleExpiredRides` and `deliverOutOfBand`: createEventRouter keeps its own-line
 * budget, and the store/clock/env arrive as `io`.
 * @param {{store:Function, nowMs:Function, env?:object}} io the caller's store surface and clock
 * @param {{target:string}} args
 * @returns {Promise<{count:number, notices:Array<{receipt_id:null, text:string}>, overflow:number}>}
 */
async function takeRideNotices(io, { target } = {}) {
  const value = target === undefined || target === null ? '' : String(target);
  const nothing = { count: 0, notices: [], overflow: 0 };
  if (!value || !S.wakeBudgetEnabled(io.env)) return nothing;
  const at = io.nowMs();
  const claimed = await io.store('programEventClaimForTarget', {
    targetCtmSessionId: value, leaseOwner: RIDE_LEASE_OWNER, leaseMs: S.EVENT_BACKOFF.leaseMs, nowMs: at,
    rideClaim: S.rideClaim(),
  }) || [];
  if (!claimed.length) return nothing;
  const rows = claimed.map(withPayload).sort((a, b) => a.id - b.id);
  const notices = [];
  const included = [];
  let overflow = 0;
  let used = 0;
  for (const event of rows) {
    // Belt and braces: the claim above is `rideClaim()`, so this loop only ever sees ride rows. A row
    // that somehow is not one is left LEASED (never delivered, never settled) and simply waits out its
    // 60 s lease for the drain — the honest failure for a non-ride fact, and never a release, whose
    // `attempt_count` bump is the defect this carrier no longer causes.
    if (!isRideEvent(event)) continue;
    const line = rideNoticeLine(event, at);
    // The first line is always included (a single row is delivered whole, as it is for a prompt).
    if (included.length >= RIDE_NOTICE_MAX || (included.length > 0 && used + line.length + 1 > RIDE_NOTICE_TEXT_MAX)) {
      await io.store('programEventSettle', {
        id: event.id, state: 'pending', nextRetryAtMs: event.nextRetryAtMs, lastError: RIDE_OVERFLOW, nowMs: at,
      });
      overflow += 1;
      continue;
    }
    included.push(event);
    notices.push({ receipt_id: null, text: line });
    used += line.length + 1;
  }
  for (const event of included) {
    await io.store('programEventSettle', { id: event.id, state: 'delivered', deliveredAtMs: at, nowMs: at });
  }
  // The overflow is NAMED, so a reader knows more is waiting rather than believing it saw all.
  if (overflow) notices.push({ receipt_id: null, text: `Program info: ${overflow} more ride notice(s) wait for your next call.` });
  return { count: included.length, notices, overflow };
}

/**
 * The RIDE carrier for one db module — the shape `lib/api/ingress.js` needs (it holds a dbModule,
 * not a router; the same reason lib/program/rulings.js#createRulingsForDbModule exists). Every read and
 * write goes through the module's ONE owner-mutation surface, so this adds no store of its own. `now`
 * and `env` are injectable exactly as `createRulings`' are: a test pins both, and production passes
 * neither (the wall clock, and the process env read through the flag helper at call time).
 *
 * A module that carries NO program store at all answers null here — the honest "no carrier" for a CTM
 * with no programs table, and the reason a caller that never had a program store keeps its own timing
 * (lib/api/ingress.js#appendRideNotices stays synchronous for it).
 * @param {object} dbModule
 * @param {{now?:Function, env?:object}} [options]
 * @returns {{rideNoticesFor:Function}|null}
 */
function createRideCarrierForDbModule(dbModule, options = {}) {
  if (!dbModule || typeof dbModule !== 'object') return null;
  const mutable = typeof dbModule.programStoreMutate === 'function';
  const ownerAction = typeof dbModule.runDbOwnerMutationAction === 'function';
  if (!mutable && !ownerAction) return null;
  const store = (op, args) => {
    if (mutable) return dbModule.programStoreMutate(op, args);
    return dbModule.runDbOwnerMutationAction('programStoreMutate', [op, args]);
  };
  const nowMs = typeof options.now === 'function' ? options.now : () => Date.now();
  const env = options.env === undefined ? undefined : options.env;
  return { rideNoticesFor: (target) => takeRideNotices({ store, nowMs, env }, { target }) };
}
exports.stageBeforeReport = stageBeforeReport;
exports.activeEmTarget = activeEmTarget;
exports.withPayload = withPayload;
exports.markAsksDelivered = markAsksDelivered;
exports.memberRoleOf = memberRoleOf;
exports.isLandingAttention = isLandingAttention;
exports.settleExpiredRides = settleExpiredRides;
exports.isRideEvent = isRideEvent;
exports.rideNoticeLine = rideNoticeLine;
exports.takeRideNotices = takeRideNotices;
exports.createRideCarrierForDbModule = createRideCarrierForDbModule;
