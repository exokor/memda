'use strict';

const test = require('node:test');
const { describe } = test;
const assert = require('node:assert/strict');

const { loadMakers, normalizeKey } = require('../llm/model-makers');
const fs = require('node:fs');
const path = require('node:path');
const { parseModelId, parsePhrase, isDate, pToDot, makerAlias, normalizeMakerHint } = require('../llm/model-id-grammar');

test('bedrock grammar: region.maker.name-date-vN:M', () => {
  const p = parseModelId('us.anthropic.claude-sonnet-4-5-20250929-v1:0', { providerType: 'bedrock' });
  assert.equal(p.grammar, 'bedrock');
  assert.equal(p.identity.id, 'anthropic/claude-sonnet-4.5');
  assert.equal(p.revision, '20250929');
  assert.equal(p.region, 'us');
  assert.equal(p.packaging, 'v1:0');
  assert.equal(p.confidence, 1);
});

test('bedrock grammar: dateless id', () => {
  const p = parseModelId('meta.llama-3-1-70b-instruct-v1:0', { providerType: 'bedrock' });
  assert.equal(p.grammar, 'bedrock');
  assert.equal(p.identity.maker, 'meta');
  assert.equal(p.revision, '');
});

test('vertex grammar: @date suffix, packaging vN', () => {
  const p = parseModelId('claude-sonnet-4-5-v2@20250929', { providerType: 'vertex-ai' });
  assert.equal(p.grammar, 'vertex');
  assert.equal(p.revision, '20250929');
  assert.equal(p.packaging, 'v2');
});

test('vertex grammar: @latest becomes an alias', () => {
  const p = parseModelId('claude-sonnet-4-5@latest', { providerType: 'vertex-ai' });
  assert.equal(p.grammar, 'vertex');
  assert.equal(p.kind, 'alias');
});

test('vertex-maas grammar', () => {
  const p = parseModelId('glm-5-maas', { providerType: 'vertex-ai' });
  assert.equal(p.grammar, 'vertex-maas');
  assert.equal(p.packaging, 'maas');
  assert.equal(p.identity.id, 'zai/glm-5');
});

test('fireworks grammar: accounts/x/models/y, p->dot, size token', () => {
  const p1 = parseModelId('accounts/fireworks/models/glm-5', { providerType: 'fireworks-ai' });
  assert.equal(p1.grammar, 'fireworks');
  assert.equal(p1.identity.id, 'zai/glm-5');

  const p2 = parseModelId('accounts/fireworks/models/llama-v3p1-0p6b-instruct', { providerType: 'fireworks-ai' });
  assert.equal(p2.grammar, 'fireworks');
  assert.match(p2.identity.family, /0\.6b/);
});

test('openrouter grammar: owner/name and :free vs :nitro', () => {
  const free = parseModelId('mistralai/mixtral-8x7b:free', { providerType: 'openrouter' });
  assert.equal(free.grammar, 'openrouter');
  assert.equal(free.identity.maker, 'mistral');
  assert.equal(free.variant, 'free');

  const nitro = parseModelId('mistralai/mixtral-8x7b:nitro', { providerType: 'openrouter' });
  assert.equal(nitro.variant, 'nitro');
});

test('ollama grammar: name:tag with quantisation', () => {
  const p = parseModelId('llama3.1:70b-instruct-q4_K_M', { providerType: 'ollama' });
  assert.equal(p.grammar, 'ollama');
  assert.match(p.packaging, /^tag:/);
});

test('openai grammar strips trailing date', () => {
  const p = parseModelId('gpt-5.6-terra-2026-01-15', { providerType: 'openai' });
  assert.equal(p.grammar, 'openai');
  assert.equal(p.revision, '2026-01-15');
  assert.equal(p.identity.maker, 'openai');
});

test('anthropic grammar: dateless >=4.6 sets revision=raw id', () => {
  const p = parseModelId('claude-opus-4-8', { providerType: 'anthropic' });
  assert.equal(p.grammar, 'anthropic');
  assert.equal(p.revision, 'claude-opus-4-8');
});

test('zai grammar: p -> dot, tier stays in identity', () => {
  const p = parseModelId('glm-5.3-flash', { providerType: 'zai' });
  assert.equal(p.identity.id, 'zai/glm-5.3-flash');
  assert.equal(p.identity.tier, 'flash');
});

test('modal-freeform: variant extraction, confidence pinned at 0.6', () => {
  const p = parseModelId('glm5p2-nvfp4-eval', { providerType: 'modal' });
  assert.equal(p.grammar, 'modal-freeform');
  assert.equal(p.confidence, 0.6);
  assert.equal(p.identity.id, 'zai/glm-5.2');
  assert.equal(p.variant, 'nvfp4');
});

test('modal-freeform: opaque id gets a singleton, confidence never exceeds 0.6', () => {
  const p = parseModelId('widget-42-dedicated-v3', { providerType: 'modal' });
  assert.equal(p.grammar, 'modal-freeform');
  assert.ok(p.confidence <= 0.6);
  assert.ok(p.identity.id);
});

test('generic fallback: unknown provider type, confidence 0.5 (or *0.8 without maker)', () => {
  const p = parseModelId('some-weird-id-9', { providerType: 'totally-unknown' });
  assert.equal(p.grammar, 'generic');
  assert.ok(p.confidence <= 0.5);
});

test('a FAMILY_MAKERS hit on a known family token is 0.95, not the old x0.8', () => {
  // fireworks/vertex-maas ids carry no owner segment, so maker is inferred
  // purely from the family word -- deterministic on a known token, so 0.95.
  const fireworks = parseModelId('accounts/fireworks/models/llama-3.1-8b', { providerType: 'fireworks-ai' });
  assert.equal(fireworks.identity.maker, 'meta');
  assert.equal(fireworks.confidence, 0.95);

  const vertexMaas = parseModelId('glm-5-maas', { providerType: 'vertex-ai' });
  assert.equal(vertexMaas.identity.maker, 'zai');
  assert.equal(vertexMaas.confidence, 0.95);
});

test('the x0.8 penalty still applies when maker stays null', () => {
  const p = parseModelId('totally-unrecognisable-9000', { providerType: 'fireworks-ai' });
  assert.equal(p.identity.maker, null);
  assert.equal(p.confidence, 0.8);
});

test('plain-name grammar catches a bare id on a gateway type instead of falling to generic', () => {
  // No vendor prefix, no @date, no -maas, no accounts/.../models/ path --
  // previously fell all the way to generic (0.4/0.5); now caught by
  // plain-name at base confidence 1.0, then FAMILY_MAKERS-discounted to
  // 0.95 for a recognised family token.
  const bareOnBedrock = parseModelId('claude-haiku-4-5-20251001', { providerType: 'bedrock' });
  assert.equal(bareOnBedrock.grammar, 'plain-name');
  assert.equal(bareOnBedrock.identity.maker, 'anthropic');
  assert.equal(bareOnBedrock.confidence, 0.95);

  const bareOnFireworks = parseModelId('llama-v3p1-8b-instruct', { providerType: 'fireworks-ai' });
  assert.equal(bareOnFireworks.grammar, 'plain-name');
  assert.equal(bareOnFireworks.identity.maker, 'meta');

  const bareOnVertex = parseModelId('claude-sonnet-4-5-preview', { providerType: 'vertex-ai' });
  assert.equal(bareOnVertex.grammar, 'plain-name');
  assert.equal(bareOnVertex.identity.maker, 'anthropic');
});

test('plain-name never fires on an id that still has a slash, @, or -maas suffix', () => {
  // Those are still owned by their own shaped grammars (openrouter,
  // vertex/vertex-maas, fireworks) or, failing all of those, generic.
  assert.equal(parseModelId('mistralai/mixtral-8x7b', { providerType: 'openrouter' }).grammar, 'openrouter');
  assert.equal(parseModelId('claude-sonnet-4-5@20250929', { providerType: 'vertex-ai' }).grammar, 'vertex');
  assert.equal(parseModelId('glm-5-maas', { providerType: 'vertex-ai' }).grammar, 'vertex-maas');
  assert.equal(parseModelId('accounts/fireworks/models/glm-5', { providerType: 'fireworks-ai' }).grammar, 'fireworks');
  assert.equal(parseModelId('~typesafe/jev-latest', { providerType: 'openrouter' }).grammar, 'generic');
});

test('typesafe/jev-latest and typesafe/jev-1.13 resolve to maker typesafe, family jev', () => {
  for (const [id, type] of [['typesafe/jev-latest', 'openrouter'], ['typesafe/jev-1.13', 'openrouter'], ['jev-latest', 'typesafe'], ['jev-1.13', 'typesafe']]) {
    const p = parseModelId(id, { providerType: type });
    assert.equal(p.identity.maker, 'typesafe', id);
    assert.equal(p.identity.family, 'jev', id);
  }
});

test('Modal stays at <=0.6 even with the plain-name/0.95 amendments in place', () => {
  const p = parseModelId('glm5p2-nvfp4-eval', { providerType: 'modal' });
  assert.equal(p.grammar, 'modal-freeform');
  assert.equal(p.confidence, 0.6);
});

test('parsePhrase: spaces, dots, case, fused p-form', () => {
  assert.equal(parsePhrase('glm 5.2').identity.id, 'zai/glm-5.2');
  assert.equal(parsePhrase('GLM-5.2').identity.id, 'zai/glm-5.2');
  assert.equal(parsePhrase('glm5p2').identity.id, 'zai/glm-5.2');
});

test('parsePhrase: variant token and trailing " on <route>"', () => {
  const withVariant = parsePhrase('glm 5.2 fp8');
  assert.equal(withVariant.variant, 'fp8');

  const withRoute = parsePhrase('glm 5.2 on portkey-int-example-modal');
  assert.equal(withRoute.route, 'portkey-int-example-modal');
  assert.equal(withRoute.identity.id, 'zai/glm-5.2');
});

test('parsePhrase: bare family name (sonnet, qwen) still parses without crashing', () => {
  assert.equal(parsePhrase('qwen').identity.maker, 'alibaba');
  assert.doesNotThrow(() => parsePhrase('sonnet'));
});

test('helpers: isDate recognises the six observed forms', () => {
  assert.ok(isDate('20250929'));
  assert.ok(isDate('2025-09-29'));
  assert.ok(isDate('2025_09_29'));
  assert.ok(isDate('09-29-2025'));
  assert.ok(isDate('2025.09.29'));
  assert.ok(isDate('250929'));
  assert.ok(!isDate('not-a-date'));
});

test('helpers: pToDot only folds digit-p-digit', () => {
  assert.equal(pToDot('glm-5p2'), 'glm-5.2');
  assert.equal(pToDot('help-page'), 'help-page');
});

test('helpers: makerAlias normalises connector-namespace owner tokens', () => {
  assert.equal(makerAlias('mistralai'), 'mistral');
  assert.equal(makerAlias('deepseek-ai'), 'deepseek');
  assert.equal(makerAlias('Anthropic'), 'anthropic');
  // An unknown token is null, never passed through as a maker.
  assert.equal(makerAlias('thenlper'), null);
  assert.equal(makerAlias('ollama'), null);
  assert.equal(makerAlias(''), null);
});

test('never throws on empty, huge, or unicode input', () => {
  assert.doesNotThrow(() => parseModelId('', { providerType: 'openai' }));
  assert.doesNotThrow(() => parseModelId('x'.repeat(1024), { providerType: 'modal' }));
  assert.doesNotThrow(() => parseModelId('模型-5.2-\u{1F600}', { providerType: 'zai' }));
  assert.doesNotThrow(() => parsePhrase(''));
  assert.doesNotThrow(() => parsePhrase(undefined));
});

test('date-token extraction lives in the shared second stage', () => {
  // A bare (no dot-prefix) bedrock id falls through to 'plain-name', which
  // never itself strips a date -- the shared stage must still pull the
  // trailing date into revision, not leave it fused into family, so this
  // gets the SAME identity as every other Sonnet-4.5 spelling.
  const bareOnBedrock = parseModelId('claude-sonnet-4-5-20250929', { providerType: 'bedrock' });
  assert.equal(bareOnBedrock.grammar, 'plain-name');
  assert.equal(bareOnBedrock.identity.id, 'anthropic/claude-sonnet-4.5');
  assert.equal(bareOnBedrock.identity.family, 'claude-sonnet');
  assert.equal(bareOnBedrock.revision, '20250929');

  const direct = parseModelId('claude-sonnet-4-5-20250929', { providerType: 'anthropic' });
  assert.equal(direct.identity.id, bareOnBedrock.identity.id);
  assert.equal(direct.revision, bareOnBedrock.revision);
});

test('all six trailing date shapes strip out of a plain-name id', () => {
  const cases = [
    ['gemini-2.5-pro-20250929', '20250929'], // -YYYYMMDD
    ['gemini-2.5-pro-2025-09-29', '2025-09-29'], // -YYYY-MM-DD
    ['gemini-2.5-pro-2025_09_29', '2025_09_29'], // -YYYY_MM_DD
    ['gemini-2.5-pro-09-2025', '09-2025'], // -MM-YYYY
    ['gemini-2.5-pro-09-29', '09-29'], // -MM-DD
    ['gemini-2.5-pro-250929', '250929'], // -YYMMDD
  ];
  for (const [id, expectedRevision] of cases) {
    const p = parseModelId(id, { providerType: 'vertex-ai' });
    assert.equal(p.revision, expectedRevision, `expected revision ${expectedRevision} for ${id}, got ${p.revision}`);
    assert.equal(p.identity.family, 'gemini', `date leaked into family for ${id}: ${p.identity.family}`);
  }
});

test('Modal keeps TIER_WORDS in identity, not just numeric/variant tokens', () => {
  const withTier = parseModelId('glm-5-3-flash', { providerType: 'modal' });
  const withoutTier = parseModelId('glm-5-3', { providerType: 'modal' });
  assert.equal(withTier.identity.tier, 'flash');
  assert.equal(withoutTier.identity.tier, '');
  assert.notEqual(withTier.identity.id, withoutTier.identity.id, 'glm-5.3-flash must be a different identity from glm-5.3');
  assert.equal(withTier.identity.id, 'zai/glm-5.3-flash');
  assert.equal(withoutTier.identity.id, 'zai/glm-5.3');
});

test('fused -MMDD/-YYMM trailing date is revision only for openai/google/mistral/moonshot', () => {
  const gptDate = parseModelId('gpt-4-0613', { providerType: 'openai' });
  assert.equal(gptDate.identity.family, 'gpt');
  assert.equal(gptDate.identity.version, '4');
  assert.equal(gptDate.revision, '0613');

  const geminiDate = parseModelId('gemini-1.5-pro-preview-0409', { providerType: 'google' });
  assert.equal(geminiDate.identity.family, 'gemini');
  assert.equal(geminiDate.revision, '0409');

  const mistralDate = parseModelId('mistral-large-2407', { providerType: 'fireworks-ai' });
  assert.equal(mistralDate.identity.maker, 'mistral');
  assert.equal(mistralDate.revision, '2407');

  const ministralDate = parseModelId('ministral-3-8b-instruct-2512', { providerType: 'fireworks-ai' });
  assert.equal(ministralDate.identity.maker, 'mistral');
  assert.equal(ministralDate.revision, '2512');

  const kimiDate = parseModelId('kimi-k2-instruct-0905', { providerType: 'fireworks-ai' });
  assert.equal(kimiDate.identity.maker, 'moonshot');
  assert.equal(kimiDate.revision, '0905');
});

test('fused 4-digit tail stays in family/version for non-listed makers and invalid calendar tokens', () => {
  const qwen = parseModelId('qwen3-235b-a22b-2507', { providerType: 'fireworks-ai' });
  assert.equal(qwen.identity.maker, 'alibaba');
  assert.equal(qwen.revision, '');
  assert.equal(qwen.identity.version, '2507');

  const llama = parseModelId('llama3-70b-8192', { providerType: 'fireworks-ai' });
  assert.equal(llama.identity.maker, 'meta');
  assert.equal(llama.revision, '');
  assert.equal(llama.identity.version, '8192');

  const invalidMonth = parseModelId('gpt-4-1310', { providerType: 'openai' });
  assert.equal(invalidMonth.identity.maker, 'openai');
  assert.equal(invalidMonth.revision, '', 'MM=13 is not a valid -MMDD/-YYMM token; must not be stripped');
  assert.equal(invalidMonth.identity.family, 'gpt-1310');
});

// -- parseModelId makerHint ---------------------------------------

test('makerHint: normalizeMakerHint: case/space/punctuation, grammar aliases, -ai suffix, empties', () => {
  assert.equal(normalizeMakerHint('Stability AI'), 'stability');
  assert.equal(normalizeMakerHint('stability-ai'), 'stability');
  assert.equal(normalizeMakerHint('stability'), 'stability');
  assert.equal(normalizeMakerHint('Meta-Llama'), 'meta');
  assert.equal(normalizeMakerHint('MistralAI'), 'mistral');
  assert.equal(normalizeMakerHint('Qwen'), 'alibaba');
  assert.equal(normalizeMakerHint('BigCode'), 'bigcode');
  for (const empty of [null, undefined, '', '  ', 'unknown', 'null']) assert.equal(normalizeMakerHint(empty), null);
});

test('makerHint: a hint fills a maker the grammar left null', () => {
  // 'starcoder' is a bigcode family in the makers file, so the hint test
  // uses a name no family or series token claims.
  const unhinted = parseModelId('accounts/fireworks/models/mythomax-l2-13b', { providerType: 'fireworks-ai' });
  assert.equal(unhinted.identity.id, 'unknown/mythomax-l2-13b');
  const hinted = parseModelId('accounts/fireworks/models/mythomax-l2-13b', { providerType: 'fireworks-ai', makerHint: 'BigCode' });
  assert.equal(hinted.identity.id, 'bigcode/mythomax-l2-13b');
  assert.equal(hinted.identity.maker, 'bigcode');
  assert.equal(hinted.identity.family, unhinted.identity.family);
  assert.equal(hinted.identity.version, unhinted.identity.version);
});

test('makerHint: spellings of one maker hint resolve to one identity', () => {
  const ids = ['Stability AI', 'stability-ai', 'stability'].map((makerHint) => (
    parseModelId('accounts/stability/models/stablelm-2-zephyr-2b', { providerType: 'fireworks-ai', makerHint }).identity.id));
  assert.equal(new Set(ids).size, 1);
});

test('makerHint: a hint never overrides a maker the grammar or the direct-connector rule chose', () => {
  assert.equal(parseModelId('glm-5.2', { providerType: 'zai', makerHint: 'acme' }).identity.maker, 'zai');
  assert.equal(parseModelId('claude-sonnet-4-5', { providerType: 'anthropic', makerHint: 'acme' }).identity.maker, 'anthropic');
  assert.equal(parseModelId('glm5p2-nvfp4-eval', { providerType: 'modal', makerHint: 'acme' }).identity.maker, 'zai');
});

test('makerHint: a null/empty/unknown hint is a no-op: output deep-equals the unhinted parse', () => {
  const cases = [['accounts/fireworks/models/mythomax-l2-13b', 'fireworks-ai'], ['gpt-4o-mini', 'openai'], ['widget-3-pro', 'modal'], ['llama3.2:3b', 'ollama']];
  for (const [id, providerType] of cases) {
    const base = parseModelId(id, { providerType });
    for (const makerHint of [undefined, null, '', 'unknown']) {
      assert.deepEqual(parseModelId(id, { providerType, makerHint }), base, `${id} hint=${makerHint}`);
    }
  }
});

test('makerHint: a leading <org>/ segment matching the hint is dropped', () => {
  const opts = { providerType: 'fireworks-ai' };
  assert.equal(parseModelId('nomic-ai/nomic-embed-text-v1', { ...opts, makerHint: 'nomic-ai' }).identity.id, 'nomic/nomic-embed-text-v1');
  assert.equal(parseModelId('nomic-ai/nomic-embed-text-v1.5', { ...opts, makerHint: 'Nomic AI' }).identity.id, 'nomic/nomic-embed-text-v1.5');
  // ('gte' is now an alibaba family, so the id itself uses a family-less name.)
  assert.equal(parseModelId('thenlper/bge-base', { ...opts, makerHint: 'thenlper' }).identity.id, 'thenlper/bge-base');
});

test('makerHint: the org split is uniform -- an org that does not match the hint is dropped too, the hint fills only a null maker', () => {
  const opts = { providerType: 'fireworks-ai' };
  // 'gte' is an alibaba family: the family wins, the hint never overrides it.
  assert.equal(parseModelId('thenlper/gte-large', { ...opts, makerHint: 'nomic-ai' }).identity.id, 'alibaba/gte-large');
  const hinted = parseModelId('thenlper/bge-base', { ...opts, makerHint: 'baai' });
  assert.equal(hinted.identity.id, 'baai/bge-base');
  assert.equal(parseModelId('thenlper/bge-base', opts).identity.id, 'unknown/bge-base');
});

test('makerHint: for ten golden ids with an org segment the name part is the same hinted (unknown maker) and unhinted', () => {
  const golden = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'model-identity.golden.json'), 'utf8'));
  const withOrg = golden.records.filter((r) => /^[^/]+\/[^/]+$/.test(r.model_id) && r.provider_type !== 'ollama').slice(0, 10);
  assert.equal(withOrg.length, 10);
  const namePart = (id) => id.slice(id.indexOf('/') + 1);
  for (const rec of withOrg) {
    const plain = parseModelId(rec.model_id, { providerType: rec.provider_type });
    const hinted = parseModelId(rec.model_id, { providerType: rec.provider_type, makerHint: 'zzz-unknown-maker' });
    assert.equal(namePart(hinted.identity.id), namePart(plain.identity.id), `${rec.provider_type}:${rec.model_id}`);
  }
});

test('makerHint: no hint -> output equals the unhinted parse; an unhinted org segment is split off', () => {
  const opts = { providerType: 'fireworks-ai' };
  for (const id of ['nomic-ai/nomic-embed-text-v1', 'thenlper/gte-base', 'thenlper/bge-base']) {
    assert.deepEqual(parseModelId(id, { ...opts, makerHint: null }), parseModelId(id, opts));
  }
  // A known org is the maker; an unknown org is dropped from the name (never
  // left inside the family) and the row is capped at 0.8.
  assert.equal(parseModelId('nomic-ai/nomic-embed-text-v1', opts).identity.id, 'nomic/nomic-embed-text-v1');
  assert.equal(parseModelId('thenlper/gte-base', opts).identity.id, 'alibaba/gte-base');
  const unknownOrg = parseModelId('thenlper/bge-base', opts);
  assert.equal(unknownOrg.identity.id, 'unknown/bge-base');
  assert.ok(unknownOrg.confidence <= 0.8);
});

describe('makers file validation', () => {
  const maker = (over) => ({ slug: 'acme', display: 'Acme', aliases: [], family_prefixes: [], series_tokens: [], direct_provider_types: [], ...over });
  const load = (...makers) => loadMakers({ doc: { version: 1, makers } });

  test('the shipped makers file loads and indexes slugs, aliases, prefixes and series tokens', () => {
    const m = loadMakers();
    assert.ok(m.slugs.has('nous') && m.slugs.has('xai') && m.slugs.has('black-forest-labs'));
    assert.equal(m.aliasIndex.get('x-ai'), 'xai');
    assert.equal(m.aliasIndex.get('nous-research'), 'nous');
    assert.equal(m.seriesIndex.get('capybara'), 'nous');
    assert.ok(m.familyPrefixes.some((f) => f.prefix === 'phi' && f.slug === 'microsoft'));
    assert.equal(m.directTypes.get('zai'), 'zai');
    for (const banned of ['ollama', 'x-ai', 'glm-4', 'llama-3', 'deepseek-v3']) assert.ok(!m.slugs.has(banned), banned);
    assert.ok(m.slugs.has('typesafe'));
    assert.equal(m.directTypes.get('typesafe'), 'typesafe');
  });

  test('a duplicate slug throws', () => {
    assert.throws(() => load(maker({}), maker({ display: 'Again' })), /duplicate slug 'acme'/);
  });

  test('an alias shared by two makers throws', () => {
    assert.throws(() => load(maker({ aliases: ['shared'] }), maker({ slug: 'other', aliases: ['shared'] })), /alias 'shared' is claimed by both/);
  });

  test('an alias, family prefix or series token belongs to one maker across all three kinds', () => {
    assert.throws(() => load(maker({ aliases: ['zed'] }), maker({ slug: 'other', family_prefixes: ['zed'] })), /claimed by both/);
    assert.throws(() => load(maker({ family_prefixes: ['zed'] }), maker({ slug: 'other', series_tokens: ['zed'] })), /claimed by both/);
    // The same maker may repeat a token across kinds ('hermes' is a prefix and a series token of nous).
    assert.doesNotThrow(() => load(maker({ family_prefixes: ['zed'], series_tokens: ['zed'], aliases: ['zed'] })));
  });

  test('an alias equal to another maker\'s slug throws', () => {
    assert.throws(() => load(maker({}), maker({ slug: 'other', aliases: ['acme'] })), /equals the slug of another maker/);
  });

  test('invalid slug, bad pattern, unknown trait and bad modal token throw', () => {
    assert.throws(() => load(maker({ slug: 'Bad Slug' })), /invalid slug/);
    assert.throws(() => load(maker({ family_patterns: ['(unclosed'] })), /does not compile/);
    assert.throws(() => load(maker({ traits: ['made_up'] })), /unknown trait/);
    assert.throws(() => load(maker({ family_prefixes: ['acme'], modal_search_tokens: ['other'] })), /modal search token/);
    assert.throws(() => loadMakers({ doc: { version: 1 } }), /must be/);
  });

  test('family_display: only the case of the key may change, one owner per word; the shipped file spells GLM, GPT and Phi', () => {
    assert.throws(() => load(maker({ family_display: { glm: 'ZAI-GLM' } })), /must be spelled 'glm' in another case/);
    assert.throws(() => load(maker({ family_display: { GLM: 'GLM' } })), /must be a lower-case word/);
    assert.throws(() => load(maker({ family_display: ['glm'] })), /must be an object/);
    assert.throws(() => load(maker({ family_display: { glm: 'GLM' } }), maker({ slug: 'other', family_display: { glm: 'Glm' } })), /defined twice/);
    assert.equal(load(maker({ family_display: { glm: 'GLM' } })).familyDisplay.get('glm'), 'GLM');
    const shipped = loadMakers().familyDisplay;
    assert.equal(shipped.get('glm'), 'GLM');
    assert.equal(shipped.get('gpt'), 'GPT');
    assert.equal(shipped.get('phi'), 'Phi');
  });

  test('family_patterns cover what a plain prefix cannot (the o-series)', () => {
    const m = load(maker({ slug: 'oa', family_patterns: ['^o\\d'] }));
    assert.ok(m.familyPatterns[0].re.test('o3-mini'));
    assert.ok(!m.familyPatterns[0].re.test('opus'));
  });

  test('normalizeKey lower-cases and kebab-cases', () => {
    assert.equal(normalizeKey(' Stability AI '), 'stability-ai');
    assert.equal(normalizeKey(null), '');
  });
});

test('no test, fixture or shipped skill template carries a real gateway slug (portkey-int- slugs must start with portkey-int-example-)', () => {
  const testsDir = __dirname;
  const files = fs.readdirSync(testsDir).filter((f) => f.endsWith('.js')).map((f) => path.join(testsDir, f));
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full); else files.push(full);
    }
  };
  walk(path.join(testsDir, 'fixtures'));
  // Skill templates ship in the published package, so they are scanned too.
  walk(path.join(testsDir, '..', 'skills', '_templates'));
  // Built from parts so this file does not match its own pattern.
  const personal = new RegExp('portkey' + '-int-(?!example-)[a-z0-9]');
  const offenders = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'latin1');
    text.split('\n').forEach((line, i) => {
      if (personal.test(line)) offenders.push(`${path.relative(testsDir, file)}:${i + 1}`);
    });
  }
  assert.deepEqual(offenders, []);
});
