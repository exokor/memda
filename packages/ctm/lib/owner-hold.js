'use strict';

// The
// OWNER HOLD — the one fact that says "the owner stopped this session; do not start a turn in it".
//
// WHY THIS MODULE EXISTS. An owner pressed Esc in a supervised EM session to stop it. CTM DID see
// the Esc: lib/terminal-input-prepared.js:433 records STATUS_EVIDENCE.USER_INTERRUPT and
// lib/session-status-ledger.js:637-639 marks the open turn `interrupting`. But the turn then closes
// to verdict `idle` — and every automated delivery path in CTM gates on exactly `idle`
// (lib/program/events.js:935). An automated delivery then typed a lane update into the session;
// that started a new turn and spliced the update into the owner's half-typed prompt. An interrupt
// was therefore indistinguishable from a finished turn, and was erased in the moment it mattered.
//
// The fix is NOT "make the EM ignore updates" and NOT "slow the drain" (a timer guesses intent — the
// event can arrive long after the Esc). CTM records an explicit, durable-in-memory hold that
// every automated delivery path checks, and the hold ends only when the owner acts: they submit
// something, they press Release, or the session exits. Nothing queued is lost —
// the rows stay `pending` and deliver through today's gates after the release.
//
// This is the second half of the same rule: independently of any hold, an automated
// delivery never types into a session while the owner has an UNSENT DRAFT. `draftOpen` is that fact.
// It is opened by raw keystrokes and cleared by the owner's submit or a composer clear (Ctrl-C, or
// Esc/Ctrl-U with no open turn). The stamp comes ONLY from the raw input path — never from
// `markUserActive`, which CTM's own stall nudge also sets (the nudge writes `\x1b` with
// `trustedInternal: true`), so an auto-nudge can never pause automation.
//
// `CTM_OWNER_INTERRUPT_HOLD` (default ON in source, lib/env-flags.js) is the off switch. OFF
// makes the HOLD inert: `set`/`noteHeld` do nothing, `get` always answers null and `release` answers
// false — i.e. every gate that reads the hold behaves exactly as it did before this change. The DRAFT
// fact is deliberately NOT behind the flag: it is stated "independently of any hold", and typing
// over the owner's unsent text is the corruption this module exists to stop.
//
// The hold lives in memory on the CTM process that owns the PTY input path. A CTM restart
// clears it. On a hub-viewed box session the
// hold lives on the box.

const { boolFlag, registerFlag } = require('./env-flags');

const FLAG = 'CTM_OWNER_INTERRUPT_HOLD';
registerFlag(FLAG, {
  kind: 'bool',
  default: true,
  desc: 'An owner interrupt (raw Esc / Ctrl-C on a session whose turn is open) holds automated deliveries — program events, session asks, lane wake, the park /compact — until the owner submits a prompt, presses Release, or the session exits; and an owner\'s unsent draft (raw keystrokes with no submit) holds them independently of the flag. 0 restores the previous behaviour, where an interrupt was indistinguishable from a finished turn',
});

// The three release reasons. Any other string is accepted (a caller may add one) but only these
// three are emitted by the server wiring.
const RELEASE_REASONS = Object.freeze(['human_submit', 'owner_release', 'exit']);

const CTRL_C = '\x03'; // an interrupt AND a composer clear
const CTRL_U = '\x15'; // readline "kill line": a composer clear when no turn is open
const ESC = '\x1b';

function sessionKey(sessionId) {
  return String(sessionId === undefined || sessionId === null ? '' : sessionId);
}

/**
 * Classify the input that OPENED a draft, keeping NO bytes. Three classes:
 *   · `printable` — every byte is printable ASCII (`\x20`..`\x7e`): the owner is typing text;
 *   · `csi_nav`   — one CSI/SS3 escape sequence (`ESC [ … final byte`, or `ESC O x`): a navigation /
 *                   function key (arrows, Home/End, F-keys) that opened a draft with no text;
 *   · `other`     — anything else (control bytes, a bare Esc, mixed input) — the honest fallback.
 * @param {string} text the raw bytes as the owner typed them (never persisted).
 * @returns {'printable'|'csi_nav'|'other'}
 */
function openClassOf(text) {
  const s = String(text === undefined || text === null ? '' : text);
  if (/^\x1b\[[0-?]*[ -/]*[@-~]$/.test(s)) return 'csi_nav';
  if (/^\x1bO[\x20-\x7e]$/.test(s)) return 'csi_nav';
  if (/^[\x20-\x7e]+$/.test(s)) return 'printable';
  return 'other';
}

/**
 * The hold primitive. One instance per CTM process (the server creates it once and every gate reads
 * that instance).
 *
 * @param {object} [options]
 * @param {Function} [options.now] the clock, injectable so tests need no wall clock.
 * @param {Function} [options.onChange] `(sessionId, hold|null)` — called on a hold SET and on a
 *   RELEASE (never per keystroke, and never on a held-delivery count), so the server can broadcast
 *   the session row. One argument is ignored by a one-arg listener.
 */
function createOwnerHold({ now = Date.now, onChange = () => {} } = {}) {
  const holds = new Map(); // sessionId -> { at, client, kind, heldCount }
  const drafts = new Map(); // sessionId -> { opened_at_ms, open_class } — the unsent-draft fact

  /** Read at CALL time (never memoized at load), so a test can flip it per process. */
  function enabled() {
    return boolFlag(FLAG, true);
  }

  function notify(sessionId, hold) {
    try {
      onChange(sessionId, hold);
    } catch {
      /* expected: the change listener is the UI's; a broadcast fault must never fail a keystroke
         admission or a drain tick */
    }
  }

  /**
   * Set the hold for a session. IDEMPOTENT — a second interrupt keeps the FIRST `at` (and the
   * client that made it), so the chip can say when the owner stopped the session.
   * @returns {object|null} the hold, or null when the flag is off / the id is empty.
   */
  function set(sessionId, { client = '', kind = 'interrupt' } = {}) {
    const id = sessionKey(sessionId);
    if (!id || !enabled()) return null;
    const existing = holds.get(id);
    if (existing) return { ...existing }; // Keeps the first `at`
    const hold = { at: Number(now()), client: String(client || ''), kind: String(kind || 'interrupt'), heldCount: 0 };
    holds.set(id, hold);
    notify(id, { ...hold });
    return { ...hold };
  }

  /** @returns {{at:number, client:string, kind:string, heldCount:number}|null} null when not held. */
  function get(sessionId) {
    if (!enabled()) return null; // Flag off -> every gate reads "not held"
    const hold = holds.get(sessionKey(sessionId));
    return hold ? { ...hold } : null;
  }

  /** A gate held `n` deliveries for this session. No-op when not held. */
  function noteHeld(sessionId, n = 1) {
    if (!enabled()) return 0;
    const hold = holds.get(sessionKey(sessionId));
    if (!hold) return 0;
    const add = Number(n);
    hold.heldCount += Number.isFinite(add) && add > 0 ? Math.floor(add) : 1;
    return hold.heldCount;
  }

  /**
   * Clear the hold. Also clears the draft — "the owner spoke" and "the owner sent everything
   * they had" are the same act for a submit.
   * @param {string} sessionId
   * @param {'human_submit'|'owner_release'|'exit'} reason
   * @returns {boolean} true when a hold was actually cleared.
   */
  function release(sessionId, reason = 'owner_release') {
    const id = sessionKey(sessionId);
    if (!id) return false;
    drafts.delete(id);
    if (!enabled()) return false;
    if (!holds.has(id)) return false;
    holds.delete(id);
    notify(id, null);
    return true;
  }

  /** Is the owner typing something they have not sent yet? */
  function draftOpen(sessionId) {
    return drafts.has(sessionKey(sessionId));
  }

  /**
   * The open draft's facts — `{opened_at_ms, open_class}` — or null when no draft is
   * open. Never the drafted bytes: only when the draft began and which class of input opened it.
   * @returns {{opened_at_ms:number, open_class:'printable'|'csi_nav'|'other'}|null}
   */
  function draftInfo(sessionId) {
    const draft = drafts.get(sessionKey(sessionId));
    return draft ? { ...draft } : null;
  }

  /**
   * One raw keystroke from the owner (the ONLY writer of the draft fact — never
   * `markUserActive`).
   *
   * @param {string} sessionId
   * @param {string} data the raw byte(s) the owner typed.
   * @param {{turnOpen?:boolean}} [options] whether the session's status ledger has an OPEN turn; the
   *   caller owns that fact (lib/terminal-input-prepared.js reads `_statusLedgerVerdict(...).turnOpen`).
   * @returns {boolean} the draft state after this keystroke.
   */
  function noteRawInput(sessionId, data, { turnOpen = false } = {}) {
    const id = sessionKey(sessionId);
    const text = String(data === undefined || data === null ? '' : data);
    if (!id || !text) return false;
    // A submit empties the composer: whatever was typed has been sent.
    if (text.includes('\r') || text.includes('\n')) {
      drafts.delete(id);
      return false;
    }
    // Ctrl-C abandons the line whatever else is open (and is the interrupt's own byte).
    if (text.includes(CTRL_C)) {
      drafts.delete(id);
      return false;
    }
    // Esc / Ctrl-U with an open turn: the keystroke is the interrupt, NOT a composer clear
    // the owner's half-written text stays in the composer, the splice an automated delivery could
    // otherwise make into it. Neither opens a draft of its own: it adds no text.
    if (turnOpen && (text === ESC || text.includes(CTRL_U))) return drafts.has(id);
    // Esc / Ctrl-U with no open turn: the TUI dismissed a menu or cleared the line — the clear.
    if (text === ESC || text.includes(CTRL_U)) {
      drafts.delete(id);
      return false;
    }
    // Open the draft with the OPENING keystroke's class and time. Repeated keystrokes
    // do NOT re-stamp — a draft is one act ("the owner began typing"), and the first open is when it began.
    if (!drafts.has(id)) drafts.set(id, { opened_at_ms: Number(now()), open_class: openClassOf(text) });
    return true;
  }

  /** The other clear (an explicit composer clear the caller knows about). */
  function clearDraft(sessionId) {
    return drafts.delete(sessionKey(sessionId));
  }

  // Draft fact + hold in one call for the raw input path (lib/terminal-input-prepared.js): note the draft fact
  // and record the hold when a raw Esc/Ctrl-C lands while the owner's session has an open turn.
  function noteOwnerKeystroke({ sessionId, data = '', turnOpen = false, remote = false } = {}) {
    noteRawInput(sessionId, data, { turnOpen });
    if (turnOpen && (data === '\x1b' || data.includes('\x03'))) set(sessionId, { client: remote ? 'remote' : 'browser' });
  }

  return { set, get, noteHeld, release, draftOpen, draftInfo, noteRawInput, noteOwnerKeystroke, clearDraft };
}

module.exports = { createOwnerHold, FLAG, RELEASE_REASONS };
