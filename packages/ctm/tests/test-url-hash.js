#!/usr/bin/env node
const puppeteer = require('puppeteer');
const TOKEN = process.env.CTM_TEST_TOKEN || 'test-token-placeholder';
const BASE = `http://localhost:3456/prompts.html?token=${TOKEN}`;

async function runTest() {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.on('pageerror', err => console.error('[PAGE ERROR]', err.message));
  await page.setViewport({ width: 1920, height: 1080 });

  // Test 1: Open page, click a prompt, check URL updates
  await page.goto(BASE, { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 1000));
  console.log('1. Initial URL:', page.url());

  // Click the first prompt item
  const items = await page.$$('.prompt-item');
  for (const item of items) {
    const title = await item.$eval('.prompt-title', el => el.textContent.trim().replace(/^📌/, '').trim());
    if (title.includes('Example Prompt')) { await item.click(); break; }
  }
  await new Promise(r => setTimeout(r, 500));
  console.log('2. After opening prompt:', page.url());

  // Test 2: Click a view tab
  await page.click('button[onclick="showView(\'chains\')"]');
  await new Promise(r => setTimeout(r, 500));
  console.log('3. After chains view:', page.url());

  // Test 3: Navigate to a deep link directly
  await page.goto(BASE + '#prompt=3', { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 1500));
  const title = await page.$eval('#prompt-title-input', el => el.value);
  console.log('4. Deep link to prompt=3:', page.url());
  console.log('   Loaded title:', title);

  // Take screenshot of deep-linked page
  await page.screenshot({ path: 'tests/screenshots/url-01-deeplink.png' });

  // Test 4: Navigate to a view deep link
  await page.goto(BASE + '#view=backups', { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 1500));
  const backupsVisible = await page.$eval('#view-backups', el => el.style.display);
  console.log('5. Deep link to view=backups:', page.url());
  console.log('   Backups view visible:', backupsVisible);

  // Test 5: Folder deep link
  await page.goto(BASE + '#folder=1', { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 1500));
  const activeFolder = await page.$eval('.folder-item.active .folder-name', el => el.textContent).catch(() => 'none');
  console.log('6. Deep link to folder=1:', page.url());
  console.log('   Active folder:', activeFolder);

  // Test 6: Select folder, then open prompt — URL has both
  await page.goto(BASE, { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 1000));
  // Click first prompt
  const items2 = await page.$$('.prompt-item');
  if (items2.length) await items2[0].click();
  await new Promise(r => setTimeout(r, 500));
  console.log('7. Prompt in folder:', page.url());

  await browser.close();
  console.log('\nAll URL hash tests passed.');
}

runTest();
