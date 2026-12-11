'use strict';

// The closed vocabulary of coding-turn failure classifications.
// `deriveCodingOutcome` (coding-run-controller.js) normalizes any
// `result.failureKind` not in this set to 'agent_runtime_failed' — it never
// throws on an unrecognized value. Members prefixed for later work
// (provider_stream_idle, cli_fallback_timeout, cli_fallback_failed,
// auth_interactive_required, no_provider_configured) are RESERVED here so
// this enum doesn't need another closed-set churn when that work lands.
const FAILURE_KINDS = Object.freeze(new Set([
  'internal_error',
  'retry_budget_exhausted',
  'response_validation_failed',
  'request_validation_failed',
  'remote_provider_invalid',
  'provider_deadline',
  'provider_stream_idle',
  'overflow_after_compaction',
  'overflow_compaction_failed',
  'cancellation',
  'fatal_config',
  'cli_fallback_timeout',
  'cli_fallback_failed',
  'auth_interactive_required',
  'no_provider_configured',
  'agent_runtime_failed',
  // A codex CLI
  // pre-flight (agent-runners/codex.js preflightCodexAuth, llm/codex-cli.js)
  // found no usable credential (no auth.json under CODEX_HOME, or an empty
  // OPENAI_API_KEY under --api-key auth) and refused to spawn the child.
  'cli_auth_failed',
]));

const DEFAULT_FAILURE_KIND = 'agent_runtime_failed';

function normalizeFailureKind(kind) {
  return FAILURE_KINDS.has(kind) ? kind : DEFAULT_FAILURE_KIND;
}

// Security-review follow-up: failureDetail text originates from RAW
// provider/CLI error output, which can echo request credentials back (HTTP
// error bodies quoting x-api-key/Authorization headers, tokens in URLs).
// Every failureDetail sink (durable error part, [coding-failure] crash-log
// line, turn-result field, CLI stderr tail) runs through this scrub before
// the text leaves process memory. Shape-based and conservative: never
// throws, never suppresses non-credential text.
const FAILURE_DETAIL_REDACTIONS = [
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED]' }, // OpenAI/Anthropic-style secret keys
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: '[REDACTED]' }, // Slack tokens
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replacement: '[REDACTED]' }, // GitHub tokens
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED]' }, // AWS access key ids
  { re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, replacement: '[REDACTED]' }, // JWTs
  { re: /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{16,}/gi, replacement: '$1 [REDACTED]' }, // Authorization: Bearer <token>
  { re: /\b(api[-_]?key|x-api-key|authorization|token|secret|password)(["':\s=]{1,5})[A-Za-z0-9._~+/=-]{12,}/gi, replacement: '$1$2[REDACTED]' }, // key=value shapes
];

function redactFailureDetail(value) {
  let out = typeof value === 'string' ? value : String(value == null ? '' : value);
  for (const { re, replacement } of FAILURE_DETAIL_REDACTIONS) {
    out = out.replace(re, replacement);
  }
  return out;
}

// Shared byte-safe
// "redact then keep the TAIL" helper — a CLI-fallback lane's most useful signal
// (the actual error, or a "Timed out after Nms" marker appended above) is at the
// end of stdout/stderr, not the start. Originated in agent-runners/claude-code.js;
// codex.js and gemini.js reuse this copy
// instead of re-deriving the same byte-boundary-safe trim three times.
function truncateFailureDetailTail(value, maxBytes = 2048) {
  const str = redactFailureDetail(value);
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  // Trim a leading partial UTF-8 continuation sequence (a split multi-byte codepoint
  // at the cut boundary would otherwise decode as a U+FFFD replacement char).
  return buf.subarray(buf.length - maxBytes).toString('utf8').replace(/^�+/, '');
}

module.exports = {
  FAILURE_KINDS,
  DEFAULT_FAILURE_KIND,
  normalizeFailureKind,
  redactFailureDetail,
  truncateFailureDetailTail,
};
