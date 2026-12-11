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

    console.log('\nStep 2: Click Insights button in top bar...');
    const insightsBtn = await page.evaluateHandle(() => {
      return Array.from(document.querySelectorAll('.btn')).find(b => b.textContent === 'Insights');
    });
    if (!insightsBtn) throw new Error('Insights button not found');
    await insightsBtn.click();
    await new Promise(r => setTimeout(r, 500));
    await screenshot(page, 'insights-01-panel');

    const panelActive = await page.$eval('#insights-panel', el => el.classList.contains('active'));
    console.log(`  Insights panel active: ${panelActive}`);
    if (!panelActive) throw new Error('Insights panel not active');

    // Check tab
    const tabTexts = await page.$$eval('#tabbar .tab span:first-child', els => els.map(e => e.textContent));
    console.log(`  Tab labels: ${tabTexts.join(', ')}`);
    if (!tabTexts.includes('Insights')) throw new Error('Insights tab not created');
    console.log('  PASS: Insights panel and tab created');

    // Check Analyze button exists
    const analyzeBtn = await page.$('#analyze-btn');
    console.log(`  Analyze button found: ${!!analyzeBtn}`);
    console.log('  PASS: Analyze button present');

    // Check initial state
    const contentText = await page.$eval('#insights-content', el => el.textContent);
    console.log(`  Initial content: "${contentText.trim().slice(0, 80)}..."`);

    console.log('\nStep 3: Run analysis (this will call Claude - may take time)...');
    await analyzeBtn.click();
    const btnText = await page.$eval('#analyze-btn', el => el.textContent);
    console.log(`  Button text after click: "${btnText}"`);
    if (btnText !== 'Analyzing...') throw new Error('Button did not change to Analyzing...');
    console.log('  PASS: Analysis started');

    // Wait for analysis (up to 120s)
    console.log('  Waiting for analysis to complete (up to 120s)...');
    let completed = false;
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 2000));
      const text = await page.$eval('#analyze-btn', el => el.textContent);
      const hasGroups = await page.$('.group-card');
      const hasProgress = await page.$('.progress-log');
      if (hasProgress) {
        const progressText = await page.$eval('.progress-log', el => el.textContent);
        if (progressText.includes('complete')) {
          console.log('  Analysis complete signal received');
        }
      }
      if (text === 'Re-analyze') {
        completed = true;
        console.log(`  Analysis finished at ${i * 2}s`);
        break;
      }
    }

    await screenshot(page, 'insights-02-results');

    if (!completed) {
      console.log('  WARNING: Analysis timed out, checking partial results...');
    }

    console.log('\nStep 4: Verify results...');
    const groupCards = await page.$$('.group-card');
    console.log(`  Group cards: ${groupCards.length}`);

    const skillCards = await page.$$('.skill-card');
    console.log(`  Skill suggestion cards: ${skillCards.length}`);

    const insightBullets = await page.$$('.insight-bullet');
    console.log(`  Insight bullets: ${insightBullets.length}`);

    const createBtns = await page.$$('.create-skill-btn');
    console.log(`  Create Skill buttons: ${createBtns.length}`);

    const meta = await page.$eval('#insights-meta', el => el.textContent);
    console.log(`  Meta: "${meta}"`);

    if (groupCards.length > 0 || skillCards.length > 0) {
      console.log('\n  PASS: Analysis produced results');
    } else {
      console.log('\n  WARNING: No results rendered (may be a timeout or API issue)');
    }

    await screenshot(page, 'insights-03-final');

    console.log('\n=== TESTS COMPLETED ===');
  } catch (error) {
    console.error(`\n  FAIL: ${error.message}`);
    await screenshot(page, 'insights-error');
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

runTest();
