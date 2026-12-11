'use strict';

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { buildConversationV4Page } = require('../helpers/conversation-v4-mock');
installRenderIsolation(test);

function json(route, body) {
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
}

function session(id) {
  return {
    sessionId: id,
    agent: 'claude',
    cwd: '/tmp/review-contract',
    projectEntry: 'review-contract',
    title: `Review ${id}`,
    userMsgCount: 7,
    modifiedAt: new Date().toISOString(),
  };
}

test.describe('review empty is not terminal', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('provisional empty self-heals into data without flashing terminal empty', async ({ page }) => {
    let calls = 0;
    await page.route('**/api/session/messages**', (route) => {
      calls += 1;
      // Contract v4: an import that is behind answers `status: 'syncing'` (no turns yet).
      if (calls < 3) return json(route, buildConversationV4Page([], { status: 'syncing' }));
      return json(route, buildConversationV4Page([
        { role: 'user', text: 'Imported after catch-up', timestamp: new Date().toISOString() },
      ]));
    });

    await page.evaluate((fixture) => {
      window.CTMConversationFreshness = {
        // Leave the first provisional frame visible long enough to assert its
        // complete UX before the deterministic self-heal retries begin.
        catchUpDelaysMs: () => [2000, 250, 250, 250, 250],
        pageNeedsRefresh: () => false,
        pageSyncing: () => false,
      };
      window.reviewSession(fixture.sessionId, fixture.projectEntry, fixture.title, fixture);
    }, session('review-catch-up'));

    await expect(page.locator('#review-messages')).toContainText("Still importing this session's messages");
    await expect(page.locator('#review-messages')).not.toContainText('No messages in this session.');
    await expect(page.locator('#review-messages .ctm-load-error-retry')).toHaveText('Retry');
    await expect(page.locator('#review-messages .review-freshness-advisory')).toContainText('Transcript import is still in progress');
    await expect(page.locator('#review-prompt-nav .prompt-nav-badge')).toHaveText('—');
    await expect(page.locator('#review-messages')).toContainText('Imported after catch-up');
    expect(calls).toBe(3);
    // A v4 page carries no message total; the header count is the session row's own.
    await expect(page.locator('#review-info')).toContainText('Transcript messages 7');
  });

  test('settled empty is terminal and renders the exact empty copy', async ({ page }) => {
    await page.route('**/api/session/messages**', (route) => json(route, buildConversationV4Page([], { status: 'ready' })));
    await page.evaluate((fixture) => window.reviewSession(
      fixture.sessionId, fixture.projectEntry, fixture.title, fixture,
    ), session('review-settled-empty'));
    await expect(page.locator('#review-messages')).toContainText('No messages in this session.');
    await expect(page.locator('#review-messages')).not.toContainText('Still importing');
    await expect(page.locator('#review-messages .ctm-load-error-retry')).toHaveText('Retry');
  });

  test('fifty reviews across ten sessions leave one clean transcript projection', async ({ page }) => {
    await page.route('**/api/session/messages**', (route) => {
      const id = new URL(route.request().url()).searchParams.get('id');
      return json(route, buildConversationV4Page([
        { role: 'user', text: `Only ${id}`, timestamp: new Date().toISOString() },
      ]));
    });
    const fixtures = Array.from({ length: 10 }, (_, index) => session(`review-churn-${index}`));
    const subscriptionState = await page.evaluate(async (items) => {
      window.__reviewSubscriptions = new Set();
      window.__reviewSubscriptionMax = 0;
      window._ws = {};
      window.subscribeToStream = (_ws, id) => {
        window.__reviewSubscriptions.add(id);
        window.__reviewSubscriptionMax = Math.max(window.__reviewSubscriptionMax, window.__reviewSubscriptions.size);
      };
      window.unsubscribeFromStream = (_ws, id) => window.__reviewSubscriptions.delete(id);
      state._reviewLiveSubSid = null;
      for (let index = 0; index < 50; index += 1) {
        const item = items[index % items.length];
        await window.reviewSession(item.sessionId, item.projectEntry, item.title, item, { background: true });
      }
      return {
        active: window.__reviewSubscriptions.size,
        max: window.__reviewSubscriptionMax,
        timerActive: _reviewCatchUpTimer !== null,
      };
    }, fixtures);
    expect(subscriptionState).toEqual({ active: 1, max: 1, timerActive: false });
    await expect(page.locator('#review-messages .prompt-turn')).toHaveCount(1);
    await expect(page.locator('#review-messages .review-transcript-status')).toHaveCount(0);
    await expect(page.locator('#review-messages')).toContainText('Only review-churn-9');
    await expect(page.locator('#review-prompt-nav .prompt-nav-badge')).toHaveText('1 prompt');
  });
});
