'use strict';

// The phone input envelopes that
// answer a terminal SCREEN — `session.screen_keys`, `session.screen_text` and the click
// encoding for `session.screen_click`.
//
// This module is the whole vocabulary. The key table is CLOSED and NAMED: the phone sends key NAMES,
// never bytes, so no caller can smuggle an arbitrary escape sequence through this envelope — and a
// click is a pair of coordinates the caller has already bounded to the viewport it read. It
// deliberately contains no command name, no provider name and no screen phrase — the wire is the
// terminal's own, and the only decisions taken are "which byte does this name stand for", "which of
// the two cursor-key encodings is the terminal currently in" and "which cell did the phone tap".
//
// enforces the "no matching" property mechanically: tests/screen-wire-generic.test.js scans this
// file's string literals for a command name, a provider name or a fixture screen phrase.

// The four arrow literals live in lib/terminal-choice.js (the choice-card navigator's own table), so
// the two features cannot drift apart. Imported rather than retyped.
const { ARROW_UP, ARROW_DOWN, ARROW_RIGHT, ARROW_LEFT } = require('./terminal-choice');

// The one named-key table. A value is either a single byte string, or a
// `[normal, applicationCursorKeys]` pair — index 0 is what a terminal in normal cursor-key mode
// wants, index 1 what one in DECCKM (application cursor keys) mode wants. The `home`/`end` pairs are
// the same two encodings for those keys.
//
// Ctrl-C and the other control chords stay off the KEY BAR: Esc already cancels, and a phone
// that could send Ctrl-C could kill a CLI. This adds exactly ONE control chord — `interrupt`
// reachable only through the prompt view's "More → Interrupt" overflow, as a LONE key, behind its own
// switch and a repeat window (both enforced in the handler, never here).
const SCREEN_KEYS = Object.freeze({
  up: Object.freeze([ARROW_UP, '\x1bOA']),
  down: Object.freeze([ARROW_DOWN, '\x1bOB']),
  right: Object.freeze([ARROW_RIGHT, '\x1bOC']),
  left: Object.freeze([ARROW_LEFT, '\x1bOD']),
  home: Object.freeze(['\x1b[H', '\x1bOH']),
  end: Object.freeze(['\x1b[F', '\x1bOF']),
  enter: '\r',
  esc: '\x1b',
  tab: '\t',
  shift_tab: '\x1b[Z',
  backspace: '\x7f',
  space: ' ',
  page_up: '\x1b[5~',
  page_down: '\x1b[6~',
  // The ten digits type themselves — a numbered menu is answered with a key, not with a matcher.
  '0': '0',
  '1': '1',
  '2': '2',
  '3': '3',
  '4': '4',
  '5': '5',
  '6': '6',
  '7': '7',
  '8': '8',
  '9': '9',
  // The ONE Ctrl-C the phone may send. It is NAMED like every other key, but the
  // envelope rules only accept it as a LONE key —
  // never mixed with another — and only while the interrupt switch is on. The key bar still has no
  // Ctrl-C: this route exists for the prompt view's "More → Interrupt" overflow alone.
  interrupt: '\x03',
});

// 1.16 keys per envelope. Enough for a reason-about-it tap series, small enough that a runaway
// client cannot turn one envelope into an unbounded write.
const MIN_KEYS = 1;
const MAX_KEYS = 16;
const MAX_TEXT_LENGTH = 4096;

// a second `interrupt` for the same session inside this window is refused — a repeated
// Ctrl-C can quit the CLI, so the phone never sends two in a row. The window itself is enforced by the
// handler (lib/api/remote-screen-input.js), which owns the per-session clock; the value is a pure
// constant so both the handler and its tests read one number.
const PHONE_PROMPT_INTERRUPT_REPEAT_MS = 5000;

// C0 (0x00-0x1f), DEL (0x7f) and C1 (0x80-0x9f). Every one of these is stripped from pasted text: the
// phone's paste is DATA, and a byte it did not mean to send must never reach the terminal as a command.
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;

function _invalidKey(key) {
  return { error: 'invalid_screen_key', key };
}

/**
 * Encode a list of named keys into the bytes the terminal expects.
 *
 * @param {string[]} keys  1..16 names from SCREEN_KEYS
 * @param {{appCursor?: boolean}} [modes]  the terminal's cursor-key mode (screen.modes.appCursor)
 * @returns {string | {error: 'invalid_screen_key', key: string}}
 */
function encodeScreenKeys(keys, modes) {
  if (!Array.isArray(keys) || keys.length < MIN_KEYS || keys.length > MAX_KEYS) return _invalidKey('');
  const appCursor = !!(modes && modes.appCursor);
  let out = '';
  for (const name of keys) {
    // Own properties only: an inherited name (`constructor`, `__proto__`, `toString`) is not a key.
    const entry = typeof name === 'string' && Object.hasOwn(SCREEN_KEYS, name) ? SCREEN_KEYS[name] : undefined;
    if (entry === undefined) return _invalidKey(typeof name === 'string' ? name : String(name));
    out += Array.isArray(entry) ? entry[appCursor ? 1 : 0] : entry;
  }
  return out;
}

/**
 * Strip every C0/C1 control character and NFC-normalise pasted text.
 *
 * @param {string} text
 * @returns {string | {error: 'invalid_screen_text'}}  the clean text, or the refusal when the result
 *   is not 1..4096 characters
 */
function sanitizeScreenText(text) {
  const raw = typeof text === 'string' ? text : String(text == null ? '' : text);
  const clean = raw.replace(CONTROL_CHARS_RE, '').normalize('NFC');
  if (clean.length < 1 || clean.length > MAX_TEXT_LENGTH) return { error: 'invalid_screen_text' };
  return clean;
}

/**
 * Wrap already-sanitised text the way the terminal asked for it.
 *
 * Bracketed paste is the application's OWN documented request (`ESC[?2004h`), so the wrap follows
 * `modes.bracketedPaste` and nothing else — it is never assumed and never unconditional. The control
 * strip runs again here so the two functions cannot be composed the wrong way round.
 *
 * @param {string} text
 * @param {{bracketedPaste?: boolean}} [modes]
 * @returns {string}
 */
function encodeScreenText(text, modes) {
  const clean = (typeof text === 'string' ? text : String(text == null ? '' : text))
    .replace(CONTROL_CHARS_RE, '').normalize('NFC');
  return modes && modes.bracketedPaste ? `\x1b[200~${clean}\x1b[201~` : clean;
}

/**
 * Encode one viewport cell as the terminal's own SGR mouse byte sequence.
 *
 * `row`/`col` are 0-based VIEWPORT coordinates; the wire is 1-based, so both gain 1. A click is a
 * PRESS + RELEASE pair (`M` then `m`) with button 0, so the terminal sees one complete click and no
 * button is left held. Non-integers and negatives are the phone's own bug and are refused here; the
 * bounds check against the screen's rows/cols is the caller's (it needs the viewport it read).
 *
 * @param {number} row  0-based viewport row
 * @param {number} col  0-based viewport column
 * @returns {string | {error: 'invalid_screen_click'}}
 */
function encodeScreenClick(row, col) {
  if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0) {
    return { error: 'invalid_screen_click' };
  }
  const wireCol = col + 1;
  const wireRow = row + 1;
  return `\x1b[<0;${wireCol};${wireRow}M\x1b[<0;${wireCol};${wireRow}m`;
}

module.exports = {
  SCREEN_KEYS,
  MIN_KEYS,
  MAX_KEYS,
  MAX_TEXT_LENGTH,
  PHONE_PROMPT_INTERRUPT_REPEAT_MS,
  encodeScreenKeys,
  sanitizeScreenText,
  encodeScreenText,
  encodeScreenClick,
};
