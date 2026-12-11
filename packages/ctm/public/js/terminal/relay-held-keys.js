(function () {
'use strict';
/* The PURE renderer for the held-input strip — it turns the hub's
 * held / refused payload into WORDS and nothing else.
 *
 *   describeKeys(data) -> { preview, keys, pastes, pastedChars, mouse, other }
 *   keyName(sequence)  -> the name for one escape sequence, or null when unnamed
 *   stripText(view)    -> the ONE sentence builder for the six strip states
 *   REASON_WORDS       -> the refusal-reason table
 *
 * What it is NOT. It produces TEXT for a DOM node and nothing else: no terminal write,
 * no markup, no client-local echo of any kind. The characters come only from the hub's own `held` /
 * `refused` payload (the keys the user actually typed, held in the ledger).
 *
 * No typed characters, ever. A printable run renders as its
 * LENGTH (`8 characters`, `1 character`), NEVER as the characters: nothing on the relay or box path reads
 * termios or classifies a prompt, and an agent TUI runs raw mode with ECHO off, so no echo signal could
 * discriminate a secret prompt. Named keys (⏎, ⇥, ⌫, ⎋, Ctrl-C, ↑) still render — a held Enter is exactly
 * what the owner must see before choosing Discard. Agent and shell tabs render the SAME form: the
 * agent/shell split no longer matters for text.
 *
 * No placeholder. The old `‹key›` catch-all is DELETED: a sequence the name table does not name is
 * COUNTED (`+N other keys`), never drawn. The fuzz test proves no renderer output can carry `‹key›`,
 * `<key>`, a raw ESC or any C0 byte.
 *
 * Privacy. Pasted content is NEVER shown — only its size (`pasted 120 chars`), because a paste
 * is the usual way a secret enters a terminal. Mouse and focus reports are counted apart and never drawn
 * as keys.
 *
 * Key tokenizer — ported, not shared. `public/js/terminal/runtime-06.js:428-474` already splits a data
 * string into escape sequences, but that module is loaded LATER (public/index.html) than this one and its
 * helpers are file-local, so requiring it here would be a load-order dependency. The few lines are ported
 * verbatim and cited; the name table itself is written new.
 */

var PASTE_START = '\x1b[200~';
var PASTE_END = '\x1b[201~';
var PREVIEW_MAX = 80; // Keep the newest 80 rendered characters, prefixed … when the line is cut.

/**
 * The named escape sequences. Anything not here (and not a modified CSI, and not a Meta key) is
 * unnamed — `keyName` returns null and the renderer counts it as `other`.
 */
var KEY_NAMES = {
  '\x1b': '⎋',                                             // bare Escape
  '\x1b[Z': '⇤',                                           // Shift-Tab
  '\x1b[3~': '⌦',                                          // Delete
  '\x1b[A': '↑', '\x1b[B': '↓', '\x1b[C': '→', '\x1b[D': '←', // arrows (CSI)
  '\x1bOA': '↑', '\x1bOB': '↓', '\x1bOC': '→', '\x1bOD': '←', // arrows (SS3)
  '\x1b[H': 'Home', '\x1bOH': 'Home', '\x1b[1~': 'Home',
  '\x1b[F': 'End', '\x1bOF': 'End', '\x1b[4~': 'End',
  '\x1b[2~': 'Ins', '\x1b[5~': 'PgUp', '\x1b[6~': 'PgDn',
  '\x1bOP': 'F1', '\x1bOQ': 'F2', '\x1bOR': 'F3', '\x1bOS': 'F4',
  '\x1b[15~': 'F5', '\x1b[17~': 'F6', '\x1b[18~': 'F7', '\x1b[19~': 'F8',
  '\x1b[20~': 'F9', '\x1b[21~': 'F10', '\x1b[23~': 'F11', '\x1b[24~': 'F12',
};

/** A modified CSI — `\x1b[1;Nx` with N in 2..8 (xterm modifier code: N−1 is a bitmask). */
var MOD_CSI = /^\x1b\[(\d*);(\d+)([A-Za-z~])$/;

/**
 * Where the escape sequence starting at `index` ends — the same scan as
 * public/js/terminal/runtime-06.js:428-474. Returns an index into `text`; never throws on a truncated
 * sequence (it clamps to the end).
 */
function escapeEnd(text, index) {
  var i = Math.max(0, Number(index) || 0);
  var next = text[i + 1];
  if (!next) return i + 1;
  var j;
  if (next === '[') {
    for (j = i + 2; j < text.length; j += 1) {
      var code = text.charCodeAt(j);
      if (code >= 0x40 && code <= 0x7e) return j + 1;
    }
    return text.length;
  }
  if (next === ']') {
    for (j = i + 2; j < text.length; j += 1) {
      if (text[j] === '\x07') return j + 1;
      if (text[j] === '\x1b' && text[j + 1] === '\\') return j + 2;
    }
    return text.length;
  }
  if (next === 'P' || next === '^' || next === '_') {
    for (j = i + 2; j < text.length; j += 1) {
      if (text[j] === '\x1b' && text[j + 1] === '\\') return j + 2;
    }
    return text.length;
  }
  if (next === 'O') {
    for (j = i + 2; j < text.length; j += 1) {
      var ocode = text.charCodeAt(j);
      if (ocode >= 0x40 && ocode <= 0x7e) return j + 1;
    }
    return text.length;
  }
  return Math.min(text.length, i + 2);
}

function _named(seq) {
  return Object.prototype.hasOwnProperty.call(KEY_NAMES, seq) ? KEY_NAMES[seq] : null;
}

/** The modifier prefix for a `\x1b[1;Nx` sequence, or null when it is not a modified CSI. */
function _modifiedCsi(seq) {
  var m = MOD_CSI.exec(seq);
  if (!m) return null;
  var n = Number(m[2]);
  if (!(n >= 2 && n <= 8)) return null;
  var base = m[3] === '~' ? ('\x1b[' + m[1] + '~') : ('\x1b[' + m[3]);
  var name = _named(base);
  if (!name) return null;
  var bits = n - 1; // xterm: 1 Shift, 2 Alt, 4 Ctrl
  var mods = [];
  if (bits & 1) mods.push('Shift');
  if (bits & 2) mods.push('Alt');
  if (bits & 4) mods.push('Ctrl');
  return (mods.length ? mods.join('-') + '-' : '') + name;
}

/**
 * One escape sequence -> its name, or null when the table does not name it (counted as
 * `other`, never drawn).
 */
function keyName(sequence) {
  var seq = String(sequence == null ? '' : sequence);
  if (!seq) return null;
  var direct = _named(seq);
  if (direct) return direct;
  var mod = _modifiedCsi(seq);
  if (mod) return mod;
  if (seq.length === 2 && seq.charCodeAt(0) === 0x1b) {
    var c = seq.charCodeAt(1);
    if (c >= 0x20 && c <= 0x7e) return 'Alt-' + seq.charAt(1); // Meta: ESC + printable
  }
  return null;
}

/** A C0 control byte -> `Ctrl-X` (replaces the old caret notation `^C`). */
function _ctrlName(code) {
  return 'Ctrl-' + String.fromCharCode(code + 0x40);
}

/** A printable run is rendered as its LENGTH and never as its characters. */
function _runPhrase(length) {
  return length === 1 ? '1 character' : length + ' characters';
}

/** Is an unnamed escape a mouse report, a focus report, or "anything else"? */
function _escapeClass(seq) {
  if (seq === '\x1b[I' || seq === '\x1b[O') return 'focus';
  if (seq.charAt(0) === '\x1b' && seq.charAt(1) === '[' && seq.charAt(2) === '<' && /[Mm]$/.test(seq)) return 'mouse';
  return 'other';
}

/**
 * Split one held data string into a description. `keys` counts TYPED keys (printable
 * characters + named keys); `mouse`/`other` are counts only; a bracketed paste becomes one `pastes` entry
 * and its SIZE (`pastedChars`) — never its content. `preview` is the printable runs as their LENGTH
 * plus the named keys, newest-last, cut to the newest PREVIEW_MAX characters with a leading `…`.
 *
 * @returns {{ preview: string, keys: number, pastes: number, pastedChars: number, mouse: number, other: number }}
 */
function describeKeys(data) {
  var text = String(data == null ? '' : data);
  var keys = 0;
  var pastes = 0;
  var pastedChars = 0;
  var mouse = 0;
  var other = 0;
  var tokens = [];
  var run = 0;
  function flushRun() { if (run > 0) { tokens.push(_runPhrase(run)); run = 0; } }
  var i = 0;
  while (i < text.length) {
    var code = text.charCodeAt(i);
    if (code === 0x1b) {
      if (text.substr(i, PASTE_START.length) === PASTE_START) {
        flushRun();
        var close = text.indexOf(PASTE_END, i + PASTE_START.length);
        var content = close === -1 ? text.slice(i + PASTE_START.length) : text.slice(i + PASTE_START.length, close);
        pastes += 1;
        pastedChars += content.length;
        i = close === -1 ? text.length : close + PASTE_END.length;
        continue;
      }
      var end = escapeEnd(text, i);
      var seq = text.slice(i, end);
      if (seq === PASTE_END) { i = end; continue; }        // an unpaired end marker is a bracket, not input
      if (seq === '\x1b[M') { mouse += 1; i = Math.min(text.length, end + 3); continue; } // X10: one report + 3 bytes
      var name = keyName(seq);
      flushRun();
      if (name !== null) { keys += 1; tokens.push(name); }
      else if (_escapeClass(seq) === 'mouse') mouse += 1;
      else if (_escapeClass(seq) === 'focus') { /* A focus report is never counted or drawn */ }
      else other += 1;
      i = end;
      continue;
    }
    if (code === 0x0d) { flushRun(); keys += 1; tokens.push('⏎'); i += 1; continue; }
    if (code === 0x09) { flushRun(); keys += 1; tokens.push('⇥'); i += 1; continue; }
    if (code === 0x7f || code === 0x08) { flushRun(); keys += 1; tokens.push('⌫'); i += 1; continue; }
    if (code < 0x20) { flushRun(); keys += 1; tokens.push(_ctrlName(code)); i += 1; continue; }
    run += 1;
    keys += 1;
    i += 1;
  }
  flushRun();
  var full = tokens.join(' ');
  var preview = full.length > PREVIEW_MAX ? '…' + full.slice(full.length - PREVIEW_MAX) : full;
  return { preview: preview, keys: keys, pastes: pastes, pastedChars: pastedChars, mouse: mouse, other: other };
}

function _count(value) {
  var n = Number(value);
  if (!isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

/** `N keys` / `1 key`; a TRUNCATED hub block gets a `+` (`9+ keys waiting`). */
function _countPhrase(n, truncated) {
  var unit = n === 1 ? 'key' : 'keys';
  return truncated ? n + '+ ' + unit : n + ' ' + unit;
}

/**
 * The count-only suffix for held tokens that are NOT typed keys (paste size, other). The `+` prefix
 * ("+pasted 16 chars") marks "in addition to the key count"; the count-free transport line renders the same parts
 * without it ("pasted 16 chars waiting").
 *
 * Mouse and focus reports are NEVER counted and NEVER named: a
 * mouse report is transport noise, not something the owner pressed, so `describeKeys` already keeps it out
 * of `keys`, and this suffix no longer mentions it at all. It is still held and replayed exactly as before;
 * only what is displayed changes.
 */
function _extrasPhrase(held, plus) {
  if (!held) return '';
  var parts = [];
  if (_count(held.pastes) > 0) parts.push('pasted ' + _count(held.pastedChars) + ' chars');
  if (_count(held.other) > 0) parts.push(_count(held.other) + (held.other === 1 ? ' other key' : ' other keys'));
  if (!parts.length) return '';
  return (plus ? '+' : '') + parts.join(', ');
}

/**
 * The COMPOSITION tail — the preview ("8 characters ⏎") and the count
 * suffix — renders LAST, after the count and its fate, so that when the strip's one line ellipsizes in the
 * session toolbar the composition is what gets cut, never "9 keys waiting — sent in order when it reconnects
 * (48s left)". Empty when there is nothing to compose.
 */
function _composeTail(preview, extras) {
  var parts = [];
  if (preview) parts.push(preview);
  if (extras) parts.push(extras);
  return parts.length ? ' · ' + parts.join(' · ') : '';
}

/** The refusal-reason table. `<machine>` is replaced with the strip's machine label. */
var REASON_WORDS = {
  relay_superseded: 'newer input on <machine> won',
  relay_link_lost: 'link lost',
  relay_replay_overflow: 'too many keys waiting',
  relay_box_no_dedupe: '<machine> is running an older CTM',
  rate_limited: 'rate limited',
};

/**
 * The count-free transport line's own lead. A `silent` link is "not responding"; a link that is
 * still CLOSED (e.g. after a refusal was dismissed) says so — the same
 * "closed" word the refusal line uses, so the strip never claims a dead link is merely slow.
 */
function _l1Head(machine, linkState) {
  return (String(linkState) === 'closed' ? 'Link to ' + machine + ' closed' : machine + ' not responding')
    + ' — reconnecting · ';
}

/** An unknown reason renders as no parenthesis at all. */
function _reasonWords(reason, machine) {
  var r = String(reason == null ? '' : reason);
  var words = Object.prototype.hasOwnProperty.call(REASON_WORDS, r) ? REASON_WORDS[r] : '';
  return words ? words.replace('<machine>', machine) : '';
}

/**
 * The ONE sentence builder for the six states.
 *
 * `view`: `{ state: 'reconnecting'|'waiting'|'closed'|'refused'|'reconnected'|'discarded', machine,
 * seconds, expiresInSec, held, count, truncated, reason, replayed, discarded, linkState }`.
 * `linkState` is the frame's own `silent`/`closed` field, carried through so the count-free transport line can say
 * "Link to <machine> closed — reconnecting" instead of "not responding".
 * `held` is a `describeKeys` result (or null). `count` is the hub's key count, used when no held block is
 * available for this session. `replayedKeys`/`discardedKeys`/`heldExpiresInMs` absent from an older hub
 * arrive here as 0/null (the client never infers them).
 */
function stripText(view) {
  var v = view || {};
  var machine = String(v.machine == null ? '' : v.machine);
  var seconds = _count(v.seconds);
  var held = v.held && typeof v.held === 'object' ? v.held : null;
  var heldCount = held ? _count(held.keys) : _count(v.count);
  var preview = held && held.preview ? held.preview : '';
  var state = String(v.state || '');

  if (state === 'reconnecting') {
    var l1 = _l1Head(machine, v.linkState) + seconds + 's';
    var extras1 = _extrasPhrase(held, false);
    return extras1 ? l1 + ' · ' + extras1 + ' waiting' : l1;
  }

  if (state === 'waiting') {
    var extras = _extrasPhrase(held, true);
    // STRICT null check: the zero-remaining view is "the hub SAID 0ms left", never "the hub said nothing".
    if (v.expiresInSec === 0) {
      // The zero-remaining view: the oldest held entries are already past the 60 s replay age — nothing more can be sent.
      // The count and the fate come first; the composition is the tail.
      return machine + ' not responding · ' + seconds + 's · ' + _countPhrase(heldCount, v.truncated === true)
        + ' waiting — the oldest are past 60s and will not be sent; retype after it reconnects'
        + _composeTail(preview, extras);
    }
    if (heldCount === 0 && !extras) {
      return _l1Head(machine, v.linkState) + seconds + 's'; // nothing held -> the count-free form
    }
    // Lead · count + fate · time left · composition. The composition renders last so
    // an ellipsized line cuts it first, never the count or its fate.
    var l2 = machine + ' not responding · ' + seconds + 's · ' + _countPhrase(heldCount, v.truncated === true) + ' waiting';
    l2 += ' — sent in order when it reconnects';
    if (v.expiresInSec != null) l2 += ' (' + _count(v.expiresInSec) + 's left)';
    return l2 + _composeTail(preview, extras);
  }

  if (state === 'closed') {
    // Count + fate first, then the composition tail.
    var l3 = 'Link to ' + machine + ' closed · ' + _countPhrase(_count(v.count), v.truncated === true) + ' not sent'
      + ' — retype after it reconnects';
    return l3 + _composeTail(preview, _extrasPhrase(held, true));
  }

  if (state === 'refused') {
    var l4 = _countPhrase(_count(v.count), v.truncated === true) + ' not sent';
    var reason = _reasonWords(v.reason, machine);
    if (reason) l4 += ' (' + reason + ')';
    l4 += ' — retype';
    return l4 + _composeTail(preview, _extrasPhrase(held, true));
  }

  if (state === 'reconnected') {
    var n = _count(v.replayed);
    return n > 0 ? 'Reconnected to ' + machine + ' · sent ' + n + ' waiting keys' : 'Reconnected to ' + machine;
  }

  if (state === 'discarded') {
    return 'Discarded ' + _count(v.discarded) + ' waiting keys — nothing will be sent';
  }

  return '';
}

var api = {
  PREVIEW_MAX: PREVIEW_MAX,
  escapeEnd: escapeEnd,
  keyName: keyName,
  describeKeys: describeKeys,
  stripText: stripText,
  REASON_WORDS: REASON_WORDS,
};

if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof window !== 'undefined') window.CTMRelayHeldKeys = api;
})();
