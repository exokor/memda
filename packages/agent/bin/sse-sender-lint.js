#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_ROOT = path.resolve(__dirname, '..');
const ALLOWLIST_PATH = path.join(DEFAULT_ROOT, 'lint', 'sse-sender-allowlist.json');
const EXCLUDED_DIRS = new Set(['node_modules', 'test', 'tests', 'tests-integration', 'tests-e2e']);
const HAND_ROLLED_WRITER = /res\.write\s*\(\s*(?:['"]data:\s*['"]\s*\+\s*JSON\.stringify\s*\(|`(?=[^`]*(?:event|data):)[^`]*\$\{\s*JSON\.stringify\s*\()/gs;

function parseRoot(argv) {
  const index = argv.indexOf('--root');
  return index >= 0 && argv[index + 1] ? path.resolve(argv[index + 1]) : DEFAULT_ROOT;
}

function collectJavaScriptFiles(root) {
  const files = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && EXCLUDED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && entry.name.endsWith('.js')) files.push(full);
    }
  };
  visit(root);
  return files;
}

function findViolations(root) {
  const violations = [];
  for (const file of collectJavaScriptFiles(root)) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    if (relative === 'lib/sse-sender.js') continue;
    const source = fs.readFileSync(file, 'utf8');
    HAND_ROLLED_WRITER.lastIndex = 0;
    for (let match = HAND_ROLLED_WRITER.exec(source); match; match = HAND_ROLLED_WRITER.exec(source)) {
      const line = source.slice(0, match.index).split('\n').length;
      violations.push({ file: relative, line });
    }
  }
  return violations;
}

function main() {
  const root = parseRoot(process.argv.slice(2));
  const allowlist = fs.existsSync(ALLOWLIST_PATH)
    ? JSON.parse(fs.readFileSync(ALLOWLIST_PATH, 'utf8'))
    : {};
  const violations = findViolations(root);
  const byFile = new Map();
  for (const violation of violations) {
    if (!byFile.has(violation.file)) byFile.set(violation.file, []);
    byFile.get(violation.file).push(violation);
  }
  const failures = [];
  for (const [file, entries] of byFile) {
    const ceiling = Number(allowlist[file] || 0);
    if (entries.length > ceiling) failures.push(...entries.slice(ceiling));
  }
  if (failures.length) {
    for (const failure of failures) {
      process.stderr.write(`${failure.file}:${failure.line}: hand-rolled SSE event writer; use lib/sse-sender.js\n`);
    }
    process.stderr.write(`SSE sender lint failed with ${failures.length} violation(s).\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`SSE sender lint passed (${violations.length} hand-rolled writer(s)).\n`);
}

main();
