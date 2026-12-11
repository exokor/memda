'use strict';

const PROFILE_KEYS = new Set([
  'format', 'tokenizer_sha256', 'config_sha256', 'template_sha256', 'calibration_sha256',
  'max_input_bytes', 'max_messages', 'max_tools', 'extra_tokens', 'parameters',
]);
const PARAMETER_KEYS = new Set(['reasoning_effort', 'clear_thinking']);
const PROFILE_HASH_FIELDS = ['tokenizer_sha256', 'config_sha256', 'template_sha256', 'calibration_sha256'];
const PROTECTED_CHAT_MESSAGE_FIELDS = new Set([
  'role', 'content', 'tool_calls', 'tool_call_id', 'name', 'function_call', 'refusal', 'audio', 'id', 'model',
  'constructor', 'prototype', '__proto__',
]);

function exactObject(value, allowed, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${path} must be an object`);
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new TypeError(`${path}.${key} is not allowed`);
}

function boundedInteger(value, name, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(`${name} is outside its supported range`);
  }
}

function isSafeReasoningField(value) {
  return typeof value === 'string' && !PROTECTED_CHAT_MESSAGE_FIELDS.has(value.toLowerCase());
}

function validateCountTokenizer(input, countTokensMode, harness, generationProtocol) {
  if (input === undefined || input === null) return null;
  if (countTokensMode !== 'local-estimate') throw new TypeError('count_tokenizer requires local-estimate count mode');
  if (harness !== 'claude-code') throw new TypeError('count_tokenizer requires the Claude Messages adapter');
  if (!['anthropic-messages', 'openai-chat'].includes(generationProtocol)) {
    throw new TypeError('count_tokenizer generation_protocol must be anthropic-messages or openai-chat');
  }
  exactObject(input, PROFILE_KEYS, 'count_tokenizer');
  for (const key of PROFILE_KEYS) if (!Object.hasOwn(input, key)) throw new TypeError(`count_tokenizer.${key} is required`);
  if (input.format !== 'huggingface-json-v1') throw new TypeError('count_tokenizer.format is unsupported');
  for (const key of PROFILE_HASH_FIELDS) {
    if (typeof input[key] !== 'string' || !/^[a-f0-9]{64}$/.test(input[key])) {
      throw new TypeError(`count_tokenizer.${key} must be a lowercase SHA-256 digest`);
    }
  }
  boundedInteger(input.max_input_bytes, 'count_tokenizer.max_input_bytes', 1, 16 * 1024 * 1024);
  boundedInteger(input.max_messages, 'count_tokenizer.max_messages', 1, 4096);
  boundedInteger(input.max_tools, 'count_tokenizer.max_tools', 1, 256);
  boundedInteger(input.extra_tokens, 'count_tokenizer.extra_tokens', 0, 4096);
  exactObject(input.parameters, PARAMETER_KEYS, 'count_tokenizer.parameters');
  if (Object.keys(input.parameters).length !== PARAMETER_KEYS.size) throw new TypeError('count_tokenizer.parameters must contain exactly reasoning_effort and clear_thinking');
  if (!['low', 'high', 'max'].includes(input.parameters.reasoning_effort)) {
    throw new TypeError('count_tokenizer.parameters.reasoning_effort must be low, high, or max');
  }
  if (typeof input.parameters.clear_thinking !== 'boolean') throw new TypeError('count_tokenizer.parameters.clear_thinking must be boolean');
  return {
    format: input.format,
    tokenizer_sha256: input.tokenizer_sha256,
    config_sha256: input.config_sha256,
    template_sha256: input.template_sha256,
    calibration_sha256: input.calibration_sha256,
    max_input_bytes: input.max_input_bytes,
    max_messages: input.max_messages,
    max_tools: input.max_tools,
    extra_tokens: input.extra_tokens,
    parameters: { reasoning_effort: input.parameters.reasoning_effort, clear_thinking: input.parameters.clear_thinking },
  };
}

module.exports = { validateCountTokenizer, isSafeReasoningField, PROFILE_KEYS, PROFILE_HASH_FIELDS };
