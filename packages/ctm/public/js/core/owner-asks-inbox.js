//@provides: OWNER_ASK_PILL_ID, OWNER_ASK_DECIDE_URL, OWNER_ASK_PILL_STYLE, OWNER_ASK_PANEL_ID, OWNER_ASK_KIND_LABEL, OWNER_ASK_GO_TO_MACHINES_LABEL, OWNER_ASK_DECIDED_TTL_MS, OWNER_ASK_OUTCOME_COLOR, ownerAskAge, ownerAskTotals, renderOwnerAskPill, renderOwnerAskInbox, decideOwnerAsk, chipDecisionRequest, createOwnerAskPanel, mountOwnerAskInbox, pageSessionName, pruneOwnerAskDecided, defaultOwnerAskOutcomeNotify, registerExternalAsks, mergeOwnerAskExternal
// OWNER_ASK_ERROR_TEXT, OWNER_ASK_ALREADY_ANSWERED_TEXT and ownerAskOutcomeText moved to
// public/js/core/owner-asks-outcome.js (outcome half, and expired 409s). They
// are re-exported below under the same names, so no existing caller or test changes.
//@needs: pendingGrantTotals, activeSessionDisplayLabel, navTo, OWNER_ASK_STYLE, ownerAskStyleText, derivedMergedFromSessions, newOwnerAskIds, ownerAskNotifyText, createOwnerAskDismiss, setOwnerAskDismissProvider, dismissAsksForSession, noteSessionOpened
// + the
// owner-ask inbox every hub page shows in its top bar.
//
// What this replaces: `pending-grant-pill.js`'s "N to approve" pill — the ONE owner-wide surface built
// for the case where a push grant stayed pending and went unseen. That surface saw grants
// only. This one reads the MERGED owner-ask set (`GET /api/owner-asks` / the `owner-asks-merged` WS
// frame): approvals, grants, owner questions, hub-bridge access asks and choice waits, from every
// machine, and it DECIDES through the one route that serializes on the machine that owns the session
// (`POST /api/owner-asks/decide`). A late answer is refused by that machine with
// `409 already_decided`, and the UI drops the item the moment it hears that.
//
// the first time this browser sees an item `machine/id` — never on the initial paint for an item
// that was already older than a minute — it raises the same waiting notification the terminal path
// raises (toast + browser Notification + title flash), honouring the mute pref, and skips that when the
// owner is already looking at the item's session.
//
// Until a machine ships the route (404), the pill falls back to deriving grants from `state.sessions`
// exactly as `pending-grant-pill.js` does, so the pill never regresses.
//
// Dual browser/node (grant-card.js / pending-grant-pill.js pattern): plain globals in the browser plus
// `module.exports` for the tests. No DOM and no timers at module scope; the caller owns the tick and
// injects its fetch, its toast and its activator. `escHtml` is the caller's escaper.
const OWNER_ASK_PILL_ID = 'pending-grant-pill'; // index.html:230 — the frozen top-bar container, reused
const OWNER_ASK_DECIDE_URL = '/api/owner-asks/decide';
const OWNER_ASK_MERGED_URL = '/api/owner-asks';
// an item this browser first sees at load, already older than this, is history — not news.
const OWNER_ASK_NEW_ITEM_NOTIFY_MS = 60000;
// How often `sync()` may re-read the merged set when no frame and no reconnect has arrived.
const OWNER_ASK_REFRESH_MS = 30000;
// the decide route's 400 reasons that mean "the menu moved under this button" — the ask is
// still open, only this rendered option is gone. The list itself (`OWNER_ASK_MENU_CHANGED_ERRORS`) and
// its one sentence moved to public/js/core/owner-asks-outcome.js with the rest of the outcome half; the
// DECIDE path below keys its own drop/no-drop rule on the plain `choice_stale` code.
// + the two codes where the inbox cannot answer the ask itself and the Machines page
// is the one place that can — an ask that names no site (pick the sites) and a developer-tier ask
// (developer mode is an explicit card choice). Both keep the row and offer the Machines action.
const OWNER_ASK_MACHINES_PAGE_ERRORS = ['browser_ask_origin_missing', 'browser_ask_needs_card'];
// the follow-up a legacy browser ask offers — the one page where its sites can be chosen.
const OWNER_ASK_GO_TO_MACHINES_LABEL = 'Go to Machines';
// how long a locally hidden answer survives while the server still lists the item. Past it
// the item comes back — a still-open ask must never be hidden forever by a stale local mark.
const OWNER_ASK_DECIDED_TTL_MS = 60000;
// one colour per outcome type — the same four `.toast-icon.<type>` colours (public/css/app.css:
// 9352-9355). 'warning' (the New-item "!" yellow) is deliberately NOT reachable from an outcome.
const OWNER_ASK_OUTCOME_COLOR = {
  success: 'var(--green, #9ece6a)', error: 'var(--red, #f7768e)', info: 'var(--accent, #7aa2f7)',
};
// the same "waiting on you" colour as the row chip's `program-lanes-waiting` class. Unlike
// `OWNER_ASK_STYLE` it did NOT move to owner-asks-inbox-style.js: `renderOwnerAskPill` writes it into
// the chip's markup, which a realm that loads only this file still renders.
const OWNER_ASK_PILL_STYLE = 'background:none;border:0;cursor:pointer;font:inherit;'
  + 'color:var(--yellow, #e0af68);padding:2px 6px;white-space:nowrap;';

// the inbox is a NON-modal
// dialog in the top layer, anchored under its chip by the pure `ownerAskPanelPlacement`.
const OWNER_ASK_PANEL_ID = 'owner-ask-inbox';      // the pill's aria-controls target
const OWNER_ASK_PANEL_GAP_PX = 6;                  // chip bottom → panel top
const OWNER_ASK_VIEWPORT_MARGIN_PX = 8;            // same margin as session-pin-order-ui.js / stream-view.js positionMenu
const OWNER_ASK_PANEL_MIN_HEIGHT_PX = 160;
// the three panel constants as ONE argument, handed to `ownerAskPanelPlacement` in
// public/js/core/owner-asks-outcome.js — it moved there for this file's line budget, so passing them
// keeps this file the single source of the numbers.
const OWNER_ASK_PANEL_METRICS = {
  margin: OWNER_ASK_VIEWPORT_MARGIN_PX, gap: OWNER_ASK_PANEL_GAP_PX, minHeight: OWNER_ASK_PANEL_MIN_HEIGHT_PX,
};
// OWNER_ASK_FALLBACK_Z and OWNER_ASK_STYLE moved to public/js/core/owner-asks-inbox-style.js, which
// `ensureOwnerAskStyle` below reads through its `ownerAskStyleText()` accessor.
// the kind, in words — a raw enum ("choice") says nothing about what the owner is being asked.
// An EXTERNAL item (`registerExternalAsks`) may bring its own `label`, which wins over this map.
const OWNER_ASK_KIND_LABEL = {
  approval: 'Approve command', grant: 'Grant', question: 'Question',
  access: 'Access request', choice: 'Choose an option', permission: 'Permission', machine_join: 'Join request', // permission + machine_join chips — the raw enum would read "permission"/"machine_join"
  traffic: 'Relay traffic', // The relay-traffic cards (lib/owner-asks-traffic.js) — the raw enum would read "traffic"
};

/* the panel's pure placement function moved to public/js/core/owner-asks-outcome.js —
 * the same line-budget overflow seam as the card-copy helpers above — so this file can carry the
 * seen receipts and the card's `#ref` without crossing its 1500-line cap. It is read back through
 * `_splitOwnerAskPanelPlacement` below; `place()` degrades to "no placement" rather than throwing in a
 * realm that lost that module. */

/** An ask's time as ms; NaN for anything unreadable (a number, a numeric string or an ISO string). */
function _timeMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  const asNumber = Number(value);
  if (_text(value).trim() !== '' && Number.isFinite(asNumber)) return asNumber;
  const parsed = Date.parse(_text(value));
  return Number.isFinite(parsed) ? parsed : NaN;
}

/** Pure. "now" (<60 s), "Nm", "Nh", "Nd"; '' for an unreadable time. */
function ownerAskAge(createdAtMs, nowMs) {
  const created = _timeMs(createdAtMs);
  const at = _timeMs(nowMs);
  if (!Number.isFinite(created) || created <= 0 || !Number.isFinite(at)) return '';
  const delta = at - created;
  if (delta < 60000) return 'now';
  const minutes = Math.floor(delta / 60000);
  if (minutes < 60) return minutes + 'm';
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + 'h';
  return Math.floor(hours / 24) + 'd';
}

function _text(value) {
  return value === null || value === undefined ? '' : String(value);
}

function _escImpl(h) {
  const helper = h && (h.escHtml || h.esc);
  if (typeof helper === 'function') return helper;
  return (value) => _text(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function _noop() {}

/** the mount's dismiss half when public/js/core/owner-asks-inbox-dismiss.js did not load — a realm
 *  that lost the module dismisses nothing rather than taking the inbox down with it. */
function _noopDismiss() {
  const none = () => Promise.resolve(0);
  return { dismissOpenedAsk: _noop, dismissAsksForSession: none, noteSessionOpened: none };
}
// owner-asks-inbox-style.js (the panel CSS), owner-asks-external.js (the derived-grant fallback +
// notice half), owner-asks-inbox-dismiss.js (dismiss machinery),
// owner-asks-outcome.js (outcome sentences + expired 409s) and
// owner-asks-cards.js (card renderer + reply row), loaded by index.html
// and public/m/index.html immediately BEFORE this one. Each name resolves global-first exactly like the
// `_dep` this file carried, so a realm that loaded only this file gets null; every call site below is
// one such a realm does not need, so each degrades. The loads must be LITERAL
// (tools/check-public-runtime-closure.js refuses a computed require) and every target ships in the
// payload, so either all resolve or none does.
let _splitStyleModule = null;
// the merged payload the mounted inbox last DREW (decided items already dropped), so
// the sidebar's NEEDS YOU header can count the very same unit the pill shows without a second read.
let _lastLiveMerged = null;
// the session ids the sidebar drew in its NEEDS YOU section THIS render — pushed by
// index.html (`CtmOwnerAsks.noteNeedsYouSessions`) so the pill counts the SAME union the header does: the
// ask items PLUS a needs-you session the popover lists no ask for (the terminal's own CLI approval),
// counted as one ask. Empty (a node realm, or before the first sidebar render) -> the pill counts asks.
let _needsYouIdsLive = [];
let _splitExternalModule = null;
let _splitDismissModule = null;
let _splitOutcomeModule = null;
let _splitCardsModule = null; let _splitHiddenModule = null; let _splitAnsweredModule = null; let _splitWaitingModule = null; // owner-asks-hidden.js's durable per-browser hide; owner-asks-answered.js's linger; owner-waiting-rule.js's ONE owner-waiting rule
if (typeof require === 'function') {
  try {
    _splitStyleModule = require('./owner-asks-inbox-style.js');
    _splitExternalModule = require('./owner-asks-external.js');
    _splitDismissModule = require('./owner-asks-inbox-dismiss.js');
    _splitOutcomeModule = require('./owner-asks-outcome.js');
    _splitCardsModule = require('./owner-asks-cards.js'); _splitHiddenModule = require('./owner-asks-hidden.js'); _splitAnsweredModule = require('./owner-asks-answered.js'); _splitWaitingModule = require('./owner-waiting-rule.js');
  } catch {
    // HANDLE: a realm with no split modules loses only the CSS, the derived rows, the notice half, the dismiss machinery, the outcome wording, the card renderer, the durable hide, the answered-linger and the owner-waiting rule; nothing below depends on them.
    _splitStyleModule = _splitExternalModule = _splitDismissModule = _splitOutcomeModule = _splitCardsModule = _splitHiddenModule = _splitAnsweredModule = _splitWaitingModule = null;
  }
}

/** One name the split modules expose, global-first like `_dep`, or null. */
function _ownerAskSplitFn(name) {
  if (typeof globalThis !== 'undefined' && typeof globalThis[name] === 'function') return globalThis[name];
  for (const mod of [_splitStyleModule, _splitExternalModule, _splitDismissModule, _splitOutcomeModule, _splitCardsModule, _splitHiddenModule, _splitAnsweredModule, _splitWaitingModule]) {
    if (mod && typeof mod[name] === 'function') return mod[name];
  }
  return null;
}

/** One non-function name the split modules expose, global-first like `_ownerAskSplitFn`, or null. */
function _ownerAskSplitValue(name) {
  if (typeof globalThis !== 'undefined' && globalThis[name] !== undefined) return globalThis[name];
  for (const mod of [_splitStyleModule, _splitExternalModule, _splitDismissModule, _splitOutcomeModule, _splitCardsModule, _splitHiddenModule, _splitAnsweredModule, _splitWaitingModule]) {
    if (mod && typeof mod[name] !== undefined) return mod[name];
  }
  return null;
}

/** The seen-receipt factory (`public/js/core/owner-asks-seen.js`), however this realm
 * holds it: index.html loads that file as an ordinary classic <script src> immediately BEFORE this one,
 * so its top-level `function createSeenReporter` IS a page global. Null when it is not loaded — the
 * inbox then draws exactly what it drew before and reports nothing, rather than throwing.
 */
function _seenReporterFactory() {
  const page = typeof globalThis !== 'undefined' ? globalThis : null;
  return page && typeof page.createSeenReporter === 'function' ? page.createSeenReporter : null;
}

/** the outcome sentence when public/js/core/owner-asks-outcome.js did not load — a bare, honest
 *  failure line rather than taking the decide path down with it (that module ships everywhere, so this
 *  is only a lost-realm guard). */
function _fallbackOutcomeText() {
  return { text: "Couldn't apply your answer", type: 'error' };
}

const _splitOwnerAskStyleText = _ownerAskSplitFn('ownerAskStyleText');
const _splitDerivedMergedFromSessions = _ownerAskSplitFn('derivedMergedFromSessions');
const _splitNewOwnerAskIds = _ownerAskSplitFn('newOwnerAskIds');
const _splitOwnerAskNotifyText = _ownerAskSplitFn('ownerAskNotifyText');
const _splitCreateOwnerAskDismiss = _ownerAskSplitFn('createOwnerAskDismiss');
const _splitSetOwnerAskDismissProvider = _ownerAskSplitFn('setOwnerAskDismissProvider');
const _splitDismissAsksForSession = _ownerAskSplitFn('dismissAsksForSession');
const _splitNoteSessionOpened = _ownerAskSplitFn('noteSessionOpened');
// the outcome sentences, split out to public/js/core/owner-asks-outcome.js. The decide
// path calls the resolved FUNCTION (so a node realm never needs the browser global); the unknown-code
// constant is read from the same module for the external-item fallback below.
const _splitOwnerAskOutcomeText = _ownerAskSplitFn('ownerAskOutcomeText');
const _splitUnknownErrorText = _ownerAskSplitValue('OWNER_ASK_UNKNOWN_ERROR_TEXT');
// the unreachable card, the queued row and the
// owner-actable card all live in owner-asks-outcome.js — the head label, the Allow/Deny hint, the queued
// row + Cancel, the 202 sentence, the queued-entry lookup, the per-frame queued-state fold, and the whole
// card renderer (out of THIS file's `_askHtml`) with its open-state, reason line and reply row/controller.
const _splitQueuedOutcomeText = _ownerAskSplitFn('queuedOutcomeText');
const _splitReconcileQueued = _ownerAskSplitFn('reconcileQueued');
const _splitSettledRowHtml = _ownerAskSplitFn('settledRowHtml');
// the ONE decide-request reader and the refusal mark, both in owner-asks-cards.js.
const _splitOwnerAskButtonRequest = _ownerAskSplitFn('ownerAskButtonRequest'); const _splitOwnerAskMarkNotDecidable = _ownerAskSplitFn('ownerAskMarkNotDecidable');
// the machine-section head + the desktop's settled host lines live in
// owner-asks-outcome.js (moved there so THIS file stays inside its 1500-line cap).
const _splitMachineSection = _ownerAskSplitFn('ownerAskMachineSectionHtml');
const _splitResetSettledRowsSeen = _ownerAskSplitFn('_resetOwnerAskSettledRowsSeen');
// the panel's placement function, moved to public/js/core/owner-asks-outcome.js for this
// file's line budget (it is also re-exported below, so `inbox.ownerAskPanelPlacement` still answers). It
// is a hoisted `function` declaration there, so the global-first read is safe at CALL time in the browser
// and resolves through `require` in node; the call site degrades rather than throwing when that module is
// absent.
const _splitOwnerAskPanelPlacement = _ownerAskSplitFn('ownerAskPanelPlacement');
// notice (`defaultOwnerAskNotify`) is built in owner-asks-outcome.js and
// read back here — the null guard leaves the mount on its `_noop` default. An earlier pass
// dropped the phone-alerts-off notice this file used to lead the list with; the helper
// itself stays in owner-asks-outcome.js (the push count still reaches the owner on the machine row).
const _splitDefaultOwnerAskNotify = _ownerAskSplitFn('defaultOwnerAskNotify');
// the card renderer (out of `_askHtml` below), the page-reach open state, the
// one reason line, the reply row's controller and the queue-send adapter — all in owner-asks-outcome.js,
// read back global-first like every other split name. Each `|| fallback` keeps its call site a plain call.
const _splitAskActions = _ownerAskSplitFn('_oaoAskActions') || (() => ['open']);
const _splitItemHtml = _ownerAskSplitFn('ownerAskItemHtml') || (() => '');
const _splitReplyController = _ownerAskSplitFn('ownerAskReplyController');
const _splitQueueSend = _ownerAskSplitFn('ownerAskQueueSend'); const _splitCreateOwnerAskHidden = _ownerAskSplitFn('createOwnerAskHidden'); const _splitAnsweredLinger = _ownerAskSplitFn('createOwnerAskAnsweredLinger'); // the per-browser durable hide (owner-asks-hidden.js); linger (owner-asks-answered.js)
// The ONE owner-waiting rule (public/js/core/owner-waiting-rule.js) — resolved global-first
// then `require` like every other split name. A realm that lost it keeps the caller's rows unchanged
// (the pre-rule line), rather than counting nothing or throwing.
const _splitOwnerWaitingRows = _ownerAskSplitFn('ownerWaitingRows');

/** Every ask in a merged payload, whatever shape the caller stored it in. `[]` when unreadable. */
function _askList(merged) {
  if (!merged || typeof merged !== 'object') return [];
  const asks = Array.isArray(merged.asks) ? merged.asks : [];
  return asks.filter((ask) => ask && typeof ask === 'object');
}

/** dedupe key: `machine/id`. '' for an ask that names neither. */
function _askKey(ask) {
  const machine = _text(ask && ask.machine).trim();
  const id = _text(ask && ask.id).trim();
  return machine && id ? machine + '/' + id : '';
}

/** An ask's `createdAt` as a comparable number; an unreadable one sorts last, never "oldest". */
function _askTime(ask) {
  const raw = ask && typeof ask === 'object' ? ask.createdAt : null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const parsed = Date.parse(_text(raw));
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

/** The machine entry a merged payload carries for `machine`, or null. */
function _machineInfo(merged, machine) {
  const list = merged && Array.isArray(merged.machines) ? merged.machines : [];
  const wanted = _text(machine).trim();
  for (const row of list) {
    if (row && typeof row === 'object' && _text(row.machine).trim() === wanted) return row;
  }
  return null;
}

/** True when the item can be answered here (approvals and access asks carry allow/deny). The action list
 *  itself (`reply` included) is normalized by owner-asks-outcome.js's `_oaoAskActions`. */
function _canDecide(ask) {
  const actions = _splitAskActions(ask);
  return actions.includes('allow') || actions.includes('deny');
}

// `_machineOfSession` — moved to public/js/core/owner-asks-cards.js as `ownerAskMachineOfSession`
// the paint below needed the mount call on a line of its own and this file sits at its 1500-line cap), and
// resolved by `_ownerAskSplitFn`, global-first like every other split name.

// `_entries` and `_localGrantsOf` — used only by `derivedMergedFromSessions`, now in
// public/js/core/owner-asks-external.js — moved with it (as `_oaEntries` and `_oaLocalGrantsOf`), as did
// the `_dep` global-first resolver (as `_oaDep`).

/** The owner-wide totals over a merged payload: how many items need the owner in all, how many of
 * them this page can answer (`decidable`), and the OLDEST one (the pill's title). Pure.
 */
function ownerAskTotals(merged) {
  const asks = _askGroups(merged).flatMap((group) => group.asks);
  let decidable = 0;
  let oldest = null;
  let oldestAt = Number.POSITIVE_INFINITY;
  for (const ask of asks) {
    if (_canDecide(ask)) decidable += 1;
    const at = _askTime(ask);
    if (oldest && at >= oldestAt) continue;
    oldestAt = at;
    oldest = ask;
  }
  return { total: asks.length, decidable: decidable, oldest: oldest };
}

/** THE one count unit for "needs you" on every
 * surface. `ownerAskTotals` counts the ASK items the popover lists (owner questions, approvals, grants,
 * choices, access). A session the surface itself draws in its needs-you bucket but that the popover
 * lists NO ask for — the terminal's own CLI approval prompt, which CTM never turns into an ask item —
 * still needs the owner there, so it counts as ONE ask. Both surfaces read THIS (the desktop pill +
 * sidebar header; the phone pill + counts row + section header), so no two need-you numbers can
 * disagree, and the unit is the same noun everywhere: ASKS.
 * @param {object} merged the merged ask payload
 * @param {Array<string|object>} needsYouSessions the session ids (or rows carrying `id`) the caller drew
 * @returns {{total:number, asks:number, waiting:number, waitingIds:string[], decidable:number, oldest:object|null}}
 */
function ownerAskUnit(merged, needsYouSessions) {
  const totals = ownerAskTotals(merged);
  const withAsk = new Set();
  for (const ask of _askList(merged)) for (const sessionId of _askSessionIds(ask)) withAsk.add(sessionId);
  // Keep only the rows that are the OWNER's work FIRST (a lane's or worker's wait belongs to
  // its EM / lead), then subtract ask coverage as before — so the count names the same set the cards draw.
  const ownerRows = typeof _splitOwnerWaitingRows === 'function'
    ? _splitOwnerWaitingRows(needsYouSessions)
    : (Array.isArray(needsYouSessions) ? needsYouSessions : []);
  const waitingIds = [];
  for (const row of ownerRows) {
    const sessionId = _text(row && typeof row === 'object' ? row.id : row).trim();
    if (sessionId && !withAsk.has(sessionId)) waitingIds.push(sessionId);
  }
  return { total: totals.total + waitingIds.length, asks: totals.total, waiting: waitingIds.length, waitingIds: waitingIds, decidable: totals.decidable, oldest: totals.oldest };
}

/** EVERY session id an ask item speaks for — its own `sessionId`, plus the caller and
 * opener an access/hub-bridge ask carries in `ref` instead (those rows name the session in `ref`, never
 * in `sessionId`). ONE definition, so the union (`ownerAskUnit`) and the per-row count
 * (`ownerAskCountForSession`) can never disagree about which session an ask belongs to.
 * @returns {string[]}
 */
function _askSessionIds(ask) {
  const ref = ask && ask.ref && typeof ask.ref === 'object' ? ask.ref : {};
  const ids = [];
  for (const candidate of [ask && ask.sessionId, ref.callerSessionId, ref.openSessionId]) {
    const sessionId = _text(candidate).trim();
    if (sessionId && !ids.includes(sessionId)) ids.push(sessionId);
  }
  return ids;
}

/** how many ASKS one session holds — the row's "2 asks" when it holds more than one.
 * Read off the SAME collapsed ask list `ownerAskTotals` counts (`_askGroups`' displayed rows, so three
 * identical access asks are ONE ask) and matched through `_askSessionIds`, the same id set `ownerAskUnit`
 * counts with. 0 for a session the popover lists no ask for.
 */
function ownerAskCountForSession(merged, sessionId) {
  const wanted = _text(sessionId).trim();
  if (!wanted) return 0;
  let count = 0;
  for (const ask of _askGroups(merged).flatMap((group) => group.asks)) {
    if (_askSessionIds(ask).includes(wanted)) count += 1;
  }
  return count;
}

/** +. The pill, or '' when nothing is waiting (so the top bar stays byte-identical to a
 * page with no asks). `opts.escHtml` is the caller's escaper; `opts.expanded` is the disclosure state of
 * the panel it controls (aria-haspopup/aria-controls/aria-expanded). The default label
 * is the ONE unit — "1 ask"/"N asks" — so both surfaces name what they count; `opts.countNoun` still
 * overrides the noun for a caller that needs its own word.
 */
function renderOwnerAskPill(totals, opts) {
  const options = opts || {};
  const t = totals && typeof totals === 'object' ? totals : {};
  const total = Math.max(0, Math.floor(Number(t.total) || 0));
  if (total === 0) return '';
  const esc = _escImpl(options);
  const oldest = t.oldest && typeof t.oldest === 'object' ? t.oldest : null;
  const title = oldest
    ? [_text(oldest.title).trim(), _text(oldest.machineName).trim()].filter(Boolean).join(' — ')
    : '';
  const unitLabel = (typeof t.asks === 'number' && typeof t.waiting === 'number' && !_text(options.countNoun).trim()) ? _ownerAskSplitFn('ownerAskPillLabel') : null; // a numeric unit names both parts; a bare `{total}` or a `countNoun` caller keeps the old label
  const label = unitLabel ? unitLabel(t, options) : { text: total + ' ' + (_text(options.countNoun).trim() || 'ask') + (total === 1 ? '' : 's'), aria: '' };
  return '<button type="button" class="pending-grant-pill owner-ask-pill" data-owner-ask-pill'
    + ' aria-haspopup="dialog" aria-controls="' + OWNER_ASK_PANEL_ID + '"'
    + ' aria-expanded="' + (options.expanded === true ? 'true' : 'false') + '"'
    + (label.aria ? ' aria-label="' + esc(label.aria) + '"' : '') + (title ? ' title="' + esc(title) + '"' : '')
    + ' style="' + OWNER_ASK_PILL_STYLE + '">' + esc(label.text) + '</button>';
}

/* +: the card's button renderers, its open-state, its one reason line
 * and the whole item renderer (`_askHtml`) moved to public/js/core/owner-asks-outcome.js — the same
 * self-contained card-copy seam as `queuedRowHtml` — so this file stays inside its 1500-line cap. A realm
 * that lost that module renders no card rather than throwing. */

/** The kind in words; an unknown kind still says something rather than an empty badge. */
function _askKindLabel(kind) {
  const name = _text(kind).trim();
  return OWNER_ASK_KIND_LABEL[name] || name || 'Ask';
}

/** The asks of a merged payload grouped by machine, oldest machine first, oldest item first inside. */
function _askGroups(merged) {
  const groups = new Map();
  for (const ask of _askList(merged)) {
    const machine = _text(ask.machine).trim();
    if (!groups.has(machine)) groups.set(machine, []);
    groups.get(machine).push(ask);
  }
  const out = [];
  for (const [machine, asks] of groups) {
    const sorted = [...asks].sort((left, right) => _askTime(left) - _askTime(right));
    const byKey = new Map();
    const collapsed = [];
    for (const ask of sorted) {
      const key = _text(ask.kind).trim() === 'access'
        ? [_text(ask.machine).trim(), _text(ask.ref && ask.ref.callerMachine), _text(ask.ref && ask.ref.tier), _text(ask.detail)].join('\0')
        : '';
      if (!key) { collapsed.push(ask); continue; }
      const hit = byKey.get(key);
      if (hit) { hit.groupIds.push(_text(ask.id).trim()); hit.title = _text(hit.baseTitle) + ' · ' + hit.groupIds.length + ' sessions'; continue; }
      const item = Object.assign({}, ask, { groupIds: [_text(ask.id).trim()], baseTitle: _text(ask.title) });
      byKey.set(key, item);
      collapsed.push(item);
    }
    out.push({ machine: machine, asks: collapsed, at: _askTime(sorted[0]) });
  }
  return out.sort((left, right) => left.at - right.at);
}

/** +. The dropdown inbox: one group per machine, oldest first, and
 * inside a group the oldest item first. A machine the hub cannot reach is dimmed and labelled with ONE
 * reach verdict (`live` | `link_down` | `offline`); its decision buttons still queue, "Go to session"
 * depends only on whether this page HOLDS the session (`opts.sessionOnPage(id)`, absent ⇒ on page), and a
 * question offers a reply field. An approval/access item offers Allow, Deny and Go to session; a
 * grant/question/choice offers Go to session only (the grant card decides those). `opts.now` (ms,
 * default `Date.now()`) is the clock the rows age against, `opts.sessionName(ask)` names the session
 * and `opts.replyState(key)` is the reply controller's per-row draft.
 */
function renderOwnerAskInbox(merged, opts) {
  const options = opts || {};
  const esc = _escImpl(options);
  // one clock for the whole render, so two rows in the same panel can never disagree about "3m".
  const nowMs = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const groups = _askGroups(merged); const sessionCards = (_ownerAskSplitFn('ownerAskSessionCardsHtml') || (() => ''))(merged, options, esc); // one "waiting for you" card per needs-you session `ownerAskUnit` counted as `extra` — the same rows the surface drew (`options.needsYouSessions`)
  if (!groups.length && !sessionCards) return '<div class="owner-ask-empty" data-owner-ask-empty>Nothing needs you.</div>';
  const html = groups.map((group) => {
    const info = _machineInfo(merged, group.machine) || {};
    // An external item carries its own machine name, so its group is named even with no machines row.
    const name = _text(info.machineName).trim() || _text(group.asks[0] && group.asks[0].machineName).trim() || (typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel.nameForId(group.machine, merged.machines, CTMMachineLabel.ANOTHER) : 'another machine');
    // + the head (name + reach state line + markers) and the desktop's once-each
    // settled host lines come from owner-asks-outcome.js (`ownerAskMachineSectionHtml`), which also returns
    // the ONE reach verdict the cards below fold in. Moved out of this file for its 1500-line cap.
    const section = typeof _splitMachineSection === 'function'
      ? _splitMachineSection(info, group.machine, name, esc, options)
      : { html: '', undeliverable: info.stale === true, reach: info.stale === true ? 'link_down' : 'live' };
    // the hub's own `queued` list for this machine, plus the click's marks, drive the queued row.
    const rowOpts = {
      now: nowMs, sessionName: options.sessionName, machineName: name, reach: section.reach || 'live',
      sessionOnPage: options.sessionOnPage, replyState: options.replyState,
      queued: Array.isArray(info.queued) ? info.queued : [],
      queuedLocal: options.queuedLocal, undelivered: options.undelivered, ownerGateRefused: options.ownerGateRefused, decideRefusedKeys: options.decideRefusedKeys, answered: options.answered, // the gate-refused state the card tags every decision control with (its tooltip), plus the keys whose OWN decide was refused (that card renders the refusal line itself)
    };
    // the card itself is owner-asks-outcome.js's `ownerAskItemHtml` (out of this file's old
    // `_askHtml`); THIS file's own two helpers — its kind table and the exported `ownerAskAge` — go over
    // as the resolver's `deps`, so nothing is re-derived and no cycle is created.
    const deps = { kindLabel: _askKindLabel, age: ownerAskAge };
    return section.html + group.asks.map((ask) => _splitItemHtml(ask, rowOpts.reach, esc, rowOpts, deps)).join('');
  }).join('') + sessionCards; // the session cards ride the one list wrapper, after every ask item, so count([data-owner-ask-card]) === ownerAskUnit(...).total by construction
  // the "Phone alerts are off on <machine>" notice no
  // longer leads the list — it is not about any ask and offers no fix on this screen. The push-subscription
  // count stays on the machine row and the alarm path is unchanged.
  return '<div class="owner-ask-inbox-list" data-owner-ask-inbox>' + html + '</div>';
}

// `newOwnerAskIds` (new-key diff) moved to owner-asks-external.js with the notice half.

async function _readBody(response) {
  if (!response || typeof response.json !== 'function') return {};
  try {
    const body = await response.json();
    return body && typeof body === 'object' ? body : {};
  } catch {
    // HANDLE: a non-JSON error body carries no code — the status is still reported to the caller.
    return {};
  }
}

/** `POST /api/owner-asks/decide` and its status, as `{ok, status, body}` — never a throw.
 * `request` is `{machine, id, decision, value?, fingerprint?, ttlSec?, always?}`, or the `{url, body}`
 * shape `chipDecisionRequest` returns. The body posted is exactly `{machine, id, decision}` plus the two
 * optional access-ask fields when the caller supplied them — and, for `decision === 'choose'`, exactly
 * `{machine, id, decision, value, fingerprint}` and nothing else (the route's `validateDecideBody` is the
 * authority on what `choose` accepts: value required, fingerprint optional). `decision === 'dismiss'`
 * (the owner clicked Go to session, or a session was opened) posts `{machine, id, decision, fingerprint}`
 * and adds `sessionId` when the caller supplied one.
 */
async function decideOwnerAsk(fetchImpl, request, options) {
  const r = request && typeof request === 'object' ? request : {};
  const fields = r.body && typeof r.body === 'object' ? r.body : r;
  const machine = _text(fields.machine).trim();
  const id = _text(fields.id).trim();
  const raw = _text(fields.decision).trim();
  const decision = raw === 'choose' ? 'choose'
    : (raw === 'deny' ? 'deny' : (raw === 'dismiss' ? 'dismiss' : 'allow'));
  if (!machine || !id) return { ok: false, status: 0, body: { error: 'invalid_request' } };
  if (typeof fetchImpl !== 'function') return { ok: false, status: 0, body: { error: 'no_fetch' } };
  let payload = { machine: machine, id: id, decision: decision };
  // the owner's Cancel of a decision the hub is holding rides the same route as
  // `{machine, id, cancelQueued:true}` — no `decision` field at all (the route branches on it first).
  if (fields.cancelQueued === true) {
    payload = { machine: machine, id: id, cancelQueued: true };
  } else if (decision === 'choose') {
    const value = _text(fields.value).trim();
    // The option value is the whole answer — without it there is nothing to send, and the route would
    // answer 400 value_required. Refusing here (the same shape as the machine/id guard) saves the trip.
    if (!value) return { ok: false, status: 0, body: { error: 'invalid_request' } };
    payload = {
      machine: machine, id: id, decision: 'choose',
      value: value, fingerprint: _text(fields.fingerprint).trim(),
    };
  } else if (decision === 'dismiss') {
    // The fingerprint is the second half of the dismissal key for a `choice` ask (a NEW menu shows
    // again); '' for every other kind, where the route keys on the id alone.
    payload = {
      machine: machine, id: id, decision: 'dismiss',
      fingerprint: _text(fields.fingerprint).trim(),
    };
    // the session the dismissal belongs to, when the caller knows it (the "Go to session"
    // button and `dismissAsksForSession` do; older callers do not). An empty one is omitted, so the
    // four-field body those callers send is byte-identical to before.
    const sessionId = _text(fields.sessionId).trim();
    if (sessionId) payload.sessionId = sessionId;
  } else {
    if (fields.ttlSec !== undefined && fields.ttlSec !== null) payload.ttlSec = Number(fields.ttlSec);
    if (fields.always !== undefined && fields.always !== null) payload.always = fields.always === true;
  }
  const url = _text(r.url).trim() || OWNER_ASK_DECIDE_URL;
  const init = { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(payload) };
  // Step-up challenge retry removed: a signed-in device/browser answers the
  // ask with one send and no passkey ceremony.
  return fetchImpl(url, init).then(async (response) => {
    const status = Number(response && response.status) || 0;
    return { ok: status >= 200 && status < 300, status: status, body: await _readBody(response) };
  }, (error) => ({ ok: false, status: 0, body: { error: _text(error && error.message) || 'network' } }));
}


/** Drop the local "answered" marks that must not outlive their answer: a key the frame no
 * longer lists (the server confirmed it) and a key still listed after `OWNER_ASK_DECIDED_TTL_MS` (the
 * ask is genuinely still open, so it comes back instead of being hidden forever). `decidedAt` is the
 * mount's `key → decided-at ms` map; `merged` is the frame it is about to render.
 */
function pruneOwnerAskDecided(decidedAt, merged, nowMs) {
  const decided = decidedAt instanceof Map ? decidedAt : new Map();
  const listed = new Set();
  for (const ask of _askList(merged)) {
    const key = _askKey(ask);
    if (key) listed.add(key);
  }
  const at = Number(nowMs);
  const nowValue = Number.isFinite(at) ? at : Date.now();
  for (const [key, since] of [...decided]) {
    if (!listed.has(key) || nowValue - Number(since) > OWNER_ASK_DECIDED_TTL_MS) decided.delete(key);
  }
  return decided;
}

/** `selfInstanceId` as a list of ids: this instance plus any lineage alias the server vouches for. */
function _selfIds(selfInstanceId) {
  const raw = Array.isArray(selfInstanceId) ? selfInstanceId : [selfInstanceId];
  const out = [];
  for (const value of raw) {
    const clean = _text(value).trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

/** The decide request for an intervention chip, or null when the session is this
 * machine's (the caller then keeps its own `/api/runtime/approvals/:id/resolve` POST byte-identical).
 * A session whose `meta.machine` is set and is NOT one of `selfInstanceId`'s ids runs on another box,
 * so the chip must ask that box through the one route that serializes the answer there.
 */
function chipDecisionRequest(session, requestId, decision, selfInstanceId) {
  const requestKey = _text(requestId).trim();
  if (!requestKey) return null;
  const machineFn = _ownerAskSplitFn('ownerAskMachineOfSession');
  const machine = typeof machineFn === 'function' ? machineFn(session) : '';
  if (!machine) return null;
  const self = _selfIds(selfInstanceId);
  if (!self.length || self.includes(machine)) return null;
  return {
    url: OWNER_ASK_DECIDE_URL,
    body: { machine: machine, id: 'approval:' + requestKey, decision: _text(decision).trim() === 'deny' ? 'deny' : 'allow' },
  };
}

/**
 * The chip's decision for a mirror session, mapped onto `resolveRuntimeApprovalFromIntervention`'s
 * `{ok, state, error}` answer — or null when the session is local (the caller keeps today's path).
 */
async function decideChipRequest(fetchImpl, session, requestId, decision, selfInstanceId) {
  const request = chipDecisionRequest(session, requestId, decision, selfInstanceId);
  if (!request) return null;
  const result = await decideOwnerAsk(fetchImpl, request);
  const error = _text(result.body && result.body.error).trim();
  if (result.ok === true) return { ok: true, state: 'resolved' };
  if (result.status === 409) return { ok: false, state: 'already_resolved', error: error || 'already_decided' };
  if (result.status === 503) return { ok: false, state: 'network', error: error || 'machine_unreachable' };
  return { ok: false, state: 'invalid', error: error || 'decide_failed' };
}

// `derivedMergedFromSessions` — pill — moved to public/js/core/owner-asks-external.js
// with its five private helpers; read back through the `_splitDerivedMergedFromSessions` const above.

// ── the EXTERNAL ask sources ───────────────────────────────────────────────────────
// Not every ask comes from `/api/owner-asks`: a surface that already polls its own truth (e.g.
// public/js/app/phone-access.js, from its 15 s plan read) hands the inbox the items it holds, and the
// inbox renders, escapes and removes them generically. An item is {id, machine, machineName?, kind,
// label?, text, detail?, createdAt?, actions: [{key, label, primary?}], run(ask, key) → {ok|settled,
// text, type}}: its own decision, and its own words for the toast.
const _ownerAskExternal = new Map();   // sourceId → its items

/** Replace one source's items (an empty list removes them all). false for a source with no name. */
function registerExternalAsks(sourceId, items) {
  const id = _text(sourceId).trim();
  if (!id) return false;
  const rows = (Array.isArray(items) ? items : []).filter((item) => item && typeof item === 'object' && _askKey(item));
  if (rows.length) _ownerAskExternal.set(id, rows); else _ownerAskExternal.delete(id);
  return true;
}

/** Pure: `merged` with the external items appended, marked `external: true` (which routes their
 *  rendering and their decisions to their own actions), each item's `text` becoming the row's title.
 *  Never mutates `merged`. */
function mergeOwnerAskExternal(merged, extras) {
  const base = merged && typeof merged === 'object' ? merged : {};
  const rows = (Array.isArray(extras) ? extras : []).filter((item) => item && typeof item === 'object' && _askKey(item));
  if (!rows.length) return base;
  const marked = rows.map((item) => Object.assign({}, item, { external: true, title: _text(item.title).trim() || _text(item.text).trim() }));
  return Object.assign({}, base, { asks: _askList(base).concat(marked) });
}

/** The dropdown element, created once and appended to `doc.body`. null when there is no DOM.
 * A non-modal dialog, never a menu (its rows hold text, several buttons and no roving focus).
 * `popover="manual"` when the browser has the Popover API, so the panel lives in the top layer
 * (no z-index can cover it); the mount shows/hides it with showPopover()/hidePopover().
 */
function createOwnerAskPanel(doc) {
  const target = doc && typeof doc.createElement === 'function' ? doc : null;
  if (!target) return null;
  const panel = target.createElement('div');
  panel.className = 'owner-ask-inbox';
  panel.hidden = true;
  panel.id = OWNER_ASK_PANEL_ID;
  if (typeof panel.setAttribute === 'function') {
    panel.setAttribute('id', OWNER_ASK_PANEL_ID);
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'false');
    panel.setAttribute('aria-label', 'Needs you');
    if (typeof panel.showPopover === 'function') {
      panel.popover = 'manual';
      panel.setAttribute('popover', 'manual');
    }
  }
  const host = target.body || target.documentElement;
  if (host && typeof host.appendChild === 'function') host.appendChild(panel);
  return panel;
}

let _styleInjected = false;

/** Inject the dropdown's CSS once per document. Never throws (a missing head is not fatal). */
function ensureOwnerAskStyle(doc) {
  if (_styleInjected) return null;
  const target = doc && typeof doc.createElement === 'function' ? doc : null;
  if (!target) return null;
  if (typeof _splitOwnerAskStyleText !== 'function') return null;
  try {
    const style = target.createElement('style');
    style.textContent = _splitOwnerAskStyleText();
    const head = target.head || target.documentElement;
    if (!head || typeof head.appendChild !== 'function') return null;
    head.appendChild(style);
    _styleInjected = true;
    return style;
  } catch {
    // HANDLE: styling is cosmetic — a document that refuses the tag must not break the inbox.
    return null;
  }
}

/* `defaultOwnerAskNotify` — four-surface waiting notice for a NEW item (speaker
 * pref, toast, browser `Notification`, title flash) — moved to public/js/core/owner-asks-outcome.js for
 * this file's line budget, and read back through `_splitDefaultOwnerAskNotify` below. Its sibling
 * `defaultOwnerAskOutcomeNotify` (the toast-only answer notice) stays here: tests/owner-asks-outcome-text
 * .test.js pins that one's home. */

/** The OUTCOME notifier — a toast with the outcome's own type, and NOTHING else: no browser
 * `Notification`, no "Needs you" title flash (those belong to a NEW item, never to an answer the owner
 * just gave). `outcome` is `ownerAskOutcomeText`'s `{text, type}`; `options.action` (`{label, run}`) is
 * the optional follow-up the toast offers ("Go to Machines"), shown as the toast's title and run
 * when the toast is clicked. Never throws.
 */
function defaultOwnerAskOutcomeNotify(ask, outcome, options) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  const result = outcome && typeof outcome === 'object' ? outcome : {};
  const type = _text(result.type).trim() || 'info';
  const opts = options && typeof options === 'object' ? options : {};
  const action = opts.action && typeof opts.action === 'object' ? opts.action : null;
  const onClick = action && typeof action.run === 'function' ? () => action.run() : undefined;
  const toastOptions = {
    type: type, duration: 5000, onClick: onClick, key: 'owner-ask-outcome:' + (_askKey(ask) || type),
    kind: 'owner-ask-outcome', title: action ? _text(action.label).trim() : '',
    sessionId: _text(ask && ask.sessionId).trim() || undefined,
  };
  if (typeof window.toast === 'function') {
    window.toast(_text(result.text), toastOptions);
    return null;
  }
  if (typeof window.showToast === 'function') {
    window.showToast(_text(result.text), OWNER_ASK_OUTCOME_COLOR[type] || OWNER_ASK_OUTCOME_COLOR.info,
      5000, onClick, toastOptions);
  }
  return null;
}

/** How this page opens the Machines page — index.html's own `navTo('machines')` — as the
 * navigator the outcome's action runs, or null when this page has none to offer (the outcome sentence
 * then carries the next step on its own).
 */
function _pageGoToMachines() {
  if (typeof navTo !== 'function') return null;
  return () => navTo('machines');
} function _pairRefusal() { return { ok: false, status: 403, body: { ok: false, error: 'owner_required', code: 'owner_session_required' } }; } function _claimLocalBrowser(win) { const access = win && win.DesktopOwnerAccess; const claim = access && typeof access.claimLocalBrowser === 'function' ? access.claimLocalBrowser : null; return claim ? Promise.resolve().then(() => claim.call(access)).catch(() => null /* expected: claimLocalBrowser never rejects; a rejection is the same as no claim */) : Promise.resolve(null); } // claim the local proof once per gate-refused click; null when this realm has no claimer

/** +. Mount the pill + its dropdown on `root` (the frozen `#pending-grant-pill`
 * container). `getMerged()` returns the merged payload, `onOpenSession(sessionId)` activates a tab,
 * `notify(ask, message, options)` raises the waiting notification for a NEW item, while
 * `notifyOutcome(ask, outcome, options)` reports a DECISION's outcome (toast only, default
 * `defaultOwnerAskOutcomeNotify`), `isViewing(sessionId)` says whether
 * the owner is already looking at that session, `sessionName(ask)` names the row's session,
 * `sessionOnPage(id)` says whether THIS page holds that session ("Go to session" is never
 * blacked out by reach — absent ⇒ on page), `goToMachines()` returns this page's Machines navigator or
 * null and `window` (default: the document's) supplies the viewport the panel is clamped
 * into. The caller owns the tick: `sync()` re-renders and raises the notification for anything new.
 * Never throws.
 */
function mountOwnerAskInbox(opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const root = options.root || null;
  const doc = options.doc || (root && root.ownerDocument) || (typeof document !== 'undefined' ? document : null);
  ensureOwnerAskStyle(doc);
  const panel = options.panel || createOwnerAskPanel(doc);
  const win = options.window || (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);
  const getMerged = typeof options.getMerged === 'function' ? options.getMerged : () => null;
  const onOpenSession = typeof options.onOpenSession === 'function' ? options.onOpenSession : null;
  const notify = typeof options.notify === 'function' ? options.notify : _noop;
  const sessionOnPage = typeof options.sessionOnPage === 'function' ? options.sessionOnPage : null;
  const notifyOutcome = typeof options.notifyOutcome === 'function'
    ? options.notifyOutcome
    : defaultOwnerAskOutcomeNotify;
  const goToMachines = typeof options.goToMachines === 'function' ? options.goToMachines : _pageGoToMachines;
  const isViewing = typeof options.isViewing === 'function' ? options.isViewing : () => false;
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : null;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const selfInstanceId = typeof options.selfInstanceId === 'function' ? options.selfInstanceId : options.selfInstanceId;
  const escHtml = options.escHtml;
  const sessionName = typeof options.sessionName === 'function' ? options.sessionName : null;
  const seen = new Set(); // every `machine/id` this browser has already announced
  const decided = new Map(); // `machine/id` → decided-at ms — hidden until the frame confirms it
  // the client's queued state — `_splitReconcileQueued` folds each frame's hub `queued` lists into
  // it (local = the row a card shows now, seen = keys the hub has listed, undelivered = departures).
  const queued = { local: new Map(), seen: new Set(), undelivered: new Set() }; const hidden = (typeof _splitCreateOwnerAskHidden === 'function' ? _splitCreateOwnerAskHidden : () => null)({}); const linger = (typeof _splitAnsweredLinger === 'function' ? _splitAnsweredLinger : () => null)({ now: clockMs, render: () => render() }); // this browser's durable hide; answered-question linger (null in a realm without the module)
  let firstSync = true;
  let open = false; let ownerGateRefused = false; let gateClaiming = false; const decideRefusedKeys = new Set(); // ownerGateRefused = true after an owner-gate refusal; gateClaiming single-flights the claim; plus every `machine/id` whose own decide the gate refused — the clicked CARD says so in place, and the mark lasts until that ask's next landed decide or a reload
  let popoverShown = false;   // the panel is in the top layer right now
  let dismissBound = false;   // the document/window listeners from THIS mount are attached
  let refocusPill = false;    // the close came from Escape, so focus returns to the chip
  // the dismiss machinery (postDismiss/warnDismissFailed/dismissAsksForSession/
  // noteSessionOpened/dismissOpenedAsk + its one in-flight guard) is public/js/core/owner-asks-inbox-dismiss.js
  // — one factory over THIS mount's shown set, fetch, decided map, clock and render, so the desktop's
  // pill and the phone's list dismiss by exactly the same rule. A realm without the module dismisses nothing.
  const dismiss = (typeof _splitCreateOwnerAskDismiss === 'function' ? _splitCreateOwnerAskDismiss : _noopDismiss)({
    getShown: () => _askList(getMerged()), fetchImpl: fetchImpl, decideOwnerAsk: decideOwnerAsk,
    decided: decided, now: clockMs, render: render, hidden: hidden,
  });

  /** the injected clock, as a finite ms — one number for pruning and for the ages. */
  function clockMs() {
    const at = Number(now());
    return Number.isFinite(at) ? at : Date.now();
  }

  // the seen receipts — one reporter per surface, the ACTIVE one ('panel' while the
  // panel is open, else 'pill') told what was drawn. Nothing is reported while the document is hidden
  // (delivered is not displayed); the 60 s tick is armed with the first report and re-posts the
  // drawn set, keeping a fresh `lastAt` for the unseen-alarm sweep. A realm without
  // public/js/core/owner-asks-seen.js (or a caller that injects none) reports nothing and never throws.
  const seenFactory = typeof options.seenReporter === 'function' ? options.seenReporter : _seenReporterFactory();
  const seenOf = (surface) => (seenFactory
    ? seenFactory({
      request: fetchImpl, surface: surface, now: now,
      isVisible: () => !doc || doc.visibilityState !== 'hidden',
    })
    : null);
  const seenPill = seenOf('pill');
  const seenPanel = seenOf('panel');
  let seenTimer = null;

  /** tell the ACTIVE surface's reporter which ROWS were just drawn, and arm the tick once. */
  function reportSeen(listed) {
    const reporter = open ? seenPanel : seenPill;
    if (!reporter) return;
    if (seenTimer === null && typeof setInterval === 'function') {
      const tickMs = Number(reporter.tickMs) > 0 ? Number(reporter.tickMs) : 60000;
      seenTimer = setInterval(() => { if (seenPill) seenPill.tick(); if (seenPanel) seenPanel.tick(); }, tickMs);
      if (seenTimer && typeof seenTimer.unref === 'function') seenTimer.unref();
    }
    // The wire shape is `{machine, id}`: a receipt names ROWS, never a whole ask.
    reporter.rendered((Array.isArray(listed) ? listed : []).map((a) => ({ machine: a && a.machine, id: a && a.id })));
  }

  /** the mount's teardown — nothing posts afterwards, and no timer stays armed. */
  function stopSeen() {
    if (seenTimer !== null && typeof clearInterval === 'function') clearInterval(seenTimer);
    seenTimer = null;
    if (seenPill) seenPill.stop();
    if (seenPanel) seenPanel.stop(); if (linger) linger.stop(); // nothing outlives the mount — the linger's repaint timer goes with it
  }

  /** this page's Machines navigator, or null when it has none to offer. */
  function machinesAction() {
    let run = null;
    try {
      run = goToMachines();
    } catch {
      // HANDLE: a navigation helper that throws offers no action; the sentence still carries the step.
      run = null;
    }
    return typeof run === 'function' ? { label: OWNER_ASK_GO_TO_MACHINES_LABEL, run: run } : null;
  }

  /** the CURRENT `[data-owner-ask-pill]` button — render() replaces it on every tick. */
  function anchorButton() {
    return root && typeof root.querySelector === 'function' ? root.querySelector('[data-owner-ask-pill]') : null;
  }

  /** measure and position. Called on open, on every render while open, and on window resize. */
  function place() {
    if (!panel) return null;
    if (typeof _splitOwnerAskPanelPlacement !== 'function') return null; // the module is absent
    const button = anchorButton();
    const anchorRect = button && typeof button.getBoundingClientRect === 'function'
      ? button.getBoundingClientRect()
      : null;
    const viewport = { width: win ? win.innerWidth : 0, height: win ? win.innerHeight : 0 };
    const size = { width: panel.offsetWidth || 0, height: panel.offsetHeight || 0 };
    const spot = _splitOwnerAskPanelPlacement(anchorRect, size, viewport, OWNER_ASK_PANEL_METRICS);
    if (panel.style) {
      panel.style.top = spot.top + 'px';
      panel.style.left = spot.left + 'px';
      panel.style.maxHeight = spot.maxHeight + 'px';
    }
    return spot;
  }

  /** top layer when the browser has it, `hidden` otherwise. `hidden` is cleared either way: the UA
   *  `[hidden]{display:none}` would otherwise win over `:popover-open`. */
  function showPanel() {
    if (!panel) return;
    if (typeof panel.showPopover === 'function') {
      if (typeof panel.setAttribute === 'function') panel.setAttribute('popover', 'manual');
      panel.hidden = false;
      if (!popoverShown) {
        popoverShown = true;
        panel.showPopover();
      }
      if (typeof globalThis !== 'undefined' && typeof globalThis.raiseNotificationLayers === 'function') globalThis.raiseNotificationLayers(); // top-layer-order.js: the panel just joined the top layer — re-show visible toast/screenshot hosts above it (guarded for a realm that loads only this file)
      return;
    }
    panel.hidden = false;
  }

  function hidePanel() {
    if (!panel) return;
    if (popoverShown && typeof panel.hidePopover === 'function') {
      popoverShown = false;
      panel.hidePopover();
    }
    panel.hidden = true;
  }

  function focusFirstEnabled() {
    if (!panel || typeof panel.querySelector !== 'function') return null;
    const button = panel.querySelector('button:not([disabled])');
    if (button && typeof button.focus === 'function') button.focus();
    return button || null;
  }

  function focusPill() {
    const button = anchorButton();
    if (button && typeof button.focus === 'function') button.focus();
    return button || null;
  }

  /** a mousedown outside both the panel and the chip closes it (capture, like memda-session.js). */
  function onDocMouseDown(event) {
    const target = event && event.target;
    if (panel && target && typeof panel.contains === 'function' && panel.contains(target)) return;
    if (target && typeof target.closest === 'function' && target.closest('[data-owner-ask-pill]')) return;
    toggle(false);
  }

  /** Escape closes and hands focus back to the chip. */
  function onDocKeyDown(event) {
    const key = _text(event && event.key);
    if (key !== 'Escape' && key !== 'Esc') return;
    refocusPill = true;
    toggle(false);
  }

  /** a resize while open re-places; the document may have reflowed under the panel. */
  function onWinResize() {
    if (open) place();
  }

  function addDismissListeners() {
    if (dismissBound) return;
    if (!doc || typeof doc.addEventListener !== 'function' || typeof doc.removeEventListener !== 'function') return;
    dismissBound = true;
    doc.addEventListener('mousedown', onDocMouseDown, true);
    doc.addEventListener('keydown', onDocKeyDown, true);
    if (win && typeof win.addEventListener === 'function' && typeof win.removeEventListener === 'function') {
      win.addEventListener('resize', onWinResize);
    }
  }

  function removeDismissListeners() {
    if (!dismissBound) return;
    dismissBound = false;
    doc.removeEventListener('mousedown', onDocMouseDown, true);
    doc.removeEventListener('keydown', onDocKeyDown, true);
    if (win && typeof win.removeEventListener === 'function') win.removeEventListener('resize', onWinResize);
  }

  function render() {
    const merged = getMerged();
    // an answer stops hiding an item the frame still lists once it is a minute old.
    pruneOwnerAskDecided(decided, merged, clockMs()); if (hidden) hidden.prune(_askList(merged)); // prune is remove-wins — it keeps a key a frame omitted, and drops one only on age, cap, or a changed fingerprint
    // fold this frame's hub `queued` lists into the client's own queued state — a click's mark
    // is confirmed, and an entry that LEFT the list with its card still open becomes "could not deliver".
    const queueState = typeof _splitReconcileQueued === 'function' ? _splitReconcileQueued(queued, merged) : queued;
    const frameAsks = _askList(merged); const listed = frameAsks.filter((ask) => !(hidden && hidden.isHidden(ask)) && (!decided.has(_askKey(ask)) || !!(linger && linger.visible(_askKey(ask))))); // a locally hidden card is not drawn; a question this page answered is kept for the linger window
    const live = Object.assign({}, merged, { asks: listed.concat(linger ? linger.pending(frameAsks.map((ask) => _askKey(ask))) : []) }); // and one the frame already dropped comes back from the linger
    _lastLiveMerged = live; // what the sidebar header counts (see CtmOwnerAsks.needsYouAskTotal)
    const totals = ownerAskUnit(live, _needsYouIdsLive); // the pill counts the ONE unit -- the same union the sidebar header counts -- never bare ask items
    const html = renderOwnerAskPill(totals, { escHtml: escHtml, expanded: open });
    if (root) {
      if (root.innerHTML !== html) root.innerHTML = html;
      root.hidden = html === '';
    }
    const rendered = renderOwnerAskInbox(live, {
      escHtml: escHtml, selfInstanceId: _selfIds(selfInstanceId)[0] || '', now: now(), sessionName: sessionName,
      sessionOnPage: sessionOnPage, replyState: reply ? reply.rowState : null, answered: linger ? linger.textFor : null,
      queuedLocal: queueState.local, undelivered: queueState.undelivered, ownerGateRefused: ownerGateRefused, decideRefusedKeys: decideRefusedKeys, // the card a refused click came from renders the refusal line itself
      needsYouSessions: _needsYouIdsLive, // the SAME rows the sidebar header counts (ownerAskUnit) go to the renderer, so the session cards match the number
    });
    // This write REPLACES the whole subtree and the popover's own 3 s tick
    // repaints regardless, so an open "Details" and the caret were lost seconds after the owner opened them.
    // Carry the owner's DOM state (open disclosures, drafts, caret, and the mounted grant slots' NODES)
    // across it, keyed by the ask; then mount the REAL grant card
    // into any slot the restore did not keep — a kept slot is stamped, so the mount skips it.
    if (panel && panel.innerHTML !== rendered) {
      const ui = _ownerAskSplitFn('ownerAskUiState');
      const kept = ui ? ui(panel) : null;
      panel.innerHTML = rendered;
      if (kept) (_ownerAskSplitFn('ownerAskRestoreUiState') || (() => {}))(panel, kept);
      (_ownerAskSplitFn('mountOwnerAskGrantCardsIn') || (() => {}))(panel, { surface: 'popover' });
    }
    if (open) {
      // the last item was answered — an empty panel is not a state the owner can act on.
      if (!listed.length) toggle(false);
      else place();
    }
    // report what was DRAWN (the rows this render put on the active surface), never the whole
    // frame — an ask hidden by a local decision or a dismissal was not displayed by this render.
    reportSeen(listed);
    return { totals: totals, listed: listed };
  }

  function askFor(key) {
    for (const ask of _askList(getMerged())) if (_askKey(ask) === key) return ask;
    return null;
  }

  /** the reply row's controller — the per-row draft/outcome the panel
   *  re-renders from, plus the field's `input` hook and the panel click hook (`handlePanelClick` below).
   *  Its send leg is owner-asks-outcome.js's queue-send adapter, injected here so a test can stub it. A
   *  realm without that module gets `null` and simply renders no field. */
  const reply = typeof _splitReplyController === 'function' ? _splitReplyController({
    getAsk: askFor, render: render, notifyOutcome: notifyOutcome, queueSend: _splitQueueSend,
    sessionOnPage: sessionOnPage, sessionName: sessionName, now: now, onAnswered: linger ? (key, text) => { const ask = askFor(key); if (ask) linger.mark(key, ask, text); } : null, // start the linger the moment THIS page answers a question
    token: () => { const state = _pageState(); return state && state.token; },
  }) : null;

  function notifyNew() {
    const merged = getMerged();
    const atFirstSync = firstSync;
    firstSync = false;
    // notice half lives in public/js/core/owner-asks-external.js; a realm without it announces
    // nothing (the render path has no dependency on it).
    if (typeof _splitNewOwnerAskIds !== 'function' || typeof _splitOwnerAskNotifyText !== 'function') return;
    const keys = _splitNewOwnerAskIds(seen, merged);
    const at = typeof now() === 'number' ? now() : Date.now();
    for (const key of keys) {
      seen.add(key);
      const ask = askFor(key);
      if (!ask) continue;
      // an external item announces itself at its own surface (one-toast rule).
      if (ask.external === true) continue;
      // an item already older than a minute when this page first loads is history, not news.
      if (atFirstSync && at - _askTime(ask) > OWNER_ASK_NEW_ITEM_NOTIFY_MS) continue;
      const sessionId = _text(ask.sessionId).trim();
      if (sessionId && isViewing(sessionId) === true) continue;
      notify(ask, _splitOwnerAskNotifyText(ask), { kind: 'new' });
    }
  }

  /** the option label of a choice button, read back off its own text (`"<n>. <label>"`), so the
   * toast names the answer the owner actually clicked. A button whose text is unreadable (a bare test
   * node) simply says "Answered" rather than inventing a label.
   */
  function choiceLabelOf(button) {
    const text = _text(button && button.textContent).trim();
    const match = /^\d+\.\s*([\s\S]*)$/.exec(text);
    return match ? match[1].trim() : '';
  }

  async function decide(button, machine, id, decision, value, fingerprint, ttlSec, always) {
    const key = machine + '/' + id;
    const choosing = decision === 'choose';
    const label = choosing ? choiceLabelOf(button) : '';
    if (button && typeof button === 'object') button.disabled = true;
    // the Allow CHOICE the button carried, posted only when set — a plain Allow sends the old body.
    const request = { machine: machine, id: id, decision: decision, value: value, fingerprint: fingerprint };
    if (ttlSec !== undefined && ttlSec !== null && ttlSec !== '') request.ttlSec = Number(ttlSec);
    if (always === true) request.always = true;
    const result = await decideOwnerAsk(fetchImpl, request);
    const ask = askFor(key);
    // the hub QUEUED the decision — it was accepted but not delivered. Nothing was
    // granted yet, so the card STAYS and shows the queued row (until HH:MM) with a Cancel; the sentence
    // says "Queued", never "Allowed".
    if (result.status === 202 && result.body && result.body.queued === true) {
      queued.local.set(key, {
        id: id, decision: decision, ttlSec: request.ttlSec === undefined ? null : request.ttlSec,
        always: request.always === true, expiresAt: Number(result.body.expiresAt) || 0,
      });
      queued.undelivered.delete(key);
      render();
      const queuedText = typeof _splitQueuedOutcomeText === 'function'
        ? _splitQueuedOutcomeText(ask, result.body, { machineName: _text(ask && ask.machineName).trim() })
        : { text: 'Queued — applied when it is back.', type: 'success' };
      notifyOutcome(ask, queuedText, { kind: 'decision' });
      return result;
    }
    const outcome = (_splitOwnerAskOutcomeText || _fallbackOutcomeText)(ask, result, {
      sessionName: sessionName, label: label, decision: decision,
    });
    const error = _text(result.body && result.body.error).trim();
    const staleMenu = choosing && error === 'choice_stale';
    // + a browser ask whose row carries no origin, or whose tool needs developer mode, is
    // NOT "already answered" — it is still open, so its row stays and the outcome offers the one page
    // where its sites (and developer mode) can be chosen.
    const needsMachines = OWNER_ASK_MACHINES_PAGE_ERRORS.includes(error);
    // an `error` outcome means nothing was answered — the ask is GONE (the server
    // saw no open row: `ask_expired`, or an `already_decided` that expired), so the row must NOT be
    // dropped as though it had been settled. It stays on screen, showing the server's own sentence, until
    // the next frame removes it.
    const settled = outcome.type !== 'error'; if (outcome.ownerGate === true) { ownerGateRefused = true; decideRefusedKeys.add(key); if (typeof ownerAskForgetDecideDismissed === 'function') ownerAskForgetDecideDismissed(key); } // the owner gate refused — the decision buttons carry the neutral line as their tooltip (they stay enabled); the card that was clicked also shows the refusal line in place, and any earlier Dismiss of that same line is forgotten so this refused click is never silent
    if (settled && (result.ok === true || (result.status === 409 && !staleMenu && !needsMachines))) {
      // the answer landed (or lost the race) — hidden from both surfaces until the frame confirms
      // it, and never for longer than the local mark's own lifetime.
      decided.set(key, clockMs()); ownerGateRefused = false; decideRefusedKeys.delete(key); // a landed answer clears the gate-refused state and this ask's refusal line
      render();
      notifyOutcome(ask, outcome, { kind: 'decision' });
      return result;
    }
    if (button && typeof button === 'object') button.disabled = false;
    // a choose refused `not_decidable` is remembered WITH its fingerprint (in memory only).
    const unanswerable = choosing && error === 'not_decidable';
    if (unanswerable && _splitOwnerAskMarkNotDecidable) _splitOwnerAskMarkNotDecidable(machine, id, fingerprint);
    // the menu moved (this option is gone, or the machine predates `choose`) — the ask stays open, so
    // the owner is pointed at the session instead of being told the request failed.
    notifyOutcome(ask, outcome, { kind: 'decision', action: needsMachines ? machinesAction() : null }); if (ownerGateRefused || unanswerable) render(); // repaint so the buttons carry the refusal tooltip / draw the reason line
    return result;
  }

  /** The owner's Cancel of a queued decision: `POST {machine, id, cancelQueued:true}` — the hub
   * drops it (`200 {cancelled}`, or `404 not_queued` when it already left) and the card's own buttons come
   * back (the local mark is dropped whatever the answer). Never throws.
   */
  async function cancelQueued(button, machine, id) {
    if (button && typeof button === 'object') button.disabled = true;
    const key = machine + '/' + id;
    const result = await decideOwnerAsk(fetchImpl, { machine: machine, id: id, cancelQueued: true });
    // nothing is queued for this ask any more, so the card renders its own decisions again.
    queued.local.delete(key);
    queued.seen.delete(key);
    render();
    return result;
  }

  /** one action of an external item — the item's own `run(ask, key)` (the phone-access surface's
   * approve/reject), with the same local-hide and outcome reporting as `decide()`: a settled answer
   * (`{ok}`/`{settled}`) hides the item until the source's next poll confirms it, a failure re-enables
   * its buttons, and the toast says the source's own `{text, type}`.
   */
  async function runExternalAsk(button, ask, action) {
    if (button && typeof button === 'object') button.disabled = true;
    const r = await ask.run(ask, action).catch(() => null /* expected: the source answers its own failure */);
    const code = _text(r && r.code).trim();
    if (r && (r.ok === true || r.settled === true)) { decided.set(_askKey(ask), clockMs()); render(); }
    else if (button && typeof button === 'object') button.disabled = false;
    notifyOutcome(ask, { text: _text(r && r.text).trim() || (_splitUnknownErrorText || _fallbackOutcomeText().text) + (code ? ' (' + code + ')' : ''), type: _text(r && r.type).trim() || 'error' }, { kind: 'decision' });
    return r;
  }

  // dismissOpenedAsk, warnDismissFailed, postDismiss, dismissAsksForSession, noteSessionOpened
  // and the `inFlightDismiss` guard they share moved to public/js/core/owner-asks-inbox-dismiss.js,
  // reached above through the `dismiss` controller.

  function handlePanelClick(event) {
    const target = event && event.target;
    if (!target || typeof target.closest !== 'function') return;
    // "Send to session", and the reason toast of an INERT "Go to session" — the
    // controller takes the event first; an ENABLED open button falls through to the open path below.
    if (reply && reply.handleClick(event)) return;
    const hideButton = target.closest('[data-owner-ask-hide]'); if (hideButton) { if (typeof event.preventDefault === 'function') event.preventDefault(); dismiss.hideAsk(hideButton); return; } // Dismiss hides this browser at once, then POSTs only when server-dismissible
    const openButton = target.closest('[data-owner-ask-open]');
    if (openButton) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      const sessionId = _text(openButton.getAttribute('data-owner-ask-open')).trim();
      // The owner has SEEN this item: "Go to session" dismisses it (hide now, POST below) and navigates.
      dismiss.dismissOpenedAsk(openButton);
      if (sessionId && onOpenSession) onOpenSession(sessionId);
      toggle(false);
      return;
    }
    if ((_ownerAskSplitFn('ownerAskHandleDecideDismiss') || (() => false))(target, event, render) === true) return; // every warning is dismissable; the refused-decide line no longer carries the pairing line: a refused-decide line's own Dismiss, before the decide path
    const button = target.closest('[data-owner-ask-decision]');
    if (!button) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    const req = _splitOwnerAskButtonRequest ? _splitOwnerAskButtonRequest(button) : {}; // the ONE reader
    const machine = _text(req.machine).trim(), id = _text(req.id).trim(), decision = _text(req.decision).trim();
    if (ownerGateRefused && decision !== 'cancel-queued') { if (gateClaiming) return; gateClaiming = true; _claimLocalBrowser(win).then((claim) => { gateClaiming = false; if (claim && claim.claimed === true) { ownerGateRefused = false; handlePanelClick(event); return; } const gateAsk = askFor(machine + '/' + id); notifyOutcome(gateAsk, (_splitOwnerAskOutcomeText || _fallbackOutcomeText)(gateAsk, _pairRefusal(), {}), { kind: 'decision', action: null }); }); return; } // a gate-refused DECISION click claims the local proof once, then re-posts the same decision; with no claim it shows the one neutral line and NO action. The queued row's own Cancel keeps its path (a local queue op, not a decision).
    // the queued row's Cancel — it carries no decision but its own action name.
    if (decision === 'cancel-queued') {
      if (fetchImpl && machine && id) {
        cancelQueued(button, machine, id).catch(() => { /* expected: reported via render, never a throw */ });
      }
      return;
    }
    // an EXTERNAL item decides through its own `run(ask, key)` — `/api/owner-asks/decide` knows
    // nothing about it, and its button carries the action's own key.
    const externalAsk = askFor(machine + '/' + id);
    if (externalAsk && externalAsk.external === true && typeof externalAsk.run === 'function') {
      runExternalAsk(button, externalAsk, decision).catch(() => { /* expected: reported via notifyOutcome */ });
      return;
    }
    if (!fetchImpl || !machine || !id) return;
    // choose carries value+fingerprint, allow the ttl choice — both off the ONE reader.
    const value = _text(req.value).trim(), fingerprint = _text(req.fingerprint).trim(), ttlSec = _text(req.ttlSec).trim(), always = req.always === true;
    // a grouped row answers EVERY member — one decide POST per id, the existing route.
    for (const one of id.split(',').map((entry) => entry.trim()).filter(Boolean)) {
      decide(button, machine, one, decision, value, fingerprint, ttlSec, always).catch(() => { /* expected: decide reports its own failure through notify */ });
    }
  }

  /** Open: top layer (or `hidden`), place, bind the dismissal listeners, focus the first
   * actionable button. Close: hide, unbind, and — only for an Escape — put focus back on the chip.
   */
  function toggle(next) {
    open = next === undefined ? !open : next === true;
    const pill = anchorButton();
    if (pill && typeof pill.setAttribute === 'function') pill.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (!panel) return open;
    if (open) {
      showPanel();
      place();
      addDismissListeners();
      focusFirstEnabled();
    } else {
      hidePanel();
      removeDismissListeners();
      if (refocusPill) {
        refocusPill = false;
        focusPill();
      }
    }
    return open;
  }

  if (root && typeof root.addEventListener === 'function' && root._ownerAskPillBound !== true) {
    root._ownerAskPillBound = true;
    root.addEventListener('click', (event) => {
      const target = event && event.target;
      const button = target && typeof target.closest === 'function' ? target.closest('[data-owner-ask-pill]') : null;
      if (!button) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      toggle();
    });
  }
  if (panel && typeof panel.addEventListener === 'function' && panel._ownerAskPanelBound !== true) {
    panel._ownerAskPanelBound = true;
    panel.addEventListener('click', handlePanelClick);
  }
  // the reply field's draft survives the next render — the `input` event is delegated on
  // the panel, exactly like the click handler above.
  if (panel && typeof panel.addEventListener === 'function' && panel._ownerAskInputBound !== true) {
    panel._ownerAskInputBound = true;
    panel.addEventListener('input', (event) => { if (reply) reply.onInput(event); });
  }

  return { sync: function sync() { notifyNew(); return render(); }, render: render, toggle: toggle,
    panel: panel, isOpen: () => open, decided: decided, place: place, hidden: hidden, linger: linger, // the durable hide, exposed for the tests; linger, exposed for the tests
    // the mount's unmount — the caller's teardown, after which no receipt is posted.
    stop: stopSeen,
    dismissAsksForSession: dismiss.dismissAsksForSession, noteSessionOpened: dismiss.noteSessionOpened };
}

// --- the page wiring (index.html's existing 3 s tick calls `sync()`) ------------------------------
// page-level `dismissAsksForSession`/`noteSessionOpened` moved to
// public/js/core/owner-asks-inbox-dismiss.js with the mount half; this page hands it the surface they
// act on — `_panelMount` itself, so the first call still mounts the inbox, exactly as before the split.

function _pageState() {
  return typeof window !== 'undefined' ? window._ctmState : null;
}

/** The page's own fetch: the app token, exactly as grant-card.js's desktop fetch sends it. */
function _pageFetch(url, options) {
  const state = _pageState();
  const headers = Object.assign({}, (options && options.headers) || {});
  if (state && state.token) headers.Authorization = 'Bearer ' + state.token;
  return fetch(url, Object.assign({}, options, { headers }));
}

function _selfIdsFromPage() {
  if (typeof window !== 'undefined' && typeof window._ctmSameHostInstanceIds === 'function') {
    return window._ctmSameHostInstanceIds();
  }
  return '';
}

function _viewingPageSession(sessionId) {
  if (typeof document === 'undefined') return false;
  const state = _pageState();
  return !!state && state.activeTab === sessionId && document.hidden !== true;
}

/** The merged set this page holds, and the one read that keeps it fresh. `fetchImpl`/`getState`
 * are injectable so the 404 fallback is directly testable; the page passes its own token-carrying fetch
 * and `window._ctmState`.
 */
function createOwnerAskSource(opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : _pageFetch;
  const getState = typeof options.getState === 'function' ? options.getState : _pageState;
  let held = null;

  function state() { return getState() || null; }

  /** The payload to render: the server's, else the grants derived from `state.sessions`, plus the
   * items this page's external sources hold — never null, never the held payload mutated. */
  function current() {
    // The derived fallback lives in public/js/core/owner-asks-external.js: a realm that did not load it
    // (or has no page state) renders the server's payload and the external items only, never throws.
    const derived = !held && typeof _splitDerivedMergedFromSessions === 'function'
      ? _splitDerivedMergedFromSessions((state() || {}).sessions)
      : null;
    return mergeOwnerAskExternal(held || derived, [..._ownerAskExternal.values()].flat());
  }

  function note(frame) {
    held = { at: frame.at, machines: Array.isArray(frame.machines) ? frame.machines : [], asks: frame.asks };
    return held;
  }

  async function refresh() {
    let response = null;
    try {
      response = await fetchImpl(OWNER_ASK_MERGED_URL, { headers: { Accept: 'application/json' } });
    } catch {
      // HANDLE: an unreachable CTM keeps the last known set; the next tick retries.
      return null;
    }
    if (response && response.status === 404) {
      // The route has not shipped on this hub yet: the derived grant set keeps the pill honest.
      held = null;
      return null;
    }
    if (!response || response.ok !== true) return null;
    const payload = await _readBody(response);
    if (!payload || !Array.isArray(payload.asks)) return null;
    held = payload;
    return payload;
  }

  return { current: current, note: note, refresh: refresh, onFrame: note };
}

let _source = null;
let _mount = null;
let _lastRefreshAt = 0;
let _lastSocket = null;
let _socketSeen = false;

function _ownerAskSource() {
  if (!_source) _source = createOwnerAskSource({});
  return _source;
}

function _panelMount() {
  if (_mount) return _mount;
  const doc = typeof document !== 'undefined' ? document : null;
  const root = doc && typeof doc.getElementById === 'function' ? doc.getElementById(OWNER_ASK_PILL_ID) : null;
  _mount = mountOwnerAskInbox({
    root: root,
    doc: doc,
    getMerged: () => _ownerAskSource().current(),
    fetchImpl: _pageFetch,
    onOpenSession: (sessionId) => {
      if (typeof activateTab === 'function') activateTab(sessionId);
    },
    // "Go to session" is enabled iff THIS page holds the session — the one honest test of
    // whether the click can actually open it (`window._ctmState.sessions` is the page's own map).
    sessionOnPage: (sessionId) => {
      const state = _pageState();
      return !!(state && state.sessions && typeof state.sessions.has === 'function' && state.sessions.has(sessionId));
    },
    notify: _splitDefaultOwnerAskNotify,
    notifyOutcome: defaultOwnerAskOutcomeNotify,
    goToMachines: _pageGoToMachines,
    isViewing: _viewingPageSession,
    selfInstanceId: _selfIdsFromPage,
    sessionName: pageSessionName,
  });
  return _mount;
}

/** The row's session name: the tab title this page already shows
 * (`activeSessionDisplayLabel(session, id)`, index.html's helper) when the session is one this page
 * holds, else '' so the row falls back to the ask's own `sessionLabel`. Never throws.
 */
function pageSessionName(ask) {
  const state = _pageState();
  const sessions = state && state.sessions;
  const label = typeof globalThis !== 'undefined' ? globalThis.activeSessionDisplayLabel : null;
  if (typeof label !== 'function' || !sessions || typeof sessions.get !== 'function') return '';
  const sessionId = _text(ask && ask.sessionId).trim();
  if (!sessionId) return '';
  const session = sessions.get(sessionId);
  if (!session) return '';
  try {
    return _text(label(session, sessionId)).trim();
  } catch {
    // HANDLE: the page's own title helper is not the inbox's dependency to fail on; '' keeps the row honest.
    return '';
  }
}

/** The `owner-asks-merged` WS frame (public/js/ws/live-dispatch.js routes it here): the
 * frame IS the change — replace the held set and re-render, with no fetch of its own.
 */
function onFrame(message) {
  if (!message || typeof message !== 'object' || !Array.isArray(message.asks)) return false;
  _ownerAskSource().note(message);
  _panelMount().sync();
  return true;
}

/** The page's tick (index.html's existing 3 s sweep). Mounts lazily, re-reads the merged set on load, on
 * a reconnect and every 30 s — never faster — then re-renders and raises the notification once per
 * new item id.
 */
function sync() {
  const mount = _panelMount();
  const page = _pageState();
  const socket = page ? page.ws : null;
  const reconnected = _socketSeen && socket !== _lastSocket;
  _lastSocket = socket;
  _socketSeen = true;
  if (reconnected || (Date.now() - _lastRefreshAt) > OWNER_ASK_REFRESH_MS) {
    _lastRefreshAt = Date.now();
    _ownerAskSource().refresh()
      .then(() => { mount.sync(); })
      .catch(() => { /* expected: the pill keeps its last known set; the next tick retries */ });
  }
  return mount.sync();
}

const CtmOwnerAsks = {
  onFrame: onFrame,
  refresh: () => _ownerAskSource().refresh().then(() => _panelMount().sync()),
  sync: sync,
  mount: mountOwnerAskInbox,
  createSource: createOwnerAskSource,
  currentMerged: () => _ownerAskSource().current(),
  // the desktop sidebar's NEEDS YOU header count — the ONE ask unit over the payload
  // the last render drew, plus a needs-you session the popover lists no ask for (counted as one ask).
  // `rows` are the session ids (or rows carrying `id`) that surface drew in its needs-you group.
  needsYouAskTotal: (rows) => ownerAskUnit(_lastLiveMerged, Array.isArray(rows) ? rows : _needsYouIdsLive).total,
  // how many ASKS one session holds — the sidebar row's "N asks" label — over the same
  // payload the pill counted, so a row and the header above it can never disagree.
  askCountForSession: (sessionId) => ownerAskCountForSession(_lastLiveMerged, sessionId),
  // index.html's sidebar render pushes the ids it drew in its NEEDS YOU section, so
  // the pill this mount paints counts the SAME union the header shows (asks + a needs-you session with no
  // ask item, counted as one ask). The push now carries ROWS ({id, title, meta.machineName}), so the popover's card names the session; never throws.
  noteNeedsYouSessions: (rows) => { _needsYouIdsLive = Array.isArray(rows) ? rows.slice() : []; },
  // the sidebar row chip and the pill/header unit sync, moved out of the line-frozen public/index.html — this module's 1500-line ratchet is spent, so the four helpers sit on one dense line and public/index.html calls each in one line. `_askUnitPainted` is the count the sidebar PAINTED; the pill's own draw (an observer on OWNER_ASK_PILL_ID) and the 3 s page tick both repaint through ownerAskCatchUpUnit, so the header and the pill cannot disagree.
  ownerAskRowChipHtml: (sessionId, session, escHtml) => { const qs = Array.isArray(session && session.ownerQuestions) ? session.ownerQuestions : []; const own = typeof CtmOwnerAsks.askCountForSession === 'function' ? Math.max(0, Math.floor(Number(CtmOwnerAsks.askCountForSession(sessionId)) || 0)) : 0; const n = Math.max(own, qs.length); if (!n) return ''; const esc = typeof escHtml === 'function' ? escHtml : (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); return `<span class="status-tag waiting" data-owner-ask-count="1" title="${qs.map((q) => esc(String((q && q.question) || ''))).join('&#10;')}">${n} ask${n === 1 ? '' : 's'}</span>`; }, ownerAskPaintNeedsYouHeader: (rootCountBySection, sessions, statusOf) => { const rows = (Array.isArray(sessions) ? sessions : []).filter(([id, s]) => statusOf(id, s) === 'waiting').map(([id, s]) => { const meta = (s && s.meta && typeof s.meta === 'object') ? s.meta : {}; const view = meta.titleView || (typeof globalThis !== 'undefined' && typeof globalThis.legacyTitleView === 'function' ? globalThis.legacyTitleView(meta) : null); const title = (typeof globalThis !== 'undefined' && typeof globalThis.titleViewText === 'function' ? globalThis.titleViewText(view) : (view && view.text)) || meta.label || (s && (s.title || s.name)) || meta.title || ''; const program = meta.program && typeof meta.program === 'object' ? meta.program : (s && s.program && typeof s.program === 'object' ? s.program : null); const wait = s && s.wait && typeof s.wait === 'object' ? s.wait : null; const statusRow = s && s._statusRow && typeof s._statusRow === 'object' ? s._statusRow : {}; return { id: id, title: String(title == null ? '' : title).trim(), meta: { machineName: String(meta.machineName || meta.machine_name || '').trim() }, program: program, wait: wait, waitingReason: String((s && (s._waitingReason || s.waitingReason)) || '').trim(), statusReason: String(statusRow.reason || (s && s.statusReason) || '').trim(), worker: String(meta.agentRole || meta.agent_role || '').trim() === 'worker' }; }); CtmOwnerAsks.noteNeedsYouSessions(rows); const total = CtmOwnerAsks.needsYouAskTotal(rows); if (typeof total === 'number') { rootCountBySection.set('waiting', total); CtmOwnerAsks._askUnitPainted = total; } return total; }, ownerAskCatchUpUnit: (render) => { const total = typeof CtmOwnerAsks.needsYouAskTotal === 'function' ? CtmOwnerAsks.needsYouAskTotal() : null; if (typeof total === 'number' && typeof render === 'function' && total !== CtmOwnerAsks._askUnitPainted) { render(true); return true; } return false; }, ownerAskInstallUnitSync: (render) => { if (typeof document === 'undefined' || typeof MutationObserver !== 'function') return; const pill = document.getElementById(OWNER_ASK_PILL_ID); if (pill) new MutationObserver(() => CtmOwnerAsks.ownerAskCatchUpUnit(render)).observe(pill, { childList: true, subtree: true, characterData: true }); }, _askUnitPainted: null,
  decide: (request) => decideOwnerAsk(_pageFetch, request),
  decideChipRequest: (session, requestId, decision, selfInstanceId) =>
    decideChipRequest(_pageFetch, session, requestId, decision, selfInstanceId),
  chipDecisionRequest: chipDecisionRequest,
  // index.html's `activateTab` calls these — the machinery is owner-asks-inbox-dismiss.js.
  dismissAsksForSession: _splitDismissAsksForSession,
  noteSessionOpened: _splitNoteSessionOpened,
  registerExternalAsks: registerExternalAsks,   // the one call an external source makes
  OWNER_ASK_PILL_ID: OWNER_ASK_PILL_ID,
  OWNER_ASK_DECIDE_URL: OWNER_ASK_DECIDE_URL,
};

if (typeof globalThis !== 'undefined') globalThis.CtmOwnerAsks = CtmOwnerAsks;
// hand the page-level `dismissAsksForSession`/`noteSessionOpened` the surface they act on — the
// mount, so the first call still mounts the inbox lazily, exactly as the pre-split wrapper did.
if (typeof _splitSetOwnerAskDismissProvider === 'function') _splitSetOwnerAskDismissProvider(_panelMount);

if (typeof module !== 'undefined' && module.exports) {
  // A node caller (public/m/owner-asks.js's `coreFn`, every test) keeps finding each moved name HERE.
  const _styleModuleExports = _splitStyleModule;
  const _outcomeModuleExports = _splitOutcomeModule;
  module.exports = {
    OWNER_ASK_PILL_ID, OWNER_ASK_DECIDE_URL, OWNER_ASK_PILL_STYLE, OWNER_ASK_NEW_ITEM_NOTIFY_MS,
    OWNER_ASK_REFRESH_MS, OWNER_ASK_PANEL_ID, OWNER_ASK_KIND_LABEL,
    OWNER_ASK_PANEL_GAP_PX, OWNER_ASK_VIEWPORT_MARGIN_PX, OWNER_ASK_PANEL_MIN_HEIGHT_PX,
    OWNER_ASK_GO_TO_MACHINES_LABEL, OWNER_ASK_DECIDED_TTL_MS, OWNER_ASK_OUTCOME_COLOR,
    // Split out to public/js/core/owner-asks-inbox-style.js, re-exported under its old name so no
    // existing caller or test changes.
    OWNER_ASK_STYLE: _styleModuleExports ? _styleModuleExports.OWNER_ASK_STYLE : undefined,
    ownerAskStyleText: _splitOwnerAskStyleText,
    ownerAskPanelPlacement: _splitOwnerAskPanelPlacement, ownerAskAge, ownerAskTotals, renderOwnerAskPill, renderOwnerAskInbox,
    // the ONE count unit and the per-session ask count, for every surface.
    ownerAskUnit, ownerAskCountForSession, ownerAskUncoveredSessionIds: _ownerAskSplitFn('ownerAskUncoveredSessionIds'), ownerAskSessionCardHtml: _ownerAskSplitFn('ownerAskSessionCardHtml'), ownerAskPillLabel: _ownerAskSplitFn('ownerAskPillLabel'), // the count's other half, from owner-asks-cards.js — the uncovered ids and one "waiting for you" card per id; the pill's two-part label also lives there (this file is at its cap)
    decideOwnerAsk, chipDecisionRequest, decideChipRequest,
    // Split out to public/js/core/owner-asks-external.js, re-exported under the same names.
    derivedMergedFromSessions: _splitDerivedMergedFromSessions,
    newOwnerAskIds: _splitNewOwnerAskIds,
    ownerAskNotifyText: _splitOwnerAskNotifyText,
    createOwnerAskPanel, createOwnerAskSource, ensureOwnerAskStyle,
    // re-exported under its old name; the body now lives in owner-asks-outcome.js.
    defaultOwnerAskNotify: _splitDefaultOwnerAskNotify,
    pruneOwnerAskDecided, defaultOwnerAskOutcomeNotify,
    mountOwnerAskInbox, pageSessionName, CtmOwnerAsks,
    // moved to public/js/core/owner-asks-inbox-dismiss.js, re-exported under the same names.
    dismissAsksForSession: _splitDismissAsksForSession, noteSessionOpened: _splitNoteSessionOpened,
    registerExternalAsks, mergeOwnerAskExternal,
    // moved to public/js/core/owner-asks-outcome.js, re-exported under the same names so
    // every existing `require('.../owner-asks-inbox.js').ownerAskOutcomeText` caller (and test) is intact.
    ownerAskOutcomeText: _splitOwnerAskOutcomeText,
    // re-exported from owner-asks-outcome.js so a test can render twice, assert one line.
    settledRowHtml: _splitSettledRowHtml,
    _resetOwnerAskSettledSeen: () => { if (typeof _splitResetSettledRowsSeen === 'function') _splitResetSettledRowsSeen(); },
    OWNER_ASK_ERROR_TEXT: _outcomeModuleExports ? _outcomeModuleExports.OWNER_ASK_ERROR_TEXT : undefined,
    OWNER_ASK_ALREADY_ANSWERED_TEXT:
      _outcomeModuleExports ? _outcomeModuleExports.OWNER_ASK_ALREADY_ANSWERED_TEXT : undefined,
    OWNER_ASK_MENU_CHANGED_MESSAGE:
      _outcomeModuleExports ? _outcomeModuleExports.OWNER_ASK_MENU_CHANGED_MESSAGE : undefined,
  };
}
