'use strict';

function stripAnsi(value) {
  return String(value || '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '');
}

// The phone appends attachments to the
// sent text as `[Image #N: "<path>"]` (public/m/app.js mobileAttachmentReference), while a desktop
// transcript renders the compact label `[Image #N]` (public/js/message-renderer/init/01.js:103-110,
// the same token grammar). Rewrite the COMPLETE token on BOTH sides before the compare, so a
// compact-label transcript turn matches a phone path-form submission. A dangling token
// (the 240-char preview cut mid-token) is left alone — the server matches on the full text.
//
// The rewrite drops the NUMBER on purpose. CTM pastes an image in place as a path, but the
// provider's transcript labels its own user turn with the SESSION-accumulated index
// (lib/session-image-refs.js:19-24 joins manifests to prompt rows by timestamp precisely because
// `[Image #1]` and `[Image #8]` name the same picture), so keeping the number would fail the durable
// match for a short prompt and end in `needs_attention`/`no_acceptance_signal`. The TYPE stays, so
// an `[Image …]` and a `[File …]` never compare equal.
const ATTACHMENT_TOKEN_RE = /\[(Image|File) #\d+(?:\s*:[^\]]*)?\]/gi;

function normalizeSubmissionText(text) {
  return String(text || '')
    .replace(ATTACHMENT_TOKEN_RE, '[$1]')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
}

const TERMINAL_BRACKETED_PASTE_START = '\x1b[200~';
const TERMINAL_BRACKETED_PASTE_END = '\x1b[201~';

function bracketedPastePayload(text) {
  return `${TERMINAL_BRACKETED_PASTE_START}${String(text || '').replace(/\x1b/g, '')}${TERMINAL_BRACKETED_PASTE_END}`;
}

// Decide the exact bytes CTM writes into the PTY for a phone reply. Terminal
// line editors (Claude/Codex/Gemini/opencode) enable bracketed-paste mode; a
// real terminal wraps pasted multi-line text in ESC[200~ … ESC[201~ so embedded
// newlines stay literal text instead of being interpreted as submit/newline
// keypresses that fragment the message and leave it stuck in the composer.
// Single-line replies and plain shells are written verbatim (the proven path).
function remoteSubmissionWritePayload(text, options = {}) {
  const normalized = String(text || '');
  if (!normalized) return '';
  if (normalized.includes('\n') && options.bracketedPasteCapable) {
    return bracketedPastePayload(normalized);
  }
  return normalized;
}

function submissionTextMatches(candidate, submitted) {
  const left = normalizeSubmissionText(candidate);
  const right = normalizeSubmissionText(submitted);
  if (!left || !right) return false;
  if (left === right) return true;
  if (right.length >= 80 && left.includes(right)) return true;
  if (left.length >= 80 && right.includes(left)) return true;
  return false;
}

function promptMessageText(message) {
  if (message == null) return '';
  if (typeof message === 'string') return message;
  return message.text || message.content || message.message || '';
}

function timestampMs(value) {
  if (value == null || value === '') return 0;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 0 && value < 100000000000 ? value * 1000 : value;
  }
  const text = String(value || '').trim();
  if (!text) return 0;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const n = Number(text);
    return n > 0 && n < 100000000000 ? n * 1000 : n;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : 0;
}

function promptMessageTimestampMs(message) {
  if (!message || typeof message !== 'object') return 0;
  return timestampMs(message.timestamp || message.created_at || message.createdAt || message.time || message.ts);
}

function durablePromptMatch(messages, submitted, options = {}) {
  const minTimestampMs = Math.max(0, Number(options.minTimestampMs || options.min_timestamp_ms || 0) || 0);
  const toleranceMs = Math.max(0, Number(options.timestampToleranceMs ?? options.timestamp_tolerance_ms ?? 0) || 0);
  const requireFreshTimestamp = minTimestampMs > 0 && options.requireFreshTimestamp !== false;
  for (const message of (Array.isArray(messages) ? messages : [])) {
    const text = promptMessageText(message);
    if (!submissionTextMatches(text, submitted)) continue;
    const messageTimestampMs = promptMessageTimestampMs(message);
    if (requireFreshTimestamp) {
      if (!messageTimestampMs) continue;
      if (messageTimestampMs + toleranceMs < minTimestampMs) continue;
    }
    return {
      matched: true,
      text,
      timestampMs: messageTimestampMs,
    };
  }
  return {
    matched: false,
    text: '',
    timestampMs: 0,
  };
}

function durablePromptEvidence(options = {}) {
  const matchOptions = {
    minTimestampMs: options.minTimestampMs,
    timestampToleranceMs: options.timestampToleranceMs,
    requireFreshTimestamp: options.requireFreshTimestamp,
  };
  const indexed = durablePromptMatch(options.indexedMessages, options.submitted, matchOptions);
  if (indexed.matched) return { ...indexed, evidenceSource: 'message-index' };

  const sourceTail = durablePromptMatch(options.sourceTailMessages, options.submitted, matchOptions);
  if (sourceTail.matched) return { ...sourceTail, evidenceSource: 'transcript-tail' };

  return { matched: false, text: '', timestampMs: 0, evidenceSource: '' };
}

function unconfirmedSubmissionResult(options = {}) {
  const submissionLabel = String(options.submissionLabel || '').trim() || 'submission';
  if (options.promptStillVisible) {
    return {
      reason: 'prompt_still_visible_after_timeout',
      message: `The ${submissionLabel} still appears at the terminal prompt and CTM did not see a post-Enter transition.`,
    };
  }
  return {
    reason: 'no_acceptance_signal',
    message: `CTM could not confirm that the agent accepted this ${submissionLabel}.`,
  };
}

function promptSuffixMatchesSubmission(candidate, submitted) {
  const left = normalizeSubmissionText(candidate);
  const right = normalizeSubmissionText(submitted);
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.endsWith(right)) return true;
  return submissionTextMatches(left, right);
}

function normalizeTerminalRows(rows) {
  return (Array.isArray(rows) ? rows : [])
    .map((row) => {
      const source = typeof row === 'string' ? { text: row } : (row || {});
      return {
        text: stripAnsi(String(source.text || source.line || '')).replace(/\u00a0/g, ' ').replace(/\s+$/g, ''),
        wrapped: !!(source.wrapped || source.isWrapped),
      };
    })
    .filter((row) => row.text.trim());
}

function terminalRowsText(rows) {
  return normalizeTerminalRows(rows).map((row) => row.text).join('\n');
}

function stripPromptPrefix(text) {
  return String(text || '')
    .replace(/^\s*[›>]\s*/, '')
    .replace(/^\s*[$#]\s+/, '')
    .replace(/^[^\s]{1,80}\s+[$#]\s+/, '');
}

function terminalRowsPromptText(rows) {
  return normalizeTerminalRows(rows).map((row) => stripPromptPrefix(row.text)).join('\n');
}

// Unchanged: this is the
// idle-ladder's prompt-line detector. It stays '›'/'>'-only on purpose — the
// mid-turn tri-state's own prompt-glyph handling (which DOES recognize '❯'
// the real Claude Code composer glyph) lives ONLY in the tri-state-specific
// helpers below (`_triStatePromptLine` etc.), never here, so the idle ladder
// (which calls `terminalSubmittedPromptAgentProgressAfter`, built on THIS
// function) cannot regress.
function isPromptStartLine(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (/^[›>]\s*/.test(t)) return true;
  if (/^[$#]\s+\S/.test(t)) return true;
  return /^[^\s]{1,80}\s+[$#]\s+\S/.test(t);
}

function isAgentProgressLine(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  return /^(?:Working|Thinking|Explored|Ran|Read|Update|Edit|Write|Bash|Called|Context compacted|Result:|Commit:|Error:|Failed:|✓|✔|✗|✘|[-*]\s+\w)/i.test(t) ||
    /\b(?:esc to interrupt|tokens?|tool block|tool call|ctrl\+o to expand|almost done thinking)\b/i.test(t);
}

function isTerminalStatusLine(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (/^(?:gpt|claude|gemini|deepseek|kimi|qwen|llama|mistral|codex)[\w.-]*\s+.*(?:·|•)\s*(?:[~./]|\/)/i.test(t)) return true;
  return false;
}

function activePromptRowsFromSuffix(suffixRows, submittedText = '') {
  const promptRows = [];
  const submitted = normalizeSubmissionText(submittedText);
  for (let idx = 0; idx < suffixRows.length; idx += 1) {
    const row = suffixRows[idx];
    if (idx === 0 || row.wrapped) {
      promptRows.push(row);
      continue;
    }
    const text = row.text.trim();
    if (isPromptStartLine(text) || isAgentProgressLine(text) || isTerminalStatusLine(text)) break;
    if (submitted) {
      const current = normalizeSubmissionText(promptRows.map((r) => stripPromptPrefix(r.text)).join('\n'));
      const candidate = normalizeSubmissionText([...promptRows, row].map((r) => stripPromptPrefix(r.text)).join('\n'));
      if (candidate && candidate.length > current.length && submitted.startsWith(candidate)) {
        promptRows.push(row);
        continue;
      }
    }
    break;
  }
  return promptRows;
}

function findLastRowIndex(rows, predicate) {
  for (let idx = rows.length - 1; idx >= 0; idx -= 1) {
    if (predicate(rows[idx])) return idx;
  }
  return -1;
}

// Unchanged: the idle-ladder's
// "is the submitted text still sitting where it was, with agent progress
// after it" detail. Built ONLY from the base '›'/'>'-only isPromptStartLine
// and the unmodified isAgentProgressLine/isTerminalStatusLine/
// activePromptRowsFromSuffix — none of those are touched by the tri-state
// work below, so this computation, and everything derived from it
// (terminalSubmittedPromptAgentProgressAfter, legacyPromptDetail), is exactly
// what ran before.
function _activePromptDetail(cleanRows, submitted) {
  let lastPromptIndex = -1;
  for (let idx = 0; idx < cleanRows.length; idx += 1) {
    if (isPromptStartLine(cleanRows[idx].text)) lastPromptIndex = idx;
  }
  if (lastPromptIndex < 0) {
    return { lastPromptIndex, promptContainsSubmitted: false, agentProgressAfterPrompt: false };
  }

  const suffixRows = cleanRows.slice(lastPromptIndex);
  const promptRows = activePromptRowsFromSuffix(suffixRows, submitted);
  const promptContainsSubmitted =
    promptSuffixMatchesSubmission(promptRows.map((row) => row.text).join('\n'), submitted) ||
    promptSuffixMatchesSubmission(promptRows.map((row) => stripPromptPrefix(row.text)).join('\n'), submitted);
  let agentProgressAfterPrompt = false;
  if (promptContainsSubmitted) {
    for (let idx = promptRows.length; idx < suffixRows.length; idx += 1) {
      const row = suffixRows[idx];
      const text = row.text.trim();
      if (!text || isPromptStartLine(text)) continue;
      if (isAgentProgressLine(text)) {
        agentProgressAfterPrompt = true;
        break;
      }
      if (isTerminalStatusLine(text)) continue;
      if (!row.wrapped) {
        agentProgressAfterPrompt = true;
        break;
      }
    }
  }
  return { lastPromptIndex, promptContainsSubmitted, agentProgressAfterPrompt };
}

// Legacy idle-ladder signal (`activePromptVisible`/`agentProgressAfterPrompt`
// detail object): true only when the submitted text was recognized in the
// active-prompt suffix AND an agent-progress row appears after it — i.e. the
// agent has visibly moved on from the just-submitted prompt. Deliberately
// narrower than `terminalSubmittedPromptState(...) === 'absent'` (which also
// covers "text never appeared anywhere"); the idle-only 'response_started'
// rung in server.js must not fire on the broader case.
function terminalSubmittedPromptAgentProgressAfter(rows, submittedText) {
  const cleanRows = normalizeTerminalRows(rows);
  const submitted = normalizeSubmissionText(submittedText);
  if (!submitted || !cleanRows.length) return false;
  return _activePromptDetail(cleanRows, submitted).agentProgressAfterPrompt;
}

// Legacy idle-ladder `activePromptVisible`: true only when
// the submitted text is recognized in the active-prompt suffix AND no
// agent-progress row follows it. server.js's idle path (submittedWhileGenerating
// === false) uses THIS for `promptStillVisible`, never the tri-state below —
// the tri-state's '❯'-aware composer detection must not leak into the idle
// ladder.
function legacyPromptDetail(rows, submittedText) {
  const cleanRows = normalizeTerminalRows(rows);
  const submitted = normalizeSubmissionText(submittedText);
  if (!submitted || !cleanRows.length) {
    return { activePromptVisible: false, agentProgressAfterPrompt: false };
  }
  const detail = _activePromptDetail(cleanRows, submitted);
  return {
    activePromptVisible: !!(detail.promptContainsSubmitted && !detail.agentProgressAfterPrompt),
    agentProgressAfterPrompt: !!detail.agentProgressAfterPrompt,
  };
}

// --- Tri-state (mid-turn) helpers -----------------------------------------
// Everything below is used ONLY by terminalSubmittedPromptState (the
// mid-turn confirmation ladder). Prompt-glyph handling for '❯' (the real
// Claude Code composer glyph) and footer/rule-row exclusion live HERE and
// nowhere else, so the idle ladder above can never regress from them.

// A pure decorative border/rule row (e.g. Claude's "──────" separator between
// the transcript and the composer). Mirrors claude-code.js's
// CLAUDE_PASSIVE_BORDER_LINE_RE.
const TRI_STATE_RULE_LINE_RE = /^[\s─━═│┃┌┐└┘├┤┬┴┼╭╮╰╯]+$/u;
function isRuleLine(text) {
  const t = String(text || '');
  return !!t.trim() && TRI_STATE_RULE_LINE_RE.test(t);
}

// Composer chrome that is NOT progress evidence, even though some variants
// (the busy-turn footer) also contain "esc to interrupt" — e.g. Claude's
// "▶▶ auto mode on (shift+tab to cycle) · esc to interrupt". Mirrors
// claude-code.js's CLAUDE_IDLE_FOOTER_LINE_RE / CLAUDE_V2_IDLE_FOOTER_RE
// phrases (this footer must never count as "the last
// agent-progress row", and must never be scanned as echo-candidate text).
const TRI_STATE_FOOTER_CHROME_RE = /(?:accept edits|auto mode)\s+on\s+\(shift\+tab\s+to\s+cycle\)|\bctrl\+t\s+to\s+(?:show|hide)\s+tasks?\b|\bctrl\+o\s+to\s+expand\b|\?\s+for\s+shortcuts\b|\bfor agents\b/i;
function isFooterChromeLine(text) {
  const t = String(text || '').trim();
  return !!t && TRI_STATE_FOOTER_CHROME_RE.test(t);
}

// Claude Code 2.1.296 paints a queued (mid-turn) message ABOVE the spinner,
// not below it: "> <text>" then the hint row "  ctrl+enter to send now", with
// the composer reading "❯ Press up to edit queued messages". Either marker
// means the queued block may sit anywhere on screen, so the echo search must
// widen to the whole screen instead of only rows below the progress row.
const CLAUDE_QUEUED_HINT_RE = /^\s*ctrl\+enter to send now\s*$/i;
const CLAUDE_QUEUED_COMPOSER_RE = /^\s*[❯›>]\s*Press up to edit queued messages\s*$/;
function isClaudeQueuedFrame(cleanRows) {
  return (Array.isArray(cleanRows) ? cleanRows : []).some((row) => {
    const text = String((row && row.text) || '');
    return CLAUDE_QUEUED_HINT_RE.test(text) || CLAUDE_QUEUED_COMPOSER_RE.test(text);
  });
}

// Tri-state-only prompt-line detector: '❯'/'›'/'>' (composer glyphs) plus the
// base shell-prompt shapes. Never used by the idle ladder.
function isTriStatePromptLine(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (/^[›❯>]\s*/.test(t)) return true;
  if (/^[$#]\s+\S/.test(t)) return true;
  return /^[^\s]{1,80}\s+[$#]\s+\S/.test(t);
}

// Tri-state-only progress-line detector: same word/phrase list as
// isAgentProgressLine, but a footer-chrome or rule row is NEVER progress even
// if it happens to contain "esc to interrupt".
function isTriStateProgressLine(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (isFooterChromeLine(t) || isRuleLine(t)) return false;
  return isAgentProgressLine(t);
}

// Tri-state-only stripPromptPrefix: also strips the '❯' glyph (the shared
// stripPromptPrefix deliberately does not, to stay byte-identical for the
// idle ladder).
function triStateStripPromptPrefix(text) {
  return String(text || '')
    .replace(/^\s*[›❯>]\s*/, '')
    .replace(/^\s*[$#]\s+/, '')
    .replace(/^[^\s]{1,80}\s+[$#]\s+/, '');
}

// Tri-state-only sibling of activePromptRowsFromSuffix, using the
// glyph-aware/footer-aware line classifiers above.
function triStateActivePromptRowsFromSuffix(suffixRows, submittedText = '') {
  const promptRows = [];
  const submitted = normalizeSubmissionText(submittedText);
  for (let idx = 0; idx < suffixRows.length; idx += 1) {
    const row = suffixRows[idx];
    if (idx === 0 || row.wrapped) {
      promptRows.push(row);
      continue;
    }
    const text = row.text.trim();
    if (isTriStatePromptLine(text) || isTriStateProgressLine(text) || isTerminalStatusLine(text)) break;
    if (submitted) {
      const current = normalizeSubmissionText(promptRows.map((r) => triStateStripPromptPrefix(r.text)).join('\n'));
      const candidate = normalizeSubmissionText([...promptRows, row].map((r) => triStateStripPromptPrefix(r.text)).join('\n'));
      if (candidate && candidate.length > current.length && submitted.startsWith(candidate)) {
        promptRows.push(row);
        continue;
      }
    }
    break;
  }
  return promptRows;
}

// Tri-state-only sibling of _activePromptDetail: rule/footer rows after the
// composer are transparent chrome (never "agent progress after the prompt"),
// unlike the idle ladder's `!row.wrapped` fallback which would wrongly treat
// a rule row as unexpected content.
function triStatePromptDetail(cleanRows, submitted) {
  let lastPromptIndex = -1;
  for (let idx = 0; idx < cleanRows.length; idx += 1) {
    if (isTriStatePromptLine(cleanRows[idx].text)) lastPromptIndex = idx;
  }
  if (lastPromptIndex < 0) {
    return { lastPromptIndex, promptContainsSubmitted: false, agentProgressAfterPrompt: false };
  }

  const suffixRows = cleanRows.slice(lastPromptIndex);
  const promptRows = triStateActivePromptRowsFromSuffix(suffixRows, submitted);
  const promptContainsSubmitted =
    promptSuffixMatchesSubmission(promptRows.map((row) => row.text).join('\n'), submitted) ||
    promptSuffixMatchesSubmission(promptRows.map((row) => triStateStripPromptPrefix(row.text)).join('\n'), submitted);
  let agentProgressAfterPrompt = false;
  if (promptContainsSubmitted) {
    for (let idx = promptRows.length; idx < suffixRows.length; idx += 1) {
      const row = suffixRows[idx];
      const text = row.text.trim();
      if (!text || isTriStatePromptLine(text)) continue;
      if (isTriStateProgressLine(text)) {
        agentProgressAfterPrompt = true;
        break;
      }
      if (isTerminalStatusLine(text) || isRuleLine(text) || isFooterChromeLine(text)) continue;
      if (!row.wrapped) {
        agentProgressAfterPrompt = true;
        break;
      }
    }
  }
  return { lastPromptIndex, promptContainsSubmitted, agentProgressAfterPrompt };
}

// A queued/echoed line is often prefixed with a
// glyph that is not itself part of the text -- Codex renders a mid-turn
// steer as "  ↳ <text>" under a "Messages to be submitted after next tool
// call" header (codex-rs/tui/src/bottom_pane/pending_input_preview.rs), and
// Claude's own transcript lines can lead with '⏺'/'›'/'❯'/'>'/bullets. Strip
// exactly one leading glyph (plus surrounding whitespace) before comparing a
// candidate row/block to the submitted text -- never strip mid-line, and
// never touch anything but the leading glyph itself.
const CANDIDATE_LEADING_GLYPH_RE = /^\s*(?:↳|›|❯|>|⏺|[•\-*▸])\s*/;
function stripCandidateLeadingGlyph(text) {
  return String(text || '').replace(CANDIDATE_LEADING_GLYPH_RE, '');
}

// Group consecutive eligible rows into BLOCKS
// gluing a wrapped continuation row (Codex/Claude line-wrap; `row.wrapped`,
// the same flag activePromptRowsFromSuffix already trusts) onto the
// immediately preceding row instead of comparing each terminal row in
// isolation -- a queued item's text can span more than one row. Only the
// first row of a block gets its leading glyph stripped; a continuation row
// has no glyph of its own.
function candidateBlocksBelow(cleanRows, { skipIndex, belowIndex }) {
  const blocks = [];
  let current = null;
  for (let idx = belowIndex + 1; idx < cleanRows.length; idx += 1) {
    if (idx === skipIndex) {
      current = null;
      continue;
    }
    const row = cleanRows[idx];
    if (isTerminalStatusLine(row.text) || isRuleLine(row.text) || isFooterChromeLine(row.text) ||
      CLAUDE_QUEUED_HINT_RE.test(row.text)) {
      current = null;
      continue;
    }
    if (row.wrapped && current) {
      current.push(row.text);
    } else {
      current = [stripCandidateLeadingGlyph(row.text)];
      blocks.push(current);
    }
  }
  return blocks.map((lines) => normalizeSubmissionText(lines.join('\n')));
}

// 'echoed' evidence: the submitted text found in a candidate BLOCK (a row,
// or a row plus its wrapped continuation rows, glyph-stripped) that is
// neither the active prompt line, a terminal status line, a rule row, nor
// footer chrome, located below the last (footer/rule-excluding) agent-
// progress row.
//
// Corrections, still in force
//   - the candidate corpus excludes rule/footer rows too (before, a short
//     prompt like "auto" could substring-match INSIDE the footer's "auto mode
//     on (shift+tab to cycle)" text);
//   - for text <=200 chars, matching requires a WHOLE-BLOCK match, not
//     `corpus.includes(submitted)` — a substring match against the agent's
//     own unrelated quoted restatement of the prompt ("You asked me to fix
//     the phone send issue...") is not delivery evidence.
// When NO agent-progress row exists at all: if the frame also has no
// composer/prompt-line region anywhere (a pure Codex "queued list" frame,
// which has no '❯'/'›'/'>' at all), "below the last one" is vacuously every
// row, so the whole screen is eligible. But when a composer/prompt-line DOES
// exist and simply has no progress row recognized next to it, there is no
// whole-screen fallback — return false (`agentQuotesPromptNoProgressRecognized`).
function submittedTextEchoedBelow(cleanRows, submitted, { skipIndex, belowIndex, hasComposerRegion }) {
  if (!submitted) return false;
  if (belowIndex < 0 && hasComposerRegion) return false;

  const blocks = candidateBlocksBelow(cleanRows, { skipIndex, belowIndex });
  if (!blocks.length) return false;
  if (submitted.length <= 200) {
    return blocks.some((block) => block === submitted);
  }
  const corpus = normalizeSubmissionText(blocks.join('\n'));
  if (!corpus) return false;
  const prefix = submitted.slice(0, 40);
  const suffix = submitted.slice(-40);
  return corpus.includes(prefix) && corpus.includes(suffix);
}

// Tri-state read of where the submitted text currently sits on screen:
//   'composer' — the text is still sitting on/after the active prompt line
//     ('❯'/'›'/'>', tri-state-only detection) with no agent-progress row
//     after it — i.e. it looks like it never left the input box.
//   'echoed'   — the text shows up elsewhere on screen (grayed transcript line
//     below a spinner, or a Codex "queued" list entry) — the agent has it.
//   'absent'   — neither; CTM has no on-screen evidence either way.
//
// Mid-turn path only (server.js gates this behind `submittedWhileGenerating`)
// — the idle ladder uses `legacyPromptDetail`/`terminalSubmittedPromptAgentProgressAfter`
// instead, which are byte-identical to base and never see '❯' as a prompt glyph.
function terminalSubmittedPromptState(rows, submittedText) {
  const cleanRows = normalizeTerminalRows(rows);
  const submitted = normalizeSubmissionText(submittedText);
  if (!submitted || !cleanRows.length) return 'absent';

  const detail = triStatePromptDetail(cleanRows, submitted);
  if (detail.promptContainsSubmitted && !detail.agentProgressAfterPrompt) return 'composer';

  const lastProgressIndex = findLastRowIndex(cleanRows, (row) => isTriStateProgressLine(row.text));
  if (submittedTextEchoedBelow(cleanRows, submitted, {
    skipIndex: detail.lastPromptIndex,
    belowIndex: lastProgressIndex,
    hasComposerRegion: detail.lastPromptIndex >= 0,
  })) {
    return 'echoed';
  }

  // Claude Code's queued-message block sits ABOVE the spinner (see
  // CLAUDE_QUEUED_HINT_RE), outside the below-progress window. When the
  // screen carries Claude's queued-message markers, search the whole screen
  // (minus the composer prompt line) instead.
  if (isClaudeQueuedFrame(cleanRows) && submittedTextEchoedBelow(cleanRows, submitted, {
    skipIndex: detail.lastPromptIndex,
    belowIndex: -1,
    hasComposerRegion: false,
  })) {
    return 'echoed';
  }

  return 'absent';
}

function terminalSubmissionAcceptedByMarker(options = {}) {
  const markerNow = String(options.markerNow || '');
  const beforeEnterMarker = String(options.beforeEnterMarker || '');
  if (beforeEnterMarker) {
    if (markerNow && markerNow !== beforeEnterMarker) {
      return {
        accepted: true,
        reason: 'terminal_output_advanced_after_enter',
      };
    }
    return {
      accepted: false,
      reason: '',
    };
  }

  const beforeMarker = String(options.beforeMarker || '');
  if (!options.promptStillVisible && beforeMarker && markerNow && markerNow !== beforeMarker) {
    return {
      accepted: true,
      reason: 'terminal_output_advanced',
    };
  }

  return {
    accepted: false,
    reason: '',
  };
}

module.exports = {
  bracketedPastePayload,
  durablePromptEvidence,
  remoteSubmissionWritePayload,
  isAgentProgressLine,
  isPromptStartLine,
  isTerminalStatusLine,
  legacyPromptDetail,
  normalizeSubmissionText,
  normalizeTerminalRows,
  durablePromptMatch,
  stripAnsi,
  stripPromptPrefix,
  submissionTextMatches,
  timestampMs,
  terminalRowsPromptText,
  terminalRowsText,
  terminalSubmissionAcceptedByMarker,
  terminalSubmittedPromptAgentProgressAfter,
  terminalSubmittedPromptState,
  unconfirmedSubmissionResult,
};
