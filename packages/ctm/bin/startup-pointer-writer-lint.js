#!/usr/bin/env node
'use strict';

// Startup-pointer-writer lint.
//
// The Codex resume pointer in startup_tasks.args decides what a cold restore launches. Exactly one
// writer may move it: db.updateStartupTaskAgentSession, because it runs `resumesCandidateFork`
// (lib/lead-model-transition-store.js:719-727) and keeps the SOURCE pointer
// while a lead-model transition is still active. A raw `UPDATE startup_tasks SET args …` anywhere
// else silently re-opens the half-switch: session-integrity.js's 30-minute stale-target
// pass picked the newest transcript row — the uncommitted fork — and re-pointed the restart at it.
//
// Usage:
//   node bin/startup-pointer-writer-lint.js [--root <dir>]
// Scans `<root>/lib/**/*.js`, `<root>/server.js` and `<root>/*.js`. Exit 0 when clean, 1 listing
// `file:line` for every raw pointer write outside the allow-list. Config-free by design: the
// allow-list below is the whole configuration, one line of reason per entry.

const fs = require('node:fs');
const path = require('node:path');

// The raw-writer regex. On purpose this matches the SQL TEXT of a pointer write, not a call, so a
// new writer has to be allow-listed here (with a reason) rather than quietly added.
// A literal column list (`UPDATE startup_tasks SET … args = ?`) and the fragment a templated
// column list is built from (`'args = ?'`, the shape db.js's guarded writer and the old
// session-integrity writer both used) are the two ways a raw pointer write is spelled.
const RAW_WRITER = /UPDATE\s+startup_tasks\s+SET\b.*\bargs\s*=|['"]args\s*=\s*\?['"]/i;

// Project-relative paths allowed to carry that SQL. One line of reason each — a new entry means a
// new legitimate writer, and the reviewer must be able to see why.
const ALLOWED = new Map([
  ['db.js', 'owns updateStartupTaskAgentSession, the guarded writer itself (resumesCandidateFork)'],
  ['lib/lead-model-transition-store.js', 'the transition commit is the one writer that may move the pointer while the transition is active'],
]);

const EXT = '.js';

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : null;
}

function walk(current, files = []) {
  let entries;
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return files; // expected: another run removed the dir mid-walk
    throw error;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.isFile() && path.extname(entry.name) === EXT) files.push(full);
  }
  return files;
}

// The scan set: `<root>/lib/**/*.js`, `<root>/server.js`, `<root>/*.js`.
function scanTargets(root) {
  const targets = [];
  for (const dir of ['lib', 'workers', 'scripts']) {
    const full = path.join(root, dir);
    if (fs.existsSync(full)) targets.push(...walk(full));
  }
  let topLevel = [];
  try {
    topLevel = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return targets; // expected: a caller-supplied root that does not exist
    throw error;
  }
  for (const entry of topLevel) {
    if (!entry.isFile() || path.extname(entry.name) !== EXT) continue;
    targets.push(path.join(root, entry.name));
  }
  return targets;
}

// Every raw pointer write under `root`, as `<file>:<line>` relative to `root`.
function lintRoot(root) {
  const resolvedRoot = path.resolve(root);
  const failures = [];
  let scanned = 0;
  for (const file of scanTargets(resolvedRoot)) {
    const rel = path.relative(resolvedRoot, file).split(path.sep).join('/');
    scanned += 1;
    if (ALLOWED.has(rel)) continue;
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      if (!RAW_WRITER.test(lines[index])) continue;
      failures.push({ file: rel, line: index + 1, message: `${rel}:${index + 1}` });
    }
  }
  return { root: resolvedRoot, scanned, failures };
}

function main() {
  const args = process.argv.slice(2);
  const root = path.resolve(option(args, '--root') || path.join(__dirname, '..'));
  if (!fs.existsSync(root)) {
    process.stderr.write(`[startup-pointer-writer-lint] scan root does not exist: ${root}\n`);
    process.exitCode = 1;
    return;
  }
  const { scanned, failures } = lintRoot(root);
  if (failures.length) {
    process.stderr.write(`[startup-pointer-writer-lint] failed -- ${failures.length} raw startup pointer write(s) outside the guarded writer\n`);
    for (const failure of failures) process.stderr.write(`  - ${failure.message}\n`);
    process.stderr.write('  write the pointer through db.updateStartupTaskAgentSession, or allow-list the file in this lint with a one-line reason\n');
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`[startup-pointer-writer-lint] ok (${scanned} files scanned, no raw startup_tasks pointer write outside ${[...ALLOWED.keys()].join(', ')})\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[startup-pointer-writer-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { lintRoot, RAW_WRITER, ALLOWED };
