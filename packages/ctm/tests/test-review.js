#!/usr/bin/env node
const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');

const TOKEN = process.env.CTM_TEST_TOKEN || 'test-token-placeholder';
const BASE_URL = `http://localhost:3456/?token=${TOKEN}`;
const SCREENSHOT_DIR = path.join(__dirname, 'screenshots');
if (!fs.existsSync(SCREENSHOT_DIR)) fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

async function screenshot(page, name) {
  const fp = path.join(SCREENSHOT_DIR, `${name}.png`);
  await page.screenshot({ path: fp });
  console.log(`  Screenshot: ${name}.png`);
}

async function runTest() {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1920, height: 1080 });
  page.on('pageerror', err => console.error(`  [PAGE ERROR] ${err.message}`));

  try {
    console.log('Step 1: Load page...');
    await page.goto(BASE_URL, { waitUntil: 'networkidle2', timeout: 15000 });
    await new Promise(r => setTimeout(r, 2000));

    // Filter to "Has Content" to find a session with messages
    console.log('\nStep 2: Filter to sessions with content...');
    const chips = await page.$$('.filter-chip');
    await chips[1].click(); // "Has Content"
    await new Promise(r => setTimeout(r, 300));

    const items = await page.$$('.recent-item');
    console.log(`  Sessions with content: ${items.length}`);
    if (items.length === 0) throw new Error('No sessions with content');

    console.log('\nStep 3: Hover first item and click Review...');
    await items[0].hover();
    await new Promise(r => setTimeout(r, 300));

    const reviewBtn = await page.evaluateHandle(() => {
      const btns = Array.from(document.querySelectorAll('.recent-item .mini-btn'));
      return btns.find(b => b.textContent === 'Review');
    });
    if (!reviewBtn) throw new Error('Review button not found');
    await reviewBtn.click();

    // Wait for messages to load
    console.log('  Waiting for review to load...');
    await new Promise(r => setTimeout(r, 2000));
    await screenshot(page, 'review-01-loaded');

    console.log('\nStep 4: Verify review panel...');
    const reviewActive = await page.$eval('#review-panel', el => el.classList.contains('active'));
    console.log(`  Review panel active: ${reviewActive}`);
    if (!reviewActive) throw new Error('Review panel not active');

    const reviewTitle = await page.$eval('#review-title', el => el.textContent);
    console.log(`  Review title: "${reviewTitle.slice(0, 60)}"`);

    const reviewMeta = await page.$eval('#review-meta', el => el.textContent);
    console.log(`  Review meta: "${reviewMeta}"`);

    const msgCount = await page.$$('.review-msg');
    console.log(`  Message elements: ${msgCount.length}`);

    const userMsgs = await page.$$('.review-msg.user');
    const assistantMsgs = await page.$$('.review-msg.assistant');
    console.log(`  User messages: ${userMsgs.length}, Assistant messages: ${assistantMsgs.length}`);

    // Check tab exists
    const tabs = await page.$$('#tabbar .tab');
    console.log(`  Tabs: ${tabs.length}`);
    const tabTexts = await page.$$eval('#tabbar .tab span:first-child', els => els.map(e => e.textContent));
    console.log(`  Tab labels: ${tabTexts.join(', ')}`);

    await screenshot(page, 'review-02-messages');

    if (msgCount.length > 0 && userMsgs.length > 0) {
      console.log('\n  PASS: Review panel working with messages');
    } else {
      throw new Error('No messages rendered');
    }

    console.log('\nStep 5: Check message styling...');
    const firstUserRole = await page.$eval('.review-msg.user .msg-role', el => el.textContent);
    console.log(`  User role label: "${firstUserRole}"`);
    const firstAssistantRole = assistantMsgs.length > 0
      ? await page.$eval('.review-msg.assistant .msg-role', el => el.textContent)
      : 'N/A';
    console.log(`  Assistant role label: "${firstAssistantRole}"`);

    console.log('\n=== ALL TESTS PASSED ===');
  } catch (error) {
    console.error(`\n  FAIL: ${error.message}`);
    await screenshot(page, 'review-error');
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

runTest();
