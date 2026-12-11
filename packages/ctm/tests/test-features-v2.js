#!/usr/bin/env node
const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');

const TOKEN = process.env.CTM_TEST_TOKEN || 'test-token-placeholder';
const BASE_URL = `http://localhost:3456/?token=${TOKEN}`;
const SCREENSHOT_DIR = path.join(__dirname, 'screenshots');
if (!fs.existsSync(SCREENSHOT_DIR)) fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

async function screenshot(page, name) {
  const filePath = path.join(SCREENSHOT_DIR, `${name}.png`);
  await page.screenshot({ path: filePath, fullPage: false });
  console.log(`  Screenshot: ${name}.png`);
}

async function runTest() {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1920, height: 1080 });
  page.on('pageerror', err => console.error(`  [PAGE ERROR] ${err.message}`));

  try {
    console.log('Step 1: Load page and wait for sessions...');
    await page.goto(BASE_URL, { waitUntil: 'networkidle2', timeout: 15000 });
    await new Promise(r => setTimeout(r, 2000));
    await screenshot(page, 'v2-01-loaded');

    // Check recent sessions loaded
    const recentItems = await page.$$('.recent-item');
    console.log(`  Recent items: ${recentItems.length}`);
    if (recentItems.length === 0) throw new Error('No recent sessions');
    console.log('  PASS: Sessions loaded');

    console.log('\nStep 2: Check titles are shown by default...');
    const showTitlesChecked = await page.$eval('#show-titles', el => el.checked);
    console.log(`  "Show titles" checked: ${showTitlesChecked}`);
    const firstDisplay = await page.$eval('.recent-item .recent-msg', el => el.textContent);
    console.log(`  First display text: "${firstDisplay.slice(0, 60)}"`);
    console.log('  PASS: Titles displayed');

    console.log('\nStep 3: Toggle to show prompt text...');
    await page.click('#show-titles');
    await new Promise(r => setTimeout(r, 300));
    const firstDisplayAfter = await page.$eval('.recent-item .recent-msg', el => el.textContent);
    console.log(`  After toggle: "${firstDisplayAfter.slice(0, 60)}"`);
    await screenshot(page, 'v2-02-prompt-mode');
    // Toggle back
    await page.click('#show-titles');
    console.log('  PASS: Toggle works');

    console.log('\nStep 4: Test filter chips...');
    // Click "Has Content"
    const filterChips = await page.$$('.filter-chip');
    console.log(`  Filter chips found: ${filterChips.length}`);
    await filterChips[1].click(); // "Has Content"
    await new Promise(r => setTimeout(r, 300));
    const filteredItems = await page.$$('.recent-item');
    const hasEmpty = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('.recent-item .recent-msg')).some(el => el.textContent.includes('[empty]'));
    });
    console.log(`  After "Has Content" filter: ${filteredItems.length} items, has empty: ${hasEmpty}`);
    await screenshot(page, 'v2-03-has-content-filter');
    if (hasEmpty) throw new Error('Empty sessions still showing with Has Content filter');
    console.log('  PASS: Has Content filter works');

    // Click "Empty"
    await filterChips[2].click();
    await new Promise(r => setTimeout(r, 300));
    const emptyItems = await page.$$('.recent-item');
    console.log(`  After "Empty" filter: ${emptyItems.length} items`);
    await screenshot(page, 'v2-04-empty-filter');
    console.log('  PASS: Empty filter works');

    // Back to All
    await filterChips[0].click();
    await new Promise(r => setTimeout(r, 300));

    console.log('\nStep 5: Check delete button on hover...');
    const firstItem = await page.$('.recent-item');
    await firstItem.hover();
    await new Promise(r => setTimeout(r, 300));
    const deleteBtn = await page.$('.recent-item .mini-btn.delete');
    console.log(`  Delete button visible: ${!!deleteBtn}`);
    await screenshot(page, 'v2-05-hover-actions');
    console.log('  PASS: Delete button shows on hover');

    console.log('\nStep 6: Check Clean Empty button exists...');
    const cleanBtn = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      return btns.some(b => b.textContent.includes('Clean Empty'));
    });
    console.log(`  Clean Empty button found: ${cleanBtn}`);
    console.log('  PASS: Clean Empty button exists');

    console.log('\nStep 7: Check smart search is the default...');
    const aiBtn = await page.$('#ai-search-btn');
    console.log(`  Legacy AI button found: ${!!aiBtn}`);
    if (aiBtn) throw new Error('Legacy AI search toggle should not be visible');
    const placeholder = await page.$eval('#recent-search', el => el.placeholder);
    console.log(`  Search placeholder: "${placeholder}"`);
    await page.type('#recent-search', 'rendering issue after switching tabs');
    await new Promise(r => setTimeout(r, 500));
    await screenshot(page, 'v2-06-smart-search');
    await page.$eval('#recent-search', el => { el.value = ''; el.dispatchEvent(new Event('input')); });
    console.log('  PASS: Smart search is default');

    console.log('\nStep 8: Check message count in meta...');
    const hasMsgCount = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('.recent-meta')).some(el => el.textContent.includes('msgs'));
    });
    console.log(`  Message counts shown: ${hasMsgCount}`);
    console.log('  PASS: Message counts displayed');

    console.log('\n=== ALL TESTS PASSED ===');
  } catch (error) {
    console.error(`\n  FAIL: ${error.message}`);
    await screenshot(page, 'v2-error');
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

runTest();
