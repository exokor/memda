'use strict';

// serve-html must also serve agent-authored HTML from the per-session SCRATCHPAD, which
// lives outside the project root and outside HOME (e.g.
// /private/tmp/claude-<uid>/<slug>/<session>/scratchpad/plan.html). Regression for: clicking
// such a path in session output built a serve-html URL that 403'd "Invalid file path"
// because resolveWithinProject is project/HOME-scoped. The fix resolves it within the user's
// claude-<uid> temp dir, behind the same .html + sandbox-CSP + realpath-containment guards.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const reviews = require('../api-reviews');

// The real scratchpad base the resolver trusts: <tmp>/claude-<uid>. Create + realpath it so
// tests run regardless of which /tmp alias the host uses (macOS collapses /tmp→/private/tmp).
function scratchBase() {
  const uid = String(process.getuid());
  const dir = path.join('/tmp', 'claude-' + uid);
  fs.mkdirSync(dir, { recursive: true });
  return fs.realpathSync(dir);
}

function callReviewApiRaw(pathname) {
  return new Promise(resolve => {
    const req = Readable.from([]);
    req.method = 'GET';
    req.headers = {};
    const res = {
      status: 0, headers: null, body: '',
      writeHead(status, headers) { this.status = status; this.headers = headers || {}; },
      end(value) { this.body = value ? value.toString() : ''; resolve({ status: this.status, headers: this.headers, body: this.body }); },
    };
    reviews.handleReviewApi(req, res, new URL(`http://ctm.test${pathname}`));
  });
}

test('resolveWithinScratchpad accepts a real scratchpad .html and blocks escapes', () => {
  const base = scratchBase();
  const sess = fs.mkdtempSync(path.join(base, '.sp-test-'));
  try {
    const spDir = path.join(sess, 'scratchpad');
    fs.mkdirSync(spDir, { recursive: true });
    const file = path.join(spDir, 'plan.html');
    fs.writeFileSync(file, '<h1>plan</h1>');

    // In-scratchpad file → its canonical realpath.
    assert.equal(reviews._resolveWithinScratchpad(file), fs.realpathSync(file));

    // A symlink inside the scratchpad pointing OUTSIDE it → rejected at realpath.
    const secretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-secret-'));
    fs.writeFileSync(path.join(secretDir, 'secret.html'), 'SECRET');
    const evil = path.join(spDir, 'evil.html');
    fs.symlinkSync(path.join(secretDir, 'secret.html'), evil);
    assert.equal(reviews._resolveWithinScratchpad(evil), null);
    fs.rmSync(secretDir, { recursive: true, force: true });

    // Absolute path outside any scratchpad root → rejected.
    assert.equal(reviews._resolveWithinScratchpad('/etc/passwd'), null);
    // Relative path → rejected (only absolute scratchpad paths are served this way).
    assert.equal(reviews._resolveWithinScratchpad('scratchpad/plan.html'), null);
    // Missing file → rejected (scratchpad files are concrete; no pre-create 404).
    assert.equal(reviews._resolveWithinScratchpad(path.join(spDir, 'nope.html')), null);
  } finally {
    fs.rmSync(sess, { recursive: true, force: true });
  }
});

test('serve-html serves a scratchpad .html (outside project + HOME) with a sandbox CSP', async () => {
  const oldHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-home-'));
  const base = scratchBase();
  const sess = fs.mkdtempSync(path.join(base, '.sp-serve-'));
  process.env.HOME = home;
  try {
    // A valid project (git repo under HOME) makes the request — the file it points at is in
    // the scratchpad, NOT under this project or HOME.
    const repo = path.join(home, 'ws', 'proj');
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init'], { env: sanitizedGitEnv(), cwd: repo, stdio: 'ignore' });
    reviews.setGitReadRunner(async () => ({ searchedScopes: [repo], authorizedScopes: [repo], candidates: [], complete: true }));

    const spDir = path.join(sess, 'scratchpad');
    fs.mkdirSync(spDir, { recursive: true });
    const file = path.join(spDir, 'bounce-reason-flow-plan.html');
    fs.writeFileSync(file, '<h1>Bounce Reason Flow</h1><a id="cross-session" href="../other/scratchpad/secret.html">secret</a>');

    const resolveUrl = `/api/reviews/file-resolve?project=${encodeURIComponent(repo)}&path=${encodeURIComponent(file)}`;
    const resolvedResponse = await callReviewApiRaw(resolveUrl);
    assert.equal(resolvedResponse.status, 200);
    const resolved = JSON.parse(resolvedResponse.body);
    assert.equal(resolved.resolved.path, fs.realpathSync(file));
    const previewUrl = new URL(resolved.capabilities.previewUrl, 'http://ctm.test');
    assert.equal(previewUrl.searchParams.get('project'), repo);
    assert.equal(previewUrl.searchParams.get('path'), fs.realpathSync(file));
    const raw = await callReviewApiRaw(resolved.capabilities.rawUrl);
    assert.equal(raw.status, 200);
    assert.match(raw.body, /Bounce Reason Flow/);
    const source = await callReviewApiRaw(`/api/reviews/source?project=${encodeURIComponent(repo)}&path=${encodeURIComponent(file)}`);
    assert.equal(source.status, 200);
    const sourceBody = JSON.parse(source.body);
    assert.equal(sourceBody.path, fs.realpathSync(file));
    assert.equal(sourceBody.requestProject, repo);
    assert.equal(sourceBody.requestPath, fs.realpathSync(file));

    const u = resolved.capabilities.previewUrl;
    const r = await callReviewApiRaw(u);
    assert.equal(r.status, 200, 'scratchpad html is served');
    assert.match(r.body, /Static preview/);
    const frameUrl = /<iframe[^>]+src="([^"]+)"/.exec(r.body)[1];
    const document = await callReviewApiRaw(frameUrl);
    assert.equal(document.status, 200);
    assert.match(document.body, /Bounce Reason Flow/);
    assert.match(document.body, /id="cross-session" href="#ctm-preview-blocked"/);
    const csp = document.headers['Content-Security-Policy'] || document.headers['content-security-policy'] || '';
    assert.match(csp, /sandbox allow-same-origin/, 'served scratchpad html keeps the scriptless sandbox CSP');

    // A non-scratchpad absolute path that also escapes the project → still 403.
    const blocked = await callReviewApiRaw(
      `/api/reviews/serve-html?project=${encodeURIComponent(repo)}&path=${encodeURIComponent('/etc/hosts.html')}`);
    assert.equal(blocked.status, 403);
  } finally {
    reviews.setGitReadRunner(null);
    process.env.HOME = oldHome;
    fs.rmSync(sess, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
