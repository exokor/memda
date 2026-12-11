#!/usr/bin/env node
'use strict';

// Enforcement: a test that
// SIGKILLs a forked session-host worker skips that worker's shutdownOnSignal, so a node-pty
// spawn-helper still pre-exec is stranded as a ppid-1 orphan holding a PTY. The one legal
// way to kill a host is tests/helpers/session-host-kill.js's sigkillSessionHost(), which stops the
// host, kills its pre-exec children by observation, then kills the host.
//
// Rule (AST, not grep -- a string in a comment or in unrelated text must not trip it): inside any
// packages/ctm/{tests,tests-integration,tests-e2e}/**/*.js whose source mentions a session
// host worker, every STRING LITERAL 'SIGKILL' must either
//   (a) sit inside a sigkillSessionHost(...) call, or
//   (b) end its line with a `// host-kill: <reason>` comment.
// The lint names file:line and exits 1. Comments are not literals, so a prose mention of SIGKILL
// needs no annotation (the "comment only" rows).
//
// Scope: three markers, because the 11 host-forking files name the worker three ways -- the joined
// `workers/session-host` path, and either file name on its own as a path segment, as in
// `path.join(__dirname, '..', 'workers', 'session-host-pool-process.js')`.

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');
const walk = require('acorn-walk');

const ROOT = path.resolve(__dirname, '..');
const SCAN_DIRS = ['tests', 'tests-integration', 'tests-e2e'];
const HOST_PATH_MARKERS = ['workers/session-host', 'session-host-pool-process', 'session-host-process'];
const HOST_KILL_ANNOTATION = 'host-kill:';
const SIGKILL = 'SIGKILL';
const PARSE_OPTIONS = {
  ecmaVersion: 'latest',
  sourceType: 'script',
  locations: true,
  allowHashBang: true,
};

function listJsFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue; // RETHROW-free: a vanished scan dir is an empty scan, reported as `scanned` count
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        out.push(full);
      }
    }
  }
  return out;
}

function parseWithComments(source) {
  const comments = [];
  let ast;
  try {
    ast = acorn.parse(source, { ...PARSE_OPTIONS, onComment: comments });
  } catch {
    // RETRY as a module: tests/ is script-style today, but an ESM test must not escape the rule
    // by failing to parse as a script.
    comments.length = 0;
    ast = acorn.parse(source, { ...PARSE_OPTIONS, sourceType: 'module', onComment: comments });
  }
  return { ast, comments };
}

function insideHostKillCall(ancestors) {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const node = ancestors[i];
    if (node.type !== 'CallExpression') continue;
    const callee = node.callee;
    if (callee && callee.type === 'Identifier' && callee.name === 'sigkillSessionHost') return true;
  }
  return false;
}

function hasHostKillAnnotation(comments, literalEnd, line) {
  return comments.some((comment) => comment.type === 'Line'
    && comment.loc.start.line === line
    && comment.start >= literalEnd
    && comment.value.trim().startsWith(HOST_KILL_ANNOTATION));
}

function mentionsSessionHost(text) {
  return HOST_PATH_MARKERS.some((marker) => text.includes(marker));
}

// Returns [] when the source has nothing to check (no host fork) or passes.
function lintSource(source, { sourcePath = '<source>' } = {}) {
  const text = String(source || '');
  if (!mentionsSessionHost(text)) return [];
  const { ast, comments } = parseWithComments(text);
  const violations = [];
  walk.ancestor(ast, {
    Literal(node, _state, ancestors) {
      if (node.value !== SIGKILL) return;
      const line = node.loc.start.line;
      if (insideHostKillCall(ancestors || [])) return;
      if (hasHostKillAnnotation(comments, node.end, line)) return;
      violations.push({
        file: sourcePath,
        line,
        message: `${sourcePath}:${line}: bare '${SIGKILL}' -- kill the host through sigkillSessionHost() (tests/helpers/session-host-kill.js) so its pre-exec spawn-helper is signalled first, or annotate the line with // ${HOST_KILL_ANNOTATION} <reason>`,
      });
    },
  });
  return violations.sort((a, b) => a.line - b.line);
}

function lintTree(root = ROOT) {
  let scanned = 0;
  const failures = [];
  for (const dir of SCAN_DIRS) {
    for (const file of listJsFiles(path.join(root, dir))) {
      const source = fs.readFileSync(file, 'utf8');
      if (!mentionsSessionHost(source)) continue;
      scanned += 1;
      failures.push(...lintSource(source, { sourcePath: path.relative(root, file) }));
    }
  }
  return { scanned, failures };
}

function main() {
  const { scanned, failures } = lintTree(ROOT);
  if (failures.length) {
    process.stderr.write('[session-host-kill-lint] violations found:\n');
    for (const failure of failures) process.stderr.write(`  ${failure.message}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`[session-host-kill-lint] ok (${scanned} host-forking test files scanned)\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[session-host-kill-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { lintSource, lintTree, listJsFiles, mentionsSessionHost, ROOT, SCAN_DIRS, HOST_PATH_MARKERS, SIGKILL };
