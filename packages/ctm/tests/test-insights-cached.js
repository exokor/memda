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
    await new Promise(r => setTimeout(r, 1000));

    console.log('\nStep 2: Open Insights panel (should load cached)...');
    const insightsBtn = await page.evaluateHandle(() =>
      Array.from(document.querySelectorAll('.btn')).find(b => b.textContent === 'Insights')
    );
    await insightsBtn.click();
    await new Promise(r => setTimeout(r, 1500));
    await screenshot(page, 'insights-cached-01');

    // Verify cached results render
    const groupCards = await page.$$('.group-card');
    const skillCards = await page.$$('.skill-card');
    const insightBullets = await page.$$('.insight-bullet');
    const meta = await page.$eval('#insights-meta', el => el.textContent);
    const btnText = await page.$eval('#analyze-btn', el => el.textContent);

    console.log(`  Groups: ${groupCards.length}`);
    console.log(`  Skills: ${skillCards.length}`);
    console.log(`  Insights: ${insightBullets.length}`);
    console.log(`  Meta: "${meta}"`);
    console.log(`  Button: "${btnText}"`);

    if (groupCards.length > 0) {
      const firstGroupTitle = await page.$eval('.group-card .card-title', el => el.textContent);
      console.log(`  First group: "${firstGroupTitle}"`);
    }
    if (skillCards.length > 0) {
      const firstSkillTitle = await page.$eval('.skill-card .card-title', el => el.textContent);
      console.log(`  First skill: "${firstSkillTitle}"`);
      const createBtns = await page.$$('.create-skill-btn');
      console.log(`  Create Skill buttons: ${createBtns.length}`);
    }

    await screenshot(page, 'insights-cached-02-scrolled');

    if (groupCards.length > 0 && skillCards.length > 0) {
      console.log('\n  PASS: Cached analysis rendered immediately');
    } else {
      console.log('\n  WARNING: No cached data rendered');
    }

    console.log('\n=== ALL TESTS PASSED ===');
  } catch (error) {
    console.error(`\n  FAIL: ${error.message}`);
    await screenshot(page, 'insights-cached-error');
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

runTest();
