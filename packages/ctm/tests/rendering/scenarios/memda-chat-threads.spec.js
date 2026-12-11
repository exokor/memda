// @ts-check

// The Memda chat is a THREADED native view
// (public/js/memda/views/chat.js) — the list is Home first, then pinned, then
// updated_at_ms desc, archived behind the toggle — and the conversation is the
// shared module, parameterized by thread through
// MemdaChatConversation.mount(container, ctx, threadId).
//
// This replaces the parentUuid branch-tree spec: edit-and-branch and
// the sibling pager from the Memda chat (the /chat/branches server routes stay,
// for CTM's session view), so `md-branch` / `_switchBranch` must not come back.

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const THREADS = [
  { id: 'default', title: 'Home', kind: 'home', ref: null, pinned: 0, archived: false, created_at_ms: 1, updated_at_ms: 100 },
  { id: 'chat-pinned', title: 'Pinned review notes', kind: 'chat', ref: null, pinned: 1, archived: false, created_at_ms: 2, updated_at_ms: 200 },
  { id: 'chat-newest', title: 'Newest chat', kind: 'chat', ref: null, pinned: 0, archived: false, created_at_ms: 3, updated_at_ms: 900 },
  { id: 'chat-archived', title: 'Archived chat', kind: 'chat', ref: null, pinned: 0, archived: true, created_at_ms: 4, updated_at_ms: 800 },
];

const HISTORY = {
  default: [
    { id: 'u1', role: 'user', content: 'HOME-P' },
    { id: 'a1', role: 'assistant', content: 'HOME-A' },
  ],
  'chat-newest': [
    { id: 'u2', role: 'user', content: 'NEWEST-P' },
    { id: 'a2', role: 'assistant', content: 'NEWEST-A' },
  ],
  'chat-pinned': [
    { id: 'u3', role: 'user', content: 'PINNED-P' },
    { id: 'a3', role: 'assistant', content: 'PINNED-A' },
  ],
};

async function routeChat(page, opts = {}) {
  const threads = (opts.threads || THREADS).map((t) => ({ ...t }));
  await page.route('**/api/setup/status**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ memda_model: 'fake', memda_provider: 'fake' }) }));
  await page.route('**/api/memda/location/status**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: {} }) }));

  await page.route('**/api/memda/chat/threads**', async (route) => {
    const request = route.request();
    const method = request.method();
    if (method === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ threads }) });
      return;
    }
    const body = request.postDataJSON() || {};
    await page.evaluate((entry) => {
      window.__chatThreadCalls = window.__chatThreadCalls || [];
      window.__chatThreadCalls.push(entry);
    }, { method, url: request.url(), body });
    if (method === 'POST') {
      const created = { id: 'chat-created', title: 'New chat', kind: 'chat', ref: null, pinned: 0, archived: false, created_at_ms: 10, updated_at_ms: 1000 };
      threads.push(created);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ thread: created }) });
      return;
    }
    const id = decodeURIComponent(String(request.url()).split('/chat/threads/')[1].split('?')[0]);
    const existing = threads.find((t) => t.id === id) || { id };
    Object.assign(existing, body);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ thread: existing }) });
  });

  await page.route('**/api/memda/chat/history**', async (route) => {
    const url = new URL(route.request().url());
    const sessionId = url.searchParams.get('session_id');
    await page.evaluate((sid) => {
      window.__chatHistoryRequests = window.__chatHistoryRequests || [];
      window.__chatHistoryRequests.push(sid);
    }, sessionId);
    const data = (opts.history || HISTORY)[sessionId] || [];
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
}

async function openChat(page) {
  await openCTM(page);
  await page.evaluate(() => { window.location.hash = '#memda'; });
  await page.waitForSelector('#memda-panel.active #memda-body');
  await page.evaluate(() => window.MD.showView('chat'));
  await page.waitForSelector('.memda-chat .md-chat-threads');
}

function rowIds(page) {
  return page.$$eval('.md-chat-thread', (rows) => rows.map((r) => r.dataset.memdaThreadId));
}

test.describe('Memda chat — threads', () => {
  test('lists Home, then pinned, then updated_at_ms desc, and hides archived behind the toggle', async ({ page }) => {
    await routeChat(page);
    await openChat(page);

    await expect.poll(() => rowIds(page)).toEqual(['default', 'chat-pinned', 'chat-newest']);
    await expect(page.locator('.md-chat-thread[data-memda-thread-id="default"] .md-chat-thread-kind')).toHaveText('Home');
    await expect(page.locator('.md-chat-thread[data-memda-thread-id="chat-pinned"]')).toHaveAttribute('data-pinned', '1');
    await expect(page.locator('.md-chat-thread[data-memda-thread-id="chat-archived"]')).toHaveCount(0);

    await page.locator('.md-chat-archived-box').check();
    await expect.poll(() => rowIds(page)).toEqual(['default', 'chat-pinned', 'chat-newest', 'chat-archived']);
    await page.locator('.md-chat-archived-box').uncheck();
    await expect.poll(() => rowIds(page)).toEqual(['default', 'chat-pinned', 'chat-newest']);
  });

  test('selecting a thread loads that thread\'s history, and thread B never shows thread A', async ({ page }) => {
    await routeChat(page);
    await openChat(page);

    // Home is the initial thread.
    await expect(page.locator('#memda-chat-messages')).toContainText('HOME-P');

    await page.locator('.md-chat-thread[data-memda-thread-id="chat-newest"] .md-chat-thread-open').click();
    await expect(page.locator('#memda-chat-messages')).toContainText('NEWEST-P');
    await expect(page.locator('#memda-chat-messages')).toContainText('NEWEST-A');
    await expect(page.locator('#memda-chat-messages')).not.toContainText('HOME-P');

    const requests = await page.evaluate(() => window.__chatHistoryRequests || []);
    expect(requests).toContain('chat-newest');
    expect(requests).toContain('default');

    await page.locator('.md-chat-thread[data-memda-thread-id="chat-pinned"] .md-chat-thread-open').click();
    await expect(page.locator('#memda-chat-messages')).toContainText('PINNED-P');
    await expect(page.locator('#memda-chat-messages')).not.toContainText('NEWEST-P');
  });

  test('new / rename / pin / archive reach the thread routes; Home is not renameable or archivable', async ({ page }) => {
    await routeChat(page);
    await openChat(page);

    // Home first: both actions are disabled and send nothing.
    await expect(page.locator('[data-memda-chat-action="rename"]')).toBeDisabled();
    await expect(page.locator('[data-memda-chat-action="archive"]')).toBeDisabled();

    await page.locator('.md-chat-thread[data-memda-thread-id="chat-newest"] .md-chat-thread-open').click();
    await page.locator('[data-memda-chat-action="rename"]').click();
    await page.locator('.md-chat-rename-input').fill('Renamed thread');
    await page.locator('[data-memda-chat-action="rename-save"]').click();
    await page.locator('[data-memda-chat-action="pin"]').click();
    await page.locator('[data-memda-chat-action="archive"]').click();
    await page.locator('[data-memda-chat-action="new"]').click();

    await expect.poll(async () => page.evaluate(() => (window.__chatThreadCalls || []).map((c) => [c.method, c.url.split('/api/memda')[1], c.body])))
      .toEqual([
        ['PATCH', '/chat/threads/chat-newest', { title: 'Renamed thread' }],
        ['PATCH', '/chat/threads/chat-newest', { pinned: true }],
        ['PATCH', '/chat/threads/chat-newest', { archived: true }],
        ['POST', '/chat/threads', {}],
      ]);
  });

  test('Sources (n) + the stop chip render on the assistant turn, escaped', async ({ page }) => {
    await routeChat(page, {
      threads: [
        { id: 'default', title: 'Home', kind: 'home', pinned: 0, archived: false, updated_at_ms: 100 },
      ],
      history: {
        default: [
          { id: 'u1', role: 'user', content: 'SOURCES-P' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'SOURCES-A',
            context_sources: [
              { type: 'knowledge', id: 'k1', label: 'Release process' },
              { type: 'memory', id: 'm1', label: '<img src=x onerror="alert(1)">', via: 'brain' },
            ],
            stop_reason: 'tool_budget',
          },
        ],
      },
    });
    await openChat(page);

    const details = page.locator('#memda-chat-messages .md-sources');
    await expect(details).toHaveCount(1);
    await expect(details.locator('summary')).toHaveText(/Sources \(2\)/);
    await expect(details).not.toHaveAttribute('open', '');
    await expect(page.locator('#memda-chat-messages .md-stop-chip')).toHaveText(/Stopped: tool budget reached/);

    await details.locator('summary').click();
    await expect(details.locator('.md-source-label').nth(1)).toHaveText('<img src=x onerror="alert(1)">');
    // Hostile label is inert: it is text, not a node.
    await expect(page.locator('#memda-chat-messages .md-source-label img')).toHaveCount(0);
  });

  test('an unlisted review-<ctmSessionId> thread opens as a Review thread', async ({ page }) => {
    await routeChat(page);
    await openChat(page);

    await page.evaluate(() => window.openMemdaChatThread('ctm-42'));
    await expect(page.locator('.md-chat-kind')).toHaveText('Review');
    await expect(page.locator('.md-chat-conversation')).toHaveAttribute('data-memda-thread-id', 'review-ctm-42');
    await expect.poll(async () => page.evaluate(() => (window.__chatHistoryRequests || []).includes('review-ctm-42'))).toBe(true);
  });

  test('the branch UI never comes back', async ({ page }) => {
    await routeChat(page);
    await openChat(page);
    await expect(page.locator('.md-branch-nav, .md-branch-btn, .md-branch-label')).toHaveCount(0);
    await page.locator('.md-chat-thread[data-memda-thread-id="chat-newest"] .md-chat-thread-open').click();
    await expect(page.locator('.md-branch-nav, .md-branch-btn, .md-branch-label')).toHaveCount(0);
  });
});
