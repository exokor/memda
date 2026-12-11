'use strict';

// The PURE writing measures. Every expected number here is hand-counted from the fixed texts below;
// nothing is read back from the implementation under test.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  WRITING_MEASURES, computeWritingMeasures, measureTable,
} = require('../lib/writing-measures');

// A: 4 words, 2 sentences (! then .), one exclamation, one block, no bullets.
const TEXT_A = 'Hi there! Great work.';
// B: 5 words, 2 sentences (blank line splits), one colon, one em dash, two blocks, two bullet lines.
const TEXT_B = '- one\n- two\n\nplain: yes — ok';
// C: 12 words, 2 sentences, one >=4-word double-quoted span, two blocks, three bullet lines (digit
// with ')', and a bullet dot).
const TEXT_C = 'He said "this is a fine quote" once.\n\n1) first\n2) second\n• dot bullet';

describe('computeWritingMeasures', () => {
  it('gives the exact nine measures for a fixed text', () => {
    assert.deepEqual(computeWritingMeasures(TEXT_A), {
      words: 4,
      sentences: 2,
      words_per_sentence: 2,
      exclamations_per_100w: 25,
      colons_per_100w: 0,
      em_dashes: 0,
      quotes: 0,
      blocks: 1,
      bullet_lines: 0,
    });
  });

  it('counts blank-line-separated blocks, bullet lines, colons and em dashes', () => {
    assert.deepEqual(computeWritingMeasures(TEXT_B), {
      words: 5,
      sentences: 2,
      words_per_sentence: 2.5,
      exclamations_per_100w: 0,
      colons_per_100w: 20,
      em_dashes: 1,
      quotes: 0,
      blocks: 2,
      bullet_lines: 2,
    });
  });

  it('counts a quoted span, digit-dot bullets and a bullet dot', () => {
    assert.deepEqual(computeWritingMeasures(TEXT_C), {
      words: 12,
      sentences: 2,
      words_per_sentence: 6,
      exclamations_per_100w: 0,
      colons_per_100w: 0,
      em_dashes: 0,
      quotes: 1,
      blocks: 2,
      bullet_lines: 3,
    });
  });

  it('measures the empty/absent text as zeroes with one empty block', () => {
    const empty = computeWritingMeasures('');
    assert.equal(empty.words, 0);
    assert.equal(empty.blocks, 0);
    assert.equal(empty.bullet_lines, 0);
    assert.equal(empty.sentences, 1, 'the metric rule counts a terminator-less text as one sentence');
  });

  it('exposes exactly the nine frozen measure names, with no warm-word rate', () => {
    assert.deepEqual([...WRITING_MEASURES], [
      'words', 'sentences', 'words_per_sentence', 'exclamations_per_100w',
      'colons_per_100w', 'em_dashes', 'quotes', 'blocks', 'bullet_lines',
    ]);
    assert.deepEqual(Object.keys(computeWritingMeasures('a b c')), [...WRITING_MEASURES]);
  });
});

describe('measureTable', () => {
  it('matches a hand-computed nearest-rank table over three texts', () => {
    // n = 3, so the index is floor(2 * p): p10 -> 0, p50 -> 1, p90 -> 1. Sorted per measure:
    //   words                 [4, 5, 12]   -> 4, 5, 5
    //   sentences             [2, 2, 2]    -> 2, 2, 2
    //   words_per_sentence    [2, 2.5, 6]  -> 2, 2.5, 2.5
    //   exclamations_per_100w [0, 0, 25]   -> 0, 0, 0
    //   colons_per_100w       [0, 0, 20]   -> 0, 0, 0
    //   em_dashes             [0, 0, 1]    -> 0, 0, 0
    //   quotes                [0, 0, 1]    -> 0, 0, 0
    //   blocks                [1, 2, 2]    -> 1, 2, 2
    //   bullet_lines          [0, 2, 3]    -> 0, 2, 2
    assert.deepEqual(measureTable([TEXT_A, TEXT_B, TEXT_C]), [
      { name: 'words', p10: 4, p50: 5, p90: 5 },
      { name: 'sentences', p10: 2, p50: 2, p90: 2 },
      { name: 'words_per_sentence', p10: 2, p50: 2.5, p90: 2.5 },
      { name: 'exclamations_per_100w', p10: 0, p50: 0, p90: 0 },
      { name: 'colons_per_100w', p10: 0, p50: 0, p90: 0 },
      { name: 'em_dashes', p10: 0, p50: 0, p90: 0 },
      { name: 'quotes', p10: 0, p50: 0, p90: 0 },
      { name: 'blocks', p10: 1, p50: 2, p90: 2 },
      { name: 'bullet_lines', p10: 0, p50: 2, p90: 2 },
    ]);
  });

  it('returns no table for an empty corpus', () => {
    assert.deepEqual(measureTable([]), []);
    assert.deepEqual(measureTable(null), []);
  });
});
