#!/usr/bin/env node
const puppeteer = require('puppeteer');
const TOKEN = process.env.CTM_TEST_TOKEN || 'test-token-placeholder';

async function runTest() {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.on('pageerror', err => console.error('[PAGE ERROR]', err.message));
  await page.setViewport({ width: 1920, height: 1080 });
  await page.goto(`http://localhost:3456/prompts.html?token=${TOKEN}`, { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 1000));

  // Click on the "Example Prompt" prompt
  const items = await page.$$('.prompt-item');
  for (const item of items) {
    const title = await item.$eval('.prompt-title', el => el.textContent.trim());
    if (title.includes('Example Prompt')) {
      await item.click();
      break;
    }
  }
  await new Promise(r => setTimeout(r, 800));

  // Crop to just the editor content area - centered content
  const editorEl = await page.$('#editor');
  if (editorEl) {
    const box = await editorEl.boundingBox();
    // Capture the editor content with some surrounding padding
    const clip = {
      x: Math.max(0, box.x - 20),
      y: Math.max(0, box.y - 10),
      width: Math.min(box.width + 40, 850),
      height: Math.min(box.height + 20, 700),
    };
    await page.screenshot({ path: 'tests/screenshots/editor-ux-content.png', clip });
  }

  // Full page at normal resolution
  await page.screenshot({ path: 'tests/screenshots/editor-ux-full2.png' });

  // Also scroll down to see if there's more content
  await page.evaluate(() => {
    document.querySelector('.editor-wrapper').scrollTop = 200;
  });
  await new Promise(r => setTimeout(r, 200));
  await page.screenshot({ path: 'tests/screenshots/editor-ux-scrolled.png' });

  await browser.close();
}

runTest();
