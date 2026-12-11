'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Reference = require('../public/js/file-reference');

test('parses balanced punctuation without leaking an opening delimiter', () => {
  const refs = Reference.findReferences('Read (docs/contributing/a(b).html) now');
  assert.equal(refs.length, 1);
  assert.equal(refs[0].path, 'docs/contributing/a(b).html');
  assert.equal(refs[0].displayText, 'docs/contributing/a(b).html');
});

test('parses quoted and backtick paths containing spaces', () => {
  const refs = Reference.findReferences('See "docs/my report.html" and `docs/other report.html`');
  assert.deepEqual(refs.map((ref) => ref.path), ['docs/my report.html', 'docs/other report.html']);
});

test('parses quoted and backtick paths without spaces', () => {
  const refs = Reference.findReferences('See "docs/report.html" and `docs/other.html`');
  assert.deepEqual(refs.map((ref) => ref.path), ['docs/report.html', 'docs/other.html']);
});

test('parses a bare Unicode filename', () => {
  const refs = Reference.findReferences('Open 报告.html after generation');
  assert.deepEqual(refs.map((ref) => ref.path), ['报告.html']);
});

test('explicit markdown destinations preserve fragments and keep external URLs external', () => {
  const refs = Reference.findReferences('[report](docs/report.html#summary) [site](https://example.com/report.html)');
  assert.equal(refs.length, 1);
  assert.equal(refs[0].path, 'docs/report.html');
  assert.equal(refs[0].fragment, 'summary');
  assert.equal(refs[0].provenance, 'markdown');
});

test('external and unsupported markdown spans are never reinterpreted through their labels', () => {
  const refs = Reference.findReferences(
    '[report.html](https://example.com/report.html) [local.html](javascript:docs/local.html)'
  );
  assert.deepEqual(refs, []);
});

test('structured filesystem destinations preserve literal URL punctuation', () => {
  const ref = Reference.fromExplicitDestination(
    'docs/report%25#draft?.html',
    'report',
    'structured',
    { destinationKind: 'filesystem' }
  );
  assert.equal(ref.path, 'docs/report%25#draft?.html');
  assert.equal(ref.fragment, undefined);
});

test('explicit filesystem punctuation is preserved while path:line:column is typed', () => {
  const refs = Reference.findReferences('docs/report%20v2.html:12:7#part-2');
  assert.equal(refs.length, 1);
  assert.equal(refs[0].path, 'docs/report%20v2.html');
  assert.equal(refs[0].fragment, 'part-2');
  assert.equal(refs[0].line, 12);
  assert.equal(refs[0].column, 7);
});

test('unsupported schemes and hard newlines are not file references', () => {
  assert.deepEqual(Reference.findReferences('javascript:docs/report.html'), []);
  const refs = Reference.findReferences('docs/one.html\ndocs/two.html');
  assert.deepEqual(refs.map((ref) => ref.path), ['docs/one.html', 'docs/two.html']);
  assert.ok(refs.every((ref) => !ref.raw.includes('\n')));
});
