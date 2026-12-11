'use strict';

// The two cross-machine session-ask ops, as handlers on the EXISTING program peer transport.
//
//   ask.deliver (ORIGIN -> TARGET, lib/program/session-asks.js#createRemoteAsk sends it)
// The target machine resolves `to` against its OWN sessions, writes the ask row with the SAME id
// the origin's shadow row carries, and enqueues the ordinary local `session.ask` event — so the
// delivered text is exactly the local path's, unchanged.
// ask.settle (TARGET -> ORIGIN, the target's outbox drain sends it, lib/program/events.js)
// The origin settles its shadow row and wakes the asker with the usual local `session.reply`
//     event. Accepted only when the hub-attested source machine equals the shadow row's
//     `to_machine_instance_id`, so one machine can never settle another machine's ask.
//
// WHY THE CHECKS ARE HERE. The origin cannot see this machine's sessions (its catalog row is a list,
// not a runtime verdict), so "does that session exist HERE" is answered exactly once, by the machine
// that knows (the same rule lib/program/peer-handlers.js's program.join states for adoption). Every
// refusal is a RESULT (`{ok:false, code}`), never a thrown error: the origin's caller needs the code
// to type its own refusal and to settle its shadow row.
//
// IDENTITY: `callCtx.machineInstanceId` is the ORIGIN machine, hub-attested (lib/program/peer-transport.js's
// RELAY IDENTITY note) — it is what the target records in `from_machine_instance_id` and what the
// origin checks against `to_machine_instance_id`. Nothing here re-derives it.
//
// An ask is never approval. Nothing in this module grants anything: it writes an ask row and
// enqueues the same `session.ask` event the local path writes, delivered by a `source:'program-events'`
// CTM submission, which lib/program/grants.js#attestOwnerWords refuses to read as the owner's words.

const { resolveTarget, OPEN_STATES, ASK_SETTLE_KIND } = require('./session-asks');
const { sessionExistsIn } = require('./program-ops');
const { resolveProgramDb } = require('./membership');
// The ONE sender resolver.
const { senderTitle } = require('./sender-identity');
// The VERIFY half.
// Every stapled entry the op carries is checked here, against the key THIS machine pins for
// `record.origin`, and the verdicts — never the peer's own copy — go into the local event payload.
const { citedIds, verifyEntry } = require('../object-attestation');

/**
 * The CTM-only `ref_checks` for ONE incoming message — one `verifyEntry`
 * result per id the text cites, in FIRST-SEEN order (the same ≤5 the sender staples).
 *
 * `args.ref_checks` is NEVER read: a peer supplies no verdicts. An id with no stapled entry at
 * all is `unverifiable`/`no_record` with THIS machine as the origin — the honest reading of "the far
 * side said nothing about this id", never the local store's "not found".
 *
 * @param {string} text the peer-written question/answer
 * @param {Array<object>} attestations `args.ref_attestations` (unknown shape — every entry is guarded)
 * @param {string} askId the op's own `ask_id`
 * @param {{machineInstanceId?:string}} callCtx the hub-attested SENDER machine
 * @param {object} deps the handler deps (`memberKeyFor`, `now`)
 * @returns {Array<{id:string, verdict:string, reason?:string, origin:string, row?:object}>}
 */
function refChecksFor(text, attestations, askId, callCtx, deps) {
  const ids = citedIds(text);
  if (!ids.length) return [];
  const byId = new Map();
  for (const entry of Array.isArray(attestations) ? attestations : []) {
    const record = entry && typeof entry === 'object' ? entry.record : null;
    const id = record ? String(record.id || '') : String((entry && entry.id) || '');
    if (id && !byId.has(id)) byId.set(id, entry);
  }
  const origin = String((callCtx && callCtx.machineInstanceId) || '');
  let at = Date.now();
  try {
    at = Number(deps.now());
    if (!Number.isFinite(at)) at = Date.now();
  } catch {
    at = Date.now(); // expected: no clock wired -> the wall clock (the record's own window decides)
  }
  return ids.map((id) => {
    const entry = byId.get(id);
    // the `no_record`: the sender's message cited an id it stapled nothing for.
    if (!entry) return { id, verdict: 'unverifiable', reason: 'no_record', origin };
    return verifyEntry(entry, { citedId: id, askId, keyFor: deps.memberKeyFor, now: at });
  });
}

/** The never-a-UUID fallback the two peer envelope writers share. */
function shortName(id) {
  const value = String(id === undefined || id === null ? '' : id).trim();
  return value ? `session ${value.slice(0, 8)}` : 'unknown session';
}

/** The idempotency key of a delivery: `ask_id`, or '' when the caller named none. */
function askIdOf(args) {
  const a = args && typeof args === 'object' ? args : {};
  return String(a.ask_id || a.askId || '').trim();
}

// A terminal verdict's machine-readable
// `reason` is short by construction (`no_reply`, `not_understood`, `target_unreachable:<code>`), so the
// hop home clips it rather than trusting the far side's length.
const REASON_MAX = 200;

/**
 * The `reason` a settle op carries home, verbatim — any non-empty string, trimmed and clipped
 * to `REASON_MAX` — or '' when the op named none. `not_understood` is an ordinary case of this rule and
 * keeps its exact value.
 */
function forwardedReason(value) {
  const text = String(value === undefined || value === null ? '' : value).trim();
  return text ? text.slice(0, REASON_MAX) : '';
}

/** The target the ORIGIN asked for, verbatim (a session id, a URL, or an exact title). */
function toOf(args) {
  const a = args && typeof args === 'object' ? args : {};
  return String(a.to === undefined || a.to === null ? '' : a.to).trim();
}

/** Epoch ms → the store's own integer, never a throw. */
function toInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/** The core handle the ask rows live on. Never throws; a caller with no handle gets null. */
function programDb(deps) {
  try {
    const named = typeof deps.db === 'function' ? deps.db() : deps.db;
    if (named && typeof named.prepare === 'function') return named;
    // The production bundle passes `dbModule` (server/init/13.js), not a handle — the same resolution
    // lib/program/peer-handlers.js#programDb makes, so both handlers read one handle.
    return resolveProgramDb(deps);
  } catch {
    return null; // expected: no program handle resolves -> the handler answers from the store alone
  }
}

/**
 * The LOCAL session facts `resolveTarget` reads, derived from this process's own readers.
 * The runtime session map is the liveness truth (a session that is not in it cannot be woken); the
 * `ctm_sessions` row is the durable fallback, exactly as lib/api/session-asks.js#defaultSessionFacts
 * reads it. NOTHING here considers a MIRROR row — a target that lives on another machine is
 * `target_not_found` here, which is the whole point of routing the ask to ITS machine.
 */
function localSessionFacts(deps) {
  const runtime = typeof deps.getSession === 'function' ? deps.getSession : () => null;
  const live = (id) => {
    try {
      return runtime(String(id)) || null;
    } catch {
      return null; // expected: a registry fault is "no such session here", never a throw
    }
  };
  const alive = (session) => Boolean(session) && session.status !== 'exited' && session.status !== 'closed';
  const rowFor = (id) => {
    const db = programDb(deps);
    if (!db || typeof db.prepare !== 'function') return null;
    try {
      // `user_renamed` rides along — it is the resolver's first title candidate.
      return db.prepare('SELECT id, title, user_renamed FROM ctm_sessions WHERE id = ?').get(String(id)) || null;
    } catch {
      return null; // expected: a database with no ctm_sessions table has no row to read
    }
  };
  return {
    // The names lib/program/session-asks.js#resolveTarget reads — the same `sessionExists` /
    // `sessionTitle` / `sessionsByTitle` keys lib/api/session-asks.js#askDeps maps its own facts onto.
    sessionExists: (id) => {
      if (alive(live(id))) return true;
      if (typeof deps.sessionStatusFor === 'function') {
        try {
          return sessionExistsIn(programDb(deps), id, deps.sessionStatusFor);
        } catch {
          return false; // expected: no core handle -> the id is not a session this machine can wake
        }
      }
      return Boolean(rowFor(id));
    },
    // The runtime-only read is gone — the ONE resolver reads the row too, so this
    // peer reader can no longer answer '' (or the raw id) for a session whose title is set.
    sessionTitle: (id) => senderTitle(id, { runtimeSession: (value) => live(value), dbRow: (value) => rowFor(value) }),
    sessionsByTitle: (title) => {
      const wanted = String(title || '');
      const listed = typeof deps.listSessions === 'function' ? deps.listSessions() : null;
      if (Array.isArray(listed)) {
        return listed
          .filter((session) => session && String(session.title || '') === wanted)
          .map((session) => ({ ctmSessionId: String(session.id), title: wanted }));
      }
      const db = programDb(deps);
      if (!db || typeof db.prepare !== 'function') return [];
      try {
        return db.prepare('SELECT id, title FROM ctm_sessions WHERE title = ?').all(wanted)
          .map((row) => ({ ctmSessionId: String(row.id), title: String(row.title || '') }));
      } catch {
        return []; // expected: no ctm_sessions table -> no title index, nothing matches by title
      }
    },
  };
}

/**
 * `ask.deliver` (TARGET side): create the ask row HERE, deliver it locally, answer with the
 * binding the origin's shadow row needs.
 *
 * IDEMPOTENT ON `ask_id`: a delivery this machine already
 * applied is answered from its OWN row — a resend after a lease expiry is the same ask, and the row is
 * already bound.
 *
 * @param {object} args {ask_id, to, question, expires_at_ms, from_ctm_session_id, from_title}
 * @param {{callerSessionId:string, machineInstanceId:string}} callCtx the hub-attested ORIGIN
 * @returns {Promise<{ok:true, to_ctm_session_id:string, to_title:string, machine_instance_id:string}
 *   | {ok:false, code:string}>}
 */
async function askDeliverHandler(args, callCtx, deps) {
  const a = args && typeof args === 'object' ? args : {};
  const ctx = callCtx && typeof callCtx === 'object' ? callCtx : {};
  const askId = askIdOf(a);
  const to = toOf(a);
  if (!askId) return { ok: false, code: 'invalid_request' };
  if (!to) return { ok: false, code: 'target_not_found' };

  // FIRST: a delivery this machine already applied is answered from the ROW, whatever has happened
  // to the target session since — a resend must never re-decide, and the id is the same ask.
  const existing = await readAsk(deps, askId);
  if (existing) return bindingOf(existing, deps);

  const facts = localSessionFacts(deps);
  let target;
  try {
    target = resolveTarget(to, facts);
  } catch (error) {
    // A refusal here is the target machine's own verdict — relayed verbatim (never re-spelled), and
    // never a throw: the origin's caller turns it into its typed refusal.
    return { ok: false, code: String((error && error.code) || 'target_not_found') };
  }

  // the abuse cap, keyed by the ASKING session (which lives on the origin machine): the same three
  // open asks per pair the local path allows, counted on the machine that holds the rows.
  const open = await deps.mutate('sessionAskOpenCount', {
    fromCtmSessionId: String(a.from_ctm_session_id || ctx.callerSessionId || ''),
    toCtmSessionId: target.ctmSessionId,
  });
  if (Number((open && open.count) || 0) >= 3) return { ok: false, code: 'too_many_open_asks' };

  const now = deps.now();
  const created = await deps.mutate('sessionAskCreate', {
    id: askId,
    // The asker is on the ORIGIN machine — its session id is hub-attested, never a field this handler
    // re-derives, and it is what the reply's outbox row addresses.
    fromCtmSessionId: String(a.from_ctm_session_id || ctx.callerSessionId || ''),
    toCtmSessionId: target.ctmSessionId,
    question: String(a.question == null ? '' : a.question),
    createdAtMs: now,
    expiresAtMs: toInt(a.expires_at_ms, now),
    // The ORIGIN machine, hub-attested. Its presence is what makes the settle travel home.
    fromMachineInstanceId: String(ctx.machineInstanceId || ''),
  });
  void created;
  // The VERIFIED verdicts for the ids the question cites — computed here, on the
  // machine that read the words, and written into the local payload (never taken from the peer).
  const refChecks = refChecksFor(String(a.question == null ? '' : a.question), a.ref_attestations, askId, ctx, deps);
  // The ONE local delivery: exactly the event the local path enqueues (unchanged renderer, unchanged
  // envelope), through the same store op the drain reads.
  await deps.mutate('programEventEnqueue', {
    programId: String(deps.askProgramId || 'session-asks'),
    targetCtmSessionId: target.ctmSessionId,
    kind: 'session.ask',
    payloadJson: JSON.stringify({
      ask_id: askId,
      from: String(a.from_ctm_session_id || ctx.callerSessionId || ''),
      from_title: fromTitleFor(a, ctx, deps),
      // The origin's identity line rides the op, so the target's ask block names its
      // sender's role, program and machine exactly as a local ask would.
      ...(String(a.from_line || '').trim() ? { from_line: String(a.from_line).trim() } : {}),
      question: String(a.question == null ? '' : a.question),
      // Omitted entirely for a message that cites nothing — today's payload, byte-identical.
      ...(refChecks.length ? { ref_checks: refChecks } : {}),
    }),
    nextRetryAtMs: now,
    createdAtMs: now,
  });
  return {
    ok: true,
    to_ctm_session_id: target.ctmSessionId,
    to_title: target.title,
    machine_instance_id: String(deps.selfInstanceId ? deps.selfInstanceId() : ''),
  };
}

/**
 * The envelope's `from` on the target side. The origin rendered its own title and sent it; the
 * machine display name is added when this machine knows it, so the target reads WHO asked rather than
 * a bare id. An unknown display name leaves the title exactly as the origin wrote it.
 */
function fromTitleFor(args, callCtx, deps) {
  // The origin already rendered a title that is never a raw UUID; the fallback for a
  // previous origin (or a hand-made op) is `session <id8>`, never the 36-char id it used to be.
  const title = String(args.from_title || '').trim() || shortName(args.from_ctm_session_id || callCtx.callerSessionId);
  if (typeof deps.machineDisplayName !== 'function') return title;
  let name = '';
  try {
    name = String(deps.machineDisplayName(String(callCtx.machineInstanceId || '')) || '').trim();
  } catch {
    name = ''; // expected: no registry row for the origin machine -> the title stands alone
  }
  return name ? `${title} on ${name}` : title;
}

/** The ask row `id` as the store hands it, or null. */
async function readAsk(deps, askId) {
  try {
    const found = await deps.mutate('sessionAskGet', { id: askId });
    return found && found.ask ? found.ask : null;
  } catch {
    return null; // expected: no session_asks table yet -> the delivery is new, never a throw
  }
}

/** The binding the origin's shadow row is pinned to, read off THIS machine's own row. */
function bindingOf(ask, deps) {
  const toSessionId = String(ask.toCtmSessionId || '');
  const title = localSessionFacts(deps).sessionTitle(toSessionId);
  return {
    ok: true,
    to_ctm_session_id: toSessionId,
    to_title: String(title || '') || toSessionId,
    machine_instance_id: String(deps.selfInstanceId ? deps.selfInstanceId() : ''),
  };
}

/**
 * `ask.settle` (ORIGIN side): accept the target's verdict on the shadow row and wake the asker.
 *
 * ACCEPTED ONLY WHEN the hub-attested source machine IS the machine the shadow was bound to
 * (`to_machine_instance_id`), so a machine that happens to know the id cannot settle another machine's
 * ask. IDEMPOTENT: an ask already settled answers `{ok:true, duplicate:true}` and changes nothing.
 * @param {object} args {ask_id, state, answer, from_title, reason} — `reason` is the terminal word
 * (`no_reply` | `not_understood` | `target_unreachable:<why>`), forwarded verbatim into the local reply
 * @param {{callerSessionId:string, machineInstanceId:string}} callCtx the hub-attested TARGET machine
 * @returns {Promise<{ok:true, settled:true, duplicate?:boolean} | {ok:false, code:string}>}
 */
async function askSettleHandler(args, callCtx, deps) {
  const a = args && typeof args === 'object' ? args : {};
  const ctx = callCtx && typeof callCtx === 'object' ? callCtx : {};
  const askId = askIdOf(a);
  if (!askId) return { ok: false, code: 'invalid_request' };
  const ask = await readAsk(deps, askId);
  if (!ask) return { ok: false, code: 'not_ask_target' };
  // Only the machine the shadow was BOUND to may settle it.
  if (String(ask.toMachineInstanceId || '') !== String(ctx.machineInstanceId || '')) {
    return { ok: false, code: 'not_ask_target' };
  }
  const state = String(a.state || 'answered');
  if (!['answered', 'needs_owner', 'declined', 'unanswered', 'expired'].includes(state)) {
    return { ok: false, code: 'invalid_request' };
  }
  if (!OPEN_STATES.includes(String(ask.state || ''))) return { ok: true, settled: true, duplicate: true };
  // EVERY non-empty reason the settle op carries travels home into the local reply
  // widened from the `not_understood`-only rule, which dropped the `target_unreachable:<why>`
  // verdict lib/program/ask-undeliverable.js#failAskRow sends home for a cross-machine asker.
  const reason = forwardedReason(a.reason);
  // The same verify pass, on the REPLY leg — the answer's cited ids checked against
  // the key this machine pins for their origin. `ctx.machineInstanceId` is this machine (the replier's)
  // which is what an uncovered id's `origin` names.
  const refChecks = refChecksFor(String(a.answer == null ? '' : a.answer), a.ref_attestations, askId, ctx, deps);
  // The guarded settle AND the asker's `session.reply` are ONE store transaction
  // (`sessionAskSettle`'s `reply` argument), so a settle that loses a concurrent race writes NO reply
  // row, and a reply insert that throws rolls the settle back. The reply is the SAME local
  // `session.reply` event the local settle enqueues, on this machine where the
  // asker runs; its columns and values are exactly `programEventEnqueue`'s, written by the store op.
  const settled = await deps.mutate('sessionAskSettle', {
    id: askId,
    state,
    answer: a.answer === undefined || a.answer === null ? null : String(a.answer),
    settledAtMs: deps.now(),
    reply: {
      programId: String(deps.askProgramId || 'session-asks'),
      targetCtmSessionId: String(ask.fromCtmSessionId || ''),
      kind: 'session.reply',
      payloadJson: JSON.stringify({
        ask_id: askId,
        from: String(ask.toCtmSessionId || ''),
        // `session <id8>` is the fallback here too — a raw 36-char id is never a label.
        from_title: String(a.from_title || '').trim() || shortName(ask.toCtmSessionId),
        // The identity line the target machine rendered travels home with the verdict.
        ...(String(a.from_line || '').trim() ? { from_line: String(a.from_line).trim() } : {}),
        // The replier's `not_understood` reason — now one case of the general rule.
        ...(reason ? { reason } : {}),
        state,
        answer: a.answer === undefined || a.answer === null ? null : String(a.answer),
        // Absent for an answer that cites nothing — today's reply payload, byte-identical.
        ...(refChecks.length ? { ref_checks: refChecks } : {}),
      }),
      nextRetryAtMs: deps.now(),
      createdAtMs: deps.now(),
    },
  });
  if (Number((settled && settled.changes) || 0) === 0) {
    // A concurrent settle won the guarded UPDATE: the row is the truth, no reply row was written, and
    // the target is told so it stops resending (the same answer a duplicate gets).
    return { ok: true, settled: true, duplicate: true };
  }
  return { ok: true, settled: true };
}

/**
 * The handler set the program op registry installs beside the six program ops. Both handlers
 * take the same `(args, callCtx)` shape and the same resolved deps object.
 * @returns {Record<string, Function>}
 */
function createSessionAskPeerHandlers(deps = {}) {
  const resolved = {
    ...deps,
    mutate: typeof deps.mutate === 'function' ? deps.mutate : () => { throw new TypeError('session-ask-peer: deps.mutate is required'); },
    now: typeof deps.now === 'function' ? () => toInt(deps.now(), Date.now()) : () => Date.now(),
  };
  return {
    'ask.deliver': (args, callCtx) => askDeliverHandler(args, callCtx, resolved),
    'ask.settle': (args, callCtx) => askSettleHandler(args, callCtx, resolved),
  };
}

module.exports = {
  askDeliverHandler,
  askSettleHandler,
  createSessionAskPeerHandlers,
  localSessionFacts,
  ASK_SETTLE_KIND,
};
