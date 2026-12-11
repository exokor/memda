//@provides: ownerAskItemHtml, ownerAskReplyHtml, ownerAskReplyController, ownerAskQueueSend, ownerAskUiState, ownerAskRestoreUiState, ownerAskMachineOfSession, ownerAskUncoveredSessionIds, ownerAskSessionCardHtml, ownerAskSessionCardsHtml, ownerAskPillLabel, _oaoAskActions, _oaoAskButtonHtml, _oaoChoiceButtonsHtml, _oaoDismissHtml, ownerAskButtonRequest, ownerAskMarkNotDecidable, ownerAskChoiceUnanswerable, _resetOwnerAskChoiceUnanswerable, OWNER_ASK_REPLY_REASON_EMPTY, OWNER_ASK_REPLY_HINT, OWNER_ASK_MENU_MOVED_REASON, OWNER_ASK_CHOICE_UNANSWERABLE_REASON, OWNER_ASK_UNDELIVERED_TEXT, ACCESS_TARGET_RETIRED_TEXT
// NO @needs line: the names this file reads from owner-asks-outcome.js resolve through `_oacOutcome`
// (a global-first lookup, then `require`), exactly like public/js/core/owner-asks-external.js's `_oaDep`,
// so no `//@needs:` contract is declared — see the comment on `_oacOutcome` below.
//
// CARD RENDERER, split out of public/js/core/owner-asks-outcome.js (which sat 39 lines over the 1500-line
// ratchet, tools/file-size-lint.js) — one cohesive block: the card's button renderer, its option buttons,
// the ask's normalized actions, the question REPLY row + its queue-send leg + the reply controller, and
// `ownerAskItemHtml` itself (the whole `.owner-ask-item`).
//
// WHY this direction: the block USES the outcome module's small pure helpers (the reach verdict's
// consumers, the reason line, the queued row, the meta row) but nothing in outcome.js uses THIS file, so
// the dependency is one-way: cards.js -> outcome.js.
//
// DUAL BROWSER/NODE, the same convention as owner-asks-external.js: plain classic-<script> globals in the
// browser — index.html / public/m/index.html load this file immediately AFTER owner-asks-outcome.js and
// BEFORE owner-asks-inbox.js — plus `module.exports` for the tests and the node callers. A classic script
// CANNOT read another script's top-level `const` through `globalThis` (only `function`/`var` declarations
// become global properties), so this file keeps its OWN tiny copies of the four private helpers it needs
// under an `_oac` prefix (a second top-level `_oaoText` would throw "already declared"), and resolves the
// outcome module's exported functions through `_oacOutcome`.
//
// The two rules this block enforces: an unusable control is `aria-disabled="true"` — NEVER the bare
// `disabled` attribute — with a non-empty `data-owner-ask-reason` line in its OWN item (the parity test
// asserts it for every kind × reach × sessionOnPage, EXCEPT the empty-draft reply Send, which
// explains by toast on tap instead of a persistent line), and a
// question is answered by TYPING into its own session through public/js/queue-remote-send.js, never by a
// POST to /api/owner-asks/decide.

/* One name from owner-asks-outcome.js — the global-first lookup its sibling
 * split files use, then `require` for node. A missing module degrades (the caller's `|| fallback` stands)
 * rather than throwing; the card renderer only ever runs on a page that loaded outcome.js. */
function _oacOutcome(name) {
  if (typeof globalThis !== 'undefined' && typeof globalThis[name] === 'function') return globalThis[name];
  if (typeof require === 'function') {
    try {
      return require('./owner-asks-outcome.js')[name];
    } catch {
      // HANDLE: a realm without owner-asks-outcome.js loses the shared helpers; each alias below then
      // falls back to a benign no-op so the mount degrades instead of taking the page down.
      return null;
    }
  }
  return null;
}
function _oacFn(name, fallback) { return _oacOutcome(name) || fallback; }

/* The ONE owner-waiting rule (public/js/core/owner-waiting-rule.js), loaded immediately
 * BEFORE this file. Global-first (the rule's bare `ownerWaitingRows` / `ownerWaitingVerdict` classic
 * declarations, and `window.CtmOwnerWaitingRule`), then `require` for node — the same shape
 * `_oacOutcome` uses for outcome.js. A realm that lost it filters nothing and draws the generic action
 * rather than throwing (the pre-rule behavior for a caller that never had the rule). */
function _oacWaiting(name) {
  if (typeof globalThis !== 'undefined' && typeof globalThis[name] === 'function') return globalThis[name];
  if (typeof require === 'function') {
    try { return require('./owner-waiting-rule.js')[name]; } catch { /* HANDLE: a realm without the rule keeps the pre-rule rows and the generic action */ return null; }
  }
  return null;
}
const _oacWaitingRows = _oacWaiting('ownerWaitingRows');
const _oacWaitingVerdict = _oacWaiting('ownerWaitingVerdict');

const _oacOpenTarget = _oacFn('_oaoOpenTarget', () => '');
const _oacMenuFingerprint = _oacFn('_oaoMenuFingerprint', () => '');
const _oacAskSessionNameOf = _oacFn('_oaoAskSessionNameOf', () => '');
const _oacReasonLine = _oacFn('ownerAskReasonLineHtml', () => '');
const _oacOpenState = _oacFn('ownerAskOpenState', () => ({ enabled: true, reason: '' }));
const _oacQueuedEntryFor = _oacFn('queuedEntryFor', () => null);
const _oacQueuedDeliveryHint = _oacFn('queuedDeliveryHint', () => '');
const _oacAllowChoices = _oacFn('_oaoAskAllowChoices', () => null);
const _oacScopeLine = _oacFn('_oaoScopeLine', () => '');
const _oacRecallLine = _oacFn('_oaoRecallLine', () => '');
const _oacQueuedRowHtml = _oacFn('queuedRowHtml', () => '');
const _oacMetaHtml = _oacFn('ownerAskMetaHtml', () => '');
// The refused-DECIDE line — the card the owner CLICKED carries its own
// "Not done: …" sentence, for a grant card as much as an access card, from the SAME outcome module.
const _oacDecideRefused = _oacFn('ownerAskDecideRefused', () => false);
const _oacDecideRefusalHtml = _oacFn('ownerAskDecideRefusalHtml', () => '');

/* The `permission` kind's own card module — its action row ("Open on <machine>" / "Check again" / "Screen
 * Share") and the result line the click writes into. Resolved global-first then `require`, the same
 * convention as `_oacOutcome` above; BOTH shells load that file IMMEDIATELY BEFORE this one — the desktop
 * (public/index.html) and the phone (public/m/index.html), which is why a phone permission card now shows
 * its buttons — so the consts below are real at module-eval time. A realm that never loads it (a bare
 * node test, an older shell) renders no permission buttons rather than a broken card. */
function _oacPermission(name, fallback) {
  if (typeof globalThis !== 'undefined' && typeof globalThis[name] === 'function') return globalThis[name];
  if (typeof require === 'function') {
    try {
      return require('./owner-asks-permission-card.js')[name];
    } catch {
      // HANDLE: a realm without the permission module keeps the empty action row below.
      return fallback;
    }
  }
  return fallback;
}
const _oacPermissionActions = _oacPermission('permissionAskActionsHtml', () => []);
const _oacPermissionNote = _oacPermission('permissionAskNoteHtml', () => '');

/*
 * `machine_join` kind's card markup — a box asking to join the pool must show its name, its key
 * fingerprint and the 6-digit compare code, with Approve / Deny plus the shared Dismiss. The decision
 * buttons carry the SAME `data-owner-ask-decision` hook every kind's Allow/Deny uses, so both click legs
 * (public/js/core/owner-asks-inbox.js on the desktop, public/m/owner-asks.js on the phone) post it to
 * /api/owner-asks/decide with no new client code. Kept here, not in a separate file: BOTH surfaces load
 * THIS module, whereas a new script would need public/index.html, public/m/index.html and public/m/sw.js
 * (none of which this change owns). Two classes only, both already ruled under `.owner-ask-phone` in
 * public/m/app.css: `owner-ask-detail` (the prose line) and `owner-ask-detail-code` (the code line). */

/** The machine_join decision buttons — Approve (`allow`) and Deny (`deny`) — as an array of HTML strings. */
function _oacMachineJoinActions(ask, esc, opts) {
  const escape = typeof esc === 'function' ? esc : _oacEsc;
  const o = opts && typeof opts === 'object' ? opts : {};
  const acts = _oaoAskActions(ask);
  const decTitle = _oacText(o.decisionTitle, 600);
  const out = [];
  if (acts.includes('allow')) out.push(_oaoAskButtonHtml(ask, 'allow', 'Approve', o.nonLive === true, escape, true, decTitle));
  if (acts.includes('deny')) out.push(_oaoAskButtonHtml(ask, 'deny', 'Deny', o.nonLive === true, escape, false, decTitle));
  return out;
}

/** The machine_join compare block: the fingerprint + "match this code" prose, then the 6-digit code in the
 *  monospace class. '' for any other kind, so the caller's `kind === 'machine_join'` guard is belt-and-braces. */
function _oacMachineJoinBlock(ask, esc) {
  if (!ask || _oacText(ask.kind, 40) !== 'machine_join') return '';
  const escape = typeof esc === 'function' ? esc : _oacEsc;
  const ref = ask.ref && typeof ask.ref === 'object' && !Array.isArray(ask.ref) ? ask.ref : {};
  const name = _oacText(ref.name, 200) || _oacText(ask.machineName, 200) || 'this box';
  const fingerprint = _oacText(ref.keyFingerprint, 64);
  const compare = _oacText(ref.compare, 12);
  return '<div class="owner-ask-detail" data-owner-ask-machine-join="1">'
    + 'Key fingerprint ' + escape(fingerprint || 'unknown') + ' — match this code with the one shown on ' + escape(name) + '.'
    + '</div>'
    + '<div class="owner-ask-detail owner-ask-detail-code" data-owner-ask-machine-join-compare="1">' + escape(compare) + '</div>';
}

/* The neutral line a gate-refused
 * decision button names in its `title`, read from owner-asks-outcome.js's `var` page global (a classic
 * <script> global) or its `require` export. A realm that lost that file loses only the title, never the
 * render. */
function _oacValue(name) {
  if (typeof globalThis !== 'undefined' && globalThis[name] !== undefined) return globalThis[name];
  if (typeof require === 'function') {
    try {
      return require('./owner-asks-outcome.js')[name];
    } catch {
      // HANDLE: a realm without outcome.js loses only the tooltip; the render is unchanged.
      return undefined;
    }
  }
  return undefined;
}
const _oacGateText = _oacValue('OWNER_GATE_TEXT') || '';
// The answered-state half
// lives in public/js/core/owner-asks-answered.js — this file and owner-asks-inbox.js are both AT the
// 1,500-line cap, so the new logic is split out and read back global-first, exactly like `_oacOutcome` above.
// A realm that lost that file loses the answered state, the deterministic txnId and the question tooltip;
// every call site below then falls back to its earlier behaviour instead of throwing.
function _oacAnsweredModuleFn(name) {
  if (typeof globalThis !== 'undefined' && typeof globalThis[name] === 'function') return globalThis[name];
  if (typeof require === 'function') {
    try {
      return require('./owner-asks-answered.js')[name];
    } catch {
      // HANDLE: a realm without owner-asks-answered.js keeps the old render — no answered marker, no stable
      // txnId — rather than taking the card renderer down.
      return null;
    }
  }
  return null;
}
const _oacAnsweredTextFn = _oacAnsweredModuleFn('ownerAskAnsweredText');
const _oacNormText = _oacAnsweredModuleFn('ownerAskNormText') || ((value) => _oacText(value).replace(/\s+/g, ' ').trim());
const _oacAnsweredLineFn = _oacAnsweredModuleFn('ownerAskAnsweredLine');
const _oacAnswerTxnId = _oacAnsweredModuleFn('ownerAskAnswerTxnId');
const _oacQuestionDismissTitle = _oacAnsweredModuleFn('ownerAskQuestionDismissTitle') || (() => '');

/** The answer this ask already carries, or '' when it is unanswered — `norm(ask.answerText) ||
 *  (state.sent ? norm(state.answer) : '')`. The ONE read the card renderer and the click handler share, so
 *  a card can never draw live buttons for a question this page has already answered. */
function _oacAnswered(ask, state) {
  if (typeof _oacAnsweredTextFn === 'function') return _oacAnsweredTextFn(ask, state);
  return _oacNormText(ask && ask.answerText)
    || (state && state.sent === true ? _oacNormText(state.answer) : '');
}

// An access ask whose target machine id has no row in this machine's registry —
// the session must re-ask under the current id, so the card offers Deny + Dismiss, never Allow.
const ACCESS_TARGET_RETIRED_TEXT = 'The machine this asks about has a new id now. Dismiss this card; the session will ask again under the current id if it still needs access.';

/* This module's OWN copies of four outcome-side privates (the `_oa` convention): a classic script cannot
 * read another script's top-level `const`/private through `globalThis`, and node has no cross-module
 * lexical scope at all. `_oacDefaultSessionName` mirrors OWNER_ASK_DEFAULT_SESSION_NAME ("the session"). */
function _oacText(value) {
  return value === null || value === undefined ? '' : String(value);
}
function _oacEsc(value) {
  return _oacText(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function _oacAskKey(machine, id) {
  const m = _oacText(machine).trim();
  const i = _oacText(id).trim();
  return m && i ? m + '/' + i : '';
}
/** The owner-question row id an ask answers — its own `ref.questionId`, or its item id
 *  with the `question:` prefix stripped. '' for an ask that is not a question (the body is then unchanged). */
function _oacAskRowId(ask) {
  const ref = ask && ask.ref && typeof ask.ref === 'object' ? ask.ref : {};
  const fromRef = _oacText(ref.questionId).trim();
  if (fromRef) return fromRef;
  const id = _oacText(ask && ask.id).trim();
  return id.indexOf('question:') === 0 ? id.slice('question:'.length) : '';
}
function _oacTimeMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  const asNumber = Number(value);
  if (_oacText(value).trim() !== '' && Number.isFinite(asNumber)) return asNumber;
  const parsed = Date.parse(_oacText(value));
  return Number.isFinite(parsed) ? parsed : NaN;
}

/* Moved here from public/js/core/owner-asks-inbox.js (the popover's mount call needed a line of its
 * own, and the repository forbids compacting code to make room). Pure and self-contained — it reads only
 * `meta.machine` off an already-fetched session object, touches no DOM and no module state — so inbox.js now
 * resolves it through its own `_ownerAskSplitFn('ownerAskMachineOfSession')`, global-first exactly like every
 * other name this module provides, and keeps the same behaviour ('' for a session with no machine). */
/** The machine a session object runs on — `meta.machine`, the field the rows badge ('' for local). */
function ownerAskMachineOfSession(session) {
  if (!session || typeof session !== 'object') return '';
  const meta = session.meta && typeof session.meta === 'object' ? session.meta : session;
  return _oacText(meta.machine != null ? meta.machine : session.machine).trim();
}

const _oacDefaultSessionName = 'the session';
// A choose button on a non-live machine — the menu was read off a box the hub cannot
// reach, so the option list may have moved since. The answer is still open.
const OWNER_ASK_MENU_MOVED_REASON = 'the menu may have moved — open the session to answer';
// A choice ask whose menu cannot be posted from here — no machine/id, no usable option, or a
// menu the server already refused `not_decidable` — draws NO answer buttons and says so instead; the card
// keeps "Go to session" (the one place the answer can still be given).
const OWNER_ASK_CHOICE_UNANSWERABLE_REASON = "This menu can't be answered from here.";
// A queued entry left the hub with the card still open (refused / expired_undelivered / moot).
const OWNER_ASK_UNDELIVERED_TEXT = 'Your answer could not be delivered — decide again.';

/* The one in-memory mark that says "this choice ask was refused not_decidable here", keyed by
 * the ask key AND its menu fingerprint. A new menu (a new fingerprint) clears the mark, and it lives only
 * for this page's lifetime (never storage), so a later CTM upgrade is never shadowed by a stale refusal. */
const _oacChoiceUnanswerable = new Map(); // 'machine/id' → the fingerprint that was refused
/** Remember that this ask's menu cannot be decided from here (called from both surfaces' decide legs). */
function ownerAskMarkNotDecidable(machine, id, fingerprint) {
  const key = _oacAskKey(machine, id);
  if (key) _oacChoiceUnanswerable.set(key, _oacText(fingerprint).trim());
}
/** Was this ask (this menu) refused here? A mark under a DIFFERENT fingerprint is a new menu — cleared. */
function ownerAskChoiceUnanswerable(ask) {
  const key = _oacAskKey(ask && ask.machine, ask && ask.id);
  if (!key || !_oacChoiceUnanswerable.has(key)) return false;
  if (_oacText(_oacChoiceUnanswerable.get(key)).trim() === _oacMenuFingerprint(ask)) return true;
  _oacChoiceUnanswerable.delete(key); // A NEW menu under the same ask key is answerable again
  return false;
}
/** Tests only: drop every mark (the mark is per-page module state, not per-render). */
function _resetOwnerAskChoiceUnanswerable() { _oacChoiceUnanswerable.clear(); }

/**
 * The whole decide request a pressed owner-ask button carries — the ONE reader both click
 * handlers use, so a field the renderer writes can never be read by only one surface. Every
 * string is trimmed ('' when the button does not carry it); `ttlSec` STAYS a string (each caller numbers it,
 * exactly as today) and `always` is the boolean the `-always="1"` marker means. Pure: reads attributes only.
 * @param {{getAttribute(name:string):string|null}} button
 * @returns {{machine:string, id:string, decision:string, value:string, fingerprint:string, ttlSec:string, always:boolean}}
 */
function ownerAskButtonRequest(button) {
  const read = (name) => _oacText(button && typeof button.getAttribute === 'function' ? button.getAttribute(name) : '').trim();
  return {
    machine: read('data-owner-ask-machine'),
    id: read('data-owner-ask-id'),
    decision: read('data-owner-ask-decision'),
    value: read('data-owner-ask-value'),
    fingerprint: read('data-owner-ask-fingerprint'),
    ttlSec: read('data-owner-ask-ttl'),
    always: read('data-owner-ask-always') === '1',
  };
}

/** Does this ask carry at least one option the owner could actually post an answer with? */
function _oacHasOptionValue(ask) {
  const choice = ask && ask.choice && typeof ask.choice === 'object' ? ask.choice : null;
  const options = choice && Array.isArray(choice.options) ? choice.options : [];
  return options.some((option) => option && typeof option === 'object' && _oacText(option.value).trim() !== '');
}

/**
 * The card's one button renderer. `ariaDisabled`
 * emits `aria-disabled="true"` — NEVER the bare `disabled` attribute — so the control stays focusable,
 * keeps its click, and the card can explain itself (the caller puts a `data-owner-ask-reason` line in the
 * same `.owner-ask-item`). The parity test asserts it across every kind × reach × sessionOnPage.
 */
function _oaoAskButtonHtml(ask, action, label, ariaDisabled, esc, primary, extraAttrs) {
  const machine = _oacText(ask.machine).trim();
  const id = _oacText(ask && Array.isArray(ask.groupIds) && ask.groupIds.length > 1 ? ask.groupIds.join(',') : ask.id).trim();
  const derived = !!(ask && ask.derived === true);
  const attrs = action === 'open'
    // A DERIVED item (read off an older box's session row) has no server ask to dismiss, so its
    // Go-to-session button carries the session alone. Every other ask also carries the machine/id/menu
    // fingerprint the click posts as a `dismiss` — "Go to session" is how the owner says "seen it" —
    // plus its sessionId. A non-dismissible ask adds data-owner-ask-dismissible="0" too.
    ? ' data-owner-ask-open="' + esc(_oacOpenTarget(ask)) + '"'
      + (derived
        ? ''
        : ' data-owner-ask-machine="' + esc(machine) + '" data-owner-ask-id="' + esc(id) + '"'
          + ' data-owner-ask-fingerprint="' + esc(_oacMenuFingerprint(ask)) + '"'
          + ' data-owner-ask-session="' + esc(_oacText(ask.sessionId).trim()) + '"' + (ask.dismissible === false ? ' data-owner-ask-dismissible="0"' : ''))
    : ' data-owner-ask-decision="' + esc(action) + '"'
      + ' data-owner-ask-machine="' + esc(machine) + '"'
      + ' data-owner-ask-id="' + esc(id) + '"';
  // The affirmative answer of an item is the primary action of its row.
  return '<button type="button" class="owner-ask-action' + (primary ? ' owner-ask-action-primary' : '') + '"'
    + attrs + _oacText(extraAttrs) + (ariaDisabled ? ' aria-disabled="true"' : '')
    + '>' + esc(label) + '</button>';
}

/**
 * One button per menu option, in menu order, BEFORE "Go to session" — the whole point of the
 * redesign is that a single-select terminal wait is answerable from the inbox without a trip to the tab.
 *
 * The option list is the producer's bounded `choice` object (lib/owner-asks.js `ownerAskChoiceFromMenu`:
 * ≤ 9 options, value ≤ 40, label ≤ 80) so this renderer never has to truncate: an unusable menu never
 * reaches a browser as `choose` at all. On a NON-live machine the buttons come out
 * `aria-disabled="true"` (never `disabled`) — the menu was read off a box the hub cannot reach and may
 * have moved — and the caller adds the matching reason line. The value+fingerprint the click carries are
 * what the decide route re-verifies against the live menu (`choice_stale` / `choice_option_not_found`).
 */
function _oaoChoiceButtonsHtml(ask, nonLive, esc, gateRefused) {
  const choice = ask && ask.choice && typeof ask.choice === 'object' ? ask.choice : null;
  const options = choice && Array.isArray(choice.options) ? choice.options : [];
  const out = [];
  for (let index = 0; index < options.length; index += 1) {
    const option = options[index];
    if (!option || typeof option !== 'object') continue;
    const value = _oacText(option.value);
    if (!value) continue;
    const extra = ' data-owner-ask-value="' + esc(value) + '"'
      + ' data-owner-ask-fingerprint="' + esc(_oacText(choice.fingerprint)) + '"'
      + (gateRefused ? ' title="' + esc(_oacGateText) + '"' : '');
    out.push(_oaoAskButtonHtml(ask, 'choose', (index + 1) + '. ' + _oacText(option.label), nonLive, esc, false, extra));
  }
  return out;
}

/**
 * The ONE Dismiss control every card kind carries.
 * It is a PER-BROWSER hide (public/js/core/owner-asks-hidden.js), so it needs no owner proof and is never
 * `aria-disabled`; the click hides first and posts `decision:'dismiss'` only when the ask is
 * server-dismissible. A non-dismissible row (`dismissible === false`) still gets it — its tooltip says the
 * ask stays open elsewhere — and a derived/external item carries the flag so the click skips the POST.
 * Class stays the shared `owner-ask-action` (a new `owner-ask-*` class would fail the phone's
 * class-coverage guard, tests/phone-owner-ask-cards.test.js).
 */
function _oaoDismissHtml(ask, esc) {
  const escape = typeof esc === 'function' ? esc : _oacEsc;
  const machine = _oacText(ask && ask.machine).trim();
  const id = _oacText(ask && Array.isArray(ask.groupIds) && ask.groupIds.length > 1 ? ask.groupIds.join(',') : ask && ask.id).trim();
  const nonDismissible = ask && ask.dismissible === false;
  // A QUESTION's Dismiss IS delivered to the asking session, so its tooltip says so
  // rather than promising a per-browser hide. '' (a realm without the module) keeps the sentence below.
  const questionTitle = ask && ask.kind === 'question' ? _oacQuestionDismissTitle() : '';
  const title = questionTitle || (nonDismissible
    ? 'Hides the card on this browser — the ask stays open on the machine that owns it.'
    : 'Hides the card on this browser.');
  // A `question:` ask's hide key is machine-free and its
  // fingerprint half is the ask's `evidenceKey` ('' when the producing build omits it) — the SAME key
  // `owner-asks-hidden.js`'s `_oahAskFingerprint`/`isHidden` builds, so a machine re-registration (a new
  // instance id) cannot un-hide the card. Every other kind keeps `fingerprint || choice-menu fingerprint`.
  const fingerprint = (ask && _oacText(ask.id).trim().startsWith('question:'))
    ? _oacText(ask.evidenceKey).trim()
    : (_oacText(ask && ask.fingerprint).trim() || _oacMenuFingerprint(ask));
  return '<button type="button" class="owner-ask-action" data-owner-ask-hide="1"'
    + ' data-owner-ask-machine="' + escape(machine) + '" data-owner-ask-id="' + escape(id) + '"'
    + ' data-owner-ask-fingerprint="' + escape(fingerprint) + '"'
    + (nonDismissible ? ' data-owner-ask-dismissible="0"' : '')
    + (ask && ask.external === true ? ' data-owner-ask-external="1"' : '')
    + (ask && ask.derived === true ? ' data-owner-ask-derived="1"' : '')
    + ' title="' + escape(title) + '">Dismiss</button>';
}

/* The card the owner can ACT
 * on — never a control blacked out by reach, never a dead control left unexplained. Moved out of the inbox
 * (at its 1500-line cap) and read back through its `_ownerAskSplitFn`. */

/** An ask's actions, normalized (`['open']` when none named) — the inbox's `_askActions` plus the
 *  `reply` (a `question` is answered by TYPING into its own session, never a decide). A DERIVED item
 *  cannot be decided from a hub (409 derived_not_decidable), so it offers Open only. */
function _oaoAskActions(ask) {
  const actions = ask && Array.isArray(ask.actions) ? ask.actions : [];
  const derived = !!(ask && ask.derived === true);
  const known = ['allow', 'deny', 'choose', 'open', 'reply'];
  const out = actions.map((value) => _oacText(value).trim())
    .filter((name) => known.includes(name) && !(derived && name !== 'open'))
    .filter((name, index, all) => all.indexOf(name) === index);
  return out.length ? out : ['open'];
}

// The reason an empty Send gives, and the sentence the reply row carries.
const OWNER_ASK_REPLY_REASON_EMPTY = 'type an answer first';
const OWNER_ASK_REPLY_HINT = (session) => 'Sends your answer into ' + session + '; it closes the question when it reads it.';

/** The reply row —
 *  the field and "Send to <sessionLabel>". An unusable control carries `aria-disabled` (never `disabled`)
 *  plus, when it has something to say, a reason line: "<machine> is offline — open the session when it's
 *  back" on `offline` (queue-send rides the HTTP leg, so `live` AND `link_down` stay enabled), or
 *  the helper's plain reason after a failure (text kept). An EMPTY draft no longer draws a line of its own:
 *  the disabled Send already says it cannot be sent, and tapping it still explains itself through the
 *  controller's toast.
 *
 *  The field keeps `.owner-ask-detail` (that class is the row's own block display on both surfaces, and
 *  the desktop/phone prose rules reach it), but it is styled as an INPUT by the surfaces themselves, keyed
 *  on `[data-owner-ask-reply-input]` — the phone (public/m/app.css `.owner-ask-phone …`) and the desktop
 *  popover (public/js/core/owner-asks-inbox-style.js). Its `placeholder` is the one thing only this module
 * can supply: without it the empty field is a bare box the owner cannot identify (phone report). */
function ownerAskReplyHtml(ask, reach, esc, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const escape = typeof esc === 'function' ? esc : _oacEsc;
  const key = _oacAskKey(ask && ask.machine, ask && ask.id);
  const session = _oacAskSessionNameOf(ask, opts) || _oacDefaultSessionName;
  const state = typeof opts.replyState === 'function' ? (opts.replyState(key) || {}) : {};
  const machine = _oacText(ask && ask.machineName).trim() || (typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel.nameOf(ask, CTMMachineLabel.ANOTHER) : 'the machine');
  const draft = _oacText(state.text);
  // An answer already DELIVERED into the session is on the ask's own row (`answerText`),
  // so a FRESH render (a reload, a repaint, the other surface) shows "Sent to <session>: <answer>" from the
  // READ alone — no client memory required. The local `sent`/`answer` state covers the one gap between the
  // send returning and the next read. The row stays `open`; only the asker's close takes the card away.
  const deliveredAnswer = _oacText(ask && ask.answerText).trim() || _oacText(state.answer).trim();
  if (state.sent === true || deliveredAnswer) {
    return '<div class="owner-ask-detail" data-owner-ask-reply-sent="1">'
      + escape('Sent to ' + session + (deliveredAnswer ? ': ' + deliveredAnswer : '')) + '</div>';
  }
  const empty = _oacText(draft).trim() === '';
  const inflight = state.inflight === true;
  // A converted EM dialog brings its OWN options, so the row
  // offers one button per option, in the dialog's order — a tap sends that label through the SAME send the
  // typed Reply uses. Same `.owner-ask-action(s)` classes the choice-kind answer buttons use (no new CSS);
  // `aria-disabled` (NEVER `disabled`) while the row is offline or a send is in flight. On a question CARD
  // the same buttons are emitted by `ownerAskItemHtml` right under the title, so this row is asked to omit
  // them there (`opts.omitOptions`) and stays focused on the field + Send.
  const optionButtons = opts.omitOptions ? [] : (Array.isArray(ask && ask.options) ? ask.options : [])
    .map((label) => _oacText(label).trim())
    .filter((label) => label !== '')
    .map((label) => '<button type="button" class="owner-ask-action" data-owner-ask-reply-option="' + escape(label)
      + '" data-owner-ask-reply-send="' + escape(key) + '"'
      + (reach === 'offline' || inflight ? ' aria-disabled="true"' : '')
      + '>' + escape(label) + '</button>');
  // The empty-draft "type an answer first" line and the "Sends your answer into …" hint are
  // both gone — Send is already `aria-disabled` on an empty draft, and its label now names the destination.
  // Only a real failure or an `offline` row still explains itself.
  const reason = _oacText(state.error).trim() || (reach === 'offline'
    ? machine + " is offline — open the session when it's back" : '');
  // The row carries its reach as a marker, so `onInput` can keep an `offline` Send disabled
  // IN PLACE without a re-render (which would drop the field's focus).
  return '<div class="owner-ask-detail" data-owner-ask-reply="' + escape(key) + '"'
    + (reach === 'offline' ? ' data-owner-ask-reply-offline="1"' : '') + '>'
    + '<input type="text" class="owner-ask-detail" data-owner-ask-reply-input="' + escape(key) + '"'
    + ' placeholder="Type your answer…" aria-label="Your answer" autocomplete="off"'
    + (draft ? ' value="' + escape(draft) + '"' : '') + '>'
    + '<button type="button" class="owner-ask-action" data-owner-ask-reply-send="' + escape(key) + '"'
    + (reach === 'offline' || empty || inflight ? ' aria-disabled="true"' : '') + '>Send to ' + escape(session) + '</button>'
    + (optionButtons.length
      ? '<div class="owner-ask-actions" data-owner-ask-reply-options="1">' + optionButtons.join('') + '</div>' : '')
    + '</div>'
    + (reason ? _oacReasonLine(reason, esc) : '');
}

/** This page's API token (from the page state the inbox already reads), its own no-op, and
 *  the REAL session row for `sessionId` when this page holds one — the same `_ctmState.sessions.get(id)`
 *  object the composer reads (public/index.html) — so queue-send sees the live row (its own status/meta)
 *  rather than a stub. Falls back to a synthetic `{id, meta:{machine, machineName}}` only when the page has
 *  no such row (a phone panel, or a session not yet in the snapshot). */
function _oaoPageToken() { return _oacText(globalThis && globalThis._ctmState && globalThis._ctmState.token); }
function _oaoNoop() {}
function _oacSessionRow(sessionId, machine, machineName) {
  const sessions = globalThis && globalThis._ctmState && globalThis._ctmState.sessions;
  const row = sessionId && sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : null;
  return row && typeof row === 'object' ? row : { id: sessionId, meta: { machine: machine, machineName: machineName } };
}

/** The reply SEND leg — ONE call into the existing hub→box queue-send client
 *  (public/js/queue-remote-send.js: `POST /api/sessions/:id/queue-send`, routed to the owning machine), never
 *  a second fetch. Resolves its verdict, or a plain refusal when the module is not loaded. Never throws. */
function ownerAskQueueSend(request) {
  const req = request && typeof request === 'object' ? request : {};
  /* global QueueRemoteSend */
  const helper = typeof QueueRemoteSend !== 'undefined' && QueueRemoteSend
    && typeof QueueRemoteSend.send === 'function' ? QueueRemoteSend : null;
  const sessionId = _oacText(req.sessionId).trim();
  if (!helper || !sessionId) {
    // REPORT: drawn as the row's reason line, so a missing helper is never silently ignored.
    return Promise.resolve({ delivered: false, outcome: 'not-sent', code: 'queue_send_unavailable', message: 'this page cannot send into a session yet' });
  }
  const ask = req.ask && typeof req.ask === 'object' ? req.ask : {};
  const machine = _oacText(req.machine).trim() || _oacText(ask.machine).trim();
  const machineName = _oacText(req.machineName).trim() || _oacText(ask.machineName).trim() || (typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel.nameOf(ask, CTMMachineLabel.ANOTHER) : 'the machine');
  const text = _oacText(req.text);
  // A QUESTION reply names the row it answers and this surface, so the box that RUNS the
  // session records the delivered answer on it. `ownerAsk` is absent for a non-question ask (unchanged body).
  const askRowId = _oacAskRowId(ask);
  // A QUESTION's answer carries a STABLE txnId — the same question+text from any surface at any
  // time mints the same key, so the hub dedupes the repeat instead of pasting it twice (queue-remote-send.js
  // honors input.txnId). A non-question send keeps its own per-Send mint: the body is byte-identical then.
  const txnId = askRowId && typeof _oacAnswerTxnId === 'function' ? _oacText(_oacAnswerTxnId(askRowId, text)).trim() : '';
  // A 409 question_settled carries the row's own answer_text, which the verdict's own shape drops
  // (`_verdict('unknown', json.code …)`) — read it off the raw 409 body the helper hands `onState`, so the
  // card can show "Answered: <text>" instead of an error.
  let settledAnswer = '';
  return Promise.resolve(helper.send({
    sessionId: sessionId, session: _oacSessionRow(sessionId, machine, machineName),
    token: _oacText(req.token).trim() || _oaoPageToken(), text: text,
    ownerAsk: askRowId ? { id: askRowId, via: 'desktop' } : null,
    item: { id: 'owner-ask-reply:' + sessionId + ':' + _oacAskKey(ask.machine, ask.id), text: text, images: [] },
    images: [], fetchImpl: req.fetchImpl, now: req.now, render: _oaoNoop,
    txnId: txnId || undefined,
    onState: (name, detail) => {
      if (name === 'unknown' && detail && detail.code === 'question_settled') {
        settledAnswer = _oacText(detail.answerText).trim() || _oacText(detail.answer).trim();
      }
    },
  })).then((verdict) => (verdict && verdict.code === 'question_settled' && verdict.delivered !== true
    // The row was already settled elsewhere — nothing was posted now, so `delivered` stays false and
    // `settled` carries the server's own answerText to the controller (which then draws the answered state).
    ? Object.assign({}, verdict, { settled: true, answer: settledAnswer, message: '' })
    : verdict)).catch((error) => {
    // REPORT: resolve a plain reason instead of rejecting — the caller renders it and keeps the text.
    return { delivered: false, outcome: 'not-sent', code: 'send_failed', message: _oacText(error && error.message) || 'the send failed' };
  });
}

/** The sentence the ITEM already carries for this control — the offline line, the moved-menu
 *  line — read off the DOM so the toast repeats the row's own words rather than a second copy that could
 *  drift. Guarded: a harness without `closest`/`querySelector` gets '' (the caller then falls back). */
function _oacReasonLineFor(button) {
  if (!button || typeof button.closest !== 'function') return '';
  const item = button.closest('[data-owner-ask-item]');
  const line = item && typeof item.querySelector === 'function' ? item.querySelector('[data-owner-ask-reason="1"]') : null;
  return _oacText(line && line.textContent).trim();
}

/** After a keystroke, keep Send in line with the
 *  trimmed draft WITHOUT re-rendering the row (a re-render would drop the field's focus). Send is
 *  `aria-disabled` when the draft is empty OR the row is `offline` (read off the row's own
 *  `data-owner-ask-reply-offline` marker). The visible "type an answer first" line is gone — the disabled
 *  Send already says an empty draft cannot be sent. Every DOM call is guarded (a vm harness may lack any). */
function _oacSyncReplyDraft(row, draft) {
  const offline = _oacText(typeof row.getAttribute === 'function' ? row.getAttribute('data-owner-ask-reply-offline') : '').trim() === '1';
  const empty = _oacText(draft).trim() === '';
  const send = typeof row.querySelector === 'function' ? row.querySelector('[data-owner-ask-reply-send]') : null;
  if (send && typeof send.setAttribute === 'function') {
    if (offline || empty) send.setAttribute('aria-disabled', 'true');
    else if (typeof send.removeAttribute === 'function') send.removeAttribute('aria-disabled');
  }
}

/** The reply row's controller — the draft, the sent flag and the last failure per
 *  row — plus `onInput` (the field) and `handleClick` (Send, and an inert "Go to session", which toasts its
 *  reason instead of navigating). It owns no DOM: `render()` re-draws from the mount, `notifyOutcome` is the
 *  inbox's toast helper, `queueSend` is injectable. Never posts a question to `/api/owner-asks/decide`. */
function ownerAskReplyController(deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const state = new Map();  // `machine/id` → {text, sent, error}
  const getAsk = typeof d.getAsk === 'function' ? d.getAsk : () => null;
  const render = typeof d.render === 'function' ? d.render : _oaoNoop;
  const notify = typeof d.notifyOutcome === 'function' ? d.notifyOutcome : _oaoNoop;
  const queueSend = typeof d.queueSend === 'function' ? d.queueSend : ownerAskQueueSend;
  const tokenOf = typeof d.token === 'function' ? d.token : _oaoPageToken;
  // The mount's linger hook — told the moment THIS page answers a question, so the card can
  // outlive the frame that drops it. Optional: a caller that passes none keeps the earlier behaviour.
  const onAnswered = typeof d.onAnswered === 'function' ? d.onAnswered : null;
  // An `aria-disabled` control explains itself through the inbox's own toast helper.
  const toast = (ask, text) => notify(ask, { text: text, type: 'info' }, { kind: 'inert' });

  /** The field's `input` listener — the draft survives a re-render, and the row itself updates IN PLACE
   *  (a re-render here would drop the field's focus). True when it handled the event. */
  function onInput(event) {
    const target = event && event.target;
    if (!target || typeof target.getAttribute !== 'function') return false;
    const key = _oacText(target.getAttribute('data-owner-ask-reply-input')).trim();
    if (!key) return false;
    const draft = _oacText(target.value);
    state.set(key, Object.assign({}, state.get(key) || {}, { text: draft, error: '' }));
    // Send and the "type an answer first" line follow the draft now, not on the next tick.
    if (typeof target.closest === 'function') {
      const row = target.closest('[data-owner-ask-reply]');
      if (row) _oacSyncReplyDraft(row, draft);
    }
    return true;
  }

  async function sendReply(button) {
    const key = _oacText(button.getAttribute('data-owner-ask-reply-send')).trim();
    const ask = key ? getAsk(key) : null;
    if (!ask) return;
    const current = state.get(key) || {};
    // An OPTION button carries the dialog's own label; the Send button falls back to the draft.
    const option = _oacText(button.getAttribute('data-owner-ask-reply-option')).trim();
    // The row is mid-send: the button is `aria-disabled` and a second tap is a no-op, never a second post.
    if (current.inflight === true) return;
    // The question is ALREADY answered (recorded on the row, or sent from this page a moment ago)
    // — the tap posts nothing and toasts nothing; the card is already showing the answer.
    if (_oacAnswered(ask, current)) return;
    if (_oacText(button.getAttribute('aria-disabled')).trim() === 'true') {
      toast(ask, _oacText(current.error).trim() || (option ? _oacReasonLineFor(button) : '') || OWNER_ASK_REPLY_REASON_EMPTY);
      return;
    }
    const text = option || _oacText(current.text).trim();
    if (!text) return;
    // In flight, both the option buttons and Send go `aria-disabled` so a slow box cannot be
    // sent the same answer twice; a failed send clears the flag and keeps the owner's own draft.
    state.set(key, Object.assign({}, current, { inflight: true }));
    render();
    const verdict = await queueSend({ sessionId: _oacText(ask.sessionId).trim() || _oacOpenTarget(ask),
      text: text, ask: ask, token: tokenOf(), fetchImpl: d.fetchImpl, now: d.now });
    // On failure the text is KEPT and the helper's plain reason shown — never a bare code.
    // A SETTLED row drops the flag entirely (rather than storing `inflight: false`), so the state of a
    // row that never had options — and therefore never went in flight — is byte-identical to before.
    // A 409 question_settled is not a failure — the server's own answerText becomes the answer and the
    // row reads as settled, so no error line is drawn.
    const settled = !!(verdict && (verdict.settled === true || verdict.code === 'question_settled'));
    const landed = verdict && (verdict.delivered === true || settled);
    const answerText = settled
      ? (_oacText(verdict.answer).trim() || _oacText(ask.answerText).trim() || text) : text;
    state.set(key, landed
      ? Object.assign({ text: '', sent: true, answer: answerText, error: '' }, settled ? { settled: true } : {})
      : { text: option ? _oacText(current.text) : text, sent: false,
        error: _oacText(verdict && (verdict.message || verdict.code)).trim() || 'the send failed' });
    // This page just answered the question — start the linger before the repaint, so a frame that
    // drops it right away still shows the answered card for its window.
    if (landed && ask.kind === 'question' && typeof onAnswered === 'function') onAnswered(key, answerText);
    render();
  }

  /** The panel's click hook: Send, and the reason toast of an inert "Go to session". True if handled. */
  function handleClick(event) {
    const target = event && event.target;
    if (!target || typeof target.closest !== 'function') return false;
    const send = target.closest('[data-owner-ask-reply-send]');
    if (send) {
      // REPORT: a queueSend that THROWS (rather than resolving a refusal) is still shown to the owner
      // — the row keeps its text and takes the failure as its reason line — instead of vanishing as a no-op.
      sendReply(send).catch((error) => {
        const key = _oacText(send.getAttribute('data-owner-ask-reply-send')).trim();
        const current = state.get(key) || {};
        state.set(key, { text: _oacText(current.text), sent: false,
          error: _oacText(error && error.message).trim() || 'the send failed' });
        render();
      });
      return true;
    }
    const openButton = target.closest('[data-owner-ask-open]');
    if (!openButton || _oacText(openButton.getAttribute('aria-disabled')).trim() !== 'true') return false;
    const machine = _oacText(openButton.getAttribute('data-owner-ask-machine')).trim();
    const id = _oacText(openButton.getAttribute('data-owner-ask-id')).trim();
    const ask = (machine && id ? getAsk(machine + '/' + id) : null)
      || { sessionId: _oacText(openButton.getAttribute('data-owner-ask-open')).trim(), machine: machine };
    toast(ask, _oacOpenState(ask, d.sessionOnPage, d).reason || "that session isn't listed on this page yet");
    return true;
  }

  return { rowState: (key) => state.get(key) || null, onInput: onInput, handleClick: handleClick };
}

/** ONE `.owner-ask-item`, moved out of the inbox's
 *  `_askHtml`. Keyed on the section's REACH (not a bare `stale`); "Go to session" comes from
 *  `ownerAskOpenState` (an inert one is `aria-disabled` + a reason, never `disabled`); `reply` renders the
 *  field; the queued row reads the reach too. Every `aria-disabled="true"` control has a non-empty
 *  `data-owner-ask-reason` line inside the SAME item — the parity test asserts it for every kind × reach, except the
 *  empty-draft reply Send, which explains by toast on tap instead. */
function ownerAskItemHtml(ask, reach, esc, options, deps) {
  const opts = options && typeof options === 'object' ? options : {};
  const helpers = deps && typeof deps === 'object' ? deps : {};
  const kind = _oacText(ask.kind).trim();
  const name = _oacText(opts.machineName).trim();
  const nonLive = reach !== 'live';
  const queued = _oacQueuedEntryFor(ask, opts.queued, opts.queuedLocal);
  const acts = ask.external === true ? [] : _oaoAskActions(ask);
  // Allow/Deny stay live and queue off-live (the HTTP leg still works); `hint` is
  // their sub-label and their `title`.
  const queueable = nonLive && (acts.includes('allow') || acts.includes('deny'));
  const hint = queueable ? _oacQueuedDeliveryHint(name) : '';
  const titleAttr = hint ? ' title="' + esc(hint) + '"' : '';
  // This page took an owner-gate
  // refusal, so every decision button keeps the neutral line as its tooltip — but the buttons STAY
  // ENABLED (the click path claims the local proof and retries once). Dismiss and Go to session are never
  // disabled. The state clears on a later 2xx (the inbox re-renders without the flag).
  const gateRefused = opts.ownerGateRefused === true;
  // The ask's target id has no machine row here — no Allow, Deny + Dismiss only.
  const retired = ask && ask.targetRetired === true;
  const gateTitle = gateRefused ? ' title="' + esc(_oacGateText) + '"' : '';
  const decTitle = gateRefused ? gateTitle : titleAttr; // the gate's reason wins over the queue hint
  const reasons = [];
  const buttons = [];
  // An EXTERNAL item (`registerExternalAsks`) brings its own buttons — one per
  // `{key, label, primary?}` in its `actions`, decided by its own `run`, not by `/api/owner-asks/decide`.
  if (ask.external === true) {
    for (const a of (Array.isArray(ask.actions) ? ask.actions : [])) {
      buttons.push(_oaoAskButtonHtml(ask, _oacText(a && a.key), _oacText(a && a.label), nonLive, esc, a && a.primary === true, gateTitle));
    }
  } else if (kind !== 'permission' && kind !== 'machine_join') {
    if (acts.includes('allow') && !retired) {
      // An access ask's Allow is a CHOICE (`data-owner-ask-ttl` / `-always`); others keep one Allow.
      const choices = _oacAllowChoices(ask);
      if (choices) {
        for (let i = 0; i < choices.length; i += 1) {
          const extra = ' data-owner-ask-ttl="' + esc(choices[i].ttlSec === null ? '' : String(choices[i].ttlSec)) + '"'
            + (choices[i].always ? ' data-owner-ask-always="1"' : '') + decTitle;
          buttons.push(_oaoAskButtonHtml(ask, 'allow', choices[i].label, false, esc, i === 0, extra));
        }
      } else buttons.push(_oaoAskButtonHtml(ask, 'allow', 'Allow', false, esc, true, decTitle));
    }
    // Deny stays enabled too — it is queued and delivered with the same promise. A retired
    // target always offers Deny, even if the producer forgot the action.
    if (acts.includes('deny') || retired) buttons.push(_oaoAskButtonHtml(ask, 'deny', 'Deny', false, esc, false, decTitle));
    // The menu's own answers, before the trip-to-tab button — inert (with a reason) off-live.
    // A menu this page cannot post — no machine/id, no usable option, or a menu already
    // refused `not_decidable` here — draws NO answer buttons at all and says so; "Go to session" still goes.
    if (acts.includes('choose')) {
      const unanswerable = opts.unanswerable === true || ownerAskChoiceUnanswerable(ask)
        || !_oacText(ask.machine).trim() || !_oacText(ask.id).trim() || !_oacHasOptionValue(ask);
      if (unanswerable) reasons.push(OWNER_ASK_CHOICE_UNANSWERABLE_REASON);
      else {
        const menuButtons = _oaoChoiceButtonsHtml(ask, nonLive, esc, gateRefused);
        if (nonLive && menuButtons.length) reasons.push(OWNER_ASK_MENU_MOVED_REASON);
        for (const one of menuButtons) buttons.push(one);
      }
    }
    // "Go to session" depends on the PAGE, never on reach.
    if (acts.includes('open') && _oacOpenTarget(ask)) {
      const open = _oacOpenState(ask, opts.sessionOnPage, opts);
      if (!open.enabled) reasons.push(open.reason);
      buttons.push(_oaoAskButtonHtml(ask, 'open', 'Go to session', !open.enabled, esc, false, ''));
    }
  }
  // A PERMISSION ask is answered on the machine that OWNS it —
  // "Open on <machine>", "Check again" and (when a vnc host is known) "Screen Share" — never the generic
  // decide path, whose `allow`/`open` label would be a lie here. Its own module supplies the buttons and
  // its click leg; Dismiss below is the shared one.
  if (kind === 'permission') for (const one of _oacPermissionActions(ask, esc, opts)) buttons.push(one);
  // A `machine_join` ask is decided where the owner reads it — Approve (`allow`) / Deny (`deny`)
  // on the same `/api/owner-asks/decide` hook every other card uses; Dismiss below is the shared one.
  // Design rule: a gate refusal never disables a decision button; only a non-live ask does.
  if (kind === 'machine_join') for (const one of _oacMachineJoinActions(ask, esc, { nonLive: nonLive, decisionTitle: decTitle })) buttons.push(one);
  // Design rule: approval text is never ellipsized; as a command it is monospace, wrapped, scrollable.
  const detail = _oacText(ask.detail).trim();
  const detailClass = 'owner-ask-detail' + (kind === 'approval' ? ' owner-ask-detail-code' : '');
  // The op text is the FIRST REQUEST, never the scope — so an access card says both lines.
  const scope = _oacScopeLine(ask);
  const op = detail ? (scope ? 'first request: ' + detail : detail) : '';
  const nowMs = _oacTimeMs(opts.now);
  const recall = scope ? _oacRecallLine(ask, Number.isFinite(nowMs) ? nowMs : Date.now()) : '';
  const delivery = hint && !queued ? '<div class="owner-ask-detail" data-owner-ask-delivery="1">' + esc(hint) + '</div>' : '';
  // A queued entry left the hub with the card still open (refused / expired_undelivered / moot).
  const undelivered = !queued && opts.undelivered instanceof Set && opts.undelivered.has(_oacAskKey(ask.machine, ask.id))
    ? '<div class="owner-ask-detail" data-owner-ask-undelivered="1">' + esc(OWNER_ASK_UNDELIVERED_TEXT) + '</div>'
    : '';
  // The one line a retired-target card carries, in place of an Allow it cannot offer.
  const retiredLine = retired
    ? '<div class="owner-ask-detail" data-owner-ask-retired="1">' + esc(ACCESS_TARGET_RETIRED_TEXT) + '</div>'
    : '';
  // (design rule: the refused-decide line carries no pairing link): THIS card's own
  // decide was refused by the owner gate — say so right here, in the card, as one sentence (no link) with
  // its own Dismiss control (design rule: every warning is dismissable). A grant card's slot draws
  // its own copy (owner-ask-grant-card.js), so this line is for the ask card proper.
  const decideRefused = _oacDecideRefused(opts, ask) === true;
  const pairLine = decideRefused ? _oacDecideRefusalHtml(esc, _oacAskKey(ask.machine, ask.id)) : '';
  // A QUESTION card is title, then its answer
  // controls (option buttons, or the how_to_answer hint), then a CLOSED "Details" disclosure holding the
  // full context. The option buttons are lifted OUT of the reply row (which is asked to omit them) so they
  // sit directly under the ask; every other kind keeps the plain op/detail line it always had.
  const isQuestion = kind === 'question';
  const questionAnswer = isQuestion ? _oacQuestionAnswerHtml(ask, reach, esc, opts) : '';
  const machineJoinBlock = kind === 'machine_join' ? _oacMachineJoinBlock(ask, esc) : '';
  const detailBlock = isQuestion
    ? (detail
      ? '<details class="owner-ask-context" data-owner-ask-context="1"><summary>Details</summary>'
        + '<div class="owner-ask-detail" data-owner-ask-detail="1">' + esc(detail) + '</div></details>'
      : '')
    : (machineJoinBlock || (op ? '<div class="' + detailClass + '"' + (scope ? ' data-owner-ask-first-request="1"' : '') + '>' + esc(op) + '</div>' : ''));
  // A card this page already ANSWERED — the row's own `answerText`, this page's send, or the
  // visible linger (`opts.answered(key)`) — draws the delivered line, never a field. It is the same text a
  // row carrying `answerText` already draws, so the two surfaces agree on the same answered card.
  const itemKey = _oacAskKey(ask.machine, ask.id);
  const answeredNow = isQuestion
    ? (_oacText(typeof opts.answered === 'function' ? opts.answered(itemKey) : '').trim()
      || _oacAnswered(ask, typeof opts.replyState === 'function' ? (opts.replyState(itemKey) || {}) : {}))
    : '';
  const reply = !queued && acts.includes('reply')
    ? ownerAskReplyHtml(ask, reach, esc, Object.assign({}, opts, { omitOptions: isQuestion,
      replyState: answeredNow ? () => ({ sent: true, answer: answeredNow, text: '' }) : opts.replyState }))
    : '';
  const actions = queued
    ? _oacQueuedRowHtml(ask, queued, name, esc, reach) + _oaoDismissHtml(ask, esc)
    : '<div class="owner-ask-actions">' + buttons.join('') + _oaoDismissHtml(ask, esc) + '</div>';
  // A GRANT item owns a slot for the REAL
  // grant card, which public/js/core/owner-ask-grant-card.js mounts just above the actions row. The slot
  // carries only what the mount needs — the EM session and the grant id (`lib/owner-asks.js` keys a
  // grant ask as `ref.grantId`) — both escaped with the caller's own escaper. "Go to session" stays.
  const grantRef = ask.ref && typeof ask.ref === 'object' && !Array.isArray(ask.ref) ? ask.ref : {};
  const grantSlot = kind === 'grant'
    ? '<div data-owner-ask-grant-slot data-session="' + esc(_oacText(ask.sessionId)) + '" data-grant-id="' + esc(_oacText(grantRef.grantId)) + '"></div>'
    : '';
  // The prose reuses the card's line class (the phone class-coverage guard fails on a class
  // public/m/app.css has no rule for); the `data-owner-ask-*` hooks tell the lines apart.
  return '<div class="owner-ask-item" data-owner-ask-item="' + esc(_oacAskKey(ask.machine, ask.id)) + '"'
    + ' data-owner-ask-kind="' + esc(kind) + '" data-owner-ask-card="1">' // The ONE marker the count === cards invariant counts — every ask item is one card, and this file's own session cards (ownerAskSessionCardHtml) carry the same one
    + _oacMetaHtml(ask, opts, esc, { kindLabel: helpers.kindLabel, age: helpers.age })
    + '<div class="owner-ask-title">' + esc(_oacText(ask.title)) + '</div>'
    + (isQuestion
      ? questionAnswer + detailBlock
      : (scope ? '<div class="owner-ask-detail" data-owner-ask-scope="1">' + esc(scope) + '</div>' : '')
        + detailBlock
        + (recall ? '<div class="owner-ask-detail" data-owner-ask-recall="1">' + esc(recall) + '</div>' : ''))
    + reply + delivery + undelivered + retiredLine + pairLine + grantSlot + actions + _oacPermissionNote(ask, esc)
    + reasons.map((text) => _oacReasonLine(text, esc)).join('')
    + '</div>';
}

/** A question card's answer controls, directly under the title — one button per
 *  option label (the same `data-owner-ask-reply-option/-send` hooks the reply controller reads), or, when
 *  the question carries no options, a muted hint line naming the answer form (`howToAnswer`). '' when the
 *  card has neither. Escaped with the caller's own escaper.
 *
 *  Once the question is ANSWERED — `ask.answerText`, this page's own
 *  send, or a visible linger (`opts.answered(key)`) — every option button goes `aria-disabled="true"` with
 *  `data-owner-ask-answered="1"`, the option matching the answer gets `aria-pressed="true"`, and the card
 *  carries one "Answered: <text>" line. The controls stay in the DOM (they are never `disabled`), so the
 *  row still explains itself; the click handler refuses them. */
function _oacQuestionAnswerHtml(ask, reach, esc, opts) {
  const escape = typeof esc === 'function' ? esc : _oacEsc;
  const key = _oacAskKey(ask && ask.machine, ask && ask.id);
  const state = opts && typeof opts.replyState === 'function' ? (opts.replyState(key) || {}) : {};
  // A card kept past its frame by the linger carries its answer as text, with no reply state of its own.
  const relayed = opts && typeof opts.answered === 'function' ? _oacText(opts.answered(key)).trim() : '';
  const answered = relayed || _oacAnswered(ask, state);
  const answeredNorm = _oacNormText(answered);
  // `ownerAskAnsweredLine` builds "Answered: <text>" ('' for an empty answer); the local copy is the
  // lost-realm fallback, the same idiom `_oacDefaultSessionName` uses for a cross-file constant.
  const lineText = answered ? (typeof _oacAnsweredLineFn === 'function' ? _oacAnsweredLineFn(answered) : 'Answered: ' + answered) : '';
  const line = lineText ? '<div class="owner-ask-detail" data-owner-ask-answered-line="1">' + escape(lineText) + '</div>' : '';
  const options = (Array.isArray(ask && ask.options) ? ask.options : [])
    .map((label) => _oacText(label).trim())
    .filter((label) => label !== '');
  if (options.length) {
    const inflight = state.inflight === true;
    return '<div class="owner-ask-actions" data-owner-ask-reply-options="1">'
      + options.map((label) => '<button type="button" class="owner-ask-action" data-owner-ask-reply-option="' + escape(label)
        + '" data-owner-ask-reply-send="' + escape(key) + '"'
        + (reach === 'offline' || inflight || answered ? ' aria-disabled="true"' : '')
        + (answered ? ' data-owner-ask-answered="1"' : '')
        + (answered && _oacNormText(label) === answeredNorm ? ' aria-pressed="true"' : '')
        + '>' + escape(label) + '</button>').join('')
      + '</div>' + line;
  }
  if (line) return line;
  const how = _oacText(ask && ask.howToAnswer).trim();
  return how ? '<div class="owner-ask-hint" data-owner-ask-hint="1">' + escape(how) + '</div>' : '';
}

// --- An expanded details panel collapsed again right after the user opened it ---
//
// ROOT CAUSE: both mounts repaint by REPLACING the list's whole markup (`panel.innerHTML = rendered`,
// public/js/core/owner-asks-inbox.js; the phone's `element.innerHTML = view.html`, public/m/owner-asks.js),
// and the popover's own 3 s tick (`CtmOwnerAsks.sync()`, public/index.html) repaints whether or not the
// owner touched anything. A fresh subtree has `<details open=false>` and an empty reply field, so the open
// disclosure and the caret are thrown away a few seconds after the owner opens them. The strings are pure;
// the owner's own DOM state is not — so it is carried across the write, KEYED BY THE ASK (`machine/id`, the
// same key the row carries in `data-owner-ask-item`) so a frame that reorders or drops a card can never
// hand one card's open state to another. Capture immediately before the write, restore immediately after:
// nothing else runs in between, and nothing here reads the network or the store.
const OWNER_ASK_ITEM_SEL = '[data-owner-ask-item]';
const OWNER_ASK_CONTEXT_SEL = '[data-owner-ask-context]';
const OWNER_ASK_REPLY_INPUT_SEL = '[data-owner-ask-reply-input]';
// The grant slot ownerAskItemHtml emits (`[data-owner-ask-grant-slot]`), and the marker
// public/js/core/owner-ask-grant-card.js stamps once it has mounted the REAL card into it.
const OWNER_ASK_GRANT_SLOT_SEL = '[data-owner-ask-grant-slot]';
const OWNER_ASK_GRANT_MOUNTED_ATTR = 'data-owner-ask-grant-mounted';

/** The key a grant slot carries (`session|grantId`), or '' — the value the mount stamps on the node it
 *  drew, and the ONE key `ownerAskUiState`/`ownerAskRestoreUiState` carry a live slot node across a
 *  repaint by. */
function _oacGrantSlotKey(node) {
  if (!node || typeof node.getAttribute !== 'function') return '';
  const session = _oacText(node.getAttribute('data-session')).trim();
  const grantId = _oacText(node.getAttribute('data-grant-id')).trim();
  return session && grantId ? session + '|' + grantId : '';
}

/** The ask key (`machine/id`) of the card `node` sits in, or '' — the ONE key both halves agree on. */
function _oacItemKeyOf(node) {
  const item = node && typeof node.closest === 'function' ? node.closest(OWNER_ASK_ITEM_SEL) : null;
  return item && typeof item.getAttribute === 'function' ? _oacText(item.getAttribute('data-owner-ask-item')).trim() : '';
}

/** The key a reply INPUT carries, or '' — '' for a node that is not a reply field at all. */
function _oacReplyKeyOf(node) {
  if (!node || typeof node.getAttribute !== 'function') return '';
  return _oacText(node.getAttribute('data-owner-ask-reply-input')).trim();
}

/**
 * The owner's own state inside `root`, read JUST before its markup is replaced — the cards whose
 * "Details" disclosure is open, the reply drafts a surface is not already holding, and the caret the owner
 * left in a reply field. It also collects the MOUNTED grant slots by their live NODE, because the
 * popover/phone repaint compares `innerHTML !== rendered` and a mounted card makes that always true: without
 * carrying the node, every 3 s tick would destroy the card, redraw an empty slot and start a fresh read
 * (flicker), and an Approve whose nonce GET is in flight would lose its card and decision line.
 * Pure read; a root without `querySelectorAll` (a unit harness) yields the empty state, so a caller may
 * always call it.
 * @returns {{open: string[], drafts: Array<[string, string]>,
 *            grantSlots: Array<[string, object]>, focus: ?{key: string, start: ?number, end: ?number}}}
 */
function ownerAskUiState(root) {
  const state = { open: [], drafts: [], grantSlots: [], focus: null };
  if (!root || typeof root.querySelectorAll !== 'function') return state;
  for (const details of root.querySelectorAll(OWNER_ASK_CONTEXT_SEL)) {
    if (!details || details.open !== true) continue;
    const key = _oacItemKeyOf(details);
    if (key) state.open.push(key);
  }
  for (const input of root.querySelectorAll(OWNER_ASK_REPLY_INPUT_SEL)) {
    const key = _oacReplyKeyOf(input);
    const value = input && input.value == null ? '' : String(input.value);
    if (key && value) state.drafts.push([key, value]);
  }
  for (const slot of root.querySelectorAll(OWNER_ASK_GRANT_SLOT_SEL)) {
    if (!slot || typeof slot.getAttribute !== 'function') continue;
    if (_oacText(slot.getAttribute(OWNER_ASK_GRANT_MOUNTED_ATTR)) !== '1') continue;
    const key = _oacGrantSlotKey(slot);
    if (key) state.grantSlots.push([key, slot]);
  }
  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const active = doc && doc.activeElement ? doc.activeElement : null;
  if (active && typeof root.contains === 'function' && root.contains(active) && _oacReplyKeyOf(active)) {
    state.focus = {
      key: _oacReplyKeyOf(active),
      start: typeof active.selectionStart === 'number' ? active.selectionStart : null,
      end: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
    };
  }
  return state;
}

/**
 * Put that state back on the freshly written markup. A card the frame no longer draws simply has
 * nothing to match, and a row whose renderer already supplied a draft keeps its own text (this only fills
 * a field the repaint left empty, so the reply controller's own state always wins). A fresh
 * unmounted grant slot with a kept node's key is REPLACED by that node (`newSlot.replaceWith(oldSlot)`), so
 * the mounted card — with the delegated `bindGrantCards` click listener still on its slot, its in-flight
 * nonce and its decision line — survives the write; the caller mounts AFTER this, and the mount skips a
 * stamped slot, so only a genuinely new slot reads. Focus is restored ONLY when the owner's caret was inside
 * this list to begin with — a refresh never pulls focus off the terminal. Cheap: no timers, no reads, one
 * pass over the list's own few nodes.
 */
function ownerAskRestoreUiState(root, state) {
  if (!root || !state || typeof root.querySelectorAll !== 'function') return;
  for (const key of Array.isArray(state.open) ? state.open : []) {
    for (const node of root.querySelectorAll(OWNER_ASK_CONTEXT_SEL)) {
      if (_oacItemKeyOf(node) === key) node.open = true;
    }
  }
  for (const draft of Array.isArray(state.drafts) ? state.drafts : []) {
    const key = _oacText(draft && draft[0]).trim();
    const value = draft && draft[1] == null ? '' : String(draft[1]);
    if (!key || !value) continue;
    for (const input of root.querySelectorAll(OWNER_ASK_REPLY_INPUT_SEL)) {
      if (_oacReplyKeyOf(input) !== key) continue;
      if (input.value == null || String(input.value) === '') input.value = value;
    }
  }
  for (const pair of Array.isArray(state.grantSlots) ? state.grantSlots : []) {
    const key = _oacText(pair && pair[0]).trim();
    const kept = pair ? pair[1] : null;
    if (!key || !kept || typeof kept.replaceWith !== 'function') continue;
    for (const fresh of root.querySelectorAll(OWNER_ASK_GRANT_SLOT_SEL)) {
      if (_oacGrantSlotKey(fresh) !== key) continue;
      // A slot the mount already stamped is newer than `kept`: leave it (and its card) alone.
      if (_oacText(fresh.getAttribute(OWNER_ASK_GRANT_MOUNTED_ATTR)) === '1') break;
      try {
        fresh.replaceWith(kept);
      } catch {
        /* expected: a node moved off the document by a mid-write teardown keeps its fresh slot — the next
           paint re-reads and mounts it; a throw here must never abort the rest of the restore */
      }
      break;
    }
  }
  const focus = state.focus;
  if (!focus || !focus.key) return;
  for (const input of root.querySelectorAll(OWNER_ASK_REPLY_INPUT_SEL)) {
    if (_oacReplyKeyOf(input) !== focus.key) continue;
    if (typeof input.focus === 'function') input.focus();
    if (typeof input.setSelectionRange === 'function' && typeof focus.start === 'number') {
      try {
        input.setSelectionRange(focus.start, typeof focus.end === 'number' ? focus.end : focus.start);
      } catch {
        /* expected: a field that refuses a caret range (a non-text input) keeps the caret focus() put there */
      }
    }
    break;
  }
}

/* ------------------------------------------------------------------------------------------------
 * the "waiting for
 * you" SESSION cards — one per unit `ownerAskUnit` counts that no ask item showed. `ownerAskUnit` counts a
 * needs-you session the payload lists NO ask for as ONE ask (the terminal's own CLI approval CTM never
 * turns into an ask item; or a Dismissed/decided ask whose session still waits), but the list drew only
 * ask items — so a phone could read "1 ask" over nothing. Draws that card too, and the invariant is
 * count([data-owner-ask-card]) === ownerAskUnit(...).total. These live HERE, not in owner-asks-inbox.js
 * (at its 1500-line cap), and this card module is already loaded by both shells (desktop + phone) and
 * named in both shell registries, so the phone and the desktop sidebar share the SAME card.
 * ---------------------------------------------------------------------------------------------- */

/** The raw ask items of a merged payload — a copy of owner-asks-inbox.js's `_askList` (a classic script
 *  cannot read another script's private through `globalThis`, and node has no cross-module scope). */
function _oacAskList(merged) {
  if (!merged || typeof merged !== 'object') return [];
  const asks = Array.isArray(merged.asks) ? merged.asks : [];
  return asks.filter((ask) => ask && typeof ask === 'object');
}

/** EVERY session id an ask item speaks for — mirrors owner-asks-inbox.js's `_askSessionIds` (its own
 *  `sessionId`, plus the caller/opener an access ask carries in `ref` instead), so the sessions this card
 *  de-dupes against are the SAME ids `ownerAskUnit` counts with. */
function _oacAskSessionIds(ask) {
  const ref = ask && ask.ref && typeof ask.ref === 'object' ? ask.ref : {};
  const ids = [];
  for (const candidate of [ask && ask.sessionId, ref.callerSessionId, ref.openSessionId]) {
    const sessionId = _oacText(candidate).trim();
    if (sessionId && !ids.includes(sessionId)) ids.push(sessionId);
  }
  return ids;
}

/** The id a needs-you row names — a bare id string, or a row/card object carrying `id`. '' when it names
 *  none (such a row is not a countable unit and draws no card). */
function _oacRowId(row) {
  return _oacText(row && typeof row === 'object' ? row.id : row).trim();
}

/** A needs-you row's display title — its own (`title`/`name`/`label`), else its id, so a row that named
 *  no title still labels its card rather than showing a blank line. */
function _oacRowTitle(row, id) {
  const title = row && typeof row === 'object'
    ? _oacText(row.title || row.name || row.label).trim()
    : '';
  return title || id;
}

/** A needs-you row's MACHINE name — the box the caller drew it on. Session cards carry it under `meta`
 *  (`meta.machineName`), a normalized row under `machineName`; a row that named neither uses the machine
 *  id, and a row that named nothing is ''. */
function _oacRowMachineName(row) {
  if (!row || typeof row !== 'object') return '';
  const meta = row.meta && typeof row.meta === 'object' ? row.meta : {};
  const named = { machineName: meta.machineName || meta.machine_name || row.machineName || row.machine_name, instanceId: row.machine || meta.machine };
  const lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
  return _oacText(lib ? lib.nameOf(named, '') : named.machineName).trim();
}

/**
 * The needs-you session IDS the ask list lists NO ask item for — exactly the units
 * `ownerAskUnit` counts as its `extra`, in caller order (never de-duped, so a caller that drew the same
 * row twice counts twice and this names it twice). Read through the SAME coverage set `ownerAskUnit`
 * builds (the raw ask list × `_oacAskSessionIds`), so the cards these feed can never disagree with the
 * count. Pure (the signature: `-> string[]`).
 * @param {object} merged the merged ask payload
 * @param {Array<string|object>} needsYouSessions the rows the caller drew (id string, or `{id, title, meta}`)
 * @returns {string[]}
 */
function ownerAskUncoveredSessionIds(merged, needsYouSessions) {
  const withAsk = new Set();
  for (const ask of _oacAskList(merged)) for (const sessionId of _oacAskSessionIds(ask)) withAsk.add(sessionId);
  // Keep only the rows that are the OWNER's work (a lane's / worker's wait belongs to its EM /
  // lead), then subtract ask coverage — the exact set `ownerAskUnit` counts, so count === cards.
  const ownerRows = typeof _oacWaitingRows === 'function'
    ? _oacWaitingRows(needsYouSessions)
    : (Array.isArray(needsYouSessions) ? needsYouSessions : []);
  const out = [];
  for (const row of ownerRows) {
    const id = _oacRowId(row);
    if (id && !withAsk.has(id)) out.push(id);
  }
  return out;
}

/**
 * The pill's label, pure — the ONE unit's two
 * parts named ("1 ask · 1 waiting"). `waiting === 0` keeps today's single-noun "N ask(s)" (so a pill
 * whose unit has only asks is byte-identical with the old one); `asks === 0` reads "N waiting";
 * otherwise the two are joined with " · ". `aria` spells the mix out ("1 ask and 1 session waiting for
 * you"). An explicit `opts.countNoun` keeps today's single-noun label — `{ text, aria: '' }` — so a
 * caller that named its own word renders exactly as it did before.
 * @param {{total?:number, asks?:number, waiting?:number}} unit
 * @param {{countNoun?:string}} [opts]
 * @returns {{text:string, aria:string}}
 */
function ownerAskPillLabel(unit, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const u = unit && typeof unit === 'object' ? unit : {};
  const num = (value) => Math.max(0, Math.floor(Number(value) || 0));
  const total = num(u.total);
  const noun = _oacText(options.countNoun).trim();
  if (noun) return { text: total + ' ' + noun + (total === 1 ? '' : 's'), aria: '' };
  const asks = num(u.asks);
  const waiting = num(u.waiting);
  const plural = (n) => (n === 1 ? '' : 's');
  if (waiting === 0) { const n = asks || total; return { text: n + ' ask' + plural(n), aria: n + ' ask' + plural(n) + ' for you' }; }
  if (asks === 0) { const n = waiting || total; return { text: n + ' waiting', aria: n + ' session' + plural(n) + ' waiting for you' }; }
  return {
    text: asks + ' ask' + plural(asks) + ' · ' + waiting + ' waiting',
    aria: asks + ' ask' + plural(asks) + ' and ' + waiting + ' session' + plural(waiting) + ' waiting for you',
  };
}

/**
 * ONE "waiting on you" session card — the session's title, WHAT the owner
 * must do and WHY (`ownerWaitingVerdict`, so the card never says a bare waiting sentence), its box,
 * and an "Open session" button. It carries the ONE `data-owner-ask-card="1"` marker every ask item
 * carries, and its button is `[data-open-session]`, which app.js's body click handler already
 * opens. `escHtml` is the caller's escaper; absent, the module's own `_oacEsc`.
 * @param {{id:string, title:string, machineName:string, program?:object, wait?:object, waitingReason?:string,
 *          statusReason?:string, worker?:boolean}} session a row from `ownerAskUncoveredSessionIds`
 * @param {function} [escHtml]
 * @returns {string}
 */
function ownerAskSessionCardHtml(session, escHtml) {
  const esc = typeof escHtml === 'function' ? escHtml : _oacEsc;
  const id = _oacText(session && session.id).trim();
  const verdict = typeof _oacWaitingVerdict === 'function' ? _oacWaitingVerdict(session) : null;
  const action = (verdict && verdict.action) || "Open it: CTM can't tell what it needs";
  const why = (verdict && verdict.why) || 'reason: unknown';
  const meta = [session && session.title, action + ' — ' + why, session && session.machineName]
    .map((part) => _oacText(part).trim()).filter((part) => part !== '').join(' · ');
  return '<div class="owner-ask-card owner-ask-session-card" data-owner-ask-card="1"'
    + ' data-owner-ask-session="' + esc(id) + '">'
    + esc(meta)
    + ' <button type="button" class="owner-ask-action" data-open-session="' + esc(id) + '">Open session</button>'
    + '</div>';
}

/**
 * Every session card the list appends — one per uncovered needs-you row. '' when the
 * payload covers every drawn session, so a caller with no needs-you rows renders byte-identically to
 * before. `options.needsYouSessions` are the rows the surface itself drew (`ownerAskUnit`'s second arg).
 * @param {object} merged
 * @param {object} [options]
 * @param {function} [escHtml]
 * @returns {string}
 */
function ownerAskSessionCardsHtml(merged, options, escHtml) {
  const opts = options || {};
  const rows = Array.isArray(opts.needsYouSessions) ? opts.needsYouSessions : [];
  const rowById = new Map();
  for (const row of rows) {
    const id = _oacRowId(row);
    if (id && !rowById.has(id)) rowById.set(id, row); // first row wins, so a duplicate id still labels the same way
  }
  const ids = ownerAskUncoveredSessionIds(merged, rows);
  const cards = ids
    .map((id) => {
      const row = rowById.get(id) || {};
      // Carry the row's own `program` / `wait` / `waitingReason` / `statusReason` / worker marker through
      // to the card so `ownerWaitingVerdict` can name the action and why: the verdict is computed
      // on the card's row, never re-derived here.
      const card = Object.assign({}, row, { id: id, title: _oacRowTitle(row, id), machineName: _oacRowMachineName(row) });
      return ownerAskSessionCardHtml(card, escHtml);
    })
    .join('');
  if (!cards) return ''; // no uncovered session: byte-identical to before (no heading either)
  // The section head that names what the session cards below are — "Waiting on
  // you (M)", M the count the pill's `waiting` part shows. It reuses `.owner-ask-machine` (the ONE
  // existing section-head class both stylesheets already style) and carries its own `data-` hook, so no
  // new class — and no new CSS — is needed.
  return '<div class="owner-ask-machine" data-owner-ask-waiting-heading>'
    + 'Waiting on you (' + ids.length + ')</div>' + cards;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    ownerAskItemHtml, ownerAskReplyHtml, ownerAskReplyController, ownerAskQueueSend,
    ownerAskUiState, ownerAskRestoreUiState, ownerAskMachineOfSession,
    // The "waiting for you" session cards — one per unit `ownerAskUnit` counts.
    ownerAskUncoveredSessionIds, ownerAskSessionCardHtml, ownerAskSessionCardsHtml,
    // The pill's two-part label (asks + waiting sessions).
    ownerAskPillLabel,
    _oaoAskActions, _oaoAskButtonHtml, _oaoChoiceButtonsHtml, _oaoDismissHtml,
    _oacMachineJoinActions, _oacMachineJoinBlock,
    // The one request reader, the gate's sentence, and the mark.
    ownerAskButtonRequest, ownerAskMarkNotDecidable, ownerAskChoiceUnanswerable, _resetOwnerAskChoiceUnanswerable,
    OWNER_ASK_REPLY_REASON_EMPTY, OWNER_ASK_REPLY_HINT,
    OWNER_ASK_MENU_MOVED_REASON, OWNER_ASK_CHOICE_UNANSWERABLE_REASON, OWNER_ASK_UNDELIVERED_TEXT,
    // The retired-target sentence, read back by the tests.
    ACCESS_TARGET_RETIRED_TEXT,
  };
}
