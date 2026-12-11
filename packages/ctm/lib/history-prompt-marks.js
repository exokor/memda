'use strict';

// The one text pipeline for the history-window `prompts[].text` / `leadPrompt.text` fields.
// Both v2 lanes (Claude file lane, raw Codex lane) call it so a
// prompt reads identically whichever lane served the page. Presentation text only: it is never
// transcript content and never feeds back into row rendering.

const { _promptPreviewText } = require('./session-prompt-index');

const PROMPT_MARK_MAX_CHARS = 512;
const ATTACHMENTS_TEXT = '[attachments]';

// ANSI escapes first (CSI incl. private/intermediate bytes, OSC to BEL/ST, two-byte ESC sequences),
// then every remaining C0/C1 control character (\t \r \n included) becomes a space.
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[@-Z\\-_]/g;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;

// -> cleaned single-line text (<= 512 chars), '[attachments]' for an image-only prompt, or null when
// there is nothing to show (null means "not a mark").
function historyPromptText(text, { images = 0 } = {}) {
  let s = _promptPreviewText(text)
    .replace(ANSI_RE, ' ')
    .replace(CONTROL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > PROMPT_MARK_MAX_CHARS) s = s.slice(0, PROMPT_MARK_MAX_CHARS);
  // A cap can land inside a surrogate pair; drop the dangling high surrogate.
  if (s && /[\uD800-\uDBFF]$/.test(s)) s = s.slice(0, -1);
  s = s.trim();
  if (s) return s;
  return Number(images) > 0 ? ATTACHMENTS_TEXT : null;
}

module.exports = { historyPromptText, PROMPT_MARK_MAX_CHARS, ATTACHMENTS_TEXT };
