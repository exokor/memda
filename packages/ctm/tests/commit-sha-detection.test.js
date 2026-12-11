'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const CTMDocLinks = require('../public/js/document-review-links.js');

function shas(text) {
  return CTMDocLinks.findCommitShaCandidates(text).map((c) => c.sha);
}

describe('findCommitShaCandidates', () => {
  test('detects a plain short SHA in prose', () => {
    assert.deepStrictEqual(shas('Committed on status as 7164cfb8.'), ['7164cfb8']);
  });

  test('detects a hex-with-letter token (verification decides if real)', () => {
    assert.deepStrictEqual(shas('see deadbee here'), ['deadbee']);
  });

  test('ignores pure-decimal runs (timestamps / counts)', () => {
    assert.deepStrictEqual(shas('id 1234567 and 1481000000'), []);
  });

  test('ignores 64-char sha256 (no boundary at 40)', () => {
    const sha256 = 'a'.repeat(40) + 'b'.repeat(24); // 64 hex chars
    assert.deepStrictEqual(shas('digest ' + sha256), []);
  });

  test('ignores 0x hex literals and # colors', () => {
    assert.deepStrictEqual(shas('mask 0xdeadbeef applied'), []);
    assert.deepStrictEqual(shas('color #deadbee bg'), []);
  });

  test('ignores hex inside a path segment', () => {
    assert.deepStrictEqual(shas('see objects/deadbee0 file'), []);
  });

  test('does not treat a filename as a commit', () => {
    assert.deepStrictEqual(shas('edited feature.txt today'), []);
  });

  test('finds multiple SHAs with correct offsets', () => {
    const text = 'from 7164cfb8 to abcdef0 done';
    const found = CTMDocLinks.findCommitShaCandidates(text);
    assert.deepStrictEqual(found.map((c) => c.sha), ['7164cfb8', 'abcdef0']);
    for (const c of found) assert.strictEqual(text.slice(c.start, c.end), c.sha);
  });
});

describe('hashForCommit', () => {
  test('encodes project + base + session', () => {
    const h = CTMDocLinks.hashForCommit('7164cfb8', { cwd: '/Users/example-x/repo', sessionId: 'abc' });
    assert.ok(h.startsWith('#review&'));
    const params = new URLSearchParams(h.slice('#review&'.length));
    assert.strictEqual(params.get('project'), '/Users/example-x/repo');
    assert.strictEqual(params.get('base'), '7164cfb8');
    assert.strictEqual(params.get('session'), 'abc');
  });
});
