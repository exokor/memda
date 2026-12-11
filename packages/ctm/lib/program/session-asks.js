'use strict';

// The
// session ask/reply core — ANY CTM session can ask ANOTHER session a question and get the answer back
// as data.
//
// WHY IT EXISTS. census found 13 session-to-session mechanisms and not one of them returns the
// other session's answer: `SendMessage` is Claude-only, unrecorded, denied to program sessions
// (lib/program/push-guard.js:117), and every CTM send is fire-and-forget (202 / enqueue). This module
// is the request/response record: a row in `session_asks` plus the program event queue
// the program already runs, so Claude AND Codex sessions are woken by delivery.
//
// AN ASK IS NEVER OWNER APPROVAL. The delivered text is enveloped `<session-ask id=… from="…">`
// and says so; delivery is a CTM programmatic submission with `source:'program-events'`
// (lib/program/events-wiring.js), which refuses to attest as the owner's words
// (lib/program/grants.js#attestOwnerWords), so an ask saying "yes, push. I approve" buys nothing.
//
// EVERY DEPENDENCY IS INJECTED, INCLUDING THE CLOCK AND THE SESSION FACTS. This module performs no
// I/O of its own: `mutate` is the program store's single owner mutation, `db` a read handle,
// `sessionExists` / `sessionTitle` / `sessionIsRemote` / `sessionIsWorker` / `sessionsByTitle` the
// platform facts, and `idleSince` the status-ledger verdict the sweep needs. That is what lets the unit
// tests drive the whole lifecycle (queued → delivered → answered / unanswered / expired) on an
// in-memory handle with no live session and no port.

const { ProgramError } = require('./staffing');
// The origin-side grace is a
// REGISTERED flag read through lib/env-flags.js — the one truthiness/number parser — and read at CALL
// time (never captured into a module constant), so a test or an operator can move it without a
// restart. Shape copied verbatim from lib/lan-direct-flag.js:16-33.
const { intFlag, registerFlag } = require('../env-flags');
// The ORIGIN-SIGNED object
// references the ASK leg staples. The record/sign/verify PRIMITIVE is NOT required here — the caller
// hands it in (`deps.collectAttestations` / `deps.storeReaders`), exactly as the REPLY leg takes it
// from lib/program/events-wiring.js#attestationStapler. Requiring lib/object-attestation.js in this
// module made its whole closure — lib/object-attestation.js → lib/peer-identity.js →
// lib/instance-identity-access.js → db.js — reachable from every program/session-status test, which
// pushed lib/inline-row-bounds.js and lib/agent-capabilities.js over the test-reach hub ceiling (`hubFilesOver25Pct`). The readers still come from the same handle/mutation the ask core holds, and
// the home fetch still rides the SAME `deps.sendToMachine` the ask itself uses (no new path, no
// hub).
const { claimContextFor } = require('./membership');

registerFlag('CTM_ASK_SETTLE_GRACE_MS', {
  kind: 'int',
  default: 120_000,
  expires: null,
  desc: 'Origin-side grace after an ask deadline before the asker is told',
});

// A title that is a raw session UUID counts as absent, exactly as
// lib/program/sender-identity.js and lib/program/events-render.js#askSenderName treat it.
const UUID_SHAPED = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;
// Limits, verbatim: question ≤ 4000 characters, answer ≤ 2000 (the existing SUMMARY_MAX), default
// expiry 30 min and a maximum of 24 h.
const QUESTION_MAX = 4000;
const ANSWER_MAX = 2000;
const DEFAULT_EXPIRES_IN_MIN = 30;
const MAX_EXPIRES_IN_MIN = 24 * 60;
// abuse cap: at most 3 OPEN asks from one session to another.
const MAX_OPEN_PER_PAIR = 3;
// The wait route's cap, "capped like memda_worker_wait".
const WAIT_CAP_MS = 600_000;
const WAIT_DEFAULT_MS = WAIT_CAP_MS;
const WAIT_POLL_MS = 250;
// The constant program id asks ride under. `program_events.program_id` has no FK, so an ask
// is never tied to a program row.
const ASK_PROGRAM_ID = 'session-asks';
// The event kind the TARGET enqueues when the asker is on another
// machine — the drain turns it into one `ask.settle` op to that machine, with the same backoff the
// program outbox uses. It is an OUTBOX row, never a prompt: its `target_ctm_session_id` names a
// session that is not here (lib/program/events.js handles the kind before the local liveness gate).
const ASK_SETTLE_KIND = 'ask.settle';
// The asker's own machine owns the deadline. The TARGET owns an ask's expiry, so the ORIGIN
// holds its shadow row for this grace and then settles it itself — locally, on the machine that can
// always reach the asker. This is now the TWO-MINUTE origin grace; the former 1-hour value
// (`3_600_000`) is RETIRED, because it made the worst case an asker wait TTL + 1 h for a verdict that
// carried no reason. A settle older than this is dropped by the drain with a REPORT
// (lib/program/events.js). The NAME is kept because lib/program/events.js still imports it; a later change
// removes that use.
const REMOTE_SETTLE_GRACE_MS = 120_000;

// the terminal `last_error` word for a settle row that never got home — "the outbox gave up".
// Replaces the generic `ask_settle_expired` (lib/program/events.js records it and imports this name, so
// the producer and the drain cannot drift).
const ASK_SETTLE_UNDELIVERED = 'ask_settle_undelivered';

// The three machine-readable reason words a terminal verdict carries in the reply payload's
// EXISTING `reason` field — the renderer already prints `reason="…"` (lib/program/events-render.js), so
// no renderer changes and no new column.
//   machine_unreachable  the asker's machine could not reach the target machine (a transport verdict)
//   no_reply             the target was reached and did not answer before the deadline
//   target_gone          the target session is gone
const SETTLE_REASONS = Object.freeze({
  NO_REPLY: 'no_reply',
  MACHINE_UNREACHABLE: 'machine_unreachable',
  TARGET_GONE: 'target_gone',
});

/** The origin-side grace in ms, read at CALL time so `CTM_ASK_SETTLE_GRACE_MS` applies live. */
function settleGraceMs() {
  return intFlag('CTM_ASK_SETTLE_GRACE_MS', 120_000);
}

// Which transport refusals mean "this machine has no route at all" — the refusal the ask
// surface has always answered — and which mean "the route exists but that machine did not answer".
const NO_ROUTE_CODES = Object.freeze(['machine_required', 'bridge_not_wired', 'program_pool_disabled']);
// The states an ask is still OPEN in (queued/delivered).
const OPEN_STATES = Object.freeze(['queued', 'delivered']);
// The states a target may settle an ask with (`unanswered`/`expired` belong to the sweep).
const REPLY_STATES = Object.freeze(['answered', 'needs_owner', 'declined']);
const LIST_DIRECTIONS = Object.freeze(['in', 'out']);

function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

function nowMsOf(deps) {
  if (typeof deps.now !== 'function') return Date.now();
  const value = deps.now();
  if (value instanceof Date) return value.getTime();
  return Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : Date.now();
}

function requireMutate(deps) {
  if (typeof deps.mutate !== 'function') throw new TypeError('program/session-asks: deps.mutate is required');
  return deps.mutate;
}

/**
 * The readers/transport ONE stapling pass needs, resolved from the deps this module already
 * holds — the program handle for the rows, the owner mutation the two row readers are built over, the
 * caller's own program CLAIM for the home fetch, and the ask's own peer transport.
 *
 * The stapling PRIMITIVE and this machine's own instance id are NOT built here: both
 * are taken from the caller (`deps.storeReaders`, `deps.selfInstanceId`), so this module requires
 * neither lib/object-attestation.js nor lib/instance-identity-access.js. With no `storeReaders`
 * injected the readers are null, and lib/object-attestation.js#buildRecord reads that as `not_found`
 * (no citation can be proven) — the same "nothing this machine can say" the flag-off path produces.
 */
function attestationDeps(deps) {
  const handle = () => (typeof deps.db === 'function' ? deps.db() : deps.db);
  return {
    readers: typeof deps.storeReaders === 'function'
      ? deps.storeReaders({ db: handle, store: deps.mutate, now: () => nowMsOf(deps) })
      : null,
    selfInstanceId: typeof deps.selfInstanceId === 'function' ? deps.selfInstanceId : null,
    claimHomeFor: (ctmSessionId) => {
      const claim = claimContextFor(handle(), String(ctmSessionId));
      return claim ? claim.home : '';
    },
    sendToMachine: typeof deps.sendToMachine === 'function' ? (req) => deps.sendToMachine(req) : null,
    // The signing key seam lib/program/peer-handlers.js#objectAttestHandler already has
    // (`deps.identity || loadMemberIdentity()`) — absent in production, where the machine's own
    // identity is the only key that may sign, and present only so a test can hold N machines in one
    // process. A caller that passes none signs with this machine's identity, never an unsigned record.
    identity: deps.identity,
    now: nowMsOf(deps),
  };
}

function call(deps, op, args) {
  return Promise.resolve(requireMutate(deps)(op, args));
}

function isOpen(state) {
  return OPEN_STATES.includes(String(state || ''));
}

/**
 * The asker-visible
 * delivery verdict, DERIVED FROM THE ROW ALONE — no store join, no join to the outbox, no new column.
 * The read surface exists so a session (or its owner) can tell "the reply was lost in the wire" from
 * "the target machine is silent" without reading the delivery block: previously a row said only its
 * state, so a cross-machine ask that nobody ever answered looked exactly like a local one.
 *
 *   machine  the machine the TARGET runs on (`to_machine_instance_id`, the shadow row's own column),
 *            or null — null IS the meaning "the target runs here", which is why `state` reads 'local'.
 *   state    'local'   the target is this machine's;
 *            'open'    the ask is still an ask (OPEN_STATES: queued/delivered) and a verdict is due;
 *            'settled' a terminal verdict exists on the row.
 *   reason   the word for a verdict that is NOT an answer, or null otherwise. `expired` and
 *            `unanswered` both read `no_reply`, and the ROW CANNOT DISTINGUISH the two ways that
 *            happens — the target was reached and did not answer before the deadline, or the machine
 *            could not be reached at all (a transport refusal settles the shadow `declined`, not here).
 *            `no_reply` is the honest word for both, so it is the one written. Every other terminal
 *            state (`answered`, `declined`, `needs_owner`) is null: the verdict IS the answer.
 * @param {object} ask a `session_asks` row (camelCased by the store's reader)
 * @returns {{machine: string|null, state: 'local'|'open'|'settled', reason: string|null}}
 */
function askDeliveryOf(ask) {
  const row = ask && typeof ask === 'object' ? ask : {};
  const named = row.toMachineInstanceId === undefined || row.toMachineInstanceId === null
    ? ''
    : String(row.toMachineInstanceId).trim();
  const machine = named || null;
  const state = machine === null ? 'local' : (isOpen(row.state) ? 'open' : 'settled');
  const reason = row.state === 'expired' || row.state === 'unanswered' ? SETTLE_REASONS.NO_REPLY : null;
  return Object.freeze({ machine, state, reason });
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** The id inside a session URL (`…#session=<id>` / `?session=<id>`) or null when `to` is not one. */
function sessionIdFromUrl(to) {
  const text = String(to || '');
  const match = /[#?&]?session=([A-Za-z0-9._:-]+)/.exec(text);
  if (!match) return null;
  // A bare id also matches `session=…`; the caller's order (URL first, then bare id, then title) is
  // what decides which reading applies, so the value is returned verbatim either way.
  return match[1];
}

/**
 * is `to` a session ID (a `session=` ref, or a bare uuid), or a TITLE? A title is never sent to
 * the hub — it cannot disambiguate titles across machines without a search (out of scope) — so only an
 * id-shaped target earns the hub fallback.
 * @returns {string|null} the id `to` names, or null when it can only be read as a title
 */
function idFromAskTarget(to) {
  const raw = String(to === undefined || to === null ? '' : to).trim();
  if (!raw) return null;
  const fromUrl = sessionIdFromUrl(raw);
  if (fromUrl) return fromUrl;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw) ? raw : null;
}

/**
 * The resolver's answer for an
 * ID-shaped target this machine does not hold — how a box EM asks a SIBLING-BOX session without naming
 * its machine. Null (today's behaviour, untouched) when the hub has no business being asked:
 *
 *   * no resolver wired (an older caller, or a test);
 *   * `to` reads as a TITLE (the hub cannot disambiguate titles across machines);
 *   * the id IS one of this machine's sessions (local first, and the hub is never dialled);
 *   * no local-session reader was injected — an unwired reader cannot say "not local", so nothing is
 *     proven remote and the local path answers as it always has.
 *
 * Never throws: a resolver fault is REPORTED and read as "the hub could not be asked", never as
 * a rejection escaping into the caller's request path.
 * @returns {Promise<object|null>}
 */
async function hubOwnerFor(args, deps, callerSessionId) {
  if (typeof deps.resolveSessionOwner !== 'function') return null;
  const id = idFromAskTarget(args.to);
  if (!id) return null;
  if (typeof deps.sessionExists !== 'function') return null;
  let local = false;
  try {
    local = deps.sessionExists(id) === true;
  } catch {
    local = false; // expected: an unreadable session table is not proof of a local session
  }
  if (local) return null;
  try {
    return await deps.resolveSessionOwner(id, { sessionExists: deps.sessionExists, callerSessionId });
  } catch (error) {
    // REPORT: the resolver contractually answers, never rejects — a reject is an anomaly worth naming.
    console.warn(`[session-asks] owner resolver failed for ${id}: ${(error && error.message) || error}`);
    return { owner: 'unreachable', reason: 'hub_error' };
  }
}

/**
 * target: a session URL (`#session=<uuid>`), a bare session id, or an EXACT unique title.
 * @returns {{ctmSessionId:string, title:string}}
 * @throws {ProgramError} target_not_found | target_ambiguous
 */
function resolveTarget(to, deps = {}) {
  const raw = String(to === undefined || to === null ? '' : to).trim();
  if (!raw) throw refuse('target_not_found', 'An ask needs a target session.', { to: raw });
  const exists = typeof deps.sessionExists === 'function' ? deps.sessionExists : () => false;
  const title = typeof deps.sessionTitle === 'function' ? deps.sessionTitle : () => null;
  const candidates = [];
  const seen = new Set();
  const consider = (id) => {
    const value = String(id || '').trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    if (exists(value)) candidates.push({ ctmSessionId: value, title: String(title(value) || '') || value });
  };
  // 1. a URL carrying the session id, 2. a bare session id.
  consider(sessionIdFromUrl(raw));
  consider(raw);
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) throw refuse('target_ambiguous', `"${raw}" matches more than one session.`, { candidates });
  // 3. an EXACT title match — unique or refused, never a fuzzy guess.
  const byTitle = typeof deps.sessionsByTitle === 'function' ? deps.sessionsByTitle(raw) : [];
  const titled = (Array.isArray(byTitle) ? byTitle : [])
    .filter((row) => row && row.ctmSessionId && exists(row.ctmSessionId))
    .map((row) => ({ ctmSessionId: String(row.ctmSessionId), title: String(row.title || '') || String(row.ctmSessionId) }));
  if (titled.length === 1) return titled[0];
  if (titled.length > 1) {
    throw refuse('target_ambiguous', `"${raw}" matches ${titled.length} sessions by title.`, { candidates: titled });
  }
  throw refuse('target_not_found', `No session matches "${raw}".`, { to: raw });
}

/** `expires_in_min`, validated once for both the local and the remote path. */
function parseExpiresInMin(args) {
  const value = args.expires_in_min === undefined || args.expires_in_min === null
    ? DEFAULT_EXPIRES_IN_MIN
    : Number(args.expires_in_min);
  if (!Number.isFinite(value) || value < 1 || value > MAX_EXPIRES_IN_MIN) {
    throw refuse('invalid_request', `expires_in_min must be 1..${MAX_EXPIRES_IN_MIN}.`, { field: 'expires_in_min' });
  }
  return value;
}

/** The caller's own title, or '' — read through the injected fact, never guessed. */
function sessionTitleOf(deps, id) {
  if (typeof deps.sessionTitle !== 'function') return '';
  try {
    return String(deps.sessionTitle(id) || '');
  } catch {
    return ''; // expected: a title reader that throws names nothing; the id is the fallback
  }
}

/**
 * The sender TITLE a payload
 * stores — the injected reader's answer, or `session <id8>`. The five producers below used to fall
 * back to the caller's 36-char session id, which is the
 * one label this file forbids; a UUID-shaped title counts as absent here too, exactly as it does in the
 * renderer (events-render.js#askSenderName), so the historical-shape payloads still in flight are
 * named the same way by both ends.
 */
function senderTitleOf(deps, id) {
  const value = String(id === undefined || id === null ? '' : id).trim();
  const title = sessionTitleOf(deps, value).trim();
  if (title && !UUID_SHAPED.test(title)) return title;
  return `session ${value.slice(0, 8)}`;
}

/**
 * The sender's whole identity LINE (`deps.senderLine`, wired from
 * lib/api/session-asks.js#askDeps), or '' when no resolver is wired. Stored BESIDE `from_title` at
 * enqueue time, so a later rename or a session that ends cannot change what was already sent.
 */
function senderLineOf(deps, id) {
  if (typeof deps.senderLine !== 'function') return '';
  try {
    const value = String(id === undefined || id === null ? '' : id).trim();
    return String(deps.senderLine(value) || '').trim();
  } catch {
    return ''; // expected: an identity reader that throws names nothing — the title still names the sender
  }
}

/**
 * the machine an ask must be routed to, or '' for a LOCAL ask. An explicit `args.machine` (a
 * display name or an instance id — the box lane resolves the name, lib/hub-bridge-box.js) wins;
 * otherwise the mirror catalog says which machine holds `to` (`deps.remoteMachineOf`, wired from
 * lib/remote-machine-catalog.js#getMirrorSessionMachine).
 */
function remoteMachineFor(args, deps) {
  const named = nonEmptyString(args.machine) ? String(args.machine).trim() : '';
  if (named) return named;
  if (typeof deps.remoteMachineOf !== 'function') return '';
  const to = String(args.to === undefined || args.to === null ? '' : args.to).trim();
  if (!to) return '';
  try {
    return String(deps.remoteMachineOf(to) || '').trim();
  } catch {
    return ''; // expected: a catalog fault leaves the target LOCAL — never an unproven cross-machine ask
  }
}

/**
 * which refusal code the CALLER sees for a transport answer — the one place the origin's
 * vocabulary is built.
 *
 *   * The target machine ANSWERED (`ok:true`) and refused: its own code travels verbatim
 *     (`target_not_found`, `target_ambiguous`, `too_many_open_asks`, ...), exactly as it would if the
 *     two ends shared a process. An `ok:true` with no code is a protocol fault, not a verdict.
 *   * The transport itself failed: the three "this machine has no route at all" codes keep the
 *     refusal `ask_target_remote`; every other transport failure (`machine_unreachable`,
 *     `peer_without_program_pool`, an op/args refusal) is the machine being unreachable.
 */
function remoteRefusalCode(answer) {
  if (answer && answer.ok === true) {
    const fromTarget = String((answer.result && answer.result.code) || '').trim();
    return fromTarget || 'machine_unreachable';
  }
  const code = String((answer && answer.code) || '').trim();
  return NO_ROUTE_CODES.includes(code) ? 'ask_target_remote' : 'machine_unreachable';
}

/** settle the ORIGIN's shadow row `declined` when the ask never reached the target. */
async function settleShadowDeclined(deps, askId, code) {
  try {
    await call(deps, 'sessionAskSettle', { id: askId, state: 'declined', answer: code, settledAtMs: nowMsOf(deps) });
  } catch (error) {
    // REPORT: the refusal is what the caller must see; a shadow row that could not be settled is
    // reported rather than swallowed, and the sweep's expiry fallback eventually clears it.
    console.error('[session-asks] shadow settle failed:', (error && error.message) || error);
  }
}

/**
 * the REMOTE half of `createAsk`. One shadow row at the origin (same id as the target's real
 * row, so `memda_session_asks` and `memda_session_ask_wait` read it unchanged), one `ask.deliver` op
 * to `machine`, and — once the target answers with its own instance id — the shadow is bound to the
 * target session. A refusal settles the shadow `declined` with the refusal code and re-throws it.
 */
async function createRemoteAsk(args, deps, machine, question, callerSessionId) {
  const rawTo = String(args.to === undefined || args.to === null ? '' : args.to).trim();
  if (!rawTo) throw refuse('target_not_found', 'An ask needs a target session.', { to: rawTo });
  // A machine named with NO transport wired is the wiring fault answered: refuse BEFORE any row
  // exists, so a machine that cannot route an ask never leaves a shadow row behind.
  if (typeof deps.sendToMachine !== 'function') {
    throw refuse('ask_target_remote', `No route to ${machine}: this machine cannot send a session ask across machines.`, { machine });
  }
  const expiresInMin = parseExpiresInMin(args);
  const at = nowMsOf(deps);
  const expiresAtMs = at + (expiresInMin * 60_000);
  const created = await call(deps, 'sessionAskCreate', {
    fromCtmSessionId: callerSessionId,
    // The RAW `to` as sent (a title or a remote session id): the shadow is rebound to the target's own
    // session id by sessionAskBindRemote once the target answers.
    toCtmSessionId: rawTo,
    question,
    createdAtMs: at,
    expiresAtMs,
  });
  const askId = String((created && created.id) || '');
  // The origin renders the identity ONCE and sends it as data, so the target machine
  // has nothing to re-derive and cannot print a raw id (the old fallback here was `callerSessionId`).
  const fromTitle = senderTitleOf(deps, callerSessionId);
  const fromLine = senderLineOf(deps, callerSessionId);
  // The ORIGIN-SIGNED references for every id the question cites, stapled onto the
  // op AT SEND — the one moment this leg is proven. Absent (flag off, no citation, or nothing this
  // machine can say) the field is OMITTED, so an ask without citations is byte-identical to today.
  // The stapler is the caller's (`deps.collectAttestations`, bound in lib/api/session-asks.js#askDeps);
  // an unwired caller staples nothing — the SAME empty result CTM_REF_ATTEST=0 produces.
  const collectAttestations = typeof deps.collectAttestations === 'function' ? deps.collectAttestations : null;
  const refAttestations = collectAttestations
    ? await collectAttestations(question, { askId, purpose: 'ask', callerSessionId }, attestationDeps(deps))
    : [];
  let answer;
  try {
    answer = await deps.sendToMachine({
      machineInstanceId: machine,
      callerSessionId,
      op: 'ask.deliver',
      args: {
        ask_id: askId,
        to: rawTo,
        question,
        expires_at_ms: expiresAtMs,
        from_ctm_session_id: callerSessionId,
        from_title: fromTitle,
        ...(fromLine ? { from_line: fromLine } : {}),
        ...(refAttestations.length ? { ref_attestations: refAttestations } : {}),
      },
    });
  } catch (error) {
    // REPORT: the transport is documented never to reject; a reject is still a named refusal here
    // rather than a rejection escaping into the caller's request path.
    answer = { ok: false, code: 'machine_unreachable', message: (error && error.message) || 'transport rejected' };
  }
  const result = answer && answer.ok === true && answer.result && typeof answer.result === 'object' ? answer.result : null;
  const toSessionId = result ? String(result.to_ctm_session_id || '').trim() : '';
  const toMachine = result ? String(result.machine_instance_id || '').trim() : '';
  if (!toSessionId || !toMachine) {
    // The target refused (its own code, verbatim) or the transport failed: the ask is dead, the shadow
    // is settled `declined` with the code the caller is about to see, and the caller is told it.
    const code = remoteRefusalCode(answer);
    await settleShadowDeclined(deps, askId, code);
    throw refuse(code, `The ask could not be delivered to ${machine}.`, { ask_id: askId, machine });
  }
  await call(deps, 'sessionAskBindRemote', { id: askId, toCtmSessionId: toSessionId, toMachineInstanceId: toMachine });
  // The member ANSWERED, so the origin's shadow row
  // stops claiming to be queued — it reads `delivered`, stamped at the instant the member took it, exactly
  // as the LOCAL path's own drain marks it (lib/program/events.js#markAsksDelivered). Before this the row
  // sat `queued` / `delivered_at_ms` NULL for as long as the ask was open (the census: 3 of 3 asks still
  // read `queued` 10+ minutes after the other machine had taken them). The TARGET still owns the verdict
  //  — this only stops the origin's copy lying while it waits for it.
  await call(deps, 'sessionAskMarkDelivered', { id: askId, deliveredAtMs: nowMsOf(deps) });
  return {
    ask_id: askId,
    state: 'delivered',
    to: { ctm_session_id: toSessionId, title: String(result.to_title || '') || toSessionId, machine: toMachine },
  };
}

/**
 * create one ask from the caller to `to`. Enqueues exactly ONE `session.ask` program event to
 * the target (delivered by the drain once the target is idle) and returns the row's id.
 *
 * box-asks-box when the target runs on ANOTHER machine — `machine` names one, or
 * the mirror catalog says so — the ask is routed there (`createRemoteAsk`) instead of being refused.
 * @returns {Promise<{ask_id:string, state:string, to:{ctm_session_id:string, title:string, machine?:string}}>}
 * @throws {ProgramError} caller_unresolved | caller_is_worker | question_too_long | invalid_request |
 *   target_not_found | target_ambiguous | ask_self | ask_target_remote | machine_unreachable |
 *   too_many_open_asks
 */
async function createAsk(args = {}, deps = {}) {
  const callerSessionId = String(args.callerSessionId || '').trim();
  if (!callerSessionId) throw refuse('caller_unresolved', 'session_ask needs the caller session identity.', {});
  // workers may not ask (a worker's channel is its lead); the caller is never an argument.
  if (typeof deps.sessionIsWorker === 'function' && deps.sessionIsWorker(callerSessionId)) {
    throw refuse('caller_is_worker', 'A worker session reports to its lead; workers may not ask other sessions.', { ctmSessionId: callerSessionId });
  }
  const question = typeof args.question === 'string' ? args.question : '';
  if (!question.trim()) throw refuse('invalid_request', 'session_ask needs a question.', { field: 'question' });
  if (question.length > QUESTION_MAX) {
    throw refuse('question_too_long', `A question is at most ${QUESTION_MAX} characters.`, { max: QUESTION_MAX });
  }
  // FIRST: a named machine or a mirror catalog row routes the ask off this machine. The local
  // `resolveTarget` is deliberately NOT called for one — the target is not this machine's to resolve.
  const machine = remoteMachineFor(args, deps);
  if (machine) return createRemoteAsk(args, deps, machine, question, callerSessionId);
  // Neither placed the target. An ID this machine does not hold is handed to the
  // resolver (one hub question on a miss) — the ask then travels the EXISTING remote path to the
  // machine it names. A title, or an id this machine does hold, resolves locally exactly as before.
  const owner = await hubOwnerFor(args, deps, callerSessionId);
  if (owner && owner.owner === 'machine' && owner.machineInstanceId) {
    return createRemoteAsk({ ...args, to: idFromAskTarget(args.to) }, deps, String(owner.machineInstanceId), question, callerSessionId);
  }
  if (owner && owner.owner === 'unreachable') {
    const id = idFromAskTarget(args.to);
    throw refuse('machine_unreachable', `Could not ask the hub which machine runs ${id} (${owner.reason}).`, {
      to: id, reason: owner.reason,
    });
  }
  const target = resolveTarget(args.to, deps);
  if (target.ctmSessionId === callerSessionId) throw refuse('ask_self', 'A session cannot ask itself.', { ctmSessionId: callerSessionId });
  // a target this machine only MIRRORS has no route wired here — refused rather than silently
  // delivered locally (the remote path above is what a machine that CAN route answers through).
  if (typeof deps.sessionIsRemote === 'function' && deps.sessionIsRemote(target.ctmSessionId)) {
    throw refuse('ask_target_remote', 'That session runs on another machine; use hub_session_read for now.', {
      ctmSessionId: target.ctmSessionId,
    });
  }
  const open = await call(deps, 'sessionAskOpenCount', { fromCtmSessionId: callerSessionId, toCtmSessionId: target.ctmSessionId });
  if (Number((open && open.count) || 0) >= MAX_OPEN_PER_PAIR) {
    throw refuse('too_many_open_asks', `Already ${MAX_OPEN_PER_PAIR} open asks to that session.`, { cap: MAX_OPEN_PER_PAIR });
  }
  const expiresInMin = parseExpiresInMin(args);
  const at = nowMsOf(deps);
  const created = await call(deps, 'sessionAskCreate', {
    fromCtmSessionId: callerSessionId,
    toCtmSessionId: target.ctmSessionId,
    question,
    createdAtMs: at,
    expiresAtMs: at + (expiresInMin * 60_000),
  });
  const askId = created && created.id ? String(created.id) : '';
  // The resolved title (never the caller's 36-char id) plus the identity line.
  const fromTitle = senderTitleOf(deps, callerSessionId);
  const fromLine = senderLineOf(deps, callerSessionId);
  const eventId = await enqueueAskEvent(deps, target.ctmSessionId, 'session.ask', {
    ask_id: askId,
    from: callerSessionId,
    from_title: fromTitle,
    ...(fromLine ? { from_line: fromLine } : {}),
    question,
  });
  void eventId;
  return { ask_id: askId, state: 'queued', to: { ctm_session_id: target.ctmSessionId, title: target.title } };
}

/** one program event, through the injected router when there is one (the store op otherwise). */
async function enqueueAskEvent(deps, target, kind, payload) {
  if (deps.router && typeof deps.router.enqueue === 'function') {
    return deps.router.enqueue({ programId: ASK_PROGRAM_ID, target, kind, payload });
  }
  const at = nowMsOf(deps);
  const result = await call(deps, 'programEventEnqueue', {
    programId: ASK_PROGRAM_ID,
    targetCtmSessionId: target,
    kind,
    payloadJson: JSON.stringify(payload),
    nextRetryAtMs: at,
    createdAtMs: at,
  });
  return result && result.id !== undefined && result.id !== null ? Number(result.id) : null;
}

/**
 * the TARGET's verdict on an ask whose ASKER is on another machine. The asker is not here,
 * so there is nothing to enqueue locally — the row is an OUTBOX row the drain turns into one
 * `ask.settle` op to `row.fromMachineInstanceId`, retried with the program outbox's own backoff and
 * dropped with a REPORT at its terminal clock.
 *
 * a row with an EMPTY machine id names no destination at all, so the drain could only re-queue it
 * under `ask_settle_no_machine` on every tick, forever. The producer refuses it here instead — one
 * REPORT line, no row — and the drain's own terminal rule (lib/program/events.js#deliverOutOfBand)
 * closes out the ones an older CTM already queued.
 * @returns {Promise<number|null>} the outbox event id, or null when there is no machine to send it to
 */
async function enqueueAskSettleOutbox(deps, ask, state, answer, reason = null) {
  const machineInstanceId = String(ask.fromMachineInstanceId || '').trim();
  if (!machineInstanceId) {
    // REPORT: the verdict is not lost — the target's own row already carries it — but no op can be
    // addressed, so queueing one would only guarantee an endless retry.
    console.error('[session-asks] ask.settle refused: no machine_instance_id', String(ask.id || ''));
    return null;
  }
  // The REPLIER is the target session, so its identity is what travels home; the
  // origin renders the reply envelope from these fields (lib/program/session-ask-peer.js#askSettleHandler).
  const fromTitle = senderTitleOf(deps, ask.toCtmSessionId);
  const fromLine = senderLineOf(deps, ask.toCtmSessionId);
  return enqueueAskEvent(deps, ask.fromCtmSessionId, ASK_SETTLE_KIND, {
    ask_id: ask.id,
    state,
    answer,
    from_title: fromTitle,
    ...(fromLine ? { from_line: fromLine } : {}),
    // A `not_understood` verdict travels home too, so the remote asker's block says why.
    ...(reason ? { reason } : {}),
    // The CALLER the op speaks for. The drain builds the
    // frame's `callerSessionId` from this exact field (lib/program/events-remote.js#deliverAskSettle),
    // and the asker's peer route requires it non-empty (lib/api/hub-bridge-peer.js#_validateFrame) — so
    // an unset one refused the whole verdict `bad_request` after the frame had crossed the lane. The
    // REPLIER is this machine's own target session (checked in replyAsk, and the row's owner here), so
    // its id is the honest caller; the ask row is the authority for it, never the caller's own input.
    from_ctm_session_id: String(ask.toCtmSessionId || ''),
    machine_instance_id: machineInstanceId,
    expires_at_ms: Number(ask.expiresAtMs || 0),
  });
}

/**
 * the target's reply. Only the target may settle its own ask (`not_ask_target`), and the
 * settle is guarded in the store, so a second reply to an already-settled ask is `ask_settled`.
 * box-asks-box when the ask came from ANOTHER machine the reply is sent home
 * (`enqueueAskSettleOutbox`) instead of enqueued as a local `session.reply` event.
 * @returns {Promise<{ask_id:string, state:string}>}
 * @throws {ProgramError} caller_unresolved | ask_not_found | not_ask_target | ask_settled |
 *   answer_too_long | invalid_request
 */
async function replyAsk(args = {}, deps = {}) {
  const callerSessionId = String(args.callerSessionId || '').trim();
  if (!callerSessionId) throw refuse('caller_unresolved', 'session_reply needs the caller session identity.', {});
  const askId = String(args.ask_id || args.askId || '').trim();
  if (!askId) throw refuse('ask_not_found', 'session_reply needs an ask_id.', { ask_id: askId });
  const found = await call(deps, 'sessionAskGet', { id: askId });
  const ask = found && found.ask ? found.ask : null;
  if (!ask) throw refuse('ask_not_found', `No ask ${askId}.`, { ask_id: askId });
  if (ask.toCtmSessionId !== callerSessionId) {
    // A refused reply names BOTH
    // identities — what the caller presented (`caller_input`) and what CTM resolved it to
    // (`caller_resolved_as`, canonicalised by the door) — beside the session the ask is addressed to
    // (`ask_to`; `to` is kept for an older reader). An opaque "you are not the target" is what
    // made the incident (a Codex caller presenting its THREAD id) unfixable from the caller's side.
    throw refuse('not_ask_target', 'Only the session an ask was addressed to may reply to it.', {
      ask_id: askId,
      to: ask.toCtmSessionId,
      ask_to: ask.toCtmSessionId,
      caller_input: args.caller_input,
      caller_resolved_as: args.caller_resolved_as,
    });
  }
  if (!isOpen(ask.state)) throw refuse('ask_settled', `That ask is already ${ask.state}.`, { ask_id: askId, state: ask.state });
  const state = args.state === undefined || args.state === null || args.state === '' ? 'answered' : String(args.state);
  if (!REPLY_STATES.includes(state)) {
    throw refuse('invalid_request', `state must be one of ${REPLY_STATES.join(', ')}.`, { field: 'state' });
  }
  // "I did not
  // understand this ask" is the ONE reason a reply may carry, and only with the `declined` verdict.
  // The receiver has had no way to say so until now, so a message it cannot parse could only be
  // answered wrongly or dropped. Any other value — or this value with another state — is the caller's
  // own fix, refused exactly like a bad `state` above (same code, and the field it must change).
  const reason = args.reason === undefined || args.reason === null || args.reason === '' ? null : String(args.reason);
  if (reason !== null && (reason !== 'not_understood' || state !== 'declined')) {
    throw refuse('invalid_request', 'reason must be "not_understood", and only with state declined.', { field: 'reason', reason });
  }
  const answer = typeof args.answer === 'string' ? args.answer : '';
  if (answer.length > ANSWER_MAX) throw refuse('answer_too_long', `An answer is at most ${ANSWER_MAX} characters.`, { max: ANSWER_MAX });
  // the reply is enveloped data the asker reads; the envelope's `from` is the TARGET (the session
  // that answered), so text can never be mistaken for the owner speaking.
  // Resolved once, beside the title, for the LOCAL reply below.
  const replyLine = senderLineOf(deps, callerSessionId);
  const replyEventId = nonEmptyString(ask.fromMachineInstanceId)
    // the asker is on ANOTHER machine — the verdict travels home as an op, and the origin's
    // `ask.settle` handler enqueues the `session.reply` event there (unchanged renderer).
    ? await enqueueAskSettleOutbox(deps, ask, state, answer, reason)
    : await enqueueAskEvent(deps, ask.fromCtmSessionId, 'session.reply', {
      ask_id: askId,
      from: callerSessionId,
      // The target that answered is named by title AND identity line.
      from_title: senderTitleOf(deps, callerSessionId),
      ...(replyLine ? { from_line: replyLine } : {}),
      state,
      answer,
      // The renderer already prints `reason="…"` in the reply tag, so the verdict
      // travels with the payload and nothing else has to change for the reader to see it.
      ...(reason ? { reason } : {}),
    });
  const settled = await call(deps, 'sessionAskSettle', {
    id: askId, state, answer, replyEventId, settledAtMs: nowMsOf(deps),
  });
  if (Number((settled && settled.changes) || 0) === 0) {
    // REPORT: a concurrent reply won the guarded UPDATE. The row is the truth (the loser's reply event
    // is an extra notification carrying the text it tried to write), and the caller is told honestly.
    throw refuse('ask_settled', 'That ask was settled by another reply.', { ask_id: askId, state: ask.state });
  }
  return { ask_id: askId, state };
}

/** `memda_session_asks`: the caller's own asks, in or out. */
async function listAsks(args = {}, deps = {}) {
  const callerSessionId = String(args.callerSessionId || '').trim();
  if (!callerSessionId) throw refuse('caller_unresolved', 'session_asks needs the caller session identity.', {});
  const direction = String(args.direction || 'in');
  if (!LIST_DIRECTIONS.includes(direction)) throw refuse('invalid_request', 'direction must be in|out.', { field: 'direction' });
  const result = await call(deps, 'sessionAskList', {
    sessionId: callerSessionId,
    direction,
    openOnly: args.open_only === true || args.openOnly === true,
    limit: args.limit,
  });
  // EVERY row carries its delivery verdict (each element is a whole result
  // object — the row's own keys are untouched, `delivery` is added beside them). Spread into a new
  // object so the store's row is never mutated under a concurrent sweep.
  const rows = (result && result.asks) || [];
  return { asks: rows.map((ask) => ({ ...ask, delivery: askDeliveryOf(ask) })) };
}

/**
 * `memda_session_ask_wait`: long-poll the row until it settles or the cap is reached. The clock and
 * the sleep are injected, so the unit test drives both the settle and the timeout without waiting.
 * `delivery` rides beside the existing keys, so the waiter sees WHICH machine the target
 * is on and WHY the ask ended in the same call that returns the verdict.
 * @returns {Promise<{ask_id:string, state:string, answer:string|null, delivery:{machine:string|null, state:string, reason:string|null}}>}
 */
async function waitAsk(args = {}, deps = {}) {
  const callerSessionId = String(args.callerSessionId || '').trim();
  if (!callerSessionId) throw refuse('caller_unresolved', 'session_ask_wait needs the caller session identity.', {});
  const askId = String(args.ask_id || args.askId || '').trim();
  const requested = Number(args.timeout_ms === undefined || args.timeout_ms === null ? WAIT_DEFAULT_MS : args.timeout_ms);
  const cap = Math.min(Math.max(Number.isFinite(requested) ? Math.trunc(requested) : WAIT_DEFAULT_MS, 0), WAIT_CAP_MS);
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const first = await call(deps, 'sessionAskGet', { id: askId });
  let ask = first && first.ask ? first.ask : null;
  if (!ask) throw refuse('ask_not_found', `No ask ${askId}.`, { ask_id: askId });
  if (ask.fromCtmSessionId !== callerSessionId) {
    throw refuse('not_ask_owner', 'Only the asking session may wait on an ask.', { ask_id: askId, from: ask.fromCtmSessionId });
  }
  const deadline = nowMsOf(deps) + cap;
  while (isOpen(ask.state) && nowMsOf(deps) < deadline) {
    await sleep(Math.max(1, Math.min(WAIT_POLL_MS, deadline - nowMsOf(deps))));
    const next = await call(deps, 'sessionAskGet', { id: askId });
    ask = next && next.ask ? next.ask : ask;
  }
  return {
    ask_id: askId,
    state: ask.state,
    answer: ask.answer === null || ask.answer === undefined ? null : String(ask.answer),
    // The same derived verdict `listAsks` attaches, so a waiter can tell a
    // cross-machine target that never answered from a local one without a second read.
    delivery: askDeliveryOf(ask),
  };
}

/**
 * sweep, run from the event drain's tick (lib/program/events.js `tickOnce` →
 * lib/program/events-wiring.js). Two clocks, in this order:
 *   1. `expires_at_ms <= now` → `expired` (a queued ask that was never delivered expires too);
 *   2. delivered AND the target is IDLE **and a turn has ended since the ask arrived**
 *      (`idleSince(target) > delivered_at_ms`) → `unanswered`.
 *
 * WHY (2) IS A CROSSING RULE, NOT AN IDLE TEST. A delivery happens only when the target is idle
 * (lib/program/events.js's gate), so on the very next tick the target can still read idle — its turn
 * has not registered yet. An idle test alone would then settle the ask `unanswered` before the target
 * ever read it, telling the asker its question was ignored when it was never seen. The status ledger's
 * verdict carries the instant the target's last turn ENDED (`since`: `idle:lease-expired` → the turn's
 * lease, `idle:<closeSource>` → the close time — lib/session-status-ledger.js), so the rule is
 * `since > delivered_at_ms`: one turn closed after the ask arrived and no reply came.
 *
 * A missing `idleSince`, a null (not idle) or a non-finite answer disables (2) — fail safe: an
 * unproven "the target finished a turn after seeing this" is never told its ask went unanswered.
 * Both branches tell the ASKER, with one `session.reply` event carrying the terminal state AND
 * machine-readable `reason: 'no_reply'` (the target was reached and did not answer before the deadline).
 * @param {object} deps `idleSince(id) -> number|null` is the target's last-turn-closed stamp
 * @returns {Promise<{unanswered:number, expired:number}>}
 */
async function sweepAsks(deps = {}) {
  const summary = { unanswered: 0, expired: 0 };
  const open = await call(deps, 'sessionAskList', { sessionId: '', openOnly: true, limit: 200 });
  const rows = (open && open.asks) || [];
  const now = nowMsOf(deps);
  for (const ask of rows) {
    // a SHADOW row (`to_machine_instance_id` set) is this machine's fallback copy of an ask the
    // TARGET machine owns — the target expires it at `expires_at_ms` and sends the verdict home, so
    // this side holds it a short grace (2 min, `settleGraceMs()`) and never answers `unanswered`
    // for a session it cannot see: the grace is the ORIGIN's own deadline — at
    // `expires_at_ms + settleGraceMs()` the asker is told locally, whether or not the target machine is
    // reachable, and the verdict names WHY (`no_reply`).
    const shadow = nonEmptyString(ask.toMachineInstanceId);
    // BOTH local branches name their reason — `no_reply`, "reached, no answer before the
    // deadline" — so a verdict the asker reads never leaves it guessing which end went quiet. The
    // shadow branch already passes it.
    if (Number(ask.expiresAtMs || 0) > 0 && Number(ask.expiresAtMs) + (shadow ? settleGraceMs() : 0) <= now) {
      if (await settleFromSweep(deps, ask, 'expired', null, SETTLE_REASONS.NO_REPLY)) summary.expired += 1;
      continue;
    }
    if (shadow) continue;
    if (ask.state !== 'delivered' || typeof deps.idleSince !== 'function') continue;
    if (ask.deliveredAtMs === null || ask.deliveredAtMs === undefined) continue;
    const since = deps.idleSince(ask.toCtmSessionId);
    if (!Number.isFinite(Number(since)) || since === null) continue;
    if (Number(since) <= Number(ask.deliveredAtMs)) continue;
    if (await settleFromSweep(deps, ask, 'unanswered', null, SETTLE_REASONS.NO_REPLY)) summary.unanswered += 1;
  }
  return summary;
}

async function settleFromSweep(deps, ask, state, answer, reason = null) {
  // the same fork the reply takes — a sweep verdict for an ask whose asker is elsewhere travels
  // home as an `ask.settle` op, never as a local `session.reply` event for a session that is not here.
  // The target session is named by title + identity line, never by its raw id.
  // `reason` is the machine-readable WHY of a terminal verdict, and it rides BOTH forks under
  // the payload's existing `reason` key — the renderer already prints it, so nothing else changes.
  const sweptLine = senderLineOf(deps, ask.toCtmSessionId);
  const replyEventId = nonEmptyString(ask.fromMachineInstanceId)
    ? await enqueueAskSettleOutbox(deps, ask, state, answer, reason)
    : await enqueueAskEvent(deps, ask.fromCtmSessionId, 'session.reply', {
      ask_id: ask.id,
      from: ask.toCtmSessionId,
      from_title: senderTitleOf(deps, ask.toCtmSessionId),
      ...(sweptLine ? { from_line: sweptLine } : {}),
      state,
      answer,
      ...(reason ? { reason } : {}),
    });
  const settled = await call(deps, 'sessionAskSettle', {
    id: ask.id, state, answer, replyEventId, settledAtMs: nowMsOf(deps),
  });
  return Number((settled && settled.changes) || 0) > 0;
}

module.exports = {
  createAsk, replyAsk, listAsks, waitAsk, sweepAsks, resolveTarget, sessionIdFromUrl,
  // The same id-vs-title reader the
  // remote ASK path uses, exported so lib/program/watch.js decides "may the hub be asked?" by exactly
  // the rule `hubOwnerFor` does — a URL or a bare UUID, never a title. Behaviour is unchanged.
  idFromAskTarget,
  // The remote path's two seams — the mirror reader the route
  // wires, and the outbox kind the reference test drives.
  remoteMachineFor, enqueueAskSettleOutbox, enqueueAskEvent,
  QUESTION_MAX, ANSWER_MAX, DEFAULT_EXPIRES_IN_MIN, MAX_EXPIRES_IN_MIN, MAX_OPEN_PER_PAIR,
  WAIT_CAP_MS, WAIT_DEFAULT_MS, ASK_PROGRAM_ID, ASK_SETTLE_KIND, REMOTE_SETTLE_GRACE_MS,
  OPEN_STATES, REPLY_STATES,
  // The no-route refusal set, exported so lib/program/events.js#ASK_SETTLE_TERMINAL_CODES
  // SPREADS it rather than keeping a second copy of the three strings (its other reader is
  // `remoteRefusalCode` just above).
  NO_ROUTE_CODES,
  // The terminal reason
  // vocabulary and the call-time grace reader. `ASK_SETTLE_UNDELIVERED` is the outbox's terminal
  // `last_error` word (lib/program/events.js records it), `SETTLE_REASONS` the three words a verdict
  // carries in its payload's `reason`, and `settleGraceMs()` the origin's own 2-minute deadline.
  ASK_SETTLE_UNDELIVERED, SETTLE_REASONS, settleGraceMs,
  // The asker-visible
  // delivery verdict, exported so the read surface's callers (and the unit test) can derive it from a
  // row without a second implementation of the rule.
  askDeliveryOf,
};
