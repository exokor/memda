'use strict';

// Pin the browser-resolution order — env > system > playwright > puppeteer, newest version
// wins — against a stubbed fs. No real browser is touched here; the integration test
// (tests-integration/local-browser-real-capture.test.js) drives a real one.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { resolveBrowser, fixStepFor, resetCache } = require('../lib/local-browser/resolve');

// A minimal read-only fs over a flat file list; directories are derived from the paths.
function makeFakeFs(files) {
  const fileSet = new Set(files);
  const dirSet = new Set(['/']);
  for (const file of files) {
    let dir = path.dirname(file);
    while (dir && dir !== '/' && dir !== '.' && !dirSet.has(dir)) {
      dirSet.add(dir);
      dir = path.dirname(dir);
    }
  }
  return {
    statSync(target) {
      if (fileSet.has(target)) return { isFile: () => true, isDirectory: () => false };
      if (dirSet.has(target)) return { isFile: () => false, isDirectory: () => true };
      const error = new Error(`ENOENT: ${target}`);
      error.code = 'ENOENT';
      throw error;
    },
    readdirSync(dir) {
      if (!dirSet.has(dir)) {
        const error = new Error(`ENOENT: ${dir}`);
        error.code = 'ENOENT';
        throw error;
      }
      const entries = new Map();
      for (const file of fileSet) {
        if (path.dirname(file) === dir) entries.set(path.basename(file), false);
      }
      for (const candidate of dirSet) {
        if (candidate !== dir && path.dirname(candidate) === dir) entries.set(path.basename(candidate), true);
      }
      return [...entries.entries()].map(([name, isDir]) => ({
        name,
        isFile: () => !isDir,
        isDirectory: () => isDir,
      }));
    },
  };
}

function resolveWith({ files, env = {}, which } = {}) {
  resetCache();
  const fs = makeFakeFs(files);
  const whichFn = which || (() => null);
  return resolveBrowser({ env, platform: 'linux', home: '/home/u', fs, which: whichFn, now: 1 });
}

const PW = '/pw';
const PW_HEADLESS_1217 = `${PW}/chromium_headless_shell-1217/chrome-linux/headless_shell`;
const PW_HEADLESS_1200 = `${PW}/chromium_headless_shell-1200/chrome-linux/headless_shell`;
const PW_CHROMIUM_1217 = `${PW}/chromium-1217/chrome-linux/chrome`;
const PP = '/home/u/.cache/puppeteer';
const PP_SHELL_155 = `${PP}/chrome-headless-shell/linux_arm-155.0.8059.79/chrome-headless-shell-linux-arm64/chrome-headless-shell`;
const PP_SHELL_147 = `${PP}/chrome-headless-shell/linux_arm-147.0.7727.57/chrome-headless-shell-linux64/chrome-headless-shell`;
const PP_CHROME_155 = `${PP}/chrome/linux_arm-155.0.8059.79/chrome-linux-arm64/chrome`;

test('fixStepFor returns the platform one-liner', () => {
  assert.match(fixStepFor('darwin'), /Install Google Chrome/);
  assert.match(fixStepFor('linux'), /npx playwright install chromium/);
  assert.match(fixStepFor('win32'), /Microsoft Edge/);
});

test('resolution order table: env > system > playwright > puppeteer, newest wins', () => {
  const system = (map) => (name) => map[name] || null;

  const cases = [
    {
      name: 'explicit env override wins over everything',
      files: ['/opt/chrome-custom', '/usr/bin/chromium', PW_HEADLESS_1217, PP_CHROME_155],
      env: { CTM_LOCAL_BROWSER_PATH: '/opt/chrome-custom' },
      which: system({ chromium: '/usr/bin/chromium' }),
      expect: { ok: true, path: '/opt/chrome-custom', source: 'env' },
    },
    {
      name: 'explicit env override that is missing is an authoritative miss (no fallthrough)',
      files: [PW_HEADLESS_1217, PP_CHROME_155],
      env: { CTM_LOCAL_BROWSER_PATH: '/opt/does-not-exist' },
      which: system({ chromium: '/usr/bin/chromium' }),
      expect: { ok: false, code: 'local_browser_missing' },
    },
    {
      name: 'system browser on PATH beats the caches',
      files: ['/usr/bin/chromium', PW_HEADLESS_1217, PP_CHROME_155],
      env: {},
      which: system({ chromium: '/usr/bin/chromium' }),
      expect: { ok: true, path: '/usr/bin/chromium', source: 'system' },
    },
    {
      name: 'a PATH hit that is not on disk is skipped',
      files: [PW_HEADLESS_1217],
      env: { PLAYWRIGHT_BROWSERS_PATH: PW },
      which: system({ chromium: '/usr/bin/chromium' }),
      expect: { ok: true, path: PW_HEADLESS_1217, source: 'playwright' },
    },
    {
      name: 'playwright beats puppeteer',
      files: [PW_HEADLESS_1217, PP_CHROME_155],
      env: { PLAYWRIGHT_BROWSERS_PATH: PW },
      which: system({}),
      expect: { ok: true, path: PW_HEADLESS_1217, source: 'playwright' },
    },
    {
      name: 'newest playwright headless_shell version wins',
      files: [PW_HEADLESS_1200, PW_HEADLESS_1217],
      env: { PLAYWRIGHT_BROWSERS_PATH: PW },
      which: system({}),
      expect: { ok: true, path: PW_HEADLESS_1217, source: 'playwright' },
    },
    {
      name: 'playwright headless_shell beats a newer chromium full build',
      files: [PW_HEADLESS_1200, PW_CHROMIUM_1217],
      env: { PLAYWRIGHT_BROWSERS_PATH: PW },
      which: system({}),
      expect: { ok: true, path: PW_HEADLESS_1200, source: 'playwright' },
    },
    {
      name: 'playwright falls back to the chromium full build when no headless_shell',
      files: [PW_CHROMIUM_1217],
      env: { PLAYWRIGHT_BROWSERS_PATH: PW },
      which: system({}),
      expect: { ok: true, path: PW_CHROMIUM_1217, source: 'playwright' },
    },
    {
      name: 'puppeteer chrome-headless-shell, newest tag wins',
      files: [PP_SHELL_147, PP_SHELL_155, PP_CHROME_155],
      env: {},
      which: system({}),
      expect: { ok: true, path: PP_SHELL_155, source: 'puppeteer' },
    },
    {
      name: 'puppeteer chrome full build when no headless-shell family',
      files: [PP_CHROME_155],
      env: {},
      which: system({}),
      expect: { ok: true, path: PP_CHROME_155, source: 'puppeteer' },
    },
    {
      name: 'nothing on disk → local_browser_missing with the linux fix',
      files: [],
      env: {},
      which: system({}),
      expect: { ok: false, code: 'local_browser_missing' },
    },
  ];

  for (const testCase of cases) {
    const result = resolveWith({ files: testCase.files, env: testCase.env, which: testCase.which });
    if (testCase.expect.ok) {
      assert.equal(result.ok, true, `${testCase.name}: ${JSON.stringify(result)}`);
      assert.equal(result.path, testCase.expect.path, testCase.name);
      assert.equal(result.source, testCase.expect.source, testCase.name);
    } else {
      assert.equal(result.ok, false, `${testCase.name}: ${JSON.stringify(result)}`);
      assert.equal(result.code, testCase.expect.code, testCase.name);
      assert.equal(result.fix, fixStepFor('linux'), testCase.name);
    }
  }
});

test('a hit is cached; a miss is re-probed only after 60 s (injectable now)', () => {
  resetCache();
  const files = ['/usr/bin/chromium'];
  const fs = makeFakeFs(files);
  const which = (name) => (name === 'chromium' ? '/usr/bin/chromium' : null);

  const first = resolveBrowser({ env: {}, platform: 'linux', home: '/home/u', fs, which, now: 0 });
  assert.equal(first.ok, true);

  // A hit is served from cache even if the disk changes underneath it.
  const second = resolveBrowser({ env: {}, platform: 'linux', home: '/home/u', fs: makeFakeFs([]), which: () => null, now: 10 });
  assert.deepEqual(second, first);

  // A miss is cached until the 60 s window closes.
  resetCache();
  const missFs = makeFakeFs([]);
  const missA = resolveBrowser({ env: {}, platform: 'linux', home: '/home/u', fs: missFs, which: () => null, now: 1000 });
  assert.equal(missA.ok, false);
  const missB = resolveBrowser({ env: {}, platform: 'linux', home: '/home/u', fs: makeFakeFs(['/usr/bin/chromium']), which, now: 1000 + 30_000 });
  assert.equal(missB.ok, false, 'still inside the 60 s window → cached miss');
  const missC = resolveBrowser({ env: {}, platform: 'linux', home: '/home/u', fs: makeFakeFs(['/usr/bin/chromium']), which, now: 1000 + 61_000 });
  assert.equal(missC.ok, true, 'after 60 s the miss is re-probed');
});
