'use strict';

// meta-test for bin/shell-deny-lint.js. Proves the lint actually catches a
// regression to the legacy bare `analysis.denied` throw/return shape in
// packages/agent/tools/local-tools.js, not just the older `!analysis.allowed`
// ceiling it already guarded.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { lintShellDenyFiles, DEFAULT_FILES } = require('../bin/shell-deny-lint');

let tmpDir;

test.before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-deny-lint-test-'));
});

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('the real tree passes with zero failures', () => {
  const failures = lintShellDenyFiles(DEFAULT_FILES);
  assert.deepEqual(failures, []);
});

test('mutation: a re-inserted bare `analysis.denied` throw is caught', () => {
  const realLocalTools = DEFAULT_FILES.find((f) => f.endsWith('local-tools.js'));
  const source = fs.readFileSync(realLocalTools, 'utf8');
  const mutated = `${source}\n// mutation: legacy bare denial shape reintroduced\nif (analysis.denied) throw new Error(analysis.reason);\n`;
  const mutatedPath = path.join(tmpDir, 'local-tools.js');
  fs.writeFileSync(mutatedPath, mutated);

  const failures = lintShellDenyFiles([mutatedPath]);
  assert.ok(failures.length > 0, 'lint should flag the reintroduced bare analysis.denied throw');
  assert.match(failures[0], /local-tools\.js matches/);
});

test('mutation: a re-inserted bare `analysis.denied` return is caught', () => {
  const realLocalTools = DEFAULT_FILES.find((f) => f.endsWith('local-tools.js'));
  const source = fs.readFileSync(realLocalTools, 'utf8');
  const mutated = `${source}\n// mutation: legacy bare denial shape reintroduced\nif (analysis.denied) return { ok: false, error: analysis.reason };\n`;
  const mutatedPath = path.join(tmpDir, 'local-tools-return.js');
  fs.writeFileSync(mutatedPath, mutated);

  const failures = lintShellDenyFiles([mutatedPath]);
  assert.ok(failures.length > 0, 'lint should flag the reintroduced bare analysis.denied return');
});

test('unmutated copy of local-tools.js still passes', () => {
  const realLocalTools = DEFAULT_FILES.find((f) => f.endsWith('local-tools.js'));
  const source = fs.readFileSync(realLocalTools, 'utf8');
  const cleanPath = path.join(tmpDir, 'local-tools-clean.js');
  fs.writeFileSync(cleanPath, source);

  const failures = lintShellDenyFiles([cleanPath]);
  assert.deepEqual(failures, []);
});

test('mutation: an analyzer heuristic that assigns denied=true without authority is caught', () => {
  const realAnalyzer = DEFAULT_FILES.find((f) => f.endsWith('shell-analyzer.js'));
  assert.ok(realAnalyzer, 'analyzer must be part of the authority lint');
  const source = fs.readFileSync(realAnalyzer, 'utf8');
  const mutatedPath = path.join(tmpDir, 'shell-analyzer.js');
  fs.writeFileSync(mutatedPath, `${source}\nfunction heuristicRegression(result) { result.denied = true; }\n`);
  const failures = lintShellDenyFiles([mutatedPath]);
  assert.ok(failures.some((failure) => /verdict authority/.test(failure)));
});

test('mutation: compatibility verdict implementations cannot lose their deprecation ceiling', () => {
  for (const basename of ['shell-analyzer.js', 'permission-rules.js']) {
    const realFile = DEFAULT_FILES.find((file) => file.endsWith(basename));
    const source = fs.readFileSync(realFile, 'utf8').replace('/* verdict-authority: deprecated-compat */', '');
    const mutatedPath = path.join(tmpDir, basename);
    fs.writeFileSync(mutatedPath, source);
    const failures = lintShellDenyFiles([mutatedPath]);
    assert.ok(failures.some((failure) => /unmarked compatibility verdict implementation/.test(failure)));
  }
});
