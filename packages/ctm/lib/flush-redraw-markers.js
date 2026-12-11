'use strict';

// Pure marker predicates for the PTY flush "is this an interactive TUI redraw?"
// classifiers (server.js _isRecentCodexNativeSkillRedraw / _isCodexSynchronizedTuiRedraw /
// _isClaudeTuiRedraw). Extracted out of the per-session closures so they can be unit-tested
// and so the expensive stripAnsi + alternation-regex work runs over the VISIBLE TAIL of the
// batch instead of the whole coalesced batch.
//
// WHY THE TAIL: during heavy Codex/Claude repaint bursts a single flush batch can stack many
// full-screen frames, so the batch grows large and classification can block the main thread for
// a noticeable interval. The classifiers only need to know whether the VISIBLE frame is an
// interactive redraw, and the visible state is always at the END of the batch (later frames
// paint over earlier ones). So we strip + regex-test only the last `tailBytes` of the batch. A
// marker that appears ONLY in an earlier, superseded frame is by definition not visible, so
// bounding to the tail is behavior-preserving for the on-screen result (and strictly cheaper).
// Set tailBytes<=0 to scan the whole batch (the pre-extraction behavior).
//
// The regexes below are copied VERBATIM from the server.js closures so detection is byte-identical
// on any batch whose markers fall within the tail window.

// Default visible-tail window. A single rendered screen (even ~100 rows x ~300 cols with SGR)
// strips to well under this; 64KB of raw tail is a comfortable margin. The rollout flag owns
// the legacy whole-batch path, so this tuning knob cannot disable or broaden the bound.
const MAX_TAIL_BYTES = 64 * 1024;

function resolveRedrawClassifyTailBytes(env = process.env) {
  const value = Number(env.CTM_REDRAW_CLASSIFY_TAIL_BYTES);
  if (!Number.isFinite(value) || value <= 0) return MAX_TAIL_BYTES;
  return Math.min(MAX_TAIL_BYTES, Math.max(1, Math.floor(value)));
}

const DEFAULT_TAIL_BYTES = resolveRedrawClassifyTailBytes();

// Strip ANSI from only the visible tail of `batch` using the caller's (memoized) stripAnsi.
// Passing the SAME stripAnsi keeps server.js's single-slot memo authoritative; equal-content
// slices are === in JS so repeated calls within one flush hit the memo.
function markerTailText(batch, stripAnsiFn, tailBytes = DEFAULT_TAIL_BYTES) {
  const raw = String(batch == null ? '' : batch);
  let tail = raw;
  if (tailBytes > 0) {
    const encoded = Buffer.from(raw, 'utf8');
    if (encoded.length > tailBytes) {
      let start = encoded.length - tailBytes;
      while (start < encoded.length && (encoded[start] & 0xc0) === 0x80) start += 1;
      tail = encoded.subarray(start).toString('utf8');
    }
  }
  return stripAnsiFn(tail);
}

// --- Codex native $-skill picker / composer redraw (was _isRecentCodexNativeSkillRedraw tail) ---
const _CODEX_DOLLAR_PROMPT_RE = /(?:^|\n)\s*[›>]\s*[^\n]*\$/m;
const _CODEX_DOLLAR_INLINE_RE = /[›>]\s*[^\n\r]{0,240}\$[A-Za-z0-9_.:-]*/;
const _CODEX_PICKER_RE = /\[Skill\]|Press enter to insert|esc to close|no matches/i;
const _CODEX_MODEL_CONT_RE = /\b(?:gpt-[\w.-]+|o\d|claude|sonnet|opus|haiku|deepseek|gemini|qwen|llama|mistral|kimi|moonshot)\b[^\n]*(?:\b(?:x?high|medium|low|fast)\b|[~/]|[-·])/i;

function hasCodexSkillRedrawMarkers(text) {
  const hasPromptWithDollarTrigger =
    _CODEX_DOLLAR_PROMPT_RE.test(text) || _CODEX_DOLLAR_INLINE_RE.test(text);
  if (!hasPromptWithDollarTrigger) return false;
  if (_CODEX_PICKER_RE.test(text)) return true;
  return _CODEX_MODEL_CONT_RE.test(text);
}

// --- Codex synchronized full-screen TUI redraw (was _isCodexSynchronizedTuiRedraw tail) ---
const _CODEX_SYNC_TUI_RE = /Working|esc to interrupt|Conversation interrupted|Explored|Ran|Read|Search|Use \/skills|\bgpt-[\w.-]+|\b(?:x?high|medium|low)\b.*(?:fast|[~/])/i;

function hasCodexSyncTuiMarkers(text) {
  return _CODEX_SYNC_TUI_RE.test(text);
}

// --- Claude Code Ink TUI redraw (was _isClaudeTuiRedraw tail) ---
const _CLAUDE_TUI_RE = /Crunching|esc to interrupt|Esc to cancel|Do you want to|Bash(?:\(| command)?|Read\(|Edit\(|Write\(|Grep\(|Glob\(|TodoWrite|tokens|thought for|ctrl\+o to expand|⎿|Claude Code|Working|Cogitating|Forming|plan mode|accept edits|shift\+tab|for agents|running stop hooks|[❯⏵]/i;

function hasClaudeTuiMarkers(text) {
  return _CLAUDE_TUI_RE.test(text);
}

module.exports = {
  DEFAULT_TAIL_BYTES,
  MAX_TAIL_BYTES,
  markerTailText,
  hasCodexSkillRedrawMarkers,
  hasCodexSyncTuiMarkers,
  hasClaudeTuiMarkers,
  resolveRedrawClassifyTailBytes,
};
