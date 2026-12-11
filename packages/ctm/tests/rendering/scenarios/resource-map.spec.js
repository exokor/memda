'use strict';

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('resource map modal', () => {
  test('renders escaped backlinks, outgoing links, and local graph', async ({ page }) => {
    await page.route('**/api/resource-links?**', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          resource: {
            type: 'session',
            id: 'sess-1',
            label: 'Session <img src=x onerror="window.__resourceMapXss=1">',
            meta: { provider: 'codex', model: 'gpt-5.5', project: '~/ws/project' },
          },
          backlinks: [
            {
              relation: 'prompt_used_here',
              label: 'prompt used here',
              target: { type: 'prompt', id: '42', label: 'Prompt: Fix render issue', meta: { contextType: 'coding' } },
              evidence: { table: 'prompt_usage', id: 7, usedAt: '2026-05-16T10:00:00Z', result: 'success' },
            },
          ],
          outgoing: [
            {
              relation: 'owns_agent_session',
              label: 'owns agent session',
              target: { type: 'agent_session', id: 'agent-1', label: 'agent-1', meta: { provider: 'codex' } },
              evidence: { table: 'agent_sessions' },
            },
            {
              relation: 'contains_message',
              label: 'contains message',
              target: { type: 'message', id: 'msg-1', label: 'Implement the context map', meta: { role: 'user' } },
              evidence: { table: 'prompt_executions' },
            },
          ],
          graph: {
            nodes: [
              { key: 'session:sess-1', type: 'session', id: 'sess-1', label: 'Session node', meta: {} },
              { key: 'prompt:42', type: 'prompt', id: '42', label: 'Prompt node', meta: {} },
              { key: 'agent_session:agent-1', type: 'agent_session', id: 'agent-1', label: 'agent-1', meta: {} },
            ],
            edges: [
              { key: 'session:sess-1->used_prompt->prompt:42', from: 'session:sess-1', to: 'prompt:42', relation: 'used_prompt', label: 'used prompt' },
              { key: 'session:sess-1->owns_agent_session->agent_session:agent-1', from: 'session:sess-1', to: 'agent_session:agent-1', relation: 'owns_agent_session', label: 'owns agent session' },
            ],
          },
          stats: { backlinks: 1, outgoing: 2, nodes: 3, edges: 2 },
        }),
      });
    });

    await openCTM(page);
    await page.evaluate(() => {
      window.__resourceMapXss = 0;
      window.openResourceMap('session', 'sess-1');
    });

    const modal = page.locator('#resource-map-overlay');
    await expect(modal).toBeVisible();
    await expect(modal).toContainText('Context Map');
    await expect(modal).toContainText('Backlinks');
    await expect(modal).toContainText('Outgoing');
    await expect(modal).toContainText('Local Graph');
    await expect(modal).toContainText('Prompt: Fix render issue');
    await expect(modal).toContainText('agent-1');
    await expect(modal).toContainText('<img src=x');
    await expect.poll(() => page.evaluate(() => window.__resourceMapXss)).toBe(0);

    await page.locator('.resource-map-close').click();
    await expect(page.locator('#resource-map-overlay')).toHaveCount(0);
  });
});
