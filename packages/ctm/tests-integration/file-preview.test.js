'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const preview = require('../lib/file-preview');
// The local HTTP handler itself: the goldens below pin the route's status, EVERY response
// header and the exact bytes BEFORE lib/file-preview-plan.js exists, so the plan/render split
// can only be a no-op on the local path.
const reviews = require('../api-reviews');
const { createWorktreeWorkerClient } = require('../lib/worktree-worker-client');

function fixture() {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-preview-'));
  const root = path.join(parent, 'repo');
  fs.mkdirSync(path.join(root, 'docs', 'images'), { recursive: true });
  fs.mkdirSync(path.join(root, 'styles'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'report.html'), [
    '<h1 id="summary">Report</h1>',
    '<a href="next.html#part">Next</a>',
    '<a id="parent" href="../styles/main.css">Parent</a>',
    '<a id="escape" href="../../../../../api/sessions/private">Escape</a>',
    '<img src="/docs/images/chart.png" srcset="data:image/jpeg;base64,/9j/AAAA 1x, /docs/images/chart.png 2x, images/chart.png 3x">',
    '<link rel="stylesheet" href="/styles/main.css">',
    '<style>.inline{background:url(/docs/images/chart.png)}</style>',
    '<img src="&#47;api/sessions/private">',
    '<meta http-equiv="refresh" content="0;url=/api/sessions/private">',
    '<iframe src="https://attacker.example/frame"></iframe>',
  ].join(''));
  fs.writeFileSync(path.join(root, 'docs', 'next.html'), '<h1 id="part">Next</h1>');
  fs.writeFileSync(path.join(root, 'docs', 'images', 'chart.png'), Buffer.from([1, 2, 3]));
  fs.writeFileSync(path.join(root, 'styles', 'main.css'), '.hero{background:url(/docs/images/chart.png)}');
  return { parent, root };
}

test.afterEach(() => preview.clearPreviewScopes());

test('scoped HTML keeps relative links native and rewrites root URLs into the scope', async () => {
  const { parent, root } = fixture();
  try {
    const scope = await preview.createPreviewScope(root, path.join(root, 'docs/report.html'));
    assert.equal(scope.status, 'ok');
    const result = await preview.readPreviewResource(scope.id, 'docs/report.html');
    assert.equal(result.status, 'ok');
    const body = result.data.toString();
    assert.match(body, /href="\/api\/reviews\/file-preview-resource\/[a-f0-9]+\/docs\/next\.html#part"/);
    assert.match(body, /id="parent" href="\/api\/reviews\/file-preview-resource\/[a-f0-9]+\/styles\/main\.css"/);
    assert.match(body, /id="escape" href="#ctm-preview-blocked"/);
    assert.ok(body.includes('src="' + preview.resourcePrefix(scope.id) + 'docs/images/chart.png"'));
    assert.match(body, /srcset="data:image\/jpeg;base64,\/9j\/AAAA 1x, \/api\/reviews\/file-preview-resource\/[a-f0-9]+\/docs\/images\/chart\.png 2x, \/api\/reviews\/file-preview-resource\/[a-f0-9]+\/docs\/images\/chart\.png 3x"/);
    assert.doesNotMatch(body, /iframe|http-equiv="refresh"|src="\/api\/sessions\/private/);
    assert.match(body, /file-preview-resource\/[a-f0-9]+\/docs\/images\/chart\.png/);
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
});

test('scoped CSS rewrites root URLs and serves only allowed resource types', async () => {
  const { parent, root } = fixture();
  try {
    const scope = await preview.createPreviewScope(root, path.join(root, 'docs/report.html'));
    const css = await preview.readPreviewResource(scope.id, 'styles/main.css');
    assert.equal(css.type, 'text/css; charset=utf-8');
    assert.match(css.data.toString(), /file-preview-resource\/[a-f0-9]+\/docs\/images\/chart\.png/);
    fs.writeFileSync(path.join(root, 'secret.json'), '{"secret":true}');
    const blocked = await preview.readPreviewResource(scope.id, 'secret.json');
    assert.equal(blocked.status, 'unsupported');
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
});

test('resource lookup rejects traversal and symlink escapes without returning bytes', async () => {
  const { parent, root } = fixture();
  try {
    const outside = path.join(parent, 'outside.png');
    fs.writeFileSync(outside, 'SECRET');
    fs.symlinkSync(outside, path.join(root, 'docs', 'images', 'leak.png'));
    const scope = await preview.createPreviewScope(root, path.join(root, 'docs/report.html'));
    const traversal = await preview.readPreviewResource(scope.id, '../outside.png');
    assert.equal(traversal.status, 'denied');
    const symlink = await preview.readPreviewResource(scope.id, 'docs/images/leak.png');
    assert.equal(symlink.status, 'denied');
    assert.equal(symlink.data, undefined);
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
});

test('bounded descriptor reader tolerates short reads without over-allocation', async () => {
  const content = Buffer.from('abcdef');
  const handle = {
    async read(buffer, offset, length, position) {
      if (position >= content.length) return { bytesRead: 0 };
      const bytesRead = Math.min(1, length, content.length - position);
      content.copy(buffer, offset, position, position + bytesRead);
      return { bytesRead };
    },
    async stat() { return { size: content.length, isFile: () => true }; },
  };
  const result = await preview.readHandleBounded(handle, await handle.stat(), 100);
  assert.equal(result.status, 'ok');
  assert.equal(result.data.toString(), 'abcdef');
});

test('unknown scope returns an actionable expired result', async () => {
  assert.deepEqual(await preview.readPreviewResource('missing', 'docs/report.html'), {
    status: 'expired',
    reason: 'preview expired; reopen the original link',
  });
});

// ---------------------------------------------------------------------------------------------
// GOLDEN: the LOCAL preview routes' exact status, headers and bytes.
//
// Captured from the earlier handler (api-reviews.js:739-781) and frozen here. The plan/render split moves this code
// into lib/file-preview-plan.js (`planPreview` + `renderPreview`) and makes the route a caller of it;
// these cases are the proof that the move changed nothing an HTTP client can observe (status, EVERY
// response header, exact bytes). The scope id is random, so it is normalised to `<SCOPE>` after the
// response is built — never stubbed, so the real mint path is exercised.
// ---------------------------------------------------------------------------------------------

function git(args, cwd) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

/** The one request/response shape handleReviewApi sees in production, minus the socket. */
function callRoute(pathname, { headers = { host: 'ctm.test' } } = {}) {
  return new Promise((resolve, reject) => {
    const req = Readable.from([]);
    req.method = 'GET';
    req.headers = { ...headers };
    const res = {
      status: 0,
      headers: null,
      body: Buffer.alloc(0),
      writeHead(status, head) { this.status = status; this.headers = head || {}; },
      end(value) {
        this.body = value === undefined ? Buffer.alloc(0)
          : (Buffer.isBuffer(value) ? value : Buffer.from(String(value)));
        resolve({ status: this.status, headers: this.headers, body: this.body });
      },
    };
    Promise.resolve(reviews.handleReviewApi(req, res, new URL(`http://ctm.test${pathname}`))).catch(reject);
  });
}

/**
 * A temp HOME holding a git repo (isValidProjectPath requires both) with the preview fixture files,
 * plus the `normalize` helper the goldens compare through.
 */
async function withGoldenHome(fn) {
  const oldHome = process.env.HOME;
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-preview-golden-'));
  const home = path.join(parent, 'home');
  const repo = path.join(home, 'ws', 'preview-project');
  fs.mkdirSync(path.join(repo, 'docs', 'images'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'styles'), { recursive: true });
  git(['init', '-q', '-b', 'main'], repo);
  fs.writeFileSync(path.join(repo, 'docs', 'report.html'),
    '<h1 id="summary">Report</h1><link rel="stylesheet" href="/styles/main.css"><img src="/docs/images/chart.png">');
  fs.writeFileSync(path.join(repo, 'styles', 'main.css'), '.hero{background:url(/docs/images/chart.png)}');
  fs.writeFileSync(path.join(repo, 'docs', 'images', 'chart.png'), Buffer.from([1, 2, 3]));
  fs.writeFileSync(path.join(repo, 'notes.md'), '# Notes\n');
  const realRepo = fs.realpathSync(repo);
  // Both the raw and the percent-encoded spelling of the temp path appear in responses (the failure
  // page embeds the repo in a query string), so normalise both before the id sweep.
  const normalize = (value) => String(value)
    .split(realRepo).join('<REPO>')
    .split(encodeURIComponent(realRepo)).join('<REPO>')
    .replace(/[a-f0-9]{32}/g, '<SCOPE>');
  const headersOf = (response) => normalizeHeaders(response.headers, normalize);
  process.env.HOME = home;
  try {
    return await fn({ home, repo, realRepo, normalize, headersOf });
  } finally {
    process.env.HOME = oldHome;
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

/** Every header value, normalised — a numeric Content-Length stays a number, like the handler wrote it. */
function normalizeHeaders(headers, normalize) {
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    out[name] = typeof value === 'number' ? value : normalize(value);
  }
  return out;
}

const SCOPE_RE = /file-preview-resource\/([a-f0-9]{32})\//;
const SHELL_HEADERS = Object.freeze({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
const RESOLUTION_HEADERS = Object.freeze({
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'self'",
});
const SHELL_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-src http://ctm.test/api/reviews/file-preview-resource/<SCOPE>/; script-src 'nonce-<SCOPE>'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-same-origin allow-scripts";
const RESOURCE_CSP = "default-src 'none'; style-src 'unsafe-inline' http://ctm.test/api/reviews/file-preview-resource/<SCOPE>/; img-src data: http://ctm.test/api/reviews/file-preview-resource/<SCOPE>/; font-src http://ctm.test/api/reviews/file-preview-resource/<SCOPE>/; script-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; media-src 'none'; form-action 'none'; base-uri 'none'; sandbox allow-same-origin";

test('golden: GET /api/reviews/file-preview for a resolved HTML doc is byte-identical', async () => {
  await withGoldenHome(async ({ repo, normalize, headersOf }) => {
    const response = await callRoute(`/api/reviews/file-preview?project=${encodeURIComponent(repo)}&path=docs%2Freport.html`);
    assert.equal(response.status, 200);
    assert.equal(response.headers['Content-Length'], response.body.length);
    assert.deepEqual(headersOf(response), {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': response.body.length,
      ...SHELL_HEADERS,
      'Content-Security-Policy': SHELL_CSP,
    });
    const body = normalize(response.body.toString('utf8'));
    assert.equal(body, '<!doctype html><html><head><meta charset="utf-8"><title>report.html</title><style>html,body{height:100%;margin:0;background:#111827;color:#e5e7eb;font:12px system-ui}header{height:34px;display:flex;align-items:center;gap:10px;padding:0 12px;border-bottom:1px solid #374151}strong{color:#86efac}span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}iframe{display:block;width:100%;height:calc(100% - 35px);border:0;background:white}</style></head><body><header><strong>Static preview</strong><span>Original document: <REPO>/docs/report.html</span></header><iframe id="preview-frame" sandbox="allow-same-origin" referrerpolicy="no-referrer" src="/api/reviews/file-preview-resource/<SCOPE>/docs/report.html" title="report.html"></iframe><script nonce="<SCOPE>">const frame=document.getElementById(\'preview-frame\');if(location.hash)frame.src=frame.getAttribute(\'src\')+location.hash;</script></body></html>');
  });
});

test('golden: the /api/reviews/serve-html adapter answers exactly like file-preview', async () => {
  await withGoldenHome(async ({ repo, normalize }) => {
    const query = `project=${encodeURIComponent(repo)}&path=docs%2Freport.html`;
    const legacy = await callRoute(`/api/reviews/serve-html?${query}`);
    const current = await callRoute(`/api/reviews/file-preview?${query}`);
    assert.equal(legacy.status, 200);
    assert.equal(current.status, 200);
    // The scope id is minted per request, so compare through the normaliser.
    assert.equal(normalize(legacy.body.toString('utf8')), normalize(current.body.toString('utf8')));
    assert.deepEqual(
      Object.keys(legacy.headers).sort(),
      Object.keys(current.headers).sort(),
      'the adapter writes the same header set',
    );
  });
});

test('golden: an ambiguous resolution renders the chooser page with 409 and today\'s headers', async () => {
  // Two files with the same basename in one repo; a bare-name request cannot pick one, so the git
  // worker's inventory makes the resolver answer `ambiguous` (the chooser page, not the error page).
  const oldHome = process.env.HOME;
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-preview-golden-amb-'));
  const home = path.join(parent, 'home');
  const repo = path.join(home, 'ws', 'amb-project');
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'more'), { recursive: true });
  git(['init', '-q', '-b', 'main'], repo);
  fs.writeFileSync(path.join(repo, 'docs', 'guide.html'), '<h1 id="own">own</h1>');
  fs.writeFileSync(path.join(repo, 'more', 'guide.html'), '<h1 id="other">other</h1>');
  git(['add', '-A'], repo);
  const worker = createWorktreeWorkerClient();
  reviews.setGitReadRunner((op, payload) => worker.request(op, payload));
  process.env.HOME = home;
  try {
    const response = await callRoute(`/api/reviews/file-preview?project=${encodeURIComponent(repo)}&path=guide.html`);
    assert.equal(response.status, 409, 'an ambiguous resolution is 409');
    assert.equal(response.headers['Content-Length'], response.body.length);
    const realRepo = fs.realpathSync(repo);
    const normalize = (value) => String(value)
      .split(realRepo).join('<REPO>')
      .split(encodeURIComponent(realRepo)).join('<REPO>')
      .replace(/[a-f0-9]{32}/g, '<SCOPE>');
    assert.deepEqual(normalizeHeaders(response.headers, normalize), {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': response.body.length,
      ...RESOLUTION_HEADERS,
    });
    // Two candidates, each link carrying the repo/path that resolves it; the retry link repeats the
    // requested project + path. `machine` is absent on the local path (it is added only for a box).
    const expected = '<!doctype html><meta charset="utf-8"><title>Choose a file</title>'
      + '<style>body{font:14px system-ui;background:#111827;color:#e5e7eb;padding:2rem}a{color:#93c5fd}code{word-break:break-all}</style>'
      + '<h1>Choose a file</h1><p>More than one checkout contains <code>guide.html</code>.</p>'
      + '<ul>'
      + '<li><a href="/api/reviews/file-preview?project=<REPO>&amp;path=docs%2Fguide.html"><code><REPO>/docs/guide.html</code></a> <small>main</small></li>'
      + '<li><a href="/api/reviews/file-preview?project=<REPO>&amp;path=more%2Fguide.html"><code><REPO>/more/guide.html</code></a> <small>main</small></li>'
      + '</ul><p><a href="/api/reviews/file-preview?project=<REPO>&amp;path=guide.html">Retry search</a></p>';
    assert.equal(normalize(response.body.toString('utf8')), expected);
  } finally {
    process.env.HOME = oldHome;
    reviews.setGitReadRunner(null);
    await worker.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('golden: a non-HTML file is refused 400 with the exact JSON payload', async () => {
  await withGoldenHome(async ({ repo }) => {
    const response = await callRoute(`/api/reviews/file-preview?project=${encodeURIComponent(repo)}&path=notes.md`);
    assert.equal(response.status, 400);
    assert.deepEqual(response.headers, {
      'Content-Type': 'application/json',
      'Content-Length': response.body.length,
    });
    assert.equal(response.body.toString('utf8'), JSON.stringify({ status: 'unsupported', reason: 'preview requires HTML' }));
  });
});

test('golden: preview resources arrive byte-identical with today\'s CSP', async () => {
  await withGoldenHome(async ({ repo, normalize, headersOf }) => {
    const shell = await callRoute(`/api/reviews/file-preview?project=${encodeURIComponent(repo)}&path=docs%2Freport.html`);
    const id = SCOPE_RE.exec(shell.body.toString('utf8'))[1];
    assert.match(id, /^[a-f0-9]{32}$/);

    const png = await callRoute(`/api/reviews/file-preview-resource/${id}/docs/images/chart.png`);
    assert.equal(png.status, 200);
    assert.equal(png.headers['Content-Length'], png.body.length);
    assert.deepEqual(headersOf(png), {
      'Content-Type': 'image/png',
      'Content-Length': png.body.length,
      ...SHELL_HEADERS,
      'Content-Security-Policy': RESOURCE_CSP,
    });
    assert.deepEqual(png.body, Buffer.from([1, 2, 3]), 'the PNG bytes cross untouched');

    const css = await callRoute(`/api/reviews/file-preview-resource/${id}/styles/main.css`);
    assert.equal(css.status, 200);
    assert.equal(css.headers['Content-Length'], css.body.length);
    assert.deepEqual(headersOf(css), {
      'Content-Type': 'text/css; charset=utf-8',
      'Content-Length': css.body.length,
      ...SHELL_HEADERS,
      'Content-Security-Policy': RESOURCE_CSP,
    });
    assert.equal(normalize(css.body.toString('utf8')),
      '.hero{background:url(/api/reviews/file-preview-resource/<SCOPE>/docs/images/chart.png)}');

    const expired = await callRoute(`/api/reviews/file-preview-resource/${'0'.repeat(32)}/styles/main.css`);
    assert.equal(expired.status, 410);
    assert.deepEqual(expired.headers, {
      'Content-Type': 'application/json',
      'Content-Length': expired.body.length,
    });
    assert.equal(expired.body.toString('utf8'),
      JSON.stringify({ status: 'expired', reason: 'preview expired; reopen the original link' }));
  });
});
