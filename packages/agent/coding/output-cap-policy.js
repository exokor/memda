'use strict';

const DEFAULT_CODING_MAX_TOKENS = 16_384;
const DEFAULT_OUTPUT_CAP_RETRIES = 3;
const HANDLED_STOP_REASONS = new Set([
  'end_turn', 'tool_use', 'max_tokens', 'cancelled', 'refusal', 'steered', '',
]);

function codingMaxTokens(env = process.env) {
  const configured = Number(env.MEMDA_CODING_MAX_TOKENS);
  return Number.isFinite(configured) && configured > 0
    ? Math.floor(configured)
    : DEFAULT_CODING_MAX_TOKENS;
}

function outputCapRetryLimit(env = process.env) {
  const configured = Number(env.MEMDA_OUTPUT_CAP_RETRIES);
  return Number.isFinite(configured) && configured > 0
    ? Math.floor(configured)
    : DEFAULT_OUTPUT_CAP_RETRIES;
}

function truncatedToolCall(turn = {}) {
  if (String(turn.stopReason || '') !== 'max_tokens') return null;
  return (turn.toolCalls || []).find((call) => call
    && (call.inputTruncated === true || call.status === 'input_incomplete')) || null;
}

function isOutputCapTruncation(turn = {}) {
  return Boolean(truncatedToolCall(turn));
}

function buildOutputCapNudge(turn = {}, attempt = 1) {
  const call = truncatedToolCall(turn);
  const name = String(call?.name || call?.tool || 'tool');
  const chunking = attempt >= 2
    ? ' Use a chunked-write strategy: create the file first, then append smaller sections (or split a heredoc into bounded pieces).'
    : '';
  return `[System: The previous ${name} call was cut off by the response-size limit before its input completed. Emit the call again in smaller pieces; do not repeat the same oversized payload.${chunking}]`;
}

function stopReasonIsHandled(reason) {
  return HANDLED_STOP_REASONS.has(String(reason || ''));
}

module.exports = {
  DEFAULT_CODING_MAX_TOKENS,
  DEFAULT_OUTPUT_CAP_RETRIES,
  HANDLED_STOP_REASONS,
  codingMaxTokens,
  outputCapRetryLimit,
  truncatedToolCall,
  isOutputCapTruncation,
  buildOutputCapNudge,
  stopReasonIsHandled,
};
