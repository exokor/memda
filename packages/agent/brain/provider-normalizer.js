'use strict';

function providerString(provider) {
  if (provider && typeof provider === 'object') {
    if (typeof provider.type === 'string') return provider.type.trim();
    if (typeof provider.provider === 'string') return provider.provider.trim();
  }
  if (typeof provider === 'string') return provider.trim();
  return '';
}

function inferProviderFromModel(model) {
  const value = typeof model === 'string' ? model.trim().toLowerCase() : '';
  if (!value) return null;
  if (value.startsWith('deepseek-') || value.startsWith('deepseek/')) return 'deepseek';
  if (value.startsWith('kimi-') || value.startsWith('moonshot-') || value.startsWith('moonshot/')) return 'moonshot';
  if (value.startsWith('claude-')) return 'anthropic';
  if (value.startsWith('gemini-') || value.startsWith('google/')) return 'google';
  if (/^(gpt-|chatgpt-|o[134](?:-|$))/.test(value)) return 'openai';
  return null;
}

function normalizeEvalProvider(provider, model, { fallback = 'default' } = {}) {
  const explicit = providerString(provider);
  if (explicit && explicit !== 'default') return explicit;
  return inferProviderFromModel(model) || explicit || fallback;
}

module.exports = {
  inferProviderFromModel,
  normalizeEvalProvider,
  providerString,
};
