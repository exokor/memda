'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { analyzeSource, entryPrograms, validateAnalysis, MAX_LINES, MAX_FANOUT } = require('../bin/session-create-fanout-lint');

// After the split server.js is a loader and its split source is not one parseable
// program (every part re-declares its prologue), so take the one program that declares
// handleCreate -- the whole file on an unsplit tree, its part after the split.
const source = entryPrograms(path.join(__dirname, '..', 'server.js'))
  .find((text) => /(?:^|\n)\s*(?:async\s+)?function\s+handleCreate\s*\(/.test(text));

test('handleCreate stays a bounded low-fan-out adapter', () => {
  const analysis = analyzeSource(source);
  assert.ok(analysis.lines <= MAX_LINES, `${analysis.lines} > ${MAX_LINES}`);
  assert.ok(analysis.dependencies.length <= MAX_FANOUT,
    `${analysis.dependencies.length} > ${MAX_FANOUT}: ${analysis.dependencies.join(', ')}`);
  assert.deepEqual(validateAnalysis(analysis), []);
});

test('fan-out lint rejects an adapter that grows past the call-root ceiling', () => {
  const injected = Array.from({ length: MAX_FANOUT + 1 }, (_, index) => `externalDependency${index}();`).join('\n');
  const mutated = source.replace(
    /function handleCreate\(ws, msg\) \{/,
    (match) => `${match}\n${injected}`,
  );
  const errors = validateAnalysis(analyzeSource(mutated));
  assert.ok(errors.some((error) => error.includes('fan-out')));
});
