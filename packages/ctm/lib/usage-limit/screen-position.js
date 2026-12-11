'use strict';

// Shared screen-position rule for the usage-limit adapters.
//
// Both adapters ask the identical question of a painted screen: is the matched limit line the LAST
// paragraph above the composer prompt row? A genuine limit "sits at its composer" with its message
// directly above the prompt, whereas a STALE line
// has newer output painted below it, so it is no longer the last paragraph and is not evidence of the
// current state. The answer is purely about the text, so it lives here ONCE rather than
// byte-identical in both adapters.
//
// This is a CORE file (`lib/usage-limit/`, not `adapters/`), so it must not touch the machine: it reads
// no file and spawns nothing, and uses only `node:crypto` for the line identity (see
// tests/usage-limit-sources.test.js).

const { createHash } = require('node:crypto');
const { stripAnsi } = require('../../workers/state-detectors/base');
// The composer prompt-row glyphs, the SHARED rule `composerState` already uses. Never re-declare a
// second prompt grammar here.
const { PROMPT_GLYPH_RE } = require('../terminal-composer');

// A limit message at 80 columns wraps to 2 rows; 3 leaves room for a narrow pane. A 4th consecutive
// non-blank line directly after the matched line is therefore newer output, not that message's own wrap.
const MAX_WRAP_CONTINUATION = 3;

// A pure horizontal rule / box-drawing line — chrome, never content. Unicode box drawing (U+2500–U+257F)
// and block elements (U+2580–U+259F) plus the ASCII rule characters; nothing alphanumeric can match, so
// a rule line is never mistaken for output.
const RULE_LINE_RE = /^[\s─-▟\-=_]+$/;

/**
 * A stable 16-hex identity for a screen line (ANSI-stripped), so the service can tell a
 * re-read of the same bytes from genuinely new output. PURE.
 * @param {string} line
 * @returns {string} sha256 of the line, first 16 hex
 */
function lineHashOf(line) {
  return createHash('sha256').update(stripAnsi(line)).digest('hex').slice(0, 16);
}

/**
 * True when the limit line whose content hashes to `lineHash` is the LAST paragraph
 * above the composer prompt row.
 *
 * The prompt row is found with the SAME glyph rule `readUi` uses (`composerState` -> `PROMPT_GLYPH_RE`),
 * never a second prompt grammar. The matched line is located ABOVE the prompt row newest-copy-first (the
 * copy nearest the prompt is the one that describes the current state, matching `limitMessageOf`). From
 * the matched line downwards at most `MAX_WRAP_CONTINUATION` of its own wrapped continuation lines —
 * consecutive non-blank, non-rule lines — are allowed; every line AFTER those, up to the prompt row, must
 * be blank or a pure rule line. Lines BELOW the prompt row (the footer/status line) are ignored. PURE.
 * @param {string} text the screen text
 * @param {string} lineHash the matched limit line's identity (sha256 prefix)
 * @returns {boolean}
 */
function isLastParagraphAboveComposer(text, lineHash) {
  const raw = String(text == null ? '' : text).split('\n').map((line) => stripAnsi(line).trim());
  // The composer prompt row: the last raw line carrying the shared prompt glyph.
  let promptRow = -1;
  for (let i = raw.length - 1; i >= 0; i -= 1) {
    if (PROMPT_GLYPH_RE.test(raw[i])) {
      promptRow = i;
      break;
    }
  }
  if (promptRow < 0) return false;
  // Locate the matched line ABOVE the prompt row, newest copy first: when the same bytes appear twice,
  // the copy nearest the prompt is the current one.
  let matched = -1;
  for (let i = promptRow - 1; i >= 0; i -= 1) {
    if (raw[i] && lineHashOf(raw[i]) === lineHash) {
      matched = i;
      break;
    }
  }
  if (matched < 0) return false;
  // The matched line's own wrapped continuation lines: consecutive non-blank, non-rule lines directly
  // after it, bounded by MAX_WRAP_CONTINUATION ...
  let wraps = 0;
  let i = matched + 1;
  for (; i < promptRow; i += 1) {
    if (!raw[i] || RULE_LINE_RE.test(raw[i])) break;
    wraps += 1;
    if (wraps > MAX_WRAP_CONTINUATION) return false;
  }
  // ... after which every line up to the prompt row must be blank or a pure rule line.
  for (; i < promptRow; i += 1) {
    if (raw[i] && !RULE_LINE_RE.test(raw[i])) return false;
  }
  return true;
}

module.exports = {
  MAX_WRAP_CONTINUATION,
  RULE_LINE_RE,
  lineHashOf,
  isLastParagraphAboveComposer,
};
