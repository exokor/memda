#!/usr/bin/env node
const puppeteer = require('puppeteer');
const TOKEN = process.env.CTM_TEST_TOKEN || 'test-token-placeholder';

async function runTest() {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.on('pageerror', err => console.error('[PAGE ERROR]', err.message));
  page.on('console', msg => { if (msg.type() === 'error') console.log('[CONSOLE]', msg.text()); });
  await page.setViewport({ width: 1920, height: 1080 });
  await page.goto(`http://localhost:3456/prompts.html?token=${TOKEN}`, { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 1000));

  const sidebar = await page.$('#prompt-sidebar');

  // Screenshot 1: Before AI mode
  if (sidebar) await sidebar.screenshot({ path: 'tests/screenshots/ai-01-normal.png' });

  // Click AI button to activate
  await page.click('#ai-search-btn');
  await new Promise(r => setTimeout(r, 300));
  if (sidebar) await sidebar.screenshot({ path: 'tests/screenshots/ai-02-mode-active.png' });

  // Type search query
  await page.type('#prompt-search', 'email sending logic');
  await new Promise(r => setTimeout(r, 200));
  if (sidebar) await sidebar.screenshot({ path: 'tests/screenshots/ai-03-typing.png' });

  // Press Enter to search
  await page.keyboard.press('Enter');
  // Show spinner
  await new Promise(r => setTimeout(r, 500));
  if (sidebar) await sidebar.screenshot({ path: 'tests/screenshots/ai-04-searching.png' });

  // Wait for results (up to 15s)
  await page.waitForFunction(() => {
    const list = document.getElementById('prompt-list');
    return list && !list.querySelector('.ai-searching');
  }, { timeout: 20000 });
  await new Promise(r => setTimeout(r, 300));
  if (sidebar) await sidebar.screenshot({ path: 'tests/screenshots/ai-05-results.png' });

  // Full page screenshot
  await page.screenshot({ path: 'tests/screenshots/ai-06-full.png' });

  // Verify results have relevance scores
  const scores = await page.$$eval('.ai-result-score', els => els.map(e => e.textContent));
  const reasons = await page.$$eval('.ai-result-reason', els => els.map(e => e.textContent));
  console.log('Scores:', scores);
  console.log('Reasons:', reasons);

  // Click AI button again to deactivate
  await page.click('#ai-search-btn');
  await new Promise(r => setTimeout(r, 500));
  if (sidebar) await sidebar.screenshot({ path: 'tests/screenshots/ai-07-deactivated.png' });

  await browser.close();
  console.log('\nAll screenshots saved.');
}

runTest();
