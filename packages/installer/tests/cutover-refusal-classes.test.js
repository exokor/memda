'use strict';

// The refusal-class gate. Every `refusals.push(` site in lib/cutover/*.js must be either
// inside a predicate named in REFUSAL_PREDICATES (a predictable refusal, id in PREDICTABLE_REFUSALS) or
// carry a `// refusal-class: runtime <reason>` comment on the line directly above it. A new refusal with
// no class fails here and names its file:line, so the registry cannot drift from the code.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PREDICTABLE_REFUSALS, REFUSAL_PREDICATES } = require('../lib/cutover/env-step');

const CUTOVER_DIR = path.join(__dirname, '..', 'lib', 'cutover');
const PREDICATE_NAMES = new Set(Object.keys(REFUSAL_PREDICATES));
const RUNTIME_COMMENT = /^\s*\/\/\s*refusal-class:\s*runtime\s+\S+/;

// The nearest enclosing `function <name>(` above a line, or null when the site is at module top level.
function enclosingFunctionName(lines, index) {
  for (let i = index; i >= 0; i -= 1) {
    const match = /^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(lines[i]);
    if (match) return match[1];
  }
  return null;
}

test('every refusals.push site in lib/cutover is a classified refusal', () => {
  const files = fs.readdirSync(CUTOVER_DIR).filter((name) => name.endsWith('.js')).sort();
  assert.ok(files.length > 0, 'found the cutover source dir');
  const unclassified = [];
  for (const name of files) {
    const lines = fs.readFileSync(path.join(CUTOVER_DIR, name), 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (line.trimStart().startsWith('//')) return; // a line that only TALKS about refusals.push
      if (!line.includes('refusals.push(')) return;
      const fn = enclosingFunctionName(lines, index);
      if (fn && PREDICATE_NAMES.has(fn)) return;
      const above = index > 0 ? lines[index - 1] : '';
      if (RUNTIME_COMMENT.test(above)) return;
      unclassified.push(`${name}:${index + 1}  ${line.trim()}`);
    });
  }
  assert.deepEqual(unclassified, [], `refusals.push site(s) with no refusal class:\n${unclassified.join('\n')}`);
});

test('the registry ids are exactly PREDICTABLE_REFUSALS', () => {
  const ids = [...new Set(Object.values(REFUSAL_PREDICATES))].sort();
  assert.deepEqual(ids, [...PREDICTABLE_REFUSALS].sort());
  assert.equal(new Set(PREDICTABLE_REFUSALS).size, PREDICTABLE_REFUSALS.length, 'no duplicate ids');
});

test('a new unclassified push is caught (the gate is not vacuous)', () => {
  const lines = [
    'function notAPredicate(ctx) {',
    '  ctx.result.refusals.push("nope");',
    '}',
  ];
  const fn = enclosingFunctionName(lines, 1);
  assert.equal(fn, 'notAPredicate');
  assert.ok(!PREDICATE_NAMES.has(fn), 'the sample function is deliberately unregistered');
  assert.ok(!RUNTIME_COMMENT.test(lines[0]), 'and carries no runtime comment');
});
