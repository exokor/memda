'use strict';

// The belt to the gate's braces. The gate refuses a native Codex launch *before* it spawns when the
// thread's stored provider is not one a native config load resolves. This module covers the exits
// that get past any such gate: a thread whose provider changes between the decision and the spawn,
// and the paths that never consult the gate at all.
//
// Codex reports "Model provider `x` not found" as a plain anyhow error with exit 1 — the SAME exit
// code as a transient startup fault — so the exit code alone cannot discriminate: only the captured
// output text can. CTM already buffers that text per attempt (`session._resumeAttemptOutput`, 8 KiB,
// reset at the start of every attempt), which is what this classifier reads.
//
// A config-load failure is a precondition failure: no amount of retrying resolves it, so the
// caller blocks deterministically instead of spending the 3-restart budget (50 s) to reach the same
// state with a message that names nothing. Nothing here is flag-gated and nothing here spawns a
// process: the whole decision is one regex over the caller's string.

// The one Codex phrase this classifies, pinned deliberately narrow
//
// The provider id is the backtick-quoted run Codex echoes back from the thread's stored
// `model_provider`.
const CODEX_PROVIDER_MISSING_RE = /Model provider `([^`]+)` not found/;

/**
 * Classify one attempt's captured Codex output (the caller passes `session._resumeAttemptOutput`).
 *
 * @param {string} output the attempt buffer — never scrollback; a non-string degrades to ''
 * @returns {{ code: 'codex_provider_missing', provider: string, line: string } | null}
 *   `null` for any output that does not carry the phrase, and for a phrase with no usable provider
 *   id (e.g. "Model provider `` not found"), so a malformed line can only ever fail OPEN into
 *   today's restart budget rather than blocking a thread it cannot name.
 */
function classifyCodexResumeExit(output) {
  const text = typeof output === 'string' ? output : '';
  if (!text) return null;
  const match = CODEX_PROVIDER_MISSING_RE.exec(text);
  if (!match) return null;
  const provider = String(match[1] || '').trim();
  if (!provider) return null;
  // `detail` is the whole line the phrase landed on (Codex wraps the anyhow error across the
  // "thread/resume failed: ..." prefix and the "(code -32600)" suffix); the line is the unit a
  // human reads, and the provider id alone would drop the surrounding failure context.
  const lineStart = text.lastIndexOf('\n', Math.max(0, match.index - 1)) + 1;
  const lineEndRaw = text.indexOf('\n', match.index);
  const lineEnd = lineEndRaw === -1 ? text.length : lineEndRaw;
  const line = text.slice(lineStart, lineEnd).replace(/\r$/, '').trim();
  return { code: 'codex_provider_missing', provider, line: line || match[0] };
}

module.exports = { CODEX_PROVIDER_MISSING_RE, classifyCodexResumeExit };
