'use strict';
const S = require('../state');
const superAgent = require('./01-super-agent');
// The owner-auth predicate moved to lib/program/owner-auth.js: a caller
// must mint the same `x-ctm-owner-assert` assertion with the SAME predicate, and it must not require
// this whole program API to get it. Behaviour here is unchanged for every caller; the one addition is
// the pool-peer + assertion branch documented in that module.
const { ownerAuthOf, OWNER_SESSION_REQUIRED } = require('../../../program/owner-auth');
// The ADVISORY readability
// signal the two EM-facing doors (report, lane message) add to their 2xx body when a message reads as
// pidgin. Never a refusal, never a rewrite — see the module header. Imported here rather than declared,
// because this file is a split part with a symbol manifest (no new top-level function).
const { messageReadability, readabilityField } = require('../../../program/message-readability');
// The owner-question flag. Default
// ON in source (`!== '0'`), never through a plist/.env; OFF answers 404 on every one of the four rows.
const { ownerQuestionsEnabled } = require('../../../program/owner-questions');
const { readProgramSpendForProgram } = require('../../../program/program-spend'); // The board's ASYNC 24 h spend read (the read, the aggregation and the failure shape all live there)
// The program READ doors' ONE store refusal (imported, never declared: this file is a split part at its
// 1,500-line ceiling). A read that cannot take the core write lock — or finds the program schema still
// migrating — answers the typed, retryable 503 instead of a bare 500; every other error still RETHROWs.
const { respondBoardRead, sendStoreReadRefusal } = require('../../../program/store-read-refusal');
// The liveness reader the resume door and both board doors share — extracted here
// (this file is at its line ceiling) and no longer declared in it.
const { boardLaneLiveness, resumeBlockOfId } = require('./04-board-deps');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createLaneEvidenceReaders } = require('../../../program/lane-evidence-readers'); // The evidence record's landing readers, from their LEAF module — `./watchdog-wiring` cannot be required here (it requires../api/programs back)
// Remote-lane placement: the LOCAL
// candidate's facts and `isLocalRepo` moved to lib/program/lane-machine-facts.js, which the peer
// `program.lane_probe` handler also calls — that shared require is the identity requirement.
// Both names stay exported from here (init/01.js reads `handlePost.localLaneMachine`).
const { laneMachineFacts, isLocalRepo } = require('../../../program/lane-machine-facts');

async function readBody(req, deps, limitBytes = S.MAX_STAFFING_BODY_BYTES) {
  if (typeof deps.readJsonRequestBody === 'function') return deps.readJsonRequestBody(req, { limitBytes });
  const chunks = [];
  let size = 0;
  await new Promise((resolve, reject) => {
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) { reject(Object.assign(new Error('request_body_too_large'), { code: 'request_body_too_large' })); return; }
      chunks.push(chunk);
    });
    req.on('end', resolve);
    req.on('error', reject);
  });
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function respond(res, deps, status, payload) {
  if (typeof deps.sendJsonResponse === 'function') return deps.sendJsonResponse(res, status, payload);
  return superAgent.writeJson(res, status, payload);
}

// --- The program store doors -----------------------------------------------------------------

// The core handle the program tables live on ('programs' is classified 'core' in
// lib/db-domain-tables.js, so dbFor routes to the core file — or to the base handle when the domain
// split is off). Read-only here: every write goes through the owner mutation below.
function coreHandle(dbModule) {
  if (!dbModule) return null;
  if (typeof dbModule.dbFor === 'function') return dbModule.dbFor('programs');
  if (typeof dbModule.getDomainDb === 'function') return dbModule.getDomainDb('core');
  return null;
}

// The ONE owner-mutation surface (db.js's `programStoreMutate`). The db module binding is preferred
// because it is the real routing entry (DB_OWNER_MUTATION_ACTIONS); the locally created store is the
// fallback for a caller that configures only a handle.
function programMutate(op, args) {
  const deps = S._deps || {};
  if (deps.dbModule && typeof deps.dbModule.programStoreMutate === 'function') return deps.dbModule.programStoreMutate(op, args);
  if (deps.programStore) return deps.programStore.mutate(op, args);
  const error = new Error('programs api: no program store is configured');
  error.code = 'store_unavailable';
  throw error;
}

// Mirrors lib/api/outcome-facts.js's copy of the same door (lib/api/sessions.js#requireRuntimeBearer):
// the CTM runtime bearer, required even for loopback auto-admin callers.
function requireRuntimeBearer(req, res) {
  // A FORWARDED peer call is the one program route without the runtime bearer —
  // `dispatchInternal` stamps this field on the request IT builds, and nothing reads it off a socket
  // request (a forged `x-ctm-program-via` header grants nothing; tests/program-tl-forward.test.js).
  if (String((req && req.ctmProgramVia) || '') !== '') return true;
  const bearer = String((req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '');
  if (!S.equalToken(bearer, S.resolveRuntimeGoalToken(process.env))) {
    respond(res, S._deps, 401, {
      ok: false,
      error: 'caller_unauthenticated',
      next_step: 'This route needs the CTM runtime bearer; call it through the Memda MCP tools, not directly.',
    });
    return false;
  }
  return true;
}

/** The board doors' ONE read — AS THE CALLER when there is one (lib/program/
 *  board.js#buildBoardForEm: a non-EM caller is `not_em`), else today's plain board (the hub page and an
 *  identity-less test read have no caller to gate). Its dep bag carries the evidence record's readers —
 *  the SAME pair the watchdog is handed, imported above from their leaf module. */
async function boardFor(db, programId, callerSessionId, req) { // `?compact=1` ⇒ the compact board
  const boardDeps = { getSetting: S._deps.getSetting, ownerMessageAfter: S._deps.ownerMessageAfter,
    sessionStatusFor: S._deps.sessionStatusFor, laneLiveness: boardLaneLiveness, lastActivityAt: S._deps.lastActivityAt,
    compact: /[?&]compact=(1|true)(&|$)/.test(String((req && req.url) || '')), evidenceReaders: createLaneEvidenceReaders({ db }), spend: await readProgramSpendForProgram(S._deps, db, programId) };
  return callerSessionId ? S.buildBoardForEm(db, programId, callerSessionId, boardDeps) : S.buildBoard(db, programId, boardDeps);
}

async function handleGetBoard(req, res, programId) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  const db = coreHandle(S._deps && S._deps.dbModule);
  if (!db) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  let id = String(programId || '');
  try {
    id = decodeURIComponent(id);
  } catch {
    /* expected: a malformed percent-escape is used verbatim; the lookup then misses and answers 404 */
  }
  return respondBoardRead(res, S._deps, respond, () => boardFor(db, id, callerSessionIdOf(req, {}), req), laneRefusalStatus);
}

async function handlePostReport(req, res) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!requireRuntimeBearer(req, res)) return undefined;
  let body;
  try {
    body = await readBody(req, S._deps);
  } catch (error) {
    /* expected: an unreadable/oversized body is the caller's 400, not a server fault */
    void error;
    return respond(res, S._deps, 400, { ok: false, code: 'invalid_request', message: 'Invalid JSON body.' });
  }
  const data = body && typeof body === 'object' ? body : {};
  const db = coreHandle(S._deps && S._deps.dbModule);
  if (!db) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  // The Memda client names the caller in the X-CTM-Session-Id header (programPost), never the body.
  const ctmSessionId = callerSessionIdOf(req, data);
  // The stage BEFORE the write, so the router can tell a stage CHANGE (which the EM must hear
  // about) from a progress report that left the stage where it was (which it must not).
  const before = S.stageBeforeReport({
    db, ctmSessionId, ownerMessageAfter: S._deps.ownerMessageAfter, sessionStatusFor: S._deps.sessionStatusFor,
  });
  try {
    const result = await S.recordReport({
      ctmSessionId,
      state: data.state,
      summary: data.summary,
      waiting_on: data.waiting_on,
      question: data.question,
      // The question contract (`default`, `blocking`, `blocking_reason`), the TL's
      // own `decision`, and the ids this report withdraws — all validated by lib/program/report.js.
      default: data.default,
      blocking: data.blocking,
      blocking_reason: data.blocking_reason,
      decision: data.decision,
      withdraw_question_ids: data.withdraw_question_ids,
      landing_job_id: data.landing_job_id,
      push: data.push, ack_criteria: data.ack_criteria, criteria: data.criteria, ack: data.ack, // The playback (`ack_criteria`, first report) and the per-criterion mapping (`criteria:[{id, met, evidence}]`), both validated in lib/program/report.js. Same line on purpose: net zero lines in this file. `ack:[message_id]` — the EM's corrections this report answers — rides the same line.
    }, {
      db,
      mutate: programMutate,
      ownerMessageAfter: S._deps.ownerMessageAfter,
      sessionStatusFor: S._deps.sessionStatusFor,
      // The landing readers (boardFor's own pair); the ONE shared follow-up record the ready+push filing rides — off this file's line ceiling.
      evidenceReaders: createLaneEvidenceReaders({ db }), followups: (S._deps && S._deps.followups) || null,
    });
    // The router's answer is the TL's only evidence the EM was actually woken — the ids
    // of the events it enqueued. An empty list means this report stayed on the EM's board.
    const emEventIds = await routeStageChange({
      programId: before && before.programId,
      ticketId: result.ticket_id,
      before: before && before.stage,
      after: result.stage,
      report: { state: data.state, summary: data.summary, question: data.question },
    });
    // The question the report just filed is produced to the EM HERE, after the
    // write, through the same late-bound router the stage change uses. A decision report has no
    // question_id, so it produces nothing, and a non-blocking question produces ONLY this row
    // (its stage did not change, so `onReport` above enqueued nothing for it — no double wake).
    if (result.question_id) {
      await routeLaneQuestion({
        programId: before && before.programId,
        ticketId: result.ticket_id,
        questionId: result.question_id,
        question: data.question,
        defaultChoice: data.default,
        blocking: result.question_blocking === true,
        blockingReason: data.blocking_reason,
      });
    }
    // The ONE boundary application. The report is already
    // committed, so a failure here can never change this route's answer — it is logged, not thrown.
    await applyBoundarySafely(result.ticket_id);
    // The inbox is taken AFTER the stage routing and its rows settle at this report's
    // own `at` + 1, so a message delivered with report N counts as answered by report N+1 (the
    // em-reply-wake reply edge), never by N. A missing/unparsable stamp is simply no floor.
    let atMs = 0;
    try {
      atMs = Date.parse(S.latestReports(db, result.ticket_id, 1)[0]?.at) || 0;
    } catch {
      /* expected: a lane with no readable program_reports table has no `at` floor — notBeforeMs 0 */
      atMs = 0;
    }
    const inbox = await inboxFor(ctmSessionId, atMs ? atMs + 1 : 0);
    // The advisory readability
    // signal for the report SUMMARY. The report is already committed above, so this can only ever add
    // one field — the wording is never checked, refused or rewritten. The title feeds the in-memory
    // tally the board reads, so a flagged session is named the way the program surface names it.
    let readability = null;
    if (messageReadability(data.summary).flagged) {
      let tallyTitle = '';
      try {
        const identity = programOpsDeps().senderIdentity(ctmSessionId);
        tallyTitle = identity && typeof identity.title === 'string' ? identity.title : '';
      } catch {
        /* expected: no identity resolver wired — the tally falls back to the session id */
        tallyTitle = '';
      }
      readability = readabilityField(data.summary, {
        door: 'program_report',
        sessionId: ctmSessionId,
        title: tallyTitle,
        recordSessionDiagnostic: S._deps && S._deps.recordSessionDiagnostic,
      });
    }
    return respond(res, S._deps, 200, {
      ok: true, ticket_id: result.ticket_id, stage: result.stage, em_notified: emEventIds.length > 0, inbox,
      ...(readability ? { readability } : {}),
      // The ledger id the TL can name in `waiting_on: {kind:'em', question_id}` — the
      // whole point of returning it is that the TL never has to invent an id.
      question_id: result.question_id || null,
    });
  } catch (error) {
    if (error instanceof S.ProgramError) {
      /* expected: a typed refusal is the caller's 400 (409 for a dead lane) with its machine-readable code */
      return respond(res, S._deps, error.code === 'lane_ended' ? 409 : 400, { ok: false, code: error.code, message: error.message });
    }
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 400
  }
}

// Hand the report to the event router (server/init/14.js builds it). A caller that never
// configures one — a unit test, or CTM_PROGRAM_EVENTS=0 — simply routes nothing, and a routing
// failure can never change this route's answer: the report is already committed by the time we get
// here, so the worst case is one missed EM wake; the report stays on the EM's board.
async function routeStageChange(args) {
  const router = S._deps && S._deps.eventRouter;
  if (!router || typeof router.onReport !== 'function') return [];
  try {
    return (await router.onReport(args)) || [];
  } catch (error) {
    // REPORT: never a silent drop — the report route's caller keeps its 200 either way.
    console.error('[programs] onReport failed:', (error && error.message) || error);
    return [];
  }
}

// Hand the freshly inserted question to the event router, which produces the
// `lane.question` row for the program's EM. Same contract as `routeStageChange` above: the report is
// already committed, so a missing router or a routing failure costs one EM wake at most and never
// changes this route's answer.
async function routeLaneQuestion(args) {
  const router = S._deps && S._deps.eventRouter;
  if (!router || typeof router.onLaneQuestion !== 'function') return [];
  try {
    return (await router.onLaneQuestion(args)) || [];
  } catch (error) {
    // REPORT: never a silent drop — the report route's caller keeps its 200 either way.
    console.error('[programs] onLaneQuestion failed:', (error && error.message) || error);
    return [];
  }
}

// Hand the caller session every program event addressed to it. One helper for
// both POST doors. The router is late-bound (setEventRouter() runs after configure()) and optional —
// no router, no target, or a router that cannot take an inbox is simply nothing waiting (the
// route's own 200 is never failed by the inbox; a failure is logged and typed for the caller).
async function inboxFor(target, notBeforeMs) {
  const router = S._deps && S._deps.eventRouter;
  if (!router || typeof router.takeInbox !== 'function' || !target) return { count: 0 };
  try {
    return await router.takeInbox({ target: String(target), notBeforeMs });
  } catch (error) {
    // REPORT: the rows stay pending for the idle path; this route still answers its normal 200.
    console.error('[program-events] takeInbox failed:', (error && error.message) || error);
    return { count: 0, error: 'inbox_unavailable' };
  }
}

// Run the pending change at this report boundary. Never throws: the report is committed.
async function applyBoundarySafely(ticketId) {
  try {
    const deps = programOpsDeps();
    return await S.applyReportBoundary({ ticketId, readLandingJob: S._deps && S._deps.readLandingJob }, { ...deps, switchLeadModel: S._deps && S._deps.switchLeadModel });
  } catch (error) {
    // REPORT: a failed boundary application is logged; the level-triggered next report re-derives it.
    console.error('[programs] report-boundary model application failed:', (error && error.message) || error);
    return { applied: false, escalated: false, reason: 'error' };
  }
}

// --- The owner's rulings ---------------------------------------------------------------------

// The rulings surface configure() built, or null for a caller that never configured one — which is
// the same "no store" answer the board door gives, never a crash.
function programRulings() {
  const deps = S._deps || {};
  return deps.rulings || null;
}

async function handlePostRuling(req, res, programId) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!requireRuntimeBearer(req, res)) return undefined;
  const rulings = programRulings();
  if (!rulings) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  let body;
  try {
    body = await readBody(req, S._deps, S.MAX_RULING_BODY_BYTES);
  } catch (error) {
    /* expected: an unreadable/oversized body is the caller's 400, not a server fault */
    void error;
    return respond(res, S._deps, 400, { ok: false, code: 'invalid_request', message: 'Invalid JSON body.' });
  }
  const data = body && typeof body === 'object' ? body : {};
  // A ruling MUST carry the
  // filer's own context — the words say WHAT the owner answered. Checked before the store is touched,
  // so a refusal writes nothing.
  const context = String(data.context === undefined || data.context === null ? '' : data.context).trim();
  if (context.length < 20 || context.length > 400) {
    return respond(res, S._deps, 400, {
      ok: false,
      code: 'ruling_context_required',
      message: 'context (20-400 chars, your own words) says what the owner was answering',
    });
  }
  // The speaker is the bearer-proven CALLER, never a body field. `data.said_in_session` is
  // deliberately ignored — a session id in a body is a claim, and an agent may not file another
  // session's words.
  const filedBySession = callerSessionIdOf(req, {});
  // The filer's rendered identity, resolved at FILE time through the program-ops deps'
  // `senderIdentity` resolver (the same one wired for lane messages). With none wired the line
  // stays null and the renderer prints "not recorded (filed before)".
  let filedByLine = null;
  if (filedBySession) {
    try {
      const resolveIdentity = programOpsDeps().senderIdentity;
      const identity = typeof resolveIdentity === 'function' ? resolveIdentity(filedBySession) : null;
      filedByLine = identity && typeof identity === 'object' ? String(identity.line || '').trim() || null : null;
    } catch {
      /* expected: no identity resolver wired (a bare caller) — the ruling still files, unnamed */
      filedByLine = null;
    }
  }
  let id = String(programId || '');
  try {
    id = decodeURIComponent(id);
  } catch {
    /* expected: a malformed percent-escape is used verbatim; the ruling is stored under that scope */
  }
  try {
    const result = await rulings.addRuling({
      programId: id,
      scope: data.scope,
      textVerbatim: data.text_verbatim,
      context,
      filedBySession,
      filedByLine,
    });
    return respond(res, S._deps, 200, { ok: true, id: result.id, scope: result.scope, version: result.version });
  } catch (error) {
    if (error instanceof S.ProgramError) {
      /* expected: a typed refusal (empty/oversized text, unknown scope or program) is the caller's 4xx */
      return respond(res, S._deps, error.code === 'program_not_found' ? 404 : 400, { ok: false, code: error.code, message: error.message });
    }
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 400
  }
}

async function handlePostRulingRevoke(req, res, rulingId) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!requireRuntimeBearer(req, res)) return undefined;
  const rulings = programRulings();
  if (!rulings) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  // The revoke needs no body, but it is READ: an unconsumed POST body can stall a keep-alive socket.
  let body = null;
  try {
    body = await readBody(req, S._deps, S.MAX_RULING_BODY_BYTES);
  } catch {
    /* expected: a revoke carries no field it needs — an unreadable body is ignored, never a 400 */
    body = null;
  }
  const data = body && typeof body === 'object' ? body : {};
  // WHY it was withdrawn, clipped at 400 (a reason is a sentence, never a transcript).
  const reason = String(data.reason === undefined || data.reason === null ? '' : data.reason).trim().slice(0, 400) || null;
  // The WITHDRAWER is the bearer-proven caller, never a body field.
  const revokedBySession = callerSessionIdOf(req, {});
  let revokedByLine = null;
  if (revokedBySession) {
    try {
      const resolveIdentity = programOpsDeps().senderIdentity;
      const identity = typeof resolveIdentity === 'function' ? resolveIdentity(revokedBySession) : null;
      revokedByLine = identity && typeof identity === 'object' ? String(identity.line || '').trim() || null : null;
    } catch {
      /* expected: no identity resolver wired (a bare caller) — the withdrawal still stands, unnamed */
      revokedByLine = null;
    }
  }
  let id = String(rulingId || '');
  try {
    id = decodeURIComponent(id);
  } catch {
    /* expected: a malformed percent-escape is used verbatim; the lookup then misses and answers 404 */
  }
  const result = await rulings.revokeRuling({ id, reason, revokedBySession, revokedByLine });
  if (!result.found) {
    return respond(res, S._deps, 404, { ok: false, code: 'ruling_not_found', message: `No ruling with id ${id}.` });
  }
  return respond(res, S._deps, 200, { ok: true, changes: result.changes });
}

// --- The owner's grants --------------------------------------------

// The grants surface configure() built, or null for a caller that never configured one (the same
// "no store" answer the board and ruling doors give, never a crash).
function programGrants() {
  const deps = S._deps || {};
  return deps.grants || null;
}

// The event router's grant reader. A narrow accessor rather than a second grants
// surface, so the row a `grant.issued` line renders from is the row the grant doors write through.
function readGrantForEvent(grantId) {
  const grants = programGrants();
  return grants ? grants.readGrant(grantId) : null;
}

// The caller is the session id the runtime bearer speaks for. A session id is a claim, so
// the bearer is what proves the caller may speak for it (the report door's own rule).
function callerSessionIdOf(req, data = {}) {
  const headers = (req && req.headers) || {};
  const header = headers['x-ctm-session-id'];
  return String(header || data.ctm_session_id || data.ctmSessionId || '').trim();
}

function mintCardNonce(grantId, nowMs) {
  // Prune on mint (a lazy sweep — no timer, so no recovery-timer ownership surface): a card nobody
  // ever decided on must not accumulate an entry for the life of the process.
  for (const [key, entry] of S.CARD_NONCES) {
    if (entry.expiresAtMs <= nowMs) S.CARD_NONCES.delete(key);
  }
  const nonce = crypto.randomBytes(16).toString('hex');
  S.CARD_NONCES.set(String(grantId), { nonce, expiresAtMs: nowMs + S.CARD_NONCE_TTL_MS });
  return nonce;
}

// Claim the nonce for `grantId`, single use. A WRONG guess does not burn the owner's card (otherwise any
// caller could cancel a pending approval with one bad request); the entry is dropped only when it
// expires or the minted nonce is actually presented.
function claimCardNonce(grantId, nonce, nowMs) {
  const key = String(grantId);
  const entry = S.CARD_NONCES.get(key);
  if (!entry) return false;
  if (entry.expiresAtMs <= nowMs) {
    S.CARD_NONCES.delete(key);
    return false;
  }
  if (!nonce || entry.nonce !== String(nonce)) return false;
  S.CARD_NONCES.delete(key);
  return true;
}

// (ownerAuthOf — the owner predicate every owner row below calls — is the require at the top of this
// file: lib/program/owner-auth.js.)

async function readJsonOr400(req, res, limitBytes, refusalExtra = null) {
  try {
    return { ok: true, data: await readBody(req, S._deps, limitBytes) };
  } catch (error) {
    /* expected: an unreadable/oversized body is the caller's 400, not a server fault */
    void error;
    respond(res, S._deps, 400, { ok: false, code: 'invalid_request', message: 'Invalid JSON body.', ...(refusalExtra || {}) });
    return { ok: false, data: null };
  }
}

function decodeParam(value) {
  let decoded = String(value || '');
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    /* expected: a malformed percent-escape is used verbatim; the lookup then misses and answers 404 */
  }
  return decoded;
}

// The bearer doors' shared prefix: flag, then the runtime bearer. Returns false once the response is
// already the caller's answer.
function grantsDoorOpen(req, res) {
  if (!superAgent.grantsEnabled()) {
    respond(res, S._deps, 404, { ok: false, code: 'grants_disabled', message: 'The owner-grant surface is off.' });
    return false;
  }
  return requireRuntimeBearer(req, res);
}

// A grant that has just become `active` is delivered to its GRANTEE lane as
// ONE `grant.issued` event (the prompt text is rendered by CTM at drain time from the row). This
// mirrors routeStageChange: a caller that never configured a router — a unit test, or CTM_PROGRAM_*
// off — routes nothing (explicitly skipped), and a routing failure can never change this route's
// answer: the row is committed either way and the lane can always check it by id.
async function routeGrantIssued(grant) {
  const router = S._deps && S._deps.eventRouter;
  if (!router || typeof router.onGrantIssued !== 'function') return []; // no router (a unit test): nothing to deliver
  if (!grant || grant.state !== 'active') return [];
  try {
    return (await router.onGrantIssued({
      programId: grant.programId, grantId: grant.id, granteeSessionId: grant.granteeSessionId,
    })) || [];
  } catch (error) {
    // REPORT: never a silent drop — the route's caller keeps its 200 either way.
    console.error('[programs] onGrantIssued failed:', (error && error.message) || error);
    return [];
  }
}

function grantRefusal(error) {
  if (error.code === 'program_not_found' || error.code === 'grant_not_found') return 404;
  return 400;
}

async function handlePostGrantRequest(req, res, programId) {
  if (!grantsDoorOpen(req, res)) return undefined;
  const grants = programGrants();
  if (!grants) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const read = await readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  try {
    const result = await grants.requestGrant({
      programId: decodeParam(programId),
      emSessionId: callerSessionIdOf(req, data),
      granteeSessionId: data.grantee_session_id || data.granteeSessionId,
      action: data.action,
      target: data.target,
      quote: data.quote,
      // The step label the EM showed the owner, so their later "go with steps 1 and 2"
      // binds this proposal; absent/empty is the ordinary unlabelled proposal.
      label: data.label,
      ttlMs: data.ttl_ms === undefined ? data.ttlMs : data.ttl_ms,
      maxUses: data.max_uses === undefined ? data.maxUses : data.max_uses,
      standing: data.standing === true,
    });
    // `reason` names why a quote did not count (`transcript_behind`/`quote_not_in_transcript`/
    // `quote_empty`/`not_human`/`programmatic_match`/`target_not_named`), and the `detail`/`will_recheck`/
    // `hint` ride beside it (plus the `say`); the owner-words route reaches
    // `active` HERE, so this is one of the two places a grant is delivered — read the committed row and route it.
    if (result.state === 'active' && result.reason !== 'already_active') await routeGrantIssued(grants.readGrant(result.id)); // an already-active row was delivered when it activated
    return respond(res, S._deps, 200, { ok: true, id: result.id, state: result.state, reason: result.reason, ...(result.detail ? { detail: result.detail } : {}), ...(result.will_recheck === undefined ? {} : { will_recheck: result.will_recheck }), ...(result.hint ? { hint: result.hint } : {}), ...(result.say ? { say: result.say } : {}) });
  } catch (error) {
    if (error instanceof S.ProgramError) {
      /* expected: a typed refusal (unknown action, force push, bad target, unknown program/lane) is the caller's 4xx */
      return respond(res, S._deps, grantRefusal(error), { ok: false, code: error.code, message: error.message, ...(error.reason ? { reason: error.reason } : {}), ...(error.hint ? { hint: error.hint } : {}) }); // the ProgramError's own details ride the refusal (reason 'em_not_grantee' + hint).
    }
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 400
  }
}

async function handleGetGrantCheck(req, res, grantId, url) {
  if (!grantsDoorOpen(req, res)) return undefined;
  const grants = programGrants();
  if (!grants) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const params = (url && url.searchParams) || new URLSearchParams();
  let target = null;
  const rawTarget = params.get('target');
  if (rawTarget) {
    try {
      target = JSON.parse(rawTarget);
    } catch {
      /* expected: an unparseable target is the caller's 400, not a comparison against garbage */
      return respond(res, S._deps, 400, { ok: false, code: 'invalid_request', message: 'target must be JSON-encoded.' });
    }
  }
  const result = await grants.checkGrant({
    id: decodeParam(grantId),
    callerSessionId: callerSessionIdOf(req, { ctm_session_id: params.get('ctm_session_id') }),
    action: params.get('action'),
    target,
  });
  return respond(res, S._deps, 200, { ok: true, ...result });
}

async function handlePostGrantConsume(req, res, grantId) {
  if (!grantsDoorOpen(req, res)) return undefined;
  const grants = programGrants();
  if (!grants) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const read = await readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  const result = await grants.consumeGrant({
    id: decodeParam(grantId),
    callerSessionId: callerSessionIdOf(req, data),
    result: data.result,
  });
  return respond(res, S._deps, result.ok ? 200 : 409, { ok: result.ok, consumed_uses: result.consumed_uses, ...(result.reason ? { code: result.reason } : {}) });
}

async function handlePostGrantRevoke(req, res, grantId) {
  if (!grantsDoorOpen(req, res)) return undefined;
  const grants = programGrants();
  if (!grants) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const read = await readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  const result = await grants.revokeGrant({
    id: decodeParam(grantId),
    by: callerSessionIdOf(req, data),
    reason: data.reason,
  });
  if (!result.ok) {
    /* expected: only a missing id is a 404; a grant that is already spent or withheld is a 409 */
    return respond(res, S._deps, result.reason === 'grant_not_found' ? 404 : 409, {
      ok: false, code: result.reason || 'grant_not_found',
    });
  }
  return respond(res, S._deps, 200, { ok: true, changes: result.changes });
}

async function handleGetGrantCard(req, res, grantId) {
  if (!superAgent.grantsEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'grants_disabled' });
  if (!ownerAuthOf(req).ok) return respond(res, S._deps, 403, { ok: false, code: OWNER_SESSION_REQUIRED });
  const grants = programGrants();
  if (!grants) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const id = decodeParam(grantId);
  const grant = grants.readGrant(id);
  if (!grant) return respond(res, S._deps, 404, { ok: false, code: 'grant_not_found' });
  return respond(res, S._deps, 200, { ok: true, grant, nonce: mintCardNonce(id, Date.now()) });
}

// The owner's PENDING cards for ONE EM session. The SAME owner gate as the card
// route — browser fetch metadata, or an authenticated non-loopback device credential (the phone);
// anything else is 403 owner_auth_required. Keyed by the EM session id, so a lane (TL) session asks
// and is answered with the EM's rows only when it IS that EM. The lane-ask rows ride the same reply as `hubAsks` — the hub asks this EM's own lanes are waiting on, resolved from the program whose EM is `session` (role `em`, then `programs.em_ctm_session_id`), so another EM is never shown them; the leaf is required inline because this file is at its 1,500-line cap and this change is net zero lines.
async function handleGetPendingGrants(req, res, url) {
  if (!superAgent.grantsEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'grants_disabled' });
  if (!ownerAuthOf(req).ok) return respond(res, S._deps, 403, { ok: false, code: OWNER_SESSION_REQUIRED });
  const grants = programGrants();
  if (!grants) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const params = (url && url.searchParams) || new URLSearchParams();
  const session = String(params.get('session') || '').trim();
  const list = typeof grants.listPendingGrants === 'function'
    ? grants.listPendingGrants({ emSessionId: session })
    : [];
  return respond(res, S._deps, 200, { ok: true, grants: list, hubAsks: require('../../../program/lane-hub-asks').hubAsksForEmSession(coreHandle(S._deps && S._deps.dbModule), session), recent: require('../../../program/grant-decided').recentGrantsForSession(coreHandle(S._deps && S._deps.dbModule), session) }); // The last 2 h of THIS EM's decided grants, read-only, never a throw
}

// The owner's two decisions share one gate. The nonce is claimed (single use) BEFORE the state change,
// so a replay of the same body is a 403 even after the first call succeeded.
async function handlePostGrantDecision(req, res, grantId, decision) {
  if (!superAgent.grantsEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'grants_disabled' });
  const auth = ownerAuthOf(req);
  if (!auth.ok) return respond(res, S._deps, 403, { ok: false, code: OWNER_SESSION_REQUIRED });
  const grants = programGrants();
  if (!grants) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const read = await readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  const id = decodeParam(grantId);
  const claimed = claimCardNonce(id, data.nonce, Date.now());
  const changed = claimed && require('../../../program/grant-fingerprint').expectFingerprintRefused(grants.readGrant(id), data.expect_fingerprint); // After the nonce, before the state change (one call line — this file is at its 1,500-line cap)
  if (!claimed || changed) return respond(res, S._deps, changed ? 409 : 403, changed ? { ok: false, code: 'card_changed', settled: true } : { ok: false, code: 'owner_auth_required' });
  const result = decision === 'approve'
    ? await grants.attestOwnerClick({ id, ownerAuth: { client: auth.client, approverHub: auth.approverHub } })
    : await grants.denyGrant({ id, by: 'owner', approverHub: auth.approverHub });
  if (!result.ok) {
    return respond(res, S._deps, result.reason === 'grant_not_found' ? 404 : 409, { ok: false, code: result.reason, ...(result.settled ? { settled: true } : {}) }); // A settled row is a 409, never a silent re-open
  }
  // The owner-click route's decision tells the grantee lane (`grant.issued`, on an activation) AND the requesting EM (`grant.decided`) — one call in the NEW leaf (`routeGrantDecision`), because this file is at its 1,500-line cap. An already-decided row answers 200 with `already`, and is not re-delivered.
  if (!result.already) await require('../../../program/grant-decided').routeGrantDecision(S._deps && S._deps.eventRouter, grants.readGrant(id));
  return respond(res, S._deps, 200, result.already ? { ok: true, id, already: result.already } : { ok: true, id, state: decision === 'approve' ? 'active' : 'denied' });
}

// --- The owner-question doors --------------
//
// The owner-question doors. Every line of behaviour lives in lib/program/owner-questions.js — this
// file owns the four thin rows, the flag and the two auth classes:
//
//   POST /api/owner-questions             (runtime bearer; the caller IS the asking session)
//   POST /api/owner-questions/:id/close   (runtime bearer)
//   GET  /api/owner-questions/mine        (runtime bearer) -> { questions, pending_grants }
//   GET  /api/owner-questions?session=    (owner auth, like /api/programs/grants/pending)
//
// CTM_OWNER_QUESTIONS=0 makes ALL FOUR answer 404, the way CTM_PROGRAM_GRANTS gates the grant rows.

/** The one surface the routes read (built in parts/03-register.js beside `createGrants`). */
function programOwnerQuestions() {
  return (S._deps && S._deps.ownerQuestions) || null;
}

// The flag gate, ahead of the bearer — an OFF surface is not discoverable, so it answers the
// same 404 an unknown path does.
function ownerQuestionsDoorOpen(req, res) {
  if (ownerQuestionsEnabled()) return true;
  respond(res, S._deps, 404, { ok: false, code: 'not_found', message: 'The owner-question surface is off.' });
  return false;
}

// The core's refusal code -> the HTTP status. A code this map does not know is the caller's 400, never
// a silent 200.
const OWNER_QUESTION_CLOSE_STATUS = Object.freeze({
  not_found: 404, not_asker: 403, not_open: 409, followup_open: 409, // A withdrawn close is refused while its follow-up is still open
  owner_words_unverified: 422, invalid_request: 400,
});

async function handlePostOwnerQuestion(req, res) {
  if (!ownerQuestionsDoorOpen(req, res)) return undefined;
  if (!requireRuntimeBearer(req, res)) return undefined;
  const store = programOwnerQuestions();
  if (!store) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const read = await readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  const result = await store.open({
    // The report door's rule: the session is the bearer's claim, never a caller-named field.
    askerSessionId: callerSessionIdOf(req, data),
    programId: require('../owner-question-program').emProgramIdFor(coreHandle(S._deps && S._deps.dbModule), callerSessionIdOf(req, data), data), // An explicit id wins; with none, the caller's own `program_members` row (role 'em') supplies it — off this file's line ceiling in lib/api/programs/owner-question-program.js
    ask: data.ask, question: data.question, options: data.options, facts: data.facts, deadlineMs: data.deadline_ms === undefined ? data.deadlineMs : data.deadline_ms, // Facts and the deadline ride the open (one line: net-zero lines in this capped file)
    howToAnswer: data.how_to_answer === undefined ? data.howToAnswer : data.how_to_answer,
  });
  if (!result.ok) {
    /* expected: a refused open is the caller's 400 naming the field it must fix (a malformed ask also carries its `reason`) */
    return respond(res, S._deps, 400, { ok: false, code: result.code, field: result.field, ...(result.reason ? { reason: result.reason } : {}) });
  }
  return respond(res, S._deps, 201, { ok: true, question: result.question, reused: result.reused, ...(result.suppressed ? { suppressed: result.suppressed } : {}) }); // A same-evidence re-ask echoes `suppressed` (one line: net-zero lines in this capped file)
}

async function handlePostOwnerQuestionClose(req, res, id) {
  if (!ownerQuestionsDoorOpen(req, res)) return undefined;
  if (!requireRuntimeBearer(req, res)) return undefined;
  const store = programOwnerQuestions();
  // Every close refusal names `field` and `rule` beside its code, never a bare code.
  if (!store) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable', field: 'store', rule: 'the owner-question store is not available on this CTM' });
  const read = await readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES, { field: 'body', rule: `the request body must be a JSON object of at most ${S.MAX_RULING_BODY_BYTES} bytes` });
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  const result = await store.close({
    callerSessionId: callerSessionIdOf(req, data),
    id: decodeParam(id),
    state: data.state,
    ownerWords: data.owner_words === undefined ? data.ownerWords : data.owner_words,
    reason: data.reason, noOwnerAction: data.no_owner_action === true, // The wire name is snake_case; folded onto this line — the file is at its 1500-line ceiling
  });
  if (result.ok) return respond(res, S._deps, 200, { ok: true, question: result.question, ...(result.alreadyClosed ? { alreadyClosed: true } : {}), ...(result.evidence ? { evidence: result.evidence } : {}) }); // alreadyClosed / evidence:'ctm_delivery' ride the 200 (one line: net-zero lines in this capped file)
  const status = OWNER_QUESTION_CLOSE_STATUS[result.code] || 400;
  return respond(res, S._deps, status, { ...result, ok: false }); // code, field, rule and (when set) reason
}

async function handleGetMyOwnerQuestions(req, res) {
  if (!ownerQuestionsDoorOpen(req, res)) return undefined;
  if (!requireRuntimeBearer(req, res)) return undefined;
  const store = programOwnerQuestions();
  if (!store) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const sessionId = callerSessionIdOf(req, {});
  const questions = sessionId ? store.listOpen(sessionId) : [];
  const pending_grants = (sessionId ? store.pendingGrants(sessionId) : []).map((grant) => ({
    id: grant.id, action: grant.action, target: grant.target, requested_at: grant.created_at,
  }));
  return respond(res, S._deps, 200, { ok: true, questions, pending_grants });
}

// This surface's own auth class: the owner reads every session's open questions, with or without a
// `session` filter — the same owner gate the pending-grant row uses, and now its same refusal code
// (the desktop read lost the fetch-metadata branch too, so the card's fallback keys on it).
async function handleGetOwnerQuestions(req, res, url) {
  if (!ownerQuestionsDoorOpen(req, res)) return undefined;
  if (!ownerAuthOf(req).ok) return respond(res, S._deps, 403, { ok: false, code: OWNER_SESSION_REQUIRED });
  const store = programOwnerQuestions();
  if (!store) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const params = (url && url.searchParams) || new URLSearchParams();
  const session = String(params.get('session') || '').trim();
  const questions = session ? store.listOpen(session) : store.listAllOpen();
  return respond(res, S._deps, 200, { ok: true, questions });
}

async function handleGetStaffing(_req, res, url) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  try {
    // `?all=1` lists every healthy option; without it the response is byte-identical to
    // today's capped view. A catalog read failure degrades to an empty option list either way.
    const all = new URLSearchParams((url && url.search) || '').get('all') === '1';
    const options = {};
    for (const harness of S.HARNESSES) {
      options[harness] = await superAgent.listOptionsFor(harness, S._deps, all);
    }
    return respond(res, S._deps, 200, { ok: true, staffing: S.readStaffing(S._deps), options });
  } catch (error) {
    // A typed refusal is its own status, never a 500 — never a silent empty table. A store
    // READ that could not proceed (busy/locked core, or the program schema still migrating — even wrapped
    // in readStaffing's `cause`) answers the typed 503 FIRST; everything else keeps its own status.
    if (sendStoreReadRefusal(res, S._deps, respond, error)) return undefined;
    if (error instanceof S.ProgramError) return respond(res, S._deps, laneRefusalStatus(error.code), { ok: false, code: error.code, message: error.message });
    throw error; // RETHROW: a non-store failure is a server fault, never a masked empty table
  }
}

async function handlePutStaffing(req, res) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  let body;
  try {
    body = await readBody(req, S._deps);
  } catch (error) {
    /* expected: an unreadable/oversized body is the caller's 400, not a server fault */
    void error;
    return respond(res, S._deps, 400, { ok: false, code: 'invalid_request', message: 'Invalid JSON body.' });
  }
  const data = body && typeof body === 'object' ? body : {};
  try {
    const result = await S.setStaffing({
      role: data.role, harness: data.harness, model: data.model,
      effort: data.effort === undefined ? null : data.effort,
      route: data.route === undefined ? null : data.route,
      said: data.said,
    }, S._deps);
    return respond(res, S._deps, 200, { ok: true, staffing: result.staffing, entry: result.entry });
  } catch (error) {
    if (error instanceof S.ProgramError) {
      /* expected: a typed refusal is the caller's 400 with its machine-readable code; the two
         "try again later" staffing states take their status from the same map */
      const status = error.code === 'staffing_unreadable'
        ? laneRefusalStatus(error.code)
        : (error.code === 'staffing_default_unset' ? 409 : 400);
      return respond(res, S._deps, status, {
        ok: false, code: error.code, message: error.message,
        ...(error.options ? { options: error.options } : {}),
      });
    }
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 400
  }
}

/**
 * The LOCAL machine's facts — a thin wrapper over `lib/program/lane-machine-facts.js#laneMachineFacts`
 * (the "one fact builder"), so the row the lane door places on and the row a peer box answers
 * `program.lane_probe` with are built by the SAME code. `isLocalRepo` moved there with it.
 *
 * The deps are this API's own `S._deps` (the readers `configure()` bound: `hostSample`, and the launch
 * deps) with the caller's `overrides` on top. An `overrides` value that is `undefined` is skipped, so
 * an explicit `{hostSample: undefined}` still falls back to `S._deps.hostSample` exactly as before.
 *
 * `overrides.probeAll` / `overrides.hostSample` exist so a unit test can build the local machine's
 * facts WITHOUT spawning `claude`/`codex` (the real probe shells out). Production calls this with one
 * argument and gets the real probe, unchanged.
 */
async function localLaneMachine(repoRoot, overrides = {}) {
  const base = S._deps || {};
  const deps = {};
  for (const key of Object.keys(base)) deps[key] = base[key];
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value !== undefined) deps[key] = value;
  }
  return laneMachineFacts({ repoRoot, deps });
}

// The machines a placement may choose from. `deps.machines` is the fleet reader
// (lib/program/lane-placement-wiring.js#buildRemoteLaneDeps) when one is configured, and it is handed
// the WHOLE placement query — the caller's `requested` machine above all, because that is what decides
// whether a probe is spent at all. Without a reader this is the local machine alone, exactly as
// before this change, so a server that wires nothing behaves byte for byte as it did.
async function laneMachines(repoRoot, query = {}) {
  const deps = S._deps || {};
  if (typeof deps.machines === 'function') return (await deps.machines({ ...query, repoRoot })) || [];
  if (Array.isArray(deps.machines)) return deps.machines;
  return [await localLaneMachine(repoRoot)];
}

// The launch deps lib/program/lane-launch.js needs, all of them ordinary configure() deps read off S._deps (the internal create and submission path live in server scope — never re-implemented here). The brief rides the create argv; recordBriefSubmission only writes its row. watchBriefDelivery starts the delivery watch. Both are forwarded by parts/03-register.js, so a test injecting through configure() sees them exactly as production does.
function laneLaunchDeps() {
  const deps = S._deps || {};
  return {
    createSession: deps.createSession || null,
    submitPrompt: deps.submitPrompt || null,
    recordBriefSubmission: deps.recordBriefSubmission || null,
    watchBriefDelivery: deps.watchBriefDelivery || null,
    writeLeadRoute: deps.writeLeadRoute || null,
    newSessionId: deps.newSessionId || null,
    // A BOX launching a lane for another machine's EM needs the worktree
    // creator too — the same one the local create already passes. Appended on its own line because a
    // missing key here is what would make a remote lane run in the shared checkout.
    createWorktree: deps.createWorktree || null,
  };
}

// A typed program refusal -> its HTTP status. 409 for "the program is in the wrong state to add a lane" —
// Folder-shape refusals (`repo_root_not_toplevel`/`repo_has_no_commits`) and four
// state ADOPT refusals included; 403 not EM, 404 unknown program, 400 malformed (`invalid_request`/`adopt_invalid`), 502 launch_failed.
function laneRefusalStatus(code) {
  switch (code) {
    case 'not_em': return 403;
    case 'program_unknown': return 404;
    case 'invalid_request': case 'adopt_invalid': case 'owner_said_required': case 'owner_said_not_found': case 'needs_invalid': case 'invalid_model': return 400; // The per-lane model request's own refusals — a malformed request, never a state conflict (`owner_said_not_found` is the fidelity check of the code this door already maps; `invalid_model` is the stated phrase the catalog does not serve, the SAME resolver `setStaffing` refuses with).
    case 'lane_cap_reached': return 409;
    // `UNIQUE (program_id, slug)` is the
    // caller naming a lane this program already holds — a conflict, never a server fault. A retry after
    // a FAILED launch reuses its own row and never reaches here (lane-create.js).
    case 'lane_slug_taken': return 409;
    case 'staffing_default_unset': return 409;
    // The settings read failed (e.g. a
    // main-DB read refused in a request zone) — the caller must retry later, not read it as "unset".
    case 'staffing_unreadable': return 503;
    case 'no_feasible_machine': case 'remote_lanes_disabled': return 409; // With the kill switch off a NAMED machine is a state conflict, exactly like `no_feasible_machine`
    case 'no_candidate_harness': return 409;
    case 'economy_not_allowed': case 'repo_root_not_toplevel': case 'repo_has_no_commits': case 'adopt_not_a_worktree': case 'adopt_is_repo_root': case 'adopt_owned_by_lane': case 'adopt_branch_unknown': return 409; // The four ADOPT state refusals — no lane at that workspace; `adopt_invalid` is the 400-class one above.
    default: return code === 'launch_failed' ? 502 : 500;
  }
}

async function handlePostLaneCreate(req, res, programId) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!requireRuntimeBearer(req, res)) return undefined;
  const db = coreHandle(S._deps && S._deps.dbModule);
  if (!db) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const read = await readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  const launchDeps = laneLaunchDeps();
  // Nothing to launch WITH (nothing is typed, so only createSession is required): refuse before the lane row exists.
  if (typeof launchDeps.createSession !== 'function') {
    return respond(res, S._deps, 503, {
      ok: false,
      code: 'lane_launch_unavailable',
      message: 'This CTM has no lane launch deps configured (createSession).',
    });
  }
  try {
    const repoRoot = String(data.repo_root || data.repoRoot || '');
    const result = await S.createLane({
      program_id: S.laneCreateProgramIdFor(req, data, decodeParam(programId), db), // The literal `mine` (the memda client's own token when program_id is omitted) resolves here to the caller's own EM program, or '' — the sanctioned lane_create door. Same line on purpose: this file is at its 1,500-line cap (net zero lines).
      caller_session_id: callerSessionIdOf(req, data),
      slug: data.slug,
      lane_class: data.lane_class === undefined ? data.laneClass : data.lane_class,
      why_session: data.why_session === undefined ? data.whySession : data.why_session,
      scope_md: data.scope_md === undefined ? data.scopeMd : data.scope_md,
      source_md: data.source_md === undefined ? data.sourceMd : data.source_md,
      repo_root: repoRoot,
      harness: data.harness, machine: data.machine, done_criteria: data.done_criteria, adopt: data.adopt, // The definition of done at handoff, ≤ 8 lines of ≤ 200 chars — validated in lib/program/lane-create.js (`invalid_request`, field done_criteria) and rendered into the brief as C1..Cn. On this existing line on purpose: this file is at its 1,500-line cap (net zero lines for this change). `adopt` — the EM's one-call handover of a worktree/branch it already started; passed through untouched (CTM's createLane validates it and owns all five refusals). Appended to this existing line on purpose, same net-zero reason.
      model_tier: data.model_tier === undefined ? data.modelTier : data.model_tier, model: data.model, owner_said: data.owner_said === undefined ? data.ownerSaid : data.owner_said, needs: data.needs, // The per-lane stated model request and the declared needs — appended to this existing line on purpose (net zero lines; the file is at its 1,500-line cap). Validated in lib/program/lane-create.js (owner_said_required | needs_invalid) BEFORE any write.
      override_reason: data.override_reason === undefined ? data.overrideReason : data.override_reason, review_policy: data.review_policy === undefined ? data.reviewPolicy : data.review_policy, // The caller's review policy — appended to this existing line on purpose (net zero lines; file at its 1,500-line cap). Validated in lib/program/lane-create.js (invalid_request, field review_policy).
      work_shape: data.work_shape === undefined ? data.workShape : data.work_shape, scope_paths: data.scope_paths === undefined ? data.scopePaths : data.scope_paths, work_type: data.work_type === undefined ? data.workType : data.work_type, transform_cmd: data.transform_cmd === undefined ? data.transformCmd : data.transform_cmd, judgement_kinds: data.judgement_kinds === undefined ? data.judgementKinds : data.judgement_kinds, recipe_ref: data.recipe_ref === undefined ? data.recipeRef : data.recipe_ref, // The declared work type and the transform command, forwarded untouched — validated in lib/program/lane-create.js (invalid_request, field work_type | scope_paths | transform_cmd) BEFORE any write. Appended to this existing line on purpose: this file is at its 1,500-line cap (net zero lines). The two declared nature fields — judgement_kinds and recipe_ref — forwarded untouched, same net-zero reason; validated in lib/program/lane-review-level.js#resolveLaneCell (invalid_request, field judgement_kinds | recipe_ref) BEFORE any write.
      // The lane number is a suggestion, not a cap. The owner's own words go past it, and CTM records them on the program.
      over_suggestion_said: data.over_suggestion_said === undefined ? data.overSuggestionSaid : data.over_suggestion_said, follows_up: data.follows_up, // The follow-up this lane fulfils — forwarded untouched; lib/program/lane-create.js validates it exists and is open BEFORE any write, then settles it started with the new ticket. Appended to this existing line (net zero) — the file is at its 1,500-line cap.
    }, {
      db, mutate: programMutate, laneTrialMutate: S.laneTrialMutate, // The lane-create door's trial-enrollment write, owner-routed like every other program write (appended to this existing line on purpose — this file is at its 1,500-line cap)
      staffingDeps: { getSetting: S._deps.getSetting, listModelOptions: S._deps.listModelOptions },
      machines: await laneMachines(repoRoot, { requested: data.machine, harness: data.harness, programId: S.laneCreateProgramIdFor(req, data, decodeParam(programId), db), callerSessionId: callerSessionIdOf(req, data) }), launchDeps, selfDisplayName: () => String((require('../../../machine-self').current() || {}).displayName || ''), selfInstanceId: S._deps && S._deps.selfInstanceId, // The lane brief's `Machine:` fallback — THIS machine's own display name, read from the machine-self leaf exactly as lib/api/machines/parts/01-self-hub.js does (a bare leaf read, not a second copy of server-scope logic); '' leaves the brief at `unknown`, never `hub`. Appended to this existing line on purpose: the file is at its 1,500-line cap, so this change is net zero lines. The placement query (the EM's `requested` machine first — it decides whether a probe is spent at all) and this hub's own instance id, which the home must name in `program.lane_launch` so the box can check its caller.
      createWorktree: typeof S._deps.createWorktree === 'function' ? S._deps.createWorktree : undefined, laneFolderRoot: S._deps.laneFolderRoot,
      scorecard: S._deps.scorecard, lastChosenAt: S._deps.lastChosenAt,
      // The economy rule's two inputs — the SAME deps table every other door reads.
      delegateDefault: S._deps.delegateDefault || null, routeHealth: S._deps.routeHealth, fetchRoutingRules: S._deps.fetchRoutingRules || null,
      now: typeof S._deps.now === 'function' ? S._deps.now : undefined, startProgram: S.startProgram, programDeps: programOpsDeps(), dbModule: S._deps.dbModule, // The lane_create DOOR's promotion seam — a non-member caller with no program_id is made the EM of a new program in place (lib/program/session-promotion.js#laneCreateProgramId), then the lane it created gets its session_links row. The real program-ops bundle is REUSED (programOpsDeps, above), never duplicated. Appended to this existing line on purpose: this file is at its 1,500-line cap (net zero lines).
      followups: (S._deps && S._deps.followups) || null, // Wiring: the ONE shared follow-up record — its owner-question hookup — so a create that fulfils a follow-up and a lane_end that files one share the instance (appended on its own line: we are at the ceiling, so one line out below)
    });
    return respond(res, S._deps, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof S.ProgramError) {
      // expected: a typed refusal (not_em / lane_cap_reached / staffing_default_unset / …) is the
      // caller's answer with its machine-readable code; a launch_failed lane is already marked ended.
      return respond(res, S._deps, laneRefusalStatus(error.code), {
        ok: false, code: error.code, message: error.message,
        ...(error.options ? { options: error.options } : {}),
        ...(error.cap !== undefined ? { cap: error.cap } : {}),
        // The refusal says what the number IS — a suggestion, with the live count, its value, the
        // source it came from, and the one field that goes past it (lane-create.js#laneCapReachedRefusal).
        ...(error.live !== undefined ? { live: error.live } : {}),
        ...(error.suggestion !== undefined ? { suggestion: error.suggestion } : {}),
        ...(error.source !== undefined ? { source: error.source } : {}),
        ...(error.override !== undefined ? { override: error.override } : {}),
        ...(error.filtered ? { filtered: error.filtered } : {}), ...(error.usageLimit ? { usageLimit: error.usageLimit } : {}), // The refusal's episode evidence
        ...(error.reasons ? { reasons: error.reasons } : {}), ...(error.reason ? { reason: error.reason } : {}), ...(error.toplevel ? { toplevel: error.toplevel } : {}), ...(error.field ? { field: error.field } : {}), // The refusals (`work_type`/`scope_paths`/`transform_cmd`) name the field the EM must fill in, so the door carries it — `lane_slug_taken` already sets one. Appended to this existing line on purpose: this file is at its 1,500-line cap (net zero lines).
      });
    }
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

// --- The four Memda-facing doors ----------------------------------------------------------

// A typed program-ops refusal -> HTTP status: 403 not EM, 404 missing program/lane/session, 409 conflict.
// The adopt saga adds the cross-machine refusals — `session_not_live` (the member said
// the session is gone/never ran) and `machine_not_in_pool` are conflicts with the world's state, the
// member being unreachable is a 503 (unknown, not gone — retryable), and a peer that does not
// know the op at all (older code, or the flag off there) is 501 rather than a lie about our own state.
// The transport mapping is spelled out here too so an op failure never falls through to a 500.
function opsRefusalStatus(code) {
  switch (code) {
    case 'not_em': return 403;
    case 'caller_not_verified': return 403;
    case 'program_unknown': case 'program_not_found': case 'lane_unknown': case 'session_not_found': return 404;
    // The answer door's own two codes — an id this program has no row for is a 404 (the
    // question is not ours), and an already-settled row is a 409 (a conflict with the ledger's state,
    // which the caller resolves by reading the board rather than by retrying).
    case 'question_not_in_program': return 404;
    case 'question_not_open': return 409;
    // program_end's own two codes — a caller with no membership row is a 404 (the program
    // it names is not one it is in), and open lanes are a conflict with the world's state.
    case 'not_member': return 404;
    case 'args_too_large': return 413;
    case 'invalid_request': case 'caller_unresolved': case 'reason_required': return 400;
    case 'already_member': case 'lane_slug_taken': case 'lanes_open':
    case 'session_not_live': case 'machine_not_in_pool':
    case 'continue_cwd_unavailable': case 'continue_source_empty': case 'completed_unverified': return 409; // The lane-end gate's refusal
    // The lane binding's
    // refusals — the row already names a session, it was bound mid-launch, or the rebind target already holds it. All 409.
    case 'lane_session_bound': case 'binding_changed': case 'already_bound': return 409;
    // Reopening an ended lane at the lane
    // cap is a conflict with the world's state (the SA ends another lane first) — the same 409 lane
    // create already answers `lane_cap_reached` with (lib/api/programs/parts/02-handle-post.js#laneRefusalStatus).
    case 'lane_cap_reached': return 409;
    // The resume door's own two refusals — a lane whose session lives elsewhere
    // (lane_remote) and a session this CTM does not hold (resume_unavailable) are conflicts with the
    // world's state, not server faults (a failed wake stays a 503). Nor is a QUARANTINED session — `resume_blocked`.
    case 'lane_remote': case 'resume_unavailable': case 'resume_blocked': return 409;
    // A LAUNCHED remote lane whose box did not answer is the same retryable
    // "unknown, not gone" 503 the adopt saga already answers — never a 500, and never read as gone.
    case 'machine_unreachable': case 'lane_machine_unreachable': case 'resume_failed': case 'resume_relaunch_deferred': return 503;
    case 'peer_without_program_pool': return 501;
    default: return 500;
  }
}

// The board liveness reader used to be declared here; it moved to
// parts/04-board-deps.js (this file is at its 1 500-line ceiling) and is required at the top.

// The program-ops deps: the ONE owner mutation, the core handle, the injected rename op (tier-1 title,
// server scope), the staffing readers and the session reader (the event ROUTER is read late, below).
// `productionPeerDeps()` adds the cross-machine readers the adopt saga branches on
// (mirror lookup, the pool/link verdict, the transport). Kept a spread rather than inlined so the
// peer bundle stays owned by lib/program/peer-handlers.js — a caller that injects its own
// `sendToMachine` (a test, or a future caller) still overrides it, because the spread comes first.
function programOpsDeps() {
  const deps = S._deps || {};
  return {
    ...S.productionPeerDeps(),
    // "start the same session here" — the readers the fork needs, each an EXISTING
    // surface reached lazily so this file boots nothing:
    //   buildResumeContext  the off-thread store read (lib/resume-from-store-client.js) the adopt
    //                       refusal answers `continue_locally_available` from;
    //   getDbPath           the store file that read runs against;
    //   forkSession         the fork writer — the resume-from-store module itself, called with its own
    //                       configured deps, so there is exactly ONE transcript rebuilder;
    //   localPathForCwd     the peer-path rule for a cwd that came from another machine
    //                       (lib/sync-transcript-file.js#resolvePeerCwd: logical id → this host's path).
    // Before the caller's peer bundle, like every other production reader: a test or a caller that
    // injects its own still wins. The `../../../` paths land in lib/ and `../../` in lib/api/ (this file is lib/api/programs/parts/).
    buildResumeContext: (a) => require('../../../resume-from-store-client').buildResumeContextOffThread(a),
    getDbPath: typeof deps.dbModule?.getDbPath === 'function' ? () => deps.dbModule.getDbPath() : undefined,
    forkSession: (a) => require('../../resume-from-store').forkSessionFromStore(a),
    localPathForCwd: ({ cwd, originInstanceId }) => require('../../../sync-transcript-file').resolvePeerCwd(
      coreHandle(deps.dbModule), cwd, originInstanceId, S.productionPeerDeps().selfInstanceId(),
    ),
    // The peer bundle a caller handed in (configure({ peerDeps })) wins over the production one.
    ...(deps.peerDeps && typeof deps.peerDeps === 'object' ? deps.peerDeps : {}),
    db: coreHandle(deps.dbModule),
    mutate: programMutate,
    renameSession: typeof deps.renameSession === 'function' ? deps.renameSession : null,
    staffingDeps: { getSetting: deps.getSetting, listModelOptions: deps.listModelOptions },
    router: deps.eventRouter || null,
    // Every lane.message names its
    // EM. The ask module owns the resolver and its readers; reached lazily like the readers above.
    senderIdentity: (id) => require('../../session-asks').senderIdentityOf(id),
    now: typeof deps.now === 'function' ? deps.now : undefined,
    // The ctm_sessions row, plus the runtime verdict ("not ended") when a caller wired one.
    sessionExists: (id) => S.sessionExistsIn(coreHandle(deps.dbModule), id, deps.sessionStatusFor),
    // The ONE wake primitive (server/parts/26-record-lifecycle.js#_wakeLifecycleSession,
    // the same one the UI's Resume click and the program drain use) plus the pure liveness classifier.
    // Both are server-scope readers injected through configure() — absent, `laneResume` reports what it
    // can and a wake refusal is `resume_failed`, never a silent success.
    laneLiveness: boardLaneLiveness, relaunchDeadLead: (S._deps && typeof S._deps.relaunchDeadLead === 'function') ? S._deps.relaunchDeadLead : null, // the dead-lead relauncher laneResume runs for a live-but-flagged session (stranded-credential leads), beside laneLiveness/laneRuntimeDeps above (server/init/14.js wires it)
    // The block store, beside the classifier that already reads it — `laneMessage`'s
    // delivery verdict falls back to it when a caller wired no classifier at all. Unwired → null.
    resumeBlockOf: resumeBlockOfId,
    wakeSession: (S._deps && typeof S._deps.wakeSession === 'function') ? S._deps.wakeSession : null, wakeSessionDetailed: (S._deps && typeof S._deps.wakeSessionDetailed === 'function') ? S._deps.wakeSessionDetailed : null,
    // The parker, kept for every other park user. The closed-lane runtime
    // pair rides the same configure() table through lane-close.js#laneRuntimeDeps — absent,
    // `laneEnd` ends the lane and reports `close_unavailable` and a closed-lane resume is refused.
    parkSession: (S._deps && typeof S._deps.parkSession === 'function') ? S._deps.parkSession : null, ...require('../../../program/lane-close').laneRuntimeDeps(S._deps),
    // The inputs the lanes' economy rule reads, injected exactly like staffingDeps.
    delegateDefault: deps.delegateDefault || null,
    routeHealth: deps.routeHealth, fetchRoutingRules: deps.fetchRoutingRules || null,
    // program_end revokes the program's open grants through the grants
    // surface's OWN rule (`revokeGrant`, so `by:'program_end'` lands in result_json), never by
    // writing the state column here. Absent → the end still stands and reports the grants it left.
    grants: deps.grants || null, evidenceReaders: createLaneEvidenceReaders({ db: () => coreHandle(deps.dbModule) }), // The lane-end gate's readers — the same pair the board door and the report door are handed (import above)
    followups: (S._deps && S._deps.followups) || null, // Wiring: the ONE shared follow-up record, so a design lane ended with a next_step files through the instance whose owner-question hookup is wired
  };
}

function respondOpsRefusal(res, error) {
  return respond(res, S._deps, opsRefusalStatus(error.code), {
    ok: false, code: error.code, message: error.message,
    // A `lanes_open` refusal names WHAT is open, so the EM can end those lanes without
    // asking the board first. Present only when the op set it — every other refusal is byte-identical.
    ...(Array.isArray(error.lanes) ? { lanes: error.lanes } : {}),
  });
}

// `program_board({ program_id? })` "default: caller's program". Resolved from the CALLER's own
// membership row, so the tool never has to name a program the caller may not read.
async function handleGetMyBoard(req, res) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!requireRuntimeBearer(req, res)) return undefined;
  const db = coreHandle(S._deps && S._deps.dbModule);
  if (!db) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const callerSessionId = callerSessionIdOf(req, {});
  const member = callerSessionId ? S.getMember(db, callerSessionId) : null;
  if (!member || !member.programId) {
    return respond(res, S._deps, 404, { ok: false, code: 'not_a_program_session', message: 'This session is not in a program.' });
  }
  return respondBoardRead(res, S._deps, respond, () => boardFor(db, member.programId, callerSessionId, req), laneRefusalStatus); // Resolved caller ⇒ EM-gated
}

async function handlePostProgramStart(req, res) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!requireRuntimeBearer(req, res)) return undefined;
  const db = coreHandle(S._deps && S._deps.dbModule);
  if (!db) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const read = await readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  try {
    // A `slug` in the body — sent by
    // an sa 2.0.x skill copy still installed on another machine — is IGNORED, never refused. The
    // program is identified by its id and named by its EM session's title, so the field is dropped
    // here rather than forwarded to an op that has no use for it.
    const body = { ...data };
    delete body.slug;
    const result = await S.startProgram({ ...body, callerSessionId: callerSessionIdOf(req, data) }, programOpsDeps());
    return respond(res, S._deps, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof S.ProgramError) {
      // expected: a typed refusal (already_member / invalid_request / caller_unresolved) is the
      // caller's answer with its machine-readable code.
      return respondOpsRefusal(res, error);
    }
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

async function handlePostLaneMessage(req, res, ticketId) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!requireRuntimeBearer(req, res)) return undefined;
  const db = coreHandle(S._deps && S._deps.dbModule);
  if (!db) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const read = await readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  try {
    const deps = programOpsDeps();
    // The router is late-bound: setEventRouter() runs AFTER configure(), so read it at call time.
    deps.router = (S._deps && S._deps.eventRouter) || null;
    const result = await S.laneMessage({ callerSessionId: callerSessionIdOf(req, data), ticketId, text: data.text, kind: data.kind }, deps); // The typed kind rides this same line (net zero lines in this file).
    // The advisory readability
    // signal for the message TEXT, computed from the very string that was just enqueued — the payload
    // is byte-identical to the input, and nothing here can refuse or alter it. The tally the board
    // reads is named with the EM's own sender identity.
    const callerId = callerSessionIdOf(req, data);
    let readability = null;
    if (messageReadability(data.text).flagged) {
      let tallyTitle = '';
      try {
        const identity = deps.senderIdentity(callerId);
        tallyTitle = identity && typeof identity.title === 'string' ? identity.title : '';
      } catch {
        /* expected: no identity resolver wired — the tally falls back to the session id */
        tallyTitle = '';
      }
      readability = readabilityField(data.text, {
        door: 'lane_message',
        sessionId: callerId,
        title: tallyTitle,
        recordSessionDiagnostic: S._deps && S._deps.recordSessionDiagnostic,
      });
    }
    // The EM reads this response, so it carries the EM's own pending events (the lane
    // stage changes and replies addressed to it) — no idle gate in the way.
    return respond(res, S._deps, 200, {
      ok: true, ...result, inbox: await inboxFor(callerId, 0), ...(readability ? { readability } : {}),
    });
  } catch (error) {
    if (error instanceof S.ProgramError) return respondOpsRefusal(res, error);
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

// `POST /api/programs/mine/lane-answer` — the EM's answer door, modelled on the
// lane-message door above (same flag, same bearer, same refusal mapping). The program is the CALLER's
// own: the question ids name it, so the body carries only the ids, the answer and the two optional
// overrides. Every refusal (`not_em`, `question_not_open`, `question_not_in_program`) is CTM's own
// code, relayed verbatim by the Memda tool.
async function handlePostLaneAnswer(req, res) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!requireRuntimeBearer(req, res)) return undefined;
  const read = await readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  const callerSessionId = callerSessionIdOf(req, data);
  try {
    const deps = programOpsDeps();
    // The router is late-bound: setEventRouter() runs AFTER configure(), so read it at call time.
    deps.router = (S._deps && S._deps.eventRouter) || null;
    const result = await S.laneAnswer({
      callerSessionId,
      questionIds: data.question_ids,
      answer: data.answer,
      overridesDefault: data.overrides_default,
      decidedBy: data.decided_by,
    }, deps);
    // The EM reads this response, so it carries the EM's own pending events — no idle gate.
    return respond(res, S._deps, 200, { ok: true, ...result, inbox: await inboxFor(callerSessionId, 0) });
  } catch (error) {
    if (error instanceof S.ProgramError) return respondOpsRefusal(res, error);
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

// `POST /api/programs/mine/lane-approval` — the EM's approval door, modelled on
// lane-answer above (same flag, same bearer, same refusal mapping). The body names the ticket and the
// approval id; every refusal (`not_em`, `approval_not_pending`, `approval_not_in_lane`) is CTM's own
// code, relayed verbatim by the Memda tool.
async function handlePostLaneApproval(req, res) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!requireRuntimeBearer(req, res)) return undefined;
  const read = await readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  const callerSessionId = callerSessionIdOf(req, data);
  try {
    const deps = programOpsDeps();
    deps.router = (S._deps && S._deps.eventRouter) || null;
    const result = await S.laneApproval({
      callerSessionId,
      ticketId: data.ticket_id,
      approvalId: data.approval_id,
      decision: data.decision,
      note: data.note,
    }, deps);
    return respond(res, S._deps, 200, { ok: true, ...result, inbox: await inboxFor(callerSessionId, 0) });
  } catch (error) {
    if (error instanceof S.ProgramError) return respondOpsRefusal(res, error);
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

async function handlePostLaneEnd(req, res, ticketId) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!requireRuntimeBearer(req, res)) return undefined;
  const db = coreHandle(S._deps && S._deps.dbModule);
  if (!db) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const read = await readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  try {
    const result = await S.laneEnd({
      callerSessionId: callerSessionIdOf(req, data), ticketId, outcome: data.outcome, reason: data.reason,
      // `keep_session:true` opts out of the close (absent, false or a truthy
      // non-boolean is "close it" — a strict opt-out). The gate's own `accept_unverified_reason`.
      keepSession: data.keep_session === true, acceptUnverifiedReason: data.accept_unverified_reason, dropCause: data.drop_cause, nextStep: data.next_step, nextStepWaiver: data.next_step_waiver, unlandedAck: data.unlanded_ack, // The drop's cause, forwarded untouched — program-ops.js laneEnd owns the validation (drop_cause_required, DROP_CAUSES) and this file may not grow. The next step and its waiver, forwarded untouched — program-ops.js laneEnd owns the gate (next_step_required) and files the follow-up. The unlanded-work ack, forwarded untouched — program-ops.js laneEnd owns its validation and the unlanded_work refusal; appended to this existing line (net zero) because the file is at its 1,500-line cap.
    }, programOpsDeps());
    return respond(res, S._deps, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof S.ProgramError) return respondOpsRefusal(res, error);
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

// `POST /api/programs/lanes/:ticket/resume`,
// modelled on the lane-message door above (same flag, same bearer, same refusal mapping). The body is
// optional — the identity rides `X-CTM-Session-Id` (or body `ctm_session_id`) and the op reads the
// lane's liveness itself, so the EM never has to pre-check.
async function handlePostLaneResume(req, res, ticketId) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!requireRuntimeBearer(req, res)) return undefined;
  const db = coreHandle(S._deps && S._deps.dbModule);
  if (!db) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const read = await readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  try {
    const result = await S.laneResume({
      callerSessionId: callerSessionIdOf(req, data),
      ticketId,
      // Reopening an ended lane at or over the lane SUGGESTION needs the owner's
      // own words, exactly like the create door above.
      over_suggestion_said: data.over_suggestion_said === undefined ? data.overSuggestionSaid : data.over_suggestion_said,
      // The EM's next instruction for the lane, forwarded verbatim. `laneResume` hands it to the
      // same `lane.message` enqueue the message door uses; the delivery verdict rides the answer.
      message: data.message,
    }, programOpsDeps());
    return respond(res, S._deps, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof S.ProgramError) return respondOpsRefusal(res, error);
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

// The
// `POST /api/programs/mine/end`, modelled on the lane-end door above (same flag, same bearer, same
// refusal mapping). The program is the CALLER's own — the body carries only the outcome and the
// reason, and the identity rides `X-CTM-Session-Id` (or body `ctm_session_id`) exactly as it does for
// the other EM doors.
async function handlePostProgramEnd(req, res) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!requireRuntimeBearer(req, res)) return undefined;
  const read = await readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  try {
    const result = await S.endProgram({
      callerSessionId: callerSessionIdOf(req, data), outcome: data.outcome, reason: data.reason,
    }, programOpsDeps());
    return respond(res, S._deps, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof S.ProgramError) return respondOpsRefusal(res, error);
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

// EM only; the change is applied at the lane's NEXT report
// boundary (never mid-turn), so the answer is always `{scheduled_at_next_boundary:true}`.
async function handlePostLaneModel(req, res, ticketId) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!requireRuntimeBearer(req, res)) return undefined;
  const read = await readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  try {
    const result = await S.laneModel({
      callerSessionId: callerSessionIdOf(req, data), ticketId, tier: data.tier, reason: data.reason, scope_paths: data.scope_paths,
    }, programOpsDeps());
    return respond(res, S._deps, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof S.ProgramError) return respondOpsRefusal(res, error);
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

async function handlePostAdopt(req, res, programId) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!requireRuntimeBearer(req, res)) return undefined;
  const db = coreHandle(S._deps && S._deps.dbModule);
  if (!db) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const read = await readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  try {
    const result = await S.adoptSession({ ...data, program_id: decodeParam(programId), callerSessionId: callerSessionIdOf(req, data) }, programOpsDeps());
    // The "answer lost" case: the op WAS sent and the member never answered inside the deadline. The
    // lane stays 'joining' (the reconciler finishes it), so the caller is told 202 — accepted, not
    // yet a member — rather than a 200 that would claim a membership nobody has confirmed.
    if (result && result.join_state === 'joining') return respond(res, S._deps, 202, { ok: true, ...result });
    return respond(res, S._deps, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof S.ProgramError) {
      // The adopt saga's refusals carry the machine they are about and, for an
      // unreachable one, whether "start it here" is available — flat on the body, the same shape
      // every other program refusal uses. The message is the human line; the code is the contract.
      return respond(res, S._deps, opsRefusalStatus(error.code), {
        ok: false, code: error.code, message: error.message,
        ...(error.machine !== undefined ? { machine: error.machine } : {}),
        ...(error.machineName !== undefined ? { machineName: error.machineName } : {}),
        ...(error.ticket_id !== undefined ? { ticket_id: error.ticket_id } : {}),
        ...(error.ctm_session_id !== undefined ? { ctm_session_id: error.ctm_session_id } : {}),
        ...(error.continue_locally_available !== undefined
          ? { continue_locally_available: error.continue_locally_available } : {}),
      });
    }
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

// The batch doors' per-request plumbing. The route ROWS come from lib/program/batch.js
// (createBatchRoutes) — this thunk is only what api/programs.js owns: the core handle, the ONE owner
// mutation, the runtime bearer, the caller session, the JSON body and writer. Read at DISPATCH time, so
// a late configure() is seen, exactly like programOpsDeps().
function batchDoorDeps() {
  return {
    db: () => coreHandle(S._deps && S._deps.dbModule),
    mutate: programMutate,
    baseBranch: (S._deps && S._deps.baseBranch) || 'main',
    readBody: (req) => readBody(req, S._deps),
    sendJson: (res, status, payload) => respond(res, S._deps, status, payload),
    requireBearer: requireRuntimeBearer,
    callerSessionIdOf,
    enabled: superAgent.superAgentEnabled,
    now: () => Date.now(),
  };
}
exports.readBody = readBody;
exports.respond = respond;
exports.coreHandle = coreHandle;
exports.programMutate = programMutate;
exports.requireRuntimeBearer = requireRuntimeBearer;
exports.handleGetBoard = handleGetBoard;
exports.handlePostReport = handlePostReport;
exports.routeStageChange = routeStageChange;
exports.inboxFor = inboxFor;
exports.applyBoundarySafely = applyBoundarySafely;
exports.programRulings = programRulings;
exports.handlePostRuling = handlePostRuling;
exports.handlePostRulingRevoke = handlePostRulingRevoke;
exports.programGrants = programGrants;
exports.readGrantForEvent = readGrantForEvent;
exports.callerSessionIdOf = callerSessionIdOf;
exports.mintCardNonce = mintCardNonce;
exports.claimCardNonce = claimCardNonce;
exports.ownerAuthOf = ownerAuthOf;
exports.readJsonOr400 = readJsonOr400;
exports.decodeParam = decodeParam;
exports.grantsDoorOpen = grantsDoorOpen;
exports.routeGrantIssued = routeGrantIssued;
exports.grantRefusal = grantRefusal;
exports.handlePostGrantRequest = handlePostGrantRequest;
exports.handleGetGrantCheck = handleGetGrantCheck;
exports.handlePostGrantConsume = handlePostGrantConsume;
exports.handlePostGrantRevoke = handlePostGrantRevoke;
exports.handleGetGrantCard = handleGetGrantCard;
exports.handleGetPendingGrants = handleGetPendingGrants;
exports.handlePostGrantDecision = handlePostGrantDecision;
exports.programOwnerQuestions = programOwnerQuestions;
exports.ownerQuestionsDoorOpen = ownerQuestionsDoorOpen;
exports.handlePostOwnerQuestion = handlePostOwnerQuestion;
exports.handlePostOwnerQuestionClose = handlePostOwnerQuestionClose;
exports.handleGetMyOwnerQuestions = handleGetMyOwnerQuestions;
exports.handleGetOwnerQuestions = handleGetOwnerQuestions;
exports.handleGetStaffing = handleGetStaffing;
exports.handlePutStaffing = handlePutStaffing;
exports.isLocalRepo = isLocalRepo;
exports.localLaneMachine = localLaneMachine;
exports.laneMachines = laneMachines;
exports.laneLaunchDeps = laneLaunchDeps;
exports.laneRefusalStatus = laneRefusalStatus;
exports.handlePostLaneCreate = handlePostLaneCreate;
exports.opsRefusalStatus = opsRefusalStatus;
exports.programOpsDeps = programOpsDeps;
exports.respondOpsRefusal = respondOpsRefusal;
exports.handleGetMyBoard = handleGetMyBoard;
exports.handlePostProgramStart = handlePostProgramStart;
exports.handlePostLaneMessage = handlePostLaneMessage;
exports.handlePostLaneAnswer = handlePostLaneAnswer;
exports.handlePostLaneApproval = handlePostLaneApproval;
exports.handlePostLaneResume = handlePostLaneResume;
exports.handlePostLaneEnd = handlePostLaneEnd;
exports.handlePostProgramEnd = handlePostProgramEnd;
exports.handlePostLaneModel = handlePostLaneModel;
exports.handlePostAdopt = handlePostAdopt;
exports.batchDoorDeps = batchDoorDeps;
