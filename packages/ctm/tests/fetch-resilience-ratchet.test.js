'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const PROMPTS_PATH = path.join(__dirname, '..', 'public', 'js', 'prompts.js');
const UNGUARDED_FETCH_CEILING = 40;

function maskStringsAndComments(source) {
  const chars = source.split('');
  let mode = 'code';
  let escaped = false;
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    const next = chars[i + 1];
    if (mode === 'line-comment') {
      if (ch === '\n') mode = 'code';
      else chars[i] = ' ';
      continue;
    }
    if (mode === 'block-comment') {
      chars[i] = ch === '\n' ? '\n' : ' ';
      if (ch === '*' && next === '/') {
        chars[i + 1] = ' ';
        i += 1;
        mode = 'code';
      }
      continue;
    }
    if (mode !== 'code') {
      chars[i] = ch === '\n' ? '\n' : ' ';
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (
        (mode === 'single' && ch === "'")
        || (mode === 'double' && ch === '"')
        || (mode === 'template' && ch === '`')
      ) mode = 'code';
      continue;
    }
    if (ch === '/' && next === '/') {
      chars[i] = chars[i + 1] = ' ';
      i += 1;
      mode = 'line-comment';
    } else if (ch === '/' && next === '*') {
      chars[i] = chars[i + 1] = ' ';
      i += 1;
      mode = 'block-comment';
    } else if (ch === "'") {
      chars[i] = ' ';
      mode = 'single';
    } else if (ch === '"') {
      chars[i] = ' ';
      mode = 'double';
    } else if (ch === '`') {
      chars[i] = ' ';
      mode = 'template';
    }
  }
  return chars.join('');
}

function countUnguardedFetches(source) {
  const masked = maskStringsAndComments(source);
  let count = 0;
  const fetchRe = /\bfetch\s*\(/g;
  while (fetchRe.exec(masked)) count += 1;
  return count;
}

test('Prompt Editor unguarded fetch count stays at or below the ratcheted ceiling', () => {
  const count = countUnguardedFetches(fs.readFileSync(PROMPTS_PATH, 'utf8'));
  assert.ok(
    count <= UNGUARDED_FETCH_CEILING,
    `unguarded fetch count ${count} exceeds ceiling ${UNGUARDED_FETCH_CEILING}`,
  );
});

test('ratchet masks decoys and catches a newly introduced bare fetch', () => {
  const source = [
    'function safe() {',
    "  const decoy = 'fetch(/not-code)';",
    '  // fetch(/also-not-code)',
    '  reliableJsonFetch("/api/safe");',
    '}',
    'function unsafe() { fetch("/api/unsafe"); }',
  ].join('\n');
  assert.equal(countUnguardedFetches(source), 1);

  const current = fs.readFileSync(PROMPTS_PATH, 'utf8');
  assert.equal(
    countUnguardedFetches(`${current}\nfunction newRegression() { fetch('/api/new'); }\n`),
    countUnguardedFetches(current) + 1,
  );
});
