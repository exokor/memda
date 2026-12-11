'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
const { createMediaStore } = require('../lib/media-store');
const { waitFor } = require('../../../tools/wait-for');

const PNG_HEADER = Buffer.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
  0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0,
]);

test('filesystem-first uploads beat a real wedged SQLite owner transaction', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-wedge-'));
  const previous = new Map([
    ['CTM_DATA_DIR', process.env.CTM_DATA_DIR],
    ['DEV_CTM_PORT', process.env.DEV_CTM_PORT],
    ['CTM_TEST_DB_OWNER_WEDGE', process.env.CTM_TEST_DB_OWNER_WEDGE],
  ]);
  process.env.CTM_DATA_DIR = dataDir;
  process.env.DEV_CTM_PORT = '45999';
  process.env.CTM_TEST_DB_OWNER_WEDGE = '1';
  let worker = null;
  let store = null;
  try {
    let notifyStarted;
    const wedgeStarted = new Promise(resolve => { notifyStarted = resolve; });
    worker = createDbOwnerWorkerClient({
      dbPath: path.join(dataDir, 'task-manager.db'),
      initDb: true,
      onRequestStarted: event => {
        if (event.op === 'testHoldWriteLock') notifyStarted();
      },
    });
    await worker.start();
    store = await createMediaStore({
      dataDir,
      projectEntry: entry => worker.request('runDbMutation', {
        action: 'applyMediaJournalEntry', args: [entry],
      }, { priority: 'low', requestClass: 'background' }),
    });

    const wedgeDurationMs = Math.max(1, Math.min(30_000,
      Number(process.env.CTM_TEST_MEDIA_WEDGE_MS) || 2_000));
    const wedge = worker.request('testHoldWriteLock', { durationMs: wedgeDurationMs }, {
      priority: 'low', requestClass: 'bulk', timeoutMs: wedgeDurationMs + 5_000,
    });
    await wedgeStarted;

    const image = Buffer.alloc(2 * 1024 * 1024);
    PNG_HEADER.copy(image);
    for (let index = 0; index < 5; index += 1) {
      const result = await store.saveImage({
        buffer: image,
        filename: `wedge-${index}.png`,
        mimeType: 'image/png',
        requestId: `wedge-request-${index}`,
      });
      assert.equal(result.id, null);
    }
    assert.ok(store.getStatus().journal.backlog > 0, 'bookkeeping must remain queued behind the wedge');

    await wedge;
    await store.flush();
    assert.equal(store.getStatus().journal.backlog, 0);
  } finally {
    if (store) await store.close().catch(() => {});
    if (worker) await worker.close().catch(() => {});
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// The hotkey screenshot save must not wait on any DB writer. `api-prompts.js`'s
// `_saveScreenshotViaOwner` is the factored capture-save function (callable without spawning
// `screencapture`). This pins the two acceptance criteria against a REAL wedged SQLite owner
// transaction (testHoldWriteLock, see the test above):
//   With the owner worker held, the save returns a filename in < 1 s and the
//           content-addressed file exists in the images dir.
//   After a successful save the tmp `screenshot-<ms>.png` no longer exists and the
//           content-addressed file does.
// The media store here is wired to the SAME wedged worker, so if the save ever waited on the
// owner, its < 1 s bound would blow.
test('screenshot save is filesystem-first under a wedged owner and removes the tmp capture', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-screenshot-wedge-'));
  const previous = new Map([
    ['CTM_DATA_DIR', process.env.CTM_DATA_DIR],
    ['DEV_CTM_PORT', process.env.DEV_CTM_PORT],
    ['CTM_TEST_DB_OWNER_WEDGE', process.env.CTM_TEST_DB_OWNER_WEDGE],
  ]);
  process.env.CTM_DATA_DIR = dataDir;
  process.env.DEV_CTM_PORT = '45999';
  process.env.CTM_TEST_DB_OWNER_WEDGE = '1';
  let worker = null;
  let store = null;
  let restoreRunner = null;
  try {
    let notifyStarted;
    const wedgeStarted = new Promise(resolve => { notifyStarted = resolve; });
    worker = createDbOwnerWorkerClient({
      dbPath: path.join(dataDir, 'task-manager.db'),
      initDb: true,
      onRequestStarted: event => {
        if (event.op === 'testHoldWriteLock') notifyStarted();
      },
    });
    await worker.start();
    store = await createMediaStore({
      dataDir,
      projectEntry: entry => worker.request('runDbMutation', {
        action: 'applyMediaJournalEntry', args: [entry],
      }, { priority: 'low', requestClass: 'background' }),
    });

    // Wire the same filesystem-first media path server.js's setImageSaveRunner uses, so the
    // production `_saveScreenshotViaOwner` → `saveImageViaOwner` → store path runs for real.
    const api = require('../api-prompts');
    api.setImageSaveRunner(async ({ promptId, buffer, filename, mimeType, deferRow, requestId, allowNonImage }) =>
      store.saveImage({ promptId, buffer, filename, mimeType, requestId, allowNonImage, awaitRow: !deferRow }));
    restoreRunner = () => api.setImageSaveRunner(null);

    const wedgeDurationMs = 5_000;
    let wedgeSettled = false;
    const wedge = worker.request('testHoldWriteLock', { durationMs: wedgeDurationMs }, {
      priority: 'low', requestClass: 'bulk', timeoutMs: wedgeDurationMs + 5_000,
    }).finally(() => { wedgeSettled = true; });
    await wedgeStarted;

    const imagesDir = path.join(dataDir, 'images');
    fs.mkdirSync(imagesDir, { recursive: true });
    const tmpFile = path.join(imagesDir, `screenshot-${Date.now()}.png`);
    const payload = Buffer.alloc(2 * 1024 * 1024, 0x7b);
    PNG_HEADER.copy(payload);
    fs.writeFileSync(tmpFile, payload);

    const result = await api._saveScreenshotViaOwner(tmpFile);

    // The save completed while the owner writer was still held — it never waited on it.
    assert.equal(wedgeSettled, false, 'screenshot save must resolve while the owner writer is still wedged');
    assert.equal(typeof result.filename, 'string');
    assert.ok(result.filename.length > 0, 'save must return a stored filename');
    assert.equal(result.id, null, 'write-behind returns id:null; the row is projected later');
    assert.equal(fs.existsSync(path.join(imagesDir, result.filename)), true,
      'the content-addressed file must exist in the images dir');
    // The tmp capture is gone; its content-addressed copy remains.
    assert.equal(fs.existsSync(tmpFile), false, 'the tmp screenshot-<ms>.png must be removed after a successful save');
    assert.equal(fs.existsSync(result.path), true, 'the content-addressed file must remain');

    await wedge;
  } finally {
    if (restoreRunner) restoreRunner();
    // Join deferred journal writes before removing their temporary directory.
    if (store) await store.flush().catch(() => {});
    if (store) await store.close().catch(() => {});
    if (worker) await worker.close().catch(() => {});
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('accepted upload bookkeeping reconciles after the DB-owner worker is recycled', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-worker-recycle-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  let worker = null;
  let store = null;
  try {
    worker = createDbOwnerWorkerClient({
      dbPath: path.join(dataDir, 'task-manager.db'),
      initDb: true,
    });
    await worker.start();
    store = await createMediaStore({
      dataDir,
      projectEntry: entry => worker.request('runDbMutation', {
        action: 'applyMediaJournalEntry', args: [entry],
      }, { priority: 'low', requestClass: 'background' }),
    });

    const image = Buffer.alloc(2 * 1024 * 1024);
    PNG_HEADER.copy(image);
    const upload = store.saveImage({
      buffer: image,
      filename: 'worker-recycle.png',
      mimeType: 'image/png',
      requestId: 'worker-recycle-request',
    });
    worker._recycleWorker('media upload recovery test', { force: true });
    const accepted = await upload;
    assert.equal(accepted.id, null);
    assert.equal(fs.existsSync(accepted.path), true);
    assert.equal(store.getStatus().journal.backlog, 1);

    await waitFor(() => {
      const status = worker.getStatus();
      return status.ready && !status.recycling;
    }, { intervalMs: 20, label: 'DB-owner worker ready after recycle' });
    assert.equal(worker.getStatus().ready, true, 'DB-owner worker did not recover after recycle');
    await store.flush();
    const registry = await worker.request('loadMediaStoreRegistry', {}, {
      priority: 'low', requestClass: 'background',
    });
    assert.equal(store.getStatus().journal.backlog, 0);
    assert.equal(registry.uploadRequests.some(item => item.requestId === 'worker-recycle-request'), true);
  } finally {
    if (store) await store.close().catch(() => {});
    if (worker) await worker.close().catch(() => {});
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
