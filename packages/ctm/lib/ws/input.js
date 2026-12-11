'use strict';

// The "input family" of WS handlers — the terminal-input/composer/
// prompt-submission cluster out of server.js's monolithic `_wsMessageHandler`
// switch; it mirrors the group (a) lib/ws/state-sync.js
// and group (b) lib/ws/lifecycle.js. Owns: 'input', 'interrupt-session',
// 'submit-prompt', 'resume-prompt-select',
// 'revalidate-recovered-prompt', 'resume-retry', 'attach-image',
// 'attach-image-reference', 'image-deliver-now'.
//
// Five of the nine ('input', 'resume-retry', 'attach-image',
// 'attach-image-reference', 'image-deliver-now') are one-line delegates to a
// top-level server.js function taking (socket, msg) — same dispatch-only
// pattern lib/ws/lifecycle.js uses for 'kill': the handler itself STAYS in
// server.js, only the dispatch mapping moves here. The other four
// ('interrupt-session', 'submit-prompt', 'resume-prompt-select',
// 'revalidate-recovered-prompt') are verbatim-moved
// case bodies: every top-level server.js dependency threaded through
// configure() by its original name, `sessions.get(x)` -> `ctx.getSession(x)`,
// every socket reference rewritten to `ctx.ws` inline (the group (a)/(b)
// convention — see the comment on lib/ws/state-sync.js for the exact rule).

const { registerWsHandlers } = require('../ws-router');
// The lead-aware wait: the browser composer's accepted submission is one of the
// three human-input events; waitForWorkers(leadId) wakes a parked whole-set wait on it.
const { emitHumanSubmit } = require('../session-create/human-input-events');

let _deps = null;

// The owner
// INPUT hooks — a submit-prompt, a keystroke, an interrupt or an approval answer is the owner typing,
// so each one refreshes the presence surface of an OWNER-DOOR socket (the runtime decides the door;
// a machine-principal / sync-peer socket is never recorded).
//
// Resolved LAZILY and tolerantly on purpose: tests/prompt-submission-surfaces.test.js runs THIS file
// in a VM whose `require` stub permits only the module's own siblings, so the presence runtime is
// unresolvable there — capture is inert, delivery is byte-for-byte unchanged.
let _presenceRuntime;
function _presence() {
  if (_presenceRuntime === undefined) {
    try {
      _presenceRuntime = require('../owner-presence-runtime');
    } catch {
      _presenceRuntime = null; // expected: a sibling-only VM harness cannot resolve the presence runtime
    }
  }
  return _presenceRuntime;
}

// The owner TYPED TUI
// LINE producer — a keystroke frame is fed to the journal producer AFTER the presence note and BEFORE
// delivery. Resolved LAZILY and tolerantly for the same reason as _presence(): the VM harness above
// permits only this module's own siblings, so it is unresolvable there and capture stays inert.
let _typedLineProducer;
function _typedLine() {
  if (_typedLineProducer === undefined) {
    try {
      _typedLineProducer = require('../prompt-origin-typed-line');
    } catch {
      _typedLineProducer = null; // expected: a sibling-only VM harness cannot resolve the producer
    }
  }
  return _typedLineProducer;
}

/**
 * A PASSIVE side path: feed one keystroke frame to the typed-line producer. Synchronous by contract —
 * it never awaits and never reorders, delays or drops the keystroke that `_deps.handleInput` delivers
 * immediately after. A producer fault is REPORTED (the producer's own sink) and swallowed here.
 */
function _noteTypedLine(ctx, msg) {
  const producer = _typedLine();
  if (!producer || typeof producer.noteKeystroke !== 'function') return;
  try {
    producer.noteKeystroke(ctx, msg);
  } catch {
    // expected: the producer is a passive side path — a fault never reaches the keystroke delivery
  }
}

// The raw-socket
// ATTRIBUTION + session-links ledger seam for 'input'. Resolved LAZILY and TOLERANTLY for the same
// reason as _presence() and _typedLine() above: tests/prompt-submission-surfaces.test.js runs THIS
// file in a VM whose `require` stub permits only the module's own siblings, so the resolver is
// unresolvable there — the note is inert, and delivery stays byte-for-byte unchanged.
let _peerProcessModule;
function _peerProcess() {
  if (_peerProcessModule === undefined) {
    try {
      _peerProcessModule = require('../peer-process');
    } catch {
      _peerProcessModule = null; // expected: a sibling-only VM harness cannot resolve the attribution module
    }
  }
  return _peerProcessModule;
}

/**
 * Record ONE `drive`/`ws_input` link when this socket drives the session it is typing into. A passive
 * side path exactly like _noteTypedLine: synchronous, never awaited, never reordering or delaying the
 * keystroke `_deps.handleInput` delivers, and inert for every socket that is not attributed (the
 * caller==target case — a session typing into itself — is dropped by the writer, not here). Withheld
 * for an unattributed socket: `recordLinkForSocket` refuses it, and the guard keeps the common case
 * allocation-free.
 */
function _noteInputLink(ctx, msg) {
  try {
    const peer = _peerProcess();
    if (!peer || typeof peer.recordLinkForSocket !== 'function') return;
    // Named `sock`, not `ws`: the extracted handlers never bind the connection-closure identifier as
    // a local (tests/ws-router-parity.test.js scans lib/ws/*.js source for a bare `ws`), so the
    // socket is read off `ctx` and handed to the writer as the wire field `ws:`.
    const sock = ctx && ctx.ws;
    const request = (sock && sock._ctmRequest) || null;
    if (!peer.isAttributableWs(sock, request)) return;
    const targetSessionId = String((msg && msg.id) || '');
    if (!targetSessionId) return;
    Promise.resolve(peer.recordLinkForSocket({
      ws: sock, req: request, targetSessionId, kind: 'drive', via: 'ws_input', machineId: peer.machineId(),
    })).catch((error) => {
      // REPORT: the ledger is best effort — a link that cannot be written is visible and never
      // touches the keystroke's own delivery.
      console.warn(`[session-links] ws_input link failed: ${String((error && error.message) || error).slice(0, 200)}`);
    });
  } catch (error) {
    // REPORT: as above — attribution is a recorded fact, never a precondition of the keystroke
    console.warn(`[session-links] ws_input attribution failed: ${String((error && error.message) || error).slice(0, 200)}`);
  }
}

// ------------------------------------------------------------------------------------------------
// The raw-input GATE.
//
// An `input` frame on a socket attributed to session S, aimed at a target T = msg.id ≠ S, is the
// incident's anti-pattern: a script typing keystrokes into another session. The rule refuses it on two
// grounds — T is a LANE of a program whose EM is S (the sanctioned door is memda_program_lane_message,
// never a keystroke), or CTM's own submission blocker refuses the target right now (a dialog, a
// restore, an in-flight prompt). Everything else — an unattributed socket, an owner/browser/phone
// socket, and S === T — keeps today's exact path.
//
// It lives HERE, in the dispatch arrow, rather than inside lib/terminal-input-prepared.js's
// `_handleInputPrepared`: that seam is frozen for size and shared by every input source, and the
// refusal is a property of THIS door only. Every new require below is LAZY and TOLERANT, exactly like
// `_peerProcess()`: tests/prompt-submission-surfaces.test.js runs this file in a VM whose `require`
// stub permits only the module's own siblings, and every resolution failure there must leave keystroke
// delivery byte-for-byte unchanged.
// ------------------------------------------------------------------------------------------------

// The refusal frame's message, verbatim.
const USE_LANE_DOORS_MESSAGE = 'This session is a lane of your program. Send work with memda_program_lane_message, keys with memda_program_lane_key, approvals with memda_program_lane_approval. Raw WebSocket input to a lane is refused.';

// T is a LANE (a `program_members` row with role 'tl') of a program whose EM is S. One row, one
// statement: `LIMIT 1` keeps it a point read, and the JOIN is the same `programs` join
// lib/program/lane-pin.js uses (both tables come from lib/migrations/v64-program-store.js).
const LANE_EM_SQL = "SELECT p.em_ctm_session_id AS em, m.ticket_id AS ticket FROM program_members m"
  + " JOIN programs p ON p.id = m.program_id"
  + " WHERE m.ctm_session_id = ? AND m.role = 'tl' AND p.state = 'active' LIMIT 1";

/**
 * The program store, resolved LAZILY and TOLERANTLY. `resolveProgramDb` is lib/program/membership.js's
 * own resolver (the lib/program/lane-pin.js precedent — never a `server/` import from `lib/`), and the
 * production db module is the lazy fallback. In the sibling-only VM harness both requires throw and the
 * lane question is simply never asked.
 */
let _programReadModule;
function _programRead() {
  if (_programReadModule === undefined) {
    try {
      _programReadModule = {
        resolveProgramDb: require('../program/membership').resolveProgramDb,
        dbModule: require('../../db'),
      };
    } catch {
      _programReadModule = null; // expected: a sibling-only VM harness (or an un-booted store) cannot resolve this
    }
  }
  return _programReadModule;
}

/**
 * The em/ticket pair for T iff T is an ACTIVE lane of a program whose EM is the caller. Never throws:
 * an unreadable store, a missing table or a non-lane row all answer null, so the frame is delivered
 * (the blocker below is the only other gate) rather than refused on an unanswerable question.
 *
 * @returns {null | {ticketId: string}}
 */
function _callerOwnedLane(targetSessionId, callerSessionId) {
  const read = _programRead();
  if (!read) return null;
  const db = read.resolveProgramDb({ dbModule: read.dbModule });
  if (!db || typeof db.prepare !== 'function') return null;
  let row = null;
  try {
    row = db.prepare(LANE_EM_SQL).get(String(targetSessionId || ''));
  } catch (error) {
    // REPORT: an unreadable program store cannot vouch for a lane, so nothing is refused on its account
    console.warn(`[ws/input] lane read failed: ${String((error && error.message) || error).slice(0, 200)}`);
    return null;
  }
  if (!row) return null;
  // A lane of SOMEONE ELSE'S program is not this caller's to refuse: the submission blocker still gates
  // it (the "otherwise" branch), but the lane door belongs to the program's EM.
  if (String(row.em || '') !== String(callerSessionId || '')) return null;
  return { ticketId: row.ticket ? String(row.ticket) : '' };
}

/**
 * CTM's ONE submission blocker (`_remoteTerminalSubmissionBlocker`, server/parts/14-record-runtime.js),
 * read from the remote-sessions deps table exactly the way lib/api/landing-caller.js and
 * lib/api/session-groups.js read `require('./sessions/state')._deps` — a lazy, tolerant reach that is
 * null before boot or in the sibling-only VM harness, never a `server/` import from `lib/`. Resolved
 * FRESH each call (not cached) so the split entry loader's re-require cannot leave a stale handle.
 */
function _submissionBlocker() {
  try {
    const deps = require('../api/remote-sessions/state')._deps;
    if (deps && typeof deps._remoteTerminalSubmissionBlocker === 'function') return deps._remoteTerminalSubmissionBlocker;
  } catch {
    // expected: the remote-sessions state module is not loaded in this context (a VM harness), or its configure() has not run
  }
  return null;
}

/** Run the blocker for T; null when it is unwired, it throws, or it admits the input. */
function _submissionBlockerFor(ctx, targetSessionId, msg) {
  const fn = _submissionBlocker();
  if (typeof fn !== 'function') return null;
  let blocker = null;
  try {
    const session = typeof ctx.getSession === 'function' ? ctx.getSession(targetSessionId) : null;
    blocker = fn(targetSessionId, session, Date.now(), { text: String((msg && msg.data) || '') });
  } catch (error) {
    // REPORT: a blocker fault never turns into a refused keystroke — the frame keeps today's delivery
    console.warn(`[ws/input] submission blocker failed: ${String((error && error.message) || error).slice(0, 200)}`);
    return null;
  }
  return blocker && blocker.error ? blocker : null;
}

/** The refusal frame. A closed socket is answered with nothing (the create-refusal precedent). */
function _sendInputRefusal(ctx, targetSessionId, code, message, ticketId) {
  try {
    if (!ctx.ws || ctx.ws.readyState !== 1 || typeof ctx.send !== 'function') return;
    const frame = {
      type: 'error', id: String(targetSessionId || ''), code: String(code || 'refused'), message: String(message || ''),
    };
    if (ticketId) frame.ticket_id = String(ticketId);
    ctx.send(JSON.stringify(frame));
  } catch (error) {
    // REPORT: an unanswerable refusal is visible and never becomes a thrown handler
    console.warn(`[ws/input] refusal frame failed: ${String((error && error.message) || error).slice(0, 200)}`);
  }
}

/**
 * Today's path for an attributed socket: NO owner-presence note (an agent's script is not the
 * owner, and the owner's own sockets carry an Origin, so they are never attributable), then the
 * passive typed-line journal, the unchanged keystroke delivery, and the passive drive link.
 */
function _deliverAttributedInput(ctx, msg) {
  _noteTypedLine(ctx, msg); // The typed TUI line — a passive journal side path
  const delivery = _deps.handleInput(ctx.ws, msg); // unchanged: the keystroke is delivered as-is
  _noteInputLink(ctx, msg); // The drive/ws_input ledger link — passive, never awaited
  return delivery;
}

/**
 * Today's path for every unattributed socket — an owner browser, a ticket/phone socket, a
 * non-loopback door — byte-for-byte and in the same order as before: presence note, typed line,
 * delivery, link.
 */
function _deliverOrdinaryInput(ctx, msg) {
  _presence()?.noteSocketInput(ctx.ws); // an owner-door keystroke is owner input
  _noteTypedLine(ctx, msg);
  const delivery = _deps.handleInput(ctx.ws, msg); // started FIRST: the keystroke is delivered unchanged
  _noteInputLink(ctx, msg); // The drive/ws_input ledger link — passive, never awaited
  return delivery;
}

/**
 * Gate an `input` frame on an ATTRIBUTABLE (origin-less loopback) socket. Await the cached
 * attribution (one resolution per socket, already cached), and for a caller S ≠ T refuse with
 * `use_lane_doors` when T is S's own lane, else run the submission blocker and refuse with its code.
 * No caller, or S === T, is today's delivery (minus the presence note: an agent script is not the
 * owner). Nothing is written to a PTY on a refusal.
 *
 * Ordering, asserted in tests/session-links.test.js: a promotion triggered by THIS frame's own
 * drive link can make T a lane only after delivery, so the first frame goes through the blocker and a
 * later frame is refused `use_lane_doors`.
 */
async function _gateAttributedInput(ctx, msg, peer, request) {
  const targetSessionId = String((msg && msg.id) || '');
  let callerSessionId = '';
  try {
    const attribution = await peer.attributeWs(ctx.ws, request);
    callerSessionId = attribution && attribution.callerSessionId ? String(attribution.callerSessionId) : '';
  } catch {
    callerSessionId = ''; // expected: an unanswerable attribution is "no caller" — the frame's delivery is untouched
  }
  if (!callerSessionId || !targetSessionId || callerSessionId === targetSessionId) {
    return _deliverAttributedInput(ctx, msg);
  }
  const lane = _callerOwnedLane(targetSessionId, callerSessionId);
  if (lane) {
    _sendInputRefusal(ctx, targetSessionId, 'use_lane_doors', USE_LANE_DOORS_MESSAGE, lane.ticketId);
    return undefined;
  }
  const blocker = _submissionBlockerFor(ctx, targetSessionId, msg);
  if (blocker) {
    _sendInputRefusal(ctx, targetSessionId, blocker.error, blocker.message, undefined);
    return undefined;
  }
  return _deliverAttributedInput(ctx, msg);
}

function configure({
  handleInput,
  handleResumeRetry,
  handleAttachImage,
  handleAttachImageReference,
  handleImageDeliverNow,
  _injectSessionInterrupt,
  submitPromptToSession,
  _sendWsJsonBounded,
  _selectResumePromptChoice,
  RECOVERED_PROMPT_RESCUE_ENABLED,
  _resumeLifecycleCoordinator,
  recordSessionDiagnostic,
} = {}) {
  _deps = {
    handleInput,
    handleResumeRetry,
    handleAttachImage,
    handleAttachImageReference,
    handleImageDeliverNow,
    _injectSessionInterrupt,
    submitPromptToSession,
    _sendWsJsonBounded,
    _selectResumePromptChoice,
    RECOVERED_PROMPT_RESCUE_ENABLED,
    _resumeLifecycleCoordinator,
    recordSessionDiagnostic: typeof recordSessionDiagnostic === 'function' ? recordSessionDiagnostic : null,
  };
}

/**
 * Is this ctx a
 * PEER-RELAYED socket — one an authenticated hub dialled in on? Only those carry a relayed
 * `submit-prompt`; a local browser socket carries no peer instance id and is never traced here.
 * (The local below is named `conn`, not the connection-closure word the parity scan rejects, because
 * tests/ws-router-parity.test.js cannot tell such a local apart from the closure-captured state it
 * exists to catch.)
 */
function _isPeerRelayed(ctx) {
  const conn = ctx && ctx.ws && ctx.ws.auth;
  return !!(conn && (conn.peerInstanceId || conn.peer_instance_id));
}

/** The box-side receipt trace for a relayed submit — no delivery behaviour changes. */
function _recordRelayedSubmit(ctx, msg) {
  if (!_deps.recordSessionDiagnostic || !_isPeerRelayed(ctx)) return;
  try {
    // Required lazily, inside the guard: tests/prompt-submission-surfaces.test.js runs this file in a
    // VM whose `require` stub permits ONLY the module's own siblings, and its submit-prompt dispatch
    // has no diagnostics dep, so this line never runs there.
    const crypto = require('node:crypto');
    _deps.recordSessionDiagnostic(String(msg.id || ''), 'relayed-submit-received', {
      cmid: crypto.createHash('sha256').update(String(msg.clientMessageId || '')).digest('hex').slice(0, 12),
      dup: msg.dup === true,
      reason: String(msg.retransmitReason || '').slice(0, 40),
    });
  } catch {
    // expected: a diagnostics-sink fault must never break a relayed prompt submission
  }
}

function handleInterruptSession(ctx, msg) {
  _presence()?.noteSocketInput(ctx.ws); // an interrupt is owner input
  const session = ctx.getSession(String(msg.id || ''));
  const result = _deps._injectSessionInterrupt(session, 'ui');
  if (ctx.ws.readyState === 1) {
    ctx.send(JSON.stringify({ type: 'session-interrupt-result', id: msg.id, ...result }));
  }
  return result;
}

async function handleSubmitPrompt(ctx, msg) {
  _presence()?.noteSocketInput(ctx.ws); // a submitted prompt is owner input
  _recordRelayedSubmit(ctx, msg); // The box-side receipt trace for a relayed submit
  // The root prompt flow owns every submit-prompt-status reply (owner-fenced, exceptions
  // answered there), so this handler only records accepted human input.
  const result = await _deps.submitPromptToSession(ctx.ws, msg.id, msg.data, {
    clientMessageId: msg.clientMessageId,
    attachments: msg.attachments,
    source: msg.source,
    // The relayed frame's origin stamp, minted by the hub that owns the owner door.
    // It is honoured ONLY against the machine-principal socket it arrived on (lib/root-prompt-flow.js
    // -> lib/prompt-origin-stamp.js#honourOriginStamp) and is never request-supplied authority.
    originStamp: msg.originStamp,
    wsReceivedAt: msg._wsReceivedAt,
  });
  // Only an ACCEPTED submission is human input: a blocked/failed submit answered
  // nothing to the agent, so a parked wait must keep sleeping through it.
  if (result && result.ok === true) emitHumanSubmit(msg.id);
  return result;
}

async function handleResumePromptSelect(ctx, msg) {
  const result = await _deps._selectResumePromptChoice(ctx.ws, String(msg.id || ''), msg, msg);
  if (ctx.ws.readyState === 1) {
    ctx.send(JSON.stringify({ type: 'resume-prompt-result', id: msg.id, requestId: msg.requestId || '', ...result }));
  }
}

async function handleRevalidateRecoveredPrompt(ctx, msg) {
  const session = ctx.getSession(String(msg.id || ''));
  const result = !_deps.RECOVERED_PROMPT_RESCUE_ENABLED
    ? { ok: false, error: 'recovered_prompt_rescue_disabled' }
    : !session
      ? { ok: false, error: 'session_not_found' }
      : await _deps._resumeLifecycleCoordinator.revalidateRecoveredPrompt(session);
  if (ctx.ws.readyState === 1) {
    ctx.send(JSON.stringify({
      type: 'recovered-prompt-revalidate-result',
      id: msg.id,
      requestId: msg.requestId || '',
      ...result,
    }));
  }
  return result;
}

function register() {
  registerWsHandlers('input', {
    'input': async (ctx, msg) => {
      // An ATTRIBUTABLE socket is an origin-less loopback AGENT script, never the owner
      // door (the owner's browser always sends an Origin, so it is not attributable) — it neither
      // refreshes owner presence nor writes to another session's PTY unguarded. Every other socket
      // takes today's exact path (_deliverOrdinaryInput), byte for byte.
      const sock = ctx && ctx.ws;
      const request = (sock && sock._ctmRequest) || null;
      const peer = _peerProcess();
      const attributable = !!(peer && typeof peer.isAttributableWs === 'function'
        && peer.isAttributableWs(sock, request));
      if (!attributable) return _deliverOrdinaryInput(ctx, msg);
      return _gateAttributedInput(ctx, msg, peer, request);
    },
    'interrupt-session': async (ctx, msg) => handleInterruptSession(ctx, msg),
    'submit-prompt': async (ctx, msg) => handleSubmitPrompt(ctx, msg),
    'resume-prompt-select': async (ctx, msg) => handleResumePromptSelect(ctx, msg),
    'revalidate-recovered-prompt': async (ctx, msg) => handleRevalidateRecoveredPrompt(ctx, msg),
    'resume-retry': async (ctx, msg) => _deps.handleResumeRetry(ctx.ws, msg),
    'attach-image': async (ctx, msg) => _deps.handleAttachImage(ctx.ws, msg),
    'attach-image-reference': async (ctx, msg) => _deps.handleAttachImageReference(ctx.ws, msg),
    'image-deliver-now': async (ctx, msg) => _deps.handleImageDeliverNow(ctx.ws, msg),
  });
}

module.exports = { configure, register };
