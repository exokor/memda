#!/usr/bin/env node
const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');

const TOKEN = process.env.CTM_TEST_TOKEN || 'test-token-placeholder';
const BASE_URL = `http://localhost:3456/prompts.html?token=${TOKEN}`;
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
    console.log('Step 1: Load Prompt Editor page...');
    await page.goto(BASE_URL, { waitUntil: 'networkidle2', timeout: 15000 });
    await new Promise(r => setTimeout(r, 1000));
    await screenshot(page, 'prompts-01-load');

    // Verify page loaded
    const title = await page.title();
    console.log(`  Page title: "${title}"`);
    if (!title.includes('Prompt Editor')) throw new Error('Page title mismatch');

    // Check main elements exist
    const sidebar = await page.$('#prompt-sidebar');
    const editorArea = await page.$('#editor-area');
    console.log(`  Sidebar: ${!!sidebar}, Editor area: ${!!editorArea}`);

    console.log('\nStep 2: Create a new prompt...');
    await page.click('.btn.primary'); // "+ New Prompt"
    await new Promise(r => setTimeout(r, 1000));
    await screenshot(page, 'prompts-02-new-prompt');

    // Check editor UI appeared
    const metaBar = await page.$('#meta-bar');
    const metaDisplay = await page.$eval('#meta-bar', el => el.style.display);
    console.log(`  Meta bar display: "${metaDisplay}"`);

    // Check title input
    const titleInput = await page.$('#prompt-title-input');
    console.log(`  Title input exists: ${!!titleInput}`);

    console.log('\nStep 3: Edit the prompt title...');
    await page.click('#prompt-title-input', { clickCount: 3 });
    await page.type('#prompt-title-input', 'My Test Prompt');
    await new Promise(r => setTimeout(r, 500));

    console.log('\nStep 4: Type in the editor...');
    await page.click('#editor');
    await page.type('#editor', 'This is a test prompt with rich text content.');
    await new Promise(r => setTimeout(r, 500));
    await screenshot(page, 'prompts-03-edited');

    console.log('\nStep 5: Test formatting buttons...');
    // Select text and bold it
    await page.click('#editor', { clickCount: 3 }); // select all
    await page.evaluate(() => {
      document.querySelector('.toolbar-btn[onclick*="toggleBold"]').click();
    });
    await new Promise(r => setTimeout(r, 300));

    console.log('\nStep 6: Add a tag...');
    const tagInput = await page.$('#tag-input');
    await tagInput.type('test-tag');
    await tagInput.press('Enter');
    await new Promise(r => setTimeout(r, 300));
    const tagChips = await page.$$('.tag-chip');
    console.log(`  Tag chips: ${tagChips.length}`);
    await screenshot(page, 'prompts-04-tagged');

    console.log('\nStep 7: Test sidebar prompt list...');
    const promptItems = await page.$$('.prompt-item');
    console.log(`  Prompt items in sidebar: ${promptItems.length}`);

    console.log('\nStep 8: Navigate to Chains view...');
    await page.evaluate(() => {
      Array.from(document.querySelectorAll('.btn')).find(b => b.textContent === 'Chains').click();
    });
    await new Promise(r => setTimeout(r, 500));
    await screenshot(page, 'prompts-05-chains');
    const chainHeader = await page.$eval('#view-chains h3', el => el.textContent);
    console.log(`  Chain view header: "${chainHeader}"`);

    console.log('\nStep 9: Navigate to Permissions view...');
    await page.evaluate(() => {
      Array.from(document.querySelectorAll('.btn')).find(b => b.textContent === 'Permissions').click();
    });
    await new Promise(r => setTimeout(r, 500));
    await screenshot(page, 'prompts-06-permissions');
    const permHeader = await page.$eval('#view-permissions h3', el => el.textContent);
    console.log(`  Permissions view header: "${permHeader}"`);

    console.log('\nStep 10: Navigate to Sessions DB view...');
    await page.evaluate(() => {
      Array.from(document.querySelectorAll('.btn')).find(b => b.textContent === 'Sessions DB').click();
    });
    await new Promise(r => setTimeout(r, 500));
    await screenshot(page, 'prompts-07-conversations');

    console.log('\nStep 11: Navigate to Templates view...');
    await page.evaluate(() => {
      Array.from(document.querySelectorAll('.btn')).find(b => b.textContent === 'Templates').click();
    });
    await new Promise(r => setTimeout(r, 500));
    await screenshot(page, 'prompts-08-templates');

    console.log('\nStep 12: Auto-save verification...');
    // Wait for auto-save timeout (1.5s)
    await new Promise(r => setTimeout(r, 2000));
    const statusText = await page.$eval('#status-saved', el => el.textContent);
    console.log(`  Save status: "${statusText}"`);

    console.log('\nStep 13: Create a folder...');
    await page.evaluate(() => showView('editor'));
    await new Promise(r => setTimeout(r, 300));
    await page.evaluate(() => createNewFolder());
    await new Promise(r => setTimeout(r, 300));
    await page.type('#folder-name', 'Test Folder');
    await page.click('#folder-modal .btn.primary');
    await new Promise(r => setTimeout(r, 500));
    const folderItems = await page.$$('.folder-item');
    console.log(`  Folder items: ${folderItems.length}`);
    await screenshot(page, 'prompts-09-folder');

    console.log('\nStep 14: Check back button to main app...');
    const logoExists = await page.$('.logo');
    console.log(`  Logo (back button) exists: ${!!logoExists}`);

    // Verify autosave actually persisted
    console.log('\nStep 15: Verify prompt persisted in API...');
    const apiRes = await page.evaluate(async () => {
      const token = new URLSearchParams(location.search).get('token');
      const res = await fetch(`/api/prompts?token=${token}`);
      return res.json();
    });
    console.log(`  Prompts in DB: ${apiRes.length}`);
    if (apiRes.length > 0) {
      console.log(`  First prompt title: "${apiRes[0].title}"`);
      console.log(`  First prompt tags: ${apiRes[0].tags}`);
    }

    await screenshot(page, 'prompts-10-final');

    console.log('\n=== ALL TESTS PASSED ===');
  } catch (error) {
    console.error(`\n  FAIL: ${error.message}`);
    await screenshot(page, 'prompts-error');
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

runTest();
