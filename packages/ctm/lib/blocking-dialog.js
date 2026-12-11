'use strict';

//
// WHY THIS MODULE EXISTS: a live session can sit a long time holding a tool call behind a vendor
// modal that is NOT a permission prompt ("We're changing auto mode … Enter to continue · Esc to
// cancel"). CTM stands its screen detector down for approval ownership, so such a screen is never
// classified, the board says `working`, and the EM has no fact to act on. The
// known notice now has its own detector (workers/state-detectors/claude-code.js
// `detectAutoModeBillingNotice`); this module is the GENERIC safety net for every
// other blocking dialog: a quiet live session whose viewport shows a widget FOOTER ("Enter to
// continue" / "Esc to cancel" / "(y/n)" …) with NO ready composer and no approval/choice/plan/notice
// shape is in a `dialog` blocking wait.
//
// TWO INDEPENDENT SIGNALS plus a quiet window: footer AND no idle composer AND not a
// recognised prompt AND >= 30 s of no agent output. THIS MODULE never answers a dialog — it only
// classifies. Two POLICY ANSWERERS are registered beside the EM key door, each with its own
// view-then-key discipline and its own keystroke allowlist (the meta-test in
// tests/claude-trust-dialog-answer.test.js audits them; the key door collects them in
// lib/blocking-screen-policy.js):
//   * the auto-mode billing notice — server/parts/13-remote-terminal.js `_maybeAutoContinueAutoModeNotice`
//     (one checked Enter per process generation);
//   * the folder-trust "Accessing workspace:" dialog — server/parts/13-remote-terminal.js
//     `_maybeAnswerClaudeFolderTrust` with the pure decision in lib/claude-trust-dialog.js (one Down
//     off CANCEL, then one Enter only after a fresh read proves the caret is on the confirm row).
// Every other dialog still waits for the EM key door, and Esc is never sent automatically.
//
// PURE over the viewport text: no I/O, no store, no clock. The caller supplies `composerVisible`
// (the provider state detector's own ready-composer check) and `quietMs` (the session's last agent
// output), so the verdict and the prober can never disagree about the screen.

const crypto = require('node:crypto');
// The repo's existing approval/dialog-text redactor — the excerpt is shown to the EM and carried on a
// ledger row, so it is scrubbed with the same helper the approval-miss telemetry already uses
// (lib/approval-ai-refinement.js `redactApprovalText`, which also masks /Users/<user> paths).
const { redactApprovalText } = require('./approval-ai-refinement');

// The blocking-widget footer vocabulary. Line-anchored matches are NOT required — the footer is
// found wherever it sits in the viewport — but the alternation is deliberately narrow so an idle
// composer footer ("? for shortcuts", "auto mode on (shift+tab to cycle)") never matches.
const DIALOG_FOOTER_RE = /\b(?:enter to (?:continue|confirm|select)|esc to cancel|press enter to (?:confirm|continue))\b|\(y\/n\)/i;
// Two signals + 30 s without agent output.
const DIALOG_QUIET_MS = 30000;
const DIALOG_EXCERPT_LINES = 12;
const DIALOG_EXCERPT_CHARS = 1200;
// A screen the provider detector (or evaluateWaitState) already recognised is NOT a generic dialog.
const RECOGNISED_KINDS = new Set(['approval', 'choice', 'plan', 'notice']);

/** The non-empty viewport rows, trailing whitespace stripped. */
function _lines(viewportText) {
  return String(viewportText == null ? '' : viewportText)
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => line.trim().length > 0);
}

/** Every run of whitespace folded to one space, ends trimmed — the Ink-rewrap-stable normal form. */
function _normaliseSpace(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

/**
 * `dialog_id` = the first 16 hex of sha256 over the whitespace-normalised dialog text.
 *
 * The normal form folds EVERY whitespace run — the line breaks included — to one space, so a pure
 * REPAINT (Ink rewrapping a paragraph to a different width, which moves words across lines without
 * changing what the dialog says) keeps the id. The key door refuses a key whose `dialog_id` no
 * longer matches the live screen, so an id that churned on a rewrap would refuse an EM's key
 * for a dialog it is still looking at.
 */
function _dialogId(windowLines) {
  const hash = crypto.createHash('sha256');
  hash.update(_normaliseSpace(windowLines.join('\n')));
  return hash.digest('hex').slice(0, 16);
}

/**
 * The excerpt = the last <= 12 non-empty viewport lines, <= 1,200 chars, after the existing
 * redaction. Tail-kept (the widget and its footer are at the bottom of the viewport).
 */
function _excerpt(windowLines) {
  return redactApprovalText(windowLines.join('\n')).slice(-DIALOG_EXCERPT_CHARS);
}

// CSI escape sequences (`ESC [ … final-byte`). The reconcile viewport is a raw PTY frame and can still
// carry colour/positioning codes; the excerpt is shown to the EM and carried on a row, so they are
// stripped before the redaction below — the ONE rule `detectBlockingDialog` relies on its caller for.
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * The excerpt for an arbitrary viewport TEXT — the last <= DIALOG_EXCERPT_LINES non-empty rows, redacted
 * with the same helper `detectBlockingDialog` uses, clamped to <= DIALOG_EXCERPT_CHARS chars. Extracted
 * so a caller that holds a raw frame (the resume-blocked detection stamp,
 * server/parts/30-wait-state.js) carries EXACTLY the excerpt the blocking-dialog fact does, rather than
 * re-spelling the rule. PURE.
 * @param {string} viewportText the current settled viewport (NOT scrollback)
 * @returns {string}
 */
function excerptOf(viewportText) {
  const clean = String(viewportText == null ? '' : viewportText).replace(ANSI_RE, '');
  return _excerpt(_lines(clean).slice(-DIALOG_EXCERPT_LINES));
}

/**
 * The generic blocking-dialog classifier.
 *
 * @param {string} viewportText the current settled viewport (NOT scrollback)
 * @param {{composerVisible?:boolean, recognisedKind?:(null|'approval'|'choice'|'plan'|'notice'),
 *          quietMs?:number}} [ctx]
 * @returns {null|{kind:'dialog', dialog_id:string, excerpt:string, footer:string}} null unless the
 *   viewport shows a blocking-widget footer AND no ready composer AND no recognised prompt shape AND
 *   the session has been quiet for at least DIALOG_QUIET_MS.
 */
function detectBlockingDialog(viewportText, ctx = {}) {
  const lines = _lines(viewportText);
  if (!lines.length) return null;
  const footerLine = lines.find((line) => DIALOG_FOOTER_RE.test(line));
  if (!footerLine) return null;
  if (ctx.composerVisible) return null;
  if (ctx.recognisedKind && RECOGNISED_KINDS.has(String(ctx.recognisedKind))) return null;
  if (!(Number(ctx.quietMs) >= DIALOG_QUIET_MS)) return null;
  const window = lines.slice(-DIALOG_EXCERPT_LINES);
  return {
    kind: 'dialog',
    dialog_id: _dialogId(window),
    excerpt: _excerpt(window),
    footer: _normaliseSpace(footerLine),
  };
}

/**
 * The NAMED menu
 * dialog — a numbered menu on a program lane that the EM answers with `memda_program_lane_key`.
 *
 * `detectBlockingDialog` above is the anonymous safety net: it refuses every screen the provider
 * detector already recognised, deliberately, so a choice/approval keeps its own card. This function is
 * the OTHER half: given a screen the caller has ALREADY decided is a lane menu (it holds the lane, the
 * quiet window and the composer read), it produces the same `{dialog_id, excerpt, footer}` fact under
 * the same id discipline — the id the EM's key is fenced on — and adds the dialog's KIND so the
 * rendered ledger line can recommend a key. Nothing here re-classifies anything, and nothing here
 * writes: the keystroke stays in the EM's tool (`lib/program/lane-decision-doors.js#laneKey`).
 *
 * @param {string} viewportText the current settled viewport (NOT scrollback)
 * @param {{kind?:('choice'|'outside_read')}} [ctx] the caller's effective wait kind; anything that is
 *   not the named `outside_read` dialog is the generic `choice` menu.
 * @returns {null|{kind:'dialog', dialog_id:string, excerpt:string, footer:string,
 *   dialog_kind:'outside_read'|'choice'}} null only for an empty viewport — every other verdict belongs
 *   to the caller, which is the only party that knows whether this screen is on a lane.
 */
function describeMenuDialog(viewportText, ctx = {}) {
  const lines = _lines(viewportText);
  if (!lines.length) return null;
  const window = lines.slice(-DIALOG_EXCERPT_LINES);
  const footerLine = lines.find((line) => DIALOG_FOOTER_RE.test(line)) || '';
  return {
    kind: 'dialog',
    dialog_id: _dialogId(window),
    excerpt: _excerpt(window),
    footer: _normaliseSpace(footerLine),
    dialog_kind: String(ctx.kind || '') === 'outside_read' ? 'outside_read' : 'choice',
  };
}

module.exports = {
  detectBlockingDialog,
  describeMenuDialog,
  excerptOf,
  DIALOG_FOOTER_RE,
  DIALOG_QUIET_MS,
  DIALOG_EXCERPT_LINES,
  DIALOG_EXCERPT_CHARS,
};
