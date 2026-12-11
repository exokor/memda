'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  snapshotStaticTree, resolvePublicOverlayRoot, resolveStaticAssetIdentity,
} = require('../lib/boot-static-assets');
const { getDefaultDataDir } = require('../lib/data-dir');

// --- (field report): the user public/ overlay -------------------------------------------
//
// The overlay is a READ-ONLY drop-in directory under the data dir (`<dataDir>/public-overlay`),
// snapshotted at boot exactly like the release tree. A file present in the overlay replaces the
// release public/ file at the same path — no manifest, no merge, and no flag: the directory's
// presence is the switch. `_resolveStaticAssetBytes` (server/parts/11-authorize-ws.js) consults
// this map first, so these are the map properties that serving boundary relies on.

test('public overlay snapshot replaces the release file at the same path and leaves the release tree untouched', () => {
  const releaseRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlay-release-'));
  const overlayRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlay-dropin-'));
  try {
    fs.mkdirSync(path.join(releaseRoot, 'css'));
    fs.writeFileSync(path.join(releaseRoot, 'index.html'), '<!-- release index -->');
    fs.writeFileSync(path.join(releaseRoot, 'css/app.css'), 'release-css');
    fs.mkdirSync(path.join(overlayRoot, 'css'));
    fs.mkdirSync(path.join(overlayRoot, 'js'));
    fs.writeFileSync(path.join(overlayRoot, 'index.html'), '<!-- overlay index -->');
    fs.writeFileSync(path.join(overlayRoot, 'css/app.css'), 'overlay-css');
    fs.writeFileSync(path.join(overlayRoot, 'js/added.js'), '');

    const release = snapshotStaticTree(releaseRoot);
    const overlay = snapshotStaticTree(overlayRoot);

    // A path in BOTH trees serves the overlay bytes, and the release map is unchanged.
    assert.equal(overlay.get('/index.html').toString(), '<!-- overlay index -->');
    assert.equal(release.get('/index.html').toString(), '<!-- release index -->');
    assert.equal(overlay.get('/css/app.css').toString(), 'overlay-css');
    assert.equal(release.get('/css/app.css').toString(), 'release-css');
    // A file the overlay ADDS has no release counterpart and still resolves.
    assert.equal(overlay.get('/js/added.js').toString(), '');
    assert.equal(release.get('/js/added.js'), null);
    // A release-only file is byte-identical to today.
    fs.writeFileSync(path.join(releaseRoot, 'release-only.js'), 'release-only');
    assert.equal(snapshotStaticTree(releaseRoot).get('/release-only.js').toString(), 'release-only');
    assert.deepEqual(release.paths, ['/css/app.css', '/index.html']);
    assert.deepEqual(overlay.paths, ['/css/app.css', '/index.html', '/js/added.js']);
  } finally {
    fs.rmSync(releaseRoot, { recursive: true, force: true });
    fs.rmSync(overlayRoot, { recursive: true, force: true });
  }
});

test('public overlay map refuses traversal paths and never follows a symlink out of its root', () => {
  const overlayRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlay-guard-'));
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlay-outside-'));
  try {
    fs.writeFileSync(path.join(overlayRoot, 'index.html'), '<!-- overlay index -->');
    fs.writeFileSync(path.join(outsideRoot, 'secret.js'), 'outside-secret');
    fs.mkdirSync(path.join(overlayRoot, 'js'));
    fs.writeFileSync(path.join(overlayRoot, 'js/app.js'), 'overlay-app');
    fs.symlinkSync(path.join(outsideRoot, 'secret.js'), path.join(overlayRoot, 'leak.js'));
    fs.symlinkSync(outsideRoot, path.join(overlayRoot, 'escape'));

    const overlay = snapshotStaticTree(overlayRoot);
    // The same guard a release-snapshot lookup uses.
    assert.equal(overlay.get('/../etc/passwd'), null);
    assert.equal(overlay.get('/a/../../b'), null);
    assert.equal(overlay.get('/..%2f..%2fetc/passwd'), null);
    assert.equal(overlay.get('/double//slash'), null);
    assert.equal(overlay.get('/sneaky\0.html'), null);
    assert.equal(overlay.get('index.html'), null);
    // A symlink inside the overlay is skipped, never served or traversed.
    assert.equal(overlay.get('/leak.js'), null);
    assert.equal(overlay.get('/escape/secret.js'), null);
    assert.deepEqual(overlay.paths, ['/index.html', '/js/app.js']);
  } finally {
    fs.rmSync(overlayRoot, { recursive: true, force: true });
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test('an absent overlay root is an empty tree; the release tree keeps its loud ENOENT', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlay-absent-'));
  const missingRoot = path.join(parent, 'public-overlay');
  try {
    const empty = snapshotStaticTree(missingRoot, { optionalRoot: true });
    assert.equal(empty.size, 0);
    assert.deepEqual(empty.paths, []);
    assert.equal(empty.get('/index.html'), null);
    assert.equal(typeof empty.identity, 'string');
    // The release public/ tree keeps the default: a missing directory is a broken checkout.
    assert.throws(() => snapshotStaticTree(missingRoot), { code: 'ENOENT' });
    assert.throws(() => snapshotStaticTree(missingRoot, { optionalRoot: false }), { code: 'ENOENT' });
    // optionalRoot covers only the ROOT's own absence — any other failure stays loud.
    const plainFile = path.join(parent, 'plain-file');
    fs.writeFileSync(plainFile, 'not a directory');
    assert.throws(() => snapshotStaticTree(plainFile, { optionalRoot: true }), { code: 'ENOTDIR' });
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('the overlay root resolves under the data dir, outside the release root', () => {
  const home = '/home/example-user';
  const releaseRoot = path.join(home, '.memda', 'releases', 'release-example-id');
  const overlayRoot = resolvePublicOverlayRoot(getDefaultDataDir(home));
  assert.equal(overlayRoot, path.join(home, '.memda', 'data', 'public-overlay'));
  // `create-memda update` rotates `<install>/releases/<id>`, so an overlay inside it would
  // be lost on upgrade; the data dir is outside that swap by construction.
  assert.equal(overlayRoot.startsWith(releaseRoot + path.sep), false);
  assert.equal(path.relative(releaseRoot, overlayRoot).startsWith('..'), true);
  assert.equal(path.relative(path.join(releaseRoot, 'public'), overlayRoot).startsWith('..'), true);
});

test('the static validator identity covers the overlay, and is the release identity byte-for-byte without one', () => {
  const releaseRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-identity-release-'));
  const overlayRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-identity-overlay-'));
  try {
    fs.mkdirSync(path.join(releaseRoot, 'css'));
    fs.writeFileSync(path.join(releaseRoot, 'css/app.css'), 'release-css');
    fs.mkdirSync(path.join(overlayRoot, 'css'));
    fs.writeFileSync(path.join(overlayRoot, 'css/app.css'), 'overlay-css');

    const releaseIdentity = snapshotStaticTree(releaseRoot).identity;
    const overlay = snapshotStaticTree(overlayRoot);
    const emptyOverlay = snapshotStaticTree(path.join(releaseRoot, 'no-overlay-here'), { optionalRoot: true });
    assert.equal(emptyOverlay.size, 0);

    // NO overlay: the release identity VERBATIM. This is the property that keeps an existing
    // client's ETag / ?v= token valid — a user without an overlay sees exactly today's bytes.
    assert.equal(resolveStaticAssetIdentity(releaseIdentity, emptyOverlay), releaseIdentity);
    assert.equal(resolveStaticAssetIdentity(releaseIdentity, null), releaseIdentity);
    assert.equal(resolveStaticAssetIdentity(releaseIdentity, undefined), releaseIdentity);

    // ANY overlay file: a digest over both tree identities — deterministic, and never the release
    // identity, so every validator derived from it (ETag, the immutable `?v=` token, the gzip
    // validator, the templated ASSET_EPOCH) moves when the overlay is present.
    const combined = resolveStaticAssetIdentity(releaseIdentity, overlay);
    assert.match(combined, /^[0-9a-f]{64}$/);
    assert.notEqual(combined, releaseIdentity);
    assert.equal(resolveStaticAssetIdentity(releaseIdentity, overlay), combined);

    // Both inputs are covered: an overlay edit and a release edit each move the identity.
    fs.writeFileSync(path.join(overlayRoot, 'css/app.css'), 'overlay-css-v2');
    assert.notEqual(resolveStaticAssetIdentity(releaseIdentity, snapshotStaticTree(overlayRoot)), combined);
    fs.writeFileSync(path.join(releaseRoot, 'css/app.css'), 'release-css-v2');
    const releaseV2 = snapshotStaticTree(releaseRoot).identity;
    assert.notEqual(releaseV2, releaseIdentity);
    assert.notEqual(resolveStaticAssetIdentity(releaseV2, overlay), combined);
    // Removing the overlay again lands back on the release identity exactly.
    assert.equal(resolveStaticAssetIdentity(releaseV2, emptyOverlay), releaseV2);
  } finally {
    fs.rmSync(releaseRoot, { recursive: true, force: true });
    fs.rmSync(overlayRoot, { recursive: true, force: true });
  }
});

test('boot static snapshot keeps bytes and identity stable after disk changes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-static-'));
  try {
    fs.mkdirSync(path.join(root, 'js'));
    fs.writeFileSync(path.join(root, 'index.html'), '<script src="/js/app.js"></script>');
    fs.writeFileSync(path.join(root, 'js', 'app.js'), 'window.build = "boot";');

    const boot = snapshotStaticTree(root);
    const identity = boot.identity;
    fs.writeFileSync(path.join(root, 'js', 'app.js'), 'window.build = "installed";');

    assert.equal(boot.get('/js/app.js').toString(), 'window.build = "boot";');
    assert.equal(boot.identity, identity);
    assert.equal(boot.get('/missing.js'), null);
    assert.equal(boot.get('/../index.html'), null);
    assert.deepEqual(boot.paths, ['/index.html', '/js/app.js']);

    const restarted = snapshotStaticTree(root);
    assert.equal(restarted.get('/js/app.js').toString(), 'window.build = "installed";');
    assert.notEqual(restarted.identity, identity);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const http = require('node:http');
const { createHash } = require('node:crypto');
const { gunzipSync } = require('node:zlib');
const { encodeClassicEntry, classicMemberHeader } = require('../lib/classic-script-asset');
const { createClassicStaticCapture } = require('../lib/classic-static-capture');
const staticApi = require('../lib/api/static');
const { resolveStaticResponseHead } = require('../lib/static-asset-etag');
const { resolveStaticBytesSource } = require('../lib/static-live-reload');

function writeClassicTree(root, build = 'boot') {
  const entry = 'fixture/public/js/native-classic.js';
  const entryUrl = '/js/native-classic.js';
  const source = Buffer.from(`var nativeClassic = "${build}";\n` + '// padding\n'.repeat(150));
  const sha256 = createHash('sha256').update(source).digest('hex');
  const member = {
    file: 'fixture/public/js/native-classic/parts/01.js', url: '/js/native-classic/parts/01.js',
    mode: '100644', sha256, payloadBytes: source.length, originalRange: [0, source.length], headerLines: 2,
  };
  const descriptor = { version: 3, kind: 'browser-classic', entry, entryUrl, sourceSha256: sha256, members: [member] };
  fs.mkdirSync(path.join(root, 'js/native-classic/parts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'js/native-classic.js'), encodeClassicEntry(descriptor));
  fs.writeFileSync(path.join(root, 'js/native-classic/parts/01.js'), Buffer.concat([
    Buffer.from(classicMemberHeader({ entry, sourceSha256: sha256, index: 1 })), source,
  ]));
  fs.chmodSync(path.join(root, entryUrl), 0o644);
  fs.chmodSync(path.join(root, member.url), 0o644);
  return { entryUrl, member, source };
}

// Model the legacy callback's fallback with its real pure source selector. This
// is not the server callback: the production boundary under test is the injected
// createClassicStaticCapture, which must never use these fallback bytes as current.
function legacyStaticReader(root, boot, { liveReload = true, bootTimeMs = Number.MAX_SAFE_INTEGER } = {}) {
  return async requestPath => {
    const bootEntry = boot.get(requestPath);
    if (!liveReload) return bootEntry;
    const absolute = path.join(root, requestPath);
    let diskStat = null;
    try { diskStat = await fs.promises.stat(absolute); } catch { /* absent: boot fallback */ }
    const decision = resolveStaticBytesSource({ isPrimaryRole: false, bootEntry, diskStat, flag: true, bootTimeMs });
    if (decision.source !== 'disk') return bootEntry;
    try { return await fs.promises.readFile(absolute); } catch { return bootEntry; }
  };
}

function configureCapturedStatic(root, boot, { liveReload = true, read = legacyStaticReader(root, boot, { liveReload }) } = {}) {
  const classicStaticCapture = createClassicStaticCapture({ publicRoot: root, boot, liveReload });
  staticApi.configure({
    setup: { needsSetup: () => false }, documentReview: { parseDocumentPathname: () => null },
    resolveStaticAssetBytes: read, bootStaticAsset: url => boot.get(url), classicStaticCapture,
    staticLiveReload: liveReload, staticIdentity: boot.identity,
    pathModule: path, mimeTypes: { '.js': 'text/javascript', '.css': 'text/css' }, resolveStaticResponseHead,
  });
  return async (pathname, headers = {}) => {
    const response = {
      status: null, headers: null, body: null,
      writeHead(status, values) { this.status = status; this.headers = values; },
      end(bytes) { this.body = bytes == null ? Buffer.alloc(0) : Buffer.from(bytes); },
    };
    await staticApi.handleStaticRequest({ method: 'GET', headers }, response, new URL(pathname, 'http://fixture.invalid'));
    return response;
  };
}

test('classic immutable boot assembly survives disk replacement, deletion and borrowed snapshot mutation', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-classic-boot-'));
  try {
    const fixture = writeClassicTree(root);
    const boot = snapshotStaticTree(root);
    await boot.classicReady;
    const borrowed = boot.get(fixture.member.url);
    borrowed.fill(0);
    (await boot.getClassic(fixture.member.url)).fill(0);
    fs.writeFileSync(path.join(root, 'js/native-classic.js'), 'throw new Error("new disk");');
    fs.unlinkSync(path.join(root, fixture.member.url));
    let diskReads = 0;
    const forbidden = () => { diskReads++; throw new Error('disk is forbidden'); };
    t.mock.method(fs.promises, 'lstat', forbidden);
    t.mock.method(fs.promises, 'open', forbidden);
    t.mock.method(fs, 'lstatSync', forbidden);
    t.mock.method(fs, 'openSync', forbidden);
    const resolver = createClassicStaticCapture({ publicRoot: root, boot, liveReload: false });
    const result = await resolver.resolve(fixture.entryUrl, boot.get(fixture.entryUrl));
    assert.deepEqual(result.data, fixture.source);
    assert.deepEqual(result.bootEntry, fixture.source);
    assert.equal(diskReads, 0);
    result.data.fill(0);
    assert.deepEqual((await resolver.resolve(fixture.entryUrl, boot.get(fixture.entryUrl))).data, fixture.source);
    const flagOff = configureCapturedStatic(root, boot, { liveReload: false });
    const response = await flagOff(fixture.entryUrl);
    assert.deepEqual(response.body, fixture.source);
    assert.equal(response.headers.ETag, `"${boot.identity}"`);
    assert.equal(diskReads, 0, 'primary and flag-off use checked immutable buffers only');
  } finally {
    t.mock.restoreAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function nativeStaticRequest(port, pathname, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port, path: pathname, method, headers }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    request.on('error', reject);
    request.end();
  });
}

test('classic native HTTP retains HEAD/304, guard-before-read, and observable assembly failure semantics', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-classic-http-'));
  let server;
  try {
    const fixture = writeClassicTree(root);
    const boot = snapshotStaticTree(root);
    await boot.classicReady;
    let blocked = false;
    let reads = 0;
    staticApi.configure({
      setup: { needsSetup: () => false }, documentReview: { parseDocumentPathname: () => null },
      guardDesktopEntry: (_req, res) => {
        if (!blocked) return false;
        res.writeHead(401); res.end('guarded'); return true;
      },
      resolveStaticAssetBytes: async url => { reads++; return boot.get(url); },
      bootStaticAsset: url => boot.get(url),
      classicStaticCapture: createClassicStaticCapture({ publicRoot: root, boot, liveReload: false }),
      staticIdentity: boot.identity, pathModule: path, mimeTypes: { '.js': 'text/javascript' }, resolveStaticResponseHead,
    });
    const failures = [];
    server = http.createServer((req, res) => {
      staticApi.handleStaticRequest(req, res, new URL(req.url, 'http://fixture.invalid')).catch(error => {
        failures.push(error.code);
        res.writeHead(500); res.end('assembly refused');
      });
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const port = server.address().port;
    const get = await nativeStaticRequest(port, fixture.entryUrl);
    assert.equal(get.status, 200);
    assert.deepEqual(get.body, fixture.source);
    const head = await nativeStaticRequest(port, fixture.entryUrl, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.etag, get.headers.etag);
    assert.equal(head.body.length, 0);
    const conditional = await nativeStaticRequest(port, fixture.entryUrl, { headers: { 'if-none-match': get.headers.etag } });
    assert.equal(conditional.status, 304);
    assert.equal(conditional.body.length, 0);
    const gzip = await nativeStaticRequest(port, fixture.entryUrl, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(gzip.status, 200);
    assert.equal(gzip.headers['content-encoding'], 'gzip');
    assert.deepEqual(gunzipSync(gzip.body), get.body);
    assert.equal(gzip.headers.etag, get.headers.etag.replace(/"$/, '-gz"'));
    const gzipHead = await nativeStaticRequest(port, fixture.entryUrl, { method: 'HEAD', headers: { 'accept-encoding': 'gzip' } });
    assert.equal(gzipHead.headers.etag, gzip.headers.etag);
    assert.equal(gzipHead.body.length, 0);
    const gzipConditional = await nativeStaticRequest(port, fixture.entryUrl, {
      headers: { 'accept-encoding': 'gzip', 'if-none-match': gzip.headers.etag },
    });
    assert.equal(gzipConditional.status, 304);
    assert.equal(gzipConditional.body.length, 0);
    blocked = true;
    const before = reads;
    assert.equal((await nativeStaticRequest(port, fixture.entryUrl)).status, 401);
    assert.equal(reads, before);
    blocked = false;
    const changed = writeClassicTree(root, 'next');
    const oldTime = new Date('2001-01-01T00:00:00Z');
    for (const url of [changed.entryUrl, changed.member.url]) fs.utimesSync(path.join(root, url), oldTime, oldTime);
    const legacyRead = legacyStaticReader(root, boot);
    assert.deepEqual(await legacyRead(changed.entryUrl), boot.get(changed.entryUrl), 'legacy selection hides the current descriptor');
    staticApi.configure({
      setup: { needsSetup: () => false }, documentReview: { parseDocumentPathname: () => null },
      resolveStaticAssetBytes: legacyRead, bootStaticAsset: url => boot.get(url),
      classicStaticCapture: createClassicStaticCapture({ publicRoot: root, boot, liveReload: true }),
      staticLiveReload: true, staticIdentity: boot.identity,
      pathModule: path, mimeTypes: { '.js': 'text/javascript' }, resolveStaticResponseHead,
    });
    const dev = await nativeStaticRequest(port, fixture.entryUrl, { headers: { 'if-none-match': get.headers.etag } });
    assert.equal(dev.status, 200);
    assert.deepEqual(dev.body, changed.source);
    assert.notEqual(dev.headers.etag, get.headers.etag);
    const devGzip = await nativeStaticRequest(port, fixture.entryUrl, { headers: { 'accept-encoding': 'gzip' } });
    assert.deepEqual(gunzipSync(devGzip.body), changed.source);
    assert.equal(devGzip.headers.etag, dev.headers.etag.replace(/"$/, '-gz"'));
    fs.unlinkSync(path.join(root, fixture.member.url));
    assert.deepEqual(await legacyRead(fixture.member.url), boot.get(fixture.member.url), 'legacy missing-member selection returns boot bytes');
    const refused = await nativeStaticRequest(port, fixture.entryUrl);
    assert.equal(refused.status, 500);
    assert.equal(refused.body.toString(), 'assembly refused');
    assert.equal(failures.length, 1);
    assert.match(failures[0], /^BC-/);
  } finally {
    if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('classic boot capture excludes symlink members and refuses the missing immutable counterpart', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-classic-symlink-'));
  try {
    const fixture = writeClassicTree(root);
    const memberPath = path.join(root, fixture.member.url);
    const targetPath = path.join(root, 'target.js');
    fs.renameSync(memberPath, targetPath);
    fs.symlinkSync(targetPath, memberPath);
    const boot = snapshotStaticTree(root);
    await assert.rejects(boot.classicReady, error => error.code === 'BC-MISSING');
    assert.equal(boot.get(fixture.member.url), null);
    const resolver = createClassicStaticCapture({ publicRoot: root, boot, liveReload: false });
    await assert.rejects(resolver.resolve(fixture.entryUrl, boot.get(fixture.entryUrl)), error => error.code === 'BC-MISSING');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('typed dev members cannot inherit missing, unreadable or stale same-mtime boot bytes', async t => {
  for (const failure of ['missing', 'unreadable', 'same-mtime', 'older-mtime']) {
    await t.test(failure, async subtest => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-classic-current-'));
      try {
        const fixture = writeClassicTree(root);
        const memberPath = path.join(root, fixture.member.url);
        const oldTime = new Date('2001-01-01T00:00:00Z');
        fs.utimesSync(memberPath, oldTime, oldTime);
        const boot = snapshotStaticTree(root);
        await boot.classicReady;
        const read = legacyStaticReader(root, boot);
        const request = configureCapturedStatic(root, boot, { read });
        assert.deepEqual((await request(fixture.entryUrl)).body, fixture.source);
        if (failure === 'missing') fs.unlinkSync(memberPath);
        if (failure === 'unreadable') {
          // Deterministic EACCES at the actual production open boundary; chmod
          // alone does not make a file unreadable to a privileged test process.
          const open = fs.promises.open.bind(fs.promises);
          subtest.mock.method(fs.promises, 'open', async (file, ...args) => {
            if (file === memberPath) throw Object.assign(new Error('fixture denies member read'), { code: 'EACCES' });
            return open(file, ...args);
          });
        }
        if (failure.endsWith('mtime')) {
          const original = fs.readFileSync(memberPath);
          const changed = Buffer.from(original.toString().replace('"boot"', '"evil"'));
          assert.equal(changed.length, original.length);
          fs.writeFileSync(memberPath, changed);
          const mtime = failure === 'same-mtime' ? oldTime : new Date('2000-01-01T00:00:00Z');
          fs.utimesSync(memberPath, mtime, mtime);
          assert.equal(fs.statSync(memberPath).mtimeMs, mtime.getTime());
        }
        assert.deepEqual(await read(fixture.member.url), boot.get(fixture.member.url), 'legacy callback conceals the invalid current member');
        const expected = { missing: 'BC-MISSING', unreadable: 'BC-READ', 'same-mtime': 'BC-HASH', 'older-mtime': 'BC-HASH' };
        await assert.rejects(request(fixture.entryUrl, { 'if-none-match': `"${boot.identity}"` }), error => error.code === expected[failure]);
      } finally {
        subtest.mock.restoreAll();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

test('known typed dev descriptors are checked before legacy boot, ordinary or 404 selection can bypass assembly', async t => {
  const cases = [
    { name: 'missing-hidden-by-boot', mutation: 'missing', selected: 'boot', code: 'BC-MISSING' },
    { name: 'missing-selected-as-404', mutation: 'missing', selected: 'null', code: 'BC-MISSING' },
    { name: 'ordinary-hidden-by-boot', mutation: 'ordinary', selected: 'boot', code: 'BC-DESCRIPTOR' },
    { name: 'ordinary-selected-from-disk', mutation: 'ordinary', selected: 'disk', code: 'BC-DESCRIPTOR' },
    { name: 'malformed-hidden-by-boot', mutation: 'malformed', selected: 'boot', code: 'BC-DESCRIPTOR' },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-classic-entry-'));
      try {
        const fixture = writeClassicTree(root);
        const boot = snapshotStaticTree(root);
        await boot.classicReady;
        const entryPath = path.join(root, fixture.entryUrl);
        if (scenario.mutation === 'missing') fs.unlinkSync(entryPath);
        if (scenario.mutation === 'ordinary') fs.writeFileSync(entryPath, 'var replacedByOrdinary = true;\n');
        if (scenario.mutation === 'malformed') fs.writeFileSync(entryPath, '// @split-classic-entry v3 broken\n');
        const read = scenario.selected === 'null' ? async () => null
          : legacyStaticReader(root, boot, { bootTimeMs: scenario.selected === 'disk' ? 0 : Number.MAX_SAFE_INTEGER });
        const selected = await read(fixture.entryUrl);
        if (scenario.selected === 'boot') assert.deepEqual(selected, boot.get(fixture.entryUrl));
        if (scenario.selected === 'null') assert.equal(selected, null);
        if (scenario.selected === 'disk') assert.equal(selected.toString(), 'var replacedByOrdinary = true;\n');
        const request = configureCapturedStatic(root, boot, { read });
        await assert.rejects(request(fixture.entryUrl), error => error.code === scenario.code);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

test('typed dev capture rejects actual executable files and symlink entry, member or directory components', async t => {
  for (const target of ['entry-mode', 'member-mode', 'entry-symlink', 'member-symlink', 'directory-symlink']) {
    await t.test(target, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-classic-physical-'));
      try {
        const fixture = writeClassicTree(root);
        const boot = snapshotStaticTree(root);
        await boot.classicReady;
        const file = path.join(root, target.startsWith('entry') ? fixture.entryUrl : fixture.member.url);
        if (target.endsWith('mode')) fs.chmodSync(file, 0o755);
        else {
          const link = target === 'directory-symlink' ? path.dirname(file) : file;
          const real = `${link}.real`;
          fs.renameSync(link, real);
          fs.symlinkSync(real, link);
        }
        const request = configureCapturedStatic(root, boot);
        await assert.rejects(request(fixture.entryUrl), error => error.code === (target.endsWith('mode') ? 'BC-MODE' : 'BC-PATH'));
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

test('typed capture preserves Git100644 mode across ordinary checkout permission masks', async t => {
  for (const permissions of [0o644, 0o664, 0o600]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-classic-git-mode-'));
    try {
      const fixture = writeClassicTree(root);
      for (const url of [fixture.entryUrl, fixture.member.url]) fs.chmodSync(path.join(root, url), permissions);
      const boot = snapshotStaticTree(root);
      await boot.classicReady;
      assert.equal(boot.getClassicMetadata(fixture.member.url).mode, '100644');
      assert.equal(boot.getClassicMetadata(fixture.member.url).permissions, permissions);
      for (const liveReload of [false, true]) {
        const capture = createClassicStaticCapture({ publicRoot: root, boot, liveReload });
        assert.deepEqual((await capture.resolve(fixture.entryUrl, boot.get(fixture.entryUrl))).data, fixture.source);
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test('checked boot mode evidence refuses executable typed entry/member without changing ordinary bytes or identity', async t => {
  for (const target of ['entry', 'member']) {
    await t.test(target, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-classic-boot-mode-'));
      try {
        const fixture = writeClassicTree(root);
        const valid = snapshotStaticTree(root);
        await valid.classicReady;
        const url = target === 'entry' ? fixture.entryUrl : fixture.member.url;
        fs.chmodSync(path.join(root, url), 0o755);
        const invalid = snapshotStaticTree(root);
        await assert.rejects(invalid.classicReady, error => error.code === 'BC-MODE');
        assert.equal(invalid.classicIdentity, null, 'failed custody has no valid classic cohort identity');
        assert.deepEqual(invalid.get(url), valid.get(url), 'ordinary capture still owns the same bytes');
        assert.equal(invalid.identity, valid.identity, 'ordinary tree identity keeps its original byte-only meaning');
        assert.notEqual(invalid.classicIdentity, valid.classicIdentity);
        assert.equal(invalid.getClassicMetadata(url).mode, '100755');
        assert.ok(Object.isFrozen(invalid.getClassicMetadata(url)));
        assert.equal(invalid.getClassicMetadata(url).checkedComponents, false);
        assert.equal(invalid.getClassicMetadata(url).sha256, null, 'failed custody does not claim checked bytes');
        await assert.rejects(invalid.getClassic(url), error => error.code === 'BC-MODE');
        const primary = createClassicStaticCapture({ publicRoot: root, boot: invalid, liveReload: false });
        await assert.rejects(primary.resolve(fixture.entryUrl, invalid.get(fixture.entryUrl)), error => error.code === 'BC-MODE');
        // Fix current mode: an invalid boot counterpart must still refuse, rather
        // than obtaining physical proof from the descriptor's declared mode.
        fs.chmodSync(path.join(root, url), 0o644);
        const request = configureCapturedStatic(root, invalid);
        await assert.rejects(request(fixture.entryUrl), error => error.code === 'BC-MODE');
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

test('ordinary dev fallback, executable bytes and symlink behavior remain legacy physical responses', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ordinary-control-'));
  try {
    const url = '/ordinary.js';
    const file = path.join(root, url);
    const initial = Buffer.from('var ordinary = "boot";\n');
    fs.writeFileSync(file, initial, { mode: 0o755 });
    fs.chmodSync(file, 0o755);
    const boot = snapshotStaticTree(root);
    await boot.classicReady;
    const read = legacyStaticReader(root, boot);
    const request = configureCapturedStatic(root, boot, { read });
    const baseline = await request(url);
    assert.deepEqual(baseline.body, initial);
    assert.equal(baseline.headers.ETag, `"${boot.identity}"`);
    fs.writeFileSync(file, 'var ordinary = "edit";\n');
    assert.deepEqual((await request(url)).body, initial, 'legacy non-newer selection remains boot');
    fs.unlinkSync(file);
    assert.deepEqual((await request(url)).body, initial, 'legacy missing selection remains boot');
    assert.equal((await request('/missing.js')).status, 404);
    fs.writeFileSync(file, 'var ordinary = "disk";\n');
    const newerRead = legacyStaticReader(root, boot, { bootTimeMs: 0 });
    const newer = configureCapturedStatic(root, boot, { read: newerRead });
    const changed = await newer(url);
    assert.equal(changed.body.toString(), 'var ordinary = "disk";\n');
    assert.notEqual(changed.headers.ETag, baseline.headers.ETag);
    const readFile = fs.promises.readFile.bind(fs.promises);
    const denied = t.mock.method(fs.promises, 'readFile', async (name, ...args) => {
      if (name === file) throw Object.assign(new Error('legacy read denied'), { code: 'EACCES' });
      return readFile(name, ...args);
    });
    assert.deepEqual((await newer(url)).body, initial, 'legacy read failure still falls back to boot');
    denied.mock.restore();
    const target = path.join(root, 'ordinary-target.js');
    fs.renameSync(file, target);
    fs.symlinkSync(target, file);
    assert.equal((await newer(url)).body.toString(), 'var ordinary = "disk";\n', 'ordinary resolver keeps its legacy symlink semantics');
  } finally {
    t.mock.restoreAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ordinary-to-typed and new dev URLs use current checked descriptors even when legacy selection hides them', async t => {
  for (const hadOrdinaryBoot of [true, false]) {
    await t.test(hadOrdinaryBoot ? 'unsplit boot counterpart' : 'missing boot counterpart', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-new-classic-'));
      try {
        const fixture = writeClassicTree(root);
        if (hadOrdinaryBoot) fs.writeFileSync(path.join(root, fixture.entryUrl), fixture.source);
        else fs.unlinkSync(path.join(root, fixture.entryUrl));
        const boot = snapshotStaticTree(root);
        await boot.classicReady;
        const current = writeClassicTree(root, 'next');
        const oldTime = new Date('2001-01-01T00:00:00Z');
        fs.utimesSync(path.join(root, current.entryUrl), oldTime, oldTime);
        const read = legacyStaticReader(root, boot);
        assert.deepEqual(await read(current.entryUrl), hadOrdinaryBoot ? fixture.source : null);
        const capture = createClassicStaticCapture({ publicRoot: root, boot, liveReload: true });
        const result = await capture.resolve(current.entryUrl, await read(current.entryUrl));
        assert.equal(result.role, 'served-classic-program');
        assert.deepEqual(result.data, current.source);
        assert.deepEqual(result.bootEntry, hadOrdinaryBoot ? fixture.source : null);
        result.data.fill(0);
        assert.deepEqual((await capture.resolve(current.entryUrl, await read(current.entryUrl))).data, current.source);
        fs.unlinkSync(path.join(root, current.entryUrl));
        await assert.rejects(capture.resolve(current.entryUrl, await read(current.entryUrl)), error => error.code === 'BC-MISSING');
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

test('typed production capture requires checked boot custody rather than legacy byte-only boot callbacks', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-classic-checked-boot-'));
  try {
    const fixture = writeClassicTree(root);
    const boot = snapshotStaticTree(root);
    await boot.classicReady;
    const byteOnlyBoot = { identity: boot.identity, get: url => boot.get(url), classicPaths: boot.classicPaths };
    for (const liveReload of [false, true]) {
      const capture = createClassicStaticCapture({ publicRoot: root, boot: byteOnlyBoot, liveReload });
      await assert.rejects(capture.resolve(fixture.entryUrl, boot.get(fixture.entryUrl)), error => error.code === 'BC-MISSING');
      const ordinary = Buffer.from('var ordinary = true;');
      assert.deepEqual((await capture.resolve('/unrelated.js', ordinary)).data, ordinary);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('classic bootstrap starts before requests, checks only the typed cohort sequentially, and publishes a causal readiness barrier', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-classic-ready-'));
  let release;
  let boot;
  const gate = new Promise(resolve => { release = resolve; });
  try {
    const fixture = writeClassicTree(root);
    const unrelated = path.join(root, 'ordinary-executable.js');
    fs.writeFileSync(unrelated, 'var untouchedOrdinary = true;');
    fs.chmodSync(unrelated, 0o755);
    const lstat = fs.promises.lstat.bind(fs.promises);
    let pathReads = 0;
    t.mock.method(fs.promises, 'lstat', async (...args) => {
      pathReads++;
      if (pathReads === 1) await gate;
      return lstat(...args);
    });
    const open = fs.promises.open.bind(fs.promises);
    const opened = [];
    let active = 0;
    let maximumActive = 0;
    t.mock.method(fs.promises, 'open', async (file, ...args) => {
      const handle = await open(file, ...args);
      opened.push(file);
      maximumActive = Math.max(maximumActive, ++active);
      return {
        stat: () => handle.stat(), readFile: () => handle.readFile(),
        async close() { try { await handle.close(); } finally { active--; } },
      };
    });
    boot = snapshotStaticTree(root);
    assert.equal(pathReads, 1, 'the first async physical check starts inside snapshot construction, before any request');
    assert.equal(boot.classicIdentity, null, 'pending checks cannot grant a valid classic identity');
    assert.equal(typeof boot.identity, 'string');
    assert.ok(Buffer.isBuffer(boot.get(fixture.entryUrl)), 'ordinary snapshot access remains synchronous before readiness');
    const ready = boot.classicReady;
    const events = [];
    ready.then(() => events.push('ready'), () => events.push('failed'));
    const capture = createClassicStaticCapture({ publicRoot: root, boot, liveReload: false });
    const pending = capture.resolve(fixture.entryUrl, boot.get(fixture.entryUrl)).then(result => {
      events.push('response');
      return result;
    });
    // Observe rejection without replacing the request promise under assertion.
    let pendingFailure;
    pending.catch(error => { pendingFailure = error; });
    assert.equal(pathReads, 1, 'a pending primary request cannot start a second boot capture');
    release();
    assert.equal(await ready, boot.classicIdentity);
    assert.deepEqual((await pending).data, fixture.source);
    assert.deepEqual(events, ['ready', 'response']);
    assert.equal(pendingFailure, undefined);
    assert.equal(boot.classicReady, ready);
    assert.equal(maximumActive, 1);
    assert.equal(active, 0);
    assert.deepEqual(opened, [path.join(root, fixture.entryUrl), path.join(root, fixture.member.url)]);
    assert.equal(boot.getClassicMetadata('/ordinary-executable.js'), null, 'ordinary files receive no invented typed mode evidence');
    const owned = await boot.getClassic(fixture.member.url);
    owned.fill(0);
    fs.unlinkSync(path.join(root, fixture.member.url));
    const readsAtReady = pathReads;
    assert.deepEqual((await capture.resolve(fixture.entryUrl, boot.get(fixture.entryUrl))).data, fixture.source);
    assert.equal(pathReads, readsAtReady, 'ready primary reads cannot initiate or retry filesystem checks');
  } finally {
    release();
    if (boot) await boot.classicReady.catch(error => assert.match(error.code, /^BC-/));
    t.mock.restoreAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bootstrap rejects a generation changed before readiness and permanently caches that failure without primary retries', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-classic-ready-fail-'));
  let release;
  let entered;
  let boot;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  try {
    const fixture = writeClassicTree(root);
    const entryPath = path.join(root, fixture.entryUrl);
    const open = fs.promises.open.bind(fs.promises);
    let opens = 0;
    t.mock.method(fs.promises, 'open', async (file, ...args) => {
      opens++;
      const handle = await open(file, ...args);
      if (file === entryPath) { entered(); await gate; }
      return handle;
    });
    boot = snapshotStaticTree(root);
    const ready = boot.classicReady;
    await started;
    assert.equal(opens, 1, 'bootstrap I/O has already started without a request');
    const capture = createClassicStaticCapture({ publicRoot: root, boot, liveReload: false });
    let failure;
    const readinessRefused = assert.rejects(ready, error => {
      failure = error;
      return error.code === 'BC-CAPTURE';
    });
    let requestFailure;
    const requestRefused = assert.rejects(capture.resolve(fixture.entryUrl, boot.get(fixture.entryUrl)), error => {
      requestFailure = error;
      return error.code === 'BC-CAPTURE';
    });
    writeClassicTree(root, 'next');
    release();
    await readinessRefused;
    await requestRefused;
    assert.equal(requestFailure, failure, 'request observes the original cached readiness failure');
    assert.equal(boot.classicReady, ready);
    assert.equal(boot.classicIdentity, null, 'failed physical custody never publishes a valid cohort identity');
    assert.equal(opens, 1);
    writeClassicTree(root, 'boot');
    await assert.rejects(boot.getClassic(fixture.entryUrl), error => error === failure);
    await assert.rejects(capture.resolve(fixture.entryUrl, boot.get(fixture.entryUrl)), error => error === failure);
    assert.equal(opens, 1, 'repairing disk cannot retry a failed immutable bootstrap');
    assert.ok(Buffer.isBuffer(boot.get(fixture.entryUrl)), 'ordinary immutable bytes remain available');
    const ordinary = Buffer.from('body { color: black; }');
    assert.deepEqual((await capture.resolve('/ordinary.css', ordinary)).data, ordinary, 'ordinary serving does not await failed typed readiness');
  } finally {
    release();
    if (boot) await boot.classicReady.catch(error => assert.match(error.code, /^BC-/));
    t.mock.restoreAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
