'use strict';

// Server-side detection and keystroke planning for interactive terminal choice
// menus (Claude/Codex/etc. numbered selectors). This mirrors the phone client's
// detection in public/m/app.js (terminalChoiceOptionFromLine / extractLiveTerminalChoice)
// so the two agree on what the menu is — but here it runs against the authoritative
// headless xterm buffer and produces the keystrokes that actually drive the agent.
//
// Why this exists: phone selection taps used to be routed through the free-form
// reply pipeline (session.send_message), which is blocked/swallowed when the agent
// is parked on a menu. CTM already drives live prompts elsewhere by writing keys to
// the PTY (Esc, prompt-history arrows, approval keystrokes). This module is the
// menu-aware equivalent: read the live options, find the highlight, and move it to
// the tapped option with arrow keys + Enter (with a number-key fallback).

const SELECTOR_RE = /^(?:›|❯|➜|▶|▸)\s*(.+)$/;
// The multi-select form's unnumbered control row. Its label is one of these two words and
// nothing else; everything else about it is structural (see controlRowFromLine).
const CONTROL_ROW_LABEL_RE = /^(next|submit)$/i;
const NUMBERED_RE = /^(\d{1,2})[.)]\s+(.+)$/;
const CHECKBOX_PREFIX_RE = /^\[\s*([ xX✓✔])\s*\]\s*/;
const CHECKBOX_GLYPH_RE = /^([☐□☑☒✓✔])\s*/;
const SUBMIT_CONTROL_RE = /(?:^|[\s✓✔])submit\s*(?:→|$|\b)/i;

function stripAnsi(value) {
  return String(value || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

function normalizeLine(line) {
  return stripAnsi(String(line || '')).replace(/\u00a0/g, " ").replace(/\s+$/, '');
}

function checkboxFromLabel(label) {
  const raw = String(label || '').trim();
  let match = raw.match(CHECKBOX_PREFIX_RE);
  if (match) {
    const marker = match[1];
    return {
      checkbox: true,
      checked: /[xX✓✔]/.test(marker),
      label: raw.slice(match[0].length).trim(),
      rawLabel: raw,
    };
  }
  match = raw.match(CHECKBOX_GLYPH_RE);
  if (match) {
    return {
      checkbox: true,
      checked: /[☑☒✓✔]/.test(match[1]),
      label: raw.slice(match[0].length).trim(),
      rawLabel: raw,
    };
  }
  return { checkbox: false, checked: false, label: raw, rawLabel: raw };
}

function fingerprintLabel(label) {
  return checkboxFromLabel(label).label.replace(/\s+/g, ' ').trim();
}

// Parse a single buffer line into a numbered option, capturing whether it is the
// currently highlighted row (prefixed by a selector glyph like ❯).
// A widget rendered inside a box frame prefixes (and suffixes) each row with a
// vertical border ("│ ❯ 1. Moderate │"). Strip surrounding box-frame chars so a
// boxed menu parses like a borderless one — otherwise the leading │ defeats both
// SELECTOR_RE and NUMBERED_RE and the whole AskUserQuestion classifies as `none`,
// stranding a stale approval banner over it.
const BOX_BORDER_PREFIX_RE = /^[│┃║▏▕|]\s*/;
const BOX_BORDER_SUFFIX_RE = /\s*[│┃║▏▕|]$/;

// Claude Code's /model and Codex's picker draw TWO columns on one option row: the
// model NAME, then its DESCRIPTION, separated by a run of spaces:
//   "  ❯ 2. Opus ✔                 Opus 5.5 · Best for everyday, complex tasks"
// The gap is the ONLY column boundary, so split on it: label = name, description =
// the rest. Without the split the whole row (name + description) became the label,
// so the phone card printed the name twice ("Opus ✔ Opus 5.5 · …"). A single-column
// row (every other menu) has no 2+-space gap and is returned untouched.
const OPTION_COLUMN_GAP_RE = /\s{2,}/;
function splitOptionColumns(text) {
  const columns = String(text || '').split(OPTION_COLUMN_GAP_RE).map((part) => part.trim()).filter(Boolean);
  if (columns.length < 2) return { name: String(text || '').trim(), description: '' };
  return { name: columns[0], description: columns.slice(1).join(' ') };
}

function choiceOptionFromLine(line) {
  const raw = normalizeLine(line).trim().replace(BOX_BORDER_PREFIX_RE, '').replace(BOX_BORDER_SUFFIX_RE, '').trim();
  if (!raw) return null;
  const selector = raw.match(SELECTOR_RE);
  const text = selector ? selector[1].trim() : raw;
  const numbered = text.match(NUMBERED_RE);
  if (!numbered) return null;
  const columns = splitOptionColumns(numbered[2]);
  const parsed = checkboxFromLabel(columns.name);
  const label = parsed.label;
  if (!label) return null;
  return {
    value: numbered[1],
    label,
    rawLabel: parsed.rawLabel,
    checkbox: parsed.checkbox,
    checked: parsed.checked,
    selected: !!selector,
    text,
    description: columns.description,
  };
}

// Window (in buffer rows) we scan above/below the highlighted row for sibling
// options. Claude's AskUserQuestion widget puts a description line (sometimes
// wrapped to two) under every option plus a divider before the trailing
// "Chat about this", so a tight window drops real options. 12 comfortably spans
// a 5-6 option menu with descriptions while staying local to the menu block.
const OPTION_SCAN_RADIUS = 12;
function optionsNear(lines, selectedRow) {
  const options = [];
  const start = Math.max(0, selectedRow - OPTION_SCAN_RADIUS);
  const end = Math.min(lines.length - 1, selectedRow + OPTION_SCAN_RADIUS);
  for (let row = start; row <= end; row += 1) {
    const option = choiceOptionFromLine(lines[row]);
    if (!option) continue;
    options.push({ ...option, row });
  }
  return options;
}

// Keep only the contiguous ascending run of ordinals that contains the highlighted
// row (…, n-1, n, n+1, …), walking outward from it through the row-ordered
// candidates.
//
// Why: optionsNear() takes every numbered line in a 12-row window, and an agent's
// own answer frequently ends in a NUMBERED PROSE LIST directly above the menu
// ("Two things you should know: 1. … 2. …"). Those lines parse as options, so a
// 3-option resume menu reported 5 options with a DUPLICATE value "1"; a tap on
// "Resume from summary" matched the prose "1." (ordinal 0) instead of the menu's
// (ordinal 2), planned two ARROW_UPs, moved the live highlight the wrong way, and
// the closed-loop verify then refused to commit — leaving the card up so the user
// clicked the same option forever. Anchoring on the highlight stops the walk at the
// first number that doesn't continue the sequence, which is exactly where prose ends
// and the widget begins. Unnumbered rows (descriptions, dividers, blanks) are not
// candidates, so they don't break a run.
function menuRunAround(candidates, selectedRow) {
  const anchor = candidates.findIndex((option) => option.row === selectedRow);
  if (anchor < 0) return [];
  const run = [candidates[anchor]];
  let expected = Number(candidates[anchor].value);
  for (let i = anchor - 1; i >= 0; i -= 1) {
    if (Number(candidates[i].value) !== expected - 1) break;
    expected -= 1;
    run.unshift(candidates[i]);
  }
  expected = Number(candidates[anchor].value);
  for (let i = anchor + 1; i < candidates.length; i += 1) {
    if (Number(candidates[i].value) !== expected + 1) break;
    expected += 1;
    run.push(candidates[i]);
  }
  return run;
}

// A row qualifies as the menu's selected row when it is a highlighted numbered
// option that sits in a run with at least one more numbered option (so neither a
// lone "❯ 1. foo" in prose nor a highlighted line adjacent to an unrelated numbered
// list is mistaken for a menu).
function isSelectorRow(lines, row) {
  const option = choiceOptionFromLine(lines[row]);
  if (!option || !option.selected) return false;
  return menuRunAround(optionsNear(lines, row), row).length >= 2;
}

// Deterministic short fingerprint over the option set (value+label, in order).
// Mirrored byte-for-byte in public/m/app.js so client and server agree on whether
// the menu the user tapped still matches the live menu. FNV-1a (no Node crypto, so
// the browser can compute the identical value).
function choiceFingerprint(options) {
  const basis = (Array.isArray(options) ? options : [])
    .map((option) => `${option.value}:${fingerprintLabel(option.label || option.rawLabel || '')}`)
    .join('|');
  let hash = 0x811c9dc5;
  for (let i = 0; i < basis.length; i += 1) {
    hash ^= basis.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function hasSubmitControl(lines) {
  return (Array.isArray(lines) ? lines : []).some((line) => SUBMIT_CONTROL_RE.test(normalizeLine(line)));
}

// Extract the active choice menu from raw terminal text. Returns null when no
// numbered selection menu is present. `selectedIndex` is the ordinal of the
// highlighted option within `options` (not a buffer row), which is what the
// keystroke planner navigates against.
const DIVIDER_ROW_RE = /^[\s─━═│┃┌┐└┘├┤┬┴┼╭╮╰╯\-_=]*$/;
const PROMPT_GLYPH_ROW_RE = /^[›❯➜▶▸>](?:\s|$)/;
// The composer/echo row test, identical to lib/terminal-composer.js PROMPT_GLYPH_RE (leading
// whitespace allowed here because frameStrippedRow keeps the indent). Kept local rather than required
// from terminal-composer — that module requires THIS one, so importing it back would be circular.
const PROMPT_GLYPH_RE = /^\s*(?:›|❯|➜|▶|▸|>)(?:\s|$)/;

// Live-choice rule ────────────────────────────
// Shape alone is not evidence of a live menu: Claude Code echoes the owner's own submitted prompt in
// its transcript with a leading `❯ `, so a numbered reply reads as a highlighted option block. A live
// dialog is identified instead by what only a live dialog draws — its key-hint FOOTER — with
// nothing of the conversation between the options and that footer and no composer below it.
const DIALOG_FOOTER_RE =
  /^(?:press\s+)?(?:esc(?:ape)?\s+(?:to\s+)?(?:cancel|exit|go back|close|clear|dismiss|skip)|enter\s+(?:to\s+)?(?:confirm|select|submit|choose|continue))\b/i;
// "✻ Cooked for 1m 9s · done 12:51 PM".
const STATUS_LINE_RE = /^[✻✶✳✢·*]\s*\S+\s+for\s+\d+[smh]/;
// An assistant transcript row (the reply glyph Claude/Codex draw on their own output).
const TRANSCRIPT_ROW_RE = /^[●⎿]/;
const FREE_TEXT_LABEL_RE = /^(?:type something\.?$|other\b)/i;
const SUBMIT_ANSWERS_RE = /^submit answers$/i;
// The review step's title on 2.1.330 (which no longer draws a "Ready to submit your answers?"
// line). The old string stays an accepted RECAP ANCHOR (REVIEW_TITLE_LEGACY) so the 2.1.288
// captures keep parsing.
const REVIEW_TITLE = 'Review your answers';
const REVIEW_TITLE_LEGACY = 'Ready to submit your answers?';
// The warning row 2.1.330 draws above an incomplete recap; the glyph is optional.
const UNANSWERED_WARNING_RE = /some questions are unanswered/i;

// A row's text with box-frame borders removed and its indent kept (indent = leading spaces after the border).
function frameStrippedRow(line) {
  return normalizeLine(line).replace(/^[│┃║▏▕|]/, '').replace(/\s*[│┃║▏▕|]$/, '');
}

// A composer/echo row: the prompt glyph leading the row and the row not itself a numbered option
// (the same definition lib/terminal-composer.js uses). Box-frame rows are stripped first so `│ ❯ │`
// counts.
function isComposerRow(line) {
  return PROMPT_GLYPH_RE.test(frameStrippedRow(line)) && !choiceOptionFromLine(line);
}

// A footer-hint row's text matches when its trimmed text — or any `·`-separated segment of it —
// starts a dialog key hint ("Enter to select · Tab/Arrow keys to navigate · Esc to cancel").
function rowMatchesDialogFooter(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return false;
  if (DIALOG_FOOTER_RE.test(trimmed)) return true;
  for (const segment of trimmed.split('·')) {
    if (DIALOG_FOOTER_RE.test(segment.trim())) return true;
  }
  return false;
}

/**
 * Index of the first footer-hint row after `afterRow`, or -1. A row matches when its trimmed text, or
 * any segment after a "·" separator, matches DIALOG_FOOTER_RE; a hint wrapped over two rows counts too
 * (row n joined with n+1 — the WRAP is the only reason the join exists, so it is tested as a whole
 * against DIALOG_FOOTER_RE and cannot reach a hint that starts in the middle of row n: anchoring is the
 * point of the rule). The first row of a wrap must carry text, so an empty row above a hint is not
 * itself reported as the hint's row.
 * @param {string[]} lines
 * @param {number} afterRow
 * @returns {number}
 */
function dialogFooterRow(lines, afterRow) {
  const rows = Array.isArray(lines) ? lines : [];
  for (let row = afterRow + 1; row < rows.length; row += 1) {
    const text = frameStrippedRow(rows[row]).trim();
    if (rowMatchesDialogFooter(text)) return row;
    if (text && row + 1 < rows.length) {
      const next = frameStrippedRow(rows[row + 1]).trim();
      if (DIALOG_FOOTER_RE.test(`${text} ${next}`.trim())) return row;
    }
  }
  return -1;
}

/**
 * Liveness rule for a candidate option block whose options span [firstRow, lastRow].
 * @param {string[]} lines
 * @param {number} firstRow
 * @param {number} lastRow
 * @returns {boolean}
 */
function isLiveChoiceBlock(lines, firstRow, lastRow) {
  const rows = Array.isArray(lines) ? lines : [];
  if (!Number.isInteger(firstRow) || !Number.isInteger(lastRow)) return false;
  if (firstRow < 0 || lastRow < firstRow || lastRow >= rows.length) return false;

  // A footer hint after the last option row.
  const footer = dialogFooterRow(rows, lastRow);
  if (footer < 0) return false;

  // Nothing of the conversation strictly between the first option row and the footer row. The
  // block's own rows are options, not conversation: a numbered run's rows parse as options, and an
  // unnumbered run's rows are the ones spanned by [firstRow, lastRow].
  for (let row = firstRow + 1; row < footer; row += 1) {
    if (row <= lastRow) continue;
    if (choiceOptionFromLine(rows[row])) continue;
    const text = frameStrippedRow(rows[row]).trim();
    if (!text) continue;
    if (isComposerRow(rows[row])) return false;
    if (TRANSCRIPT_ROW_RE.test(text)) return false;
    if (STATUS_LINE_RE.test(text)) return false;
  }

  // No composer row after the footer — a live dialog replaces the composer; a composer below
  // means the dialog closed and the block is history.
  return !composerRowAfter(rows, footer);
}

// True when a composer row sits below `afterRow` (the dialog closed; the block is history).
function composerRowAfter(lines, afterRow) {
  const rows = Array.isArray(lines) ? lines : [];
  for (let row = afterRow + 1; row < rows.length; row += 1) {
    if (isComposerRow(rows[row])) return true;
  }
  return false;
}

// The question line: nearest non-blank row above the first option, bridging at most one blank row.
// Never a divider or a prompt-glyph row (the user's own echoed prompt). '' when none.
function questionTitleAbove(lines, firstOptionRow) {
  let row = firstOptionRow - 1;
  if (row >= 0 && !frameStrippedRow(lines[row]).trim()) row -= 1;
  if (row < 0) return '';
  const text = frameStrippedRow(lines[row]).trim();
  if (!text || DIVIDER_ROW_RE.test(text) || PROMPT_GLYPH_ROW_RE.test(text)) return '';
  // A CLI status line ("✻ Cooked for 1m 9s · done 12:51 PM") is never a question title.
  if (STATUS_LINE_RE.test(text)) return '';
  return text;
}

// The indented non-option rows directly under an option row, joined with a space. The unnumbered
// "Next" control row of a multi-select form is not a description.
function optionDescriptionBelow(lines, optionRow) {
  const parts = [];
  for (let row = optionRow + 1; row < lines.length; row += 1) {
    const stripped = frameStrippedRow(lines[row]);
    const text = stripped.trim();
    if (!text || DIVIDER_ROW_RE.test(text) || choiceOptionFromLine(lines[row])) break;
    if (stripped.length - stripped.trimStart().length < 3) break;
    if (/^(?:next|submit)$/i.test(text)) break;
    parts.push(text);
  }
  return parts.join(' ');
}

// Review step: "● <question>" / "→ <answer>" pairs, on 2.1.288 under "Ready to submit your answers?"
// and on 2.1.330 under "Review your answers" with no legacy line at all. The block runs from the
// EARLIEST accepted heading to the first numbered option row after it, so both versions parse.
// @returns {[{question: string, answer: string}]} empty when not on the review step
function extractQuestionRecap(lines) {
  const rows = (Array.isArray(lines) ? lines : []).map((line) => frameStrippedRow(line).trim());
  let start = -1;
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i] === REVIEW_TITLE || rows[i] === REVIEW_TITLE_LEGACY) { start = i; break; }
  }
  if (start < 0) return [];
  let end = rows.length;
  for (let i = start + 1; i < rows.length; i += 1) {
    if (choiceOptionFromLine(lines[i])) { end = i; break; }
  }
  const recap = [];
  for (let i = start; i < end; i += 1) {
    const question = rows[i].match(/^[●•]\s+(.+)$/);
    if (!question) continue;
    let next = i + 1;
    while (next < end && !rows[next]) next += 1;
    const answer = next < end && rows[next].match(/^[→➜]\s*(.+)$/);
    if (answer) recap.push({ question: question[1].trim(), answer: answer[1].trim() });
  }
  return recap;
}

// 2.1.330 draws "⚠ Some questions are unanswered" on a review with gaps. Glyph optional.
function hasUnansweredWarning(lines) {
  return (Array.isArray(lines) ? lines : []).some((line) => UNANSWERED_WARNING_RE.test(frameStrippedRow(line)));
}

// The unnumbered control row of a multi-select form — "     Next" / "❯    Next" / "     Submit".
// Structural, never word-order dependent beyond the two labels: the row must carry a label indented
// to the option column (an unhighlighted row is indented; a highlighted one has the selector glyph
// standing in for the leading indent) and read EXACTLY Next or Submit.
// @returns {null | { label: 'Next'|'Submit', selected: boolean }}
function controlRowFromLine(line) {
  const stripped = frameStrippedRow(line);
  const trimmed = stripped.trim();
  if (!trimmed) return null;
  const selector = trimmed.match(SELECTOR_RE);
  const text = selector ? selector[1].trim() : trimmed;
  const match = text.match(CONTROL_ROW_LABEL_RE);
  if (!match) return null;
  // The label's column: leading indent, plus the selector glyph and its gap when highlighted.
  const column = firstNonSpaceIndex(stripped) + (selector ? selector[0].length - selector[1].length : 0);
  if (column < 1) return null; // flush-left prose ("Next", "Submit") is not the control row
  return { label: /^next$/i.test(match[1]) ? 'Next' : 'Submit', selected: !!selector };
}

// The control row of a multi-select form sits DIRECTLY under its last checkbox option.
// @returns {null | { label: 'Next'|'Submit', selected: boolean }} null when this is not a checkbox form
function findControlRow(lines, optionRows) {
  const rows = Array.isArray(optionRows) ? optionRows : [];
  const checkboxes = rows.filter((option) => option && option.checkbox);
  if (!checkboxes.length) return null;
  const lastCheckboxRow = checkboxes[checkboxes.length - 1].row;
  if (!Number.isInteger(lastCheckboxRow) || lastCheckboxRow + 1 >= lines.length) return null;
  return controlRowFromLine(lines[lastCheckboxRow + 1]);
}

// A highlighted control row is a valid menu anchor: the highlight is on the control row, so
// no numbered row is selected and the ordinary anchor search finds nothing. The menu is the numbered
// run that ends at the last checkbox option directly above the control row.
// @returns {null | { run: object[], control: object }} the option run (row-ordered) and its control row
function controlAnchorMenu(lines, controlRow) {
  const control = controlRowFromLine(lines[controlRow]);
  if (!control || !control.selected) return null;
  const prevRow = controlRow - 1;
  if (prevRow < 0) return null;
  const prev = choiceOptionFromLine(lines[prevRow]);
  if (!prev || !prev.checkbox) return null;
  const run = menuRunAround(optionsNear(lines, controlRow).sort((a, b) => a.row - b.row), prevRow);
  if (run.length < 2) return null;
  return { run, control };
}

function extractNumberedChoice(allLines) {
  // With a question tab strip, the menu is only ever BELOW it: rows above are the user's own prompt,
  // which can contain a numbered list or a "❯ 2. …" echo.
  const flow = extractQuestionFlow(allLines);
  const lines = flow ? allLines.slice(flow.row + 1) : allLines;
  let selectedRow = -1;
  let controlAnchor = null;
  for (let row = 0; row < lines.length; row += 1) {
    if (isSelectorRow(lines, row)) { selectedRow = row; break; }
    // A highlighted control row is a menu anchor in its own right.
    if (!controlAnchor) controlAnchor = controlAnchorMenu(lines, row);
  }
  let near = null;
  if (selectedRow >= 0) {
    near = menuRunAround(optionsNear(lines, selectedRow).sort((a, b) => a.row - b.row), selectedRow);
    if (near.length < 2) near = null;
  } else if (controlAnchor) {
    near = controlAnchor.run;
  }
  if (!near) return null;
  // A numbered run is only a LIVE menu when it has a dialog footer under it and nothing of
  // the conversation between — an echoed prompt (or a reply's list) has neither, and a composer below
  // proves the dialog has closed.
  // A question-flow tab strip is Claude's own live-dialog frame: its review step draws no key-hint footer
  // (fixtures claude-question-flow-*/review*.json), so the strip stands in for the key-hint signal, which still applies.
  const lastOptionRow = near[near.length - 1].row;
  if (flow ? composerRowAfter(lines, lastOptionRow) : !isLiveChoiceBlock(lines, near[0].row, lastOptionRow)) return null;

  const seen = new Set();
  const options = [];
  for (const option of near) {
    const key = `${option.value}\n${option.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    options.push({
      value: option.value,
      label: option.label,
      rawLabel: option.rawLabel,
      checkbox: !!option.checkbox,
      checked: !!option.checked,
      selected: option.selected,
      // A two-column row (the /model picker) carries its own description; every
      // other menu keeps the indented-row-above-the-next-option reading.
      description: option.description || optionDescriptionBelow(lines, option.row),
      freeText: FREE_TEXT_LABEL_RE.test(option.label),
      // The review step's submit row is marked on the OPTION itself, with the same
      // classifier `flow.review` already uses below, so a renderer can emphasise it structurally
      // instead of matching its label. Every other row is false; the phrase is retired later.
      submit: SUBMIT_ANSWERS_RE.test(option.label),
    });
  }
  const selectedIndex = options.findIndex((option) => option.selected);
  const requiresSubmit = options.some((option) => option.checkbox) && hasSubmitControl(allLines);
  const review = options.some((option) => SUBMIT_ANSWERS_RE.test(option.label));
  const control = findControlRow(lines, near);
  // The resume-summary menu has ONE canonical title everywhere (desktop classifier and phone): the lines
  // above it are arbitrary prior output, not a question.
  const title = review ? REVIEW_TITLE
    : isResumeSummaryMenu({ options }) ? RESUME_SUMMARY_TITLE
      : questionTitleAbove(lines, near[0].row);
  return {
    kind: requiresSubmit ? 'form' : 'numbered',
    inline: false,
    requiresSubmit,
    submitAvailable: requiresSubmit,
    options,
    selectedValue: options.find((option) => option.selected)?.value || '',
    selectedIndex,
    // The unnumbered Next/Submit row of a multi-select form, null when absent. The fingerprint
    // stays control-row-blind (it hashes options only), so moving the highlight onto the control row
    // never makes a queued tap stale.
    control: control ? { label: control.label, selected: !!control.selected } : null,
    fingerprint: choiceFingerprint(options),
    title,
    flow: flow ? {
      steps: flow.steps,
      answered: flow.answered,
      total: flow.total,
      review,
      // The structural "the next step is the review step" signal. The control row's own
      // label is normalised to exactly 'Submit' by controlRowFromLine, so this is a field the phone can
      // read instead of matching provider text; the phone draws its OWN constant from it.
      nextIsReview: !!(control && control.label === 'Submit'),
      recap: review ? extractQuestionRecap(allLines) : [],
      unanswered: hasUnansweredWarning(allLines),
    } : null,
  };
}

// Inline approval prompts (e.g. Gemini's "Approve? (y/n/always)" or a shell's
// "Overwrite? [y/N]") are un-numbered: there is no navigable list or highlight,
// you answer by typing a shortcut. We detect the parenthesised "/"-separated
// option group near the tail and turn each token into a tappable option whose
// value IS the keystroke to type. The keystroke planner's no-highlight path then
// types that token + Enter — the same thing the per-provider approval engine does.
const INLINE_QUESTION_RE = /(?:approve|proceed|continue|allow|overwrite|apply|replace|confirm|delete|ok to|do you want|would you like|run this|execute)\b[^?\n]*\?\s*[([]\s*([A-Za-z][A-Za-z]*(?:\s*\/\s*[A-Za-z]+)+)\s*[)\]]/i;

const INLINE_TOKEN_LABELS = {
  y: 'Yes',
  yes: 'Yes',
  n: 'No',
  no: 'No',
  a: 'Always allow',
  always: 'Always allow',
  all: 'Allow all',
  s: 'Skip',
  skip: 'Skip',
  q: 'Cancel',
  quit: 'Cancel',
  c: 'Cancel',
  cancel: 'Cancel',
  d: 'Show diff',
  diff: 'Show diff',
};

function inlineTokenLabel(token) {
  const key = token.toLowerCase();
  if (INLINE_TOKEN_LABELS[key]) return INLINE_TOKEN_LABELS[key];
  return token.length === 1 ? token.toUpperCase() : `${token[0].toUpperCase()}${token.slice(1)}`;
}

function extractInlineChoice(lines) {
  // Only consider the active prompt: scan the last few non-empty lines so a
  // scrolled-up, already-answered prompt is never matched.
  const nonEmpty = [];
  for (let i = lines.length - 1; i >= 0 && nonEmpty.length < 6; i -= 1) {
    const text = normalizeLine(lines[i]).trim();
    if (text) nonEmpty.push({ text, row: i });
  }
  for (const { text: line, row } of nonEmpty) {
    const match = line.match(INLINE_QUESTION_RE);
    if (!match) continue;
    // The inline prompt keeps its own question-line rule (its question IS its hint), but it is
    // still bottom-anchored — a composer row below means the prompt was already answered.
    let composerBelow = false;
    for (let r = row + 1; r < lines.length; r += 1) {
      if (isComposerRow(lines[r])) { composerBelow = true; break; }
    }
    if (composerBelow) continue;
    const tokens = match[1].split('/').map((token) => token.trim()).filter(Boolean);
    if (tokens.length < 2) continue;
    const seen = new Set();
    const options = [];
    for (const token of tokens) {
      const value = token.length === 1 ? token.toLowerCase() : token;
      if (seen.has(value)) continue;
      seen.add(value);
      options.push({ value, label: inlineTokenLabel(token), selected: false });
    }
    if (options.length < 2) continue;
    return {
      kind: 'inline',
      inline: true,
      options,
      selectedValue: '',
      selectedIndex: -1,
      fingerprint: choiceFingerprint(options),
    };
  }
  return null;
}

// Claude Code 2.1.326 can draw an UNNUMBERED selector menu: a highlighted ❯ row, one
// or more sibling rows whose label starts at the same column, and an "Enter to confirm"
// footer. The --add-dir trust dialog is the live case. There are no ordinals anywhere,
// so choiceOptionFromLine (which requires NUMBERED_RE) never sees it: the widget
// classified as `none` and the resume was killed instead of raising a card.
//
// Detected structurally — glyph + aligned siblings + footer, never by wording — so a
// provider rename ("trust", "Adding a new directory") can't silently break it.
//
const UNNUMBERED_MAX_OPTIONS = 9;

function firstNonSpaceIndex(text) {
  return String(text || '').search(/\S/);
}

// A highlighted UNNUMBERED option row: the selector glyph, no ordinal, a non-empty label.
// @returns {null | { label: string, column: number }} column = index of the label's first
// character in the border-stripped (untrimmed) row — the column every sibling shares.
//
// The border is stripped with frameStrippedRow, NOT choiceOptionFromLine's BOX_BORDER_PREFIX_RE:
// that regex also swallows the indentation after the border (`│   Yes` -> `Yes`), which is
// invisible to the numbered path (it trims) but would leave every boxed sibling one column off
// and make a box-framed unnumbered menu unparseable.
function unnumberedSelectorRow(line) {
  const stripped = frameStrippedRow(line);
  const trimmed = stripped.trim();
  const selector = trimmed.match(SELECTOR_RE);
  if (!selector) return null;
  const label = selector[1].trim();
  if (!label || NUMBERED_RE.test(label)) return null; // numbered menus stay on their own path
  return {
    label,
    // Chars before the label inside the TRIMMED row are the glyph + its gap; the trimmed
    // row starts at the first non-space character of the untrimmed row.
    column: (stripped.length - trimmed.length) + (selector[0].length - selector[1].length),
  };
}

// The phone renders `choice.title` VERBATIM as the card caption, so a selector menu must carry
// the QUESTION — not whatever chrome happens to sit directly above the option block ("Security
// guide", in the --add-dir dialog). Scan up to 8 rows above the first option for the nearest row
// ending in '?'; fall back to the generic rule when nothing reads as a question. Selector-only:
// no other kind's title changes.
const SELECTOR_TITLE_SEARCH_ROWS = 8;
function selectorTitleAbove(lines, firstOptionRow) {
  const floor = Math.max(0, firstOptionRow - SELECTOR_TITLE_SEARCH_ROWS);
  for (let row = firstOptionRow - 1; row >= floor; row -= 1) {
    const text = frameStrippedRow(lines[row]).trim();
    if (text.endsWith('?')) return text;
  }
  return questionTitleAbove(lines, firstOptionRow);
}

// Try one ❯ row as the menu's anchor. Aligned contiguous siblings, 2..9 options,
// and the confirm footer within the 3 rows under the last option.
// @returns {null | [{row: number, label: string, selected: boolean}]} row-ordered, or null.
function unnumberedOptionRun(rows, anchor) {
  // Siblings are the contiguous rows above/below whose first non-space character sits in the
  // SAME column, and which are not another selector glyph nor a numbered option. The first row
  // that breaks any of those ends the run — a blank, a divider, a description or a
  // differently-indented block all stop it, so the menu block stays local.
  const isSiblingRow = (row) => {
    if (row < 0 || row >= rows.length) return false;
    const stripped = frameStrippedRow(rows[row]);
    const text = stripped.trim();
    if (!text) return false;
    if (firstNonSpaceIndex(stripped) !== anchor.column) return false;
    if (SELECTOR_RE.test(text)) return false;
    if (NUMBERED_RE.test(text)) return false;
    return true;
  };

  const optionRows = [{ row: anchor.row, label: anchor.label, selected: true }];
  for (let row = anchor.row - 1; row >= 0; row -= 1) {
    if (!isSiblingRow(row)) break;
    optionRows.unshift({ row, label: frameStrippedRow(rows[row]).trim(), selected: false });
  }
  for (let row = anchor.row + 1; row < rows.length; row += 1) {
    if (!isSiblingRow(row)) break;
    optionRows.push({ row, label: frameStrippedRow(rows[row]).trim(), selected: false });
  }

  // A list needs at least one sibling (a lone ❯ prose row is not a menu) and these dialogs
  // are short; a longer aligned run is page content, not a selector.
  if (optionRows.length < 2 || optionRows.length > UNNUMBERED_MAX_OPTIONS) return null;

  // A dialog footer hint sits below the last option. This is the key-hint signal, generalised from
  // the old 3-row `enter to confirm` window to the shared footer rule.
  const lastOptionRow = optionRows[optionRows.length - 1].row;
  return dialogFooterRow(rows, lastOptionRow) >= 0 ? optionRows : null;
}

function extractUnnumberedChoice(lines) {
  const rows = Array.isArray(lines) ? lines : [];
  // Every ❯ row is evaluated on its own merits: a viewport routinely carries ECHOED prompt
  // rows above the live widget ("❯ fix the freeze"), and those are single-row runs that fail
  // by themselves. Only a row that forms a complete menu counts as a candidate.
  const candidates = [];
  for (let row = 0; row < rows.length; row += 1) {
    const hit = unnumberedSelectorRow(rows[row]);
    if (!hit) continue;
    const optionRows = unnumberedOptionRun(rows, { ...hit, row });
    if (optionRows) candidates.push(optionRows);
  }
  // Exactly one candidate menu on screen. Zero means this isn't a selector; two or more means we
  // cannot tell which dialog is live, so refuse rather than drive the wrong one.
  if (candidates.length !== 1) return null;
  const optionRows = candidates[0];
  // The same predicate the numbered path uses: the footer must really be the live dialog's
  // footer, with nothing of the conversation between the options and it and no composer below it.
  if (!isLiveChoiceBlock(rows, optionRows[0].row, optionRows[optionRows.length - 1].row)) return null;

  const options = optionRows.map((option, index) => ({
    value: String(index + 1),
    label: option.label,
    rawLabel: option.label,
    checkbox: false,
    checked: false,
    selected: option.selected,
    description: '',
    freeText: false,
    // These menus are arrow-only. A typed digit is not a hotkey, so the planner must
    // refuse to type one when the live highlight is unknown (it would send "2" as text).
    navOnly: true,
  }));
  const selectedIndex = options.findIndex((option) => option.selected);
  return {
    kind: 'selector',
    inline: false,
    requiresSubmit: false,
    submitAvailable: false,
    options,
    selectedValue: selectedIndex >= 0 ? options[selectedIndex].value : '',
    selectedIndex,
    fingerprint: choiceFingerprint(options),
    title: selectorTitleAbove(lines, optionRows[0].row),
    flow: null,
  };
}

// Extract the active choice prompt from raw terminal text. Returns null when no
// numbered selection menu is present. `selectedIndex` is the ordinal of the
// highlighted option within `options` (not a buffer row), which is what the
// keystroke planner navigates against. Inline prompts report selectedIndex -1 so
// the planner types the option's shortcut instead of navigating. The unnumbered
// selector runs LAST so every numbered/inline fixture keeps its previous result
// and fingerprint.
function extractTerminalChoice(text) {
  const lines = stripAnsi(String(text || '')).split('\n');
  return extractNumberedChoice(lines) || extractInlineChoice(lines) || extractUnnumberedChoice(lines);
}

// Defense in depth behind menuRunAround: if a stray numbered line ever survives
// extraction, an ordinal is no longer unique, and matching on value alone silently
// navigates to the wrong row. The tapped label is what the user actually saw, so
// prefer the exact value+label pair, then an unambiguous label, and only then fall
// back to the bare value (which still covers taps whose label text drifted).
function findTargetOrdinal(options, targetValue, targetLabel) {
  const value = targetValue == null ? '' : String(targetValue).trim();
  const label = String(targetLabel || '').trim();
  if (value && label) {
    const exact = options.findIndex((option) => String(option.value) === value && option.label === label);
    if (exact >= 0) return exact;
  }
  if (label) {
    const byLabel = options.reduce((acc, option, index) => (option.label === label ? acc.concat(index) : acc), []);
    if (byLabel.length === 1) return byLabel[0];
  }
  if (value) {
    const byValue = options.findIndex((option) => String(option.value) === value);
    if (byValue >= 0) return byValue;
  }
  if (label) {
    const byLabel = options.findIndex((option) => option.label === label);
    if (byLabel >= 0) return byLabel;
  }
  return -1;
}

const ARROW_DOWN = '\x1b[B';
const ARROW_UP = '\x1b[A';
const ARROW_RIGHT = '\x1b[C';
const ARROW_LEFT = '\x1b[D';
const ENTER = '\r';

// The arrow order a multi-select form walks is its options … the control row … the options after
// it ("5. Chat about this"), so a highlight on the control row is position k = <options above it>. The
// control row sits directly under the last checkbox option, which is what fixes k.
// @returns {number} the control row's position, or -1 when the menu has no control row
function controlPosition(options) {
  if (!Array.isArray(options) || options.length === 0) return -1;
  let lastCheckbox = -1;
  for (let i = 0; i < options.length; i += 1) if (options[i] && options[i].checkbox) lastCheckbox = i;
  return lastCheckbox >= 0 ? lastCheckbox + 1 : -1;
}

// Plan the keystrokes that move the highlight to the tapped option and confirm it.
// Preferred strategy is arrow-relative navigation from the live highlight (works
// across Claude/Codex/un-numbered menus). When the highlight can't be located we
// fall back to typing the option's number — the same thing CTM's approval engine
// does for Claude. The final frame is always Enter; callers may verify the
// highlight landed before sending it.
function planChoiceKeystrokes({ options, selectedIndex, targetValue, targetLabel, control } = {}) {
  if (!Array.isArray(options) || options.length === 0) return null;
  const targetOrdinal = findTargetOrdinal(options, targetValue, targetLabel);
  if (targetOrdinal < 0) return null;

  // Navigation counts TUI arrow positions, not option ordinals — the control row occupies one
  // position between the options above it and the options after it.
  const controlIndex = control ? controlPosition(options) : -1;
  const usesControl = controlIndex >= 0;
  const positionOf = (ordinal) => (usesControl && ordinal >= controlIndex ? ordinal + 1 : ordinal);
  const selectedPosition = control && control.selected
    ? controlIndex
    : (Number.isInteger(selectedIndex) && selectedIndex >= 0 ? positionOf(selectedIndex) : -1);

  const hasHighlight = selectedPosition >= 0;
  if (!hasHighlight) {
    // Nav-only menus (the unnumbered ❯ selector) do not accept a typed digit as a
    // hotkey — typing "2" there lands as literal text in whatever holds focus. With no
    // known highlight there is no safe move, so refuse rather than guess.
    if (options.some((option) => option.navOnly === true)) return null;
    return {
      strategy: 'number',
      targetOrdinal,
      navFrames: [String(options[targetOrdinal].value)],
      commitFrame: ENTER,
    };
  }

  const delta = positionOf(targetOrdinal) - selectedPosition;
  const arrow = delta >= 0 ? ARROW_DOWN : ARROW_UP;
  const navFrames = [];
  for (let i = 0; i < Math.abs(delta); i += 1) navFrames.push(arrow);
  return {
    strategy: 'arrows',
    targetOrdinal,
    delta,
    navFrames,
    commitFrame: ENTER,
  };
}

function approvalPromptMapping(menu, options = {}) {
  if (!menu || !Array.isArray(menu.options) || menu.options.length < 2 || menu.requiresSubmit) return null;
  const durable = /\b(always|all|session|project|don'?t ask|remember)\b/i;
  const allow = menu.options.find((option) =>
    /\b(yes|allow|approve|run|continue|proceed)\b/i.test(option.label || '') && !durable.test(option.label || ''));
  const deny = menu.options.find((option) => /\b(no|deny|reject|cancel)\b/i.test(option.label || ''));
  if (!allow || !deny) return null;

  function mappedDecision(option) {
    const plan = planChoiceKeystrokes({
      options: menu.options,
      selectedIndex: menu.selectedIndex,
      targetValue: option.value,
      targetLabel: option.label,
    });
    if (!plan) return null;
    const needsCommit = !menu.inline || options.requiresEnter !== false;
    return {
      label: option.label,
      value: String(option.value || ''),
      frames: plan.navFrames.concat(needsCommit ? [plan.commitFrame] : []),
    };
  }

  const allowOnce = mappedDecision(allow);
  const denied = mappedDecision(deny);
  if (!allowOnce || !denied || !allowOnce.frames.length || !denied.frames.length) return null;
  return {
    verified: true,
    source: 'terminal-choice',
    fingerprint: String(menu.fingerprint || ''),
    decisions: { allow_once: allowOnce, deny: denied },
  };
}

// Normalize a label for matching a phone tap against the live menu: strip the
// checkbox marker, collapse whitespace, lowercase. Used by tappedOptionStillPresent.
function normalizeChoiceLabel(label) {
  return checkboxFromLabel(label).label.replace(/\s+/g, ' ').trim().toLowerCase();
}

// Reconcile a phone tap against the live menu when the full-set fingerprint
// disagrees. The phone parses the cleaned terminal tail (dividers/non-content
// rows removed) while the server parses the raw headless grid, so for the SAME
// live menu the two can capture a different trailing-option SET (e.g. the phone
// includes "Chat about this" that the server's window cut off behind a divider).
// A strict fingerprint match false-rejects every such tap as stale. Instead we
// confirm the SPECIFIC tapped option is still present in the live menu by
// value+label — that (together with the post-navigation closed-loop verify in
// the caller) is the real correctness guarantee. Returns false only when the
// tapped option cannot be confirmed, i.e. the menu genuinely changed.
function tappedOptionStillPresent(menu, targetValue, targetLabel) {
  const options = Array.isArray(menu && menu.options) ? menu.options : [];
  if (!options.length) return false;
  const value = targetValue == null ? '' : String(targetValue).trim();
  const label = normalizeChoiceLabel(targetLabel);
  if (value) {
    const byValue = options.find((option) => String(option.value) === value);
    // Same slot AND same text => same option. A label that no longer matches the
    // option at this value means the menu was replaced, so fall through to reject.
    if (byValue) return label ? normalizeChoiceLabel(byValue.label) === label : true;
  }
  // No value match (e.g. the server's window excluded that ordinal): accept only
  // an unambiguous single label match so we never drive the wrong option.
  if (label) {
    return options.filter((option) => normalizeChoiceLabel(option.label) === label).length === 1;
  }
  return false;
}

function planFormSubmitKeystrokes(menu = {}) {
  // Tabbed question flow (captured Claude Code 2.1.288/2.1.330): Right alone moves to the next
  // question; a following Enter would select that question's highlighted option. The advance is
  // never refused for a missing check — the TUI lets you skip, and the review then warns about the
  // gap, so refusing on the phone only blocked a path the TUI allows.
  // Checked BEFORE the form guard, because a
  // single-select tab of a flow has requiresSubmit:false — guarding first refused the phone's own
  // "Next ›" there (choice_not_submit_form). A no-strip form still needs a checked
  // option before Right, Enter.
  if (menu.flow) return { strategy: 'form-advance', frames: [ARROW_RIGHT] };
  if (!menu.requiresSubmit && menu.kind !== 'form') return null;
  if (!Array.isArray(menu.options) || !menu.options.some((option) => option.checked)) return null;
  return {
    strategy: 'form-submit',
    frames: [ARROW_RIGHT, ENTER],
  };
}

// Recognize Claude Code's "resume from summary" startup prompt and pick the option
// for a preset resume mode. Claude shows this when resuming an old/large session:
//   1. Resume from summary (recommended)
//   2. Resume full session as-is
//   3. Don't ask me again
// It is a generic numbered CHOICE (not an approval), so CTM can auto-answer it when
// the user has set a default resume mode. Both the summary AND full options must be
// present, so an unrelated menu is never auto-driven. Returns the target option
// ({ value, label, … }) for mode 'summary'|'full', or null when it's not the resume
// prompt or the mode is 'ask'/unset.
const RESUME_SUMMARY_OPTION_RE = /resume\s+from\s+summary/i;
const RESUME_FULL_OPTION_RE = /resume\s+(?:the\s+)?full\s+session/i;
function matchResumeSummaryChoice(menu, mode) {
  const options = Array.isArray(menu && menu.options) ? menu.options : [];
  if (options.length < 2) return null;
  const summaryOpt = options.find((o) => RESUME_SUMMARY_OPTION_RE.test(o.label || ''));
  const fullOpt = options.find((o) => RESUME_FULL_OPTION_RE.test(o.label || ''));
  if (!summaryOpt || !fullOpt) return null; // not the resume-summary prompt
  if (mode === 'summary') return summaryOpt;
  if (mode === 'full') return fullOpt;
  return null;
}

// Pure recognizer for the same menu matchResumeSummaryChoice identifies, without a mode. Unlike
// matchResumeSummaryChoice — which returns null for any mode other than 'summary'/'full', so it
// can't answer "is this the resume menu?" on its own — this only checks structure (both the
// summary AND full options present). matchResumeSummaryChoice's own behavior is untouched.
const RESUME_SUMMARY_TITLE = 'Resume this session';
function isResumeSummaryMenu(menu) {
  const options = Array.isArray(menu && menu.options) ? menu.options : [];
  if (options.length < 2) return false;
  const hasSummary = options.some((o) => RESUME_SUMMARY_OPTION_RE.test(o.label || ''));
  const hasFull = options.some((o) => RESUME_FULL_OPTION_RE.test(o.label || ''));
  return hasSummary && hasFull;
}

/**
 * Parse Claude Code's question tab strip. Returns null when no strip is present.
 * Strip row example: "←  ☒ Fruit  ☐ Color  ✔ Submit  →"
 * Step glyphs: pending ☐ □ ; answered ☒ ☑ ; the final "✔ Submit" / "✓ Submit" entry is not a step.
 * @param {string[]} lines  ANSI-stripped screen rows
 * @returns {null | { row: number, steps: [{label: string, answered: boolean}], answered: number, total: number }}
 */
const QUESTION_STRIP_RE = /^(?:←\s*)?(.*?)\s+[✔✓]\s*Submit(?:\s*→)?$/;
function extractQuestionFlow(lines) {
  const rows = Array.isArray(lines) ? lines : [];
  for (let row = rows.length - 1; row >= 0; row -= 1) {
    const match = normalizeLine(rows[row]).trim().match(QUESTION_STRIP_RE);
    if (!match || !match[1].trim()) continue;
    const steps = match[1].trim().split(/\s{2,}/).map((entry) => {
      const glyph = entry.match(/^([☐□☒☑])\s*(.*)$/);
      return glyph
        ? { label: glyph[2].trim(), answered: /[☒☑]/.test(glyph[1]) }
        : { label: entry.trim(), answered: false };
    }).filter((step) => step.label);
    if (!steps.length) continue;
    return { row, steps, answered: steps.filter((step) => step.answered).length, total: steps.length };
  }
  return null;
}

module.exports = {
  stripAnsi,
  DIALOG_FOOTER_RE,
  STATUS_LINE_RE,
  TRANSCRIPT_ROW_RE,
  PROMPT_GLYPH_RE,
  dialogFooterRow,
  isLiveChoiceBlock,
  extractQuestionFlow,
  extractQuestionRecap,
  hasUnansweredWarning,
  choiceOptionFromLine,
  extractTerminalChoice,
  choiceFingerprint,
  planChoiceKeystrokes,
  approvalPromptMapping,
  planFormSubmitKeystrokes,
  tappedOptionStillPresent,
  matchResumeSummaryChoice,
  isResumeSummaryMenu,
  REVIEW_TITLE,
  RESUME_SUMMARY_TITLE,
  ARROW_DOWN,
  ARROW_UP,
  ARROW_RIGHT,
  ARROW_LEFT,
  ENTER,
};
