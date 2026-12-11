'use strict';

const { test, expect } = require('@playwright/test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const {
  getBaseURL,
  openCTM,
  installRenderIsolation,
  restartServer,
} = require('../helpers/terminal-helpers');
const { getServerInfo } = require('../helpers/dev-server');
// Fixture metadata is produced by the PRODUCTION grader/ranker: no hand-written `_tier`
// numbers, and no production render function is asked to fake a ranking.
const SessionSearchUtils = require('../../../public/js/session-search-utils.js');
installRenderIsolation(test);

function json(route, status, body) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

// ── Consumer + activation proof ──
// The merge is proven at the primitive/fusion layer; these two cases prove the CONSUMERS, which require
// a browser: the sidebar's local→server merge and its Cmd-K palette (request-stubbed so the merge
// is observed on both sides of a causal response barrier), and the real GET /api/sessions/search
// against an isolated seeded DB. Assertions read ordered DOM ids; membership is asserted apart
// from order.
const RESUME_QUERY = 'resume';
const RESUME_PROJECT = '/tmp/resume-fixture';
const RESUME_EXACT_ID = 'resume-fixture-0001';
const RESUME_TARGET_ID = 'ctm-idle-resume-0002';
const RESUME_PROVIDERS_ID = 'resume-fixture-0003';
const RESUME_FIXTURE_ID = 'resume-fixture-0004';
const RESUME_DECOY_ID = 'resume-fixture-0005';
const RESUME_AGENT_SESSION_ID = '5e552d07-5e55-4119-84de-2ccd0aa250d0';

// The fixture: exact name, the live slash-delimited target, two stale
// same-word rows that used to outrank it, and a body-only decoy.
function resumeCatalog(nowMs) {
  const ago = (ms) => new Date(nowMs - ms).toISOString();
  const day = 24 * 60 * 60 * 1000;
  return [
    { sessionId: RESUME_EXACT_ID, project: RESUME_PROJECT, cwd: RESUME_PROJECT, title: RESUME_QUERY, aiTitle: RESUME_QUERY, isEmpty: false, userMsgCount: 4, modifiedAt: ago(9 * day), timestamp: ago(9 * day), agent: 'codex' },
    { sessionId: RESUME_TARGET_ID, provisionalId: RESUME_TARGET_ID, agentSessionId: RESUME_AGENT_SESSION_ID, project: RESUME_PROJECT, cwd: RESUME_PROJECT, title: 'idle resume/hung', aiTitle: 'idle resume/hung', isEmpty: false, userMsgCount: 31, modifiedAt: ago(30000), timestamp: ago(30000), agent: 'codex' },
    { sessionId: RESUME_PROVIDERS_ID, project: RESUME_PROJECT, cwd: RESUME_PROJECT, title: 'resume - providers', aiTitle: 'resume - providers', isEmpty: false, userMsgCount: 6, modifiedAt: ago(60 * day), timestamp: ago(60 * day), agent: 'codex' },
    { sessionId: RESUME_FIXTURE_ID, project: RESUME_PROJECT, cwd: RESUME_PROJECT, title: 'resume authority', aiTitle: 'resume authority', isEmpty: false, userMsgCount: 2, modifiedAt: ago(800 * day), timestamp: ago(800 * day), agent: 'codex' },
    { sessionId: RESUME_DECOY_ID, project: '/tmp/outage-fixture', cwd: '/tmp/outage-fixture', title: 'provider outage triage', aiTitle: 'provider outage triage', firstMessage: 'resume the worker after the outage', isEmpty: false, userMsgCount: 3, modifiedAt: ago(40 * day), timestamp: ago(40 * day), agent: 'codex' },
  ];
}

// A truthful server response: the production ranker, with this test's own clock and live predicate.
function resumeServerPayload(catalog, { nowMs, liveId }) {
  return {
    mode: 'smart',
    results: SessionSearchUtils.rankLocalSessionHits(catalog, RESUME_QUERY, {
      isLive: (session) => session.sessionId === liveId,
      updatedAtMs: (session) => Date.parse(session.modifiedAt),
      nowMs,
      phrases: [],
    }),
    total: catalog.length,
    sources: { metadata: catalog.length },
  };
}

function orderedRowIds(page) {
  return page.$$eval('#recent-session-list .recent-item', (rows) => rows.map((row) => row.getAttribute('data-session-id')));
}

async function servedHelperDigests(page) {
  const served = await (await page.request.get(`${getBaseURL()}/js/session-search-utils.js`)).text();
  const sourcePath = path.join(__dirname, '..', '..', '..', 'public', 'js', 'session-search-utils.js');
  return {
    assetDigest: crypto.createHash('sha256').update(served).digest('hex'),
    sourceDigest: crypto.createHash('sha256').update(fs.readFileSync(sourcePath, 'utf8')).digest('hex'),
  };
}

test.describe('Session search', () => {
  // The title-display and sort toggles persist as server-side UI prefs shared by every later test
  // (and spec); put the defaults back so no test inherits another's "AI titles off" / "sort by name".
  test.afterEach(async ({ page }) => {
    await page.evaluate(() => (typeof savePrefs === 'function' ? savePrefs({ show_titles: true, session_sort: 'recent', project_filter: '', agent_filter: '' }) : null)).catch(() => {});
  });

  test('uses smart search by default for descriptive queries', async ({ page }) => {
    let searchUrl = '';
    let releaseRecentSessions;
    const recentSessionsGate = new Promise((resolve) => { releaseRecentSessions = resolve; });
    const semanticSession = {
      sessionId: 'semantic-rendering-1111',
      project: '/Users/example-tester/ws/project',
      cwd: '/Users/example-tester/ws/project',
      projectEntry: '',
      firstMessage: 'debug terminal refresh',
      title: 'Rendering refresh regression',
      aiTitle: 'Rendering refresh regression',
      isEmpty: false,
      userMsgCount: 8,
      modifiedAt: '2026-05-01T18:00:00.000Z',
      fileModifiedAt: '2026-05-01T18:00:00.000Z',
      timestamp: '2026-05-01T18:00:00.000Z',
      gitBranch: 'main',
      fileSize: 4096,
      agent: 'codex',
      _score: 0.05,
      _matchField: 'semantic',
      _matchSnippet: 'Terminal rendering broke after switching tabs and needed a reflow.',
    };

    await page.route('**/api/recent-sessions**', async (route) => {
      await recentSessionsGate;
      return json(route, 200, {
        sessions: [],
        lastActiveProject: null,
      });
    });
    await page.route('**/api/sessions/search**', route => {
      searchUrl = route.request().url();
      return json(route, 200, {
        mode: 'smart',
        results: [semanticSession],
        total: 1,
        sources: { semantic: 1, analysisFts: 0, messageFts: 0, ids: 0, metadata: 0, codex: 0 },
        semantic: { available: true, model: 'nomic-embed-text', embeddedSessions: 1 },
      });
    });

    await openCTM(page);
    await expect(page.locator('#ai-search-btn')).toHaveCount(0);
    await page.locator('#recent-search').fill('session where rendering broke after switching tabs');

    await expect(page.locator('#recent-session-list .recent-item')).toHaveCount(1);
    await expect(page.locator('#recent-session-list .recent-item')).toContainText('Rendering refresh regression');
    await expect(page.locator('#recent-session-list .search-match-ctx')).toContainText('Semantic');
    const recentSessionsResponse = page.waitForResponse(response => response.url().includes('/api/recent-sessions'));
    releaseRecentSessions();
    await recentSessionsResponse;
    await expect(page.locator('#recent-session-list .recent-item')).toHaveCount(1);
    await expect(page.locator('#recent-session-list .recent-item')).toContainText('Rendering refresh regression');
    expect(searchUrl).toContain('api/sessions/search');
    expect(searchUrl).toContain('session%20where%20rendering%20broke%20after%20switching%20tabs');
  });

  test('keeps exact-title tier first and re-searches after sort or title-display changes', async ({ page }) => {
    const consoleErrors = [];
    const pageErrors = [];
    let searchRequests = 0;
    page.on('console', message => {
      if (
        message.type() === 'error'
        && /session-search|uncaught|typeerror|referenceerror/i.test(message.text())
      ) consoleErrors.push(message.text());
    });
    page.on('pageerror', error => pageErrors.push(error.message));

    const exactTitle = {
      sessionId: 'memda-main-exact',
      project: '/Users/example-tester/ws/project',
      cwd: '/Users/example-tester/ws/project',
      firstMessage: 'maintain the primary Memda session',
      title: 'memda main',
      aiTitle: 'memda main',
      userRenamed: true,
      isEmpty: false,
      userMsgCount: 3,
      modifiedAt: '2026-05-01T10:00:00.000Z',
      timestamp: '2026-05-01T10:00:00.000Z',
      agent: 'claude',
      _tier: 95,
      _score: 0.01,
      _matchField: 'title',
      _matchSnippet: 'memda main',
      _titleMatchClass: 'exact',
      _isExactTitle: true,
    };
    const bodyMatch = {
      sessionId: 'memda-coding-body',
      project: '/Users/example-tester/ws/project/.claude/worktrees/memda-coding',
      cwd: '/Users/example-tester/ws/project/.claude/worktrees/memda-coding',
      firstMessage: 'work on Memda coding',
      title: 'memda coding',
      aiTitle: 'memda coding',
      userRenamed: true,
      isEmpty: false,
      userMsgCount: 38,
      modifiedAt: '2026-07-29T10:00:00.000Z',
      timestamp: '2026-07-29T10:00:00.000Z',
      agent: 'claude',
      _tier: 92,
      _score: 0.9,
      _matchField: 'message',
      _matchSnippet: 'the memda main process',
      _messageStrong: true,
    };

    await page.route('**/api/recent-sessions**', route => json(route, 200, {
      sessions: [],
      lastActiveProject: null,
    }));
    await page.route('**/api/sessions/search**', route => {
      searchRequests++;
      return json(route, 200, {
        results: [exactTitle, bodyMatch],
        total: 2,
      });
    });

    await openCTM(page);
    await page.locator('#recent-search').fill('memda main');
    await expect.poll(() => searchRequests).toBe(1);
    await expect(page.locator('#recent-session-list .recent-item').first())
      .toHaveAttribute('data-session-id', exactTitle.sessionId);

    await page.locator('#sort-filter').selectOption('name');
    await expect.poll(() => searchRequests).toBe(2);
    await expect(page.locator('#recent-session-list .recent-item').first())
      .toHaveAttribute('data-session-id', exactTitle.sessionId);

    await page.locator('#show-titles').evaluate((checkbox) => {
      checkbox.checked = false;
      checkbox.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await expect.poll(() => searchRequests).toBe(3);
    await expect(page.locator('#recent-session-list .recent-item').first())
      .toHaveAttribute('data-session-id', exactTitle.sessionId);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('explains active filters when search has no visible matches', async ({ page }) => {
    await page.route('**/api/recent-sessions**', route => json(route, 200, {
      sessions: [{
        sessionId: 'codex-other-1111',
        project: '/Users/example-tester/ws/project',
        cwd: '/Users/example-tester/ws/project',
        projectEntry: '',
        firstMessage: 'debug session status',
        title: 'status',
        aiTitle: 'status',
        isEmpty: false,
        userMsgCount: 1,
        modifiedAt: '2026-05-01T18:00:00.000Z',
        fileModifiedAt: '2026-05-01T18:00:00.000Z',
        timestamp: '2026-05-01T18:00:00.000Z',
        gitBranch: 'main',
        fileSize: 2048,
        agent: 'codex',
      }],
      lastActiveProject: null,
    }));
    await page.route('**/api/sessions/search**', route => json(route, 200, {
      results: [],
      total: 0,
    }));

    await openCTM(page);
    await page.locator('#model-filter').selectOption('codex');
    await page.locator('#recent-search').fill('$publish');

    await expect(page.locator('#recent-session-list')).toContainText('No sessions found');
    await expect(page.locator('#recent-session-list')).toContainText('searching as "publish"');
    await expect(page.locator('#recent-session-list')).toContainText('agent Codex');
  });

  test('normalizes skill and slash-command prefixes in recent-session search', async ({ page }) => {
    const publishSession = {
      sessionId: 'codex-publish-1111',
      project: '/Users/example-tester/ws/project',
      cwd: '/Users/example-tester/ws/project',
      projectEntry: '',
      firstMessage: '/publish CTM',
      title: 'Publish CTM',
      aiTitle: 'Publish CTM',
      isEmpty: false,
      userMsgCount: 1,
      modifiedAt: '2026-05-01T18:00:00.000Z',
      fileModifiedAt: '2026-05-01T18:00:00.000Z',
      timestamp: '2026-05-01T18:00:00.000Z',
      gitBranch: 'main',
      fileSize: 2048,
      agent: 'codex',
    };

    await page.route('**/api/recent-sessions**', route => json(route, 200, {
      sessions: [publishSession],
      lastActiveProject: null,
    }));
    await page.route('**/api/sessions/search**', route => json(route, 200, {
      results: [{
        ...publishSession,
        _score: 0.05,
        _matchField: 'firstMessage',
        _matchSnippet: '/publish CTM',
      }],
      total: 1,
    }));

    await openCTM(page);
    await page.locator('#model-filter').selectOption('codex');
    await page.locator('#recent-search').fill('$publish');

    await expect(page.locator('#recent-session-list .recent-item')).toHaveCount(1);
    await expect(page.locator('#recent-session-list .recent-item')).toContainText('Publish CTM');
    await expect(page.locator('#search-count-badge')).toHaveText('1 found');
  });

  test('searches quoted CTM session URLs as direct identity hits', async ({ page }) => {
    const targetId = '5e551477-5e55-4b42-8416-61676dc09cec';
    let searchUrl = '';
    const directSession = {
      sessionId: targetId,
      provisionalId: targetId,
      project: '/Users/example-tester/ws/project',
      cwd: '/Users/example-tester/ws/project',
      projectEntry: '',
      firstMessage: 'target session',
      title: 'Target Session',
      aiTitle: 'Target Session',
      isEmpty: true,
      userMsgCount: 0,
      modifiedAt: '2026-05-01T18:00:00.000Z',
      fileModifiedAt: '2026-05-01T18:00:00.000Z',
      timestamp: '2026-05-01T18:00:00.000Z',
      gitBranch: 'main',
      fileSize: 0,
      agent: 'codex',
      _score: 0.13,
      _matchField: 'session_id',
      _matchSnippet: targetId,
    };

    await page.route('**/api/recent-sessions**', route => json(route, 200, {
      sessions: [],
      lastActiveProject: null,
    }));
    await page.route('**/api/sessions/search**', route => {
      searchUrl = route.request().url();
      return json(route, 200, {
        results: [directSession],
        total: 1,
        sources: { ids: 1, references: 0 },
      });
    });

    await openCTM(page);
    await page.locator('#recent-search').fill(`"http://localhost:3456/#session=${targetId}"`);

    await expect(page.locator('#recent-session-list .recent-item')).toHaveCount(1);
    await expect(page.locator('#recent-session-list .recent-item')).toContainText('Target Session');
    await expect(page.locator('#recent-session-list .search-match-ctx')).toContainText('Session ID');
    await expect(page.locator('#recent-session-list .search-match-ctx')).toContainText('shown despite current filters');
    expect(searchUrl).toContain(encodeURIComponent(`#session=${targetId}`));
  });

  test('shows sessions that mention a searched CTM session URL', async ({ page }) => {
    const targetId = '5e551477-5e55-4b42-8416-61676dc09cec';
    const referenceSession = {
      sessionId: 'ref-session-1111',
      project: '/Users/example-tester/ws/project',
      cwd: '/Users/example-tester/ws/project',
      projectEntry: '',
      firstMessage: `Look at http://localhost:3456/#session=${targetId}`,
      title: 'Reference Session',
      aiTitle: 'Reference Session',
      isEmpty: false,
      userMsgCount: 2,
      modifiedAt: '2026-05-01T19:00:00.000Z',
      fileModifiedAt: '2026-05-01T19:00:00.000Z',
      timestamp: '2026-05-01T19:00:00.000Z',
      gitBranch: 'main',
      fileSize: 2048,
      agent: 'codex',
      hostname: os.hostname(),
      _score: 0.09,
      _matchField: 'session_reference',
      _matchSnippet: `Prompt linked http://localhost:3456/#session=${targetId}`,
    };

    await page.route('**/api/recent-sessions**', route => json(route, 200, {
      sessions: [],
      lastActiveProject: null,
    }));
    await page.route('**/api/sessions/search**', route => json(route, 200, {
      results: [referenceSession],
      total: 1,
      sources: { ids: 0, references: 1 },
    }));

    await openCTM(page);
    await page.locator('#recent-search').fill(targetId);

    await expect(page.locator('#recent-session-list .recent-item')).toHaveCount(1);
    await expect(page.locator('#recent-session-list .recent-item')).toContainText('Reference Session');
    await expect(page.locator('#recent-session-list .search-match-ctx')).toContainText('Mentions this session');
  });

  test('dedupes one conversation when server search and live tab use different ids', async ({ page }) => {
    const agentId = '5e552d07-5e55-4119-84de-2ccd0aa250d0';
    const ctmId = 'ctm-tab-9999';
    const project = '/Users/example-tester/ws/project/.claude/worktrees/opencode';
    const staleRecentRow = {
      sessionId: agentId,
      project,
      cwd: project,
      projectEntry: '',
      firstMessage: '$example-skill-analysis https://github.com/example-org/example-repo',
      title: 'opencode',
      aiTitle: 'opencode',
      isEmpty: false,
      userMsgCount: 17,
      modifiedAt: '2026-04-30T18:00:00.000Z',
      fileModifiedAt: '2026-04-30T18:00:00.000Z',
      timestamp: '2026-04-30T08:00:00.000Z',
      gitBranch: 'codex-evaluation',
      fileSize: 18494,
      agent: 'codex',
    };
    const linkedServerRow = {
      ...staleRecentRow,
      provisionalId: ctmId,
      agentSessionId: agentId,
      _score: 0.05,
      _matchField: 'title',
      _matchSnippet: 'opencode',
    };

    await page.route('**/api/recent-sessions**', route => json(route, 200, {
      sessions: [staleRecentRow],
      lastActiveProject: null,
    }));
    await page.route('**/api/sessions/search**', route => json(route, 200, {
      results: [linkedServerRow],
      total: 1,
    }));

    await openCTM(page);
    await page.evaluate(({ ctmId, agentId, project }) => {
      window._ctmState.sessions.set(ctmId, {
        id: ctmId,
        label: 'opencode',
        meta: {
          label: 'opencode',
          cmd: 'codex',
          cwd: project,
          agentSessionId: agentId,
          createdAt: Date.now(),
        },
      });
    }, { ctmId, agentId, project });

    await page.locator('#recent-search').fill('opencode');
    await expect(page.locator('#recent-session-list .recent-item')).toHaveCount(1);
    await expect(page.locator('#search-count-badge')).toHaveText('1 found');
    await expect(page.locator('#recent-session-list .recent-item')).toContainText('opencode');
  });

  test('returns analysis title hits from the real search endpoint for singular and plural queries', async ({ page }) => {
    const sessionId = '5e554a9b-5e55-4ab6-8127-0ca9d8fd606f';
    // The core/telemetry domain split is default-ON: ctm_sessions lives in core.db and the
    // session_analyses tables in telemetry.db (lib/db-domains.js), not in task-manager.db.
    const coreDbPath = path.join(getServerInfo().dataDir, 'core.db');
    const telemetryDbPath = path.join(getServerInfo().dataDir, 'telemetry.db');
    let analysisRowid = null;
    const seedCore = new Database(coreDbPath);
    try {
      seedCore.prepare(`
        INSERT OR REPLACE INTO ctm_sessions(id, provider, project_path, cwd, title, created_at, updated_at)
        VALUES (?, 'codex', '/tmp/search-fixture', '/tmp/search-fixture', 'Images archive', ?, ?)
      `).run(sessionId, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    } finally {
      seedCore.close();
    }
    const seed = new Database(telemetryDbPath);
    try {
      seed.prepare(`
        INSERT OR REPLACE INTO session_analyses(
          ctm_session_id, project, title, summary, topics, skills_used,
          first_message, session_modified_at, analyzed_at
        ) VALUES (?, '/tmp/search-fixture', 'Images archive', '', '[]', '[]', '', ?, ?)
      `).run(sessionId, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      analysisRowid = seed.prepare(
        'SELECT rowid FROM session_analyses WHERE ctm_session_id = ?'
      ).get(sessionId).rowid;
      seed.prepare('DELETE FROM session_analyses_fts WHERE rowid = ?').run(analysisRowid);
      seed.prepare(`
        INSERT INTO session_analyses_fts(
          rowid, title, summary, topics, category, skills_used, first_message, project
        ) VALUES (?, 'Images archive', '', '', '', '', '', '/tmp/search-fixture')
      `).run(analysisRowid);
    } finally {
      seed.close();
    }

    try {
      await openCTM(page);
      for (const query of ['image', 'images']) {
        const response = await page.request.get(
          `${getBaseURL()}/api/sessions/search?q=${encodeURIComponent(query)}&limit=50`,
        );
        expect(response.ok()).toBeTruthy();
        const payload = await response.json();
        const hit = payload.results.find((row) => row.sessionId === sessionId);
        expect(hit, `${query} should return the seeded analysis title`).toBeTruthy();
        expect(
          hit.source,
          JSON.stringify({ sources: payload.sources, hit }, null, 2),
        ).toBe('analysisFts');
        expect(hit._matchField).toBe('title');
      }
    } finally {
      const cleanupTelemetry = new Database(telemetryDbPath);
      try {
        if (analysisRowid != null) {
          cleanupTelemetry.prepare('DELETE FROM session_analyses_fts WHERE rowid = ?').run(analysisRowid);
        }
        cleanupTelemetry.prepare('DELETE FROM session_analyses WHERE ctm_session_id = ?').run(sessionId);
      } finally {
        cleanupTelemetry.close();
      }
      const cleanupCore = new Database(coreDbPath);
      try {
        cleanupCore.prepare('DELETE FROM ctm_sessions WHERE id = ?').run(sessionId);
      } finally {
        cleanupCore.close();
      }
    }
  });

  test('reports deep-search failure and keeps recent local matches visible', async ({ page }) => {
    const localSession = {
      sessionId: 'recent-images-1111',
      project: '/Users/example-tester/ws/project',
      cwd: '/Users/example-tester/ws/project',
      projectEntry: '',
      firstMessage: 'review image handling',
      title: 'images',
      aiTitle: 'images',
      isEmpty: false,
      userMsgCount: 2,
      modifiedAt: '2026-05-01T18:00:00.000Z',
      fileModifiedAt: '2026-05-01T18:00:00.000Z',
      timestamp: '2026-05-01T18:00:00.000Z',
      gitBranch: 'main',
      fileSize: 2048,
      agent: 'codex',
    };
    await page.route('**/api/recent-sessions**', route => json(route, 200, {
      sessions: [localSession],
      lastActiveProject: null,
    }));
    await page.route('**/api/sessions/search**', route => json(route, 503, {
      error: 'search worker unavailable',
    }));

    await openCTM(page);
    await page.locator('#recent-search').fill('images');

    await expect(page.locator('#recent-session-list .recent-item')).toHaveCount(1);
    await expect(page.locator('#recent-session-list .recent-item')).toContainText('images');
    await expect(page.locator('#toast-container .toast')).toContainText('Search degraded');
    await expect(page.locator('#toast-container .toast')).toContainText('showing recent only');
  });

  test('separator title stays second through local search, server merge, aliasing and palette', async ({ page }, testInfo) => {
    const nowMs = Date.now();
    const catalog = resumeCatalog(nowMs);
    const expectedIds = catalog.map(row => row.sessionId);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error' && /session-search|uncaught|typeerror|referenceerror/i.test(message.text())) errors.push(message.text());
    });
    let releaseSearch;
    let searchRound = 0;
    let completedRound = 0;
    await page.route('**/api/recent-sessions**', route => json(route, 200, { sessions: catalog, lastActiveProject: null }));
    await page.route('**/api/sessions/search**', async route => {
      const query = new URL(route.request().url()).searchParams.get('q');
      if (query !== RESUME_QUERY) return json(route, 200, { results: [], total: 0 });
      const round = ++searchRound;
      await new Promise(resolve => { releaseSearch = resolve; });
      let rows = catalog;
      if (round === 2) rows = catalog.filter(row => row.sessionId !== RESUME_TARGET_ID);
      if (round === 3) rows = catalog.map(row => row.sessionId === RESUME_TARGET_ID
        ? { ...row, sessionId: RESUME_AGENT_SESSION_ID, provisionalId: RESUME_TARGET_ID }
        : row);
      await json(route, 200, resumeServerPayload(rows, { nowMs, liveId: RESUME_TARGET_ID }));
      completedRound = round;
    });
    try {
      await openCTM(page);
      await page.waitForFunction(target => allRecentSessions.some(row => row.sessionId === target), RESUME_TARGET_ID);
      await page.evaluate(({ id, agentId, nowMs, project }) => {
        window._ctmState.sessions.set(id, {
          id, label: 'idle resume/hung',
          meta: { label: 'idle resume/hung', cmd: 'codex', cwd: project, agentSessionId: agentId, createdAt: nowMs },
        });
      }, { id: RESUME_TARGET_ID, agentId: RESUME_AGENT_SESSION_ID, nowMs, project: RESUME_PROJECT });
      const input = page.locator('#recent-search');
      const captures = [];
      for (let round = 1; round <= 3; round++) {
        await input.fill('');
        await input.pressSequentially(RESUME_QUERY);
        await expect.poll(() => searchRound).toBe(round);
        await expect.poll(() => orderedRowIds(page)).toEqual(expectedIds);
        await expect(page.locator(`[data-active-session-id="${RESUME_TARGET_ID}"] .recent-active-badge`)).toHaveCount(1);
        releaseSearch();
        await expect.poll(() => completedRound).toBe(round);
        await page.waitForFunction(() => _serverSearchActive && _lastServerSearchQuery === 'resume');
        const mergedIds = round === 3 ? expectedIds.map(id => id === RESUME_TARGET_ID ? RESUME_AGENT_SESSION_ID : id) : expectedIds;
        await expect.poll(() => orderedRowIds(page)).toEqual(mergedIds);
        await expect(page.locator(`[data-active-session-id="${RESUME_TARGET_ID}"]`)).toHaveCount(1);
        await expect(page.locator(`[data-active-session-id="${RESUME_TARGET_ID}"] .recent-active-badge`)).toHaveCount(1);
        captures.push({ round, ids: await orderedRowIds(page) });
      }
      await page.screenshot({ path: testInfo.outputPath('separator-sidebar.png') });
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
      await expect(page.locator('#session-palette-input')).toBeVisible();
      await page.locator('#session-palette-input').pressSequentially(RESUME_QUERY);
      await expect.poll(() => page.evaluate(() => _sessionPaletteItems.filter(row => row.kind === 'active').map(row => row.sessionId))).toEqual([RESUME_TARGET_ID]);
      await expect.poll(() => page.evaluate(() => _sessionPaletteItems.filter(row => row.kind === 'recent')[0]?.sessionId)).toBe(RESUME_EXACT_ID);
      const digests = await servedHelperDigests(page);
      expect(digests.assetDigest).toBe(digests.sourceDigest);
      expect(errors).toEqual([]);
      await testInfo.attach('separator-consumer-evidence', { body: JSON.stringify({ port: getServerInfo().port, captures, digests, errors }, null, 2), contentType: 'application/json' });
      await page.keyboard.press('Escape');
    } finally {
      releaseSearch?.();
    }
  });

  test('real search API grades separator names after an isolated seeded restart', async ({ page }, testInfo) => {
    const catalog = resumeCatalog(Date.now());
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    let seededDataDir;
    const seed = dataDir => {
      seededDataDir = dataDir;
      const core = new Database(path.join(dataDir, 'core.db'));
      try {
        for (const row of catalog) {
          const agentId = row.sessionId === RESUME_TARGET_ID ? RESUME_AGENT_SESSION_ID : row.sessionId + '-agent';
          core.prepare('INSERT OR REPLACE INTO ctm_sessions(id,provider,project_path,cwd,title,user_renamed,created_at,updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)')
            .run(row.sessionId, 'codex', row.project, row.cwd, row.title, row.timestamp, row.modifiedAt);
          core.prepare('INSERT OR REPLACE INTO agent_sessions(agent_session_id,ctm_session_id,provider,project_path,first_message,modified_at,file_size,user_msg_count) VALUES (?, ?, ?, ?, ?, ?, 4096, 4)')
            .run(agentId, row.sessionId, 'codex', row.project, row.firstMessage || 'fixture conversation', row.modifiedAt);
        }
      } finally { core.close(); }
    };
    try {
      await restartServer({ beforeSpawn: seed });
      await openCTM(page);
      const response = await page.request.get(`${getBaseURL()}/api/sessions/search?q=resume&limit=50`);
      expect(response.ok()).toBeTruthy();
      const payload = await response.json();
      const target = payload.results.find(row => row.sessionId === RESUME_TARGET_ID);
      expect(target).toBeTruthy();
      expect(target._titleGrade).toBe('word');
      expect(target._tier).toBe(SessionSearchUtils.SEARCH_TIER.TITLE_WORD);
      expect(payload.results[0].sessionId).toBe(RESUME_EXACT_ID);
      const targetIndex = payload.results.findIndex(row => row.sessionId === RESUME_TARGET_ID);
      const decoyIndex = payload.results.findIndex(row => row.sessionId === RESUME_DECOY_ID);
      expect(decoyIndex).toBeGreaterThan(targetIndex);
      const identityResponse = await page.request.get(`${getBaseURL()}/api/sessions/search?q=${RESUME_AGENT_SESSION_ID}&limit=50`);
      expect(identityResponse.ok()).toBeTruthy();
      const identityPayload = await identityResponse.json();
      expect(identityPayload.results[0].sessionId).toBe(RESUME_TARGET_ID);
      expect(identityPayload.results[0]._tier).toBe(SessionSearchUtils.SEARCH_TIER.ID);
      await page.locator('#recent-search').pressSequentially(RESUME_QUERY);
      await expect(page.locator(`.recent-item[data-session-id="${RESUME_TARGET_ID}"]`)).toHaveCount(1);
      await page.screenshot({ path: testInfo.outputPath('separator-real-api.png') });
      const digests = await servedHelperDigests(page);
      expect(digests.assetDigest).toBe(digests.sourceDigest);
      expect(errors).toEqual([]);
      await testInfo.attach('separator-api-evidence', { body: JSON.stringify({ port: getServerInfo().port, digests, results: payload.results.map(row => ({ id: row.sessionId, tier: row._tier, grade: row._titleGrade })), identity: identityPayload.results[0].sessionId, errors }, null, 2), contentType: 'application/json' });
    } finally {
      if (seededDataDir) {
        const core = new Database(path.join(seededDataDir, 'core.db'));
        try {
          for (const row of catalog) {
            core.prepare('DELETE FROM agent_sessions WHERE ctm_session_id=?').run(row.sessionId);
            core.prepare('DELETE FROM ctm_sessions WHERE id=?').run(row.sessionId);
          }
        } finally { core.close(); }
      }
    }
  });
});
