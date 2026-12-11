#!/usr/bin/env node
const puppeteer = require('puppeteer');
const TOKEN = process.env.CTM_TEST_TOKEN || 'test-token-placeholder';
const BASE = `http://localhost:3456/prompts.html?token=${TOKEN}`;

async function runTest() {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1920, height: 1080 });
  await page.goto(BASE + '#prompt=3', { waitUntil: 'networkidle2', timeout: 15000 });
  await new Promise(r => setTimeout(r, 2000));

  // Open dropdown
  await page.click('.send-dropdown-wrap .btn-caret');
  await new Promise(r => setTimeout(r, 300));

  // Get dropdown bounding box and screenshot that area with some padding
  const dd = await page.$('#send-dropdown');
  const box = await dd.boundingBox();
  if (box) {
    await page.screenshot({
      path: 'tests/screenshots/send-09-dropdown-final.png',
      clip: { x: box.x - 40, y: box.y - 50, width: box.width + 80, height: box.height + 60 }
    });
  }

  await browser.close();
  console.log('Done.');
}
runTest();
