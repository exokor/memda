'use strict';

// document-review.js — a relative doc reference from a session running in one worktree
// must resolve even when the file actually lives in a SIBLING worktree of the same repo
// (common when work lands on main while the session runs in a feature worktree). Regression
// for: clicking a `.md` link in agent output opened nothing because the path resolved against
// the session cwd where the file didn't exist.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const { resolveDocumentTarget } = require('../lib/document-review');

function git(cwd, ...args) {
  return execFileSync('git', args, { env: sanitizedGitEnv(), cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}
function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'Test');
}

test('resolves a relative doc that lives in a SIBLING worktree (not the session cwd)', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'docxwt-')));
  const mainWt = path.join(root, 'main');
  const featWt = path.join(root, 'feature');
  try {
    initRepo(mainWt);
    fs.writeFileSync(path.join(mainWt, 'README.md'), '# r\n');
    git(mainWt, 'add', '-A'); git(mainWt, 'commit', '-q', '-m', 'init');
    // feature worktree branched at init — it does NOT have the spec
    git(mainWt, 'worktree', 'add', '-q', '-b', 'feature', featWt);
    // add the spec ONLY on main, after the feature worktree branched off
    fs.mkdirSync(path.join(mainWt, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(mainWt, 'docs', 'spec.md'), '# Spec\n\nbody\n');
    git(mainWt, 'add', '-A'); git(mainWt, 'commit', '-q', '-m', 'add spec');

    assert.ok(!fs.existsSync(path.join(featWt, 'docs', 'spec.md')), 'precondition: spec absent in feature wt');

    const target = resolveDocumentTarget('docs/spec.md', { cwd: featWt, home: root, roots: [root] });
    assert.equal(fs.realpathSync(target.path), fs.realpathSync(path.join(mainWt, 'docs', 'spec.md')),
      'resolves to the sibling (main) worktree copy');
  } finally {
    try { git(mainWt, 'worktree', 'remove', '--force', featWt); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a doc in the session\'s OWN worktree resolves without searching siblings', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'docown-')));
  const mainWt = path.join(root, 'main');
  try {
    initRepo(mainWt);
    fs.mkdirSync(path.join(mainWt, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(mainWt, 'docs', 'own.md'), '# Own\n');
    git(mainWt, 'add', '-A'); git(mainWt, 'commit', '-q', '-m', 'init');

    const target = resolveDocumentTarget('docs/own.md', { cwd: mainWt, home: root, roots: [root] });
    assert.equal(fs.realpathSync(target.path), fs.realpathSync(path.join(mainWt, 'docs', 'own.md')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a genuinely missing doc still fails (no false resolution)', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'docmiss-')));
  const mainWt = path.join(root, 'main');
  try {
    initRepo(mainWt);
    fs.writeFileSync(path.join(mainWt, 'README.md'), '# r\n');
    git(mainWt, 'add', '-A'); git(mainWt, 'commit', '-q', '-m', 'init');
    assert.throws(
      () => resolveDocumentTarget('docs/nope.md', { cwd: mainWt, home: root, roots: [root] }),
      (e) => e && (e.code === 'ENOENT' || e.statusCode === 404)
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
