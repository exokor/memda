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

  // Get prompt order before pin
  let titles = await page.$$eval('.prompt-item .prompt-title', els => els.map(e => e.textContent.trim()));
  console.log('Before pin:', titles);

  // Pin the last prompt ("My Test Prompt") by clicking its pin button
  const lastPromptId = await page.$eval('.prompt-item:last-child', el => el.dataset.id);
  console.log('Pinning prompt ID:', lastPromptId);

  // Click pin on last item
  await page.evaluate((id) => {
    togglePin(parseInt(id), 1);
  }, lastPromptId);
  await new Promise(r => setTimeout(r, 800));

  // Get prompt order after pin
  titles = await page.$$eval('.prompt-item .prompt-title', els => els.map(e => e.textContent.trim()));
  console.log('After pin:', titles);

  // Check if the pinned item has a pin badge
  const pinnedItems = await page.$$('.prompt-item.pinned');
  console.log('Pinned items:', pinnedItems.length);

  // Screenshot
  const sidebar = await page.$('#prompt-sidebar');
  if (sidebar) await sidebar.screenshot({ path: 'tests/screenshots/sidebar-06-pinned.png' });

  // Unpin it
  await page.evaluate((id) => {
    togglePin(parseInt(id), 0);
  }, lastPromptId);
  await new Promise(r => setTimeout(r, 800));

  titles = await page.$$eval('.prompt-item .prompt-title', els => els.map(e => e.textContent.trim()));
  console.log('After unpin:', titles);

  await browser.close();
}

runTest();
