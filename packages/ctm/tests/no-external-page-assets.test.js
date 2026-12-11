'use strict';

// No page under public/ loads a script or
// stylesheet from a non-same-origin URL, and the desktop CSP names no external CDN host; this gate
// keeps a CDN tag (or the CSP host that would let one run) from coming back.
//
// Scope is public/** only, by design: that is the served root.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { applySecurityHeaders } = require('../lib/transport-security');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const EXTERNAL_URL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

function htmlFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...htmlFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.html')) out.push(full);
  }
  return out;
}

/** Every <script src> / <link href> URL in an HTML string, in document order. */
function pageAssetUrls(html) {
  const urls = [];
  for (const tag of html.matchAll(/<(script|link)\b[^>]*>/gi)) {
    const attr = tag[1].toLowerCase() === 'script' ? 'src' : 'href';
    const match = new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag[0]);
    if (match) urls.push((match[1] ?? match[2] ?? match[3] ?? '').trim());
  }
  return urls;
}

/** A URL that leaves the page's origin: a scheme (http:, https:, data:, …) or protocol-relative. */
function isExternal(url) {
  return EXTERNAL_URL.test(url);
}

function headerSink() {
  const headers = new Map();
  return {
    getHeader: (name) => headers.get(String(name).toLowerCase()),
    setHeader: (name, value) => headers.set(String(name).toLowerCase(), value),
    header: (name) => headers.get(String(name).toLowerCase()),
  };
}

function cspFor(pathname) {
  const res = headerSink();
  applySecurityHeaders(
    { url: pathname, headers: { host: 'localhost:3456' }, socket: { encrypted: false } },
    res,
    { pathname },
  );
  return String(res.header('content-security-policy') || '');
}

test('the external-URL classifier and tag extractor catch every spelling a CDN tag could use', () => {
  const html = [
    '<script src="https://cdn.jsdelivr.net/npm/x.js"></script>',
    "<script defer src='//unpkg.com/y.js'></script>",
    '<link rel="stylesheet" href=http://example.test/z.css>',
    '<script src="/js/vendor/marked-15.0.12.min.js?v=1"></script>',
    '<link rel="stylesheet" href="css/app.css">',
    '<script>inline()</script>',
  ].join('\n');
  const urls = pageAssetUrls(html);
  assert.deepEqual(urls, [
    'https://cdn.jsdelivr.net/npm/x.js',
    '//unpkg.com/y.js',
    'http://example.test/z.css',
    '/js/vendor/marked-15.0.12.min.js?v=1',
    'css/app.css',
  ]);
  assert.deepEqual(urls.map(isExternal), [true, true, true, false, false]);
});

test('no page under public/ loads a <script src> or <link href> from another origin', () => {
  const files = htmlFiles(PUBLIC_DIR);
  assert.ok(files.length >= 5, `public/ holds the served pages (saw ${files.length})`);
  assert.ok(files.some((file) => file.endsWith(path.join('public', 'index.html'))), 'desktop page scanned');
  const offenders = [];
  for (const file of files) {
    const html = fs.readFileSync(file, 'utf8');
    for (const url of pageAssetUrls(html)) {
      if (isExternal(url)) offenders.push(`${path.relative(PUBLIC_DIR, file)}: ${url}`);
    }
  }
  assert.deepEqual(offenders, [], `external page assets (vendor them under public/js/vendor/):\n  ${offenders.join('\n  ')}`);
});

test('no file under public/ names cdn.jsdelivr.net', () => {
  const hits = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.(?:html|js|mjs|css|json)$/.test(entry.name)
        && fs.readFileSync(full, 'utf8').includes('cdn.jsdelivr.net')) hits.push(path.relative(PUBLIC_DIR, full));
    }
  };
  walk(PUBLIC_DIR);
  assert.deepEqual(hits, []);
});

test('the desktop and phone CSPs name no CDN host', () => {
  for (const pathname of ['/', '/index.html', '/prompts.html', '/m/']) {
    const csp = cspFor(pathname);
    assert.match(csp, /script-src 'self'/, `${pathname} has a script-src`);
    assert.doesNotMatch(csp, /cdn\.jsdelivr\.net/, `${pathname} CSP must not allow jsdelivr`);
    const scriptSrc = /script-src ([^;]*)/.exec(csp)[1];
    const styleSrc = /style-src ([^;]*)/.exec(csp)[1];
    assert.doesNotMatch(scriptSrc, /https?:/, `${pathname} script-src names no remote host`);
    assert.doesNotMatch(styleSrc, /https?:/, `${pathname} style-src names no remote host`);
  }
});
