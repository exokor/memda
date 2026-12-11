'use strict';

// serve-html's worker lookup — an .html path relative to the repo root must resolve even
// when the file lives in a SIBLING worktree of the same repo (work landed on main while the
// session runs in a feature worktree). Regression for: clicking an .html link in agent output
// opened an "unreachable file" because it resolved against the session cwd where it didn't exist.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const { createWorktreeWorkerClient } = require('../lib/worktree-worker-client');

function git(cwd, ...args) {
  return execFileSync('git', args, { env: sanitizedGitEnv(), cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}
function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'Test');
}
async function findHtmlInRepo(cwd, relPath) {
  const client = createWorktreeWorkerClient({ requestTimeoutMs: 15_000 });
  try {
    const result = await client.request('findHtmlInWorktrees', { cwd, relPath });
    return result.found || null;
  } finally {
    await client.close();
  }
}

test('finds an .html that lives in a SIBLING worktree (not the session cwd)', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'htmlxwt-')));
  const mainWt = path.join(root, 'main');
  const featWt = path.join(root, 'feature');
  try {
    initRepo(mainWt);
    fs.writeFileSync(path.join(mainWt, 'README.md'), '# r\n');
    git(mainWt, 'add', '-A'); git(mainWt, 'commit', '-q', '-m', 'init');
    git(mainWt, 'worktree', 'add', '-q', '-b', 'feature', featWt); // branched before the html
    fs.mkdirSync(path.join(mainWt, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(mainWt, 'docs', 'report.html'), '<!doctype html><h1>r</h1>');
    git(mainWt, 'add', '-A'); git(mainWt, 'commit', '-q', '-m', 'add report');

    assert.ok(!fs.existsSync(path.join(featWt, 'docs', 'report.html')), 'precondition: absent in feature wt');
    const found = await findHtmlInRepo(featWt, 'docs/report.html');
    assert.equal(found && fs.realpathSync(found), fs.realpathSync(path.join(mainWt, 'docs', 'report.html')));
  } finally {
    try { git(mainWt, 'worktree', 'remove', '--force', featWt); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('prefers the session\'s OWN worktree when the file exists there', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'htmlown-')));
  const mainWt = path.join(root, 'main');
  try {
    initRepo(mainWt);
    fs.mkdirSync(path.join(mainWt, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(mainWt, 'docs', 'own.html'), '<!doctype html><h1>own</h1>');
    git(mainWt, 'add', '-A'); git(mainWt, 'commit', '-q', '-m', 'init');
    const found = await findHtmlInRepo(mainWt, 'docs/own.html');
    assert.equal(found && fs.realpathSync(found), fs.realpathSync(path.join(mainWt, 'docs', 'own.html')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('returns null for a genuinely missing html (no false match)', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'htmlmiss-')));
  const mainWt = path.join(root, 'main');
  try {
    initRepo(mainWt);
    fs.writeFileSync(path.join(mainWt, 'README.md'), '# r\n');
    git(mainWt, 'add', '-A'); git(mainWt, 'commit', '-q', '-m', 'init');
    assert.equal(await findHtmlInRepo(mainWt, 'docs/nope.html'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
