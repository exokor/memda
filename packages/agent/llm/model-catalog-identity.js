'use strict';

// The pure identity helpers the session
// catalog (model-catalog.js) uses to group registry rows by maker and to order
// a model's routes with the shared route ranker. Nothing here reads the brain:
// policy and prefs are handed in once per build by the HTTP caller.

const { rankRoutesForIdentity } = require('./route-rank');
const { loadMakers } = require('./model-makers');

let makerCatalog = null;

// A maker slug's display name, or the slug itself for one the file does not list.
function makerLabel(slug = '') {
  makerCatalog ||= loadMakers();
  const maker = makerCatalog.bySlug.get(slug);
  return (maker && maker.display) || slug;
}

// `{ identity_id: 'deepseek/deepseek-v4-pro', maker: 'deepseek' }` from a
// registry row's identity_id, or null when the row has none (or no `maker/rest`
// shape).
function rowIdentity(row = {}) {
  const id = String(row.identity_id || '');
  const slash = id.indexOf('/');
  if (slash <= 0 || slash === id.length - 1) return null;
  return { identity_id: id, maker: id.slice(0, slash) };
}

function identityMaker(identity) {
  const parsed = identity ? rowIdentity({ identity_id: identity.identity_id }) : null;
  return parsed && (!identity.maker || identity.maker === parsed.maker) ? parsed.maker : '';
}

// The part of identity_id after `maker/`.
function identityModelId(identity) {
  return String(identity.identity_id).slice(identityMaker(identity).length + 1);
}

// Order one catalog model's routes. `todayOrder` is the existing comparator.
// A group with an identity puts the ranker's routes first, in rank order; the
// routes it does not rank (policy offers, variants, other identities) follow
// in today's order. A group without an identity keeps today's order.
function orderRoutes(routes, todayOrder, { policyByMaker = {}, prefs = {} } = {}) {
  const sorted = routes.slice().sort(todayOrder);
  const identity = rowIdentity(sorted.find(route => route.identity_id) || {});
  if (!identity) return sorted;
  const rows = sorted.map(route => ({ ...route, maker: identity.maker, status: 'confirmed', variant: '' }));
  const { considered } = rankRoutesForIdentity(identity.identity_id, rows, { policyByMaker, prefs, requireServable: false });
  const rank = new Map(considered.map((row, index) => [row.registry_id, index]));
  const ranked = sorted.filter(route => route.identity_id === identity.identity_id && rank.has(route.registry_id));
  ranked.sort((a, b) => rank.get(a.registry_id) - rank.get(b.registry_id));
  return [...ranked, ...sorted.filter(route => !ranked.includes(route))];
}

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

// Types the id-prefix rules and the alias table resolve to on their own; a row
// that lands anywhere else is grouped by its identity's maker.
const KNOWN_MAKER_TYPES = new Set(Object.values(PROVIDER_TYPE_ALIASES));

function canonicalProviderType(modelId = '', providerType = '', identity = null) {
  const parsed = normalizeRouteModelIdentity(modelId);
  const id = parsed.id.toLowerCase();
  const type = normalizeProviderTypeToken(providerType);
  let base = type;
  if (parsed.providerHint) base = parsed.providerHint;
  else if (id.startsWith('claude-')) base = 'anthropic';
  else if (/^(gpt-|o[0-9]|codex|chatgpt-)/.test(id)) base = 'openai';
  else if (id.startsWith('gemini-')) base = 'google';
  else if (id.startsWith('deepseek-')) base = 'deepseek';
  else if (id.startsWith('kimi-') || id.startsWith('moonshot-')) base = 'moonshot';
  else if (id.startsWith('glm-')) base = 'zai';
  // Only when the id rules did not land on a known maker does the row's
  // identity decide (a gateway/host type such as bedrock or fireworks-ai).
  return !KNOWN_MAKER_TYPES.has(base) && identityMaker(identity) ? identityMaker(identity) : base;
}

// One catalog item per model identity. A row whose identity maker EQUALS its
// canonical family now groups under the identity's model id, exactly as
// non-maker families (bedrock, fireworks-ai...) already did -- a direct
// `claude-opus-5-5` row and its `au.anthropic…` Bedrock rows are then one item
// instead of two. Rows with no identity, or whose identity maker differs from
// the family (an `xai/grok-4.3` row on a `google` provider, an ollama tag
// row), keep today's key byte-for-byte.
function canonicalModelId(modelId = '', providerType = '', identity = null) {
  const parsed = normalizeRouteModelIdentity(modelId);
  const family = parsed.providerHint || canonicalProviderType(parsed.id, providerType);
  if (identity && identityMaker(identity) && (!KNOWN_MAKER_TYPES.has(family) || identityMaker(identity) === family)) return identityModelId(identity);
  return stripSessionModelAlias(normalizeFamilyModelId(parsed.id, family));
}

function stripSessionModelAlias(modelId = '') {
  let id = String(modelId || '').trim()
    .replace(/@(default|latest)$/i, '')
    .replace(/@20\d{6}$/i, '')
    .replace(/[-_](default|latest)$/i, '')
    .replace(/[-_]v\d+:\d+$/i, '');
  id = id.replace(/[-_](20\d{6}|20\d{2}-\d{2}-\d{2})$/i, '');
  return id;
}

function normalizeProviderTypeToken(value = '') {
  const key = String(value || '')
    .trim()
    .replace(/^@/, '')
    .toLowerCase()
    .replace(/[_\s]+/g, '-');
  return PROVIDER_TYPE_ALIASES[key] || key;
}

function normalizeRouteModelIdentity(modelId = '') {
  let id = String(modelId || '').trim().replace(/^["']|["']$/g, '');
  let providerHint = '';

  for (let guard = 0; guard < 5; guard += 1) {
    const namespaced = /^@([^/]+)\/(.+)$/.exec(id);
    if (!namespaced) break;
    const owner = normalizeProviderTypeToken(namespaced[1]);
    if (KNOWN_MAKER_TYPES.has(owner)) providerHint ||= owner;
    id = namespaced[2].trim();
  }

  id = id.replace(/^~/, '').trim();

  const slashOwner = /^([a-z0-9][a-z0-9._-]*)\/(.+)$/i.exec(id);
  if (slashOwner) {
    const owner = normalizeProviderTypeToken(slashOwner[1]);
    if (KNOWN_MAKER_TYPES.has(owner)) {
      providerHint ||= owner;
      id = slashOwner[2].trim();
    }
  }

  const dotOwner = /^([a-z0-9][a-z0-9_-]*)[.:](.+)$/i.exec(id);
  if (dotOwner) {
    const owner = normalizeProviderTypeToken(dotOwner[1]);
    if (KNOWN_MAKER_TYPES.has(owner) && looksLikeModelId(dotOwner[2])) {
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
  KNOWN_MAKER_TYPES,
  canonicalModelId,
  canonicalProviderType,
  makerLabel,
  normalizeRouteModelIdentity,
  orderRoutes,
  rowIdentity,
  stripSessionModelAlias,
};
