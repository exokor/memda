'use strict';

// Guard against a NEW wholesale identity-erasure migration reappearing. The
// startup-task-to-fresh-session migration helper (its only caller had already
// been removed) ran
// `DELETE FROM agent_sessions WHERE ctm_session_id = ?` unconditionally — erasing every
// agent identity for a tab instead of re-pointing the specific self-linked row. This test
// fails on ANY future `DELETE FROM agent_sessions WHERE ctm_session_id` outside a reviewed
// allowlist of today's known, narrowly-scoped delete paths.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

// name -> one-line reason this function is allowed to delete agent_sessions rows by
// ctm_session_id without being the erroneous wholesale-erasure pattern.
const ALLOWLIST = new Map([
  ['deleteAgentSessionForCtm', 'db.js — targeted single-row delete (ctm_session_id AND agent_session_id both required in the WHERE clause); the user-initiated per-thread delete path, not a wholesale erasure of a tab\'s identity'],
]);

function listTargetFiles() {
  const files = [path.join(ROOT, 'server.js'), path.join(ROOT, 'db.js')];
  const libDir = path.join(ROOT, 'lib');
  for (const entry of fs.readdirSync(libDir)) {
    if (entry.endsWith('.js')) files.push(path.join(libDir, entry));
  }
  return files;
}

const DELETE_RE = /DELETE\s+FROM\s+agent_sessions\s+WHERE\s+ctm_session_id/gi;

// Same house-style top-level-function boundary as tests/codex-thread-ownership-single-source.test.js
// and tests/main-loop-restart-regressions.test.js's functionSource(): slice from a
// top-level `function name(` to the start of the next one (or EOF).
const FN_HEAD_RE = /^(?:async\s+function\s+([A-Za-z0-9_$]+)\s*\(|function\s+([A-Za-z0-9_$]+)\s*\()/gm;

function buildFunctionIndex(source) {
  FN_HEAD_RE.lastIndex = 0;
  const heads = [];
  let m;
  while ((m = FN_HEAD_RE.exec(source))) {
    heads.push({ name: m[1] || m[2], index: m.index });
  }
  return heads.map((h, i) => ({
    name: h.name,
    start: h.index,
    end: i + 1 < heads.length ? heads[i + 1].index : source.length,
  }));
}

function enclosingFunctionName(functionIndex, index) {
  let best = null;
  for (const fn of functionIndex) {
    if (fn.start > index) break;
    if (index < fn.end) best = fn.name;
  }
  return best || '(top-level)';
}

function scanForWholesaleErasure(source, allowlist) {
  const functionIndex = buildFunctionIndex(source);
  const hits = new Map();
  DELETE_RE.lastIndex = 0;
  let m;
  while ((m = DELETE_RE.exec(source))) {
    const name = enclosingFunctionName(functionIndex, m.index);
    if (allowlist.has(name) || hits.has(name)) continue;
    hits.set(name, source.slice(Math.max(0, m.index - 10), m.index + 80).replace(/\s+/g, ' '));
  }
  return [...hits.entries()].map(([fn, snippet]) => ({ function: fn, snippet }));
}

test('no new wholesale DELETE FROM agent_sessions WHERE ctm_session_id outside the reviewed allowlist', () => {
  const violations = [];
  for (const filePath of listTargetFiles()) {
    const source = fs.readFileSync(filePath, 'utf8');
    for (const hit of scanForWholesaleErasure(source, ALLOWLIST)) {
      violations.push({ file: path.relative(ROOT, filePath), ...hit });
    }
  }
  assert.deepStrictEqual(
    violations,
    [],
    `wholesale agent_sessions erasure found outside the allowlist:\n${
      violations.map(v => `  ${v.file} :: ${v.function}() :: ${v.snippet}`).join('\n')
    }`,
  );
});
