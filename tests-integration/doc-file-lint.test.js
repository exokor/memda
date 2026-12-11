'use strict';
// @test-inputs: ../tools/doc-file-lint.js ../tools/git-test-env.js ../packages/shared/repo-root.js

// Integration tier for tools/doc-file-lint.js. Every fixture is a real, index-backed git repo in a
// temp dir (the lint enumerates with `git ls-files` / `git diff --cached`), so the --staged, --tree,
// paths and --rev modes are exercised end to end. No real HOME is read and every git spawn goes
// through tools/git-test-env.js. Every planted path is synthetic and generic; this file never names a
// private path.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { binScript } = require('../packages/shared/repo-root');
const { sanitizedGitEnv } = require('../tools/git-test-env');

const LINT = binScript('doc-file-lint.js', __dirname);
const REPO_ROOT = path.resolve(__dirname, '..');

const tmpRoots = [];
after(() => { for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true }); });

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
}

/** A real index-backed fixture repo; files are written and staged (a commit is added only when asked). */
function makeRepo(files, { commit = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'doc-file-')));
  tmpRoots.push(root);
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'fixture@example.com']);
  git(root, ['config', 'user.name', 'Fixture']);
  writeFiles(root, files);
  git(root, ['add', '-A']);
  if (commit) git(root, ['commit', '-q', '-m', 'seed']);
  return root;
}

function runLint(root, args = []) {
  const result = spawnSync(process.execPath, [LINT, '--root', root, ...args], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function jsonLine(stdout) {
  return JSON.parse(stdout.trim().split('\n').pop());
}

const PLAIN = 'plain text, no private material here.\n';
const ALLOW = (globs) => JSON.stringify({ globs });

// ---------------------------------------------------------------------------------------------
// Refusals: a doc-like path with no allow entry is refused.
// ---------------------------------------------------------------------------------------------

test('a date-stamped file under docs/ is refused', (t) => {
  const root = makeRepo({ 'docs/x-2099-01-01.html': '<html></html>\n' });
  const run = runLint(root, ['--staged']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^doc-file-lint: docs\/x-2099-01-01\.html: design docs, notes and evidence are not kept/m);
});

test('a plain markdown note under docs/ is refused', (t) => {
  const root = makeRepo({ 'docs/notes/design.md': '# notes\n' });
  const run = runLint(root, ['--staged']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^doc-file-lint: docs\/notes\/design\.md: /m);
});

test('a file under docs/evidence/ is refused even with a non-doc extension', (t) => {
  const root = makeRepo({ 'docs/evidence/a.png': 'not really a png\n' });
  const run = runLint(root, ['--staged']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^doc-file-lint: docs\/evidence\/a\.png: /m);
});

test('docs/INDEX.html is refused', (t) => {
  const root = makeRepo({ 'docs/INDEX.html': '<html></html>\n' });
  const run = runLint(root, ['--staged']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^doc-file-lint: docs\/INDEX\.html: /m);
});

test('a root *-evidence.md file is refused', (t) => {
  const root = makeRepo({ 'rollout-evidence.md': '# evidence\n' });
  const run = runLint(root, ['--staged']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^doc-file-lint: rollout-evidence\.md: /m);
});

test('a date-stamped HTML file outside docs/ is refused', (t) => {
  const root = makeRepo({ 'packages/demo/public/report-2099-01-01.html': '<html></html>\n' });
  const run = runLint(root, ['--staged']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^doc-file-lint: packages\/demo\/public\/report-2099-01-01\.html: /m);
});

test('a plain .txt note outside any docs/evidence dir is refused', (t) => {
  const root = makeRepo({ 'notes/todo.txt': 'plain\n' });
  const run = runLint(root, ['--staged']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^doc-file-lint: notes\/todo\.txt: /m);
});

// ---------------------------------------------------------------------------------------------
// Built-in allows (rules 1-3).
// ---------------------------------------------------------------------------------------------

test('the published open-source docs are allowed', (t) => {
  const root = makeRepo({
    'docs/site/src/content/docs/new.md': '# new page\n',
    'docs/contributing/ci.md': '# ci\n',
    'docs/README.md': '# docs\n',
    'README.md': '# readme\n',
    'ARCHITECTURE.md': '# arch\n',
    'FEATURES.md': '# features\n',
    'FEATURES.zh-CN.md': '# features zh\n',
    'THIRD_PARTY_NOTICES.md': '# notices\n',
  });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /\[doc-file\] clean: \d+ file\(s\)/);
});

test('agent instruction files and package READMEs are allowed', (t) => {
  const root = makeRepo({
    'CLAUDE.md': '# claude\n',
    'AGENTS.md': '# agents\n',
    'packages/foo/AGENTS.md': '# agents\n',
    'packages/foo/README.md': '# foo\n',
    'packages/foo/bar/README.md': '# bar\n',
  });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test('a README nested THREE levels under a package is refused (rule 3 is one level only)', (t) => {
  const root = makeRepo({ 'packages/foo/bar/baz/README.md': '# too deep\n' });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^doc-file-lint: packages\/foo\/bar\/baz\/README\.md: /m);
});

// ---------------------------------------------------------------------------------------------
// Allow-glob behavior (rule 4).
// ---------------------------------------------------------------------------------------------

test('a path matched by an allow glob is allowed; an unmatched one is refused', (t) => {
  const root = makeRepo({
    'assets/notes.md': '# runtime asset\n',
    'lint/doc-files.allow.json': ALLOW([{ glob: 'assets/**', reason: 'runtime asset read by the app loader' }]),
  });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 0, run.stdout + run.stderr);

  const other = makeRepo({ 'other/notes.md': '# not allowed\n' });
  const otherRun = runLint(other, ['--tree']);
  assert.equal(otherRun.status, 1, otherRun.stdout + otherRun.stderr);
  assert.match(otherRun.stdout, /^doc-file-lint: other\/notes\.md: /m);
});

test('a test fixture under tests/ is allowed, including a date-stamped name', (t) => {
  const root = makeRepo({
    'packages/demo/tests/fixtures/a-2099-01-01.txt': 'fixture\n',
    'lint/doc-files.allow.json': ALLOW([{ glob: 'packages/demo/tests/**', reason: 'test fixture (synthetic input)' }]),
  });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test('an always-refused shape beats a matching allow glob (allow cannot exempt it)', (t) => {
  const root = makeRepo({
    'packages/demo/public/report-2099-01-01.html': '<html></html>\n',
    'lint/doc-files.allow.json': ALLOW([{ glob: 'packages/demo/public/**', reason: 'the web app public assets served to the browser' }]),
  });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^doc-file-lint: packages\/demo\/public\/report-2099-01-01\.html: /m);
});

test('a .txt under an evidence/ directory is refused', (t) => {
  const root = makeRepo({ 'evidence/notes.txt': 'plain\n' });
  const run = runLint(root, ['--staged']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^doc-file-lint: evidence\/notes\.txt: /m);
});

// ---------------------------------------------------------------------------------------------
// Allowlist validation.
// ---------------------------------------------------------------------------------------------

test('a malformed allowlist is a could-not-judge failure (exit 2)', (t) => {
  const root = makeRepo({ 'ok.md': PLAIN, 'lint/doc-files.allow.json': '{ not json' });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /could not judge/);
});

test('an allowlist reason under 15 characters is a could-not-judge failure (exit 2)', (t) => {
  const root = makeRepo({
    'assets/notes.md': PLAIN,
    'lint/doc-files.allow.json': ALLOW([{ glob: 'assets/**', reason: 'too short' }]),
  });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /reason/);
});

// ---------------------------------------------------------------------------------------------
// Modes: --staged, --rev, explicit paths, --json.
// ---------------------------------------------------------------------------------------------

test('a deleted doc file is not judged', (t) => {
  const root = makeRepo({ 'docs/old-2099-01-01.html': '<html></html>\n' }, { commit: true });
  git(root, ['rm', '-q', 'docs/old-2099-01-01.html']);
  const run = runLint(root, ['--staged']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test('--rev judges the named commit, not the index', (t) => {
  const root = makeRepo({ 'src/main.js': 'module.exports = 1;\n' }, { commit: true });
  writeFiles(root, { 'docs/later-2099-01-01.html': '<html></html>\n' });
  git(root, ['add', '-A']);
  const working = runLint(root, ['--tree']);
  assert.equal(working.status, 1, working.stdout + working.stderr); // the index carries the new doc
  const atHead = runLint(root, ['--tree', '--rev', 'HEAD']);
  assert.equal(atHead.status, 0, atHead.stdout + atHead.stderr); // the committed tree is clean
});

test('explicit paths judge exactly those files', (t) => {
  const root = makeRepo({ 'docs/notes/deep.md': '# x\n', 'README.md': '# r\n' }, { commit: true });
  const only = runLint(root, ['README.md']);
  assert.equal(only.status, 0, only.stdout + only.stderr);
  const both = runLint(root, ['README.md', 'docs/notes/deep.md']);
  assert.equal(both.status, 1, both.stdout + both.stderr);
  assert.match(both.stdout, /^doc-file-lint: docs\/notes\/deep\.md: /m);
});

test('--json puts verdict, findings and per-rule counts on the last line', (t) => {
  const root = makeRepo({ 'docs/x-2099-01-01.html': '<html></html>\n' });
  const run = runLint(root, ['--tree', '--json']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  const summary = jsonLine(run.stdout);
  assert.equal(summary.verdict, 'findings');
  assert.equal(summary.counts.byRule['doc-file-forbidden'], 1);
  assert.equal(summary.findings[0].path, 'docs/x-2099-01-01.html');
});

test('a bad --rev is a could-not-judge failure (exit 2)', (t) => {
  const root = makeRepo({ 'README.md': '# r\n' }, { commit: true });
  const run = runLint(root, ['--tree', '--rev', 'no-such-ref-zzz']);
  assert.equal(run.status, 2, run.stdout + run.stderr);
});

// ---------------------------------------------------------------------------------------------
// The real repository.
// ---------------------------------------------------------------------------------------------

test('--tree over the real repository finds no design doc', () => {
  const result = spawnSync(process.execPath, [LINT, '--tree', '--root', REPO_ROOT], {
    encoding: 'utf8', cwd: REPO_ROOT, env: sanitizedGitEnv(),
  });
  assert.notEqual(result.status, 2, result.stdout + result.stderr);
  const refused = (result.stdout || '')
    .split('\n')
    .filter((line) => line.startsWith('doc-file-lint: '))
    .map((line) => line.slice('doc-file-lint: '.length, line.indexOf(': ', 'doc-file-lint: '.length)));
  assert.deepEqual(refused, [], `unexpected refusals: ${JSON.stringify(refused)}\n${result.stdout}`);
});
