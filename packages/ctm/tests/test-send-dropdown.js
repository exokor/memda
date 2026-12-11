#!/usr/bin/env node
const puppeteer = require('puppeteer');
const TOKEN = process.env.CTM_TEST_TOKEN || 'test-token-placeholder';
const BASE = `http://localhost:3456/prompts.html?token=${TOKEN}`;

async function runTest() {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.on('pageerror', err => console.error('[PAGE ERROR]', err.message));
  page.on('console', msg => { if (msg.type() === 'error') console.log('[CONSOLE ERROR]', msg.text()); });
  await page.setViewport({ width: 1920, height: 1080 });

  // Load page
  await page.goto(BASE, { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 1500));

  // Click on a prompt to open it
  const items = await page.$$('.prompt-item');
  if (items.length > 0) {
    await items[0].click();
    await new Promise(r => setTimeout(r, 800));
  }

  // Test 1: Send button exists
  const sendBtn = await page.$('.send-dropdown-wrap .btn-main');
  console.log('1. Send button exists:', !!sendBtn);

  // Test 2: Caret button exists
  const caretBtn = await page.$('.send-dropdown-wrap .btn-caret');
  console.log('2. Caret button exists:', !!caretBtn);

  // Take screenshot before dropdown
  await page.screenshot({ path: 'tests/screenshots/send-01-before.png' });

  // Test 3: Click caret to open dropdown
  if (caretBtn) {
    await caretBtn.click();
    await new Promise(r => setTimeout(r, 300));
  }

  const dropdownOpen = await page.$eval('#send-dropdown', el => el.classList.contains('open'));
  console.log('3. Dropdown opens:', dropdownOpen);

  // Take screenshot with dropdown open
  await page.screenshot({ path: 'tests/screenshots/send-02-dropdown-open.png' });

  // Test 4: Dropdown has "Send to New Session" option
  const newSessionItem = await page.$eval('.send-dropdown-item', el => el.textContent.trim());
  console.log('4. First dropdown item:', newSessionItem);

  // Test 5: Has copy options
  const allItems = await page.$$eval('.send-dropdown-item', els => els.map(e => e.textContent.trim()));
  console.log('5. All dropdown items:', allItems);

  // Test 6: Active sessions section exists
  const sessionSection = await page.$('#send-active-sessions');
  console.log('6. Active sessions section:', !!sessionSection);

  // Test 7: Click outside to close dropdown
  await page.click('#editor-wrapper');
  await new Promise(r => setTimeout(r, 300));
  const dropdownClosed = await page.$eval('#send-dropdown', el => !el.classList.contains('open'));
  console.log('7. Dropdown closes on outside click:', dropdownClosed);

  // Test 8: Usage badge area exists
  const usageBadge = await page.$('#usage-badge-wrap');
  console.log('8. Usage badge wrap exists:', !!usageBadge);

  // Take final screenshot
  await page.screenshot({ path: 'tests/screenshots/send-03-final.png' });

  await browser.close();
  console.log('\nSend dropdown tests complete.');
}

runTest();
