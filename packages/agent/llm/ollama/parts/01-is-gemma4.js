'use strict';
const S = require('../state');



function isGemma4Model(model) {
  return /^gemma4:/i.test(String(model || ''));
}

function isFastGemma4Model(model) {
  return /^gemma4:e4b(?:$|[-:])/i.test(String(model || ''));
}

function envPositiveInt(name, fallback) {
  const raw = process.env[name];
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function defaultNumCtxForModel(model) {
  if (isGemma4Model(model)) return envPositiveInt('MEMDA_OLLAMA_GEMMA_NUM_CTX', 16384);
  return null;
}

function isReasoningCapableOllamaModel(model) {
  return /^(gemma4:|gpt-oss\b|deepseek-r1\b|qwen3\b|qwq\b|phi-?4.*reason)/i.test(String(model || ''));
}

function capabilitiesForOllamaModel(model) {
  if (/embed|embedding/i.test(String(model || ''))) return ['embedding'];
  const caps = ['chat', 'code', 'tools'];
  if (isReasoningCapableOllamaModel(model)) caps.push('reasoning');
  return caps;
}

function resolveThinkValue({ model, thinking, reasoningEffort } = {}) {
  if (thinking === false || thinking === 'disabled' || thinking === 'off') return false;
  if (thinking === true || thinking === 'enabled' || thinking === 'on') return true;
  if (['low', 'medium', 'high'].includes(thinking)) return thinking;

  // Ollama's GPT-OSS models accept effort levels. Gemma4's thinking renderer
  // accepts the boolean form, so keep Gemma4 on true when callers ask for any
  // non-disabled reasoning effort.
  if (reasoningEffort && reasoningEffort !== 'disabled') {
    if (/^gpt-oss/i.test(String(model || ''))) {
      if (reasoningEffort === 'max') return 'high';
      if (['low', 'medium', 'high'].includes(reasoningEffort)) return reasoningEffort;
    }
    return true;
  }
  return undefined;
}

function buildOllamaOptions({ model, maxTokens, temperature, options } = {}) {
  const out = { ...(options || {}) };
  if (maxTokens != null) out.num_predict = maxTokens;
  if (temperature != null) out.temperature = temperature;
  if (isGemma4Model(model) && out.num_ctx == null) {
    out.num_ctx = defaultNumCtxForModel(model);
  }
  return Object.keys(out).length ? out : undefined;
}

function compactError(err) {
  const msg = String(err?.message || err || '').replace(/\s+/g, ' ').trim();
  if (/aborted|timeout/i.test(msg)) return 'request_timeout';
  if (/ECONNREFUSED|fetch failed|connection/i.test(msg)) return 'daemon_unreachable';
  return msg.slice(0, 160) || 'unknown_error';
}

function durationNsToMs(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) && n > 0 ? Math.round(n / 1e6) : null;
}

function usageFromOpenAICompat(raw, latencyMs) {
  const base = raw?.usage
    ? {
        input: raw.usage.prompt_tokens ?? raw.usage.prompt_eval_count ?? 0,
        output: raw.usage.completion_tokens ?? raw.usage.eval_count ?? 0,
      }
    : { input: 0, output: 0 };
  const evalDurationNs = raw?.eval_duration || raw?.usage?.eval_duration || 0;
  const evalCount = raw?.eval_count || raw?.usage?.eval_count || base.output || 0;
  const promptEvalDurationNs = raw?.prompt_eval_duration || raw?.usage?.prompt_eval_duration || 0;
  const promptEvalCount = raw?.prompt_eval_count || raw?.usage?.prompt_eval_count || base.input || 0;
  const genTokPerSec = evalDurationNs > 0 ? evalCount / (evalDurationNs / 1e9) : null;
  const prefillTokPerSec = promptEvalDurationNs > 0 ? promptEvalCount / (promptEvalDurationNs / 1e9) : null;
  return {
    ...base,
    requestLatencyMs: latencyMs,
    openAiCompat: true,
    genTokPerSec,
    prefillTokPerSec,
    evalDurationMs: durationNsToMs(evalDurationNs),
    promptEvalDurationMs: durationNsToMs(promptEvalDurationNs),
  };
}

function textFromContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (!part) return '';
      if (typeof part === 'string') return part;
      return part.text || part.content || '';
    }).filter(Boolean).join('\n');
  }
  if (typeof content === 'object') {
    if (content.text != null) return textFromContent(content.text);
    if (content.content != null) return textFromContent(content.content);
    try { return JSON.stringify(content); } catch { return String(content); }
  }
  return String(content);
}

function messagesToOllamaNative(messages = []) {
  const out = [];
  const toolNamesById = new Map();

  for (const msg of messages || []) {
    if (!msg || !msg.role) continue;
    if (typeof msg.content === 'string') {
      const converted = { role: msg.role, content: msg.content };
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        converted.tool_calls = msg.tool_calls.map((call, index) => {
          const id = call.id || call.toolCallId || call.tool_use_id || `ollama_tool_${index}`;
          const name = call.name || call.tool || call.function?.name || '';
          if (id && name) toolNamesById.set(id, name);
          return { function: { name, arguments: call.input || call.arguments || call.function?.arguments || {} } };
        });
      }
      if (msg.role === 'tool') converted.tool_name = msg.tool_name || msg.name || toolNamesById.get(msg.tool_call_id) || '';
      out.push(converted);
      continue;
    }

    if (!Array.isArray(msg.content)) {
      out.push({ role: msg.role, content: textFromContent(msg.content) });
      continue;
    }

    const toolResults = msg.content.filter((part) => part?.type === 'tool_result');
    if (toolResults.length > 0) {
      for (const result of toolResults) {
        const id = result.tool_use_id || result.id || result.toolCallId || '';
        out.push({
          role: 'tool',
          content: textFromContent(result.content),
          tool_name: result.tool_name || result.name || toolNamesById.get(id) || '',
        });
      }
      continue;
    }

    const textParts = msg.content.filter((part) => part?.type === 'text');
    const reasoningParts = msg.content.filter((part) => part?.type === 'reasoning');
    const toolUses = msg.content.filter((part) => part?.type === 'tool_use');
    const converted = {
      role: msg.role,
      content: textParts.map((part) => part.text || part.content || '').filter(Boolean).join('\n') || '',
    };
    if (reasoningParts.length > 0) {
      converted.thinking = reasoningParts.map((part) => part.text || part.content || '').filter(Boolean).join('\n');
    }
    if (toolUses.length > 0) {
      converted.tool_calls = toolUses.map((call, index) => {
        const id = call.id || call.tool_use_id || call.toolCallId || `ollama_tool_${index}`;
        if (id && call.name) toolNamesById.set(id, call.name);
        return { function: { name: call.name || '', arguments: call.input || {} } };
      });
    }
    out.push(converted);
  }
  return out;
}
exports.isGemma4Model = isGemma4Model;
exports.isFastGemma4Model = isFastGemma4Model;
exports.envPositiveInt = envPositiveInt;
exports.defaultNumCtxForModel = defaultNumCtxForModel;
exports.isReasoningCapableOllamaModel = isReasoningCapableOllamaModel;
exports.capabilitiesForOllamaModel = capabilitiesForOllamaModel;
exports.resolveThinkValue = resolveThinkValue;
exports.buildOllamaOptions = buildOllamaOptions;
exports.compactError = compactError;
exports.durationNsToMs = durationNsToMs;
exports.usageFromOpenAICompat = usageFromOpenAICompat;
exports.textFromContent = textFromContent;
exports.messagesToOllamaNative = messagesToOllamaNative;
