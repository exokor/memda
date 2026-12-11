//@provides: GRANT_FAILURE_WHAT, GRANT_INSUFFICIENT_SCOPE_HINT, GRANT_LOCAL_AUTH_CODES, GRANT_INBOX_APPROVE_HINT, GRANT_ASK_ID_PREFIX, GRANT_WRITE_KINDS, GRANT_OWNER_SESSION_CODE, GRANT_OWNER_SESSION_HINT, GRANT_OWNER_GATE_CODES, GRANT_TRANSPORT_CODES, isOwnerGateRefusal, grantTransportRefusalText, grantTransportCodeOf, grantInboxApproveHint, grantFailureText
// The grant card's failure/fallback copy: `grantFailureText` — the ONE line every grant-card surface
// renders for a refusal — plus the constants and helpers only it reads. Split out of
// public/js/core/grant-card.js so the card module stays inside the 1500-line cap. Move-only: no
// behaviour change.
//
// Dual mode, exactly like js/core/grant-card.js and js/core/pending-grant-pill.js: the top-level
// declarations become browser globals (this script is loaded just before grant-card.js) and
// `module.exports` serves the Node tests. `_gftText` is this module's OWN private copy of `_text`:
// classic scripts share one top-level scope, and grant-card.js keeps its own `_text` (the `_oa`-prefix
// rule in js/core/owner-asks-external.js — a moved helper takes its own copy rather than reaching back
// into the module it left).

// The "what failed" half of every grant-card failure line, keyed by call kind.
const GRANT_FAILURE_WHAT = Object.freeze({
  pending: 'Could not read pending grants',
  card: 'Could not read the card',
  approve: 'Approve failed',
  deny: 'Deny failed',
});

// The deterministic refusal of the incident. The hub's forwarded call reaches the box
// under the pool-peer principal, which holds only {sync, peer-control}: the box's answer is a fixed
// 403, so the owner is told the cause and the one action that fixes it — not "try again".
const GRANT_INSUFFICIENT_SCOPE_HINT = 'the box does not admit this hub on the grant route; '
  + 'it needs a CTM restart on a build with the grant peer rows';

// A stale phone auth made every 10 s poll of the pending grants read `http_auth ... deny`, and the banner
// blamed the session's box for a refusal THIS machine minted. An auth refusal is therefore never
// labelled with `sessionMachine`: only a FORWARDED answer carries `body.machineName`, and a refusal
// that carries none is answered by the machine the phone is talking to, so it is reported plainly without
// a box name. These two codes (or the same word in `error`, or a bare 401/403) are that class.
const GRANT_LOCAL_AUTH_CODES = Object.freeze(['insufficient_scope', 'unauthorized']);
// A grant WRITE refused for scope
// is not a "try again". A box that does not admit this hub on the grant route still answers the ask on
// the ONE route that works — approve by id from the need-you inbox (public/js/core/owner-asks-inbox.js
// `decideOwnerAsk`, POST /api/owner-asks/decide) — so a write's line names that path, and the ask
// itself (`grant:<grantId>`, the merged owner-ask view's own id, lib/owner-asks.js:215) when the caller
// knows it.
const GRANT_INBOX_APPROVE_HINT = 'Approve it from the need-you inbox';
const GRANT_ASK_ID_PREFIX = 'grant:';
const GRANT_WRITE_KINDS = Object.freeze(['approve', 'deny']);

// The server's own refusal code for "this
// caller is not the owner here". The card keys on it to leave the grant PENDING and name the two ways
// that DO work — the EM's owner-words door (type your go in the session) and the paired phone. One
// neutral line, no pairing link: a proven browser approves here instead (it claims the local proof).
const GRANT_OWNER_SESSION_CODE = 'owner_session_required';
const GRANT_OWNER_SESSION_HINT = 'Approve this on your phone or type your go in the session.';

// The owner-gate FAMILY. Every code
// in this set renders GRANT_OWNER_SESSION_HINT and NEVER the raw code, so the owner's view no longer
// depends on which build the answering box runs (a box behind the fix answers the legacy
// `owner_auth_required`). Keyed on `body.code` only. The unit test ITERATES this list, so a code
// added here without a mapping fails at once; the documented failure mode is a NEW owner code left out
// of the set, which would still render raw — whoever adds one sees this comment and this test.
const GRANT_OWNER_GATE_CODES = Object.freeze([
  'owner_session_required', 'owner_auth_required', 'owner_scope_required', 'owner_action_denied',
]);

function _gftText(value) {
  return value === null || value === undefined ? '' : String(value);
}

// The three transport codes — the
// hub's own refusal for a box that is restarting, unreachable or link-down — and the ONE neutral sentence
// a card/pending READ refused with one of them renders. A COPY, not a reach-across: this module is loaded
// BEFORE public/js/core/grant-card-queue.js (which owns the same sentence for the card itself), and the
// `_gftParseRetryAfterMs` rule applies — a moved helper takes its own copy. tests/grant-card-queue.test.js
// pins the two builders to the same string, so they can never drift apart silently.
const GRANT_TRANSPORT_CODES = Object.freeze(['machine_restarting', 'machine_unreachable', 'machine_link_down']);

/**
 * "<M> is restarting — the card will refresh when it is back" (`is not answering` for unreachable /
 * link down). The owner cannot act on a machine coming back, so this never says "try again" and never
 * wears a raw `HTTP 503`: the card refreshes itself.
 */
function grantTransportRefusalText(machineName, code) {
  const name = _gftText(machineName).trim() || 'The machine';
  return name + (_gftText(code) === 'machine_restarting' ? ' is restarting' : ' is not answering')
    + ' — the card will refresh when it is back';
}

/** The transport code this refusal body carries (`code` first, then the same word in `error`), or ''. */
function grantTransportCodeOf(body) {
  const code = _gftText(body && (body.code || body.error)).trim();
  return GRANT_TRANSPORT_CODES.includes(code) ? code : '';
}

// `Retry-After` delay-seconds or an
// HTTP-date, per RFC 9110 section 10.2.3. This is this module's own copy of the canonical parser
// `public/m/app.js parseRetryAfterMs` (its nearest neighbour, reached by public/m/private-api.js), so
// a phone reading a header and a card reading a body agree on the delay.
function _gftParseRetryAfterMs(value) {
  const raw = _gftText(value).trim();
  if (!raw) return 0;
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.max(0, Math.ceil(Number(raw) * 1000));
  const dateMs = Date.parse(raw);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : 0;
}

/**
 * The owner-actionable line for a rate-limit refusal, so a throttled Approve/Deny tells the owner
 * to wait instead of reading as a bare "refused". The wait comes from whichever hint the caller has:
 * `options.retryAfterMs`/`body.retryAfterMs` (milliseconds, the JSON body CTM now sends) or
 * `options.retryAfter` (the raw `Retry-After` header). With no hint it still reads as actionable.
 */
function _gftRateLimitText(what, options, body) {
  const fromMs = Math.max(0, Number(options && options.retryAfterMs) || 0)
    || Math.max(0, Number(body && body.retryAfterMs) || 0);
  const ms = fromMs || _gftParseRetryAfterMs(options && (options.retryAfter || options.retryAfterHeader));
  const seconds = ms > 0 ? Math.max(1, Math.ceil(ms / 1000)) : 0;
  return what + ' — too many requests from this device; try again in '
    + (seconds > 0 ? seconds + ' s' : 'a moment');
}

// No phone surface wears a raw `HTTP <n>`. A
// refusal's numeric status becomes plain words; `detail` (the server's own code/error, or the machine's
// sentence) is what names the cause. 401/403, 404, 5xx and the rest each read differently.
function _gftRefusalPhrase(status) {
  const s = Number(status) || 0;
  if (s === 401 || s === 403) return 'did not allow it';
  if (s === 404) return 'has nothing there';
  if (s >= 500) return 'could not answer';
  return 'refused it';
}

/** Is this refusal body one of the owner-gate family (the caller then renders the hint, not the code)? */
function isOwnerGateRefusal(body) {
  return GRANT_OWNER_GATE_CODES.includes(_gftText(body && body.code).trim());
}

/** The one action a scope refusal leaves — with the ask's own id when the caller knows it. */
function grantInboxApproveHint(askId) {
  const id = _gftText(askId).trim();
  return GRANT_INBOX_APPROVE_HINT + (id ? ' (ask ' + id + ')' : '');
}

/**
 * The line for a refusal minted on THIS machine, or '' when `r` is not one (the caller then keeps the
 * machine-labelled line). `r` is `{code, errorText, status, detail, askId}` off the response body/status;
 * the code may be the server's own `code` or the same word in `error` (the incident's body was
 * `{"error":"insufficient_scope"}`), and a bare 401/403 counts too.
 */
function _localAuthRefusalText(kind, what, r) {
  const code = _gftText(r && r.code).trim();
  const errorText = _gftText(r && r.errorText).trim();
  const status = Number(r && r.status) || 0;
  const askId = _gftText(r && r.askId).trim();
  const named = GRANT_LOCAL_AUTH_CODES.includes(code) ? code
    : GRANT_LOCAL_AUTH_CODES.includes(errorText) ? errorText : '';
  if (!named && status !== 401 && status !== 403) return '';
  // A WRITE refused for scope is answered on the route that reaches the box that checks it, so
  // the line names the inbox (and the ask) instead of the read-path's plain "not allowed" report.
  if (named === 'insufficient_scope' && GRANT_WRITE_KINDS.includes(kind)) {
    return what + ' — ' + grantInboxApproveHint(askId);
  }
  return what + ' — this phone is not allowed (' + _gftText(r && r.detail) + ')';
}

// The ONE failure text every grant-card surface renders. Pure. `kind` is
// 'pending' | 'card' | 'approve' | 'deny'; `body` is the parsed error payload (a non-JSON body is {});
// `sessionMachine` is the EM's machine when the caller knows it.
//
// The incident: the box answered `403 {"error":"insufficient_scope"}` and the old reader looked
// only at `code`, so the owner saw a bare "Could not read pending grants" with no cause. Every line now
// names the machine (when the answer came from it), the refusal in PLAIN WORDS (`did not allow it`,
// `could not answer`, … — never a raw `HTTP <n>`) and the server's `code` (or `error`).
//
// A machine is named ONLY when the answer came from that machine — `body.machineName`
// (the forwarded body) — never for an auth refusal minted here (`sessionMachine` was blaming the
// session's box for a local refusal; see GRANT_LOCAL_AUTH_CODES).
function grantFailureText(kind, options) {
  const o = options && typeof options === 'object' ? options : {};
  const body = o.body && typeof o.body === 'object' ? o.body : {};
  const k = _gftText(kind);
  const what = GRANT_FAILURE_WHAT[k] || GRANT_FAILURE_WHAT.pending;
  const code = _gftText(body.code).trim();
  const errorText = _gftText(body.error).trim();
  const bodyMachine = _gftText(body.machineName).trim();
  // The label is a NAME, never the session machine's id — `body.machineName` is the
  // server's own label; the session machine id goes through the ladder and only leaves this
  // site's own terminator ("the CTM server", a name) when nothing at all names it.
  const gftLabel = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
  const machine = bodyMachine || (gftLabel
    ? gftLabel.nameOf({ instanceId: o.sessionMachine }, 'the CTM server')
    : (_gftText(o.sessionMachine).trim() || 'the CTM server'));
  if (isOwnerGateRefusal(body)) {
    // The WHOLE owner-gate family — not only the new code — renders the one hint, and
    // NEVER the raw code (the legacy `owner_auth_required` wording and the bare code are gone). The
    // background pending poll no longer paints at all, so these lines are reached by an owner's
    // own CLICK (approve/deny/card read) or a direct read, and still answer that click. For the two
    // READ kinds the hint IS the whole line; a WRITE keeps its "what failed" half so the owner sees
    // whether an approve or a deny was refused.
    if (k === 'approve' || k === 'deny') return what + ' — ' + GRANT_OWNER_SESSION_HINT;
    return GRANT_OWNER_SESSION_HINT;
  }
  const status = Number(o.status) || 0;
  if (!status) return what + ' — could not reach ' + machine;
  // A 429 / `rate_limited` is ACTIONABLE — the owner's tap was throttled, not refused — so it is
  // answered with the wait, never the refusal phrase or a raw `HTTP 429`. Checked before the local
  // auth-refusal branch (which only matches 401/403 scope codes) so the two can never disagree.
  if (status === 429 || code === 'rate_limited' || errorText === 'rate_limited') {
    return _gftRateLimitText(what, o, body);
  }
  // A READ refused because the owning machine is in a transport state is not a failure the
  // owner can act on — the hub queues the click and the card refreshes itself. So the card/pending line IS
  // the one neutral sentence, never the forwarder's own "… — try again in a few seconds" (the box's
  // sentence, which the generic branch below would echo as `detail`) and never a raw `HTTP 503`. Checked
  // here — after the actionable 429, before `detail` — so the general refusal path is untouched for every
  // other code. A WRITE (`approve`/`deny`) is NOT here: it has its own queued/refused answer in the card.
  const transportCode = grantTransportCodeOf(body);
  if (transportCode && (k === 'pending' || k === 'card')) {
    return grantTransportRefusalText(bodyMachine, transportCode);
  }
  // The forwarder's own refusal carries the machine's sentence in `error`; prefer it there.
  const detail = ((code === 'machine_unreachable' || code === 'machine_restarting') && errorText)
    ? errorText
    : (code || errorText || 'no detail');
  const askId = _gftText(o.askId).trim();
  const local = bodyMachine ? '' : _localAuthRefusalText(k, what, { code, errorText, status, detail, askId });
  if (local) return local;
  let text = what + ' — ' + machine + ' ' + _gftRefusalPhrase(status) + ': ' + detail;
  if (code === 'insufficient_scope' || errorText === 'insufficient_scope') {
    text += ' — ' + GRANT_INSUFFICIENT_SCOPE_HINT;
  }
  // A WRITE refused for scope names the one path that reaches the box that CHECKS it — the
  // need-you inbox's approve-by-id — plus the ask, when the caller knows it.
  const writeBlocked = GRANT_WRITE_KINDS.includes(k)
    && (code === 'insufficient_scope' || errorText === 'insufficient_scope');
  if (writeBlocked) text += ' — ' + grantInboxApproveHint(askId);
  return text;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    grantFailureText, grantInboxApproveHint,
    GRANT_FAILURE_WHAT, GRANT_INSUFFICIENT_SCOPE_HINT, GRANT_LOCAL_AUTH_CODES,
    GRANT_INBOX_APPROVE_HINT, GRANT_ASK_ID_PREFIX, GRANT_WRITE_KINDS,
    GRANT_OWNER_SESSION_CODE, GRANT_OWNER_SESSION_HINT,
    GRANT_OWNER_GATE_CODES, isOwnerGateRefusal,
    GRANT_TRANSPORT_CODES, grantTransportRefusalText, grantTransportCodeOf,
  };
}
