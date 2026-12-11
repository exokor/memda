// @ts-check

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('Memda chat provider failures', () => {
  test('SSE AI_PROVIDER_ERROR renders a persistent banner and inline diagnostic', async ({ page }) => {
    test.setTimeout(60000);

    await page.route('**/api/memda/provider/status**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          configured: true,
          anyAvailable: true,
          providers: [{ providerId: 'deepseek-default', providerType: 'deepseek', status: 'healthy' }],
          setupAction: 'ready',
        }),
      });
    });

    await page.route('**/api/memda/alerts**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ alerts: [] }),
      });
    });

    await page.route('**/api/memda/chat/history**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ messages: [] }),
      });
    });

    await page.route('**/api/memda/chat?**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: 'data: ' + JSON.stringify({
          type: 'error',
          code: 'AI_PROVIDER_ERROR',
          error: 'DeepSeek rate limit',
          providerError: {
            code: 'AI_PROVIDER_ERROR',
            type: 'rate_limited',
            severity: 'error',
            title: 'AI provider rate limited',
            message: 'DeepSeek (deepseek-v4-pro): The provider rejected the request because it is rate limited. Wait and retry, or switch provider/model in Setup.',
            userMessage: 'DeepSeek (deepseek-v4-pro): The provider rejected the request because it is rate limited. Wait and retry, or switch provider/model in Setup.',
            rawMessage: '{"error":{"type":"too_many_requests","message":"rate limit exceeded"}}',
            provider: 'deepseek',
            model: 'deepseek-v4-pro',
            status: 429,
            actionLabel: 'Open Setup',
            actionUrl: '/setup.html',
          },
        }) + '\n\n',
      });
    });

    await openCTM(page);
    await page.evaluate(() => { window.location.hash = '#memda'; });
    await page.waitForSelector('#memda-chat-input');

    await page.locator('#memda-chat-input').fill('trigger provider error');
    await page.evaluate(() => {
      // @ts-ignore
      window.MD._sendChat();
    });

    await expect(page.locator('.md-provider-issue').first()).toContainText('AI provider rate limited');
    await expect(page.locator('.memda-chat-msg.assistant .md-provider-issue.inline')).toContainText('DeepSeek');
    await expect(page.locator('.md-chat-unsynced')).toHaveCount(0);

    const inlineDetails = page.locator('.memda-chat-msg.assistant .md-provider-issue.inline summary').first();
    await inlineDetails.click();
    await expect(page.locator('.memda-chat-msg.assistant .md-provider-issue.inline pre').first()).toContainText('too_many_requests');

    await page.screenshot({
      path: test.info().outputPath('memda-provider-error-banner.png'),
      fullPage: false,
    });
  });
});
