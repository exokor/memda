#!/usr/bin/env node
const puppeteer = require('puppeteer');
const TOKEN = process.env.CTM_TEST_TOKEN || 'test-token-placeholder';

async function runTest() {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.on('pageerror', err => console.error('[PAGE ERROR]', err.message));
  await page.setViewport({ width: 1920, height: 1080 });
  await page.goto(`http://localhost:3456/prompts.html?token=${TOKEN}`, { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 800));

  // Open first prompt
  const items = await page.$$('.prompt-item');
  if (items.length) await items[0].click();
  await new Promise(r => setTimeout(r, 500));

  // Crop to editor area for comparison
  const clip = { x: 220, y: 90, width: 900, height: 400 };

  // 100%
  console.log('Screenshot at 100%...');
  await page.screenshot({ path: 'tests/screenshots/zoom-crop-100.png', clip });

  // 150%
  await page.select('#zoom-select', '150');
  await new Promise(r => setTimeout(r, 300));
  const fs150 = await page.$eval('#editor-wrapper', el => el.style.fontSize);
  console.log('fontSize at 150%:', fs150);
  await page.screenshot({ path: 'tests/screenshots/zoom-crop-150.png', clip });

  // 200%
  await page.select('#zoom-select', '200');
  await new Promise(r => setTimeout(r, 300));
  const fs200 = await page.$eval('#editor-wrapper', el => el.style.fontSize);
  console.log('fontSize at 200%:', fs200);
  await page.screenshot({ path: 'tests/screenshots/zoom-crop-200.png', clip });

  // 75%
  await page.select('#zoom-select', '75');
  await new Promise(r => setTimeout(r, 300));
  const fs75 = await page.$eval('#editor-wrapper', el => el.style.fontSize);
  console.log('fontSize at 75%:', fs75);
  await page.screenshot({ path: 'tests/screenshots/zoom-crop-75.png', clip });

  // Check actual computed font size of editor text
  const computed100 = await page.evaluate(() => {
    document.getElementById('editor-wrapper').style.fontSize = '100%';
    return getComputedStyle(document.getElementById('editor')).fontSize;
  });
  const computed200 = await page.evaluate(() => {
    document.getElementById('editor-wrapper').style.fontSize = '200%';
    return getComputedStyle(document.getElementById('editor')).fontSize;
  });
  console.log('\nComputed font-size at 100%:', computed100);
  console.log('Computed font-size at 200%:', computed200);

  if (computed100 === computed200) {
    console.log('\nFAIL: Zoom has no visual effect! The font-size% on wrapper is not cascading to the editor content.');
  } else {
    console.log('\nPASS: Zoom changes computed font size.');
  }

  await browser.close();
}

runTest();
