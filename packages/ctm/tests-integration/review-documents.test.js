'use strict';

// The Docs tab's real document list — GET /api/reviews/documents (lib/review-documents-api.js,
// worker op listReviewDocuments in workers/worktree-worker.js) and HTML block extraction
// (lib/document-review.js's extractHtmlBlocks; public/js/review-doc-blocks.js keeps the
// block-id helpers reviews.js still uses).

const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { createWorktreeWorkerClient } = require('../lib/worktree-worker-client');

const documentReview = require('../lib/document-review');

// --- extractHtmlBlocks: pure core, no server/fixture needed ------------------------------

describe('lib/document-review.js extractHtmlBlocks', () => {
  function fixtureHtml(secondH2Text) {
    return [
      '<html><head><title>Design doc</title></head><body>',
      '<h1>Title</h1>',
      '<p>Intro paragraph.</p>',
      '<h2>First section</h2>',
      '<p>First section body.</p>',
      `<h2>${secondH2Text}</h2>`,
      '<p>Second section body.</p>',
      '</body></html>',
    ].join('\n');
  }

  test('extracts one block per top-level body child, with stable ids from blockId()', () => {
    const result = documentReview.extractHtmlBlocks(fixtureHtml('Second section'));
    assert.deepEqual(result.blocks.map((b) => b.type), ['h1', 'p', 'h2', 'p', 'h2', 'p']);
    assert.equal(result.headings.length, 3);
    assert.equal(result.headings[2].text, 'Second section');
    // Every block id matches the shared blockId(type, start, end, text) hash.
    for (const block of result.blocks) {
      assert.equal(block.id, documentReview.blockId(block.type, block.lineStart, block.lineEnd, block.text));
    }
  });

  test('parity: Source/Split read the same `lines`/`blocks` extraction Rendered mode uses', () => {
    const html = fixtureHtml('Second section');
    const a = documentReview.extractHtmlBlocks(html);
    const b = documentReview.extractHtmlBlocks(html);
    assert.deepEqual(a.blocks, b.blocks);
    assert.deepEqual(a.lines, b.lines);
  });

  test('a one-character edit to one block changes only that block\'s id', () => {
    const before_ = documentReview.extractHtmlBlocks(fixtureHtml('Second section'));
    const after_ = documentReview.extractHtmlBlocks(fixtureHtml('Second sectioX'));
    assert.equal(before_.blocks.length, after_.blocks.length);
    for (let i = 0; i < before_.blocks.length; i++) {
      if (i === 4) { // the edited <h2>
        assert.notEqual(before_.blocks[i].id, after_.blocks[i].id);
      } else {
        assert.equal(before_.blocks[i].id, after_.blocks[i].id, `block ${i} (${before_.blocks[i].type}) must be unaffected`);
      }
    }
  });

  // A first cut only emitted direct <body> children, so body > main (this repo's own
  // design docs) yielded ZERO blocks and body > div.wrap
  // yielded one giant div per top-level wrapper. Fix: descend through structural wrapper
  // elements (main/article/section/div/header/footer/nav/aside) that themselves contain a
  // further wrapper child; a wrapper with no wrapper child (e.g. div.card wrapping a single
  // <p>) stays a LEAF even though its own child is block-level.
  test('descends through wrapper elements; a div with no nested wrapper stays a leaf', () => {
    const html = [
      '<html><body>',
      '<div class="wrap">',
      '<h2>A</h2>',
      '<p>x</p>',
      '<div class="card"><p>y</p></div>',
      '</div>',
      '</body></html>',
    ].join('\n');
    const result = documentReview.extractHtmlBlocks(html);
    assert.deepEqual(result.blocks.map((b) => b.type), ['h2', 'p', 'div']);
    assert.equal(result.blocks.length, 3, 'div.card must stay a single leaf block, not descend into its <p>');
    assert.equal(result.blocks[2].text, 'y');
  });

  test('a wrapper nested inside another wrapper descends transitively (main > section > div.card)', () => {
    const html = [
      '<html><body>',
      '<main>',
      '<section>',
      '<h1>Heading</h1>',
      '<div class="card"><p>leaf text</p></div>',
      '</section>',
      '</main>',
      '</body></html>',
    ].join('\n');
    const result = documentReview.extractHtmlBlocks(html);
    assert.deepEqual(result.blocks.map((b) => b.type), ['h1', 'div']);
  });

  // A wrapper-descends-only-if-it-has-a-wrapper-tagged-child rule fails the
  // simplest real shape — a <main> whose direct children are all leaf tags (no nested
  // wrapper at all) must still descend, or the whole document collapses into one giant
  // <main> block. A semantic wrapper (main/article/section/header/footer/nav/aside) ALWAYS
  // descends; only `div` uses the "descend iff it has a wrapper child" rule.
  test('a semantic wrapper with only leaf children still descends into all of them', () => {
    const html = [
      '<html><body>',
      '<main>',
      '<h1>T</h1>',
      '<h2>A</h2>',
      '<p>x</p>',
      '</main>',
      '</body></html>',
    ].join('\n');
    const result = documentReview.extractHtmlBlocks(html);
    assert.deepEqual(result.blocks.map((b) => b.type), ['h1', 'h2', 'p']);
  });

  test('an empty semantic wrapper (no block-level element children) is captured as a leaf, not dropped', () => {
    const html = '<html><body><section>plain text, no block children</section></body></html>';
    const result = documentReview.extractHtmlBlocks(html);
    assert.deepEqual(result.blocks.map((b) => b.type), ['section']);
    assert.equal(result.blocks[0].text, 'plain text, no block children');
  });

  // A review design doc as the Docs tab reads it: one `main` column of prose with headings, tables,
  // lists and call-out cards. Built here rather than read from a repository design-doc directory,
  // because those directories are development history that a given checkout need not carry.
  function mainColumnDocHtml() {
    return [
      '<html><body>',
      '<main>',
      '<h1>Design fixture: the documents tree</h1>',
      '<p class="dim">A document in the shape the Docs tab reads.</p>',
      '<div class="card"><h3>Card heading</h3><p>Call-out cards hold block-level children.</p></div>',
      '<h2 id="toc">Contents</h2>',
      '<ol class="toc"><li>Census</li><li>Incidents</li><li>Design</li></ol>',
      '<h2 id="census">Census</h2>',
      '<p>The census counts every document the tree exposes, grouped by owning project.</p>',
      '<h3>By project</h3>',
      '<table><tbody><tr><td>ctm</td><td>18</td></tr></tbody></table>',
      '<h3>By kind</h3>',
      '<table><tbody><tr><td>design</td><td>11</td></tr></tbody></table>',
      '<h2 id="incidents">Incidents</h2>',
      '<div class="card bug"><h3>Incident 1: a stale tree index</h3><p>The index served a renamed document.</p></div>',
      '<h2 id="research">Research</h2>',
      '<p>A page is read once per activation.</p>',
      '<div class="card warn"><p>A very large page is trimmed rather than held whole.</p></div>',
      '<h2 id="assets">Assets</h2>',
      '<pre><code>blocks.map((block) =&gt; block.id)</code></pre>',
      '<h2 id="design">Design</h2>',
      '<div class="card decision"><p>The extractor walks the body once per read.</p></div>',
      '<h3>Extraction</h3>',
      '<ul><li>Inline-only containers become leaves.</li><li>Containers with block children are descended into.</li></ul>',
      '<h3>Identity</h3>',
      '<p>Every block carries a stable identifier derived from its position.</p>',
      '<h2 id="risks">Risks</h2>',
      '<p>A container mixing prose and tables keeps document order.</p>',
      '</main>',
      '</body></html>',
    ].join('\n');
  }

  // The other page shape the Docs tab renders: a top bar above one wide wrapper.
  function topbarDocHtml() {
    return [
      '<html><body>',
      '<div class="topbar"><div class="brand">Documents</div><nav><a href="#top">Top</a></nav></div>',
      '<div class="wrap"><h1>Proposal</h1><section><h2>Section</h2><p>Body paragraph.</p></section><p>Closing paragraph.</p></div>',
      '</body></html>',
    ].join('\n');
  }

  test('a design doc in the main-column shape yields more than 20 blocks including an h2', () => {
    const result = documentReview.extractHtmlBlocks(mainColumnDocHtml());
    assert.ok(result.blocks.length > 20, `expected > 20 blocks, got ${result.blocks.length}`);
    assert.ok(result.blocks.some((b) => b.type === 'h2'), 'expected at least one h2 block');
  });

  test('a proposal-shaped doc (body > div.topbar, div.wrap) yields more than 2 blocks', () => {
    const result = documentReview.extractHtmlBlocks(topbarDocHtml());
    assert.ok(result.blocks.length > 2, `expected more than the 2 giant top-level divs, got ${result.blocks.length}`);
  });

  test('readDocument() routes .html/.htm through extractHtmlBlocks, not the Markdown parser', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-doc-html-'));
    try {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-doc-html-home-'));
      const docPath = path.join(dir, 'guide.html');
      fs.writeFileSync(docPath, fixtureHtml('Second section'));
      const doc = documentReview.readDocument(docPath, { home: dir });
      assert.equal(doc.language, 'html');
      assert.equal(doc.blocks.some((b) => b.type === 'h1'), true);
      fs.rmSync(home, { recursive: true, force: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The exact block-id lookup CR.onDocBlockComment (public/js/reviews.js)
// does over crState.document.blocks — pulled into review-doc-blocks.js's pure
// findBlockById() so a stale-id miss (a click carrying a block id from a PRIOR extraction,
// against the CURRENT one) is a direct, node-level regression test rather than only being
// reproducible through browser clicks. This covers the id-mismatch failure mode (guarded
// by the console.warn guard in reviews.js).
describe('public/js/review-doc-blocks.js findBlockById', () => {
  const ReviewDocBlocks = require('../public/js/review-doc-blocks.js');

  test('finds the exact block by id over a real HTML extraction', () => {
    const html = [
      '<html><body>',
      '<h1>Title</h1>',
      '<p>Body.</p>',
      '</body></html>',
    ].join('\n');
    const { blocks } = documentReview.extractHtmlBlocks(html);
    const found = ReviewDocBlocks.findBlockById(blocks, blocks[1].id);
    assert.equal(found, blocks[1]);
  });

  test('a stale block id (from a PRIOR extraction of the edited doc) misses cleanly — null, not a throw', () => {
    const before_ = documentReview.extractHtmlBlocks('<html><body><h1>Title</h1><p>Old</p></body></html>');
    const after_ = documentReview.extractHtmlBlocks('<html><body><h1>Title</h1><p>New</p></body></html>');
    const staleId = before_.blocks[1].id; // the <p> block's id, before the edit
    assert.notEqual(staleId, after_.blocks[1].id, 'the edit must actually change the block id for this test to mean anything');
    assert.equal(ReviewDocBlocks.findBlockById(after_.blocks, staleId), null);
  });

  test('an unknown/empty block id, and an empty/undefined blocks array, both return null', () => {
    assert.equal(ReviewDocBlocks.findBlockById([], 'b-1-1-x'), null);
    assert.equal(ReviewDocBlocks.findBlockById(undefined, 'b-1-1-x'), null);
    assert.equal(ReviewDocBlocks.findBlockById([{ id: 'b-1-1-x' }], ''), null);
  });
});

// --- GET /api/reviews/documents: kind, openComments, error REPORT shape ------------------

describe('GET /api/reviews/documents', () => {
  let TEST_DATA_DIR;
  let reviews;
  let db;
  let oldHome;
  let home;
  let worker;

  before(() => {
    TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-review-documents-'));
    reviews = require('../api-reviews');
    db = require('../db');
    try { db.closeDb(); } catch { /* expected: no prior db open in this worker */ }
    db.initDb(path.join(TEST_DATA_DIR, 'review-documents.db'));
    worker = createWorktreeWorkerClient({ requestTimeoutMs: 15_000 });
    reviews.setGitReadRunner((op, payload) => worker.request(op, payload));
    oldHome = process.env.HOME;
    home = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'home-'));
    process.env.HOME = home;
  });

  after(async () => {
    reviews.setGitReadRunner(null);
    await worker.close();
    process.env.HOME = oldHome;
    try { db.closeDb(); } catch { /* expected: already closed by a prior failing assertion */ }
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  });

  function callReviewApi(pathname) {
    return new Promise((resolve) => {
      const req = Readable.from([]);
      req.method = 'GET';
      const res = {
        status: 0,
        body: '',
        writeHead(status) { this.status = status; },
        end(value) { this.body = value || ''; resolve({ status: this.status, body: this.body ? JSON.parse(this.body) : null }); },
      };
      reviews.handleReviewApi(req, res, new URL(`http://ctm.test${pathname}`));
    });
  }

  test('lists md/txt/html documents with `kind`, sorted, and openComments per path', async () => {
    const repo = path.join(home, 'ws', 'docs-repo');
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    execFileSync('git', ['init'], { env: sanitizedGitEnv(), cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { env: sanitizedGitEnv(), cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { env: sanitizedGitEnv(), cwd: repo, stdio: 'ignore' });

    const htmlDoc = path.join(repo, 'docs', 'design.html');
    fs.writeFileSync(htmlDoc, '<html><body><h1>Design</h1><p>Body.</p></body></html>');
    const mdDoc = path.join(repo, 'README.md');
    fs.writeFileSync(mdDoc, '# Readme\n');
    execFileSync('git', ['add', '.'], { env: sanitizedGitEnv(), cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'seed'], { env: sanitizedGitEnv(), cwd: repo, stdio: 'ignore' });

    const realHtmlDoc = fs.realpathSync.native ? fs.realpathSync.native(htmlDoc) : fs.realpathSync(htmlDoc);
    const realRepo = fs.realpathSync.native ? fs.realpathSync.native(repo) : fs.realpathSync(repo);

    // One open comment on the html doc's review, via the same db accessors the document
    // review + comment routes use (reads only from this test's point of view — the fixture
    // setup here mirrors what a real POST /api/reviews/.../comments does).
    const reviewId = await db.createReview({
      session_id: null, project_path: realRepo, review_type: 'doc',
      artifact_path: realHtmlDoc, artifact_hash: 'deadbeef',
    });
    await db.addReviewComment({ review_id: reviewId, file_path: realHtmlDoc, line_start: 1, line_end: 1, anchor_kind: 'block', block_id: 'b-1-1-x', body: 'note', severity: 'comment' });

    const response = await callReviewApi(`/api/reviews/documents?project=${encodeURIComponent(repo)}`);
    assert.equal(response.status, 200);
    const byPath = {};
    for (const doc of response.body.documents) byPath[doc.path] = doc;
    assert.equal(byPath['docs/design.html'].kind, 'html');
    assert.equal(byPath['docs/design.html'].openComments, 1);
    assert.equal(byPath['README.md'].kind, 'md');
    assert.equal(byPath['README.md'].openComments, 0);
  });

  test('a git failure REPORTs {documents:[], total:0, error} instead of silently swallowing to empty', async () => {
    // Below api-reviews.js's isValidProjectPath (which requires a git repo root and would
    // 403 a plain directory before ever reaching the worker): drive the worker op directly,
    // the same op the route calls via runGitRead('listReviewDocuments', ...), against a
    // real, existing, non-git directory so BOTH ls-files calls fail with no fallback path.
    const notARepo = path.join(home, 'ws', 'not-a-repo');
    fs.mkdirSync(notARepo, { recursive: true });
    const result = await worker.request('listReviewDocuments', { cwd: notARepo });
    assert.deepEqual(result.documents, []);
    assert.equal(result.total, 0);
    assert.ok(result.error, 'expected a REPORTed error string, not a silent empty list');
  });
});

describe('public/js/review-doc-blocks.js anchor core', () => {
  const RDB = require('../public/js/review-doc-blocks.js');
  const src = fs.readFileSync(path.join(__dirname, '../public/js/review-doc-blocks.js'), 'utf8');
  const HAY = 'alpha beta gamma alpha beta delta alpha beta';

  test('findQuote: prefix picks the occurrence; ambiguity -> -1; unique -> index; whitespace-insensitive', () => {
    assert.equal(RDB.findQuote(HAY, { exact: 'alpha beta', prefix: 'gamma ', suffix: '' }), HAY.indexOf('alpha beta', 1));
    assert.equal(RDB.findQuote(HAY, { exact: 'alpha beta', prefix: '', suffix: '' }), -1);
    assert.equal(RDB.findQuote(HAY, { exact: 'gamma' }), HAY.indexOf('gamma'));
    assert.equal(RDB.findQuote('x alpha\n  beta y', { exact: 'alpha beta' }), 2);
    assert.equal(RDB.findQuote(HAY, { exact: '' }), -1);
  });

  test('decodeAnchor: legacy ids null, round-trip, and shape validation', () => {
    assert.equal(RDB.decodeAnchor('b-53-65-8faad191'), null);
    assert.equal(RDB.decodeAnchor('blob:abc'), null);
    const a = { v: 1, kind: 'text', css: 'body > p:nth-of-type(2)', line: [3, 4], quote: { exact: 'hi', prefix: 'a', suffix: 'b' }, tag: 'p' };
    assert.deepEqual(RDB.decodeAnchor(RDB.encodeAnchor(a)), a);
    assert.equal(RDB.decodeAnchor(RDB.encodeAnchor({ ...a, quote: { exact: 'x'.repeat(600) } })), null);
    assert.equal(RDB.decodeAnchor(RDB.encodeAnchor({ ...a, line: ['1', '2'] })), null);
    assert.equal(RDB.decodeAnchor('a1{not json'), null);
  });

  test('source pins: strip removed, sandbox exact, no scripts', () => {
    for (const gone of ['renderStrip', 'cr-doc-block-row', 'blockLabel', 'cr-doc-comment-btn']) assert.equal(src.includes(gone), false, gone);
    assert.equal(src.split('sandbox="allow-same-origin"').length - 1, 1);
    assert.equal(src.includes('<script'), false);
    assert.equal(src.includes('allow-scripts'), false);
  });

  test('source pins: reviews.js selectDocBlock never re-renders the iframe; no docCommentsForBlock', () => {
    const reviews = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'reviews.js'), 'utf8');
    const body = reviews.slice(reviews.indexOf('CR.selectDocBlock = '), reviews.indexOf('function renderDocReview()'));
    assert.ok(body.length > 0);
    assert.equal(body.includes('renderDocReview()'), false);
    assert.equal(reviews.includes('docCommentsForBlock'), false);
  });

  test('source pins: CR.resolveAllComments repaints via refreshDocSurface', () => {
    const reviews = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'reviews.js'), 'utf8');
    const at = reviews.indexOf('CR.resolveAllComments = ');
    assert.ok(at !== -1);
    const body = reviews.slice(at, reviews.indexOf('\n};', at));
    assert.equal(body.includes('refreshDocSurface()'), true);
    assert.equal(body.includes('renderCurrentReviewSurface()'), false);
  });

  test('source pins: blocks module data-cr-pin + ::highlight, reviews.js hooks, css', () => {
    assert.equal(src.includes('data-cr-pin'), true);
    assert.equal(src.includes('::highlight(cr-comment)'), true);
    const root = path.join(__dirname, '..', 'public');
    const reviews = fs.readFileSync(path.join(root, 'js', 'reviews.js'), 'utf8');
    assert.equal(reviews.includes('function refreshDocSurface('), true);
    const ctxAt = reviews.indexOf('function _panelCtx(');
    assert.ok(ctxAt !== -1);
    assert.equal(reviews.slice(ctxAt, reviews.indexOf('\n}', ctxAt)).includes('railHooks'), true);
    const css = fs.readFileSync(path.join(root, 'css', 'reviews.css'), 'utf8');
    assert.equal(css.includes('.cr-doc-blocks-strip'), false);
    const rule = /\.cr-header-actions\s*\{[^}]*\}/.exec(css);
    assert.ok(rule, '.cr-header-actions rule');
    assert.equal(rule[0].includes('flex-wrap'), true);
    assert.equal(css.includes('.cr-header-branch'), false, 'the path chip is gone');
    const fnAt = reviews.indexOf('function renderFooter(');
    assert.ok(fnAt !== -1);
    assert.equal(reviews.slice(fnAt, reviews.indexOf('\n}\n', fnAt)).includes('cr-footer-submit'), false, 'one Send, in the header');
  });
});

// Dispatch contract (ERR_HTTP_HEADERS_SENT): a module that matched path+method has
// handled the request and resolves true even though jsonResponse returns undefined; otherwise
// handleApi's 404 writer fires onto the already-answered response.
describe('handleReviewSourcesRoutes dispatch contract (matched route resolves true)', () => {
  const { handleReviewSourcesRoutes } = require('../lib/review-sources-api');

  function fakeRes() {
    return { writes: 0, status: 0, writeHead(status) { this.writes++; this.status = status; }, end() {} };
  }
  function fakeDeps() {
    return {
      registry: null,
      readBody: async () => ({}),
      jsonResponse: (res, status) => { res.writeHead(status); }, // returns undefined, like api-reviews.js
      reviewRouteError: (res, _e, opts) => { res.writeHead((opts && opts.status) || 500); return false; },
      isValidProjectPath: async () => true,
      validateRoot: () => ({ ok: true }),
      dbModule: {},
    };
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  for (const [method, pathname] of [
    ['GET', '/api/reviews/tree'],
    ['GET', '/api/reviews/documents'],
    ['PUT', '/api/reviews/file'],
    ['POST', '/api/reviews/refresh'],
    ['POST', '/api/reviews/sources'],
  ]) {
    test(`${method} ${pathname} resolves true with exactly one response write`, async () => {
      const req = { method, headers: {}, on() {} };
      const res = fakeRes();
      const handled = await handleReviewSourcesRoutes(req, res, new URL(`http://ctm.test${pathname}`), fakeDeps());
      await settle();
      assert.equal(handled, true);
      assert.equal(res.writes, 1);
    });
  }

  test('a non-matching path resolves false with zero writes', async () => {
    const res = fakeRes();
    const handled = await handleReviewSourcesRoutes({ method: 'GET', headers: {}, on() {} }, res, new URL('http://ctm.test/api/reviews/nope'), fakeDeps());
    assert.equal(handled, false);
    assert.equal(res.writes, 0);
  });
});
