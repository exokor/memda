#!/usr/bin/env node
const puppeteer = require('puppeteer');
const TOKEN = process.env.CTM_TEST_TOKEN || 'test-token-placeholder';
const BASE = `http://localhost:3456/?token=${TOKEN}`;

async function runTest() {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.on('pageerror', err => console.error('[PAGE ERROR]', err.message));
  await page.setViewport({ width: 1920, height: 1080 });

  await page.goto(BASE, { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 2000));

  // Screenshot 1: Initial state
  await page.screenshot({ path: 'tests/screenshots/perm-01-initial.png', fullPage: false });
  console.log('1. Page loaded');

  // Test: Click Permissions button
  const permBtn = await page.$('button[onclick*="showPermissionsPanel"]');
  if (!permBtn) {
    // Try finding by text
    const btns = await page.$$('.topbar button, .topbar .btn');
    for (const btn of btns) {
      const text = await page.evaluate(el => el.textContent, btn);
      if (text.includes('Permissions') || text.includes('permissions')) {
        await btn.click();
        break;
      }
    }
  } else {
    await permBtn.click();
  }
  await new Promise(r => setTimeout(r, 1000));

  // Screenshot 2: Permissions panel
  await page.screenshot({ path: 'tests/screenshots/perm-02-panel.png', fullPage: false });
  console.log('2. Permissions panel opened');

  // Check panel is visible
  const panelVisible = await page.evaluate(() => {
    const panel = document.getElementById('permissions-panel');
    if (!panel) return 'not found';
    return panel.style.display !== 'none' ? 'visible' : 'hidden';
  });
  console.log('   Panel visibility:', panelVisible);

  // Test: Click "Scan Sessions" button
  const scanBtn = await page.$('button[onclick*="scanToolUsage"]');
  if (scanBtn) {
    await scanBtn.click();
    console.log('3. Clicked Scan Sessions');
    await new Promise(r => setTimeout(r, 3000));
  } else {
    console.log('3. Scan Sessions button not found, trying by text...');
    const allBtns = await page.$$('button');
    for (const btn of allBtns) {
      const text = await page.evaluate(el => el.textContent, btn);
      if (text.includes('Scan')) {
        await btn.click();
        console.log('   Found and clicked scan button:', text.trim());
        await new Promise(r => setTimeout(r, 3000));
        break;
      }
    }
  }

  // Screenshot 3: After scan
  await page.screenshot({ path: 'tests/screenshots/perm-03-scanned.png', fullPage: false });

  // Check discovered tools
  const toolCount = await page.evaluate(() => {
    const groups = document.querySelectorAll('.perm-tool-group');
    return groups.length;
  });
  console.log('   Discovered tool groups:', toolCount);

  // Check scope dropdown
  const scopeOptions = await page.evaluate(() => {
    const select = document.getElementById('perm-scope-select');
    if (!select) return [];
    return Array.from(select.options).map(o => ({ value: o.value, text: o.textContent }));
  });
  console.log('4. Scope dropdown options:', JSON.stringify(scopeOptions));

  // Test: Toggle a tool approval
  const toggleBtn = await page.$('.perm-toggle');
  if (toggleBtn) {
    const beforeState = await page.evaluate(el => el.textContent.trim(), toggleBtn);
    console.log('5. Toggle button state before:', beforeState);
    await toggleBtn.click();
    await new Promise(r => setTimeout(r, 1000));
    const afterState = await page.evaluate(el => el.textContent.trim(), toggleBtn);
    console.log('   Toggle button state after:', afterState);

    // Screenshot 4: After toggle
    await page.screenshot({ path: 'tests/screenshots/perm-04-toggled.png', fullPage: false });

    // Undo the toggle
    await toggleBtn.click();
    await new Promise(r => setTimeout(r, 500));
    console.log('   Toggled back');
  } else {
    console.log('5. No toggle button found');
  }

  // Test: Hash routing - navigate with #tab=permissions
  await page.goto(BASE + '#tab=permissions', { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 2000));
  const panelVisibleAfterHash = await page.evaluate(() => {
    const panel = document.getElementById('permissions-panel');
    if (!panel) return 'not found';
    return panel.style.display !== 'none' ? 'visible' : 'hidden';
  });
  console.log('6. Hash routing #tab=permissions:', panelVisibleAfterHash);
  await page.screenshot({ path: 'tests/screenshots/perm-05-hash-route.png', fullPage: false });

  await browser.close();
  console.log('\nPermission Manager tests complete.');
}

runTest();
