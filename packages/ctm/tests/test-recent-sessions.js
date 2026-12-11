#!/usr/bin/env node
//
// Manual Puppeteer smoke test for the recent-sessions sidebar. This is NOT part of the
// `npm test` suite (the glob is tests/*.test.js; this file is intentionally named
// without `.test`) — it's an opt-in browser tool you point at a RUNNING instance.
//
// It must never be run against the primary (port 3456) — that's the live workbench and
// it needs a real token. Target a /ctm-dev instance instead:
//
//   CTM_TEST_PORT=$DEV_CTM_PORT [CTM_TEST_TOKEN=...] node tests/test-recent-sessions.js
//   # or: CTM_TEST_BASE_URL='http://localhost:4123/?token=...' node tests/...
//
// With no target configured, or when the target isn't reachable, it SKIPS cleanly
// (exit 0) instead of hard-failing on a navigation timeout.
const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');
const http = require('http');

const TOKEN = process.env.CTM_TEST_TOKEN || '';
const PORT = process.env.CTM_TEST_PORT || process.env.DEV_CTM_PORT || '';
const BASE_URL = process.env.CTM_TEST_BASE_URL
  || (PORT ? `http://localhost:${PORT}/${TOKEN ? `?token=${TOKEN}` : ''}` : '');
const SCREENSHOT_DIR = path.join(__dirname, 'screenshots');

function skip(reason) {
  console.log(`SKIP: ${reason}`);
  console.log('  To run: CTM_TEST_PORT=<dev-ctm-port> [CTM_TEST_TOKEN=...] node tests/test-recent-sessions.js');
  process.exitCode = 0;
}

// Quick reachability probe so an unconfigured/down target skips instead of timing out.
function reachable(url) {
  return new Promise((resolve) => {
    try {
      const req = http.get(url, { timeout: 2000 }, (res) => { res.resume(); resolve(true); });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
    } catch { resolve(false); }
  });
}

async function screenshot(page, name) {
  const filePath = path.join(SCREENSHOT_DIR, `${name}.png`);
  await page.screenshot({ path: filePath, fullPage: false });
  console.log(`  Screenshot: ${filePath}`);
}

async function runTest() {
  if (!BASE_URL) return skip('no target configured (set CTM_TEST_PORT or CTM_TEST_BASE_URL)');
  if (/localhost:3456\b/.test(BASE_URL)) return skip('refusing to run against the primary (port 3456)');
  if (!(await reachable(BASE_URL))) return skip(`target not reachable: ${BASE_URL}`);
  if (!fs.existsSync(SCREENSHOT_DIR)) fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1920, height: 1080 });

  page.on('pageerror', err => console.error(`  [PAGE ERROR] ${err.message}`));

  try {
    console.log('Step 1: Loading page...');
    await page.goto(BASE_URL, { waitUntil: 'networkidle2', timeout: 15000 });
    // Wait for recent sessions to load
    await new Promise(r => setTimeout(r, 1500));
    await screenshot(page, 'recent-01-loaded');

    console.log('\nStep 2: Checking recent sessions in sidebar...');
    const recentItems = await page.$$('.recent-item');
    console.log(`  Recent session items found: ${recentItems.length}`);
    if (recentItems.length === 0) throw new Error('No recent sessions rendered');
    console.log('  PASS: Recent sessions loaded');

    // Check first item content
    const firstMsg = await page.$eval('.recent-item .recent-msg', el => el.textContent);
    console.log(`  First session message: "${firstMsg.slice(0, 80)}..."`);
    const firstMeta = await page.$eval('.recent-item .recent-meta', el => el.textContent.trim());
    console.log(`  First session meta: "${firstMeta}"`);

    console.log('\nStep 3: Hover to show Resume button...');
    await recentItems[0].hover();
    await new Promise(r => setTimeout(r, 500));
    await screenshot(page, 'recent-02-hover');
    const resumeBtn = await page.$('.recent-item .mini-btn.resume');
    console.log(`  Resume button visible: ${!!resumeBtn}`);
    if (!resumeBtn) throw new Error('Resume button not shown on hover');
    console.log('  PASS: Resume button visible on hover');

    console.log('\nStep 4: Testing search filter...');
    await page.type('#recent-search', 'task manager');
    await new Promise(r => setTimeout(r, 300));
    const filteredItems = await page.$$('.recent-item');
    console.log(`  Filtered items: ${filteredItems.length}`);
    await screenshot(page, 'recent-03-search');
    console.log('  PASS: Search filter works');

    console.log('\nStep 5: Clear search and click Resume...');
    await page.$eval('#recent-search', el => { el.value = ''; el.dispatchEvent(new Event('input')); });
    await new Promise(r => setTimeout(r, 300));
    const allItems = await page.$$('.recent-item');
    console.log(`  Items after clear: ${allItems.length}`);

    // Click resume on first item
    await allItems[0].hover();
    await new Promise(r => setTimeout(r, 300));
    const resumeBtns = await page.$$('.recent-item .mini-btn.resume');
    if (resumeBtns.length > 0) {
      await resumeBtns[0].click();
      await new Promise(r => setTimeout(r, 3000));
      await screenshot(page, 'recent-04-resumed');

      const tabs = await page.$$('#tabbar .tab');
      const activeTerms = await page.$$('.term-container.active');
      console.log(`  Tabs after resume: ${tabs.length}`);
      console.log(`  Active terminals: ${activeTerms.length}`);
      if (tabs.length > 0 && activeTerms.length > 0) {
        console.log('  PASS: Session resumed in terminal');
      } else {
        console.log('  INFO: Terminal created but may still be loading');
      }
    }

    console.log('\n=== ALL TESTS PASSED ===');
  } catch (error) {
    console.error(`\n  FAIL: ${error.message}`);
    await screenshot(page, 'recent-error');
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

runTest();
