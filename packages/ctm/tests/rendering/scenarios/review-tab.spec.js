'use strict';

const { test, expect } = require('@playwright/test');
const path = require('path');
const { getBaseURL, openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { buildConversationV4Page } = require('../helpers/conversation-v4-mock');
installRenderIsolation(test);

const PROJECT = '/Users/example-tester/ws/review-project';
const DOC = `${PROJECT}/docs/guide.md`;

function documentFixture(line = 7, docPath = DOC) {
  const lines = [
    '# Reviewable Guide',
    '',
    'Intro paragraph for the review workspace.',
    '',
    '## Audience',
    '',
    'This document guides release reviewers.',
    '',
    '- Check code review notes',
    '- Check doc review notes',
  ];
  return {
    path: docPath,
    projectRoot: PROJECT,
    relativePath: docPath.split('/').slice(-2).join('/'),
    line,
    language: 'md',
    hash: 'doc-hash',
    size: lines.join('\n').length,
    content: lines.join('\n'),
    lines: lines.map((text, index) => ({ number: index + 1, text })),
    headings: [
      { level: 1, text: 'Reviewable Guide', line: 1, slug: 'reviewable-guide' },
      { level: 2, text: 'Audience', line: 5, slug: 'audience' },
    ],
    blocks: [
      { id: 'h-1-reviewable-guide', type: 'heading', level: 1, lineStart: 1, lineEnd: 1, text: 'Reviewable Guide', slug: 'reviewable-guide' },
      { id: 'intro-copy', type: 'paragraph', lineStart: 3, lineEnd: 3, text: 'Intro paragraph for the review workspace.' },
      { id: 'h-5-audience', type: 'heading', level: 2, lineStart: 5, lineEnd: 5, text: 'Audience', slug: 'audience' },
      { id: 'audience-copy', type: 'paragraph', lineStart: 7, lineEnd: 7, text: 'This document guides release reviewers.' },
      { id: 'review-list', type: 'list', lineStart: 9, lineEnd: 10, text: '- Check code review notes\n- Check doc review notes' },
    ],
  };
}

function json(route, status, body) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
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

// An untracked
// row exactly as lib/review-untracked-diff.js emits it — `untracked: true`, `isNew: true`,
// all-added hunks. `kind` picks the row variant: 'text' (default), 'empty', 'too-large'.
function untrackedFile(filePath, content, kind) {
  const base = {
    oldPath: filePath,
    path: filePath,
    language: 'javascript',
    isBinary: false,
    isDeleted: false,
    isRenamed: false,
    untracked: true,
    isNew: true,
  };
  if (kind === 'too-large') {
    return Object.assign(base, {
      additions: 0,
      deletions: 0,
      hunks: [],
      tooLarge: true,
      size: 307200,
    });
  }
  if (kind === 'empty') {
    return Object.assign(base, { additions: 0, deletions: 0, hunks: [] });
  }
  return Object.assign(base, {
    additions: 1,
    deletions: 0,
    hunks: [{
      oldStart: 1,
      oldLines: 0,
      newStart: 1,
      newLines: 1,
      header: '',
      lines: [{ type: 'add', content, oldNum: null, newNum: 1 }],
    }],
  });
}

async function installReviewApiMocks(page) {
  let nextCommentId = 500;
  await page.route('**/api/reviews**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const pathname = url.pathname;
    const method = req.method();

    if (pathname === '/api/reviews/tracked-projects') {
      return json(route, 200, {
        projects: [
          {
            path: '/Users/example-tester/ws/project',
            name: 'tools',
            branch: 'main',
            kind: 'primary',
            fileCount: 2,
            files: [
              { path: 'server.js', additions: 12, deletions: 3 },
              { path: 'public/js/reviews.js', additions: 7, deletions: 0 },
            ],
            sessions: [{
              id: 'main-session',
              label: 'Review main checkout',
              modifiedAt: new Date().toISOString(),
              active: false,
            }],
          },
          {
            path: '/Users/example-tester/ws/project/.claude/worktrees/ux/ctm',
            name: 'ctm',
            branch: 'ux',
            kind: 'worktree',
            fileCount: 0,
            files: [],
            sessions: [{
              id: 'ux-session',
              label: 'old UX',
              modifiedAt: new Date().toISOString(),
              active: true,
            }],
          },
        ],
      });
    }
    if (pathname === '/api/reviews/document-review' && method === 'POST') {
      const body = req.postDataJSON();
      const rawPath = String(body.path || DOC);
      const suffix = rawPath.match(/^(.*):(\d+)$/);
      const requestedPath = suffix ? suffix[1] : rawPath;
      const docPath = requestedPath.startsWith('/')
        ? requestedPath
        : path.resolve(String(body.cwd || PROJECT), requestedPath);
      if (docPath.endsWith('/missing.md')) {
        return json(route, 404, { error: 'document not found' });
      }
      const document = documentFixture(Number(body.line || (suffix && suffix[2])) || 1, docPath);
      return json(route, 201, {
        id: 77,
        review: {
          id: 77,
          review_type: 'doc',
          project_path: PROJECT,
          artifact_path: docPath,
          artifact_hash: document.hash,
          comments: [],
        },
        document,
      });
    }
    if (/^\/api\/reviews\/\d+\/comments$/.test(pathname) && method === 'POST') {
      return json(route, 201, { id: nextCommentId++ });
    }
    if (pathname === '/api/reviews/documents') {
      const project = url.searchParams.get('project') || '';
      const documents = project === PROJECT
        ? [{ path: 'docs/guide.md', openComments: 0 }]
        : [];
      return json(route, 200, { documents });
    }
    if (pathname === '/api/reviews/file-resolve') {
      const project = url.searchParams.get('project') || PROJECT;
      const reqPath = url.searchParams.get('path') || '';
      const resolvedPath = reqPath.startsWith('/') ? reqPath : path.resolve(project, reqPath);
      return json(route, 200, { resolved: { path: resolvedPath, matchKind: 'exact' }, capabilities: {} });
    }
    if (pathname === '/api/reviews/branch') return json(route, 200, { branch: 'review-branch' });
    if (pathname === '/api/reviews/commits') return json(route, 200, {
      commits: [{ sha: 'abcdef1', message: 'base commit' }],
    });
    if (pathname === '/api/reviews/commit-log') return json(route, 200, {
      commits: [{
        sha: 'abcdef1',
        shortSha: 'abcdef1',
        author: 'Test User',
        authorEmail: 'test@example.com',
        authorDate: new Date().toISOString(),
        parents: [],
        refs: '',
        subject: 'base commit',
        body: '',
      }],
    });
    if (pathname === '/api/reviews' && method === 'POST') return json(route, 201, { id: 42 });
    if (/^\/api\/reviews\/\d+$/.test(pathname) && method === 'PUT') return json(route, 200, { ok: true });
    if (pathname === '/api/reviews/diff') {
      const base = url.searchParams.get('base') || '';
      const files = base === '--staged'
        ? [diffFile('staged.js', 'const staged = true;')]
        : base === 'abcdef1'
          ? [diffFile('base.js', 'const stale = true;')]
          : [diffFile('initial.js', 'const initial = true;')];
      return json(route, 200, { files });
    }
    return json(route, 404, { error: `Unhandled review route ${method} ${pathname}` });
  });
}

test.describe('Review tab', () => {
  test.beforeEach(async ({ page }) => {
    await installReviewApiMocks(page);
    await openCTM(page);
  });

  test('resume action does not wait for large transcript hydration', async ({ page }) => {
    const messageUrls = [];
    let releaseMessages;
    const releasePromise = new Promise(resolve => { releaseMessages = resolve; });
    await page.route('**/api/session/messages**', async (route) => {
      messageUrls.push(route.request().url());
      await releasePromise;
      return json(route, 200, buildConversationV4Page([
        { role: 'user', text: 'latest prompt', timestamp: new Date().toISOString() },
        { role: 'assistant', text: 'latest answer', timestamp: new Date().toISOString() },
      ], { hasOlder: true, olderTurns: 4999, firstOrdinal: 4999 }));
    });

    await page.evaluate(() => {
      window.__reviewResumeSent = [];
      send = (msg) => window.__reviewResumeSent.push(msg);
      _resolveResumeCwdBeforeCreate = async (cwd) => cwd;
      allRecentSessions = [{
        sessionId: 'agent-review-resume',
        provisionalId: 'ctm-review-resume',
        agentSessionId: 'agent-review-resume',
        agentSessionIds: ['agent-review-resume'],
        agent: 'claude',
        cwd: '/Users/example-tester/ws/review-project',
        project: '/Users/example-tester/ws/review-project',
        projectEntry: 'review-project',
        firstMessage: 'Investigate large transcript resume latency',
        title: 'large transcript review',
        aiTitle: 'large transcript review',
        userMsgCount: 5000,
        fileSize: 900 * 1024 * 1024,
        modifiedAt: new Date().toISOString(),
        timestamp: new Date().toISOString(),
      }];
      window.openSessionReview('ctm-review-resume');
    });

    await expect(page.locator('#review-actions .action-btn.primary')).toHaveText('Resume');
    expect(messageUrls.length).toBe(1);
    const firstUrl = new URL(messageUrls[0]);
    expect(firstUrl.searchParams.get('conversationContract')).toBe('4');
    expect(firstUrl.searchParams.get('limitTurns')).toBe('12');
    expect(firstUrl.searchParams.get('outline')).toBe('1');
    expect(firstUrl.searchParams.has('before')).toBe(false);
    expect(firstUrl.searchParams.has('mode')).toBe(false);

    await page.locator('#review-actions .action-btn.primary').click();
    // No explicit deadline: the poll waits on its condition, bounded by the config's own
    // expect.timeout 60000 (tests/rendering/playwright.config.js:28) -- no shorter than the
    // 1 s it replaced.
    await expect.poll(() => page.evaluate(() => window.__reviewResumeSent)).toContainEqual(expect.objectContaining({
      type: 'create',
      id: 'ctm-review-resume',
      cmd: 'claude',
      args: ['--resume', 'agent-review-resume'],
    }));

    releaseMessages();
    await expect(page.locator('#review-messages')).toContainText('latest prompt');
  });

  test('review header keeps key metadata on one row', async ({ page }) => {
    await page.route('**/api/session/messages**', async (route) => {
      return json(route, 200, buildConversationV4Page([
        { role: 'user', text: 'Review header prompt', timestamp: new Date().toISOString() },
        { role: 'assistant', text: 'Review header answer', timestamp: new Date().toISOString() },
      ], { hasOlder: true, olderTurns: 19, firstOrdinal: 19 }));
    });

    await page.evaluate(() => {
      allRecentSessions = [{
        sessionId: 'ctm-review-header',
        provisionalId: 'ctm-review-header',
        agentSessionId: 'agent-review-header',
        agentSessionIds: ['agent-review-header'],
        agent: 'claude',
        cwd: '/Users/example-tester/ws/travel',
        project: '/Users/example-tester/ws/travel',
        projectEntry: 'travel',
        firstMessage: 'Review header prompt',
        title: 'sample-repo',
        aiTitle: 'sample-repo',
        userMsgCount: 0,
        // A v4 page carries no message total; the header count comes from the session row.
        messageCount: 21,
        fileSize: Math.round(6.2 * 1024 * 1024),
        modifiedAt: new Date().toISOString(),
        timestamp: new Date().toISOString(),
      }];
      window.openSessionReview('ctm-review-header');
    });

    await expect(page.locator('#review-title')).toHaveText('sample-repo');
    await expect(page.locator('#review-messages')).toContainText('Review header prompt');

    const headerState = await page.evaluate(() => {
      const header = document.querySelector('.review-header-top');
      const info = document.querySelector('#review-info');
      return {
        flexDirection: getComputedStyle(header).flexDirection,
        labels: Array.from(info.querySelectorAll('.info-label')).map(el => el.textContent.trim()),
        infoText: info.textContent.replace(/\s+/g, ' ').trim(),
        directActions: Array.from(document.querySelectorAll('#review-actions > button.action-btn')).map(el => el.textContent.trim()),
        overflowActions: Array.from(document.querySelectorAll('#review-actions .review-more-menu button.action-btn')).map(el => el.textContent.trim()),
      };
    });

    expect(headerState.flexDirection).toBe('row');
    expect(headerState.labels).toEqual(['Folder', 'Last touched', 'Transcript messages', 'Prompts', 'Size', 'ID']);
    expect(headerState.infoText).toContain('~/ws/travel');
    expect(headerState.infoText).toContain('Transcript messages 21');
    expect(headerState.infoText).toContain('Size 6.2 MB');
    expect(headerState.infoText).toContain('ID ctm-revi');
    expect(headerState.directActions).toEqual(expect.arrayContaining(['Resume', 'Copy Command', 'Open Folder', 'Review Changes']));
    expect(headerState.directActions).not.toContain('Shell');
    expect(headerState.overflowActions).toEqual(expect.arrayContaining([
      'Shell',
      'Save to Library',
      'Linked Prompts',
      'Context Map',
      'Pin to Top',
      'Truncate',
      'Delete',
    ]));
  });

  test('ignores stale diff responses after rapid base changes', async ({ page }) => {
    // Deterministically control when the slow 'abcdef1' response arrives (it
    // must land AFTER the '--staged' response has already rendered) instead
    // of guessing a race window with a fixed sleep.
    let releaseStaleDiff;
    const staleDiffGate = new Promise((resolve) => { releaseStaleDiff = resolve; });
    await page.route('**/api/reviews/diff', async (route) => {
      const url = new URL(route.request().url());
      const base = url.searchParams.get('base') || '';
      if (base === 'abcdef1') {
        await staleDiffGate;
        return json(route, 200, { files: [diffFile('base.js', 'const stale = true;')] });
      }
      if (base === '--staged') {
        return json(route, 200, { files: [diffFile('staged.js', 'const staged = true;')] });
      }
      return json(route, 200, { files: [diffFile('initial.js', 'const initial = true;')] });
    });

    await page.evaluate((project) => window.CR.openReview('session-a', project), PROJECT);
    await expect(page.locator('.cr-diff-file-path')).toContainText('initial.js');

    await page.locator('.cr-base-select').selectOption('abcdef1');
    await page.locator('.cr-base-select').selectOption('--staged');

    await expect(page.locator('.cr-base-select')).toHaveValue('--staged');
    await expect(page.locator('.cr-diff-file-path')).toContainText('staged.js');

    // Now let the stale 'abcdef1' response resolve — it must not clobber the
    // already-rendered, fresher '--staged' diff.
    releaseStaleDiff();
    await expect(page.locator('.cr-diff-file-path')).toContainText('staged.js');
    await expect(page.locator('.cr-diff-file-path')).not.toContainText('base.js');
  });

  test('project picker makes folder versus worktree targets explicit', async ({ page }) => {
    await page.evaluate(() => {
      if (!window._ctmState.tabOrder.includes('codereview')) window._ctmState.tabOrder.push('codereview');
      window.activateTab('codereview');
      window.CR.showProjectList();
    });

    await expect(page.locator('.cr-project-chooser-copy h2')).toHaveText('Choose code or a document to review');
    await expect(page.locator('.cr-project-card')).toHaveCount(2);
    const mainCard = page.locator('.cr-project-card[data-project-path="/Users/example-tester/ws/project"]');
    const worktreeCard = page.locator('.cr-project-card[data-project-path="/Users/example-tester/ws/project/.claude/worktrees/ux/ctm"]');
    await expect(mainCard).toContainText('Main checkout');
    await expect(worktreeCard).toContainText('Claude worktree');
    await expect(worktreeCard).toContainText('ux');

    await page.locator('.cr-project-filter', { hasText: 'Worktrees' }).click();
    await expect(page.locator('.cr-project-card')).toHaveCount(1);
    await expect(page.locator('.cr-project-card')).toContainText('ctm');

    await page.locator('.cr-project-search input').fill('old UX');
    await expect(page.locator('.cr-project-card')).toHaveCount(1);

    await page.locator('.cr-project-card').click();
    await expect(page.locator('#cr-header .cr-review-target')).toContainText('Target');
    await expect(page.locator('#cr-header .cr-review-target')).toContainText('Claude worktree');
    await expect(page.locator('#cr-header .cr-compare-label')).toHaveText('Compare:');
    await expect(page.locator('.cr-diff-file-path')).toContainText('initial.js');
  });

  test('project picker handles file-change events without immediate full rescans', async ({ page }) => {
    await page.unroute('**/api/reviews**');
    let trackedProjectCalls = 0;
    await page.route('**/api/reviews**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === '/api/reviews/tracked-projects') {
        trackedProjectCalls++;
        return json(route, 200, {
          projects: [{
            path: '/Users/example-tester/ws/project',
            name: 'tools',
            branch: 'main',
            fileCount: 1,
            files: [{ path: 'server.js', additions: 1, deletions: 0 }],
            sessions: [{
              id: 'main-session',
              label: 'Review main checkout',
              modifiedAt: new Date().toISOString(),
              active: false,
            }],
          }],
          scan: { running: false, builtAt: Date.now(), ageMs: 0 },
        });
      }
      return json(route, 404, { error: `Unhandled review route ${req.method()} ${url.pathname}` });
    });

    await page.evaluate(() => {
      if (!window._ctmState.tabOrder.includes('codereview')) window._ctmState.tabOrder.push('codereview');
      window.activateTab('codereview');
      window.CR.showProjectList();
    });
    await expect(page.locator('.cr-project-card')).toHaveCount(1);
    await expect.poll(() => trackedProjectCalls).toBe(1);

    await page.evaluate(() => {
      window.CR.handleFilesChanged({
        type: 'files-changed',
        project: '/Users/example-tester/ws/project',
        fileCount: 3,
        files: ['server.js', 'api-reviews.js', 'public/js/reviews.js'],
      });
    });

    await expect(page.locator('.cr-pc-files')).toContainText('3 files');
    // handleFilesChanged only schedules a rescan via scheduleProjectChooserRefresh(1800)
    // (public/js/reviews.js) — it never calls it synchronously or on a near-term
    // microtask, so one flushed macrotask tick is enough to prove no immediate rescan.
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(trackedProjectCalls).toBe(1);
  });

  test('project picker preserves cached targets and identifies stale metadata', async ({ page }) => {
    await page.unroute('**/api/reviews**');
    let trackedProjectCalls = 0;
    await page.route('**/api/reviews**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === '/api/reviews/tracked-projects') {
        trackedProjectCalls++;
        return json(route, 200, {
          projects: [{
            path: '/Users/example-tester/ws/project',
            name: 'tools',
            branch: 'main',
            fileCount: 2,
            files: [
              { path: 'server.js', additions: 1, deletions: 0 },
              { path: 'public/js/reviews.js', additions: 1, deletions: 0 },
            ],
            sessions: [{
              id: 'main-session',
              label: 'Review main checkout',
              modifiedAt: new Date().toISOString(),
              active: false,
            }],
          }],
          stale: true,
          scan: { running: false, stale: true },
        });
      }
      return json(route, 404, { error: `Unhandled review route ${req.method()} ${url.pathname}` });
    });

    await page.evaluate(() => {
      if (!window._ctmState.tabOrder.includes('codereview')) window._ctmState.tabOrder.push('codereview');
      window.activateTab('codereview');
      window.CR.showProjectList();
    });

    await expect(page.locator('.cr-project-card')).toHaveCount(1);
    await expect(page.locator('.cr-project-scan-status.stale'))
      .toHaveText('Session titles unavailable');
    await expect.poll(() => trackedProjectCalls).toBeGreaterThan(0);
  });

  test('sanitizes legacy malicious comment severities before rendering', async ({ page }) => {
    await page.evaluate((project) => window.CR.openReview('session-b', project), PROJECT);
    await expect(page.locator('.cr-diff-file-path')).toContainText('initial.js');

    await page.evaluate(() => {
      window.__reviewSeverityPwned = false;
      window.crState.comments.push({
        id: 7,
        review_id: 42,
        file_path: 'staged.js',
        line_start: 1,
        line_end: 1,
        side: 'new',
        body: '<b>escaped body</b>',
        severity: 'issue"><img src=x onerror="window.__reviewSeverityPwned=true">',
        status: 'open',
        ai_generated: 0,
      });
    });

    await page.locator('.cr-base-select').selectOption('--staged');
    // The comment now renders in TWO places by design: inline in the diff
    // (public/js/reviews.js:2499, renderCommentCards) and in the comments rail
    // (public/js/review-comments-rail.js:51, _rowHtml) — both must independently
    // escape the malicious severity string.
    const severityEls = page.locator('.cr-comment-severity');
    await expect(severityEls).toHaveCount(2);
    await expect(severityEls).toHaveText(['comment', 'comment']);
    const severityCount = await severityEls.count();
    for (let i = 0; i < severityCount; i++) {
      const outerHtml = await severityEls.nth(i).evaluate(el => el.outerHTML);
      expect(outerHtml).not.toContain('onerror');
    }
    // Only the inline card renders `.cr-comment-body` (reviews.js:2504); the rail's
    // body element is `.cr-rail-comment-body`, a different class — so this stays a
    // single-element locator, not a strict-mode violation.
    await expect(page.locator('.cr-comment-body')).toHaveText('<b>escaped body</b>');
    await expect(page.locator('#cr-footer .cr-footer-submit')).toHaveCount(0); // One Send, in the header
    expect(await page.evaluate(() => window.__reviewSeverityPwned)).toBe(false);
  });

  test('opens document reviews with rendered source split views and block comments', async ({ page }) => {
    await page.evaluate((doc) => window.CR.openDocumentReview(doc, 7), DOC);

    await expect(page.locator('.cr-doc-header-name')).toHaveText('guide.md');
    await expect(page.locator('#cr-header a.cr-doc-open-link')).toHaveAttribute('target', '_blank');
    await expect(page.locator('#cr-header a.cr-doc-open-link')).toHaveText('Open raw \u2197');
    await expect(page.locator('#cr-header a.cr-doc-open-link')).toHaveAttribute('href', /\/api\/reviews\/file-/);
    // The doc rail now lists the project's real documents from GET /api/reviews/documents
    // (public/js/reviews.js:1576 renderDocTree / lib/review-documents-api.js) instead of
    // the current document's heading outline. The tree starts with its directories
    // collapsed (public/js/review-tree.js:243-246 — the initial `ui.expanded` set comes
    // from `expandHintPaths`/diff `changed` keys, neither of which renderDocTree supplies),
    // so "docs" must be expanded before "guide.md" is visible.
    await expect(page.locator('#cr-file-tree')).toContainText('docs');
    await page.locator('#cr-file-tree [data-tree-path="docs"]').click();
    await expect(page.locator('#cr-file-tree')).toContainText('guide.md');
    await expect(page.locator('.cr-doc-markdown h1')).toContainText('Reviewable Guide');
    await expect(page.locator('.cr-doc-block.active')).toContainText('This document guides release reviewers.');

    await page.locator('#cr-header .cr-doc-view-btn', { hasText: 'Source' }).click();
    await expect(page.locator('.cr-doc-source-table')).toContainText('## Audience');
    await expect(page.locator('.cr-doc-source-table')).toContainText('This document guides release reviewers.');

    await page.locator('#cr-header .cr-doc-view-btn', { hasText: 'Rendered' }).click();
    await page.locator('.cr-doc-block[data-block-id="audience-copy"] .cr-doc-comment-btn').click({ force: true });
    await page.locator('#cr-doc-comment-input').fill('Clarify the reviewer audience.');
    await page.locator('.cr-new-comment .cr-btn.primary').click();

    await expect(page.locator('.cr-comment-body')).toHaveText('Clarify the reviewer audience.');
    await expect(page.locator('#cr-footer')).toContainText('1 comment');

    await page.locator('#cr-header .cr-doc-view-btn', { hasText: 'Split' }).click();
    await expect(page.locator('.cr-doc-rendered-pane')).toContainText('Reviewable Guide');
    await expect(page.locator('.cr-doc-source-pane')).toContainText('- Check doc review notes');
  });

  test('opens document review hash links on page load', async ({ page }) => {
    await page.goto('about:blank'); // beforeEach loaded CTM; force a genuinely fresh load so the deep link hits the script-order race
    // Hold review-pane.js behind an explicit deferred, released the moment the parser reaches its
    // <script src> (public/index.html:39280) — a fixture delay becomes a deferred released by
    // a real event, not a 200 ms window. The panel script is therefore still in flight while the
    // document is parsed, and DOMContentLoaded (the load barrier both this navigation and the deep
    // link's own _afterScriptsDelay wait on) cannot fire before the release, so the hold is
    // script-ordered rather than a sleep the test hopes is long enough.
    let releaseReviewPane = null;
    const reviewPaneHeld = new Promise((resolve) => { releaseReviewPane = resolve; });
    await page.route('**/js/review-pane.js*', async (route) => { await reviewPaneHeld; await route.continue(); });
    const url = `${getBaseURL()}/index.html#review&type=doc&path=${encodeURIComponent(DOC)}&line=7`;
    // Arm the request wait BEFORE starting the navigation: the intercepted request is emitted while
    // it is being held, so a wait registered afterwards would miss it.
    const reviewPaneRequested = page.waitForRequest('**/js/review-pane.js*');
    const navigation = page.goto(url, { waitUntil: 'domcontentloaded' });
    await reviewPaneRequested;
    releaseReviewPane();
    await navigation;
    await page.waitForFunction(() => {
      return window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1;
    });

    await expect(page.locator('#codereview-panel')).toHaveClass(/active/);
    await expect(page.locator('.cr-doc-header-name')).toHaveText('guide.md');
    await expect(page.locator('.cr-doc-block.active')).toContainText('This document guides release reviewers.');
  });

  test('opens relative document review hash links with session cwd', async ({ page }) => {
    const url = `${getBaseURL()}/index.html#review&type=doc&path=${encodeURIComponent('docs/guide.md')}&cwd=${encodeURIComponent(PROJECT)}&line=7&session=ctm-doc-link`;
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      return window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1;
    });

    await expect(page.locator('#codereview-panel')).toHaveClass(/active/);
    await expect(page.locator('.cr-doc-header-name')).toHaveText('guide.md');
    await expect(page.locator('.cr-doc-block.active')).toContainText('This document guides release reviewers.');
    await expect.poll(() => page.evaluate(() => location.hash)).toContain(encodeURIComponent(DOC));
  });

  test('missing document review hash returns to the linked session route', async ({ page }) => {
    const sessionId = 'missing-doc-session';
    await page.evaluate(({ sessionId, project }) => {
      const host = document.createElement('div');
      host.id = 'missing-doc-session-container';
      host.className = 'session-container';
      document.body.appendChild(host);
      window._ctmState.sessions.set(sessionId, {
        container: host,
        meta: { cwd: project, label: 'missing doc source', type: 'codex' },
        needsTerminal: false,
      });
      if (!window._ctmState.tabOrder.includes(sessionId)) window._ctmState.tabOrder.push(sessionId);
      window.activateTab(sessionId);
    }, { sessionId, project: PROJECT });

    await page.evaluate(({ sessionId, project }) => {
      window.location.hash = '#review&type=doc&path=missing.md&cwd='
        + encodeURIComponent(project)
        + '&line=1&session='
        + encodeURIComponent(sessionId);
    }, { sessionId, project: PROJECT });

    await expect.poll(() => page.evaluate(() => location.hash)).toBe('#session=' + sessionId);
    await expect.poll(() => page.evaluate(() => window._ctmState.activeTab)).toBe(sessionId);
    await expect(page.locator('#codereview-panel')).not.toHaveClass(/active/);
  });

  test('opens rendered document references from transcript text', async ({ page }) => {
    await page.evaluate((project) => {
      window._ctmState.sessions.set('doc-link-session', {
        meta: { cwd: project, label: 'doc links' },
      });
      const host = document.createElement('div');
      host.id = 'doc-link-fixture';
      host.textContent = 'Wrote docs/guide.md:7 for the review pass.';
      document.body.appendChild(host);
      window.CTMDocLinks.linkifyElement(host, window.CTMDocLinks.contextForSession('doc-link-session'));
    }, PROJECT);

    const link = page.locator('#doc-link-fixture .ctm-doc-review-link');
    await expect(link).toHaveText('docs/guide.md:7');
    await link.click();

    await expect(page.locator('#codereview-panel')).toHaveClass(/active/);
    await expect(page.locator('.cr-doc-header-name')).toHaveText('guide.md');
    await expect(page.locator('.cr-doc-block.active')).toContainText('This document guides release reviewers.');
    await expect.poll(() => page.evaluate(() => location.hash)).toContain(encodeURIComponent(DOC));
  });
});

const SID = 'ctm-review-v4';

// A v4 turn record whose
// prompt carries image_refs must paint a real thumbnail <img> in both surfaces. The ref is exactly
// what lib/session-image-refs.js emits and the URL is the /api/images/file/<sha256>.<ext> route.
const IMAGE_REF = {
  kind: 'image', label: '[Image #1]', filename: 'abc.png',
  url: '/api/images/file/abc.png', mediaType: 'image/png',
};
// A valid 1x1 PNG: the browser only reports naturalWidth > 0 for bytes it can actually decode.
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

function turnMessages(from, to) {
  const out = [];
  for (let n = from; n < to; n += 1) {
    out.push({ role: 'user', text: `Prompt number ${n}`, id: `p${n}` });
    out.push({ role: 'assistant', text: `Answer number ${n} first`, id: `a${n}` });
    out.push({ role: 'assistant', text: `Answer number ${n} second`, id: `b${n}` });
  }
  return out;
}

async function openReview(page, handler) {
  const urls = [];
  await page.route('**/api/session/messages**', async (route) => {
    const url = new URL(route.request().url());
    urls.push(url);
    const body = handler(url);
    return route.fulfill({ status: body.__status || 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.evaluate((sid) => {
    allRecentSessions = [{
      sessionId: sid, provisionalId: sid, agentSessionId: 'agent-' + sid, agentSessionIds: ['agent-' + sid],
      agent: 'claude', cwd: '/Users/example-tester/ws/p', project: '/Users/example-tester/ws/p', projectEntry: 'p',
      firstMessage: 'Prompt number 0', title: 'v4 review', aiTitle: 'v4 review', userMsgCount: 6,
      fileSize: 1024, modifiedAt: new Date().toISOString(), timestamp: new Date().toISOString(),
    }];
    window.openSessionReview(sid);
  }, SID);
  return urls;
}

// Conversation-view turn-addressed history: the session Review page (#review=<id>) reads
// contract-v4 pages and renders them through the SAME MR.buildTurns / MR.createConversationTurn as
// the Conversation tab.
test.describe('Review page on contract v4', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('loads the tail page, then older turns by cursor to the beginning, never re-rendering a turn', async ({ page }) => {
    const tail = buildConversationV4Page(turnMessages(3, 6), { hasOlder: true, olderTurns: 3, firstOrdinal: 3, olderCursor: 'cursor-3' });
    const head = buildConversationV4Page(turnMessages(0, 3), { hasOlder: false });
    const urls = await openReview(page, (url) => (url.searchParams.get('before') === 'cursor-3' ? head : tail));

    // The load-older bar sits at the top of the scroller and auto-loads when it scrolls into view,
    // so the walk to the beginning needs no click.
    await expect(page.locator('#review-messages .prompt-turn')).toHaveCount(6);
    const first = urls[0];
    expect(first.searchParams.get('conversationContract')).toBe('4');
    expect(first.searchParams.get('limitTurns')).toBe('12');
    expect(first.searchParams.get('outline')).toBe('1');
    expect(first.searchParams.has('offset')).toBe(false);
    expect(urls[1].searchParams.get('before')).toBe('cursor-3');
    expect(urls.length).toBe(2);
    await expect(page.locator('#review-messages .review-load-older')).toBeHidden();
    const prompts = await page.locator('#review-messages .prompt-turn .prompt-turn-prompt .msg-text').allTextContents();
    expect(prompts.map(t => t.trim())).toEqual([0, 1, 2, 3, 4, 5].map(n => `Prompt number ${n}`));
    // two consecutive assistant rows are ONE answer card (the fold), badges never count replies
    await expect(page.locator('#review-messages .prompt-turn').first().locator('.prompt-turn-response .review-msg')).toHaveCount(1);
    await expect(page.locator('#review-messages .prompt-turn').first().locator('.prompt-turn-response')).toContainText('Answer number 0 first');
  });

  test('renders compaction dividers, promptless context headers and expands an elided turn by entries=', async ({ page }) => {
    const base = buildConversationV4Page(turnMessages(0, 2), { hasOlder: false });
    const stamp = 1765000100000;
    const compaction = {
      turnId: 'turn-compact', ordinal: 2, kind: 'compaction', firstPositionKey: '000900', cursor: '000900|turn-compact|2',
      startedAtMs: stamp, endedAtMs: stamp, rowCount: 2, byteCount: 20,
      prompt: { stableKey: 'cp', text: '/compact', createdAtMs: stamp, provenance: 'human' },
      entries: [{ kind: 'assistant_context_summary', stableKey: 'cs', text: 'The compaction summary', createdAtMs: stamp + 1 }],
    };
    const promptless = {
      turnId: 'turn-ctx', ordinal: 3, kind: 'human', firstPositionKey: '000950', cursor: '000950|turn-ctx|2',
      startedAtMs: stamp + 10, endedAtMs: stamp + 10, rowCount: 1, byteCount: 10,
      entries: [{ kind: 'context_note', stableKey: 'cn', provenance: 'task_notification', text: 'a task finished', createdAtMs: stamp + 10 }],
    };
    const elided = {
      turnId: 'turn-big', ordinal: 4, kind: 'human', firstPositionKey: '000990', cursor: '000990|turn-big|2',
      startedAtMs: stamp + 20, endedAtMs: stamp + 30, rowCount: 9, byteCount: 900,
      prompt: { stableKey: 'pb', text: 'A very large turn', createdAtMs: stamp + 20, provenance: 'human' },
      entries: [{ kind: 'answer', stableKeys: ['last'], text: 'The last answer', createdAtMs: stamp + 30, final: true, hiddenReasoningCount: 0 }],
      elided: { count: 3, bytes: 500, entriesCursor: 'turn-big|000991' },
    };
    base.turns.push(compaction, promptless, elided);
    base.turnCount = base.turns.length;
    const urls = await openReview(page, (url) => {
      if (url.searchParams.get('entries')) {
        return { contractVersion: 4, entries: [
          { kind: 'answer', stableKeys: ['e1'], text: 'Elided middle answer', createdAtMs: stamp + 21, final: false, hiddenReasoningCount: 0 },
        ] };
      }
      return base;
    });

    await expect(page.locator('#review-messages .conversation-compaction')).toHaveCount(1);
    await expect(page.locator('#review-messages .conversation-compaction-divider')).toContainText('Context compacted');
    await expect(page.locator('#review-messages .conversation-compaction-summary summary')).toHaveText('Summary');
    await expect(page.locator('#review-messages .prompt-turn-context-header')).toHaveText(/^Context · .* · #3$/);
    const row = page.locator('#review-messages .conversation-elided-row');
    await expect(row).toHaveText('Show 3 more entries');
    await page.locator('#review-messages [data-turn-id="turn-big"] .prompt-turn-header').click();
    await row.click();
    await expect(page.locator('#review-messages')).toContainText('Elided middle answer');
    await expect(row).toHaveCount(0);
    expect(urls.some(u => u.searchParams.get('entries') === 'turn-big|000991')).toBe(true);
    // the merged turn keeps the last answer after the elided middle
    // Poll the rendered body and keep the last observation so a timeout names the mechanism (hidden / empty / unfilled).
    let lastBody = null;
    await expect.poll(async () => {
      lastBody = await page.evaluate(() => {
        const el = document.querySelector('#review-messages [data-turn-id="turn-big"] .prompt-turn-response');
        if (!el) return { innerText: '', textContent: '', hidden: ['<missing .prompt-turn-response>'] };
        const hidden = [];
        for (const d of el.querySelectorAll('*')) {
          const cs = getComputedStyle(d);
          if (d.hidden || d.hasAttribute('hidden') || cs.display === 'none' || cs.visibility === 'hidden') {
            hidden.push(`${d.tagName.toLowerCase()}.${String(d.className || '').trim().replace(/\s+/g, '.')}`);
          }
        }
        return { innerText: el.innerText, textContent: el.textContent || '', hidden };
      });
      return lastBody.innerText.includes('Elided middle answer') && lastBody.innerText.includes('The last answer');
    }, {
      message: () => `merged turn-big response body never rendered both answers; last observation: ${JSON.stringify({
        textContent: lastBody && lastBody.textContent.slice(0, 300),
        hidden: lastBody && lastBody.hidden,
      })}`,
    }).toBe(true);
    const bodyText = lastBody.innerText;
    expect(bodyText.indexOf('Elided middle answer')).toBeLessThan(bodyText.indexOf('The last answer'));
  });

  test('a range-invalidated older cursor restarts from the tail instead of failing', async ({ page }) => {
    const tail = buildConversationV4Page(turnMessages(3, 6), { hasOlder: true, olderTurns: 3, firstOrdinal: 3, olderCursor: 'stale-cursor' });
    let staleAnswered = false;
    const urls = await openReview(page, (url) => {
      if (url.searchParams.get('before') === 'stale-cursor') {
        staleAnswered = true;
        return { __status: 409, contractVersion: 4, status: 'range-invalidated', generation: '3', reprimeAround: 3 };
      }
      return tail;
    });
    await expect.poll(() => staleAnswered).toBe(true);
    await expect.poll(() => urls.filter(u => !u.searchParams.has('before')).length).toBeGreaterThan(1);
    await expect(page.locator('#review-messages .prompt-turn')).toHaveCount(3);
  });

  test('Review features on v4 cards: one-click expand, prompt nav, search highlight, copy, truncate keeps turns folded', async ({ page }) => {
    const tail = buildConversationV4Page(turnMessages(0, 3), { hasOlder: false });
    await openReview(page, () => tail);
    const turns = page.locator('#review-messages .prompt-turn');
    await expect(turns).toHaveCount(3);

    // ONE click toggles once (no second Review-only handler)
    await turns.first().locator('.prompt-turn-header').click();
    await expect(turns.first()).toHaveClass(/expanded/);
    await turns.first().locator('.prompt-turn-header').click();
    await expect(turns.first()).not.toHaveClass(/expanded/);

    // prompt navigation lists the loaded prompts
    await expect(page.locator('#review-prompt-nav .prompt-nav-badge')).toHaveText('3 prompts');
    await page.locator('#review-prompt-nav .prompt-nav-btn').last().click();
    await expect(page.locator('#review-prompt-nav .prompt-nav-badge')).toHaveText(/\d\/3/);

    // search highlights matches inside the cards
    await page.evaluate(() => openReviewSearch());
    await page.locator('#review-search-input').fill('Answer number 1');
    await expect(page.locator('#review-messages .review-search-highlight').first()).toBeVisible();

    // copy button on an answer card copies its markdown
    await page.evaluate(() => {
      window.__copied = null;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (v) => { window.__copied = v; } } });
    });
    await turns.first().locator('.prompt-turn-header').click();
    await turns.first().locator('.prompt-turn-response .msg-copy-btn').first().click();
    await expect.poll(() => page.evaluate(() => window.__copied)).toContain('Answer number 0');

    // truncate mode: a header click picks the cut point and does NOT fold the turn
    await page.evaluate(() => { _truncateState = { sessionId: 'x', project: 'p', cutMsgIdx: null, stableKey: '' }; document.getElementById('review-messages').classList.add('truncate-mode'); });
    const before = await turns.nth(1).getAttribute('class');
    await turns.nth(1).locator('.prompt-turn-header').click();
    expect(await turns.nth(1).getAttribute('class')).toBe(before);
    await page.evaluate(() => selectTruncatePoint(document.querySelectorAll('#review-messages .prompt-turn-header')[1]));
    await expect(page.locator('#review-messages .truncate-remove')).toHaveCount(2);
    expect(await page.evaluate(() => _truncateState.stableKey)).toBe('p1');
  });

  test('a v4 prompt with image_refs paints a decoded thumbnail in the Review card', async ({ page }) => {
    await page.route('**/api/images/file/abc.png', async (route) => {
      return route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from(TINY_PNG_BASE64, 'base64') });
    });
    const body = buildConversationV4Page([
      { role: 'user', id: 'image-p0', text: 'here is the shot' },
      { role: 'assistant', id: 'image-a0', text: 'Thanks for the picture' },
    ], { hasOlder: false });
    // The shared v4 mock emits the four-field prompt; attach the server's image_refs here.
    body.turns.find((turn) => turn.prompt && turn.prompt.stableKey === 'image-p0').prompt.image_refs = [IMAGE_REF];
    await openReview(page, () => body);

    const image = page.locator('#review-messages .prompt-turn-prompt img[src*="/api/images/file/abc.png"]');
    await expect(image).toBeVisible();
    await expect.poll(() => image.evaluate((el) => el.naturalWidth)).toBeGreaterThan(0);
  });
});

// Untracked files render as new-file diffs mixed into the working-tree-family scopes.
// Route mocks mirror the server shapes: /diff gains `untracked`, base-info `counts`
// gains `untracked`. All route delays are 0.
test.describe('Review tab untracked rows', () => {
  function baseInfo(counts, mainBranch = 'main', kind = 'feature') {
    return {
      defaultBase: '',
      kind,
      mainBranch,
      mergeBase: 'abc1234',
      counts: Object.assign({ 'vs-main': 0, uncommitted: 0, working: 0, staged: 0, untracked: 0 }, counts),
    };
  }

  // One stateful mock for every route an untracked-row test touches. `state` is mutable
  // so a test can flip the fixture mid-flight; `calls` logs comment POST bodies.
  async function mockUntrackedReviews(page, state) {
    const s = Object.assign({
      baseInfo: baseInfo({ working: 4, uncommitted: 4, staged: 0, untracked: 2 }),
      diff: () => ({ files: [diffFile('tracked.js', 'const tracked = true;')], untracked: null }),
      source: null,
    }, state);
    const calls = { comments: [], source: [] };
    await page.route('**/api/reviews**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const pathname = url.pathname;
      const method = req.method();
      if (pathname === '/api/reviews/tracked-projects') return json(route, 200, { projects: [] });
      if (pathname === '/api/reviews/base-info') return json(route, 200, s.baseInfo);
      if (pathname === '/api/reviews/branch') return json(route, 200, { branch: 'feature-x' });
      if (pathname === '/api/reviews/commits') return json(route, 200, { commits: [] });
      if (pathname === '/api/reviews/commit-log') return json(route, 200, { commits: [] });
      if (pathname === '/api/reviews/tree') return json(route, 200, { ref: 'HEAD', entries: [], untracked: [], changed: {}, total: 0, truncated: false, blobs: {} });
      if (pathname === '/api/reviews/diff') return json(route, 200, s.diff());
      if (pathname === '/api/reviews' && method === 'POST') return json(route, 201, { id: 42 });
      if (/^\/api\/reviews\/\d+$/.test(pathname) && method === 'PUT') return json(route, 200, { ok: true });
      if (/^\/api\/reviews\/\d+\/comments$/.test(pathname) && method === 'POST') {
        calls.comments.push(req.postDataJSON());
        return json(route, 201, { id: 500 + calls.comments.length });
      }
      if (pathname === '/api/reviews/source' && method === 'GET') {
        calls.source.push(url);
        const body = s.source ? s.source(url) : null;
        return body ? json(route, 200, body) : json(route, 404, { error: `no source mock for ${url}` });
      }
      return json(route, 404, { error: `Unhandled review route ${method} ${pathname}` });
    });
    return { calls };
  }

  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('scope labels show tracked + new counts; staged never gains the new suffix', async ({ page }) => {
    await mockUntrackedReviews(page, {
      baseInfo: baseInfo({ working: 4, uncommitted: 4, staged: 0, untracked: 2 }),
    });
    await page.evaluate((project) => window.CR.openReview('session-a', project), PROJECT);

    const options = page.locator('.cr-base-select option');
    await expect(options.filter({ hasText: 'Working tree (unstaged)' })).toHaveText('Working tree (unstaged) (4 + 2 new)');
    await expect(options.filter({ hasText: 'All uncommitted' })).toHaveText('All uncommitted (4 + 2 new)');
    await expect(options.filter({ hasText: 'Staged changes' })).toHaveText('Staged changes (0)');
  });

  test('with only untracked files the working-tree option reads "(2 new)"', async ({ page }) => {
    await mockUntrackedReviews(page, {
      baseInfo: baseInfo({ working: 0, uncommitted: 0, staged: 0, untracked: 2 }),
    });
    await page.evaluate((project) => window.CR.openReview('session-a', project), PROJECT);

    await expect(page.locator('.cr-base-select option', { hasText: 'Working tree (unstaged)' })).toHaveText('Working tree (unstaged) (2 new)');
    await expect(page.locator('.cr-base-select option', { hasText: 'Staged changes' })).toHaveText('Staged changes (0)');
  });

  test('only-untracked counts land on a working-tree scope, not the no-changes state', async ({ page }) => {
    await mockUntrackedReviews(page, {
      baseInfo: baseInfo({ working: 0, uncommitted: 0, staged: 0, untracked: 2 }),
      diff: () => ({
        files: [untrackedFile('brand-new.js', 'const brandNew = true;')],
        untracked: { total: 2, shown: 1, omitted: 1, vanished: 0, shadowed: 0 },
      }),
    });
    await page.evaluate((project) => window.CR.openReview('session-a', project), PROJECT);

    // Not the no-changes dead-end: the untracked row renders.
    await expect(page.locator('.cr-no-changes-text')).toHaveCount(0);
    await expect(page.locator('.cr-diff-file-path')).toContainText('brand-new.js');
    // The picked base is a working-tree-family scope ('' or '--uncommitted'/'--vs-main'), never '--staged'.
    const selected = await page.locator('.cr-base-select').inputValue();
    expect(['', '--uncommitted', '--vs-main']).toContain(selected);
    expect(selected).not.toBe('--staged');
  });

  test('an untracked row gets exactly one "new" badge in its own header', async ({ page }) => {
    await mockUntrackedReviews(page, {
      diff: () => ({
        files: [
          diffFile('tracked.js', 'const tracked = true;'),
          untrackedFile('brand-new.js', 'const brandNew = true;'),
        ],
        untracked: { total: 1, shown: 1, omitted: 0, vanished: 0, shadowed: 0 },
      }),
    });
    await page.evaluate((project) => window.CR.openReview('session-a', project), PROJECT);

    await expect(page.locator('.cr-file-badge.new')).toHaveCount(1);
    await expect(page.locator('.cr-file-badge.new')).toHaveText('new');
    const section = page.locator('.cr-diff-file-section[data-file-path="brand-new.js"]');
    await expect(section).toContainText('brand-new.js');
    await expect(section.locator('.cr-file-badge.new')).toHaveText('new');
    await expect(page.locator('.cr-diff-file-section[data-file-path="tracked.js"] .cr-file-badge.new')).toHaveCount(0);
  });

  test('a too-large untracked row shows its size and opens the File pane', async ({ page }) => {
    await mockUntrackedReviews(page, {
      diff: () => ({
        files: [
          diffFile('tracked.js', 'const tracked = true;'),
          untrackedFile('big-generated.txt', '', 'too-large'),
        ],
        untracked: { total: 1, shown: 1, omitted: 0, vanished: 0, shadowed: 0 },
      }),
      source: () => ({
        exists: true,
        sessionId: '',
        revision: { kind: 'worktree', ref: '', dirty: true },
        language: 'plaintext',
        path: `${PROJECT}/big-generated.txt`,
        relPath: 'big-generated.txt',
        project: PROJECT,
        requestProject: PROJECT,
        requestPath: `${PROJECT}/big-generated.txt`,
        lines: [{ num: 1, text: 'too large to diff' }],
        total: 1,
        truncated: false,
      }),
    });
    await page.evaluate((project) => window.CR.openReview('session-a', project), PROJECT);

    const section = page.locator('.cr-diff-file-section[data-file-path="big-generated.txt"]');
    await expect(section).toContainText('too large to show');
    await expect(section.locator('.cr-file-stats')).toContainText('300 KB');

    // "Open in File view" forces the File pane (forcePane 'file'), which renders the
    // read-only source view for that path — same selectors as the hub's File-pane tests.
    await section.locator('.cr-btn', { hasText: 'Open in File view' }).click();
    await expect(page.locator('#cr-diff-area .cr-src-gutter')).toHaveText('1');
    await expect(page.locator('#cr-diff-area .cr-src-code')).toContainText('too large to diff');
    await expect(page.locator('.cr-pane-toggle-btn', { hasText: 'File' })).toHaveClass(/active/);
  });

  test('an empty new file row says "Empty file"; a tracked rename-only row never does', async ({ page }) => {
    await mockUntrackedReviews(page, {
      diff: () => ({
        files: [
          untrackedFile('empty-note.md', '', 'empty'),
          // A tracked rename-only/mode-only change also has no hunks — it must keep its
          // (empty) diff table, not gain the "Empty file" label (review fix).
          Object.assign(diffFile('renamed.js', 'const renamed = true;'), {
            isNew: false, isRenamed: true, oldPath: 'renamed-old.js', hunks: [],
          }),
        ],
        untracked: { total: 1, shown: 1, omitted: 0, vanished: 0, shadowed: 0 },
      }),
    });
    await page.evaluate((project) => window.CR.openReview('session-a', project), PROJECT);

    const section = page.locator('.cr-diff-file-section[data-file-path="empty-note.md"]');
    await expect(section).toContainText('Empty file');
    await expect(section.locator('.cr-diff-empty')).toHaveText(/Empty file/);

    // The tracked rename-only row: no "Empty file" copy anywhere in its section.
    const renamed = page.locator('.cr-diff-file-section[data-file-path="renamed.js"]');
    await expect(renamed).toContainText('renamed.js');
    await expect(renamed).not.toContainText('Empty file');
    await expect(renamed.locator('.cr-diff-empty')).toHaveCount(0);
  });

  test('the footer notes omitted untracked files only when there are any', async ({ page }) => {
    await mockUntrackedReviews(page, {
      diff: () => ({
        files: [untrackedFile('brand-new.js', 'const brandNew = true;')],
        untracked: { total: 205, shown: 200, omitted: 5, vanished: 0, shadowed: 0 },
      }),
    });
    await page.evaluate((project) => window.CR.openReview('session-a', project), PROJECT);

    await expect(page.locator('.cr-diff-file-path')).toContainText('brand-new.js');
    await expect(page.locator('#cr-footer .cr-footer-summary')).toContainText('5 more untracked files not shown');

    // untracked: null (staged/commit scopes, or an older server) never prints the note.
    await page.unroute('**/api/reviews**');
    await mockUntrackedReviews(page, {
      diff: () => ({ files: [diffFile('tracked.js', 'const tracked = true;')], untracked: null }),
    });
    await page.locator('.cr-base-select').selectOption('--staged');
    await expect(page.locator('.cr-diff-file-path')).toContainText('tracked.js');
    await expect(page.locator('#cr-footer .cr-footer-summary')).not.toContainText('more untracked files not shown');
  });

  test('clicking a new-side line on an untracked row opens the comment form and posts side new', async ({ page }) => {
    const { calls } = await mockUntrackedReviews(page, {
      diff: () => ({
        files: [untrackedFile('brand-new.js', 'const brandNew = true;')],
        untracked: { total: 1, shown: 1, omitted: 0, vanished: 0, shadowed: 0 },
      }),
    });
    await page.evaluate((project) => window.CR.openReview('session-a', project), PROJECT);

    // The untracked row renders through the same .cr-diff-line table as tracked rows
    // (public/js/reviews.js _renderFileDiffUnified); its new-side line number cell is
    // the second .cr-line-num td. A mousedown+mouseup on it is a single-line select.
    const lineRow = page.locator('tr.cr-diff-line[data-file="brand-new.js"]').first();
    await expect(lineRow).toHaveCount(1);
    const newLineNum = lineRow.locator('td.cr-line-num').nth(1);
    await newLineNum.dispatchEvent('mousedown');
    await page.dispatchEvent('body', 'mouseup');

    await expect(page.locator('.cr-new-comment')).toBeVisible();
    await expect(page.locator('.cr-new-comment')).toContainText('Line 1');
    await page.locator('#cr-comment-input').fill('Check this new file line.');
    await page.locator('.cr-new-comment .cr-btn.primary').click();

    await expect.poll(() => calls.comments.length).toBe(1);
    expect(calls.comments[0].file_path).toBe('brand-new.js');
    expect(calls.comments[0].line_start).toBe(1);
    expect(calls.comments[0].line_end).toBe(1);
    expect(calls.comments[0].side).toBe('new');
  });
});

// The desktop labels the new-file share of a change count. `fileCount` already
// INCLUDES the untracked files, so a repo with only 2 new files reads "2 files (2 new)".
test.describe('Review change signals — new-file share', () => {
  async function mockHub(page, projects) {
    await page.route('**/api/reviews**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === '/api/reviews/tracked-projects') {
        return json(route, 200, {
          projects,
          scan: { running: false, builtAt: Date.now(), ageMs: 0 },
        });
      }
      return json(route, 404, { error: `Unhandled review route ${req.method()} ${url.pathname}` });
    });
  }

  async function openHub(page) {
    await page.evaluate(() => {
      if (!window._ctmState.tabOrder.includes('codereview')) window._ctmState.tabOrder.push('codereview');
      window.activateTab('codereview');
      window.CR.showProjectList();
    });
  }

  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('hub card shows "(u new)" only for cards with untracked files', async ({ page }) => {
    await mockHub(page, [
      { path: '/Users/example-tester/ws/three', name: 'three', branch: 'main', fileCount: 3, untracked: 2 },
      { path: '/Users/example-tester/ws/one', name: 'one', branch: 'main', fileCount: 1, untracked: 0 },
      { path: '/Users/example-tester/ws/clean', name: 'clean', branch: 'main', fileCount: 0, untracked: 0 },
    ]);
    await openHub(page);

    await expect(page.locator('.cr-project-card[data-project-path="/Users/example-tester/ws/three"] .cr-pc-files'))
      .toHaveText('3 files (2 new)');
    const one = page.locator('.cr-project-card[data-project-path="/Users/example-tester/ws/one"] .cr-pc-files');
    await expect(one).toHaveText('1 file');
    await expect(one).not.toContainText('new');
    await expect(page.locator('.cr-project-card[data-project-path="/Users/example-tester/ws/clean"] .cr-pc-clean'))
      .toHaveText('Clean');
  });

  test('handleFilesChanged patches the hub card with the untracked share in place', async ({ page }) => {
    await page.unroute('**/api/reviews**');
    let trackedProjectCalls = 0;
    await page.route('**/api/reviews**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === '/api/reviews/tracked-projects') {
        trackedProjectCalls++;
        return json(route, 200, {
          projects: [{ path: '/Users/example-tester/ws/project', name: 'tools', branch: 'main', fileCount: 1 }],
          scan: { running: false, builtAt: Date.now(), ageMs: 0 },
        });
      }
      return json(route, 404, { error: `Unhandled review route ${req.method()} ${url.pathname}` });
    });
    await openHub(page);
    await expect(page.locator('.cr-pc-files')).toHaveText('1 file');

    await page.evaluate(() => {
      window.CR.handleFilesChanged({
        type: 'files-changed',
        project: '/Users/example-tester/ws/project',
        fileCount: 3,
        untracked: 2,
        files: ['a.js', 'b.js', 'c.js'],
      });
    });
    await expect(page.locator('.cr-pc-files')).toHaveText('3 files (2 new)');
    // Patching a card is never a synchronous rescan (same contract as the diff-file-path test).
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(trackedProjectCalls).toBe(1);
  });

  test('session bar appends "(u new)" and omits it when untracked is absent', async ({ page }) => {
    const cwd = '/Users/example-tester/ws/session-repo';
    await page.evaluate((sessionCwd) => {
      const container = document.createElement('div');
      container.id = 'wp1-session-container';
      document.body.appendChild(container);
      window._ctmState.sessions.set('wp1-session', {
        id: 'wp1-session',
        cwd: sessionCwd,
        container,
        status: 'idle',
      });
    }, cwd);

    // renderSessionBar is driven directly with a stub session: driving a
    // real terminal container in this mock is impractical, and the bar reads only cwd/container.
    await page.evaluate((sessionCwd) => {
      window.CR.handleFilesChanged({ type: 'files-changed', project: sessionCwd, fileCount: 2, untracked: 2 });
    }, cwd);
    const text = page.locator('#wp1-session-container .cr-session-bar-text');
    await expect(text).toContainText('2 files');
    await expect(text).toContainText('(2 new)');

    // A later message with no untracked count must clear the suffix, not leave it stale.
    await page.evaluate((sessionCwd) => {
      window.CR.handleFilesChanged({ type: 'files-changed', project: sessionCwd, fileCount: 4 });
    }, cwd);
    await expect(page.locator('#wp1-session-container .cr-session-bar-text')).toContainText('4 files');
    await expect(page.locator('#wp1-session-container .cr-session-bar-text')).not.toContainText('new');
  });

  // --- Cross-box document review. The Review hub follows the EXISTING global
  // Computers filter (#active-sort), driven here through the real control: a box-selected filter
  // routes the hub's project list, the review a card opens and every document request to that box;
  // All/Local keep this hub's own list, with no machine on the wire. No live push for box projects.

  const BOX = 'm-box-a';
  const BOX_LABEL = 'Box A';
  const BOX_PROJECT = '/Users/example-tester/ws/box-a/repo';
  const BOX_DOC = 'docs/box.md';

  async function seedComputers(page) {
    await page.evaluate(() => {
      window.savePref = function () {};
      window.savePrefs = function () {};
      currentActiveComputerFilter = null;
      const now = Date.now();
      state.sessions.clear();
      state.tabOrder = [];
      [
        { id: 'rv-local-1', cwd: '/Users/example-tester/ws/alpha' },
        { id: 'rv-box-1', cwd: '/Users/example-tester/ws/box-a/repo', machine: 'm-box-a', machineName: 'Box A' },
        { id: 'rv-laptop-1', cwd: '/Users/example-tester/ws/beta', machine: 'm-laptop-a', machineName: 'Box-2' },
      ].forEach((r, i) => {
        state.tabOrder.push(r.id);
        const meta = { id: r.id, label: r.id, title: r.id, cmd: 'claude', cwd: r.cwd, createdAt: now - i, lastActivity: now - i };
        if (r.machine) { meta.machine = r.machine; meta.machineName = r.machineName; }
        state.sessions.set(r.id, { meta, linkedPrompts: [] });
      });
      state.activeTab = 'rv-local-1';
      currentActiveSort = 'by_activity';
      renderSessionList(true);
    });
  }

  // Records every review request and answers the three routes the Computer selection changes;
  // everything else falls through to this file's shared review mocks (route.fallback), so a
  // box-selected review opens exactly like a hub-local one.
  async function installComputerAwareReviewMocks(page) {
    await installReviewApiMocks(page);
    const seen = [];
    await page.route('**/api/reviews**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const machine = url.searchParams.get('machine');
      seen.push({ method: req.method(), pathname: url.pathname, machine });
      if (url.pathname === '/api/reviews/tracked-projects') {
        return machine
          ? json(route, 200, { projects: [{ path: BOX_PROJECT, name: 'box-a-repo', branch: 'box', fileCount: 1, files: [{ path: 'src/box.js', additions: 1, deletions: 0 }], sessions: [] }] })
          : json(route, 200, { projects: [{ path: PROJECT, name: 'hub-repo', branch: 'main', fileCount: 1, files: [{ path: 'src/hub.js', additions: 1, deletions: 0 }], sessions: [] }] });
      }
      if (url.pathname === '/api/reviews/documents') {
        return json(route, 200, { documents: [{ path: BOX_DOC, openComments: 0 }] });
      }
      if (url.pathname === '/api/reviews/document-review' && req.method() === 'POST') {
        const document = documentFixture(1, `${BOX_PROJECT}/${BOX_DOC}`);
        return json(route, 201, { id: 77, review: { id: 77, review_type: 'doc', project_path: PROJECT, artifact_path: document.path, artifact_hash: document.hash, comments: [] }, document });
      }
      return route.fallback();
    });
    return seen;
  }

  const machinesFor = (seen, pathname) => seen.filter((r) => r.pathname === pathname).map((r) => r.machine);
  const lastMachine = (seen, pathname) => machinesFor(seen, pathname).pop();
  const card = (project) => `.cr-project-card[data-project-path="${project}"]`;

  test('a box-selected Computers filter routes the hub list, the review and its documents to that box', async ({ page }) => {
    const seen = await installComputerAwareReviewMocks(page);
    await seedComputers(page);
    await openHub(page);

    // All computers: the hub's own list, and no review request names a machine.
    await expect(page.locator(card(PROJECT))).toBeVisible();
    expect(machinesFor(seen, '/api/reviews/tracked-projects').every((m) => m === null)).toBe(true);
    await expect(page.locator('#cr-header .cr-hub-tagline[data-machine]')).toHaveCount(0);

    // Choosing the box refetches the hub for it and names the computer in the header.
    await page.locator('#active-sort').selectOption(`computer:${BOX}`);
    await expect(page.locator(card(BOX_PROJECT))).toBeVisible();
    await expect(page.locator(card(PROJECT))).toHaveCount(0);
    expect(lastMachine(seen, '/api/reviews/tracked-projects')).toBe(BOX);
    await expect(page.locator(`#cr-header .cr-hub-tagline[data-machine="${BOX}"]`)).toContainText(BOX_LABEL);

    // The code review a hub card opens keeps the list's machine …
    await page.locator(card(BOX_PROJECT)).click();
    await expect(page.locator('.cr-diff-file-path')).toContainText('initial.js');
    expect(machinesFor(seen, '/api/reviews/diff').length).toBeGreaterThan(0);
    expect(machinesFor(seen, '/api/reviews/diff').every((m) => m === BOX)).toBe(true);

    // … and so does the document opened from that review's Docs pane (the doc tree's own
    // onSelect passes no machine — the rule inherits the open review's).
    await page.locator('#cr-header .cr-review-mode-btn', { hasText: 'Docs' }).click();
    await expect(page.locator('#cr-file-tree')).toContainText('docs');
    await page.locator('#cr-file-tree [data-tree-path="docs"]').click();
    await expect(page.locator(`#cr-file-tree [data-tree-path="${BOX_DOC}"]`)).toBeVisible();
    expect(machinesFor(seen, '/api/reviews/documents').length).toBeGreaterThan(0);
    expect(machinesFor(seen, '/api/reviews/documents').every((m) => m === BOX)).toBe(true);

    await page.locator(`#cr-file-tree [data-tree-path="${BOX_DOC}"]`).click();
    await expect(page.locator('.cr-doc-header-name')).toHaveText('box.md');
    expect(machinesFor(seen, '/api/reviews/document-review')).toEqual([BOX]);
  });

  test('back to All or Local, no review request carries machine and the hub list returns', async ({ page }) => {
    const seen = await installComputerAwareReviewMocks(page);
    await seedComputers(page);
    await openHub(page);

    await page.locator('#active-sort').selectOption(`computer:${BOX}`);
    await expect(page.locator(card(BOX_PROJECT))).toBeVisible();

    await page.locator('#active-sort').selectOption('computer:*');
    await expect(page.locator(card(PROJECT))).toBeVisible();
    expect(lastMachine(seen, '/api/reviews/tracked-projects')).toBe(null);
    await expect(page.locator('#cr-header .cr-hub-tagline[data-machine]')).toHaveCount(0);

    await page.locator('#active-sort').selectOption('computer:');
    await expect(page.locator(card(PROJECT))).toBeVisible();
    expect(lastMachine(seen, '/api/reviews/tracked-projects')).toBe(null);
    // Only the box selection ever put machine= on the wire.
    expect([...new Set(machinesFor(seen, '/api/reviews/tracked-projects'))]).toEqual([null, BOX]);
  });
});
