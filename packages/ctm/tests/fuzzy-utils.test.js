'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const {
  levenshtein, generate1EditVariants,
  doubleMetaphone, phoneticMatch,
  keyboardProximityScore,
  expandQueryFuzzy,
  normalizeFuzzySearchValue,
} = require('../fuzzy-utils');

// --- Levenshtein ---

describe('levenshtein', () => {
  it('identical strings = 0', () => assert.strictEqual(levenshtein('brian', 'brian'), 0));
  it('single substitution = 1', () => assert.strictEqual(levenshtein('brain', 'brian'), 1));
  it('single insertion = 1', () => assert.strictEqual(levenshtein('bran', 'brian'), 1));
  it('single deletion = 1', () => assert.strictEqual(levenshtein('brains', 'brain'), 1));
  it('transposition = 1 (Damerau)', () => assert.strictEqual(levenshtein('brian', 'biran'), 1));
  it('empty vs non-empty', () => assert.strictEqual(levenshtein('', 'abc'), 3));
  it('case insensitive', () => assert.strictEqual(levenshtein('Brian', 'brian'), 0));
  it('completely different', () => assert.strictEqual(levenshtein('cat', 'dog'), 3));
  it('both empty', () => assert.strictEqual(levenshtein('', ''), 0));
});

// --- 1-Edit Variants ---

describe('generate1EditVariants', () => {
  it('generates substitution variants', () => {
    const variants = generate1EditVariants('cat');
    assert.ok(variants.has('bat'));
    assert.ok(variants.has('cut'));
  });
  it('generates deletion variants', () => {
    const variants = generate1EditVariants('cat');
    assert.ok(variants.has('at'));
    assert.ok(variants.has('ct'));
    assert.ok(variants.has('ca'));
  });
  it('generates transposition variants', () => {
    const variants = generate1EditVariants('brain');
    assert.ok(variants.has('rbain'));
    assert.ok(variants.has('brian'));
  });
  it('does not include the original', () => {
    assert.ok(!generate1EditVariants('cat').has('cat'));
  });
  it('skips terms shorter than 3 chars', () => {
    assert.strictEqual(generate1EditVariants('ab').size, 0);
  });
  it('limits output size for long words', () => {
    assert.ok(generate1EditVariants('programming').size < 1000);
  });
});

// --- Double Metaphone ---

describe('doubleMetaphone', () => {
  it('Brian and Brain produce same primary code', () => {
    const [p1] = doubleMetaphone('Brian');
    const [p2] = doubleMetaphone('Brain');
    assert.strictEqual(p1, p2);
  });
  it('Smith and Smyth match on primary', () => {
    const [p1] = doubleMetaphone('Smith');
    const [p2] = doubleMetaphone('Smyth');
    assert.strictEqual(p1, p2);
  });
  it('returns [primary, alternate]', () => {
    const result = doubleMetaphone('Brian');
    assert.ok(Array.isArray(result));
    assert.strictEqual(result.length, 2);
  });
  it('completely different words produce different codes', () => {
    const [p1] = doubleMetaphone('Brian');
    const [p2] = doubleMetaphone('Zebra');
    assert.notStrictEqual(p1, p2);
  });
  it('handles empty/short input', () => {
    assert.deepStrictEqual(doubleMetaphone(''), ['', '']);
  });
  it('handles common names', () => {
    // Catherine and Katherine should match
    assert.ok(phoneticMatch('Catherine', 'Katherine'));
    // Stephen and Steven should match
    assert.ok(phoneticMatch('Stephen', 'Steven'));
  });
});

describe('phoneticMatch', () => {
  it('Brain matches Brian', () => assert.ok(phoneticMatch('Brain', 'Brian')));
  it('Smith matches Smyth', () => assert.ok(phoneticMatch('Smith', 'Smyth')));
  it('Cat does not match Dog', () => assert.ok(!phoneticMatch('Cat', 'Dog')));
  it('handles null/empty', () => assert.ok(!phoneticMatch('', 'test')));
});

// --- Keyboard Proximity ---

describe('keyboardProximityScore', () => {
  it('same string = 0', () => {
    assert.strictEqual(keyboardProximityScore('hello', 'hello'), 0);
  });
  it('adjacent keys score lower than distant keys', () => {
    const close = keyboardProximityScore('bat', 'bst'); // a→s adjacent
    const far = keyboardProximityScore('bat', 'bpt');   // a→p distant
    assert.ok(close < far);
  });
  it('length difference adds penalty', () => {
    const score = keyboardProximityScore('cat', 'cats');
    assert.ok(score > 0);
  });
});

// --- Query Expansion ---

describe('expandQueryFuzzy', () => {
  it('expands "brain" to include "brian"', () => {
    const result = expandQueryFuzzy('brain hale');
    assert.ok(result.ftsQuery.includes('brian'), `Expected "brian" in: ${result.ftsQuery}`);
    assert.ok(result.ftsQuery.includes('brain'));
  });
  it('short terms are not expanded', () => {
    const result = expandQueryFuzzy('is ok');
    assert.ok(!result.ftsQuery.includes('OR'));
  });
  it('returns expansion metadata', () => {
    const result = expandQueryFuzzy('brain');
    assert.ok(result.expansions.length > 0);
    assert.strictEqual(result.expansions[0].original, 'brain');
  });
  it('limits total variants per term', () => {
    const result = expandQueryFuzzy('programming debugging');
    const orCount = (result.ftsQuery.match(/OR/g) || []).length;
    assert.ok(orCount < 20, `Too many OR clauses: ${orCount}`);
  });
  it('empty query returns empty', () => {
    const result = expandQueryFuzzy('');
    assert.strictEqual(result.ftsQuery, '');
  });
  it('produces valid FTS5 syntax', () => {
    const result = expandQueryFuzzy('brain hale');
    // Should have OR groups in parens for expanded terms, quoted terms for exact
    assert.ok(result.ftsQuery.includes('"brain"'));
    assert.ok(result.ftsQuery.includes('"hale"'));
  });
  it('normalizes skill and slash-command prefixes before FTS expansion', () => {
    assert.strictEqual(normalizeFuzzySearchValue('$publish'), 'publish');
    assert.strictEqual(normalizeFuzzySearchValue('/publish'), 'publish');
    const result = expandQueryFuzzy('$publish');
    assert.ok(result.ftsQuery.includes('"publish"'));
    assert.ok(!result.ftsQuery.includes('$publish'));
  });
  it('adds an indexed prefix expression only when requested', () => {
    assert.ok(expandQueryFuzzy('image', { prefix: true }).ftsQuery.includes('"image"*'));
    assert.ok(!expandQueryFuzzy('image').ftsQuery.includes('"image"*'));
  });
});
