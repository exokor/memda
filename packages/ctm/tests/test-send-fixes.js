#!/usr/bin/env node
const puppeteer = require('puppeteer');
const TOKEN = process.env.CTM_TEST_TOKEN || 'test-token-placeholder';
const BASE = `http://localhost:3456/prompts.html?token=${TOKEN}`;

async function runTest() {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.on('pageerror', err => console.error('[PAGE ERROR]', err.message));
  await page.setViewport({ width: 1920, height: 1080 });

  await page.goto(BASE + '#prompt=3', { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 2000));

  // Test 1: Send button guard - clicking multiple times should not create multiple sessions
  // Simulate clicking Send twice quickly
  const sendBtn = await page.$('.send-dropdown-wrap .btn-main');
  console.log('=== Fix 1: Debounce Send ===');

  // First click — should go through
  await sendBtn.click();
  await new Promise(r => setTimeout(r, 200));
  const btnText1 = await page.$eval('.send-dropdown-wrap .btn-main', el => el.textContent);
  const btnDisabled1 = await page.$eval('.send-dropdown-wrap .btn-main', el => el.disabled);
  console.log('1. After first click - button text:', btnText1.trim());
  console.log('   Button disabled:', btnDisabled1);

  // Second click — should be blocked by guard
  await sendBtn.click();
  await new Promise(r => setTimeout(r, 200));
  // Check pendingPromptSend is still set (not reset/replaced)
  const pending = await page.evaluate(() => !!state.pendingPromptSend);
  console.log('2. Pending prompt send exists:', pending);

  // Wait for the safety timeout or session creation, then check button resets
  // (We won't wait 15s, just verify the guard works)

  // Reset for next test
  await page.evaluate(() => { state.pendingPromptSend = null; resetSendButton(); });

  // Test 2: Image in plain text
  console.log('\n=== Fix 2: Images in Copy ===');

  // Insert a fake image into the editor
  await page.evaluate(() => {
    const editor = document.getElementById('editor');
    const img = document.createElement('img');
    img.src = '/api/images/file/test-image-abc123.png?token=xyz';
    img.dataset.imageId = '99';
    editor.appendChild(img);
  });

  const plainText = await page.evaluate(() => getPromptPlainText());
  console.log('3. Plain text includes image ref:', plainText.includes('[Image: test-image-abc123.png]'));
  console.log('   Image ref text:', plainText.match(/\[Image: [^\]]+\]/)?.[0] || '(not found)');

  // Test markdown copy
  const mdResult = await page.evaluate(() => {
    const editor = document.getElementById('editor');
    return htmlToMarkdown(editor.innerHTML);
  });
  console.log('4. Markdown includes image:', mdResult.includes('![Image]'));
  console.log('   Image md:', mdResult.match(/!\[Image\]\([^)]+\)/)?.[0] || '(not found)');

  // Clean up the fake image
  await page.evaluate(() => {
    const editor = document.getElementById('editor');
    const img = editor.querySelector('img[data-image-id="99"]');
    if (img) img.remove();
  });

  await browser.close();
  console.log('\nAll fix tests complete.');
}

runTest();
