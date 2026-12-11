'use strict';

// A cache hit refreshes the entry's mtime at most once
// per TOUCH_MIN_INTERVAL_MS. The inode mtime is the only last-touch record that outlives an entry being
// dropped from the map (a released entry is re-acquired cold on the next cycle), so the throttle reads
// it back through a stat instead of keeping a per-entry timestamp. Both twins are covered: the async
// frame cache's touch() and the sync policy in transcript-source's _decodeFrameSync().
//
// The clock is injected through the callers' `opts.now` (the module's existing seam), so mtime values
// are exactly the injected instants and a touch is visible as mtime moving.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');

const source = require('../lib/transcript-source');
const { createDecodedFrameCache, TOUCH_MIN_INTERVAL_MS } = require('../lib/transcript-frame-cache');

const MIB = 1 << 20;
let tmp;

before(async () => {
  tmp = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'frame-cache-touch-')));
});

after(async () => {
  await fs.promises.rm(tmp, { recursive: true, force: true });
});

/** The frame cache with this test's seams: caller opts carry the clock, prune is inert (no cap pressure). */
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

function cacheArchive(key, length) {
  return { path: path.join(tmp, `${key}.zst`), cacheKey: key, frames: [[0, length, 0, 1]] };
}

// APFS stores nanosecond timestamps while Stats.mtimeMs is a float, so an instant written from a Date
// reads back within a millisecond of it rather than equal to it. The throttle's discrimination is
// 10,000–61,000 ms wide, so a 2 ms tolerance keeps the assertion exact where it matters.
function assertMtimeNear(actual, expected, message) {
  assert.ok(Math.abs(actual - expected) <= 2, `${message} (mtime ${actual} is not ~${expected})`);
}

test('async: a ready-entry hit touches the frame file once per 60 s, not once per hit', async () => {
  const root = path.join(tmp, 'async-touch-cache');
  const base = Date.now();
  let clock = base;
  const cache = isolatedFrameCache(root);
  const arc = cacheArchive('async-touch', 4);
  const file = path.join(root, arc.cacheKey, '0.bin');
  const first = await cache.acquireDecodedFrame(arc, 0, {
    now: () => clock, decoderFactory: () => Readable.from(['data']),
  });
  try {
    // The just-published file is inside the interval, so the fill's own touch is a no-op: stage a stale
    // mtime two intervals old to make the first hit's touch observable.
    const stale = new Date(base - 2 * TOUCH_MIN_INTERVAL_MS);
    fs.utimesSync(file, stale, stale);
    let utimes = 0;
    const realUtimes = first.handle.utimes.bind(first.handle);
    first.handle.utimes = async (...args) => { utimes += 1; return realUtimes(...args); };

    // Hit 1 at T: stale by two intervals → one utimes.
    const hitA = await cache.acquireDecodedFrame(arc, 0, { now: () => clock });
    assert.equal(utimes, 1, 'the first hit touches a file whose mtime is older than the interval');
    assertMtimeNear((await first.handle.stat()).mtimeMs, base, 'the first hit stamps the injected instant');
    await hitA.close();

    // Hit 2, 10 s after hit 1: two hits 10 s apart issue ONE utimes.
    clock = base + 10_000;
    const hitB = await cache.acquireDecodedFrame(arc, 0, { now: () => clock });
    assert.equal(utimes, 1, 'a hit inside the interval issues no utimes');
    assertMtimeNear((await first.handle.stat()).mtimeMs, base, 'the throttled hit leaves mtime alone');
    await hitB.close();

    // Hit 3, 61 s after hit 1: two hits 61 s apart issue TWO utimes.
    clock = base + TOUCH_MIN_INTERVAL_MS + 1000;
    const hitC = await cache.acquireDecodedFrame(arc, 0, { now: () => clock });
    assert.equal(utimes, 2, 'a hit past the interval touches again');
    assertMtimeNear((await first.handle.stat()).mtimeMs, clock, 'the touch stamps the injected instant');
    await hitC.close();
  } finally {
    await first.close();
  }
});

test('sync: the sync twin throttles the hit touch with the same rule', async () => {
  const root = path.join(tmp, 'sync-touch-cache');
  const logical = path.join(tmp, 'sync-touch.jsonl');
  const content = Buffer.from('0123456789abcdef');
  await fs.promises.writeFile(`${logical}.zst`, zlib.zstdCompressSync(content)); // carries Frame_Content_Size
  const base = Date.now();
  let clock = base;
  const opts = { cacheDir: root, now: () => clock };
  const read = () => source.readTranscriptRangeSync(logical, 0, 4, opts).toString('utf8');

  // Cold read: decode, publish, and the fill's utimes stamps the injected instant.
  assert.equal(read(), '0123');
  const src = source.resolveTranscriptSourceSync(logical, opts);
  const file = path.join(root, src.archive.cacheKey, '0.bin');
  assertMtimeNear(fs.statSync(file).mtimeMs, base, 'the fill path stamps the injected clock');

  // Two hits 10 s apart issue ONE utimes: the mtime stays at the fill's instant.
  clock = base + 10_000;
  assert.equal(read(), '0123');
  assertMtimeNear(fs.statSync(file).mtimeMs, base, 'a hit inside the interval issues no utimes');

  // Two hits 61 s apart issue TWO utimes: the second mtime is the later instant.
  clock = base + TOUCH_MIN_INTERVAL_MS + 1000;
  assert.equal(read(), '0123');
  assertMtimeNear(fs.statSync(file).mtimeMs, clock, 'a hit past the interval touches again');
});
