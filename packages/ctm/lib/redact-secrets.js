'use strict';

// Review fix (security follow-up): the codex CLI-fallback lane's narration
// events (`cli_fallback_tool`'s tool output, `cli_fallback_notice`'s message,
// `cli_fallback_message`'s text — server.js's `_memdaProgressTranscriptPart`)
// carry RAW CLI stdout/stderr, which can echo credentials back (a
// "Reconnecting..." notice quoting the failed Authorization header, a tool's
// captured output including a token it was passed). Every one of those
// narration sinks must be scrubbed before the text is persisted into a
// durable transcript row. Mirrors packages/agent/coding/failure-kinds.js's
// FAILURE_DETAIL_REDACTIONS exactly (same shapes, same conservative
// never-throws behavior) rather than reusing lib/error-sink.js's
// sanitizeTelemetryText, which only redacts a bearer token behind a literal
// "Authorization:" prefix — not the bare "Bearer <token>" shape a CLI's own
// error text actually uses.
const SECRET_REDACTIONS = [
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED]' }, // OpenAI/Anthropic-style secret keys
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: '[REDACTED]' }, // Slack tokens
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replacement: '[REDACTED]' }, // GitHub tokens
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED]' }, // AWS access key ids
  { re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, replacement: '[REDACTED]' }, // JWTs
  { re: /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{16,}/gi, replacement: '$1 [REDACTED]' }, // bare "Bearer <token>"
  { re: /\b(api[-_]?key|x-api-key|authorization|token|secret|password)(["':\s=]{1,5})[A-Za-z0-9._~+/=-]{12,}/gi, replacement: '$1$2[REDACTED]' }, // key=value shapes
];

function redactSecrets(value) {
  let out = typeof value === 'string' ? value : String(value == null ? '' : value);
  for (const { re, replacement } of SECRET_REDACTIONS) {
    out = out.replace(re, replacement);
  }
  return out;
}

module.exports = { redactSecrets };
