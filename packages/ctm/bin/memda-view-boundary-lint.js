#!/usr/bin/env node
'use strict';

// View-boundary lint.
//
// The redesigned Memda client has ONE network seam — public/js/memda/transport.js —
// and every mounted view receives it (plus an AbortSignal and a generation-guarded
// ctx) from the shell. Any other file under public/js/memda/** that reaches for the
// network or for the global `#memda-body` node re-introduces the cross-view write
// bug the shell exists to prevent, so this lint fails the build.
//
// Rules: fetch(, XMLHttpRequest, MD.api, window.api, getElementById('memda-body'),
//        and any `surface === '...'` / `surface == '...'` capability gate.
// transport.js is the single explicit, test-pinned exemption.
//
// Usage: node bin/memda-view-boundary-lint.js [--root <dir>]

const fs = require('node:fs');
const path = require('node:path');
const { stripComments } = require('../../../tools/lib/lint-mask.js');

function parseRoot(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--root') return path.resolve(argv[index + 1] || '.');
    const inline = /^--root=(.*)$/.exec(argv[index]);
    if (inline) return path.resolve(inline[1]);
  }
  return path.resolve(__dirname, '..');
}

const EXEMPT_FILES = new Set(['transport.js']);

const RULES = [
  { kind: 'fetch', re: /\bfetch\s*\(/g },
  { kind: 'xhr', re: /\bXMLHttpRequest\b/g },
  { kind: 'md-api', re: /\bMD\s*\.\s*api\b/g },
  { kind: 'window-api', re: /\bwindow\s*\.\s*api\b/g },
  { kind: 'global-body', re: /getElementById\s*\(\s*(['"])memda-body\1\s*\)/g },
  { kind: 'surface-gate', re: /\bsurface\s*===?\s*(['"])/g },
];

function targetFiles(root) {
  const dir = path.join(root, 'public', 'js', 'memda');
  const files = [];
  const visit = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && entry.name.endsWith('.js')) files.push(file);
    }
  };
  if (fs.existsSync(dir)) visit(dir);
  return files.sort();
}

function lineNumberAt(source, offset) {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (source.charCodeAt(index) === 10) line += 1;
  }
  return line;
}

function scanFile(file, rel) {
  const raw = fs.readFileSync(file, 'utf8');
  const masked = stripComments(raw);
  const failures = [];
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    let match;
    while ((match = rule.re.exec(masked))) {
      failures.push({ rel, line: lineNumberAt(masked, match.index), kind: rule.kind });
    }
  }
  return failures;
}

function scan(root) {
  const failures = [];
  for (const file of require('../../../tools/split-file/browser-consumer-roles').memdaViewFiles(root, targetFiles(root))) {
    const rel = path.relative(root, file);
    if (EXEMPT_FILES.has(path.basename(file))) continue;
    failures.push(...scanFile(file, rel));
  }
  return failures.sort((a, b) => (a.rel === b.rel ? a.line - b.line : a.rel.localeCompare(b.rel)));
}

function run(options) {
  options = options || {};
  const root = path.resolve(options.root || path.resolve(__dirname, '..'));
  const failures = scan(root);
  if (failures.length) {
    const lines = failures.map((f) => `${f.rel}:${f.line}: ${f.kind}`);
    return { ok: false, output: ['[memda-view-boundary-lint] failed'].concat(lines.map((line) => '  - ' + line)).join('\n') };
  }
  return { ok: true, output: '[memda-view-boundary-lint] ok' };
}

if (require.main === module) {
  const result = run({ root: parseRoot(process.argv.slice(2)) });
  if (result.ok) console.log(result.output);
  else console.error(result.output);
  process.exitCode = result.ok ? 0 : 1;
}

module.exports = { run, scan, parseRoot, RULES, EXEMPT_FILES };
