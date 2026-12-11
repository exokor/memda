#!/usr/bin/env node
const puppeteer = require('puppeteer');
const TOKEN = process.env.CTM_TEST_TOKEN || 'test-token-placeholder';
const BASE = `http://localhost:3456/prompts.html?token=${TOKEN}`;

async function runTest() {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1920, height: 1080 });

  // Open prompt 3 directly
  await page.goto(BASE + '#prompt=3', { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 2000));

  // Screenshot the meta-bar area showing the Send button and usage badge
  const metaBar = await page.$('#meta-bar');
  if (metaBar) await metaBar.screenshot({ path: 'tests/screenshots/send-07-metabar.png' });

  // Open the dropdown
  const caret = await page.$('.send-dropdown-wrap .btn-caret');
  if (caret) await caret.click();
  await new Promise(r => setTimeout(r, 300));

  // Screenshot the top-right area with dropdown open
  await page.screenshot({
    path: 'tests/screenshots/send-08-dropdown-cropped.png',
    clip: { x: 800, y: 0, width: 600, height: 400 }
  });

  await browser.close();
  console.log('Visual screenshots saved.');
}

runTest();
