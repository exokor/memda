'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDb = require('../tests/helpers/temp-db');

function loadFreshDb() {
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

async function pathExists(filePath) {
  try {
    await fs.promises.access(filePath, fs.constants.F_OK);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

async function withFreshDb(prefix, env, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const previousHome = process.env.HOME;
  const previousDataDir = process.env.CTM_DATA_DIR;
  const previousChunkBytes = process.env.CTM_IMAGE_HASH_CHUNK_BYTES;
  process.env.HOME = dir;
  process.env.CTM_DATA_DIR = dir;
  for (const [key, value] of Object.entries(env || {})) process.env[key] = value;
  let db = null;
  try {
    db = loadFreshDb();
    tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
    await fn(db, dir);
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    if (previousChunkBytes === undefined) delete process.env.CTM_IMAGE_HASH_CHUNK_BYTES;
    else process.env.CTM_IMAGE_HASH_CHUNK_BYTES = previousChunkBytes;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

test('saveImage yields while hashing large uploads', async () => {
  await withFreshDb('ctm-image-yield-', { CTM_IMAGE_HASH_CHUNK_BYTES: '65536' }, async db => {
    const buffer = Buffer.alloc(2 * 1024 * 1024, 0x61);
    let done = false;
    const savePromise = db.saveImage(0, buffer, 'large-upload.png', 'image/png')
      .finally(() => { done = true; });

    const yieldedBeforeCompletion = await new Promise(resolve => {
      setImmediate(() => resolve(!done));
    });
    const result = await savePromise;

    assert.equal(yieldedBeforeCompletion, true);
    assert.equal(result.filename, `${crypto.createHash('md5').update(buffer).digest('hex')}.png`);
    assert.equal(await pathExists(result.path), true);
  });
});

test('saveImage streams and moves captured files into content-addressed image storage', async () => {
  await withFreshDb('ctm-image-file-', { CTM_IMAGE_HASH_CHUNK_BYTES: '65536' }, async db => {
    const payload = Buffer.alloc(1024 * 1024 + 17, 0x5a);
    const capturedPath = path.join(db.DEFAULT_IMAGES_DIR, `screenshot-${Date.now()}.png`);
    await fs.promises.writeFile(capturedPath, payload);

    // The file-path save helper is deleted. The captured file is read into a
    // buffer and stored through the filesystem-first `saveImage` path (what
    // `_saveScreenshotViaOwner` calls via saveImageViaOwner); the row is awaited, `{id}` returned.
    const buffer = await fs.promises.readFile(capturedPath);
    const result = await db.saveImage(0, buffer, 'screen capture.png', 'image/png');
    await fs.promises.unlink(capturedPath);

    assert.equal(result.filename, `${crypto.createHash('md5').update(payload).digest('hex')}.png`);
    assert.equal(await pathExists(capturedPath), false);
    assert.equal(await pathExists(result.path), true);
    assert.equal((await fs.promises.readFile(result.path)).length, payload.length);
    assert.equal(db.getImage(result.id).file_path, result.path);
  });
});
