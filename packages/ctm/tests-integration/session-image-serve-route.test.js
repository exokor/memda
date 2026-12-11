'use strict';

// The session-scoped image GET that a forwarded conversation thumbnail names.
//
//   GET|HEAD /api/sessions/:id/images/:name
//
// The route is exercised end to end through the REAL dispatch path (lib/api-router.js) behind a bare
// http server, with a temp images/ + session-images/ (no primary, no dev instance, no port 3456).
// Red before the change: no GET/HEAD route was registered for this path at all, so every request
// fell through the router (HTTP 404 from the fall-through shim) — the hub could only answer its own
// placeholder SVG.
//
// Covered: 200 + exact bytes + image/webp + immutable Cache-Control + ETag; HEAD = headers
// only; unlisted-but-present name, listed-but-missing file, `..%2Fx.png` traversal, x.svg,
// x.txt, bad id — all JSON 404/400, never an SVG body; and 50 concurrent listed GETs return
// identical bytes, 50 unlisted return 404, and no fd is leaked.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const sessionImagesApi = require('../lib/api/session-images');
const { dispatchApi } = require('../lib/api-router');

// A real 1x1 PNG (67 bytes) — the bytes must come back byte-identical.
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64'
);
const SESSION_ID = '5e55a59e-5e55-426a-8403-2669ea460ea4';
const SESSION_ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SHA = '735c53aa'.padEnd(64, '1') + ''; // 64 lowercase hex characters (content-addressed name)
const SHA_NAME = `${SHA}.webp`;
const UNLISTED_NAME = `${'b'.repeat(64)}.webp`;

function writeManifest(sessionImagesDir, sessionId, links) {
  const dir = path.join(sessionImagesDir, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '20261105T190054667Z-2b12a36bbd801145.json'), JSON.stringify({
    schema_version: 2,
    session_id: sessionId,
    submitted_at: '20261105T190054667Z',
    links,
  }));
}

/** A temp world: imagesDir (the bytes) + sessionImagesDir (the manifests) + a listening server. */
async function startWorld(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-image-serve-'));
  const imagesDir = path.join(dir, 'images');
  const sessionImagesDir = path.join(dir, 'session-images');
  fs.mkdirSync(imagesDir, { recursive: true });

  // The bytes exist for BOTH names; only SHA_NAME is referenced by the session's manifest.
  fs.writeFileSync(path.join(imagesDir, SHA_NAME), PNG_1X1);
  fs.writeFileSync(path.join(imagesDir, UNLISTED_NAME), PNG_1X1);
  writeManifest(sessionImagesDir, SESSION_ID, [{
    label: '[Image #5]',
    filename: SHA_NAME,
    target: `../../images/${SHA_NAME}`,
    mime_type: 'image/webp',
  }]);

  sessionImagesApi.configure({
    imagesDir,
    sessionImagesDir,
    sessionIdRe: SESSION_ID_RE,
    hasLocalSession: () => true,
    saveImage: async () => ({ filename: SHA_NAME, path: path.join(imagesDir, SHA_NAME) }),
    readRawBody: async () => Buffer.alloc(0),
  });
  sessionImagesApi.register();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    Promise.resolve(dispatchApi(req, res, url)).then((handled) => {
      if (!handled && !res.headersSent) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'router_fall_through' }));
      }
    }).catch((error) => {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'handler_threw', error: String(error && error.message) }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  t.after(() => {
    server.close();
    sessionImagesApi.configure({});
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, imagesDir, sessionImagesDir, base: `http://127.0.0.1:${port}` };
}

function request(base, pathname, { method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${pathname}`, { method, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

const jsonOf = (response) => JSON.parse(response.body.toString('utf8'));

test('a listed name is served byte-identical with immutable caching; HEAD returns headers only', async (t) => {
  const world = await startWorld(t);
  const url = `/api/sessions/${SESSION_ID}/images/${SHA_NAME}`;

  const get = await request(world.base, url);
  assert.equal(get.status, 200);
  assert.equal(Buffer.compare(get.body, PNG_1X1), 0, 'the exact bytes come back');
  assert.equal(get.headers['content-type'], 'image/webp');
  assert.equal(get.headers['content-length'], String(PNG_1X1.length));
  assert.equal(get.headers['cache-control'], 'private, max-age=31536000, immutable');
  assert.equal(get.headers.etag, `"${SHA}"`);
  assert.equal(get.headers['x-content-type-options'], 'nosniff');

  const head = await request(world.base, url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0, 'HEAD carries no body');
  assert.equal(head.headers['content-type'], 'image/webp');
  assert.equal(head.headers['content-length'], String(PNG_1X1.length));
  assert.equal(head.headers['cache-control'], 'private, max-age=31536000, immutable');
  assert.equal(head.headers.etag, `"${SHA}"`);
  assert.equal(head.headers['x-content-type-options'], 'nosniff');
});

test('a non-content-addressed name gets the 1-day cache and no ETag', async (t) => {
  const world = await startWorld(t);
  const name = 'screenshot.png';
  fs.writeFileSync(path.join(world.imagesDir, name), PNG_1X1);
  writeManifest(world.sessionImagesDir, SESSION_ID, [{
    label: '[Image #1]', filename: name, target: `../../images/${name}`, mime_type: 'image/png',
  }]);

  const get = await request(world.base, `/api/sessions/${SESSION_ID}/images/${name}`);
  assert.equal(get.status, 200);
  assert.equal(get.headers['content-type'], 'image/png');
  assert.equal(get.headers['cache-control'], 'private, max-age=86400');
  assert.equal(get.headers.etag, undefined);
});

test('only names the session references, only raster basenames, and never an SVG', async (t) => {
  const world = await startWorld(t);
  const base = `/api/sessions/${SESSION_ID}/images`;

  // A name present in images/ but NOT in this session's manifests: 404, and never the bytes.
  const unlisted = await request(world.base, `${base}/${UNLISTED_NAME}`);
  assert.equal(unlisted.status, 404);
  assert.equal(jsonOf(unlisted).code, 'session_image_not_found');
  assert.equal(unlisted.headers['content-type'], 'application/json');

  // A LISTED name whose file is absent on this machine: 404 session_image_missing.
  const ghost = `${'c'.repeat(64)}.webp`;
  writeManifest(world.sessionImagesDir, SESSION_ID, [
    { label: '[Image #5]', filename: SHA_NAME, target: `../../images/${SHA_NAME}`, mime_type: 'image/webp' },
    { label: '[Image #6]', filename: ghost, target: `../../images/${ghost}`, mime_type: 'image/webp' },
  ]);
  const missing = await request(world.base, `${base}/${ghost}`);
  assert.equal(missing.status, 404);
  assert.equal(jsonOf(missing).code, 'session_image_missing');
  assert.notEqual(missing.headers['content-type'], 'image/svg+xml', 'never the placeholder SVG');

  // Traversal, SVG and a non-image extension are all 404, and none of them is an SVG body.
  for (const raw of ['..%2Fx.png', 'x.svg', 'x.txt', '..%2F..%2Fimages%2F' + SHA_NAME]) {
    const bad = await request(world.base, `${base}/${raw}`);
    assert.equal(bad.status, 404, `${raw} must be refused`);
    assert.equal(jsonOf(bad).code, 'session_image_not_found', raw);
    assert.notEqual(bad.headers['content-type'], 'image/svg+xml', raw);
    assert.equal(bad.body.includes(Buffer.from('<svg')), false, `${raw}: no SVG body`);
  }

  // Bad session id: 400 CTM_SESSION_IMAGE_BAD_REQUEST (never a 5xx, never a filesystem lookup).
  const badId = await request(world.base, '/api/sessions/not-a-session/images/' + SHA_NAME);
  assert.equal(badId.status, 400);
  assert.equal(jsonOf(badId).code, 'CTM_SESSION_IMAGE_BAD_REQUEST');
});

test('50 concurrent listed GETs return identical bytes and 50 unlisted return 404, with no fd leak', async (t) => {
  const world = await startWorld(t);
  const listedUrl = `${world.base}/api/sessions/${SESSION_ID}/images/${SHA_NAME}`;
  const unlistedUrl = `${world.base}/api/sessions/${SESSION_ID}/images/${UNLISTED_NAME}`;

  const fdCount = () => {
    try { return fs.readdirSync('/proc/self/fd').length; }
    catch { return null; } // not Linux: the count assertion is skipped, the byte assertions still run
  };

  const before = fdCount();
  const listed = await Promise.all(Array.from({ length: 50 }, () => request(world.base, `/api/sessions/${SESSION_ID}/images/${SHA_NAME}`)));
  const unlisted = await Promise.all(Array.from({ length: 50 }, () => request(world.base, `/api/sessions/${SESSION_ID}/images/${UNLISTED_NAME}`)));

  for (const response of listed) {
    assert.equal(response.status, 200, 'every listed request is 200');
    assert.equal(Buffer.compare(response.body, PNG_1X1), 0, 'every listed request returns identical bytes');
  }
  for (const response of unlisted) {
    assert.equal(response.status, 404, 'every unlisted request is 404');
    assert.equal(jsonOf(response).code, 'session_image_not_found');
  }

  if (before !== null) {
    // Give the runtime a tick to release the last streams, then compare.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const after = fdCount();
    assert.ok(after <= before + 5, `no fd leak: ${before} -> ${after}`);
  }
});
