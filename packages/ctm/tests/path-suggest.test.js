'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { parseTypedPath, matchDirEntries, buildSuggestions } = require('../lib/path-suggest');

const HOME = '/Users/example-jane';

test('parseTypedPath: ~/<partial> completes under home', () => {
  assert.deepStrictEqual(parseTypedPath('~/tr', HOME), { dir: HOME, segment: 'tr' });
});

test('parseTypedPath: bare name searches home', () => {
  assert.deepStrictEqual(parseTypedPath('tr', HOME), { dir: HOME, segment: 'tr' });
});

test('parseTypedPath: trailing slash lists the directory itself', () => {
  assert.deepStrictEqual(parseTypedPath('~/work/', HOME), { dir: '/Users/example-jane/work', segment: '' });
});

test('parseTypedPath: absolute path splits into dir + segment', () => {
  assert.deepStrictEqual(parseTypedPath('/etc/ho', HOME), { dir: '/etc', segment: 'ho' });
});

test('parseTypedPath: bare ~ expands to home, empty segment', () => {
  assert.deepStrictEqual(parseTypedPath('~', HOME), { dir: HOME, segment: '' });
});

test('parseTypedPath: empty input lists home', () => {
  assert.deepStrictEqual(parseTypedPath('', HOME), { dir: HOME, segment: '' });
});

test('parseTypedPath: relative parent anchors against home', () => {
  assert.deepStrictEqual(parseTypedPath('proj/ap', HOME), { dir: '/Users/example-jane/proj', segment: 'ap' });
});

test('matchDirEntries: prefix match surfaces the folder (tr -> travel)', () => {
  const out = matchDirEntries(['Music', 'travel', 'Documents', 'transit'], 'tr');
  assert.deepStrictEqual(out, ['transit', 'travel']);
});

test('matchDirEntries: prefix ranks above mid-string substring', () => {
  // "rav" is a prefix of nothing but a substring of "travel"; "bravo" also contains it.
  const out = matchDirEntries(['bravo', 'travel'], 'rav');
  // both are mid-string (rank 1) -> alphabetical
  assert.deepStrictEqual(out, ['bravo', 'travel']);
  // a real prefix should win
  assert.deepStrictEqual(matchDirEntries(['bravo', 'ravioli'], 'rav'), ['ravioli', 'bravo']);
});

test('matchDirEntries: case-insensitive', () => {
  assert.deepStrictEqual(matchDirEntries(['Travel', 'TRANSPORT'], 'tr'), ['TRANSPORT', 'Travel']);
});

test('matchDirEntries: hides dot-dirs unless a dot is typed', () => {
  assert.deepStrictEqual(matchDirEntries(['.config', '.cache', 'code'], 'c'), ['code']);
  assert.deepStrictEqual(matchDirEntries(['.config', '.cache', 'code'], '.c'), ['.cache', '.config']);
});

test('matchDirEntries: empty segment returns all (sorted), drops . and ..', () => {
  assert.deepStrictEqual(matchDirEntries(['.', '..', 'b', 'a'], ''), ['a', 'b']);
});

test('matchDirEntries: respects the limit', () => {
  const names = Array.from({ length: 100 }, (_, i) => 'dir' + String(i).padStart(3, '0'));
  assert.strictEqual(matchDirEntries(names, 'dir', { limit: 10 }).length, 10);
});

test('buildSuggestions: composes absolute paths', () => {
  assert.deepStrictEqual(buildSuggestions(HOME, ['travel', 'transit']), [
    { name: 'travel', path: '/Users/example-jane/travel' },
    { name: 'transit', path: '/Users/example-jane/transit' },
  ]);
});
