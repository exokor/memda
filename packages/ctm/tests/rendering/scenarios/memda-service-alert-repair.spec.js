// @ts-check

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('Memda service alert repairs', () => {
  async function routeReadyProvider(page) {
    await page.route('**/api/memda/provider/status**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ configured: true, anyAvailable: true, providers: [], setupAction: 'ready' }),
      });
    });
  }

  test('Slack owner identity alert offers one-click automatic repair', async ({ page }) => {
    test.setTimeout(60000);

    let repaired = false;
    await routeReadyProvider(page);
    await page.route('**/api/memda/alerts**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          alerts: repaired ? [] : [{
            id: 'slack:owner_identity_missing:1',
            service: 'slack',
            type: 'owner_identity_missing',
            message: 'Slack sync needs to know which Slack user is you. Memda can fix this from your existing Slack connection.',
            action: 'repair_slack_owner',
            action_label: 'Fix automatically',
            action_endpoint: '/api/memda/slack/repair-owner',
          }],
        }),
      });
    });
    const repairSeen = new Promise((resolve) => {
      page.route('**/api/memda/slack/repair-owner**', async (route) => {
        repaired = true;
        resolve(true);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, user_id_configured: true, source: 'slack_oauth_token', persisted: true }),
        });
      });
    });

    await openCTM(page);
    await page.evaluate(() => { window.location.hash = '#memda'; });

    // The health panel is the System view's. The chat column renders none —
    // its health indicator is the sub-nav pill — so the panel appears only after
    // the view that owns the slot mounts.
    await page.evaluate(() => window.MD.showView('chat'));
    await expect(page.locator('#memda-service-alerts')).toHaveCount(0);
    await page.evaluate(() => window.MD.showView('system'));

    await expect(page.locator('#memda-service-alerts-slot #memda-service-alerts')).toHaveCount(1);
    await expect(page.locator('#memda-service-alerts')).toContainText('Slack sync needs to know which Slack user is you');
    await expect(page.locator('#memda-service-alerts')).not.toContainText('SLACK_OWNER_USER_ID');
    await page.locator('#memda-service-alerts .md-service-alert-action', { hasText: 'Fix automatically' }).click();

    await expect(repairSeen).resolves.toBe(true);
    await expect(page.locator('#memda-service-alerts')).toHaveCount(0);
  });

  test('provider and disabled-skill alerts expose direct repair actions', async ({ page }) => {
    test.setTimeout(60000);

    await routeReadyProvider(page);
    const deletedAlerts = [];
    const setupTests = [];
    const skillUpdates = [];
    await page.route('**/api/setup/status**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          configured: true,
          auth_method: 'api_key',
          active_provider: { provider: 'deepseek', model: 'deepseek-v4-pro' },
        }),
      });
    });
    await page.route('**/api/setup/test-key**', async (route) => {
      setupTests.push(new URL(route.request().url()).searchParams.get('provider'));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, model: 'deepseek-v4-pro' }),
      });
    });
    await page.route('**/api/memda/alerts**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() === 'DELETE' && url.pathname.startsWith('/api/memda/alerts/')) {
        deletedAlerts.push(decodeURIComponent(url.pathname.split('/api/memda/alerts/')[1] || ''));
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        return;
      }
      if (request.method() === 'GET' && url.pathname === '/api/memda/alerts') {
        const now = new Date().toISOString();
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            alerts: [
              {
                id: 'ai_provider:ai_provider:deepseek:timeout:1',
                service: 'ai_provider',
                type: 'ai_provider:deepseek:timeout',
                severity: 'error',
                provider: 'deepseek',
                model: 'deepseek-v4-pro',
                message: 'DeepSeek timed out recently.',
                provider_error: {
                  type: 'timeout',
                  title: 'AI provider timed out',
                  userMessage: 'DeepSeek timed out recently.',
                  provider: 'deepseek',
                  model: 'deepseek-v4-pro',
                },
                created_at: now,
              },
              {
                id: 'mcp-scan:skill_disabled:1',
                service: 'mcp-scan',
                type: 'skill_disabled',
                message: 'Skill "mcp-scan" disabled after repeated failures.',
                created_at: now,
              },
            ],
            summary: {
              level: 'error',
              title: 'AI provider timed out',
              message: 'DeepSeek timed out recently.',
              active_provider: { provider: 'deepseek', model: 'deepseek-v4-pro' },
              current_issue: {
                id: 'ai_provider:ai_provider:deepseek:timeout:1',
                type: 'timeout',
                severity: 'error',
                title: 'AI provider timed out',
                message: 'DeepSeek timed out recently.',
                provider: 'deepseek',
                model: 'deepseek-v4-pro',
                created_at: now,
              },
              disabled_skills: [{
                id: 'mcp-scan:skill_disabled:1',
                service: 'mcp-scan',
                type: 'skill_disabled',
                skill: 'mcp-scan',
                message: 'Skill "mcp-scan" disabled after repeated failures.',
                created_at: now,
              }],
              integration_alerts: [],
              provider_history: [],
              system_alerts: [],
              counts: { total: 2, current: 1, disabled_skills: 1, integration: 0, provider_history: 0, system: 0 },
            },
          }),
        });
        return;
      }
      await route.fallback();
    });
    await page.route('**/api/memda/skills**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() === 'GET' && url.pathname === '/api/memda/skills') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, data: [{ id: 'skill-mcp-scan', name: 'mcp-scan', enabled: false }] }),
        });
        return;
      }
      if (request.method() === 'PUT' && url.pathname.startsWith('/api/memda/skills/')) {
        skillUpdates.push({
          id: decodeURIComponent(url.pathname.split('/api/memda/skills/')[1] || ''),
          body: JSON.parse(request.postData() || '{}'),
        });
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        return;
      }
      await route.fallback();
    });

    await openCTM(page);
    await page.evaluate(() => { window.location.hash = '#memda'; });
    // The panel lives in the System view (the chat column has no slot).
    await page.evaluate(() => window.MD.showView('system'));

    const panel = page.locator('#memda-service-alerts');
    await expect(panel).toContainText('Service Health');
    await expect(panel).toContainText('AI provider timed out');
    await expect(panel).toContainText('Disabled background skills');

    await panel.locator('.memda-btn.primary', { hasText: 'Test provider' }).click();
    await expect.poll(() => setupTests).toEqual(['deepseek']);
    await expect.poll(() => deletedAlerts).toContain('ai_provider:ai_provider:deepseek:timeout:1');

    await panel.locator('.md-health-group summary', { hasText: 'Disabled background skills' }).click();
    await panel.locator('.md-service-alert-action', { hasText: 'Re-enable' }).click();
    await expect.poll(() => skillUpdates).toEqual([{ id: 'skill-mcp-scan', body: { enabled: 1 } }]);
    await expect.poll(() => deletedAlerts).toContain('mcp-scan:skill_disabled:1');
  });

  test('provider probe health issue is dismissible even when there are no service alerts', async ({ page }) => {
    test.setTimeout(60000);

    await routeReadyProvider(page);
    const deletedAlerts = [];
    let dismissed = false;
    await page.route('**/api/setup/status**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          configured: true,
          auth_method: 'api_key',
          active_provider: { provider: 'ollama', model: 'gemma4:e4b' },
        }),
      });
    });
    await page.route('**/api/memda/alerts**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() === 'DELETE' && url.pathname.startsWith('/api/memda/alerts/')) {
        const id = decodeURIComponent(url.pathname.split('/api/memda/alerts/')[1] || '');
        deletedAlerts.push(id);
        dismissed = true;
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        return;
      }
      if (request.method() === 'GET' && url.pathname === '/api/memda/alerts') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            alerts: [],
            summary: dismissed
              ? {
                level: 'ok',
                title: 'Memda services healthy',
                message: 'ollama / gemma4:e4b has no current service blocker.',
                active_provider: { provider: 'ollama', model: 'gemma4:e4b' },
                provider_status: null,
                current_issue: null,
                disabled_skills: [],
                integration_alerts: [],
                provider_history: [],
                system_alerts: [],
                counts: { total: 0, current: 0, disabled_skills: 0, integration: 0, provider_history: 0, system: 0 },
              }
              : {
                level: 'warning',
                title: 'Provider probe failed',
                message: 'This operation was aborted',
                active_provider: { provider: 'ollama', model: 'gemma4:e4b' },
                provider_status: {
                  provider: 'ollama',
                  model: 'gemma4:e4b',
                  ok: false,
                  status: 'error',
                  error: 'This operation was aborted',
                  checked_at: '2026-05-19T23:29:00.000Z',
                },
                current_issue: {
                  id: 'provider_status:ollama:gemma4%3Ae4b',
                  type: 'provider_probe_failed',
                  severity: 'warning',
                  title: 'Provider probe failed',
                  message: 'This operation was aborted',
                  provider: 'ollama',
                  model: 'gemma4:e4b',
                  status: 'error',
                  created_at: '2026-05-19T23:29:00.000Z',
                },
                disabled_skills: [],
                integration_alerts: [],
                provider_history: [],
                system_alerts: [],
                counts: { total: 0, current: 1, disabled_skills: 0, integration: 0, provider_history: 0, system: 0 },
              },
          }),
        });
        return;
      }
      await route.fallback();
    });

    await openCTM(page);
    await page.evaluate(() => { window.location.hash = '#memda'; });
    // The panel lives in the System view (the chat column has no slot).
    await page.evaluate(() => window.MD.showView('system'));

    const panel = page.locator('#memda-service-alerts');
    await expect(panel).toContainText('Provider probe failed');
    await expect(panel).toContainText('current blocker');
    await expect(panel).not.toContainText('No alerts');
    await panel.locator('.md-health-current .md-service-alert-dismiss').click();
    await expect.poll(() => deletedAlerts).toContain('provider_status:ollama:gemma4%3Ae4b');
    await expect(panel).toHaveCount(0);
  });
});
