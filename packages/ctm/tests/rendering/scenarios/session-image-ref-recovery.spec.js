'use strict';

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);

test('image cards recover from machine-marked placeholders without a reload', async ({ page }) => {
  let placeholder = true;
  await page.route('**/api/images/file/11111111-1111-4111-8111-111111111111-r1.png*', async (route) => {
    if (route.request().method() === 'HEAD') {
      await route.fulfill({
        status: 200,
        headers: placeholder ? { 'X-CTM-Image': 'placeholder' } : {},
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
  });

  await openCTM(page);
  await page.evaluate(() => {
    const host = document.createElement('div');
    host.id = 'image-ref-recovery-proof';
    host.className = 'review-msg user';
    host.innerHTML = window.MR.renderImageAttachmentsHtml({
      image_refs: [{
        label: '[Image #1]',
        url: '/api/images/file/11111111-1111-4111-8111-111111111111-r1.png',
      }],
    });
    document.body.appendChild(host);
    return window.MR.probeImageAttachments(host);
  });

  const card = page.locator('#image-ref-recovery-proof .msg-image-attachment');
  await expect(card).toHaveClass(/restoring/);
  await expect(card).toHaveAttribute('aria-busy', 'true');
  await expect(card.locator('.msg-image-attachment-status')).toHaveText('Restoring image…');

  placeholder = false;
  await page.evaluate(() => window.MR.retryRestoringImageAttachments(
    document.getElementById('image-ref-recovery-proof'),
  ));
  await expect(card).not.toHaveClass(/restoring/);
  await expect(card).not.toHaveAttribute('aria-busy', 'true');
  await expect(card.locator('img')).toHaveAttribute('src', /ctm_image_retry=/);
});
