// @ts-check

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test('Memda repair banner renders the MCP deferral reason', async ({ page }) => {
  const incident = {
    status: 'detected',
    code: 'memda_mcp_tool_deferred',
    reason: 'Memda is up but is refusing status calls under load.',
    diagnosticEvidence: {
      mcpProbe: {
        ok: false,
        code: 'memda_mcp_tool_deferred',
        message: 'Background work deferred by resource governor: rss-soft',
      },
    },
  };
  await page.route('**/api/memda/repair/status**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ incident }) });
  });
  await openCTM(page);
  await page.evaluate(() => { window.location.hash = '#memda'; });
  await expect(page.locator('#memda-panel')).toBeVisible();
  await page.evaluate(() => {
    // @ts-ignore
    window.MD._fetchRepairStatus();
  });

  const banner = page.locator('#memda-repair-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('refusing status calls under load');
  await banner.locator('summary', { hasText: 'MCP probe details' }).click();
  await expect(banner.locator('.memda-mcp-probe-details pre')).toContainText('rss-soft');
});
