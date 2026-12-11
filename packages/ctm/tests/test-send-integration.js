#!/usr/bin/env node
const puppeteer = require('puppeteer');
const TOKEN = process.env.CTM_TEST_TOKEN || 'test-token-placeholder';
const BASE_PROMPTS = `http://localhost:3456/prompts.html?token=${TOKEN}`;
const BASE_MAIN = `http://localhost:3456/?token=${TOKEN}`;

async function runTest() {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });

  // --- Test 1: API - Track prompt usage ---
  console.log('=== API Tests ===');
  const http = require('http');
  const testSessionId = 'test-session-' + Date.now();

  // Track usage for prompt 3
  const trackRes = await fetch(`http://localhost:3456/api/prompts/3/usage?token=${TOKEN}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: testSessionId }),
  });
  const trackData = await trackRes.json();
  console.log('1. Track usage:', trackData);

  // Get usage stats
  const statsRes = await fetch(`http://localhost:3456/api/prompts/3/usage?token=${TOKEN}`);
  const stats = await statsRes.json();
  console.log('2. Usage stats:', stats);
  console.log('   use_count > 0:', stats.use_count > 0);

  // Get usage sessions
  const sessionsRes = await fetch(`http://localhost:3456/api/prompts/3/usage/sessions?token=${TOKEN}`);
  const sessions = await sessionsRes.json();
  console.log('3. Usage sessions:', sessions.length, 'entries');
  console.log('   Latest session:', sessions[0]?.session_id);

  // Get session prompts (reverse lookup)
  const sessionPromptsRes = await fetch(`http://localhost:3456/api/session-prompts?session_id=${testSessionId}&token=${TOKEN}`);
  const sessionPrompts = await sessionPromptsRes.json();
  console.log('4. Session prompts:', sessionPrompts.length, 'entries');
  console.log('   First prompt title:', sessionPrompts[0]?.title);

  // --- Test 2: UI - Dropdown on prompts page ---
  console.log('\n=== UI Tests ===');
  const page = await browser.newPage();
  page.on('pageerror', err => console.error('[PAGE ERROR]', err.message));
  await page.setViewport({ width: 1920, height: 1080 });
  await page.goto(BASE_PROMPTS, { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 1500));

  // Open prompt 3
  await page.goto(BASE_PROMPTS + '#prompt=3', { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 1500));

  // Check usage badge appears (since we just tracked usage)
  const badgeText = await page.$eval('#usage-badge-wrap', el => el.textContent.trim()).catch(() => '');
  console.log('5. Usage badge text:', badgeText || '(empty)');
  console.log('   Badge shows usage:', badgeText.includes('Used'));

  // Open dropdown and screenshot
  const caret = await page.$('.send-dropdown-wrap .btn-caret');
  if (caret) await caret.click();
  await new Promise(r => setTimeout(r, 300));

  // Crop screenshot of just the dropdown area
  const dropWrap = await page.$('.send-dropdown-wrap');
  if (dropWrap) {
    await dropWrap.screenshot({ path: 'tests/screenshots/send-04-dropdown-detail.png' });
  }
  await page.screenshot({ path: 'tests/screenshots/send-05-with-badge.png' });

  // Test copy as text
  // We can't easily verify clipboard in headless, but we can verify the function exists
  const hasCopyFn = await page.evaluate(() => typeof copyPromptText === 'function');
  console.log('6. copyPromptText function exists:', hasCopyFn);

  const hasCopyMdFn = await page.evaluate(() => typeof copyPromptMarkdown === 'function');
  console.log('7. copyPromptMarkdown function exists:', hasCopyMdFn);

  // Test htmlToMarkdown
  const md = await page.evaluate(() => htmlToMarkdown('<h1>Title</h1><p>Hello <strong>world</strong></p><ul><li>Item 1</li><li>Item 2</li></ul>'));
  console.log('8. HTML to Markdown:', JSON.stringify(md));

  // --- Test 3: Main page shows linked prompts ---
  console.log('\n=== Main Page Tests ===');
  const mainPage = await browser.newPage();
  mainPage.on('pageerror', err => console.error('[MAIN PAGE ERROR]', err.message));
  await mainPage.setViewport({ width: 1920, height: 1080 });
  await mainPage.goto(BASE_MAIN, { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 2000));

  // Check that refreshSessionPrompts and openPromptInEditor functions exist
  const hasRefresh = await mainPage.evaluate(() => typeof refreshSessionPrompts === 'function');
  console.log('9. refreshSessionPrompts exists:', hasRefresh);
  const hasOpenPrompt = await mainPage.evaluate(() => typeof openPromptInEditor === 'function');
  console.log('10. openPromptInEditor exists:', hasOpenPrompt);

  // Check hash routing function exists
  const hasHashCheck = await mainPage.evaluate(() => typeof checkHashSession === 'function');
  console.log('11. checkHashSession exists:', hasHashCheck);

  await mainPage.screenshot({ path: 'tests/screenshots/send-06-main-page.png' });

  await browser.close();
  console.log('\nAll integration tests complete.');
}

runTest();
