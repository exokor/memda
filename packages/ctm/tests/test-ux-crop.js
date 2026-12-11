#!/usr/bin/env node
const puppeteer = require('puppeteer');
const TOKEN = process.env.CTM_TEST_TOKEN || 'test-token-placeholder';

async function runTest() {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1920, height: 1080 });
  await page.goto(`http://localhost:3456/prompts.html?token=${TOKEN}`, { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 1000));

  const items = await page.$$('.prompt-item');
  for (const item of items) {
    const title = await item.$eval('.prompt-title', el => el.textContent.trim());
    if (title.includes('Example Prompt')) { await item.click(); break; }
  }
  await new Promise(r => setTimeout(r, 800));

  // Crop just the document card area
  const editorDiv = await page.$('#editor');
  if (editorDiv) {
    const box = await editorDiv.boundingBox();
    const clip = {
      x: box.x - 10,
      y: box.y - 10,
      width: box.width + 20,
      height: Math.min(box.height + 20, 750),
    };
    await page.screenshot({ path: 'tests/screenshots/ux-08-document-card.png', clip });
  }

  await browser.close();
}
runTest();
