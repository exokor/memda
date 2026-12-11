'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const PorterStemmer = require('../public/js/porter-stemmer.js');

// Pairs taken from Porter's published sample vocabulary/output
// (https://tartarus.org/martin/PorterStemmer/) plus a few domain terms used
// by CTM session search.
const PAIRS = [
  ['caresses', 'caress'],
  ['ponies', 'poni'],
  ['ties', 'ti'],
  ['caress', 'caress'],
  ['cats', 'cat'],
  ['feed', 'feed'],
  ['agreed', 'agre'],
  ['plastered', 'plaster'],
  ['motoring', 'motor'],
  ['sing', 'sing'],
  ['conflated', 'conflat'],
  ['troubled', 'troubl'],
  ['sized', 'size'],
  ['hopping', 'hop'],
  ['tanned', 'tan'],
  ['falling', 'fall'],
  ['hissing', 'hiss'],
  ['fizzed', 'fizz'],
  ['failing', 'fail'],
  ['filing', 'file'],
  ['happy', 'happi'],
  ['sky', 'sky'],
  ['relational', 'relat'],
  ['conditional', 'condit'],
  ['rational', 'ration'],
  ['valenci', 'valenc'],
  ['hesitanci', 'hesit'],
  ['digitizer', 'digit'],
  ['conformabli', 'conform'],
  ['radicalli', 'radic'],
  ['differentli', 'differ'],
  ['vileli', 'vile'],
  ['analogousli', 'analog'],
  ['vietnamization', 'vietnam'],
  ['predication', 'predic'],
  ['operator', 'oper'],
  ['feudalism', 'feudal'],
  ['decisiveness', 'decis'],
  ['hopefulness', 'hope'],
  ['callousness', 'callous'],
  ['formaliti', 'formal'],
  ['sensitiviti', 'sensit'],
  ['sensibiliti', 'sensibl'],
  ['triplicate', 'triplic'],
  ['formative', 'form'],
  ['formalize', 'formal'],
  // NOTE: Porter's paper shows "electriciti -> electric" as an isolated
  // illustration of the Step 3 ICITI->IC rule, not the word's final stem.
  // Running the word through all five steps (as this implementation does,
  // matching "electrical" -> "electr" below) reduces it further: the Step 4
  // (m>1) IC rule strips the trailing "ic" the same way it does for
  // "electrical". Both words share stem "electr" under the full algorithm.
  ['electriciti', 'electr'],
  ['electrical', 'electr'],
  ['hopeful', 'hope'],
  ['goodness', 'good'],
  ['revival', 'reviv'],
  ['allowance', 'allow'],
  ['inference', 'infer'],
  ['airliner', 'airlin'],
  ['gyroscopic', 'gyroscop'],
  ['adjustable', 'adjust'],
  ['defensible', 'defens'],
  ['irritant', 'irrit'],
  ['replacement', 'replac'],
  ['adjustment', 'adjust'],
  ['dependent', 'depend'],
  ['adoption', 'adopt'],
  ['homologou', 'homolog'],
  ['communism', 'commun'],
  ['activate', 'activ'],
  ['angulariti', 'angular'],
  ['homologous', 'homolog'],
  ['effective', 'effect'],
  ['bowdlerize', 'bowdler'],
  ['probate', 'probat'],
  ['rate', 'rate'],
  ['cease', 'ceas'],
  ['controll', 'control'],
  ['roll', 'roll'],
  // domain pairs used by CTM session search
  ['tests', 'test'],
  ['testing', 'test'],
  ['images', 'imag'],
  ['gates', 'gate'],
  ['resumed', 'resum'],
  ['sessions', 'session'],
];

test('PorterStemmer.stem matches the published sample vocabulary', () => {
  for (const [word, expected] of PAIRS) {
    assert.equal(PorterStemmer.stem(word), expected, `stem(${word})`);
  }
});

test('PorterStemmer.stem lowercases input', () => {
  assert.equal(PorterStemmer.stem('CARESSES'), 'caress');
  assert.equal(PorterStemmer.stem('Testing'), 'test');
});

test('PorterStemmer.stem returns words shorter than 3 chars unchanged', () => {
  assert.equal(PorterStemmer.stem('a'), 'a');
  assert.equal(PorterStemmer.stem('to'), 'to');
  assert.equal(PorterStemmer.stem(''), '');
});
