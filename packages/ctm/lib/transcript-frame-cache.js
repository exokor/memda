'use strict';

// Async full-frame cache ownership. A pathname is only the publication/eviction name: readers own
// the opened inode through a refcounted lease, so a prune in another isolate cannot invalidate them.
// Admission is injected by transcript-source, sharing its two slots with bounded prefix decoders.
const fs = require('node:fs');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { decodeFrame, waitForDecodedFrameClose } = require('./transcript-archive-codec');

function abortError() {
  return Object.assign(new Error('transcript frame acquisition aborted'), { name: 'AbortError' });
}

function throwIfAborted(signal) {
  if (signal.aborted) throw abortError();
}

function closedReceipt(stream) {
  return stream.closed ? Promise.resolve() : new Promise((resolve) => stream.once('close', resolve));
}

// A hit refreshes the entry's mtime (LRU order), but a shared 4 GiB cache does not need 5 s LRU
// granularity: touching at most once per minute per file drops mtime-only writes by ~12x while keeping
// the eviction order of multi-GB entries unchanged.
const TOUCH_MIN_INTERVAL_MS = 60_000;

function createDecodedFrameCache({ withDecoder, cacheRoot, cacheMax, now, frameFile, pruneCache, codeError, cacheTempPath }) {
  const entries = new Map();
  // The temp-naming rule lives in transcript-cache-temps.js (the sync writer in transcript-source
  // shares it). It is injected at construction so the module graph stays acyclic; the lazy fallback is
  // for direct constructors (tests) that call this factory without transcript-source in the loop.
  const tempPathFor = cacheTempPath || require('./transcript-cache-temps').cacheTempPath;

  function removeEntry(entry) {
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
  }

  function checkCap(size, max) {
    if (size > max) throw codeError('CACHE_TOO_SMALL', `frame of ${size} bytes exceeds the ${max}-byte cache cap`);
  }

  async function touch(handle, opts) {
    const st = await handle.stat();
    const at = now(opts);
    // The inode's mtime IS the last-touch record: entries are dropped from the map when their last
    // lease closes, so anything in memory would reset on every acquisition cycle (model-sync, 5 s).
    if (at - st.mtimeMs < TOUCH_MIN_INTERVAL_MS) return; // fresh enough: a touch this minute already happened
    const when = new Date(at);
    await handle.utimes(when, when);
  }

  async function unlinkTemp(entry) {
    if (!entry.tmp) return;
    try {
      await fs.promises.unlink(entry.tmp);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err; // expected: rename already consumed this owned temp
    }
    entry.tmp = null;
  }

  async function closeHandle(entry) {
    const handle = entry.handle;
    entry.handle = null;
    if (handle) await handle.close();
  }

  async function tryHit(entry) {
    let handle;
    try {
      handle = await fs.promises.open(entry.file, 'r');
    } catch (err) {
      if (err && err.code === 'ENOENT') return false;
      throw err;
    }
    try {
      const st = await handle.stat();
      if (!st.isFile() || (!entry.unknownLength && st.size !== entry.expectedLength)) return false;
      checkCap(st.size, entry.max);
      throwIfAborted(entry.controller.signal);
      await touch(handle, entry.opts);
      entry.handle = handle;
      entry.size = st.size;
      handle = null;
      return true;
    } finally {
      if (handle) await handle.close();
    }
  }

  async function fill(entry) {
    const signal = entry.controller.signal;
    throwIfAborted(signal);
    // Another isolate may have published while this entry waited for shared decoder admission.
    if (await tryHit(entry)) return;
    throwIfAborted(signal);
    entry.state = 'filling';
    await fs.promises.mkdir(path.dirname(entry.file), { recursive: true });
    throwIfAborted(signal);
    // One naming rule for both writers, owned by transcript-cache-temps.js (pid + threadId), so a
    // temp stranded by a terminated read-pool thread is attributable to the thread that wrote it.
    entry.tmp = tempPathFor(entry.file);
    const decoder = (entry.opts.decoderFactory || decodeFrame)(entry.archive.path, entry.frame);
    const decoderClosed = closedReceipt(decoder);
    let total = 0;
    const count = new Transform({
      transform(chunk, encoding, callback) {
        total += chunk.length;
        if (entry.unknownLength && total > entry.max) {
          callback(codeError('CACHE_TOO_SMALL', `frame exceeds the ${entry.max}-byte cache cap`));
        } else if (!entry.unknownLength && total > entry.expectedLength) {
          callback(codeError('ARCHIVE_VERIFY_FAILED', `frame ${entry.index} decoded past its indexed length`));
        } else {
          callback(null, chunk);
        }
      },
    });
    const writer = fs.createWriteStream(entry.tmp, { flags: 'wx' });
    const writerClosed = closedReceipt(writer);
    try {
      // The codec reaches its natural end here: checksum failures in the tail must still fail fill.
      await pipeline(decoder, count, writer, { signal });
    } finally {
      decoder.destroy();
      writer.destroy();
      await Promise.all([decoderClosed, writerClosed]);
      // Decoder.close alone does not prove the codec's archive input fd has closed.
      await waitForDecodedFrameClose(decoder);
    }
    throwIfAborted(signal);
    const handle = await fs.promises.open(entry.tmp, 'r');
    entry.handle = handle;
    const st = await handle.stat();
    if (!entry.unknownLength && st.size !== entry.expectedLength) {
      throw codeError('ARCHIVE_VERIFY_FAILED', `frame ${entry.index} decoded to ${st.size} bytes, expected ${entry.expectedLength}`);
    }
    checkCap(st.size, entry.max);
    throwIfAborted(signal);
    // Open BEFORE rename: even immediate cross-isolate pruning cannot revoke this inode.
    await fs.promises.rename(entry.tmp, entry.file);
    entry.tmp = null;
    entry.size = st.size;
    await touch(handle, entry.opts);
    await pruneCache({ ...entry.opts, cacheDir: entry.root }, entry.file);
  }

  async function populate(entry) {
    try {
      if (!await tryHit(entry)) await withDecoder(() => fill(entry), entry.controller.signal);
      throwIfAborted(entry.controller.signal);
      entry.state = 'ready';
    } catch (err) {
      entry.state = 'failed';
      removeEntry(entry);
      try {
        await closeHandle(entry);
      } finally {
        // Cleanup touches only this attempt's unique temp, never the final publication pathname.
        await unlinkTemp(entry);
      }
      throw err;
    }
  }

  function release(entry) {
    entry.refs -= 1;
    if (entry.refs > 0) return Promise.resolve();
    removeEntry(entry);
    entry.controller.abort();
    entry.cleanup = (async () => {
      try {
        await entry.population;
      } catch {
        // expected: populate owns failed/aborted attempt cleanup; release only waits for settlement
      }
      // An acquisition may be aborted while its ready-handle touch is pending. Its reservation is
      // released immediately, but the final handle owner must await those already-started operations.
      await Promise.allSettled([...entry.touches]);
      await closeHandle(entry);
      await unlinkTemp(entry);
    })();
    return entry.cleanup;
  }

  function acquireDecodedFrame(archive, index, opts = {}) {
    const signal = opts.signal;
    if (signal && signal.aborted) return Promise.reject(abortError());
    const frame = archive.frames[index];
    const expectedLength = Number(frame[1]);
    const max = cacheMax(opts);
    try {
      if (frame[1] !== -1) checkCap(expectedLength, max);
    } catch (err) {
      return Promise.reject(err);
    }
    const root = path.resolve(cacheRoot(opts));
    const key = JSON.stringify([root, archive.cacheKey, index, frame[1]]);
    let entry = entries.get(key);
    const fresh = !entry;
    if (fresh) {
      entry = {
        key, root, archive, index, frame, expectedLength, unknownLength: frame[1] === -1,
        max, opts, file: frameFile(root, archive.cacheKey, index), tmp: null,
        refs: 0, controller: new AbortController(), handle: null, size: null,
        state: 'queued', population: null, cleanup: null, touches: new Set(),
      };
      entries.set(key, entry);
    }
    // Map insertion AND this reservation precede the first await/population IO.
    entry.refs += 1;
    if (fresh) entry.population = populate(entry);

    return new Promise((resolve, reject) => {
      let settled = false;
      let released = false;
      let closing;
      const close = () => {
        if (!released) { released = true; closing = release(entry); }
        return closing;
      };
      const detach = () => { if (signal) signal.removeEventListener('abort', onAbort); };
      function fail(err) {
        if (settled) return;
        settled = true;
        detach();
        close().then(() => reject(err), reject);
      }
      function onAbort() { fail(abortError()); }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      // Handles an abort immediately before the listener was installed, without two releases.
      if (signal && signal.aborted) { onAbort(); return; }
      entry.population.then(async () => {
        if (settled) return;
        try {
          if (signal && signal.aborted) throw abortError();
          checkCap(entry.size, max); // every waiter enforces its own cap, including ready entries
          const touched = touch(entry.handle, opts); // retain touch-on-EVERY-hit LRU, using this caller's clock
          entry.touches.add(touched);
          try { await touched; }
          finally { entry.touches.delete(touched); }
          if (signal && signal.aborted) throw abortError();
        } catch (err) {
          fail(err);
          return;
        }
        if (settled) return; // abort during touch already released this reservation exactly once
        settled = true;
        detach();
        resolve({ handle: entry.handle, size: entry.size, close });
      }, fail);
    });
  }

  return { acquireDecodedFrame };
}

module.exports = { createDecodedFrameCache, TOUCH_MIN_INTERVAL_MS };
