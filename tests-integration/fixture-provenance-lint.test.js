'use strict';
// @test-inputs: ../tools/fixture-provenance-lint.js ../tools/git-test-env.js
// @test-inputs: ../tools/pre-commit-hook.sh ../tests/helpers/fast-precommit-hook-fixture.js

// Integration tier for tools/fixture-provenance-lint.js. Every fixture is a real, index-backed git
// repo in a temp dir (the lint enumerates with `git ls-files` / `git diff --cached`), so the
// matching rules and the pre-commit wiring are exercised end to end. No real HOME is read, every git
// spawn goes through tools/git-test-env.js, and every planted value is generic (built from code
// points or plain English words) -- this file names no private term.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { binScript } = require('../packages/shared/repo-root');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const {
  BIN_DIR_NAME, makeHookFixture, sh, stage,
} = require('../tests/helpers/fast-precommit-hook-fixture');

const LINT = binScript('fixture-provenance-lint.js', __dirname);

const tmpRoots = [];
after(() => { for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true }); });

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

function writeFiles(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
}

/** A real index-backed fixture repo; files are written and staged (a commit is added only when asked). */
function makeRepo(files, { commit = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-provenance-')));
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
  const last = stdout.trim().split('\n').pop();
  return JSON.parse(last);
}

// A long, chat-like English paragraph, built entirely from generic words (no private text).
function chatParagraph() {
  const words = ['the', 'quick', 'brown', 'fox', 'jumps', 'over', 'a', 'lazy', 'dog', 'while',
    'reading', 'notes', 'about', 'a', 'plain', 'project', 'and', 'its', 'many', 'small', 'steps'];
  const line = Array.from({ length: 48 }, (_, i) => words[i % words.length]).join(' ');
  return `${line}. ${line}. ${line}.`;
}

// A >= 12 CJK-character run, built from code points so this file contains no CJK literal itself.
const CJK_RUN = Array.from({ length: 20 }, () => String.fromCodePoint(0x4e2d)).join('');

// ---------------------------------------------------------------------------------------------

test('--tree reports name, wording (incl. README coverage), cjk and chat; ignores out-of-scope paths', (t) => {
  const root = makeRepo({
    'tests/fixtures/owner-x.json': JSON.stringify({ text: 'short note' }),
    'tests/golden/real-y/a.txt': 'plain text\n',
    'tests/fixtures/README.md': '# Fixtures\n\nThese rows came from a real capture taken during one session.\n',
    'tests/fixtures/cn.json': JSON.stringify({ text: CJK_RUN }),
    'tests/fixtures/chat.json': JSON.stringify({ text: chatParagraph() }),
    'tests/fixtures/real-synth.json': JSON.stringify({ synthetic: true, text: chatParagraph() }),
    'tools/fixtures/owner-x.json': '{}',
  });

  const run = runLint(root, ['--tree']);

  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /tests\/fixtures\/owner-x\.json provenance-name/);
  assert.match(run.stdout, /tests\/golden\/real-y\/a\.txt provenance-name/);
  assert.match(run.stdout, /tests\/fixtures\/README\.md provenance-wording/);
  assert.match(run.stdout, /tests\/fixtures\/cn\.json prose-cjk/);
  assert.match(run.stdout, /tests\/fixtures\/chat\.json prose-chat/);
  assert.match(run.stdout, /tests\/fixtures\/real-synth\.json provenance-name/, 'the in-file marker exempts (b) only');
  assert.doesNotMatch(run.stdout, /real-synth\.json prose-chat/, 'the synthetic marker exempts rule (b)');
  assert.doesNotMatch(run.stdout, /tools\/fixtures\/owner-x\.json/, 'a fixtures dir outside tests*/ is out of scope');
  assert.match(run.stdout, /tests\/fixtures\/owner-x\.json provenance-wording covered by tests\/fixtures\/README\.md/);
});

test('the --json last line carries verdict, findings and per-rule counts', (t) => {
  const root = makeRepo({ 'tests/fixtures/owner-z.txt': 'x\n' });
  const run = runLint(root, ['--tree', '--json']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  const summary = jsonLine(run.stdout);
  assert.equal(summary.verdict, 'findings');
  assert.equal(summary.counts.byRule['provenance-name'], 1);
  assert.equal(summary.findings[0].path, 'tests/fixtures/owner-z.txt');
});

test('an allowlist entry with evidence exempts a path from every rule', (t) => {
  const root = makeRepo({
    'tests/fixtures/owner-ok.json': JSON.stringify({ text: chatParagraph() }),
    'lint/fixture-provenance.allow.json': JSON.stringify({ entries: [{ path: 'tests/fixtures/owner-ok.json', synthetic: 'built by generate-fixtures.js in this repo' }] }),
  });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.doesNotMatch(run.stdout, /owner-ok\.json/);
});

test('an allowlist entry with a missing/empty statement is an allowlist-invalid error', (t) => {
  const root = makeRepo({
    'tests/fixtures/owner-ok.json': 'plain\n',
    'lint/fixture-provenance.allow.json': JSON.stringify({ entries: [{ path: 'tests/fixtures/owner-ok.json', synthetic: '' }] }),
  });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /allowlist-invalid/);
});

test('a stale allowlist entry is a warning, not an error', (t) => {
  const root = makeRepo({
    'tests/fixtures/clean.json': '{}\n',
    'lint/fixture-provenance.allow.json': JSON.stringify({ entries: [{ path: 'tests/fixtures/absent.json', synthetic: 'a sufficiently long synthetic statement' }] }),
  });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /warning: tests\/fixtures\/absent\.json allowlist-stale/);
});

test('--staged judges the index only: an unstaged bad file is invisible', (t) => {
  const root = makeRepo({ 'seed.txt': 'seed\n' }, { commit: true });
  fs.mkdirSync(path.join(root, 'tests/fixtures'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests/fixtures/owner-staged.json'), '{}\n');
  git(root, ['add', 'tests/fixtures/owner-staged.json']);
  fs.writeFileSync(path.join(root, 'tests/fixtures/owner-unstaged.json'), '{}\n'); // never staged

  const run = runLint(root, ['--staged']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /owner-staged\.json provenance-name/);
  assert.doesNotMatch(run.stdout, /owner-unstaged\.json/);
});

test('--staged allows the deletion of a previously flagged in-scope file', (t) => {
  const root = makeRepo({ 'tests/fixtures/owner-gone.json': '{}\n' }, { commit: true });
  git(root, ['rm', '-q', 'tests/fixtures/owner-gone.json']);
  const run = runLint(root, ['--staged']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test('a bad --rev is a could-not-judge failure (exit 2)', (t) => {
  const root = makeRepo({ 'tests/fixtures/owner-x.json': '{}\n' });
  const run = runLint(root, ['--tree', '--rev', 'no-such-ref-zzz']);
  assert.equal(run.status, 2, run.stdout + run.stderr);
});

test('code-like and TUI-like paragraphs do not fire prose-chat', (t) => {
  const codeParagraph = [
    'const cfg = { name: "fixture", retries: 3, modes: ["a", "b"] };',
    'function run(cfg) { return cfg.modes.map((m) => require("./" + m)()); }',
    'export default run;',
  ].join('\n');
  const tuiCapture = '\x1b[2m❯\x1b[0m run the fixture\n\x1b[32mok\x1b[0m built 42 rows in 1.5s\n';
  const jsonl = `${JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z', type: 'meta', payload: { id: 'x' } })}\n${JSON.stringify({ type: 'message', text: chatParagraph() })}\n`;
  const root = makeRepo({
    'tests/fixtures/code.js': codeParagraph,
    'tests/fixtures/tui.bin': tuiCapture,
    'tests/fixtures/records.jsonl': jsonl,
  });
  const run = runLint(root, ['--tree']);
  assert.doesNotMatch(run.stdout, /prose-chat/);
});

// ---------------------------------------------------------------------------------------------
// Pre-commit wiring: the real hook runs the real lint on the staged index.
// ---------------------------------------------------------------------------------------------

function hookPath(root) {
  return path.join(root, BIN_DIR_NAME, 'pre-commit-hook.sh');
}

function runHook(root, env, overrides = {}) {
  const result = spawnSync('bash', [hookPath(root)], {
    cwd: root, env: { ...env, ...overrides }, encoding: 'utf8',
  });
  return { status: result.status === null ? 1 : result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

/** Copy the REAL lint beside the copied real hook so the fixture reaches the new step. */
function installLint(root) {
  fs.copyFileSync(LINT, path.join(root, BIN_DIR_NAME, 'fixture-provenance-lint.js'));
}

/** The shared `stage` writes files but never makes their directory; make it first. */
function stageFiles(root, env, files) {
  for (const name of Object.keys(files)) fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  stage(root, env, files);
}

test('pre-commit: a staged in-scope fixture with owner provenance refuses the commit', (t) => {
  const { root, env } = makeHookFixture(t);
  installLint(root);
  stageFiles(root, env, { 'tests/fixtures/owner-x.json': '{}\n' });

  const run = runHook(root, env);

  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[pre-commit\] fixture-provenance: staged golden\/fixture files carry no owner provenance/);
  assert.match(run.stdout, /tests\/fixtures\/owner-x\.json provenance-name/);
  assert.match(run.stderr, /blocked: a staged golden\/fixture file carries owner provenance/);
});

test('pre-commit: a clean staged change passes the fixture-provenance step', (t) => {
  const { root, env } = makeHookFixture(t);
  installLint(root);
  stageFiles(root, env, { 'tests/fixtures/clean.json': '{"ok":true}\n' });

  const run = runHook(root, env);

  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /\[pre-commit\] ok/);
  assert.doesNotMatch(run.stderr, /blocked: a staged golden\/fixture file carries owner provenance/);
});

test('the real hook carries the fixture-provenance step', () => {
  const hook = fs.readFileSync(binScript('pre-commit-hook.sh', __dirname), 'utf8');
  // The step is inert when the tree lacks the lint, so the hook must both name the script and run it
  // on the staged index -- and the run must be inside the `[ -f ... ]` guard.
  assert.match(hook, /FIXTURE_PROVENANCE_LINT="\$ROOT\/tools\/fixture-provenance-lint\.js"/);
  assert.match(hook, /\$FIXTURE_PROVENANCE_LINT" --staged --root "\$ROOT"/);
  assert.match(hook, /\[ -f "\$FIXTURE_PROVENANCE_LINT" \]/);
});
