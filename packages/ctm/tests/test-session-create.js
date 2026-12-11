#!/usr/bin/env node
const puppeteer = require('puppeteer');
const path = require('path');

const TOKEN = process.env.CTM_TEST_TOKEN || 'test-token-placeholder';
const BASE_URL = `http://localhost:3456/?token=${TOKEN}`;
const SCREENSHOT_DIR = path.join(__dirname, 'screenshots');

const fs = require('fs');
if (!fs.existsSync(SCREENSHOT_DIR)) fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

async function screenshot(page, name) {
  const filePath = path.join(SCREENSHOT_DIR, `${name}.png`);
  await page.screenshot({ path: filePath, fullPage: false });
  console.log(`  Screenshot: ${filePath}`);
}

async function runTest() {
  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1920, height: 1080 });

  // Capture console messages
  page.on('console', msg => {
    console.log(`  [BROWSER ${msg.type()}] ${msg.text()}`);
  });

  page.on('pageerror', err => {
    console.error(`  [PAGE ERROR] ${err.message}`);
  });

  try {
    // Step 1: Load the page
    console.log('Step 1: Loading page...');
    await page.goto(BASE_URL, { waitUntil: 'networkidle2', timeout: 15000 });
    await screenshot(page, '01-page-loaded');

    // Check welcome screen is visible
    const welcomeText = await page.$eval('#welcome h2', el => el.textContent);
    console.log(`  Welcome text: "${welcomeText}"`);
    if (!welcomeText.includes('Welcome')) throw new Error('Welcome screen not found');
    console.log('  PASS: Welcome screen visible');

    // Step 2: Click "+ New Session" button
    console.log('\nStep 2: Clicking "+ New Session" button...');
    await page.click('.btn.primary');
    await new Promise(r => setTimeout(r, 500));
    await screenshot(page, '02-modal-opened');

    // Step 3: Verify modal appears
    console.log('\nStep 3: Verifying modal...');
    const modalVisible = await page.$eval('#new-session-modal', el => !el.classList.contains('hidden'));
    if (!modalVisible) throw new Error('Modal did not appear');
    console.log('  PASS: Modal is visible');

    // Step 4: Select "Shell" type
    console.log('\nStep 4: Selecting Shell type...');
    await page.select('#ns-type', 'shell');
    await new Promise(r => setTimeout(r, 300));
    await screenshot(page, '03-shell-selected');
    const selectedType = await page.$eval('#ns-type', el => el.value);
    console.log(`  Selected type: ${selectedType}`);
    if (selectedType !== 'shell') throw new Error('Shell type not selected');
    console.log('  PASS: Shell type selected');

    // Step 5: Click "Create" button
    console.log('\nStep 5: Clicking Create...');
    // Find the Create button in the modal
    const createBtn = await page.evaluateHandle(() => {
      const buttons = Array.from(document.querySelectorAll('.modal .btn.primary'));
      return buttons.find(b => b.textContent.includes('Create'));
    });
    if (!createBtn) throw new Error('Create button not found');
    await createBtn.click();

    // Wait for WebSocket to create session and terminal to render
    console.log('  Waiting for session creation...');
    await new Promise(r => setTimeout(r, 3000));
    await screenshot(page, '04-after-create');

    // Step 6: Verify terminal session created
    console.log('\nStep 6: Verifying terminal session...');

    // Check modal is closed
    const modalHidden = await page.$eval('#new-session-modal', el => el.classList.contains('hidden'));
    console.log(`  Modal hidden: ${modalHidden}`);

    // Check if a tab was created
    const tabs = await page.$$('#tabbar .tab');
    console.log(`  Tabs found: ${tabs.length}`);

    // Check if terminal container exists and is active
    const activeTerms = await page.$$('.term-container.active');
    console.log(`  Active terminal containers: ${activeTerms.length}`);

    // Check if xterm rendered
    const xtermExists = await page.$('.term-container.active .xterm');
    console.log(`  xterm element exists: ${!!xtermExists}`);

    // Check sidebar session list
    const sessionItems = await page.$$('.session-item');
    console.log(`  Session items in sidebar: ${sessionItems.length}`);

    // Check welcome is hidden
    const welcomeDisplay = await page.$eval('#welcome', el => getComputedStyle(el).display);
    console.log(`  Welcome display: ${welcomeDisplay}`);

    await screenshot(page, '05-terminal-session');

    if (activeTerms.length > 0 && xtermExists) {
      console.log('\n  PASS: Terminal session created and visible!');
    } else {
      // Dump more debug info
      const allContainers = await page.$$('.term-container');
      console.log(`  Total term containers: ${allContainers.length}`);
      const html = await page.$eval('#terminal-area', el => el.innerHTML.substring(0, 2000));
      console.log(`  terminal-area HTML: ${html}`);

      // Check WebSocket state
      const wsState = await page.evaluate(() => {
        return state.ws ? state.ws.readyState : 'no ws';
      });
      console.log(`  WebSocket state: ${wsState}`);

      const sessionsMap = await page.evaluate(() => {
        return { size: state.sessions.size, tabs: state.tabOrder };
      });
      console.log(`  Sessions map size: ${sessionsMap.size}, tabs: ${JSON.stringify(sessionsMap.tabs)}`);

      throw new Error('Terminal session not visible');
    }

    console.log('\n=== ALL TESTS PASSED ===');
  } catch (error) {
    console.error(`\n  FAIL: ${error.message}`);
    await screenshot(page, 'error-state');
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

runTest();
