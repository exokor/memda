'use strict';

// The
// one-shot local capture. Validate the arguments, apply the origin rule BEFORE any
// launch, resolve a browser (resolve.js), drive it (cdp.js), write the PNG 0600 under
// a 0700 directory, and return the pixels plus the saved path. Page text is never
// returned — only pixels and the path.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { getDataDir } = require('../data-dir');
// Owner-only storage (0700 dir / 0600 file) comes through the packages/shared/platform seam
// (platform-seam-lint pattern 6, the "Owner-only mode literal" seam → secure-fs): no raw
// `0o[67]00` literal lives outside packages/shared/platform.
const { ensurePrivateRootSync, chmodPortable, OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');
const { resolveBrowser, readEnvValue } = require('./resolve');
const cdpLib = require('./cdp');

const MAX_STEPS = 20;

// Phone = 390x844 @3x mobile+touch; tablet = 820x1180 @2x mobile; desktop = 1440x900 @1x.
const VIEWPORTS = Object.freeze({
  phone: Object.freeze({ width: 390, height: 844, deviceScaleFactor: 3, mobile: true }),
  tablet: Object.freeze({ width: 820, height: 1180, deviceScaleFactor: 2, mobile: true }),
  desktop: Object.freeze({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }),
});

const ORIGIN_FIX = 'use the owner-Chrome tools (new_page) for public sites, or set CTM_LOCAL_BROWSER_ORIGINS=any';

function errorResult(code, message, fix) {
  const result = { ok: false, code, message };
  if (fix) result.fix = fix;
  return result;
}

/** Parse `WxH[@dpr][,mobile]` (the CLI's viewport syntax) → a viewport object, or null. */
function parseViewport(spec) {
  const match = /^(\d+)\s*[xX]\s*(\d+)(?:@([0-9.]+))?(?:,(mobile|noborder|touch))?$/.exec(String(spec).trim());
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!width || !height) return null;
  const deviceScaleFactor = match[3] === undefined ? 1 : Number(match[3]);
  if (!Number.isFinite(deviceScaleFactor) || deviceScaleFactor <= 0) return null;
  return { width, height, deviceScaleFactor, mobile: match[4] === 'mobile' || match[4] === 'touch' };
}

/** Normalize a viewport argument (preset name, `WxH` spec, or object) → viewport object, or null. */
function normalizeViewport(input) {
  if (input === undefined || input === null) return { ...VIEWPORTS.desktop };
  if (typeof input === 'string') {
    if (VIEWPORTS[input]) return { ...VIEWPORTS[input] };
    return parseViewport(input);
  }
  if (typeof input === 'object') {
    const width = Number(input.width);
    const height = Number(input.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
    const deviceScaleFactor = input.deviceScaleFactor === undefined ? 1 : Number(input.deviceScaleFactor);
    if (!Number.isFinite(deviceScaleFactor) || deviceScaleFactor <= 0) return null;
    return { width, height, deviceScaleFactor, mobile: !!input.mobile };
  }
  return null;
}

function localInterfaceAddresses() {
  const addresses = [];
  const interfaces = os.networkInterfaces();
  for (const list of Object.values(interfaces)) {
    for (const entry of list || []) {
      if (entry && entry.address) addresses.push(String(entry.address).toLowerCase());
    }
  }
  return addresses;
}

function isLoopbackHost(host) {
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (host.startsWith('::ffff:127.')) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  return false;
}

/**
 * Origin rule for the local lane. Default allow: loopback, *.localhost, this
 * machine's own interface addresses, and file:// under the caller's cwd. Anything else
 * is refused (CTM_LOCAL_BROWSER_ORIGINS=any opts out).
 */
function isAllowedOrigin(rawUrl, { env, interfaces, cwd } = {}) {
  const override = String(readEnvValue(env, 'CTM_LOCAL_BROWSER_ORIGINS', '') || '').trim().toLowerCase();
  if (override === 'any') return true;

  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    return false;
  }

  if (parsed.protocol === 'file:') {
    let filePath;
    try {
      filePath = fileURLToPath(parsed);
    } catch {
      return false;
    }
    const base = path.resolve(cwd || process.cwd());
    const rel = path.relative(base, filePath);
    return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

  const host = parsed.hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (isLoopbackHost(host)) return true;
  const own = interfaces || localInterfaceAddresses();
  return own.some((address) => String(address).toLowerCase() === host);
}

function slugFor(rawUrl) {
  let slug = 'page';
  try {
    const parsed = new URL(String(rawUrl));
    slug = `${parsed.hostname}${parsed.pathname}`;
  } catch {
    slug = String(rawUrl);
  }
  const cleaned = slug.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return cleaned || 'page';
}

/** <dataDir>/screenshots/<session|'cli'>/<ts>-<slug>.png */
function defaultOutPath({ sessionId, url, now, dataDir } = {}) {
  const base = dataDir || getDataDir();
  const segment = sessionId ? String(sessionId) : 'cli';
  const stamp = new Date(typeof now === 'function' ? now() : (now || Date.now()))
    .toISOString()
    .replace(/[:.]/g, '-');
  return path.join(base, 'screenshots', segment, `${stamp}-${slugFor(url)}.png`);
}

function pngDimensions(png) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!Buffer.isBuffer(png) || png.length < 24 || !png.subarray(0, 8).equals(signature)) return null;
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

function invalidArgs(message) {
  return errorResult('capture_args_invalid', message);
}

/**
 * Capture one PNG.
 * @returns {Promise<object>} ok:true with { path, width, height, deviceScaleFactor, bytes, png, browser, sandbox }
 *   or ok:false with { code, message, fix? }.
 */
async function capturePage(options = {}) {
  const {
    url,
    viewport,
    fullPage = false,
    waitFor,
    steps,
    colorScheme,
    outPath,
    sessionId,
    deadlineMs = 25_000,
    deps = {},
  } = options;

  if (typeof url !== 'string' || url.trim() === '') return invalidArgs('url is required');
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return invalidArgs(`invalid url: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'file:') {
    return invalidArgs(`unsupported protocol: ${parsed.protocol}`);
  }

  const resolvedViewport = normalizeViewport(viewport);
  if (!resolvedViewport) return invalidArgs(`invalid viewport: ${JSON.stringify(viewport)}`);

  if (steps !== undefined && !Array.isArray(steps)) return invalidArgs('steps must be an array');
  if (Array.isArray(steps) && steps.length > MAX_STEPS) {
    return invalidArgs(`too many steps: ${steps.length} (max ${MAX_STEPS})`);
  }
  if (colorScheme !== undefined && colorScheme !== 'dark' && colorScheme !== 'light') {
    return invalidArgs(`invalid colorScheme: ${colorScheme}`);
  }

  const originOptions = { env: deps.env, interfaces: deps.interfaces, cwd: deps.cwd };
  if (!isAllowedOrigin(url, originOptions)) {
    return errorResult(
      'local_origin_refused',
      `origin not allowed for the local capture lane: ${parsed.origin || parsed.protocol}`,
      ORIGIN_FIX,
    );
  }

  const resolver = deps.resolveBrowser || resolveBrowser;
  const found = resolver(deps.resolveOpts || {});
  if (!found || !found.ok) {
    return errorResult(
      'local_browser_missing',
      (found && found.message) || 'no Chromium-family browser found on this machine',
      (found && found.fix) || undefined,
    );
  }

  const target = outPath || defaultOutPath({ sessionId, url, now: deps.now, dataDir: deps.dataDir });
  const cdp = deps.cdp || cdpLib;

  let captured;
  try {
    captured = await cdp.capture({
      browserPath: found.path,
      viewport: resolvedViewport,
      url,
      fullPage,
      waitFor,
      steps,
      colorScheme,
      deadlineMs,
      fs: deps.captureFs,
      spawn: deps.spawn,
      now: deps.now,
      tmpdir: deps.tmpdir,
      isAllowedOrigin: (candidate) => isAllowedOrigin(candidate, originOptions),
    });
  } catch (error) {
    return errorResult('capture_failed', error.message);
  }
  if (!captured || !captured.ok) {
    return errorResult((captured && captured.code) || 'capture_failed', (captured && captured.message) || 'capture failed', captured && captured.fix);
  }

  const png = captured.png;
  const dims = pngDimensions(png);
  if (!dims) return errorResult('capture_failed', 'browser returned a non-PNG payload');

  ensurePrivateRootSync(path.dirname(target));
  fs.writeFileSync(target, png, { mode: OWNER_FILE_MODE });
  try {
    chmodPortable(target, OWNER_FILE_MODE);
  } catch {
    // expected: chmod is a best-effort tightening on a platform that ignores modes
  }

  return {
    ok: true,
    path: target,
    width: dims.width,
    height: dims.height,
    deviceScaleFactor: resolvedViewport.deviceScaleFactor,
    bytes: png.length,
    png,
    browser: { path: found.path, source: found.source },
    sandbox: captured.sandbox !== false,
  };
}

module.exports = {
  capturePage,
  VIEWPORTS,
  isAllowedOrigin,
  defaultOutPath,
  normalizeViewport,
  parseViewport,
};
