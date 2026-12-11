'use strict';

// packages/shared/linked-worktree.js: the marker the primary-DB guards use to refuse unmerged branch code.
// Temp dirs only; never the real checkout.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isLinkedWorktreeCheckout } = require('../linked-worktree');

const roots = [];
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }); });

function tree(gitEntry) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'linked-worktree-')));
  roots.push(root);
  const code = path.join(root, 'packages', 'ctm', 'lib');
  fs.mkdirSync(code, { recursive: true });
  if (gitEntry === 'dir') fs.mkdirSync(path.join(root, '.git'));
  else if (typeof gitEntry === 'string') fs.writeFileSync(path.join(root, '.git'), gitEntry);
  return code;
}

test('a linked worktree (.git file -> <repo>/.git/worktrees/<name>) is detected from a nested dir', () => {
  assert.equal(isLinkedWorktreeCheckout(tree('gitdir: /home/user/repo/.git/worktrees/feature\n')), true);
});

test('a plain clone (.git directory) is not a linked worktree', () => {
  assert.equal(isLinkedWorktreeCheckout(tree('dir')), false);
});

test('an install with no .git anywhere up to its root is not a linked worktree', () => {
  // The walk may reach a real .git above os.tmpdir() only if tmpdir lives inside a checkout; it does
  // not on macOS/Linux, so a missing .git reads false.
  assert.equal(isLinkedWorktreeCheckout(tree(null)), false);
});

test('a submodule-style .git file (gitdir into .git/modules/...) is not a linked worktree', () => {
  assert.equal(isLinkedWorktreeCheckout(tree('gitdir: ../.git/modules/vendor\n')), false);
});
