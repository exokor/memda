'use strict';

// Hand-written git objects for tests that need a repository with a KNOWN history — no `git init`
// child process (tools/classify-test-tier.js marks `uses-child-process` as an integration signal, so a
// test file that spawned git would leave the unit tier), and no dependence on the checkout the suite
// runs in (whose tip may be a tree-identical merge and whose depth a shallow clone may not have).
//
// A loose object is `<type> <len>\0<content>`, zlib-deflated at `.git/objects/<sha[0:2]>/<sha[2:]>`
// where `sha` is sha1 of the UNCOMPRESSED bytes; a tree entry is `"100644 <name>\0" + the 20 raw sha
// bytes`, in git's own sorted-by-name order. `makeLooseGitRepo(dir)` writes the `.git` skeleton the
// read-only commands (`rev-list`, `diff --name-only`) need; the caller owns `dir` (mkdtemp + cleanup).

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

// The `.git` skeleton under `dir`: HEAD pointing at refs/heads/main, plus objects/ and refs/heads/.
// Returns the git dir. No `git init`: see the header comment.
function makeLooseGitRepo(dir) {
  const gitDir = path.join(dir, '.git');
  fs.mkdirSync(path.join(gitDir, 'objects'), { recursive: true });
  fs.mkdirSync(path.join(gitDir, 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  return gitDir;
}

// One loose object; returns its sha.
function writeGitObject(gitDir, type, content) {
  const raw = Buffer.concat([Buffer.from(`${type} ${content.length}\0`), content]);
  const sha = crypto.createHash('sha1').update(raw).digest('hex');
  const sub = path.join(gitDir, 'objects', sha.slice(0, 2));
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, sha.slice(2)), zlib.deflateSync(raw));
  return sha;
}

function gitBlob(gitDir, text) {
  return writeGitObject(gitDir, 'blob', Buffer.from(text));
}

// A tree from `[name, content]` pairs (each a 100644 blob), sorted by name as git writes them.
function gitTree(dir, files) {
  const gitDir = path.join(dir, '.git');
  const entries = files
    .map(([name, content]) => ({ name, sha: gitBlob(gitDir, content) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return writeGitObject(gitDir, 'tree', Buffer.concat(entries.flatMap((entry) => [
    Buffer.from(`100644 ${entry.name}\0`),
    Buffer.from(entry.sha, 'hex'),
  ])));
}

// A commit pointing at `tree` with the given `parents`, a fixed identity and `message`; returns its sha.
function gitCommit(dir, tree, parents, message) {
  let content = `tree ${tree}\n`;
  for (const parent of parents) content += `parent ${parent}\n`;
  content += 'author A <a@example.invalid> 1700000000 +0000\ncommitter A <a@example.invalid> 1700000000 +0000\n\n';
  return writeGitObject(path.join(dir, '.git'), 'commit', Buffer.from(`${content}${message}\n`));
}

// The small known history the `verifyRange` test is pinned against, built in `dir` (mkdtemp + cleanup
// stay with the caller). A {a.txt, b.txt} -> B (both rewritten, c.txt added: A..B is 3 changed paths)
// -> C (d.txt added: A..C is 4) -> D, whose tree equals C's — the tree-identical merge shape that
// reads 1 commit / 0 files, the honest zero that redded the old checkout-reading test. Returns the
// four commit shas.
function rangeFixture(dir) {
  makeLooseGitRepo(dir);
  const A = gitCommit(dir, gitTree(dir, [['a.txt', 'a1'], ['b.txt', 'b1']]), [], 'A');
  const B = gitCommit(dir, gitTree(dir, [['a.txt', 'a2'], ['b.txt', 'b2'], ['c.txt', 'c1']]), [A], 'B');
  const treeC = gitTree(dir, [['a.txt', 'a2'], ['b.txt', 'b2'], ['c.txt', 'c1'], ['d.txt', 'd1']]);
  const C = gitCommit(dir, treeC, [B], 'C');
  const D = gitCommit(dir, treeC, [C], 'D');
  return { A, B, C, D };
}

module.exports = { makeLooseGitRepo, writeGitObject, gitBlob, gitTree, gitCommit, rangeFixture };
