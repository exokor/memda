//@provides: ownerAskOutcomeText, OWNER_GATE_TEXT, OWNER_ASK_DECIDE_REFUSED_TEXT, ownerAskDecideRefusalHtml, ownerAskDecideDismissed, ownerAskRememberDecideDismissed, ownerAskForgetDecideDismissed, _resetOwnerAskDecideDismissed, ownerAskDecideRefused, ownerAskHandleDecideDismiss, OWNER_ASK_ERROR_TEXT, OWNER_ASK_ALREADY_ANSWERED_TEXT, OWNER_ASK_MENU_CHANGED_MESSAGE, OWNER_ASK_CLIENT_REFUSAL_REASON, OWNER_ASK_RELAY_REFUSED_CODE, staleHeadLabel, queuedDeliveryHint, queuedOutcomeText, queuedRowHtml, queuedEntryFor, reconcileQueued, _oaoOpenTarget, _oaoMenuFingerprint, ownerAskPanelPlacement, _oaoIsoOf, _oaoAskSessionNameOf, defaultOwnerAskNotify, ownerAskUnseenText, ownerAskAlertsOffLines, ownerAskUnseenMarkerHtml, ownerAskAlertsOffHtml, ownerAskMetaHtml, OWNER_ASK_ACCESS_HINT, OWNER_ASK_NOTICE_TTL_MS, ownerAskPhoneNoticeApi, ownerAskPhoneNoticeFallback, _oaoIsAccessAsk, _oaoNextStepHint, _oaoNoticeKind, _oaoAggregateOutcome, settledOutcomeText, settledRowHtml, collectOwnerAskSettledNotices, OWNER_ASK_SETTLED_SEEN_PREFIX, ownerAskMachineOffline, renderUnshownSettledRows, _resetOwnerAskSettledRowsSeen, ownerAskMachineSectionHtml, ownerAskMachineReach, ownerAskOpenState, ownerAskReasonLineHtml, _oaoLastAttemptText
// NO @needs line: everything here is declared in this file (an EMPTY `//@needs:` line is not recognised
// by bin/client-globals-lint.js — its `\s*` after the colon swallows the newline and the next line
// becomes a bogus name).
// The ONE outcome-sentence table, split
// out of public/js/core/owner-asks-inbox.js.
//
// WHY the split: the inbox sits exactly on the 1500-line ratchet (tools/file-size-lint.js) and
// public/index.html is line-frozen, so this self-contained half moves out instead of the markup — the
// same seam owner-asks-inbox-style.js, owner-asks-external.js and owner-asks-inbox-dismiss.js already
// are. Nothing about the rule changes: the same names are reachable where they were.
//
// WHAT MOVED: `ownerAskOutcomeText` and its constant tables (OWNER_ASK_MENU_CHANGED_ERRORS /
// OWNER_ASK_MENU_CHANGED_MESSAGE, OWNER_ASK_ERROR_TEXT, OWNER_ASK_ALREADY_ANSWERED_TEXT,
// OWNER_ASK_UNKNOWN_ERROR_TEXT / OWNER_ASK_UNKNOWN_ERROR_HINT, OWNER_ASK_UNREACHABLE_HINT,
// OWNER_ASK_DEFAULT_SESSION_NAME) and the two helpers only it used (`_ttlText` → `_oaoTtlText`,
// `_originHost` → `_oaoOriginHost`) plus `_outcomeSessionName` / `_allowOutcomeText`.
//
// Adds, below the outcome table: the unreachable head label
// (`staleHeadLabel`), the queued-row markup + Cancel (`queuedRowHtml`) and the 202 sentence
// (`queuedOutcomeText`), plus the client's queued-state fold (`reconcileQueued` / `queuedEntryFor`), and
// it takes in card-copy helpers that moved out of the inbox so it stays inside its 1500-line cap: the
// four names (`_askAllowChoices` / `_scopeLine` / `_recallLine` / `_ttlWords` → the `_oao…` names
// here) and the card's own button renderers (`_oaoOpenTarget` / `_oaoMenuFingerprint`). (The button
// renderers themselves now live next door in owner-asks-cards.js — this file stayed at its cap too.)
//
// THE RULE IT SPELLS: every decide error code becomes ONE owner sentence with the next step —
// the visible string NEVER carries the raw code (that is how "Could not decide: browser_ask_needs_card"
// told the owner nothing), and a 2xx names what the answer actually did.
//
// The incident this half fixes. An ask allowed a while after it was
// raised had already been pruned by the serving box, the route answered `409 already_decided`, and this
// function rendered "Already answered" (type `info`) — which the inbox reads as settled and DROPS the
// row, so the surface looked like success while nothing was granted. Now the route's `ask_expired` (and
// an `already_decided` whose `outcome` is `expired`) is an `error` outcome carrying the server's own
// `message`, so the row stays and the owner is told to expect a fresh ask.
//
// Dual browser/node (the inbox's own pattern): a plain classic-<script> global in the browser, plus
// `module.exports` for the tests and the node callers. index.html and public/m/index.html load this file
// immediately BEFORE the inbox module, exactly as they load the other three split files.
//
// PRIVATE NAMES ARE `_oao…`. Four classic <script>s share ONE global namespace (owner-asks-external.js
// already took `_oa…`, owner-asks-inbox-dismiss.js `_oad…`), so a bare `function _text` here would
// silently shadow — or be shadowed by — the same name next door.
//
// Adds the
// larger half of the same seam: the ONE reach verdict (`ownerAskMachineReach`), the open-state rule
// (`ownerAskOpenState`) and the one reason line. (The card renderer `ownerAskItemHtml`, the reply row and
// its send leg `ownerAskQueueSend` — calling the EXISTING public/js/queue-remote-send.js helper rather than
// a second fetch — moved one file further out, to owner-asks-cards.js, which loads right AFTER this file.)
// Two rules the pair enforce: an unusable control is `aria-disabled` (never `disabled`) with a
// `data-owner-ask-reason` line in its own item, and a live machine is never described as offline or as
// "coming back".

function _oaoText(value) {
  return value === null || value === undefined ? '' : String(value);
}

// The one neutral line a browser that fails the local proof sees. It names the two paths that work
// (the phone, or typed owner words) and offers NO action and NO link. `var` (not `const`) so the
// classic-<script> page global is readable by public/js/core/owner-asks-cards.js's tooltip;
// `module.exports` covers node and the tests.
var OWNER_GATE_TEXT = 'Approve this on your phone or type your go in the session.';

/**
 * (design rule: a refused decide is never a silent no-op): the ONE line a REFUSED decide
 * draws INSIDE the card that was clicked, so a click the owner gate turned down is never a silent no-op.
 * The rule that every warning is dismissable gives it a Dismiss control: hiding it
 * hides THAT line only — the per-surface refused record stands, and the next refused click draws the
 * line again (the refusal sites call `ownerAskForgetDecideDismissed`). The line carries no pairing
 * link: it is a SENTENCE now, with no
 * link and no prompt — a refused desktop click says what happened and stops there.
 * `dismissKey` is the caller's opaque key (the ask's `machine/id`, the grant card's `sessionId|grantId`);
 * a caller that passes none gets the line without a Dismiss control.
 */
// The line names no pairing step: it re-uses the ONE neutral gate line,
// lower-cased, so a refused decide reads "Not done: approve this on your phone or type your go in the session."
var OWNER_ASK_DECIDE_REFUSED_TEXT = 'Not done: ' + OWNER_GATE_TEXT.charAt(0).toLowerCase() + OWNER_GATE_TEXT.slice(1);
var OWNER_ASK_DECIDE_DISMISS_ATTR = 'data-owner-ask-decide-dismiss';
function ownerAskDecideRefusalHtml(esc, dismissKey, dismissAttr) {
  const escape = typeof esc === 'function' ? esc : _oaoEsc;
  const key = _oaoText(dismissKey).trim();
  // Two surfaces share this renderer (the asks card and the program-grant card), and each routes its own
  // Dismiss: a fixed allow-list keeps a caller from inventing a hook no handler ever reads.
  const attr = _oaoText(dismissAttr).trim() === 'data-grant-decide-dismiss' ? 'data-grant-decide-dismiss' : OWNER_ASK_DECIDE_DISMISS_ATTR;
  const dismiss = key
    ? '<button type="button" class="owner-ask-refused-dismiss owner-ask-decide-dismiss" ' + attr + '="' + escape(key) + '">Dismiss</button>'
    : '';
  return '<div class="owner-ask-refused-line owner-ask-decide-refused" data-owner-ask-refused-line="decide">'
    + '<span class="owner-ask-refused-text">' + escape(OWNER_ASK_DECIDE_REFUSED_TEXT) + '</span>'
    + dismiss
    + '</div>';
}

/* Design rule (every warning is dismissable): the refusal LINES this page has hidden,
 * keyed by the key its own renderer was given. Memory only — a refused decide's own record is per-surface
 * module state that never outlives a reload either — and cleared for a key the moment that key's next
 * refusal is recorded, so dismissing hides one line while a later refused click draws it again. The key
 * spaces are disjoint by construction (an ask is `machine/id`, a grant card `sessionId|grantId`). */
var OWNER_ASK_DECIDE_DISMISS_MAX = 50;
var _oaoDecideDismissed = new Set();

/** Has THIS line (its own key) been dismissed on this page? Never throws. */
function ownerAskDecideDismissed(key) {
  const k = _oaoText(key).trim();
  if (!k) return false;
  try {
    return _oaoDecideDismissed.has(k) === true;
  } catch {
    /* expected: an unreadable dismissal set reads as "not dismissed" — the line is shown, never hidden */
    return false;
  }
}

/** Remember one line's dismissal (newest kept, capped). */
function ownerAskRememberDecideDismissed(key) {
  const k = _oaoText(key).trim();
  if (!k) return false;
  _oaoDecideDismissed.add(k);
  if (_oaoDecideDismissed.size > OWNER_ASK_DECIDE_DISMISS_MAX) {
    const oldest = _oaoDecideDismissed.values().next();
    if (!oldest.done) _oaoDecideDismissed.delete(oldest.value);
  }
  return true;
}

/** Forget one line's dismissal — called when that key's decide is refused AGAIN, so the next refused
 *  click is never silent. Returns true when a dismissal was there to clear. */
function ownerAskForgetDecideDismissed(key) {
  const k = _oaoText(key).trim();
  if (!k) return false;
  return _oaoDecideDismissed.delete(k);
}

/** Test seam: the page's dismissal memory must not leak between tests. */
function _resetOwnerAskDecideDismissed() {
  _oaoDecideDismissed = new Set();
}

/** Has THIS ask's own decide been refused by the owner gate on this page? `options.decideRefusedKeys`
 *  is the mount's set of `machine/id` keys (owner-asks-inbox.js `decide()`); a realm without it answers
 *  false, so a caller that never passes one renders exactly what it did before. A line this page's owner
 *  dismissed reads as "not refused" — the refusal itself still stands. Never throws. */
function ownerAskDecideRefused(options, ask) {
  const set = options && options.decideRefusedKeys;
  if (!set || typeof set.has !== 'function') return false;
  const key = _oaoText(ask && ask.machine).trim() + '/' + _oaoText(ask && ask.id).trim();
  try {
    return set.has(key) === true && ownerAskDecideDismissed(key) !== true;
  } catch { /* expected: a foreign Set-like reads as "not refused" */ return false; }
}

/**
 * (design rule: every warning is dismissable; the refused-decide line no longer takes the
 * pairing line): one refused-decide line's Dismiss click from the
 * asks popover. It hides THAT line (the node leaves the DOM) and remembers the line's own key, so a
 * repaint cannot draw it back while a LATER refused decide for the same key clears the memory and draws it
 * again. The grant card carries its own copy of this handler (owner-ask-grant-card.js / grant-card.js).
 * Returns true when the event belonged to a refused-decide line; never throws.
 */
function ownerAskHandleDecideDismiss(target, event, repaint) {
  const line = target && typeof target.closest === 'function' ? target.closest('[data-owner-ask-decide-dismiss]') : null;
  if (!line) return false;
  if (event && typeof event.preventDefault === 'function') event.preventDefault();
  const key = _oaoText(line.getAttribute('data-owner-ask-decide-dismiss')).trim();
  if (key) ownerAskRememberDecideDismissed(key);
  const box = typeof line.closest === 'function' ? line.closest('[data-owner-ask-refused-line]') : null;
  if (box && typeof box.remove === 'function') box.remove();
  else if (typeof repaint === 'function') repaint();
  return true;
}

/* The ONE owner-gate predicate — public/js/core/grant-failure-text.js's `isOwnerGateRefusal`, never a
 * second list of codes. Global-first (a classic-<script> function in the browser), then `require` for node;
 * a realm that lost the file degrades to "not a gate refusal" (the next branch's raw-code sentence stands). */
function _oaoOwnerGateRefusal(body) {
  if (typeof isOwnerGateRefusal === 'function') return isOwnerGateRefusal(body);
  if (typeof globalThis !== 'undefined' && typeof globalThis.isOwnerGateRefusal === 'function') return globalThis.isOwnerGateRefusal(body);
  if (typeof require === 'function') {
    try {
      return require('./grant-failure-text.js').isOwnerGateRefusal(body);
    } catch {
      // HANDLE: a realm without the predicate loses only the pairing branch; the caller's next branch answers.
      return false;
    }
  }
  return false;
}

// The decide route's 400 reasons that mean "the menu moved under this button" — the ask is
// still open, only this rendered option is gone. The inbox cannot answer it any more, so it says so and
// re-enables the button instead of pretending the ask is gone (the next frame re-renders it).
const OWNER_ASK_MENU_CHANGED_ERRORS = ['invalid_decision', 'choice_stale', 'choice_option_not_found'];
const OWNER_ASK_MENU_CHANGED_MESSAGE = 'Menu changed — open the session to answer';
// Every decide error code as ONE owner sentence with the next step.
const OWNER_ASK_ERROR_TEXT = {
  // The ask names no site, so the owner picks one on the Machines page.
  browser_ask_origin_missing: 'Choose which sites to allow on the Machines page',
  // The inbox never grants developer mode — that is a card-only choice.
  browser_ask_needs_card: 'This needs developer mode — allow it on the Machines page',
  grant_not_effective: "Allowed, but it didn't take effect — open the session and retry",
  use_grant_card: 'Answer this on its grant card',
  not_decidable: 'Open the session to answer',
  access_grant_invalid: "That access can't be granted this way — open the Machines page",
};
// The ask was pruned before it was answered, so no decision was recorded. The server's
// own `message` (when it sends one) wins — this is the fallback sentence.
const OWNER_ASK_EXPIRED_TEXT = 'This ask expired — the agent will ask again';
// An answer that lost the race is not a failure — it says what happened and stops.
const OWNER_ASK_ALREADY_ANSWERED_TEXT = 'Already answered';
const OWNER_ASK_UNKNOWN_ERROR_TEXT = "Couldn't apply your answer";
const OWNER_ASK_UNKNOWN_ERROR_HINT = ' — open the session';
// The next step for an ACCESS ask, which is answered on its OWN card. "open the session" is
// never a next step for one — there is no session to open that could approve it — so the sentences that
// name a next step for it use this hint instead (`_oaoNextStepHint`).
const OWNER_ASK_ACCESS_HINT = ' — nothing was applied. Try again.';
// What an outcome names when the ask carries no label of its own.
const OWNER_ASK_DEFAULT_SESSION_NAME = 'the session';
const OWNER_ASK_UNREACHABLE_HINT = " — try again when it's back";
// A tombstone names what happened to a decided/expired ask. `allow`/`deny` are
// settled (the row can go); `expired` is the incident's own case and is surfaced as an ERROR, so the
// inbox keeps the row until the next frame removes it and the owner is told the agent will ask again.
const OWNER_ASK_TOMBSTONE_TEXT = { allow: 'Already allowed', deny: 'Already denied' };
// The CORE decide's own local refusals — nothing reached the server, so
// the sentence says why and names a next step THAT WORKS for that fault ("a remedy that doesn't
// work is worse than none"). Only the page-load faults point at a refresh; a card the markup cannot answer
// (`invalid_request`) says so and sends the owner to the session. `not_installed` is the phone view's own
// no-decide-path refusal. `text = "Couldn't send your answer: " + reason + next`.
const OWNER_ASK_CLIENT_REFUSAL_REASON = {
  invalid_request: { reason: "this card can't be answered from here", next: ' — open the session.' },
  no_fetch: { reason: "this page can't send it right now", next: '. Refresh the page.' },
  not_installed: { reason: "the page isn't ready", next: '. Refresh the page.' },
};
// The coordinator's gateway answer (`502 owner_refused_relay`) for a member's relayed
// credential refusal — the phone is still paired; the answer is owed on the machine that refused.
const OWNER_ASK_RELAY_REFUSED_CODE = 'owner_refused_relay';

/** A ttl in seconds as the owner says it — "1 h", "30 min", "2 h"; '' for a missing/unreadable one. */
function _oaoTtlText(ttlSec) {
  const seconds = Math.floor(Number(ttlSec));
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds % 3600 === 0) return (seconds / 3600) + ' h';
  if (seconds % 60 === 0) return (seconds / 60) + ' min';
  return Math.max(1, Math.round(seconds / 60)) + ' min';
}

/** The host a grant's origin names ("https://github.com/x" → "github.com"); '' when unreadable. */
function _oaoOriginHost(origin) {
  const raw = _oaoText(origin).trim();
  if (!raw) return '';
  if (raw === '*') return 'all sites';
  // The scheme is stripped textually: a scheme-less origin ("github.com") is not a URL to parse, and both
  // shapes must name the same host.
  const bare = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^\/\//, '').split('/')[0].split('?')[0].trim();
  return bare || raw;
}

/**
 * The session an outcome names — the ask's own `sessionLabel`, else the page's row resolver
 * (`opts.sessionName`, called exactly as the inbox's `_askSessionNameOf` calls it), else "the session".
 */
function _oaoOutcomeSessionName(ask, options) {
  const label = _oaoText(ask && ask.sessionLabel).trim();
  if (label) return label;
  if (typeof options.sessionName === 'function') {
    let resolved = '';
    try {
      resolved = _oaoText(options.sessionName(ask)).trim();
    } catch {
      // HANDLE: a caller-supplied resolver must never take the outcome down; the default name stands.
      resolved = '';
    }
    if (resolved) return resolved;
  } else {
    const given = _oaoText(options.sessionName).trim();
    if (given) return given;
  }
  return OWNER_ASK_DEFAULT_SESSION_NAME;
}

/**
 * The coordinator/hub's own name when one is KNOWN — the caller's (`options.hubName`), else the
 * ask's — and '' when neither says. Never a raw id. A sentence that would read as a mid-sentence capital
 * naming nothing ("…refused This computer's relay…") uses THIS one; `_oaoHubName` keeps the plain-phrase
 * fallback for the sentences that open with it.
 */
function _oaoKnownHubName(ask, options) {
  const given = _oaoText(options && options.hubName).trim();
  if (given) return given;
  return _oaoText(ask && ask.hubName).trim();
}

/** What a sentence calls the coordinator/hub a failed action was sent to, with its plain-phrase
 * fallback when no name is known. */
function _oaoHubName(ask, options) {
  return _oaoKnownHubName(ask, options) || 'This computer';
}

/** The success sentence for a `granted` body — browser names the host, read/exec name the tier. */
function _oaoAllowOutcomeText(granted, session) {
  const duration = _oaoTtlText(granted.ttlSec);
  const tail = duration ? ' for ' + duration : '';
  const tier = _oaoText(granted.tier).trim();
  if (tier === 'browser') {
    const host = _oaoOriginHost(Array.isArray(granted.origins) ? granted.origins[0] : '');
    return 'Allowed ' + session + ' to use ' + (host || 'the browser') + tail;
  }
  if (tier) return 'Allowed ' + tier + ' for ' + session + tail;
  return 'Allowed';
}

// ── The unreachable card and the queued row ─────────
// The hub holds a decision it could not deliver in its bounded
// outbox (lib/owner-ask-decision-outbox.js): a click is answered `202 {ok, queued:true, machine, id,
// expiresAt}` and the entry rides each machine's `queued` list until it leaves (delivered /
// settled_elsewhere / moot / expired_undelivered / cancelled / refused). Everything here is the client
// half: what a stale machine's card says, and what a decided-but-not-delivered ask shows.
//
// The four card-copy helpers below moved here (verbatim, renamed `_oao…`) from
// public/js/core/owner-asks-inbox.js, which sits on its 1500-line cap; the inbox reads them back through
// its `_ownerAskSplitFn` resolver exactly like the outcome sentences. Behaviour is unchanged.
/**
 * The head label of a
 * machine the hub cannot deliver to, read off the ONE reach verdict (`ownerAskMachineReach`). `live` has no
 * state line at all; `link_down` says the control link is down and the answer is held and sent when it is
 * back; `offline` says the box is offline and the answer is held and applied when it is back. A caller that
 * still passes the earlier boolean is read as `false` → live, `true` → offline, so no older call site can
 * turn into a bare "can't reach" with no promise.
 */
function staleHeadLabel(name, reach) {
  const who = _oaoText(name).trim() || 'this machine';
  if (reach === 'live' || reach === false) return '';
  if (reach === 'link_down') return "can't reach " + who + ' right now — answers are held and sent when the link is back';
  return who + ' is offline — answers are held and applied when it\'s back';
}

/** What an ENABLED Allow/Deny on a stale card promises — one line, and the buttons' `title`. */
function queuedDeliveryHint(name) {
  const who = _oaoText(name).trim() || 'the machine';
  return 'applied when ' + who + ' is back (held up to 24 h)';
}

/** The decision a queued entry carries. */
function _oaoQueuedDecisionLabel(entry) {
  const decision = _oaoText(entry && entry.decision).trim();
  if (decision === 'deny') return 'Deny';
  if (entry && entry.always === true) return 'Always for this session';
  const ttl = _oaoTtlText(entry && entry.ttlSec);
  return ttl ? 'Allow ' + ttl : 'Allow';
}

/** An instant as the reader's own HH:MM; '' for an unreadable one (never a guessed time). */
function _oaoHhmm(value) {
  const ms = Math.floor(Number(value));
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const at = new Date(ms);
  if (Number.isNaN(at.getTime())) return '';
  return String(at.getHours()).padStart(2, '0') + ':' + String(at.getMinutes()).padStart(2, '0');
}

/* ---------------------------------------------------------------------------------------------
 * The inbox's line-budget overflow — three
 * PURE helpers moved out of public/js/core/owner-asks-inbox.js so it can carry the seen receipts and the
 * card's `#ref` without crossing its 1500-line cap (tools/file-size-lint.js). None of them has a rule of
 * its own: `ownerAskPanelPlacement` is the panel geometry the inbox's `place()` calls, and the other two
 * are the pure halves of its meta line. All three are hoisted `function` declarations, so the inbox's
 * global-first split resolver finds them in the browser and `require` finds them in node.
 * ------------------------------------------------------------------------------------------- */

/**
 * Pure. The panel's top-left corner and height cap: right-aligned to `anchorRect.right`,
 * `gap` below its bottom, clamped into `viewport` with `margin` on every side, its height capped to the
 * space left below it (never below `minHeight`). A null `anchorRect` (the chip is not rendered) falls
 * back to the viewport's top-right corner. Whole px in, whole px out; never throws.
 *
 * Moved verbatim from the inbox, whose three constants (`OWNER_ASK_PANEL_GAP_PX`,
 * `OWNER_ASK_VIEWPORT_MARGIN_PX`, `OWNER_ASK_PANEL_MIN_HEIGHT_PX`) remain its own `@provides` — the
 * caller passes them in, so the two files can never drift; the defaults are those same values, which is
 * what a direct 3-argument call (test, a lost-realm caller) gets.
 *
 * @param {object|null} anchorRect `{bottom, right}` of the chip
 * @param {{width?: number, height?: number}} panelSize
 * @param {{width?: number, height?: number}} viewport
 * @param {{margin?: number, gap?: number, minHeight?: number}} [metrics]
 */
function ownerAskPanelPlacement(anchorRect, panelSize, viewport, metrics) {
  const size = panelSize && typeof panelSize === 'object' ? panelSize : {};
  const view = viewport && typeof viewport === 'object' ? viewport : {};
  const anchor = anchorRect && typeof anchorRect === 'object' ? anchorRect : null;
  const m = metrics && typeof metrics === 'object' ? metrics : {};
  const margin = Number.isFinite(Number(m.margin)) ? Number(m.margin) : 8;
  const gap = Number.isFinite(Number(m.gap)) ? Number(m.gap) : 6;
  const minHeight = Number.isFinite(Number(m.minHeight)) ? Number(m.minHeight) : 160;
  const width = Math.max(0, Math.round(Number(size.width) || 0));
  const viewWidth = Math.max(0, Math.round(Number(view.width) || 0));
  const viewHeight = Math.max(0, Math.round(Number(view.height) || 0));
  const top = Math.round((anchor ? Number(anchor.bottom) || 0 : margin) + (anchor ? gap : 0));
  const right = anchor ? Number(anchor.right) || 0 : viewWidth - margin;
  const left = Math.max(margin, Math.min(Math.round(right) - width, viewWidth - margin - width));
  const maxHeight = Math.max(minHeight, viewHeight - top - margin);
  return { top: top, left: left, maxHeight: Math.round(maxHeight) };
}

/** An ask's `createdAt` as an ISO string for `<time datetime>`/`title`; '' when unreadable. */
function _oaoIsoOf(value) {
  const ms = _oaoTimeMs(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

/** An ask's time as ms; NaN for anything unreadable (a number, a numeric string or an ISO string). */
function _oaoTimeMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  const asNumber = Number(value);
  if (_oaoText(value).trim() !== '' && Number.isFinite(asNumber)) return asNumber;
  const parsed = Date.parse(_oaoText(value));
  return Number.isFinite(parsed) ? parsed : NaN;
}

/**
 * The session the ask came from — the page's tab title (`opts.sessionName(ask)`) when it has
 * one, else the ask's own `sessionLabel`, else nothing at all. A resolver that throws is the caller's
 * bug, not the inbox's: it degrades to `sessionLabel`.
 */
function _oaoAskSessionNameOf(ask, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  if (typeof o.sessionName === 'function') {
    let name = '';
    try {
      name = _oaoText(o.sessionName(ask)).trim();
    } catch {
      // HANDLE: a caller-supplied resolver must never take the card down; its own label is the fallback.
      name = '';
    }
    if (name) return name;
  }
  return _oaoText(ask && ask.sessionLabel).trim();
}

/**
 * The sentence of a queued row. On a `live`
 * machine the entry is on its way, so the row reads "Sending… <answer> to <machine>" and never "will apply
 * when <machine> is back". On `link_down`/`offline` the promise stands, with the until-time.
 */
function _oaoQueuedSentence(entry, name, reach) {
  const who = _oaoText(name).trim() || 'the machine';
  if (reach === 'live') return 'Sending… ' + _oaoQueuedDecisionLabel(entry) + ' to ' + who;
  const until = _oaoHhmm(entry && entry.expiresAt);
  return 'Queued — ' + _oaoQueuedDecisionLabel(entry) + ' will apply when ' + who + ' is back'
    + (until ? ' (until ' + until + ')' : '');
}

// The outbox's last error code as the owner's plain words. Anything unknown still
// says what happened ("delivery failed (<code>)") rather than hiding the attempt — never a silent row.
const OWNER_ASK_LAST_ATTEMPT_TEXT = {
  machine_unreachable: (who) => "couldn't reach " + who,
  machine_restarting: (who) => who + ' was restarting',
  machine_tls_pin_missing: (who) => 'no trusted address for ' + who,
};

/**
 * "last try HH:MM: <plain reason>" for a queued entry the outbox has already tried
 * once — `entry.lastAttempt = {at, code}`, the new field on `pendingFor()` rows. '' when the entry carries
 * no attempt, or an unreadable time (never a guessed one).
 */
function _oaoLastAttemptText(entry, name) {
  const attempt = entry && entry.lastAttempt && typeof entry.lastAttempt === 'object' ? entry.lastAttempt : null;
  if (!attempt) return '';
  const hhmm = _oaoHhmm(attempt.at);
  if (!hhmm) return '';
  const who = _oaoText(name).trim() || 'the machine';
  const code = _oaoText(attempt.code).trim();
  const map = OWNER_ASK_LAST_ATTEMPT_TEXT[code];
  return 'last try ' + hhmm + ': ' + (map ? map(who) : 'delivery failed (' + (code || 'failed') + ')');
}

/**
 * The queued row — the sentence, the last-attempt line and its Cancel
 * button, replacing the card's decision buttons. `entry` is the hub's own `queued` entry (with an optional
 * `lastAttempt`); `reach` is the section's verdict (`live` reads "Sending…"); a missing escaper falls back
 * to this file's own. The sentence div carries `data-owner-ask-reason="1"`: a queued row IS its own
 * explanation, which is how the meta-test reads it.
 */
function queuedRowHtml(ask, entry, machineName, esc, reach) {
  const escape = typeof esc === 'function' ? esc : (value) => _oaoText(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const machine = _oaoText(ask && ask.machine).trim();
  const ids = ask && Array.isArray(ask.groupIds) && ask.groupIds.length > 1
    ? ask.groupIds.join(',') : _oaoText(ask && ask.id).trim();
  const who = _oaoText(machineName).trim() || _oaoText(ask && ask.machineName).trim() || (typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel.nameOf(ask, CTMMachineLabel.ANOTHER) : 'the machine');
  const attempt = _oaoLastAttemptText(entry, who);
  return '<div class="owner-ask-detail" data-owner-ask-queued="1" data-owner-ask-reason="1">'
    + escape(_oaoQueuedSentence(entry, who, reach)) + '</div>'
    + (attempt ? '<div class="owner-ask-detail" data-owner-ask-last-attempt="1">' + escape(attempt) + '</div>' : '')
    + '<div class="owner-ask-actions">'
    + '<button type="button" class="owner-ask-action" data-owner-ask-decision="cancel-queued"'
    + ' data-owner-ask-machine="' + escape(machine) + '" data-owner-ask-id="' + escape(ids) + '">Cancel</button>'
    + '</div>';
}

/** The ONE sentence a queued answer says — accepted, not delivered yet. */
function queuedOutcomeText(ask, body, options) {
  const b = body && typeof body === 'object' ? body : {};
  const opts = options && typeof options === 'object' ? options : {};
  const machine = _oaoText(b.machineName).trim() || _oaoText(opts.machineName).trim()
    || _oaoText(ask && ask.machineName).trim()
    || (typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel.nameOf(ask || b, CTMMachineLabel.ANOTHER) : 'the machine');
  return { text: 'Queued — applied when ' + machine + ' is back.', type: 'success', cls: 'queued' };
}

/* ---------------------------------------------------------------------------------------------
 * The FINAL LINE of a queued answer. The hub keeps each settle for
 * DECISION_OUTBOX_SETTLED_SHOW_MS and serves it as `machines[].queuedSettled`; the client renders one
 * machine-host line per row, ONCE (the seen-set is the caller's). The sentence table:
 * Delivered → the applied sentence; moot / settled_elsewhere(ask_expired) → the closed-on-holder sentence;
 * settled_elsewhere(already_decided) → the existing tombstone text; expired_undelivered → "nothing was
 * applied"; refused → its reason; cancelled → "Canceled".
 * ------------------------------------------------------------------------------------------- */

/** The ask closed on the holder before the machine came back. */
function _oaoSettledMootText(name) {
  const who = _oaoText(name).trim() || 'the machine';
  return 'The request closed before ' + who + ' came back — the session will ask again if it still needs access';
}

/**
 * The ONE sentence a settled queued entry leaves on its machine-host line. `row` is the
 * hub's `queuedSettled` entry — `{id, decision, outcome, detail, at}`; `decision` is 'allow'|'deny'.
 * Pure; an unknown outcome falls back to a neutral "settled" line rather than throwing.
 */
function settledOutcomeText(row, name) {
  const who = _oaoText(name).trim() || 'the machine';
  const entry = row && typeof row === 'object' ? row : {};
  const outcome = _oaoText(entry.outcome).trim();
  const decided = _oaoText(entry.decision).trim() === 'deny' ? 'Deny' : (entry.decision ? 'Allow' : 'answer');
  if (outcome === 'delivered') return { text: 'Applied — your ' + decided + ' for ' + who + ' was applied.', type: 'success', cls: 'applied' };
  if (outcome === 'cancelled') return { text: 'Canceled', type: 'info', cls: 'refused' };
  if (outcome === 'expired_undelivered') {
    return { text: 'Your ' + decided + ' for ' + who + ' expired before it came back — nothing was applied', type: 'error', cls: 'refused' };
  }
  if (outcome === 'settled_elsewhere') {
    const detail = entry.detail && typeof entry.detail === 'object' ? entry.detail : {};
    if (_oaoText(detail.error).trim() === 'ask_expired') return { text: _oaoSettledMootText(who), type: 'info', cls: 'moot' };
    return { text: OWNER_ASK_ALREADY_ANSWERED_TEXT, type: 'info', cls: 'applied' };
  }
  if (outcome === 'moot') return { text: _oaoSettledMootText(who), type: 'info', cls: 'moot' };
  if (outcome === 'refused') {
    const detail = entry.detail && typeof entry.detail === 'object' ? entry.detail : {};
    const reason = _oaoText(detail.error).trim() || _oaoText(detail.status).trim();
    return { text: reason ? 'Refused — ' + reason : 'Refused', type: 'error', cls: 'refused' };
  }
  return { text: 'Settled', type: 'info', cls: 'applied' };
}

/**
 * One settled row as a machine-host line — `<div class="owner-ask-detail"
 * data-owner-ask-settled="1">…</div>`. `machineName` names the holder; `esc` is the caller's escaper.
 */
function settledRowHtml(row, machineName, esc) {
  const escape = typeof esc === 'function' ? esc : (value) => _oaoText(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const sentence = settledOutcomeText(row, machineName);
  return '<div class="owner-ask-detail" data-owner-ask-settled="1">' + escape(sentence.text) + '</div>';
}

/** The notice-key namespace a settled host line rides; the phone skips it in its mover. */
const OWNER_ASK_SETTLED_SEEN_PREFIX = 'settled\u0000';
/** The "once each" memory's bound — a long-lived phone must not grow without limit. */
const OWNER_ASK_SETTLED_SEEN_MAX = 500;

/** Each phone notice store keeps its OWN "once each" memory (a page may have two views). */
const _oaoSettledSeenByStore = new WeakMap();

/**
 * The PHONE's "once each" collector for settled host lines. `store` is the phone's
 * own notice Map — the memory of what it has already shown is held against it in a WeakMap, so no
 * per-view wiring is needed; `setNotice(key, text, type, settled)` is the phone's notice sink, marked
 * `settled:true` so its `moveDepartedNotices` never re-keys a final line onto the host slot and loses
 * it. Walks a `GET /api/owner-asks` payload's `machines[].queuedSettled` and emits ONE notice per row it
 * has not shown yet (keyed `machine\0id\0at`), in the core module's own sentence, so a refresh re-offers
 * the same rows but a line is drawn once, not once per read. Lives here (not in public/m/owner-asks.js)
 * so the phone module stays inside its own-line budget; nothing here reads a clock, a store or a socket.
 *
 * @param {Map<string, object>} store the phone view's notice Map (the once-each memory is keyed by it)
 * @param {object} held the `GET /api/owner-asks` payload
 * @param {(key: string, text: string, type: string, settled: boolean) => void} setNotice the phone's sink
 * @returns {void}
 */
function collectOwnerAskSettledNotices(store, held, setNotice) {
  if (!store || typeof setNotice !== 'function') return;
  let seen = _oaoSettledSeenByStore.get(store);
  if (!seen) { seen = new Set(); _oaoSettledSeenByStore.set(store, seen); }
  const machines = Array.isArray(held && held.machines) ? held.machines : [];
  for (const machine of machines) {
    const rows = Array.isArray(machine && machine.queuedSettled) ? machine.queuedSettled : [];
    if (!rows.length) continue;
    const name = _oaoText(machine && machine.machineName).trim() || (typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel.nameOf(machine, CTMMachineLabel.ANOTHER) : 'another machine');
    for (const row of rows) {
      const seenId = OWNER_ASK_SETTLED_SEEN_PREFIX + _oaoText(machine && machine.machine).trim() + '\u0000'
        + _oaoText(row && row.id).trim() + '\u0000' + _oaoText(row && row.at);
      if (seen.has(seenId)) continue;
      seen.add(seenId);
      while (seen.size > OWNER_ASK_SETTLED_SEEN_MAX) seen.delete(seen.values().next().value);
      const sentence = settledOutcomeText(row, name) || {};
      setNotice(seenId, sentence.text, sentence.type, true);
    }
  }
}

/**
 * The client's offline verdict — the SAME `machineIsOffline` the Machines list
 * uses when that global exists, else the identical inline rule. An unknown/absent health is NOT offline
 * (the hub carried no verdict, which is the earlier behaviour). `info` is a machine group from
 * `GET /api/owner-asks`. Lives here so the inbox's group renderer stays inside its 1500-line cap.
 *
 * @param {object} info a `machines[]` entry
 * @returns {boolean}
 */
function ownerAskMachineOffline(info) {
  const health = _oaoText(info && info.health).trim();
  if (health === '') return false;
  /* global machineIsOffline */
  if (typeof machineIsOffline === 'function') return !!machineIsOffline({ health });
  return health !== 'reachable';
}

/** The ONE reach verdict — `live` | `link_down` | `offline`. The hub's own
 *  `reachVerdict` (the control link's first-hand heartbeat beats the registry probe) is the truth whenever
 *  present; an older payload carries none, so this falls back to exactly the earlier rule: `stale`
 *  + a non-`reachable` health is `offline`, `stale` alone `link_down`, and an un-stale machine is `live`
 *  UNLESS its known health is present and not `reachable` — then it is still `offline` (an un-stale machine
 *  with no health, or `reachable`, is `live`). */
function ownerAskMachineReach(info) {
  const reach = _oaoText(info && info.reach).trim();
  if (reach === 'live' || reach === 'link_down' || reach === 'offline') return reach;
  const offline = ownerAskMachineOffline(info);
  if (info && info.stale === true) return offline ? 'offline' : 'link_down';
  return offline ? 'offline' : 'live';
}

/** The one reason line — a control the owner cannot use still EXPLAINS itself
 *  (the usability rule), so every `aria-disabled="true"` control carries one inside its own `.owner-ask-item`. */
function ownerAskReasonLineHtml(text, esc) {
  const escape = typeof esc === 'function' ? esc : _oaoEsc;
  return '<div class="owner-ask-detail" data-owner-ask-reason="1">' + escape(text) + '</div>';
}

/** May this page OPEN the ask's session? — the only thing "Go to
 *  session" depends on any more (reach is NOT consulted: a stale machine's session can still be on this hub,
 *  and blacking out the trip-to-tab was the defect). `sessionOnPage(id)` absent => ON PAGE, so an
 *  older caller keeps its enabled button; the reason names the session and the machine it is on. */
function ownerAskOpenState(ask, sessionOnPage, options) {
  const sessionId = _oaoOpenTarget(ask);
  if (typeof sessionOnPage !== 'function' || !sessionId) return { enabled: true, reason: '' };
  let onPage = true;
  try {
    onPage = !!sessionOnPage(sessionId);
  } catch {
    // HANDLE: a caller-supplied membership test must never take the card down; treat it as on page.
    onPage = true;
  }
  if (onPage) return { enabled: true, reason: '' };
  const label = _oaoAskSessionNameOf(ask, options) || sessionId;
  const machine = _oaoText(ask && ask.machineName).trim() || (typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel.nameOf(ask, CTMMachineLabel.ANOTHER) : 'this machine');
  return { enabled: false, reason: label + " isn't listed on this page yet — open it from " + machine + "'s own page" };
}

/**
 * The DESKTOP's "once each" memory for settled host lines — this page remembers,
 * keyed `machine\0id\0at`, every settled row it has drawn, so a refresh (or a merged push repeating the
 * same payload) does not repeat a line the owner has read. Bounded; reset by the seam below.
 */
const _oaoSettledRowsSeen = new Set();

/** One host line per UNSHOWN settled row of this machine, and marks each as shown. */
function renderUnshownSettledRows(info, machine, name, esc) {
  const rows = Array.isArray(info && info.queuedSettled) ? info.queuedSettled : [];
  let html = '';
  for (const row of rows) {
    const key = _oaoText(machine).trim() + '\0' + _oaoText(row && row.id).trim() + '\0' + _oaoText(row && row.at);
    if (_oaoSettledRowsSeen.has(key)) continue;
    _oaoSettledRowsSeen.add(key);
    while (_oaoSettledRowsSeen.size > OWNER_ASK_SETTLED_SEEN_MAX) {
      _oaoSettledRowsSeen.delete(_oaoSettledRowsSeen.values().next().value);
    }
    html += settledRowHtml(row, name, esc);
  }
  return html;
}

/** The desktop once-each memory's reset seam (a page reload starts blank). */
function _resetOwnerAskSettledRowsSeen() { _oaoSettledRowsSeen.clear(); }

/**
 * A machine section's head — the name, the reach state line and the
 * `data-owner-ask-offline` / `data-owner-ask-stale` markers — plus, for the DESKTOP, any settled host line
 * not yet drawn (`options.settledAtHost` suppresses those: the phone draws them at the host). Returns the
 * HTML, the `undeliverable` verdict and the reach the caller folds into its cards.
 */
function ownerAskMachineSectionHtml(info, machine, name, esc, options) {
  const opts = options && typeof options === 'object' ? options : {};
  // ONE verdict drives the whole section — the head's state line, the card classes and
  // (below) the open/choose/reply controls. The two `data-owner-ask-*` markers keep their old meaning:
  // `stale` is the control link (`link_down`), `offline` is the registry's own verdict.
  const reach = ownerAskMachineReach(info);
  const stale = reach === 'link_down';
  const offline = reach === 'offline';
  const undeliverable = reach !== 'live';
  const state = staleHeadLabel(name, reach);
  const head = '<div class="owner-ask-machine' + (undeliverable ? ' owner-ask-stale' : '') + '"'
    + ' data-owner-ask-machine-head="' + esc(machine) + '"'
    + (stale ? ' data-owner-ask-stale="1"' : '')
    + (offline ? ' data-owner-ask-offline="1"' : '') + '>'
    + '<span class="owner-ask-machine-name">' + esc(name) + '</span>'
    + (undeliverable ? '<span class="owner-ask-machine-state">' + esc(state) + '</span>' : '')
    + '</div>';
  const settled = opts.settledAtHost === true ? '' : renderUnshownSettledRows(info, machine, name, esc);
  return { html: head + settled, undeliverable: undeliverable, reach: reach };
}

/** `machine/id`, the one key the client's queued state is kept under. */
function _oaoAskKey(machine, id) {
  const m = _oaoText(machine).trim();
  const i = _oaoText(id).trim();
  return m && i ? m + '/' + i : '';
}

/** The ids a rendered row answers — its grouped members, else its single id. */
function _oaoAskIds(ask) {
  const group = ask && Array.isArray(ask.groupIds) ? ask.groupIds : [];
  const raw = group.length ? group : [_oaoText(ask && ask.id).trim()];
  return raw.map((id) => _oaoText(id).trim()).filter(Boolean);
}

/**
 * The queued entry a rendered row shows — the click's own mark (`local`) wins until the hub's
 * `queued` list (`serverQueued`) confirms it, else null. Pure.
 */
function queuedEntryFor(ask, serverQueued, local) {
  const machine = _oaoText(ask && ask.machine).trim();
  const ids = _oaoAskIds(ask);
  if (local && typeof local.get === 'function') {
    for (const id of ids) {
      const hit = local.get(_oaoAskKey(machine, id));
      if (hit) return hit;
    }
  }
  for (const entry of (Array.isArray(serverQueued) ? serverQueued : [])) {
    if (entry && ids.includes(_oaoText(entry.id).trim())) return entry;
  }
  return null;
}

/**
 * Fold this frame's hub `queued` lists into the client's queued state, in place, and hand it
 * back. `state = {local: Map<key, entry>, seen: Set<key>, undelivered: Set<key>}`: `local` is the row a
 * card shows right now, `seen` the keys the hub has listed at least once, and `undelivered` the asks
 * whose entry LEFT `queued` while the card stayed open (refused / expired_undelivered / moot —
 * "could not be delivered"). A click's 202 mark (`local`, not yet `seen`) is never mistaken for that
 * departure: only a key the hub DID list and then dropped counts. A key whose card is gone is dropped
 * (the existing "resolved" path). Never throws.
 */
function reconcileQueued(state, merged) {
  const s = state && typeof state === 'object' ? state : {};
  const local = s.local instanceof Map ? s.local : new Map();
  const seen = s.seen instanceof Set ? s.seen : new Set();
  const undelivered = s.undelivered instanceof Set ? s.undelivered : new Set();
  const listed = new Set();
  const machines = merged && Array.isArray(merged.machines) ? merged.machines : [];
  for (const machine of machines) {
    if (!machine || typeof machine !== 'object') continue;
    for (const entry of (Array.isArray(machine.queued) ? machine.queued : [])) {
      const key = _oaoAskKey(machine.machine, entry && entry.id);
      if (!key) continue;
      listed.add(key);
      local.set(key, entry);       // the hub's own copy replaces the click's mark
      undelivered.delete(key);     // a fresh queued row is not an undelivered one
    }
  }
  const open = new Set();
  for (const ask of (merged && Array.isArray(merged.asks) ? merged.asks : [])) {
    if (ask && typeof ask === 'object') open.add(_oaoAskKey(ask.machine, ask.id));
  }
  for (const key of [...local.keys()]) {
    if (listed.has(key)) { seen.add(key); continue; }
    if (!open.has(key)) { local.delete(key); seen.delete(key); undelivered.delete(key); continue; }
    if (!seen.has(key)) continue;  // the click's own mark: the hub has not confirmed it yet
    local.delete(key);
    seen.delete(key);
    undelivered.add(key);          // it left `queued` with the card still open: it could not be delivered
  }
  for (const key of [...undelivered]) if (!open.has(key)) undelivered.delete(key);
  return { local: local, seen: seen, undelivered: undelivered };
}

/** The ALLOW CHOICES of an access ask — moved here from the inbox; identical behaviour. */
function _oaoAskAllowChoices(ask) {
  if (_oaoText(ask && ask.kind).trim() !== 'access') return null;
  const ref = ask && ask.ref && typeof ask.ref === 'object' ? ask.ref : {};
  const tier = _oaoText(ref.tier).trim();
  if (tier !== 'read' && tier !== 'exec' && tier !== 'browser') return null;
  const hour = { label: 'Allow 1 h', ttlSec: 3600, always: false };
  const eight = { label: 'Allow 8 h', ttlSec: 28800, always: false };
  if (tier === 'browser') return [hour, eight];
  const durable = { label: 'Always for this session', ttlSec: null, always: true };
  return ref.lastAllowedAt ? [eight, hour, durable] : [hour, eight, durable];
}

/* SEC (pre-public review finding): a read/exec access ask is FULL HOST ACCESS, and the owner's scope
 * line must say so plainly. The two label strings live ONCE in public/js/machine-pool-hub-bridge.js
 * (the shipped base module); this resolves them from the page global in the browser and `require`s the
 * same file under Node — never a second copy. A realm with neither renders the line unchanged. */
function _oaoFullHostNotice(tier) {
  let api = null;
  try {
    if (typeof globalThis !== 'undefined' && globalThis.MachinePoolHubBridge) api = globalThis.MachinePoolHubBridge;
    if (!api && typeof require === 'function') api = require('../machine-pool-hub-bridge.js');
  } catch {
    api = null; // expected: a realm that shipped neither copy draws the scope line without the notice
  }
  return api && typeof api.hubBridgeFullHostNotice === 'function' ? api.hubBridgeFullHostNotice(tier) : '';
}

/** The SCOPE line — moved here from the inbox; identical behaviour, plus the SEC scope
 *  notice appended as one more clause. Tests/owner-asks-inbox.02.test.js pins this sentence and must be
 *  extended by the line's owner — the verb strings themselves are
 *  unchanged, only the trailing " · Full host access — …" clause is new. */
function _oaoScopeLine(ask) {
  if (_oaoText(ask && ask.kind).trim() !== 'access') return '';
  const ref = ask && ask.ref && typeof ask.ref === 'object' ? ask.ref : {};
  const tier = _oaoText(ref.tier).trim();
  if (tier !== 'read' && tier !== 'exec') return '';
  const head = _oaoText(ask.title).trim().split(' wants to ')[0].trim();
  const who = _oaoText(ask.sessionLabel).trim() || head || 'This session';
  const machine = _oaoText(ask.machineName).trim() || _oaoText(ask.machine).trim();
  const verb = tier === 'exec' ? 'run commands' : 'read files';
  const reads = tier === 'exec' || Array.isArray(ref.mergedTiers);
  const notice = _oaoFullHostNotice(tier);
  return 'Allow lets ' + who + ' ' + verb + ' on ' + machine + ' — this session only'
    + (reads ? ' (includes reading files)' : '')
    + (notice ? ' · ' + notice : '');
}

/** The last-Allow recall line — moved here from the inbox; identical behaviour. */
function _oaoRecallLine(ask, nowMs) {
  const ref = ask && ask.ref && typeof ask.ref === 'object' ? ask.ref : {};
  const at = _timeMsOao(ref.lastAllowedAt);
  const now = _timeMsOao(nowMs);
  if (!Number.isFinite(at) || !Number.isFinite(now)) return '';
  const span = _oaoTtlText(ref.lastAllowedTtlSec);
  return 'You allowed this session ' + Math.max(0, Math.round((now - at) / 60000)) + ' min ago'
    + (span ? ' for ' + span : '') + ' — it ran out.';
}

/** The inbox's `_timeMs` in this file's namespace — a number, a numeric string or an ISO string. */
function _timeMsOao(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  const asNumber = Number(value);
  if (_oaoText(value).trim() !== '' && Number.isFinite(asNumber)) return asNumber;
  const parsed = Date.parse(_oaoText(value));
  return Number.isFinite(parsed) ? parsed : NaN;
}

// The card's own button renderers moved here (verbatim, renamed `_oao…`) from
// public/js/core/owner-asks-inbox.js, which sits on its 1500-line cap — the same self-contained card-copy
// seam as `queuedRowHtml` and the four helpers above. The inbox reads all three names back through
// its `_ownerAskSplitFn` resolver; a realm that lost this module renders no button rather than throwing.
// Behaviour is unchanged: only the private-name prefix differs.

/** The machine a session ask's "Go to session" opens — its `sessionId`, else the ref's copy. */
function _oaoOpenTarget(ask) {
  return _oaoText(ask && ask.sessionId).trim() || _oaoText(ask && ask.ref && ask.ref.openSessionId).trim();
}

/** The menu fingerprint of a `choice` ask ('' for every other kind) — the extra half of its dismiss key. */
function _oaoMenuFingerprint(ask) {
  if (!ask || typeof ask !== 'object' || _oaoText(ask.kind).trim() !== 'choice') return '';
  const choice = ask.choice && typeof ask.choice === 'object' ? ask.choice : null;
  return _oaoText(choice && choice.fingerprint).trim();
}

/**
 * The outcome CLASS of a
 * decide result — exactly one of `applied` | `queued` | `refused`.
 *
 *   * `applied` — a 2xx the hub did NOT queue (the answer landed), or a 409 tombstone whose `outcome`
 *     is `allow`/`deny` (the machine already settled it — the decision IS the machine's).
 *   * `queued` — a 202 the hub is holding (`{queued:true}`): accepted, not delivered.
 *   * `refused` — everything else: nothing was applied, and the sentence says why.
 *
 * Pure: reads only `{ok, status, body}` and never throws.
 */
function _oaoOutcomeClass(result) {
  const r = result && typeof result === 'object' ? result : {};
  const body = r.body && typeof r.body === 'object' ? r.body : {};
  if (r.ok === true) return body.queued === true ? 'queued' : 'applied';
  if (_oaoText(body.error).trim() === 'already_decided') {
    const outcome = _oaoText(body.outcome).trim();
    if (outcome === 'allow' || outcome === 'deny') return 'applied';
  }
  return 'refused';
}

/** Is this the ACCESS kind of ask (the one whose card, not a session, is its answer surface)? */
function _oaoIsAccessAsk(ask) {
  return _oaoText(ask && ask.kind).trim() === 'access';
}

/**
 * the next step a sentence names for THIS ask. An ACCESS ask is answered on its own
 * card — opening a session cannot approve it — so it gets the own hint; every other ask kind keeps the
 * wording it always had, byte for byte.
 */
function _oaoNextStepHint(ask, hint) {
  return _oaoIsAccessAsk(ask) ? OWNER_ASK_ACCESS_HINT : hint;
}

/**
 * What a decision outcome SAYS, as `{text, type, cls}` — `success`
 * for an answer that landed, `error` for one that did not, `info` for one that no longer needs the owner
 * (it was already answered, or the menu moved). `cls` is the machine-readable class (see
 * `_oaoOutcomeClass`). Pure: no DOM, no clock, never throws.
 *
 * `options.sessionName` names the session (the rows' own resolver, or a plain string),
 * `options.label` is the menu option the owner clicked, for a `choose` answer, and `options.decision`
 * is the decision that was SENT — a 200 body need not echo it (`{ok:true, state:'resolved'}`).
 */
function ownerAskOutcomeText(ask, result, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const r = result && typeof result === 'object' ? result : {};
  const body = r.body && typeof r.body === 'object' ? r.body : {};
  const status = Number(r.status) || 0;
  const code = _oaoText(body.error).trim();
  const decision = _oaoText(body.decision).trim() || _oaoText(opts.decision).trim();
  const cls = _oaoOutcomeClass(r);
  if (r.ok === true) {
    // A 202 the hub QUEUED is not a grant — it was accepted and will be delivered when the
    // machine is reachable again. It has its own sentence, and it never says "Allowed".
    if (body.queued === true) return queuedOutcomeText(ask, body, opts);
    if (decision === 'deny') return { text: 'Denied', type: 'success', cls: cls };
    if (decision === 'choose') {
      const label = _oaoText(opts.label).trim();
      return { text: 'Answered: ' + (label || 'option'), type: 'success', cls: cls };
    }
    const granted = body.granted && typeof body.granted === 'object' ? body.granted : null;
    // An older server answers a bare `{ok:true, state:'resolved'}`: there is nothing to name but the fact.
    if (!granted) return { text: 'Allowed', type: 'success', cls: cls };
    return { text: _oaoAllowOutcomeText(granted, _oaoOutcomeSessionName(ask, opts)), type: 'success', cls: cls };
  }
  // The coordinator's gateway answer for a member's relayed credential refusal. The
  // card stays and the phone is still paired; the answer is owed on the machine that refused.
  if (code === OWNER_ASK_RELAY_REFUSED_CODE) {
    const machine = _oaoText(body.machineName).trim() || _oaoText(ask && ask.machineName).trim()
      || (typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel.nameOf(ask || body, CTMMachineLabel.ANOTHER) : 'The machine');
    const upstream = body.upstream && typeof body.upstream === 'object' ? body.upstream : {};
    const why = _oaoText(upstream.auth_error).trim() || _oaoText(upstream.error).trim() || 'refused';
    // Name the coordinator only when a name is KNOWN. An ask frame carries no `hubName`
    // (lib/owner-asks.js `accessAsks`), and "…refused This computer's relay…" is a mid-sentence capital
    // that names nothing — so the unnamed case reads "the relay of your answer" instead.
    const hub = _oaoKnownHubName(ask, opts);
    return {
      text: machine + ' refused ' + (hub ? hub + "'s relay of your answer" : 'the relay of your answer') + ' (' + why + '). '
        + 'Your phone is still paired. Answer it on ' + machine + '.',
      type: 'error',
      cls: cls,
    };
  }
  // The client deadline fired (`action_timeout`) or the request was aborted
  // (`action_aborted`) — nothing was applied, and the card stays for a retry.
  if (code === 'action_timeout' || code === 'action_aborted') {
    return { text: _oaoHubName(ask, opts) + " didn't answer within 15 s — nothing was applied. Try again.", type: 'error', cls: cls };
  }
  // The ask is GONE before it was answered. The server's own `message` is shown
  // verbatim (it names the machine and the outcome); the wording here is only the fallback. Both are an
  // ERROR — never the "Already answered" info that lets the inbox drop the row.
  const expiredText = _oaoText(body.message).trim() || OWNER_ASK_EXPIRED_TEXT;
  if (code === 'ask_expired') return { text: expiredText, type: 'error', cls: cls };
  if (code === 'already_decided' && _oaoText(body.outcome).trim() === 'expired') {
    return { text: expiredText, type: 'error', cls: cls };
  }
  if (OWNER_ASK_MENU_CHANGED_ERRORS.includes(code)) {
    // The menu moved under an access card's button — same fact, but its next step is the card, never
    // "open the session" (the access variant of the hint; every other kind keeps the exact old sentence).
    const moved = _oaoIsAccessAsk(ask) ? 'Menu changed' + OWNER_ASK_ACCESS_HINT : OWNER_ASK_MENU_CHANGED_MESSAGE;
    return { text: moved, type: 'info', cls: cls };
  }
  if (Object.prototype.hasOwnProperty.call(OWNER_ASK_ERROR_TEXT, code)) {
    return { text: OWNER_ASK_ERROR_TEXT[code], type: 'error', cls: cls };
  }
  // The core module's own local refusals — nothing was sent, so name the reason. This
  // MUST precede the status-0 unreachable branch, or a local refusal would read as "the machine is down".
  if (Object.prototype.hasOwnProperty.call(OWNER_ASK_CLIENT_REFUSAL_REASON, code)) {
    const refusal = OWNER_ASK_CLIENT_REFUSAL_REASON[code];
    return { text: "Couldn't send your answer: " + refusal.reason + refusal.next, type: 'error', cls: cls };
  }
  // The coordinator's OWN wall refused the action — its sign-in is being re-checked (a
  // 401), or it needs the owner (an `owner_*` 403). Neither is a machine-unreachable verdict.
  if (status === 401) {
    return { text: _oaoHubName(ask, opts) + " didn't accept this phone's sign-in for that action. Checking…", type: 'error', cls: cls };
  }
  // The route's owner-gate refusal renders the ONE neutral line with `action: null` — no
  // pairing link. It MUST precede the raw-code branch below, which is what the incident showed.
  if (_oaoOwnerGateRefusal(body)) {
    return { text: OWNER_GATE_TEXT, type: 'error', cls: cls, ownerGate: true, action: null };
  }
  if (status === 403 && /^owner_/.test(code)) {
    return { text: _oaoHubName(ask, opts) + ' needs the owner to confirm this action (' + code + ').', type: 'error', cls: cls };
  }
  if (code === 'machine_unreachable' || status === 0 || status === 503) {
    const machine = _oaoText(body.machineName).trim() || _oaoText(ask && ask.machineName).trim()
      || 'The machine that owns this session';
    return { text: machine + ' is unreachable' + OWNER_ASK_UNREACHABLE_HINT, type: 'error', cls: cls };
  }
  // A tombstone says what happened to a decided ask — an allow/deny is settled (`info`,
  // the row can go) and still distinct from the bare "Already answered" a status-409 with no outcome gets.
  if (code === 'already_decided' && OWNER_ASK_TOMBSTONE_TEXT[_oaoText(body.outcome).trim()]) {
    return { text: OWNER_ASK_TOMBSTONE_TEXT[_oaoText(body.outcome).trim()], type: 'info', cls: cls };
  }
  if (code === 'already_decided' || status === 409) {
    return { text: OWNER_ASK_ALREADY_ANSWERED_TEXT, type: 'info', cls: cls };
  }
  // The generic fallback is the last sentence that could send an ACCESS ask to a session it
  // cannot be approved from, so its hint is the access one (" — nothing was applied. Try again.").
  return {
    text: OWNER_ASK_UNKNOWN_ERROR_TEXT + ' (' + (code || status || 'failed') + ')'
      + _oaoNextStepHint(ask, OWNER_ASK_UNKNOWN_ERROR_HINT),
    type: 'error',
    cls: cls,
  };
}

/* ---------------------------------------------------------------------------------------------
 * The PHONE's PURE notice helpers,
 * moved out of public/m/owner-asks.js. That file's UMD factory (`createPhoneOwnerAsksModule`) is its
 * whole body, so every line inside it counts against ONE function budget (tools/file-size-lint.js: 200
 * own-lines) — the same line-budget seam owner-asks-inbox.js used for its own overflow. The phone
 * reads these back through its own `coreFn` resolver (a page global in the browser, `module.exports`
 * in node), and a realm that lost this file falls back to the phone's own notice bundle. All of them
 * are pure — no DOM, no clock, no fetch — so the desktop, which loads this file too, is unaffected.
 * The phone's passkey step-up ceremony was removed by design decision; only the notice
 * rules (a tap is one plain POST, and its own sentence) remain here.
 * ------------------------------------------------------------------------------------------- */

/**
 * How long a card-level notice outlives the read that would otherwise wipe it — per outcome
 * type. A refusal is worth reading (20 s); an acknowledgement or an "already answered" is not (8 s).
 */
const OWNER_ASK_NOTICE_TTL_MS = Object.freeze({ error: 20000, info: 8000, ok: 8000 });

/** A notice's type as one of the three TTL keys — 'ok' (a `success`), 'info', or 'error'. */
function _oaoNoticeKind(type) {
  const value = _oaoText(type).trim();
  if (value === 'success' || value === 'ok') return 'ok';
  if (value === 'error') return 'error';
  return 'info';
}

/**
 * ONE sentence for a grouped card. Any refusal wins ("K of N not applied: <the first
 * refusal>"), then any queued (the queued sentence), else the applied sentence extended with
 * " for N sessions" so one Allow that covered several members reads as one act.
 */
function _oaoAggregateOutcome(outcomes, count) {
  const all = Array.isArray(outcomes) ? outcomes : [];
  const refused = all.filter((one) => one && one.cls === 'refused');
  if (refused.length) {
    return { text: refused.length + ' of ' + count + ' not applied: ' + refused[0].text, type: 'error', cls: 'refused' };
  }
  const queued = all.find((one) => one && one.cls === 'queued');
  if (queued) return { text: queued.text, type: queued.type, cls: 'queued' };
  const applied = all[0] || { text: '', type: 'success', cls: 'applied' };
  return { text: applied.text + ' for ' + count + ' sessions', type: applied.type || 'success', cls: 'applied' };
}

/**
 * All of the above in ONE lookup — what the phone's `coreFn` resolves (a page global in the
 * browser, `module.exports` in node) so its own module holds no rule of its own, exactly like the outcome
 * sentences it already reads from here.
 */
function ownerAskPhoneNoticeApi() {
  return { noticeTtl: OWNER_ASK_NOTICE_TTL_MS, noticeKind: _oaoNoticeKind, aggregateOutcome: _oaoAggregateOutcome };
}

/**
 * The inert twin of the lookup above, for a phone realm whose own `coreFn` resolved neither this
 * file nor the api — this module's notice TTLs and an aggregate that just takes the first outcome. Kept in
 * this file, not in the phone module, so the phone's `createPhoneOwnerAsksModule` does not spend its
 * own-line budget on a table that has no phone-specific rule.
 */
function ownerAskPhoneNoticeFallback() {
  const first = (all) => (Array.isArray(all) && all[0]) || null;
  return { noticeTtl: OWNER_ASK_NOTICE_TTL_MS, noticeKind: () => 'info', aggregateOutcome: first };
}

/* The waiting notice for a NEW item, moved here from
 * public/js/core/owner-asks-inbox.js for that file's 1500-line budget. It raises the same four signals the
 * terminal's `onWaitingForInput` raises (the top-bar speaker pref, the page toast, the browser
 * `Notification` and the title flash) through helpers the page already has, so no new code is needed
 * there. Its answer-side sibling `defaultOwnerAskOutcomeNotify` stays in the inbox — an unowned test pins
 * that one's home. */

/**
 * Announce a NEW owner ask on the four surfaces the terminal already uses. Returns the
 * title-flash stopper, or null when nothing was raised (silenced pref, or no browser realm at all).
 *
 * @param {object} ask the ask being announced (its `sessionId` is what a click opens)
 * @param {string} message the already-composed sentence
 * @param {{kind?: string}} [options] the notice kind, for the dedupe key
 * @returns {null|Function}
 */
function defaultOwnerAskNotify(ask, message, options) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  const prefs = window.CtmNotifyPrefs;
  if (prefs && typeof prefs.notificationsEnabled === 'function' && !prefs.notificationsEnabled()) return null;
  const sessionId = _oaoText(ask && ask.sessionId).trim();
  const openSession = () => {
    if (typeof window.focus === 'function') window.focus();
    if (sessionId && typeof window.activateTab === 'function') window.activateTab(sessionId);
  };
  const key = _oaoAskKey(ask && ask.machine, ask && ask.id) || _oaoText(options && options.kind) || 'new';
  if (typeof window.showToast === 'function') {
    window.showToast(message, 'var(--yellow)', 5000, sessionId ? openSession : undefined, {
      key: 'owner-ask:' + key, kind: 'owner-ask', sessionId: sessionId,
    });
  }
  if (document.hidden !== true) return null;
  const silent = !(prefs && typeof prefs.soundsEnabled === 'function' && prefs.soundsEnabled());
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    try {
      const note = new Notification('CTM: needs you', {
        body: message, icon: '/icon-192.png', tag: 'owner-ask-' + key, silent: silent,
      });
      note.onclick = openSession;
    } catch {
      /* expected: a browser context may refuse Notification; the toast already showed the item */
    }
  }
  const originalTitle = document.title;
  let flashing = true;
  const timer = setInterval(() => {
    document.title = flashing ? 'Needs you' : originalTitle;
    flashing = !flashing;
  }, 1000);
  const stop = () => {
    clearInterval(timer);
    document.title = originalTitle;
    document.removeEventListener('visibilitychange', onVisible);
  };
  const onVisible = () => { if (!document.hidden) stop(); };
  document.addEventListener('visibilitychange', onVisible);
  setTimeout(stop, 30000);
  return stop;
}

/* ---------------------------------------------------------------------------------------------
 * The two honest
 * lines the cards and the inbox gain. Both are PURE text builders — the caller escapes every
 * interpolated value with its own escaper (`esc`) and owns the markup and the class names.
 * ------------------------------------------------------------------------------------------- */

/**
 * The UNSEEN MARKER — "Not seen on any screen since HH:MM" — for an ask the owning machine's
 * sweep alarmed on (`ask.unseenSince`, stamped onto the frame by lib/owner-asks.js `_collect()`). The
 * sentence is deliberately literal: it means NO surface posted a receipt that it displayed this ask —
 * it is not a claim about the owner's eyes. '' for a missing/unreadable stamp (the card shows nothing
 * rather than a guessed time).
 *
 * @param {number|string} unseenSince the alarm instant (ms)
 * @returns {string}
 */
function ownerAskUnseenText(unseenSince) {
  const hhmm = _oaoHhmm(unseenSince);
  return hhmm ? 'Not seen on any screen since ' + hhmm : '';
}

/**
 * One line per machine in this view whose phone-push subscriptions are ZERO and which still has a
 * pending ask — "Phone alerts are off on <machineName>". The count rides the frame/machine row
 * (`push.subscriptions`); a row with no `push` field says nothing (an older build never claims a
 * machine is silent when it cannot know).
 *
 * @param {object} merged the owner-asks payload (`{machines:[…], asks:[…]}`)
 * @returns {string[]} the lines, in machine-row order, one per affected machine
 */
function ownerAskAlertsOffLines(merged) {
  const machines = merged && Array.isArray(merged.machines) ? merged.machines : [];
  const asks = merged && Array.isArray(merged.asks) ? merged.asks : [];
  const pending = new Set();
  for (const ask of asks) {
    const machine = _oaoText(ask && ask.machine).trim();
    if (machine) pending.add(machine);
  }
  const lines = [];
  const seen = new Set();
  for (const row of machines) {
    if (!row || typeof row !== 'object' || !row.push || typeof row.push !== 'object') continue;
    if (Number(row.push.subscriptions) !== 0) continue;
    const machine = _oaoText(row.machine).trim();
    if (!machine || seen.has(machine) || !pending.has(machine)) continue;
    seen.add(machine);
    lines.push('Phone alerts are off on ' + (_oaoText(row.machineName).trim() || machine));
  }
  return lines;
}

/** The file's own escaper for a builder called without one — never a raw interpolation. */
function _oaoEsc(value) {
  return _oaoText(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * The unseen marker as markup, or '' — a bare `<span>` like the `#ref` beside it (public/m/app.css
 * has no rule for it and the phone class-coverage guard must not be made to fail), carrying the alarm
 * instant as `data-owner-ask-unseen`. `esc` is the caller's escaper.
 */
function ownerAskUnseenMarkerHtml(ask, esc) {
  const escape = typeof esc === 'function' ? esc : _oaoEsc;
  const text = ownerAskUnseenText(ask && ask.unseenSince);
  if (!text) return '';
  return '<span data-owner-ask-unseen="' + escape(_oaoText(ask && ask.unseenSince).trim()) + '">'
    + escape(text) + '</span>';
}

/**
 * The card's META LINE — kind badge, session name, relative age (with the full ISO time in
 * `title`), the ask's own `#<shortRef>`, and the unseen marker above when the sweep alarmed on it.
 * It is hoisted out of public/js/core/owner-asks-inbox.js (which was at its 1500-line cap,
 * tools/file-size-lint.js) exactly as `queuedRowHtml` and the button renderers already were, and read back
 * there through `_ownerAskSplitFn('ownerAskMetaHtml')`.
 *
 * The two helpers that are the INBOX's own are passed in, not required: `deps.kindLabel(kind)` (its
 * `OWNER_ASK_KIND_LABEL` table) and `deps.age(createdAtMs, nowMs)` (its exported `ownerAskAge`). Requiring
 * them back would be a cycle — the inbox requires this module.
 *
 * @param {object} ask the ask row
 * @param {object} [opts] the inbox's render options (`{now, machineName, …}`)
 * @param {(value: *) => string} [esc] the caller's escaper
 * @param {{kindLabel?: (kind: string) => string, age?: (createdAtMs: number, nowMs?: number) => string}} [deps]
 * @returns {string} the `<div class="owner-ask-meta">` row
 */
function ownerAskMetaHtml(ask, opts, esc, deps) {
  const options = opts || {};
  const helpers = deps || {};
  const escape = typeof esc === 'function' ? esc : _oaoEsc;
  const kindLabel = typeof helpers.kindLabel === 'function' ? helpers.kindLabel : (kind) => _oaoText(kind);
  const ageOf = typeof helpers.age === 'function' ? helpers.age : () => '';
  const kind = _oaoText(ask.kind).trim();
  const parts = ['<span class="owner-ask-kind owner-ask-kind-' + escape(kind) + '">'
    + escape(_oaoText(ask.label).trim() || kindLabel(kind)) + '</span>'];
  const sessionName = _oaoAskSessionNameOf(ask, options);
  if (sessionName) parts.push('<span class="owner-ask-session">' + escape(sessionName) + '</span>');
  const age = ageOf(ask.createdAt, options.now);
  const iso = _oaoIsoOf(ask.createdAt);
  if (age && iso) {
    parts.push('<time class="owner-ask-age" datetime="' + escape(iso) + '" title="' + escape(iso) + '">'
      + escape(age) + '</time>');
  }
  // Escaped with the caller's own escaper, like every other foreign string on the card.
  // No class of its own: the phone stylesheet's class-coverage guard (tests/phone-owner-ask-cards.test.js)
  // fails on an `owner-ask-*` class public/m/app.css has no rule for, and the ref inherits the meta row.
  const ref = _oaoText(ask.shortRef).trim();
  if (ref) parts.push('<span data-owner-ask-ref="' + escape(ref) + '">#' + escape(ref) + '</span>');
  // The "Not seen on any screen since" marker is no
  // longer drawn on the card — it renders while a screen is showing the ask, so it is false the moment
  // it is read. The `unseenSince` stamp stays on the wire and the server sweep/alarm are untouched.
  return '<div class="owner-ask-meta">' + parts.join('') + '</div>';
}

/** The "Phone alerts are off on <machine>" lines as markup, or ''. `esc` is the caller's escaper. */
function ownerAskAlertsOffHtml(merged, esc) {
  const escape = typeof esc === 'function' ? esc : _oaoEsc;
  return ownerAskAlertsOffLines(merged)
    .map((line) => '<div class="owner-ask-notice" data-owner-ask-alerts-off="1" role="status">'
      + escape(line) + '</div>')
    .join('');
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    ownerAskOutcomeText,
    // The one neutral line, read by the
    // card renderer's tooltip (and by the tests).
    OWNER_GATE_TEXT,
    // (design rule: the refused-decide line carries no pairing link): the refused
    // decide's "Not done: …" line, its Dismiss button and the shared dismissal memory — read back through
    // `_outcomeFn`/`_oagcOutcomeFn` by public/js/core/grant-card.js and public/js/core/owner-ask-grant-card.js.
    OWNER_ASK_DECIDE_REFUSED_TEXT, OWNER_ASK_DECIDE_DISMISS_ATTR,
    ownerAskDecideRefusalHtml, ownerAskDecideDismissed, ownerAskRememberDecideDismissed,
    ownerAskForgetDecideDismissed, _resetOwnerAskDecideDismissed, ownerAskDecideRefused, ownerAskHandleDecideDismiss,
    OWNER_ASK_ERROR_TEXT,
    OWNER_ASK_ALREADY_ANSWERED_TEXT,
    OWNER_ASK_MENU_CHANGED_ERRORS,
    OWNER_ASK_MENU_CHANGED_MESSAGE,
    OWNER_ASK_UNKNOWN_ERROR_TEXT,
    OWNER_ASK_UNKNOWN_ERROR_HINT,
    OWNER_ASK_UNREACHABLE_HINT,
    OWNER_ASK_DEFAULT_SESSION_NAME,
    OWNER_ASK_TOMBSTONE_TEXT,
    // The two tables the action-scope rows read (client refusals, the relayed refusal code).
    OWNER_ASK_CLIENT_REFUSAL_REASON, OWNER_ASK_RELAY_REFUSED_CODE,
    // The unreachable card and the queued row, read back by the inbox
    // through its `_ownerAskSplitFn` resolver (and by the phone through the core module).
    staleHeadLabel, queuedDeliveryHint, queuedOutcomeText, queuedRowHtml, queuedEntryFor, reconcileQueued,
    // The final line of a settled queued answer, and the phone's once-each collector.
    settledOutcomeText, settledRowHtml, collectOwnerAskSettledNotices, OWNER_ASK_SETTLED_SEEN_PREFIX,
    ownerAskMachineOffline, renderUnshownSettledRows, _resetOwnerAskSettledRowsSeen, ownerAskMachineSectionHtml,
    // The reach verdict, the open-state rule and the
    // reason line — read back by the inbox through its `_ownerAskSplitFn` resolver (and by a test directly).
    ownerAskMachineReach, ownerAskOpenState, ownerAskReasonLineHtml,
    _oaoLastAttemptText, OWNER_ASK_LAST_ATTEMPT_TEXT,
    _oaoAskAllowChoices, _oaoScopeLine, _oaoRecallLine,
    // SEC (review finding): the full-host-access notice the scope line appends, resolved from the base
    // module (public/js/machine-pool-hub-bridge.js); exported so a test can pin it to the server's own.
    _oaoFullHostNotice,
    // The card's smaller helpers, moved here from the inbox (also read back by the inbox).
    _oaoOpenTarget, _oaoMenuFingerprint,
    // The inbox's line-budget overflow — the panel's pure placement + the meta line's two
    // pure halves. `ownerAskPanelPlacement` keeps its old name so `inbox.ownerAskPanelPlacement` and the
    // test read it exactly where they did.
    ownerAskPanelPlacement, _oaoIsoOf, _oaoAskSessionNameOf,
    // The NEW-item notice, moved out of the inbox for its line budget.
    defaultOwnerAskNotify,
    // The unseen marker, the phone-alerts-off notice and the meta row that carries
    // the marker, read back by the inbox through its `_ownerAskSplitFn` resolver.
    ownerAskUnseenText, ownerAskAlertsOffLines, ownerAskUnseenMarkerHtml, ownerAskAlertsOffHtml,
    ownerAskMetaHtml,
    // The phone's pure notice helpers,
    // moved out of public/m/owner-asks.js for its function budget. The phone reads
    // `ownerAskPhoneNoticeApi` back through its own `coreFn` resolver (a page global in the browser, this
    // export in node); the individual names are here for the tests and for a direct caller.
    OWNER_ASK_ACCESS_HINT, OWNER_ASK_NOTICE_TTL_MS,
    ownerAskPhoneNoticeApi, ownerAskPhoneNoticeFallback,
    _oaoIsAccessAsk, _oaoNextStepHint, _oaoNoticeKind, _oaoAggregateOutcome,
  };
}
