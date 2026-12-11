#!/usr/bin/env node
'use strict';

// "no process on the gate's path
// chooses its own width" is a rule, not a hope -- this lint makes it
// enforceable. Two static rules:
//
//   Rule A: none of the three gate-lineage shell files may spawn a bare
//   `node --test ...` -- every one must be wrapped by tools/with-test-slots.js.
//   Rule B: os.availableParallelism( may appear only in the small,
//   explicitly allowlisted set of files that are ALLOWED to size a pool
//   themselves (the broker, its host sampler, and the two runners' own
//   documented fallback branches) -- lint/gate-width.allow.json (a
//   checked-in ratchet, born with this file, not hand-edited later).
//   Rule C (informational only): a package.json `test*` script that runs
//   `node --test` directly is fine for a developer's own `npm test` --
//   printed as INFO so the gate's own phases are visibly the only sanctioned
//   width path, never a FAIL.
//
// node tools/gate-width-lint.js [--root <dir>]

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode } = require('./lib/lint-mask');
const { binDirName } = require('../packages/shared/repo-root.js');

// The bin directory's NAME in THIS tree ('bin' in the tools checkout, 'tools' in the OSS
// export, which renames the directory) -- derived from this file's own location, never
// spelled: a literal 'bin' scans a directory that is not there in the export, so Rules B/E
// silently report nothing (the destination CI caught exactly that). A fixture tree that
// models the repository lays its bin dir out under this same name (binDirName(__dirname)
// there too), so the derived name is right for `--root <fixture>` as well.
const BIN_DIR_NAME = binDirName(__dirname);

const SHELL_FILES = [
  `${BIN_DIR_NAME}/test-gate.sh`,
  `${BIN_DIR_NAME}/pre-commit-hook.sh`,
  `${BIN_DIR_NAME}/nightly-gate.sh`,
];

const PACKAGE_JSON_FILES = [
  'packages/installer/package.json',
  'packages/shared/package.json',
  'packages/ctm/package.json',
  'packages/agent/package.json',
];

const AVAILABLE_PARALLELISM_SCAN_DIRS = [
  BIN_DIR_NAME,
  'packages/ctm/bin',
  'packages/agent/bin',
];
// packages/agent/tests/run-*.js only -- not every file under packages/agent/tests.
const AVAILABLE_PARALLELISM_SCAN_GLOB_DIRS = [
  { dir: 'packages/agent/tests', prefix: 'run-' },
];

const ALLOWLIST_PATH = 'lint/gate-width.allow.json';

const NODE_TEST_TOKEN_RE = /(^|[\s'"])--test([\s'"]|$)/;
const NODE_TOKEN_RE = /(^|[\s'"])node([\s'"]|$)/;

function parseArgs(argv) {
  const opts = { root: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root') opts.root = argv[++i];
  }
  return opts;
}

function readFileLines(filePath) {
  return fs.readFileSync(filePath, 'utf8').split('\n');
}

// A bash line continuation
// (a trailing `\` at end of line) joins onto the NEXT physical line before
// bash ever sees it as one command -- a bare `node --test` split across a
// continuation (`node \` / `  --test foo.test.js`) would otherwise never
// share a physical line with a `with-test-slots.js` mention earlier in the
// same logical command, evading Rule A entirely. Builds one "logical line"
// per continued run of physical lines (backslash + trailing whitespace
// replaced by a single space, so tokens never fuse across the join), tagged
// with the STARTING physical line number of that logical line -- that is
// what a violation reports, since that's where `node` (or the wrapper
// invocation) actually begins.
function buildLogicalLines(lines) {
  const logical = [];
  let i = 0;
  while (i < lines.length) {
    const startLine = i + 1;
    let text = lines[i];
    while (/\\\s*$/.test(text) && i + 1 < lines.length) {
      text = `${text.replace(/\\\s*$/, '')} ${lines[i + 1]}`;
      i += 1;
    }
    logical.push({ text, startLine });
    i += 1;
  }
  return logical;
}

// Rule A: a logical line with a bare `node ... --test ...` token sequence not
// preceded, on that same logical line, by `with-test-slots.js`.
function scanShellFile(root, relPath, violations) {
  const fullPath = path.join(root, relPath);
  let lines;
  try {
    lines = readFileLines(fullPath);
  } catch {
    return; // a shell file that doesn't exist in this tree is not this lint's concern
  }
  for (const { text, startLine } of buildLogicalLines(lines)) {
    const testMatch = NODE_TEST_TOKEN_RE.exec(text);
    if (!testMatch) continue;
    if (!NODE_TOKEN_RE.test(text)) continue;
    const testIdx = testMatch.index;
    const wrapperIdx = text.indexOf('with-test-slots.js');
    if (wrapperIdx === -1 || wrapperIdx > testIdx) {
      violations.push({
        file: relPath,
        line: startLine,
        reason: 'bare `node --test` not wrapped by with-test-slots.js',
      });
    }
  }
}

function loadAllowlist(root) {
  const fullPath = path.join(root, ALLOWLIST_PATH);
  try {
    const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    const list = Array.isArray(parsed.availableParallelism) ? parsed.availableParallelism : [];
    return new Set(list.map((p) => p.replace(/\\/g, '/')));
  } catch {
    return new Set();
  }
}

function listJsFiles(root, relDir) {
  const fullDir = path.join(root, relDir);
  let entries;
  try {
    entries = fs.readdirSync(fullDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => `${relDir}/${entry.name}`);
}

// Rule B: `os.availableParallelism(` may appear only in the allowlisted files.
function scanAvailableParallelism(root, violations) {
  const allowlist = loadAllowlist(root);
  const candidates = [];
  for (const dir of AVAILABLE_PARALLELISM_SCAN_DIRS) candidates.push(...listJsFiles(root, dir));
  for (const { dir, prefix } of AVAILABLE_PARALLELISM_SCAN_GLOB_DIRS) {
    candidates.push(...listJsFiles(root, dir).filter((rel) => path.basename(rel).startsWith(prefix)));
  }
  for (const relPath of candidates) {
    if (allowlist.has(relPath)) continue;
    let lines;
    try {
      // Comments and string literals (including this file's own prose and
      // diagnostic-message text about availableParallelism) must never trip
      // Rule B -- only a real call in live code counts.
      lines = maskNonCode(fs.readFileSync(path.join(root, relPath), 'utf8')).split('\n');
    } catch {
      continue;
    }
    lines.forEach((line, idx) => {
      if (line.includes('availableParallelism(')) {
        violations.push({
          file: relPath,
          line: idx + 1,
          reason: 'os.availableParallelism( used outside the gate-width allowlist (lint/gate-width.allow.json)',
        });
      }
    });
  }
}

const BROWSER_SELECTION_FILE = 'tools/test-browser-selection.js';

// Rule D: the selected-browser script may not start its shards with a
// `Promise.all(... execute( ...)` fan-out (the pre-admission shape: every
// shard at once under one lease). Shards run through the admitted-runner
// queue, whose width the broker decides. Fails closed, naming the line.
function scanBrowserSelection(root, violations, relPath = BROWSER_SELECTION_FILE) {
  let source;
  try {
    source = maskNonCode(fs.readFileSync(path.join(root, relPath), 'utf8'));
  } catch {
    return; // a tree without the script is not this lint's concern
  }
  const callRe = /Promise\.all\s*\(/g;
  let match;
  while ((match = callRe.exec(source))) {
    let depth = 1;
    let i = match.index + match[0].length;
    for (; i < source.length && depth > 0; i += 1) {
      if (source[i] === '(') depth += 1;
      else if (source[i] === ')') depth -= 1;
    }
    if (/\bexecute\s*\(/.test(source.slice(match.index + match[0].length, i))) {
      violations.push({
        file: relPath,
        line: source.slice(0, match.index).split('\n').length,
        reason: 'Promise.all( over execute( starts every shard at once; run shards through the broker-admitted runner queue',
      });
    }
  }
}

// Rule E: the browser shard resource vector (3 cpu slots, 3 GiB) lives in
// exactly one place (tools/with-test-slots.js); test-browser-selection.js must
// consume the named constants and no other tools/ file may repeat the literals.
function scanBrowserShardVector(root, violations, relPath = BROWSER_SELECTION_FILE, ownerRel = 'tools/with-test-slots.js') {
  const literalRe = /1536\s*\*\s*1024\s*\*\s*1024|\b3\s*\*\s*1024\s*\*\*\s*3\b/;
  const binDir = path.join(root, BIN_DIR_NAME);
  let names;
  try { names = fs.readdirSync(binDir).filter((n) => n.endsWith('.js')); } catch { return; }
  for (const name of names) {
    const rel = `${BIN_DIR_NAME}/${name}`;
    if (rel === ownerRel) continue;
    let source;
    try { source = maskNonCode(fs.readFileSync(path.join(binDir, name), 'utf8')); } catch { continue; }
    const m = literalRe.exec(source);
    if (m) {
      violations.push({ file: rel, line: source.slice(0, m.index).split('\n').length,
        reason: `browser shard vector literal duplicated; import BROWSER_SHARD_CPU_SLOTS/BROWSER_SHARD_MEMORY_BYTES from ${ownerRel}` });
    }
  }
  let selection;
  try { selection = fs.readFileSync(path.join(root, relPath), 'utf8'); } catch { return; }
  if (!/BROWSER_SHARD_CPU_SLOTS/.test(selection) || !/BROWSER_SHARD_MEMORY_BYTES/.test(selection)) {
    violations.push({ file: relPath, line: 1, reason: 'must consume BROWSER_SHARD_CPU_SLOTS and BROWSER_SHARD_MEMORY_BYTES from tools/with-test-slots.js' });
  }
}

// Rule C: informational only -- a `test*` package.json script running
// `node --test` directly. Never a violation.
function collectInfoScripts(root) {
  const infos = [];
  for (const relPath of PACKAGE_JSON_FILES) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(root, relPath), 'utf8'));
    } catch {
      continue;
    }
    const scripts = parsed.scripts || {};
    for (const [name, cmd] of Object.entries(scripts)) {
      if (!name.startsWith('test')) continue;
      if (typeof cmd === 'string' && NODE_TEST_TOKEN_RE.test(cmd) && NODE_TOKEN_RE.test(cmd)) {
        infos.push({ file: relPath, script: name, cmd });
      }
    }
  }
  return infos;
}

function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const root = path.resolve(opts.root);
  const violations = [];

  for (const relPath of SHELL_FILES) scanShellFile(root, relPath, violations);
  scanAvailableParallelism(root, violations);
  scanBrowserSelection(root, violations);
  scanBrowserShardVector(root, violations);

  for (const violation of violations) {
    console.error(`[gate-width-lint] FAIL ${violation.file}:${violation.line} ${violation.reason}`);
  }
  for (const info of collectInfoScripts(root)) {
    console.log(`[gate-width-lint] INFO ${info.file} script "${info.script}" runs node --test directly (developer-only path, not the gate's)`);
  }

  if (violations.length) {
    process.exitCode = 1;
    return;
  }
  console.log('[gate-width-lint] OK');
  process.exitCode = 0;
}

if (require.main === module) main();

module.exports = {
  main, scanShellFile, scanAvailableParallelism, scanBrowserSelection, scanBrowserShardVector, collectInfoScripts, loadAllowlist, buildLogicalLines,
};
