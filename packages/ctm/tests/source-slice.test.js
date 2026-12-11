'use strict';

// Meta-test for the shared extractFunctionSource()
// helper (tools/source-slice.js). Guards the exact correctness gap the old ad-hoc
// slicers had: braces inside a string/comment must not desync the balance count.

const assert = require('node:assert/strict');
const test = require('node:test');

const { extractFunctionSource } = require('./helpers/source-slice.js');

test('extracts a plain function declaration', () => {
  const src = `function foo(a, b) {\n  return a + b;\n}\nfunction bar() { return 0; }`;
  const { text } = extractFunctionSource(src, 'foo');
  assert.match(text, /^function foo\(a, b\) \{[\s\S]*return a \+ b;[\s\S]*\}$/);
});

test('a brace inside a string literal does not desync the balance', () => {
  const src = `function withBrace() {\n  const s = "a } fake close { brace";\n  return s;\n}`;
  const { text } = extractFunctionSource(src, 'withBrace');
  assert.match(text, /return s;/);
  assert.ok(text.trim().endsWith('}'));
  // The whole function, not truncated at the string's embedded '}'.
  assert.ok(text.includes('fake close'));
});

test('a brace inside a line comment does not desync the balance', () => {
  const src = `function withComment() {\n  // a } fake close\n  return 1;\n}`;
  const { text } = extractFunctionSource(src, 'withComment');
  assert.match(text, /return 1;/);
});

test('occurrence selects the Nth match when the name repeats', () => {
  const src = `function dup() { return 1; }\nfunction dup() { return 2; }`;
  const first = extractFunctionSource(src, 'dup', { occurrence: 1 });
  const second = extractFunctionSource(src, 'dup', { occurrence: 2 });
  assert.match(first.text, /return 1;/);
  assert.match(second.text, /return 2;/);
});

test('method kind extracts an object/class method shorthand', () => {
  const src = `const obj = {\n  greet(name) {\n    return "hi " + name;\n  },\n};`;
  const { text } = extractFunctionSource(src, 'greet', { kind: 'method' });
  assert.match(text, /return "hi " \+ name;/);
});

test('arrow kind extracts a const-assigned arrow function', () => {
  const src = `const add = (a, b) => {\n  return a + b;\n};`;
  const { text } = extractFunctionSource(src, 'add', { kind: 'arrow' });
  assert.match(text, /return a \+ b;/);
});

test('throws when the name is not found', () => {
  assert.throws(() => extractFunctionSource('function only() {}', 'missing'), /not found/);
});

test('a destructured default param with its own braces does not desync the body scan', () => {
  // Regression: packages/ctm/server.js's readJsonRequestBody(req, { limitBytes
  // = 1024 * 1024 } = {}) -- the FIRST `{` after the match is the destructuring
  // pattern's, not the function body's.
  const src = 'function readBody(req, { limitBytes = 1024 * 1024 } = {}) {\n  return limitBytes;\n}';
  const { text } = extractFunctionSource(src, 'readBody');
  assert.match(text, /return limitBytes;/);
  assert.ok(text.trim().endsWith('}'));
  assert.ok(text.includes('limitBytes = 1024 * 1024'));
});

test('a regex literal containing an unpaired quote does not desync the scan', () => {
  // Regression: a character-class regex like /['"]/ contains a lone `'` that the
  // naive quote-scanner would otherwise treat as opening a real string, running
  // away until it finds another `'` far downstream and masking everything between.
  const src = `function withRegex() {\n  const re = /['"]/;\n  return re.test('x');\n}`;
  const { text } = extractFunctionSource(src, 'withRegex');
  assert.match(text, /return re\.test/);
});

test('throws when braces do not balance', () => {
  const src = `function broken() { if (true) { return 1; }`;
  assert.throws(() => extractFunctionSource(src, 'broken'), /braces do not balance/);
});

test('shared core and Memda wrapper reject non-string or stale-length masks', () => {
  const core = require('../../../tools/source-slice');
  const agentSlice = require('@memda/agent/tests/helpers/source-slice');
  const source = 'function foo() { return 1; }';
  for (const extractor of [core.extractFunctionSource, agentSlice.extractFunctionSource]) {
    const coherent = core.maskStringsAndComments(source);
    assert.equal(extractor(source, 'foo', { maskedSource: coherent }).text, source);
    for (const mask of [null, {}, 42, ' '.repeat(100) + coherent]) {
      assert.throws(() => extractor(source, 'foo', { maskedSource: mask }), /mask/i);
    }
  }
});
