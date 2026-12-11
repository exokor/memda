'use strict';

const SESSION_MODEL_PROVIDER_TYPES = new Set([
  'anthropic',
  'openai',
  'google',
  'deepseek',
  'moonshot',
  'zai',
  'ollama',
  'mlx',
]);

const PROVIDER_TYPE_ALIASES = Object.freeze({
  anthropic: 'anthropic',
  claude: 'anthropic',
  openai: 'openai',
  'open-ai': 'openai',
  google: 'google',
  gemini: 'google',
  deepseek: 'deepseek',
  moonshot: 'moonshot',
  kimi: 'moonshot',
  zai: 'zai',
  'z-ai': 'zai',
  zhipu: 'zai',
  'zhipu-ai': 'zai',
  ollama: 'ollama',
  mlx: 'mlx',
});

function stripSessionModelAlias(modelId = '') {
  let id = String(modelId || '').trim()
    .replace(/@(default|latest)$/i, '')
    .replace(/@20\d{6}$/i, '')
    .replace(/[-_](default|latest)$/i, '')
    .replace(/[-_]v\d+:\d+$/i, '');
  id = id.replace(/[-_](20\d{6}|20\d{2}-\d{2}-\d{2})$/i, '');
  return id;
}

function canonicalModelId(modelId = '', providerType = '') {
  const parsed = normalizeRouteModelIdentity(modelId);
  const family = parsed.providerHint || canonicalProviderType(parsed.id, providerType);
  return stripSessionModelAlias(normalizeFamilyModelId(parsed.id, family));
}

function canonicalProviderType(modelId = '', providerType = '') {
  const parsed = normalizeRouteModelIdentity(modelId);
  const id = parsed.id.toLowerCase();
  const type = normalizeProviderTypeToken(providerType);
  if (parsed.providerHint) return parsed.providerHint;
  if (id.startsWith('claude-')) return 'anthropic';
  if (/^(gpt-|o[0-9]|codex|chatgpt-)/.test(id)) return 'openai';
  if (id.startsWith('gemini-')) return 'google';
  if (id.startsWith('deepseek-')) return 'deepseek';
  if (id.startsWith('kimi-') || id.startsWith('moonshot-')) return 'moonshot';
  if (id.startsWith('glm-')) return 'zai';
  if (SESSION_MODEL_PROVIDER_TYPES.has(type)) return type;
  return type;
}

function normalizeProviderTypeToken(value = '') {
  const key = String(value || '')
    .trim()
    .replace(/^@/, '')
    .toLowerCase()
    .replace(/[_\s]+/g, '-');
  return PROVIDER_TYPE_ALIASES[key] || (SESSION_MODEL_PROVIDER_TYPES.has(key) ? key : key);
}

function normalizeRouteModelIdentity(modelId = '') {
  let id = String(modelId || '').trim().replace(/^["']|["']$/g, '');
  let providerHint = '';

  for (let guard = 0; guard < 5; guard += 1) {
    const namespaced = /^@([^/]+)\/(.+)$/.exec(id);
    if (!namespaced) break;
    const owner = normalizeProviderTypeToken(namespaced[1]);
    if (SESSION_MODEL_PROVIDER_TYPES.has(owner)) providerHint ||= owner;
    id = namespaced[2].trim();
  }

  id = id.replace(/^~/, '').trim();

  const slashOwner = /^([a-z0-9][a-z0-9._-]*)\/(.+)$/i.exec(id);
  if (slashOwner) {
    const owner = normalizeProviderTypeToken(slashOwner[1]);
    if (SESSION_MODEL_PROVIDER_TYPES.has(owner)) {
      providerHint ||= owner;
      id = slashOwner[2].trim();
    }
  }

  const dotOwner = /^([a-z0-9][a-z0-9_-]*)[.:](.+)$/i.exec(id);
  if (dotOwner) {
    const owner = normalizeProviderTypeToken(dotOwner[1]);
    if (SESSION_MODEL_PROVIDER_TYPES.has(owner) && looksLikeModelId(dotOwner[2])) {
      providerHint ||= owner;
      id = dotOwner[2].trim();
    }
  }

  return { id, providerHint };
}

function looksLikeModelId(value = '') {
  return /^(claude|gpt|o\d|codex|chatgpt|gemini|deepseek|kimi|moonshot|glm|llama|mistral|qwen|mixtral)/i.test(String(value || ''));
}

function normalizeFamilyModelId(modelId = '', providerType = '') {
  let id = String(modelId || '').trim();
  const family = normalizeProviderTypeToken(providerType);
  if (family === 'anthropic') {
    id = id
      .replace(/_/g, '-')
      .replace(/^(claude)-(\d+)\.(\d+)-/i, '$1-$2-$3-')
      .replace(/^(claude-[a-z]+-\d+)\.(\d+)/i, '$1-$2')
      .replace(/^(claude-[a-z]+)-(\d+)\.(\d+)/i, '$1-$2-$3')
      .toLowerCase();
  } else if (family === 'zai') {
    id = id
      .replace(/\s+/g, '-')
      .replace(/^(glm-\d+)p(\d+)(?=$|-)/i, '$1.$2');
  } else {
    id = id.replace(/\s+/g, '-');
  }
  if (family === 'zai') {
    id = id
      .toLowerCase()
      .replace(/^(glm-\d+)-?p(\d+)(?=$|-)/i, '$1.$2');
  }
  return id;
}

module.exports = {
  canonicalProviderType,
  canonicalModelId,
  stripSessionModelAlias,
};
