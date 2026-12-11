'use strict';

// Temp-file leaks / disk-full handling.
//
// The 63 GB incident: a decoded frame is written to `<final>.bin.tmp-<pid>-<threadId>-<hex>` and
// published with a rename, so a thread stopped between the two strands the temp. Threads share
// process.pid, and every pruner only ever looks at `*.bin`, so nothing reclaimed them. These tests pin
// the four rules at the unit level: the naming rule both writers now share, the sync writer's
// no-temp-on-failure guarantee, the sweep's eligibility rules and its throttle.
//
// The failure of a publish is injected through the module's own fs (the writers call `fs.renameSync` /
// `fs.promises.rename` by property lookup), which is the least invasive seam available: no production
// option exists only to be broken by a test.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');
const { spawnSync } = require('node:child_process');
const { threadId } = require('node:worker_threads');

const source = require('../lib/transcript-source');
const { createDecodedFrameCache } = require('../lib/transcript-frame-cache');

const MIB = 1 << 20;
const CACHE_TEMP_RE = source.CACHE_TEMP_RE;
let tmp;
let nameSeq = 0;

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cache-temp-sweep-')));
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function cacheRootFor(name) {
  const root = path.join(tmp, name);
  fs.mkdirSync(path.join(root, 'k1'), { recursive: true });
  return root;
}

/** A real temp name in the shape both writers produce; `pid`/`threadId` are the ownership evidence. */
function plantTemp(keyDir, { pid, threadId: tid, mtimeMs, bytes = 4 }) {
  nameSeq += 1;
  const file = path.join(keyDir, `${nameSeq % 4}.bin.tmp-${pid}-${tid}-${crypto.randomBytes(8).toString('hex')}`);
  fs.writeFileSync(file, Buffer.alloc(bytes, 0x41));
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return file;
}

function listTemps(root) {
  const found = [];
  for (const key of fs.readdirSync(root)) {
    const dir = path.join(root, key);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const name of fs.readdirSync(dir)) if (CACHE_TEMP_RE.test(name)) found.push(path.join(dir, name));
  }
  return found.sort();
}

/** A pid that is really gone: a child this test process started and reaped. */
function deadPid() {
  const child = spawnSync(process.execPath, ['-e', '0']);
  assert.equal(child.status, 0, 'the helper child exited cleanly');
  return child.pid;
}

/** The frame cache with this test's seams (same shape as tests/transcript-frame-cache-touch.test.js). */
function isolatedFrameCache(root) {
  return createDecodedFrameCache({
    withDecoder: (fn) => fn(),
    cacheRoot: (opts) => opts.cacheDir || root,
    cacheMax: (opts) => opts.cacheMaxBytes || MIB,
    now: (opts) => (opts && typeof opts.now === 'function' ? opts.now() : Date.now()),
    frameFile: (r, key, index) => path.join(r, key, `${index}.bin`),
    pruneCache: async () => {},
    codeError: (code, message) => Object.assign(new Error(message), { code }),
  });
}

test('cacheTempPath names the pid and the THREAD, and CACHE_TEMP_RE reads both back', () => {
  const temp = source.cacheTempPath('/cache/k/0.bin');
  assert.match(path.basename(temp), /^0\.bin\.tmp-\d+-\d+-[0-9a-f]{16}$/);
  const match = CACHE_TEMP_RE.exec(path.basename(temp));
  assert.ok(match, `temp name matches CACHE_TEMP_RE: ${temp}`);
  assert.equal(Number(match[1]), process.pid);
  assert.equal(Number(match[2]), threadId);
  assert.equal(new Set(Array.from({ length: 200 }, () => source.cacheTempPath(temp))).size, 200,
    'every temp name is unique');

  // Legacy names (written before the threadId was added) stay matchable, so old strands are reclaimable.
  const legacy = CACHE_TEMP_RE.exec('0.bin.tmp-1234-deadbeefcafe1234');
  assert.ok(legacy, 'a legacy pid-only name still matches');
  assert.equal(Number(legacy[1]), 1234);
  assert.equal(legacy[2], undefined, 'a legacy name has no thread to attribute it to');
  assert.equal(CACHE_TEMP_RE.test('0.bin'), false, 'a published frame is never a temp');
});

test('the sync decode writer publishes through a pid+thread temp', () => {
  const root = cacheRootFor('sync-writer-cache');
  const logical = path.join(tmp, 'sync-writer.jsonl');
  fs.writeFileSync(`${logical}.zst`, zlib.zstdCompressSync(Buffer.from('sync-writer-payload')));

  const renamed = [];
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => { renamed.push(from); return realRename(from, to); };
  try {
    assert.equal(source.readTranscriptBufferSync(logical, { cacheDir: root }).toString(), 'sync-writer-payload');
  } finally {
    fs.renameSync = realRename;
  }

  assert.equal(renamed.length, 1, 'one publish, one rename');
  const match = CACHE_TEMP_RE.exec(path.basename(renamed[0]));
  assert.ok(match, `sync writer temp matches CACHE_TEMP_RE: ${renamed[0]}`);
  assert.equal(Number(match[1]), process.pid);
  assert.equal(Number(match[2]), threadId);
  assert.deepEqual(listTemps(root), [], 'a successful publish strands nothing');
});

test('the async frame-cache fill publishes through the same pid+thread temp', async () => {
  const root = cacheRootFor('async-writer-cache');
  const cache = isolatedFrameCache(root);
  const archive = { path: path.join(tmp, 'async-writer.zst'), cacheKey: 'async-writer', frames: [[0, 4, 0, 1]] };

  const renamed = [];
  const realRename = fs.promises.rename;
  fs.promises.rename = async (from, to) => { renamed.push(from); return realRename(from, to); };
  let handle;
  try {
    handle = await cache.acquireDecodedFrame(archive, 0, { decoderFactory: () => Readable.from(['data']) });
  } finally {
    fs.promises.rename = realRename;
  }
  try {
    assert.equal(renamed.length, 1, 'one publish, one rename');
    const match = CACHE_TEMP_RE.exec(path.basename(renamed[0]));
    assert.ok(match, `async writer temp matches CACHE_TEMP_RE: ${renamed[0]}`);
    assert.equal(Number(match[1]), process.pid);
    assert.equal(Number(match[2]), threadId);
    assert.deepEqual(listTemps(root), [], 'a successful fill strands nothing');
  } finally {
    await handle.close();
  }
});

test('a sync publish whose rename throws rethrows the SAME error and leaves no temp', () => {
  const root = cacheRootFor('sync-enospc-cache');
  const logical = path.join(tmp, 'sync-enospc.jsonl');
  fs.writeFileSync(`${logical}.zst`, zlib.zstdCompressSync(Buffer.from('enospc-payload')));
  const sentinel = Object.assign(new Error('ENOSPC: no space left on device, rename'), { code: 'ENOSPC' });

  const realRename = fs.renameSync;
  fs.renameSync = () => { throw sentinel; };
  let thrown;
  try {
    source.readTranscriptBufferSync(logical, { cacheDir: root });
  } catch (err) {
    thrown = err;
  } finally {
    fs.renameSync = realRename;
  }

  assert.equal(thrown, sentinel, 'the original error object is rethrown unchanged');
  assert.deepEqual(listTemps(root), [], 'the temp it could not publish was removed');
});

test('real fs: an unwritable publish target still leaves no temp', () => {
  const root = cacheRootFor('sync-unwritable-cache');
  const logical = path.join(tmp, 'sync-unwritable.jsonl');
  const content = Buffer.from('unwritable-payload');
  fs.writeFileSync(`${logical}.zst`, zlib.zstdCompressSync(content));

  // A non-empty DIRECTORY where the frame file belongs: the write succeeds, the rename cannot.
  const cacheKey = source.resolveTranscriptSourceSync(logical, { cacheDir: root }).archive.cacheKey;
  const target = path.join(root, cacheKey, '0.bin');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'occupied'), 'not a frame');

  let thrown;
  try {
    source.readTranscriptBufferSync(logical, { cacheDir: root });
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown, 'the failed publish surfaces as an error');
  assert.ok(['ENOTEMPTY', 'EISDIR', 'EEXIST', 'EPERM'].includes(thrown.code), `real fs error, got ${thrown.code}`);
  assert.deepEqual(listTemps(root), [], 'no temp survives the failed publish');
});

/** Eligibility: the sweep's own rules, pinned once (there is no sync twin to drift from). */
async function assertSweepEligibility(sweep, label) {
  const root = cacheRootFor(`sweep-cache-${label}`);
  const keyDir = path.join(root, 'k1');
  const now = Date.now();
  const gone = deadPid();

  const deadFresh = plantTemp(keyDir, { pid: gone, threadId: 7, mtimeMs: now - 60_000 });
  const liveStale = plantTemp(keyDir, { pid: process.pid, threadId: 0, mtimeMs: now - source.CACHE_TEMP_STALE_MS - 1_000 });
  const liveFresh = plantTemp(keyDir, { pid: process.pid, threadId: 0, mtimeMs: now - 60_000 });
  const otherLiveFresh = plantTemp(keyDir, { pid: process.ppid, threadId: 3, mtimeMs: now - 60_000 });
  const legacyDead = path.join(keyDir, `9.bin.tmp-${gone}-deadbeefcafe1234`);
  fs.writeFileSync(legacyDead, Buffer.alloc(8));
  fs.utimesSync(legacyDead, new Date(now - 60_000), new Date(now - 60_000));
  const frame = path.join(keyDir, '1.bin');
  fs.writeFileSync(frame, Buffer.alloc(16));

  const result = await sweep({ cacheDir: root, now, force: true });

  assert.equal(result.removed, 3, 'dead-owner, stale, and dead-owner legacy temps go');
  assert.equal(result.bytes, 4 + 4 + 8);
  assert.equal(fs.existsSync(deadFresh), false, 'a dead owner is enough, however fresh the temp');
  assert.equal(fs.existsSync(liveStale), false, 'past 30 min a temp goes whatever its owner');
  assert.equal(fs.existsSync(legacyDead), false, 'a legacy name is reclaimed by pid/dead-owner or age');
  assert.equal(fs.existsSync(liveFresh), true, 'a live owner, fresh temp stays: it may be mid-write');
  assert.equal(fs.existsSync(otherLiveFresh), true, 'another live process keeps its fresh temps');
  assert.equal(fs.existsSync(frame), true, 'a published .bin is never touched');
}

test('the sweep retires dead-owner and stale temps, keeps live-fresh ones, never a .bin',
  () => assertSweepEligibility(source.sweepStaleCacheTempsAsync, 'async'));

// The load case plants 2,000 temps to exercise the eligibility rules at scale. The removed/kept counts
// are the proof; a wall-clock budget here would measure the host, not the rule.
test('Load: 2,000 planted temps, only the eligible ones removed', async () => {
  const root = cacheRootFor('sweep-load-cache');
  const keyDir = path.join(root, 'k1');
  const now = Date.now();
  const gonePid = 987_654;
  const livePid = 987_655;
  const doNotTouch = [];
  let expectedRemoved = 0;
  for (let i = 0; i < 2_000; i += 1) {
    const shape = i % 4;
    if (shape === 0) { plantTemp(keyDir, { pid: gonePid, threadId: i, mtimeMs: now - 1_000 }); expectedRemoved += 1; }
    else if (shape === 1) { plantTemp(keyDir, { pid: livePid, threadId: i, mtimeMs: now - source.CACHE_TEMP_STALE_MS - 1_000 }); expectedRemoved += 1; }
    else if (shape === 2) doNotTouch.push(plantTemp(keyDir, { pid: livePid, threadId: i, mtimeMs: now - 1_000 }));
    else doNotTouch.push(plantTemp(keyDir, { pid: process.pid, threadId: 0, mtimeMs: now - 1_000 }));
  }
  assert.equal(expectedRemoved, 1_000);

  const result = await source.sweepStaleCacheTempsAsync({
    cacheDir: root, now, force: true,
    isProcessAlive: (pid) => pid === livePid || pid === process.pid,
  });

  assert.equal(result.removed, expectedRemoved);
  assert.equal(result.bytes, expectedRemoved * 4);
  assert.equal(listTemps(root).length, doNotTouch.length, 'only the eligible temps were removed');
  assert.ok(doNotTouch.every((file) => fs.existsSync(file)), 'every kept temp is still there');
});

test('a second sweep inside the throttle window is a no-op unless forced', async () => {
  const root = cacheRootFor('sweep-throttle-cache');
  const keyDir = path.join(root, 'k1');
  const base = Date.now() + 7 * 24 * 60 * 60_000; // a fixed future instant: the throttle is then exact
  const deadIsAlive = () => false;

  const first = plantTemp(keyDir, { pid: process.ppid, threadId: 1, mtimeMs: base - 1_000 });
  assert.equal((await source.sweepStaleCacheTempsAsync({ cacheDir: root, now: base, force: true, isProcessAlive: deadIsAlive })).removed, 1);
  assert.equal(fs.existsSync(first), false);

  // The sweep above stamped the isolate's throttle: a second call inside the interval does nothing.
  const second = plantTemp(keyDir, { pid: process.ppid, threadId: 1, mtimeMs: base - 1_000 });
  const throttled = await source.sweepStaleCacheTempsAsync({ cacheDir: root, now: base + 60_000, isProcessAlive: deadIsAlive });
  assert.deepEqual(throttled, { removed: 0, bytes: 0 }, 'inside CACHE_TEMP_SWEEP_INTERVAL_MS the sweep does nothing');
  assert.equal(fs.existsSync(second), true, 'the throttled sweep left the temp alone');

  const forced = await source.sweepStaleCacheTempsAsync({ cacheDir: root, now: base + 60_000, isProcessAlive: deadIsAlive, force: true });
  assert.equal(forced.removed, 1, 'force overrides the throttle');
  assert.equal(fs.existsSync(second), false);

  // Past the interval the throttle opens on its own.
  const third = plantTemp(keyDir, { pid: process.ppid, threadId: 1, mtimeMs: base - 1_000 });
  const later = await source.sweepStaleCacheTempsAsync({
    cacheDir: root, now: base + 60_000 + source.CACHE_TEMP_SWEEP_INTERVAL_MS, isProcessAlive: deadIsAlive,
  });
  assert.equal(later.removed, 1, 'a sweep past the interval runs unforced');
  assert.equal(fs.existsSync(third), false);
});

/** Claim rules (the pool's exit listener uses this one). */
async function assertThreadClaim(remove, label) {
  const root = cacheRootFor(`thread-claim-cache-${label}`);
  const keyDir = path.join(root, 'k1');
  const now = Date.now();
  const mine = plantTemp(keyDir, { pid: process.pid, threadId: 42, mtimeMs: now });
  const mineOtherIndex = plantTemp(keyDir, { pid: process.pid, threadId: 42, mtimeMs: now });
  const otherThread = plantTemp(keyDir, { pid: process.pid, threadId: 43, mtimeMs: now });
  const legacy = path.join(keyDir, `3.bin.tmp-${process.pid}-deadbeefcafe1234`);
  fs.writeFileSync(legacy, 'legacy');

  assert.equal(await remove(process.pid, 42, { cacheDir: root }), 2);
  assert.equal(fs.existsSync(mine), false);
  assert.equal(fs.existsSync(mineOtherIndex), false);
  assert.equal(fs.existsSync(otherThread), true, 'another thread keeps its temps');
  assert.equal(fs.existsSync(legacy), true, 'a name with no threadId is never claimed by a thread');
  assert.equal(await remove(process.pid, 42, { cacheDir: root }), 0, 'idempotent');
}

test('Unit: removeCacheTempsForThreadAsync claims exactly its own pid+thread, never a legacy name',
  () => assertThreadClaim(source.removeCacheTempsForThreadAsync, 'async'));
