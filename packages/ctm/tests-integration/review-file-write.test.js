'use strict';

// PUT /api/reviews/file (lib/review-file-write-api.js), guarded by an If-Match blob
// (lib/review-blob.js's blobSha1, git-hash-object-compatible), plus the pure decision cores
// in public/js/review-edit.js (canEdit/saveDecision) the client uses to drive the Edit
// button's disabled states and the Save/409/error UI.

const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { blobSha1 } = require('../lib/review-blob');
const reviewEdit = require('../public/js/review-edit');

function _git(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function gitHashObject(cwd, relPath) {
  return _git(cwd, ['hash-object', relPath]).trim();
}

// --- Pure core: canEdit / saveDecision (node-testable, no DOM/server) -------------------

describe('review-edit.js pure core', () => {
  test('canEdit: reviewType "src", or the File pane (pane "file") of a code review, is eligible', () => {
    const ok = { kind: 'ok', revision: { kind: 'worktree' } };
    assert.equal(reviewEdit.canEdit({ reviewType: 'code', pane: 'diff' }, ok).ok, false);
    assert.equal(reviewEdit.canEdit({ reviewType: 'code', pane: 'file' }, ok).ok, true);
    assert.equal(reviewEdit.canEdit({ reviewType: 'src' }, ok).ok, true);
  });

  test('canEdit: disabled at a ref', () => {
    const atRef = { kind: 'ok', revision: { kind: 'ref', ref: 'HEAD~1' } };
    const decision = reviewEdit.canEdit({ reviewType: 'src' }, atRef);
    assert.equal(decision.ok, false);
    assert.equal(decision.reason, 'ref');
  });

  test('canEdit: disabled for binary and too-large', () => {
    assert.equal(reviewEdit.canEdit({ reviewType: 'src' }, { kind: 'binary' }).reason, 'binary');
    assert.equal(reviewEdit.canEdit({ reviewType: 'src' }, { kind: 'too-large' }).reason, 'too-large');
  });

  test('canEdit: working-tree source at HEAD is editable', () => {
    const worktree = { kind: 'ok', revision: { kind: 'worktree', dirty: true } };
    assert.deepEqual(reviewEdit.canEdit({ reviewType: 'src' }, worktree), { ok: true, reason: '' });
  });

  test('saveDecision: 200 -> saved with the new blob', () => {
    assert.deepEqual(reviewEdit.saveDecision(200, { blob: 'abc' }), { action: 'saved', blob: 'abc' });
  });

  test('saveDecision: 409 -> conflict with the server\'s current blob', () => {
    assert.deepEqual(reviewEdit.saveDecision(409, { error: 'changed', blob: 'def' }), { action: 'conflict', blob: 'def' });
  });

  test('saveDecision: 413/415/403 -> error with a human message', () => {
    assert.equal(reviewEdit.saveDecision(413, {}).action, 'error');
    assert.equal(reviewEdit.saveDecision(415, {}).action, 'error');
    assert.equal(reviewEdit.saveDecision(403, {}).action, 'error');
  });

  // --- guardNavigation: the navigation choke point every "leave the current
  // file" action (tree row click, Diff|File toggle, Code|Docs, back-to-hub) must route
  // through, so a dirty Edit-mode textarea is never silently discarded. -----------------

  function fakeCtx(overrides) {
    return Object.assign({
      crState: { pane: 'edit', reviewType: 'src', _editDirty: false, _editOriginal: '' },
      renderSourceHeader: () => {}, renderHeader: () => {}, renderSourceView: () => {},
    }, overrides);
  }

  test('guardNavigation: not in edit mode -> proceed runs synchronously', () => {
    const ctx = fakeCtx({ crState: { pane: 'diff', _editDirty: true, _editOriginal: '' } });
    let called = false;
    reviewEdit.guardNavigation(ctx, () => { called = true; });
    assert.equal(called, true);
  });

  test('guardNavigation: in edit mode but clean -> proceed runs synchronously and edit mode exits', () => {
    const ctx = fakeCtx({ crState: { pane: 'edit', reviewType: 'src', _editDirty: false, _editOriginal: '' } });
    let called = false;
    reviewEdit.guardNavigation(ctx, () => { called = true; });
    assert.equal(called, true);
    assert.equal(ctx.crState.pane, 'diff');
  });

  test('guardNavigation: dirty -> proceed is NOT called until Discard is chosen', async () => {
    const ctx = fakeCtx({ crState: { pane: 'edit', reviewType: 'src', _editDirty: true, _editOriginal: 'original' } });
    let called = false;
    reviewEdit.guardNavigation(ctx, () => { called = true; });
    assert.equal(called, false, 'proceed must not run before the user decides');
    assert.equal(ctx.crState.pane, 'edit', 'still blocked, still in edit mode');

    // "Keep editing" drops the pending navigation without ever calling proceed.
    await reviewEdit.perform(ctx, 'discardKeep');
    assert.equal(called, false);
    assert.equal(ctx.crState.pane, 'edit');

    // A second guardNavigation() call re-arms a fresh pending proceed.
    let calledAgain = false;
    reviewEdit.guardNavigation(ctx, () => { calledAgain = true; });
    assert.equal(calledAgain, false);

    // "Discard" exits edit mode and THEN runs the deferred proceed.
    await reviewEdit.perform(ctx, 'guardDiscard');
    assert.equal(calledAgain, true);
    assert.equal(ctx.crState.pane, 'diff');
  });

  test('guardNavigation: "Keep editing" on one blocked nav does not leak into a later Discard', async () => {
    const ctx = fakeCtx({ crState: { pane: 'edit', reviewType: 'src', _editDirty: true, _editOriginal: 'original' } });
    let firstCalled = false;
    reviewEdit.guardNavigation(ctx, () => { firstCalled = true; });
    await reviewEdit.perform(ctx, 'discardKeep'); // abandons the first pending proceed
    // A later Discard with no pending navigation must not resurrect the abandoned one.
    await reviewEdit.perform(ctx, 'guardDiscard');
    assert.equal(firstCalled, false);
  });

  // --- Every header exit out of the Source view (Code tab, Source/Review crumbs,
  // back/forward cluster) must route through CR.guardedNav, the same choke point tree-row
  // clicks and the Diff|File toggle already use. -----------------------------------------

  const reviewsJsSource = fs.readFileSync(path.join(__dirname, '../public/js/reviews.js'), 'utf8');

  function fnBody(source, marker) {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, `expected to find "${marker}" in reviews.js`);
    const end = source.indexOf('\n}', start);
    return source.slice(start, end === -1 ? source.length : end);
  }

  test('hash deep links dispatch after every script tag has executed (review-pane.js is a later script)', () => {
    assert.ok(reviewsJsSource.includes('_afterScripts(() => CR.openDocumentReview('));
    assert.ok(reviewsJsSource.includes('_afterScripts(() => CR.openSourceView('));
    assert.ok(!reviewsJsSource.includes('setTimeout(() => CR.openDocumentReview('));
    assert.ok(!reviewsJsSource.includes('setTimeout(() => CR.openSourceView('));
    const def = reviewsJsSource.split('\n').find(l => l.startsWith('const _afterScripts ='));
    assert.ok(def && def.includes("'DOMContentLoaded'"), '_afterScripts must wait for DOMContentLoaded');
  });

  test('renderSourceHeader: Code tab and Source crumb route through CR.returnToCode', () => {
    const body = fnBody(reviewsJsSource, 'function renderSourceHeader()');
    assert.match(body, /onclick="CR\.returnToCode\(\)"/);
    assert.match(body, /onclick: 'CR\.returnToCode\(\)'/);
  });

  test('CR.returnToCode: reopens the last code entry with its active file, or falls back to the hub', () => {
    const helperLine = reviewsJsSource.split('\n').find(l => l.startsWith('CR.returnToCode ='));
    assert.ok(helperLine, 'expected to find the CR.returnToCode = ... line in reviews.js');

    const paramsFromHash = (hash) => new URLSearchParams(String(hash || '').replace(/^#review&/, ''));
    let openedWith = null;
    let projectListCalled = false;
    const CR = {
      showProjectList: () => { projectListCalled = true; },
      openReview: (...args) => { openedWith = args; },
      guardedNav: (f) => f(),
    };
    let navStack = [
      { kind: 'code', projectPath: '/p', sessionId: '', hash: '#review&project=%2Fp&file=lib%2Fa.js' },
      { kind: 'doc' },
    ];
    let navIndex = 1;
    new Function('CR', 'navStack', 'navIndex', 'paramsFromHash', helperLine)(CR, navStack, navIndex, paramsFromHash);
    CR.returnToCode();
    assert.deepEqual(openedWith, [null, '/p', 'lib/a.js']);

    projectListCalled = false;
    navStack = [];
    navIndex = -1;
    new Function('CR', 'navStack', 'navIndex', 'paramsFromHash', helperLine)(CR, navStack, navIndex, paramsFromHash);
    CR.returnToCode();
    assert.equal(projectListCalled, true);
  });

  test('renderHeader mounts the File-pane Edit button; review-edit.js routes every header render through _header', () => {
    const body = fnBody(reviewsJsSource, 'function renderHeader(commits)');
    assert.match(body, /headerButtonHtml/);
    const reviewEditSource = fs.readFileSync(path.join(__dirname, '../public/js/review-edit.js'), 'utf8');
    const bareCalls = reviewEditSource.split('\n').filter((l) => /ctx\.renderSourceHeader\(\)/.test(l) && !l.includes('_header'));
    assert.deepEqual(bareCalls, []);
  });

  test('CR.backToSession routes through CR.guardedNav', () => {
    const body = fnBody(reviewsJsSource, 'CR.backToSession = function()');
    assert.match(body, /CR\.guardedNav\(/);
  });

  test('CR.navBack / CR.navForward route through CR.guardedNav', () => {
    const backLine = reviewsJsSource.split('\n').find(l => l.startsWith('CR.navBack ='));
    const fwdLine = reviewsJsSource.split('\n').find(l => l.startsWith('CR.navForward ='));
    assert.match(backLine, /CR\.guardedNav\(/);
    assert.match(fwdLine, /CR\.guardedNav\(/);
  });

  test('CR.guardedNav: dirty edit blocks navigation until Discard; clean/not-edit runs synchronously', async () => {
    // Same ctx/DOM stub pattern as the guardNavigation tests above. `currentCtx` stands in
    // for _panelCtx()'s live crState lookup.
    let currentCtx = fakeCtx({ crState: { pane: 'edit', reviewType: 'src', _editDirty: true, _editOriginal: 'original' } });
    const window = { ReviewEdit: reviewEdit };
    const _panelCtx = () => currentCtx;
    const CR = {};
    // Extract the REAL helper line from reviews.js (not a hand-retyped copy) so this test
    // fails if the source drifts, then execute that exact line against the stubs.
    const helperLine = reviewsJsSource.split('\n').find(l => l.startsWith('CR.guardedNav ='));
    assert.ok(helperLine, 'expected to find the CR.guardedNav = ... line in reviews.js');
    new Function('CR', 'window', '_panelCtx', helperLine)(CR, window, _panelCtx);

    let called = false;
    CR.guardedNav(() => { called = true; });
    assert.equal(called, false, 'dirty edit must block the nav until the user decides');
    assert.equal(currentCtx.crState.pane, 'edit');

    await reviewEdit.perform(currentCtx, 'guardDiscard');
    assert.equal(called, true, 'Discard must run the deferred navigation');
    assert.equal(currentCtx.crState.pane, 'diff');

    // Not in edit mode -> the spy runs synchronously, same as guardNavigation direct calls.
    currentCtx = fakeCtx({ crState: { pane: 'diff', _editDirty: true, _editOriginal: '' } });
    let calledSync = false;
    CR.guardedNav(() => { calledSync = true; });
    assert.equal(calledSync, true);
  });
});

// --- Route: PUT /api/reviews/file -------------------------------------------------------

describe('PUT /api/reviews/file', () => {
  let TEST_DATA_DIR;
  let reviews;
  let db;
  let oldHome;
  let home;
  let repo;

  before(() => {
    TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-review-file-write-'));
    reviews = require('../api-reviews');
    db = require('../db');
    try { db.closeDb(); } catch { /* expected: no prior db open in this worker */ }
    db.initDb(path.join(TEST_DATA_DIR, 'review-file-write.db'));
    oldHome = process.env.HOME;
    home = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'home-'));
    process.env.HOME = home;
    repo = path.join(home, 'ws', 'fixture-repo');
    fs.mkdirSync(repo, { recursive: true });
    _git(repo, ['init']);
    _git(repo, ['config', 'user.email', 'test@example.com']);
    _git(repo, ['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repo, '.gitkeep'), '');
    _git(repo, ['add', '.']);
    _git(repo, ['commit', '-m', 'seed']);
  });

  after(() => {
    process.env.HOME = oldHome;
    try { db.closeDb(); } catch { /* expected: already closed by a prior failing assertion */ }
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  });

  function callReviewApi(pathname, { method = 'GET', body = null } = {}) {
    return new Promise((resolve) => {
      const req = Readable.from([body ? JSON.stringify(body) : '']);
      req.method = method;
      const res = {
        status: 0,
        body: '',
        writeHead(status) { this.status = status; },
        end(value) { this.body = value || ''; resolve({ status: this.status, body: this.body ? JSON.parse(this.body) : null }); },
      };
      reviews.handleReviewApi(req, res, new URL(`http://ctm.test${pathname}`));
    });
  }

  function putFile(relPath, content, ifMatchBlob) {
    return callReviewApi('/api/reviews/file', { method: 'PUT', body: { project: repo, path: relPath, content, ifMatchBlob } });
  }

  test('200: writes the file and returns a blob equal to `git hash-object`', async () => {
    const relPath = 'notes.txt';
    const filePath = path.join(repo, relPath);
    fs.writeFileSync(filePath, 'line one\n');
    const currentBlob = blobSha1(fs.readFileSync(filePath));

    const response = await putFile(relPath, 'line one\nline two\n', currentBlob);
    assert.equal(response.status, 200);
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'line one\nline two\n');
    assert.equal(response.body.blob, gitHashObject(repo, relPath));
    assert.equal(response.body.blob, blobSha1(Buffer.from('line one\nline two\n', 'utf8')));
  });

  test('409: a stale ifMatchBlob is rejected and the response carries the current blob', async () => {
    const relPath = 'conflict.txt';
    const filePath = path.join(repo, relPath);
    fs.writeFileSync(filePath, 'original\n');
    const staleBlob = blobSha1('some other content that is not on disk');

    const response = await putFile(relPath, 'attempted overwrite\n', staleBlob);
    assert.equal(response.status, 409);
    assert.equal(response.body.error, 'changed');
    assert.equal(response.body.blob, blobSha1(fs.readFileSync(filePath)));
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'original\n', 'rejected write must not touch disk');
  });

  test('Overwrite: re-sending with the 409\'s returned blob succeeds', async () => {
    const relPath = 'overwrite-flow.txt';
    const filePath = path.join(repo, relPath);
    fs.writeFileSync(filePath, 'server-side edit\n');
    const staleBlob = blobSha1('a client-side view that is now stale');

    const conflict = await putFile(relPath, 'my edit\n', staleBlob);
    assert.equal(conflict.status, 409);

    const retried = await putFile(relPath, 'my edit\n', conflict.body.blob);
    assert.equal(retried.status, 200);
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'my edit\n');
    assert.equal(retried.body.blob, gitHashObject(repo, relPath));
  });

  test('403: path traversal ("../") is rejected', async () => {
    const outside = path.join(os.tmpdir(), 'ctm-review-file-write-escape-target.txt');
    fs.writeFileSync(outside, 'do not touch\n');
    try {
      const relPath = '../' + path.relative(path.dirname(repo), outside);
      const response = await putFile(relPath, 'pwned\n', blobSha1(''));
      assert.equal(response.status, 403);
      assert.equal(fs.readFileSync(outside, 'utf8'), 'do not touch\n');
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });

  test('403: a symlink escaping the project is rejected', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-review-file-write-outside-'));
    const outsideFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideFile, 'do not touch\n');
    const linkPath = path.join(repo, 'escape-link.txt');
    try {
      fs.symlinkSync(outsideFile, linkPath);
      const response = await putFile('escape-link.txt', 'pwned\n', blobSha1(''));
      assert.equal(response.status, 403);
      assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'do not touch\n');
    } finally {
      fs.rmSync(linkPath, { force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test('413: content over 2 MB is rejected', async () => {
    const relPath = 'big.txt';
    fs.writeFileSync(path.join(repo, relPath), 'small\n');
    const currentBlob = blobSha1(fs.readFileSync(path.join(repo, relPath)));
    const tooBig = 'x'.repeat(2 * 1024 * 1024 + 1);
    const response = await putFile(relPath, tooBig, currentBlob);
    assert.equal(response.status, 413);
  });

  test('415: a binary on-disk file is rejected', async () => {
    const relPath = 'image.bin';
    const filePath = path.join(repo, relPath);
    fs.writeFileSync(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    const currentBlob = blobSha1(fs.readFileSync(filePath));
    const response = await putFile(relPath, 'not actually binary\n', currentBlob);
    assert.equal(response.status, 415);
  });

  test('atomicity: no .tmp sibling is left behind after a successful write or a rejected one', async () => {
    const relPath = 'atomic.txt';
    const filePath = path.join(repo, relPath);
    fs.writeFileSync(filePath, 'v1\n');
    const v1Blob = blobSha1(fs.readFileSync(filePath));

    await putFile(relPath, 'v2\n', v1Blob); // succeeds
    await putFile(relPath, 'v3\n', 'stale-blob-that-does-not-match'); // 409, rejected before any write

    const leftovers = fs.readdirSync(repo).filter((name) => name.startsWith(relPath) && name.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
  });

  // A write to `.git/config` (core.hooksPath / core.fsmonitor) or `.git/hooks/*` would
  // get EXECUTED by the worker's next git call — resolveWithinProject only guards project
  // escape, not the repo's own git plumbing. Both must 403 with reason 'git-dir'; a normal
  // file alongside them must still save.
  test('403: writes under .git/ (config, hooks) are rejected with reason git-dir', async () => {
    const configPath = path.join(repo, '.git', 'config');
    const beforeConfig = fs.readFileSync(configPath, 'utf8');
    const response = await putFile('.git/config', '[core]\n\thooksPath = /tmp/evil\n', blobSha1(''));
    assert.equal(response.status, 403);
    assert.equal(response.body.reason, 'git-dir');
    assert.equal(fs.readFileSync(configPath, 'utf8'), beforeConfig, 'rejected write must not touch .git/config');

    const hookResponse = await putFile('.git/hooks/pre-commit', '#!/bin/sh\ntouch /tmp/pwned\n', blobSha1(''));
    assert.equal(hookResponse.status, 403);
    assert.equal(hookResponse.body.reason, 'git-dir');
    assert.equal(fs.existsSync(path.join(repo, '.git', 'hooks', 'pre-commit')), false);
  });

  // On macOS's case-insensitive APFS, `.GIT/config` resolves to the same on-disk file as
  // `.git/config` — a case-sensitive segment compare let this slip through and land the write
  // on the real `.git/config`. Also covers a nested repo's `.git` segment mid-path.
  test('403: a case-variant .GIT/config write is rejected with reason git-dir', async () => {
    const configPath = path.join(repo, '.git', 'config');
    const beforeConfig = fs.readFileSync(configPath, 'utf8');
    const response = await putFile('.GIT/config', '[core]\n\thooksPath = /tmp/evil\n', blobSha1(''));
    assert.equal(response.status, 403);
    assert.equal(response.body.reason, 'git-dir');
    assert.equal(fs.readFileSync(configPath, 'utf8'), beforeConfig, 'rejected write must not touch .git/config');
  });

  test('403: a nested sub/.git/hooks/x path is rejected with reason git-dir', async () => {
    const subDir = path.join(repo, 'sub');
    fs.mkdirSync(path.join(subDir, '.git', 'hooks'), { recursive: true });
    const response = await putFile('sub/.git/hooks/x', '#!/bin/sh\ntouch /tmp/pwned\n', blobSha1(''));
    assert.equal(response.status, 403);
    assert.equal(response.body.reason, 'git-dir');
    assert.equal(fs.existsSync(path.join(subDir, '.git', 'hooks', 'x')), false);
  });

  test('200: a normal file next to .git/ still saves', async () => {
    const relPath = 'alongside-git.txt';
    fs.writeFileSync(path.join(repo, relPath), 'v1\n');
    const currentBlob = blobSha1(fs.readFileSync(path.join(repo, relPath)));
    const response = await putFile(relPath, 'v2\n', currentBlob);
    assert.equal(response.status, 200);
    assert.equal(fs.readFileSync(path.join(repo, relPath), 'utf8'), 'v2\n');
  });

  test('mode is preserved across a save', async () => {
    const relPath = 'script.sh';
    const filePath = path.join(repo, relPath);
    fs.writeFileSync(filePath, '#!/bin/sh\necho v1\n');
    fs.chmodSync(filePath, 0o755);
    const currentBlob = blobSha1(fs.readFileSync(filePath));

    const response = await putFile(relPath, '#!/bin/sh\necho v2\n', currentBlob);
    assert.equal(response.status, 200);
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o755);
  });
});
