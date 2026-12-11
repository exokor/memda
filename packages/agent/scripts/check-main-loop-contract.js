#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { validateExemptions } = require('../lib/foreground-contract');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
};
const ledgerPath = path.resolve(option('--ledger') || path.join(ROOT, 'config', 'main-loop-exemptions.json'));
const requestedFiles = option('--files');
const DEFAULT_ZONES = [
  'api-memda.js',
  'server.js',
  'chat.js',
  'http/chat-api.js',
  'session-files.js',
  'chat/attachment-storage.js',
  'chat/code-review-context.js',
  'runtime/shadow.js',
  'routing/workflow-runner.js',
  'routing/workflow-runtime.js',
  'coding-orchestrator.js',
  'coding/snapshot-service.js',
  'tools/snapshot.js',
  'tools/file-tracker.js',
  'llm/provider-detector.js',
  'memory/conversation-subscriber.js',
  'lib/resource-governor.js',
  'lib/model-admin-proxy.js',
  'lib/isolated-http-handler.js',
  'lib/isolated-local-tool.js',
];
const zones = requestedFiles
  ? requestedFiles.split(',').map((file) => path.resolve(file))
  : DEFAULT_ZONES.map(file => path.join(ROOT, file));

const RULES = {
  sync_io: /\b(?:access|appendFile|chmod|chown|close|copyFile|cp|exists|fchmod|fchown|fdatasync|fstat|fsync|ftruncate|futimes|glob|lchmod|lchown|link|lstat|lutimes|mkdir|mkdtemp|open|opendir|read|readdir|readFile|readlink|readv|realpath|rename|rm|rmdir|stat|statfs|symlink|truncate|unlink|utimes|write|writeFile|writev|execFile|exec|spawn)Sync\s*\(/g,
  direct_db: /(?:\bbrain\??\.getDb|\bgetReadDb)\s*\(/g,
  better_sqlite3: /require\s*\(\s*['"]better-sqlite3['"]\s*\)/g,
  unbounded_brain_read: /\bbrain\??\.(?:list|search|query|find|scan)[A-Z]\w*\s*\(/g,
};

function requestDispatcherRequires(source, rel) {
  if (rel !== 'server.js') return 0;
  const start = source.indexOf('const server = http.createServer');
  const end = source.indexOf('// Retry with exponential backoff', start);
  if (start < 0 || end < 0) return 0;
  return countMatches(source.slice(start, end), /require\s*\(\s*['"]\.\.?\//g);
}

function loadLedger() {
  const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  const entries = [
    ...(parsed.foreground_sync || []),
    ...(parsed.static_zones || []),
    ...(parsed.scheduler_local_fallback || []),
  ];
  const errors = validateExemptions(entries);
  if (errors.length) throw new Error(`Invalid main-loop exemption ledger: ${errors.join('; ')}`);
  return parsed;
}

function relative(file) {
  const rel = path.relative(ROOT, file);
  return rel.startsWith('..') ? path.basename(file) : rel;
}

function countMatches(source, pattern) {
  return Array.from(source.matchAll(pattern)).length;
}

function main() {
  const ledger = loadLedger();
  const violations = [];
  for (const file of zones) {
    const source = fs.readFileSync(file, 'utf8');
    const rel = relative(file);
    const exemption = (ledger.static_zones || []).find((entry) => entry.file === rel);
    for (const [rule, pattern] of Object.entries(RULES)) {
      const count = countMatches(source, pattern);
      const allowed = Number(exemption?.allow?.[rule]) || 0;
      if (count > allowed) violations.push(`${rel}: ${rule} count ${count} exceeds reviewed baseline ${allowed}`);
    }
    const requestRequires = requestDispatcherRequires(source, rel);
    if (requestRequires > 0) {
      violations.push(`${rel}: request_relative_require count ${requestRequires} exceeds reviewed baseline 0`);
    }
  }
  if (violations.length) {
    process.stderr.write(`${violations.join('\n')}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`main-loop contract ok (${zones.length} zones)\n`);
}

try { main(); }
catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
