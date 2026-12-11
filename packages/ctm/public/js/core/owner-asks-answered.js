//@provides: ownerAskNormText, ownerAskFnv1a32, ownerAskAnswerTxnId, ownerAskAnsweredText, ownerAskAnsweredLine, ownerAskQuestionDismissTitle, createOwnerAskAnsweredLinger, OWNER_ASK_ANSWERED_LINGER_MS, OWNER_ASK_ANSWERED_LABEL
// NO @needs line: every name here is declared in this file (an EMPTY `//@needs:` line is not recognised by
// bin/client-globals-lint.js — its `\s*` after the colon swallows the newline and the next line becomes a
// bogus name).
//
// The small, pure half
// of "a settled question stops taking answers". owner-asks-cards.js (the card renderer + reply controller)
// and owner-asks-inbox.js (its mount) are both AT the 1,500-line cap (tools/file-size-lint.js), so the new
// logic lives here and both read it back the way this codebase already reads a split module: global-first in
// the browser, then `require` in node. A classic <script> CANNOT see another script's top-level `const`
// through `globalThis` — only `function`/`var` declarations become page properties — so every name here is
// either a `function` (read cross-file) or a `const` read only through `require`/this module's own closure.
//
// WHAT it owns:
//   * the ONE normalization the deterministic txnId hashes (`ownerAskNormText` — the server's own whitespace collapse, mirrored
//     from lib/program/owner-words-match.js#normalizeQuoteText so both ends agree on what "the same answer" is),
//   * the deterministic question txnId (`ownerAskAnswerTxnId`) — the SAME key for the same question+answer
//     from any surface at any time, so the hub dedupes a repeat instead of re-delivering,
//   * the "already answered" read (`ownerAskAnsweredText`) and the line it draws (`ownerAskAnsweredLine`), and
//   * the 1500 ms linger (`createOwnerAskAnsweredLinger`) — the answered card that outlives the frame that
//     dropped it, exactly like public/js/core/grant-card.js's GRANT_CARD_DISMISS_MS.
//
// Dual browser/node (the sibling files' own pattern): plain classic-<script> globals in the browser — both
// public/index.html and public/m/index.html load this file immediately before owner-asks-cards.js — plus
// `module.exports` for the tests and the node callers.

// The one window an answered card outlives the frame that dropped it — the same 1500 ms
// public/js/core/grant-card.js uses for a decided grant card (GRANT_CARD_DISMISS_MS).
const OWNER_ASK_ANSWERED_LINGER_MS = 1500;
// The prefix the answered line carries. A constant so the card, its tests and the linger agree.
const OWNER_ASK_ANSWERED_LABEL = 'Answered';
// A QUESTION's Dismiss is delivered to the asking session, unlike a non-question card's
// per-browser hide — so its tooltip says what actually happens.
const OWNER_ASK_QUESTION_DISMISS_TITLE = 'Dismisses this question everywhere — the asking session is told it was dismissed.';
// The route's own txnId contract (lib/api/session-queue-send.js:36): 1..80 chars of [A-Za-z0-9:_-].
const OWNER_ASK_TXN_SAFE_RE = /[^A-Za-z0-9:_-]/g;
const OWNER_ASK_TXN_MAX = 80;

function _oaqText(value) {
  return value === null || value === undefined ? '' : String(value);
}

/** The ONE normalization the deterministic txnId hashes — whitespace collapsed and trimmed,
 *  mirroring the server's lib/program/owner-words-match.js#normalizeQuoteText, so the desktop, the phone
 *  and the hub's own row read all agree on what "the same answer" is. */
function ownerAskNormText(value) {
  return _oaqText(value).replace(/\s+/g, ' ').trim();
}

/** FNV-1a, 32-bit, as an unsigned integer. A tiny local function (no dependency): the txnId needs only a
 *  stable, collision-resistant-enough digest of the answer text, never a cryptographic one. */
function ownerAskFnv1a32(value) {
  const text = _oaqText(value);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    // hash *= 16777619, kept in 32 bits without BigInt (the FNV prime's shifts).
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
  }
  return hash >>> 0;
}

/** The DETERMINISTIC txnId a question answer carries — `'qs:oq:' + questionId + ':' + fnv1a32(norm(text))`
 *  (hex). Two surfaces (this page, the phone), a reload, or a retry all mint the SAME key for the same
 *  question+answer, so the hub's own `sessionId+'\n'+txnId` dedupe (lib/api/session-queue-send.js:246)
 *  answers the repeat instead of pasting it a second time. '' when the row id is unusable (the caller then
 *  falls back to its own per-send mint, exactly as before). */
function ownerAskAnswerTxnId(questionId, text) {
  const id = _oaqText(questionId).trim().replace(OWNER_ASK_TXN_SAFE_RE, '-');
  if (!id) return '';
  const digest = ownerAskFnv1a32(ownerAskNormText(text)).toString(16).padStart(8, '0');
  return ('qs:oq:' + id + ':' + digest).slice(0, OWNER_ASK_TXN_MAX);
}

/** The answer this ask already carries, or '' when it is unanswered — the answer RECORDED on the
 *  row (a reload, another surface, the frame after delivery) or the one THIS page just sent. One read, so
 *  the card renderer and the click handler can never disagree about whether the question is settled. */
function ownerAskAnsweredText(ask, state) {
  const row = ask && typeof ask === 'object' ? ask : {};
  const local = state && typeof state === 'object' ? state : {};
  const recorded = ownerAskNormText(row.answerText);
  if (recorded) return recorded;
  return local.sent === true ? ownerAskNormText(local.answer) : '';
}

/** The one line an answered question card shows — `''` when the answer is empty, so a caller can
 *  render it unconditionally. */
function ownerAskAnsweredLine(text) {
  const answer = ownerAskNormText(text);
  return answer ? OWNER_ASK_ANSWERED_LABEL + ': ' + answer : '';
}

/** The Dismiss tooltip a QUESTION card carries — a dismissal is delivered to the asking
 *  session, not just hidden in this browser. A function (not a bare `const`) because a classic <script>
 *  cannot read another script's top-level `const` through `globalThis`. */
function ownerAskQuestionDismissTitle() {
  return OWNER_ASK_QUESTION_DISMISS_TITLE;
}

/**
 * The answered-question linger: `mark(key, ask, text)` records the card
 * and the answer the moment this page answers it; `textFor(key)` answers the current answered line ('' once
 * the window is over); `pending(frameKeys)` hands back the cards the NEXT frame no longer lists, so the
 * render can keep drawing them for the window; `stop()` drops everything (the mount's teardown).
 *
 * `now`/`setTimeoutImpl`/`lingerMs` are injectable so a unit test needs no clock and no real timer. Nothing
 * here touches the DOM or the network — the caller renders what `textFor`/`pending` report.
 */
function createOwnerAskAnsweredLinger(deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const now = typeof d.now === 'function' ? d.now : Date.now;
  const render = typeof d.render === 'function' ? d.render : function () {};
  const later = typeof d.setTimeoutImpl === 'function'
    ? d.setTimeoutImpl
    : (typeof setTimeout === 'function' ? setTimeout : null);
  const stopLater = typeof d.clearTimeoutImpl === 'function'
    ? d.clearTimeoutImpl
    : (typeof clearTimeout === 'function' ? clearTimeout : null);
  const windowMs = Number.isFinite(Number(d.lingerMs)) ? Math.max(0, Number(d.lingerMs)) : OWNER_ASK_ANSWERED_LINGER_MS;
  const entries = new Map(); // key -> { ask, text, until }
  let timer = null;

  function clock() {
    const at = Number(now());
    return Number.isFinite(at) ? at : Date.now();
  }

  function clearTimer() {
    if (timer !== null && stopLater) stopLater(timer);
    timer = null;
  }

  function prune() {
    const at = clock();
    for (const key of [...entries.keys()]) {
      const entry = entries.get(key);
      if (!entry || at >= entry.until) entries.delete(key);
    }
  }

  /** Record that this page just answered `key`; the card is kept for the window even after the frame drops it. */
  function mark(key, ask, text) {
    const k = _oaqText(key).trim();
    if (!k || !ask || typeof ask !== 'object') return;
    entries.set(k, { ask: ask, text: ownerAskNormText(text), until: clock() + windowMs });
    // RE-SCHEDULED per mark: the window is per answer, so the last answer sets the last repaint.
    clearTimer();
    if (later) timer = later(() => { timer = null; prune(); render(); }, windowMs);
  }

  /** The answered line for `key` right now — '' once the window is over (or the key was never marked). */
  function textFor(key) {
    const entry = entries.get(_oaqText(key).trim());
    if (!entry) return '';
    return clock() >= entry.until ? '' : entry.text;
  }

  /** True while `key` is inside its window. */
  function visible(key) {
    return textFor(key) !== '';
  }

  /** The marked cards the CURRENT frame no longer lists (the frame dropped them) — oldest first, and
   *  each one inside its window. Expired entries are dropped on the way through. */
  function pending(frameKeys) {
    const live = new Set(Array.isArray(frameKeys) ? frameKeys : []);
    const at = clock();
    const out = [];
    for (const [key, entry] of entries) {
      if (at >= entry.until) { entries.delete(key); continue; }
      if (!live.has(key)) out.push(entry.ask);
    }
    return out;
  }

  /** The mount's teardown: forget every card and cancel the repaint. */
  function stop() {
    clearTimer();
    entries.clear();
  }

  return { mark: mark, textFor: textFor, visible: visible, pending: pending, prune: prune, stop: stop, size: () => entries.size };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    ownerAskNormText, ownerAskFnv1a32, ownerAskAnswerTxnId, ownerAskAnsweredText, ownerAskAnsweredLine,
    ownerAskQuestionDismissTitle, createOwnerAskAnsweredLinger,
    OWNER_ASK_ANSWERED_LINGER_MS, OWNER_ASK_ANSWERED_LABEL,
  };
}
