'use strict';

// Codex `UsageLimitAdapter`.
//
// Codex documents no error/limit hook (config reference) and `codex login status` prints only the
// auth method, not the account. So this adapter is screen-only by construction: it has no
// `factFromHook`, no `selfContinueFromHook` and no `probeIdentity`. The single allowed input is the
// terminal text Codex prints -- the documented limit message from openai/codex issue #12299:
//
//   "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more
//    credits or try again at 1:36 PM. To continue this session, run codex resume <id>"
//
// Seat variants end with "try again in 4 days 2 hours 46 minutes." (a relative reset) or with
// "send a request to your admin" (no printed reset at all). We read nothing else: no file, no
// process, no provider-internal record.
//
// The message is longer than a terminal row, so it arrives WRAPPED over 2-3 rows (the real message
// is 125 characters; an 80-column terminal breaks it at ".../usage to p" / "urchase more credits or
// try again at 1:36 PM."). The wrap inserts no separator and may fall mid-word, so when a row opens
// the message we re-join it with the next rows BOTH with a space and with no separator and use the
// join that yields a well-formed reset phrase.

const { stripAnsi } = require('../../../workers/state-detectors/base');
const codexDetector = require('../../../workers/state-detectors/codex');
const { composerState, hasSelectorDialog } = require('../../terminal-composer');
// The shared screen-position rule (also used by the Claude Code adapter).
const { lineHashOf, isLastParagraphAboveComposer } = require('../screen-position');
const { parseResetText } = require('../reset-text');
const { validateAdapter } = require('../types');

/** How many trailing non-empty lines of the screen the limit message may occupy. */
const SCAN_LINES = 20;
/** How many following lines a wrapped message may continue onto. */
const WRAP_LINES = 3;

// The genuine message OPENS a row: Codex paints it as its own line, at most decorated by a glyph
// ("■ You've hit your usage limit…"). Anchor it so quoted text cannot produce a false fact: only
// whitespace and non-alphanumeric decoration may precede the phrase. The backtick is deliberately
// excluded from that decoration too, so a line that renders the message as an inline code span
// ("`You've hit your usage limit…`") is not read as the real thing either.
const LIMIT_MESSAGE_RE = /^[^A-Za-z0-9`]*you['’]ve hit your usage limit\b/i;

// The printed reset phrase, if any, in a well-formed shape:
//   "try again at 1:36 PM" (clock time)  |  "try again in 4 days 2 hours 46 minutes" (relative).
// It must be well-formed here so a mid-word wrap that only looks like a phrase -- "try again at 1:3"
// joined with " 6 PM" gives "try again at 1:3 6 PM", whose "1:3" is not a valid clock -- does NOT
// match, and the no-separator join ("try again at 1:36 PM") is preferred instead.
const RESET_PHRASE_RE = new RegExp(
  '\\btry again\\s+(?:at\\s+\\d{1,2}(?::\\d{2})?\\s*(?:a\\.?m|p\\.?m)'
  + '|in\\s+(?:\\d+\\s*(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?)\\b[\\s,]*)+)',
  'i',
);

// A paid way out is named when the message offers to purchase credits or to upgrade.
const PAID_OPTION_RE = /purchase more credits|\bupgrade\b/i;

/**
 * The trailing non-empty lines of a screen's text, ANSI-stripped. Pure; exported for tests.
 * @param {string} text
 * @param {number} [max]
 * @returns {string[]}
 */
function limitLines(text, max) {
  const bound = Number.isInteger(max) && max > 0 ? max : SCAN_LINES;
  // Split on newlines FIRST: `stripAnsi` drops control bytes including `\n`, so stripping the whole
  // buffer would fuse every line into one. Strip per line, as the provider detectors do.
  return String(text == null ? '' : text)
    .split('\n')
    .map((line) => stripAnsi(line).trim())
    .filter((line) => line.length > 0)
    .slice(-bound);
}

// `lineHashOf` and `isLastParagraphAboveComposer` live in `../screen-position` (shared with the Claude
// Code adapter, which needs the identical rule).

/**
 * Re-join a wrapped message that opens at `lines[start]`: it plus up to WRAP_LINES following
 * non-empty lines, in both the space-separated and the no-separator form (a terminal wrap inserts
 * no character and may split a word). The join stops early at a line that itself opens a new limit
 * message. Pure; exported for tests.
 * @param {string[]} lines
 * @param {number} start
 * @returns {{space: string, bare: string}}
 */
function joinLimitLines(lines, start) {
  let space = lines[start];
  let bare = lines[start];
  for (let i = start + 1; i < lines.length && i - start <= WRAP_LINES; i += 1) {
    const next = lines[i];
    if (LIMIT_MESSAGE_RE.test(next)) break;
    space = `${space} ${next}`;
    bare = `${bare}${next}`;
  }
  return { space, bare };
}

/**
 * Turn a screen into a limit fact, or null when it shows no limit message.
 * @param {{text: string, rows: Array|null}} screen
 * @param {number} at epoch ms the screen was read
 * @param {{timeZone?: string}} [opts]
 * @returns {import('../types').LimitFact|null}
 */
/**
 * The reset phrase to use from a wrapped message. Both joins are evaluated: a wrap may fall at a
 * space (the space join is right) or inside a word (the no-separator join is right). Among the joins
 * that produce a PARSING phrase we take the LONGEST phrase, so a truncation -- a wrap inside a unit
 * word makes the space join match only "try again in 4 days" -- can never win over the complete one.
 * @param {string} space
 * @param {string} bare
 * @param {number} at
 * @param {{timeZone?: string}} options
 * @returns {{resetText: string, resetsAtMs: number|null}}
 */
function bestResetPhrase(space, bare, at, options) {
  /** @type {Array<{resetText: string, resetsAtMs: number|null}>} */
  const candidates = [];
  for (const joined of [space, bare]) {
    const phrase = RESET_PHRASE_RE.exec(joined);
    if (!phrase) continue;
    const resetText = phrase[0].trim();
    const parsed = parseResetText(resetText, { now: at, timeZone: options.timeZone });
    candidates.push({ resetText, resetsAtMs: parsed.resetsAtMs });
  }
  if (candidates.length === 0) return { resetText: '', resetsAtMs: null };
  const parsing = candidates.filter((c) => c.resetsAtMs !== null);
  const pool = parsing.length > 0 ? parsing : candidates;
  pool.sort((a, b) => b.resetText.length - a.resetText.length);
  return pool[0];
}

/**
 * Turn a screen into a limit fact, or null when it shows no limit message.
 * @param {{text: string, rows: Array|null}} screen
 * @param {number} at epoch ms the screen was read
 * @param {{timeZone?: string}} [opts]
 * @returns {import('../types').LimitFact|null}
 */
function factFromScreen(screen, at, opts) {
  const options = opts || {};
  const text = screen && typeof screen.text === 'string' ? screen.text : '';
  const lines = limitLines(text);
  // Newest first: when two limit messages share the tail, the later one carries the current reset.
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!LIMIT_MESSAGE_RE.test(lines[i])) continue;
    const { space, bare } = joinLimitLines(lines, i);
    const best = bestResetPhrase(space, bare, at, options);
    return {
      providerId: 'codex',
      limitKind: 'unknown', // the message names no window
      resetsAtMs: best.resetsAtMs,
      resetText: best.resetText,
      // Either join may carry the paid wording when the wrap splits it mid-word.
      paidOptionOffered: PAID_OPTION_RE.test(space) || PAID_OPTION_RE.test(bare),
      source: 'screen',
      at,
      // The matched line's identity (`limitLines` index + sha256 prefix), so a later work
      // package can apply its freshness test.
      lineIndex: i,
      lineHash: lineHashOf(lines[i]),
      // The gate the service applies to a composer verdict — false when newer output
      // (a quote's following prose) sits between the message and the prompt row.
      lastParagraph: isLastParagraphAboveComposer(text, lineHashOf(lines[i])),
    };
  }
  return null;
}

/**
 * Read the screen's UI state. Codex shows no limit menu, so the only states are the composer,
 * a busy session and `unknown`.
 * @param {{text: string, rows: Array|null}} screen
 * @returns {import('../types').LimitUi}
 */
function readUi(screen) {
  const s = screen || {};
  const text = typeof s.text === 'string' ? s.text : '';
  const rows = Array.isArray(s.rows) ? s.rows : null;
  if (rows === null) return { ui: 'unknown', cancelKey: null, draft: null };
  if (codexDetector.detectActivelyGenerating(text)) {
    return { ui: 'unknown', cancelKey: null, draft: null };
  }
  if (hasSelectorDialog(rows)) return { ui: 'unknown', cancelKey: null, draft: null };
  const composer = composerState(rows);
  if (composer.row >= 0) return { ui: 'composer', cancelKey: null, draft: composer.text };
  return { ui: 'unknown', cancelKey: null, draft: null };
}

const adapter = {
  providerId: 'codex',
  // Codex is screen-only — its `readUi` only ever returns `composer`/`unknown`, so a
  // literal reading of the rule would deafen it entirely. It therefore declares `composer` as its claim verdict and
  // leans on the `lastParagraph` gate to reject a QUOTED copy of the message (the regex
  // also matches a quote inside an assistant message; tightening it would risk the real form, so the
  // position gate — not a narrower regex — is the guard).
  blockingUiStates: Object.freeze(['composer']),
  // The provider's human name for the typed excerpt line ("Codex limit · resets …").
  displayName: 'Codex',
  // The lane HARNESS this provider serves is `codex-cli` (the launcher's spelling,
  // lib/program/lane-launch.js#HARNESS_AGENT) while the adapter id is `codex` — the mapping is the
  // provider's own data, read through the registry's `adapterForHarness`, never a core table.
  harnesses: ['codex-cli'],
  resumeText: 'continue',
  selfContinues: false,
  readUi,
  factFromScreen,
};

// Catch a malformed literal adapter at load time, as claude-code.js does.
validateAdapter(adapter);

module.exports = Object.freeze({
  ...adapter,
  // Pure helpers, exported for tests (extra keys do not affect `validateAdapter`).
  limitLines,
  joinLimitLines,
  bestResetPhrase,
});
