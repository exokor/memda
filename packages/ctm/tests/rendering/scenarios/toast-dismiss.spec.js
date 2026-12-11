'use strict';

const { test, expect } = require('@playwright/test');
const { getBaseURL, openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

async function expectDismissibleToast(page, emitToast) {
  await emitToast();
  const toast = page.locator('#toast-container .toast').first();
  const close = page.getByRole('button', { name: 'Dismiss notification' }).first();

  await expect(toast).toBeVisible();
  await expect(close).toBeVisible();
  await expect(close).toHaveCSS('opacity', '1');

  await close.click();
  await expect(page.locator('#toast-container .toast')).toHaveCount(0);
}

test.describe('Toast dismissal', () => {
  test('desktop session toasts expose an always-visible dismiss control', async ({ page }) => {
    await openCTM(page);

    await expectDismissibleToast(page, async () => {
      await page.evaluate(() => {
        window.toast('remote - coding: Ready for input', { type: 'success', duration: 30000 });
      });
    });
  });

  test('prompts page toasts expose the same always-visible dismiss control', async ({ page }) => {
    await page.goto(`${getBaseURL()}/prompts.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.toast === 'function');

    await expectDismissibleToast(page, async () => {
      await page.evaluate(() => {
        window.toast('Prompt saved', { type: 'info', duration: 30000 });
      });
    });
  });

  test('informational toast bodies do not block workspace controls underneath', async ({ page }) => {
    await openCTM(page);
    await page.evaluate(() => {
      window.__toastUnderlyingClicks = 0;
      const target = document.createElement('button');
      target.id = 'toast-underlay-target';
      target.style.cssText = 'position:fixed;top:64px;right:28px;width:360px;height:64px;z-index:9999';
      target.addEventListener('click', () => { window.__toastUnderlyingClicks += 1; });
      document.body.appendChild(target);
      window.toast('This notification must not cover tab navigation', { type: 'info', duration: 30000 });
    });

    const body = page.locator('#toast-container .toast-body').first();
    await expect(body).toBeVisible();
    await expect.poll(async () => body.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)?.id || '';
    }), { message: 'settled toast body must hit the control underneath' }).toBe('toast-underlay-target');
    const box = await body.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);

    await expect.poll(() => page.evaluate(() => window.__toastUnderlyingClicks)).toBe(1);
    await page.getByRole('button', { name: 'Dismiss notification' }).click();
  });

  test('explicitly clickable toasts retain their action target', async ({ page }) => {
    await openCTM(page);
    await page.evaluate(() => {
      window.__toastActionClicks = 0;
      window.toast('Open details', {
        type: 'info',
        duration: 30000,
        onClick: () => { window.__toastActionClicks += 1; },
      });
    });

    await page.locator('#toast-container .toast-body').first().click();
    await expect.poll(() => page.evaluate(() => window.__toastActionClicks)).toBe(1);
  });
});
