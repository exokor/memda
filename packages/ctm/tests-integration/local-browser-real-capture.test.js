'use strict';

// Run a
// REAL capture through a browser already on disk. Serves a tiny page on 127.0.0.1 and
// captures it at phone width, then asserts the PNG's IHDR size and that the throwaway
// profile directory is gone. Skips with a reason when no browser resolves.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { capturePage, isAllowedOrigin } = require('../lib/local-browser/capture');
const { resolveBrowser, resetCache } = require('../lib/local-browser/resolve');

// require.resolve (not path.join) keeps the layout-literal lint happy and still points at the
// real CLI entry point under bin/.
const CLI = require.resolve('../bin/ctm-screenshot.js');

function runCli(args, extraEnv = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], {
      env: { ...process.env, CTM_SCREENSHOT_NO_REPORT: '1', ...extraEnv },
    }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PAGE = '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">'
  + '<style>body{margin:0;background:#0a84ff;color:#fff}h1{font:700 28px system-ui}</style></head>'
  + '<body><h1>ctm local capture</h1><div id="box" style="width:120px;height:60px;background:#ff2d55"></div></body></html>';

function profileDirs() {
  return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('ctm-localbrowser-')).length;
}

// The test runner runs with a hermetic HOME (a fixture dir), so the browser caches under
// the real login home are hidden from the plain probe. Probe the login home read-only so a
// real capture still runs here; elsewhere this stays a miss and the tests skip.
function resolveForTest() {
  const found = resolveBrowser();
  if (found.ok) return found;
  const realHome = os.userInfo().homedir;
  if (realHome && realHome !== process.env.HOME) {
    resetCache();
    const retry = resolveBrowser({ env: { ...process.env, HOME: realHome } });
    if (retry.ok) return retry;
  }
  return found;
}

test('a public origin is refused before any browser launch', () => {
  assert.equal(isAllowedOrigin('https://example.com/', { env: {}, interfaces: [] }), false);
  assert.equal(isAllowedOrigin('http://127.0.0.1:1/', { env: {}, interfaces: [] }), true);
});

test('capture at phone width writes a 1170x2532 PNG', async (t) => {
  const resolved = resolveForTest();
  if (!resolved.ok) {
    t.skip(`no local browser resolved: ${resolved.message}`);
    return;
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-screenshot-it-'));
  const out = path.join(workDir, 'phone.png');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const profilesBefore = profileDirs();

  try {
    const result = await capturePage({
      url: `http://127.0.0.1:${port}/`,
      viewport: 'phone',
      outPath: out,
      sessionId: 'integration',
    });
    assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result));

    const png = fs.readFileSync(out);
    assert.ok(png.subarray(0, 8).equals(PNG_SIGNATURE), 'PNG signature');
    assert.equal(png.readUInt32BE(16), 1170, 'IHDR width = 390 * 3');
    assert.equal(png.readUInt32BE(20), 2532, 'IHDR height = 844 * 3');
    assert.equal(result.deviceScaleFactor, 3);
    assert.equal(result.browser.source, resolved.source);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  assert.equal(profileDirs(), profilesBefore, 'no leftover ctm-localbrowser- profile directory');
});

test('wait-for text and a click step run against the real page', async (t) => {
  const resolved = resolveForTest();
  if (!resolved.ok) {
    t.skip(`no local browser resolved: ${resolved.message}`);
    return;
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-screenshot-it-'));
  const out = path.join(workDir, 'desktop.png');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><div id="late">ready</div>'
      + '<button id="go" onclick="document.body.setAttribute(\'data-clicked\',\'1\')">go</button></body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const result = await capturePage({
      url: `http://127.0.0.1:${port}/`,
      viewport: 'desktop',
      outPath: out,
      waitFor: 'text=ready',
      steps: [{ action: 'click', selector: '#go' }],
    });
    assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result));
    assert.equal(result.width, 1440);
    assert.equal(result.height, 900);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('a full-page phone capture is 3x CSS pixels, not 9x', async (t) => {
  const resolved = resolveForTest();
  if (!resolved.ok) {
    t.skip(`no local browser resolved: ${resolved.message}`);
    return;
  }

  // Content taller than the 844px phone viewport: cssContentSize.height === CONTENT_PX.
  // The viewport meta tag matters: without it mobile emulation lays the page out at the 980px
  // mobile default layout viewport, so cssContentSize.width would be 980 (not device-width).
  const CONTENT_PX = 2000;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-screenshot-it-'));
  const out = path.join(workDir, 'fullpage.png');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head>'
      + '<meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<style>html,body{margin:0;padding:0}'
      + `#tall{height:${CONTENT_PX}px;background:#0a84ff}</style></head>`
      + '<body><div id="tall"></div></body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const result = await capturePage({
      url: `http://127.0.0.1:${port}/`,
      viewport: 'phone',
      fullPage: true,
      outPath: out,
    });
    assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result));

    // Width is exact: 390 CSS px * dpr 3. If clip.scale wrongly multiplied on top of the
    // device metrics override this would read 3510 (390 * 3 * 3).
    assert.equal(result.width, 1170, 'full-page phone width = 390 * 3');
    assert.ok(
      Math.abs(result.height - CONTENT_PX * 3) <= 3,
      `full-page phone height ≈ ${CONTENT_PX} * 3 = ${CONTENT_PX * 3} (±3), got ${result.height}`,
    );

    const png = fs.readFileSync(out);
    assert.ok(png.subarray(0, 8).equals(PNG_SIGNATURE), 'PNG signature');
    assert.equal(png.readUInt32BE(16), 1170, 'IHDR width');
    assert.ok(Math.abs(png.readUInt32BE(20) - CONTENT_PX * 3) <= 3, 'IHDR height');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('CLI exits 2 on a usage error', async () => {
  const noArgs = await runCli([]);
  assert.equal(noArgs.code, 2);
  assert.match(noArgs.stderr, /usage:/);

  const badViewport = await runCli(['http://127.0.0.1:1/', '--viewport', 'bogus']);
  assert.equal(badViewport.code, 2);
  assert.match(badViewport.stderr, /invalid --viewport/);

  const unknownFlag = await runCli(['http://127.0.0.1:1/', '--nope']);
  assert.equal(unknownFlag.code, 2);
});

test('CLI exits 3 with code and fix for a refused origin', async () => {
  const result = await runCli(['https://example.com/', '--viewport', 'phone']);
  assert.equal(result.code, 3);
  assert.match(result.stderr, /^local_origin_refused: /m);
  assert.match(result.stderr, /Fix: /);
});

test('CLI exits 3 with local_browser_missing when the override does not exist', async () => {
  const result = await runCli(['http://127.0.0.1:1/'], { CTM_LOCAL_BROWSER_PATH: '/nonexistent/ctm-browser' });
  assert.equal(result.code, 3);
  assert.match(result.stderr, /^local_browser_missing: /m);
  assert.match(result.stderr, /Fix: /);
});

// The real-home env a spawned CLI needs: the runner's HOME is hermetic, so pass the login home
// through for the child the same way resolveForTest() does for the in-process probe.
function realHomeEnv() {
  const realHome = os.userInfo().homedir;
  return realHome && realHome !== process.env.HOME ? { HOME: realHome } : {};
}

function parseSingleJsonLine(stdout) {
  const lines = String(stdout).split('\n').filter((line) => line !== '');
  assert.equal(lines.length, 1, `expected exactly one stdout line, got ${lines.length}: ${JSON.stringify(stdout)}`);
  return JSON.parse(lines[0]);
}

test('CLI --json prints exactly one JSON line with the success shape', async (t) => {
  const resolved = resolveForTest();
  if (!resolved.ok) {
    t.skip(`no local browser resolved: ${resolved.message}`);
    return;
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-screenshot-it-'));
  const out = path.join(workDir, 'json.png');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const result = await runCli(
      [`http://127.0.0.1:${port}/`, '--viewport', 'phone', '--json', '--out', out,
        '--steps-json', '[]', '--color-scheme', 'dark', '--deadline-ms', '25000'],
      realHomeEnv(),
    );
    assert.equal(result.code, 0, result.stderr);
    const payload = parseSingleJsonLine(result.stdout);
    assert.deepEqual(Object.keys(payload).sort(),
      ['browser', 'bytes', 'deviceScaleFactor', 'height', 'ok', 'path', 'sandbox', 'width']);
    assert.equal(payload.ok, true);
    assert.equal(payload.width, 1170);
    assert.equal(payload.height, 2532);
    assert.equal(payload.deviceScaleFactor, 3);
    assert.equal(typeof payload.bytes, 'number');
    assert.equal(payload.path, out);
    assert.equal(payload.browser.source, resolved.source);
    assert.equal(typeof payload.sandbox, 'boolean');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('CLI --json prints exactly one JSON line with the failure shape', async () => {
  // A public origin is refused before any browser work, so this needs no local browser.
  const result = await runCli(['https://example.com/', '--json']);
  assert.equal(result.code, 3);
  const payload = parseSingleJsonLine(result.stdout);
  assert.deepEqual(Object.keys(payload).sort(), ['code', 'fix', 'message', 'ok']);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'local_origin_refused');
  assert.match(payload.message, /origin not allowed/);
  assert.match(payload.fix, /CTM_LOCAL_BROWSER_ORIGINS=any/);
});

test('CLI --status --json reports the resolved browser (ok, source playwright)', async (t) => {
  const resolved = resolveForTest();
  if (!resolved.ok) {
    t.skip(`no local browser resolved: ${resolved.message}`);
    return;
  }
  const result = await runCli(['--status', '--json'], realHomeEnv());
  assert.equal(result.code, 0, result.stderr);
  const payload = parseSingleJsonLine(result.stdout);
  assert.deepEqual(payload, { ok: true, path: resolved.path, source: resolved.source });
  assert.equal(payload.source, 'playwright');

  // Same query without --json: the one-line human sentence.
  const human = await runCli(['--status'], realHomeEnv());
  assert.equal(human.code, 0);
  assert.equal(human.stdout, `local browser: ${resolved.path} (${resolved.source})\n`);
});

test('CLI --status --json exits 3 with local_browser_missing for a bad override', async () => {
  const result = await runCli(['--status', '--json'], { CTM_LOCAL_BROWSER_PATH: '/nonexistent/ctm-browser' });
  assert.equal(result.code, 3);
  const payload = parseSingleJsonLine(result.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'local_browser_missing');
  assert.match(payload.fix, /npx playwright install chromium/);
});

test('CLI --status prints a one-line human sentence when the browser is missing', async () => {
  const result = await runCli(['--status'], { CTM_LOCAL_BROWSER_PATH: '/nonexistent/ctm-browser' });
  assert.equal(result.code, 3);
  assert.match(result.stderr, /^local_browser_missing: .* Fix: /);
  assert.equal(result.stdout, '', 'no capture, nothing on stdout');
});

test('CLI rejects bad --steps-json / --color-scheme / --deadline-ms with exit 2', async () => {
  for (const args of [
    ['http://127.0.0.1:1/', '--steps-json', '{not json'],
    ['http://127.0.0.1:1/', '--steps-json', '[]', '--steps', 'a.json'],
    ['http://127.0.0.1:1/', '--color-scheme', 'rainbow'],
    ['http://127.0.0.1:1/', '--deadline-ms', '0'],
    ['http://127.0.0.1:1/', '--deadline-ms', 'soon'],
  ]) {
    const result = await runCli(args);
    assert.equal(result.code, 2, `${args.join(' ')} → ${result.code}: ${result.stderr}`);
    assert.match(result.stderr, /usage:/, args.join(' '));
  }
});
