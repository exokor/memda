'use strict';

// The origin
// rule, viewport parsing, argument validation, the default out path — all with stubs,
// no browser launched. The CLI's usage/exit-code cases live in the integration file
// (tests-integration/local-browser-real-capture.test.js) because spawning the CLI is a
// child-process test (tier-placement-lint).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  capturePage,
  VIEWPORTS,
  isAllowedOrigin,
  defaultOutPath,
  normalizeViewport,
  parseViewport,
} = require('../lib/local-browser/capture');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// A minimal PNG header with a declared width/height — only what pngDimensions reads.
function fakePng(width, height) {
  const buffer = Buffer.alloc(24);
  PNG_SIGNATURE.copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write('IHDR', 12, 'ascii');
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

test('VIEWPORTS has the pinned shapes', () => {
  assert.deepEqual(VIEWPORTS.phone, { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  assert.deepEqual(VIEWPORTS.tablet, { width: 820, height: 1180, deviceScaleFactor: 2, mobile: true });
  assert.deepEqual(VIEWPORTS.desktop, { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
});

test('isAllowedOrigin allows loopback, *.localhost and own interfaces; refuses public', () => {
  const cases = [
    ['http://localhost:3000/x', {}, true],
    ['http://127.0.0.1/', {}, true],
    ['http://127.5.5.5:9/', {}, true],
    ['http://[::1]:1/', {}, true],
    ['https://app.localhost/', {}, true],
    ['http://127.0.0.1/', { env: {} }, true],
    ['https://example.com/', {}, false],
    ['http://198.51.100.50/', { interfaces: [] }, false],
    ['http://198.51.100.50/', { interfaces: ['198.51.100.50'] }, true],
    ['ftp://127.0.0.1/', {}, false],
    ['not a url', {}, false],
    // CTM_LOCAL_BROWSER_ORIGINS=any opts out
    ['https://example.com/', { env: { CTM_LOCAL_BROWSER_ORIGINS: 'any' } }, true],
  ];
  for (const [url, opts, expected] of cases) {
    assert.equal(isAllowedOrigin(url, opts), expected, `${url} (${JSON.stringify(opts)})`);
  }
});

test('isAllowedOrigin allows file:// under the caller cwd only', () => {
  assert.equal(isAllowedOrigin('file:///repo/public/a.html', { cwd: '/repo' }), true);
  assert.equal(isAllowedOrigin('file:///elsewhere/a.html', { cwd: '/repo' }), false);
});

test('parseViewport / normalizeViewport handle name, WxH and object forms', () => {
  assert.deepEqual(parseViewport('390x844@3,mobile'), { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  assert.deepEqual(parseViewport('800x600'), { width: 800, height: 600, deviceScaleFactor: 1, mobile: false });
  assert.equal(parseViewport('nope'), null);
  assert.equal(parseViewport('0x10'), null);

  assert.deepEqual(normalizeViewport('phone'), VIEWPORTS.phone);
  assert.deepEqual(normalizeViewport(undefined), VIEWPORTS.desktop);
  assert.deepEqual(normalizeViewport({ width: 100, height: 200 }), { width: 100, height: 200, deviceScaleFactor: 1, mobile: false });
  assert.equal(normalizeViewport({ width: -1, height: 5 }), null);
  assert.equal(normalizeViewport('bogus'), null);
});

test('capturePage rejects bad arguments before touching a browser', async () => {
  const explode = () => { throw new Error('resolver must not run'); };
  const bad = [
    {},
    { url: 'not a url' },
    { url: 'ftp://127.0.0.1/' },
    { url: 'http://127.0.0.1/', viewport: 'bogus' },
    { url: 'http://127.0.0.1/', viewport: { width: 0, height: 10 } },
    { url: 'http://127.0.0.1/', steps: 'nope' },
    { url: 'http://127.0.0.1/', steps: new Array(21).fill({ action: 'click', selector: '#x' }) },
    { url: 'http://127.0.0.1/', colorScheme: 'rainbow' },
  ];
  for (const options of bad) {
    const result = await capturePage({ ...options, deps: { resolveBrowser: explode, env: {} } });
    assert.equal(result.ok, false, JSON.stringify(options));
    assert.equal(result.code, 'capture_args_invalid', JSON.stringify(options));
  }
});

test('capturePage refuses a public origin with local_origin_refused before resolving', async () => {
  let resolved = false;
  const result = await capturePage({
    url: 'https://example.com/',
    deps: { env: {}, interfaces: [], resolveBrowser: () => { resolved = true; return { ok: true, path: '/x', source: 'env' }; } },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'local_origin_refused');
  assert.match(result.fix, /CTM_LOCAL_BROWSER_ORIGINS=any/);
  assert.equal(resolved, false, 'the origin rule runs before browser resolution');
});

test('capturePage surfaces local_browser_missing with its fix', async () => {
  const result = await capturePage({
    url: 'http://127.0.0.1/',
    deps: {
      env: {},
      resolveBrowser: () => ({ ok: false, code: 'local_browser_missing', message: 'none', fix: 'FIX-ME' }),
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'local_browser_missing');
  assert.equal(result.fix, 'FIX-ME');
});

test('capturePage writes the PNG 0600 and reports dimensions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-localbrowser-unit-'));
  const out = path.join(dir, 'nested', 'shot.png');
  try {
    const result = await capturePage({
      url: 'http://127.0.0.1:1234/',
      viewport: 'phone',
      outPath: out,
      deps: {
        env: {},
        resolveBrowser: () => ({ ok: true, path: '/fake/chrome', source: 'env' }),
        cdp: { capture: async () => ({ ok: true, png: fakePng(1170, 2532), sandbox: true }) },
      },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.width, 1170);
    assert.equal(result.height, 2532);
    assert.equal(result.deviceScaleFactor, 3);
    assert.equal(result.browser.source, 'env');
    const stat = fs.statSync(out);
    assert.equal(stat.mode & 0o777, 0o600, 'the PNG is written 0600');
    assert.ok(fs.readFileSync(out).subarray(0, 8).equals(PNG_SIGNATURE));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('capturePage rejects a non-PNG payload from the driver', async () => {
  const result = await capturePage({
    url: 'http://127.0.0.1/',
    deps: {
      env: {},
      resolveBrowser: () => ({ ok: true, path: '/fake', source: 'env' }),
      cdp: { capture: async () => ({ ok: true, png: Buffer.from('not a png'), sandbox: true }) },
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'capture_failed');
});

test('defaultOutPath is <dataDir>/screenshots/<session|cli>/<ts>-<slug>.png', () => {
  const withSession = defaultOutPath({ sessionId: 'abc123', url: 'http://127.0.0.1:9000/foo/bar', dataDir: '/d', now: 0 });
  assert.match(withSession, /^\/d\/screenshots\/abc123\/.+\.png$/);
  assert.match(withSession, /127-0-0-1/);
  const cliDefault = defaultOutPath({ url: 'http://127.0.0.1/', dataDir: '/d', now: 0 });
  assert.match(cliDefault, /^\/d\/screenshots\/cli\/.+\.png$/);
});

// The keychain-prompt fix: browserArgs() puts
// the shared keychain-safe switches FIRST, each exactly once, for both the sandboxed and the
// no-sandbox launch. Pure argv inspection — no browser is launched.
const { browserArgs } = require('../lib/local-browser/cdp');
const { CHROME_KEYCHAIN_SAFE_ARGS } = require('@memda/shared/chrome-keychain-args');

for (const noSandbox of [false, true]) {
  test(`browserArgs(dir, ${noSandbox}) starts with both keychain-safe flags, each exactly once`, () => {
    const args = browserArgs('/tmp/ctm-keychain-args-profile', noSandbox);
    assert.deepEqual(args.slice(0, CHROME_KEYCHAIN_SAFE_ARGS.length), [...CHROME_KEYCHAIN_SAFE_ARGS]);
    assert.deepEqual([...CHROME_KEYCHAIN_SAFE_ARGS], ['--use-mock-keychain', '--password-store=basic']);
    for (const flag of CHROME_KEYCHAIN_SAFE_ARGS) {
      assert.equal(args.filter((arg) => arg === flag).length, 1, `one ${flag} in ${JSON.stringify(args)}`);
    }
    assert.equal(args.includes('--no-sandbox'), noSandbox);
  });
}
