'use strict';

const { test, expect } = require('@playwright/test');
const path = require('path');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { rewriteHtml } = require('../../../lib/file-preview.js');
installRenderIsolation(test);

const PROJECT = '/Users/example-tester/ws/annot';
const DOC = `${PROJECT}/docs/mock.html`;
const DOC2 = `${PROJECT}/docs/second.html`;
const PREVIEW_ID = '0123456789abcdef0123456789abcdef';
const FIXTURE = [
  '<!doctype html><html><head><title>Mock</title><style>.card{border:1px solid #ccc;padding:8px}</style></head><body>',
  '<main>',
  '<h1>AI Configuration</h1>',
  '<section>',
  '<h2>Coding Agents</h2>',
  '<div class="card"><h3>CTM jobs</h3><span>OpenAI · Auto</span>',
  '<p>Default route for background jobs and prompt utilities.</p></div>',
  '<table><tr><td>Auth</td><td>Claude CLI</td></tr></table>',
  '</section>',
  '<section><h2>Gateways</h2><p>Shared routing layers.</p></section>',
  '</main></body></html>',
].join('\n');
const HEADINGS = ['AI Configuration', 'Coding Agents', 'CTM jobs', 'Gateways'];
const SHELL = '<!doctype html><html><head><meta charset="utf-8"><style>html,body{height:100%;margin:0}header{height:34px}iframe{display:block;width:100%;height:calc(100% - 35px);border:0}</style></head><body><header>Static preview</header><iframe id="preview-frame" sandbox="allow-same-origin" src="/api/reviews/file-preview-resource/' + PREVIEW_ID + '/docs/mock.html"></iframe></body></html>';
const SHELL_EMBED = '<!doctype html><html><head><meta charset="utf-8"><style>html,body{height:100%;margin:0}iframe{display:block;width:100%;height:100%;border:0}</style></head><body><iframe id="preview-frame" sandbox="allow-same-origin" src="/api/reviews/file-preview-resource/' + PREVIEW_ID + '/docs/mock.html"></iframe></body></html>';

function json(route, status, body) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

function docFixture(docPath) {
  return {
    path: docPath, projectRoot: PROJECT, relativePath: relOverride || (longPath ? 'docs/example/' + 'x'.repeat(70) + '/mock.html' : docPath.split('/').slice(-2).join('/')), line: 1,
    language: 'html', hash: 'doc-hash', size: FIXTURE.length, content: FIXTURE,
    lines: FIXTURE.split('\n').map((text, index) => ({ number: index + 1, text })),
    headings: [], blocks: [],
  };
}

let longPath = false;
let relOverride = ''; // explicit relative path (NAME-a/b)
let fixtureHtml = FIXTURE; // what the preview route serves (the test swaps it)
const stored = []; // comments the mock server 'persisted'
const putBodies = [];

async function installMocks(page, posted) {
  await page.route('**/api/review-comments/*', async (route) => {
    const req = route.request();
    if (req.method() === 'PUT') {
      const body = req.postDataJSON();
      putBodies.push(body);
      const c = stored.find((x) => x.id === Number(new URL(req.url()).pathname.split('/').pop()));
      if (c) Object.assign(c, body);
    }
    return json(route, 200, { ok: true });
  });
  await page.route('**/api/reviews**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    const method = req.method();
    if (p === '/api/reviews/tracked-projects') return json(route, 200, { projects: [] });
    if (p === '/api/reviews/document-review' && method === 'POST') {
      const body = req.postDataJSON();
      const docPath = String(body.path || DOC);
      return json(route, 201, {
        id: 9001,
        review: { id: 9001, review_type: 'doc', project_path: PROJECT, artifact_path: docPath, artifact_hash: 'doc-hash', comments: stored.slice() },
        document: docFixture(docPath),
      });
    }
    if (p === '/api/reviews/9001/comments' && method === 'POST') {
      const body = req.postDataJSON();
      posted.push(body);
      stored.push({ ...body, id: 700 + posted.length, review_id: 9001, status: 'open', ai_generated: 0 });
      return json(route, 201, { id: 700 + posted.length });
    }
    if (p === '/api/reviews/9001' && method === 'GET') return json(route, 200, { id: 9001, comments: [] });
    if (p === '/api/reviews/documents') return json(route, 200, { documents: [{ path: 'docs/mock.html', openComments: 0 }, { path: 'docs/second.html', openComments: 0 }] });
    if (p === '/api/reviews/file-resolve') return json(route, 200, { resolved: { path: DOC, matchKind: 'exact' }, capabilities: {} });
    if (p === '/api/reviews/file-preview') return route.fulfill({ status: 200, contentType: 'text/html', body: url.search.includes('embed=1') ? SHELL_EMBED : SHELL });
    if (p.startsWith('/api/reviews/file-preview-resource/')) {
      return route.fulfill({ status: 200, contentType: 'text/html', body: rewriteHtml(fixtureHtml, PREVIEW_ID, 'docs/mock.html') });
    }
    return json(route, 404, { error: `Unhandled review route ${method} ${p}` });
  });
}

const inner = (page) => page.frameLocator('.cr-doc-html-frame').frameLocator('#preview-frame');

async function openDoc(page, docPath = DOC, { outline = true } = {}) {
  await page.evaluate((d) => window.CR.openDocumentReview(d, 1), docPath);
  await expect(inner(page).locator('h1')).toBeVisible();
  // mount wires the outline after the copy loads; the header button appears once it has >= 2 headings
  if (outline) await expect(page.locator('#cr-outline-btn')).toBeVisible();
  else await expect(inner(page).locator('style[data-cr]')).toHaveCount(1); // single-heading doc: no outline button; the wired copy is the signal
}

// The outline is an on-demand popover opened from the header button.
async function openOutline(page) {
  const btn = page.locator('#cr-outline-btn');
  await expect(btn).toBeVisible();
  if ((await btn.getAttribute('aria-expanded')) === 'false') await btn.click();
  await expect(page.locator('.cr-doc-outline')).toBeVisible();
}

// The comments rail is closed by default; tests that use rail rows open it first.
async function openRail(page) {
  const btn = page.locator('#cr-rail-toggle-btn');
  await expect(btn).toBeVisible();
  if ((await btn.getAttribute('aria-expanded')) === 'false') await btn.click();
  await expect(page.locator('#cr-comments-rail')).toBeVisible();
}

async function saveComment(page, text) {
  await page.locator('.cr-doc-compose textarea').fill(text);
  await page.locator('.cr-doc-compose .cr-btn.primary').click();
}

test.describe('Review doc annotate (rendered HTML)', () => {
  let posted;
  test.beforeEach(async ({ page }) => {
    posted = [];
    fixtureHtml = FIXTURE;
    longPath = false;
    relOverride = '';
    stored.length = 0;
    putBodies.length = 0;
    await installMocks(page, posted);
    await openCTM(page);
  });

  test('right-click element opens compose, saves, pins', async ({ page }) => {
    await openDoc(page);
    await inner(page).locator('p').first().click({ button: 'right' });
    await expect(page.locator('.cr-doc-compose textarea')).toBeVisible();
    const label = page.locator('.cr-doc-compose');
    await expect(label).toContainText('Line 7');
    await expect(label).toContainText('P');
    await expect(label).toContainText('Default route');
    await saveComment(page, 'needs a default');
    await expect.poll(() => posted.length).toBe(1);
    const body = posted[0];
    expect(body.anchor_kind).toBe('element');
    expect(body.block_id.startsWith('a1{')).toBe(true);
    expect(body.line_start).toBe(7);
    await expect(inner(page).locator('p').first()).toHaveAttribute('data-cr-pin', '1');
    await expect(page.locator('.cr-rail-comment')).toHaveCount(1);
    await expect(page.locator('#cr-footer')).toContainText('1 comment');
    await expect(page.locator('.cr-doc-compose')).toHaveCount(0);
  });

  test('select text shows Comment button and highlights', async ({ page }) => {
    await openDoc(page);
    await inner(page).locator('body').evaluate((b) => {
      const doc = b.ownerDocument;
      const t = doc.querySelector('p').firstChild;
      const r = doc.createRange();
      r.setStart(t, 0); r.setEnd(t, 'Default route'.length);
      const sel = doc.getSelection(); sel.removeAllRanges(); sel.addRange(r);
      doc.dispatchEvent(new doc.defaultView.MouseEvent('mouseup', { bubbles: true }));
    });
    const btn = page.locator('.cr-doc-select-btn');
    await expect(btn).toBeVisible();
    await btn.click();
    await expect(page.locator('.cr-doc-compose textarea')).toBeVisible();
    await saveComment(page, 'text note');
    await expect.poll(() => posted.length).toBe(1);
    const body = posted[0];
    expect(body.anchor_kind).toBe('text');
    const anchor = await page.evaluate((id) => window.ReviewDocBlocks.decodeAnchor(id), body.block_id);
    expect(anchor.quote.exact).toBe('Default route');
    await expect.poll(() => inner(page).locator('body').evaluate((b) => b.ownerDocument.defaultView.CSS.highlights.has('cr-comment'))).toBe(true);
  });

  test('embed shell: no banner, inner frame flush with the outer frame', async ({ page }) => {
    await openDoc(page);
    const outer = await page.locator('.cr-doc-html-frame').boundingBox();
    const innerTop = await page.locator('.cr-doc-html-frame').contentFrame().locator('#preview-frame').boundingBox();
    expect(Math.abs(innerTop.y - outer.y)).toBeLessThanOrEqual(1);
    await expect(page.locator('.cr-doc-html-frame').contentFrame().getByText('Static preview')).toHaveCount(0);
  });

  test('outline replaces the Blocks strip', async ({ page }) => {
    await openDoc(page);
    await expect(page.locator('.cr-doc-blocks-strip')).toHaveCount(0);
    await openOutline(page);
    const rows = page.locator('.cr-doc-outline .cr-doc-outline-row');
    await expect(rows).toHaveCount(HEADINGS.length);
    await expect(rows).toHaveText(HEADINGS);
    await rows.last().click();
    await expect(inner(page).locator('h2', { hasText: 'Gateways' })).toHaveAttribute('data-cr-flash', '');
  });

  test('pins, outline rows and rail rows never re-create the iframe', async ({ page }) => {
    await openDoc(page);
    await inner(page).locator('p').first().click({ button: 'right' });
    await saveComment(page, 'x');
    await expect(inner(page).locator('p').first()).toHaveAttribute('data-cr-pin', '1');
    const src = await page.locator('.cr-doc-html-frame').getAttribute('src');
    await inner(page).locator('p').first().click();
    await openRail(page);
    await openOutline(page);
    await page.locator('.cr-doc-outline-row').nth(1).click();
    await page.locator('.cr-rail-comment').first().click();
    expect(await page.locator('.cr-doc-html-frame').getAttribute('src')).toBe(src);
    await expect(page.locator('.cr-doc-html-frame')).toHaveCount(1);
  });

  test('Escape cancels compose; one compose per doc review', async ({ page }) => {
    await openDoc(page);
    await inner(page).locator('p').first().click({ button: 'right' });
    await expect(page.locator('.cr-doc-compose')).toHaveCount(1);
    await expect(inner(page).locator('[data-cr-hover]')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(page.locator('.cr-doc-compose')).toHaveCount(0);
    await expect(inner(page).locator('[data-cr-hover]')).toHaveCount(0);

    await openDoc(page, DOC2);
    await inner(page).locator('p').first().click({ button: 'right' });
    await expect(page.locator('.cr-doc-compose')).toHaveCount(1);
  });
  const P_TEXT = 'Default route for background jobs and prompt utilities.';
  async function commentOnCardP(page) {
    await openDoc(page);
    await inner(page).locator('p').first().click({ button: 'right' });
    await saveComment(page, 'needs a default');
    await expect(inner(page).locator('p').first()).toHaveAttribute('data-cr-pin', '1');
  }

  test('rail row shows TAG · quote, not basename:line', async ({ page }) => {
    await commentOnCardP(page);
    const loc = page.locator('.cr-rail-comment .cr-rail-comment-loc');
    await expect(loc).toHaveText(`P \u00b7 "${P_TEXT}"`);
    expect(await loc.textContent()).not.toContain('mock.html:');
  });

  test('row click scrolls and marks active; hover marks the element', async ({ page }) => {
    await commentOnCardP(page);
    const p = inner(page).locator('p').first();
    await openRail(page);
    const row = page.locator('.cr-rail-comment').first();
    await row.hover();
    await expect(p).toHaveAttribute('data-cr-hover', '');
    await page.mouse.move(5, 5);
    await expect(inner(page).locator('[data-cr-hover]')).toHaveCount(0);
    await row.click();
    await expect(p).toHaveAttribute('data-cr-active', '');
    const box = await p.boundingBox();
    const frame = await page.locator('.cr-doc-html-frame').boundingBox();
    expect(box.y).toBeGreaterThanOrEqual(frame.y - 1);
    expect(box.y + box.height).toBeLessThanOrEqual(frame.y + frame.height + 1);
  });

  async function makeStale(page) {
    await commentOnCardP(page);
    fixtureHtml = FIXTURE.replace(P_TEXT, 'Completely different words.');
    await page.evaluate(() => window.CR.refreshDocument());
    await expect(page.locator('.cr-rail-comment.cr-comment-stale')).toHaveCount(1);
  }

  test('stale row: badge, Re-attach, no pin, footer still counts', async ({ page }) => {
    await makeStale(page);
    await openRail(page);
    const row = page.locator('.cr-rail-comment.cr-comment-stale');
    await expect(row.locator('.cr-comment-stale-badge')).toHaveText('stale \u2014 target not found');
    await expect(row.locator('[data-action="reattach"]')).toHaveCount(1);
    await expect(inner(page).locator('[data-cr-pin]')).toHaveCount(0);
    await expect(page.locator('#cr-footer')).toContainText('1 comment');
    await row.click();
    await expect(page.getByText('Comment target not found in the current document').first()).toBeVisible();
  });

  test('Re-attach PUTs the new anchor and re-pins', async ({ page }) => {
    await makeStale(page);
    await openRail(page);
    await page.locator('[data-action="reattach"]').click();
    await expect(page.locator('.cr-rail-comment.reattaching')).toHaveCount(1);
    await inner(page).locator('h3').click({ button: 'right' });
    await expect.poll(() => putBodies.length).toBe(1);
    expect(putBodies[0].anchor_kind).toBe('element');
    expect(putBodies[0].block_id.startsWith('a1{')).toBe(true);
    expect(putBodies[0].line_start).toBe(6);
    expect(putBodies[0].line_end).toBe(6);
    expect(putBodies[0].body).toBeUndefined();
    await expect(inner(page).locator('h3')).toHaveAttribute('data-cr-pin', '1');
    await expect(page.locator('.cr-rail-comment.cr-comment-stale')).toHaveCount(0);
    await expect(page.locator('.cr-rail-comment-body')).toHaveText('needs a default');
    await expect(page.locator('.cr-doc-compose')).toHaveCount(0);
  });

  async function assertHeaderFits(page, { rail = false } = {}) {
    await openDoc(page);
    if (rail) await openRail(page);
    await expect(page.locator('.cr-doc-open-link')).toBeVisible();
    const r = await page.evaluate(() => {
      const right = document.querySelector('#codereview-panel').getBoundingClientRect().right;
      return [...document.querySelectorAll('.cr-header-actions > *')].map((el) => ({ cls: el.className, right: el.getBoundingClientRect().right, panel: right }));
    });
    expect(r.length).toBeGreaterThan(0);
    for (const c of r) expect(c.right, c.cls).toBeLessThanOrEqual(c.panel);
  }

  test('header actions stay inside the panel at 1280 (tree + rail open, long path)', async ({ page }) => {
    longPath = true;
    await page.setViewportSize({ width: 1280, height: 900 });
    await assertHeaderFits(page, { rail: true });
  });

  test('header actions stay inside the panel at 1024', async ({ page }) => {
    longPath = true;
    await page.setViewportSize({ width: 1024, height: 768 });
    await assertHeaderFits(page);
  });

  // --- One compact header line ---
  for (const width of [1440, 1280]) {
    test(`header children and actions share one row at ${width} (long path)`, async ({ page }) => {
      longPath = true;
      await page.setViewportSize({ width, height: 900 });
      await openDoc(page);
      const r = await page.evaluate(() => {
        const tops = (sel) => [...document.querySelectorAll(sel)].map((el) => { const b = el.getBoundingClientRect(); return { cls: el.className, top: b.top + b.height / 2 }; }); // row centre: items differ in height
        return { header: tops('#cr-header > *'), actions: tops('.cr-header-actions > *'), height: document.querySelector('#cr-header').getBoundingClientRect().height };
      });
      expect(r.height).toBeLessThan(44);
      for (const group of [r.header, r.actions]) {
        const min = Math.min(...group.map((c) => c.top));
        for (const c of group) expect(c.top - min, c.cls).toBeLessThanOrEqual(2);
      }
    });
  }

  test('path lives in the breadcrumb: dir + exact file name, name never truncated', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await openDoc(page);
    await expect(page.locator('.cr-header-branch')).toHaveCount(0);
    await expect(page.locator('.cr-doc-header-dir')).toHaveText('docs/');
    const name = page.locator('.cr-doc-header-name');
    await expect(name).toHaveText('mock.html');
    expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    longPath = true;
    await openDoc(page);
    expect(await page.locator('.cr-doc-header-name').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  });

  const LONG_NAME = 'ai-configuration-consolidation-mock.html';
  const LONG_DOC = '/Users/example-tester/ws/annot/docs/example/' + LONG_NAME;
  test('NAME-a a 40-char file name shows in full beside the whole directory at 1440', async ({ page }) => {
    relOverride = 'docs/example/' + LONG_NAME;
    await page.setViewportSize({ width: 1440, height: 900 });
    await openDoc(page, LONG_DOC);
    const name = page.locator('.cr-doc-header-name');
    await expect(name).toHaveText(LONG_NAME);
    expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const dir = page.locator('.cr-doc-header-dir');
    await expect(dir).toBeVisible();
    expect(await dir.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(dir).toHaveText('docs/example/');
  });

  test('NAME-b at 1024 the file name is clipped only once the directory has no width', async ({ page }) => {
    relOverride = 'docs/example/' + LONG_NAME;
    await page.setViewportSize({ width: 1024, height: 768 });
    await openDoc(page, LONG_DOC);
    const r = await page.evaluate(() => {
      const n = document.querySelector('.cr-doc-header-name');
      const d = document.querySelector('.cr-doc-header-dir');
      const tops = [...document.querySelectorAll('#cr-header > *')].map((el) => { const b = el.getBoundingClientRect(); return b.top + b.height / 2; });
      return { nameClipped: n.scrollWidth > n.clientWidth, dirW: d.clientWidth, spread: Math.max(...tops) - Math.min(...tops) };
    });
    expect(r.spread).toBeLessThanOrEqual(2); // header stays one row
    if (r.nameClipped) expect(r.dirW).toBe(0);
  });

  test('FILL-a rendered frame fills #cr-diff-area at 900 and 1200 tall; the document scrolls inside it', async ({ page }) => {
    for (const height of [900, 1200]) {
      await page.setViewportSize({ width: 1440, height });
      await openDoc(page);
      const r = await page.evaluate(() => {
        const a = document.getElementById('cr-diff-area').getBoundingClientRect();
        const f = document.querySelector('.cr-doc-html-frame').getBoundingClientRect();
        const el = document.getElementById('cr-diff-area');
        return { gap: a.bottom - f.bottom, over: el.scrollHeight - el.clientHeight };
      });
      expect(Math.abs(r.gap), `gap at ${height}`).toBeLessThanOrEqual(2);
      expect(r.over, `area overflow at ${height}`).toBeLessThanOrEqual(1);
    }
  });

  test('FILL-b split: both halves fill the area height (the source half scrolls on its own)', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openDoc(page);
    await page.locator('.cr-doc-view-btn', { hasText: 'Split' }).click();
    await expect(page.locator('.cr-doc-source-pane')).toBeVisible();
    const r = await page.evaluate(() => {
      const a = document.getElementById('cr-diff-area').getBoundingClientRect();
      return [...document.querySelectorAll('.cr-doc-canvas > .cr-doc-pane')].map((p) => ({ cls: p.className, gap: a.bottom - p.getBoundingClientRect().bottom }));
    });
    expect(r.length).toBe(2);
    for (const p of r) expect(Math.abs(p.gap), p.cls).toBeLessThanOrEqual(2);
  });

  test('Open link reads "Open in new tab" in the accent colour, right after the view tabs', async ({ page }) => {
    await openDoc(page);
    const link = page.locator('a.cr-doc-open-link');
    await expect(link).toHaveText('Open in new tab \u2197');
    await expect(link).toHaveAttribute('target', '_blank');
    const [linkColor, accent] = await page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--accent)';
      document.body.appendChild(probe);
      const accentColor = getComputedStyle(probe).color;
      probe.remove();
      return [getComputedStyle(document.querySelector('a.cr-doc-open-link')).color, accentColor];
    });
    expect(linkColor).toBe(accent);
    expect(await link.evaluate((el) => el.previousElementSibling.className)).toContain('cr-doc-view-tabs');
  });

  test('one Send: no footer Send, header Send follows the comment count', async ({ page }) => {
    await openDoc(page);
    await expect(page.locator('#cr-footer .cr-footer-submit')).toHaveCount(0);
    await expect(page.locator('#cr-submit-btn')).toBeDisabled();
    await commentOn(page, 'p', 'first');
    await expect(page.locator('#cr-submit-btn')).toBeEnabled();
    await expect(page.locator('#cr-footer .cr-footer-submit')).toHaveCount(0);
  });

  // The review chat is no longer a sidebar with an `active` latch —
  // the header button hands the session off to the Memda chat's review thread
  // (`review-<ctmSessionId>`), so the `active` class and both sidebar
  // elements are gone. The Rendered -> Source switch is still covered by
  // the tests below.
  test('the review chat button opens the Memda thread instead of a sidebar', async ({ page }) => {
    await openDoc(page);
    const btn = page.locator('#cr-chat-toggle-btn');
    await expect(btn).toContainText('Discuss in Memda chat');
    await expect(btn).not.toHaveClass(/active/);
    await expect(page.locator('#cr-chat-sidebar, #review-chat-sidebar')).toHaveCount(0);
    await btn.click();
    await expect(page.locator('#cr-chat-sidebar, #review-chat-sidebar')).toHaveCount(0);
  });

  test('no "Static preview" banner anywhere in the Docs view', async ({ page }) => {
    await openDoc(page);
    expect(await page.evaluate(() => document.body.innerText.includes('Static preview'))).toBe(false);
    const frame = page.frameLocator('.cr-doc-html-frame');
    await expect(frame.locator('body')).not.toContainText('Static preview');
  });

  test('element comment shows in Source and Split views', async ({ page }) => {
    await commentOnCardP(page);
    await page.locator('.cr-doc-view-btn', { hasText: 'Source' }).click();
    const row = page.locator('.cr-doc-comment-row');
    await expect(row).toContainText('needs a default');
    await expect(page.locator('.cr-doc-source-line[data-line="7"] + .cr-doc-comment-row')).toHaveCount(1);
    await page.locator('.cr-doc-view-btn', { hasText: 'Split' }).click();
    await expect(inner(page).locator('p').first()).toHaveAttribute('data-cr-pin', '1');
    await expect(page.locator('.cr-doc-source-pane .cr-doc-comment-row')).toContainText('needs a default');
  });

  test('LOAD: 400 paragraphs, 50 pre-seeded element comments pin in rail order and repaint', async ({ page }) => {
    const sections = [];
    for (let k = 1; k <= 40; k++) {
      const ps = [];
      for (let j = 1; j <= 10; j++) ps.push(`<p>Paragraph ${(k - 1) * 10 + j} lorem ipsum dolor sit amet.</p>`);
      sections.push(`<section>\n${ps.join('\n')}\n</section>`);
    }
    fixtureHtml = `<!doctype html><html><head><title>Big</title></head><body>\n<main>\n<h1>Big</h1>\n${sections.join('\n')}\n</main></body></html>`;
    const rewritten = rewriteHtml(fixtureHtml, PREVIEW_ID, 'docs/mock.html');
    const lineOf = new Map();
    for (const m of rewritten.matchAll(/<p\b[^>]*data-cr-line="(\d+)-(\d+)"[^>]*>(Paragraph \d+) /g)) lineOf.set(m[3], [Number(m[1]), Number(m[2])]);
    expect(lineOf.size).toBe(400);
    const targets = [];
    for (let i = 1; i <= 50; i++) {
      const n = i * 8; // 8..400, includes the 400th
      const k = Math.ceil(n / 10);
      const j = n - (k - 1) * 10;
      const label = `Paragraph ${n}`;
      const line = lineOf.get(label);
      const anchor = {
        v: 1, kind: 'element', css: `body > main:nth-of-type(1) > section:nth-of-type(${k}) > p:nth-of-type(${j})`, line,
        quote: { exact: `${label} lorem ipsum dolor sit amet.`, prefix: '', suffix: '' }, tag: 'p',
      };
      targets.push(label);
      stored.push({
        id: 800 + i, review_id: 9001, file_path: DOC, line_start: line[0], line_end: line[1], side: 'new',
        anchor_kind: 'element', block_id: 'a1' + JSON.stringify(anchor), body: `note ${i}`, severity: 'suggestion', status: 'open', ai_generated: 0,
      });
    }
    await openDoc(page, DOC, { outline: false });
    await openRail(page);
    await expect(inner(page).locator('[data-cr-pin]')).toHaveCount(50);
    const pins = await inner(page).locator('[data-cr-pin]').evaluateAll((els) => els.map((e) => ({ pin: Number(e.getAttribute('data-cr-pin')), text: (/^Paragraph \d+/.exec(e.textContent.trim()) || [''])[0] })));
    expect(pins.map((x) => x.pin)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(pins.map((x) => x.text)).toEqual(targets);
    const locs = await page.locator('.cr-rail-comment .cr-rail-comment-loc').allTextContents();
    expect(locs).toHaveLength(50);
    locs.forEach((l, i) => expect(l).toContain(targets[i] + ' '));
    await expect(inner(page).locator('p', { hasText: 'Paragraph 400 ' })).toHaveAttribute('data-cr-pin', '50');

    const t0 = Date.now();
    await page.locator('.cr-rail-comment [data-action="resolve"]').first().click();
    await expect(page.locator('.cr-rail-comment.resolved')).toHaveCount(1);
    const ms = Date.now() - t0;
    test.info().annotations.push({ type: 'resolve-repaint-ms', description: String(ms) });
    console.log(`resolve->rail repaint: ${ms} ms`);
  });

  test('ABUSE: scripts never run, no dialogs, long paragraph quote capped, sandbox exact', async ({ page }) => {
    const dialogs = [];
    page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss().catch(() => {}); });
    const long = 'word '.repeat(2000).trim();
    expect(long.length).toBeGreaterThanOrEqual(10000 - 5);
    fixtureHtml = `<!doctype html><html><head><title>Abuse</title></head><body><main><h1>Abuse</h1>
<script>window.__pwned=1;alert(1)</script>
<div onclick="alert(2)">click</div>
<p>${long}</p>
</main></body></html>`;
    await openDoc(page, DOC, { outline: false });
    await inner(page).locator('div', { hasText: 'click' }).last().click();
    expect(await inner(page).locator('body').evaluate((b) => b.ownerDocument.defaultView.__pwned)).toBeUndefined();
    await inner(page).locator('p').first().click({ button: 'right' });
    await expect(page.locator('.cr-doc-compose textarea')).toBeVisible();
    await saveComment(page, 'long one');
    await expect.poll(() => posted.length).toBe(1);
    const anchor = await page.evaluate((id) => window.ReviewDocBlocks.decodeAnchor(id), posted[0].block_id);
    expect(anchor.quote.exact.length).toBeLessThanOrEqual(120);
    expect(anchor.quote.exact.length).toBeGreaterThan(0);
    await expect(page.locator('.cr-doc-html-frame')).toHaveAttribute('sandbox', 'allow-same-origin');
    expect(dialogs).toEqual([]);
  });

  test('LINKS: right-click on a link opens compose for its block, no navigation', async ({ page }) => {
    fixtureHtml = '<!doctype html><html><head><title>Links</title></head><body><main><h1>Links</h1>\n<p>See <a href="other.html">the other page</a> for more detail.</p>\n</main></body></html>';
    await openDoc(page, DOC, { outline: false });
    const src = await page.locator('.cr-doc-html-frame').getAttribute('src');
    await inner(page).locator('a').click({ button: 'right' });
    await expect(page.locator('.cr-doc-compose textarea')).toBeVisible();
    await expect(page.locator('.cr-doc-compose')).toContainText('See the other page');
    await expect(inner(page).locator('h1')).toBeVisible();
    expect(await page.locator('.cr-doc-html-frame').getAttribute('src')).toBe(src);
    await saveComment(page, 'link note');
    await expect.poll(() => posted.length).toBe(1);
    const anchor = await page.evaluate((id) => window.ReviewDocBlocks.decodeAnchor(id), posted[0].block_id);
    expect(anchor.tag).toBe('p');
  });

  function seed(id, anchor, extra = {}) {
    stored.push({
      id, review_id: 9001, file_path: DOC, line_start: anchor.line ? anchor.line[0] : 1, line_end: anchor.line ? anchor.line[1] : 1, side: 'new',
      anchor_kind: anchor.kind, block_id: 'a1' + JSON.stringify(anchor), body: `seed ${id}`, severity: 'suggestion', status: 'open', ai_generated: 0, ...extra,
    });
  }

  test('FW-1 slow inner document: outline lists all headings and the last-paragraph pin lands (no premature paint)', async ({ page }) => {
    seed(900, { v: 1, kind: 'element', css: '', line: [10, 10], quote: { exact: 'Shared routing layers.', prefix: '', suffix: '' }, tag: 'p' });
    // Hold the inner document copy behind an explicit deferred: a fixture delay becomes a
    // deferred released by a real event, not a 200 ms window). The copy is still in flight while the
    // pane mounts, which is the slow-document ordering this test names; nothing here waits on a clock.
    let releasePreviewCopy = null;
    const previewCopyHeld = new Promise((resolve) => { releasePreviewCopy = resolve; });
    let markCopyRequested = null;
    const previewCopyRequested = new Promise((resolve) => { markCopyRequested = resolve; });
    await page.route('**/api/reviews/file-preview-resource/**', async (route) => {
      markCopyRequested();
      await previewCopyHeld;
      await route.fallback();
    });
    // Do not await: the open only settles once the copy below is released.
    const opened = openDoc(page);
    await previewCopyRequested;
    // Nothing may be asserted INSIDE the inner document here: a frame locator waits for the
    // frame's document, which is the very response this test is holding, so it would deadlock
    // until the test's own timeout. The pane has mounted
    // with the copy still in flight -- the slow-document ordering -- and the outline and pin
    // assertions below must still land once the late copy arrives.
    releasePreviewCopy();
    await opened;
    await openOutline(page);
    await expect(page.locator('.cr-doc-outline .cr-doc-outline-row')).toHaveText(HEADINGS);
    await expect(inner(page).locator('p', { hasText: 'Shared routing layers.' })).toHaveAttribute('data-cr-pin', '1');
  });

  test('FW-2 legacy block comments: line-range pin when found, stale + Re-attach when not', async ({ page }) => {
    const legacy = (id, ls, le) => stored.push({ id, review_id: 9001, file_path: DOC, line_start: ls, line_end: le, side: 'new', anchor_kind: 'block', block_id: 'b-7-7-deadbeef', body: `legacy ${id}`, severity: 'suggestion', status: 'open', ai_generated: 0 });
    legacy(910, 7, 7);
    legacy(911, 999, 999);
    await openDoc(page);
    await expect(inner(page).locator('p').first()).toHaveAttribute('data-cr-pin', '1');
    const rows = page.locator('.cr-rail-comment');
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: 'legacy 910' })).not.toHaveClass(/cr-comment-stale/);
    const bad = rows.filter({ hasText: 'legacy 911' });
    await expect(bad).toHaveClass(/cr-comment-stale/);
    await expect(bad.locator('[data-action="reattach"]')).toHaveCount(1);
  });

  test('FW-3 pin numbers count drawn badges only (text highlights take none)', async ({ page }) => {
    seed(920, { v: 1, kind: 'text', css: '', line: [7, 7], quote: { exact: 'Default route', prefix: '', suffix: '' }, tag: 'p' });
    seed(921, { v: 1, kind: 'element', css: '', line: [6, 6], quote: { exact: 'CTM jobs', prefix: '', suffix: '' }, tag: 'h3' }, { line_start: 8 });
    seed(922, { v: 1, kind: 'element', css: '', line: [10, 10], quote: { exact: 'Shared routing layers.', prefix: '', suffix: '' }, tag: 'p' }, { line_start: 9 });
    await openDoc(page);
    const pins = await inner(page).locator('[data-cr-pin]').evaluateAll((els) => els.map((e) => e.getAttribute('data-cr-pin')));
    expect(pins).toEqual(['1', '2']);
  });

  // --- The comments rail is closed by default; a header button opens it ---
  const railBtn = (page) => page.locator('#cr-rail-toggle-btn');

  async function commentOn(page, selector, text) {
    const before = posted.length;
    await inner(page).locator(selector).first().click({ button: 'right' });
    await saveComment(page, text);
    await expect.poll(() => posted.length).toBe(before + 1);
  }

  test('fresh profile: rail and handle hidden, toggle visible and collapsed', async ({ page }) => {
    await openDoc(page);
    await expect(page.locator('#cr-comments-rail')).not.toBeVisible();
    await expect(page.locator('#cr-comments-resize-handle')).not.toBeVisible();
    await expect(railBtn(page)).toBeVisible();
    await expect(railBtn(page)).toHaveAttribute('aria-expanded', 'false');
  });

  test('the toggle persists across reload, both ways', async ({ page }) => {
    await openDoc(page);
    await railBtn(page).click();
    await expect(page.locator('#cr-comments-rail')).toBeVisible();
    await expect(page.locator('#cr-comments-resize-handle')).toBeVisible();
    await page.reload();
    await openCTM(page);
    await openDoc(page);
    await expect(page.locator('#cr-comments-rail')).toBeVisible();
    await expect(railBtn(page)).toHaveAttribute('aria-expanded', 'true');
    await railBtn(page).click();
    await expect(page.locator('#cr-comments-rail')).not.toBeVisible();
    await page.reload();
    await openCTM(page);
    await openDoc(page);
    await expect(page.locator('#cr-comments-rail')).not.toBeVisible();
    await expect(railBtn(page)).toHaveAttribute('aria-expanded', 'false');
  });

  test('the button count follows create/resolve and the element is updated in place', async ({ page }) => {
    await openDoc(page);
    await expect(railBtn(page)).toHaveText(/Comments/);
    await railBtn(page).evaluate((el) => { el.__identity = 'same'; });
    await commentOn(page, 'p', 'one');
    await expect(railBtn(page)).toHaveText(/1/);
    await page.evaluate(() => window.CR.resolveComment(701));
    await expect(railBtn(page)).toHaveText(/Comments/);
    await commentOn(page, 'h3', 'two');
    await expect(railBtn(page)).toHaveText(/1/);
    expect(await railBtn(page).evaluate((el) => el.__identity)).toBe('same');
  });

  test('clicking a pin opens the closed rail with the active row in view', async ({ page }) => {
    await openDoc(page);
    await commentOn(page, 'p', 'pin me');
    await expect(page.locator('#cr-comments-rail')).not.toBeVisible();
    await inner(page).locator('p').first().click();
    await expect(page.locator('#cr-comments-rail')).toBeVisible();
    await expect(railBtn(page)).toHaveAttribute('aria-expanded', 'true');
    const row = page.locator('.cr-rail-comment.active');
    await expect(row).toBeVisible();
    const box = await row.boundingBox();
    const rail = await page.locator('#cr-comments-rail').boundingBox();
    expect(box.y).toBeGreaterThanOrEqual(rail.y - 1);
    expect(box.y + box.height).toBeLessThanOrEqual(rail.y + rail.height + 1);
  });

  test('a document with existing comments loads with the rail closed', async ({ page }) => {
    seed(930, { v: 1, kind: 'element', css: '', line: [7, 7], quote: { exact: 'Default route', prefix: '', suffix: '' }, tag: 'p' });
    await openDoc(page);
    await expect(page.locator('.cr-rail-comment')).toHaveCount(1);
    await expect(page.locator('#cr-comments-rail')).not.toBeVisible();
    await expect(railBtn(page)).toHaveText(/1/);
  });

  test('a stale comment marks the button', async ({ page }) => {
    await makeStale(page);
    await expect(railBtn(page)).toHaveClass(/has-stale/);
    await expect(railBtn(page)).toContainText('\u26A0');
    await expect(page.locator('#cr-comments-rail')).not.toBeVisible();
  });

  test('the C key toggles the rail and persists', async ({ page }) => {
    await openDoc(page);
    await page.keyboard.press('Shift+C');
    await expect(page.locator('#cr-comments-rail')).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('ctm.review.railOpen'))).toBe('1');
    await page.keyboard.press('Shift+C');
    await expect(page.locator('#cr-comments-rail')).not.toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('ctm.review.railOpen'))).toBe('0');
  });

  test('blocked localStorage: loads closed and the toggle still works in-session', async ({ page }) => {
    await page.addInitScript(() => {
      // Only the rail key throws: blocking all storage would break unrelated CTM boot.
      for (const m of ['getItem', 'setItem']) {
        const orig = Storage.prototype[m];
        Storage.prototype[m] = function (k, ...rest) {
          if (k === 'ctm.review.railOpen') throw new Error('blocked');
          return orig.call(this, k, ...rest);
        };
      }
    });
    await page.reload();
    await openCTM(page);
    await openDoc(page);
    await expect(page.locator('#cr-comments-rail')).not.toBeVisible();
    await railBtn(page).click();
    await expect(page.locator('#cr-comments-rail')).toBeVisible();
    await railBtn(page).click();
    await expect(page.locator('#cr-comments-rail')).not.toBeVisible();
  });

  test('closed rail: create two, resolve one, delete one - button reads 2, 1, Comments, rail never opens', async ({ page }) => {
    await openDoc(page);
    await commentOn(page, 'p', 'first');
    await commentOn(page, 'h3', 'second');
    await expect(railBtn(page)).toHaveText(/2/);
    await page.evaluate(() => window.CR.resolveComment(701));
    await expect(railBtn(page)).toHaveText(/1/);
    await page.evaluate(() => window.CR.deleteComment(702));
    await expect(railBtn(page)).toHaveText(/Comments/);
    await expect(page.locator('#cr-comments-rail')).not.toBeVisible();
  });
  // --- The outline is an on-demand popover ---
  const outlineBtn = (page) => page.locator('#cr-outline-btn');
  const popover = (page) => page.locator('.cr-doc-outline');
  const frameSrc = (page) => page.locator('.cr-doc-html-frame').getAttribute('src');

  test('OL-a on load the outline is not visible and the frame fills the pane', async ({ page }) => {
    await openDoc(page);
    await expect(popover(page)).not.toBeVisible();
    const f = await page.locator('.cr-doc-html-frame').boundingBox();
    const p = await page.locator('.cr-doc-html-pane').boundingBox();
    expect(Math.abs((f.y + f.height) - (p.y + p.height))).toBeLessThanOrEqual(1);
  });

  test('OL-b the button shows for >= 2 headings and hides for 0 or 1', async ({ page }) => {
    await openDoc(page);
    await expect(outlineBtn(page)).toBeVisible();
    fixtureHtml = '<!doctype html><html><body><main><h1>Only</h1><p>text</p></main></body></html>';
    await page.evaluate((d) => window.CR.openDocumentReview(d, 1), DOC2);
    await expect(inner(page).locator('h1')).toHaveText('Only');
    await expect(outlineBtn(page)).toBeHidden();
    fixtureHtml = '<!doctype html><html><body><main><p>none</p></main></body></html>';
    await page.evaluate((d) => window.CR.openDocumentReview(d, 1), DOC);
    await expect(inner(page).locator('p')).toHaveText('none');
    await expect(outlineBtn(page)).toBeHidden();
  });

  test('OL-c rows equal the headings in order; a row click flashes the heading and closes', async ({ page }) => {
    await openDoc(page);
    await openOutline(page);
    await expect(page.locator('.cr-doc-outline .cr-doc-outline-row')).toHaveText(HEADINGS);
    await expect(outlineBtn(page)).toHaveAttribute('aria-expanded', 'true');
    await page.locator('.cr-doc-outline-row').nth(2).click();
    await expect(inner(page).locator('h3', { hasText: 'CTM jobs' })).toHaveAttribute('data-cr-flash', '');
    await expect(popover(page)).not.toBeVisible();
    await expect(outlineBtn(page)).toHaveAttribute('aria-expanded', 'false');
  });

  test('OL-d Escape, a click in the document and a click in the tree each close it', async ({ page }) => {
    await openDoc(page);
    await openOutline(page);
    await page.keyboard.press('Escape');
    await expect(popover(page)).not.toBeVisible();
    await expect(outlineBtn(page)).toBeFocused();
    await openOutline(page);
    await inner(page).locator('p').first().click();
    await expect(popover(page)).not.toBeVisible();
    await openOutline(page);
    await page.locator('.cr-tree-row').first().click({ force: true });
    await expect(popover(page)).not.toBeVisible();
  });

  test('OL-d2 Escape with the popover open does not also cancel a compose', async ({ page }) => {
    await openDoc(page);
    await inner(page).locator('p').first().click({ button: 'right' });
    await expect(page.locator('.cr-doc-compose')).toHaveCount(1);
    await openOutline(page);
    await page.keyboard.press('Escape');
    await expect(popover(page)).not.toBeVisible();
    await expect(page.locator('.cr-doc-compose')).toHaveCount(1);
  });

  test('OL-e Rendered -> Source -> Rendered brings the button back and working', async ({ page }) => {
    await openDoc(page);
    await page.locator('.cr-doc-view-btn', { hasText: 'Source' }).click();
    await expect(outlineBtn(page)).toBeHidden();
    await page.locator('.cr-doc-view-btn', { hasText: 'Rendered' }).click();
    await expect(outlineBtn(page)).toBeVisible();
    await openOutline(page);
    await expect(page.locator('.cr-doc-outline .cr-doc-outline-row')).toHaveText(HEADINGS);
  });

  test('OL-f the o key toggles; typing o in the comment textarea does not', async ({ page }) => {
    await openDoc(page);
    await page.locator('body').click({ position: { x: 1, y: 1 } });
    await page.keyboard.press('o');
    await expect(popover(page)).toBeVisible();
    await page.keyboard.press('o');
    await expect(popover(page)).not.toBeVisible();
    await inner(page).locator('p').first().click({ button: 'right' });
    await page.locator('.cr-doc-compose textarea').focus();
    await page.keyboard.type('foo');
    await expect(page.locator('.cr-doc-compose textarea')).toHaveValue('foo');
    await expect(popover(page)).not.toBeVisible();
  });

  test('OL-g opening and closing the outline keeps the same iframe element and src', async ({ page }) => {
    await openDoc(page);
    const src = await frameSrc(page);
    await page.locator('.cr-doc-html-frame').evaluate((el) => { el.__olMark = 1; });
    await openOutline(page);
    await page.keyboard.press('Escape');
    await openOutline(page);
    await outlineBtn(page).click();
    await expect(popover(page)).not.toBeVisible();
    expect(await frameSrc(page)).toBe(src);
    expect(await page.locator('.cr-doc-html-frame').evaluate((el) => el.__olMark)).toBe(1);
    await expect(page.locator('.cr-doc-html-frame')).toHaveCount(1);
  });

  test('rail open + outline open survive Rendered -> Source -> Split -> Rendered', async ({ page }) => {
    await openDoc(page);
    await commentOn(page, 'p', 'first');
    await openRail(page);
    await openOutline(page);
    for (const view of ['Source', 'Split', 'Rendered']) {
      await page.locator('.cr-doc-view-btn', { hasText: view }).click();
      await expect(railBtn(page)).toHaveAttribute('aria-expanded', 'true');
      await expect(railBtn(page)).toHaveText(/1/);
    }
    await expect(outlineBtn(page)).toBeVisible();
    await openOutline(page);
    await expect(page.locator('.cr-doc-outline .cr-doc-outline-row')).toHaveText(HEADINGS);
    await expect(page.locator('.cr-doc-html-frame')).toHaveCount(1);
  });

  test('opening another HTML doc closes the popover and shows only the new rows', async ({ page }) => {
    const errors = [];
    // The preview frame is deliberately scriptless (sandbox=allow-same-origin), and Chromium logs
    // "Blocked script execution" for every Playwright frameLocator evaluation inside it (stack:
    // Playwright's injected markTargetElements, not CTM code) -- harness noise, not a CTM script error.
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|Blocked script execution/.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    await openDoc(page);
    await openOutline(page);
    fixtureHtml = '<!doctype html><html><body><main><h1>Alpha</h1><h2>Beta</h2></main></body></html>';
    await page.evaluate((d) => window.CR.openDocumentReview(d, 1), DOC2);
    await expect(inner(page).locator('h1')).toHaveText('Alpha');
    await expect(outlineBtn(page)).toBeVisible();
    await expect(popover(page)).not.toBeVisible();
    await openOutline(page);
    await expect(page.locator('.cr-doc-outline .cr-doc-outline-row')).toHaveText(['Alpha', 'Beta']);
    expect(errors).toEqual([]); // script errors only; unrelated background fetch 4xx noise is not what this guards
  });
});
