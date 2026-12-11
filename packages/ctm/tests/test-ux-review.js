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

  // Screenshot 1: Empty/welcome state
  await page.screenshot({ path: 'tests/screenshots/ux-01-welcome.png' });

  // Click on the first prompt item
  const items = await page.$$('.prompt-item');
  for (const item of items) {
    const title = await item.$eval('.prompt-title', el => el.textContent.trim());
    if (title.includes('Example Prompt')) {
      await item.click();
      console.log('Clicked:', title);
      break;
    }
  }
  await new Promise(r => setTimeout(r, 800));

  // Screenshot 2: Full page with editor open
  await page.screenshot({ path: 'tests/screenshots/ux-02-editor-full.png' });

  // Screenshot 3: Editor content area (cropped)
  const editorWrapper = await page.$('.editor-wrapper');
  if (editorWrapper) {
    await editorWrapper.screenshot({ path: 'tests/screenshots/ux-03-editor-content.png' });
  }

  // Screenshot 4: Meta bar and toolbar area
  const metaBar = await page.$('.meta-bar');
  const toolbar = await page.$('.editor-toolbar');
  if (metaBar && toolbar) {
    const mBox = await metaBar.boundingBox();
    const tBox = await toolbar.boundingBox();
    const clip = {
      x: mBox.x,
      y: mBox.y,
      width: Math.max(mBox.width, tBox.width),
      height: (tBox.y + tBox.height) - mBox.y
    };
    await page.screenshot({ path: 'tests/screenshots/ux-04-meta-toolbar.png', clip });
  }

  // Screenshot 5: Sidebar
  const sidebar = await page.$('#prompt-sidebar');
  if (sidebar) {
    await sidebar.screenshot({ path: 'tests/screenshots/ux-05-sidebar.png' });
  }

  // Screenshot 6: Scroll down to see more content
  await page.evaluate(() => {
    const w = document.querySelector('.editor-wrapper');
    if (w) w.scrollTop = w.scrollHeight;
  });
  await new Promise(r => setTimeout(r, 300));
  await page.screenshot({ path: 'tests/screenshots/ux-06-scrolled-bottom.png' });

  // Screenshot 7: Mobile-ish width
  await page.setViewport({ width: 768, height: 1024 });
  await new Promise(r => setTimeout(r, 500));
  await page.screenshot({ path: 'tests/screenshots/ux-07-tablet.png' });

  // Check some computed styles for the analysis
  await page.setViewport({ width: 1920, height: 1080 });
  await new Promise(r => setTimeout(r, 300));

  const styles = await page.evaluate(() => {
    const editor = document.getElementById('editor');
    const wrapper = document.querySelector('.editor-wrapper');
    const metaBar = document.querySelector('.meta-bar');
    const titleInput = document.getElementById('prompt-title-input');
    const toolbar = document.querySelector('.editor-toolbar');

    const get = el => {
      if (!el) return null;
      const cs = getComputedStyle(el);
      return {
        fontFamily: cs.fontFamily,
        fontSize: cs.fontSize,
        lineHeight: cs.lineHeight,
        color: cs.color,
        background: cs.backgroundColor,
        padding: cs.padding,
        maxWidth: cs.maxWidth,
        margin: cs.margin,
      };
    };

    // Check link styles
    const links = editor.querySelectorAll('a');
    const linkStyles = links.length ? getComputedStyle(links[0]) : null;

    // Check strong/bold styles
    const strongs = editor.querySelectorAll('strong');
    const strongStyle = strongs.length ? getComputedStyle(strongs[0]) : null;

    // Check paragraphs
    const paragraphs = editor.querySelectorAll('p');
    const pStyle = paragraphs.length ? getComputedStyle(paragraphs[0]) : null;

    return {
      editor: get(editor),
      wrapper: get(wrapper),
      metaBar: get(metaBar),
      titleInput: get(titleInput),
      toolbar: get(toolbar),
      link: linkStyles ? { color: linkStyles.color, textDecoration: linkStyles.textDecoration } : null,
      strong: strongStyle ? { fontWeight: strongStyle.fontWeight, fontSize: strongStyle.fontSize } : null,
      paragraph: pStyle ? { marginBottom: pStyle.marginBottom, lineHeight: pStyle.lineHeight } : null,
      editorWidth: editor.getBoundingClientRect().width,
      wrapperWidth: wrapper.getBoundingClientRect().width,
    };
  });

  console.log('\n=== Computed Styles ===');
  console.log(JSON.stringify(styles, null, 2));

  await browser.close();
  console.log('\nScreenshots saved to tests/screenshots/ux-*.png');
}

runTest();
