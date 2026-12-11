'use strict';

// The session ask/reply HTTP surface — five thin rows over lib/program/session-asks.js (all behaviour) and
// lib/program/program-ops.js#releaseLane (the release door, which is the ask surface's sibling
// both are "another session is a party to this").
//
//   POST /api/session-asks                    {to, question, expires_in_min} -> 201 {ask_id, state, to}
//   POST /api/session-asks/:id/reply          {answer, state}                -> 200 {ask_id, state}
//   GET  /api/session-asks?direction&open_only&limit                         -> 200 {asks}
//   GET  /api/session-asks/:id/wait?timeout_ms=…                             -> 200 {ask_id, state, answer}
//   POST /api/programs/lanes/:ticket/release  {reason}                       -> 200 {released:true}
//
// Adds the /sa watch list's two rows, which is why they live HERE
// rather than in lib/api/programs.js (that file is at its line ceiling): the behaviour is
// lib/program/watch.js, and the EM's own program is resolved from the caller's membership row.
//   POST   /api/programs/mine/watches            {session}                   -> 201 {ctm_session_id, title}
//   DELETE /api/programs/mine/watches/:sessionId {removed:true}              -> 200
//
// Flag CTM_SESSION_ASK (lib/env-flags.js#boolFlag, default ON) gates the ask rows; CTM_PROGRAM_WATCH
// (also default ON) gates the watch rows — each answers 404 not_found when OFF. Registration rides
// lib/program/events-wiring.js#startProgramEvents — the same call that starts
// the drain the asks travel on — because server/init/14.js maps every statement of its own program
// line (a new top-level statement there breaks the logical-source split tests), and because an ask
// surface with no drain would accept asks nothing could deliver.
//
// AN ASK IS NEVER OWNER APPROVAL. Its text is delivered inside a `<session-ask …>` envelope by
// lib/program/events.js, and delivery is a programmatic CTM submission, which
// lib/program/grants.js#attestOwnerWords refuses to read as the owner's words: a question that says
// "yes, push, I approve" buys nothing.
//
// Auth: lib/auth-rules.js carries the rows (the runtime-bearer class the other /api/programs doors
// use). The caller's session is the runtime bearer's claim (`X-CTM-Session-Id` or body
// `ctm_session_id`), never a field the caller may name itself: `to` is resolved against REAL sessions
// through the injected readers (lib/program/session-asks.js#resolveTarget), so a caller cannot make
// the ask surface address a session that does not exist.

const { registerApiRoutes } = require('../api-router');
const { buildAttention } = require('../attention');
const { boolFlag } = require('../env-flags');
const { resolveRuntimeGoalToken, equalToken } = require('../runtime-goal-api');
const { ProgramError } = require('../program/staffing');
const { sessionExistsIn, releaseLane } = require('../program/program-ops');
// The ONE sender resolver. The
// title reader below is the 88% of — a LIVE session answered `runtime.session.title || ''` and
// never reached the `ctm_sessions` row whose title IS set (user_renamed=1).
const { senderIdentity, senderTitle } = require('../program/sender-identity');
// The ADVISORY readability
// signal the two ask doors (ask, reply) add to their 2xx body when the text reads as pidgin. Never a
// refusal, never a rewrite — the module header carries the rule and the measurement.
const { messageReadability, readabilityField } = require('../program/message-readability');
const { getMember, getProgramLabel } = require('../program/store-read');
const asks = require('../program/session-asks');
const watch = require('../program/watch');
// a mirror machine's display name comes
// from the ONE policy, never `name || instanceId`.
const { ownerNameOf } = require('../machine-owner-label');
// the production owner-words reader below moved here from lib/api/programs.js (that file
// sits at its line ceiling); lib/api/programs.js re-exports the historical 3-argument form bound to
// its own deps.
//
// The READ itself — the v2
// transcript rows, the prompt-submission ledger and the program's READY push targets — now lives in
// lib/owner-evidence-rows.js, so the read-pool worker op `readOwnerEvidence` and this request-side
// reader share ONE implementation of "the owner's evidence".
const {
  collectOwnerEvidence, emptyOwnerEvidence, OWNER_EVIDENCE_ROW_LIMIT, OWNER_EVIDENCE_TRANSCRIPT_LIMIT,
} = require('../owner-evidence-rows');
// sa: the forward hook, so a CLAIM-BACKED TL's two watch rows act on the machine
// that holds the program (lib/program/tl-forward.js). lib/program/* requires no lib/api module, so
// this edge adds no cycle and no load-order dependency on lib/api/programs.js.
const tlForward = require('../program/tl-forward');
// reach fix: the ask leg's stapling
// PRIMITIVE, bound HERE (the caller) rather than required by lib/program/session-asks.js. That require
// dragged lib/object-attestation.js's whole closure — → lib/peer-identity.js →
// lib/instance-identity-access.js → db.js — into the importer closure of every program/session-status
// test, pushing lib/inline-row-bounds.js and lib/agent-capabilities.js over the test-reach hub ceiling
// This module ALREADY reaches db.js (through lib/program/peer-handlers.js), so
// the edge costs nothing here; the reply leg takes the same primitive by injection
// (lib/program/events-wiring.js#attestationStapler).
const objectAttestation = require('../object-attestation');
// The read-your-writes seam this reader calls before it reads, and the two
// constants it names the deadline and the import reason with. A LEAF module (all I/O injected), so this
// edge adds no store, no clock and no server dependency to the importer closure.
const {
  GRANT_EVIDENCE_FRESH_DEADLINE_MS, GRANT_EVIDENCE_FRESH_REASON, UNAVAILABLE_FRESHNESS,
} = require('../program/grant-evidence-fresh');

const FLAG_NAME = 'CTM_SESSION_ASK';
// The /sa watch list's OWN flag, default ON, read through lib/env-flags.js like every other
// CTM_* flag (lint/flag-read.config.json). OFF answers 404 on both watch rows.
const WATCH_FLAG_NAME = 'CTM_PROGRAM_WATCH';
// A question is capped at 4,000 CHARACTERS and an answer at 2,000; a multi-byte character is up
// to 4 bytes in UTF-8, so the shared 8 KB staffing budget could refuse a legal body before the cap it
// is meant to enforce ever ran. 64 KB fits the largest legal question with room to spare.
const MAX_BODY_BYTES = 64 * 1024;

let _deps = null;

function sessionAskEnabled() {
  return boolFlag(FLAG_NAME, true);
}

// The core handle the ask rows' program_events ride on ('programs' is classified 'core' in
// lib/db-domain-tables.js). Mirrors lib/api/programs.js#coreHandle.
function coreHandle(dbModule) {
  if (!dbModule) return null;
  if (typeof dbModule.dbFor === 'function') return dbModule.dbFor('programs');
  if (typeof dbModule.getDomainDb === 'function') return dbModule.getDomainDb('core');
  return null;
}

// The ONE owner-mutation surface (db.js's `programStoreMutate`), exactly as lib/api/programs.js reads
// it. Every ask write goes through here — never a second store handle.
function programMutate(op, args) {
  const deps = _deps || {};
  if (deps.dbModule && typeof deps.dbModule.programStoreMutate === 'function') return deps.dbModule.programStoreMutate(op, args);
  const error = new Error('session-asks api: no program store is configured');
  error.code = 'store_unavailable';
  throw error;
}

function writeJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function respond(res, status, payload) {
  const deps = _deps || {};
  if (typeof deps.sendJsonResponse === 'function') return deps.sendJsonResponse(res, status, payload);
  return writeJson(res, status, payload);
}

async function readBody(req, limitBytes = MAX_BODY_BYTES) {
  const deps = _deps || {};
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

async function readJsonOr400(req, res) {
  try {
    return { ok: true, data: await readBody(req) };
  } catch (error) {
    /* expected: an unreadable/oversized body is the caller's 400, not a server fault */
    respond(res, 400, { ok: false, code: 'invalid_request', message: `Invalid JSON body: ${(error && error.message) || error}` });
    return { ok: false };
  }
}

// Mirrors lib/api/programs.js#requireRuntimeBearer (itself lib/api/sessions.js#requireRuntimeBearer):
// the CTM runtime bearer, required even for loopback auto-admin callers.
function requireRuntimeBearer(req, res) {
  const bearer = String((req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '');
  if (!equalToken(bearer, resolveRuntimeGoalToken(process.env))) {
    respond(res, 401, {
      ok: false,
      error: 'caller_unauthenticated',
      next_step: 'This route needs the CTM runtime bearer; call it through the Memda MCP tools, not directly.',
    });
    return false;
  }
  return true;
}

// The caller identity as the
// request PRESENTED it, and the CTM session it RESOLVES to.
//
// The Memda proxy sends the caller as `X-CTM-Session-Id` taken from `CODEX_THREAD_ID ||
// CTM_SESSION_ID` (packages/agent/llm/worker-mcp-routing.js:244-250), so a Codex caller legitimately presents
// a THREAD id. Comparing that byte-for-byte against an ask's target refused the incident's reply with
// an opaque `not_ask_target`. still holds: the id is authenticated first (the runtime
// bearer), and only then resolved — through the SAME canonicaliser the delegate door already uses
// (lib/session-create/delegate-worker.js#resolveParentCtmSessionId: a live CTM session id -> itself
// a Codex thread id -> the session that owns its agent_sessions row). An id the resolver cannot place
// is returned verbatim, so an unknown caller behaves exactly as it did before.
function runtimeSessionOf(id) {
  try {
    return require('../../server-state').getSession(String(id)) || null;
  } catch {
    return null; // expected: a process with no session registry answers "no such session"
  }
}

// ---: the production sender-identity readers ------------------------------------------
//
// The ONE place the identity resolver's five readers are assembled from EXISTING surfaces: the runtime
// session map, the `ctm_sessions` row (title + `user_renamed`, the column the old reader never read),
// the membership row (lib/program/store-read.js#getMember), the program label (store-read) and the
// mirror catalog for a session on another machine. Every reader answers "absent" instead of throwing,
// so a fault costs a field and never a delivery.

/** The one `ctm_sessions` row read: `user_renamed` is the resolver's first title candidate. */
function ctmSessionRow(db, id) {
  if (!db || typeof db.prepare !== 'function' || !id) return null;
  try {
    return db.prepare('SELECT id, title, user_renamed FROM ctm_sessions WHERE id = ?').get(String(id)) || null;
  } catch {
    return null; // expected: a database with no ctm_sessions table has no row to read
  }
}

/** the program label of a program WATCHING this session (a watch is not membership). */
function watchedProgramLabel(db, id) {
  if (!db || typeof db.prepare !== 'function' || !id) return '';
  try {
    const row = db.prepare('SELECT program_id FROM program_watches WHERE ctm_session_id = ? AND removed_at IS NULL'
      + ' ORDER BY added_at ASC, rowid ASC LIMIT 1').get(String(id));
    return row ? String(getProgramLabel(db, row.program_id) || '') : '';
  } catch {
    return ''; // expected: no program_watches table -> this session is watched by no program
  }
}

/** The mirror-catalog machine NAME (display name, e.g. "box-b"; else its instance id) for a session that
 * runs elsewhere, or '' when it runs HERE: prints `, on <machine>` for a human reader. */
function mirrorMachineOf(id) {
  try {
    const mirror = require('../remote-machine-catalog').getMirrorSessionMachine(String(id), {});
    return mirror ? ownerNameOf({ machineName: mirror.machineName, instanceId: mirror.machineInstanceId || mirror.instanceId }) : '';
  } catch {
    return ''; // expected: a catalog fault leaves the sender local (the same fail-open as isRemote)
  }
}

/** A title reader that answers '', never throws — the shape the identity resolver's deps want. */
function readTitle(reader, id) {
  if (typeof reader !== 'function') return '';
  try {
    return String(reader(id) || '');
  } catch {
    return ''; // expected: a title reader that throws names nothing — the row below still answers
  }
}

/**
 * The whole identity for one session, over this module's production readers.
 *
 * `facts` is the ask surface's OWN session-facts object when the caller wired one
 * (`sessionAsksApi.configure({ sessions })`, or lib/program/events-wiring.js#sessionFactsOf). It is
 * read FIRST so the rendered `line` and the payload's `from_title` can never disagree about the
 * sender's name — the rule line and the envelope tag are two renderings of one identity.
 */
function senderIdentityOf(id, facts = null) {
  const deps = _deps || {};
  const handle = () => coreHandle(deps.dbModule);
  const factsTitle = facts && typeof facts.title === 'function' ? facts.title : null;
  return senderIdentity(id, {
    runtimeSession: factsTitle
      ? (value) => {
        const title = readTitle(factsTitle, value);
        return title ? { title } : null;
      }
      : runtimeSessionOf,
    dbRow: (value) => ctmSessionRow(handle(), value),
    member: (value) => getMember(handle(), value),
    programLabel: (programId) => getProgramLabel(handle(), programId),
    watchedBy: (value) => watchedProgramLabel(handle(), value),
    machineOf: mirrorMachineOf,
  });
}

/** The resolver's deps: `getSession` is the runtime session map (injectable — the same seam
 *  lib/api/programs.js offers — so a test can own the registry), and this module's `dbModule` is what
 *  the Codex-thread ownership lookup reads `agent_sessions` through. */
function callerIdentityDeps() {
  const deps = _deps || {};
  return {
    getSession: typeof deps.getSession === 'function' ? deps.getSession : runtimeSessionOf,
    dbModule: deps.dbModule || null,
  };
}

/** The canonical CTM session id for a presented caller id, or the input verbatim. */
function canonicalCallerSessionId(raw, deps = null) {
  const value = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!value) return '';
  try {
    // Required lazily: lib/session-create/delegate-worker.js is a large module graph, and this route
    // module is loaded by server boot (the require is cached after the first resolution).
    const resolveParent = require('../session-create/delegate-worker').resolveParentCtmSessionId;
    const resolved = resolveParent(deps || callerIdentityDeps(), value);
    const owner = resolved && resolved.parent_ctm_session_id ? String(resolved.parent_ctm_session_id) : '';
    return owner || value;
  } catch (error) {
    // REPORT: an identity that cannot be canonicalised is used verbatim; it is
    // never emptied, because an empty caller would refuse a resolvable session as caller_unresolved.
    console.error('[session-asks] caller identity resolution failed:', (error && error.message) || error);
    return value;
  }
}

/** @returns {{raw:string, canonical:string}} what the caller presented, and what it resolves to. */
function callerSessionIdOf(req, data = {}, deps = null) {
  const headers = (req && req.headers) || {};
  const header = headers['x-ctm-session-id'];
  const raw = String(header || data.ctm_session_id || data.ctmSessionId || '').trim();
  return { raw, canonical: canonicalCallerSessionId(raw, deps) };
}

/** Can CTM wake this session? The same liveness rule the ask facts use; keeps asks
 *  same-CTM, so a live session here is a local one. */
function isLiveLocalSession(id) {
  const session = callerIdentityDeps().getSession(String(id));
  return Boolean(session) && session.status !== 'exited' && session.status !== 'closed';
}

// A typed refusal from lib/program/session-asks.js -> its HTTP status. 400 the caller's own malformed
// request, 403 "you may not", 404 nothing by that id, 409 the ask/target is in a state that forbids
// this, 429 per-pair abuse cap.
const REFUSAL_STATUS = Object.freeze({
  caller_unresolved: 400,
  invalid_request: 400,
  question_too_long: 400,
  answer_too_long: 400,
  reason_required: 400,
  caller_is_worker: 403,
  not_ask_target: 403,
  not_ask_owner: 403,
  not_em: 403,
  // The model cannot widen its own watch list — the owner's own words are the only consent
  // so a session nobody named is refused.
  owner_words_missing: 403,
  target_not_found: 404,
  ask_not_found: 404,
  lane_unknown: 404,
  not_watched: 404,
  program_not_found: 404,
  target_ambiguous: 409,
  ask_self: 409,
  ask_settled: 409,
  ask_target_remote: 409,
  // box-asks-box: the target machine has a route but did not answer. The same family as
  // `ask_target_remote` — the ask itself is well-formed; the other machine is what failed.
  machine_unreachable: 409,
  watch_self: 409,
  watch_is_lane: 409,
  already_watched: 409,
  too_many_open_asks: 429,
});

// The refusal evidence a caller needs to fix its own identity — the ask, the
// session it is addressed to, what the caller presented and what CTM resolved it to. Allow-listed, so
// a refusal can only ever carry these four fields (never an arbitrary ProgramError property).
const REFUSAL_EXTRAS = Object.freeze(['ask_id', 'ask_to', 'caller_input', 'caller_resolved_as']);

function refusalExtrasOf(error) {
  const extras = {};
  for (const key of REFUSAL_EXTRAS) {
    const value = error[key];
    if (value === undefined || value === null || value === '') continue;
    extras[key] = value;
  }
  return extras;
}

function respondRefusal(res, error) {
  const status = REFUSAL_STATUS[error.code] || 500;
  return respond(res, status, {
    ok: false,
    code: error.code,
    message: error.message,
    ...(Array.isArray(error.candidates) ? { candidates: error.candidates } : {}),
    ...refusalExtrasOf(error),
  });
}

/**
 * A reply refused `not_ask_target` is the ask holder stopping a session's
 * work, and the holder must say so. The TARGET is told through the ONE attention path
 * (lib/program/events.js#raiseAttention -> the program-event drain), so a session whose reply was
 * refused by a stale or aliased identity reads the exact next step instead of an opaque 403.
 * Raised only for a live local target (an ask cannot outlive its target), and every failure REPORTS —
 * the HTTP answer the caller already earned is never changed by a notice that could not be raised.
 */
async function raiseReplyRefusalAttention(error) {
  try {
    const router = (_deps || {}).router;
    if (!router || typeof router.raiseAttention !== 'function') return;
    const askId = String(error.ask_id || '');
    const askTo = String(error.ask_to || error.to || '');
    if (!askId || !askTo) return;
    if (!isLiveLocalSession(askTo)) return;
    const callerInput = String(error.caller_input || '');
    const callerResolvedAs = String(error.caller_resolved_as || '');
    await router.raiseAttention(buildAttention({
      session: askTo,
      source: 'ask',
      item: askId,
      reason: 'reply_refused',
      cause: callerInput,
      detail: `Your reply to ask ${askId} was refused: the caller resolved as ${callerResolvedAs || '(unknown)'} (sent ${callerInput}), but the ask is addressed to ${askTo}.`,
      next_step: "reply with memda_session_reply from this session's own memda MCP tools (not a separately spawned proxy).",
      continues_when: 'when the reply is accepted',
    }));
  } catch (err) {
    // REPORT: the 403 the caller already earned is the answer; a notice that could not be raised is
    // logged, never surfaced as a second failure on the refusal path.
    console.error('[session-asks] raiseAttention for a refused reply failed:', (err && err.message) || err);
  }
}

// --- the session facts the ask core reads ---------------------------------------------------------

// The production readers a caller did not inject. The RUNTIME session map (server-state.js) is the
// live truth — a session that is not in it cannot be woken — and the ctm_sessions row is the durable
// half (it is what the runtime was launched for, and what survives a restart). A process with no
// registry answers from the row alone, which is exactly "row exists" reader.
// `idleSince` is deliberately absent: the status-ledger verdict lives on the server object
// (lib/program/events-wiring.js wires the real one from its `_statusLedgerVerdict`), and an unproven
// "the target finished a turn after this ask arrived" must never be told its ask went unanswered, so
// lib/program/session-asks.js#sweepAsks fails safe on a missing reader.
function defaultSessionFacts() {
  const deps = _deps || {};
  const handle = () => coreHandle(deps.dbModule);
  const statusFor = typeof deps.sessionStatusFor === 'function' ? deps.sessionStatusFor : null;
  // The ONE runtime-session getter, shared with the caller-identity resolver above.
  const runtime = runtimeSessionOf;
  const runtimeSessions = () => {
    try {
      const list = require('../../server-state').listSessions();
      return Array.isArray(list) ? list : [];
    } catch {
      return []; // expected: no registry, no titles — the row fallback below still answers
    }
  };
  const rowFor = (id) => ctmSessionRow(handle(), id);
  const titled = (row, title) => ({ ctmSessionId: String(row.id), title: String(title || '') });
  // The ONE resolver, over this module's own two sources — the runtime map and the row.
  const senderTitleOf = (id) => senderTitle(id, { runtimeSession: runtime, dbRow: rowFor });
  return {
    exists: (id) => {
      const session = runtime(id);
      if (session) return session.status !== 'exited' && session.status !== 'closed';
      return sessionExistsIn(handle(), id, statusFor);
    },
    // The title comes from the resolver, so a live session with an empty runtime
    // title now answers with its `ctm_sessions` title instead of ''. Still null when the session is
    // unknown BOTH at runtime and in the DB — the callers' own `session <id8>` fallback owns that case.
    title: (id) => {
      const session = runtime(id);
      const row = rowFor(id);
      if (!session && !row) return null;
      return senderTitleOf(id);
    },
    byTitle: (title) => {
      const wanted = String(title || '');
      const live = runtimeSessions().filter((session) => String(session.title || '') === wanted)
        .map((session) => titled({ id: session.id }, session.title));
      if (live.length) return live;
      const db = handle();
      if (!db || typeof db.prepare !== 'function') return [];
      try {
        return db.prepare('SELECT id, title FROM ctm_sessions WHERE title = ?').all(wanted).map((row) => titled(row, row.title));
      } catch {
        return []; // expected: no ctm_sessions table, no title index — nothing matches by title
      }
    },
    // A session that runs on ANOTHER machine is a mirror here (lib/remote-machine-catalog.js)
    // which is what lib/queue-remote-guard.js#queueRemoteRefusal reads too.
    isRemote: (id) => {
      try {
        const mirror = require('../remote-machine-catalog').getMirrorSessionMachine(String(id), {});
        return Boolean(mirror && (mirror.machineInstanceId || mirror.instanceId));
      } catch {
        return false; // expected: a catalog fault must not turn a local session into a remote refusal
      }
    },
    // A worker's channel is its lead (lib/session-class.js#isWorkerSession).
    isWorker: (id) => {
      const session = runtime(id);
      return Boolean(session) && String(session.agentRole || '') === 'worker';
    },
    // sweep needs the target's last-turn-closed stamp; with no server object there is no ledger
    // so the sweep's `unanswered` branch stays disabled (see the note above `defaultSessionFacts`).
    idleSince: null,
  };
}

function askDeps() {
  const deps = _deps || {};
  const facts = deps.sessions && typeof deps.sessions === 'object' ? deps.sessions : defaultSessionFacts();
  return {
    mutate: programMutate,
    db: coreHandle(deps.dbModule),
    router: deps.router || null,
    now: typeof deps.now === 'function' ? deps.now : undefined,
    sleep: typeof deps.sleep === 'function' ? deps.sleep : undefined,
    sessionExists: facts.exists,
    sessionTitle: facts.title,
    // The full sender LINE the producers store as `from_line` beside `from_title`
    // the ONE resolver above, so a rendered ask names its sender's role, program and machine too. It
    // reads THIS surface's own facts, so the line and `from_title` always agree.
    senderLine: (id) => {
      try {
        return String(senderIdentityOf(id, facts).line || '');
      } catch {
        return ''; // expected: no identity, no line — the renderer's own title fallback still answers
      }
    },
    sessionsByTitle: facts.byTitle,
    sessionIsRemote: facts.isRemote,
    sessionIsWorker: facts.isWorker,
    idleSince: typeof facts.idleSince === 'function' ? facts.idleSince : null,
    // box-asks-box: the cross-machine ask. `remoteMachineOf` is the SAME
    // catalog read `isRemote` makes, narrowed to the machine id the ask is routed to; `sendToMachine`
    // is the program transport (lib/program/peer-transport.js) on the same `hubBridgeBox` wiring the
    // program ops use (lib/program/peer-handlers.js#productionPeerDeps); `machineDisplayName` only
    // decorates the envelope. Absent readers leave the ask LOCAL — exactly today's behaviour.
    remoteMachineOf: (id) => {
      try {
        const mirror = require('../remote-machine-catalog').getMirrorSessionMachine(String(id), {});
        return mirror ? String(mirror.machineInstanceId || mirror.instanceId || '') : '';
      } catch {
        return ''; // expected: a catalog fault leaves the target LOCAL (the same fail-open as isRemote)
      }
    },
    sendToMachine: (request) => peerOf(deps).sendToMachine(request),
    // The ASK leg's own stapling primitive + this machine's identity, bound HERE so
    // lib/program/session-asks.js requires neither lib/object-attestation.js nor
    // lib/instance-identity-access.js. These are the SAME three values
    // lib/program/events-wiring.js#attestationStapler hands the REPLY leg; `selfInstanceId` copies the
    // idiom already at watchForwardDeps below. Production always reaches here (an ask is only
    // deliverable once this surface is configured — the ask doors 503 without `dbModule`).
    collectAttestations: objectAttestation.collectAttestations,
    storeReaders: objectAttestation.storeReaders,
    selfInstanceId: () => peerOf(deps).selfInstanceId(),
    machineDisplayName: (id) => {
      const reader = peerOf(deps).machineDisplayName;
      return typeof reader === 'function' ? reader(id) : '';
    },
    // When neither a named machine nor the own catalog can place the target
    // the ask falls back to the owner resolver — the SAME production bundle `sendToMachine` rides
    // (and the same `peerDeps` seam), so an injected bundle that has no resolver simply keeps the ask
    // LOCAL rather than throwing. `session-asks.js#createAsk` passes the id and its `extra` through.
    resolveSessionOwner: typeof peerOf(deps).resolveSessionOwner === 'function'
      ? (id, extra) => peerOf(deps).resolveSessionOwner(id, extra)
      : null,
  };
}

/** release door, on the same deps the lane doors use (EM only, one lane.message out). */
function programOpsDeps() {
  const deps = _deps || {};
  return {
    db: coreHandle(deps.dbModule),
    mutate: programMutate,
    router: deps.router || null,
    now: typeof deps.now === 'function' ? deps.now : undefined,
    // The same resolver the ask surface uses, so the release notice names the EM
    // that released the lane (`{ text, from, from_title, from_line }`) instead of the old bare `{ text }`.
    senderIdentity: (id) => {
      try {
        return senderIdentityOf(id);
      } catch {
        return null; // expected: no identity -> the payload keeps `{ text, from }` (never a UUID)
      }
    },
  };
}

/**
 * The watch doors' deps — the ask deps (store, router, clock, the session facts
 * the resolver reads) plus the ONE consent reader, `productionOwnerEvidence`, injected by
 * lib/program/events-wiring.js from lib/api/programs.js. With no reader the door fails CLOSED:
 * lib/program/watch.js answers `owner_words_missing` rather than watching a session the owner never
 * named.
 */
function watchDeps() {
  const deps = _deps || {};
  return { ...askDeps(), ownerEvidence: typeof deps.ownerEvidence === 'function' ? deps.ownerEvidence : null };
}

// ---: the production owner-words evidence --------------------------------------------
//
// Moved here from lib/api/programs.js, which sits at its line ceiling: the /sa watch doors' consent
// reader IS evidence reader, so it lives beside the routes that inject it. `deps` is the
// caller's own module deps ({ dbModule }); lib/api/programs.js binds its `_deps` and re-exports the
// historical 3-argument form (lib/program/events-wiring.js reads it off `programsApi`).

// The op name and its STRICT bound. 5 s is a hard read deadline, not the
// pressure-scaled one: this read decides an authorization, so a slow pool must fail closed promptly
// rather than stretch under a restore storm.
const OWNER_EVIDENCE_OP = 'readOwnerEvidence';
const OWNER_EVIDENCE_TIMEOUT_MS = 5000;

/**
 * The read-pool seam. A caller may INJECT one (`deps.offthreadRead`, the shape
 * server/parts/17-schedule-recent.js#_offthreadRead has: `{ op, payload, timeoutMs, strictTimeout }`);
 * with none injected the production default is the read-pool CLIENT contract itself —
 * lib/read-pool-client.js#requestOnActiveReadPool, the same seam lib/api/usage.js reads through — with
 * the same strict 5 s bound. No lib/api module receives the server's `_offthreadRead` wrapper today,
 * and this read wants neither its breaker nor its restore-storm timeout scaling, so it binds the
 * client directly instead of adding a wiring site.
 */
function _ownerEvidenceOffthreadRead({ op, payload, timeoutMs, requestClass }) {
  return require('../read-pool-client').requestOnActiveReadPool(op, payload, { timeoutMs, requestClass });
}

/**
 * The in-process handles read through — the flip-aware `dbModule.dbFor(table)` router, never a
 * raw file. Used ONLY when the pool was never started (a unit fixture or a standalone process): the
 * caller then owns the main handle, and a server request never reaches here.
 */
function _ownerEvidenceHandles(dbModule) {
  let transcriptDb = null;
  try {
    transcriptDb = dbModule.dbFor('conversation_text_items_v2');
  } catch {
    // expected: an unclassified conversation table is no transcript evidence; the attestation then
    // answers quote_not_found and the grant stays pending (fail closed)
  }
  // The owner-device check reads ctm_device_tokens (classified core, like the ledger below), so it
  // asks for its OWN handle rather than leaning on the ledger's. NOT wrapped either: a handle that
  // cannot be resolved simply means no entry is the owner's device — lib/owner-evidence-rows.js fails
  // closed inside its own lookup, so an unresolvable device handle can never refuse a real phone reply
  // with anything worse than the earlier answer.
  let deviceDb = null;
  try {
    deviceDb = dbModule.dbFor('ctm_device_tokens');
  } catch {
    // expected: no device-table handle — every ledger entry then reads as CTM typing (fail closed)
  }
  // NOT wrapped: a ledger handle that cannot be resolved is the anti-forgery gate failing, which must
  // propagate (see lib/owner-evidence-rows.js's contract).
  return { transcriptDb, ledgerDb: dbModule.dbFor('ctm_remote_submissions'), programDb: coreHandle(dbModule), deviceDb };
}

/**
 * production `ownerEvidence(emSessionId, sinceIso)`, injected into lib/program/grants.js
 * now ASYNC.
 *
 * source — the prompt-submission LEDGER: every CTM-initiated PTY prompt write lands in
 * `ctm_remote_submissions` (`lib/remote-relay-store.js#upsertRemoteSubmission`, written by
 * `_sendRemoteTerminalSubmission`'s `_createRemoteSubmissionRecord` call), whatever drove it: a queued
 * autosend, a phone reply, a program event, the runtime-bearer `/api/sessions/:id/submit-prompt` door,
 * or a hub-relayed submit. `listRemoteSubmissionsReadonly` is the by-session reader WITHOUT the
 * `message_type='web.submit_prompt'` filter the read-pool diagnostics op applies, so a
 * `session.send_message` row (program events, phone replies) is evidence too.
 *
 * source — the EM's TRANSCRIPT user rows: `lib/program/transcript-recent.js` over the conversation store v2
 * (the `provenance` v25 stamps; a row that predates the stamp is classified with the same
 * `classifyUserProvenance` every other reader uses).
 *
 * The read itself is lib/owner-evidence-rows.js#collectOwnerEvidence: on the request path it runs in
 * the read-pool worker
 * and only a process with no pool at boot reads in-process. A transcript that cannot be read is empty
 * evidence (→ `quote_not_found`, pending); a LEDGER that cannot be read REJECTS, so
 * `attemptOwnerWords` answers `evidence_unavailable` (pending) — and lib/api/landing.js's 503 now
 * carries the fault's `cause`. Either way the answer is `pending`, never an activation on unread
 * evidence.
 * @param {{dbModule?:object, offthreadRead?:Function}|null} deps the caller's module deps
 *   (lib/api/programs.js binds its `_deps`)
 * @returns {Promise<{transcriptRows:Array<{text:string, at:string|null, provenance:string, row_ref:string|null}>,
 *   programmaticSubmissions:Array<{text:string, preview:string, textHash:string, at:number|null}>,
 *   readyTargets:Array<object>}>}
 */
async function productionOwnerEvidence(deps, emSessionId, sinceIso, programId) {
  // Read-your-writes, then read the evidence — never the other way round. The evidence
  // object carries the freshness; the PURE matcher never reads it — only reason mapping and
  // re-attest registry do.
  const freshness = await _ownerEvidenceFreshness(deps, emSessionId);
  return { ...(await _readOwnerEvidence(deps, emSessionId, sinceIso, programId)), freshness };
}

/**
 * The freshness half — ask the injected seam to catch the conversation store up
 * to the session's provider log BEFORE any evidence is read. Absent dep, a throwing seam or a seam that
 * answers nothing is `{fresh:false, behind_bytes:0, import:'unavailable'}` (the absent-dep shape
 * names); the evidence read then proceeds exactly as before, and the PURE matcher never sees this field.
 * @param {{ensureTranscriptFresh?:Function, dbModule?:object}|null} deps the caller's module deps
 * @param {string} emSessionId the EM session whose provider log is caught up
 * @returns {Promise<object>} the freshness contract names
 */
async function _ownerEvidenceFreshness(deps, emSessionId) {
  const ensure = deps && deps.ensureTranscriptFresh;
  if (typeof ensure !== 'function') return { ...UNAVAILABLE_FRESHNESS };
  try {
    const verdict = await ensure(String(emSessionId || '').trim(), {
      deadlineMs: GRANT_EVIDENCE_FRESH_DEADLINE_MS,
      reason: GRANT_EVIDENCE_FRESH_REASON,
    });
    return verdict && typeof verdict === 'object' ? verdict : { ...UNAVAILABLE_FRESHNESS };
  } catch (error) {
    // REPORT: a broken freshness seam is not an approval. The caller's miss is then named from the same
    // unavailable freshness every other broken evidence path answers, and nothing is thrown upward.
    console.error('[session-asks] owner evidence freshness read failed:', (error && error.message) || error);
    return { ...UNAVAILABLE_FRESHNESS };
  }
}

/** reader, unchanged — the freshness is attached by `productionOwnerEvidence` above it. */
async function _readOwnerEvidence(deps, emSessionId, sinceIso, programId) {
  const id = String(emSessionId || '').trim();
  if (!id) return emptyOwnerEvidence();
  const dbModule = deps && deps.dbModule;
  if (!dbModule || typeof dbModule.dbFor !== 'function') return emptyOwnerEvidence();
  const sinceRaw = Date.parse(String(sinceIso || ''));
  const payload = {
    sessionId: id,
    sinceMs: Number.isFinite(sinceRaw) ? sinceRaw : 0,
    programId: programId ? String(programId) : null,
    transcriptLimit: OWNER_EVIDENCE_TRANSCRIPT_LIMIT,
    rowLimit: OWNER_EVIDENCE_ROW_LIMIT,
  };
  const dbPath = typeof dbModule.getDbPath === 'function' ? String(dbModule.getDbPath() || '') : '';
  if (!dbPath) return collectOwnerEvidence(_ownerEvidenceHandles(dbModule), payload);
  const read = typeof deps.offthreadRead === 'function' ? deps.offthreadRead : _ownerEvidenceOffthreadRead;
  try {
    return await read({
      op: OWNER_EVIDENCE_OP,
      payload: { ...payload, dbPath },
      timeoutMs: OWNER_EVIDENCE_TIMEOUT_MS,
      strictTimeout: true,
      requestClass: 'interactive',
    });
  } catch (error) {
    // The pool was never started (a unit fixture or a standalone process): the caller owns the main
    // handle, so read in-process exactly as did. Every OTHER fault — a pool timeout, an
    // unreadable LEDGER, the request-zone guard — propagates and the answer stays `evidence_unavailable`
    // (fail closed, never an activation on unread evidence).
    if (error && error.code === 'CTM_READ_POOL_INACTIVE') {
      return collectOwnerEvidence(_ownerEvidenceHandles(dbModule), payload);
    }
    throw error; // RETHROW: an unreadable evidence source is never an approval
  }
}

// --- handlers ------------------------------------------------------------------------------------

function guard(req, res) {
  if (!sessionAskEnabled()) {
    respond(res, 404, { ok: false, code: 'not_found' });
    return false;
  }
  if (!requireRuntimeBearer(req, res)) return false;
  if (!coreHandle((_deps || {}).dbModule)) {
    respond(res, 503, { ok: false, code: 'store_unavailable' });
    return false;
  }
  return true;
}

async function handlePostAsk(req, res) {
  if (!guard(req, res)) return undefined;
  const read = await readJsonOr400(req, res);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  try {
    const asker = callerSessionIdOf(req, data).canonical;
    const result = await asks.createAsk({ ...data, callerSessionId: asker }, askDeps());
    // The advisory readability
    // signal for the QUESTION. The ask is already recorded above, so this only ever adds one field —
    // the wording is never checked, refused or rewritten, and the tally is named the way the ask
    // surface names the asker.
    let readability = null;
    if (messageReadability(data.question).flagged) {
      let tallyTitle = '';
      try {
        const identity = senderIdentityOf(asker);
        tallyTitle = identity && typeof identity.title === 'string' ? identity.title : '';
      } catch {
        /* expected: no identity resolver — the tally falls back to the session id */
        tallyTitle = '';
      }
      readability = readabilityField(data.question, {
        door: 'session_ask',
        sessionId: asker,
        title: tallyTitle,
        recordSessionDiagnostic: _deps && _deps.recordSessionDiagnostic,
      });
    }
    return respond(res, 201, { ok: true, ...result, ...(readability ? { readability } : {}) });
  } catch (error) {
    if (error instanceof ProgramError) return respondRefusal(res, error);
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

async function handlePostReply(req, res, askId) {
  if (!guard(req, res)) return undefined;
  const read = await readJsonOr400(req, res);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  // The caller's presented id AND its resolution are both carried into the core
  // so a `not_ask_target` refusal can name both identities (it is the caller's own fix) and the
  // refusal can raise attention to the ask's target.
  const caller = callerSessionIdOf(req, data);
  try {
    const result = await asks.replyAsk({
      ask_id: String(askId || ''), answer: data.answer, state: data.state,
      // The ONE reason value the reply door forwards — `not_understood`, and
      // only with `state:'declined'`. Validation lives in the core (lib/program/session-asks.js), so
      // the rule is stated once; an unknown value or the wrong state is a 400 invalid_request there.
      reason: data.reason,
      callerSessionId: caller.canonical, caller_input: caller.raw, caller_resolved_as: caller.canonical,
    }, askDeps());
    // The advisory readability signal for the ANSWER — same rule, same one field
    // and only for a reply that was actually accepted (a refusal returned above, never here).
    let readability = null;
    if (messageReadability(data.answer).flagged) {
      let tallyTitle = '';
      try {
        const identity = senderIdentityOf(caller.canonical);
        tallyTitle = identity && typeof identity.title === 'string' ? identity.title : '';
      } catch {
        /* expected: no identity resolver — the tally falls back to the session id */
        tallyTitle = '';
      }
      readability = readabilityField(data.answer, {
        door: 'session_reply',
        sessionId: caller.canonical,
        title: tallyTitle,
        recordSessionDiagnostic: _deps && _deps.recordSessionDiagnostic,
      });
    }
    return respond(res, 200, { ok: true, ...result, ...(readability ? { readability } : {}) });
  } catch (error) {
    if (error instanceof ProgramError) {
      if (error.code === 'not_ask_target') await raiseReplyRefusalAttention(error);
      return respondRefusal(res, error);
    }
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

async function handleGetAsks(req, res, url) {
  if (!guard(req, res)) return undefined;
  const params = (url && url.searchParams) || new URLSearchParams();
  const openOnly = params.get('open_only');
  try {
    const result = await asks.listAsks({
      callerSessionId: callerSessionIdOf(req, {}).canonical,
      direction: params.get('direction') || 'in',
      open_only: openOnly === '1' || openOnly === 'true',
      limit: params.get('limit'),
    }, askDeps());
    return respond(res, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof ProgramError) return respondRefusal(res, error);
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

async function handleGetAskWait(req, res, askId, url) {
  if (!guard(req, res)) return undefined;
  const params = (url && url.searchParams) || new URLSearchParams();
  const timeout = params.get('timeout_ms');
  try {
    const result = await asks.waitAsk({
      ask_id: String(askId || ''), timeout_ms: timeout === null ? undefined : Number(timeout), callerSessionId: callerSessionIdOf(req, {}).canonical,
    }, askDeps());
    return respond(res, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof ProgramError) return respondRefusal(res, error);
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

// ---: the /sa watch list's two rows ------------------------------

/** sa: the watch rows' bearer gate. A FORWARDED peer call is the one program caller
 *  without the runtime bearer — lib/api/programs.js#dispatchInternal stamps `ctmProgramVia` on the
 *  request IT builds (never read off a socket: a forged `x-ctm-program-via` header grants nothing,
 * tests/program-tl-forward.test.js), and it is honoured HERE exactly as the sibling
 *  lib/api/programs.js#requireRuntimeBearer honours it. Scoped to the two watch rows: the ask rows keep
 *  the unmodified bearer rule. */
function requireWatchCaller(req, res) {
  if (String((req && req.ctmProgramVia) || '') !== '') return true;
  return requireRuntimeBearer(req, res);
}

function watchGuard(req, res) {
  if (!boolFlag(WATCH_FLAG_NAME, true)) {
    respond(res, 404, { ok: false, code: 'not_found' });
    return false;
  }
  if (!sessionAskEnabled()) {
    respond(res, 404, { ok: false, code: 'not_found' });
    return false;
  }
  if (!requireWatchCaller(req, res)) return false;
  if (!coreHandle((_deps || {}).dbModule)) {
    respond(res, 503, { ok: false, code: 'store_unavailable' });
    return false;
  }
  return true;
}

async function handlePostWatch(req, res) {
  if (!watchGuard(req, res)) return undefined;
  const read = await readJsonOr400(req, res);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  try {
    const result = await watch.watchSession({ callerSessionId: callerSessionIdOf(req, data).canonical, session: data.session }, watchDeps());
    return respond(res, 201, { ok: true, ...result });
  } catch (error) {
    if (error instanceof ProgramError) return respondRefusal(res, error);
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

async function handleDeleteWatch(req, res, sessionId) {
  if (!watchGuard(req, res)) return undefined;
  let raw = String(sessionId || '');
  try {
    raw = decodeURIComponent(raw);
  } catch {
    /* expected: a malformed percent-escape is used verbatim; lib/program/watch.js reads it as an id and answers not_watched */
  }
  try {
    const result = await watch.unwatchSession({ callerSessionId: callerSessionIdOf(req, {}).canonical, session: raw }, watchDeps());
    return respond(res, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof ProgramError) return respondRefusal(res, error);
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

async function handlePostLaneRelease(req, res, ticketId) {
  if (!superAgentEnabled()) return respond(res, 404, { ok: false, code: 'not_found' });
  if (!requireRuntimeBearer(req, res)) return undefined;
  if (!coreHandle((_deps || {}).dbModule)) return respond(res, 503, { ok: false, code: 'store_unavailable' });
  const read = await readJsonOr400(req, res);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};
  try {
    const result = await releaseLane({
      callerSessionId: callerSessionIdOf(req, data).canonical, ticketId: String(ticketId || ''), reason: data.reason,
    }, programOpsDeps());
    return respond(res, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof ProgramError) return respondRefusal(res, error);
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

// release door rides the Super Agent flag (the program doors' own gate), not the ask flag: it is
// a program door that happens to live in this file. Read through lib/env-flags.js (never `process.env`
// raw — lint/flag-read.config.json) and lazily, so this module does not import lib/api/programs.js
// (which would make the route-golden generator's module order load-bearing here).
function superAgentEnabled() {
  return boolFlag('CTM_SUPER_AGENT', true);
}

const ASK_ROUTES = Object.freeze([
  { method: 'POST', path: '/api/session-asks', handler: handlePostAsk },
  { method: 'GET', path: '/api/session-asks', handler: (req, res, url) => handleGetAsks(req, res, url) },
  // The `:id` rows are anchored regexes so `/api/session-asks` itself is never shadowed, exactly as
  // lib/api/programs.js#OPS_ROUTES anchors its own parameterized lane rows.
  {
    method: 'POST',
    regex: /^\/api\/session-asks\/([^/]+)\/reply$/,
    handler: (req, res, url, params) => handlePostReply(req, res, params['1']),
  },
  {
    method: 'GET',
    regex: /^\/api\/session-asks\/([^/]+)\/wait$/,
    handler: (req, res, url, params) => handleGetAskWait(req, res, params['1'], url),
  },
]);

const RELEASE_ROUTES = Object.freeze([
  {
    method: 'POST',
    regex: /^\/api\/programs\/lanes\/([^/]+)\/release$/,
    handler: (req, res, url, params) => handlePostLaneRelease(req, res, params['1']),
  },
]);

// The /sa watch list's two rows, on the caller's OWN program (the membership row decides
// which), the same way the board's `mine` rows do. The `:sessionId` row is anchored so it can only
// ever match the one collection.
const WATCH_ROUTES = Object.freeze([
  { method: 'POST', path: '/api/programs/mine/watches', handler: handlePostWatch },
  {
    method: 'DELETE',
    regex: /^\/api\/programs\/mine\/watches\/([^/]+)$/,
    handler: (req, res, url, params) => handleDeleteWatch(req, res, params['1']),
  },
]);

// sa: the watch rows are `programs` rows and already sit in
// lib/program/tl-forward.js#PROGRAM_TL_FORWARDABLE, so they get the SAME hook lib/api/programs.js puts
// on its own tables — a claim-backed TL on another machine has no local program, and without this its
// watch row would be written HERE (where no program holds it) instead of on the home. `deps` is a
// THUNK (read at dispatch time), and every reader is session-asks' own binding: the module still needs
// nothing from lib/api/programs.js, so the route-golden generator's module order stays irrelevant.
function watchForwardDeps() {
  const deps = _deps || {};
  return {
    enabled: () => superAgentEnabled(),
    db: () => coreHandle(deps.dbModule),
    readBody: (req) => readBody(req),
    respond: (res, status, payload) => respond(res, status, payload),
    sendToMachine: (request) => peerOf(deps).sendToMachine(request),
    selfInstanceId: () => peerOf(deps).selfInstanceId(),
  };
}

/** The ONE production peer bundle (lib/program/peer-handlers.js#productionPeerDeps), required lazily so
 *  this route module boots nothing and the hub-bridge require happens only on a real forward. A caller
 *  that injected `peerDeps` (the SAME bundle seam lib/api/programs.js#configure offers, and what
 *  lib/program/tl-forward.js#createForwardDeps reads) replaces it wholesale. */
function peerOf(deps) {
  const injected = deps && deps.peerDeps;
  if (injected && typeof injected === 'object') return injected;
  return require('../program/peer-handlers').productionPeerDeps();
}

// deps: { dbModule, readJsonRequestBody?, sendJsonResponse?, sessions?, sessionStatusFor?, getSession?,
//         router?, now?, sleep?, ownerEvidence? }
function configure(deps = {}) {
  _deps = {
    dbModule: deps.dbModule || null,
    readJsonRequestBody: deps.readJsonRequestBody || null,
    sendJsonResponse: deps.sendJsonResponse || null,
    sessions: deps.sessions || null,
    sessionStatusFor: deps.sessionStatusFor || null,
    // The runtime-session getter the caller-identity resolver reads (a live CTM session
    // id resolves to itself; a Codex thread id resolves to its owner). Absent → server-state.js, the
    // same reader the ask facts use, so production needs no new wiring.
    getSession: typeof deps.getSession === 'function' ? deps.getSession : null,
    router: deps.router || null,
    now: deps.now || null,
    sleep: deps.sleep || null,
    // The read-pool seam the owner-words reader goes through. Absent → the reader
    // binds lib/read-pool-client.js#requestOnActiveReadPool itself (the production default).
    offthreadRead: typeof deps.offthreadRead === 'function' ? deps.offthreadRead : null,
    // evidence reader (lib/api/programs.js#productionOwnerEvidence). Optional by design
    // a caller with no reader refuses every watch `owner_words_missing` instead of guessing consent.
    ownerEvidence: deps.ownerEvidence || null,
    // sa: the cross-machine peer bundle (lib/program/peer-handlers.js#productionPeerDeps)
    // the two watch rows' forward travels on — the SAME bundle seam lib/api/programs.js#configure
    // offers, and what lib/program/tl-forward.js#createForwardDeps reads. Absent → production's own.
    peerDeps: deps.peerDeps || null,
  };
  return module.exports;
}

/** The drain tick's ask sweep — lib/program/events-wiring.js wires this. */
function sweep() {
  return asks.sweepAsks(askDeps());
}

// Returns the registered ask rows so a unit test can assert the surface WITHOUT requiring
// lib/api-router (the same seam lib/api/programs.js#register offers). lib/api-router.js throws on a
// duplicate EXACT (method, path) registration, so a second call is a no-op rather than an exception:
// the route-golden generator and a test file can both register in one process.
let _registered = false;

function register() {
  if (!_registered) {
    _registered = true;
    registerApiRoutes('session-asks', ASK_ROUTES);
    registerApiRoutes('programs', RELEASE_ROUTES);
    // Wrapped, not raw — the same method/path/regex surface, with the forward in front
    // (a local caller still reaches these very handlers, unchanged).
    registerApiRoutes('programs', tlForward.wrapRoutes(WATCH_ROUTES, () => watchForwardDeps()));
  }
  return ASK_ROUTES.map(({ method, path }) => ({ method, path }));
}

// Test seam: the handlers, without the router.
function _handlers() {
  return {
    handlePostAsk, handlePostReply, handleGetAsks, handleGetAskWait, handlePostLaneRelease,
    handlePostWatch, handleDeleteWatch,
    sessionAskEnabled, programWatchEnabled, sweep, configure, callerSessionIdOf,
  };
}

/** Is the /sa watch list served? (the same boolFlag read the routes guard with) */
function programWatchEnabled() {
  return boolFlag(WATCH_FLAG_NAME, true);
}

module.exports = {
  FLAG_NAME, WATCH_FLAG_NAME, ASK_ROUTES, RELEASE_ROUTES, WATCH_ROUTES,
  configure, register, sessionAskEnabled, programWatchEnabled, sweep, _handlers,
  REFUSAL_STATUS,
  // the production owner-words reader (moved here from lib/api/programs.js). `deps` is
  // the caller's module deps; lib/api/programs.js re-exports the historical 3-argument bound form.
  productionOwnerEvidence,
  // The production sender
  // resolver, exported so the PROGRAM-OPS deps builder that is not this file
  // (lib/api/programs/parts/02-handle-post.js#programOpsDeps) can wire `deps.senderIdentity` in one
  // line — `senderIdentity: sessionAsksApi.senderIdentityOf` — and every lane.message names its EM.
  senderIdentityOf,
};
