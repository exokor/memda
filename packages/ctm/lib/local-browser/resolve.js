'use strict';

// Find a Chromium-family browser already on disk, and — when none is — return the
// platform's one fix step. Dependency-free; the real executable is only *located*
// here, never launched (that is cdp.js).
//
// Resolution order (first hit wins): CTM_LOCAL_BROWSER_PATH (explicit override)
// > system browsers > Playwright cache > puppeteer cache. The hit is cached per
// process; a MISS is re-probed at most every 60 s (so a browser installed mid-session
// is picked up without a restart).
//
// Every input is injectable ({ env, platform, home, fs, which, now }) so unit tests can
// pin the order against a stubbed fs; production calls pass nothing and read the host.
// CTM_* names are read through lib/env-flags.js (tools/flag-lint.js) — no raw
// process.env.CTM_* read lives here.

const os = require('node:os');
const path = require('node:path');
const nodeFs = require('node:fs');
const { strFlag } = require('../env-flags');

const MISS_RETRY_MS = 60_000;

const FIX_STEPS = Object.freeze({
  darwin: 'Install Google Chrome from google.com/chrome, or run npx playwright install chromium.',
  linux: 'Run npx playwright install chromium (no root needed), or install google-chrome / chromium.',
  win32: 'Install Google Chrome or Microsoft Edge.',
});

/** The single fix step for a platform. Unknown platforms fall back to the Linux line. */
function fixStepFor(platform) {
  if (platform === 'darwin' || platform === 'win32') return FIX_STEPS[platform];
  return FIX_STEPS.linux;
}

// CTM_*/MEMDA_* names go through lib/env-flags.js; a non-CTM name (PLAYWRIGHT_BROWSERS_PATH,
// PATH, HOME, …) may be read from the injected env object directly.
function readEnvValue(env, name, def = '') {
  if (name.startsWith('CTM_') || name.startsWith('MEMDA_')) {
    if (env && env[name] !== undefined && env[name] !== '') return String(env[name]);
    return strFlag(name, def);
  }
  const source = env || process.env;
  const value = source[name];
  return value === undefined || value === '' ? def : String(value);
}

function isFile(fs, candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    // expected: the candidate does not exist — it is simply not this hit
    return false;
  }
}

function readDir(fs, dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // expected: cache directory absent on this install
    return [];
  }
}

// Default `which`: scan PATH for an executable file named `name`.
function makeWhich({ env, platform, fs }) {
  const raw = env || process.env;
  const pathValue = raw.PATH || raw.Path || raw.path || '';
  const sep = platform === 'win32' ? ';' : ':';
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const dirs = String(pathValue).split(sep).filter(Boolean);
  return (name) => {
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = path.join(dir, name + ext);
        if (isFile(fs, candidate)) return candidate;
      }
    }
    return null;
  };
}

function systemCandidates({ env, platform, home, which }) {
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      which('google-chrome'),
      which('chromium'),
    ];
  }
  if (platform === 'win32') {
    const localAppData = readEnvValue(env, 'LOCALAPPDATA', path.join(home, 'AppData', 'Local'));
    const programFiles = readEnvValue(env, 'PROGRAMFILES', 'C:\\Program Files');
    return [
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ];
  }
  return ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']
    .map((name) => which(name));
}

// Depth-bounded search for an executable whose basename is in `basenames`.
function findExecutable(fs, root, basenames, maxDepth = 6) {
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length) {
    const { dir, depth } = stack.pop();
    for (const entry of readDir(fs, dir)) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) stack.push({ dir: full, depth: depth + 1 });
      } else if (basenames.has(entry.name) && isFile(fs, full)) {
        return full;
      }
    }
  }
  return null;
}

function versionOf(name, prefix) {
  const match = new RegExp(`^${prefix}-(\\d+)$`).exec(name);
  return match ? Number(match[1]) : -1;
}

function newestDirs(fs, root, prefix) {
  return readDir(fs, root)
    .filter((entry) => entry.isDirectory() && versionOf(entry.name, prefix) > 0)
    .map((entry) => ({ name: entry.name, version: versionOf(entry.name, prefix) }))
    .sort((a, b) => b.version - a.version)
    .map((entry) => path.join(root, entry.name));
}

function playwrightRoot({ env, platform, home }) {
  const override = readEnvValue(env, 'PLAYWRIGHT_BROWSERS_PATH', '');
  if (override) return override;
  if (platform === 'darwin') return path.join(home, 'Library', 'Caches', 'ms-playwright');
  if (platform === 'win32') {
    return path.join(readEnvValue(env, 'LOCALAPPDATA', path.join(home, 'AppData', 'Local')), 'ms-playwright');
  }
  return path.join(home, '.cache', 'ms-playwright');
}

function playwrightCandidate({ env, platform, home, fs }) {
  const root = playwrightRoot({ env, platform, home });
  // Newest chromium_headless_shell-* first, then chromium-*.
  for (const prefix of ['chromium_headless_shell', 'chromium']) {
    for (const dir of newestDirs(fs, root, prefix)) {
      const hit = findExecutable(fs, dir, new Set(['headless_shell', 'chrome', 'chromium', 'chrome-headless-shell']));
      if (hit) return hit;
    }
  }
  return null;
}

function puppeteerRoot({ platform, home }) {
  if (platform === 'darwin') return path.join(home, '.cache', 'puppeteer');
  return path.join(home, '.cache', 'puppeteer');
}

function puppeteerCandidate({ platform, home, fs }) {
  const root = puppeteerRoot({ platform, home });
  // chrome-headless-shell first, then chrome; newest version tag wins.
  const families = [
    { dir: 'chrome-headless-shell', names: new Set(['chrome-headless-shell']) },
    { dir: 'chrome', names: new Set(['chrome', 'chrome-headless-shell']) },
  ];
  for (const family of families) {
    const familyRoot = path.join(root, family.dir);
    const tags = readDir(fs, familyRoot)
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const match = /-(\d+\.\d+\.\d+\.\d+)$/.exec(entry.name);
        return { name: entry.name, version: match ? match[1].split('.').map(Number) : [0] };
      })
      .sort((a, b) => {
        for (let i = 0; i < 4; i += 1) {
          const diff = (b.version[i] || 0) - (a.version[i] || 0);
          if (diff !== 0) return diff;
        }
        return 0;
      });
    for (const tag of tags) {
      const hit = findExecutable(fs, path.join(familyRoot, tag.name), family.names);
      if (hit) return hit;
    }
  }
  return null;
}

function probe(opts) {
  const platform = opts.platform || process.platform;
  const fs = opts.fs || nodeFs;
  const home = opts.home
    || readEnvValue(opts.env, 'HOME', '')
    || os.homedir();
  const which = opts.which || makeWhich({ env: opts.env, platform, fs });
  const fix = fixStepFor(platform);

  const explicit = readEnvValue(opts.env, 'CTM_LOCAL_BROWSER_PATH', '');
  if (explicit) {
    // An explicit override is authoritative: if it does not exist this is a genuine miss,
    // not a cue to fall through to another browser (the owner asked for THIS one).
    if (isFile(fs, explicit)) return { ok: true, path: explicit, source: 'env' };
    return { ok: false, code: 'local_browser_missing', message: `CTM_LOCAL_BROWSER_PATH is set but not an executable file: ${explicit}`, fix };
  }

  for (const candidate of systemCandidates({ env: opts.env, platform, home, which })) {
    if (candidate && isFile(fs, candidate)) return { ok: true, path: candidate, source: 'system' };
  }

  const playwright = playwrightCandidate({ env: opts.env, platform, home, fs });
  if (playwright) return { ok: true, path: playwright, source: 'playwright' };

  const puppeteer = puppeteerCandidate({ platform, home, fs });
  if (puppeteer) return { ok: true, path: puppeteer, source: 'puppeteer' };

  return { ok: false, code: 'local_browser_missing', message: 'no Chromium-family browser found on this machine', fix };
}

let cache = { value: null, missedAt: 0 };

/** Test seam: forget the process-cached probe result (the hit cache is otherwise permanent). */
function resetCache() {
  cache = { value: null, missedAt: 0 };
}

function nowMs(opts) {
  if (typeof opts.now === 'function') return opts.now();
  if (Number.isFinite(opts.now)) return opts.now;
  return Date.now();
}

/**
 * Resolve a browser binary. A hit is cached for the process; a miss is re-probed
 * at most once per 60 s (injectable `now`).
 * @returns {{ok:true,path:string,source:'env'|'system'|'playwright'|'puppeteer'}|{ok:false,code:'local_browser_missing',message:string,fix:string}}
 */
function resolveBrowser(opts = {}) {
  const now = nowMs(opts);
  if (cache.value) {
    if (cache.value.ok) return cache.value;
    if (now - cache.missedAt < MISS_RETRY_MS) return cache.value;
  }
  const result = probe(opts);
  cache = { value: result, missedAt: result.ok ? 0 : now };
  return result;
}

module.exports = { resolveBrowser, fixStepFor, resetCache, readEnvValue };
