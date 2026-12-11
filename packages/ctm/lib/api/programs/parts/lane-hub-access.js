'use strict';

// The EM-ONLY door
// that decides a lane's HUB-ACCESS ask on the OWNER's own words.
//
// WHY IT EXISTS. A lane that hits the hub gate on a machine M gets a `hub_grant_required` refusal
// carrying the serving machine and a pending id; the registry records that ask (keyed by the lane, machine and
// tier) on the LANE's machine. The EM can then show it where the owner is. But the EM's own say-so must
// never approve: an agent that can approve its own request is not an approval.
//
// THE RULE. This door decides ONLY when all of the following hold:
//   * the caller is the program's EM — a TL caller, or any non-EM, is `not_em`;
//   * an ask is registered for this lane with no wider scope than the ask itself;
//   * the OWNER's words, matched by `matchOwnerWordsRow` over the EM session's own transcript through
//     the production `ownerEvidence` reader (a human row, not a program update and not CTM-typed),
//       - NAME the serving machine (its full id, or its base name as a whole word) OR name the ask's
//         `#shortRef`, and
//       - were said at or after `ask.at - ECHO_SKEW_MS` (an older sentence is about something else), and
//       - are not a DENY phrase when the decision is `allow`.
//   Nothing else is decided or forwarded.
//
// EXACT SCOPE. The ONE decision this door can make is
//   `{machine: ask.servingMachine, id: ask.askId, decision, ttlSec}`
// with `ttlSec` defaulting to 3600 and capped at 28800 — never `always`, never `'*'`.
//
// NOT A NEW AUTHORITY. The decision itself runs through `decideAttested` → the SAME
// `_decideAdmitted` tail the owner's click and the uplink door run (lib/owner-asks-decide.js): the
// forward, the queue, the holder-side checks and the audit are byte-identical. The only difference is
// the certified owner-assert string (`em-words:<emSessionId>`), which rides as the queue client.
//
// PURE-ISH / DI'd. Everything the door touches — the EM check, the registry, the evidence reader, the
// decider and the lane reader — is injected, so a unit test drives every acceptance case with fakes and
// a spy (tests/lane-approvals.test.js). The only direct requires are the two owner-words leaves: the
// matcher, and the rule-1 miss mapping (both pure — no store, no clock, no I/O).

const {
  ECHO_SKEW_MS, normalizeQuoteText, matchOwnerWordsRow, quoteNamesMachine,
} = require('../../../program/owner-words-match');
// The SHARED mapping the grant door uses, so this door never
// answers a bare `quote_not_found` either.
const { mapOwnerWordsMiss } = require('../../../program/owner-words-reasons');

// The grant is the existing 1 h TTL grant, capped at 8 h; nothing here may widen it.
const DEFAULT_TTL_SEC = 3600;
const MAX_TTL_SEC = 28800;
// The evidence window the transcript read is bounded to, relative to now — the SAME 2 h window
// lib/program/grants.js reads owner words over (its OWNER_WORDS_WINDOW_MS). It is deliberately WIDER
// than ECHO_SKEW_MS so the ask-relative `said_before_ask` gate below is the thing that refuses an old
// sentence, not the reader's own lower bound.
const EVIDENCE_WINDOW_MS = 2 * 60 * 60 * 1000;

// A "no" is not an Allow. Kept deliberately literal plus the
// curly apostrophe a phone keyboard produces, and anchored on word boundaries so "deny" never fires
// inside a longer word.
const NEGATION_RE = /(?:don['’]?t|do not|deny|no,|not now|never)/i;

/** A trimmed string, or '' — the null-normalization every argument here uses. */
function arg(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

/** An evidence timestamp as ISO: a finite NUMBER is already ms, any other value is passed through. */
function toIsoAt(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  const text = arg(value);
  return text || null;
}

/** `ttl_sec` default 3600, capped at 28800. Non-numeric values fall back to the default. */
function clampTtlSec(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TTL_SEC;
  return Math.min(Math.floor(n), MAX_TTL_SEC);
}

/** Second half: does the quote name the ask's `#shortRef` (with or without the `#`)? */
function quoteNamesRef(shortRef, quoteNorm) {
  const ref = arg(shortRef).toLowerCase();
  if (!ref) return false;
  const hay = normalizeQuoteText(quoteNorm).toLowerCase();
  return Boolean(hay) && hay.includes(ref);
}

/**
 * The door. One call = one decision, or a refusal that says exactly WHY the owner's words did not
 * count.
 *
 * @param {object} deps
 * @param {Function} deps.requireEm `(callerSessionId, programId) => member`; THROWS on a non-EM (the
 *   program-ops.js `requireEm` contract, mirrored at the wiring site).
 * @param {Function} deps.laneHubAsks `() => registry` — the ask registry (`lib/program/lane-hub-asks.js`).
 * @param {Function} deps.ownerEvidence `(emSessionId, sinceIso, programId) => Promise<{transcriptRows,
 *   programmaticSubmissions}>` — the production reader (`lib/api/session-asks.js`).
 * @param {Function} deps.decideAttested `({body, assert}) => Promise<{status, payload}>` — the attested
 *   entry onto `_decideAdmitted` (lib/owner-asks-decide.js).
 * @param {Function} deps.getLane `(ticketId) => lane|null` — the program store's lane reader.
 * @param {Function} [deps.now] `() => number` — ms clock (tests pin it).
 * @returns {{laneHubAccess:Function}}
 */
function createLaneHubAccessDoor({ requireEm, laneHubAsks, ownerEvidence, decideAttested, getLane, now } = {}) {
  const clock = typeof now === 'function' ? now : () => Date.now();

  /**
   * @param {{callerSessionId:string, programId:string, ticketId:string, decision:'allow'|'deny',
   *   quote:string, machine?:string, ttlSec?:number}} args
   * @returns {Promise<{status:number, payload:object}>}
   */
  async function laneHubAccess(args = {}) {
    const callerSessionId = arg(args.callerSessionId);
    const programId = arg(args.programId);
    const ticketId = arg(args.ticketId);
    const decision = arg(args.decision).toLowerCase();
    // The optional machine the ask is on, by id OR display name (`findForLane` matches either).
    // Absent → the lane's most recent unexpired ask (never the LANE's own machine, which is a caller).
    const machine = arg(args.machine);

    // The door is EM-only. A TL caller (or any non-EM) never reaches the decider.
    let member = null;
    try {
      member = typeof requireEm === 'function' ? requireEm(callerSessionId, programId) : null;
    } catch {
      /* expected: a non-EM caller is `not_em`, never a 5xx */
      member = null;
    }
    if (!member) return { status: 403, payload: { ok: false, error: 'not_em' } };

    if (decision !== 'allow' && decision !== 'deny') {
      return { status: 400, payload: { ok: false, error: 'invalid_decision' } };
    }

    // The ask the lane already raised — nothing wider, and never another program's lane. The ask
    // lives on the SERVING machine, which is NOT the lane's own machine (`lane.machineId` is the caller),
    // so the lane's machine must never be passed as the serving machine: it would never match a real
    // registry. `machine`, when the caller names it, narrows to that serving machine; else the lane's
    // newest unexpired ask wins (`findForLane` with no machine).
    const lane = ticketId && typeof getLane === 'function' ? getLane(ticketId) : null;
    const registry = typeof laneHubAsks === 'function' ? laneHubAsks() : null;
    const ask = registry && typeof registry.findForLane === 'function' && lane
      ? registry.findForLane({
        ticketId,
        laneSessionId: lane.ctmSessionId,
        ...(machine ? { servingMachine: machine } : {}),
      })
      : null;
    if (!ask || (programId && ask.programId && String(ask.programId) !== programId)) {
      return { status: 409, payload: { ok: false, error: 'no_hub_ask' } };
    }

    // The OWNER's own words, read from the EM session's transcript through the production reader.
    const sinceIso = new Date((Number(clock()) || 0) - EVIDENCE_WINDOW_MS).toISOString();
    let evidence = null;
    try {
      evidence = typeof ownerEvidence === 'function'
        ? await ownerEvidence(callerSessionId, sinceIso, programId || undefined)
        : null;
    } catch {
      /* expected: an unreadable evidence source is never an approval — fail closed */
      evidence = null;
    }
    const quoteNorm = normalizeQuoteText(args.quote);
    const match = matchOwnerWordsRow({
      transcriptRows: evidence && evidence.transcriptRows,
      programmaticSubmissions: evidence && evidence.programmaticSubmissions,
      quoteNorm,
    });
    // A rule-1 miss is never a bare `quote_not_found`. This door holds the freshness, so it
    // maps the matcher's reason through the same `mapOwnerWordsMiss` the grant door uses — naming
    // transcript_behind vs quote_not_in_transcript (with detail/will_recheck/hint). Rules 2/3 and every
    // ask-relative reason below pass through unchanged.
    if (!match.ok) {
      return {
        status: 422,
        payload: ownerWordsRequired(mapOwnerWordsMiss({
          reason: match.reason, quote: args.quote, evidence, windowStart: sinceIso,
        })),
      };
    }

    const row = match.row || {};
    // The words must name the target — the serving machine (full id, or base name as a whole
    // word), its DISPLAY name (`ask.servingName`, e.g. a friendly machine name — what the owner types), or the ask's
    // #shortRef. The gate's instance id (`ctm-<host>-<port>`) is not what an owner types, so the
    // display name is the branch that fires in practice.
    const names = quoteNamesMachine(ask.servingMachine, quoteNorm)
      || quoteNamesMachine(ask.servingName, quoteNorm)
      || quoteNamesRef(ask.shortRef, quoteNorm);
    if (!names) return { status: 422, payload: ownerWordsRequired('target_not_named') };

    // A sentence said before the ask named something else. The ECHO_SKEW_MS slack covers the
    // relay's record-before-write ordering (the same rule the grant door applies).
    const rowAtMs = evidenceAt(row.at);
    const askAtMs = Number(ask.at);
    if (!Number.isFinite(rowAtMs) || !Number.isFinite(askAtMs) || rowAtMs < askAtMs - ECHO_SKEW_MS) {
      return { status: 422, payload: ownerWordsRequired('said_before_ask') };
    }

    // A "no" never becomes an Allow.
    if (decision === 'allow' && NEGATION_RE.test(quoteNorm)) {
      return { status: 422, payload: ownerWordsRequired('negated') };
    }

    // The ONE decision, exactly the ask's own scope, through the SAME admitted tail. The
    // certified assert is the queue client and the forward's owner-assert.
    const ttlSec = clampTtlSec(args.ttlSec);
    const body = { machine: ask.servingMachine, id: ask.askId, decision, ttlSec };
    const result = await decideAttested({ body, assert: `em-words:${callerSessionId}` });
    const status = Number(result && result.status) || 0;
    const payload = (result && result.payload && typeof result.payload === 'object') ? result.payload : {};

    // A 2xx RESOLVED the ask — the lane's registry row has served its purpose, whether the handler
    // answered 200 on this machine or queued a 202 for the serving one. Anything else (a refusal, a
    // transport fault) leaves the row for the next attempt.
    if (status >= 200 && status < 300 && registry && typeof registry.clear === 'function') {
      try { registry.clear(ask.askId); } catch { /* expected: a failed clear never fails the decision */ }
    }
    return {
      status,
      payload: {
        ...payload,
        decided: { machine: ask.servingMachine, id: ask.askId, status },
        said_at: toIsoAt(row.at),
        row_ref: row.row_ref === undefined ? null : row.row_ref,
      },
    };
  }

  return { laneHubAccess };
}

/**
 * The 422 body: the owner's words did not count, and the reason says why. A rule-1 miss
 * arrives already mapped by `mapOwnerWordsMiss`, so its `detail`/`will_recheck`/`hint` ride along; every
 * other reason (rules 2/3, `target_not_named`, `said_before_ask`, `negated`) is passed through
 * unchanged, exactly as before. A `say` (the exact phrase the quote must contain) rides along
 * too, so this second owner-words door reports the same field the grant door does.
 */
function ownerWordsRequired(miss) {
  const mapped = typeof miss === 'string' ? { reason: miss } : (miss || {});
  return {
    ok: false,
    error: 'owner_words_required',
    reason: mapped.reason || 'owner_words_required',
    ...(mapped.detail ? { detail: mapped.detail } : {}),
    ...(mapped.will_recheck === undefined ? {} : { will_recheck: mapped.will_recheck }),
    ...(mapped.hint ? { hint: mapped.hint } : {}),
    ...(mapped.say ? { say: mapped.say } : {}),
  };
}

/** One evidence timestamp in ms — a finite number is already ms; anything else goes through Date.parse. */
function evidenceAt(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  return Date.parse(arg(value));
}

/**
 * The HTTP glue for `POST /api/programs/mine/lane-hub-access`. Kept beside the door it serves for
 * the same reason the lane-key handler lives in init/01.js: it is the door's own row.
 *
 * Caller identity is derived EXACTLY as the lane-approval handler derives it (`callerSessionIdOf`: the
 * `X-CTM-Session-Id` header, else the body's `ctm_session_id`), and the program is the caller's own EM
 * membership — the body carries no program id.
 *
 * @param {object} deps
 * @param {Function} deps.laneHubAccess the door above.
 * @param {Function} deps.resolveProgramId `(callerSessionId) => programId` — the caller's member row.
 * @param {object} deps.http the shared HTTP helpers (respond, bearer check, JSON read, caller identity,
 *   the super-agent flag, the JSON body ceiling and a lazy getter for the server deps bag — read at
 *   CALL time, since `configure()` may not have run when this module loaded).
 * @returns {Function} an `(req, res)` route handler.
 */
function createLaneHubAccessRoute({ laneHubAccess, resolveProgramId, http } = {}) {
  const {
    superAgentEnabled, respond, requireRuntimeBearer, readJsonOr400, callerSessionIdOf, depsOf, maxBodyBytes,
  } = http || {};
  return async function handlePostLaneHubAccess(req, res) {
    if (!superAgentEnabled()) return respond(res, depsOf(), 404, { ok: false, code: 'not_found' });
    if (!requireRuntimeBearer(req, res)) return undefined;
    const read = await readJsonOr400(req, res, maxBodyBytes);
    if (!read.ok) return undefined;
    const data = read.data && typeof read.data === 'object' ? read.data : {};
    const callerSessionId = callerSessionIdOf(req, data);
    const programId = typeof resolveProgramId === 'function' ? arg(resolveProgramId(callerSessionId)) : '';
    const result = await laneHubAccess({
      callerSessionId,
      programId,
      ticketId: data.ticket_id,
      decision: data.decision,
      quote: data.quote,
      // The optional serving machine (id or display name) — absent → the lane's newest ask.
      machine: data.machine,
      ttlSec: data.ttl_sec,
    });
    return respond(res, depsOf(), result.status, result.payload);
  };
}

module.exports = { createLaneHubAccessDoor, createLaneHubAccessRoute };
