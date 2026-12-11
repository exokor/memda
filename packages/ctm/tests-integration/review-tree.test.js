'use strict';

// This file covers the
// whole-repo tree endpoint (lib/review-tree-scan.js's lsTree() + GET /api/reviews/tree) and
// public/js/review-tree.js's pure tree-building core.
//
// The tree endpoint should answer on a ~7000-file repo under 300ms — measured here and reported,
// never asserted as a wall-clock gate (test hygiene: no assertion on a timing delta).

const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { startServer } = require('../tests/helpers/server-fixture');
const createReviewTreeScan = require('../lib/review-tree-scan');
const { isValidRef } = require('../lib/review-tree-scan');
const gitUtils = require('../git-utils');
const { testFetch } = require('../../../tools/test-http');

function _git(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function _gitAsync(cwd, args) {
  return Promise.resolve(_git(cwd, args));
}

let FIXTURE_REPO;

before(() => {
  // Under (the hermetic, fake) $HOME — tests-integration/review-sources.test.js's header
  // comment explains why: isValidProjectPath (api-reviews.js) accepts a candidate outright
  // once it resolves under $HOME, and the hermetic harness's fake $HOME lives under the
  // system tmpdir, so a fixture under os.tmpdir() directly would still be REJECTED as
  // 'outside home' unless it happens to nest under that fake $HOME.
  FIXTURE_REPO = fs.mkdtempSync(path.join(os.homedir(), 'ctm-review-tree-fixture-'));
  _git(FIXTURE_REPO, ['init', '-q']);
  _git(FIXTURE_REPO, ['config', 'user.email', 'test@example.com']);
  _git(FIXTURE_REPO, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(FIXTURE_REPO, 'a.txt'), 'a');
  fs.mkdirSync(path.join(FIXTURE_REPO, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(FIXTURE_REPO, 'sub', 'b.txt'), 'b');
  _git(FIXTURE_REPO, ['add', '-A']);
  _git(FIXTURE_REPO, ['commit', '-q', '-m', 'init']);
  fs.writeFileSync(path.join(FIXTURE_REPO, 'untracked.txt'), 'u');
});

after(() => {
  if (FIXTURE_REPO) fs.rmSync(FIXTURE_REPO, { recursive: true, force: true });
});

describe('review-tree-scan: isValidRef', () => {
  test('accepts ordinary refs', () => {
    assert.equal(isValidRef('HEAD'), true);
    assert.equal(isValidRef('main'), true);
    assert.equal(isValidRef('refs/heads/feature/x'), true);
    assert.equal(isValidRef('abc123'), true);
  });
  test('rejects argv flag smuggling', () => {
    assert.equal(isValidRef('--output=/tmp/x'), false);
    assert.equal(isValidRef('-x'), false);
    assert.equal(isValidRef(''), false);
    assert.equal(isValidRef(null), false);
    assert.equal(isValidRef('has space'), false);
  });
});

describe('review-tree-scan: lsTree', () => {
  test('parses tracked entries + untracked, and rejects an unsafe ref', async () => {
    const { lsTree } = createReviewTreeScan(_gitAsync);
    const result = await lsTree(FIXTURE_REPO, 'HEAD');
    assert.equal(result.ref, 'HEAD');
    assert.equal(result.truncated, false);
    const paths = result.entries.map((e) => e.path).sort();
    assert.deepEqual(paths, ['a.txt', 'sub/b.txt']);
    assert.deepEqual(result.untracked, ['untracked.txt']);
    assert.equal(result.total, 3);

    await assert.rejects(
      () => lsTree(FIXTURE_REPO, '--output=/tmp/pwned'),
      (err) => err.code === 'INVALID_REF',
    );
  });

  // Each tracked entry's `sha` is the real git blob object id — the
  // File pane's viewed-state key (`<path>@<blob>`) is only trustworthy if this matches what
  // `git hash-object` (and lib/review-blob.js's in-process blobSha1()) would compute.
  test('entry.sha matches `git hash-object` for each tracked file', async () => {
    const { lsTree } = createReviewTreeScan(_gitAsync);
    const result = await lsTree(FIXTURE_REPO, 'HEAD');
    for (const entry of result.entries) {
      const expected = _git(FIXTURE_REPO, ['hash-object', entry.path]).trim();
      assert.equal(entry.sha, expected, `sha mismatch for ${entry.path}`);
    }
  });

  // A dirty tracked file's blob must be the WORKING-TREE
  // blob, not the committed one at `ref` — and it must keep changing as the file keeps
  // getting edited (uncommitted), which is the normal review case (an agent edits a file
  // you already reviewed). Runs in its own repo so it doesn't perturb FIXTURE_REPO's shared
  // committed state used by the other cases in this describe block.
  describe('lsTree: working-tree blobs', () => {
    let repo;
    before(() => {
      repo = fs.mkdtempSync(path.join(os.homedir(), 'ctm-review-tree-f1-'));
      _git(repo, ['init', '-q']);
      _git(repo, ['config', 'user.email', 'test@example.com']);
      _git(repo, ['config', 'user.name', 'Test']);
      fs.writeFileSync(path.join(repo, 'dirty.txt'), 'committed\n');
      _git(repo, ['add', '-A']);
      _git(repo, ['commit', '-q', '-m', 'init']);
    });
    after(() => { if (repo) fs.rmSync(repo, { recursive: true, force: true }); });

    test('a tracked file modified once, then again (still uncommitted): blob A != committed sha, blob B != blob A', async () => {
      const { lsTree } = createReviewTreeScan(_gitAsync);
      const committedSha = _git(repo, ['hash-object', 'dirty.txt']).trim();

      fs.writeFileSync(path.join(repo, 'dirty.txt'), 'edit one\n');
      const afterFirstEdit = await lsTree(repo, 'HEAD', undefined, ['dirty.txt']);
      const blobA = afterFirstEdit.blobs['dirty.txt'];
      assert.ok(blobA, 'blobs.dirty.txt must be populated for a changedPath');
      assert.notEqual(blobA, committedSha);
      assert.equal(blobA, _git(repo, ['hash-object', 'dirty.txt']).trim());

      fs.writeFileSync(path.join(repo, 'dirty.txt'), 'edit two, still uncommitted\n');
      const afterSecondEdit = await lsTree(repo, 'HEAD', undefined, ['dirty.txt']);
      const blobB = afterSecondEdit.blobs['dirty.txt'];
      assert.ok(blobB);
      assert.notEqual(blobB, committedSha);
      assert.notEqual(blobB, blobA, 'a second uncommitted edit must change the working-tree blob again');

      // The ls-tree-sourced entries[].sha (committed blob) never moved — this is exactly
      // the gap a review flagged: viewed-state must key off `blobs`, not `entries`.
      const trackedEntry = afterSecondEdit.entries.find((e) => e.path === 'dirty.txt');
      assert.equal(trackedEntry.sha, committedSha);
    });

    test('an untracked file gets a working-tree blob too', async () => {
      const { lsTree } = createReviewTreeScan(_gitAsync);
      fs.writeFileSync(path.join(repo, 'new-untracked.txt'), 'brand new\n');
      const result = await lsTree(repo, 'HEAD');
      assert.ok(result.untracked.includes('new-untracked.txt'));
      assert.equal(result.blobs['new-untracked.txt'], _git(repo, ['hash-object', 'new-untracked.txt']).trim());
      fs.rmSync(path.join(repo, 'new-untracked.txt'));
    });

    test('a changedPath that no longer exists on disk is skipped (read failure), not fatal, and does not affect other blobs', async () => {
      const { lsTree } = createReviewTreeScan(_gitAsync);
      fs.writeFileSync(path.join(repo, 'dirty.txt'), 'still here\n');
      const result = await lsTree(repo, 'HEAD', undefined, ['dirty.txt', 'ghost-deleted.txt']);
      assert.equal(result.blobs['dirty.txt'], _git(repo, ['hash-object', 'dirty.txt']).trim());
      assert.equal(result.blobs['ghost-deleted.txt'], undefined);
    });

    // Mirrors the exact "does the viewed-state key still match?" comparison
    // public/js/reviews.js's _loadViewedFiles()/_blobForPath() run client-side (blobs[path]
    // wins over entries[].sha; a stored `<path>@<blob>` entry is kept only if the blob still
    // matches) — reviews.js can't be require()'d here (it runs DOM setup at module scope),
    // so this proves the SAME algorithm against this test's real blobA/blobB instead of
    // trusting the wiring by inspection alone.
    test('the viewed-key comparison (mirrors reviews.js _blobForPath/_loadViewedFiles) un-marks across blob A -> B', async () => {
      const { lsTree } = createReviewTreeScan(_gitAsync);
      const blobForPath = (tree, p) => (tree.blobs && tree.blobs[p]) || (tree.entries.find((e) => e.path === p) || {}).sha || '';
      const isStillViewed = (storedEntry, tree) => {
        const at = storedEntry.lastIndexOf('@');
        if (at < 1) return false;
        const [p, blob] = [storedEntry.slice(0, at), storedEntry.slice(at + 1)];
        return blob === blobForPath(tree, p);
      };

      fs.writeFileSync(path.join(repo, 'dirty.txt'), 'viewed-key edit one\n');
      const treeA = await lsTree(repo, 'HEAD', undefined, ['dirty.txt']);
      const storedEntry = `dirty.txt@${blobForPath(treeA, 'dirty.txt')}`;
      assert.equal(isStillViewed(storedEntry, treeA), true, 'just-computed key must match its own tree');

      fs.writeFileSync(path.join(repo, 'dirty.txt'), 'viewed-key edit two\n');
      const treeB = await lsTree(repo, 'HEAD', undefined, ['dirty.txt']);
      assert.equal(isStillViewed(storedEntry, treeB), false, 'editing the file again must un-mark it as viewed');
    });
  });

  test('caps and reports truncated at an injected small cap', async () => {
    const { lsTree } = createReviewTreeScan(_gitAsync);
    const result = await lsTree(FIXTURE_REPO, 'HEAD', 1);
    assert.equal(result.truncated, true);
    assert.equal(result.entries.length + result.untracked.length, 1);
    assert.equal(result.total, 3);
  });

  test('a ~7000-file repo returns every entry (latency measured, not asserted)', async () => {
    const bigRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-review-tree-big-'));
    try {
      _git(bigRepo, ['init', '-q']);
      _git(bigRepo, ['config', 'user.email', 'test@example.com']);
      _git(bigRepo, ['config', 'user.name', 'Test']);
      const DIRS = 700;
      const PER_DIR = 10;
      for (let d = 0; d < DIRS; d++) {
        const dir = path.join(bigRepo, 'd' + d);
        fs.mkdirSync(dir, { recursive: true });
        for (let f = 0; f < PER_DIR; f++) fs.writeFileSync(path.join(dir, 'f' + f + '.txt'), 'x');
      }
      _git(bigRepo, ['add', '-A']);
      _git(bigRepo, ['commit', '-q', '-m', 'bulk']);
      // The real async git-utils.js `git()` (not the execFileSync-wrapped `_gitAsync` the
      // other cases in this file use) — the <300ms target is about the two `git` spawns running
      // truly in parallel via Promise.all, which a synchronous shim can't measure honestly.
      const { lsTree } = createReviewTreeScan(gitUtils.git);
      const startedAt = Date.now();
      const result = await lsTree(bigRepo, 'HEAD');
      const elapsedMs = Date.now() - startedAt;
      assert.equal(result.entries.length, DIRS * PER_DIR);
      assert.equal(result.truncated, false);
      // Reported for the task report, never asserted.
      console.log(`[review-tree.test.js] lsTree on ${DIRS * PER_DIR}-file repo took ${elapsedMs}ms`);

      // The extra latency the in-process read+hash
      // (bounded concurrency 8, lib/review-blob.js's blobSha1()) adds when ~20 of those
      // 7000 files are dirty — reported, never asserted.
      const CHANGED_COUNT = 20;
      const changedPaths = [];
      for (let i = 0; i < CHANGED_COUNT; i++) {
        const rel = path.join('d' + i, 'f0.txt');
        fs.writeFileSync(path.join(bigRepo, rel), 'edited-' + i);
        changedPaths.push(rel.split(path.sep).join('/'));
      }
      const withoutBlobsStart = Date.now();
      await lsTree(bigRepo, 'HEAD', undefined, []);
      const withoutBlobsMs = Date.now() - withoutBlobsStart;
      const withBlobsStart = Date.now();
      const withBlobs = await lsTree(bigRepo, 'HEAD', undefined, changedPaths);
      const withBlobsMs = Date.now() - withBlobsStart;
      assert.equal(Object.keys(withBlobs.blobs).length, CHANGED_COUNT);
      console.log(`[review-tree.test.js] lsTree WITHOUT changedPaths took ${withoutBlobsMs}ms; WITH ${CHANGED_COUNT} changedPaths (in-process read+hash, concurrency 8) took ${withBlobsMs}ms (+${withBlobsMs - withoutBlobsMs}ms)`);
    } finally {
      fs.rmSync(bigRepo, { recursive: true, force: true });
    }
  });
});

describe('review-tree-scan: _parseLsTree / _parseLsFilesOthers', () => {
  test('parses a raw ls-tree --long -z record, skipping non-blob (tree) rows', () => {
    const { _parseLsTree } = createReviewTreeScan(_gitAsync);
    const raw = [
      '100644 blob abcd1234 5\ta.txt',
      '040000 tree ef567890 -\tsub',
      '100644 blob 11112222 3\tsub/b.txt',
    ].join('\0') + '\0';
    const entries = _parseLsTree(raw);
    assert.deepEqual(entries, [
      { path: 'a.txt', type: 'blob', size: 5, sha: 'abcd1234' },
      { path: 'sub/b.txt', type: 'blob', size: 3, sha: '11112222' },
    ]);
  });
  test('parses ls-files -z --others output', () => {
    const { _parseLsFilesOthers } = createReviewTreeScan(_gitAsync);
    assert.deepEqual(_parseLsFilesOthers('one.txt\0two/three.txt\0'), ['one.txt', 'two/three.txt']);
  });
});

describe('GET /api/reviews/tree', () => {
  let DATA_DIR;
  let server;
  let BASE_URL;

  before(async () => {
    DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-review-tree-http-'));
    server = await startServer({ dataDir: DATA_DIR });
    BASE_URL = server.url;
  });

  after(async () => {
    if (server) { await server.stop(); server = null; }
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  });

  test('200 with entries/untracked/changed for a valid project + ref', async () => {
    const res = await testFetch(`${BASE_URL}/api/reviews/tree?project=${encodeURIComponent(FIXTURE_REPO)}&ref=HEAD`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ref, 'HEAD');
    assert.equal(typeof data.total, 'number');
    assert.equal(typeof data.truncated, 'boolean');
    const paths = data.entries.map((e) => e.path).sort();
    assert.deepEqual(paths, ['a.txt', 'sub/b.txt']);
    assert.deepEqual(data.untracked, ['untracked.txt']);
    assert.deepEqual(data.changed, {});
  });

  test('400 for an unsafe ref (argv flag smuggling) before the worker is ever asked', async () => {
    const res = await testFetch(`${BASE_URL}/api/reviews/tree?project=${encodeURIComponent(FIXTURE_REPO)}&ref=${encodeURIComponent('--output=/tmp/pwned')}`);
    assert.equal(res.status, 400);
    const data = await res.json();
    assert.equal(data.error, 'invalid ref');
  });

  test('400 without a project', async () => {
    const res = await testFetch(`${BASE_URL}/api/reviews/tree`);
    assert.equal(res.status, 400);
  });

  test('403 for a project outside home / not a git repo', async () => {
    const res = await testFetch(`${BASE_URL}/api/reviews/tree?project=${encodeURIComponent('/etc')}`);
    assert.equal(res.status, 403);
  });
});

describe('public/js/review-tree.js pure core', () => {
  const ReviewTree = require('../public/js/review-tree.js');

  test('buildTree nests paths into folders and leaf files', () => {
    const tree = ReviewTree.buildTree(['a.txt', 'sub/b.txt', 'sub/deep/c.txt']);
    assert.deepEqual(tree.files.map((f) => f.path), ['a.txt']);
    assert.equal(tree.dirs.size, 1);
    const sub = tree.dirs.get('sub');
    assert.equal(sub.path, 'sub');
    assert.deepEqual(sub.files.map((f) => f.path), ['sub/b.txt']);
    assert.equal(sub.dirs.get('deep').files[0].path, 'sub/deep/c.txt');
  });

  test('sortedFiles puts changed/untracked files before clean ones, then alphabetical', () => {
    const node = { path: 'sub', files: [{ name: 'z.txt', path: 'z.txt' }, { name: 'a.txt', path: 'a.txt' }, { name: 'm.txt', path: 'm.txt' }] };
    const marks = { 'm.txt': true };
    const order = ReviewTree.sortedFiles(node, { marks }).map((f) => f.path);
    assert.deepEqual(order, ['m.txt', 'a.txt', 'z.txt']);
  });

  // Docs mode roots `docs/` and root `README*` first.
  test('docOrder puts the root docs/ folder and README* files first', () => {
    const tree = ReviewTree.buildTree(['zebra.md', 'README.md', 'docs/a.html', 'apple/x.md']);
    const visible = ReviewTree.flattenVisible(tree, { isExpanded: () => true, docOrder: true });
    assert.deepEqual(visible.map((r) => r.path), ['docs', 'docs/a.html', 'apple', 'apple/x.md', 'README.md', 'zebra.md']);
  });

  test('docOrder is a no-op for the Code tree (root order stays plain alphabetical)', () => {
    const tree = ReviewTree.buildTree(['zebra.md', 'README.md', 'docs/a.html']);
    const visible = ReviewTree.flattenVisible(tree, { isExpanded: () => true });
    assert.deepEqual(visible.map((r) => r.path), ['docs', 'docs/a.html', 'README.md', 'zebra.md']);
  });

  test('ancestorsOf returns every parent folder path, not the file itself', () => {
    const ancestors = ReviewTree.ancestorsOf(['a/b/c.txt']);
    assert.deepEqual([...ancestors].sort(), ['a', 'a/b']);
  });

  test('matchingPaths + ancestorsOf together implement filter-with-ancestors', () => {
    const paths = ['a/b/c.txt', 'a/other.txt', 'z/unrelated.txt'];
    const matched = ReviewTree.matchingPaths(paths, 'c.txt');
    assert.deepEqual(matched, ['a/b/c.txt']);
    const visible = new Set([...matched, ...ReviewTree.ancestorsOf(matched)]);
    assert.equal(visible.has('a'), true);
    assert.equal(visible.has('a/b'), true);
    assert.equal(visible.has('a/other.txt'), false);
    assert.equal(visible.has('z'), false);
  });

  test('flattenVisible walks folders before files, expanded folders only', () => {
    const tree = ReviewTree.buildTree(['sub/b.txt', 'a.txt']);
    const visible = ReviewTree.flattenVisible(tree, { isExpanded: () => true });
    assert.deepEqual(visible.map((r) => r.path), ['sub', 'sub/b.txt', 'a.txt']);
    const collapsed = ReviewTree.flattenVisible(tree, { isExpanded: () => false });
    assert.deepEqual(collapsed.map((r) => r.path), ['sub', 'a.txt']);
  });

  test('"Changed only" hides a folder whose descendants are all clean, not just its files', () => {
    const tree = ReviewTree.buildTree(['clean/a.txt', 'clean/nested/b.txt', 'dirty/c.txt']);
    const visible = ReviewTree.flattenVisible(tree, { isExpanded: () => true, changedOnly: true, marks: { 'dirty/c.txt': true } });
    assert.deepEqual(visible.map((r) => r.path), ['dirty', 'dirty/c.txt']);
  });

  // Attributes are HTML-attribute-escaped (_escHtml), not JS-string-escaped (_escAttr,
  // which turned `'` into the literal bytes `\x27`) — a path with an apostrophe must render
  // as a valid `data-tree-path` attribute (either the raw `'` or its HTML entity), never the
  // broken `\x27` that made the tree row's click handler and Hide/Unhide read the wrong path.
  test('a path with an apostrophe renders a valid data-tree-path attribute, never \\x27', () => {
    const tree = ReviewTree.buildTree(["docs/don't.md"]);
    const html = ReviewTree.renderNodeHtml(tree, 0, { isExpanded: () => true }).join('');
    assert.match(html, /data-tree-path="docs\/don(?:'|&#39;)t\.md"/);
    assert.doesNotMatch(html, /\\x27/);
  });

  // reviews.js's `_loadTree()` catch used to silently set `crState.tree = null` — the
  // rail just showed "No files" with no signal. reportTreeLoadFailure() must REPORT: warn on
  // the console and toast with a `key:` the user actually sees.
  test('reportTreeLoadFailure warns on console and toasts with a key', () => {
    const previousWindow = globalThis.window;
    const previousConsoleWarn = console.warn;
    const toastCalls = [];
    const warnCalls = [];
    globalThis.window = { toast: (message, opts) => toastCalls.push([message, opts]) };
    console.warn = (...args) => warnCalls.push(args);
    try {
      ReviewTree.reportTreeLoadFailure(new Error('network down'));
    } finally {
      globalThis.window = previousWindow;
      console.warn = previousConsoleWarn;
    }
    assert.equal(warnCalls.length, 1);
    assert.equal(toastCalls.length, 1);
    assert.equal(toastCalls[0][1].type, 'error');
    assert.equal(toastCalls[0][1].key, 'tree-load-error');
  });
});

// Pure cores of the two new client modules, required directly (same
// precedent as review-tree.js above) rather than driven through a browser.
describe('public/js/review-file-comments.js pure core', () => {
  const FileComments = require('../public/js/review-file-comments.js');

  test('isFileComment only matches line-anchored, blob-keyed comments', () => {
    assert.equal(FileComments.isFileComment({ anchor_kind: 'line', block_id: 'blob:abc' }), true);
    assert.equal(FileComments.isFileComment({ anchor_kind: 'block', block_id: 'blob:abc' }), false);
    assert.equal(FileComments.isFileComment({ anchor_kind: 'line', block_id: '' }), false);
    assert.equal(FileComments.isFileComment({ anchor_kind: 'line' }), false);
    assert.equal(FileComments.isFileComment(null), false);
  });

  test('isStale is true only when the blob no longer matches, and never for a non-file comment', () => {
    const fresh = { anchor_kind: 'line', block_id: 'blob:abc123' };
    assert.equal(FileComments.isStale(fresh, 'abc123'), false);
    assert.equal(FileComments.isStale(fresh, 'def456'), true);
    assert.equal(FileComments.isStale({ anchor_kind: 'block', block_id: 'blob:abc123' }, 'def456'), false);
  });

  test('fileComments filters to the given path\'s blob-anchored comments, sorted by line', () => {
    const comments = [
      { anchor_kind: 'line', block_id: 'blob:x', file_path: 'a.js', line_start: 20 },
      { anchor_kind: 'line', block_id: 'blob:x', file_path: 'a.js', line_start: 5 },
      { anchor_kind: 'line', block_id: 'blob:x', file_path: 'b.js', line_start: 1 },
      { anchor_kind: 'block', block_id: 'p1', file_path: 'a.js', line_start: 1 }, // doc comment, excluded
    ];
    const ordered = FileComments.fileComments(comments, 'a.js');
    assert.deepEqual(ordered.map((c) => c.line_start), [5, 20]);
  });
});

describe('public/js/review-comments-rail.js pure core', () => {
  const Rail = require('../public/js/review-comments-rail.js');

  test('doc-aware hooks: _rowHtml uses docRowLabel/docIsStale; _scrollToComment tries docScrollTo before the diff-line lookup', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../public/js/review-comments-rail.js'), 'utf8');
    const row = src.slice(src.indexOf('function _rowHtml'), src.indexOf('function _scrollToComment'));
    assert.match(row, /ctx\.docRowLabel/);
    assert.match(row, /ctx\.docIsStale/);
    const scroll = src.slice(src.indexOf('function _scrollToComment'), src.indexOf('function render'));
    assert.ok(scroll.indexOf('ctx.docScrollTo') !== -1 && scroll.indexOf('ctx.docScrollTo') < scroll.indexOf('tr.cr-diff-line'));
  });

  test('orderComments puts the active file first (by line), then other files (by path, then line)', () => {
    const comments = [
      { id: 1, file_path: 'z.js', line_start: 3 },
      { id: 2, file_path: 'active.js', line_start: 20 },
      { id: 3, file_path: 'active.js', line_start: 5 },
      { id: 4, file_path: 'a.js', line_start: 1 },
    ];
    const order = Rail.orderComments(comments, 'active.js').map((c) => c.id);
    assert.deepEqual(order, [3, 2, 4, 1]);
  });

  test('rail open/closed is persisted under ctm.review.railOpen (closed by default), not a viewport width', () => {
    const railSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'review-comments-rail.js'), 'utf8');
    assert.ok(railSrc.includes('ctm.review.railOpen'));
    assert.ok(!railSrc.includes('defaultCollapsed'));
    const reviewsSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'reviews.js'), 'utf8');
    for (const fn of ['renderHeader', 'renderDocHeader', 'renderSourceHeader']) {
      const start = reviewsSrc.indexOf(`function ${fn}(`);
      const end = reviewsSrc.indexOf('\n}\n', start);
      assert.ok(start >= 0 && reviewsSrc.slice(start, end).includes('toggleButtonHtml'), `${fn} renders the rail toggle`);
    }
  });
});

// resetState() extracted out of reviews.js's
// CR.openReview/openDocumentReview/openSourceView (was compressed onto a handful of
// multi-statement lines to hold reviews.js's ceiling — extracted here instead, since that
// compression defeated the point of the ceiling).
describe('public/js/review-pane.js resetState', () => {
  const ReviewPane = require('../public/js/review-pane.js');

  test("resetState('src', { keepReview }) preserves reviewId/comments across a same-file reopen", () => {
    const crState = { reviewId: 99, comments: [{ id: 1, body: 'kept' }] };
    ReviewPane.resetState(crState, 'src', {
      sessionId: 's1', filePath: 'a.js', targetLine: 5, cwd: '/proj',
      keepReview: { id: 99, comments: [{ id: 1, body: 'kept' }] },
    });
    assert.equal(crState.reviewId, 99);
    assert.deepEqual(crState.comments, [{ id: 1, body: 'kept' }]);
    assert.equal(crState.reviewType, 'src');
    assert.equal(crState.activeFile, 'a.js');
    assert.equal(crState.sourceLine, 5);
    assert.equal(crState._sourceCwd, '/proj');
  });

  test("resetState('code') always clears reviewId/comments — no keepReview for the diff pane", () => {
    const crState = { reviewId: 99, comments: [{ id: 1, body: 'stale' }] };
    ReviewPane.resetState(crState, 'code', { sessionId: 's1', projectPath: '/proj' });
    assert.equal(crState.reviewId, null);
    assert.deepEqual(crState.comments, []);
    assert.equal(crState.reviewType, 'code');
    assert.equal(crState.projectPath, '/proj');
    assert.equal(crState.pane, 'diff');
    assert.equal(crState.tree, null);
    assert.equal(crState.fileBlob, null);
    assert.equal(crState.focusedLine, null);
  });

  test("resetState('doc') sets docLine and reviewType, without touching src-only fields", () => {
    const crState = {};
    ReviewPane.resetState(crState, 'doc', { sessionId: null, filePath: 'guide.md', targetLine: 12 });
    assert.equal(crState.reviewType, 'doc');
    assert.equal(crState.docLine, 12);
    assert.equal(crState.activeFile, 'guide.md');
    assert.equal(crState.source, undefined);
  });

  // refreshDocumentPane must NEVER call loadDiff/refreshDiff while
  // in doc mode with no document loaded — that was the exact bug (CR.refreshDocument used
  // to fall through to CR.refreshDiff whenever crState.document was missing, which is ALWAYS
  // true right after opening the Docs tab). A fake ctx with a spy on loadDiff proves it.
  describe('refreshDocumentPane', () => {
    test('doc mode, no document loaded: reloads the document list, never calls loadDiff', async () => {
      let loadDiffCalls = 0;
      let reloadCalls = 0;
      const ctx = {
        crState: { reviewType: 'doc', document: null },
        loadDiff: async () => { loadDiffCalls++; },
        reloadDocumentList: async () => { reloadCalls++; },
        openDocumentReview: async () => { throw new Error('must not open a document that was never loaded'); },
      };
      await ReviewPane.refreshDocumentPane(ctx);
      assert.equal(loadDiffCalls, 0);
      assert.equal(reloadCalls, 1);
    });

    test('doc mode, a document IS loaded: re-opens that document, never calls loadDiff', async () => {
      let loadDiffCalls = 0;
      let openedPath = null;
      const ctx = {
        crState: { reviewType: 'doc', document: { path: '/repo/docs/guide.md', line: 3 }, docLine: 3, sessionId: 's1' },
        loadDiff: async () => { loadDiffCalls++; },
        reloadDocumentList: async () => { throw new Error('must not reload the list when a document is already loaded'); },
        openDocumentReview: async (path) => { openedPath = path; },
      };
      await ReviewPane.refreshDocumentPane(ctx);
      assert.equal(loadDiffCalls, 0);
      assert.equal(openedPath, '/repo/docs/guide.md');
    });

    test('code mode: delegates to loadDiff (the pre-existing CR.refreshDiff path)', async () => {
      let loadDiffCalls = 0;
      const ctx = {
        crState: { reviewType: 'code' },
        loadDiff: async () => { loadDiffCalls++; },
      };
      await ReviewPane.refreshDocumentPane(ctx);
      assert.equal(loadDiffCalls, 1);
    });
  });
});

// Pure sectioning core for the queue-first hub —
// repo groups land in Awaiting review / Active / Clean / Stale instead of one flat list.
describe('public/js/review-hub-sections.js pure core', () => {
  const HubSections = require('../public/js/review-hub-sections.js');
  const DAY_MS = 24 * 60 * 60 * 1000;
  const NOW = Date.parse('2026-09-27T00:00:00Z');

  function group(key, members) { return { key, members }; }
  function member({ fileCount = 0, active = false, lastSessionAt = '' } = {}) {
    return { fileCount, lastSessionAt, sessions: active ? [{ id: 's1', active: true }] : [] };
  }

  test('dirty + idle -> Awaiting review', () => {
    const sections = HubSections.sectionize([group('r1', [member({ fileCount: 2 })])], { now: NOW });
    assert.equal(sections.length, 1);
    assert.equal(sections[0].id, 'awaiting');
    assert.equal(sections[0].groups.length, 1);
  });

  test('dirty + active session -> Active', () => {
    const sections = HubSections.sectionize([group('r1', [member({ fileCount: 2, active: true })])], { now: NOW });
    assert.equal(sections.length, 1);
    assert.equal(sections[0].id, 'active');
  });

  test('clean, session within 7 days -> Clean', () => {
    const recent = new Date(NOW - 2 * DAY_MS).toISOString();
    const sections = HubSections.sectionize([group('r1', [member({ lastSessionAt: recent })])], { now: NOW });
    assert.equal(sections.length, 1);
    assert.equal(sections[0].id, 'clean');
  });

  test('clean, session 8 days old -> Stale', () => {
    const old = new Date(NOW - 8 * DAY_MS).toISOString();
    const sections = HubSections.sectionize([group('r1', [member({ lastSessionAt: old })])], { now: NOW });
    assert.equal(sections.length, 1);
    assert.equal(sections[0].id, 'stale');
  });

  test('clean, no session at all -> Stale', () => {
    const sections = HubSections.sectionize([group('r1', [member()])], { now: NOW });
    assert.equal(sections.length, 1);
    assert.equal(sections[0].id, 'stale');
  });

  test('mixed group (one dirty+idle member, one active member) resolves to the higher-priority Awaiting section', () => {
    const members = [member({ fileCount: 3 }), member({ active: true })];
    const sections = HubSections.sectionize([group('r1', members)], { now: NOW });
    assert.equal(sections.length, 1);
    assert.equal(sections[0].id, 'awaiting');
  });

  test('empty sections are omitted from the output', () => {
    const sections = HubSections.sectionize([group('r1', [member({ fileCount: 1 })])], { now: NOW });
    assert.deepEqual(sections.map((s) => s.id), ['awaiting']);
  });

  test('sections come back in the fixed order: awaiting, active, clean, stale', () => {
    const old = new Date(NOW - 30 * DAY_MS).toISOString();
    const recent = new Date(NOW - 1 * DAY_MS).toISOString();
    const groups = [
      group('stale-repo', [member({ lastSessionAt: old })]),
      group('active-repo', [member({ active: true })]),
      group('clean-repo', [member({ lastSessionAt: recent })]),
      group('awaiting-repo', [member({ fileCount: 5 })]),
    ];
    const sections = HubSections.sectionize(groups, { now: NOW });
    assert.deepEqual(sections.map((s) => s.id), ['awaiting', 'active', 'clean', 'stale']);
  });

  test('renderSectionsHtml skips empty sections and marks collapsed sections via sectionState', () => {
    const sections = HubSections.sectionize([group('r1', [member({ fileCount: 1 })])], { now: NOW });
    const html = HubSections.renderSectionsHtml(sections, {
      renderGroupHtml: (g) => `<div data-g="${g.key}"></div>`,
      sectionState: { awaiting: true },
    });
    assert.match(html, /data-section-id="awaiting"/);
    assert.match(html, /class="cr-section collapsed"/);
    assert.match(html, /data-g="r1"/);
  });
});
