'use strict';

// the pure transform that turns a
// viewport snapshot (lib/headless-term-service/parts/screen-read.js) into the `screen` field a
// subscribed reader receives on a `terminal-tail` frame.
//
// Additions to the snapshot, all derived generically:
//   * `links` -- every OSC 8 hyperlink target the mirror saw whose start row is inside the
//     viewport, unioned with every plain-text destination found in the viewport text, de-duplicated
//     by URL (an OSC 8 target wins) and capped.
//   * `interactive` -- whether the provider's own ready-composer predicate is currently NOT drawn,
//     read from the provider state detector over the viewport text. This is the same provider-level
//     predicate the submission gate uses; it is not a per-command or per-provider special case.
//   * `prompt` -- the generic screen-menu option block, or null when the screen draws
//     none. It is `lib/screen-prompt.js`'s "exactly one row differs" read over the same runs, so it
//     names no command, provider or phrase either. It is gated on `interactive`: while the ready
//     composer is on screen it is null, because a ready screen is not a menu, and while a turn is running it is null too, because a WORKING turn is not a menu either.
//
// The viewport text is what the reader sees, so all three additions describe exactly the drawn screen.

const urlLinks = require('../public/js/terminal-url-links');
const { detectScreenPrompt } = require('./screen-prompt');
const { fnv1a } = require('./terminal-fingerprint');

// The FNV-1a seed `fingerprintRows` uses (lib/terminal-fingerprint.js FNV_OFFSET), repeated here so the
// weak validator below hashes its own payload with the same function family but no dimensions header.
const FNV_OFFSET = 0x811c9dc5;

const MAX_LINKS = 8;
// A destination longer than this is not a link a phone can use, and a
// hostile or simply enormous token would otherwise inflate every frame. Anything longer is dropped —
// never truncated, because a truncated URL would point somewhere the terminal never drew.
const MAX_LINK_URL_LENGTH = 2048;
const HTTP_PREFIX_RE = /^https?:\/\//i;
// A character that may continue a URL that was hard-wrapped at the last column.
const URL_CONTINUATION_CHAR_RE = /[^\s"'<>`]/;

function _rowText(runs) {
  if (!Array.isArray(runs)) return '';
  let out = '';
  for (const run of runs) out += String((run && run[0]) || '');
  return out;
}

// Join rule: row i belongs to row i-1's logical line when the terminal wrapped it there, or
// when row i-1 is filled to the very last column and row i opens with a non-space URL character
// (the shape a writer produces when it hard-wraps a long destination itself).
function _continuesPrevious(rowTexts, wrapped, i, cols) {
  if (wrapped[i]) return true;
  const prev = rowTexts[i - 1];
  const cur = rowTexts[i];
  if (!prev || !cur) return false;
  const lastColumn = cols - 1;
  if (lastColumn < 0 || prev.length <= lastColumn) return false;
  const prevChar = prev[lastColumn];
  if (!prevChar || prevChar === ' ') return false;
  const firstChar = cur[0];
  if (!firstChar) return false;
  return URL_CONTINUATION_CHAR_RE.test(firstChar);
}

// Every logical line, each with a map from character offset back to {row, column} on the viewport.
function _logicalLines(rowTexts, wrapped, cols) {
  const lines = [];
  let current = null;
  for (let i = 0; i < rowTexts.length; i += 1) {
    const text = rowTexts[i];
    const join = current && i > 0 && _continuesPrevious(rowTexts, wrapped, i, cols);
    if (!join) { current = { text: '', positions: [] }; lines.push(current); }
    for (let c = 0; c < text.length; c += 1) {
      current.text += text[c];
      current.positions.push({ row: i, col: c });
    }
  }
  return lines;
}

function _textLinks(rowTexts, wrapped, cols) {
  const links = [];
  for (const line of _logicalLines(rowTexts, wrapped, cols)) {
    for (const found of urlLinks.findUrls(line.text)) {
      const url = String(found.text || '');
      if (!HTTP_PREFIX_RE.test(url)) continue;
      const at = line.positions[found.start] || null;
      links.push({ url, row: at ? at.row : 0, col: at ? at.col : 0, source: 'text' });
    }
  }
  return links;
}

function _oscLinks(snapshot, rowTexts) {
  const raw = snapshot && Array.isArray(snapshot.oscLinks) ? snapshot.oscLinks : [];
  const links = [];
  for (const item of raw) {
    const url = String((item && item.uri) || '');
    if (!url || !HTTP_PREFIX_RE.test(url)) continue;
    const row = Math.max(0, Number(item && item.row) || 0);
    const rowText = rowTexts[row] || '';
    const found = rowText.indexOf(url);
    links.push({ url, row, col: found > 0 ? found : 0, source: 'osc8' });
  }
  return links;
}

function _unionLinks(textLinks, oscLinks) {
  const byUrl = new Map();
  for (const link of textLinks) byUrl.set(link.url, link);
  // An OSC 8 target is the terminal's own link, so it wins over a text match for the same URL.
  for (const link of oscLinks) byUrl.set(link.url, link);
  return Array.from(byUrl.values())
    // One over-long destination is dropped here, at the single point both sources funnel through.
    .filter((link) => link.url.length <= MAX_LINK_URL_LENGTH)
    .sort((a, b) => (a.row - b.row) || (a.col - b.col))
    .slice(0, MAX_LINKS);
}

// The provider's own "ready composer is drawn" predicate, if it publishes one. A detector that
// publishes none cannot answer the question, and the caller reports `unknown` rather than guessing.
function _composerPredicate(detector) {
  if (!detector || typeof detector !== 'object') return null;
  if (typeof detector.detectComposerDrawn === 'function') {
    return (text) => !!detector.detectComposerDrawn(text, { seedProvenance: 'live' });
  }
  if (typeof detector.detectReadyComposer === 'function') {
    return (text) => !!detector.detectReadyComposer(text);
  }
  if (typeof detector.detectTurnFinished === 'function') {
    return (text) => !!detector.detectTurnFinished(text);
  }
  return null;
}

// The provider's own "is a turn running right now" predicate, if it publishes one. Every detector in
// workers/state-detectors/ exports `detectActivelyGenerating`; a detector that publishes none cannot
// answer the question, so the verdict is the coarser `screen` rather than a guess.
function _generatingPredicate(detector) {
  if (!detector || typeof detector !== 'object') return null;
  if (typeof detector.detectActivelyGenerating === 'function') {
    return (text) => !!detector.detectActivelyGenerating(text);
  }
  return null;
}

const UNKNOWN_INTERACTIVE = Object.freeze({ active: null, reason: 'unknown', screenClass: 'unknown' });

/**
 * Which of the four screen classes is the terminal showing?
 *
 * Order:
 *   1. the provider's ready composer is drawn AND the provider is not generating → `ready`, active:false;
 *   2. `detectWaitingInput` is non-null → `prompt`, active:true, reason `blocking_prompt`;
 *   3. `detectActivelyGenerating` is true → `working`, active:false, reason `working`;
 *   4. otherwise → `screen`, active:true, reason `composer_absent`.
 * A detector that publishes no composer predicate (or an agent that needs none) is `unknown`.
 *
 * @returns {{active: boolean|null, reason: null|'working'|'blocking_prompt'|'composer_absent'|'menu'|'unknown',
 *            screenClass: 'ready'|'working'|'prompt'|'screen'|'unknown'}}
 */
function buildInteractive(viewportText, options = {}) {
  if (!options.agentRequiresReadyPrompt) return { ...UNKNOWN_INTERACTIVE };
  const detector = options.detector;
  const drawn = _composerPredicate(detector);
  if (!drawn) return { ...UNKNOWN_INTERACTIVE };
  const generating = _generatingPredicate(detector);
  const text = String(viewportText || '');
  let isDrawn = false;
  let isGenerating = false;
  try {
    isDrawn = drawn(text);
    if (generating) isGenerating = generating(text);
  } catch (error) {
    if (typeof options.reportDiagnostic === 'function') {
      try {
        options.reportDiagnostic(options.sessionId || '', 'screen-wire-composer-detection-error', {
          detector: String((detector && detector.id) || ''),
          error: (error && error.message) || String(error),
        });
      } catch { /* expected: a diagnostic write must never affect the verdict it is reporting */ }
    }
    return { ...UNKNOWN_INTERACTIVE };
  }
  // (1) A drawn composer on a turn that is NOT generating is the ready screen.
  if (isDrawn && !isGenerating) return { active: false, reason: null, screenClass: 'ready' };
  let waiting = null;
  try {
    waiting = typeof detector.detectWaitingInput === 'function' ? detector.detectWaitingInput(text) : null;
  } catch {
    // HANDLE: a detector that cannot classify the prompt leaves `waiting` null, so the verdict
    // degrades to the coarser class instead of failing the frame.
    waiting = null;
  }
  // (2) A blocking prompt wins over a running spinner (a permission prompt appears mid-turn).
  if (waiting) return { active: true, reason: 'blocking_prompt', screenClass: 'prompt' };
  // (3) A working turn is NOT interactive — it raises no banner and Close writes nothing.
  if (isGenerating) return { active: false, reason: 'working', screenClass: 'working' };
  // (4) anything else (a panel, a login URL, a status dialog) is interactive.
  return { active: true, reason: 'composer_absent', screenClass: 'screen' };
}

/**
 * The validator a screen input's precondition uses — the screen CLASS alone, except for
 * a `prompt`, where it also folds in the prompt rows and the highlighted row, and `unknown`, where it
 * folds in the viewport fingerprint. Churn outside the prompt (spinners, timers, footers, the
 * auto-update banner) does not change a `prompt`/`ready`/`working`/`screen` validator, so it never
 * refuses a tap for the wrong reason; a changed menu, a moved highlight or a changed class does.
 *
 * `unknown` must keep a STRONG validator. It is the one class whose detector
 * publishes no predicate (a plain shell, a provider without a composer predicate), so the bare class
 * string would be a CONSTANT and every tap's `seen_validator` would match — the guard would be OFF
 * exactly where the viewport fingerprint that had protected those sessions was removed. So `unknown`
 * folds the fingerprint back in (`'unknown:' + fingerprint`); a snapshot carrying no fingerprint
 * degrades to the bare class rather than fabricating one.
 *
 * @param {'ready'|'working'|'prompt'|'screen'|'unknown'} screenClass
 * @param {null|{rows: Array<{text: string}>, selectedRow: number}} prompt
 * @param {string} [fingerprint]  the viewport fingerprint (`screen.fingerprint`) — read only for `unknown`
 * @returns {string}
 */
function screenValidator(screenClass, prompt, fingerprint) {
  if (prompt && Array.isArray(prompt.rows)) {
    const rows = prompt.rows.map((row) => String((row && row.text) == null ? '' : row.text)).join('\n');
    const selectedRow = Number.isInteger(prompt.selectedRow) ? prompt.selectedRow : -1;
    return 'prompt:' + fnv1a(rows + '|' + selectedRow, FNV_OFFSET).toString(16);
  }
  const screenClassValue = String(screenClass || 'unknown');
  if (screenClassValue === 'unknown') {
    const fp = fingerprint == null ? '' : String(fingerprint);
    return fp ? 'unknown:' + fp : 'unknown';
  }
  return screenClassValue;
}

/**
 * @param {object} snapshot  a readScreen() result
 * @param {{detector?: object, agentRequiresReadyPrompt?: boolean,
 *          reportDiagnostic?: Function, sessionId?: string}} [options]
 * @returns {object|null} the snapshot without its raw OSC ring, plus `links`, `interactive`,
 *   `prompt` and `validator`
 */
function buildScreenWire(snapshot, options = {}) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const { oscLinks: _rawOscLinks, ...rest } = snapshot;
  const rowTexts = Array.isArray(rest.lines) ? rest.lines.map(_rowText) : [];
  const wrapped = Array.isArray(rest.wrapped) ? rest.wrapped : [];
  const cols = Math.max(0, Number(rest.cols) || 0);
  const links = _unionLinks(
    _textLinks(rowTexts, wrapped, cols),
    _oscLinks(snapshot, rowTexts),
  );
  const interactive = buildInteractive(rowTexts.join('\n'), options);
  // Two classes are NOT a menu, so `prompt` is null no matter what the detector sees. The gate lives
  // here, next to the `interactive` it reads, so the two can never disagree.
  //   * `ready`: a ready composer is not a menu.
  //   * `working`: a running turn is not a menu. A
  //     wrapped assistant reply — a coloured `●` bullet on its first row and hang-indented continuation
  //     rows — is EXACTLY the generic detector's "exactly one row differs" shape (rule a), so its upgrade
  //     turned the incident's one reply paragraph into three bordered option rows and turned the phone's
  //     Close into an Esc that interrupted the turn. A real mid-turn approval is still found: the
  //     provider's own `detectWaitingInput` is asked BEFORE `working` (buildInteractive step 2) and
  //     returns `blocking_prompt`, which this gate does not touch. `screen`/`unknown` still run the
  //     detector under its own rules.
  const isMenuFree = interactive.screenClass === 'ready' || interactive.screenClass === 'working';
  const prompt = isMenuFree ? null : detectScreenPrompt(rest.lines, cols, rest.cursor);
  if (prompt) {
    // A detected menu on an answerable screen (`screen`/`unknown`) upgrades the class to `prompt`; a
    // blocking prompt keeps its own reason, and a menu found there reads as `menu`.
    interactive.screenClass = 'prompt';
    interactive.active = true;
    if (interactive.reason !== 'blocking_prompt') interactive.reason = 'menu';
  }
  // The snapshot's own fingerprint rides into the validator so the `unknown` class
  // stays strong (see `screenValidator`); the other classes ignore it (class alone).
  return { ...rest, links, interactive, prompt, validator: screenValidator(interactive.screenClass, prompt, rest.fingerprint) };
}

module.exports = {
  buildScreenWire,
  buildInteractive,
  screenValidator,
  MAX_LINKS,
  MAX_LINK_URL_LENGTH,
  _internal: { _rowText, _logicalLines, _textLinks, _oscLinks, _unionLinks, _composerPredicate, _generatingPredicate },
};
