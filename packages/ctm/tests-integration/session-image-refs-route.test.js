'use strict';

// @test-inputs: ../api-prompts.js ../lib/remote-session-forward.js ../lib/auth-rules.js ../lib/api/session-images.js ../lib/media-store.js ../lib/queue-remote-guard.js ../lib/auth-rules/

// Image-ref recording is session-scoped in its PATH — that path id is what the forward step keys on — so the
// handler refuses a body that names a DIFFERENT session (400
// CTM_SESSION_IMAGE_REF_SESSION_MISMATCH) instead of recording the references against the wrong one.
//
// Hermetic: the refusal is decided before the handler crosses into the DB owner, so this file never
// opens a database and never binds a port. The forwarding half lives in
// tests-integration/remote-session-forward.test.js, and the auth row in tests/auth-rules.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const api = require('../api-prompts');
const { getHttpAuthRule } = require('../lib/auth-rules');
const forward = require('../lib/remote-session-forward');

function call(pathname, { method = 'GET', body = null, headers = {} } = {}) {
  return new Promise((resolve) => {
    const raw = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = Readable.from(raw ? [raw] : []);
    req.method = method;
    req.headers = headers;
    const responseHeaders = {};
    const res = {
      status: 0,
      setHeader(name, value) { responseHeaders[name] = value; },
      writeHead(status, nextHeaders) { this.status = status; Object.assign(responseHeaders, nextHeaders || {}); },
      end(value) { resolve({ status: this.status, headers: responseHeaders, body: value ? JSON.parse(String(value)) : null }); },
    };
    api.handlePromptApi(req, res, new URL('http://ctm.test' + pathname));
  });
}

test('a body sessionId that differs from the path id is refused 400 CTM_SESSION_IMAGE_REF_SESSION_MISMATCH', async () => {
  const response = await call('/api/sessions/path-session/image-refs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { sessionId: 'other-session', images: [{ attachmentId: 'att-1', label: '[Image #2]' }] },
  });
  assert.equal(response.status, 400);
  assert.equal(response.body.ok, false);
  assert.equal(response.body.error, 'Session id in body does not match the route');
  assert.equal(response.body.code, 'CTM_SESSION_IMAGE_REF_SESSION_MISMATCH');
});

test('the snake_case body id is checked the same way', async () => {
  const response = await call('/api/sessions/path-session/image-refs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { session_id: 'other-session', images: [] },
  });
  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'CTM_SESSION_IMAGE_REF_SESSION_MISMATCH');
});

test('the route is session-scoped, peerControl and forwardable; the singular path is gone', () => {
  // The path is the routing key the forward uses, so it must be a member of the closed forwarded set.
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/sessions/ctm-1/image-refs'), true);
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/session/ctm-1/image-refs'), false);
  // …and its auth row is the image-draft class: respond + no step-up + the peer flag.
  const rule = getHttpAuthRule('POST', '/api/sessions/ctm-1/image-refs');
  assert.equal(rule.scope, 'respond');
  assert.equal(rule.mutation, true);
  assert.equal(rule.stepUp, 'never');
  assert.equal(rule.peerControl, true);
  // The removed singular path no longer resolves to that tuple (it falls to the /api/session/* catch-all).
  const legacy = getHttpAuthRule('POST', '/api/session/image-refs');
  assert.equal(!!legacy.peerControl, false);
  assert.equal(legacy.scope, 'admin');
});

// =============================================================================================
// The session image STORE route's LOCAL handler. Hermetic: a REAL media store on a temp data dir
// (no db.js, no server.js, no port bind) and a fake req/res pair, so the handler's ORDER is what
// these tests observe.
// =============================================================================================

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mediaStoreModule = require('../lib/media-store');
const sessionImages = require('../lib/api/session-images');

const SESSION_ID = 'c0de0008-0000-4000-8000-000000000001';
const SESSION_ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
// A real 1x1 PNG: validateImageFile reads its IHDR, so the store accepts it as an image.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** A real store on a fresh temp data dir; `saveImage` mirrors server.js's runner (deferRow ⇒ !awaitRow). */
async function withStore(run) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctm-session-images-'));
  const store = await mediaStoreModule.createMediaStore({ dataDir: dir });
  try {
    return await run({
      dir,
      imagesDir: path.join(dir, 'images'),
      // server.js's _imageSaveRunner translates deferRow into the store's awaitRow flag.
      saveImage: (input) => store.saveImage({ ...input, awaitRow: !input.deferRow }),
    });
  } finally {
    // Deferred uploads may still be projecting journal cursors after their responses.
    try {
      await store.flush();
    } finally {
      try {
        await store.close();
      } finally {
        await fs.promises.rm(dir, { recursive: true, force: true });
      }
    }
  }
}

function imageFiles(imagesDir) {
  return fs.existsSync(imagesDir) ? fs.readdirSync(imagesDir).filter((name) => !name.endsWith('.tmp')) : [];
}

/**
 * Call the LOCAL handler with a fake req/res. `readRawBody` defaults to the real api-prompts reader
 * (so the 413 path is the production one); pass a spy to prove it is never reached.
 */
function callStore({ body = PNG, query = '', sessionId = SESSION_ID, headers = {}, saveImage, readRawBody = api.readRawBody, hasLocalSession }) {
  sessionImages.configure({
    saveImage,
    readRawBody,
    hasLocalSession: hasLocalSession || ((id) => id === SESSION_ID),
    sessionIdRe: SESSION_ID_RE,
  });
  return new Promise((resolve, reject) => {
    const raw = body == null ? null : Buffer.from(body);
    const req = Readable.from(raw && raw.length ? [raw] : []);
    req.headers = { 'content-type': 'image/png', ...headers };
    const captured = { status: 0, headers: {}, body: null };
    const res = {
      headersSent: false,
      writableEnded: false,
      writeHead(status, responseHeaders) { captured.status = status; Object.assign(captured.headers, responseHeaders || {}); this.headersSent = true; },
      end(value) { this.writableEnded = true; captured.body = value ? JSON.parse(String(value)) : null; resolve(captured); },
    };
    const encoded = encodeURIComponent(sessionId);
    const url = new URL(`http://ctm.test/api/sessions/${encoded}/images${query}`);
    Promise.resolve()
      .then(() => sessionImages.handleSessionImageStore(req, res, url, encoded))
      .catch(reject);
  });
}

test('a local id stores the bytes 201 under <sha256>.png with the same content', async () => {
  await withStore(async ({ imagesDir, saveImage }) => {
    const response = await callStore({ query: '?filename=a.png', saveImage });
    assert.equal(response.status, 201);
    assert.equal(response.body.ok, true);
    assert.equal(response.headers['Cache-Control'], 'no-store');
    const digest = sha256(PNG);
    assert.equal(response.body.sha256, digest);
    assert.equal(response.body.bytes, PNG.length);
    assert.equal(response.body.mimeType, 'image/png');
    assert.equal(response.body.filename, `${digest}.png`);
    assert.equal(response.body.path, path.join(imagesDir, `${digest}.png`));
    assert.deepEqual(fs.readFileSync(response.body.path), PNG, 'stored bytes are identical');
    assert.deepEqual(imageFiles(imagesDir), [`${digest}.png`]);
  });
});

test('the same body twice is one file and one path (content addressed)', async () => {
  await withStore(async ({ imagesDir, saveImage }) => {
    const first = await callStore({ query: '?filename=a.png', saveImage });
    const second = await callStore({ query: '?filename=b.png', saveImage });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal(first.body.path, second.body.path);
    assert.deepEqual(imageFiles(imagesDir), [`${sha256(PNG)}.png`]);
  });
});

test('a wrong sha256 is 400 CTM_SESSION_IMAGE_DIGEST_MISMATCH and writes nothing', async () => {
  await withStore(async ({ imagesDir, saveImage }) => {
    const wrong = 'a'.repeat(64);
    const response = await callStore({ query: `?filename=a.png&sha256=${wrong}`, saveImage });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, 'CTM_SESSION_IMAGE_DIGEST_MISMATCH');
    assert.equal(response.headers['Cache-Control'], 'no-store');
    assert.deepEqual(imageFiles(imagesDir), []);
  });
});

test('a matching sha256 param is accepted; a malformed one is 400 CTM_SESSION_IMAGE_BAD_REQUEST', async () => {
  await withStore(async ({ saveImage }) => {
    const ok = await callStore({ query: `?filename=a.png&sha256=${sha256(PNG)}`, saveImage });
    assert.equal(ok.status, 201);
    const malformed = await callStore({ query: '?filename=a.png&sha256=not-hex', saveImage });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.body.code, 'CTM_SESSION_IMAGE_BAD_REQUEST');
  });
});

test('an unknown id is 404 session_not_found and the body is never read', async () => {
  await withStore(async ({ imagesDir, saveImage }) => {
    let reads = 0;
    const response = await callStore({
      sessionId: 'c0de0008-0000-4000-8000-0000000000ff',
      saveImage,
      readRawBody: () => { reads += 1; return Promise.reject(new Error('readRawBody must not run for an unknown id')); },
    });
    assert.equal(response.status, 404);
    assert.equal(response.body.code, 'session_not_found');
    assert.equal(response.headers['Cache-Control'], 'no-store');
    assert.equal(reads, 0, 'the body is never read for an id this host does not run');
    assert.deepEqual(imageFiles(imagesDir), []);
  });
});

test('a malformed id is 400 CTM_SESSION_IMAGE_BAD_REQUEST before any body read', async () => {
  await withStore(async ({ saveImage }) => {
    let reads = 0;
    const response = await callStore({
      sessionId: 'not-a-session',
      saveImage,
      readRawBody: () => { reads += 1; return Promise.reject(new Error('readRawBody must not run for a bad id')); },
    });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, 'CTM_SESSION_IMAGE_BAD_REQUEST');
    assert.equal(reads, 0);
  });
});

test('a non-image body is 400 (allowNonImage:false) and nothing is stored', async () => {
  await withStore(async ({ imagesDir, saveImage }) => {
    const response = await callStore({ body: Buffer.from('this is not an image at all'), saveImage, headers: { 'content-type': 'text/plain' } });
    assert.equal(response.status, 400);
    assert.equal(response.body.ok, false);
    assert.deepEqual(imageFiles(imagesDir), []);
  });
});

test('an empty body is 400 CTM_SESSION_IMAGE_BAD_REQUEST', async () => {
  await withStore(async ({ saveImage }) => {
    const response = await callStore({ body: Buffer.alloc(0), saveImage });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, 'CTM_SESSION_IMAGE_BAD_REQUEST');
  });
});

test('a body over the cap is 413 payload_too_large', async () => {
  await withStore(async ({ imagesDir, saveImage }) => {
    // The real reader, given a smaller limit than the module constant, tags PAYLOAD_TOO_LARGE.
    const small = await callStore({ body: PNG, saveImage, readRawBody: (req, limit) => api.readRawBody(req, 4) });
    assert.equal(small.status, 413);
    assert.equal(small.body.code, 'PAYLOAD_TOO_LARGE');
    // …and the module's own constant is the 10 MiB Queue-panel cap: one byte more is refused too.
    assert.equal(sessionImages.SESSION_IMAGE_MAX_BYTES, 10 * 1024 * 1024);
    const oversize = Buffer.concat([PNG, Buffer.alloc(sessionImages.SESSION_IMAGE_MAX_BYTES)]);
    const big = await callStore({ body: oversize, saveImage });
    assert.equal(big.status, 413);
    assert.deepEqual(imageFiles(imagesDir), []);
  });
});

test('the route is forwardable (POST) and its auth row is a peerControl drive rule', () => {
  assert.equal(forward.isForwardedSessionRoute('POST', `/api/sessions/${SESSION_ID}/images`), true);
  assert.equal(forward.isForwardedSessionRoute('GET', `/api/sessions/${SESSION_ID}/images`), false);
  assert.equal(forward.isForwardedSessionRoute('POST', `/api/sessions/${SESSION_ID}/images/extra`), false);
  const rule = getHttpAuthRule('POST', `/api/sessions/${SESSION_ID}/images`);
  assert.equal(rule.scope, 'respond');
  assert.equal(rule.mutation, true);
  // Same posture as the image-draft writes beside it (lib/auth-rules.js:211): a peer bearer drives it.
  assert.equal(rule.stepUp, 'remote');
  assert.equal(rule.peerControl, true);
  assert.equal(rule.reach, 'drive');
});

test('meta: 20 concurrent POSTs of the same image return one path and leave exactly one file', async () => {
  await withStore(async ({ imagesDir, saveImage }) => {
    const responses = await Promise.all(Array.from({ length: 20 }, () => callStore({ query: '?filename=same.png', saveImage })));
    const paths = new Set(responses.map((response) => response.body.path));
    assert.equal(responses.every((response) => response.status === 201), true);
    assert.equal(paths.size, 1, 'content addressing holds under concurrency');
    const files = imageFiles(imagesDir);
    assert.deepEqual(files, [`${sha256(PNG)}.png`]);
    assert.equal(sha256(fs.readFileSync(path.join(imagesDir, files[0]))), sha256(PNG));
  });
});

// The teardown half of the same store route (the quarantine rows on this file recorded
// `ENOTEMPTY: directory not empty, rmdir '<tmp>/ctm-session-images-XXXX/media-journal'`): a drain is a
// WRITER — it atomically rewrites the journal cursor inside <dataDir>/media-journal — so it must not
// outlive the response/store. `close()` is the barrier that makes the data dir quiescent: no new drain
// starts after it, and a running one writes no further cursor. Both tests drive the real store and
// park/hold the drain deliberately, so neither waits on wall-clock time.

/** The deferred-upload input server.js's runner produces (`deferRow: true` ⇒ the store's `awaitRow: false`). */
function deferredUpload() {
  return { promptId: 0, buffer: PNG, filename: 'a.png', mimeType: 'image/png', deferRow: true, awaitRow: false, requestId: '', allowNonImage: false };
}

test('teardown: a drain whose projection returns after close() writes nothing into media-journal', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctm-session-images-'));
  const journalDir = path.join(dir, 'media-journal');
  let release;
  const parked = new Promise((resolve) => { release = resolve; });
  let entered;
  const reached = new Promise((resolve) => { entered = resolve; });
  // The drain parks inside the projector, the way a laden SQLite projection holds it open. close()
  // must not wait for it (media-journal-projection: a held projection never blocks close), so the
  // barrier is that the drain, once released, writes no cursor into the directory being removed.
  const store = await mediaStoreModule.createMediaStore({ dataDir: dir, projectEntry: async () => { entered(); await parked; } });
  try {
    await store.saveImage(deferredUpload());
    const drain = store.reconcile();
    await reached;
    await store.close();
    const afterClose = fs.readdirSync(journalDir).sort();
    release();
    await drain;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(fs.readdirSync(journalDir).sort(), afterClose, 'the released drain writes no cursor after close()');
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('teardown: a drain that runs after close() writes nothing into media-journal', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctm-session-images-'));
  const journalDir = path.join(dir, 'media-journal');
  // Keep the upload's drain queued instead of running it: the callback still reachable after close()
  // is the write the recorded flake landed inside teardown's `rm -r`.
  const queued = [];
  const store = await mediaStoreModule.createMediaStore({ dataDir: dir, scheduleReconcile: (fn) => queued.push(fn) });
  try {
    await store.saveImage(deferredUpload());
    await store.close();
    const afterClose = fs.readdirSync(journalDir).sort();
    for (const drain of queued) drain();
    await store.reconcile(); // …and a late caller must not drain a closed store either
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(fs.readdirSync(journalDir).sort(), afterClose, 'a closed store writes nothing into its journal dir');
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

// POST /api/queues for a
// session that runs on another machine is refused BEFORE any queue state exists. Driven through the real
// route; the mirror lookup is the catalog export lib/queue-remote-guard.js reads at call time, patched for
// this test only. Hermetic: the refusal is decided before the handler touches the queue engine or a DB.
// The local-id case (a local id still creates its queue) is the whole of tests-integration/queue-engine.test.js.
test('POST /api/queues for a mirror session is 409 queue_remote_session_unsupported and creates no queue', async () => {
  const catalog = require('../lib/remote-machine-catalog');
  const original = catalog.getMirrorSessionMachine;
  const sessionId = 'ac4a-mirror-queue';
  catalog.getMirrorSessionMachine = (id) => (id === sessionId ? { machineInstanceId: 'ctm-box', machineName: 'Box' } : null);
  try {
    const response = await call('/api/queues', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: { sessionId, mode: 'auto', items: [{ id: 'i1', text: 'a' }, { id: 'i2', text: 'b' }], autoStart: true },
    });
    assert.equal(response.status, 409);
    assert.equal(response.body.code, 'queue_remote_session_unsupported');
    assert.equal(response.body.machine, 'ctm-box');
    assert.equal(api.queueEngine.getState(sessionId), null, 'no mirror queue is ever created');
  } finally {
    catalog.getMirrorSessionMachine = original;
  }
});
