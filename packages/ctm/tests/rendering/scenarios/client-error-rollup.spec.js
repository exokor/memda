'use strict';

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test('runtime unhandled rejections coalesce onto the existing websocket', async ({ page }) => {
  await openCTM(page);
  await expect.poll(() => page.evaluate(() => !!window.__ctmClientHealth)).toBe(true);

  await page.evaluate(() => {
    window.__testClientErrorRollups = [];
    const originalSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function(payload) {
      try {
        const message = JSON.parse(String(payload));
        if (message.type === 'client-error-rollup') window.__testClientErrorRollups.push(message);
      } catch {}
      return originalSend.call(this, payload);
    };
    for (let i = 0; i < 1000; i += 1) {
      const event = new Event('unhandledrejection');
      Object.defineProperty(event, 'reason', {
        value: new Error('synthetic runtime rollup'),
      });
      window.dispatchEvent(event);
    }
  });

  // No explicit deadline: the poll ends on its condition, and the per-test hang guard
  // (playwright.config.js `expect: { timeout: 60000 }`) bounds a genuine wedge.
  await expect.poll(
    () => page.evaluate(() => window.__testClientErrorRollups.length),
  ).toBeGreaterThan(0);
  const packets = await page.evaluate(() => window.__testClientErrorRollups);
  expect(packets.length).toBeLessThanOrEqual(2);
  expect(packets[0].errors.length).toBeLessThanOrEqual(20);
  expect(packets[0].errors.some((row) => (
    row.message === 'synthetic runtime rollup' && row.count === 1000
  ))).toBe(true);
});
