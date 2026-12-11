'use strict';

// packages/shared/report-citations.js is
// the ONE counter of a report's distinct `file:line` citations. CTM's status reader and
// Memda's helper-rules labeller both require it, so the counts the two sides report cannot
// drift. This file is pure -- no filesystem, no clock, no environment.

const test = require('node:test');
const assert = require('node:assert/strict');

const { CITATION_SOURCE, citationRegex, countReportCitations } = require('@memda/shared/report-citations');

// The original expectations, verbatim from packages/agent/tests/helper-rules-label.test.js (the two
// labelHandoff tests and the "repeated citation counts once" test). The numbers must not move
// when the regex moves.
test('the counts are the original counts, unchanged by the move', () => {
  const twoRowReport = [
    '| where | what |',
    '| `packages/agent/lib/helper-rules/store.js:41` | the one writer |',
    '| packages/agent/brain/migrations.js:2530 | the ladder entry |',
  ].join('\n');
  assert.equal(countReportCitations(twoRowReport), 2, 'the original two-row table');

  assert.equal(countReportCitations('see `a/b.js:7` and a/b.js:7 again'), 1, 'a repeat is one row');
  assert.equal(countReportCitations(''), 0);
  assert.equal(countReportCitations(undefined), 0);

  assert.equal(countReportCitations('| `packages/agent/brain.js:239` | a row |'), 1);
  assert.equal(countReportCitations('no citations here'), 0);
});

test('every distinct file:line counts once, however often it repeats', () => {
  const text = [
    'src/alpha.js:12 and src/alpha.js:12 and src/alpha.js:12',
    'src/beta.ts:340',
    'src/beta.ts:340',
    'lib/gamma.mjs:7',
  ].join('\n');
  assert.equal(countReportCitations(text), 3);

  // Distinct LINE numbers in the same file are distinct citations.
  assert.equal(countReportCitations('src/alpha.js:12\nsrc/alpha.js:13'), 2);
  // The same file:line reached through two different prefixes is still one citation.
  assert.equal(countReportCitations('`src/a.js:1` | src/a.js:1 | (src/a.js:1)'), 1);
});

test('non-string and empty inputs are 0, never a throw', () => {
  for (const value of [null, undefined, '', 0, 7, NaN, true, false, {}, [], () => {}, Symbol('x')]) {
    assert.equal(countReportCitations(value), 0, `${String(value)} counts 0`);
  }
});

test('a citation is recognised after a backtick, a pipe, a paren, or at line start', () => {
  assert.equal(countReportCitations('`src/a.js:1`'), 1, 'backtick-wrapped');
  assert.equal(countReportCitations('| src/a.js:1 |'), 1, 'table cell');
  assert.equal(countReportCitations('(lib/a.mjs:1)'), 1, 'parenthesised');
  assert.equal(countReportCitations('src/a.js:1 is the first line'), 1, 'line start');
  assert.equal(countReportCitations('the middle src/a.js:1 of a line'), 1, 'whitespace');
  assert.equal(countReportCitations('a.md:1'), 1, 'a dotless extension still counts');
  assert.equal(countReportCitations('dir/sub/file.test.js:1234'), 1, 'a dotted filename');
});

test('text that looks like a citation but is not one counts 0', () => {
  assert.equal(countReportCitations('see http://x.com:8080/path'), 0, 'a URL port is not a citation');
  assert.equal(countReportCitations('noextension:12'), 0, 'no extension means no citation');
  assert.equal(countReportCitations('src/a.js'), 0, 'no line number means no citation');
  assert.equal(countReportCitations('src/a.js:'), 0, 'an empty line number means no citation');
  assert.equal(countReportCitations('counts is 12:34'), 0);
});

test('two consecutive calls on the same string are identical (no lastIndex carry)', () => {
  const text = 'src/alpha.js:12 and src/beta.ts:340';
  const first = countReportCitations(text);
  const second = countReportCitations(text);
  const third = countReportCitations(text);
  assert.equal(first, 2);
  assert.equal(second, first);
  assert.equal(third, first);

  // Every call gets a FRESH regex: a module-level /g literal would carry lastIndex and give
  // the second call a different answer.
  const reA = citationRegex();
  const reB = citationRegex();
  assert.notEqual(reA, reB);
  assert.equal(reA.flags, 'gm');
  reA.exec(text);
  assert.equal(reB.lastIndex, 0);
});

test('the source constant is exported and compiles to the documented shape', () => {
  assert.equal(typeof CITATION_SOURCE, 'string');
  const compiled = new RegExp(CITATION_SOURCE, 'gm');
  const match = compiled.exec('see `src/a.js:12`');
  assert.equal(match[1], 'src/a.js');
  assert.equal(match[2], '12');
  // The backtick in the character class is written as a \x60 escape inside String.raw, so the
  // raw source never contains a backtick that would break a template literal.
  assert.equal(CITATION_SOURCE.includes('`'), false);
});
