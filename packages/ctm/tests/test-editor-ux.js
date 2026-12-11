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

  // Click on the first prompt item
  const items = await page.$$('.prompt-item');
  let clicked = false;
  for (const item of items) {
    const title = await item.$eval('.prompt-title', el => el.textContent.trim());
    if (title.includes('Example Prompt')) {
      await item.click();
      clicked = true;
      console.log('Clicked:', title);
      break;
    }
  }
  if (!clicked && items.length > 0) {
    const title = await items[0].$eval('.prompt-title', el => el.textContent.trim());
    await items[0].click();
    console.log('Clicked first item:', title);
  }
  await new Promise(r => setTimeout(r, 800));

  // Full page screenshot
  await page.screenshot({ path: 'tests/screenshots/editor-ux-full.png' });

  // Editor area only
  const editorArea = await page.$('#editor-area');
  if (editorArea) {
    await editorArea.screenshot({ path: 'tests/screenshots/editor-ux-editor-area.png' });
  }

  // Get editor HTML content for analysis
  const editorHtml = await page.$eval('#editor', el => el.innerHTML);
  console.log('\n--- Editor HTML (first 2000 chars) ---');
  console.log(editorHtml.substring(0, 2000));

  // Get computed styles
  const styles = await page.evaluate(() => {
    const editor = document.getElementById('editor');
    const wrapper = document.querySelector('.editor-wrapper');
    const cs = getComputedStyle(editor);
    const ws = getComputedStyle(wrapper);
    return {
      editor: {
        fontFamily: cs.fontFamily,
        fontSize: cs.fontSize,
        lineHeight: cs.lineHeight,
        color: cs.color,
        padding: cs.padding,
        maxWidth: cs.maxWidth,
      },
      wrapper: {
        padding: ws.padding,
        fontSize: ws.fontSize,
        maxWidth: ws.maxWidth,
        background: ws.backgroundColor,
      }
    };
  });
  console.log('\n--- Computed Styles ---');
  console.log('Editor:', JSON.stringify(styles.editor, null, 2));
  console.log('Wrapper:', JSON.stringify(styles.wrapper, null, 2));

  await browser.close();
}

runTest();
