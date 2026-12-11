'use strict';

// Meta-test: synthetic ids drawn from the observed census
// shapes with random makers/versions/dates/regions/packaging. Asserts the
// grammar never crashes on any input (including garbage: '', a 1KB id,
// unicode) and that identity is invariant under region/date/packaging
// changes but changes under tier/version changes.

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseModelId } = require('../llm/model-id-grammar');
const { loadMakers } = require('../llm/model-makers');
const { firstTokenOutOfOrder } = require('./helpers/ordered-tokens');

const SAMPLE_COUNT = 2000;
const MAKERS = ['zai', 'anthropic', 'openai', 'google', 'meta', 'mistral', 'alibaba', 'moonshot', 'deepseek'];
const FAMILIES = ['glm', 'claude-sonnet', 'gpt', 'gemini', 'llama', 'mixtral', 'qwen', 'kimi', 'deepseek'];
const REGIONS = ['us', 'eu', 'apac', 'us-gov', 'jp', 'ca'];
const DATE_FORMS = (y, m, d) => [
  `${y}${m}${d}`,
  `${y}-${m}-${d}`,
  `${y}_${m}_${d}`,
  `${m}-${d}-${y}`,
  `${y}.${m}.${d}`,
  `${String(y).slice(2)}${m}${d}`,
];
const TIERS = ['flash', 'turbo', 'mini', 'pro', 'instruct', ''];
const PACKAGINGS = ['', 'v1:0', 'v2', 'maas'];

function pick(rng, arr) { return arr[Math.floor(rng() * arr.length)]; }

// Deterministic PRNG so a failure reproduces without recording a seed file.
function mulberry32(seed) {
  let a = seed;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildId({ maker, family, version, tier, dateForm, region, packaging, shape }) {
  const versionTok = version.replace('.', '-'); // hyphen-form, as most connectors spell it
  const tierSuffix = tier ? `-${tier}` : '';
  switch (shape) {
    case 'bedrock':
      return `${region ? `${region}.` : ''}${maker}.${family}-${versionTok}${tierSuffix}${dateForm ? `-${dateForm}` : ''}${packaging === 'v1:0' ? '-v1:0' : ''}`;
    case 'vertex':
      return `${family}-${versionTok}${tierSuffix}${packaging === 'v2' ? '-v2' : ''}@${dateForm || 'latest'}`;
    case 'fireworks':
      return `accounts/fireworks/models/${family}-${version}${tierSuffix}`;
    case 'plain':
    default:
      return `${family}-${version}${tierSuffix}${dateForm ? `-${dateForm}` : ''}`;
  }
}

test('property: 2000 synthetic ids never crash the grammar', () => {
  const rng = mulberry32(42);
  const shapes = ['bedrock', 'vertex', 'fireworks', 'plain'];
  const types = ['bedrock', 'vertex-ai', 'fireworks-ai', 'anthropic', 'zai', 'openai', 'google', 'modal', 'ollama', 'openrouter', 'weird-unknown-type'];
  for (let i = 0; i < SAMPLE_COUNT; i += 1) {
    const shape = pick(rng, shapes);
    const maker = pick(rng, MAKERS);
    const family = pick(rng, FAMILIES);
    const version = `${1 + Math.floor(rng() * 9)}.${Math.floor(rng() * 9)}`;
    const tier = pick(rng, TIERS);
    const dateForm = pick(rng, DATE_FORMS('20' + (25 + Math.floor(rng() * 3)), '09', '15'));
    const region = pick(rng, REGIONS);
    const packaging = pick(rng, PACKAGINGS);
    const id = buildId({ maker, family, version, tier, dateForm, region, packaging, shape });
    const providerType = pick(rng, types);
    assert.doesNotThrow(() => parseModelId(id, { providerType }), `crashed on ${id} (${providerType})`);
    const p = parseModelId(id, { providerType });
    assert.ok(p && p.identity && typeof p.identity.id === 'string', `no identity for ${id}`);
    assert.ok(p.confidence >= 0 && p.confidence <= 1, `confidence out of range for ${id}`);
  }
});

test('property: orderedTokens has no repeated token and embeds in the raw id in raw order', () => {
  const rng = mulberry32(7);
  const shapes = ['bedrock', 'vertex', 'fireworks', 'plain'];
  const types = ['bedrock', 'vertex-ai', 'fireworks-ai', 'anthropic', 'zai', 'openai', 'google', 'modal', 'ollama', 'openrouter'];
  for (let i = 0; i < SAMPLE_COUNT; i += 1) {
    const family = pick(rng, FAMILIES);
    const version = `${1 + Math.floor(rng() * 9)}.${Math.floor(rng() * 9)}`;
    const id = buildId({
      maker: pick(rng, MAKERS), family, version, tier: pick(rng, TIERS),
      dateForm: pick(rng, DATE_FORMS('20' + (25 + Math.floor(rng() * 3)), '09', '15')),
      region: pick(rng, REGIONS), packaging: pick(rng, PACKAGINGS), shape: pick(rng, shapes),
    });
    const providerType = pick(rng, types);
    const { orderedTokens, identity } = parseModelId(id, { providerType });
    assert.equal(new Set(orderedTokens).size, orderedTokens.length, `repeated token in ${id} (${providerType}): ${orderedTokens}`);
    const lineWordSwap = !!identity.maker && loadMakers().hasTrait(identity.maker, 'line_word_before_version');
    assert.equal(firstTokenOutOfOrder(id, orderedTokens, { lineWordSwap }), null, `${id} (${providerType}) -> ${identity.id} reorders the raw tokens`);
  }
});

test('property: garbage input never crashes', () => {
  const garbage = ['', ' ', '   ', 'x'.repeat(1024), '模型-5.2-\u{1F600}', '---', '///', '@@@', null, undefined, 123, {}, []];
  for (const g of garbage) {
    for (const providerType of ['openai', 'modal', 'zai', 'bedrock', 'unknown']) {
      assert.doesNotThrow(() => parseModelId(g, { providerType }), `crashed on ${JSON.stringify(g)} (${providerType})`);
    }
  }
});

test('property: identity is invariant under region/date/packaging, changes under tier/version', () => {
  const base = parseModelId('us.anthropic.claude-sonnet-4-5-20250929-v1:0', { providerType: 'bedrock' });
  const diffDate = parseModelId('us.anthropic.claude-sonnet-4-5-20250101-v1:0', { providerType: 'bedrock' });
  const diffRegion = parseModelId('eu.anthropic.claude-sonnet-4-5-20250929-v1:0', { providerType: 'bedrock' });
  const diffPackaging = parseModelId('us.anthropic.claude-sonnet-4-5-20250929-v2:0', { providerType: 'bedrock' });
  assert.equal(diffDate.identity.id, base.identity.id);
  assert.equal(diffRegion.identity.id, base.identity.id);
  assert.equal(diffPackaging.identity.id, base.identity.id);

  const diffTier = parseModelId('zai.glm-5-2-flash', { providerType: 'bedrock' });
  const noTier = parseModelId('zai.glm-5-2', { providerType: 'bedrock' });
  assert.notEqual(diffTier.identity.id, noTier.identity.id);

  const diffVersion = parseModelId('glm-5.3', { providerType: 'zai' });
  const otherVersion = parseModelId('glm-5.2', { providerType: 'zai' });
  assert.notEqual(diffVersion.identity.id, otherVersion.identity.id);
});

// The invariance property above only ever
// exercises the bedrock owner-dot shape (which strips its own date via a
// capture group). Repeat it on the 'plain-name' shape -- no owner prefix at
// all, so any date-token leak into `family` would show
// up here as a spurious identity change across date forms, or as a family
// string carrying stray digits.
test('property: plain-name (no-owner) shape is invariant across all six date forms and always yields revision', () => {
  const base = parseModelId('claude-sonnet-4-5', { providerType: 'vertex-ai' }); // no date at all
  for (const dateForm of DATE_FORMS('2026', '09', '15')) {
    const withDate = parseModelId(`claude-sonnet-4-5-${dateForm}`, { providerType: 'vertex-ai' });
    assert.equal(withDate.grammar, 'plain-name', `expected plain-name grammar for claude-sonnet-4-5-${dateForm}`);
    assert.equal(withDate.identity.id, base.identity.id, `identity changed across date form ${dateForm}`);
    assert.equal(withDate.identity.family, 'claude-sonnet', `date leaked into family for ${dateForm}: ${withDate.identity.family}`);
    assert.equal(withDate.revision, dateForm, `expected revision ${dateForm}, got ${withDate.revision}`);
  }
});
