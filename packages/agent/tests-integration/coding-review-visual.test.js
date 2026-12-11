'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const {
  buildVisualReviewPrompt,
  diffTouchesFrontend,
  loadImageBlock,
  reviewVisual,
  parseVerdict,
  FRONTEND_DIFF_RE,
} = require('../coding-review');

test('FRONTEND_DIFF_RE matches all expected frontend extensions', () => {
  for (const ext of ['html', 'htm', 'css', 'scss', 'sass', 'less', 'jsx', 'tsx', 'vue', 'svelte', 'astro']) {
    assert.match(`.${ext}`, FRONTEND_DIFF_RE, `should match .${ext}`);
  }
});

test('diffTouchesFrontend: true for diff that touches HTML', () => {
  const diff = `diff --git a/site/index.html b/site/index.html\n--- a/site/index.html\n+++ b/site/index.html\n+ <h1>hi</h1>`;
  assert.strictEqual(diffTouchesFrontend(diff), true);
});

test('diffTouchesFrontend: true for diff that touches CSS', () => {
  const diff = `diff --git a/site/style.css b/site/style.css\n--- a/site/style.css\n+++ b/site/style.css\n+ body { margin: 0; }`;
  assert.strictEqual(diffTouchesFrontend(diff), true);
});

test('diffTouchesFrontend: true for diff that touches JSX/TSX/Vue/Svelte', () => {
  for (const file of ['App.jsx', 'Page.tsx', 'Hero.vue', 'Nav.svelte', 'page.astro']) {
    const diff = `diff --git a/src/${file} b/src/${file}\n--- a/src/${file}\n+++ b/src/${file}\n+ <Component />`;
    assert.strictEqual(diffTouchesFrontend(diff), true, `should detect ${file}`);
  }
});

test('diffTouchesFrontend: false for backend-only diff', () => {
  const diff = `diff --git a/server.js b/server.js\n--- a/server.js\n+++ b/server.js\n+ app.get(...)`;
  assert.strictEqual(diffTouchesFrontend(diff), false);
});

test('diffTouchesFrontend: false for empty / null inputs', () => {
  assert.strictEqual(diffTouchesFrontend(''), false);
  assert.strictEqual(diffTouchesFrontend(null), false);
  assert.strictEqual(diffTouchesFrontend(undefined), false);
});

test('loadImageBlock: returns Anthropic image block for a real PNG', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-img-'));
  const pngPath = path.join(tmp, 'test.png');
  // 1x1 transparent PNG (valid signature, ~67 bytes)
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  );
  fs.writeFileSync(pngPath, pngBytes);
  try {
    const block = loadImageBlock(pngPath);
    assert.ok(block);
    assert.strictEqual(block.type, 'image');
    assert.strictEqual(block.source.type, 'base64');
    assert.strictEqual(block.source.media_type, 'image/png');
    assert.ok(block.source.data.length > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('loadImageBlock: returns null when file missing or path empty', () => {
  assert.strictEqual(loadImageBlock('/nonexistent/file.png'), null);
  assert.strictEqual(loadImageBlock(''), null);
  assert.strictEqual(loadImageBlock(null), null);
});

test('buildVisualReviewPrompt: includes inferred audience for a young-person request', () => {
  const prompt = buildVisualReviewPrompt(
    'Build a portfolio for a young person who paints birds',
    [{ path: '/tmp/x.png', viewport: 'desktop', url: 'file:///site/index.html' }],
    null,
    null,
  );
  assert.match(prompt, /young person/);
  // New generalized prompt uses "AI tells" framed by genre, mentions
  // the portfolio-specific patterns, and lists multiple genres.
  assert.match(prompt, /AI tells/i);
  assert.match(prompt, /Cormorant/);
  assert.match(prompt, /stat cards/);
  assert.match(prompt, /portfolio/i);
  assert.match(prompt, /SaaS/);
  assert.match(prompt, /dashboard/i);
  assert.match(prompt, /desktop \(1440×900\)/);
});

test('buildVisualReviewPrompt: uses explicit audience when provided', () => {
  const prompt = buildVisualReviewPrompt(
    'Build a landing page',
    [{ path: '/tmp/x.png', viewport: 'mobile' }],
    { audience: 'enterprise IT buyers', register: 'authoritative, dense, footnoted' },
    null,
  );
  assert.match(prompt, /enterprise IT buyers/);
  assert.match(prompt, /authoritative, dense, footnoted/);
});

test('buildVisualReviewPrompt: falls back when no audience can be inferred', () => {
  const prompt = buildVisualReviewPrompt('Refactor stuff', [{ path: '/tmp/x.png', viewport: 'desktop' }], null, null);
  assert.match(prompt, /not explicitly stated/);
});

test('buildVisualReviewPrompt: lists all attached screenshots', () => {
  const prompt = buildVisualReviewPrompt(
    'Build site',
    [
      { path: '/tmp/desk.png', viewport: 'desktop', url: 'file:///site/index.html' },
      { path: '/tmp/mob.png', viewport: 'mobile', url: 'file:///site/index.html' },
    ],
    null,
    null,
  );
  assert.match(prompt, /\[1\] desktop/);
  assert.match(prompt, /\[2\] mobile/);
});

test('buildVisualReviewPrompt: requests JSON verdict in correct shape', () => {
  const prompt = buildVisualReviewPrompt('Build', [{ path: '/tmp/x.png' }], null, null);
  assert.match(prompt, /"pass":/);
  assert.match(prompt, /"issues":/);
  assert.match(prompt, /"severity":/);
  assert.match(prompt, /"summary":/);
});

test('buildVisualReviewPrompt: truncates large diffs to avoid bloating the prompt', () => {
  const hugeDiff = 'X'.repeat(20000);
  const prompt = buildVisualReviewPrompt('Build', [{ path: '/tmp/x.png' }], null, hugeDiff);
  assert.ok(prompt.length < hugeDiff.length, 'prompt should be smaller than the diff');
  assert.ok(/X/.test(prompt), 'prompt should still include diff sample');
});

test('reviewVisual: skips gracefully when no screenshots provided', async () => {
  const v = await reviewVisual('build site', [], 'diff', {});
  assert.strictEqual(v.pass, true);
  assert.strictEqual(v.skipped, true);
  assert.match(v.summary, /no screenshots/);
});

test('reviewVisual: skips gracefully when all screenshot paths are missing', async () => {
  const v = await reviewVisual('build site', [{ path: '/nonexistent/x.png', viewport: 'desktop' }], 'diff', {});
  assert.strictEqual(v.pass, true);
  assert.strictEqual(v.skipped, true);
  assert.match(v.summary, /missing on disk/);
});

test('reviewVisual: routes through injected provider; returns parsed verdict', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-rv-'));
  const pngPath = path.join(tmp, 'test.png');
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  );
  fs.writeFileSync(pngPath, pngBytes);

  let capturedMessages = null;
  const fakeProvider = {
    type: 'fake',
    async chat({ messages }) {
      capturedMessages = messages;
      return {
        content: '{"pass": false, "issues": ["Cormorant + Inter + stat cards = template drift"], "severity": "major", "summary": "drifted to template"}',
        provider: 'fake',
        model: 'fake-vision',
      };
    },
  };

  try {
    const v = await reviewVisual(
      'Build a portfolio for a young person',
      [{ path: pngPath, viewport: 'desktop', url: 'file:///x.html' }],
      null,
      { reviewer: { kind: 'model', provider: fakeProvider, providerType: 'fake', model: 'fake-vision' } },
    );
    assert.strictEqual(v.pass, false);
    assert.strictEqual(v.severity, 'major');
    assert.strictEqual(v.screenshotsReviewed, 1);
    assert.match(v.issues[0], /template drift/);
    assert.ok(Array.isArray(capturedMessages));
    assert.strictEqual(capturedMessages.length, 1);
    assert.strictEqual(capturedMessages[0].role, 'user');
    assert.ok(Array.isArray(capturedMessages[0].content));
    assert.strictEqual(capturedMessages[0].content[0].type, 'text');
    assert.strictEqual(capturedMessages[0].content[1].type, 'image');
    assert.strictEqual(capturedMessages[0].content[1].source.media_type, 'image/png');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reviewVisual: returns blocker verdict when provider throws', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-rv-err-'));
  const pngPath = path.join(tmp, 'test.png');
  fs.writeFileSync(pngPath, Buffer.from('iVBORw0KGgo=', 'base64'));
  const fakeProvider = {
    type: 'fake',
    async chat() { throw new Error('vision API quota exceeded'); },
  };
  try {
    const v = await reviewVisual('build', [{ path: pngPath, viewport: 'desktop' }], null, {
      reviewer: { kind: 'model', provider: fakeProvider, providerType: 'fake', model: 'fake-vision' },
    });
    assert.strictEqual(v.pass, false);
    assert.strictEqual(v.severity, 'blocker');
    assert.match(v.issues[0], /quota exceeded/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('parseVerdict: works on visual review JSON shape', () => {
  const text = '{"pass": false, "issues": ["a", "b"], "severity": "major", "summary": "drift"}';
  const v = parseVerdict(text);
  assert.strictEqual(v.pass, false);
  assert.deepStrictEqual(v.issues, ['a', 'b']);
  assert.strictEqual(v.severity, 'major');
  assert.strictEqual(v.summary, 'drift');
});
