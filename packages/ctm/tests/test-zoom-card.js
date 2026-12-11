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

  // Open the example saved prompt
  const items = await page.$$('.prompt-item');
  for (const item of items) {
    const title = await item.$eval('.prompt-title', el => el.textContent.trim());
    if (title.includes('Example Prompt')) { await item.click(); break; }
  }
  await new Promise(r => setTimeout(r, 800));

  // Helper: crop to editor area
  async function cropEditor(filename) {
    const wrapper = await page.$('.editor-wrapper');
    if (wrapper) {
      const box = await wrapper.boundingBox();
      const clip = {
        x: box.x,
        y: box.y,
        width: Math.min(box.width, 1400),
        height: Math.min(box.height, 700),
      };
      await page.screenshot({ path: `tests/screenshots/${filename}`, clip });
    }
  }

  // 100% zoom
  console.log('Testing 100% zoom...');
  await cropEditor('zoom-card-100.png');

  // 75% zoom
  await page.select('#zoom-select', '75');
  await new Promise(r => setTimeout(r, 300));
  console.log('Testing 75% zoom...');
  await cropEditor('zoom-card-75.png');

  // 150% zoom
  await page.select('#zoom-select', '150');
  await new Promise(r => setTimeout(r, 300));
  console.log('Testing 150% zoom...');
  await cropEditor('zoom-card-150.png');

  // 200% zoom
  await page.select('#zoom-select', '200');
  await new Promise(r => setTimeout(r, 300));
  console.log('Testing 200% zoom...');
  await cropEditor('zoom-card-200.png');

  // Check computed properties
  const info = await page.evaluate(() => {
    const editor = document.getElementById('editor');
    const wrapper = document.querySelector('.editor-wrapper');
    return {
      editorZoom: editor.style.zoom,
      editorWidth: editor.getBoundingClientRect().width,
      editorHeight: editor.getBoundingClientRect().height,
      wrapperScrollWidth: wrapper.scrollWidth,
      wrapperClientWidth: wrapper.clientWidth,
      wrapperScrollHeight: wrapper.scrollHeight,
    };
  });
  console.log('\nAt 200% zoom:', JSON.stringify(info, null, 2));

  await browser.close();
}

runTest();
