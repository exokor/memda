'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { createSession, getTerminalText, installRenderIsolation, openCTM } = require('../helpers/terminal-helpers');
const { getServerInfo } = require('../helpers/dev-server');

const DOC_REL = 'docs/review-link-smoke.md';

installRenderIsolation(test);

test.describe('Document review links', () => {
  const scratchCleanup = new Set();
  test.afterEach(() => {
    for (const cleanupPath of scratchCleanup) fs.rmSync(cleanupPath, { recursive: true, force: true });
    scratchCleanup.clear();
  });

  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('opens real git markdown references in Review', async ({ page }) => {
    const { dataDir } = getServerInfo();
    const repoRoot = path.join(dataDir, 'home', 'ws', 'doc-link-project');
    const docAbs = path.join(repoRoot, DOC_REL);
    fs.mkdirSync(path.dirname(docAbs), { recursive: true });
    try { execFileSync('git', ['init'], { cwd: repoRoot, stdio: 'ignore' }); } catch {}
    fs.writeFileSync(docAbs, [
      '# CTM Document Link Smoke',
      '',
      'This file is opened through the real document-review API.',
      '',
    ].join('\n'));

    await page.evaluate(({ repoRoot, docRel }) => {
      window._ctmState.sessions.set('real-doc-link-session', {
        meta: { cwd: repoRoot, label: 'real document link session' },
      });
      const host = document.createElement('div');
      host.id = 'real-doc-link-fixture';
      host.textContent = `Review ${docRel}:1 from the active session output.`;
      document.body.appendChild(host);
      window.CTMDocLinks.linkifyElement(host, window.CTMDocLinks.contextForSession('real-doc-link-session'));
    }, { repoRoot, docRel: DOC_REL });

    const ref = await page.evaluate((docRel) => window.CTMDocLinks.findReferences(`Review ${docRel}:1`), DOC_REL);
    expect(ref).toEqual([expect.objectContaining({ path: DOC_REL, line: 1 })]);

    await page.locator('#real-doc-link-fixture .ctm-doc-review-link').click();

    await expect(page.locator('#codereview-panel')).toHaveClass(/active/);
    await expect(page.locator('.cr-doc-header-name')).toHaveText('review-link-smoke.md');
    await expect(page.locator('.cr-doc-markdown').first()).toContainText('CTM Document Link Smoke');
    await expect.poll(() => page.evaluate(() => location.hash)).toContain(encodeURIComponent(docAbs));
  });

  test('opens unique bare markdown filenames through the session git project', async ({ page }) => {
    const { dataDir } = getServerInfo();
    const repoRoot = path.join(dataDir, 'home', 'ws', 'doc-bare-link-project');
    const docAbs = path.join(repoRoot, DOC_REL);
    fs.mkdirSync(path.dirname(docAbs), { recursive: true });
    try { execFileSync('git', ['init'], { cwd: repoRoot, stdio: 'ignore' }); } catch {}
    fs.writeFileSync(docAbs, [
      '# CTM Bare Document Link',
      '',
      'The agent mentioned only the basename, but Review found the unique project file.',
      '',
    ].join('\n'));

    await page.evaluate(({ repoRoot }) => {
      window._ctmState.sessions.set('bare-doc-link-session', {
        meta: { cwd: repoRoot, label: 'bare document link session' },
      });
      const host = document.createElement('div');
      host.id = 'bare-doc-link-fixture';
      host.textContent = 'Wrote review-link-smoke.md for this session.';
      document.body.appendChild(host);
      window.CTMDocLinks.linkifyElement(host, window.CTMDocLinks.contextForSession('bare-doc-link-session'));
    }, { repoRoot });

    const link = page.locator('#bare-doc-link-fixture .ctm-doc-review-link');
    await expect(link).toHaveText('review-link-smoke.md');
    await link.click();

    await expect(page.locator('#codereview-panel')).toHaveClass(/active/);
    await expect(page.locator('.cr-doc-header-name')).toHaveText('review-link-smoke.md');
    await expect(page.locator('.cr-doc-markdown').first()).toContainText('CTM Bare Document Link');
    await expect.poll(() => page.evaluate(() => location.hash)).toContain(encodeURIComponent(docAbs));
  });

  test('opens terminal markdown references with live session cwd outside git', async ({ page }) => {
    const { dataDir } = getServerInfo();
    const cwd = path.join(dataDir, 'home', 'ws', 'standalone-doc-session');
    const docAbs = path.join(cwd, 'sample-notes.md');
    const runner = path.join(cwd, 'emit-doc-link.js');
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(docAbs, [
      '# Sample Notes',
      '',
      'This tracker was created by a terminal session outside a git repository.',
      '',
    ].join('\n'));
    fs.writeFileSync(runner, [
      'console.log("Created the tracker here: sample-notes.md");',
      'setInterval(() => {}, 60000);',
      '',
    ].join('\n'));

    const sid = await createSession(page, process.execPath, [runner], { cwd, cols: 140, rows: 30 });
    // No inner deadline: expect.poll falls back to the config's expect.timeout (60 000,
    // tests/rendering/playwright.config.js), no shorter than the 10 s literal it replaces.
    await expect.poll(() => getTerminalText(page, sid))
      .toContain('Created the tracker here: sample-notes.md');

    const probe = await page.evaluate((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      const buf = s.term.buffer.active;
      const lines = [];
      for (let i = 0; i < buf.length; i += 1) {
        const line = buf.getLine(i);
        if (line) lines.push(line.translateToString(true));
      }
      const line = lines.find(value => value.includes('sample-notes.md')) || '';
      return {
        context: window.CTMDocLinks.contextForSession(sessionId),
        refs: window.CTMDocLinks.findReferences(line),
        line,
      };
    }, sid);
    expect(probe.context).toMatchObject({ sessionId: sid, cwd });
    expect(probe.refs).toEqual([expect.objectContaining({ path: 'sample-notes.md', line: 1 })]);

    await page.evaluate((sessionId) => {
      window.CTMDocLinks.openReference(
        'sample-notes.md',
        window.CTMDocLinks.contextForSession(sessionId)
      );
    }, sid);

    await expect(page.locator('#codereview-panel')).toHaveClass(/active/);
    await expect(page.locator('.cr-doc-header-name')).toHaveText('sample-notes.md');
    await expect(page.locator('.cr-doc-markdown').first()).toContainText('Sample Notes');
    await expect.poll(() => page.evaluate(() => location.hash)).toContain(encodeURIComponent(docAbs));

    await page.evaluate((sessionId) => {
      const host = document.createElement('div');
      host.id = 'non-git-source-link-fixture';
      host.textContent = 'Inspect emit-doc-link.js:2:1';
      document.body.appendChild(host);
      window.CTMDocLinks.linkifyElement(host, window.CTMDocLinks.contextForSession(sessionId));
    }, sid);
    await page.locator('#non-git-source-link-fixture .ctm-doc-review-link').click();
    await expect(page.locator('.cr-src-code')).toContainText('setInterval');
    await expect.poll(() => page.evaluate(() => location.hash)).toContain('session=' + encodeURIComponent(sid));
    await expect.poll(() => page.evaluate(() => location.hash)).toContain('emit-doc-link.js');
  });

  test('opens a session scratchpad source through canonical resolution with original authorization context', async ({ page, context }) => {
    const { dataDir } = getServerInfo();
    const repoRoot = path.join(dataDir, 'home', 'ws', 'scratch-source-project');
    fs.mkdirSync(repoRoot, { recursive: true });
    try { execFileSync('git', ['init'], { cwd: repoRoot, stdio: 'ignore' }); } catch {}
    const sid = await createSession(page, process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
      cwd: repoRoot, cols: 100, rows: 20,
    });
    const scratchRoot = path.join('/tmp', 'claude-' + process.getuid(), 'ctm-link-test', sid);
    scratchCleanup.add(scratchRoot);
    const scratchDir = path.join(scratchRoot, 'scratchpad');
    fs.mkdirSync(scratchDir, { recursive: true });
    const scratchFile = path.join(scratchDir, 'generated-tool.js');
    fs.writeFileSync(scratchFile, 'const first = 1;\nconst scratchSentinel = "resolved scratch source";\n');

    await page.evaluate(({ sid, scratchFile }) => {
      const host = document.createElement('div');
      host.id = 'scratch-source-link-fixture';
      host.textContent = 'Inspect ' + scratchFile + ':2:7';
      document.body.appendChild(host);
      window.CTMDocLinks.linkifyElement(host, window.CTMDocLinks.contextForSession(sid));
    }, { sid, scratchFile });

    const link = page.locator('#scratch-source-link-fixture .ctm-doc-review-link');
    await expect(link).toHaveAttribute('data-ctm-doc-col', '7');
    await link.click();
    await expect(page.locator('#codereview-panel')).toHaveClass(/active/);
    await expect(page.locator('.cr-src-code')).toContainText('resolved scratch source');
    await expect.poll(() => page.evaluate(() => location.hash)).toContain('session=' + encodeURIComponent(sid));
    await expect.poll(() => page.evaluate(() => location.hash)).toContain(encodeURIComponent(scratchFile));
    await expect.poll(() => page.evaluate(() => location.hash)).toContain('cwd=' + encodeURIComponent(repoRoot));
    const copiedSourceUrl = page.url();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.cr-src-code')).toContainText('resolved scratch source');
    const copied = await context.newPage();
    await copied.goto(copiedSourceUrl, { waitUntil: 'domcontentloaded' });
    await expect(copied.locator('.cr-src-code')).toContainText('resolved scratch source');
    await copied.close();
    fs.rmSync(scratchRoot, { recursive: true, force: true });
    scratchCleanup.delete(scratchRoot);
  });

  test('offers a document chooser for duplicate bare markdown filenames', async ({ page }) => {
    const { dataDir } = getServerInfo();
    const repoRoot = path.join(dataDir, 'home', 'ws', 'doc-duplicate-link-project');
    const docAbs = path.join(repoRoot, DOC_REL);
    const otherAbs = path.join(repoRoot, 'archive', 'review-link-smoke.md');
    fs.mkdirSync(path.dirname(docAbs), { recursive: true });
    fs.mkdirSync(path.dirname(otherAbs), { recursive: true });
    try { execFileSync('git', ['init'], { cwd: repoRoot, stdio: 'ignore' }); } catch {}
    fs.writeFileSync(docAbs, [
      '# Primary Duplicate Document',
      '',
      'This is the intended document selected from the chooser.',
      '',
    ].join('\n'));
    fs.writeFileSync(otherAbs, [
      '# Archived Duplicate Document',
      '',
      'This should not open until the user selects it.',
      '',
    ].join('\n'));

    const sid = await createSession(page, process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
      cwd: repoRoot, cols: 100, rows: 20,
    });
    await page.evaluate((sessionId) => {
      const host = document.createElement('div');
      host.id = 'duplicate-doc-link-fixture';
      host.textContent = 'Wrote review-link-smoke.md for this session.';
      document.body.appendChild(host);
      window.CTMDocLinks.linkifyElement(host, window.CTMDocLinks.contextForSession(sessionId));
    }, sid);

    await page.locator('#duplicate-doc-link-fixture .ctm-doc-review-link').click();

    const chooser = page.locator('dialog.ctm-file-resolution-dialog');
    await expect(chooser).toContainText('Choose the file');
    await expect(chooser.getByRole('button', { name: /archive\/review-link-smoke\.md/ })).toBeVisible();
    await expect(chooser.getByRole('button', { name: /^docs\/review-link-smoke\.md/ })).toBeVisible();
    await chooser.getByRole('button', { name: /^docs\/review-link-smoke\.md/ }).click();

    await expect(page.locator('#codereview-panel')).toHaveClass(/active/);
    await expect(page.locator('.cr-doc-header-name')).toHaveText('review-link-smoke.md');
    await expect(page.locator('.cr-doc-markdown').first()).toContainText('Primary Duplicate Document');
    await expect.poll(() => page.evaluate(() => location.hash)).toContain(encodeURIComponent(docAbs));
  });

  test('linkifies a real commit SHA to Review and leaves fakes as plain text', async ({ page }) => {
    const { dataDir } = getServerInfo();
    const repoRoot = path.join(dataDir, 'home', 'ws', 'commit-link-project');
    fs.mkdirSync(repoRoot, { recursive: true });
    const gitc = (args, env) => execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe', ...(env ? { env } : {}) });
    try {
      gitc(['init', '-q', '-b', 'main']);
      gitc(['config', 'user.email', 'ctm@test']);
      gitc(['config', 'user.name', 'CTM Test']);
      gitc(['config', 'commit.gpgsign', 'false']);
    } catch {}
    fs.writeFileSync(path.join(repoRoot, 'feature.txt'), 'added by the linked commit\n');
    gitc(['add', '.']);
    // The commit is deterministic (fixed identity + dates). A random short SHA is all-digit ~3.7 % of runs
    // and the linkifier deliberately drops pure decimals, so this test used to fail 1 run in 27.
    gitc(['commit', '-q', '-m', 'add feature file'], {
      ...process.env,
      GIT_AUTHOR_NAME: 'CTM Test', GIT_AUTHOR_EMAIL: 'ctm@test',
      GIT_COMMITTER_NAME: 'CTM Test', GIT_COMMITTER_EMAIL: 'ctm@test',
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    });
    const shortSha = String(gitc(['rev-parse', '--short', 'HEAD'])).trim();
    expect(shortSha, 'fixture premise: the short SHA must contain a hex letter, pure decimals are by design not linkified (document-review-links.js findCommitShaCandidates)').toMatch(/[a-f]/);

    await page.evaluate(({ repoRoot, shortSha }) => {
      window._ctmState.sessions.set('commit-link-session', {
        meta: { cwd: repoRoot, label: 'commit link session' },
      });
      const host = document.createElement('div');
      host.id = 'commit-link-fixture';
      // One real commit + two decoys: a hex-but-not-a-commit token and a pure decimal.
      host.textContent = `Committed on status as ${shortSha}. Not real: deadbee or 1234567.`;
      document.body.appendChild(host);
      window.CTMDocLinks.linkifyElement(host, window.CTMDocLinks.contextForSession('commit-link-session'));
    }, { repoRoot, shortSha });

    // After async verification, exactly one commit link (the real SHA) survives.
    const link = page.locator('#commit-link-fixture .ctm-commit-link');
    await expect(link).toHaveCount(1);
    await expect(link).toHaveText(shortSha);
    await expect(link).toHaveAttribute('href', new RegExp('#review&.*base=' + shortSha));
    // Decoys remain as plain text (no link, no pending placeholder).
    await expect(page.locator('#commit-link-fixture .ctm-commit-pending')).toHaveCount(0);
    await expect(page.locator('#commit-link-fixture')).toContainText('deadbee');
    await expect(page.locator('#commit-link-fixture')).toContainText('1234567');

    await link.click();
    await expect(page.locator('#codereview-panel')).toHaveClass(/active/);
    await expect.poll(() => page.evaluate(() => location.hash)).toContain('base=' + shortSha);
    await expect(page.locator('#cr-diff-area')).toContainText('feature.txt');
  });

  test('rewrites rendered markdown anchors to Review instead of same-origin files', async ({ page }) => {
    const { dataDir } = getServerInfo();
    const repoRoot = path.join(dataDir, 'home', 'ws', 'doc-anchor-project');
    const docAbs = path.join(repoRoot, DOC_REL);
    fs.mkdirSync(path.dirname(docAbs), { recursive: true });
    try { execFileSync('git', ['init'], { cwd: repoRoot, stdio: 'ignore' }); } catch {}
    fs.writeFileSync(docAbs, [
      '# CTM Anchor Link Smoke',
      '',
      'This file came from a markdown anchor href.',
      '',
    ].join('\n'));

    await page.evaluate(({ repoRoot, docRel }) => {
      window._ctmState.sessions.set('real-doc-anchor-session', {
        meta: { cwd: repoRoot, label: 'real document anchor session' },
      });
      const host = document.createElement('div');
      host.id = 'real-doc-anchor-fixture';
      host.innerHTML = `Wrote <a href="${docRel}:1">${docRel}:1</a> from a rendered assistant message.`;
      document.body.appendChild(host);
      window.CTMDocLinks.linkifyElement(host, window.CTMDocLinks.contextForSession('real-doc-anchor-session'));
    }, { repoRoot, docRel: DOC_REL });

    const link = page.locator('#real-doc-anchor-fixture .ctm-doc-review-link');
    await expect(link).toHaveAttribute('href', /#review&type=doc/);
    await link.click();

    await expect(page.locator('#codereview-panel')).toHaveClass(/active/);
    await expect(page.locator('.cr-doc-header-name')).toHaveText('review-link-smoke.md');
    await expect(page.locator('.cr-doc-markdown').first()).toContainText('CTM Anchor Link Smoke');
    await expect.poll(() => page.evaluate(() => location.hash)).toContain(encodeURIComponent(docAbs));
  });

  test('opens the incident HTML reference in a cookie-authenticated static preview with scoped assets', async ({ page, context }) => {
    const { dataDir } = getServerInfo();
    const repoRoot = path.join(dataDir, 'home', 'ws', 'html-link-project');
    const docsDir = path.join(repoRoot, 'docs');
    fs.mkdirSync(docsDir, { recursive: true });
    try { execFileSync('git', ['init'], { cwd: repoRoot, stdio: 'ignore' }); } catch {}
    fs.writeFileSync(path.join(docsDir, 'styles.css'), '#summary { color: rgb(12, 34, 56); }\n');
    fs.writeFileSync(
      path.join(docsDir, 'pixel.png'),
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64')
    );
    fs.mkdirSync(path.join(repoRoot, 'other'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'other', 'next.html'), '<h1 id="part">Relative navigation worked</h1>\n');
    fs.writeFileSync(path.join(docsDir, 'report.html'), [
      '<!doctype html><link rel="stylesheet" href="styles.css">',
      '<h1 id="summary">Correct worktree heading</h1>',
      '<img id="pixel" src="pixel.png" alt="pixel">',
      '<img src="missing.png" onerror="document.body.dataset.eventRan = \'yes\'" alt="missing">',
      '<a id="next" href="../other/next.html#part">Next document</a>',
      '<a id="blocked" href="../../../../../api/private">Blocked escape</a>',
      '<script>document.body.dataset.scriptRan = "yes"; fetch("/api/private")</script>',
    ].join('\n'));

    await page.evaluate(({ repoRoot }) => {
      window._ctmState.sessions.set('html-preview-session', { meta: { cwd: repoRoot } });
      const host = document.createElement('div');
      host.id = 'incident-html-link-fixture';
      host.textContent = 'Read (docs/report.html#summary) now.';
      document.body.appendChild(host);
      window.CTMDocLinks.linkifyElement(host, window.CTMDocLinks.contextForSession('html-preview-session'));
    }, { repoRoot });

    const link = page.locator('#incident-html-link-fixture .ctm-doc-review-link');
    await expect(link).toHaveText('docs/report.html#summary');
    await expect(link).toHaveAttribute('target', '_blank');
    const copiedHref = await link.getAttribute('href');
    const validToken = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).token;
    await context.addCookies([{ name: 'ctm_token', value: validToken, url: new URL(page.url()).origin }]);
    const previewRequests = [];
    const previewResponses = [];
    const recordRequest = (request) => {
      if (request.url().includes('/api/reviews/file-preview') || request.url().includes('/api/private')) {
        previewRequests.push(request);
      }
    };
    const recordResponse = (response) => {
      if (response.url().includes('/api/reviews/file-preview')) {
        previewResponses.push({ url: response.url(), headers: response.headers() });
      }
    };
    context.on('request', recordRequest);
    context.on('response', recordResponse);
    const popupPromise = page.waitForEvent('popup');
    await link.click();
    const popup = await popupPromise;
    await popup.waitForLoadState('domcontentloaded');
    await expect(popup.getByText('Static preview')).toBeVisible();

    const preview = popup.frameLocator('#preview-frame');
    await expect(preview.locator('#summary')).toHaveText('Correct worktree heading');
    await expect.poll(() => preview.locator('#summary').evaluate((node) => getComputedStyle(node).color))
      .toBe('rgb(12, 34, 56)');
    await expect.poll(() => preview.locator('#pixel').evaluate((node) => node.complete && node.naturalWidth))
      .toBe(1);
    expect(await preview.locator('body').getAttribute('data-script-ran')).toBeNull();
    expect(await preview.locator('body').getAttribute('data-event-ran')).toBeNull();
    await expect(preview.locator('#blocked')).toHaveAttribute('href', '#ctm-preview-blocked');
    const resourceRequests = previewRequests.filter((request) => request.url().includes('/file-preview-resource/'));
    expect(resourceRequests.map((request) => new URL(request.url()).pathname)).toEqual(expect.arrayContaining([
      expect.stringMatching(/\/docs\/report\.html$/),
      expect.stringMatching(/\/docs\/styles\.css$/),
      expect.stringMatching(/\/docs\/pixel\.png$/),
    ]));
    const resourceHeaders = await Promise.all(resourceRequests.map(async (request) => ({
      pathname: new URL(request.url()).pathname,
      headers: await request.allHeaders(),
    })));
    for (const suffix of ['/docs/report.html', '/docs/styles.css', '/docs/pixel.png']) {
      expect(resourceHeaders.some((entry) => entry.pathname.endsWith(suffix)
        && /ctm_token=/.test(entry.headers.cookie || ''))).toBe(true);
    }
    expect(previewRequests.some((request) => new URL(request.url()).pathname === '/api/private')).toBe(false);
    const shellCsp = previewResponses.find((entry) => new URL(entry.url).pathname === '/api/reviews/file-preview')
      ?.headers['content-security-policy'] || '';
    const frameSource = /frame-src\s+([^;]+)/.exec(shellCsp)?.[1]?.trim() || '';
    expect(frameSource.split(/\s+/)).toHaveLength(1);
    expect(frameSource).toMatch(/\/api\/reviews\/file-preview-resource\/[a-f0-9]{32}\/$/);
    expect(frameSource).not.toContain("'self'");

    await expect.poll(() => popup.frames().find((frame) => frame !== popup.mainFrame())?.url() || '')
      .toContain('/api/reviews/file-preview-resource/');
    await expect.poll(() => popup.frames().find((frame) => frame !== popup.mainFrame())?.url() || '')
      .toContain('#summary');
    await preview.locator('#blocked').click();
    await expect.poll(() => popup.frames().find((frame) => frame !== popup.mainFrame())?.url() || '')
      .toContain('#ctm-preview-blocked');
    expect(previewRequests.some((request) => new URL(request.url()).pathname === '/api/private')).toBe(false);

    const copied = await context.newPage();
    await copied.goto(new URL(copiedHref, page.url()).href, { waitUntil: 'domcontentloaded' });
    await expect(copied.frameLocator('#preview-frame').locator('#summary')).toHaveText('Correct worktree heading');
    await copied.close();

    await preview.locator('#next').click();
    await expect(preview.locator('#part')).toHaveText('Relative navigation worked');
    const navigatedFrameUrl = popup.frames().find((frame) => frame !== popup.mainFrame())?.url() || '';
    expect(navigatedFrameUrl).toMatch(/\/api\/reviews\/file-preview-resource\/[a-f0-9]{32}\/other\/next\.html#part$/);
    await expect(popup.getByText(/Original document: .*report\.html/)).toBeVisible();
    const nextRequest = previewRequests.find((request) => /\/other\/next\.html$/.test(new URL(request.url()).pathname));
    const nextHeaders = nextRequest ? await nextRequest.allHeaders() : {};
    expect(/ctm_token=/.test(nextHeaders.cookie || '')).toBe(true);

    await popup.close();
    context.off('request', recordRequest);
    context.off('response', recordResponse);
  });

  test('offers candidate details and retries incomplete canonical resolution before opening source', async ({ page }) => {
    let retryRequests = 0;
    await page.route('**/api/reviews/file-resolve?*', async (route) => {
      const requestUrl = new URL(route.request().url());
      const pathValue = requestUrl.searchParams.get('path');
      if (pathValue === 'src/ambiguous.js') {
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({
            error: 'Two worktrees contain this path',
            candidates: [
              { path: '/repo-a/src/ambiguous.js', relativePath: 'src/ambiguous.js', projectRoot: '/repo-a', matchKind: 'sibling-exact' },
              { path: '/repo-b/src/ambiguous.js', relativePath: 'src/ambiguous.js', projectRoot: '/repo-b', matchKind: 'sibling-exact' },
            ],
          }),
        });
        return;
      }
      retryRequests++;
      if (retryRequests === 1) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ reason: 'Worktree inventory timed out', retryable: true }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          resolved: {
            path: '/repo-c/src/retry.js',
            relativePath: 'src/retry.js',
            projectRoot: '/repo-c',
            matchKind: 'session-cwd',
          },
          capabilities: {},
        }),
      });
    });

    await page.evaluate(() => {
      window.__canonicalSourceCalls = [];
      window.CR.openSourceView = (pathValue, line, context) => {
        window.__canonicalSourceCalls.push({ pathValue, line, context });
      };
      window.FileContextMenu.Router['open-source']('src/ambiguous.js', {
        cwd: '/requesting-repo', sessionId: 'resolution-session', line: 7, col: 3,
      });
    });
    const chooser = page.locator('dialog.ctm-file-resolution-dialog');
    await expect(chooser).toContainText('Choose the file');
    await expect(chooser).toContainText('/repo-b');
    await chooser.getByRole('button', { name: /repo-b/ }).click();
    await expect.poll(() => page.evaluate(() => window.__canonicalSourceCalls.length)).toBe(1);
    expect(await page.evaluate(() => window.__canonicalSourceCalls[0])).toEqual({
      pathValue: '/repo-b/src/ambiguous.js',
      line: 7,
      context: {
        path: '/repo-b/src/ambiguous.js',
        cwd: '/requesting-repo',
        sessionId: 'resolution-session',
        machine: '',
        line: 7,
        col: 3,
        fragment: '',
      },
    });

    await page.evaluate(() => {
      window.__canonicalSourceCalls = [];
      window.FileContextMenu.Router['open-source']('src/retry.js', {
        cwd: '/requesting-repo', sessionId: 'resolution-session', line: 9,
      });
    });
    const retryDialog = page.locator('dialog.ctm-file-resolution-dialog');
    await expect(retryDialog).toContainText('Worktree inventory timed out');
    await retryDialog.getByRole('button', { name: 'Retry' }).click();
    await expect.poll(() => page.evaluate(() => window.__canonicalSourceCalls.length)).toBe(1);
    expect(await page.evaluate(() => window.__canonicalSourceCalls[0])).toMatchObject({
      pathValue: '/repo-c/src/retry.js',
      context: { path: '/repo-c/src/retry.js', cwd: '/requesting-repo', sessionId: 'resolution-session' },
    });
    const diagnostics = await page.evaluate(() => window.FileContextMenu.linkDiagnostics());
    expect(diagnostics.counts).toMatchObject({
      ambiguous: 1,
      incomplete: 1,
      resolved: 1,
    });
    expect(diagnostics.last).toMatchObject({
      outcome: 'resolved',
      matchKind: 'session-cwd',
    });
    expect(diagnostics.last.latencyMs).toBeGreaterThanOrEqual(0);
    expect(diagnostics.last.assetEpoch).toBeTruthy();
  });

  test('recovers a native source hash ambiguity through the shared chooser and preserves column', async ({ page }) => {
    const candidate = {
      path: '/repo-b/src/ambiguous.js',
      relativePath: 'src/ambiguous.js',
      projectRoot: '/repo-b',
      matchKind: 'sibling-exact',
    };
    await page.route('**/api/reviews/file-resolve?*', async (route) => {
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Two worktrees contain this path', candidates: [candidate] }),
      });
    });
    await page.route('**/api/reviews/source?*', async (route) => {
      const requestUrl = new URL(route.request().url());
      if (requestUrl.searchParams.get('path') === 'src/ambiguous.js') {
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Two worktrees contain this path', candidates: [candidate] }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          exists: true,
          path: candidate.path,
          requestPath: candidate.path,
          relPath: candidate.relativePath,
          project: candidate.projectRoot,
          requestProject: '/requesting-repo',
          sessionId: 'native-source-session',
          language: 'javascript',
          lines: [{ num: 12, text: 'const nativeHashSentinel = true;' }],
          total: 12,
        }),
      });
    });

    await page.evaluate(() => {
      window.CR.openSourceView('src/ambiguous.js', 12, {
        cwd: '/requesting-repo',
        sessionId: 'native-source-session',
        col: 4,
        fromHash: true,
      });
    });
    const chooser = page.locator('dialog.ctm-file-resolution-dialog');
    await expect(chooser).toContainText('Choose the file');
    await chooser.getByRole('button', { name: /repo-b/ }).click();
    await expect(page.locator('.cr-src-code')).toContainText('nativeHashSentinel');
    await expect.poll(() => page.evaluate(() => location.hash)).toContain('col=4');
    await expect.poll(() => page.evaluate(() => location.hash)).toContain(encodeURIComponent(candidate.path));
    await expect.poll(() => page.evaluate(() => location.hash)).toContain('cwd=%2Frequesting-repo');
  });

  test('preserves external and local-fragment anchors while giving HTML a direct native target', async ({ page }) => {
    const result = await page.evaluate(() => {
      const host = document.createElement('div');
      host.id = 'anchor-parity-fixture';
      host.innerHTML = [
        '<a id="external-html" href="https://example.com/report.html">report.html</a>',
        '<a id="local-fragment" href="#summary">report.html</a>',
        '<a id="local-html" href="docs/report%2520draft.html#summary">report</a>',
        '<a id="local-source" href="src/app.js:7:3">source</a>',
      ].join(' ');
      document.body.appendChild(host);
      window.CTMDocLinks.linkifyElement(host, { cwd: '/repo', sessionId: 'anchor-session' });

      let routed = 0;
      const originalRoute = window.FileContextMenu.route;
      window.FileContextMenu.route = () => { routed++; };
      const source = host.querySelector('#local-source');
      source.addEventListener('click', (event) => event.preventDefault(), { once: true });
      source.dispatchEvent(new MouseEvent('click', {
        bubbles: true, cancelable: true, button: 0, ctrlKey: true,
      }));
      window.FileContextMenu.route = originalRoute;

      const localHtml = host.querySelector('#local-html');
      return {
        externalHref: host.querySelector('#external-html').getAttribute('href'),
        externalRewritten: host.querySelector('#external-html').classList.contains('ctm-doc-review-link'),
        fragmentHref: host.querySelector('#local-fragment').getAttribute('href'),
        fragmentRewritten: host.querySelector('#local-fragment').classList.contains('ctm-doc-review-link'),
        htmlHref: localHtml.getAttribute('href'),
        htmlTarget: localHtml.getAttribute('target'),
        htmlRel: localHtml.getAttribute('rel'),
        sourceCol: source.dataset.ctmDocCol,
        routed,
      };
    });

    expect(result.externalHref).toBe('https://example.com/report.html');
    expect(result.externalRewritten).toBe(false);
    expect(result.fragmentHref).toBe('#summary');
    expect(result.fragmentRewritten).toBe(false);
    expect(result.htmlHref).toBe('/api/reviews/file-preview?project=%2Frepo&path=docs%2Freport%2520draft.html&sessionId=anchor-session#summary');
    expect(result.htmlTarget).toBe('_blank');
    expect(result.htmlRel).toContain('noopener');
    expect(result.sourceCol).toBe('3');
    expect(result.routed).toBe(0);
  });

  test('maps wrapped Unicode file links to real xterm pointer cells after reflow and protects drag selection', async ({ page }) => {
    const fixture = await page.evaluate(async () => {
      const host = document.createElement('div');
      host.id = 'real-xterm-file-link-fixture';
      host.style.position = 'fixed';
      host.style.left = '20px';
      host.style.top = '20px';
      host.style.width = '360px';
      host.style.height = '180px';
      host.style.zIndex = '99999';
      host.style.background = '#111';
      document.body.appendChild(host);

      const term = new Terminal({ cols: 10, rows: 6, fontSize: 16, scrollback: 0 });
      term.open(host);
      term.resize(10, 6);
      window.__fileLinkActivations = [];
      const originalRoute = window.FileContextMenu.route;
      window.FileContextMenu.route = (filePath, context) => {
        window.__fileLinkActivations.push({ filePath, context });
      };
      const provider = window.CTMDocLinks.registerTerminalLinkProvider(term, 'xterm-link-session');
      await new Promise((resolve) => term.write('e\u0301 界 docs/a(b).html', resolve));
      window.__realFileLinkFixture = { term, provider, originalRoute };
      const screen = host.querySelector('.xterm-screen');
      const rect = screen.getBoundingClientRect();
      const dimensions = term._core._renderService.dimensions.css.cell;
      return {
        left: rect.left,
        top: rect.top,
        cellWidth: dimensions.width,
        cellHeight: dimensions.height,
        cols: term.cols,
      };
    });

    const point = (column, row) => ({
      x: fixture.left + (column + 0.5) * fixture.cellWidth,
      y: fixture.top + (row - 0.5) * fixture.cellHeight,
    });
    const dragStart = point(1, 2);
    const dragEnd = point(7, 2);
    await page.mouse.move(dragStart.x, dragStart.y);
    await page.mouse.down();
    await page.mouse.move(dragEnd.x, dragEnd.y, { steps: 6 });
    await page.mouse.up();
    expect(await page.evaluate(() => window.__fileLinkActivations.length)).toBe(0);

    await page.evaluate(() => window.__realFileLinkFixture.term.clearSelection());
    let clicked = false;
    for (let column = 0; column < fixture.cols; column++) {
      const p = point(column, 2);
      await page.mouse.move(p.x, p.y);
      await page.waitForTimeout(15);
      if (await page.locator('#real-xterm-file-link-fixture .ctm-link-hover').isVisible().catch(() => false)) {
        await page.mouse.click(p.x, p.y);
        clicked = true;
        break;
      }
    }
    expect(clicked).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__fileLinkActivations.length)).toBe(1);
    expect(await page.evaluate(() => window.__fileLinkActivations[0].filePath)).toBe('docs/a(b).html');

    const wide = await page.evaluate(async () => {
      const fixture = window.__realFileLinkFixture;
      window.__fileLinkActivations.length = 0;
      await new Promise((resolve) => fixture.term.write('\r\n', resolve));
      fixture.term.resize(30, 6);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const screen = document.querySelector('#real-xterm-file-link-fixture .xterm-screen');
      const rect = screen.getBoundingClientRect();
      const dimensions = fixture.term._core._renderService.dimensions.css.cell;
      return { left: rect.left, top: rect.top, cellWidth: dimensions.width, cellHeight: dimensions.height, cols: fixture.term.cols };
    });
    await page.evaluate(() => window.__realFileLinkFixture.term.clearSelection());
    // No settle sleep: the hover decoration this move produces is what the next assertion waits on
    // (toBeVisible re-polls to the config's expect.timeout), so the wait is the assertion itself.
    const reflowLinkCell = {
      x: wide.left + 6.5 * wide.cellWidth,
      y: wide.top + 0.5 * wide.cellHeight,
    };
    await page.mouse.move(reflowLinkCell.x, reflowLinkCell.y);
    await expect(page.locator('#real-xterm-file-link-fixture .ctm-link-hover')).toBeVisible();
    await page.mouse.click(reflowLinkCell.x, reflowLinkCell.y);
    await expect.poll(() => page.evaluate(() => window.__fileLinkActivations.length)).toBe(1);
  });

  // Fixture for the terminal gesture guard:
  // a real xterm (the DOM renderer, which keeps its row text in the DOM), its real document-review
  // link provider, and window.FileContextMenu.route recorded instead of executed. Exposes the screen
  // geometry and the cell of a rendered token, so a test presses the real link cell.
  async function installTerminalGestureFixture(page, fixtureId, line) {
    return page.evaluate(async ({ fixtureId: id, line: text }) => {
      const host = document.createElement('div');
      host.id = id;
      host.style.cssText = 'position:fixed;left:20px;top:20px;width:420px;height:200px;z-index:99999;background:#111;color:#eee';
      document.body.appendChild(host);
      const term = new Terminal({ cols: 40, rows: 8, fontSize: 16, scrollback: 0 });
      term.open(host);
      await new Promise((resolve) => term.write(text, resolve));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      // CONTROLLED SELECTABILITY (fixture-local, no production CSS change). Production keeps
      // `.xterm { user-select: none }` (public/css/vendor/xterm-6.0.0-ctm.css:41), and Chrome then
      // refuses to stringify a native selection over the painted rows: the v4 Linux diagnostic read
      // rangeText "a(b).html" with Selection.toString() "" and userSelect "none", i.e. the
      // Range exists but Selection.toString() drops unselectable content (a cross-boundary range
      // only kept the part outside the terminal, which is why the refusal cases' non-empty premise
      // held). To feed the guard its real input state -- a native terminal selection that
      // stringifies -- this PRIVATE fixture terminal turns selectability back on for its own
      // subtree only, and the test asserts that premise. This is NOT a claim that production
      // terminal rows are mouse-selectable.
      const selectable = [term.element, ...term.element.querySelectorAll('.xterm-rows, .xterm-rows *')];
      for (const element of selectable) {
        element.style.userSelect = 'text';
        element.style.webkitUserSelect = 'text';
      }
      const activations = [];
      window.FileContextMenu.route = (filePath, context) => { activations.push({ filePath, context }); };
      // The provider the CTM registration hands xterm is captured through a fixture-local wrapper of
      // xterm's PUBLIC term.registerLinkProvider, so a test can drive the documented ILinkProvider
      // surface (provideLinks / link.activate) instead of a pointer, with no production test hook.
      const providers = [];
      const upstreamRegisterLinkProvider = term.registerLinkProvider.bind(term);
      term.registerLinkProvider = (provider) => {
        providers.push(provider);
        return upstreamRegisterLinkProvider(provider);
      };
      window.__docLinkGesture = {
        term,
        activations,
        providers,
        provider: null,
        // The row element that carries the token, and the pointer position of one cell inside it.
        rowFor(token) {
          return Array.from(term.element.querySelectorAll('.xterm-rows > div'))
            .find((row) => String(row.textContent).includes(token));
        },
        rowNumberFor(token) {
          const rows = Array.from(term.element.querySelectorAll('.xterm-rows > div'));
          return rows.findIndex((row) => String(row.textContent).includes(token)) + 1;
        },
        pointFor(token, offset) {
          const rows = Array.from(term.element.querySelectorAll('.xterm-rows > div'));
          const index = rows.findIndex((row) => String(row.textContent).includes(token));
          const column = String(rows[index].textContent).indexOf(token) + offset;
          const rect = host.querySelector('.xterm-screen').getBoundingClientRect();
          const cell = term._core._renderService.dimensions.css.cell;
          return { x: rect.left + (column + 0.5) * cell.width, y: rect.top + (index + 0.5) * cell.height };
        },
      };
      window.CTMDocLinks.registerTerminalLinkProvider(term, 'doc-gesture-session');
      window.__docLinkGesture.provider = providers[providers.length - 1] || null;
    }, { fixtureId, line });
  }

  // The guard's own inputs, read while the press is still down: where the native selection is and
  // whether xterm holds a selection of its own. Each test asserts these, so a mis-modelled gesture
  // fails as itself instead of passing vacuously. `seedToken` (optional) first seeds the terminal
  // mirror IN THE SAME TASK as the read -- no frame can invalidate the range in between, and the
  // state the guard reads on mouseup is exactly this one.
  //
  // The range is anchored on the row's TEXT node and covers exactly the token, the form the sibling
  // rendering specs use (conversation-layout.spec.js:895, mobile-pwa.spec.js:10580). It only
  // stringifies because the fixture turned selectability on for its own terminal (see the fixture);
  // under production CSS the same range reports "" (v4 diagnostic), so this exercises the guard's
  // input state rather than a naturally reachable page selection.
  function readGestureState(page, seedToken) {
    return page.evaluate((wanted) => {
      const { term, rowFor } = window.__docLinkGesture;
      const sel = window.getSelection();
      let seeded = null;
      if (wanted) {
        const row = rowFor(wanted);
        let node = null;
        if (row) {
          const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
          node = walker.nextNode();
          while (node && !String(node.data).includes(wanted)) node = walker.nextNode();
        }
        // No row or no text node: report it as a premise, never as a thrown harness error.
        let range = null;
        if (node) {
          const offset = String(node.data).indexOf(wanted);
          range = document.createRange();
          range.setStart(node, offset);
          range.setEnd(node, offset + wanted.length);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        seeded = {
          rowFound: !!row,
          textNodeFound: !!node,
          rangeCount: sel.rangeCount,
          rangeText: range ? range.toString() : null,
        };
      }
      const elementOf = (node) => (node && node.nodeType === 1 ? node : node && node.parentElement);
      const describe = (node) => {
        if (!node) return null;
        const element = elementOf(node);
        const label = node.nodeType === 3 ? `${node.nodeName}("${String(node.data).slice(0, 32)}")` : node.nodeName;
        return { node: label, parentClass: element ? element.className : null };
      };
      return {
        native: String(sel),
        anchorInside: !!sel.anchorNode && term.element.contains(sel.anchorNode),
        focusInside: !!sel.focusNode && term.element.contains(sel.focusNode),
        xtermSelection: term.hasSelection(),
        anchorUserSelect: elementOf(sel.anchorNode)
          ? getComputedStyle(elementOf(sel.anchorNode)).userSelect
          : null,
        diag: JSON.stringify({
          seeded,
          native: String(sel),
          rangeCount: sel.rangeCount,
          anchor: describe(sel.anchorNode),
          focus: describe(sel.focusNode),
          userSelect: elementOf(sel.anchorNode)
            ? getComputedStyle(elementOf(sel.anchorNode)).userSelect
            : null,
          xtermSelection: term.hasSelection(),
        }),
      };
    }, seedToken || null);
  }

  // DISCRIMINATING REGRESSION for the guard, taken at xterm's PUBLIC ILinkProvider activation
  // boundary instead of the pointer path. A release run settled why the pointer cannot carry it:
  // with a selectable fixture the premises pass, yet canonical ALSO activates, i.e. the release's own
  // event machinery clears/avoids the mirror before the guard reads it. So this case resolves the
  // real link through the documented `provideLinks(y, callback)`, seeds a real DOM Range over the
  // terminal's own link row and invokes that link's documented `activate(MouseEvent, text)` -- all in
  // ONE JS task, where nothing can change the guard's input in between. Canonical must block (0
  // activations); the fix must allow exactly 1. It is a public-provider contract case, NOT a claim
  // about naturally reachable pointer behaviour.
  test('public provider contract: a native selection wholly inside the terminal gates link activation', async ({ page }) => {
    const LINE = 'open docs/a(b).html now';
    const TOKEN = 'docs/a(b).html';
    await installTerminalGestureFixture(page, 'provider-contract-fixture', LINE);
    const contract = await page.evaluate((token) => {
      const gesture = window.__docLinkGesture;
      const { term, provider } = gesture;
      let links = null;
      if (provider) provider.provideLinks(gesture.rowNumberFor(token), (value) => { links = value; });
      const link = links ? links.find((candidate) => String(candidate.text).includes(token)) : null;

      const sel = window.getSelection();
      let seeded = null;
      if (link) {
        const row = gesture.rowFor(token);
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node && !String(node.data).includes(token)) node = walker.nextNode();
        if (node) {
          const start = String(node.data).indexOf(token);
          const range = document.createRange();
          range.setStart(node, start);
          range.setEnd(node, start + token.length);
          sel.removeAllRanges();
          sel.addRange(range);
          seeded = { rangeCount: sel.rangeCount, rangeText: range.toString() };
        }
      }
      const elementOf = (node) => (node && node.nodeType === 1 ? node : node && node.parentElement);
      const premises = {
        providerRegistered: !!provider,
        linkCount: links ? links.length : 0,
        linkText: link ? String(link.text) : null,
        seeded,
        native: String(sel),
        anchorInside: !!sel.anchorNode && term.element.contains(sel.anchorNode),
        focusInside: !!sel.focusNode && term.element.contains(sel.focusNode),
        anchorUserSelect: elementOf(sel.anchorNode)
          ? getComputedStyle(elementOf(sel.anchorNode)).userSelect
          : null,
        xtermSelection: term.hasSelection(),
      };
      const before = gesture.activations.length;
      if (link) {
        link.activate(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }), String(link.text));
      }
      const recorded = gesture.activations.slice(before);
      return {
        premises,
        activations: recorded.length,
        filePath: recorded.length ? recorded[0].filePath : null,
        diag: JSON.stringify({ premises, activations: recorded.length }),
      };
    }, TOKEN);

    expect(contract.premises.providerRegistered, contract.diag).toBe(true);
    expect(contract.premises.linkCount, contract.diag).toBeGreaterThan(0);
    expect(contract.premises.linkText, contract.diag).toContain(TOKEN);
    expect(contract.premises.seeded && contract.premises.seeded.rangeCount, contract.diag).toBe(1);
    expect(contract.premises.seeded && contract.premises.seeded.rangeText, contract.diag).toBe(TOKEN);
    expect(contract.premises.native, contract.diag).toBe(TOKEN);
    expect(contract.premises.anchorInside, contract.diag).toBe(true);
    expect(contract.premises.focusInside, contract.diag).toBe(true);
    expect(contract.premises.anchorUserSelect, contract.diag).toBe('text');
    expect(contract.premises.xtermSelection, contract.diag).toBe(false);
    // The guard's verdict, read synchronously at the activation boundary: canonical blocks the
    // mirror (0 -- the RED this regression is for), the fix allows it (1).
    expect(contract.activations, contract.diag).toBe(1);
    expect(contract.filePath, contract.diag).toBe(TOKEN);
  });

  // Pointer-path coverage (not the discriminating case): a real release on the link cell still
  // reaches the link while a native selection sits inside the terminal. See the provider-contract
  // test above for why this cannot carry the regression -- a release run measured canonical activating
  // here too, because the release clears the mirror before the guard reads it.
  test('keeps the terminal pointer click working while a native selection sits inside the terminal', async ({ page }) => {
    const LINE = 'open docs/a(b).html now';
    const TOKEN = 'docs/a(b).html';
    await installTerminalGestureFixture(page, 'native-mirror-link-fixture', LINE);
    const point = await page.evaluate(
      ([token, offset]) => window.__docLinkGesture.pointFor(token, offset), [TOKEN, 3],
    );

    await page.mouse.move(point.x, point.y);
    await expect(page.locator('#native-mirror-link-fixture .ctm-link-hover')).toBeVisible();
    await page.mouse.down();
    // The DOM renderer's mirror: a native selection over the terminal's own link row, with no xterm
    // selection behind it -- the state the Linux incident left behind, which term.clearSelection()
    // does not clear. Seeded after the press,
    // because Chromium can collapse an existing native range on pointer-down. The selectability the
    // fixture turns on is asserted first, so the token premise can't silently become unfulfillable.
    const pressed = await readGestureState(page, TOKEN);
    expect(pressed.anchorUserSelect, pressed.diag).toBe('text');
    expect(pressed.native, pressed.diag).toBe(TOKEN);
    expect(pressed.anchorInside, pressed.diag).toBe(true);
    expect(pressed.focusInside, pressed.diag).toBe(true);
    expect(pressed.xtermSelection, pressed.diag).toBe(false);
    await page.mouse.up();

    await expect.poll(() => page.evaluate(() => window.__docLinkGesture.activations.length)).toBe(1);
    expect(await page.evaluate(() => window.__docLinkGesture.activations[0].filePath)).toBe(TOKEN);
  });

  test('refuses a terminal link click for outside, cross-boundary, and real xterm selections', async ({ page }) => {
    const LINE = 'open docs/a(b).html now';
    const TOKEN = 'docs/a(b).html';
    await installTerminalGestureFixture(page, 'blocked-selection-link-fixture', LINE);
    await page.evaluate(() => {
      const para = document.createElement('p');
      para.id = 'outside-selection-paragraph';
      para.textContent = 'A page selection that reaches outside the terminal is still a real selection.';
      document.body.appendChild(para);
    });
    const point = await page.evaluate(
      ([token, offset]) => window.__docLinkGesture.pointFor(token, offset), [TOKEN, 3],
    );
    const activations = () => page.evaluate(() => window.__docLinkGesture.activations.length);
    const pressLink = async () => { await page.mouse.move(point.x, point.y); await page.mouse.down(); };

    // (1) A selection wholly outside the terminal is a real page selection and still outranks the link.
    await pressLink();
    await page.evaluate(() => {
      const sel = window.getSelection();
      sel.removeAllRanges();
      const range = document.createRange();
      range.selectNodeContents(document.getElementById('outside-selection-paragraph'));
      sel.addRange(range);
    });
    const outside = await readGestureState(page);
    expect(outside.native.length, outside.diag).toBeGreaterThan(0);
    expect(outside.anchorInside, outside.diag).toBe(false);
    expect(outside.focusInside, outside.diag).toBe(false);
    await page.mouse.up();
    expect(await activations()).toBe(0);

    // (2) A selection that starts inside the terminal and reaches outside it is not wholly inside.
    await pressLink();
    await page.evaluate((token) => {
      const sel = window.getSelection();
      sel.removeAllRanges();
      const range = document.createRange();
      range.setStart(window.__docLinkGesture.rowFor(token).firstChild, 0);
      range.setEnd(document.getElementById('outside-selection-paragraph').firstChild, 12);
      sel.addRange(range);
    }, TOKEN);
    const cross = await readGestureState(page);
    expect(cross.native.length, cross.diag).toBeGreaterThan(0);
    expect(cross.anchorInside, cross.diag).toBe(true);
    expect(cross.focusInside, cross.diag).toBe(false);
    await page.mouse.up();
    expect(await activations()).toBe(0);

    // (3) xterm's own selection keeps outranking the link, whatever the DOM selection holds.
    await pressLink();
    await page.evaluate(() => {
      window.getSelection().removeAllRanges();
      window.__docLinkGesture.term.select(0, 0, 8);
    });
    const xtermSelected = await readGestureState(page);
    expect(xtermSelected.native, xtermSelected.diag).toBe('');
    expect(xtermSelected.xtermSelection, xtermSelected.diag).toBe(true);
    await page.mouse.up();
    expect(await activations()).toBe(0);

    // Control: the same cell with no selection at all does activate. This later event on the same
    // ordered channel is what makes each 0 above a verdict rather than a fixture that cannot click.
    await page.evaluate(() => {
      window.__docLinkGesture.term.clearSelection();
      window.getSelection().removeAllRanges();
    });
    await page.mouse.move(point.x, point.y);
    await page.mouse.click(point.x, point.y);
    await expect.poll(activations).toBe(1);
    expect(await page.evaluate(() => window.__docLinkGesture.activations[0].filePath)).toBe(TOKEN);
  });

});

// ============================================================================
// File-link dialog light dismiss. The panel opens non-modally, keeps the user's
// focus, and dismisses — exactly like Close — on a press or keystroke outside it,
// without swallowing it. Reuses the /api/reviews/file-resolve route-mock pattern
// from the "offers candidate details and retries incomplete canonical resolution"
// case above.
// ============================================================================
test.describe('File-link dialog light dismiss', () => {
  const INCOMPLETE_503 = {
    status: 503,
    contentType: 'application/json',
    body: JSON.stringify({ reason: 'search budget exhausted', retryable: true }),
  };

  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  // Positions non-dialog fixtures away from the panel's fixed top-left box (12px/12px)
  // so a Playwright click really lands on the fixture, not on the panel over it.
  async function installOutsideFixtures(page) {
    await page.evaluate(() => {
      const input = document.createElement('input');
      input.id = 'outside-input';
      input.style.cssText = 'position:fixed;right:24px;bottom:24px;width:140px;';
      document.body.appendChild(input);
      const button = document.createElement('button');
      button.id = 'outside-button';
      button.textContent = 'outside';
      button.style.cssText = 'position:fixed;right:24px;bottom:64px;padding:6px 12px;';
      document.body.appendChild(button);
      window.__outsideClicks = 0;
      button.addEventListener('click', () => { window.__outsideClicks++; });
      window.__sourceCalls = [];
      window.CR.openSourceView = (pathValue, line, context) => {
        window.__sourceCalls.push({ pathValue, line, context });
      };
    });
  }

  async function openIncomplete(page, key) {
    await page.evaluate((sessionKey) => {
      window.FileContextMenu.Router['open-source']('src/incomplete.js', {
        cwd: '/requesting-repo', sessionId: sessionKey, line: 3,
      });
    }, key || 'default-session');
  }

  test('an outside press dismisses the panel and still reaches its target', async ({ page }) => {
    await page.route('**/api/reviews/file-resolve?*', (route) => route.fulfill(INCOMPLETE_503));
    await installOutsideFixtures(page);
    await openIncomplete(page);

    const panel = page.locator('dialog.ctm-file-resolution-dialog');
    await expect(panel).toContainText('File search incomplete');

    await page.locator('#outside-button').click();
    await expect(panel).toHaveCount(0);
    expect(await page.evaluate(() => window.__outsideClicks)).toBe(1);
    expect(await page.evaluate(() => window.__sourceCalls.length)).toBe(0);
    expect(await page.locator('#toast-container .toast').count()).toBe(0);
  });

  test('typing elsewhere dismisses the panel, the keystroke lands, focus stays outside', async ({ page }) => {
    await page.route('**/api/reviews/file-resolve?*', (route) => route.fulfill(INCOMPLETE_503));
    await installOutsideFixtures(page);
    await page.evaluate(() => { document.getElementById('outside-input').focus(); });
    await openIncomplete(page);

    const panel = page.locator('dialog.ctm-file-resolution-dialog');
    await expect(panel).toContainText('File search incomplete');
    expect(await page.evaluate(() => {
      const dialog = document.querySelector('dialog.ctm-file-resolution-dialog');
      return { id: document.activeElement && document.activeElement.id, inside: dialog.contains(document.activeElement) };
    })).toEqual({ id: 'outside-input', inside: false });

    await page.keyboard.type('x');
    await expect(panel).toHaveCount(0);
    expect(await page.evaluate(() => document.getElementById('outside-input').value)).toBe('x');
  });

  test('Escape closes the panel, is defaultPrevented, and does not reach the focused input', async ({ page }) => {
    await page.route('**/api/reviews/file-resolve?*', (route) => route.fulfill(INCOMPLETE_503));
    await installOutsideFixtures(page);
    await page.evaluate(() => {
      const input = document.getElementById('outside-input');
      input.focus();
      window.__escapeSeenByInput = 0;
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') window.__escapeSeenByInput++;
      });
    });
    await openIncomplete(page);

    const panel = page.locator('dialog.ctm-file-resolution-dialog');
    await expect(panel).toContainText('File search incomplete');
    // A document capture listener registered AFTER the panel's still runs (stopPropagation
    // halts other nodes, not other listeners on the same node), so it can read defaultPrevented.
    await page.evaluate(() => {
      window.__escapeAtDocument = [];
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') window.__escapeAtDocument.push(event.defaultPrevented);
      }, true);
    });

    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    expect(await page.evaluate(() => window.__escapeSeenByInput)).toBe(0);
    expect(await page.evaluate(() => window.__escapeAtDocument)).toEqual([true]);
  });

  test('opening a second panel dismisses the first and leaves exactly one dialog', async ({ page }) => {
    await page.route('**/api/reviews/file-resolve?*', (route) => route.fulfill(INCOMPLETE_503));
    await installOutsideFixtures(page);
    const panel = page.locator('dialog.ctm-file-resolution-dialog');

    await page.evaluate(() => {
      window.__resolveClient = window.CTMFileResolutionClient.create({ token: () => '', toast: () => {} });
      window.__firstCall = 'pending';
      window.__resolveClient.resolveCanonical('src/incomplete.js', { cwd: '/requesting-repo' }).then(
        () => { window.__firstCall = 'resolved'; },
        (error) => { window.__firstCall = 'rejected:' + (error && error.kind); },
      );
    });
    await expect(panel).toHaveCount(1);

    await page.evaluate(() => {
      window.__secondCall = 'pending';
      window.__resolveClient.resolveCanonical('src/incomplete.js', { cwd: '/requesting-repo' }).then(
        () => { window.__secondCall = 'resolved'; },
        (error) => { window.__secondCall = 'rejected:' + (error && error.kind); },
      );
    });
    await expect.poll(() => page.evaluate(() => window.__firstCall)).toBe('rejected:canceled');
    await expect(panel).toHaveCount(1);
  });

  test('50 open+dismiss cycles leak no listeners and leave no dialog', async ({ page }) => {
    await page.route('**/api/reviews/file-resolve?*', (route) => route.fulfill(INCOMPLETE_503));
    await installOutsideFixtures(page);
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(String(error)));
    const panel = page.locator('dialog.ctm-file-resolution-dialog');

    for (let cycle = 0; cycle < 50; cycle++) {
      await openIncomplete(page, 'cycle-' + cycle);
      await expect(panel).toHaveCount(1);
      const mode = cycle % 4;
      if (mode === 0) {
        await page.locator('#outside-button').click();
      } else if (mode === 1) {
        await page.evaluate(() => { document.getElementById('outside-input').focus(); });
        await page.keyboard.type('z');
      } else if (mode === 2) {
        await page.keyboard.press('Escape');
      } else {
        await panel.getByRole('button', { name: 'Close' }).click();
      }
      await expect(panel).toHaveCount(0);
    }

    // A 51st press and keystroke hit no leftover listener — nothing happens, nothing throws.
    await page.locator('#outside-button').click();
    await page.evaluate(() => { document.getElementById('outside-input').focus(); });
    await page.keyboard.type('q');
    await expect(panel).toHaveCount(0);
    expect(await page.evaluate(() => window.__sourceCalls.length)).toBe(0);
    expect(await page.locator('#toast-container .toast').count()).toBe(0);
    expect(pageErrors).toEqual([]);
  });

  test('the panel sits top-left inside the viewport and lone modifiers do not dismiss', async ({ page }) => {
    await page.route('**/api/reviews/file-resolve?*', (route) => route.fulfill(INCOMPLETE_503));
    await installOutsideFixtures(page);
    const panel = page.locator('dialog.ctm-file-resolution-dialog');

    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      await openIncomplete(page, 'box-' + viewport.width);
      await expect(panel).toHaveCount(1);

      const box = await panel.boundingBox();
      expect(box.x, `left at ${viewport.width}x${viewport.height}`).toBeGreaterThanOrEqual(11);
      expect(box.y, `top at ${viewport.width}x${viewport.height}`).toBeGreaterThanOrEqual(11);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 0.5);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 0.5);

      for (const modifier of ['Shift', 'Control', 'Alt', 'Meta']) {
        await page.keyboard.press(modifier);
        await expect(panel).toHaveCount(1);
      }
      await panel.getByRole('button', { name: 'Close' }).click();
      await expect(panel).toHaveCount(0);
    }
  });
});

// ---------------------------------------------------------------------------
// Cross-box document review: ONE machine per open review, carried by every review
// request. A mirror session (meta.machine) routes its review to that box; a
// hub-local session carries no machine at all.
// ---------------------------------------------------------------------------

/** Every `/api/review…` request the page issues from now on (URLs, in order). */
function recordApiReviewRequests(page) {
  const urls = [];
  page.on('request', (request) => {
    const url = request.url();
    if (/\/api\/review/.test(url)) urls.push(url);
  });
  return urls;
}

function machineOf(url) {
  try { return new URL(url).searchParams.get('machine'); } catch { return null; /* expected: the recorder only holds real request URLs */ }
}

const BOX_DOC_REVIEW = {
  id: 41,
  document: {
    path: '/repo/src/sec.md', relativePath: 'src/sec.md', projectRoot: '/repo',
    line: 1, language: 'md', content: '# Box document\n', blocks: [],
  },
  review: { project_path: '/repo', comments: [] },
};

/** One catch-all review route, branched on pathname — no registration-order coupling. */
async function stubReviewApi(page) {
  await page.route('**/api/review**', (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (pathname === '/api/reviews/file-resolve') {
      return json({
        resolved: { path: '/repo/src/sec.md', relativePath: 'src/sec.md', projectRoot: '/repo', matchKind: 'session-cwd' },
        capabilities: {},
      });
    }
    if (pathname === '/api/reviews/document-review') return json(BOX_DOC_REVIEW);
    if (pathname === '/api/reviews/41/compose') return json({ prompt: 'Review prompt' });
    if (pathname === '/api/reviews/41/comments') return json({ id: 7 });
    return json({ ok: true });
  });
}

test.describe('Cross-box review routing', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('a mirror session routes file-resolve and document-review with machine=box-1', async ({ page }) => {
    await stubReviewApi(page);
    const urls = recordApiReviewRequests(page);

    await page.evaluate(() => {
      window._ctmState.sessions.set('box-doc-session', { meta: { cwd: '/repo', label: 'box mirror', machine: 'box-1' } });
      return window.CTMDocLinks.openReference('src/sec.md:1', window.CTMDocLinks.contextForSession('box-doc-session'));
    });

    await expect.poll(() => page.evaluate(() => window.crState.machine)).toBe('box-1');
    await expect.poll(() => urls.some((url) => url.includes('/api/reviews/document-review'))).toBe(true);

    expect(machineOf(urls.find((url) => url.includes('/api/reviews/file-resolve')))).toBe('box-1');
    expect(machineOf(urls.find((url) => url.includes('/api/reviews/document-review')))).toBe('box-1');
    // The copyable hash carries the machine too (a bare `session` also routes).
    expect(await page.evaluate(() => location.hash)).toContain('machine=box-1');
  });

  test('a hub-local session issues no request carrying machine', async ({ page }) => {
    await stubReviewApi(page);
    const urls = recordApiReviewRequests(page);

    await page.evaluate(() => {
      window._ctmState.sessions.set('local-doc-session', { meta: { cwd: '/repo', label: 'hub local' } });
      return window.CTMDocLinks.openReference('src/sec.md:1', window.CTMDocLinks.contextForSession('local-doc-session'));
    });

    await expect.poll(() => urls.some((url) => url.includes('/api/reviews/document-review'))).toBe(true);
    expect(await page.evaluate(() => window.crState.machine)).toBe('');
    expect(urls.filter((url) => url.includes('machine='))).toEqual([]);
  });

  test('comment add / resolve / delete / compose on a box review all carry machine', async ({ page }) => {
    await stubReviewApi(page);
    await page.evaluate(() => {
      window._ctmState.sessions.set('box-comment-session', { meta: { cwd: '/repo', label: 'box mirror', machine: 'box-1' } });
      return window.CTMDocLinks.openReference('src/sec.md:1', window.CTMDocLinks.contextForSession('box-comment-session'));
    });
    await expect.poll(() => page.evaluate(() => window.crState.reviewId)).toBe(41);

    const urls = recordApiReviewRequests(page);
    await page.evaluate(async () => {
      window.send = () => {}; // the create frame itself is the "Send to new session" subject
      window.confirm = () => true; // "Resolve all" is a confirm-gated bulk action
      const input = document.createElement('input');
      input.id = 'cr-comment-input';
      input.value = 'Please tighten this paragraph.';
      const severity = document.createElement('select');
      severity.id = 'cr-severity-select';
      document.body.append(input, severity);
      await window.CR.saveComment('src/sec.md', 1, 1, 'new'); // POST /reviews/41/comments
      await window.CR.resolveAllComments();                    // PUT /review-comments/7 (the comment saveComment pushed)
      await window.CR.resolveComment(8);                       // PUT /review-comments/8
      await window.CR.reopenComment(9);                        // PUT /review-comments/9
      await window.CR.deleteComment(10);                       // DELETE /review-comments/10
      window.crState.comments = [{ id: 7, status: 'open' }];   // compose needs an open comment
      await window.CR.submitReview();                          // GET /reviews/41/compose + PUT /reviews/41
      input.remove();
      severity.remove();
    });

    const byFragment = (fragment) => urls.filter((url) => url.includes(fragment));
    expect(byFragment('/api/reviews/41/comments')).toHaveLength(1);
    expect(byFragment('/api/review-comments/').length).toBeGreaterThanOrEqual(4);
    expect(byFragment('/api/reviews/41/compose')).toHaveLength(1);
    const commentUrls = urls.filter((url) => /\/api\/reviews\/41\/comments|\/api\/review-comments\/|\/api\/reviews\/41\/compose/.test(url));
    expect(commentUrls.length).toBeGreaterThanOrEqual(6);
    for (const url of commentUrls) expect(machineOf(url), url).toBe('box-1');
  });

  test('Reveal in Finder is absent for a box review and present for a local one', async ({ page }) => {
    const itemsFor = (context) => page.evaluate((ctx) => window.FileContextMenu.targetsForFile('src/sec.js', ctx).map((item) => item.id), context);

    expect(await itemsFor({ machine: 'box-1' })).not.toContain('reveal');
    expect(await itemsFor({})).toContain('reveal');

    await page.evaluate(() => window.FileContextMenu.openMenu(20, 20, 'src/sec.js', { cwd: '/repo', sessionId: 'sess', machine: 'box-1' }));
    await expect(page.locator('.ctm-file-menu-item[data-action="reveal"]')).toHaveCount(0);
    await page.evaluate(() => window.FileContextMenu.closeMenu());

    await page.evaluate(() => window.FileContextMenu.openMenu(20, 20, 'src/sec.js', { cwd: '/repo', sessionId: 'sess' }));
    await expect(page.locator('.ctm-file-menu-item[data-action="reveal"]')).toHaveCount(1);
    await page.evaluate(() => window.FileContextMenu.closeMenu());
  });

  test('"Send to new session" from a box review emits a create frame with machine', async ({ page }) => {
    await stubReviewApi(page);
    await page.evaluate(() => {
      window._ctmState.sessions.set('box-send-session', { meta: { cwd: '/repo', label: 'box mirror', machine: 'box-1' } });
      return window.CR.openDocumentReview('/repo/src/sec.md', 1, { cwd: '/repo', machine: 'box-1' });
    });
    await expect.poll(() => page.evaluate(() => window.crState.reviewId)).toBe(41);

    const frames = await page.evaluate(async () => {
      const sent = [];
      window.send = (frame) => sent.push(frame);
      window.crState.sessionId = null; // force the "new session" branch
      window.crState.comments = [{ id: 7, status: 'open' }];
      await window.CR.submitReview();
      return sent;
    });

    const create = frames.find((frame) => frame.type === 'create');
    expect(create).toBeTruthy();
    expect(create.machine).toBe('box-1');
  });
});
