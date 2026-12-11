'use strict';
// Claude Code state detector.
// Claude Code emits a lot of cursor-addressed redraws (Ink rewriting the same
// lines every tick), but during long tool/thinking turns its meaningful task
// progress frames can be many seconds apart. The detector still suppresses
// spinner/footer-only redraws below; this debounce only stretches activity after
// meaningful frames so the sidebar does not flap idle between sparse updates.

const { createHash } = require('node:crypto');
const { baseDetector, stripAnsi } = require('./base');
const CLAUDE_READY_DETECTOR_V2_ENABLED = process.env.CTM_CLAUDE_READY_DETECTOR_V2 !== '0';

const CLAUDE_STATUS_FRAGMENT_RE = /^(?:[✻✳✢✶◐◓◑◒⏺●○■□✔✓]+|Run|Runn|Runni|Runnin|Running\.{0,3}|unning|Thinking\.{0,3}|\(?ctrl\+o\s*to\s*expand\)?|>?\s*esc\s+to\s+interrupt|[⏵>]+\s*(?:accept edits|auto mode)\s+on\s+\(shift\+tab\s+to\s+cycle\)(?:\s*·\s*esc\s+to\s+interrupt)?(?:\s*·\s*ctrl\+t\s+to\s+(?:show|hide)\s+task)?|ctrl\+t\s+to\s+show\s+tasks?|\?\s+for\s+shortcuts|Native installation exists but .*? is not in your PATH\. Run:|echo\s+['"]export\s+PATH=.*)$/i;
const CLAUDE_PROMPT_LINE_RE = /^(?:›|❯|>)\s*(?:\S.*)?$/;
// `paste again to expand` is Claude Code's idle hint shown after a bracketed paste collapses a large
// paste into a summary row — it sits on the ready composer, below
// the `❯` prompt row, exactly where `? for shortcuts` / `accept edits on` sit, so it belongs in this set.
const CLAUDE_IDLE_FOOTER_LINE_RE = /(?:accept edits|auto mode)\s+on\s+\(shift\+tab\s+to\s+cycle\)|\besc\s+to\s+interrupt\b|\bctrl\+t\s+to\s+(?:show|hide)\s+tasks?\b|\bctrl\+o\s+to\s+expand\b|\bpaste again to expand\b|\?\s+for\s+shortcuts/i;
// Passive completion summary, shape-based: a summary glyph then `<word> for <N><s|m|h>` ("✻ Crunched for 6m 5s · done 2:29 PM",
// "✻ Worked for 12s") is passive whatever the verb; the glyph-less legacy "Worked for N" stays passive too.
const CLAUDE_WORKED_LINE_RE = /^(?:[✻✳✢✶*•]\s*\p{L}+|Worked)\s+for\s+\d+\s*[smh]\b(?![^\n]*(?:…|\.\.\.|\())/iu;
const CLAUDE_PASSIVE_BORDER_LINE_RE = /^[\s─━═│┃┌┐└┘├┤┬┴┼╭╮╰╯]+$/u;
// Same idle-footer vocabulary as the legacy regex above; `paste again to expand` (see the legacy
// comment) is the bracketed-paste-collapse hint an observed capture carries.
const CLAUDE_V2_IDLE_FOOTER_RE = /(?:accept edits|auto mode)\s+on\s+\(shift\+tab\s+to\s+cycle\)|\bctrl\+t\s+to\s+(?:show|hide)\s+tasks?\b|\bctrl\+o\s+to\s+expand\b|\bpaste again to expand\b|\?\s+for\s+shortcuts/i;
const CLAUDE_V2_COMPOSER_RE = /^(?:[│┃║▏▕|]\s*)?[─━═\s]*(?:›|❯|>)[─━═\s]*(?:[│┃║▏▕|])?$/u;
// The V2 spinner glyph class. `·` is a real Claude Code busy frame ("· Cerebrating… (37s)"), not idle
// punctuation; `✺✹✸✷` are further frames of the same spinner. Both V2 busy
// regexes below are built from this one class so they always agree.
const CLAUDE_V2_SPINNER_GLYPHS = '[·*✻✳✢✶✽✺✹✸✷◐◓◑◒]';
const CLAUDE_V2_BUSY_STATUS_RE = new RegExp('^' + CLAUDE_V2_SPINNER_GLYPHS + '\\s*(?:thinking|running|working|restoring|fermenting|wrangling|baking|searching|reading|writing|analyzing|implementing)\\b.*\\([^)]*?(?:\\d+\\s*(?:ms|s|m|h)\\b|[\\d.,]+k?\\s*tokens\\b|esc\\s+to\\s+interrupt\\b)', 'iu');
// A tool-call bullet (`⏺ Bash(npm test …)`) is not a spinner: a generic spinner line needs the elapsed-time or token group,
// never an ellipsis alone, and a passive `<word> for <N>s` summary is excluded whatever the verb. `⏺` / `●` are the
// assistant-message bullets ("⏺ Done. Tests passed (12s)."), so they are in neither V2 spinner glyph class, and both V2
// regexes need the elapsed-time, token count, or `esc to interrupt` INSIDE parentheses.
const CLAUDE_V2_GENERIC_SPINNER_RE = new RegExp('^' + CLAUDE_V2_SPINNER_GLYPHS + '\\s*(?!\\p{L}+\\s+for\\s+\\d+\\s*[smh]\\b)\\S+\\b.*\\([^)]*?(?:\\d+\\s*(?:ms|s|m|h)\\b|[\\d.,]+k?\\s*tokens\\b|esc\\s+to\\s+interrupt\\b)', 'iu');
const CLAUDE_BUSY_CHUNK_RE = /(?:^|\n)\s*(?:[*✻✳✢✶✽◐◓◑◒⏺●·]\s*)?(?!Worked for\b)\p{L}[\p{L}\p{N}'-]*(?:ing|…)[^\n]*(?:\(\s*\d+\s*(?:ms|s|m|h)|[\d.,]+k?\s*tokens\b|…|\.\.\.)/iu;

function isClaudeRedraw(data) {
  const s = String(data || '');
  return (
    /\x1b\[[0-9]+A/.test(s) && /\x1b\[[0-9;?]*J/.test(s)
  ) || (
    /\x1b\[[0-9]+;[0-9]+H/.test(s) && /\x1b\[[0-9;?]*[KJ]/.test(s)
  ) || /\x1b\[\?2026h/.test(s);
}

function isClaudeCursorAddressedFrame(data) {
  const s = String(data || '');
  return (
    /\x1b\[[0-9]+A/.test(s) && /\x1b\[[0-9;?]*J/.test(s)
  ) || (
    /\x1b\[[0-9]+;[0-9]+H/.test(s) && /\x1b\[[0-9;?]*[KJ]/.test(s)
  );
}

function isClaudeRenderedInteractiveFrame(data) {
  const raw = String(data || '');
  if (isClaudeHorizontalComposerPaint(raw)) return true;
  if (!isClaudeCursorAddressedFrame(raw)) return false;
  // Cursor movement plus a clear is not sufficient: startup diagnostics can
  // use those controls before Ink has painted an interactive TUI. Require a
  // composer, active-turn status, or live prompt from the bounded frame probe.
  return detectReadyComposer(raw)
    || detectActivelyGenerating(raw)
    || !!detectWaitingInput(raw);
}

function isClaudeHorizontalComposerPaint(data) {
  const raw = String(data || '');
  if (!/\x1b\[[0-9]+G/.test(raw)) return false;
  const lines = printableLines(raw);
  if (!lines.length) return false;
  const hasPrompt = lines.some(line => CLAUDE_PROMPT_LINE_RE.test(line));
  const hasFooter = lines.some(line => CLAUDE_IDLE_FOOTER_LINE_RE.test(line));
  return hasPrompt && hasFooter;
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

// Every spinner/busy regex below sees at most this many characters of a line (the `.*` before the token
// group is quadratic on a long digit/comma line).
const PRINTABLE_LINE_MAX_CHARS = 512;

function printableLines(data) {
  return stripAnsiPreserveLines(data)
    .replace(/\u00a0/g, ' ')
    .split(/\n+/)
    .map(line => line.trim().slice(0, PRINTABLE_LINE_MAX_CHARS))
    .filter(Boolean);
}

function isClaudePassivePromptLine(line) {
  const text = String(line || '').trim();
  if (!text) return true;
  return CLAUDE_PROMPT_LINE_RE.test(text) ||
    CLAUDE_IDLE_FOOTER_LINE_RE.test(text) ||
    CLAUDE_WORKED_LINE_RE.test(text) ||
    CLAUDE_STATUS_FRAGMENT_RE.test(text) ||
    CLAUDE_PASSIVE_BORDER_LINE_RE.test(text);
}

function isClaudeIdlePromptRedraw(data) {
  if (!isClaudeRedraw(data)) return false;
  const lines = printableLines(data);
  if (!lines.length) return false;
  const hasPrompt = lines.some(line => CLAUDE_PROMPT_LINE_RE.test(line));
  const hasFooter = lines.some(line => CLAUDE_IDLE_FOOTER_LINE_RE.test(line));
  if (!hasPrompt || !hasFooter) return false;
  return lines.every(isClaudePassivePromptLine);
}

// A chunk made ONLY of passive lines that includes the completion summary ("✻ Crunched for 6m 5s · done 2:29 PM"): the
// turn already ended, so the summary is neither a busy line nor agent output.
function isClaudePassiveSummaryRedraw(data) {
  const lines = printableLines(data);
  if (!lines.length) return false;
  return lines.some(line => CLAUDE_WORKED_LINE_RE.test(line)) && lines.every(isClaudePassivePromptLine);
}

// Live Claude approval/choice widget shapes. A real prompt highlights a
// selection row (❯ 1. Yes / ❯ Allow / ❯ Run) and/or asks an approval question
// with a confirm footer. These parallel approval-agent.js's LIVE_SELECTION_CURSOR_RE
// / LIVE_PROMPT_FOOTER_RE (which serve the auto-approver); kept here so the banner
// path's "at a live prompt?" answer comes from the provider detector, not from
// global content regexes tested over the whole tail.
// Leading box-frame border ("│ ❯ 1. …") — a menu rendered inside a bordered widget
// prefixes each row with a vertical rule. It is allowed (optional) before the cursor
// so a boxed AskUserQuestion reads like a borderless one; without it the menu rows
// fail to match and the whole widget classifies as `none`, stranding a stale banner.
const CLAUDE_BOX_BORDER = '(?:[│┃║▏▕|]\\s*)?';
const CLAUDE_SELECTION_CURSOR_RE = new RegExp('^\\s*' + CLAUDE_BOX_BORDER + '[❯▸›▶➤◆→]\\s*(?:\\d+[.)]\\s*)?(?:yes\\b|allow\\b|approve\\b|proceed\\b|accept\\b|run\\b|make edits|don\'?t ask|always)', 'i');
const CLAUDE_APPROVAL_QUESTION_RE = /\bDo you want to (?:proceed|make this edit|create|run|allow)\b/i;
// Claude Code's "read
// outside the working directories" permission dialog. Its title row is "Read outside the working
// directories" and its question row is "Allow this read outside the working directories?", so the
// approval vocabulary above misses it entirely; the screen instead LOOKS like a yes/no approval
// (a `❯ 1. Yes, …` cursor row plus an `Esc to cancel · Tab to amend` footer), which is why it was
// mis-read as an approval before this. Named so the lane path (server/parts/30-wait-state.js
// `_blockingWaitFor`) can route it to the EM as a `dialog` with a recommended key, and so an off-lane
// session keeps its ordinary card (lib/wait-state.js collapses the reason through its own
// numbered-menu branch).
const CLAUDE_OUTSIDE_READ_RE = /Allow this read outside the working directories\?|Read outside the working directories/i;
const CLAUDE_CONFIRM_FOOTER_RE = /\benter to confirm\b|\besc to (?:cancel|reject|go back)\b|press enter to (?:confirm|continue)/i;
// Any numbered option row (cursor optional): "❯ 1. X", "  2. Y". Loose on its own —
// it also matches enumerated PROSE ("2. Double-stat (low): ..."), so it only counts
// toward a real menu alongside a highlight cursor or a menu nav footer (below).
const CLAUDE_NUMBERED_OPTION_RE = new RegExp('^\\s*' + CLAUDE_BOX_BORDER + '[❯▸›▶➤◆→]?\\s*\\d+[.)]\\s+\\S');
// A HIGHLIGHTED numbered option (selection cursor REQUIRED) — present in a real
// interactive menu ("❯ 1. Investigate"), absent from a prose findings list.
const CLAUDE_MENU_CURSOR_OPTION_RE = new RegExp('^\\s*' + CLAUDE_BOX_BORDER + '[❯▸›▶➤◆→]\\s*\\d+[.)]\\s+\\S');
// A menu navigation footer ("Enter to select · ↑/↓ to navigate"): the other positive
// tell that the numbered rows are an interactive selection menu, not prose.
const CLAUDE_MENU_NAV_FOOTER_RE = /\bto\s+(?:select|navigate)\b|↑\s*\/\s*↓|↑\/↓/i;
// A yes/no-flavored option — the hallmark of a real yes/no APPROVAL menu (Yes / No /
// Allow / Deny / …) as opposed to an arbitrary multi-option CHOICE menu. The menu's
// OPTIONS, not its question text, decide approval-vs-choice: an AskUserQuestion-style
// menu can ask "...do you want to proceed?" (which matches the approval question regex)
// yet offer several non-yes/no answers, and it must read as a choice — otherwise the
// banner renders Approve/Deny (inject '1'/Esc) on it and the approval label path,
// which hunts for a command, comes back blank.
const CLAUDE_YESNO_OPTION_RE = /^\s*[❯▸›▶➤◆→]?\s*(?:\d+[.)]\s*)?(?:yes\b|no\b|allow\b|deny\b|approve\b|reject\b|proceed\b|cancel\b|accept\b|always\b|don'?t\b|keep planning\b)/i;
const CLAUDE_YN_RE = /\(Y\/n\)\s*$/i;
// CLAUDE_SELECTION_CURSOR_RE matches on a cursor glyph + keyword ALONE, so it also
// matches queued composer prose that happens to start with one of those keywords (e.g. "›
// proceed with the deploy now" — a typed-ahead message while a background agent
// works). A NUMBERED cursor row ("❯ 2. Yes, allow all edits during this session
// (shift+tab)") is structurally a menu option regardless of length — queued composer
// prose essentially never starts with "N. " — so it is exempt: length-capping it made a
// genuine approval invisible whenever the cursor sat on a long option (arrow-key
// navigation, the auto-approver stepping through the menu). NON-numbered cursor rows must
// look like a label, not a sentence, after the cursor glyph and optional box border are
// stripped: ≤48 chars AND ≤4 words. Real non-numbered options ("Allow once",
// "Yes, proceed", "Don't ask again") are ≤3 words; the canonical bug line "proceed with
// the deploy now" is 5 words and fails the guard itself — which matters for the
// APPROVAL branch, where the standalone-cursor corroboration rule below does not apply.
const CLAUDE_NUMBERED_CURSOR_ROW_RE = new RegExp('^\\s*' + CLAUDE_BOX_BORDER + '[❯▸›▶➤◆→]\\s*\\d+[.)]\\s+\\S');
const CLAUDE_SELECTION_STRIP_RE = new RegExp('^\\s*' + CLAUDE_BOX_BORDER + '[❯▸›▶➤◆→]\\s*');
function isOptionShapedSelectionLine(line) {
  const text = String(line || '');
  if (CLAUDE_NUMBERED_CURSOR_ROW_RE.test(text)) return true;
  const stripped = text.replace(CLAUDE_SELECTION_STRIP_RE, '').trim();
  if (!stripped) return true;
  if (stripped.length > 48) return false;
  return stripped.split(/\s+/).filter(Boolean).length <= 4;
}
// The agent's free-text composer: a prompt line (›/❯/>), bare or with text.
// Its presence BELOW an approval/choice anchor is the real "idle, awaiting text"
// signal — the live approval widget REPLACES this composer. (The idle/working
// FOOTER — "esc to interrupt", "? for shortcuts" — can still be painted beneath a
// live approval, so footer presence alone must NOT veto. That blanket veto was the
// cause of approval cards never appearing live until a restart re-rendered a frame
// that happened to drop the footer from the captured tail.)
// The composer ROW: a bare prompt glyph OR one followed by text. The idle composer is
// painted with typed text (`❯ continue`) or Claude's dim placeholder hint
// (`❯ Try "fix the failing test"`), and a bare-only match let the user's own echoed
// `❯ 2. Implement here: …` plus a transcript list latch a false choice (a past
// session; Enter was diverted into a rejected prompt channel). A highlighted MENU row
// (`❯ 1. Yes`) also has this shape, but it is the selection anchor itself, so
// `composerIdx === selIdx` and `!(composerIdx > choiceIdx)` still holds: a REAL menu stays
// live, and only a composer row BELOW the anchor marks it stale.
const CLAUDE_COMPOSER_ROW_RE = /^(?:›|❯|>)(?:\s+\S.*)?\s*$/;

// Negative gate: the idle/working composer footer (esc to interrupt, ? for
// shortcuts, accept edits on …) is on screen, which a live approval widget would
// have REPLACED — so the agent is at its ready composer, not blocked at a prompt.
function detectReadyComposerLegacy(text) {
  const lines = printableLines(text);
  if (!lines.length) return false;
  return lines.slice(-12).some(line => CLAUDE_IDLE_FOOTER_LINE_RE.test(line));
}

function detectReadyComposerV2(text) {
  const lines = printableLines(text).slice(-20);
  if (!lines.length || detectActivelyGeneratingV2(lines.join('\n'))) return false;
  const hasPrompt = lines.some(line =>
    CLAUDE_PROMPT_LINE_RE.test(line) || CLAUDE_V2_COMPOSER_RE.test(line));
  const hasIdleFooter = lines.some(line => CLAUDE_V2_IDLE_FOOTER_RE.test(line));
  return hasPrompt && hasIdleFooter;
}

function detectReadyComposer(text) {
  return CLAUDE_READY_DETECTOR_V2_ENABLED
    ? detectReadyComposerV2(text)
    : detectReadyComposerLegacy(text);
}

// The V2 rule (default; CTM_CLAUDE_READY_DETECTOR_V2 !== '0'): "esc to interrupt" is NOT consulted. The phrase lingers
// in scrollback and co-paints with approval cards, so it decides nothing; generation is the busy STATUS LINE shape
// (glyph + gerund + elapsed time or token count, CLAUDE_V2_BUSY_STATUS_RE / CLAUDE_V2_GENERIC_SPINNER_RE) or live
// background-agent evidence, and the ledger owns the verdict either way. This footer regex is read only by the
// legacy detector path (V2=0), which server.js _idlePromptDetections still uses to suppress the bare-`❯`-composer
// 'input' idle-notify during a long output-quiet turn.
const CLAUDE_GENERATING_FOOTER_RE = /\besc\s+to\s+interrupt\b/i;
// After Claude backgrounds a sub-agent the main turn goes output-quiet and the
// "esc to interrupt" footer disappears (the footer reads "← for agents · ↓ to
// manage" instead), but the session is still WORKING: it paints a live
// "Waiting for N background agent(s) to finish" status line until the agent
// returns, then drops it. So that line is decisive "actively generating"
// evidence too — without it the bare-`❯` composer idle-notify mislabels the
// waiting session "Needs You" even though a backgrounded agent is still running.
const CLAUDE_BACKGROUND_WAIT_RE = /^\s*(?:[*✻✳✢✶✽·•⏺●⎿]\s*)?waiting for\s+(\d+)\s+background agents?\s+to finish\b/i;
// Agent-panel RUNNING row (below the footer, repaints ~1/s while any agent runs): the
// ticking "<duration> · <arrow> <n>k tokens" tail is only ever painted for a LIVE agent
// row — a finished/idle row shows no duration or token count. Glyph prefix optional
// (⏺ ● ◯ ○ ◐ ◓ ◑ ◒ ✽ ✻ ✢ * ·) since the running marker is the tail, not the icon.
const CLAUDE_AGENT_PANEL_ROW_RE = /^\s*[⏺●◯○◐◓◑◒✽✻✢*·]?\s*\S[^\n]*?\b(?:(\d+)m\s+)?(\d+)s\s*[·•]\s*[↓↑]\s*[\d.,]+k?\s*tokens\b/i;
// Task-list header with live work ("4 tasks (2 done, 1 in progress, 1 open)"). Weakest
// signal — only consulted when neither the wait line nor a panel row matched — since a
// task list can also sit on screen fully done ("0 in progress").
const CLAUDE_TASKS_HEADER_LIVE_RE = /^\s*(?:[*✻✳✢✶✽·•⏺●⎿]\s*)?\d+\s+tasks?\s*\([^)]*\b[1-9]\d*\s+in progress\b/i;

// Positive "at least one background Task agent is running right now" evidence, scanned
// over the FULL printable tail (the agents panel renders below the footer, so it can sit
// well outside a small fixed window — see detectActivelyGenerating's wider slice below).
// Returns {count} on a positive, null otherwise. Distinct signals, checked in order of
// strength; only the strongest one present decides the count.
function detectBackgroundAgentsActive(text) {
  const raw = String(text || '');
  if (!raw.trim()) return null;
  const lines = printableLines(raw);
  if (!lines.length) return null;

  for (const line of lines) {
    const m = CLAUDE_BACKGROUND_WAIT_RE.exec(line);
    if (m) {
      const n = parseInt(m[1], 10);
      return { count: Number.isFinite(n) && n > 0 ? n : 1 };
    }
  }

  let panelRows = 0;
  for (const line of lines) {
    if (CLAUDE_AGENT_PANEL_ROW_RE.test(line)) panelRows += 1;
  }
  if (panelRows > 0) return { count: panelRows };

  for (const line of lines) {
    if (CLAUDE_TASKS_HEADER_LIVE_RE.test(line)) return { count: 1 };
  }
  return null;
}

function detectActivelyGeneratingLegacy(text) {
  const lines = printableLines(text);
  if (!lines.length) return false;
  // Widened from 12 to 20: the agents panel paints BELOW the footer, so a 4-item task
  // list + composer box could push the decisive "Waiting for N…" / panel-row evidence
  // out of a 12-line tail even though it is still the active, on-screen state.
  const tail = lines.slice(-20);
  if (tail.some(line => CLAUDE_GENERATING_FOOTER_RE.test(line))) return true;
  return !!detectBackgroundAgentsActive(tail.join('\n'));
}

function detectActivelyGeneratingV2(text) {
  const lines = printableLines(text);
  if (!lines.length) return false;
  const tail = lines.slice(-20);
  if (tail.some(line =>
    CLAUDE_V2_BUSY_STATUS_RE.test(line) || CLAUDE_V2_GENERIC_SPINNER_RE.test(line))) return true;
  return !!detectBackgroundAgentsActive(tail.join('\n'));
}

function detectActivelyGenerating(text) {
  return CLAUDE_READY_DETECTOR_V2_ENABLED
    ? detectActivelyGeneratingV2(text)
    : detectActivelyGeneratingLegacy(text);
}

// Positive "blocked at a live approval/choice widget" signal. Returns
// {reason:'approval'|'choice'} only when a real widget is anchored in the active
// prompt region and the ready-composer footer is absent; null otherwise.
function detectWaitingInput(text) {
  const raw = String(text || '');
  if (!raw.trim()) return null;
  const lines = printableLines(raw);
  if (!lines.length) return null;
  const tail = lines.slice(-14);
  // Locate the anchors and the idle free-text composer by POSITION (closest to the
  // bottom = the active element). A widget is live only when it is not sitting above
  // a bare composer prompt (which would mean the agent already moved on and the
  // widget is stale scrollback). Footer text is intentionally NOT consulted here.
  let selIdx = -1, qIdx = -1, confIdx = -1, ynIdx = -1, composerIdx = -1;
  let numberedOptCount = 0, lastNumberedOptIdx = -1, hasYesNoOption = false;
  let hasMenuCursor = false, hasMenuNavFooter = false;
  const numberedOptIdxs = [];
  for (let i = 0; i < tail.length; i++) {
    const line = tail[i];
    // Option-shaped guard: a selection-cursor row only counts when it looks like a
    // menu OPTION (see isOptionShapedSelectionLine), not a wrapped composer sentence.
    if (CLAUDE_SELECTION_CURSOR_RE.test(line) && isOptionShapedSelectionLine(line)) selIdx = i;
    if (CLAUDE_APPROVAL_QUESTION_RE.test(line)) qIdx = i;
    if (CLAUDE_CONFIRM_FOOTER_RE.test(line)) confIdx = i;
    if (CLAUDE_YN_RE.test(line)) ynIdx = i;
    if (CLAUDE_COMPOSER_ROW_RE.test(line)) composerIdx = i;
    if (CLAUDE_MENU_NAV_FOOTER_RE.test(line)) hasMenuNavFooter = true;
    if (CLAUDE_NUMBERED_OPTION_RE.test(line)) {
      numberedOptCount += 1; lastNumberedOptIdx = i; numberedOptIdxs.push(i);
      // Only the LEADING (first) numbered option decides yes/no-approval flavor. A
      // genuine yes/no approval leads with an affirmative ("1. Yes …"); a trailing
      // meta-option like "3. Don't ask me again" in an otherwise non-yes/no CHOICE
      // menu (e.g. Claude's resume-from-summary startup prompt: "1. Resume from
      // summary / 2. Resume full session / 3. Don't ask me again") must NOT demote
      // the menu to a yes/no approval — that stranded such prompts as `null` (neither
      // approval nor choice), invisible to the Needs-You/mobile choice-card path.
      if (numberedOptCount === 1 && CLAUDE_YESNO_OPTION_RE.test(line)) hasYesNoOption = true;
      if (CLAUDE_MENU_CURSOR_OPTION_RE.test(line)) hasMenuCursor = true;
    }
  }
  // The "read outside the working directories" permission dialog is named
  // BEFORE the approval branch, because its own shape otherwise reads as a yes/no approval (a
  // `❯ 1. Yes, …` cursor row plus the `Esc to cancel · Tab to amend` footer — exactly what the
  // incident's screen produced). Anchored like every other branch here: a numbered menu must sit BELOW
  // the matched line, and a bare composer below the LAST option marks the screen stale (the dialog is
  // gone, the agent is back at its composer) — so a prose mention of the phrase, or a re-read after
  // the dialog is answered, is never mistaken for it.
  const outsideReadIdx = tail.findIndex((line) => CLAUDE_OUTSIDE_READ_RE.test(line));
  if (outsideReadIdx >= 0) {
    const menuBelow = numberedOptIdxs.filter((idx) => idx > outsideReadIdx);
    if (menuBelow.length >= 2 && !(composerIdx > menuBelow[menuBelow.length - 1])) {
      return { reason: 'outside_read' };
    }
  }
  // A multi-option numbered menu whose options are NOT yes/no-flavored is a CHOICE,
  // even when its question matches the approval phrasing. A genuine yes/no approval
  // (Yes/No options) keeps hasYesNoOption true and stays an approval below. Require a
  // positive menu tell — a highlight cursor or a nav footer — so an enumerated PROSE
  // findings list ("2. ... 3. ... 4. ...") is NOT mistaken for an interactive menu.
  const multiChoiceMenu = numberedOptCount >= 2 && !hasYesNoOption &&
    (hasMenuCursor || hasMenuNavFooter);
  let approvalIdx = -1;
  if (selIdx >= 0 && (qIdx >= 0 || confIdx >= 0)) approvalIdx = Math.max(selIdx, qIdx, confIdx);
  else if (qIdx >= 0 && confIdx >= 0 && !multiChoiceMenu) approvalIdx = Math.max(qIdx, confIdx);
  else if (ynIdx >= 0 && !multiChoiceMenu) approvalIdx = ynIdx;
  // A bare composer BELOW the anchor ⇒ the widget is stale; the agent is idle at its
  // composer. No composer-below ⇒ the widget is the live, active prompt.
  if (approvalIdx >= 0 && !(composerIdx > approvalIdx)) return { reason: 'approval' };
  // Choice: a highlighted yes/no-style selection cursor (selIdx) OR a non-yes/no
  // numbered menu (anchored at its last option). Same composer-below staleness gate.
  // A STANDALONE selIdx (no accompanying numbered menu / approval anchor) is exactly
  // the queued-composer-prose shape ("› proceed with the deploy now") — require
  // corroboration that a real widget, not free text, is on screen: another numbered
  // option row, a menu nav footer, an approval question, or a confirm footer. A lone
  // matching row with none of these is composer text, not a widget ⇒ null below.
  const selCorroborated = selIdx >= 0 && (
    numberedOptIdxs.some((idx) => idx !== selIdx) || hasMenuNavFooter || qIdx >= 0 || confIdx >= 0
  );
  const choiceIdx = selCorroborated ? selIdx : (multiChoiceMenu ? lastNumberedOptIdx : -1);
  if (choiceIdx >= 0 && !(composerIdx > choiceIdx)) return { reason: 'choice' };
  return null;
}

// Claude-owned settings overlays (the provider-native "/model" picker) are a
// choice, but not an agent-authored question or permission card. The rollout-
// history compose drops the alt-screen viewport entirely, so a composed
// snapshot can never carry this overlay's text — treating it as a card would
// arm an undeliverable convergence retry loop (the flashing-screen bug this
// guards against). Keep this recognition in the Claude adapter so generic
// convergence policy (lib/terminal-interaction-policy.js, lib/wait-state.js)
// stays provider-agnostic; mirrors codex.js's detectInteractionOwnership.
function detectInteractionOwnership(text) {
  const lines = printableLines(String(text || '')).filter(Boolean);
  if (lines.length < 4) return null;
  const titleIndex = lines.findIndex((line) => /^select model$/i.test(line));
  if (titleIndex < 0) return null;
  const footerIndex = lines.findIndex((line, index) => index > titleIndex &&
    /\benter\b/i.test(line) && /\besc\s+to\s+cancel\b/i.test(line));
  if (footerIndex < 0) return null;
  const optionRows = lines.slice(titleIndex + 1, footerIndex).filter((line) =>
    /^[>❯▸›▶\s]*\d+[.)]\s+\S/.test(line));
  return optionRows.length >= 2
    ? { owner: 'provider', type: 'settings-selector' }
    : null;
}

// Claude Code's
// auto-mode classifier BILLING NOTICE. It is a full-screen dialog that holds the session until a
// key is pressed, and before this detector it matched NOTHING here — it has no selection cursor and
// no numbered options, and its footer says "Enter to continue", which IDLE_PROMPT_PATTERNS (server)
// only knows as "Enter to confirm". A queued prompt typed into it was therefore delivered blind and
// its trailing `\r` answered the dialog (AGENTS.md forbids pressing Enter on an unchecked screen).
// The three verbatim title variants are the CLI's own strings; the footer tolerates the
// separator being `·` or `|` with any surrounding spacing, case-insensitively.
const AUTO_MODE_NOTICE_TITLES = Object.freeze([
  { variant: 'a', re: /Auto mode switched to its built-in safety check for this session/ },
  { variant: 'b', re: /We're changing auto mode to no longer charge for classifier requests[\s\S]*isn't eligible because your requests go through/ },
  { variant: 'c', re: /We're changing auto mode to no longer charge for classifier requests[\s\S]*isn't eligible\./ },
]);
const AUTO_MODE_NOTICE_FOOTER_RE = /Enter to continue\s*[·|]\s*Esc to cancel/i;
// A screen carrying this approval question, a selection cursor (CLAUDE_SELECTION_CURSOR_RE) or
// a numbered-options menu (>=2 CLAUDE_NUMBERED_OPTION_RE rows) is some OTHER dialog — CTM keeps
// today's behaviour rather than recognise a notice under it.
const AUTO_MODE_NOTICE_VETO_RE = /\bDo you want to\b/i;

// Pure: settled screen text -> null | { variant: 'a'|'b'|'c', fingerprint }. The fingerprint is a
// sha1 over the variant, the matched title text and the footer LINE, all whitespace-normalized so it
// is stable across the Ink rewraps of the same notice (the caller re-reads the screen and requires
// this exact value before it writes a keystroke).
function detectAutoModeBillingNotice(text) {
  const raw = String(text || '');
  if (!raw.trim()) return null;
  const lines = printableLines(raw);
  if (!lines.length) return null;
  if (lines.some((line) => CLAUDE_SELECTION_CURSOR_RE.test(line))) return null;
  let numberedRows = 0;
  for (const line of lines) if (CLAUDE_NUMBERED_OPTION_RE.test(line)) numberedRows += 1;
  if (numberedRows >= 2) return null;
  if (lines.some((line) => AUTO_MODE_NOTICE_VETO_RE.test(line))) return null;
  const footerLine = lines.find((line) => AUTO_MODE_NOTICE_FOOTER_RE.test(line));
  if (!footerLine) return null;
  // Match over the whitespace-normalized screen, NOT over the raw newlines: Ink hard-wraps this
  // paragraph at the terminal width, so the gateway sentence ("… your requests go through
  // 127.0.0.1:3459 …") is routinely painted across two rows. Normalizing every run of whitespace to
  // one space makes the verbatim phrases match wherever the wrap falls, and makes the
  // fingerprint below independent of it. The vetoes above still run per LINE, untouched.
  const joined = lines.join(' ').replace(/\s+/g, ' ');
  for (const { variant, re } of AUTO_MODE_NOTICE_TITLES) {
    const match = re.exec(joined);
    if (!match) continue;
    const title = match[0].replace(/\s+/g, ' ').trim();
    const footer = footerLine.replace(/\s+/g, ' ').trim();
    return {
      variant,
      fingerprint: createHash('sha1').update(`${variant}\n${title}\n${footer}`).digest('hex'),
    };
  }
  return null;
}

function isClaudeStatusRedraw(data) {
  const stripped = stripAnsi(data).trim();
  return (
    stripped.length <= 160 &&
    CLAUDE_STATUS_FRAGMENT_RE.test(stripped) &&
    isClaudeRedraw(data)
  );
}

function isClaudeBusyStatusChunk(data) {
  const stripped = stripAnsi(data).trim();
  return stripped.length <= 160 && CLAUDE_BUSY_CHUNK_RE.test(stripped) && isClaudeRedraw(data);
}

// Positive turn-completion evidence for the shared server lifecycle. Claude's
// ready composer is already the strict conjunction we need: an anchored prompt,
// idle footer, and no generating footer or live prompt. Exposing that same
// predicate through the provider contract lets hookless/local-command turns
// close without teaching the server about individual slash commands.
function detectTurnFinished(text) {
  return detectReadyComposer(text);
}

module.exports = {
  ...baseDetector,
  id: 'claude-code',
  idleDebounceMs: 15000,
  restoreReadyRequiresRenderedFrame: true,
  // Claude Code spinner uses ⠁⠂⠄⠈⠐⠠⡀⢀ braille dots + the "●" circle variants.
  // Base detector's TRIVIAL_CHUNK_RE already covers these.
  isActiveChunk(data) {
    if (!baseDetector.isActiveChunk(data)) return false;
    if (isClaudeIdlePromptRedraw(data) || isClaudePassiveSummaryRedraw(data) || isClaudeStatusRedraw(data)) return false;
    return true;
  },
  isStatusOnlyChunk(data) {
    return isClaudeIdlePromptRedraw(data) || isClaudePassiveSummaryRedraw(data) || isClaudeStatusRedraw(data);
  },
  // A restored Claude process is ready only after Ink paints a cursor-addressed
  // screen frame. Line-oriented startup diagnostics can be printable and active,
  // but they do not mean the interactive composer is available yet. Synchronized
  // output markers alone are only framing; Claude can wrap a startup warning in
  // them before it emits any cursor-addressed TUI paint.
  isRenderedFrameChunk(data) {
    return isClaudeRenderedInteractiveFrame(data);
  },
  isBusyStatusChunk(data) {
    return isClaudeBusyStatusChunk(data);
  },
  isClaudeIdlePromptRedraw,
  detectWaitingInput,
  detectInteractionOwnership,
  detectAutoModeBillingNotice,
  detectReadyComposer,
  detectTurnFinished,
  detectActivelyGenerating,
  detectBackgroundAgentsActive,
  _test: {
    printableLines,
    AUTO_MODE_NOTICE_TITLES,
    AUTO_MODE_NOTICE_FOOTER_RE,
    isClaudeCursorAddressedFrame,
    isClaudeRenderedInteractiveFrame,
    isClaudePassivePromptLine,
    detectReadyComposerLegacy,
    detectReadyComposerV2,
    detectActivelyGeneratingLegacy,
    detectActivelyGeneratingV2,
  },
};
