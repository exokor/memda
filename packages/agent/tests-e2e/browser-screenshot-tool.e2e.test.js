'use strict';
// Real-Chrome browser-screenshot-tool tests, split out of
// tests-integration/browser-screenshot-tool.test.js. These launch an
// actual headless Chrome process and were 265 s of the integration lane wall
// time. Gated on CTM_TEST_REAL_BROWSER=1 alone (existing key — see
// packages/ctm/tests-integration/browser-auth-handoff.test.js and
// tests-e2e/managed-browser-continuation-e2e.test.js). These tests need only a
// local Chrome — no network, no provider — so the runner's own release mode
// (tools/lib-test-env.js) supplies the key and the file RUNS there instead of
// skipping; the MEMDA_RUN_E2E opt-in was a second gate with no hermeticity job.
//
// Run: CTM_TEST_REAL_BROWSER=1 node --test tests-e2e/browser-screenshot-tool.e2e.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const {
  browserScreenshot,
  browserSmokeTest,
  inspectChromeCapability,
} = require('../tools/local-tools');

const shouldRunE2E = process.env.CTM_TEST_REAL_BROWSER === '1';
const realBrowserTest = shouldRunE2E ? test : test.skip;

realBrowserTest('browser_smoke_test: catches missing onclick handler when Chrome is available', async (t) => {
  const capability = await inspectChromeCapability();
  if (!capability.executable) {
    t.skip('Chromium is not launchable by this host process');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-smoke-'));
  const file = path.join(tmp, 'index.html');
  fs.writeFileSync(file, '<!doctype html><button onclick="missingHandler()">Break</button>\n');
  try {
    const res = await browserSmokeTest({
      url: `file://${file}`,
      viewport: 'desktop',
      settle_ms: 100,
    });
    assert.strictEqual(res.ok, false);
    assert.match(JSON.stringify(res.failures), /missingHandler/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

realBrowserTest('browser_screenshot: captures a real local HTML file end-to-end (skipped if no Chrome)', async (t) => {
  const capability = await inspectChromeCapability();
  if (!capability.executable) {
    t.skip('Chromium is not launchable by this host process');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-e2e-'));
  const htmlPath = path.join(tmp, 'index.html');
  fs.writeFileSync(htmlPath, '<!doctype html><title>t</title><h1 style="color:red">hi</h1>');
  const outPath = path.join(tmp, 'out.png');
  try {
    const res = await browserScreenshot({
      url: `file://${htmlPath}`,
      output_path: outPath,
      viewport: 'mobile',
    });
    assert.strictEqual(res.ok, true, `e2e screenshot should succeed: ${res.error || ''}`);
    assert.strictEqual(res.viewport, 'mobile');
    assert.strictEqual(res.width, 390);
    assert.strictEqual(res.height, 844);
    assert.strictEqual(res.path, outPath);
    assert.ok(res.size > 0);
    assert.ok(fs.existsSync(outPath));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
