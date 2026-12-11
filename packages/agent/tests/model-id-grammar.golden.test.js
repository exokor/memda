'use strict';

// Identity golden corpus. packages/agent/data/model-identity.golden.json
// was generated from the live registry's DISTINCT (provider_type, model_id)
// pairs via `bash tools/regen-golden.sh model-identity` (ids and connector
// types only -- never a key/header/CA column). This test re-parses
// every recorded id with the CURRENT grammar and asserts the parse still
// matches; it never talks to a database itself.
//
// Every one of the recorded ids parses to its recorded identity. The
// public corpus carries only the connector catalogs that publish a stable,
// public model id space; a provider type that only ever sees private
// free-form deployment names (whose spellings are not public data) is not
// part of it, so the corpus holds no `modal` rows.
// Coverage ratchet: rows_with_confidence_ge_0.9 / rows never decreases below
// the floor recorded in the golden file at generation time (a number, not a
// hardcoded constant -- "the number lives in the golden file, not in code").

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { parseModelId, displayNameForIdentity } = require('../llm/model-id-grammar');
const { loadMakers } = require('../llm/model-makers');
const { firstTokenOutOfOrder } = require('./helpers/ordered-tokens');

const GOLDEN_PATH = path.join(__dirname, '..', 'data', 'model-identity.golden.json');
const golden = JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8'));

test('golden corpus file has the expected shape and is non-trivial', () => {
  assert.ok(Array.isArray(golden.records));
  assert.ok(golden.records.length > 500, 'expected the live-scale census (~940+ distinct ids)');
  assert.ok(typeof golden.coverage_floor === 'number');
});

test('every golden record re-parses to the exact recorded fields', () => {
  const mismatches = [];
  for (const rec of golden.records) {
    const p = parseModelId(rec.model_id, { providerType: rec.provider_type });
    const actual = {
      identity_id: p.identity.id,
      maker: p.identity.maker,
      family: p.identity.family,
      version: p.identity.version,
      tier: p.identity.tier,
      variant: p.variant,
      revision: p.revision,
      grammar: p.grammar,
      confidence: p.confidence,
    };
    const expected = {
      identity_id: rec.identity_id,
      maker: rec.maker,
      family: rec.family,
      version: rec.version,
      tier: rec.tier,
      variant: rec.variant,
      revision: rec.revision,
      grammar: rec.grammar,
      confidence: rec.confidence,
    };
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      mismatches.push({ id: `${rec.provider_type}:${rec.model_id}`, expected, actual });
    }
  }
  if (mismatches.length) {
    console.error(`[model-id-grammar.golden] ${mismatches.length} mismatch(es), first 5:`, JSON.stringify(mismatches.slice(0, 5), null, 2));
  }
  assert.equal(mismatches.length, 0, `${mismatches.length} golden record(s) no longer match the grammar -- regen via bash tools/regen-golden.sh model-identity if this is an intended grammar change`);
});

test('the public corpus holds no Modal row', () => {
  const modalRecords = golden.records.filter((r) => r.provider_type === 'modal');
  assert.equal(modalRecords.length, 0, 'a Modal row is back in the public corpus -- provider-private deployment names must not be committed');
});

test('coverage ratchet: confidence >= 0.9 share never drops below the recorded floor', () => {
  const total = golden.records.length;
  const highConfidence = golden.records.filter((r) => r.confidence >= 0.9).length;
  const currentCoverage = total ? highConfidence / total : 0;
  assert.ok(
    currentCoverage >= golden.coverage_floor - 1e-9,
    `coverage dropped: ${currentCoverage.toFixed(4)} < recorded floor ${golden.coverage_floor.toFixed(4)}`,
  );
});

test('every non-null golden maker is a slug in the makers file; retired makers appear nowhere', () => {
  const slugs = loadMakers().slugs;
  const unknown = new Set();
  for (const rec of golden.records) {
    if (rec.maker != null && !slugs.has(rec.maker)) unknown.add(rec.maker);
  }
  assert.deepEqual([...unknown], [], `golden makers missing from packages/agent/data/model-makers.json: ${[...unknown].join(', ')}`);
  const retired = new Set(['ollama', 'x-ai', 'glm-4', 'llama-3', 'deepseek-v3']);
  const present = golden.records.filter((rec) => retired.has(rec.maker)).map((rec) => `${rec.provider_type}:${rec.model_id}`);
  assert.deepEqual(present, [], 'a host, an alias spelling or a mis-split prefix is a maker again');
});

test('no golden row has an ollama maker; ollama rows carry the family maker or a null at 0.8', () => {
  for (const rec of golden.records.filter((r) => r.provider_type === 'ollama')) {
    assert.notEqual(rec.maker, 'ollama', rec.model_id);
    if (rec.maker === null) assert.ok(rec.confidence <= 0.8, `${rec.model_id} confidence ${rec.confidence}`);
  }
});

// -- Identity follow-ups -------------------------------------------

test('for every golden row the identity tokens follow the raw id in raw order', () => {
  const bad = [];
  for (const rec of golden.records) {
    const p = parseModelId(rec.model_id, { providerType: rec.provider_type });
    assert.equal(p.identity.id, `${p.identity.maker || 'unknown'}/${p.orderedTokens.join('-')}`, `${rec.model_id}: id is the maker and the ordered tokens`);
    const lineWordSwap = !!p.identity.maker && loadMakers().hasTrait(p.identity.maker, 'line_word_before_version');
    const token = firstTokenOutOfOrder(rec.model_id, p.orderedTokens, { lineWordSwap });
    if (token !== null) bad.push(`${rec.provider_type}:${rec.model_id} -> ${p.identity.id} (token '${token}')`);
  }
  assert.deepEqual(bad, [], `${bad.length} golden row(s) whose identity id reorders the raw tokens`);
});

// Two identities with one maker and one token MULTISET differ only in order,
// which raw-order ids can no longer create for one spelling: they are twins a
// provider spelled differently. Each known twin pair is listed by its ids with
// the reason it stays split; an entry that no longer matches a twin FAILS, so
// the list cannot rot. The list is capped at 10. The public corpus has no
// such pair today, so the list is empty.
const TWIN_EXCEPTIONS = [];

test('no two identities share a maker and a token multiset, except the listed twins', () => {
  assert.ok(TWIN_EXCEPTIONS.length <= 10, 'the twin exception list is capped at 10 entries');
  const byKey = new Map();
  for (const rec of golden.records) {
    const slash = rec.identity_id.indexOf('/');
    const maker = rec.identity_id.slice(0, slash);
    const tokens = rec.identity_id.slice(slash + 1).split('-');
    const key = `${maker}|${[...tokens].sort().join(',')}`;
    const ids = byKey.get(key) || new Set();
    ids.add(rec.identity_id);
    byKey.set(key, ids);
  }
  const twins = [...byKey.values()].filter((ids) => ids.size > 1).map((ids) => [...ids].sort());
  const listed = new Set(TWIN_EXCEPTIONS.map((e) => JSON.stringify([...e.ids].sort())));
  const found = new Set(twins.map((ids) => JSON.stringify(ids)));
  const unlisted = [...found].filter((k) => !listed.has(k));
  const stale = [...listed].filter((k) => !found.has(k));
  assert.deepEqual(unlisted, [], 'identities that differ only in token order and are not in TWIN_EXCEPTIONS');
  assert.deepEqual(stale, [], 'TWIN_EXCEPTIONS entries that no longer match a twin pair: delete them');
  for (const e of TWIN_EXCEPTIONS) assert.ok(e.reason && e.reason.length > 20, `exception ${e.ids.join(' / ')} needs a reason`);
});

test('no golden identity is displayed as its raw registry id; every one has a derived name', () => {
  const rawIds = new Set(golden.records.map((r) => r.model_id));
  const bad = [];
  for (const rec of golden.records) {
    const tokens = rec.identity_id.slice(rec.identity_id.indexOf('/') + 1).split('-').filter(Boolean);
    const name = displayNameForIdentity(null, tokens);
    if (!name || rawIds.has(name) || name === rec.model_id) bad.push(`${rec.identity_id} -> '${name}'`);
    assert.ok(!name.includes('-'), `${rec.identity_id}: tokens are joined with spaces (${name})`);
  }
  assert.deepEqual(bad, []);
});

test('displayNameForIdentity examples', () => {
  const cases = [
    [['glm', '5.2'], 'GLM 5.2'],
    [['claude', '3.5', 'haiku'], 'Claude 3.5 Haiku'],
    [['gpt', '4o', 'mini'], 'GPT 4o Mini'],
    [['llama', '3.3', '70b', 'instruct'], 'Llama 3.3 70B Instruct'],
    [['phi', '3', 'vision', '128k', 'instruct'], 'Phi 3 Vision 128K Instruct'],
    [['kimi', 'k2.6'], 'Kimi k2.6'],
    [['gpt', '3.5', 'turbo', '16k'], 'GPT 3.5 Turbo 16K'],
    [['deepseek', 'chat'], 'DeepSeek Chat'],
    [['somefamily', 'a3b'], 'Somefamily A3B'],
  ];
  for (const [tokens, expected] of cases) assert.equal(displayNameForIdentity(null, tokens), expected, tokens.join('-'));
  assert.equal(displayNameForIdentity(null, []), '');
});
