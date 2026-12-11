'use strict';

// CTM static-asset snapshot trim (the memory-budget rules).
// The trim has two profiles, described below.
//
// (every profile): a `*.map` file is never retained in the boot snapshot; it is served from
// disk on request.
// (small profile, `lazyDynamic`): only the boot-classic capture set is retained; every other
// file is stat-checked and read per request through a 4 MB byte LRU.
// Both keep the boot-snapshot guarantee: `{size, mtimeMs}` is recorded for every file at boot, and
// a non-retained file whose stat has moved is refused with 503 `restart_required` rather than
// served.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const { snapshotStaticTree } = require('../lib/boot-static-assets');
const { createClassicStaticCapture } = require('../lib/classic-static-capture');
const { encodeClassicEntry, classicMemberHeader } = require('../lib/classic-script-asset');
const staticApi = require('../lib/api/static');
const { resolveStaticResponseHead } = require('../lib/static-asset-etag');

const LRU_MAX = 4 * 1024 * 1024;

function writeTree(root, files) {
  for (const [relative, bytes] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, bytes);
  }
}

function tmpRoot(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), label));
}

test('the boot snapshot retains no *.map file, and the .map is served from disk', async () => {
  const root = tmpRoot('ctm-trim-map-');
  try {
    writeTree(root, {
      'index.html': '<html></html>',
      'js/vendor/xterm.js.map': 'x'.repeat(4096),
      'js/app.js': 'window.build = "boot";',
    });

    const boot = snapshotStaticTree(root);

    // The retained snapshot holds no map, but the map is still a known boot file.
    assert.equal(boot.snapshotPaths.includes('/js/vendor/xterm.js.map'), false);
    assert.equal(boot.stats.has('/js/vendor/xterm.js.map'), true, 'the stat record covers every file');
    // The retained set still holds the ordinary files.
    assert.equal(boot.snapshotPaths.includes('/js/app.js'), true);
    assert.equal(boot.snapshotPaths.includes('/index.html'), true);

    // get() is a pure memory read, so a non-retained map yields null (never a disk read).
    assert.equal(boot.get('/js/vendor/xterm.js.map'), null);
    // resolveAsset() serves the map from disk through the async path.
    const result = await boot.resolveAsset('/js/vendor/xterm.js.map');
    assert.equal(result.status, 200);
    assert.equal(result.data.toString(), 'x'.repeat(4096));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a *.map changed after boot is refused with 503 restart_required', async () => {
  const root = tmpRoot('ctm-trim-map-change-');
  try {
    writeTree(root, { 'js/vendor/xterm.js.map': 'boot-map' });
    const boot = snapshotStaticTree(root);

    // A same-size rewrite still moves mtime; a different size is the unambiguous case.
    fs.writeFileSync(path.join(root, 'js/vendor/xterm.js.map'), 'boot-map-changed-length');

    const result = await boot.resolveAsset('/js/vendor/xterm.js.map');
    assert.equal(result.status, 503);
    assert.equal(result.error, 'restart_required');
    // get() never returns newer-than-boot bytes for a moved non-retained file.
    assert.equal(boot.get('/js/vendor/xterm.js.map'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('only the boot-classic capture set is retained; other files are read per request', async () => {
  const root = tmpRoot('ctm-trim-lazy-');
  try {
    const entry = 'fixture/public/js/native-classic.js';
    const entryUrl = '/js/native-classic.js';
    const source = Buffer.from('var nativeClassic = "boot";\n' + '// padding\n'.repeat(150));
    const sha256 = createHash('sha256').update(source).digest('hex');
    const memberUrl = '/js/native-classic/parts/01.js';
    const descriptor = {
      version: 3, kind: 'browser-classic', entry, entryUrl, sourceSha256: sha256,
      members: [{
        file: 'fixture/public/js/native-classic/parts/01.js', url: memberUrl,
        mode: '100644', sha256, payloadBytes: source.length, originalRange: [0, source.length], headerLines: 2,
      }],
    };
    fs.mkdirSync(path.join(root, 'js/native-classic/parts'), { recursive: true });
    fs.writeFileSync(path.join(root, entryUrl), encodeClassicEntry(descriptor));
    fs.writeFileSync(path.join(root, memberUrl), Buffer.concat([
      Buffer.from(classicMemberHeader({ entry, sourceSha256: sha256, index: 1 })), source,
    ]));
    fs.writeFileSync(path.join(root, 'js/ordinary.js'), 'var ordinary = "disk";\n');
    fs.writeFileSync(path.join(root, 'index.html'), '<html></html>');

    const boot = snapshotStaticTree(root, { lazyDynamic: true });

    // The classic entry + its member are retained; everything else is not.
    assert.equal(boot.snapshotPaths.includes(entryUrl), true);
    assert.equal(boot.snapshotPaths.includes(memberUrl), true);
    assert.equal(boot.snapshotPaths.includes('/js/ordinary.js'), false);
    assert.equal(boot.snapshotPaths.includes('/index.html'), false);

    // The classic capture still qualifies from the retained set.
    await boot.classicReady;
    assert.ok(boot.classicIdentity);
    const capture = createClassicStaticCapture({ publicRoot: root, boot, liveReload: false });
    assert.deepEqual((await capture.resolve(entryUrl, boot.get(entryUrl))).data, source);

    // A non-retained file is served correctly through the lazy path.
    const served = await boot.resolveAsset('/js/ordinary.js');
    assert.equal(served.status, 200);
    assert.equal(served.data.toString(), 'var ordinary = "disk";\n');
    // get() stays memory-only, so a non-retained path is null even though it exists on disk.
    assert.equal(boot.get('/index.html'), null);
    assert.equal((await boot.resolveAsset('/index.html')).data.toString(), '<html></html>');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a non-snapshot file changed after boot returns 503 restart_required', async () => {
  const root = tmpRoot('ctm-trim-lazy-change-');
  try {
    writeTree(root, { 'js/app.js': 'window.build = "boot";' });
    const boot = snapshotStaticTree(root, { lazyDynamic: true });
    assert.equal(boot.snapshotPaths.includes('/js/app.js'), false);

    fs.writeFileSync(path.join(root, 'js/app.js'), 'window.build = "installed";');

    const result = await boot.resolveAsset('/js/app.js');
    assert.equal(result.status, 503);
    assert.equal(result.error, 'restart_required');
    assert.equal(boot.get('/js/app.js'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the lazy resolver refuses traversal and unknown paths exactly like get()', async () => {
  const root = tmpRoot('ctm-trim-guard-');
  try {
    writeTree(root, { 'js/app.js': 'var a = 1;' });
    const boot = snapshotStaticTree(root, { lazyDynamic: true });

    for (const bad of ['/../etc/passwd', '/a/../../b', '/double//slash', '/sneaky\0.html', 'js/app.js']) {
      const result = await boot.resolveAsset(bad);
      assert.equal(result.status, 404, `${bad} is refused`);
      assert.equal(boot.get(bad), null);
    }
    assert.equal((await boot.resolveAsset('/js/missing.js')).status, 404);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the lazy byte LRU stays within its 4 MB budget', async () => {
  const root = tmpRoot('ctm-trim-lru-');
  try {
    const files = {};
    for (let i = 0; i < 6; i++) files[`js/blob-${i}.js`] = 'a'.repeat(1024 * 1024);
    // A file larger than the whole budget is present at boot but must never be cached.
    files['js/huge.js'] = 'b'.repeat(LRU_MAX + 1024);
    writeTree(root, files);
    const boot = snapshotStaticTree(root, { lazyDynamic: true });
    assert.equal(boot.snapshotPaths.length, 0, 'no file is retained in this tree');

    for (let i = 0; i < 6; i++) {
      const result = await boot.resolveAsset(`/js/blob-${i}.js`);
      assert.equal(result.status, 200);
      assert.equal(result.data.length, 1024 * 1024);
    }
    assert.ok(boot.lruBytes() > 0, 'the LRU is used');
    assert.ok(boot.lruBytes() <= LRU_MAX, `LRU ${boot.lruBytes()} must stay within ${LRU_MAX}`);
    assert.equal(boot.lruMaxBytes, LRU_MAX);

    // A file larger than the whole budget is served but never cached.
    const big = await boot.resolveAsset('/js/huge.js');
    assert.equal(big.status, 200);
    assert.equal(big.data.length, LRU_MAX + 1024);
    assert.ok(boot.lruBytes() <= LRU_MAX);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('standard profile retains every non-map file (no behaviour change beyond the trim)', async () => {
  const root = tmpRoot('ctm-trim-standard-');
  try {
    writeTree(root, {
      'index.html': '<html></html>',
      'js/app.js': 'var a = 1;',
      'js/app.js.map': 'map-bytes',
    });
    const boot = snapshotStaticTree(root);
    assert.equal(boot.snapshotPaths.includes('/index.html'), true);
    assert.equal(boot.snapshotPaths.includes('/js/app.js'), true);
    assert.equal(boot.snapshotPaths.includes('/js/app.js.map'), false);
    // Identity still covers every file (the map included), so the disk-identity comparison holds.
    assert.equal(typeof boot.identity, 'string');
    assert.equal(boot.identity.length, 64);
    const served = await boot.resolveAsset('/js/app.js.map');
    assert.equal(served.status, 200);
    assert.equal(served.data.toString(), 'map-bytes');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- the request path is ASYNC ------------------------------------------------------------
//
// CTM's main thread is the event loop, so no synchronous filesystem call may run while serving a
// static asset. A non-retained file is resolved by lib/boot-static-assets.js#resolveAsset through
// fs.promises; get() is a pure memory read.

test('a non-retained request resolves through fs.promises and never reads synchronously', async (t) => {
  const root = tmpRoot('ctm-trim-async-');
  try {
    writeTree(root, { 'js/async-served.js': 'var lazy = "async";\n' });
    const boot = snapshotStaticTree(root, { lazyDynamic: true });
    assert.equal(boot.snapshotPaths.includes('/js/async-served.js'), false);

    // get() is memory-only: nothing retained, no disk touch.
    const statMock = t.mock.method(fs.promises, 'stat');
    const readMock = t.mock.method(fs.promises, 'readFile');
    const syncStatMock = t.mock.method(fs, 'statSync');
    const syncReadMock = t.mock.method(fs, 'readFileSync');
    syncStatMock.mock.mockImplementation(() => { throw new Error('sync stat on the request path'); });
    syncReadMock.mock.mockImplementation(() => { throw new Error('sync read on the request path'); });

    // Positive control: the sync mocks really intercept this module's fs binding, so a zero call
    // count below is evidence and not an inert stub.
    assert.throws(() => fs.readFileSync(__filename), /sync read on the request path/);
    assert.throws(() => fs.statSync(__filename), /sync stat on the request path/);
    syncReadMock.mock.resetCalls();
    syncStatMock.mock.resetCalls();

    assert.equal(boot.get('/js/async-served.js'), null);
    assert.equal(syncStatMock.mock.calls.length, 0, 'get() must not stat');
    assert.equal(syncReadMock.mock.calls.length, 0, 'get() must not read');

    const result = await boot.resolveAsset('/js/async-served.js');
    assert.equal(result.status, 200);
    assert.equal(result.data.toString(), 'var lazy = "async";\n');
    assert.equal(statMock.mock.calls.length, 1, 'one async stat');
    assert.equal(readMock.mock.calls.length, 1, 'one async read');
    assert.equal(syncStatMock.mock.calls.length, 0, 'no synchronous stat');
    assert.equal(syncReadMock.mock.calls.length, 0, 'no synchronous read');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- the HTTP route -------------------------------------------------------------------------

function responseSink() {
  const sink = {
    status: null, headers: null, body: null,
    writeHead(status, headers) { sink.status = status; sink.headers = headers || {}; },
    end(body) { sink.body = (body === undefined || body === null) ? null : Buffer.from(body); },
  };
  return sink;
}

function configureRoute(boot) {
  staticApi.configure({
    setup: { needsSetup: () => false },
    documentReview: { parseDocumentPathname: () => null },
    // The boot snapshot holds no bytes for the path under test.
    resolveStaticAssetBytes: async () => null,
    resolveLazyStaticAsset: (requestAssetPath) => boot.resolveAsset(requestAssetPath),
    pathModule: path,
    mimeTypes: { '.js': 'text/javascript', '.map': 'application/json' },
    resolveStaticResponseHead,
    staticIdentity: 'fixture-lazy-identity',
    staticLiveReload: false,
    bootStaticAsset: () => null,
    crypto,
    desktopTemplateConfig: () => ({}),
  });
}

test('route: a non-retained file is served 200 with the boot Content-Type and ETag', async () => {
  const root = tmpRoot('ctm-trim-route-');
  try {
    writeTree(root, { 'js/lazy-served.js': 'var lazy = "route";\n' });
    const boot = snapshotStaticTree(root, { lazyDynamic: true });
    assert.equal(boot.snapshotPaths.length, 0);
    configureRoute(boot);

    const sink = responseSink();
    await staticApi.handleStaticRequest(
      { headers: {}, method: 'GET' }, sink, new URL('http://localhost/js/lazy-served.js'));

    assert.equal(sink.status, 200);
    assert.equal(sink.headers['Content-Type'], 'text/javascript');
    assert.equal(sink.headers.ETag, '"fixture-lazy-identity"');
    assert.equal(sink.body.toString(), 'var lazy = "route";\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('route: a non-retained file changed after boot is refused 503 restart_required', async () => {
  const root = tmpRoot('ctm-trim-route-change-');
  try {
    writeTree(root, { 'js/lazy-served.js': 'var lazy = "boot";\n' });
    const boot = snapshotStaticTree(root, { lazyDynamic: true });
    configureRoute(boot);
    fs.writeFileSync(path.join(root, 'js/lazy-served.js'), 'var lazy = "installed";\n');

    const sink = responseSink();
    await staticApi.handleStaticRequest(
      { headers: {}, method: 'GET' }, sink, new URL('http://localhost/js/lazy-served.js'));

    assert.equal(sink.status, 503);
    assert.equal(sink.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(sink.body.toString()), { error: 'restart_required' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('route: a path unknown to the snapshot is 404, never 503', async () => {
  const root = tmpRoot('ctm-trim-route-missing-');
  try {
    writeTree(root, { 'js/lazy-served.js': 'var lazy = "route";\n' });
    const boot = snapshotStaticTree(root, { lazyDynamic: true });
    configureRoute(boot);

    const sink = responseSink();
    await staticApi.handleStaticRequest(
      { headers: {}, method: 'GET' }, sink, new URL('http://localhost/js/never-existed.js'));

    assert.equal(sink.status, 404);
    assert.equal(sink.body.toString(), 'Not Found');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('route: a retained file is served from memory and never consults the lazy resolver', async () => {
  const root = tmpRoot('ctm-trim-route-retained-');
  try {
    writeTree(root, { 'js/app.js': 'var retained = "boot";\n' });
    const boot = snapshotStaticTree(root);
    let lazyCalls = 0;
    staticApi.configure({
      setup: { needsSetup: () => false },
      documentReview: { parseDocumentPathname: () => null },
      resolveStaticAssetBytes: async (requestAssetPath) => boot.get(requestAssetPath),
      resolveLazyStaticAsset: (requestAssetPath) => { lazyCalls += 1; return boot.resolveAsset(requestAssetPath); },
      pathModule: path,
      mimeTypes: { '.js': 'text/javascript' },
      resolveStaticResponseHead,
      staticIdentity: 'fixture-retained-identity',
      staticLiveReload: false,
      bootStaticAsset: () => null,
      crypto,
      desktopTemplateConfig: () => ({}),
    });

    const sink = responseSink();
    await staticApi.handleStaticRequest(
      { headers: {}, method: 'GET' }, sink, new URL('http://localhost/js/app.js'));

    assert.equal(sink.status, 200);
    assert.equal(sink.headers.ETag, '"fixture-retained-identity"');
    assert.equal(sink.body.toString(), 'var retained = "boot";\n');
    assert.equal(lazyCalls, 0, 'a retained file never reaches the lazy resolver');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
