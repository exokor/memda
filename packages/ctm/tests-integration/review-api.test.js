'use strict';

const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { createWorktreeWorkerClient } = require('../lib/worktree-worker-client');
const filePreview = require('../lib/file-preview');
const { refusal } = require('../lib/session-path-grant');
const fileResolutionClient = require('../public/js/file-resolution-client');
const { setRouteErrorSink } = require('../lib/route-error');

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-review-api-'));
// Explicit non-Git boundary for this scratch tree: a host `.git` above os.tmpdir() must never
// authorize a naked fixture. Nested real-repo fixtures keep their own `.git`, and the first marker wins.
fs.writeFileSync(path.join(TEST_DATA_DIR, '.git'), 'invalid marker: this scratch tree is deliberately not a repository\n');

// CTM_DATA_DIR must be set BEFORE `../db` is first required: db/init/01.js captures
// DATA_DIR/DEFAULT_IMAGES_DIR from it at module load, and `../api-reviews` pulls in
// `../db-owner-client` -> `../db` transitively. Doing it in a hook (rather than at module top
// level) keeps the mutation inside a function body so it cannot leak into every other file that
// shares this `node --test` process; after() restores the key exactly.
let reviews;
let db;
let dbOwnerClient;
let __originalCtmDataDir;

before(() => {
  __originalCtmDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = TEST_DATA_DIR;
  reviews = require('../api-reviews');
  db = require('../db');
  dbOwnerClient = require('../db-owner-client');
});

after(() => {
  try { db.closeDb(); } catch {}
  if (__originalCtmDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = __originalCtmDataDir;
  try { fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }); } catch {}
});

afterEach(() => {
  setRouteErrorSink(null);
});

function callReviewApi(pathname, { method = 'GET', body = null, rawBody = null } = {}) {
  return new Promise(resolve => {
    const req = rawBody != null
      ? Readable.from([rawBody])
      : (body ? Readable.from([JSON.stringify(body)]) : Readable.from([]));
    req.method = method;
    const res = {
      status: 0,
      headers: null,
      body: '',
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers;
      },
      end(value) {
        this.body = value || '';
        resolve({ status: this.status, headers: this.headers, body: this.body ? JSON.parse(this.body) : null });
      },
    };
    reviews.handleReviewApi(req, res, new URL(`http://ctm.test${pathname}`));
  });
}

function recordingRouteSink() {
  const reports = [];
  return {
    reports,
    report(scope, error, details) {
      reports.push({ scope, error, details });
    },
  };
}

test('review invalid JSON preserves invalid_body and reports exactly once', async () => {
  const sink = recordingRouteSink();
  setRouteErrorSink(sink);

  const response = await callReviewApi('/api/reviews', {
    method: 'POST',
    rawBody: '{not-json',
  });

  assert.equal(response.status, 400);
  assert.equal(response.body.error, 'invalid_body');
  assert.equal(response.body.code, 'INVALID_BODY');
  assert.equal(sink.reports.length, 1);
  assert.equal(sink.reports[0].scope, 'route:POST /api/reviews');
});

test('review route-owned validation remains 400 and reports exactly once', async () => {
  const sink = recordingRouteSink();
  setRouteErrorSink(sink);

  const response = await callReviewApi('/api/review-comments/1', {
    method: 'PUT',
    body: { status: 'invalid' },
  });

  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'VALIDATION_ERROR');
  assert.equal(sink.reports.length, 1);
  assert.equal(sink.reports[0].scope, 'route:PUT /api/review-comments/1');
});

test('review internal failure ignores the legacy 400 hint and reports exactly once', async () => {
  const sink = recordingRouteSink();
  setRouteErrorSink(sink);
  const original = dbOwnerClient.updateReview;
  dbOwnerClient.updateReview = async () => {
    throw Object.assign(new TypeError('internal argument construction failed'), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
  };
  try {
    const response = await callReviewApi('/api/reviews/1', {
      method: 'PUT',
      body: { summary: 'updated' },
    });
    assert.equal(response.status, 500);
    assert.equal(response.body.error, 'internal argument construction failed');
    assert.equal(response.body.code, 'ERR_INVALID_ARG_TYPE');
    assert.equal(sink.reports.length, 1);
    assert.equal(sink.reports[0].scope, 'route:PUT /api/reviews/1');
  } finally {
    dbOwnerClient.updateReview = original;
  }
});

test('review comment input is normalized before persistence', () => {
  const row = reviews._sanitizeReviewCommentInput(7, {
    file_path: ' src/app.js ',
    line_start: '5',
    line_end: '2',
    side: 'unexpected',
    body: ' Fix this ',
    severity: 'issue"><img src=x onerror=alert(1)>',
  });

  assert.deepEqual(row, {
    review_id: 7,
    file_path: 'src/app.js',
    line_start: 5,
    line_end: 5,
    side: 'new',
    body: 'Fix this',
    severity: 'comment',
    ai_generated: false,
  });
});

test('review comment update rejects invalid status but normalizes severity', () => {
  assert.deepEqual(reviews._sanitizeReviewCommentUpdate({
    body: ' Looks good ',
    severity: 'ISSUE',
    status: 'resolved',
  }), {
    body: 'Looks good',
    severity: 'issue',
    status: 'resolved',
  });

  assert.throws(
    () => reviews._sanitizeReviewCommentUpdate({ status: '"><script>alert(1)</script>' }),
    /Invalid review comment status/
  );
});

test('review prompt composition normalizes legacy malicious severities', () => {
  const prompt = reviews.composeReviewPrompt({
    comments: [{
      file_path: 'src/app.js',
      line_start: 12,
      line_end: 12,
      status: 'open',
      severity: 'issue"><img src=x onerror=alert(1)>',
      body: 'Use a parameterized query.',
    }],
  });

  assert.match(prompt, /\*\*Line 12\*\*: Use a parameterized query\./);
  assert.doesNotMatch(prompt, /onerror|<img|script|issue">/);
});

test('database layer defensively normalizes stored review comment fields', () => {
  db.initDb(path.join(TEST_DATA_DIR, 'review-comments.db'));
  const reviewId = db.createReview({ project_path: '/tmp/project', base_ref: '' });
  const commentId = db.addReviewComment({
    review_id: reviewId,
    file_path: 'src/app.js',
    line_start: 1,
    side: '"><script>',
    body: 'Check this',
    severity: 'issue"><img src=x onerror=alert(1)>',
  });

  let review = db.getReview(reviewId);
  let comment = review.comments.find(c => c.id === commentId);
  assert.equal(comment.side, 'new');
  assert.equal(comment.severity, 'comment');

  db.updateReviewComment(commentId, { severity: 'ISSUE', status: 'unexpected' });
  review = db.getReview(reviewId);
  comment = review.comments.find(c => c.id === commentId);
  assert.equal(comment.severity, 'issue');
  assert.equal(comment.status, 'open');
});

test('review delete waits for the owner mutation and preserves its error response', async () => {
  const ownerClient = require('../db-owner-client');
  let settleDelete;
  try {
    ownerClient.configureOwnerMutations((action, args) => {
      assert.equal(action, 'deleteReview');
      assert.deepEqual(args, [73]);
      return new Promise(resolve => { settleDelete = resolve; });
    });

    let settled = false;
    const responsePromise = callReviewApi('/api/reviews/73', { method: 'DELETE' })
      .then(response => { settled = true; return response; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'the API must not acknowledge a delete before the owner resolves it');

    settleDelete();
    const success = await responsePromise;
    assert.equal(success.status, 200);
    assert.equal(success.headers['Content-Type'], 'application/json');
    assert.deepEqual(success.body, { ok: true });

    ownerClient.configureOwnerMutations(() => Promise.reject(new Error('owner delete failed')));
    const failure = await callReviewApi('/api/reviews/73', { method: 'DELETE' });
    assert.equal(failure.status, 500);
    assert.equal(failure.headers['Content-Type'], 'application/json');
    assert.deepEqual(failure.body, { error: 'owner delete failed', code: 'route_error' });
  } finally {
    ownerClient.configureOwnerMutations(null);
  }
});

test('document review API reads markdown and creates block-anchored reviews', async () => {
  try { db.closeDb(); } catch {}
  db.initDb(path.join(TEST_DATA_DIR, 'document-review.db'));
  const worker = createWorktreeWorkerClient();
  reviews.setGitReadRunner((op, payload) => worker.request(op, payload));
  let standaloneAuthorized = '';
  reviews.setSessionIdentityReader(async id => id === 'standalone-doc-session' ? { ctmCwd: standaloneAuthorized } : null);

  const oldHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'home-'));
  process.env.HOME = home;
  try {
    const repo = path.join(home, 'ws', 'docs-project');
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    execFileSync('git', ['init'], { env: sanitizedGitEnv(), cwd: repo, stdio: 'ignore' });
    const docPath = path.join(repo, 'docs', 'guide.md');
    fs.writeFileSync(docPath, [
      '# Reviewable Guide',
      '',
      'A paragraph that needs product feedback.',
      '',
      '- First item',
      '- Second item',
      '',
    ].join('\n'));
    const realDocPath = fs.realpathSync.native ? fs.realpathSync.native(docPath) : fs.realpathSync(docPath);
    const realRepo = fs.realpathSync.native ? fs.realpathSync.native(repo) : fs.realpathSync(repo);

    const read = await callReviewApi(`/api/reviews/document?path=${encodeURIComponent(docPath)}&line=3`);
    assert.equal(read.status, 200);
    assert.equal(read.body.document.relativePath, 'docs/guide.md');
    assert.equal(read.body.document.headings[0].text, 'Reviewable Guide');
    assert.ok(read.body.document.blocks.some(block => block.type === 'paragraph' && block.lineStart === 3));

    const opened = await callReviewApi('/api/reviews/document-review', {
      method: 'POST',
      body: { path: `${docPath}:3`, session_id: 'doc-session' },
    });
    assert.equal(opened.status, 201);
    assert.equal(opened.body.review.review_type, 'doc');
    assert.equal(opened.body.review.artifact_path, realDocPath);
    assert.equal(opened.body.review.project_path, realRepo);

    const openedRelative = await callReviewApi('/api/reviews/document-review', {
      method: 'POST',
      body: { path: 'docs/guide.md:5', cwd: repo, session_id: 'doc-session' },
    });
    assert.equal(openedRelative.status, 200);
    assert.equal(openedRelative.body.document.path, realDocPath);
    assert.equal(openedRelative.body.document.line, 5);
    assert.equal(openedRelative.body.review.artifact_path, realDocPath);

    const openedBareName = await callReviewApi('/api/reviews/document-review', {
      method: 'POST',
      body: { path: 'guide.md:5', cwd: repo, session_id: 'doc-session' },
    });
    assert.equal(openedBareName.status, 200);
    assert.equal(openedBareName.body.document.path, realDocPath);
    assert.equal(openedBareName.body.document.relativePath, 'docs/guide.md');

    const standaloneDir = path.join(home, 'ws', 'home');
    fs.mkdirSync(standaloneDir, { recursive: true });
    const standaloneDoc = path.join(standaloneDir, 'cruise-travel-plan.md');
    fs.writeFileSync(standaloneDoc, [
      '# Cruise Travel Plan',
      '',
      'A session-created tracker outside a git repository should still open in Review.',
      '',
    ].join('\n'));
    const realStandaloneDir = fs.realpathSync.native ? fs.realpathSync.native(standaloneDir) : fs.realpathSync(standaloneDir);
    standaloneAuthorized = realStandaloneDir;
    const realStandaloneDoc = fs.realpathSync.native ? fs.realpathSync.native(standaloneDoc) : fs.realpathSync(standaloneDoc);

    const openedStandalone = await callReviewApi('/api/reviews/document-review', {
      method: 'POST',
      body: { path: 'cruise-travel-plan.md:1', cwd: standaloneDir, session_id: 'standalone-doc-session' },
    });
    assert.equal(openedStandalone.status, 201);
    assert.equal(openedStandalone.body.document.path, realStandaloneDoc);
    assert.equal(openedStandalone.body.document.projectRoot, realStandaloneDir);
    assert.equal(openedStandalone.body.document.relativePath, 'cruise-travel-plan.md');
    assert.equal(openedStandalone.body.review.project_path, realStandaloneDir);

    fs.mkdirSync(path.join(repo, 'more-docs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'more-docs', 'guide.md'), '# Ambiguous Guide\n');
    const routeSink = recordingRouteSink();
    setRouteErrorSink(routeSink);
    const ambiguous = await callReviewApi('/api/reviews/document-review', {
      method: 'POST',
      body: { path: 'guide.md', cwd: repo, session_id: 'doc-session' },
    });
    assert.equal(ambiguous.status, 409);
    assert.match(ambiguous.body.error, /multiple documents match guide\.md/);
    assert.equal(ambiguous.body.code, 'EAMBIGUOUS');
    assert.equal(ambiguous.body.candidates.length, 2);
    assert.equal(routeSink.reports.length, 1);
    assert.equal(routeSink.reports[0].scope, 'route:POST /api/reviews/document-review');
    assert.deepEqual(
      ambiguous.body.candidates.map(candidate => candidate.relativePath).sort(),
      ['docs/guide.md', 'more-docs/guide.md']
    );

    const paragraph = opened.body.document.blocks.find(block => block.type === 'paragraph');
    const comment = await callReviewApi(`/api/reviews/${opened.body.id}/comments`, {
      method: 'POST',
      body: {
        file_path: docPath,
        line_start: paragraph.lineStart,
        line_end: paragraph.lineEnd,
        anchor_kind: 'block',
        block_id: paragraph.id,
        severity: 'question',
        body: 'Clarify who this guide is for.',
      },
    });
    assert.equal(comment.status, 201);

    const review = db.getReview(opened.body.id);
    assert.equal(review.comments[0].anchor_kind, 'block');
    assert.equal(review.comments[0].block_id, paragraph.id);
    assert.match(reviews.composeReviewPrompt(review), /documentation review comments/);
    assert.match(reviews.composeReviewPrompt(review), /Clarify who this guide is for/);

    const direct = reviews._documentReview.parseDocumentPathname(`${docPath}:3`, { home });
    assert.equal(direct.path, realDocPath);
    assert.equal(direct.line, 3);
  } finally {
    reviews.setGitReadRunner(null);
    reviews.setSessionIdentityReader(null);
    await worker.close();
    process.env.HOME = oldHome;
  }
});

// Raw caller: serve-html returns text/html (not JSON), so capture headers + raw body.
function callReviewApiRaw(pathname, { method = 'GET' } = {}) {
  return new Promise(resolve => {
    const req = Readable.from([]);
    req.method = method;
    req.headers = { host: 'ctm.test' };
    const res = {
      status: 0, headers: null, body: '',
      writeHead(status, headers) { this.status = status; this.headers = headers || {}; },
      end(value) { this.body = value ? value.toString() : ''; resolve({ status: this.status, headers: this.headers, body: this.body }); },
    };
    reviews.handleReviewApi(req, res, new URL(`http://ctm.test${pathname}`));
  });
}

test('resolveWithinProject blocks symlink + ../ escapes, allows in-project paths', () => {
  const root = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'rwp-'));
  fs.writeFileSync(path.join(root, 'page.html'), '<h1>ok</h1>');
  fs.mkdirSync(path.join(root, 'sub'));
  const outside = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'outside-'));
  fs.writeFileSync(path.join(outside, 'secret.html'), 'SECRET');
  // A symlink INSIDE the project pointing OUTSIDE it (the lexical-check bypass).
  const evil = path.join(root, 'evil.html');
  fs.symlinkSync(path.join(outside, 'secret.html'), evil);
  // A symlink inside the project pointing to another in-project file (legit).
  const okLink = path.join(root, 'sub', 'alias.html');
  fs.symlinkSync(path.join(root, 'page.html'), okLink);

  const realRoot = fs.realpathSync(root);
  // Normal in-project file → canonical realpath inside the project.
  assert.equal(reviews._resolveWithinProject(root, 'page.html'), path.join(realRoot, 'page.html'));
  // In-project symlink to an in-project target → allowed (resolves to the target).
  assert.equal(reviews._resolveWithinProject(root, 'sub/alias.html'), path.join(realRoot, 'page.html'));
  // Symlink escaping the project → rejected.
  assert.equal(reviews._resolveWithinProject(root, 'evil.html'), null);
  // Lexical ../ escape → rejected.
  assert.equal(reviews._resolveWithinProject(root, '../outside/secret.html'), null);
  assert.equal(reviews._resolveWithinProject(root, '/etc/passwd'), null);
  // Non-existent but lexically in-bounds → returned as the resolved lexical path
  // (can't be a symlink, so it's safe; caller 404s on read).
  assert.equal(reviews._resolveWithinProject(root, 'missing.html'), path.resolve(root, 'missing.html'));
});

test('serve-html sandboxes the response and refuses to follow an escaping symlink', async () => {
  const oldHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'serve-home-'));
  process.env.HOME = home;
  try {
    const repo = path.join(home, 'ws', 'html-project');
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init'], { env: sanitizedGitEnv(), cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'report.html'), '<h1>Report</h1>');
    // Symlink inside the repo pointing at a secret outside it.
    const secretDir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'secret-'));
    fs.writeFileSync(path.join(secretDir, 'secret.html'), '<h1>SECRET</h1>');
    fs.symlinkSync(path.join(secretDir, 'secret.html'), path.join(repo, 'leak.html'));

    const ok = await callReviewApiRaw(`/api/reviews/serve-html?project=${encodeURIComponent(repo)}&path=report.html`);
    assert.equal(ok.status, 200);
    assert.match(ok.body, /Static preview/);
    // XSS containment: sandbox CSP must be present so served HTML can't script the CTM origin.
    const csp = ok.headers['Content-Security-Policy'] || ok.headers['content-security-policy'] || '';
    assert.match(csp, /sandbox/, 'serve-html sets a sandbox CSP');

    // The escaping symlink must NOT be served (path traversal blocked at realpath).
    const blocked = await callReviewApiRaw(`/api/reviews/serve-html?project=${encodeURIComponent(repo)}&path=leak.html`);
    assert.equal(blocked.status, 403);
    assert.doesNotMatch(blocked.body, /SECRET/);
  } finally {
    process.env.HOME = oldHome;
  }
});

test('file resolve, static preview resources, and raw text share one canonical identity', async () => {
  const oldHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'preview-home-'));
  process.env.HOME = home;
  try {
    const repo = path.join(home, 'ws', 'preview-project');
    fs.mkdirSync(path.join(repo, 'docs', 'images'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'styles'), { recursive: true });
    execFileSync('git', ['init', '-q'], { env: sanitizedGitEnv(), cwd: repo });
    fs.writeFileSync(path.join(repo, 'docs', 'report.html'), '<h1>Report</h1><a href="next.html#part">Next</a><link rel="stylesheet" href="/styles/main.css"><img src="/docs/images/a.png"><iframe src="/api/sessions/private"></iframe>');
    fs.writeFileSync(path.join(repo, 'docs', 'next.html'), '<h1 id="part">Next</h1>');
    fs.writeFileSync(path.join(repo, 'styles', 'main.css'), 'body{background:url(/docs/images/a.png)}');
    fs.writeFileSync(path.join(repo, 'docs', 'images', 'a.png'), Buffer.from([1, 2, 3]));
    fs.writeFileSync(path.join(repo, 'notes.md'), '# Notes\n');

    const resolved = await callReviewApi(`/api/reviews/file-resolve?project=${encodeURIComponent(repo)}&path=docs%2Freport.html&sessionId=s-1`);
    assert.equal(resolved.status, 200);
    assert.equal(resolved.body.status, 'resolved');
    assert.equal(resolved.body.resolved.path, fs.realpathSync(path.join(repo, 'docs', 'report.html')));
    assert.equal(resolved.body.capabilities.preview, true);
    assert.match(resolved.body.capabilities.previewUrl, /^\/api\/reviews\/file-preview\?/);

    const shell = await callReviewApiRaw(resolved.body.capabilities.previewUrl);
    assert.equal(shell.status, 200);
    assert.match(shell.body, /Static preview/);
    assert.match(shell.body, /sandbox="allow-same-origin"/);
    // The embed shell drops the banner and fills the frame.
    const embedShell = await callReviewApiRaw(`${resolved.body.capabilities.previewUrl}&embed=1`);
    assert.equal(embedShell.status, 200);
    assert.doesNotMatch(embedShell.body, /Static preview/);
    assert.doesNotMatch(embedShell.body, /<header/);
    assert.match(embedShell.body, /id="preview-frame"/);
    const shellCsp = shell.headers['Content-Security-Policy'];
    assert.match(shellCsp, /frame-src http:\/\/ctm\.test\/api\/reviews\/file-preview-resource\/[a-f0-9]{32}\//);
    assert.doesNotMatch(shellCsp, /frame-src 'self'/);
    const src = /<iframe[^>]+src="([^"]+)"/.exec(shell.body)[1];

    const document = await callReviewApiRaw(src);
    assert.equal(document.status, 200);
    assert.match(document.body, /<h1 data-cr-line="\d+-\d+">Report<\/h1>/);
    assert.match(document.body, /href="\/api\/reviews\/file-preview-resource\/[a-f0-9]{32}\/docs\/next\.html#part"/);
    assert.doesNotMatch(document.body, /iframe|src="\/api\/sessions\/private"/);
    const csp = document.headers['Content-Security-Policy'];
    assert.match(csp, /file-preview-resource\/[a-f0-9]{32}\//);
    assert.doesNotMatch(csp, /(?:img-src|style-src)[^;]*'self'/);

    const idEnd = src.indexOf('/', src.indexOf('file-preview-resource/') + 'file-preview-resource/'.length);
    const prefix = src.slice(0, idEnd + 1);
    const next = await callReviewApiRaw(prefix + 'docs/next.html');
    assert.equal(next.status, 200);
    assert.match(next.body, /id="part"[^>]*>Next/);

    const raw = await callReviewApiRaw(`/api/reviews/file-raw?project=${encodeURIComponent(repo)}&path=notes.md`);
    assert.equal(raw.status, 200);
    assert.equal(raw.body, '# Notes\n');
    assert.equal(raw.headers['Content-Type'], 'text/plain; charset=utf-8');
    assert.equal(raw.headers['X-Content-Type-Options'], 'nosniff');
  } finally {
    process.env.HOME = oldHome;
  }
});

test('non-Git roots require one session-bound canonical identity for resolve, source, document, and Reveal', async () => {
  const oldHome = process.env.HOME;
  process.env.HOME = TEST_DATA_DIR;
  const root = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'non-git-cwd-'));
  const file = path.join(root, 'note.md');
  fs.writeFileSync(file, '# Session note\n');
  const childProcess = require('node:child_process');
  const originalExecFile = childProcess.execFile;
  let revealed = '';
  reviews.setSessionIdentityReader(async id => id === 'live-session' ? { ctmCwd: root } : null);
  reviews.setGitReadRunner(() => { throw new Error('non-Git roots must not reach the worker'); });
  childProcess.execFile = (_command, args, callback) => { revealed = args[args.length - 1]; if (callback) callback(); };
  try {
    const denied = await callReviewApi(`/api/reviews/file-resolve?project=${encodeURIComponent(root)}&path=note.md`);
    assert.equal(denied.status, 403);
    const query = `project=${encodeURIComponent(root)}&path=note.md&sessionId=live-session`;
    const allowed = await callReviewApi(`/api/reviews/file-resolve?${query}`);
    assert.equal(allowed.status, 200);
    const canonical = fs.realpathSync(file);
    assert.equal(allowed.body.resolved.path, canonical);
    const missing = await callReviewApi(`/api/reviews/file-resolve?project=${encodeURIComponent(root)}&path=missing.md&sessionId=live-session`);
    assert.equal(missing.status, 404);

    const source = await callReviewApi(`/api/reviews/source?${query}`);
    assert.equal(source.status, 200);
    assert.equal(source.body.path, canonical);
    const document = await callReviewApi(`/api/reviews/document?path=${encodeURIComponent(file)}&cwd=${encodeURIComponent(root)}&sessionId=live-session`);
    assert.equal(document.status, 200);
    assert.equal(document.body.document.path, canonical);

    const reveal = await callReviewApi('/api/reviews/reveal', {
      method: 'POST', body: { project: root, path: 'note.md', sessionId: 'live-session' },
    });
    assert.equal(reveal.status, 200);
    // macOS `open -R <file>` selects the file; Linux `xdg-open` can only open its directory
    // (api-reviews.js reveal).
    assert.equal(revealed, process.platform === 'darwin' ? canonical : path.dirname(canonical));
    assert.equal(await reviews._isAuthorizedReviewProject(path.dirname(root), 'live-session'), false);
  } finally {
    childProcess.execFile = originalExecFile;
    reviews.setSessionIdentityReader(null);
    reviews.setGitReadRunner(null);
    process.env.HOME = oldHome;
  }
});

test('file-resolve expands home paths and rejects non-worktree roots returned by a worker', async () => {
  const oldHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'absolute-home-'));
  process.env.HOME = home;
  const repo = path.join(home, 'repo');
  const sibling = path.join(home, 'sibling');
  fs.mkdirSync(repo); fs.mkdirSync(sibling);
  execFileSync('git', ['init', '-q'], { env: sanitizedGitEnv(), cwd: repo });
  fs.writeFileSync(path.join(repo, 'own.md'), '# own');
  fs.writeFileSync(path.join(sibling, 'sibling.md'), '# sibling');
  reviews.setGitReadRunner(async op => {
    assert.equal(op, 'resolveFileReference');
    return { searchedScopes: [repo, sibling], authorizedScopes: [repo, sibling], candidates: [], complete: true };
  });
  try {
    const homePath = await callReviewApi(`/api/reviews/file-resolve?project=${encodeURIComponent(repo)}&path=${encodeURIComponent('~/repo/own.md')}`);
    assert.equal(homePath.status, 200);
    assert.equal(homePath.body.resolved.path, fs.realpathSync(path.join(repo, 'own.md')));
    const absolute = await callReviewApi(`/api/reviews/file-resolve?project=${encodeURIComponent(repo)}&path=${encodeURIComponent(path.join(sibling, 'sibling.md'))}`);
    assert.equal(absolute.status, 403);
    assert.equal(absolute.body.status, 'denied');
    const outsider = await callReviewApi(`/api/reviews/file-resolve?project=${encodeURIComponent(repo)}&path=${encodeURIComponent('/etc/hosts')}`);
    assert.equal(outsider.status, 403);
  } finally {
    reviews.setGitReadRunner(null);
    process.env.HOME = oldHome;
  }
});

test('file-resolve authorizes an actual linked worktree outside HOME and still denies outsiders', async () => {
  const oldHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'linked-home-'));
  const repo = path.join(home, 'repo');
  const linked = path.join(os.tmpdir(), 'ctm-linked-' + process.pid + '-' + Date.now());
  process.env.HOME = home;
  fs.mkdirSync(repo);
  gitSrc(repo, 'init', '-q', '-b', 'main');
  gitSrc(repo, 'config', 'user.email', 'test@example.com');
  gitSrc(repo, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(repo, 'README.md'), '# root');
  gitSrc(repo, 'add', '-A');
  gitSrc(repo, 'commit', '-q', '-m', 'init');
  gitSrc(repo, 'worktree', 'add', '-q', '-b', 'outside-linked', linked);
  fs.writeFileSync(path.join(linked, 'outside.md'), '# linked');
  const worker = createWorktreeWorkerClient();
  reviews.setGitReadRunner((op, payload) => worker.request(op, payload));
  try {
    const found = await callReviewApi(`/api/reviews/file-resolve?project=${encodeURIComponent(repo)}&path=${encodeURIComponent(path.join(linked, 'outside.md'))}`);
    assert.equal(found.status, 200);
    assert.equal(found.body.resolved.path, fs.realpathSync(path.join(linked, 'outside.md')));
    const denied = await callReviewApi(`/api/reviews/file-resolve?project=${encodeURIComponent(repo)}&path=${encodeURIComponent('/etc/hosts')}`);
    assert.equal(denied.status, 403);
  } finally {
    reviews.setGitReadRunner(null);
    await worker.close();
    try { gitSrc(repo, 'worktree', 'remove', '--force', linked); } catch (error) { if (error?.status === 128) throw error; }
    process.env.HOME = oldHome;
  }
});

test('a stale worktree path symlink never becomes an authorization root', async () => {
  const oldHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'stale-home-'));
  const repo = path.join(home, 'repo');
  const linked = path.join(os.tmpdir(), 'ctm-stale-linked-' + process.pid + '-' + Date.now());
  const preserved = linked + '-preserved';
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-stale-outside-'));
  process.env.HOME = home;
  fs.mkdirSync(repo);
  gitSrc(repo, 'init', '-q', '-b', 'main');
  gitSrc(repo, 'config', 'user.email', 'test@example.com');
  gitSrc(repo, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(repo, 'README.md'), '# root');
  gitSrc(repo, 'add', '-A');
  gitSrc(repo, 'commit', '-q', '-m', 'init');
  gitSrc(repo, 'worktree', 'add', '-q', '-b', 'stale-linked', linked);
  const copiedMarker = fs.readFileSync(path.join(linked, '.git'), 'utf8');
  fs.renameSync(linked, preserved);
  fs.writeFileSync(path.join(outside, '.git'), copiedMarker);
  fs.writeFileSync(path.join(outside, 'secret.md'), '# secret');
  fs.symlinkSync(outside, linked);
  const worker = createWorktreeWorkerClient();
  reviews.setGitReadRunner((op, payload) => worker.request(op, payload));
  try {
    const denied = await callReviewApi(`/api/reviews/file-resolve?project=${encodeURIComponent(repo)}&path=${encodeURIComponent(path.join(linked, 'secret.md'))}`);
    assert.equal(denied.status, 403);
    assert.equal(denied.body.status, 'denied');
    fs.unlinkSync(path.join(outside, '.git'));
    fs.symlinkSync(path.join(repo, '.git'), path.join(outside, '.git'));
    const directoryMarker = await callReviewApi(`/api/reviews/file-resolve?project=${encodeURIComponent(repo)}&path=${encodeURIComponent(path.join(linked, 'secret.md'))}`);
    assert.equal(directoryMarker.status, 403);
    assert.equal(directoryMarker.body.status, 'denied');
  } finally {
    reviews.setGitReadRunner(null);
    await worker.close();
    fs.unlinkSync(linked);
    fs.renameSync(preserved, linked);
    try { gitSrc(repo, 'worktree', 'remove', '--force', linked); } catch (error) { if (error?.status === 128) throw error; }
    fs.rmSync(outside, { recursive: true, force: true });
    process.env.HOME = oldHome;
  }
});

// --- GET /api/reviews/source ---------------------------------------
// Every case below drives the real route through callReviewApi (not the internal
// resolver directly): prove what the server actually composes and sends,
// not just what a helper function returns in isolation.

function gitSrc(cwd, ...args) {
  return execFileSync('git', args, { env: sanitizedGitEnv(), cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function initSrcRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  gitSrc(dir, 'init', '-q', '-b', 'main');
  gitSrc(dir, 'config', 'user.email', 'test@example.com');
  gitSrc(dir, 'config', 'user.name', 'Test');
}

// Runs `fn(repo)` with HOME pointed at a fresh temp dir and `repo` a valid git worktree
// under it (isValidProjectPath requires both: under HOME, and inside a real git work
// tree) — restores HOME afterward regardless of outcome.
async function withSourceRepo(fn) {
  const oldHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'src-home-'));
  const worker = createWorktreeWorkerClient();
  reviews.setGitReadRunner((op, payload) => worker.request(op, payload));
  process.env.HOME = home;
  try {
    const repo = path.join(home, 'ws', 'src-project');
    initSrcRepo(repo);
    fs.writeFileSync(path.join(repo, 'README.md'), '# r\n');
    gitSrc(repo, 'add', '-A');
    gitSrc(repo, 'commit', '-q', '-m', 'init');
    await fn(repo, home);
  } finally {
    process.env.HOME = oldHome;
    reviews.setGitReadRunner(null);
    await worker.close();
  }
}

test('tracked .js, untracked just-created file, and CRLF endings all render lines+total+language', async () => {
  await withSourceRepo(async (repo) => {
    // (i) tracked .js
    fs.writeFileSync(path.join(repo, 'tracked.js'), 'const a = 1;\nconst b = 2;\n');
    gitSrc(repo, 'add', '-A');
    gitSrc(repo, 'commit', '-q', '-m', 'add tracked.js');
    const tracked = await callReviewApi(`/api/reviews/source?project=${encodeURIComponent(repo)}&path=tracked.js`);
    assert.equal(tracked.status, 200);
    assert.equal(tracked.body.exists, true);
    assert.equal(tracked.body.language, 'javascript');
    assert.equal(tracked.body.total, 3); // trailing newline produces a final empty line
    assert.deepEqual(tracked.body.lines[0], { num: 1, text: 'const a = 1;' });
    assert.equal(tracked.body.relPath, 'tracked.js');

    // (ii) untracked, just-created — file-lines (git-tracked only) would 404/error on this;
    // /api/reviews/source must still render it because ref='' reads the working tree.
    fs.writeFileSync(path.join(repo, 'fresh.js'), 'export const x = 42;\n');
    const untracked = await callReviewApi(`/api/reviews/source?project=${encodeURIComponent(repo)}&path=fresh.js`);
    assert.equal(untracked.status, 200);
    assert.equal(untracked.body.exists, true);
    assert.equal(untracked.body.total, 2); // trailing newline produces a final empty line
    assert.match(untracked.body.lines[0].text, /export const x = 42;/);
    assert.equal(untracked.body.revision.kind, 'worktree');

    // (iii) CRLF line endings
    fs.writeFileSync(path.join(repo, 'crlf.js'), 'line1\r\nline2\r\nline3\r\n');
    const crlf = await callReviewApi(`/api/reviews/source?project=${encodeURIComponent(repo)}&path=crlf.js`);
    assert.equal(crlf.status, 200);
    assert.equal(crlf.body.total, 4); // trailing \r\n produces a final empty line, like a plain \n split would
    assert.equal(crlf.body.lines[0].text, 'line1');
    assert.equal(crlf.body.lines[1].text, 'line2');
    assert.ok(!crlf.body.lines[0].text.includes('\r'), 'CRLF must not leak a bare \\r into rendered text');
  });
});

test('traversal, symlink escape, and an invalid project all 403 — never file contents', async () => {
  await withSourceRepo(async (repo) => {
    // Traversal outside the project.
    const traversal = await callReviewApi(`/api/reviews/source?project=${encodeURIComponent(repo)}&path=${encodeURIComponent('../../etc/passwd')}`);
    assert.equal(traversal.status, 403);
    assert.equal(traversal.body.error, 'Invalid file path');

    // Symlink inside the project pointing outside it.
    const secretDir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'src-secret-'));
    fs.writeFileSync(path.join(secretDir, 'secret.js'), 'const SECRET = "leak";\n');
    fs.symlinkSync(path.join(secretDir, 'secret.js'), path.join(repo, 'evil.js'));
    const symlink = await callReviewApi(`/api/reviews/source?project=${encodeURIComponent(repo)}&path=evil.js`);
    assert.equal(symlink.status, 403);
    assert.equal(symlink.body.error, 'Invalid file path');
    assert.equal(symlink.body.lines, undefined);

    // Invalid/untracked project (not a git worktree at all).
    const notAProject = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'src-notrepo-'));
    const badProject = await callReviewApi(`/api/reviews/source?project=${encodeURIComponent(notAProject)}&path=tracked.js`);
    assert.equal(badProject.status, 403);
    assert.equal(badProject.body.error, 'Invalid project path');
  });
});

test('a missing path returns exists:false with searchedRoots + nearMatches, never a different file\'s contents', async () => {
  await withSourceRepo(async (repo) => {
    // A decoy with a DIFFERENT basename but distinctive content — must never be returned.
    fs.writeFileSync(path.join(repo, 'decoy.js'), 'const DECOY_SECRET = true;\n');
    // A near-match: same basename as what we'll request, in a subdirectory, tracked.
    fs.mkdirSync(path.join(repo, 'lib'));
    fs.writeFileSync(path.join(repo, 'lib', 'missing.js'), 'const nearMatch = true;\n');
    gitSrc(repo, 'add', '-A');
    gitSrc(repo, 'commit', '-q', '-m', 'add decoy + near match');

    const response = await callReviewApi(`/api/reviews/source?project=${encodeURIComponent(repo)}&path=missing.js`);
    assert.equal(response.status, 200);
    assert.equal(response.body.exists, false);
    assert.equal(response.body.path, 'missing.js');
    assert.ok(Array.isArray(response.body.searchedRoots) && response.body.searchedRoots.length > 0);
    assert.ok(Array.isArray(response.body.nearMatches));
    assert.ok(response.body.nearMatches.length <= 10);
    assert.ok(response.body.nearMatches.some(m => m.relPath === path.join('lib', 'missing.js') || m.relPath === 'lib/missing.js'));
    // The critical invariant this whole design exists to protect: never substitute content.
    assert.equal(response.body.lines, undefined);
    assert.equal(response.body.content, undefined);
    assert.ok(!JSON.stringify(response.body).includes('DECOY_SECRET'));
  });
});

test('a binary file and an oversized file both 413, with DISTINCT honest reasons', async () => {
  await withSourceRepo(async (repo) => {
    // Binary: NUL byte in the first bytes. The refusal must name the real cause — the
    // viewer surfaces this string, and "file too large" for a 6-byte file is a lie.
    const binaryBuf = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x00]);
    fs.writeFileSync(path.join(repo, 'binary.dat'), binaryBuf);
    const binary = await callReviewApi(`/api/reviews/source?project=${encodeURIComponent(repo)}&path=binary.dat`);
    assert.equal(binary.status, 413);
    assert.equal(binary.body.error, 'binary file');
    assert.equal(binary.body.reason, 'binary');
    assert.notEqual(binary.body.error, 'file too large', 'a tiny binary must not claim to be oversized');
    assert.ok(binary.body.total < 1024, 'precondition: this file is in fact tiny');
    assert.equal(binary.body.lines, undefined);

    // Oversized: bigger than MAX_SOURCE_BYTES (2MB).
    const bigPath = path.join(repo, 'big.txt');
    fs.writeFileSync(bigPath, Buffer.alloc(2 * 1024 * 1024 + 10, 'a'));
    const big = await callReviewApi(`/api/reviews/source?project=${encodeURIComponent(repo)}&path=big.txt`);
    assert.equal(big.status, 413);
    assert.equal(big.body.error, 'file too large');
    assert.equal(big.body.reason, 'size');
    assert.equal(big.body.limit, 2 * 1024 * 1024);
    assert.ok(big.body.total > 2 * 1024 * 1024);
    assert.equal(big.body.lines, undefined);
  });
});

test('a file resolvable only in a SIBLING worktree is found, and `project` reflects where', async () => {
  await withSourceRepo(async (repo, home) => {
    const wtA = path.join(home, 'ws', 'wt-a');
    const wtB = path.join(home, 'ws', 'wt-b');
    gitSrc(repo, 'worktree', 'add', '-q', '-b', 'wt-a-branch', wtA);
    gitSrc(repo, 'worktree', 'add', '-q', '-b', 'wt-b-branch', wtB);

    // The file exists ONLY in wt-b — not in wt-a (the requested project), not in the main
    // repo root, not committed anywhere (untracked, so even git-based lookups can't cheat).
    fs.writeFileSync(path.join(wtB, 'only-in-b.js'), 'const onlyInB = true;\n');

    assert.ok(!fs.existsSync(path.join(wtA, 'only-in-b.js')), 'precondition: absent from the requested project');
    assert.ok(!fs.existsSync(path.join(repo, 'only-in-b.js')), 'precondition: absent from the repo root too');

    const response = await callReviewApi(`/api/reviews/source?project=${encodeURIComponent(wtA)}&path=only-in-b.js`);
    assert.equal(response.status, 200);
    assert.equal(response.body.exists, true);
    assert.match(response.body.lines[0].text, /onlyInB/);
    // `project` in the response must reflect where it was ACTUALLY found (wt-b), not the
    // originally-requested wt-a.
    assert.equal(fs.realpathSync(response.body.project), fs.realpathSync(wtB));
    assert.equal(fs.realpathSync(response.body.path), fs.realpathSync(path.join(wtB, 'only-in-b.js')));

    try { gitSrc(repo, 'worktree', 'remove', '--force', wtA); } catch {}
    try { gitSrc(repo, 'worktree', 'remove', '--force', wtB); } catch {}
  });
});

test('no auth token appears in any URL or response for the source route', async () => {
  await withSourceRepo(async (repo) => {
    fs.writeFileSync(path.join(repo, 'tok.js'), 'const x = 1;\n');
    gitSrc(repo, 'add', '-A');
    gitSrc(repo, 'commit', '-q', '-m', 'add tok.js');
    // A caller that (incorrectly) tries to pass a token must never see it echoed back —
    // the route has no token param at all, so it should simply be ignored.
    const response = await callReviewApi(`/api/reviews/source?project=${encodeURIComponent(repo)}&path=tok.js&token=fake-token`);
    assert.equal(response.status, 200);
    assert.ok(!JSON.stringify(response.body).includes('fake-token'));
  });
  // Static check: the route handler source never builds a URL/log line containing a token.
  const routeSource = fs.readFileSync(path.join(__dirname, '..', 'api-reviews.js'), 'utf8');
  const sourceRouteStart = routeSource.indexOf("p === '/api/reviews/source'");
  assert.ok(sourceRouteStart > -1);
  const sourceRouteBlock = routeSource.slice(sourceRouteStart, sourceRouteStart + 6000);
  assert.doesNotMatch(sourceRouteBlock, /token/i);
});

// --- File-pane blob anchor -----------------------------------------

test('/reviews/source returns a blob matching `git hash-object`, for both a tracked ref read and the worktree read', async () => {
  await withSourceRepo(async (repo) => {
    fs.writeFileSync(path.join(repo, 'blob.js'), 'const a = 1;\nconst b = 2;\n');
    gitSrc(repo, 'add', '-A');
    gitSrc(repo, 'commit', '-q', '-m', 'add blob.js');
    const expected = gitSrc(repo, 'hash-object', 'blob.js').trim();

    // Worktree read (no `ref`).
    const worktree = await callReviewApi(`/api/reviews/source?project=${encodeURIComponent(repo)}&path=blob.js`);
    assert.equal(worktree.status, 200);
    assert.equal(worktree.body.blob, expected);

    // Ref-pinned read (`ref=HEAD`) — same bytes, same blob.
    const atRef = await callReviewApi(`/api/reviews/source?project=${encodeURIComponent(repo)}&path=blob.js&ref=HEAD`);
    assert.equal(atRef.status, 200);
    assert.equal(atRef.body.blob, expected);

    // Editing the file changes the blob (this is what makes a File-pane comment stale).
    fs.writeFileSync(path.join(repo, 'blob.js'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
    const edited = await callReviewApi(`/api/reviews/source?project=${encodeURIComponent(repo)}&path=blob.js`);
    assert.notEqual(edited.body.blob, expected);
  });
});

test('a blob-anchored line comment round-trips through POST /comments and composeReviewPrompt as "Line N"', async () => {
  // Reuses whatever db an earlier test in this file already initDb()'d (H-4: at most one
  // initDb() call per file) — db.createReview/getReview don't care which fixture db backs them.
  // Creates the review directly via db.createReview() (sync, same as the "database layer
  // defensively normalizes..." test above) rather than through POST /api/reviews: that route's
  // isValidProjectPath would 403 a made-up path, leaving reviewId undefined and the next
  // POST silently matching no route at all — a real bug this test itself hit once (the
  // mock res.end() that resolves callReviewApi's Promise is only reached by a matched
  // route, so an unmatched path hangs the test forever instead of failing loudly).
  const reviewId = db.createReview({ project_path: '/tmp/blob-anchor-project', base_ref: '' });

  const post = await callReviewApi(`/api/reviews/${reviewId}/comments`, {
    method: 'POST',
    body: {
      file_path: 'src/blob.js', line_start: 42, line_end: 42, side: 'new',
      body: 'Blob-anchored comment', severity: 'issue',
      anchor_kind: 'line', block_id: 'blob:deadbeef1234',
    },
  });
  assert.equal(post.status, 201);
  assert.ok(post.body.id);

  const review = db.getReview(reviewId);
  const comment = review.comments.find(c => c.id === post.body.id);
  assert.equal(comment.anchor_kind, 'line');
  assert.equal(comment.block_id, 'blob:deadbeef1234');

  const prompt = reviews.composeReviewPrompt(review);
  assert.match(prompt, /\*\*Line 42\*\*/);
  // anchor_kind is 'line' (not 'block'), so the block_id must NOT leak into the prompt —
  // composeReviewPrompt's output format is deliberately unchanged by this work.
  assert.doesNotMatch(prompt, /blob:deadbeef1234/);
});

// --- Doc anchors ---
const { rewriteHtml } = require('../lib/file-preview');

test('rewriteHtml stamps data-cr-line on every element', () => {
  const html = [
    '<html><body>',
    '<main>',
    '<section>',
    '<div class="card" data-cr-line="9-9">',
    '<h3>T</h3>',
    '<p>x</p>',
    '</div>',
    '<img src="a.png">',
    '</section>',
    '</main>',
    '</body></html>',
  ].join('\n');
  const out = rewriteHtml(html, 'p1', '');
  const range = (re) => {
    const m = out.match(re);
    assert.ok(m, `no match for ${re}`);
    const [s, e] = m[1].split('-').map(Number);
    assert.ok(s <= e);
    return m[1];
  };
  const div = range(/<div class="card" data-cr-line="([\d-]+)"/);
  const h3 = range(/<h3 data-cr-line="([\d-]+)">T<\/h3>/);
  const p = range(/<p data-cr-line="([\d-]+)">x<\/p>/);
  const img = range(/<img[^>]*data-cr-line="([\d-]+)"/);
  assert.notEqual(div, '9-9');
  assert.equal(div, '4-7');
  assert.notEqual(h3, div);
  assert.equal(p, '6-6');
  const [is, ie] = img.split('-');
  assert.equal(is, ie);
  assert.equal((out.match(/data-cr-line="9-9"/g) || []).length, 0);
  assert.equal((out.match(/data-cr-line=/g) || []).length, (out.match(/<[a-z][^>/]*>/gi) || []).length);
});

test('POST accepts element/text kinds and a 2048-char block_id cap', async () => {
  const reviewId = db.createReview({ project_path: '/tmp/doc-anchor-project', base_ref: '' });
  const post = (extra) => callReviewApi(`/api/reviews/${reviewId}/comments`, {
    method: 'POST',
    body: { file_path: 'doc.html', line_start: 3, body: 'c', ...extra },
  });
  const a = await post({ anchor_kind: 'text', block_id: 'a1' + 'x'.repeat(1498) });
  const b = await post({ anchor_kind: 'text', block_id: 'a1' + 'y'.repeat(2047) });
  const c = await post({ anchor_kind: 'bogus', block_id: 'z' });
  assert.equal(a.status, 201);
  const got = (await callReviewApi(`/api/reviews/${reviewId}`)).body.comments;
  const byId = id => got.find(x => x.id === id);
  assert.equal(byId(a.body.id).anchor_kind, 'text');
  assert.equal(byId(a.body.id).block_id.length, 1500);
  assert.equal(byId(b.body.id).block_id.length, 2048);
  assert.equal(byId(c.body.id).anchor_kind, 'line');
  // db level accepts element/text
  const id = db.addReviewComment({ review_id: reviewId, file_path: 'd.html', line_start: 1, anchor_kind: 'element', body: 'e' });
  const id2 = db.addReviewComment({ review_id: reviewId, file_path: 'd.html', line_start: 1, anchor_kind: 'text', body: 'e' });
  const all = db.getReview(reviewId).comments;
  assert.equal(all.find(x => x.id === Number(id)).anchor_kind, 'element');
  assert.equal(all.find(x => x.id === Number(id2)).anchor_kind, 'text');
});

const ANCHOR = 'a1{"css":"body > p:nth-of-type(1)","line":[12,12],"quote":{"exact":"hi","prefix":"","suffix":""},"tag":"p","kind":"element","v":1}';

test('PUT anchor matrix and compose', async () => {
  const reviewId = db.createReview({ project_path: '/tmp/doc-anchor-put', base_ref: '' });
  const created = await callReviewApi(`/api/reviews/${reviewId}/comments`, {
    method: 'POST',
    body: { file_path: 'doc.html', line_start: 2, body: 'orig', severity: 'issue' },
  });
  const url = `/api/review-comments/${created.body.id}`;
  const load = async () => (await callReviewApi(`/api/reviews/${reviewId}`)).body.comments.find(x => x.id === created.body.id);

  const bad1 = await callReviewApi(url, { method: 'PUT', body: { anchor_kind: 'element' } });
  assert.equal(bad1.status, 400);
  const bad2 = await callReviewApi(url, { method: 'PUT', body: { anchor_kind: 'text', block_id: 'a1{not json', line_start: 3 } });
  assert.equal(bad2.status, 400);
  const bad3 = await callReviewApi(url, { method: 'PUT', body: { anchor_kind: 'block', block_id: ANCHOR, line_start: 3 } });
  assert.equal(bad3.status, 400);
  assert.equal(typeof bad3.body.error, 'string');
  assert.equal((await load()).line_start, 2);

  const ok = await callReviewApi(url, { method: 'PUT', body: { anchor_kind: 'element', block_id: ANCHOR, line_start: 12 } });
  assert.equal(ok.status, 200);
  const after = await load();
  assert.equal(after.anchor_kind, 'element');
  assert.equal(after.block_id, ANCHOR);
  assert.equal(after.line_start, 12);
  assert.equal(after.line_end, 12);
  assert.equal(after.body, 'orig');
  assert.equal(after.severity, 'issue');
  assert.equal(after.status, 'open');

  const prompt = reviews.composeReviewPrompt(db.getReview(reviewId));
  assert.ok(prompt.includes('**Line 12** ("hi") [issue]: orig'), prompt);
  const plain = db.addReviewComment({ review_id: reviewId, file_path: 'doc.html', line_start: 12, anchor_kind: 'text', block_id: ANCHOR, body: 'plain' });
  assert.ok(plain);
  assert.ok(reviews.composeReviewPrompt(db.getReview(reviewId)).includes('**Line 12** ("hi"): plain'));
});

// checkForChanges must count untracked files on top of the diff rows.
// Its runGitRead dependency is injected here (setGitReadRunner), exactly like the other
// api-reviews integration tests, so no real worker/git is needed.
test('checkForChanges adds the untracked count to the diff-row count', async () => {
  const { checkForChanges } = reviews;
  const fakeFiles = [
    { path: 'a.txt', additions: 3, deletions: 1 },
    { path: 'b.txt', additions: 1, deletions: 1 },
  ];
  reviews.setGitReadRunner(async (op) => {
    if (op === 'getDefaultDiffStat') return { diffStat: { files: fakeFiles } };
    if (op === 'untrackedCount') return { total: 2 };
    throw new Error(`unexpected op ${op}`);
  });
  try {
    const result = await checkForChanges('/not/a/real/project', { force: true });
    assert.equal(result.fileCount, 4, 'fileCount = diff rows (2) + untracked (2)');
    assert.equal(result.untracked, 2);
    assert.deepEqual(result.files, fakeFiles, 'the diff rows are returned unchanged');
    assert.equal(result.changed, undefined, 'dropped the hash-based `changed` field');
  } finally {
    reviews.setGitReadRunner(null);
  }
});

test('a failing untrackedCount op degrades to 0, fileCount = diff rows', async () => {
  const { checkForChanges } = reviews;
  const fakeFiles = [{ path: 'only.txt', additions: 2, deletions: 0 }];
  reviews.setGitReadRunner(async (op) => {
    if (op === 'getDefaultDiffStat') return { diffStat: { files: fakeFiles } };
    if (op === 'untrackedCount') throw new Error('worker down (simulated)');
    throw new Error(`unexpected op ${op}`);
  });
  try {
    const result = await checkForChanges('/not/a/real/project-2', { force: true });
    assert.equal(result.untracked, 0, 'a failed untracked op is best-effort → 0');
    assert.equal(result.fileCount, 1, 'fileCount falls back to the diff-row count');
  } finally {
    reviews.setGitReadRunner(null);
  }
});

test('no new ALTER TABLE review_comments in db.js', () => {
  const src = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'db.js')));
  assert.equal((src.match(/ALTER TABLE review_comments/g) || []).length, 0);
});

// --- Session read grant at the route level ---
//
// The grant is server-held evidence, not a client flag: a terminal link opens an absolute path
// outside the session's project only when the Review Hub registry admits that path or the
// session's own transcript printed it. `project` stays whatever the link carried — repo A —
// so these tests prove the routes pass `sessionId` through and honour the grant's root.
function grantRouteWorld() {
  // realpath'd once: the grant compares canonical paths, and macOS /var is a symlink to /private/var.
  const home = fs.realpathSync(fs.mkdtempSync(path.join(TEST_DATA_DIR, 'grant-home-')));
  const repoA = path.join(home, 'ws', 'repoA');
  const repoB = path.join(home, 'ws', 'repoB');
  const printed = path.join(home, 'printed');
  for (const dir of [repoA, repoB, printed]) fs.mkdirSync(dir, { recursive: true });
  for (const dir of [repoA, repoB]) execFileSync('git', ['init', '-q'], { env: sanitizedGitEnv(), cwd: dir });
  return { home, repoA, repoB, printed };
}

test.describe('session read grant (api-reviews routes)', () => {
  test('registry- and transcript-granted reads resolve, preview, source and read an absolute link; refusals explain themselves', async () => {
    const oldHome = process.env.HOME;
    const world = grantRouteWorld();
    process.env.HOME = world.home;
    const mentioned = [];
    const evidence = { texts: [] };
    reviews.setSessionIdentityReader(async id => (id === 'live-session' ? { ctmCwd: world.repoA } : null));
    reviews.setGitReadRunner(async () => ({ searchedScopes: [world.repoA], authorizedScopes: [], candidates: [], complete: true }));
    reviews.setReviewRegistry({
      snapshot: () => ({ projects: [] }),
      admittedRootFor: value => (value === world.repoB || String(value).startsWith(world.repoB + path.sep) ? world.repoB : null),
    });
    reviews.setSessionTextMentionReader(async (sessionId, needles) => {
      mentioned.push({ sessionId, needles });
      return evidence.texts;
    });
    try {
      const docPath = path.join(world.repoB, 'doc.html');
      fs.writeFileSync(docPath, '<h1>admitted</h1>');
      const pagePath = path.join(world.printed, 'page.html');
      fs.writeFileSync(pagePath, '<h1>printed</h1><link rel="stylesheet" href="style.css">');
      fs.writeFileSync(path.join(world.printed, 'style.css'), 'body{color:red}');
      // No fixture materialises a credential directory. The denied resource
      // is sensitive by BASENAME (`credentials.html` — SENSITIVE_BASENAME's `credentials(..*)`
      // arm) in a neutral `vault/` dir, and has a preview-allowed extension (TYPE_LIMITS) so
      // the deny — not the type gate — is what refuses it.
      fs.mkdirSync(path.join(world.printed, 'vault'), { recursive: true });
      fs.writeFileSync(path.join(world.printed, 'vault', 'credentials.html'), '<p>secret</p>');
      const notesPath = path.join(world.printed, 'notes.md');
      fs.writeFileSync(notesPath, '# notes\n');
      evidence.texts = [`I wrote ${pagePath} and ${notesPath} just now`];

      const query = (target, extra = '') => `/api/reviews/file-resolve?project=${encodeURIComponent(world.repoA)}&path=${encodeURIComponent(target)}&sessionId=live-session${extra}`;

      // Registry grant: an admitted Review Hub worktree of another repo.
      const resolved = await callReviewApi(query(docPath));
      assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
      assert.equal(resolved.body.status, 'resolved');
      assert.equal(resolved.body.resolved.matchKind, 'granted-repo');
      assert.equal(resolved.body.resolved.path, fs.realpathSync(docPath));
      assert.equal(resolved.body.resolved.root, fs.realpathSync(world.repoB));

      // Registry grant through the source viewer (sessionId is read off the query there too).
      const source = await callReviewApi(`/api/reviews/source?project=${encodeURIComponent(world.repoA)}&path=${encodeURIComponent(docPath)}&sessionId=live-session`);
      assert.equal(source.status, 200, JSON.stringify(source.body));
      assert.equal(source.body.exists, true);
      assert.equal(source.body.path, fs.realpathSync(docPath));

      // Transcript grant: a printed file that belongs to no registered project.
      const raw = await callReviewApiRaw(`/api/reviews/file-raw?project=${encodeURIComponent(world.repoA)}&path=${encodeURIComponent(notesPath)}&sessionId=live-session`);
      assert.equal(raw.status, 200);
      assert.equal(raw.body, '# notes\n');

      // Transcript grant through the preview shell, whose resources are re-checked against the deny list.
      const shell = await callReviewApiRaw(`/api/reviews/file-preview?project=${encodeURIComponent(world.repoA)}&path=${encodeURIComponent(pagePath)}&sessionId=live-session`);
      assert.equal(shell.status, 200);
      assert.match(shell.body, /Static preview/);
      const src = /<iframe[^>]+src="([^"]+)"/.exec(shell.body)[1];
      const prefix = src.slice(0, src.lastIndexOf('/') + 1);
      assert.equal((await callReviewApiRaw(src)).status, 200);
      const sibling = await callReviewApiRaw(prefix + 'style.css');
      assert.equal(sibling.status, 200, 'a granted preview still serves its own non-sensitive resources');
      assert.match(sibling.body, /color:red/);
      const secretResource = await callReviewApi(prefix + 'vault/credentials.html');
      assert.equal(secretResource.status, 403, 'a granted scope inherits the credential deny list');
      assert.equal(secretResource.body.reason, 'CTM does not open credential or key files (.ssh, .aws, .env, *.pem …) from a link.');
      const plainScope = await filePreview.createPreviewScope(fs.realpathSync(world.printed), fs.realpathSync(pagePath));
      assert.equal(plainScope.status, 'ok');
      assert.equal((await filePreview.readPreviewResource(plainScope.id, 'vault/credentials.html')).status, 'ok',
        'a non-granted scope is unchanged — the deny list only tightens granted scopes');

      // Refusals: never mentioned, and the deny list.
      const stranger = path.join(world.printed, 'never-mentioned.md');
      fs.writeFileSync(stranger, '# nope');
      const refused = await callReviewApi(query(stranger));
      assert.equal(refused.status, 403);
      assert.equal(refused.body.code, 'not-printed');
      assert.equal(refused.body.reason, "This file is outside this session's project and this session has not mentioned it, so CTM will not open it. Open it from a session whose project contains it.");
      assert.doesNotMatch(refused.body.reason, /authorized roots/);

      // The lexical deny runs before realpath, so this path is refused
      // without existing — no mkdir, no write, no credential directory.
      const secret = path.join(world.home, '.ssh', 'config.html');
      const sensitive = await callReviewApi(query(secret));
      assert.equal(sensitive.status, 403);
      assert.equal(sensitive.body.code, 'sensitive-path');
      assert.equal(sensitive.body.reason, 'CTM does not open credential or key files (.ssh, .aws, .env, *.pem …) from a link.');

      assert.ok(mentioned.length >= 1, 'the transcript grant consulted the session transcript');
      assert.ok(mentioned.every(call => call.sessionId === 'live-session'), 'the transcript grant is bound to the requesting session');
      assert.ok(mentioned.every(call => call.needles.length >= 1 && call.needles.length <= 4), 'needle bound');
    } finally {
      reviews.setReviewRegistry(null);
      reviews.setSessionTextMentionReader(null);
      reviews.setSessionIdentityReader(null);
      reviews.setGitReadRunner(null);
      filePreview.clearPreviewScopes();
      process.env.HOME = oldHome;
    }
  });

  // A refusal has to *explain itself* on every surface the user
  // can land on — the preview error page, the source viewer and the Link-details dialog. The
  // resolver's own wording ("absolute path is outside authorized roots") is internal jargon and
  // must never reach any of them.
  test('every refusal surface shows the refusal reason, not resolver jargon', async () => {
    const oldHome = process.env.HOME;
    const world = grantRouteWorld();
    process.env.HOME = world.home;
    reviews.setSessionIdentityReader(async id => (id === 'live-session' ? { ctmCwd: world.repoA } : null));
    reviews.setGitReadRunner(async () => ({ searchedScopes: [world.repoA], authorizedScopes: [], candidates: [], complete: true }));
    reviews.setReviewRegistry({ snapshot: () => ({ projects: [] }), admittedRootFor: () => null });
    // Nothing was ever printed in this session, so every absolute link is refused.
    reviews.setSessionTextMentionReader(async () => []);
    try {
      const stranger = path.join(world.printed, 'never-mentioned.html');
      fs.writeFileSync(stranger, '<h1>nope</h1>');
      const sentence = refusal('not-printed').reason;
      const query = target => `project=${encodeURIComponent(world.repoA)}&path=${encodeURIComponent(target)}&sessionId=live-session`;

      // The preview error page renders the sentence (HTML-escaped) and no jargon.
      const preview = await callReviewApiRaw(`/api/reviews/file-preview?${query(stranger)}`);
      assert.equal(preview.status, 403);
      assert.ok(preview.body.includes(sentence.replace(/'/g, '&#39;')),
        `the preview page carries the refusal sentence (${preview.body.slice(0, 200)})`);
      assert.doesNotMatch(preview.body, /authorized roots/);

      // The source viewer reports the sentence, with the code and exists:false.
      const source = await callReviewApi(`/api/reviews/source?${query(stranger)}`);
      assert.equal(source.status, 403);
      assert.equal(source.body.error, sentence, 'no longer the generic Invalid file path');
      assert.equal(source.body.code, 'not-printed');
      assert.equal(source.body.exists, false);
      assert.doesNotMatch(JSON.stringify(source.body), /authorized roots/);
      const relative = await callReviewApi(`/api/reviews/source?project=${encodeURIComponent(world.repoA)}&path=${encodeURIComponent('../outside.md')}&sessionId=live-session`);
      assert.equal(relative.status, 403);
      assert.equal(relative.body.error, 'Invalid file path', 'an uncoded (relative-path) denial keeps the generic text');
      assert.equal(relative.body.code, undefined);

      // The Link-details dialog text is that same sentence.
      const refused = await callReviewApi(`/api/reviews/file-resolve?${query(stranger)}`);
      assert.equal(refused.status, 403);
      assert.equal(refused.body.code, 'not-printed');
      assert.equal(refused.body.reason, sentence);
      const classified = fileResolutionClient.classifyResolveResponse(refused.status, refused.body);
      assert.equal(classified.kind, 'denied');
      assert.equal(classified.message, sentence);
    } finally {
      reviews.setReviewRegistry(null);
      reviews.setSessionTextMentionReader(null);
      reviews.setSessionIdentityReader(null);
      reviews.setGitReadRunner(null);
      process.env.HOME = oldHome;
    }
  });
});

test('review diff routes answer 400 to an option-shaped base and git writes nothing', async () => {
  await withSourceRepo(async (repo, home) => {
    const out = path.join(home, 'written-by-git');
    for (const route of ['/api/reviews/diff', '/api/reviews/diff-stat']) {
      for (const base of [`--output=${out}`, `-O${out}`, '--no-index']) {
        const res = await callReviewApi(`${route}?project=${encodeURIComponent(repo)}&base=${encodeURIComponent(base)}`);
        assert.equal(res.status, 400, `${route} base=${base}`);
      }
    }
    assert.equal(fs.existsSync(out), false, 'git must not have written the --output file');

    // The sentinels and a plain branch name still work.
    for (const base of ['', 'HEAD', '--staged', '--uncommitted', '--vs-main', 'main']) {
      const diff = await callReviewApi(`/api/reviews/diff?project=${encodeURIComponent(repo)}&base=${encodeURIComponent(base)}`);
      assert.equal(diff.status, 200, `diff base=${base}`);
      const stat = await callReviewApi(`/api/reviews/diff-stat?project=${encodeURIComponent(repo)}&base=${encodeURIComponent(base)}`);
      assert.equal(stat.status, 200, `diff-stat base=${base}`);
    }
  });
});
