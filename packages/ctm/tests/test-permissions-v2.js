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

  // Open permissions panel
  const btns = await page.$$('.topbar button, .topbar .btn');
  for (const btn of btns) {
    const text = await page.evaluate(el => el.textContent, btn);
    if (text.includes('Permissions')) { await btn.click(); break; }
  }
  await new Promise(r => setTimeout(r, 1000));

  // Click Scan Sessions
  await page.evaluate(() => {
    const btns = document.querySelectorAll('button');
    for (const b of btns) { if (b.textContent.includes('Scan')) { b.click(); break; } }
  });
  await new Promise(r => setTimeout(r, 3000));

  // Screenshot 1: Full panel with risk badges
  await page.screenshot({ path: 'tests/screenshots/perm-v2-01-scanned.png', fullPage: false });
  console.log('1. Scanned - check risk badges');

  // Check risk badges exist
  const riskBadges = await page.evaluate(() => {
    const badges = document.querySelectorAll('.perm-risk');
    const counts = { high: 0, medium: 0, low: 0 };
    badges.forEach(b => { if (counts[b.textContent] !== undefined) counts[b.textContent]++; });
    return counts;
  });
  console.log('   Risk badges:', JSON.stringify(riskBadges));

  // Check search bar visible
  const searchVisible = await page.evaluate(() => {
    return document.getElementById('perm-search-bar').style.display !== 'none';
  });
  console.log('2. Search bar visible:', searchVisible);

  // Check bulk bar visible
  const bulkVisible = await page.evaluate(() => {
    return document.getElementById('perm-bulk-bar').style.display !== 'none';
  });
  console.log('   Bulk bar visible:', bulkVisible);

  // Test search filter
  await page.type('#perm-search', 'bash');
  await new Promise(r => setTimeout(r, 300));
  const visibleAfterSearch = await page.evaluate(() => {
    const groups = document.querySelectorAll('.perm-tool-group:not(.hidden-by-filter)');
    return groups.length;
  });
  const hiddenAfterSearch = await page.evaluate(() => {
    return document.querySelectorAll('.perm-tool-group.hidden-by-filter').length;
  });
  console.log('3. Search "bash" - visible:', visibleAfterSearch, 'hidden:', hiddenAfterSearch);

  await page.screenshot({ path: 'tests/screenshots/perm-v2-02-search.png', fullPage: false });

  // Clear search
  await page.evaluate(() => { document.getElementById('perm-search').value = ''; });
  await page.evaluate(() => filterPermTools());

  // Test risk filter - high only
  await page.select('#perm-risk-filter', 'high');
  await new Promise(r => setTimeout(r, 300));
  const highOnly = await page.evaluate(() => {
    return document.querySelectorAll('.perm-tool-group:not(.hidden-by-filter)').length;
  });
  console.log('4. Risk filter "high" - visible:', highOnly);

  await page.screenshot({ path: 'tests/screenshots/perm-v2-03-risk-filter.png', fullPage: false });

  // Reset risk filter
  await page.select('#perm-risk-filter', '');
  await page.evaluate(() => filterPermTools());

  // Test status filter
  await page.select('#perm-status-filter', 'unapproved');
  await new Promise(r => setTimeout(r, 300));
  const unapprovedCount = await page.evaluate(() => {
    return document.querySelectorAll('.perm-tool-group:not(.hidden-by-filter)').length;
  });
  console.log('5. Status filter "unapproved" - visible:', unapprovedCount);

  // Reset
  await page.select('#perm-status-filter', '');
  await page.evaluate(() => filterPermTools());

  // Check bulk summary text
  const summaryText = await page.evaluate(() => {
    return document.getElementById('perm-bulk-summary')?.textContent || '';
  });
  console.log('6. Bulk summary:', summaryText);

  // Test Select All with low risk filter (safe for testing)
  await page.select('#perm-risk-filter', 'low');
  await page.evaluate(() => filterPermTools());
  await new Promise(r => setTimeout(r, 200));

  const lowVisibleCount = await page.evaluate(() => {
    return document.querySelectorAll('.perm-tool-group:not(.hidden-by-filter)').length;
  });
  console.log('7. Low risk tools visible:', lowVisibleCount);

  await page.screenshot({ path: 'tests/screenshots/perm-v2-04-low-risk.png', fullPage: false });

  // Test Select All button exists
  const selectAllExists = await page.evaluate(() => {
    return !!document.querySelector('.perm-bulk-bar button');
  });
  console.log('8. Select All button exists:', selectAllExists);

  await browser.close();
  console.log('\nPermission Manager v2 tests complete.');
}

runTest();
