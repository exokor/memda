'use strict';

// Identity acceptance test. Asserts the
// EXACT semantic outputs (identity_id, variant, revision, region,
// packaging) the required examples need, hand-coded
// here rather than read from the golden file -- the golden test only
// proves self-consistency (the grammar still agrees with its own past
// output); THIS test is what proves the grammar is actually correct
// Never reads packages/agent/data/model-identity.golden.json.

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseModelId, parsePhrase } = require('../llm/model-id-grammar');

function assertSemantics(id, providerType, expected) {
  const p = parseModelId(id, { providerType });
  const actual = {
    identity_id: p.identity.id,
    variant: p.variant,
    revision: p.revision,
    region: p.region,
    packaging: p.packaging,
  };
  const merged = { identity_id: '', variant: '', revision: '', region: '', packaging: '', ...expected };
  assert.deepEqual(actual, merged, `${id} (${providerType}) mismatch`);
}

test('glm-5.2 (zai) is zai/glm-5.2', () => {
  assertSemantics('glm-5.2', 'zai', { identity_id: 'zai/glm-5.2' });
});

test('glm-5-2-fp8 and GLM-5-2-FP8 (modal) are zai/glm-5.2 with variant fp8', () => {
  assertSemantics('glm-5-2-fp8', 'modal', { identity_id: 'zai/glm-5.2', variant: 'fp8' });
  assertSemantics('GLM-5-2-FP8', 'modal', { identity_id: 'zai/glm-5.2', variant: 'fp8' });
});

test('zai.glm-5 (bedrock), glm-5-maas (vertex-ai), accounts/fireworks/models/glm-5 (fireworks-ai) all map to zai/glm-5', () => {
  assertSemantics('zai.glm-5', 'bedrock', { identity_id: 'zai/glm-5' });
  assertSemantics('glm-5-maas', 'vertex-ai', { identity_id: 'zai/glm-5', packaging: 'maas' });
  assertSemantics('accounts/fireworks/models/glm-5', 'fireworks-ai', { identity_id: 'zai/glm-5' });
});

test('glm-5.3-flash is its own identity, distinct from glm-5.3 (tier, not variant)', () => {
  const flash = parseModelId('glm-5.3-flash', { providerType: 'zai' });
  const plain = parseModelId('glm-5.3', { providerType: 'zai' });
  assert.equal(flash.identity.id, 'zai/glm-5.3-flash');
  assert.equal(plain.identity.id, 'zai/glm-5.3');
  assert.notEqual(flash.identity.id, plain.identity.id);
  assert.equal(flash.variant, '');
});

test('glm-5-3-flash (modal) is its own identity, distinct from glm-5-3 (modal)', () => {
  const flash = parseModelId('glm-5-3-flash', { providerType: 'modal' });
  const plain = parseModelId('glm-5-3', { providerType: 'modal' });
  assert.equal(flash.identity.id, 'zai/glm-5.3-flash');
  assert.equal(plain.identity.id, 'zai/glm-5.3');
  assert.notEqual(flash.identity.id, plain.identity.id);
});

test('all five Claude Sonnet 4.5 spellings converge on one identity with revision 20250929', () => {
  const expectedId = 'anthropic/claude-sonnet-4.5';
  const cases = [
    ['claude-sonnet-4-5-20250929', 'anthropic'],
    ['claude-sonnet-4-5-20250929', 'bedrock'], // bare id on bedrock -- no dot prefix, falls through to plain-name
    ['anthropic.claude-sonnet-4-5-20250929-v1:0', 'bedrock'],
    ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'bedrock'],
    ['claude-sonnet-4-5@20250929', 'vertex-ai'],
    ['anthropic.claude-sonnet-4-5@20250929', 'vertex-ai'],
  ];
  for (const [id, providerType] of cases) {
    const p = parseModelId(id, { providerType });
    assert.equal(p.identity.id, expectedId, `${id} (${providerType}) -> ${p.identity.id}, expected ${expectedId}`);
    assert.equal(p.revision, '20250929', `${id} (${providerType}) -> revision ${p.revision}, expected 20250929`);
  }
});

test('region and packaging land on the map row, not the identity, for the bedrock spellings', () => {
  const noRegion = parseModelId('anthropic.claude-sonnet-4-5-20250929-v1:0', { providerType: 'bedrock' });
  assert.equal(noRegion.region, '');
  assert.equal(noRegion.packaging, 'v1:0');

  const withRegion = parseModelId('us.anthropic.claude-sonnet-4-5-20250929-v1:0', { providerType: 'bedrock' });
  assert.equal(withRegion.region, 'us');
  assert.equal(withRegion.packaging, 'v1:0');
  assert.equal(withRegion.identity.id, noRegion.identity.id, 'region must not affect identity');
});

test('claude-opus-4-8 -> revision "claude-opus-4-8" (dateless >=4.6 snapshot rule)', () => {
  assertSemantics('claude-opus-4-8', 'anthropic', {
    identity_id: 'anthropic/claude-opus-4.8',
    revision: 'claude-opus-4-8',
  });
});

test('fused trailing 4-digit -MMDD/-YYMM is revision for the four documented makers', () => {
  assertSemantics('gpt-4-0613', 'openai', { identity_id: 'openai/gpt-4', revision: '0613' });
  assertSemantics('gemini-1.5-pro-preview-0409', 'google', {
    identity_id: 'google/gemini-1.5-pro-preview',
    revision: '0409',
  });
  assertSemantics('mistral-large-2407', 'fireworks-ai', {
    identity_id: 'mistral/mistral-large',
    revision: '2407',
  });
  assertSemantics('ministral-3-8b-instruct-2512', 'fireworks-ai', {
    identity_id: 'mistral/ministral-3-8b-instruct',
    revision: '2512',
  });
  // The pre-fix grammar duplicated the tier token here
  // ('moonshot/kimi-k2-instruct-instruct') because classifyName's
  // no-version reset re-dumped the whole token list into family on top of
  // the tier it had already classified. The id (maker/ then the name's tokens
  // in raw order) yields the tier exactly once.
  assertSemantics('kimi-k2-instruct-0905', 'fireworks-ai', {
    identity_id: 'moonshot/kimi-k2-instruct',
    revision: '0905',
  });
});

test('tier tokens are never duplicated when no version token is present', () => {
  assertSemantics('gpt-4o-mini', 'openai', { identity_id: 'openai/gpt-4o-mini' });
  assertSemantics('deepseek-chat', 'deepseek', { identity_id: 'deepseek/deepseek-chat' });
  assertSemantics('llama3-8b-instruct', 'fireworks-ai', { identity_id: 'meta/llama3-8b-instruct' });
  assertSemantics('amazon.nova-lite-v1:0', 'bedrock', { identity_id: 'amazon/nova-lite', packaging: 'v1:0' });
  assertSemantics('gemini-exp', 'google', { identity_id: 'google/gemini-exp' });
});

test('-latest and :latest resolve to the dateless identity as an alias', () => {
  const sonnetLatest = parseModelId('claude-3-5-sonnet-latest', { providerType: 'anthropic' });
  const sonnetDated = parseModelId('claude-3-5-sonnet-20241022', { providerType: 'anthropic' });
  assert.equal(sonnetLatest.kind, 'alias');
  assert.equal(sonnetLatest.revision, '');
  assert.equal(sonnetLatest.identity.id, sonnetDated.identity.id);
  assert.equal(sonnetLatest.aliasOf, sonnetLatest.identity.id);

  const ollamaLatest = parseModelId('gemma4:latest', { providerType: 'ollama' });
  assert.equal(ollamaLatest.kind, 'alias');
  // Ollama is a host, never a maker -- gemma4 resolves to its family's maker.
  assert.equal(ollamaLatest.identity.id, 'google/gemma4');
});

test('fused 4-digit tail stays in family/version for a non-listed maker or an invalid calendar token', () => {
  assertSemantics('qwen3-235b-a22b-2507', 'fireworks-ai', {
    identity_id: 'alibaba/qwen3-235b-a22b-2507',
    revision: '',
  });
  assertSemantics('llama3-70b-8192', 'fireworks-ai', {
    identity_id: 'meta/llama3-70b-8192',
    revision: '',
  });
  assertSemantics('gpt-4-1310', 'openai', {
    identity_id: 'openai/gpt-4-1310',
    revision: '',
  });
});

// -- Identity follow-ups (makers as data; a host is never a maker) --------

const fs = require('node:fs');
const path = require('node:path');
const { makerAlias, normalizeMakerHint } = require('../llm/model-id-grammar');
const { loadMakers } = require('../llm/model-makers');

test('the grammar source names no maker slug outside comments and provider-type lists', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'llm', 'model-id-grammar.js'), 'utf8');
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/(^|\s)\/\/.*$/, ''))
    .filter((line) => !/^\s*(types|name):/.test(line)) // connector type / grammar row names are not makers
    .join('\n');
  const slugs = [...loadMakers().slugs];
  const hits = [];
  for (const slug of slugs) {
    if (new RegExp(`['"\`]${slug}['"\`]`).test(code)) hits.push(slug);
  }
  assert.deepEqual(hits, [], `maker slug literal(s) in grammar source: ${hits.join(', ')}`);
});

test('Vertex -maas names the whole text before -maas', () => {
  const cases = [
    ['glm-4.7-maas', 'zai', 'zai/glm-4.7'],
    ['llama-3.3-70b-instruct-maas', 'meta', 'meta/llama-3.3-70b-instruct'],
    ['deepseek-v3.1-maas', 'deepseek', 'deepseek/deepseek-v3.1'],
  ];
  for (const [id, maker, identityId] of cases) {
    const p = parseModelId(id, { providerType: 'vertex-ai' });
    assert.equal(p.identity.maker, maker, id);
    assert.equal(p.identity.id, identityId, id);
    assert.equal(p.packaging, 'maas');
  }
  // A KNOWN dot prefix is still split off.
  const known = parseModelId('meta.llama-3.3-70b-instruct-maas', { providerType: 'vertex-ai' });
  assert.equal(known.identity.maker, 'meta');
});

test('x-ai/grok-4 on openrouter is xai/grok-4', () => {
  assert.equal(parseModelId('x-ai/grok-4', { providerType: 'openrouter' }).identity.id, 'xai/grok-4');
});

test('Modal agrees with the direct grammar and stays at or below 0.6', () => {
  const kimiModal = parseModelId('kimi-k3', { providerType: 'modal' });
  const kimiDirect = parseModelId('kimi-k3', { providerType: 'moonshot' });
  assert.equal(kimiModal.identity.id, kimiDirect.identity.id);
  assert.equal(kimiModal.identity.id, 'moonshot/kimi-k3');
  const glmModal = parseModelId('glm-5.2', { providerType: 'modal' });
  assert.equal(glmModal.identity.id, parseModelId('glm-5.2', { providerType: 'zai' }).identity.id);
  const prefixed = parseModelId('acme-team-Kimi-k2.6', { providerType: 'modal' });
  assert.equal(prefixed.identity.id, parseModelId('kimi-k2.6', { providerType: 'moonshot' }).identity.id);
  assert.match(prefixed.identity.id, /k2\.6/, 'the k2.6 version is kept');
  for (const p of [kimiModal, glmModal, prefixed]) assert.ok(p.confidence <= 0.6, `${p.identity.id} confidence ${p.confidence}`);
});

test('on ollama a host is never the maker', () => {
  const known = parseModelId('gemma4:e4b', { providerType: 'ollama' });
  assert.equal(known.identity.maker, 'google');
  assert.equal(known.confidence, 0.95);
  const unknown = parseModelId('codegeex4', { providerType: 'ollama' });
  assert.equal(unknown.identity.maker, null);
  assert.equal(unknown.confidence, 0.8);
  assert.equal(unknown.grammar, 'ollama');
  // An owner/model id: a known owner is the maker, an unknown owner is dropped and capped.
  assert.equal(parseModelId('mistralai/mistral-7b:latest', { providerType: 'ollama' }).identity.maker, 'mistral');
  const unknownOwner = parseModelId('someone/codegeex4:q4', { providerType: 'ollama' });
  assert.equal(unknownOwner.identity.id, 'unknown/codegeex4');
  assert.ok(unknownOwner.confidence <= 0.8);
});

test('series tokens outrank family prefixes; short families match at a token boundary', () => {
  assert.equal(parseModelId('yi-34b-200k-capybara', { providerType: 'fireworks-ai' }).identity.maker, 'nous');
  assert.equal(parseModelId('hermes-2-pro-mistral-7b', { providerType: 'fireworks-ai' }).identity.maker, 'nous');
  assert.equal(parseModelId('phi-3-vision-128k-instruct', { providerType: 'fireworks-ai' }).identity.maker, 'microsoft');
  assert.equal(parseModelId('phi4:latest', { providerType: 'ollama' }).identity.maker, 'microsoft');
  assert.equal(parseModelId('yi-large', { providerType: 'fireworks-ai' }).identity.maker, '01-ai');
  // 'yield-x' / 'phillip-x' must not become 01-ai / microsoft.
  assert.equal(parseModelId('yield-x', { providerType: 'fireworks-ai' }).identity.maker, null);
  assert.equal(parseModelId('phillip-x', { providerType: 'fireworks-ai' }).identity.maker, null);
});

test('normalizeMakerHint maps each live spelling pair to one slug in the makers file', () => {
  const slugs = loadMakers().slugs;
  const pairs = [
    ['nous-research', 'nous'],
    ['Nous Research', 'nous'],
    ['black-forest-labs', 'black-forest'],
    ['Black Forest Labs', 'bfl'],
    ['stability-ai', 'stability'],
    ['playground-ai', 'playground'],
    ['fireworks-ai', 'fireworks'],
    ['01ai', '01.ai'],
    ['01.AI', 'zero-one-ai'],
    ['x-ai', 'xai'],
  ];
  for (const [a, b] of pairs) {
    const slug = normalizeMakerHint(a);
    assert.equal(normalizeMakerHint(b), slug, `${a} / ${b}`);
    assert.ok(slugs.has(slug), `${a} -> ${slug} is not a makers-file slug`);
  }
  // Unknown makers keep the stripped key (>= 3 chars) and empties are null.
  assert.equal(normalizeMakerHint('Acme Labs'), 'acme');
  assert.equal(normalizeMakerHint('unknown'), null);
});

test('codegemma and codellama resolve on ollama without a model call', () => {
  const g = parseModelId('codegemma', { providerType: 'ollama' });
  assert.equal(g.identity.maker, 'google');
  assert.equal(g.confidence, 0.95);
  const l = parseModelId('codellama:7b', { providerType: 'ollama' });
  assert.equal(l.identity.maker, 'meta');
  assert.equal(l.confidence, 0.95);
});

test('an unknown org segment names no maker and caps the row at 0.8', () => {
  assert.equal(makerAlias('unknownlab'), null);
  const p = parseModelId('unknownlab/zorb-1.13', { providerType: 'openrouter' });
  assert.equal(p.identity.maker, null);
  assert.ok(p.confidence <= 0.8);
  const bedrock = parseModelId('acmecorp.model-x-v1:0', { providerType: 'bedrock' });
  assert.equal(bedrock.identity.maker, null);
  assert.ok(bedrock.confidence <= 0.8);
  // A known family under an unknown org keeps its family maker but is still capped.
  const gte = parseModelId('thenlper/gte-large', { providerType: 'fireworks-ai' });
  assert.equal(gte.identity.maker, 'alibaba');
  assert.ok(gte.confidence <= 0.8);
  // The host's own Fireworks account is not an unknown org.
  const host = parseModelId('accounts/fireworks/models/llama4-scout-instruct-basic', { providerType: 'fireworks-ai' });
  assert.equal(host.identity.maker, 'meta');
  assert.equal(host.confidence, 0.95);
});

// -- Identity follow-ups (raw-order ids, mid-name snapshot date) ----

test('identity ids keep the raw token order', () => {
  assertSemantics('gpt-4-0125-preview', 'openai', { identity_id: 'openai/gpt-4-preview', revision: '0125' });
  assertSemantics('gpt-3.5-turbo-16k', 'openai', { identity_id: 'openai/gpt-3.5-turbo-16k' });
  assertSemantics('claude-3-5-haiku-20241022', 'anthropic', { identity_id: 'anthropic/claude-haiku-3.5', revision: '20241022' });
  assertSemantics('accounts/fireworks/models/phi-3-vision-128k-instruct', 'fireworks-ai', { identity_id: 'microsoft/phi-3-vision-128k-instruct' });
  assertSemantics('llama-3.3-70b-instruct', 'fireworks-ai', { identity_id: 'meta/llama-3.3-70b-instruct' });
  // The fields are not reordered with the id.
  const p = parseModelId('phi-3-vision-128k-instruct', { providerType: 'fireworks-ai' });
  assert.deepEqual(
    [p.identity.family, p.identity.version, p.identity.tier, p.orderedTokens],
    ['phi-128k', '3', 'vision-instruct', ['phi', '3', 'vision', '128k', 'instruct']],
  );
  assert.equal(p.identity.id, `microsoft/${p.orderedTokens.join('-')}`);
});

test('a mid-name fused MMDD before a tier word is the revision for a fused_date_snapshots maker, whichever maker', () => {
  assertSemantics('gpt-4-1106-preview', 'openai', { identity_id: 'openai/gpt-4-preview', revision: '1106' });
  assertSemantics('gpt-4-1106-vision-preview', 'openai', { identity_id: 'openai/gpt-4-vision-preview', revision: '1106' });
  assertSemantics('gpt-4-vision-preview', 'openai', { identity_id: 'openai/gpt-4-vision-preview' });
  // Not only openai: mistral carries the trait too.
  assertSemantics('ministral-3-0125-instruct', 'fireworks-ai', { identity_id: 'mistral/ministral-3-instruct', revision: '0125' });
  // No version token before it: not a date.
  assertSemantics('mistral-large-0125-instruct', 'fireworks-ai', { identity_id: 'mistral/mistral-large-0125-instruct' });
  // A maker without the trait keeps the token; a size or context number is never a date.
  assertSemantics('qwen3-0125-instruct', 'fireworks-ai', { identity_id: 'alibaba/qwen3-0125-instruct' });
  assertSemantics('gpt-4-1024-preview', 'openai', { identity_id: 'openai/gpt-4-preview', revision: '1024' }); // Oct 24 before a tier word: a snapshot
  assertSemantics('gemini-embedding-1024-dim', 'google', { identity_id: 'google/gemini-embedding-1024-dim' }); // not followed by a tier word
  assertSemantics('gpt-4-1310-preview', 'openai', { identity_id: 'openai/gpt-4-1310-preview' }); // MM=13 is no month
  assertSemantics('gpt-4-0125-8192', 'openai', { identity_id: 'openai/gpt-4-0125-8192' }); // no tier word after it, and not trailing MMDD-valid (8192)
});

test('line_word_before_version gives one model one identity across the two Anthropic spellings', () => {
  const id = (raw, providerType = 'anthropic') => parseModelId(raw, { providerType }).identity.id;
  assert.equal(id('claude-3-5-haiku'), 'anthropic/claude-haiku-3.5');
  assert.equal(id('claude-3-7-sonnet@20250219', 'vertex-ai'), 'anthropic/claude-sonnet-3.7');
  assert.equal(id('claude-4-opus-20250514'), 'anthropic/claude-opus-4');
  assert.equal(id('claude-4-opus-20250514'), id('claude-opus-4-20250514'));
  assert.equal(id('claude-4-sonnet-20250514'), id('claude-sonnet-4'));
  // Not swapped: the version is not next to the family word, or a digit/size follows it.
  assert.equal(id('claude-instant-1.2'), 'anthropic/claude-instant-1.2');
  assert.equal(id('claude-2.1'), 'anthropic/claude-2.1');
  assert.equal(id('claude-1-100k'), 'anthropic/claude-1-100k');
  assert.equal(id('claude-opus-4-5'), 'anthropic/claude-opus-4.5');
  // The trait belongs to the maker: another maker keeps raw order.
  assert.equal(id('gpt-4-turbo', 'openai'), 'openai/gpt-4-turbo');
  // Phrases: both word orders give the same exact id.
  assert.equal(parsePhrase('claude 3.5 haiku').identity.id, 'anthropic/claude-haiku-3.5');
  assert.equal(parsePhrase('claude haiku 3.5').identity.id, 'anthropic/claude-haiku-3.5');
});

test('a Bedrock context-window suffix is packaging; the id has the identity of the id without it', () => {
  assertSemantics('meta.llama3-1-8b-instruct-v1:0:128k', 'bedrock', { identity_id: 'meta/llama3-1-8b-instruct', packaging: 'v1:0:128k' });
  assertSemantics('meta.llama3-1-8b-instruct-v1:0', 'bedrock', { identity_id: 'meta/llama3-1-8b-instruct', packaging: 'v1:0' });
  // Other makers and the other suffix forms found on the live registry (128k, 512, 8k).
  assertSemantics('cohere.embed-english-v3:0:512', 'bedrock', { identity_id: 'cohere/embed-english', packaging: 'v3:0:512' });
  assertSemantics('amazon.titan-embed-text-v1:2:8k', 'bedrock', { identity_id: 'amazon/titan-embed-text', packaging: 'v1:2:8k' });
  assertSemantics('meta.llama3-3-70b-instruct-v1:0:128k', 'bedrock', { identity_id: 'meta/llama3-3-70b-instruct', packaging: 'v1:0:128k' });
  // A region prefix and a date still parse around it.
  assertSemantics('us.anthropic.claude-3-sonnet-20240229-v1:0:200k', 'bedrock', {
    identity_id: 'anthropic/claude-sonnet-3', region: 'us', revision: '20240229', packaging: 'v1:0:200k',
  });
  for (const suffix of ['128k', '512', '8k', '200k', 'mm']) {
    const withSuffix = parseModelId(`meta.llama3-1-8b-instruct-v1:0:${suffix}`, { providerType: 'bedrock' });
    assert.equal(withSuffix.identity.id, 'meta/llama3-1-8b-instruct', suffix);
  }
});

test('a Vertex alias@target whose target is a model name has the identity of the target, kind alias', () => {
  const cases = [
    ['llama3-3@llama-3.3-70b-instruct', 'meta/llama-3.3-70b-instruct'],
    ['llama3-2@llama-3.2-1b-instruct', 'meta/llama-3.2-1b-instruct'],
    ['llama3_1@llama-3.1-8b-instruct', 'meta/llama-3.1-8b-instruct'],
    ['llama4@llama-4-scout-17b-16e-instruct', 'meta/llama-4-scout-17b-16e-instruct'],
    ['qwen3@qwen3-32b', 'alibaba/qwen3-32b'],
  ];
  for (const [raw, identityId] of cases) {
    const p = parseModelId(raw, { providerType: 'vertex-ai' });
    assert.equal(p.identity.id, identityId, raw);
    assert.equal(p.kind, 'alias', raw);
    assert.equal(p.revision, '', raw);
  }
  // The same model spelled by its target on another connector shares the identity.
  assert.equal(parseModelId('llama3-3@llama-3.3-70b-instruct', { providerType: 'vertex-ai' }).identity.id,
    parseModelId('meta.llama-3.3-70b-instruct', { providerType: 'vertex-ai' }).identity.id);
  // Not model names: a version number, default and latest keep the alias word's identity.
  assertSemantics('imagegeneration@002', 'vertex-ai', { identity_id: 'unknown/imagegeneration' });
  assert.equal(parseModelId('imagegeneration@002', { providerType: 'vertex-ai' }).kind, 'alias');
  assert.equal(parseModelId('llama3-3@latest', { providerType: 'vertex-ai' }).identity.id, parseModelId('llama3-3', { providerType: 'vertex-ai' }).identity.id);
  assert.equal(parseModelId('llama3-3@default', { providerType: 'vertex-ai' }).kind, 'alias');
  // A dated target is unchanged.
  assertSemantics('claude-sonnet-4-5@20250929', 'vertex-ai', { identity_id: 'anthropic/claude-sonnet-4.5', revision: '20250929' });
});
