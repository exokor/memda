'use strict';

function applyPromptCache(reqParams = {}, providerFamily = '', sessionId = '', adapters = {}) {
  if (process.env.MEMDA_CODING_CACHE_MULTIPROVIDER === '0') return reqParams;
  const family = normalizeProviderFamily(providerFamily);
  if (family === 'anthropic') {
    return typeof adapters.applyAnthropicPromptCaching === 'function'
      ? adapters.applyAnthropicPromptCaching(reqParams)
      : reqParams;
  }
  if (family === 'bedrock') {
    return applyBedrockCachePoints(reqParams);
  }
  if (family === 'openai' || family === 'openrouter' || family === 'azure' || family === 'venice') {
    if (!sessionId) return reqParams;
    return { ...reqParams, prompt_cache_key: String(sessionId) };
  }
  return reqParams;
}

function normalizeProviderFamily(value = '') {
  const provider = String(value || '').toLowerCase();
  if (provider.includes('anthropic') || provider === 'claude') return 'anthropic';
  if (provider.includes('bedrock')) return 'bedrock';
  if (provider.includes('openrouter')) return 'openrouter';
  if (provider.includes('azure')) return 'azure';
  if (provider.includes('venice')) return 'venice';
  if (provider.includes('openai') || provider === 'deepseek' || provider === 'moonshot' || provider === 'zai') return 'openai';
  if (provider.includes('gemini') || provider === 'google') return 'gemini';
  return provider || 'unknown';
}

function applyBedrockCachePoints(reqParams = {}) {
  const out = { ...reqParams };
  if (Array.isArray(out.messages) && out.messages.length > 0) {
    out.messages = out.messages.map((msg, index) => {
      if (index !== out.messages.length - 1) return msg;
      return markLastContentBlock(msg, { cachePoint: { type: 'default' } });
    });
  }
  if (Array.isArray(out.system) && out.system.length > 0) {
    out.system = out.system.map((block, index) => (
      index === out.system.length - 1 && block && typeof block === 'object'
        ? { ...block, cachePoint: { type: 'default' } }
        : block
    ));
  }
  return out;
}

function markLastContentBlock(message, marker) {
  if (!message || typeof message !== 'object') return message;
  if (Array.isArray(message.content) && message.content.length > 0) {
    const content = [...message.content];
    const last = content.length - 1;
    content[last] = content[last] && typeof content[last] === 'object'
      ? { ...content[last], ...marker }
      : content[last];
    return { ...message, content };
  }
  return message;
}

function cacheMetricsFromUsage(usage = {}) {
  const cached = number(usage.cache_read_input_tokens)
    || number(usage.cacheReadInputTokens)
    || number(usage.prompt_tokens_details?.cached_tokens)
    || number(usage.input_token_details?.cached_tokens)
    || number(usage.cacheRead);
  const explicitFresh = usage.input_tokens;
  const totalInput = number(usage.prompt_tokens)
    || number(usage.input)
    || 0;
  const fresh = explicitFresh != null
    ? number(explicitFresh)
    : Math.max(0, totalInput - cached);
  const denom = cached + fresh;
  return {
    cachedInputTokens: cached,
    freshInputTokens: fresh,
    hitRate: denom > 0 ? cached / denom : null,
  };
}

function flattenSystemPrompt(system) {
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    const blocks = system
      .map(systemBlockText)
      .filter((text) => text !== null);
    return blocks.length > 0 ? blocks.join('\n\n') : JSON.stringify(system);
  }
  const text = systemBlockText(system);
  return text === null ? JSON.stringify(system || '') : text;
}

function systemBlockText(block) {
  if (typeof block === 'string') return block;
  if (!block || typeof block !== 'object') return null;
  if (typeof block.text === 'string') return block.text;
  if (typeof block.content === 'string') return block.content;
  if (Array.isArray(block.content)) {
    const parts = block.content.map(systemBlockText).filter((text) => text !== null);
    return parts.length > 0 ? parts.join('\n\n') : null;
  }
  return null;
}

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

module.exports = {
  applyPromptCache,
  normalizeProviderFamily,
  applyBedrockCachePoints,
  cacheMetricsFromUsage,
  flattenSystemPrompt,
};
