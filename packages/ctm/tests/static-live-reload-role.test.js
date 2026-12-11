'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const zlib = require('node:zlib');
const { resolveRepoRoot } = require('@memda/shared/repo-root');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const CTM_DIR = projectDirs(resolveRepoRoot(__dirname)).ctm;

const { resolveStaticBytesSource, staticAssetIdentity } = require('../lib/static-live-reload');
const staticApi = require('../lib/api/static');
const { resolveStaticResponseHead } = require('../lib/static-asset-etag');

const BOOT_TIME = 1_000_000;

test('primary role always serves boot bytes, even with the flag on and a newer disk file', () => {
  const result = resolveStaticBytesSource({
    isPrimaryRole: true,
    bootEntry: Buffer.from('boot'),
    diskStat: { mtimeMs: BOOT_TIME + 5000 },
    flag: true,
    bootTimeMs: BOOT_TIME,
  });
  assert.equal(result.source, 'boot');
});

test('dev role + flag on + disk newer than boot serves disk bytes', () => {
  const result = resolveStaticBytesSource({
    isPrimaryRole: false,
    bootEntry: Buffer.from('boot'),
    diskStat: { mtimeMs: BOOT_TIME + 5000 },
    flag: true,
    bootTimeMs: BOOT_TIME,
  });
  assert.equal(result.source, 'disk');
});

test('dev role + flag on + disk NOT newer than boot still serves boot bytes', () => {
  const result = resolveStaticBytesSource({
    isPrimaryRole: false,
    bootEntry: Buffer.from('boot'),
    diskStat: { mtimeMs: BOOT_TIME - 5000 },
    flag: true,
    bootTimeMs: BOOT_TIME,
  });
  assert.equal(result.source, 'boot');
});

test("dev role + flag off ('0' -> false) serves boot bytes even when disk is newer", () => {
  const result = resolveStaticBytesSource({
    isPrimaryRole: false,
    bootEntry: Buffer.from('boot'),
    diskStat: { mtimeMs: BOOT_TIME + 5000 },
    flag: false,
    bootTimeMs: BOOT_TIME,
  });
  assert.equal(result.source, 'boot');
});

test('dev role + flag on + missing disk stat (file gone/stat failed) falls back to boot', () => {
  const result = resolveStaticBytesSource({
    isPrimaryRole: false,
    bootEntry: Buffer.from('boot'),
    diskStat: null,
    flag: true,
    bootTimeMs: BOOT_TIME,
  });
  assert.equal(result.source, 'boot');
});

test('setup-incomplete root redirects before resolving a static asset', async () => {
  let resolved = false;
  let ended = false;
  let head;
  staticApi.configure({
    setup: { needsSetup: () => true },
    resolveStaticAssetBytes: async () => { resolved = true; },
  });
  await staticApi.handleStaticRequest({}, {
    writeHead: (...args) => { head = args; },
    end: () => { ended = true; },
  }, new URL('http://test.invalid/'));
  assert.deepEqual(head, [302, { Location: '/index.html#setup' }]);
  assert.equal(ended, true);
  assert.equal(resolved, false);
});

// --- gzip representation with per-encoding ETag/304.
// Fake deps around the REAL resolveStaticResponseHead
// so the whole decision chain — staticEncodingFor -> resolveStaticResponseHead ->
// headers — is the one server.js wires.

const MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

const IDENTITY = 'fixture-identity-0001';

function makeResponseSink() {
  const sink = {
    status: null,
    headers: null,
    body: null,
    ended: false,
    writeHead(status, headers) { sink.status = status; sink.headers = headers; },
    end(body) { sink.body = body === undefined ? null : Buffer.from(body); sink.ended = true; },
  };
  return sink;
}

function configureStaticFixture({
  assetPath = '/js/app.js', bytes, identity = IDENTITY, mimeTypes = MIME_TYPES,
  bootBytes, bootEntryMissing = false,
} = {}) {
  const deps = {
    setup: { needsSetup: () => false },
    documentReview: { parseDocumentPathname: () => null },
    resolveStaticAssetBytes: async () => bytes,
    pathModule: path,
    mimeTypes,
    staticIdentity: identity,
    resolveStaticResponseHead,
    crypto: { randomBytes: () => Buffer.from('0'.repeat(16)) },
    applySecurityHeaders: () => {},
    desktopTemplateConfig: () => ({}),
  };
  // Live reload is modelled only when a test asks for it: `bootBytes` = a boot
  // snapshot that differs from the served bytes, `bootEntryMissing` = a file
  // created AFTER boot (the boot map has no entry for it → `undefined`). Both
  // set `staticLiveReload: true`, which is the only configuration in which the
  // handler reads the boot map at all. Every pre-existing test leaves them unset
  // → `staticLiveReload` absent → primary/flag-off, the un-suffixed boot
  // identity path exactly as before.
  if (bootBytes !== undefined || bootEntryMissing) {
    deps.staticLiveReload = true;
    deps.bootStaticAsset = () => bootBytes;
  }
  staticApi.configure(deps);
  return async function request(headers = {}) {
    const sink = makeResponseSink();
    await staticApi.handleStaticRequest(
      { headers },
      sink,
      new URL(`http://test.invalid${assetPath}`),
    );
    return sink;
  };
}

const TWO_KB_JS = Buffer.from(`// fixture asset\n${'const x = "payload";\n'.repeat(120)}`, 'utf8');
assert.ok(TWO_KB_JS.length >= 2048, `fixture must be >= 2 KiB for gzip eligibility, got ${TWO_KB_JS.length}`);

test('Accept-Encoding gzip -> 200, Content-Encoding gzip, ETag "<id>-gz", gunzip round-trips', async () => {
  const request = configureStaticFixture({ bytes: TWO_KB_JS });
  const sink = await request({ 'accept-encoding': 'gzip, br' });
  assert.equal(sink.status, 200);
  assert.equal(sink.headers['Content-Encoding'], 'gzip');
  assert.equal(sink.headers.ETag, `"${IDENTITY}-gz"`);
  assert.equal(sink.headers['Vary'], 'Accept-Encoding');
  assert.equal(sink.headers['Content-Type'], 'text/javascript');
  assert.ok(zlib.gunzipSync(sink.body).equals(TWO_KB_JS), 'gunzip(body) must equal the identity bytes');
});

test('without Accept-Encoding -> identity bytes, ETag "<id>", still Vary (eligible type)', async () => {
  const request = configureStaticFixture({ bytes: TWO_KB_JS });
  const sink = await request({});
  assert.equal(sink.status, 200);
  assert.equal(sink.headers['Content-Encoding'], undefined);
  assert.equal(sink.headers.ETag, `"${IDENTITY}"`);
  assert.equal(sink.headers['Vary'], 'Accept-Encoding');
  assert.ok(sink.body.equals(TWO_KB_JS));
});

test('If-None-Match "<id>-gz" + gzip accepted -> 304 with the gzip validator', async () => {
  const request = configureStaticFixture({ bytes: TWO_KB_JS });
  const sink = await request({ 'accept-encoding': 'gzip', 'if-none-match': `"${IDENTITY}-gz"` });
  assert.equal(sink.status, 304);
  assert.equal(sink.headers.ETag, `"${IDENTITY}-gz"`);
  assert.equal(sink.headers['Vary'], 'Accept-Encoding');
  assert.equal(sink.body, null, '304 must carry no body');
});

test('If-None-Match "<id>" + gzip accepted -> 200 gzip (per-representation validators)', async () => {
  const request = configureStaticFixture({ bytes: TWO_KB_JS });
  const sink = await request({ 'accept-encoding': 'gzip', 'if-none-match': `"${IDENTITY}"` });
  assert.equal(sink.status, 200, 'identity validator must not 304 a gzip-negotiating request');
  assert.equal(sink.headers['Content-Encoding'], 'gzip');
  assert.equal(sink.headers.ETag, `"${IDENTITY}-gz"`);
});

test('If-None-Match "<id>" without gzip -> 304 (identity revalidation is unchanged)', async () => {
  const request = configureStaticFixture({ bytes: TWO_KB_JS });
  const sink = await request({ 'if-none-match': `"${IDENTITY}"` });
  assert.equal(sink.status, 304);
  assert.equal(sink.headers.ETag, `"${IDENTITY}"`);
  assert.equal(sink.body, null);
});

test('If-None-Match "<id>-gz" without gzip -> 200 identity (mismatched combo never 304s)', async () => {
  const request = configureStaticFixture({ bytes: TWO_KB_JS });
  const sink = await request({ 'if-none-match': `"${IDENTITY}-gz"` });
  assert.equal(sink.status, 200, 'gzip validator must not 304 an identity request');
  assert.equal(sink.headers['Content-Encoding'], undefined);
  assert.equal(sink.headers.ETag, `"${IDENTITY}"`);
  assert.ok(sink.body.equals(TWO_KB_JS));
});

test('HTML paths are never gzipped and keep the no-store trio', async () => {
  const bigHtml = Buffer.from(`<html><body>${'<p>fixture</p>'.repeat(300)}</body></html>`, 'utf8');
  for (const htmlPath of ['/m/', '/']) {
    const request = configureStaticFixture({ assetPath: htmlPath, bytes: bigHtml });
    const sink = await request({ 'accept-encoding': 'gzip, br' });
    assert.equal(sink.status, 200, htmlPath);
    assert.equal(sink.headers['Content-Encoding'], undefined, `${htmlPath} must never be gzipped`);
    assert.equal(sink.headers['Cache-Control'], 'no-cache, no-store, must-revalidate', htmlPath);
    assert.equal(sink.headers.ETag, undefined, `${htmlPath} keeps no ETag`);
    assert.equal(sink.headers['Vary'], undefined, `${htmlPath} carries no Vary`);
  }
});

test('/m/sw.js is templated — never gzipped even with a huge body', async () => {
  const swBytes = Buffer.from(`// sw\nconst CACHE = 'ctm-mobile-shell-__CTM_MOBILE_ASSET__';\n${'//'.repeat(2048)}`, 'utf8');
  const request = configureStaticFixture({ assetPath: '/m/sw.js', bytes: swBytes });
  const sink = await request({ 'accept-encoding': 'gzip' });
  assert.equal(sink.status, 200);
  assert.equal(sink.headers['Content-Encoding'], undefined, 'templated sw.js must stay identity');
  assert.ok(sink.body.toString('utf8').includes(`ctm-mobile-shell-${IDENTITY}`),
    'sw.js identity substitution must still happen');
});

test('a 500-byte JS asset is not gzipped; gzip;q=0 is not acceptance', async () => {
  const small = Buffer.from(`// small\n${'x'.repeat(480)}`, 'utf8');
  assert.ok(small.length < 1024);
  const smallRequest = configureStaticFixture({ bytes: small });
  const smallSink = await smallRequest({ 'accept-encoding': 'gzip' });
  assert.equal(smallSink.status, 200);
  assert.equal(smallSink.headers['Content-Encoding'], undefined, 'assets under 1 KiB stay identity');
  assert.equal(smallSink.headers.ETag, `"${IDENTITY}"`);

  const qzeroRequest = configureStaticFixture({ bytes: TWO_KB_JS });
  const qzeroSink = await qzeroRequest({ 'accept-encoding': 'gzip;q=0, br' });
  assert.equal(qzeroSink.status, 200);
  assert.equal(qzeroSink.headers['Content-Encoding'], undefined, 'gzip;q=0 must not count as acceptance');
  assert.equal(qzeroSink.headers.ETag, `"${IDENTITY}"`);
  assert.equal(qzeroSink.headers['Vary'], 'Accept-Encoding');
});

test('the same asset compresses once; a changed staticIdentity rebuilds', async () => {
  // Unique asset path + identity so the module-level gzip cache is COLD when this
  // test starts — earlier tests in this file already warmed entries for other keys.
  const COLD_IDENTITY = 'fixture-identity-cold';
  const COLD_PATH = '/js/app-cold-fixture.js';
  const requestVia = async (identity, sinkHeaders) => {
    staticApi.configure({
      setup: { needsSetup: () => false },
      documentReview: { parseDocumentPathname: () => null },
      resolveStaticAssetBytes: async () => TWO_KB_JS,
      pathModule: path,
      mimeTypes: MIME_TYPES,
      staticIdentity: identity,
      resolveStaticResponseHead,
      crypto: { randomBytes: () => Buffer.from('0'.repeat(16)) },
      applySecurityHeaders: () => {},
      desktopTemplateConfig: () => ({}),
    });
    const sink = makeResponseSink();
    await staticApi.handleStaticRequest(
      { headers: sinkHeaders }, sink, new URL(`http://test.invalid${COLD_PATH}`));
    return sink;
  };
  // Spy by wrapping zlib.gzip on the shared module namespace — static.js calls
  // `zlib.gzip(...)` (property lookup at call time on the same object), so no
  // module-cache surgery is needed.
  let gzipCalls = 0;
  const realGzip = zlib.gzip;
  zlib.gzip = (data, opts, cb) => {
    gzipCalls += 1;
    return realGzip(data, opts, cb);
  };
  try {
    const first = await requestVia(COLD_IDENTITY, { 'accept-encoding': 'gzip' });
    const second = await requestVia(COLD_IDENTITY, { 'accept-encoding': 'gzip' });
    assert.equal(gzipCalls, 1, `expected exactly one compression for two requests, got ${gzipCalls}`);
    assert.equal(first.body.equals(second.body), true, 'both responses must serve the same gzip bytes');
    assert.equal(first.headers.ETag, `"${COLD_IDENTITY}-gz"`);

    // A changed identity clears the cache: the next request must recompress.
    const third = await requestVia('fixture-identity-0002', { 'accept-encoding': 'gzip' });
    assert.equal(gzipCalls, 2, 'a changed staticIdentity must rebuild the gzip cache');
    assert.equal(third.headers.ETag, '"fixture-identity-0002-gz"');
    assert.ok(zlib.gunzipSync(third.body).equals(TWO_KB_JS));
  } finally {
    zlib.gzip = realGzip;
    configureStaticFixture({ bytes: TWO_KB_JS });
  }
});

test('staticEncodingFor is a pure exported decision (unit layer)', () => {
  const gz = { contentType: 'text/javascript', length: 2048, acceptEncoding: 'gzip', ext: '.js', isTemplated: false };
  assert.deepEqual(staticApi.staticEncodingFor(gz), { encoding: 'gzip', typeEligible: true });
  assert.deepEqual(
    staticApi.staticEncodingFor({ ...gz, contentType: 'text/javascript; charset=utf-8' }),
    { encoding: 'gzip', typeEligible: true });
  assert.deepEqual(
    staticApi.staticEncodingFor({ ...gz, contentType: 'application/javascript; charset=utf-8' }),
    { encoding: 'gzip', typeEligible: true });
  assert.deepEqual(
    staticApi.staticEncodingFor({ ...gz, contentType: 'text/css' }),
    { encoding: 'gzip', typeEligible: true });
  assert.deepEqual(
    staticApi.staticEncodingFor({ ...gz, contentType: 'application/json' }),
    { encoding: 'gzip', typeEligible: true });
  assert.deepEqual(
    staticApi.staticEncodingFor({ ...gz, contentType: 'image/svg+xml' }),
    { encoding: 'gzip', typeEligible: true });
  assert.deepEqual(
    staticApi.staticEncodingFor({ ...gz, contentType: 'image/png' }),
    { encoding: 'identity', typeEligible: false });
  assert.deepEqual(
    staticApi.staticEncodingFor({ ...gz, length: 500 }),
    { encoding: 'identity', typeEligible: true });
  assert.deepEqual(
    staticApi.staticEncodingFor({ ...gz, acceptEncoding: undefined }),
    { encoding: 'identity', typeEligible: true });
  assert.deepEqual(
    staticApi.staticEncodingFor({ ...gz, acceptEncoding: 'gzip;q=0' }),
    { encoding: 'identity', typeEligible: true });
  assert.deepEqual(
    staticApi.staticEncodingFor({ ...gz, acceptEncoding: 'GZIP' }),
    { encoding: 'gzip', typeEligible: true });
  assert.deepEqual(
    staticApi.staticEncodingFor({ ...gz, isTemplated: true }),
    { encoding: 'identity', typeEligible: false });
  assert.equal(staticApi.acceptsGzip('gzip, deflate'), true);
  assert.equal(staticApi.acceptsGzip('br'), false);
  assert.equal(staticApi.acceptsGzip(''), false);
  assert.equal(staticApi.acceptsGzip('gzip;q=0.5'), true);
});

// --- Dev live-reload ETag identity (regression: a dev instance served stale
// bytes to a browser that held the boot ETag). The served bytes can differ from
// the boot snapshot only under dev role (lib/static-live-reload.js), but the
// ETag was the WHOLE-TREE boot identity, so the browser's revalidation with the
// boot validator 304'd it into keeping the stale CSS/JS forever. The validator
// must therefore be derived from the bytes actually served whenever those bytes
// are not the boot-snapshot entry — including when the boot map has no entry at
// all because the file was CREATED after this instance booted (a later change added a new
// public/ file), which is why "live reload is on" and "there is a boot entry"
// are modelled as two separate inputs.

const BOOT_JS = Buffer.from(`// boot revision\nconst rev = "boot";\n${'const x = "payload";\n'.repeat(120)}`, 'utf8');
const SERVED_JS = Buffer.from(`// served revision\nconst rev = "served";\n${'const x = "payload";\n'.repeat(120)}`, 'utf8');
assert.ok(BOOT_JS.length >= 2048 && SERVED_JS.length >= 2048, 'both fixtures must be gzip-eligible (>= 2 KiB)');
assert.ok(!BOOT_JS.equals(SERVED_JS), 'the fixture pair must differ');

test('staticAssetIdentity keeps the boot identity for the boot bytes (same object or equal bytes)', () => {
  assert.equal(staticAssetIdentity({ bootIdentity: IDENTITY, liveReload: true, bootEntry: BOOT_JS, data: BOOT_JS }), IDENTITY,
    'the boot entry itself must keep the boot identity');
  assert.equal(staticAssetIdentity({ bootIdentity: IDENTITY, liveReload: true, bootEntry: BOOT_JS, data: Buffer.from(BOOT_JS) }), IDENTITY,
    'an equal-bytes copy (what boot-static-assets.get() returns) must keep the boot identity');
});

test('liveReload false keeps the boot identity even for different bytes and a null entry', () => {
  assert.equal(staticAssetIdentity({ bootIdentity: IDENTITY, liveReload: false, bootEntry: null, data: SERVED_JS }), IDENTITY,
    'primary / flag off serves the boot snapshot — the entry is irrelevant and no suffix may appear');
  assert.equal(staticAssetIdentity({ bootIdentity: IDENTITY, liveReload: false, bootEntry: BOOT_JS, data: SERVED_JS }), IDENTITY,
    'a differing entry under liveReload false must still yield the bare boot identity');
  assert.equal(staticAssetIdentity({ bootIdentity: IDENTITY, liveReload: false, bootEntry: undefined, data: SERVED_JS }), IDENTITY,
    'an absent entry under liveReload false must still yield the bare boot identity');
  assert.equal(staticAssetIdentity({ bootIdentity: IDENTITY, liveReload: undefined, bootEntry: BOOT_JS, data: BOOT_JS }), IDENTITY,
    'an unwired flag is not live reload');
});

test('liveReload true + no boot entry (file created after boot) still yields a suffixed identity', () => {
  for (const bootEntry of [null, undefined]) {
    const identity = staticAssetIdentity({ bootIdentity: IDENTITY, liveReload: true, bootEntry, data: SERVED_JS });
    assert.match(identity, new RegExp(`^${IDENTITY}\\.[0-9a-f]{16}$`),
      `bootEntry ${String(bootEntry)} with live reload must NOT reuse the boot validator, got ${identity}`);
    assert.equal(identity, staticAssetIdentity({ bootIdentity: IDENTITY, liveReload: true, bootEntry, data: Buffer.from(SERVED_JS) }),
      'the derived identity must be stable for the same bytes');
  }
});

test('staticAssetIdentity derives a stable byte-suffixed identity for changed bytes', () => {
  const first = staticAssetIdentity({ bootIdentity: IDENTITY, liveReload: true, bootEntry: BOOT_JS, data: SERVED_JS });
  assert.match(first, new RegExp(`^${IDENTITY}\\.[0-9a-f]{16}$`),
    `changed bytes must yield "<bootIdentity>.<16 hex>", got ${first}`);
  assert.equal(staticAssetIdentity({ bootIdentity: IDENTITY, liveReload: true, bootEntry: BOOT_JS, data: Buffer.from(SERVED_JS) }), first,
    'the derived identity must be stable for the same bytes');
  const other = staticAssetIdentity({ bootIdentity: IDENTITY, liveReload: true, bootEntry: BOOT_JS, data: BOOT_JS.subarray(0, -1) });
  assert.notEqual(other, first, 'different bytes must yield a different identity');
  assert.equal(staticAssetIdentity({ bootIdentity: IDENTITY, liveReload: true, bootEntry: BOOT_JS, data: BOOT_JS.subarray(0, -1) }), other,
    'the derived identity must be deterministic');
});

test('a live-reloaded asset answers 200 with the new bytes to a stale boot ETag, then 304s the new ETag', async () => {
  const request = configureStaticFixture({ bytes: SERVED_JS, bootBytes: BOOT_JS });

  // The browser still holds the boot validator (what it was served at boot).
  const stale = await request({ 'if-none-match': `"${IDENTITY}"` });
  assert.equal(stale.status, 200, 'the boot validator must NOT 304 bytes that are not the boot entry');
  assert.ok(stale.body.equals(SERVED_JS), 'the 200 must carry the bytes actually served');
  assert.match(stale.headers.ETag, new RegExp(`^"${IDENTITY}\\.[0-9a-f]{16}"$`),
    `the ETag must be derived from the served bytes, got ${stale.headers.ETag}`);
  assert.notEqual(stale.headers.ETag, `"${IDENTITY}"`);

  // Revalidating with the fresh validator is a cheap 304.
  const revalidate = await request({ 'if-none-match': stale.headers.ETag });
  assert.equal(revalidate.status, 304);
  assert.equal(revalidate.headers.ETag, stale.headers.ETag);
  assert.equal(revalidate.body, null, '304 must carry no body');
});

test('a disk-only asset created after boot answers 200 to the boot ETag, then 304s its own ETag', async () => {
  // The boot map has NO entry for this path (a later change added the file while the
  // dev instance was already up), yet the bytes are served from disk. The bare
  // boot identity would 304 the browser's stale validator — the same bug, for
  // new files.
  const request = configureStaticFixture({ assetPath: '/js/memda/views/brand-new.js', bytes: SERVED_JS, bootEntryMissing: true });

  const stale = await request({ 'if-none-match': `"${IDENTITY}"` });
  assert.equal(stale.status, 200, 'a boot validator must NOT 304 an asset the boot snapshot never had');
  assert.ok(stale.body.equals(SERVED_JS));
  assert.match(stale.headers.ETag, new RegExp(`^"${IDENTITY}\\.[0-9a-f]{16}"$`),
    `the ETag must be derived from the served bytes, got ${stale.headers.ETag}`);

  const revalidate = await request({ 'if-none-match': stale.headers.ETag });
  assert.equal(revalidate.status, 304);
  assert.equal(revalidate.headers.ETag, stale.headers.ETag);
  assert.equal(revalidate.body, null);
});

test('served bytes equal to the boot entry keep today’s boot-ETag 304', async () => {
  const request = configureStaticFixture({ bytes: BOOT_JS, bootBytes: Buffer.from(BOOT_JS) });
  const sink = await request({ 'if-none-match': `"${IDENTITY}"` });
  assert.equal(sink.status, 304, 'identical boot bytes must still revalidate against the boot identity');
  assert.equal(sink.headers.ETag, `"${IDENTITY}"`);
  assert.equal(sink.body, null);
});

test('the gzip representation uses the same asset identity (<id>.<hash>-gz)', async () => {
  const request = configureStaticFixture({ bytes: SERVED_JS, bootBytes: BOOT_JS });
  const stale = await request({ 'accept-encoding': 'gzip', 'if-none-match': `"${IDENTITY}-gz"` });
  assert.equal(stale.status, 200, 'the boot gzip validator must NOT 304 changed bytes');
  assert.equal(stale.headers['Content-Encoding'], 'gzip');
  assert.match(stale.headers.ETag, new RegExp(`^"${IDENTITY}\\.[0-9a-f]{16}-gz"$`),
    `the gzip ETag must carry the served-bytes identity, got ${stale.headers.ETag}`);
  assert.ok(zlib.gunzipSync(stale.body).equals(SERVED_JS), 'the gzip body must be the served bytes');

  const revalidate = await request({ 'accept-encoding': 'gzip', 'if-none-match': stale.headers.ETag });
  assert.equal(revalidate.status, 304);
  assert.equal(revalidate.headers.ETag, stale.headers.ETag);
  assert.equal(revalidate.headers['Vary'], 'Accept-Encoding');
  assert.equal(revalidate.body, null);
});

// V3 is a data descriptor; the real HTTP response remains one original program.
const crypto = require('node:crypto');
const {
  parseClassicEntry, encodeClassicEntry, classicMemberHeader, createClassicAssetResolver,
} = require('../lib/classic-script-asset');

function classicFixture(payloads = ['var first = "π";\n', 'first += "!";\n']) {
  const entry = `${CTM_DIR}/public/js/classic-fixture.js`;
  const entryUrl = '/js/classic-fixture.js';
  const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const source = Buffer.from(payloads.join(''));
  let offset = 0;
  const descriptor = {
    version: 3, kind: 'browser-classic', entry, entryUrl, sourceSha256: sha(source),
    members: payloads.map((text, i) => {
      const payload = Buffer.from(text);
      const id = String(i + 1).padStart(2, '0');
      const originalRange = [offset, offset + payload.length];
      offset += payload.length;
      return {
        file: `${entry.slice(0, -3)}/parts/${id}.js`, url: `${entryUrl.slice(0, -3)}/parts/${id}.js`,
        mode: '100644', sha256: sha(payload), payloadBytes: payload.length, originalRange, headerLines: 2,
      };
    }),
  };
  const files = new Map([[entryUrl, encodeClassicEntry(descriptor)]]);
  descriptor.members.forEach((member, i) => {
    files.set(member.url, Buffer.from(classicMemberHeader({ entry, sourceSha256: descriptor.sourceSha256, index: i + 1 }) + payloads[i]));
  });
  return { descriptor, files, source, entryUrl };
}

function descriptorBytes(descriptor) {
  return Buffer.from(`// @split-classic-entry v3 served-classic-program\n// ${JSON.stringify(descriptor)}\n`);
}

function bcError(error) {
  return error instanceof Error && /^BC-/.test(error.code);
}

test('classic schema round-trips canonical owned data and leaves ordinary binary and marker lookalikes physical', () => {
  const fixture = classicFixture();
  const bytes = fixture.files.get(fixture.entryUrl);
  const parsed = parseClassicEntry(bytes, { requestPath: fixture.entryUrl });
  assert.deepEqual(parsed, fixture.descriptor);
  assert.deepEqual(encodeClassicEntry(parsed), bytes);
  parsed.members[0].originalRange[0] = 99;
  assert.deepEqual(parseClassicEntry(bytes, { requestPath: fixture.entryUrl }), fixture.descriptor);
  for (const ordinary of [Buffer.from([0xff, 0xfe, 0x00]), Buffer.from('const text = `\n// @split-classic-entry v3 served-classic-program\n`;')]) {
    assert.equal(parseClassicEntry(ordinary, { requestPath: fixture.entryUrl }), null);
  }
});

test('classic schema refuses reserved versions, noncanonical/duplicate/unknown/escaped keys, UTF8 and executable suffixes', () => {
  const { descriptor, entryUrl } = classicFixture();
  const canonical = descriptorBytes(descriptor).toString();
  const bad = [
    canonical.replace('entry v3', 'entry v4'), canonical.replace('served-classic-program', 'browser-identity'),
    canonical.replace('"version":3', '"version":3,"version":3'),
    canonical.replace('"version":3', '"version":3,"__proto__":{}'),
    canonical.replace('"version":3', '"version":3,"extra":true'),
    canonical.replace('"entry":', '"entr\\u0079":'), canonical.replace('"version":3', '"version": 3'),
    canonical + 'window.bad = true;\n', canonical.slice(0, -1), canonical.replace(/\n/g, '\r\n'),
    Buffer.concat([Buffer.from(canonical.slice(0, -1)), Buffer.from([0xff, 0x0a])]),
  ];
  for (const bytes of bad) assert.throws(() => parseClassicEntry(Buffer.from(bytes), { requestPath: entryUrl }), bcError);
  assert.throws(() => parseClassicEntry(Buffer.from(canonical), { requestPath: '/js/foreign.js' }), bcError);
});

test('classic schema refuses foreign paths, aliases, modes, hashes, counts, ranges and nonsequential members', () => {
  const fixture = classicFixture();
  const mutations = [
    d => { d.entry = '../public/js/classic-fixture.js'; },
    d => { d.entry = 'other/public/js/foreign.js'; },
    d => { d.entryUrl += '?v=1'; }, d => { d.members = []; },
    d => { d.members[0].url = '/js/classic-fixture/../secret.js'; },
    d => { d.members[0].url = '/js/classic-fixture/parts/%30%31.js'; },
    d => { d.members[0].file = 'other/public/js/classic-fixture/parts/01.js'; },
    d => { d.members[0].file = d.members[0].file.replaceAll('/', '\\'); },
    ...['1', '001', '0001', '+1', '1e0'].map(id => d => {
      d.members[0].file = d.members[0].file.replace('/01.js', `/${id}.js`);
      d.members[0].url = d.members[0].url.replace('/01.js', `/${id}.js`);
    }),
    d => { d.members[0].mode = '100755'; }, d => { d.members[0].mode = '120000'; },
    d => { d.members[0].sha256 = 'A'.repeat(64); }, d => { d.sourceSha256 = '0'; },
    d => { d.members[0].payloadBytes = -1; }, d => { d.members[0].payloadBytes = Number.MAX_SAFE_INTEGER + 1; },
    d => { d.members[0].originalRange = [0, 1]; }, d => { d.members[1].originalRange[0]++; },
    d => { d.members[0].headerLines = 3; }, d => { d.members[1] = d.members[0]; },
    d => { d.members.reverse(); }, d => { d.members[0].extra = true; },
  ];
  for (const mutate of mutations) {
    const descriptor = structuredClone(fixture.descriptor);
    mutate(descriptor);
    assert.throws(() => parseClassicEntry(descriptorBytes(descriptor), { requestPath: fixture.entryUrl }), bcError);
    assert.throws(() => encodeClassicEntry(descriptor), bcError);
  }
  for (const index of [0, -1, 1.5]) {
    assert.throws(() => classicMemberHeader({ ...fixture.descriptor, index }), bcError);
  }
});

test('primary classic requests share one assembly and own all captured and returned Buffers', async () => {
  const fixture = classicFixture();
  const counts = new Map();
  const resolver = createClassicAssetResolver({
    bootIdentity: 'immutable-cohort',
    readAsset: () => { assert.fail('primary must never read current disk members'); },
    readBootAsset: url => {
      counts.set(url, (counts.get(url) || 0) + 1);
      return fixture.files.get(url);
    },
  });
  const results = await Promise.all(Array.from({ length: 8 }, () => resolver.resolve(fixture.entryUrl, fixture.files.get(fixture.entryUrl))));
  for (const member of fixture.descriptor.members) assert.equal(counts.get(member.url), 1);
  for (const result of results) {
    assert.equal(result.role, 'served-classic-program');
    assert.deepEqual(result.data, fixture.source);
    assert.deepEqual(result.bootEntry, fixture.source);
  }
  results[0].data.fill(0);
  results[0].bootEntry.fill(0);
  fixture.files.get(fixture.descriptor.members[0].url).fill(0);
  assert.deepEqual((await resolver.resolve(fixture.entryUrl, fixture.files.get(fixture.entryUrl))).data, fixture.source);
  assert.deepEqual(results[1].data, fixture.source);
});

test('classic capture copies each borrowed Buffer before any later read can mutate it', async () => {
  const fixture = classicFixture();
  const first = fixture.descriptor.members[0].url;
  const second = fixture.descriptor.members[1].url;
  const resolver = createClassicAssetResolver({
    bootIdentity: 'capture-ownership', readBootAsset: url => {
      if (url === second) fixture.files.get(first).fill(0);
      return fixture.files.get(url);
    },
  });
  const response = await resolver.resolve(fixture.entryUrl, fixture.files.get(fixture.entryUrl));
  assert.deepEqual(response.data, fixture.source);
});

test('primary classic uses boot descriptor and members despite newer input, and never falls back on a boot miss', async () => {
  const boot = classicFixture();
  const current = classicFixture(['var first = "new";\n', 'first += "disk";\n']);
  const resolver = createClassicAssetResolver({
    bootIdentity: 'boot-only', readBootAsset: url => boot.files.get(url),
    readAsset: () => { assert.fail('flag off must not read disk'); },
  });
  assert.deepEqual((await resolver.resolve(boot.entryUrl, current.files.get(current.entryUrl))).data, boot.source);
  const missing = createClassicAssetResolver({ readBootAsset: () => null, readAsset: url => current.files.get(url) });
  await assert.rejects(missing.resolve(current.entryUrl, current.files.get(current.entryUrl)), bcError);
});

test('classic failures reject observably, evict failed assembly, and validate payload/header/UTF8/source hashes', async () => {
  for (const corrupt of ['missing', 'payload', 'header', 'utf8', 'source']) {
    const fixture = classicFixture();
    const url = fixture.descriptor.members[0].url;
    const goodMember = Buffer.from(fixture.files.get(url));
    const goodEntry = Buffer.from(fixture.files.get(fixture.entryUrl));
    if (corrupt === 'missing') fixture.files.delete(url);
    if (corrupt === 'payload') fixture.files.set(url, Buffer.from(goodMember.toString().replace('first', 'f1rst')));
    if (corrupt === 'header') fixture.files.set(url, Buffer.from(goodMember.toString().replace('member v3', 'member v2')));
    if (corrupt === 'utf8') { const bad = Buffer.from(goodMember); bad[bad.length - 2] = 0xff; fixture.files.set(url, bad); }
    if (corrupt === 'source') {
      fixture.descriptor.sourceSha256 = '0'.repeat(64);
      fixture.files.set(fixture.entryUrl, descriptorBytes(fixture.descriptor));
      fixture.descriptor.members.forEach((member, i) => {
        const payload = fixture.files.get(member.url).subarray(Buffer.byteLength(classicMemberHeader({
          entry: fixture.descriptor.entry, sourceSha256: '0'.repeat(64), index: i + 1,
        })));
        fixture.files.set(member.url, Buffer.concat([Buffer.from(classicMemberHeader({
          entry: fixture.descriptor.entry, sourceSha256: '0'.repeat(64), index: i + 1,
        })), payload]));
      });
    }
    const resolver = createClassicAssetResolver({ readBootAsset: member => fixture.files.get(member), bootIdentity: corrupt });
    const entry = fixture.files.get(fixture.entryUrl);
    await assert.rejects(resolver.resolve(fixture.entryUrl, entry), bcError, corrupt);
    if (corrupt !== 'source') {
      fixture.files.set(url, goodMember);
      fixture.files.set(fixture.entryUrl, goodEntry);
      assert.deepEqual((await resolver.resolve(fixture.entryUrl, goodEntry)).data, fixture.source);
    }
  }
});

test('dev classic validates each current cohort and compares assembled typed or original raw boot counterparts', async () => {
  const boot = classicFixture();
  const current = classicFixture(['var first = "dev";\n', 'first += "changed";\n']);
  for (const counterpart of ['typed', 'raw', 'missing']) {
    const resolver = createClassicAssetResolver({
      liveReload: true, bootIdentity: counterpart,
      readAsset: url => current.files.get(url),
      readBootAsset: url => counterpart === 'typed' ? boot.files.get(url) : (url === boot.entryUrl && counterpart === 'raw' ? boot.source : null),
    });
    const result = await resolver.resolve(current.entryUrl, current.files.get(current.entryUrl));
    assert.deepEqual(result.data, current.source);
    assert.deepEqual(result.bootEntry, counterpart === 'missing' ? null : boot.source);
    const member = current.descriptor.members[0].url;
    const original = current.files.get(member);
    current.files.set(member, Buffer.from('bad current generation'));
    await assert.rejects(resolver.resolve(current.entryUrl, current.files.get(current.entryUrl)), bcError);
    current.files.set(member, original);
  }
});

function configureClassicHttp(current, { boot = current, liveReload = false } = {}) {
  // Synthetic byte-map unit fixture only. Production injects createClassicStaticCapture,
  // whose real filesystem/mode boundary is covered in boot-static-assets integration cases.
  const classicStaticCapture = createClassicAssetResolver({
    readAsset: url => current.files.get(url), readBootAsset: url => boot && boot.files.get(url),
    bootIdentity: 'classic-http', liveReload,
  });
  staticApi.configure({
    classicStaticCapture,
    setup: { needsSetup: () => false }, documentReview: { parseDocumentPathname: () => null },
    resolveStaticAssetBytes: async url => current.files.get(url), bootStaticAsset: url => boot && boot.files.get(url),
    staticLiveReload: liveReload, staticIdentity: 'classic-http', pathModule: path, mimeTypes: MIME_TYPES, resolveStaticResponseHead,
  });
  return async (headers = {}) => {
    const sink = makeResponseSink();
    await staticApi.handleStaticRequest({ method: 'GET', headers }, sink, new URL(`http://test.invalid${current.entryUrl}`));
    return sink;
  };
}

test('classic HTTP gzip/ETag use actual assembled current and boot bytes, including unsplit boot equality', async () => {
  const boot = classicFixture([TWO_KB_JS.toString(), 'var classicTail = 1;\n']);
  let request = configureClassicHttp(boot);
  const identity = await request();
  const gzip = await request({ 'accept-encoding': 'gzip' });
  assert.deepEqual(identity.body, boot.source);
  assert.deepEqual(zlib.gunzipSync(gzip.body), identity.body);
  assert.equal(identity.headers.ETag, '"classic-http"');
  assert.equal(gzip.headers.ETag, '"classic-http-gz"');
  assert.equal((await request({ 'accept-encoding': 'gzip', 'if-none-match': gzip.headers.ETag })).status, 304);
  const rawBoot = { files: new Map([[boot.entryUrl, boot.source]]) };
  request = configureClassicHttp(boot, { boot: rawBoot, liveReload: true });
  assert.equal((await request({ 'if-none-match': '"classic-http"' })).status, 304);
  const current = classicFixture([TWO_KB_JS.toString(), 'var classicTail = 2;\n']);
  request = configureClassicHttp(current, { boot, liveReload: true });
  const changed = await request({ 'if-none-match': '"classic-http"' });
  assert.equal(changed.status, 200);
  assert.deepEqual(changed.body, current.source);
  assert.notEqual(changed.headers.ETag, identity.headers.ETag);
  const compressed = await request({ 'accept-encoding': 'gzip' });
  assert.deepEqual(zlib.gunzipSync(compressed.body), current.source);
  assert.equal(compressed.headers.ETag, changed.headers.ETag.replace(/"$/, '-gz"'));
});

test('classic encoder refuses sparse/accessor arrays and newline path/hash aliases', () => {
  const { descriptor } = classicFixture();
  for (const mutate of [
    d => { d.members = new Array(2); },
    d => { d.members.extra = true; },
    d => { Object.defineProperty(d.members, '0', { get: () => { assert.fail('array getter must not run'); } }); },
    d => { d.members[0].originalRange.extra = 1; },
    d => { d.entry += '\n'; },
    d => { d.sourceSha256 += '\n'; },
    d => { Object.setPrototypeOf(d, { polluted: true }); },
  ]) {
    const invalid = structuredClone(descriptor);
    mutate(invalid);
    assert.throws(() => encodeClassicEntry(invalid), bcError);
  }
});

test('classic cache replacement survives an older rejected promise and changed descriptor generation', async () => {
  const old = classicFixture();
  const fresh = classicFixture(['var first = "fresh";\n', 'first += "cohort";\n']);
  let files = old.files;
  let failOld;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const memberUrl = old.descriptor.members[0].url;
  let memberReads = 0;
  const resolver = createClassicAssetResolver({
    bootIdentity: 'one-identity', readBootAsset: url => {
      if (url === memberUrl) {
        memberReads++;
        if (memberReads === 1) return new Promise((_resolve, reject) => { failOld = reject; entered(); });
      }
      return files.get(url);
    },
  });
  const pending = resolver.resolve(old.entryUrl, old.files.get(old.entryUrl));
  const refused = assert.rejects(pending, /old generation refused/);
  await started;
  files = fresh.files;
  assert.deepEqual((await resolver.resolve(fresh.entryUrl, files.get(fresh.entryUrl))).data, fresh.source);
  failOld(new Error('old generation refused'));
  await refused;
  assert.deepEqual((await resolver.resolve(fresh.entryUrl, files.get(fresh.entryUrl))).data, fresh.source);
  assert.equal(memberReads, 2, 'an old failure must not evict the newer cached promise');
});

test('classic gzip failure serves identity and a later request retries compression', async () => {
  const fixture = classicFixture([TWO_KB_JS.toString(), 'var retryGzip = true;\n']);
  const request = configureClassicHttp(fixture);
  const realGzip = zlib.gzip;
  const realWarn = console.warn;
  let compressions = 0;
  const warnings = [];
  zlib.gzip = (bytes, options, callback) => {
    compressions++;
    if (compressions === 1) callback(new Error('fixture compression refused'));
    else realGzip(bytes, options, callback);
  };
  console.warn = (...args) => warnings.push(args);
  try {
    const fallback = await request({ 'accept-encoding': 'gzip' });
    assert.equal(fallback.status, 200);
    assert.equal(fallback.headers['Content-Encoding'], undefined);
    assert.equal(fallback.headers.ETag, '"classic-http"');
    assert.deepEqual(fallback.body, fixture.source);
    assert.equal(warnings.length, 1);
    const retry = await request({ 'accept-encoding': 'gzip' });
    assert.equal(retry.headers['Content-Encoding'], 'gzip');
    assert.deepEqual(zlib.gunzipSync(retry.body), fixture.source);
    assert.equal(compressions, 2);
  } finally {
    zlib.gzip = realGzip;
    console.warn = realWarn;
  }
});

test('ordinary resolver assets keep physical bytes and perform no classic callback reads', async () => {
  const bytes = Buffer.from([0xff, 0x00, 0xfe]);
  const resolver = createClassicAssetResolver({
    readAsset: () => assert.fail('ordinary assets are already resolved'),
    readBootAsset: () => assert.fail('ordinary assets keep the caller boot lookup'),
  });
  const response = await resolver.resolve('/image.bin', bytes);
  assert.equal(response.role, 'physical');
  assert.equal(response.bootEntry, undefined);
  assert.deepEqual(response.data, bytes);
  bytes.fill(0);
  assert.deepEqual(response.data, Buffer.from([0xff, 0x00, 0xfe]));
});

test('dev classic refuses a malformed boot cohort instead of using current members as its counterpart', async () => {
  const boot = classicFixture();
  const current = classicFixture(['var first = "dev";\n', 'first += "current";\n']);
  boot.files.delete(boot.descriptor.members[0].url);
  const resolver = createClassicAssetResolver({
    liveReload: true, readAsset: url => current.files.get(url), readBootAsset: url => boot.files.get(url),
  });
  await assert.rejects(resolver.resolve(current.entryUrl, current.files.get(current.entryUrl)), bcError);
});

test('an older gzip rejection cannot evict a newer same-key representation', async () => {
  const realGzip = zlib.gzip;
  const realWarn = console.warn;
  let failOld;
  let entered;
  let calls = 0;
  const started = new Promise(resolve => { entered = resolve; });
  zlib.gzip = (bytes, _options, callback) => {
    calls++;
    if (calls === 1) { failOld = callback; entered(); }
    else callback(null, zlib.gzipSync(bytes));
  };
  const warnings = [];
  console.warn = (...args) => warnings.push(args);
  try {
    const identity = 'gzip-replacement-race';
    const first = configureStaticFixture({ bytes: TWO_KB_JS, identity })({ 'accept-encoding': 'gzip' });
    await started;
    const changed = Buffer.concat([TWO_KB_JS, Buffer.from('// replacement\n')]);
    const request = configureStaticFixture({ bytes: changed, identity });
    const fresh = await request({ 'accept-encoding': 'gzip' });
    failOld(new Error('old compression refused'));
    assert.equal((await first).headers['Content-Encoding'], undefined);
    const cached = await request({ 'accept-encoding': 'gzip' });
    assert.deepEqual(cached.body, fresh.body);
    assert.deepEqual(zlib.gunzipSync(cached.body), changed);
    assert.equal(calls, 2);
    assert.equal(warnings.length, 1);
  } finally {
    zlib.gzip = realGzip;
    console.warn = realWarn;
  }
});

test('static typed entries fail closed without an explicitly injected capture, including boot-hidden ordinary/missing data', async () => {
  const fixture = classicFixture();
  for (const physicalData of [fixture.files.get(fixture.entryUrl), Buffer.from('var nowOrdinary = true;'), null]) {
    staticApi.configure({
      setup: { needsSetup: () => false }, documentReview: { parseDocumentPathname: () => null },
      resolveStaticAssetBytes: async () => physicalData,
      bootStaticAsset: url => fixture.files.get(url),
    });
    const sink = makeResponseSink();
    await assert.rejects(staticApi.handleStaticRequest({ headers: {} }, sink,
      new URL(`http://test.invalid${fixture.entryUrl}`)), error => error.code === 'BC-MISSING');
    assert.equal(sink.status, null, 'no successful empty/stale program before refusal');
  }
});
