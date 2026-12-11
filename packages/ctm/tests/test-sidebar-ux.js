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

  // Screenshot 1: Initial sidebar
  const sidebar = await page.$('#prompt-sidebar');
  if (sidebar) await sidebar.screenshot({ path: 'tests/screenshots/sidebar-01-initial.png' });

  // Click the first prompt item
  const items = await page.$$('.prompt-item');
  for (const item of items) {
    const title = await item.$eval('.prompt-title', el => el.textContent.trim());
    if (title.includes('Example Prompt')) { await item.click(); break; }
  }
  await new Promise(r => setTimeout(r, 500));

  // Screenshot 2: Sidebar with active prompt
  if (sidebar) await sidebar.screenshot({ path: 'tests/screenshots/sidebar-02-active.png' });

  // Hover over a prompt to show actions
  const firstItem = await page.$('.prompt-item');
  if (firstItem) {
    await firstItem.hover();
    await new Promise(r => setTimeout(r, 300));
  }
  if (sidebar) await sidebar.screenshot({ path: 'tests/screenshots/sidebar-03-hover.png' });

  // Test: Edit title in meta bar and check sidebar sync
  await page.evaluate(() => {
    const input = document.getElementById('prompt-title-input');
    input.value = 'Example Prompt - Updated';
    input.dispatchEvent(new Event('input'));
  });
  await new Promise(r => setTimeout(r, 300));
  if (sidebar) await sidebar.screenshot({ path: 'tests/screenshots/sidebar-04-title-sync.png' });

  // Restore title
  await page.evaluate(() => {
    const input = document.getElementById('prompt-title-input');
    input.value = 'Example Prompt';
    input.dispatchEvent(new Event('input'));
  });
  await new Promise(r => setTimeout(r, 300));

  // Test: Click pin button
  const pinBtn = await page.$('.prompt-item .act-btn');
  if (pinBtn) {
    await page.evaluate(() => {
      // Hover on first prompt item to show actions
      const item = document.querySelector('.prompt-item');
      item.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
    });
    await new Promise(r => setTimeout(r, 300));
  }

  // Full page screenshot
  await page.screenshot({ path: 'tests/screenshots/sidebar-05-full.png' });

  // Check drag handles exist
  const handles = await page.$$('.drag-handle');
  console.log('Drag handles found:', handles.length);

  // Check action buttons exist
  const actionBtns = await page.$$('.prompt-actions .act-btn');
  console.log('Action buttons found:', actionBtns.length);

  // Check folder actions
  const folderActions = await page.$$('.folder-actions .act-btn');
  console.log('Folder action buttons found:', folderActions.length);

  await browser.close();
  console.log('\nScreenshots saved.');
}

runTest();
