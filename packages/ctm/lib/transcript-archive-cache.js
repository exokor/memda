'use strict';

// The archive frame cache and the Codex `.zst` sibling index, hand-split out of
// lib/transcript-source.js. This is the layer that owns
// <dataDir>/transcript-archive-cache/<cacheKey>/<frameIndex>.bin: its bounded mtime-LRU eviction,
// the at-most-DECODER_LIMIT cold-frame decoder queue, the request-scoped decode-budget ledger, and
// the ONE-frame view of a headerless `.zst` sibling. lib/transcript-source.js requires it back and
// re-exports every name below, so no caller changes; nothing here requires that module, so the split
// adds no cycle.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { decompressParams } = require('./transcript-archive-codec');
const { getDataDir } = require('./data-dir');
const { createDecodedFrameCache, TOUCH_MIN_INTERVAL_MS } = require('./transcript-frame-cache');
const cacheTemps = require('./transcript-cache-temps');

const CACHE_DIR_NAME = 'transcript-archive-cache';
const DEFAULT_CACHE_MAX_BYTES = 4 * 1024 * 1024 * 1024;
const SIBLING_MEMO_MAX = 512;
const _siblingMemo = new Map(); // cacheKey -> frames
/*
 * The SAME private constructor, with bounded TYPED detail for budget refusals.
 *
 * Every archive budget refusal already shares one code (ARCHIVE_BUDGET_EXCEEDED) across three very
 * different situations -- a frame the policy can never admit, an aggregate that a FRESH request ledger
 * would admit, and an unknown-length frame -- so a consumer could only guess from the message text or
 * from how many bytes it happened to have read first. Consumers must not guess: `extra` carries the
 * bounded kind (frame_decoded | frame_unknown | decoded_total | compressed_total) and whether a fresh
 * fixed ledger would admit this frame. Codes, messages and limits are unchanged, and no public API,
 * endpoint or option is added.
 */
function _codeError(code, message, extra = null) {
  const err = new Error(message);
  err.code = code;
  if (extra && typeof extra === 'object') {
    if (typeof extra.archiveBudgetKind === 'string') err.archiveBudgetKind = extra.archiveBudgetKind;
    // A bounded boolean OR an explicit null (null = "fit under a fresh ledger is UNPROVEN"), copied
    // as written so consumers can tell it apart from an absent property.
    if (extra.retryableWithFreshLedger === null || typeof extra.retryableWithFreshLedger === 'boolean') {
      err.retryableWithFreshLedger = extra.retryableWithFreshLedger;
    }
  }
  return err;
}

function _cacheRoot(opts) {
  return (opts && opts.cacheDir) || path.join(getDataDir(), CACHE_DIR_NAME);
}
function _cacheMax(opts) {
  const n = Number(opts && opts.cacheMaxBytes);
  return n > 0 ? n : DEFAULT_CACHE_MAX_BYTES;
}
function _now(opts) {
  return opts && typeof opts.now === 'function' ? opts.now() : Date.now();
}
function _sha(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}
function _frameFile(root, key, index) {
  return path.join(root, key, `${index}.bin`);
}

// The cache root is this module's to know (CACHE_DIR_NAME under getDataDir()); every reclaimer entry
// point takes it as `cacheDir`. Delegated so the sweep's rules live in exactly one module.
const _cacheTempsOpts = (opts) => ({ ...opts, cacheDir: (opts && opts.cacheDir) || _cacheRoot(opts) });
const cacheTempPath = cacheTemps.cacheTempPath;
const CACHE_TEMP_RE = cacheTemps.CACHE_TEMP_RE;
const CACHE_TEMP_STALE_MS = cacheTemps.CACHE_TEMP_STALE_MS;
const CACHE_TEMP_SWEEP_INTERVAL_MS = cacheTemps.CACHE_TEMP_SWEEP_INTERVAL_MS;
const sweepStaleCacheTempsAsync = (opts = {}) => cacheTemps.sweepStaleCacheTempsAsync(_cacheTempsOpts(opts));
const removeCacheTempsForThreadAsync = (pid, tid, opts = {}) => cacheTemps.removeCacheTempsForThreadAsync(pid, tid, _cacheTempsOpts(opts));
// ---------------------------------------------------------------------------------------------
// Codex `.zst` sibling: frame header content size.

// Frame_Content_Size from a zstd frame header, or null when absent / not a zstd frame.
function zstdContentSize(buf) {
  if (!buf || buf.length < 6 || buf.readUInt32LE(0) !== 0xfd2fb528) return null;
  const fhd = buf[4];
  const fcsFlag = fhd >> 6;
  const single = (fhd >> 5) & 1;
  let off = 5 + (single ? 0 : 1) + [0, 1, 2, 4][fhd & 3];
  const fcsSize = fcsFlag === 0 ? (single ? 1 : 0) : [0, 2, 4, 8][fcsFlag];
  if (!fcsSize || buf.length < off + fcsSize) return null;
  if (fcsSize === 1) return buf[off];
  if (fcsSize === 2) return buf.readUInt16LE(off) + 256;
  if (fcsSize === 4) return buf.readUInt32LE(off);
  const big = buf.readBigUInt64LE(off);
  return big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : null;
}

function _siblingKey(zstPath, st) {
  return _sha(`${zstPath}\0${st.size}\0${Math.round(st.mtimeMs)}`);
}
function _rememberSibling(key, frames) {
  _siblingMemo.delete(key);
  _siblingMemo.set(key, frames);
  if (_siblingMemo.size > SIBLING_MEMO_MAX) _siblingMemo.delete(_siblingMemo.keys().next().value);
}

async function _readHeader(zstPath) {
  const fh = await fs.promises.open(zstPath, 'r');
  try {
    const buf = Buffer.alloc(18);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

async function _siblingAsync(logical, opts) {
  // `learnSiblingLength: false` (the bounded prefix reader) never decodes a headerless
  // sibling to learn its size: frames keep uLen = -1 (unknown) and the caller reads a short prefix.
  const learnLength = opts.learnSiblingLength !== false;
  const zstPath = `${logical}.zst`;
  let st;
  try {
    st = await fs.promises.stat(zstPath);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
  if (!st.isFile()) return null;
  const key = _siblingKey(zstPath, st);
  let frames = _siblingMemo.get(key);
  if (!frames) {
    const fcs = zstdContentSize(await _readHeader(zstPath));
    frames = [[0, fcs === null ? -1 : fcs, 0, st.size]];
    if (fcs === null && learnLength) {
      // No content size in the header: decode once into the cache to learn the logical length.
      const archive = { path: zstPath, frames, cacheKey: key };
      const lease = await acquireDecodedFrame(archive, 0, opts);
      try {
        frames = [[0, lease.size, 0, st.size]];
      } finally {
        await lease.close();
      }
    }
    // Only a KNOWN length is memoized: caching a -1 (an unknown-length prefix probe) would poison
    // the shared memo for later full readers.
    if (frames[0][1] >= 0) _rememberSibling(key, frames);
  }
  return {
    state: 'archived',
    plainPath: null,
    archive: { path: zstPath, frames, cacheKey: key },
    size: frames[0][1],
    mtimeMs: st.mtimeMs,
    birthtimeMs: st.birthtimeMs,
    dev: st.dev,
    ino: st.ino,
    sha256: null,
  };
}
// ---------------------------------------------------------------------------------------------
// Frame cache: <root>/<cacheKey>/<frameIndex>.bin, bounded, touch-on-hit LRU by mtime.

async function _listCache(root) {
  const files = [];
  let dirs;
  try {
    dirs = await fs.promises.readdir(root, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return files;
    throw err;
  }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    let names;
    try {
      names = await fs.promises.readdir(path.join(root, dir.name));
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    for (const name of names) {
      if (!name.endsWith('.bin')) continue;
      const file = path.join(root, dir.name, name);
      try {
        const st = await fs.promises.stat(file);
        files.push({ file, size: st.size, mtimeMs: st.mtimeMs });
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err; // else: evicted by a concurrent prune
      }
    }
  }
  return files;
}

function _evictionList(files, max, keepFile) {
  let total = files.reduce((sum, f) => sum + f.size, 0);
  const doomed = [];
  for (const f of files.filter((x) => x.file !== keepFile).sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (total <= max) break;
    doomed.push(f.file);
    total -= f.size;
  }
  return doomed;
}

async function _pruneCache(opts, keepFile) {
  await sweepStaleCacheTempsAsync(opts);
  const doomed = _evictionList(await _listCache(_cacheRoot(opts)), _cacheMax(opts), keepFile);
  for (const file of doomed) {
    await fs.promises.unlink(file).catch((err) => {
      if (!err || err.code !== 'ENOENT') throw err;
    });
  }
}

// At most DECODER_LIMIT cold-frame decoders exist at once; the rest wait. A released slot is handed
// straight to the next waiter so the live count never exceeds the limit.
const DECODER_LIMIT = 2;
let _decodersActive = 0;
const _decoderWaiters = [];

function _abortError() {
  return Object.assign(new Error('transcript prefix read aborted'), { name: 'AbortError' });
}

// Optional AbortSignal support (composer transcript isolation): a queued waiter that is
// aborted removes itself WITHOUT taking or leaking a slot; an active holder's release still hands
// its slot straight to the next live waiter.
async function _withDecoder(fn, signal) {
  if (signal && signal.aborted) throw _abortError();
  if (_decodersActive < DECODER_LIMIT) {
    _decodersActive += 1;
  } else {
    await new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null };
      if (signal) {
        waiter.onAbort = () => {
          const i = _decoderWaiters.indexOf(waiter);
          if (i >= 0) _decoderWaiters.splice(i, 1);
          reject(_abortError());
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      _decoderWaiters.push(waiter);
    });
  }
  try {
    if (signal && signal.aborted) throw _abortError();
    return await fn();
  } finally {
    const next = _decoderWaiters.shift();
    if (next) {
      if (next.onAbort) next.signal.removeEventListener('abort', next.onAbort);
      next.resolve();
    } else {
      _decodersActive -= 1;
    }
  }
}

const { acquireDecodedFrame } = createDecodedFrameCache({
  withDecoder: _withDecoder, cacheRoot: _cacheRoot, cacheMax: _cacheMax,
  now: _now, frameFile: _frameFile, pruneCache: _pruneCache, codeError: _codeError, cacheTempPath,
});
async function _statFile(p) {
  try {
    const st = await fs.promises.stat(p);
    return st.isFile() ? st : null;
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}

function _statFileSync(p) {
  try {
    const st = fs.statSync(p);
    return st.isFile() ? st : null;
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}

function _readHeaderSync(zstPath) {
  const fd = fs.openSync(zstPath, 'r');
  try {
    const buf = Buffer.alloc(18);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

function _readFileRangeSync(file, from, to) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(to - from);
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, from + got);
      if (n <= 0) break;
      got += n;
    }
    return got === buf.length ? buf : buf.subarray(0, got);
  } finally {
    fs.closeSync(fd);
  }
}
// ---------------------------------------------------------------------------------------------
// Optional bounded-decode contract. A caller that passes any of the three byte budgets gets a
// request-scoped ledger that admits each frame ONCE and refuses, before any compressed read or
// decompression, a request whose union of touched frames would exceed the budget. With no options at
// all every value stays null (= unlimited, today's behaviour) and the ledger is absent, so the legacy
// exports and the default `fileOps` are byte-for-byte unchanged.
const LEDGER = Symbol('transcriptDecodeLedger');
const BUDGET_OPTION_NAMES = ['maxDecodeFrameBytes', 'maxDecodedBytesTotal', 'maxCompressedBytesTotal'];

function _positiveSafeIntegerOption(value, name) {
  // Omitted means unlimited; an explicit null is a mistake, not an omission, so it is refused.
  if (value === undefined) return null;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw _codeError('INVALID_OPTION', `${name} must be a positive safe integer`);
  }
  return value;
}

/** Validates and normalizes the bounded options. Throws INVALID_OPTION before any I/O. */
function _normalizeDecodeBudget(options) {
  if (options === undefined || options === null) return null;
  if (typeof options !== 'object') throw _codeError('INVALID_OPTION', 'fileOps options must be an object');
  const supplied = BUDGET_OPTION_NAMES.some((name) => options[name] !== undefined) || options.allowUnknownFrameSize !== undefined;
  if (!supplied) return null;
  if (options.allowUnknownFrameSize !== undefined && typeof options.allowUnknownFrameSize !== 'boolean') {
    throw _codeError('INVALID_OPTION', 'allowUnknownFrameSize must be a boolean');
  }
  return {
    maxDecodeFrameBytes: _positiveSafeIntegerOption(options.maxDecodeFrameBytes, 'maxDecodeFrameBytes'),
    maxDecodedBytesTotal: _positiveSafeIntegerOption(options.maxDecodedBytesTotal, 'maxDecodedBytesTotal'),
    maxCompressedBytesTotal: _positiveSafeIntegerOption(options.maxCompressedBytesTotal, 'maxCompressedBytesTotal'),
    allowUnknownFrameSize: options.allowUnknownFrameSize !== false,
  };
}

const _ledgerOf = (opts) => (opts && opts[LEDGER]) || null;

/**
 * Attaches a fresh request-scoped ledger when the caller supplied bounded options directly (no ledger
 * yet). Validation happens here, before any I/O. An option-less call — every legacy caller — is
 * returned unchanged, so no ledger exists and nothing about today's behaviour moves.
 */
function _withBudget(opts) {
  if (!opts || typeof opts !== 'object' || opts[LEDGER]) return opts;
  const budget = _normalizeDecodeBudget(opts);
  if (!budget) return opts;
  return { ...opts, [LEDGER]: { budget, frames: new Set(), learnedDecoded: new Set(), decoded: 0, compressed: 0 } };
}

/** The ledger's budget, or null for an unbounded (legacy) call. */
function _budgetOf(opts) {
  const ledger = _ledgerOf(opts);
  return ledger ? ledger.budget : null;
}

/**
 * Frame metadata is caller-supplied (a manifest `frames_json` column), so it is validated before it is
 * trusted: four safe integers, non-negative logical/compressed offsets, positive lengths, and a
 * compressed span that lies inside the archive. `physicalSize` is the archive's on-disk size.
 */
function _frameMeta(archive, index, physicalSize, { allowUnknownLength = false } = {}) {
  const frame = archive.frames[index];
  if (!Array.isArray(frame) || frame.length < 4) throw _codeError('ARCHIVE_INDEX_INVALID', `frame ${index} is not a frame tuple`);
  // A manifest column is untrusted input: require real numbers, never a string or a boolean that
  // Number() would silently coerce into a plausible offset.
  if (!frame.slice(0, 4).every((v) => typeof v === 'number')) {
    throw _codeError('ARCHIVE_INDEX_INVALID', `frame ${index} is not a tuple of numbers`);
  }
  const [uOff, uLen, cOff, cLen] = frame;
  if (!Number.isSafeInteger(uOff) || uOff < 0) throw _codeError('ARCHIVE_INDEX_INVALID', `frame ${index} has an invalid logical offset`);
  if (!Number.isSafeInteger(cOff) || cOff < 0) throw _codeError('ARCHIVE_INDEX_INVALID', `frame ${index} has an invalid compressed offset`);
  if (!Number.isSafeInteger(cLen) || cLen <= 0) throw _codeError('ARCHIVE_INDEX_INVALID', `frame ${index} has an invalid compressed length`);
  if (!Number.isSafeInteger(cOff + cLen)) throw _codeError('ARCHIVE_INDEX_INVALID', `frame ${index} compressed span overflows a safe integer`);
  if (cOff + cLen > physicalSize) throw _codeError('ARCHIVE_INDEX_INVALID', `frame ${index} compressed span [${cOff}, ${cOff + cLen}) is outside the ${physicalSize}-byte archive`);
  const knownLength = !allowUnknownLength;
  if (knownLength && (!Number.isSafeInteger(uLen) || uLen <= 0)) throw _codeError('ARCHIVE_INDEX_INVALID', `frame ${index} has an invalid logical length`);
  if (knownLength && !Number.isSafeInteger(uOff + uLen)) throw _codeError('ARCHIVE_INDEX_INVALID', `frame ${index} logical span overflows a safe integer`);
  return { uOff, uLen, cOff, cLen, knownLength };
}

/** Refuses, before any read or decode, a frame the request budget cannot admit. Idempotent per frame. */
function _admitFrame(ledger, key, meta) {
  const { maxDecodeFrameBytes, maxDecodedBytesTotal, maxCompressedBytesTotal } = ledger.budget;
  // The per-frame cap is a property of the frame, not of the request: check it on every admission,
  // so a known-length frame that follows an unknown-length view of the same frame is still refused.
  if (meta.knownLength && maxDecodeFrameBytes !== null && meta.uLen > maxDecodeFrameBytes) {
    // The FRAME itself is inadmissible under the fixed policy: a fresh ledger refuses it too.
    throw _codeError('ARCHIVE_BUDGET_EXCEEDED', `frame of ${meta.uLen} bytes exceeds the ${maxDecodeFrameBytes}-byte per-frame budget`,
      { archiveBudgetKind: 'frame_decoded', retryableWithFreshLedger: false });
  }
  if (ledger.frames.has(key)) return;
  if (meta.knownLength && maxDecodedBytesTotal !== null && ledger.decoded + meta.uLen > maxDecodedBytesTotal) {
    // The frame passed the per-frame cap above, so only the CUMULATIVE total refused it: a fresh ledger
    // (one frame's worth of budget) admits it.
    throw _codeError('ARCHIVE_BUDGET_EXCEEDED', `decoded total ${ledger.decoded + meta.uLen} bytes exceeds the ${maxDecodedBytesTotal}-byte budget`,
      // Per-frame cap and aggregate are INDEPENDENT options: a frame under the per-frame cap can still be
      // larger than the whole aggregate, so "a fresh ledger would admit it" is measured, not assumed.
      // A fresh ledger must also fit the COMPRESSED cap: decoded and compressed budgets are independent.
      { archiveBudgetKind: 'decoded_total',
        retryableWithFreshLedger: meta.uLen <= maxDecodedBytesTotal
          && (maxCompressedBytesTotal === null || meta.cLen <= maxCompressedBytesTotal) });
  }
  if (maxCompressedBytesTotal !== null && ledger.compressed + meta.cLen > maxCompressedBytesTotal) {
    throw _codeError('ARCHIVE_BUDGET_EXCEEDED', `compressed total ${ledger.compressed + meta.cLen} bytes exceeds the ${maxCompressedBytesTotal}-byte budget`,
      { archiveBudgetKind: 'compressed_total', retryableWithFreshLedger: meta.cLen <= maxCompressedBytesTotal });
  }
  ledger.frames.add(key);
  if (meta.knownLength) ledger.decoded += meta.uLen;
  ledger.compressed += meta.cLen;
}

/**
 * An unknown-length frame (a headerless `.zst` sibling) can only be charged once the decode reveals its
 * size. Charged once per frame, and checked before the bytes are written to the cache.
 */
function _chargeLearnedDecoded(ledger, key, decodedBytes) {
  if (ledger.learnedDecoded.has(key)) return;
  const { maxDecodeFrameBytes, maxDecodedBytesTotal } = ledger.budget;
  if (maxDecodeFrameBytes !== null && decodedBytes > maxDecodeFrameBytes) {
    throw _codeError('ARCHIVE_BUDGET_EXCEEDED', `frame of ${decodedBytes} bytes exceeds the ${maxDecodeFrameBytes}-byte per-frame budget`,
      { archiveBudgetKind: 'frame_decoded', retryableWithFreshLedger: false });
  }
  if (maxDecodedBytesTotal !== null && ledger.decoded + decodedBytes > maxDecodedBytesTotal) {
    throw _codeError('ARCHIVE_BUDGET_EXCEEDED', `decoded total ${ledger.decoded + decodedBytes} bytes exceeds the ${maxDecodedBytesTotal}-byte budget`,
      { archiveBudgetKind: 'decoded_total', retryableWithFreshLedger: decodedBytes <= maxDecodedBytesTotal });
  }
  ledger.learnedDecoded.add(key);
  ledger.decoded += decodedBytes;
}

function _decodeFrameSync(archive, index, opts, learnLength) {
  const root = _cacheRoot(opts);
  const file = _frameFile(root, archive.cacheKey, index);
  const frame = archive.frames[index];
  const uLen = Number(frame[1]);
  const ledger = _ledgerOf(opts);
  let perFrameMax = null;
  if (ledger) {
    // The bounded caller's budget is checked against real metadata before the cache is consulted, so a
    // warm (cached) frame is charged exactly once and a refused frame is never read or decompressed.
    const physical = _statFileSync(archive.path);
    const meta = _frameMeta(archive, index, physical ? physical.size : 0, { allowUnknownLength: Boolean(learnLength) });
    _admitFrame(ledger, `${archive.cacheKey}:${index}`, meta);
    perFrameMax = ledger.budget.maxDecodeFrameBytes;
  }
  const hit = _statFileSync(file);
  if (hit && (learnLength || hit.size === uLen)) {
    // The cached bytes are this request's decoded bytes: charge them before returning, so a warm
    // cache hit is accounted for exactly like a cold decode would be.
    if (ledger && learnLength) _chargeLearnedDecoded(ledger, `${archive.cacheKey}:${index}`, hit.size);
    // Same rule as the async cache's touch: the hit's own mtime is the last-touch record, so a
    // file touched in the last minute is left alone instead of paying a utimes write per read.
    const at = _now(opts);
    if (at - hit.mtimeMs >= TOUCH_MIN_INTERVAL_MS) {
      const when = new Date(at);
      fs.utimesSync(file, when, when);
    }
    return file;
  }
  const max = _cacheMax(opts);
  if (!learnLength && uLen > max) throw _codeError('CACHE_TOO_SMALL', `frame of ${uLen} bytes exceeds the ${max}-byte cache cap`);
  // A KNOWN length was already admitted (and charged) by _admitFrame, aggregate included, so its decode
  // is bounded only by the per-frame cap. Subtracting the aggregate again here would charge this frame
  // twice and shrink its own budget. An UNKNOWN length is deferred to _chargeLearnedDecoded after the
  // decode, so bound the decode by whatever decoded budget is left, refusing before the body is read.
  const remainingDecoded = learnLength && ledger && ledger.budget.maxDecodedBytesTotal !== null
    ? Math.max(0, ledger.budget.maxDecodedBytesTotal - ledger.decoded)
    : Number.POSITIVE_INFINITY;
  if (learnLength && ledger && remainingDecoded <= 0) {
    /*
     * An UNKNOWN-length frame with no remaining budget. Its size was never learned, so "it cannot fit a
     * fresh ledger" is NOT knowable: this is aggregate exhaustion with UNPROVEN fit, and it is explicitly
     * distinct from the policy denial below (allowUnknownFrameSize:false), which IS a proved refusal.
     * `null` is the conservative third state -- unknown/transient, never a terminal refusal verdict.
     */
    throw _codeError('ARCHIVE_BUDGET_EXCEEDED', 'no decoded-byte budget remains for this frame',
      { archiveBudgetKind: 'decoded_total', retryableWithFreshLedger: null });
  }
  const compressed = _readFileRangeSync(archive.path, Number(frame[2]), Number(frame[2]) + Number(frame[3]));
  const budgetMax = perFrameMax === null ? Number.POSITIVE_INFINITY : Math.max(1, perFrameMax);
  const bytes = zlib.zstdDecompressSync(compressed, {
    params: decompressParams(),
    maxOutputLength: Math.min(learnLength ? max : Math.max(1, uLen), budgetMax, remainingDecoded),
  });
  if (!learnLength && bytes.length !== uLen) throw _codeError('ARCHIVE_VERIFY_FAILED', `frame ${index} decoded to ${bytes.length} bytes, expected ${uLen}`);
  if (ledger && learnLength) _chargeLearnedDecoded(ledger, `${archive.cacheKey}:${index}`, bytes.length);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = cacheTempPath(file);
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (err) {
    // This write is synchronous inside whatever isolate called it, so nothing else can clean up
    // after a failed publish -- and a caller killed right here (read pool terminate) never gets to.
    // Unlink the temp, then rethrow the ORIGINAL error unchanged.
    try {
      fs.unlinkSync(tmp);
    } catch (cleanupErr) {
      if (!cleanupErr || cleanupErr.code !== 'ENOENT') {
        console.warn(`[transcript-cache] temp cleanup failed for ${tmp}: ${cleanupErr?.message || cleanupErr}`);
      } // else: the write failed before creating the temp -- nothing to remove
    }
    throw err;
  }
  const when = new Date(_now(opts));
  fs.utimesSync(file, when, when);
  _pruneCacheSync(opts, file);
  return file;
}

function _pruneCacheSync(opts, keepFile) {
  const root = _cacheRoot(opts);
  const files = [];
  let dirs;
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    for (const name of fs.readdirSync(path.join(root, dir.name))) {
      if (!name.endsWith('.bin')) continue;
      const file = path.join(root, dir.name, name);
      const st = _statFileSync(file);
      if (st) files.push({ file, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
  for (const file of _evictionList(files, _cacheMax(opts), keepFile)) {
    try {
      fs.unlinkSync(file);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
  }
}

function _siblingSync(logical, opts) {
  const zstPath = `${logical}.zst`;
  const st = _statFileSync(zstPath);
  if (!st) return null;
  const budget = _budgetOf(opts);
  if (budget && !budget.allowUnknownFrameSize) {
    // Inspect the ACTUAL <=18-byte frame header before the memo/cache: a legacy resolve may already have
    // memoized a length learned by decoding, and that must not admit an unknown-size frame here.
    const fcs = zstdContentSize(_readHeaderSync(zstPath));
    if (fcs === null) {
      throw _codeError('ARCHIVE_BUDGET_EXCEEDED', `${zstPath} has no frame content size and allowUnknownFrameSize is false`,
        { archiveBudgetKind: 'frame_unknown', retryableWithFreshLedger: false });
    }
  }
  const key = _siblingKey(zstPath, st);
  let frames = _siblingMemo.get(key);
  if (!frames) {
    const fcs = zstdContentSize(_readHeaderSync(zstPath));
    frames = [[0, fcs === null ? -1 : fcs, 0, st.size]];
    if (fcs === null) {
      const file = _decodeFrameSync({ path: zstPath, frames, cacheKey: key }, 0, opts, true);
      frames = [[0, fs.statSync(file).size, 0, st.size]];
    }
    _rememberSibling(key, frames);
  }
  return { state: 'archived', plainPath: null, archive: { path: zstPath, frames, cacheKey: key }, size: frames[0][1], mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs, dev: st.dev, ino: st.ino, sha256: null };
}


module.exports = {
  CACHE_DIR_NAME,
  DEFAULT_CACHE_MAX_BYTES,
  SIBLING_MEMO_MAX,
  _siblingMemo,
  _codeError,
  _cacheRoot,
  _cacheMax,
  _now,
  _sha,
  _frameFile,
  _cacheTempsOpts,
  cacheTempPath,
  CACHE_TEMP_RE,
  CACHE_TEMP_STALE_MS,
  CACHE_TEMP_SWEEP_INTERVAL_MS,
  sweepStaleCacheTempsAsync,
  removeCacheTempsForThreadAsync,
  zstdContentSize,
  _siblingKey,
  _rememberSibling,
  _readHeader,
  _siblingAsync,
  _listCache,
  _evictionList,
  _pruneCache,
  DECODER_LIMIT,
  _decodersActive,
  _decoderWaiters,
  _abortError,
  _withDecoder,
  acquireDecodedFrame,
  _statFile,
  _statFileSync,
  _readHeaderSync,
  _readFileRangeSync,
  LEDGER,
  BUDGET_OPTION_NAMES,
  _positiveSafeIntegerOption,
  _normalizeDecodeBudget,
  _ledgerOf,
  _withBudget,
  _budgetOf,
  _frameMeta,
  _admitFrame,
  _chargeLearnedDecoded,
  _decodeFrameSync,
  _pruneCacheSync,
  _siblingSync,
};
