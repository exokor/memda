'use strict';
// Codex TUI state detector.
//
// Codex continuously repaints a full-screen status region. The raw bytes are
// mostly cursor movement / erase sequences, but small printable fragments leak
// through chunk boundaries. Treat "Working" fragments as a busy signal; they
// are the only server-side evidence available while the session tab is hidden.
// Spinner-only redraws still stay ignored so an idle Codex TUI does not keep
// the sidebar stuck on Running.

const { baseDetector, stripAnsi } = require('./base');
const { extractMcpServerTool } = require('../../providers/codex-mcp-extract');

const CODEX_STATUS_FRAGMENT_RE = /^[\s\d•◦·∙●○WwOoRrKkIiNnGg]+$/u;
// The busy footer is NOT always the whole line: when a backgrounded `exec` terminal is
// live, Codex appends " · N background terminal(s) running · /ps to view · /stop to close"
// directly after "esc to interrupt)" on the SAME line (e.g. "Working (14m 26s • esc to
// interrupt) · 1 background terminal running · /ps to view · /stop to close" — the exact
// line that let a running Codex turn read as a finished/idle composer, since neither
// detectActivelyGenerating nor detectTurnFinished's busy-line check recognized it). An
// end-anchored (`$`) match right after "esc to interrupt" therefore misses this composite
// line entirely — false-negative "not busy" while the agent is plainly mid-turn. Allow one
// optional trailing "· <rest of line>" footer segment (Codex's own separator convention)
// after the core busy shape so the anchor still rejects unrelated prose that merely starts
// with the word "working".
const CODEX_BUSY_TRAILING_FOOTER_RE = '(?:\\s*[•◦·∙●○]\\s*\\S.*)?';
const CODEX_BUSY_STATUS_LINE_RE = new RegExp(
  '^(?:(?:waiting\\s+for\\s+background\\s+terminal\\b.*)|(?:working(?:\\s*\\([^)]*\\))?(?:\\s*[•◦·∙●○]\\s*esc\\s+to\\s+interrupt)?|(?:working\\s*)?esc\\s+to\\s+interrupt)' +
  CODEX_BUSY_TRAILING_FOOTER_RE + ')$',
  'iu',
);
const CODEX_BUSY_COMPACT_STATUS_LINE_RE = new RegExp(
  '^working\\s+(?:\\d+(?::\\d+){0,2}|\\d+(?:\\.\\d+)?\\s*(?:ms|s|sec|secs|m|min|mins|h|hr|hrs))' +
  CODEX_BUSY_TRAILING_FOOTER_RE + '$',
  'iu',
);
// Codex's live status header is a FREE-FORM string set by the TUI (status_indicator_widget.rs):
// "Working", "Compacting context", "Reconnecting…", MCP-startup headers, ... — always rendered as
// "<header> (<elapsed> • esc to interrupt)" with elapsed from fmt_elapsed_compact ("0s", "59s",
// "1m 00s", "1h 00m 00s"). Recognising only "working" let a compacting turn read as a ready composer
// (turn closed -> sidebar Idle while Codex was plainly working). The header must START the line
// (a letter, <= 80 chars with no parens or bullet glyphs, so two glued status rows can't merge),
// then the parenthesised timer group, then the existing anchor.
const CODEX_BUSY_GENERIC_STATUS_LINE_RE = new RegExp(
  '^\\p{L}[^()•◦·∙●○]{0,79}?\\s*\\(\\s*(?:\\d+h\\s*\\d{2}m\\s*\\d{2}s|\\d+m\\s*\\d{2}s|\\d+s)\\s*[•◦·∙●○]\\s*esc\\s+to\\s+interrupt\\)' +
  CODEX_BUSY_TRAILING_FOOTER_RE + '$',
  'iu',
);
const CODEX_PROMPT_LINE_RE = /^(?:›|❯|>)\s*(?:\S.*)?$/;
// The footer's cwd is an ABSOLUTE path
// in the flavor of the machine Codex runs on. The old path alternative knew only posix (`~`, `/`,
// `../`, `./`), so a Windows box painting a drive path (`C:\work\proj`, `C:/work`) or a UNC share
// (`\\server\share\x`) never matched — the session then never reached "composer ready". Accept every
// absolute flavor: `~`, `/`, `..\`/`.\` (win32 relative-up), `C:\`/`C:/` (drive) and `\\` (UNC).
const CODEX_FOOTER_LINE_RE = /^(?:gpt|claude|codex|gemini|deepseek|kimi|moonshot|qwen|llama|mistral)[\w.+-]*(?:\s+[\w.+-]+){0,8}\s+[·-]\s+(?:~|\/|\.\.?[\/\\]|[A-Za-z]:[\\\/]|\\\\)/i;
const CODEX_SKILL_WARNING_RE = /^(?:⚠\s*)?Skipped loading\s+\d+\s+skill\(s\)\s+due to invalid SKILL\.md files\./i;
const CODEX_SKILL_DESCRIPTION_RE = /^\/.*\/SKILL\.md:\s+invalid description:\s+exceeds maximum length of\s+\d+\s+characters$/i;
// An approval/choice widget is pending — NOT a finished turn, even when the
// model footer is still painted at the bottom of the screen.
const CODEX_PENDING_PROMPT_RE = /Would you like to run the following command\?|Press enter to confirm or esc to cancel|enter to submit\s*\|\s*esc to cancel|Allow the [A-Za-z0-9_.-]+ MCP server to run tool|tell Codex what to do differently/i;
// The numbered `1. Yes` menu row, anchored to a LINE START (optional selection cursor, same shape as CODEX_APPROVE_OPTION_RE).
// Unanchored `\b\d+\.\s*Yes\b` also vetoed `finished` whenever prose mentioned "1. Yes" mid-sentence. Tested per printable line.
const CODEX_PENDING_NUMBERED_YES_RE = /^[›❯▶▸◉○]?[ \t]*\d+[.)][ \t]*Yes\b/im;
// Codex's footer reports detached background terminals (launched via a backgrounded `exec` /
// shown by `/ps`): e.g. "… · 1 background terminal running · /ps to view · /stop to close".
// This is live work even when the agent's own composer is idle/ready, so CTM surfaces it as a
// distinct "background terminal" running signal. The footer ticks ~1/s while a terminal runs.
const CODEX_BACKGROUND_TERMINAL_RE = /(\d+)\s+background\s+terminals?\s+running/i;
// Codex re-titled its
// resume-directory chooser. Two titles exist in the wild, and BOTH are matched at LINE level
// (never as a phrase inside a sentence/prose line) because the historic one is a whole sentence:
//   * historical — "Choose working directory to resume this session"
//   * modern     — "Working directory · resume"  (codex-rs/tui/src/cwd_prompt.rs:294)
const CODEX_RESUME_CWD_TITLE_RE = /^(?:Choose working directory to resume this session|Working directory\s*[·•∙]\s*resume)$/i;
// The TRANSIENT option row — "1. Use session directory (<path>)" — which selects the session's own
// folder for THIS launch only. The check must be anchored to a real numbered OPTION row: a bare
// substring test also matches option "3. Always use session directory", whose label merely CONTAINS
// the transient phrase while persisting a global preference (cwd_prompt.rs:168) — exactly what this
// guarded lifecycle must never pick. A widget whose only session-directory choice is the durable
// one is therefore NOT auto-actionable, and neither is prose that merely names the phrase.
const CODEX_RESUME_CWD_TRANSIENT_OPTION_RE = /^[›❯▶▸◉○>]?[ \t]*\d+[.)][ \t]*Use session directory\b/i;
// Codex's
// hook-consent menu ("Hooks need review" + 1/2/3 + "enter confirm · esc skip"). This module (the
// recognizer block below) owns the shape so the detector, lib/input-readiness.js and
// lib/resume-viewport-classifier.js
// can never disagree about what the screen is. This menu is a LIVE blocking widget: it is a
// choice, and it is never a finished turn (see detectTurnFinished) even though Codex paints its
// model/cwd footer underneath it.

function isCursorAddressedRedraw(data) {
  const s = String(data || '');
  return (
    /\x1b\[[0-9]+;[0-9]+H/.test(s) &&
    /\x1b\[[0-9;?]*K/.test(s)
  ) || /\x1b\[\?2026h/.test(s);
}

function stripAnsiPreserveLines(data) {
  return String(data || '')
    .replace(/\x1b\[[0-9]+;[0-9]+[Hf]/g, '\n')
    .replace(/\x1b\[[0-9]+[ABCD]/g, '\n')
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\r/g, '\n')
    .replace(/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

// Busy/spinner regexes see at most this many characters of a line.
const PRINTABLE_LINE_MAX_CHARS = 512;

function printableLines(data) {
  return stripAnsiPreserveLines(data)
    .replace(/\u00a0/g, ' ')
    .split(/\n+/)
    .map(line => line.trim().slice(0, PRINTABLE_LINE_MAX_CHARS))
    .filter(Boolean);
}

function isCodexPassiveDiagnosticChunk(data) {
  const lines = printableLines(data);
  return !!(lines.length && lines.every(line => (
    CODEX_SKILL_WARNING_RE.test(line) ||
    CODEX_SKILL_DESCRIPTION_RE.test(line)
  )));
}

function isCodexIdlePromptRedraw(data) {
  if (!isCursorAddressedRedraw(data)) return false;
  const lines = printableLines(data);
  if (!lines.length) return false;
  // A live busy status line ("Working (5s) • esc to interrupt") means still
  // working — not an idle composer. Use the PRECISE per-line busy-status check
  // (same as detectTurnFinished), NOT the loose 3-letter fragment matcher: this
  // classifier already requires a full composer frame (prompt + footer), so a
  // coalesced full-screen repaint carries the conversation history above the
  // composer, and the loose matcher trips on ordinary words (coding / going /
  // rendering / work → wor/ork/rki/ing). That false-busy match mis-scored the
  // idle repaint as active and flipped idle Codex sessions to "Running".
  if (lines.some(line => textHasCodexBusyStatus(line))) return false;
  // Per LINE, never over the joined frame: a joined `compact` let a prompt glyph in one row and a model word in another
  // (or in prose) satisfy the idle-redraw shape together.
  const hasPrompt = lines.some(line => CODEX_PROMPT_LINE_RE.test(line));
  if (!hasPrompt) return false;
  return lines.some(line => CODEX_FOOTER_LINE_RE.test(line) ||
    (/\b(?:gpt-[\w.-]+|claude|sonnet|opus|haiku|deepseek|gemini|qwen|llama|mistral|kimi|moonshot)\b/i.test(line) &&
      /(?:\b(?:x?high|medium|low|fast)\b|\s[-·]\s|[~/\\]|[A-Za-z]:[\\\/])/.test(line)));
}

// Positive "the turn is over" signal: Codex has repainted its ready composer
// (prompt line + model footer) with NO live "Working… esc to interrupt" status
// line. Unlike detectWaitingInput (which means Needs-You), this means the agent
// finished and is idle. Server uses it to close the active turn so a finished
// Codex session settles to Idle instead of riding the long open-turn hold.
// Operates on viewport text (already stripped) or a raw ANSI tail.
function detectTurnFinished(text) {
  const raw = String(text || '');
  if (!raw.trim()) return false;
  // printableLines preserves line structure (base.stripAnsi strips newlines, so
  // a whole-buffer busy check would miss the status line). Check busy per line.
  const lines = printableLines(raw);
  if (!lines.length) return false;
  if (CODEX_PENDING_PROMPT_RE.test(raw) || CODEX_PENDING_NUMBERED_YES_RE.test(lines.join('\n'))) return false;
  // The hook-consent menu is a live blocking widget, not a finished turn — even though Codex
  // paints its model footer underneath it and its own highlighted row looks like a composer
  // prompt. Vetoed before hasPrompt, which is exactly why no GLOBAL "numbered row is not a
  // composer" rule is needed (and must not exist): a genuine composer holding a numbered draft
  // ("› 1. item", "› 12) item") is still a composer.
  if (isCodexHookReview(raw)) return false;
  // A live busy status line ("Working (5s) • esc to interrupt") means still
  // working, even though the composer is also on screen.
  if (lines.some(line => textHasCodexBusyStatus(line))) return false;
  const hasPrompt = lines.some(line => CODEX_PROMPT_LINE_RE.test(line));
  if (!hasPrompt) return false;
  return lines.some(line => CODEX_FOOTER_LINE_RE.test(line));
}

function detectReadyComposer(text, { seedProvenance = 'unknown' } = {}) {
  if (seedProvenance === 'seed-only') return false;
  return detectTurnFinished(text);
}

// Gate predicate, reconciled with "busy is NOT a refusal".
//
// The provider-ready SUBMISSION gate needs ONE fact: "the TUI has drawn its own input chrome
// this generation, so it can consume a typed submission". That is deliberately NOT
// `detectTurnFinished`, whose busy veto answers "did the turn END?" and is load-bearing for the
// idle/turn-close callers (`isCodexIdlePromptRedraw`, `isCodexSpinnerTickChunk`,
// `detectWaitingInput`). Real Codex paints its composer WITH the live "Working (5s • esc to
// interrupt)" status line on screen (`detectTurnFinished` above says so verbatim), so gating a
// submission on `detectTurnFinished` made a busy Codex un-typeable — the exact refusal
// forbids. This predicate therefore DROPS the busy veto: the busy status line is itself proof the
// TUI is up and painting, and CTM may type (Codex queues the text at its composer).
//
// It still fails closed on everything that is NOT input chrome:
//   * `seed-only` provenance — CTM's own restored scrollback is not proof the agent drew anything;
//   * a live blocking widget (the hook-consent menu, or a pending approval / numbered choice) —
//     those REPLACE the composer;
//   * a frame with neither the composer (prompt row + model footer) NOR a live busy status line.
function detectComposerDrawn(text, { seedProvenance = 'unknown' } = {}) {
  if (seedProvenance === 'seed-only') return false;
  const raw = String(text || '');
  if (!raw.trim()) return false;
  const lines = printableLines(raw);
  if (!lines.length) return false;
  if (CODEX_PENDING_PROMPT_RE.test(raw) || CODEX_PENDING_NUMBERED_YES_RE.test(lines.join('\n'))) return false;
  if (isCodexHookReview(raw)) return false;
  // The live "Working … • esc to interrupt" status line is Codex's own composer-region paint:
  // proof the TUI is initialized even though the turn has not ended (busy is not a refusal).
  if (lines.some((line) => textHasCodexBusyStatus(line))) return true;
  const hasPrompt = lines.some((line) => CODEX_PROMPT_LINE_RE.test(line));
  if (!hasPrompt) return false;
  return lines.some((line) => CODEX_FOOTER_LINE_RE.test(line));
}

// The unambiguous live Codex approval/confirm widgets — the actual interactive
// prompt text, distinct from prose the agent may print. Kept narrow on purpose
// (hide-unless-confident): the explicit approval QUESTION and the confirm footer
// are real widget chrome; a numbered Yes/No PAIR is a menu. We deliberately do
// NOT fire on "tell Codex/the model what to do differently" alone, since that
// line also appears in the passive "Conversation interrupted" message after Esc.
//
// CODEX_APPROVAL_QUESTION_RE mirrors providers/codex.js QUESTION_RE: ALL five
// Codex approval kinds (run command / make edits / grant permissions / approve
// network / "<x> needs your approval") are tool-permission approvals, so they
// must report reason:'approval' (first-class) and NOT fall through to the
// confirm-footer branch as 'choice'. Recognizing only the run-command form was
// the bug behind "the auto-approver ignores Codex edit approvals": an edit /
// permissions / network / MCP prompt has the confirm footer but a non-command
// question, so it read as 'choice' and the shadow approver's choice-gate skipped
// it (a choice is the agent asking the USER to pick — nothing to auto-approve),
// leaving the prompt parked on "Needs You" without ever running the decision
// cascade.
const CODEX_APPROVAL_QUESTION_RE = /Would you like to (?:run the following command|make the following edits|grant these permissions)|Do you want to approve network access|.+ needs your approval\./i;
const CODEX_CONFIRM_WIDGET_RE = /Press enter to confirm or esc to cancel/i;
const CODEX_SUBMIT_WIDGET_RE = /enter to submit\s*\|\s*esc to cancel/i;
// The sub-agent-thread widget is a 3-option menu — option 1
// is "Yes, proceed", option 2 is the durable allow (whose label can exceed 80
// chars, e.g. "…don't ask again for commands that start with `<long command>`
// (p)"), and "No" is option 3. A fixed-width `1. Yes ... 2. No` window (the old
// CODEX_YESNO_MENU_RE) both requires No to be option 2 AND caps the gap at 80
// chars, so it misses this shape entirely. Scan the numbered OPTION lines
// instead (same shape as providers/codex.js OPTION_RE): true when option 1 is
// Yes and some LATER option within 6 lines is No, independent of option count
// or intervening label length.
function hasCodexYesNoOptionMenu(text) {
  const rawLines = String(text || '').split('\n');
  const options = [];
  rawLines.forEach((line, idx) => {
    const m = line.match(/^\s*[›❯> ]?\s*(\d+)\.\s*(Yes|No)\b/i);
    if (m) options.push({ idx, num: Number(m[1]), label: m[2] });
  });
  const yes = options.find((o) => o.num === 1 && /^Yes$/i.test(o.label));
  if (!yes) return false;
  return options.some((o) => o.idx > yes.idx && o.idx <= yes.idx + 6 && /^No$/i.test(o.label));
}
// A numbered option row whose action is an APPROVE variant — "1. Yes, proceed",
// "❯ 2. Yes, and don't ask again", "1. Approve", "1. Allow". Codex approvals
// always offer these; a user-CHOICE menu's options are domain values ("1. Kimi",
// "2. DeepSeek") instead. This is the length-INDEPENDENT signal: the option list is
// pinned to the footer at the bottom of the widget, unlike the question which a
// long wrapped command can push arbitrarily far up. (Lines are pre-trimmed by
// printableLines, so the row starts at the optional selection cursor or the digit.)
const CODEX_APPROVE_OPTION_RE = /^[›❯▶▸◉○]?[ \t]*\d+[.)][ \t]*(?:yes\b|proceed\b|approve\b|allow\b)/im;
const CODEX_MCP_ALLOW_OPTION_RE = /^[›❯▶▸◉○]?[ \t]*\d+[.)][ \t]*allow\b/im;
const CODEX_MCP_ALLOW_VARIANT_RE = /\bAllow for this session\b|\bAlways allow\b/i;

function isCodexMcpApprovalWidget(lines) {
  if (!Array.isArray(lines) || !lines.length) return false;
  const widget = lines.join('\n');
  if (!extractMcpServerTool(lines)) return false;
  return CODEX_MCP_ALLOW_OPTION_RE.test(widget) && CODEX_MCP_ALLOW_VARIANT_RE.test(widget);
}

// Positive "the agent is blocked at a live approval/choice widget" signal.
// Returns {reason:'approval'|'choice'} ONLY when a real widget is in the active
// prompt region (bottom of the viewport) and the agent is not mid-work. Returns
// null otherwise — an idle/finished composer is reported by detectTurnFinished,
// not here. Operates on viewport text or a raw ANSI tail.
function detectWaitingInput(text) {
  const raw = String(text || '');
  if (!raw.trim()) return null;
  const lines = printableLines(raw);
  if (!lines.length) return null;
  // The hook-consent menu is a first-class CHOICE and it is decided FIRST — ahead of the
  // CWD-chooser tail predicate and the busy-prose check — because both of those are POSITION-based:
  // a completed CWD chooser still on screen above a live consent menu makes the tail look like a
  // cwd widget (which attaches safeAutoAnswer 'session-directory' and lets the guarded CWD
  // auto-answer chain commit the user's consent for them), and Codex keeps painting its own
  // "Working…" status line underneath a widget. A complete, still-live menu IS the live screen, so
  // nothing may outrank it. It is deliberately reported WITHOUT safeAutoAnswer: option 2 durably
  // trusts every pending hook, option 3 neither trusts nor runs them, and the owner's policy is
  // manual review — no answer may be committed on the user's behalf.
  if (isCodexHookReview(raw)) return { reason: 'choice', kind: 'hook-trust' };
  const cwdTailLines = lines.slice(-14);
  if (cwdTailLines.some((line) => CODEX_RESUME_CWD_TITLE_RE.test(line)) &&
      cwdTailLines.some((line) => CODEX_RESUME_CWD_TRANSIENT_OPTION_RE.test(line))) {
    return { reason: 'choice', kind: 'cwd', safeAutoAnswer: 'session-directory' };
  }
  // Still working ("Working (5s) • esc to interrupt") → not waiting on the user.
  if (lines.some(line => textHasCodexBusyStatus(line))) return null;
  const tail = lines.slice(-10).join('\n');
  // An explicit approval question is a tool-permission approval (run / edit /
  // permissions / network / MCP), first-class over the generic menu detector.
  if (CODEX_APPROVAL_QUESTION_RE.test(tail)) return { reason: 'approval' };
  // A confirm footer / Yes-No pair at the bottom is a LIVE widget. A long command
  // (a `node -e "…"` one-liner, a heredoc, a big diff) wraps across an UNBOUNDED
  // number of rows and pushes the approval QUESTION arbitrarily far above the
  // bottom tail — so we must NOT key off the question's position (a fixed-line
  // rescan misses any command taller than the window). Classify length-
  // INDEPENDENTLY instead:
  //   1) Scan the CURRENT widget block — from the bottom up to (not across) the
  //      previous widget's footer, so a command of ANY height is covered and a
  //      stale resolved prompt above can't leak in — for the approval question.
  //   2) Fall back to the OPTION LIST, which is always pinned to the footer at the
  //      bottom regardless of command height: a Codex approval offers Yes/proceed/
  //      approve options; a user CHOICE offers domain values. The option signal
  //      still fires even if the question scrolled clean off the captured frame.
  // Getting this wrong (reporting 'choice') makes the shadow approver's choice-gate
  // SKIP the prompt — nothing to auto-approve — parking a rule-approvable command
  // on "Needs You" forever.
  if (CODEX_CONFIRM_WIDGET_RE.test(tail) || CODEX_SUBMIT_WIDGET_RE.test(tail) || hasCodexYesNoOptionMenu(tail)) {
    const isWidgetFooter = (line) => CODEX_CONFIRM_WIDGET_RE.test(line) || CODEX_SUBMIT_WIDGET_RE.test(line);
    let currentFooterIdx = lines.length;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (isWidgetFooter(lines[i])) { currentFooterIdx = i; break; }
    }
    let widgetTop = 0;
    for (let i = currentFooterIdx - 1; i >= 0; i -= 1) {
      if (isWidgetFooter(lines[i])) { widgetTop = i + 1; break; }
    }
    const widgetLines = lines.slice(widgetTop);
    const widget = widgetLines.join('\n');
    if (CODEX_APPROVAL_QUESTION_RE.test(widget) ||
        isCodexMcpApprovalWidget(widgetLines) ||
        (CODEX_CONFIRM_WIDGET_RE.test(tail) && CODEX_APPROVE_OPTION_RE.test(widget))) {
      return { reason: 'approval' };
    }
    // Footer present but neither an approval question nor a Yes/approve option in
    // this widget — the options are domain values (a genuine user choice) or the
    // whole widget scrolled off; report the conservative 'choice' (never auto-act).
    return { reason: 'choice' };
  }
  return null;
}

// Codex-owned settings overlays are choices, but they are not agent-authored
// questions or permission cards. CTM must keep them on the live frame path and
// must not force a composed clean snapshot over them. Keep this recognition in
// the Codex adapter so generic convergence policy remains provider-agnostic.
function detectInteractionOwnership(text) {
  const lines = printableLines(String(text || '')).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 4) return null;
  const titleIndex = lines.findIndex((line) =>
    /^Select Model$/i.test(line) || /^Select Reasoning Level for\s+\S.+$/i.test(line));
  if (titleIndex < 0) return null;
  const footerIndex = lines.findIndex((line, index) => index > titleIndex &&
    /^Press enter to confirm or esc to go back$/i.test(line));
  if (footerIndex < 0) return null;
  const optionRows = lines.slice(titleIndex + 1, footerIndex).filter((line) =>
    /^[>❯▸›▶\s]*\d+[.)]\s+\S/.test(line));
  return optionRows.length >= 2
    ? { owner: 'provider', type: 'settings-selector' }
    : null;
}

function isCodexStatusRedraw(data) {
  const stripped = stripAnsi(data).trim();
  return (
    stripped.length <= 160 &&
    (CODEX_STATUS_FRAGMENT_RE.test(stripped) ||
      textHasCodexBusyStatus(stripped)) &&
    isCursorAddressedRedraw(data)
  );
}

function normalizeCodexStatusLine(text) {
  return String(text || '').replace(/^[\s•◦·∙●○]+/u, '').trim();
}

function isCodexBusyStatusLine(text) {
  const compact = normalizeCodexStatusLine(text).slice(0, PRINTABLE_LINE_MAX_CHARS);
  return CODEX_BUSY_STATUS_LINE_RE.test(compact) ||
    CODEX_BUSY_GENERIC_STATUS_LINE_RE.test(compact) ||
    CODEX_BUSY_COMPACT_STATUS_LINE_RE.test(compact);
}

function textHasCodexBusyStatus(text) {
  const clean = stripAnsi(text).replace(/\r/g, '\n');
  return clean.split('\n').some((line) => isCodexBusyStatusLine(line));
}

// How many detached background terminals the footer currently reports (0 = none). Flattens
// whitespace so a wrapped/spaced footer still matches; reads the whole frame because the phrase
// sits inline in the footer next to the model/cwd line.
function codexBackgroundTerminalCount(text) {
  const clean = stripAnsi(String(text || '')).replace(/\s+/g, ' ');
  const m = CODEX_BACKGROUND_TERMINAL_RE.exec(clean);
  return m ? (Number(m[1]) || 0) : 0;
}

// The agent is mid-turn when its "Working… • esc to interrupt" status line (or a
// background-terminal wait) is on screen. server.js's generating-gate uses this to
// suppress the idle-notify so a long, output-quiet Codex turn whose composer matches
// a global prompt pattern is not mislabeled "Needs You". Same signal Codex's own
// detectWaitingInput/detectTurnFinished already trust.
function detectActivelyGenerating(text) {
  // Per line: base.stripAnsi (inside textHasCodexBusyStatus) drops newlines, so a
  // whole-buffer call would miss the status line — mirror detectWaitingInput.
  return printableLines(text).some((line) => textHasCodexBusyStatus(line));
}

// Codex's TUI (ratatui) repaints the live "Working (Ns • esc to interrupt)" spinner with
// CELL-LEVEL DIFFING: once the line is on screen, each per-second tick re-emits only the
// changed digit cells (e.g. "9"), wrapped in synchronized-update markers, NOT the words
// "Working"/"esc to interrupt". Such a tick passes isCodexStatusRedraw (digit alphabet +
// cursor-addressed) but carries no busy LETTERS, so textHasCodexBusyStatus / the loose
// fragment matcher both miss it and the session wrongly idles after the 15s hold. This
// recognizes a live status-region repaint (incl. a digit-only tick) that is NOT the idle
// composer and NOT a turn-finished frame, so the server can renew busy evidence on it —
// but ONLY while a recent genuine "Working" line has already SEEDED a live-spinner window
// (the server tracks that), since the same tiny redraw shape can appear as idle chrome.
function isCodexSpinnerTickChunk(data) {
  if (!isCodexStatusRedraw(data)) return false;
  if (isCodexIdlePromptRedraw(data)) return false;
  if (detectTurnFinished(stripAnsi(data))) return false;
  return true;
}

// ─── hook-consent recognizer ───
// ONE shared, pure, dependency-free recognizer for Codex's hook-consent menu — the screen
// Codex paints when it finds a hook definition that is new or has changed since the last
// review:
//
//   Hooks need review
//   1 hook is new or changed.
//   Hooks can run outside the sandbox after you trust them.
//   ❯ 1. Review hooks
//     2. Trust all and continue
//     3. Continue without trusting (hooks won't run)
//   enter confirm · esc skip
//
// It lives in THIS provider adapter on purpose: the detector below, lib/input-readiness.js and
// lib/resume-viewport-classifier.js all need the same shape, and this module is already inside the
// server's runtime closure — a separate lib/ module would add a file to that closure for no
// benefit. Hand-copied regexes drift, and a stale recognizer is exactly how a live consent menu
// gets read as a ready composer.
//
// Contract (deliberately narrow — hide-unless-confident, like the codex detector's other
// widget predicates):
//   * The TITLE must be a whole row ("Hooks need review"), never a phrase inside a prose line.
//   * All THREE numbered option labels must be present, numbered 1/2/3 — a partial menu, or a
//     note quoting one label, grants no authority.
//   * An actual footer row must follow them: modern "enter confirm · esc skip", or historical
//     "Press enter to confirm or esc to go back/cancel".
//   * The selection cursor may sit on ANY row (Codex paints ❯/›/▶/▸/◉/○ on the selected row).
//   * The menu is anchored on the MOST RECENT whole-row title and the FIRST footer that follows
//     it. An older complete menu higher up can never lend its options (or its footer) to a newer,
//     still-incomplete one — e.g. a complete historical menu followed by a partial repaint under a
//     new title is NOT a live menu.
//   * A STALE menu followed by a genuine, later idle composer (a prompt row and then a model
//     footer) is NOT active — the composer is the newer truth. Model chrome ALONE (a footer
//     row with no prompt row after the menu) leaves the menu active: Codex paints its status
//     footer underneath the dialog. A numbered OPTION row is never a composer row.
//   * isCodexHookReview() and isStaleCodexHookReview() are the two projections of ONE parse, so
//     no caller can drift from the other: the classifier suppresses its provider-agnostic menu
//     fallback for exactly the stale case the detector already refuses to call active.
//
// It is a RECOGNIZER, not an actor: no bytes, no hooks.state write, no safeAutoAnswer, no
// "default" choice. Option 2 ("Trust all and continue") durably trusts every pending hook and
// option 3 neither trusts nor runs them, so the owner's "Require review" policy is that this
// menu is always a human decision.

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// CSI with numeric/private params ("\x1b[1;1H", "\x1b[?2026h", "\x1b[0m").
const ANSI_CSI_RE = /\x1b\[[0-9;?<=>]*[a-zA-Z]/g;
// CSI with intermediate bytes ("\x1b[0 q").
const ANSI_CSI_INTERMEDIATE_RE = /\x1b\[[0-9;?]*[ -/]+[@-~]/g;
// Two-character escapes ("\x1bM", "\x1b7", "\x1b=").
const ANSI_ESC_RE = /\x1b[@-Z\\-_]/g;
// Cursor addressing is a ROW SEPARATOR once the escapes are gone: base.stripAnsi deletes
// \x00-\x1f (including \n), so it flattens a whole screen into one row and every anchored
// ^…$ row test below would match against garbage. Keep the row structure.
const CURSOR_ROW_RE = /\x1b\[[0-9]+;[0-9]+[Hf]/g;
const CURSOR_MOVE_RE = /\x1b\[[0-9]+[ABCD]/g;

function stripAnsiPreserveRows(viewportText) {
  return String(viewportText == null ? '' : viewportText)
    .replace(CURSOR_ROW_RE, '\n')
    .replace(CURSOR_MOVE_RE, '\n')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_CSI_INTERMEDIATE_RE, '')
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_ESC_RE, '')
    .replace(/\r\n?/g, '\n');
}

function hookReviewRows(viewportText) {
  return stripAnsiPreserveRows(viewportText)
    .replace(/\u00a0/g, ' ')
    .split('\n')
    .map((row) => row.trim())
    .filter(Boolean);
}

const TITLE_ROW_RE = /^hooks need review$/i;
const FOOTER_ROW_RE = new RegExp(
  '^(?:enter confirm(?:\\s*[·•∙]\\s*|\\s+)esc skip'
  + '|press enter to confirm or esc (?:to go back|to cancel|go back|cancel))$',
  'i',
);
// Optional selection cursor, a 1-2 digit ordinal, "." or ")", then the label.
const OPTION_ROW_RE = /^(?:[›❯▶▸◉○>]\s*)?(\d{1,2})[.)]\s+(\S.*?)\s*$/;
// The three option labels, in the order Codex numbers them. The third label's parenthetical
// ("(hooks won't run)") is provider chrome, so only its head is pinned.
const OPTION_LABEL_RES = [
  /^review hooks$/i,
  /^trust all and continue$/i,
  /^continue without trusting\b/i,
];
// Mirrors this module's own CODEX_PROMPT_LINE_RE / CODEX_FOOTER_LINE_RE; kept private to the
// recognizer so its parse stays independent of the composer predicates:
// these two shapes only answer "did a NEWER composer paint after the menu?" — never grant
// anything.
const COMPOSER_PROMPT_ROW_RE = /^(?:›|❯|>)\s*(?:\S.*)?$/;
const MODEL_FOOTER_ROW_RE = /^(?:gpt|claude|codex|gemini|deepseek|kimi|moonshot|qwen|llama|mistral)[\w.+-]*(?:\s+[\w.+-]+){0,8}\s+[·-]\s+(?:~|\/|\.\.?\/)/i;

function optionRows(rows) {
  const options = [];
  for (const row of rows) {
    const match = OPTION_ROW_RE.exec(row);
    if (match) options.push({ num: Number(match[1]), label: match[2].trim() });
  }
  return options;
}

// A numbered OPTION row ("\u276f 1. Review hooks") is menu chrome, never a composer: its cursor glyph is
// the same glyph a composer prompt uses, so it must be excluded before any composer test.
const NUMBERED_OPTION_ROW_RE = /^[\u203a\u276f\u25b6\u25b8\u25c9\u25cb>]\s*\d{1,2}[.)]\s+\S/;

// True when a genuine idle composer (prompt row, then a model/cwd footer row) painted strictly
// BELOW the menu footer: the menu above it is scrollback, not the live screen.
function hasLaterLiveComposer(rows, footerIndex) {
  const tail = rows.slice(footerIndex + 1);
  for (let i = 0; i < tail.length - 1; i += 1) {
    if (NUMBERED_OPTION_ROW_RE.test(tail[i])) continue;
    if (!COMPOSER_PROMPT_ROW_RE.test(tail[i])) continue;
    if (tail.slice(i + 1).some((row) => MODEL_FOOTER_ROW_RE.test(row))) return true;
  }
  return false;
}

// The ONE parse: the most recent whole-row title, the first footer after it, the three option labels
// between them (and nothing borrowed from an earlier menu), plus whether a newer composer painted
// below that footer.
// @returns {null | {rows: string[], titleIndex: number, footerIndex: number, staleComposer: boolean}}
function parseCodexHookReview(viewportText) {
  const rows = hookReviewRows(viewportText);
  if (!rows.length) return null;
  let titleIndex = -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (TITLE_ROW_RE.test(rows[i])) { titleIndex = i; break; }
  }
  if (titleIndex < 0) return null;
  let footerIndex = -1;
  for (let i = titleIndex + 1; i < rows.length; i += 1) {
    if (FOOTER_ROW_RE.test(rows[i])) { footerIndex = i; break; }
  }
  if (footerIndex < 0) return null;
  const options = optionRows(rows.slice(titleIndex + 1, footerIndex));
  const complete = OPTION_LABEL_RES.every((re, index) =>
    options.some((option) => option.num === index + 1 && re.test(option.label)));
  if (!complete) return null;
  return { rows, titleIndex, footerIndex, staleComposer: hasLaterLiveComposer(rows, footerIndex) };
}

// @returns {boolean} true only for a complete hook-consent menu that is still the live screen.
function isCodexHookReview(viewportText) {
  const parsed = parseCodexHookReview(viewportText);
  return !!parsed && !parsed.staleComposer;
}

// @returns {boolean} true only for a complete hook-consent menu whose screen has since been replaced
// by a genuinely newer composer (so the menu is scrollback). Its own projection of the same parse.
function isStaleCodexHookReview(viewportText) {
  const parsed = parseCodexHookReview(viewportText);
  return !!parsed && parsed.staleComposer;
}


// The CURRENT menu's OWN rows only — its title row through its footer row — for callers that must
// show THIS widget's options rather than whatever numbered list happens to be on screen (a
// completed CWD chooser painted above a live consent menu is a different widget with different
// options, and its fingerprint is what the guarded CWD auto-answer keys on).
// @returns {null | string} null when the screen is not a complete, still-live hook menu.
function codexHookReviewMenuText(viewportText) {
  const parsed = parseCodexHookReview(viewportText);
  if (!parsed || parsed.staleComposer) return null;
  return parsed.rows.slice(parsed.titleIndex, parsed.footerIndex + 1).join('\n');
}

module.exports = {
  ...baseDetector,
  id: 'codex',

  // hook-consent recognizer (defined above). Exported so lib/input-readiness.js and
  // lib/resume-viewport-classifier.js share ONE parse with this detector.
  isCodexHookReview,
  isStaleCodexHookReview,
  codexHookReviewMenuText,
  // Codex's ratatui status frames arrive in bursts. A short Claude-style
  // debounce lets the sidebar bounce between Running and Waiting/Idle while the
  // terminal still says "Working". Keep the busy state stable long enough for
  // multiple server heartbeats to confirm or renew it, while explicit
  // approval/choice prompts still bypass this elsewhere.
  idleDebounceMs: 15000,

  isActiveChunk(data) {
    if (!baseDetector.isActiveChunk(data)) return false;
    if (isCodexIdlePromptRedraw(data) || isCodexPassiveDiagnosticChunk(data)) return false;
    if (isCodexStatusRedraw(data)) {
      // Tiny status-region redraws (≤160 chars): the busy LINE is the channel. The old 3-letter fragment matcher
      // ("king", "Wo7") is deleted: a split "Working" is reassembled by the server's rolling
      // busy-evidence buffer, and digit-only spinner ticks are isCodexSpinnerTickChunk's job.
      return detectActivelyGenerating(data);
    }
    if (isCursorAddressedRedraw(data)) {
      // Positive-evidence rule: a cursor-addressed frame/region repaint is
      // agent work ONLY when a live busy-status line is in it (strict
      // per-line match — printableLines preserves the row structure that
      // stripAnsi would flatten). Everything else — MCP startup status,
      // welcome animation, update nudges, the history half of a split
      // full-frame repaint — is TUI chrome an IDLE codex paints too, and one
      // mis-scored chunk holds the sidebar on "Running" for the whole 15s
      // codex hold. Genuine work keeps its busy row on screen and
      // repainting, so per-chunk strictness costs nothing (split fragments
      // are reassembled by the server's rolling busy-evidence buffer).
      return detectActivelyGenerating(data);
    }
    return true;
  },
  isStatusOnlyChunk(data) {
    return isCodexStatusRedraw(data) ||
      isCodexIdlePromptRedraw(data) ||
      isCodexPassiveDiagnosticChunk(data) ||
      (isCursorAddressedRedraw(data) && !detectActivelyGenerating(data));
  },
  isBusyStatusChunk(data) {
    return isCodexStatusRedraw(data) && textHasCodexBusyStatus(data);
  },
  // A rendered TUI surface — codex positioned the cursor and drew a screen (idle composer, busy
  // frame, or startup dialog). This proves only that the terminal can be shown. It does NOT prove
  // that codex has parsed the rollout or can consume input: init/trust/update frames can precede a
  // multi-second history load. Input readiness is decided by lib/input-readiness.js from live
  // post-seed composer evidence, dialog state, rollout size, and elapsed time.
  isRenderedFrameChunk(data) {
    return baseDetector.isActiveChunk(data) && isCursorAddressedRedraw(data);
  },
  textHasCodexBusyStatus,
  codexBackgroundTerminalCount,
  isCodexIdlePromptRedraw,
  isCodexSpinnerTickChunk,
  detectTurnFinished,
  // The provider-ready submission gate's predicate: "the TUI has drawn its input chrome this
  // generation" (composer OR live busy status), NOT "the turn ended". See the definition.
  detectComposerDrawn,
  // Semantic "Codex is sitting at a usable composer" hook for the resume lifecycle
  // (lib/resume-viewport-classifier.js). Without it, classifyResumeViewport could NEVER return
  // 'ready' for codex: its only other path is the isRenderedFrameChunk fallback, and that is a RAW
  // PTY CHUNK predicate — it needs ANSI escapes, while the resume classifier is fed the headless
  // mirror's translateToString() output, which is plain text. So a finished resume sitting at a
  // perfectly good composer classified as 'unknown' and the quiet deadline killed it with "Codex
  // stopped before reaching an interactive composer" (a past incident: a quiet deadline killed a
  // ready composer). detectTurnFinished is exactly this predicate, already trusted by the
  // server to close turns, and documented to work on viewport text OR a raw ANSI tail — so it
  // strictly dominates the fallback (it is true everywhere the fallback was, and unlike the
  // fallback it will not call a mid-work full repaint "ready").
  detectReadyComposer,
  detectWaitingInput,
  detectInteractionOwnership,
  detectActivelyGenerating,
  _test: {
    printableLines,
    isCodexPassiveDiagnosticChunk,
  },
};
