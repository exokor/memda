// @ts-check

const { test, expect } = require('@playwright/test');
const path = require('node:path');
const { installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const cssPath = process.env.CTM_ATTACH_CHIP_CSS
  || path.join(__dirname, '../../../public/m/app.css');

// Markup copied from public/m/app.js (composer attachment chip render).
const chipHtml = `
  <div class="composer-attachments">
    <div class="attachment-chip" data-attachment-id="a1" data-status="ready">
      <span class="attachment-chip-preview"><span aria-hidden="true">F</span></span>
      <span class="attachment-chip-main">
        <span class="attachment-chip-title">screenshot.png</span>
        <span class="attachment-chip-meta">Image · 120 KB</span>
      </span>
      <button class="attachment-remove" type="button" data-attachment-remove="a1" aria-label="Remove screenshot.png">×</button>
    </div>
  </div>`;

test('phone attachment chip remove button fits inside the chip and stays a 44px target', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.setContent(`<!doctype html><html><body>${chipHtml}</body></html>`);
  await page.addStyleTag({ path: cssPath });
  const m = await page.evaluate(() => {
    const chip = document.querySelector('.attachment-chip');
    const btn = document.querySelector('.attachment-remove');
    const cs = getComputedStyle(chip);
    const c = chip.getBoundingClientRect();
    const b = btn.getBoundingClientRect();
    return {
      chipRight: c.right,
      contentRight: c.right - parseFloat(cs.paddingRight) - parseFloat(cs.borderRightWidth),
      btnRight: b.right, btnWidth: b.width, btnHeight: b.height,
      btnPadding: getComputedStyle(btn).paddingLeft,
    };
  });
  console.log(JSON.stringify(m));
  expect(m.btnRight).toBeLessThanOrEqual(m.contentRight + 0.01);
  expect(m.btnWidth).toBeGreaterThanOrEqual(44);
  expect(m.btnHeight).toBeGreaterThanOrEqual(44);
  expect(m.btnPadding).toBe('0px');
});
