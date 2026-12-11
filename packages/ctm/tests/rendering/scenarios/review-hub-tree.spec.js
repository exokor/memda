'use strict';

// The checked-in Playwright spec for the Review Hub's browser
// acceptance criteria that were previously only verified
// by hand against a /ctm-dev instance.
//
// Modeled on review-tab.spec.js: openCTM(page) then mock EVERY `**/api/reviews**` route
// with stateful in-test mocks (page.route) — no real git repo, no filesystem writes, no
// timers/sleeps. An unhandled route 404s with the path in the body so a gap in the mock is
// loud, not a silent hang.
//
// IMPORTANT harness fact (verified in-browser): the Source view (crState.reviewType
// === 'src': renderSourceHeader, Code|Source tabs, line comments) is reached ONLY via
// CR.openSourceView(path, line, {cwd}) or the `#review&type=src&...` hash. Clicking an
// UNCHANGED tree row inside a code review opens the File PANE of the code review instead
// (reviewType stays 'code', renderHeader with Code|Docs tabs) — the assertion below covers that
// File-pane behaviour, not a literal Source view. The File
// pane has its own Edit button too (canEdit() eligible at `pane === 'file'`), so the two panes
// now differ only in header chrome (Code|Source vs Code|Docs tabs), not Edit availability.

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

function json(route, status, body) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

function diffFile(filePath, content) {
  return {
    oldPath: filePath,
    path: filePath,
    language: 'javascript',
    additions: 1,
    deletions: 0,
    isBinary: false,
    isNew: false,
    isDeleted: false,
    hunks: [{
      oldStart: 1,
      oldLines: 0,
      newStart: 1,
      newLines: 1,
      header: '',
      lines: [{ type: 'add', content, oldNum: null, newNum: 1 }],
    }],
  };
}

// `text` -> the `lines` shape api-reviews.js's sourceLinesWindow()/classifySourceResponse()
// use: [{num, text}], numbered from 1, with no trailing empty line for a trailing '\n'.
function makeLines(text) {
  const raw = String(text || '');
  const parts = raw.endsWith('\n') ? raw.slice(0, -1).split('\n') : raw.split('\n');
  return parts.map((t, i) => ({ num: i + 1, text: t }));
}

// A GET /api/reviews/source 200 body, classified 'ok' by CTMSourceViewCore.classifySourceResponse.
function sourceOk(opts) {
  const lines = opts.lines || [];
  return Object.assign({
    exists: true,
    sessionId: '',
    revision: { kind: 'worktree', ref: '', dirty: true },
    language: 'javascript',
    total: lines.length,
    truncated: false,
  }, opts);
}

function emptyTree() {
  return { ref: 'HEAD', entries: [], untracked: [], changed: {}, total: 0, truncated: false, blobs: {} };
}

// Installs one stateful mock for every /api/reviews* route this spec touches. Returns
// `state` (mutable fixtures a test can update mid-flight, e.g. after a save) and `calls`
// (request logs for count/shape assertions). Unhandled routes 404 with the path/method in
// the body, so a mock gap fails loud instead of hanging.
async function mockReviews(page, overrides) {
  const state = Object.assign({
    trackedProjects: { projects: [] },
    tree: emptyTree(),
    diffFiles: [],
    documents: { documents: [] },
    baseInfo: { mainBranch: 'main', kind: 'vs-main', counts: {}, defaultBase: '' },
    source: () => null,
    fileWrite: null,
  }, overrides);
  const calls = { trackedProjects: 0, source: [], fileWrite: [], comments: [] };

  await page.route('**/api/reviews**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    const m = req.method();

    if (p === '/api/reviews/tracked-projects') { calls.trackedProjects++; return json(route, 200, state.trackedProjects); }
    if (p === '/api/reviews/tree') return json(route, 200, state.tree);
    if (p === '/api/reviews/diff') return json(route, 200, { files: state.diffFiles });
    if (p === '/api/reviews/branch') return json(route, 200, { branch: 'main' });
    if (p === '/api/reviews/commits') return json(route, 200, { commits: [] });
    if (p === '/api/reviews/commit-log') return json(route, 200, { commits: [] });
    if (p === '/api/reviews/base-info') return json(route, 200, state.baseInfo);
    if (p === '/api/reviews/documents') return json(route, 200, state.documents);
    if (p === '/api/reviews/refresh' && m === 'POST') return json(route, 200, { ok: true });
    if (p === '/api/reviews/source' && m === 'GET') {
      calls.source.push(url.toString());
      const result = state.source(url);
      if (!result) return json(route, 404, { error: `no source mock for ${url.toString()}` });
      return json(route, result.status || 200, result.body || result);
    }
    if (p === '/api/reviews/file' && m === 'PUT') {
      const body = req.postDataJSON();
      calls.fileWrite.push(body);
      const result = typeof state.fileWrite === 'function' ? state.fileWrite(body) : null;
      if (!result) return json(route, 404, { error: 'no file-write mock configured' });
      return json(route, result.status || 200, result.body || {});
    }
    if (p === '/api/reviews' && m === 'POST') return json(route, 201, { id: 900 + calls.comments.length });
    if (/^\/api\/reviews\/\d+$/.test(p) && m === 'PUT') return json(route, 200, { ok: true });
    if (/^\/api\/reviews\/\d+\/comments$/.test(p) && m === 'POST') {
      const body = req.postDataJSON();
      calls.comments.push(body);
      return json(route, 201, { id: 900 + calls.comments.length });
    }
    return json(route, 404, { error: `Unhandled review route ${m} ${p}` });
  });

  return { state, calls };
}

test.describe('Review Hub — registry, tree, docs', () => {
  test('hub first paint from the registry', async ({ page }) => {
    const PROJECT_AWAIT = '/Users/example-tester/ws/hub-awaiting';
    const PROJECT_ACTIVE = '/Users/example-tester/ws/hub-active';
    const PROJECT_STALE = '/Users/example-tester/ws/hub-stale';
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();

    const { calls } = await mockReviews(page, {
      trackedProjects: {
        projects: [
          {
            path: PROJECT_AWAIT, name: 'awaiting-repo', branch: 'main', fileCount: 2,
            files: [{ path: 'a.js', additions: 1, deletions: 0 }], sessions: [],
          },
          {
            path: PROJECT_ACTIVE, name: 'active-repo', branch: 'main', fileCount: 0, files: [],
            sessions: [{ id: 's1', label: 'active session', modifiedAt: new Date().toISOString(), active: true }],
          },
          {
            path: PROJECT_STALE, name: 'stale-repo', branch: 'main', fileCount: 0, files: [],
            sessions: [], lastSessionAt: eightDaysAgo,
          },
        ],
      },
    });

    // A hashless entry restores the shared server's persisted last-nav pref (index.html handleHashRoute), so an
    // earlier spec that left the review panel active makes boot itself fetch tracked-projects; #sessions is neutral.
    await openCTM(page, { hash: 'sessions' });
    await page.evaluate(() => {
      if (!window._ctmState.tabOrder.includes('codereview')) window._ctmState.tabOrder.push('codereview');
      window.activateTab('codereview');
      window.CR.showProjectList();
    });

    await expect(page.locator('.cr-section')).toHaveCount(3);
    await expect(page.locator('.cr-section-title')).toHaveText(['Awaiting review', 'Active', 'Stale']);
    await expect(page.locator('.cr-section-count')).toHaveText(['1', '1', '1']);
    await expect(page.locator('.cr-section[data-section-id="awaiting"] .cr-project-card')).toContainText('awaiting-repo');
    await expect(page.locator('.cr-section[data-section-id="active"] .cr-project-card')).toContainText('active-repo');
    await expect(page.locator('.cr-section[data-section-id="stale"] .cr-project-card')).toContainText('stale-repo');

    expect(calls.trackedProjects).toBe(1);

    // Collapsing/expanding a section head is a pure DOM toggle (ReviewHubSections.toggleSection)
    // — it must never re-poll the registry.
    await page.locator('.cr-section[data-section-id="awaiting"] .cr-section-head').click();
    await expect(page.locator('.cr-section[data-section-id="awaiting"]')).toHaveClass(/collapsed/);
    expect(calls.trackedProjects).toBe(1);
  });

  test('clean repo renders the tree and the no-changes message', async ({ page }) => {
    const PROJECT = '/Users/example-tester/ws/hub-clean';
    await mockReviews(page, {
      tree: {
        ref: 'HEAD',
        entries: [{ path: 'README.md', sha: 'r1' }, { path: 'index.js', sha: 'i1' }],
        untracked: [], changed: {}, total: 2, truncated: false, blobs: {},
      },
      diffFiles: [],
    });
    await openCTM(page);
    await page.evaluate((project) => window.CR.openReview(null, project), PROJECT);

    await expect(page.locator('.cr-tree-row')).toHaveCount(2);
    await expect(page.locator('.cr-tree-row[data-tree-path="README.md"]')).toBeVisible();
    await expect(page.locator('.cr-tree-row[data-tree-path="index.js"]')).toBeVisible();
    await expect(page.locator('.cr-no-changes-text')).toHaveText('No changes detected');
    await expect(page.locator('.cr-no-changes-sub')).toHaveText('Working tree is clean against HEAD');
  });

  test('hub landing keeps the comments rail hidden even when it was left open', async ({ page }) => {
    await mockReviews(page, { trackedProjects: { projects: [] } });
    await page.addInitScript(() => { try { localStorage.setItem('ctm.review.railOpen', '1'); } catch (_) { /* expected */ } });
    await openCTM(page);
    await page.evaluate(() => {
      if (!window._ctmState.tabOrder.includes('codereview')) window._ctmState.tabOrder.push('codereview');
      window.activateTab('codereview');
      window.CR.showProjectList();
    });
    await expect(page.locator('#codereview-panel.cr-choosing')).toBeVisible();
    await expect(page.locator('#cr-comments-rail')).not.toBeVisible();
    await expect(page.locator('#cr-comments-resize-handle')).not.toBeVisible();
  });

  test('the rail toggle is in the code-review header and in the source-view header', async ({ page }) => {
    const PROJECT = '/Users/example-tester/ws/hub-toggle';
    const FILE = `${PROJECT}/notes.js`;
    await mockReviews(page, {
      diffFiles: [diffFile('notes.js', 'const a = 1;')],
      source: () => ({ body: sourceOk({
        path: FILE, relPath: 'notes.js', project: PROJECT, requestProject: PROJECT, requestPath: FILE,
        lines: makeLines('const a = 1;\n'), blob: 'blob-toggle-1',
      }) }),
    });
    await openCTM(page);
    await page.evaluate((project) => window.CR.openReview(null, project), PROJECT);
    await expect(page.locator('.cr-diff-file-path')).toContainText('notes.js');
    await expect(page.locator('#cr-header #cr-rail-toggle-btn')).toBeVisible();
    await page.evaluate(([f, cwd]) => window.CR.openSourceView(f, 1, { cwd }), [FILE, PROJECT]);
    await expect(page.locator('.cr-src-gutter')).toBeVisible();
    await expect(page.locator('#cr-header .cr-header-actions #cr-rail-toggle-btn')).toBeVisible();
  });

  test('clicking an unchanged row opens the File pane; a changed row opens its diff with the Diff|File toggle', async ({ page }) => {
    const PROJECT = '/Users/example-tester/ws/hub-fileopen';
    const { calls } = await mockReviews(page, {
      tree: {
        ref: 'HEAD',
        entries: [{ path: 'changed.js', sha: 'c1' }, { path: 'unchanged.js', sha: 'u1' }],
        untracked: [], changed: { 'changed.js': 'M' }, total: 2, truncated: false, blobs: {},
      },
      diffFiles: [diffFile('changed.js', 'const changed = true;')],
      source: (url) => {
        const path = url.searchParams.get('path');
        const texts = { 'unchanged.js': 'const clean = true;', 'changed.js': 'const changed = true;' };
        const blobs = { 'unchanged.js': 'blob-unchanged', 'changed.js': 'blob-changed' };
        if (!texts[path]) return null;
        return { body: sourceOk({
          path: `${PROJECT}/${path}`, relPath: path, project: PROJECT, requestProject: PROJECT,
          requestPath: `${PROJECT}/${path}`, lines: makeLines(texts[path]), blob: blobs[path],
        }) };
      },
    });
    await openCTM(page);
    await page.evaluate((project) => window.CR.openReview(null, project), PROJECT);
    await expect(page.locator('.cr-diff-file-path')).toContainText('changed.js');

    // Clicking the UNCHANGED row opens the File pane: reviewType stays 'code'
    // (Code|Docs header), source lines render in #cr-diff-area, and the hash gains &file=.
    // Fix 2: the File pane now also gets an Edit button, enabled once the file loads.
    await page.locator('.cr-tree-row[data-tree-path="unchanged.js"]').click();
    await expect(page.locator('.cr-review-mode-tabs .cr-review-mode-btn.active')).toHaveText('Code');
    await expect(page.locator('#cr-header .cr-btn', { hasText: 'Edit' })).toBeEnabled();
    await expect(page.locator('#cr-diff-area .cr-src-gutter')).toHaveText('1');
    await expect(page.locator('#cr-diff-area .cr-src-code')).toHaveText('const clean = true;');
    await expect.poll(() => page.evaluate(() => location.hash)).toContain('file=unchanged.js');

    // Clicking the CHANGED row re-opens its diff, with the Diff|File toggle present.
    await page.locator('.cr-tree-row[data-tree-path="changed.js"]').click();
    await expect(page.locator('.cr-diff-file-path')).toContainText('changed.js');
    await expect(page.locator('.cr-pane-toggle-btn')).toHaveCount(2);
    await expect(page.locator('.cr-pane-toggle-btn', { hasText: 'Diff' })).toHaveClass(/active/);

    // Switching to File fetches /reviews/source for the changed file.
    const sourceCallsBefore = calls.source.length;
    await page.locator('.cr-pane-toggle-btn', { hasText: 'File' }).click();
    await expect.poll(() => calls.source.length).toBeGreaterThan(sourceCallsBefore);
    await expect(page.locator('#cr-diff-area .cr-src-code')).toHaveText('const changed = true;');
    await expect(page.locator('.cr-pane-toggle-btn', { hasText: 'File' })).toHaveClass(/active/);
  });

  test('add a line comment in the Source view rail', async ({ page }) => {
    const PROJECT = '/Users/example-tester/ws/hub-comment';
    const FILE = `${PROJECT}/notes.js`;
    const { calls } = await mockReviews(page, {
      source: () => ({ body: sourceOk({
        path: FILE, relPath: 'notes.js', project: PROJECT, requestProject: PROJECT, requestPath: FILE,
        lines: makeLines('const a = 1;\nconst b = 2;\nconst c = 3;\n'), blob: 'blob-notes-1',
      }) }),
    });
    await openCTM(page);
    await page.evaluate(([f, cwd]) => window.CR.openSourceView(f, 1, { cwd }), [FILE, PROJECT]);
    await expect(page.locator('.cr-src-gutter')).toBeVisible();

    // Click the File pane's line-comment gutter at line 3 (public/js/review-file-comments.js's
    // mousedown+mouseup drag-select — a same-point mousedown/mouseup is a single-line select).
    await page.evaluate(() => {
      const area = document.getElementById('cr-diff-area');
      const view = area.querySelector('.cr-src-view');
      const pre = area.querySelector('.cr-src-pre');
      const gutter = area.querySelector('.cr-src-gutter');
      const rect = view.getBoundingClientRect();
      const lineHeight = parseFloat(getComputedStyle(pre).lineHeight) || 18;
      const topPad = parseFloat(getComputedStyle(view).paddingTop) || 0;
      const y = rect.top + topPad + (3 - 1) * lineHeight + 2;
      const opts = { clientX: rect.left + 5, clientY: y, bubbles: true };
      gutter.dispatchEvent(new MouseEvent('mousedown', opts));
      document.dispatchEvent(new MouseEvent('mouseup', opts));
    });

    await expect(page.locator('.cr-src-comment-form')).toBeVisible();
    await page.locator('.cr-src-comment-input').fill('Please double-check this line.');
    await page.locator('.cr-src-comment-save').click();

    await expect.poll(() => calls.comments.length).toBe(1);
    expect(calls.comments[0].anchor_kind).toBe('line');
    expect(calls.comments[0].block_id).toMatch(/^blob:/);
    expect(calls.comments[0].block_id).toBe('blob:blob-notes-1');
    await expect(page.locator('.cr-comment-item').first()).toContainText('Please double-check this line.');
    await expect(page.locator('.cr-comment-body').first()).toHaveText('Please double-check this line.');
  });

  test('Docs tab lists html grouped by directory with docs/ first', async ({ page }) => {
    const PROJECT = '/Users/example-tester/ws/hub-docs';
    await mockReviews(page, {
      tree: emptyTree(),
      diffFiles: [],
      documents: {
        documents: [
          { path: 'docs/setup.md', openComments: 0 },
          { path: 'docs/index.html', openComments: 0 },
          { path: 'guides/readme.md', openComments: 0 },
        ],
      },
    });
    await openCTM(page);
    await page.evaluate((project) => window.CR.openReview(null, project), PROJECT);
    await expect(page.locator('.cr-no-changes-text')).toHaveText('No changes detected');

    // Docs mode tab (renderHeader's modeTabs) opens the Docs list via CR.showDocumentOpenState.
    await page.locator('.cr-review-mode-tabs .cr-review-mode-btn', { hasText: 'Docs' }).click();
    await expect(page.locator('.cr-review-mode-tabs .cr-review-mode-btn.active')).toHaveText('Docs');

    // Accepted behaviour: review-tree.js collapses every top-level
    // folder by default in Docs mode (renderDocTree() threads no expandHintPaths, unlike
    // the diff tree's ancestors-of-changed-files hint) — so first paint is 2 collapsed
    // directory rows, docs/ before guides/, per the docs-first sort.
    await expect(page.locator('#cr-file-tree .cr-tree-row')).toHaveCount(2);
    const collapsedDirNames = await page.locator('#cr-file-tree .cr-tree-row.cr-tree-dir .cr-tree-name').allTextContents();
    expect(collapsedDirNames).toEqual(['docs', 'guides']);

    // Expand docs/ (a tree-row click on a dir toggles review-tree.js's per-project
    // expanded-set) — its files, including the .html, are now visible.
    await page.locator('.cr-tree-row.cr-tree-dir[data-tree-path="docs"]').click();
    await expect(page.locator('.cr-tree-row[data-tree-path="docs/index.html"]')).toBeVisible();
    await expect(page.locator('.cr-tree-row[data-tree-path="docs/setup.md"]')).toBeVisible();
    await expect(page.locator('#cr-file-tree')).toContainText('index.html');

    // 2 directory rows (docs expanded, guides still collapsed) + docs/'s 2 file rows.
    await expect(page.locator('#cr-file-tree .cr-tree-row')).toHaveCount(4);
  });

  test('Edit -> Save -> update reflects in the source view and the tree', async ({ page }) => {
    const PROJECT = '/Users/example-tester/ws/hub-edit';
    const FILE = `${PROJECT}/editable.js`;
    const ORIGINAL_BLOB = 'blob-edit-orig';
    const SAVED_BLOB = 'blob-edit-saved';
    let sourceCallCount = 0;
    const { state, calls } = await mockReviews(page, {
      tree: {
        ref: 'HEAD', entries: [{ path: 'editable.js', sha: 'e1' }], untracked: [],
        changed: {}, total: 1, truncated: false, blobs: {},
      },
      diffFiles: [],
      source: () => {
        sourceCallCount++;
        const first = sourceCallCount === 1;
        return { body: sourceOk({
          path: FILE, relPath: 'editable.js', project: PROJECT, requestProject: PROJECT, requestPath: FILE,
          lines: makeLines(first ? 'const a = 1;\n' : 'const a = 1;\nconst b = 2;\n'),
          blob: first ? ORIGINAL_BLOB : SAVED_BLOB,
        }) };
      },
      fileWrite: (body) => {
        if (body.ifMatchBlob !== ORIGINAL_BLOB) return { status: 409, body: { error: 'changed', blob: ORIGINAL_BLOB } };
        state.tree.changed = { 'editable.js': 'M' };
        state.diffFiles = [diffFile('editable.js', 'const a = 1;\nconst b = 2;\n')];
        return { status: 200, body: { blob: SAVED_BLOB } };
      },
    });

    await openCTM(page);
    await page.evaluate(([f, cwd]) => window.CR.openSourceView(f, 1, { cwd }), [FILE, PROJECT]);
    await expect(page.locator('.cr-src-code')).toContainText('const a = 1;');

    await page.locator('#cr-header .cr-btn', { hasText: 'Edit' }).click();
    const textarea = page.locator('.cr-edit-textarea');
    await expect(textarea).toBeVisible();
    await textarea.fill('const a = 1;\nconst b = 2;\n');
    await expect(page.locator('.cr-edit-dirty-flag')).toHaveText('● Unsaved');

    await page.locator('.cr-edit-actions .cr-btn.primary', { hasText: 'Save' }).click();

    await expect.poll(() => calls.fileWrite.length).toBe(1);
    expect(calls.fileWrite[0]).toMatchObject({
      path: FILE, content: 'const a = 1;\nconst b = 2;\n', ifMatchBlob: ORIGINAL_BLOB,
    });

    // Post-save reload: the source view shows the saved text and edit mode has exited.
    await expect(page.locator('.cr-src-code')).toContainText('const b = 2;');
    await expect(page.locator('.cr-edit-textarea')).toHaveCount(0);

    // The tree (re-fetched by opening the project's code review) now reports the file changed.
    await page.evaluate((project) => window.CR.openReview(null, project), PROJECT);
    await expect(page.locator('.cr-tree-row[data-tree-path="editable.js"] .cr-tree-dot.changed')).toBeVisible();
  });

  test('dirty guard fires on every header exit (Code tab, Review crumb, back button)', async ({ page }) => {
    const PROJECT = '/Users/example-tester/ws/hub-guard';
    const FILE = `${PROJECT}/guard.js`;
    let sourceCallCount = 0;
    await mockReviews(page, {
      trackedProjects: {
        projects: [{ path: PROJECT, name: 'hub-guard', branch: 'main', fileCount: 0, files: [], sessions: [] }],
      },
      source: () => {
        sourceCallCount++;
        return { body: sourceOk({
          path: FILE, relPath: 'guard.js', project: PROJECT, requestProject: PROJECT, requestPath: FILE,
          lines: makeLines('const a = 1;\n'), blob: 'blob-guard-' + sourceCallCount,
        }) };
      },
    });

    await openCTM(page);
    await page.evaluate(() => {
      if (!window._ctmState.tabOrder.includes('codereview')) window._ctmState.tabOrder.push('codereview');
      window.activateTab('codereview');
      window.CR.showProjectList();
    });
    await expect(page.locator('.cr-project-card')).toHaveCount(1);

    await page.evaluate(([f, cwd]) => window.CR.openSourceView(f, 1, { cwd }), [FILE, PROJECT]);
    await expect(page.locator('.cr-src-code')).toContainText('const a = 1;');
    await page.locator('#cr-header .cr-btn', { hasText: 'Edit' }).click();
    const textarea = page.locator('.cr-edit-textarea');
    await textarea.fill('const a = 1;\nconst changed = true;\n');
    await expect(page.locator('.cr-edit-dirty-flag')).toHaveText('● Unsaved');

    // Code mode tab: bar appears, textarea keeps the typed text, hub not shown.
    await page.locator('.cr-review-mode-tabs .cr-review-mode-btn', { hasText: 'Code' }).click();
    await expect(page.locator('.cr-edit-conflict-bar')).toContainText('Discard changes?');
    await expect(textarea).toHaveValue('const a = 1;\nconst changed = true;\n');
    await expect(page.locator('.cr-project-card')).toHaveCount(0);

    // Keep editing: bar dismissed, still editing.
    await page.locator('.cr-edit-conflict-bar .cr-btn', { hasText: 'Keep editing' }).click();
    await expect(page.locator('.cr-edit-conflict-bar')).toHaveCount(0);
    await expect(textarea).toBeVisible();

    // Review breadcrumb: bar again.
    await page.locator('.cr-breadcrumb .cr-crumb', { hasText: 'Review' }).click();
    await expect(page.locator('.cr-edit-conflict-bar')).toContainText('Discard changes?');

    // Discard: proceeds to the hub.
    await page.locator('.cr-edit-conflict-bar .cr-btn.primary', { hasText: 'Discard' }).click();
    await expect(page.locator('.cr-project-card')).toHaveCount(1);

    // Re-enter edit with a change, then use the back button.
    await page.evaluate(([f, cwd]) => window.CR.openSourceView(f, 1, { cwd }), [FILE, PROJECT]);
    await expect(page.locator('.cr-src-code')).toContainText('const a = 1;');
    await page.locator('#cr-header .cr-btn', { hasText: 'Edit' }).click();
    const textarea2 = page.locator('.cr-edit-textarea');
    await textarea2.fill('const a = 1;\nconst again = true;\n');
    await expect(page.locator('.cr-edit-dirty-flag')).toHaveText('● Unsaved');

    const backBtn = page.locator('.cr-nav-back');
    await expect(backBtn).toBeEnabled();
    await backBtn.click();
    await expect(page.locator('.cr-edit-conflict-bar')).toContainText('Discard changes?');
  });

  test('Code -> Docs -> Code returns to the file opened from the tree', async ({ page }) => {
    const PROJECT = '/Users/example-tester/ws/hub-returnToCode';
    await mockReviews(page, {
      tree: {
        // An all-clean repo (crState.files ends up empty) — the harder case: loadDiff()'s
        // `&file=` deep-link reopen (reviews.js ~line 1211) must still fire from its
        // "No changes" branch, not just the has-a-diff branch below it.
        ref: 'HEAD', entries: [{ path: 'unchanged.js', sha: 'u1' }],
        untracked: [], changed: {}, total: 1, truncated: false, blobs: {},
      },
      diffFiles: [],
      documents: { documents: [{ path: 'docs/setup.md', openComments: 0 }] },
      source: (url) => {
        const path = url.searchParams.get('path');
        if (path !== 'unchanged.js') return null;
        return { body: sourceOk({
          path: `${PROJECT}/unchanged.js`, relPath: 'unchanged.js', project: PROJECT,
          requestProject: PROJECT, requestPath: `${PROJECT}/unchanged.js`,
          lines: makeLines('const clean = true;'), blob: 'blob-unchanged',
        }) };
      },
    });

    await openCTM(page);
    await page.evaluate((project) => window.CR.openReview(null, project), PROJECT);
    await expect(page.locator('.cr-tree-row[data-tree-path="unchanged.js"]')).toBeVisible();

    // Open the File pane from the tree — this is the file we expect Code to return to.
    await page.locator('.cr-tree-row[data-tree-path="unchanged.js"]').click();
    await expect.poll(() => page.evaluate(() => location.hash)).toContain('file=unchanged.js');

    // Docs tab away, then Code tab back: same file active again, not the project list.
    await page.locator('.cr-review-mode-tabs .cr-review-mode-btn', { hasText: 'Docs' }).click();
    await expect(page.locator('.cr-review-mode-tabs .cr-review-mode-btn.active')).toHaveText('Docs');

    await page.locator('.cr-review-mode-tabs .cr-review-mode-btn', { hasText: 'Code' }).click();
    await expect(page.locator('.cr-review-mode-tabs .cr-review-mode-btn.active')).toHaveText('Code');
    await expect(page.locator('#cr-header')).toContainText('hub-returnToCode');
    await expect(page.locator('.cr-tree-row[data-tree-path="unchanged.js"].active')).toBeVisible();
    await expect.poll(() => page.evaluate(() => location.hash)).toContain('file=unchanged.js');
  });

  test('File-pane variant: Edit -> Save from a code review\'s File pane returns to the File pane', async ({ page }) => {
    const PROJECT = '/Users/example-tester/ws/hub-file-edit';
    const FILE = `${PROJECT}/editable.js`;
    const ORIGINAL_BLOB = 'blob-file-edit-orig';
    const SAVED_BLOB = 'blob-file-edit-saved';
    let sourceCallCount = 0;
    const { calls } = await mockReviews(page, {
      tree: {
        ref: 'HEAD', entries: [{ path: 'editable.js', sha: 'e1' }], untracked: [],
        changed: {}, total: 1, truncated: false, blobs: {},
      },
      diffFiles: [],
      source: () => {
        sourceCallCount++;
        const first = sourceCallCount === 1;
        return { body: sourceOk({
          path: FILE, relPath: 'editable.js', project: PROJECT, requestProject: PROJECT, requestPath: FILE,
          lines: makeLines(first ? 'const a = 1;\n' : 'const a = 1;\nconst b = 2;\n'),
          blob: first ? ORIGINAL_BLOB : SAVED_BLOB,
        }) };
      },
      fileWrite: (body) => {
        if (body.ifMatchBlob !== ORIGINAL_BLOB) return { status: 409, body: { error: 'changed', blob: ORIGINAL_BLOB } };
        return { status: 200, body: { blob: SAVED_BLOB } };
      },
    });

    await openCTM(page);
    await page.evaluate((project) => window.CR.openReview(null, project), PROJECT);
    await page.locator('.cr-tree-row[data-tree-path="editable.js"]').click();
    await expect(page.locator('.cr-review-mode-tabs .cr-review-mode-btn.active')).toHaveText('Code');
    await expect(page.locator('.cr-src-code')).toContainText('const a = 1;');

    await page.locator('#cr-header .cr-btn', { hasText: 'Edit' }).click();
    const textarea = page.locator('.cr-edit-textarea');
    await expect(textarea).toBeVisible();
    await textarea.fill('const a = 1;\nconst b = 2;\n');
    await expect(page.locator('.cr-edit-dirty-flag')).toHaveText('● Unsaved');

    await page.locator('.cr-edit-actions .cr-btn.primary', { hasText: 'Save' }).click();

    await expect.poll(() => calls.fileWrite.length).toBe(1);
    expect(calls.fileWrite[0]).toMatchObject({
      path: FILE, content: 'const a = 1;\nconst b = 2;\n', ifMatchBlob: ORIGINAL_BLOB,
    });

    // Post-save: edit mode has exited back to the File pane — the code header (Target
    // chip) is visible again, not the standalone Source header.
    await expect(page.locator('.cr-edit-textarea')).toHaveCount(0);
    await expect(page.locator('.cr-review-target-name')).toBeVisible();
    await expect(page.locator('.cr-src-code')).toContainText('const b = 2;');
  });

  test('opens a source-view hash link on a fresh load while review-pane.js is still loading', async ({ page }) => {
    const PROJECT = '/Users/example-tester/ws/hub-deeplink';
    const FILE = `${PROJECT}/notes.js`;
    await mockReviews(page, {
      source: () => ({ body: sourceOk({
        path: FILE, relPath: 'notes.js', project: PROJECT, requestProject: PROJECT, requestPath: FILE,
        lines: makeLines('const a = 1;\nconst b = 2;\n'), blob: 'blob-deeplink-1',
      }) }),
    });
    // Hold review-pane.js behind an explicit deferred, released the moment the parser reaches its
    // <script src> (public/index.html:39280) — a fixture delay becomes a deferred released by a
    // real event, not a 200 ms window. The panel script is therefore provably still in flight while
    // the parser runs the inline hash router (:36190), which is the ordering this test's name claims;
    // nothing below waits on a clock.
    let releaseReviewPane = null;
    const reviewPaneHeld = new Promise((resolve) => { releaseReviewPane = resolve; });
    await page.route('**/js/review-pane.js*', async (route) => { await reviewPaneHeld; await route.continue(); });
    // Arm the request wait BEFORE starting the navigation: the intercepted request is emitted while
    // it is being held, so a wait registered afterwards would miss it.
    const reviewPaneRequested = page.waitForRequest('**/js/review-pane.js*');
    const navigation = openCTM(page, { hash: `review&type=src&path=${encodeURIComponent(FILE)}&cwd=${encodeURIComponent(PROJECT)}&line=2` });
    await reviewPaneRequested;
    releaseReviewPane();
    await navigation;
    await expect(page.locator('.cr-src-code')).toContainText('const b = 2;');
  });
});
