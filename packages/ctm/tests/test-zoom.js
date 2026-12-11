#!/usr/bin/env node
const puppeteer = require('puppeteer');

const TOKEN = process.env.CTM_TEST_TOKEN || 'test-token-placeholder';
const BASE_URL = `http://localhost:3456/prompts.html?token=${TOKEN}`;

async function runTest() {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.on('pageerror', err => console.error('[PAGE ERROR]', err.message));
  page.on('console', msg => { if (msg.type() === 'error') console.log('[CONSOLE ERROR]', msg.text()); });
  await page.setViewport({ width: 1920, height: 1080 });
  await page.goto(BASE_URL, { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 800));

  // Open first prompt
  const items = await page.$$('.prompt-item');
  if (items.length) await items[0].click();
  await new Promise(r => setTimeout(r, 500));

  // Check toolbar visibility
  const toolbarDisplay = await page.$eval('#editor-toolbar', el => getComputedStyle(el).display);
  console.log('Toolbar computed display:', toolbarDisplay);

  // Check zoom select
  const selectExists = !!(await page.$('#zoom-select'));
  console.log('Zoom select exists:', selectExists);
  const selectVal = await page.$eval('#zoom-select', el => el.value);
  console.log('Zoom select value:', selectVal);

  // List all toolbar buttons with their onclick
  const btns = await page.$$eval('.toolbar-btn', els => els.map(e => ({
    text: e.textContent.trim(),
    onclick: e.getAttribute('onclick'),
    visible: getComputedStyle(e).display !== 'none',
  })));
  console.log('\nAll toolbar buttons:');
  btns.forEach(b => console.log(`  "${b.text}" → onclick="${b.onclick}" visible=${b.visible}`));

  // Find + and - buttons
  const plusBtn = btns.find(b => b.text === '+');
  const minusBtn = btns.find(b => b.onclick && b.onclick.includes('zoomEditor(-1)'));
  console.log('\nPlus button:', plusBtn ? 'FOUND' : 'NOT FOUND');
  console.log('Minus button:', minusBtn ? 'FOUND' : 'NOT FOUND');

  // Test: click + button
  console.log('\n--- Test: Click + button ---');
  const valBefore = await page.$eval('#zoom-select', el => el.value);
  console.log('Before:', valBefore);

  await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll('.toolbar-btn')).find(b => b.getAttribute('onclick') === 'zoomEditor(1)');
    console.log('Found btn:', btn);
    if (btn) btn.click();
  });
  await new Promise(r => setTimeout(r, 200));

  const valAfter = await page.$eval('#zoom-select', el => el.value);
  console.log('After click +:', valAfter);

  // Test: direct JS call
  console.log('\n--- Test: Direct zoomEditor(1) ---');
  try {
    await page.evaluate(() => zoomEditor(1));
    const valAfter2 = await page.$eval('#zoom-select', el => el.value);
    console.log('After direct call:', valAfter2);
  } catch (e) {
    console.log('ERROR calling zoomEditor:', e.message);
  }

  // Test: check if zoomEditor is defined
  const fnExists = await page.evaluate(() => typeof zoomEditor);
  console.log('\ntypeof zoomEditor:', fnExists);
  const setZoomExists = await page.evaluate(() => typeof setZoom);
  console.log('typeof setZoom:', setZoomExists);
  const applyZoomExists = await page.evaluate(() => typeof applyZoom);
  console.log('typeof applyZoom:', applyZoomExists);

  // Test: select dropdown
  console.log('\n--- Test: Select 200% from dropdown ---');
  await page.select('#zoom-select', '200');
  await new Promise(r => setTimeout(r, 200));
  const wrapperFontSize = await page.$eval('#editor-wrapper', el => el.style.fontSize);
  console.log('Wrapper fontSize:', wrapperFontSize);

  await page.screenshot({ path: 'tests/screenshots/zoom-debug.png' });
  console.log('\nScreenshot saved');

  await browser.close();
}

runTest();
