'use strict';

// Enforcement: no `.env` reader or writer may build its repo root from a hand-counted `__dirname`
// depth again.
//
// Two shapes this fails on:
// (a) a depth expression handed to `resolveEnvFilePath` as `repoRoot`;
// (b) a `.env` path built as `path.resolve(__dirname, '..', …)` directly.
//
// The scan covers every non-test `.js` file under packages/ctm/, packages/agent/, packages/shared/ and tools.
// Directory names the exporter itself never ships (packages/installer/lib/build-surface.js's
// REJECTED_DIRECTORY_NAMES — docs/tests/eval/lint/…) are skipped for the same reason.
//
// `OWNED_ELSEWHERE` below is NOT a silent baseline: it names findings this work item may not edit
// (owned by a follow-up), and every entry is re-checked — if a listed file stops matching the old
// pattern, this test FAILS so the entry cannot rot after the lead converts it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const SCAN_ROOTS = ['packages/ctm', 'packages/agent', 'packages/shared', 'tools'];

// packages/installer/lib/build-surface.js REJECTED_DIRECTORY_NAMES, plus the VCS/dependency dirs.
const SKIP_DIRS = new Set([
  '.deflake', '.git', '.nightly', '.worktrees', 'backups', 'coverage', 'docs', 'eval', 'lint',
  'node_modules', 'test', 'test-results', 'tests', 'tests-e2e', 'tests-integration', 'tests-slow',
]);

// (a) a `repoRoot:` handed to resolveEnvFilePath, whose value is a `resolve(__dirname, …)` depth.
const REPO_ROOT_DEPTH = /\brepoRoot:\s*[^\n]*?\bresolve\(\s*(?:_deps\.)?__dirname\b/;
// (b) a `.env` path built from __dirname + a `..` depth instead of packages/shared/repo-root.js.
const ENV_FROM_DEPTH = /\bresolve\(\s*(?:_deps\.)?__dirname\b[^)\n]*['"]\.env['"]/;

// Findings this work item does not own. Each is one line of the same form; the lead converts them
// (see the report). Kept explicit so the debt is visible and self-clearing — never a silent skip.
const OWNED_ELSEWHERE = Object.freeze({});

// Comment-only lines are blanked first: several modules document the OLD form right beside the new
// one (e.g. "which resolveEnvFilePath({ repoRoot: path.resolve(__dirname, '..') }) needs"), and a
// prose mention is not a call site.
function stripCommentLines(source) {
  return source.split('\n').map((line) => {
    const trimmed = line.trimStart();
    return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*') ? '' : line;
  }).join('\n');
}

// The argument text of every `resolveEnvFilePath(` call in `source`, paren-balanced so a multi-line
// call is read the same as the one-liners the repo actually writes.
function resolveEnvCallArgs(source) {
  const haystack = 'resolveEnvFilePath(';
  const spans = [];
  for (let idx = source.indexOf(haystack); idx !== -1; idx = source.indexOf(haystack, idx + haystack.length)) {
    let depth = 0;
    let i = idx + haystack.length - 1;
    for (; i < source.length; i += 1) {
      if (source[i] === '(') depth += 1;
      else if (source[i] === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    spans.push(source.slice(idx, i + 1));
  }
  return spans;
}

function scanSource(source) {
  const findings = [];
  const scanned = stripCommentLines(source);
  for (const text of scanned.split('\n')) {
    if (ENV_FROM_DEPTH.test(text)) findings.push(text);
  }
  for (const span of resolveEnvCallArgs(scanned)) {
    if (REPO_ROOT_DEPTH.test(span)) findings.push(span);
  }
  return findings;
}

function scanTree(root) {
  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        files.push(full);
      }
    }
  }(root));
  const findings = new Map();
  for (const file of files) {
    const hits = scanSource(fs.readFileSync(file, 'utf8'));
    if (hits.length) findings.set(path.relative(REPO_ROOT, file).split(path.sep).join('/'), hits);
  }
  return findings;
}

test('the fixture the lint exists for: the old depth pattern is reported', () => {
  const old = [
    "const envPath = resolveEnvFilePath({ repoRoot: path.resolve(__dirname, '..'), dataDir: CONFIG_DIR });",
    "const envPath = _deps.resolveEnvFilePath({ repoRoot: _deps.path.resolve(_deps.__dirname, '..'), dataDir: _deps.CONFIG_DIR });",
    "const envPath = path.resolve(__dirname, '..', '..', '.env');",
    "const envPath = require('path').resolve(__dirname, '..', '..', '.env');",
  ];
  for (const line of old) assert.equal(scanSource(line).length, 1, `must be flagged: ${line}`);
});

test('the fixture: the new marker-based form is NOT reported', () => {
  const fresh = [
    "const envPath = resolveEnvFilePath({ repoRoot: resolveRepoRoot(__dirname), dataDir: CONFIG_DIR });",
    "const envPath = _deps.resolveEnvFilePath({ repoRoot: _deps.resolveRepoRoot(_deps.__dirname), dataDir: _deps.CONFIG_DIR });",
    "const envPath = path.join(resolveRepoRoot(__dirname), '.env');",
    "const _envPath = path.join(resolveRepoRoot(__dirname), '.env');",
 // A `repoRoot:` depth used for something that is NOT the .env file stays legal.
    "const sampler = createSampler({ repoRoot: path.resolve(__dirname, '..') });",
  ];
  for (const line of fresh) assert.equal(scanSource(line).length, 0, `must not be flagged: ${line}`);
});

test('no non-test .js file under the scan roots rebuilds a .env path from __dirname depth', () => {
  const findings = new Map();
  for (const root of SCAN_ROOTS) {
    for (const [file, hits] of scanTree(path.join(REPO_ROOT, root))) findings.set(file, hits);
  }
 // Staleness guard: a listed file that no longer has the old pattern fails the run, so the debt
 // list can only shrink.
  for (const file of Object.keys(OWNED_ELSEWHERE)) {
    assert.ok(findings.has(file),
      `${file} no longer matches the old pattern — remove it from OWNED_ELSEWHERE`);
  }
  const offenders = [...findings.keys()].filter((file) => !Object.prototype.hasOwnProperty.call(OWNED_ELSEWHERE, file));
  assert.deepEqual(offenders, [],
    `these files build a .env repo root from __dirname depth; use packages/shared/repo-root.js:\n  ${offenders.join('\n  ')}`);
});
