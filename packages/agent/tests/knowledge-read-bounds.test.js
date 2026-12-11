'use strict';

// Static guard: every brain.findKnowledge( call names a limit, and
// raw `FROM knowledge` SQL stays inside the storage layer. Pre-existing raw
// readers outside it are frozen in RAW_SQL_ALLOWLIST (a ratchet: the list may
// only shrink; later knowledge-graph work moves them behind bounded brain.js APIs).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { isLinkSectionFile } = require('../../../tools/lib/a4-virtual');

const ROOT = path.resolve(__dirname, '..');
const SKIP_DIRS = new Set(['node_modules', 'tests', 'tests-integration', 'tests-e2e', 'tests-slow', 'docs', 'public', '.git']);
const SQL_OK_PREFIXES = ['brain.js', 'brain/', 'bin/', 'utils/', 'lib/restricted-host-sweep.js', 'lib/api-read-operations.js', 'packages/shared/', 'scripts/'];
const RAW_SQL_ALLOWLIST = new Set([
  'extraction/contradiction.js',
  'extraction/entity-normalizer.js',
  'lib/temporal-backfill.js',
  'loops/backfill.js',
  'conversation/prompt-purge.js',
]);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), out); }
    else if (e.isFile() && e.name.endsWith('.js')) out.push(path.join(dir, e.name));
  }
  return out;
}

// Returns the text inside the balanced parens that open at src[openIdx], or null.
function balancedArgs(src, openIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '(' || c === '{' || c === '[') depth++;
    else if (c === ')' || c === '}' || c === ']') {
      depth--;
      if (depth === 0) return src.slice(openIdx + 1, i);
    }
  }
  return null;
}

// brain.js is the definition site. The OSS export splits it (A4, docs/contributing/split-files.md)
// into section files under brain/core/ whose header names the entry they were moved from; those
// sections are brain.js too, so both layouts skip the same source.
const BRAIN_ENTRY = path.join(ROOT, 'brain.js');
const SECTION_FROM_RE = /^\/\/ @a4-section \S+[^\n]*? -- moved verbatim from (\S+)/;
function isBrainSource(rel, abs) {
  if (rel === 'brain.js') return true;
  if (!isLinkSectionFile(abs)) return false;
  const m = SECTION_FROM_RE.exec(fs.readFileSync(abs, 'utf8').slice(0, 400));
  return Boolean(m) && path.resolve(path.dirname(abs), m[1]) === BRAIN_ENTRY;
}

const lineOf = (src, idx) => src.slice(0, idx).split('\n').length;
const files = walk(ROOT).map((f) => [path.relative(ROOT, f), f]);

test('every findKnowledge( call passes an explicit limit', () => {
  const bad = [];
  for (const [rel, abs] of files) {
    if (isBrainSource(rel, abs)) continue; // definition sites
    const src = fs.readFileSync(abs, 'utf8');
    const re = /findKnowledge\s*\(/g;
    let m;
    while ((m = re.exec(src))) {
      const lineStart = src.lastIndexOf('\n', m.index) + 1;
      const prefix = src.slice(lineStart, m.index);
      if (/(function|async)\s+$/.test(prefix)) continue; // a definition, not a call
      if (/^\s*\*|\/\/|\/\*/.test(prefix)) continue; // mention in a comment
      const args = balancedArgs(src, m.index + m[0].length - 1);
      if (args === null || !/\blimit\s*:|\blimit\s*[,}]/.test(args)) bad.push(`${rel}:${lineOf(src, m.index)}`);
    }
  }
  assert.deepEqual(bad, [], `findKnowledge calls without limit:\n${bad.join('\n')}`);
});

test('readers of the readFromClient style ("findKnowledge" via readBrain) also pass limit', () => {
  const bad = [];
  for (const [rel, abs] of files) {
    if (isBrainSource(rel, abs)) continue; // shadow-read bookkeeping, not a caller
    const src = fs.readFileSync(abs, 'utf8');
    const re = /['"]findKnowledge['"]\s*,\s*\[/g;
    let m;
    while ((m = re.exec(src))) {
      const args = balancedArgs(src, m.index + m[0].length - 1);
      if (args === null || !/\blimit\s*:/.test(args)) bad.push(`${rel}:${lineOf(src, m.index)}`);
    }
  }
  assert.deepEqual(bad, [], `readBrain('findKnowledge') without limit:\n${bad.join('\n')}`);
});

test('raw FROM knowledge SQL stays in the storage layer', () => {
  const bad = [];
  for (const [rel, abs] of files) {
    if (SQL_OK_PREFIXES.some((p) => rel === p || rel.startsWith(p))) continue;
    if (RAW_SQL_ALLOWLIST.has(rel)) continue;
    const lines = fs.readFileSync(abs, 'utf8').split('\n');
    lines.forEach((l, i) => { if (/\bfrom\s+knowledge\b/i.test(l)) bad.push(`${rel}:${i + 1}`); });
  }
  assert.deepEqual(bad, [], `raw FROM knowledge outside storage layer:\n${bad.join('\n')}`);
});
