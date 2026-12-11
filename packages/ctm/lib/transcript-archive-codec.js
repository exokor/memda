'use strict';

// Archive codec: pure, no database.
//
// One archive file = N independent zstd frames (level 3, 128 MiB window, long-distance matching,
// checksum on). A frame is cut after the first '\n' at or after `frameInputBytes` (1 GiB in
// production) so every frame BEGINS on a line boundary and a range read needs only the frames it
// overlaps. A frame therefore always ENDS on a line boundary too, except the last frame of a file
// whose final line has no newline. A single line longer than the frame size cannot be split without
// giving up line-aligned starts, so it stretches its frame past the target (documented, not capped).
//
// Streaming: each frame flows through zlib.createZstdCompress chunk by chunk; memory is O(chunk).
// ZSTD_c_nbWorkers is never set (Node 25.2 / 26.10 -> ERR_STREAM_PUSH_AFTER_EOF).

const crypto = require('node:crypto');
const fs = require('node:fs');
const { pipeline } = require('node:stream');
const zlib = require('node:zlib');

const FRAME_INPUT_BYTES = 1 << 30;
const WINDOW_LOG = 27;
const LEVEL = 3;
const READ_CHUNK_BYTES = 1 << 20;

const NL = 0x0a;

// Counts the live zstd native
// contexts this module holds. A windowLog-27 zstd context is ~130-140 MiB of native memory that the
// isolate's process.memoryUsage cannot see, so a per-thread count is the only cheap
// attribution for it (worker_threads give each thread its own copy of this module state). Every
// createZstdCompress/createZstdDecompress below is tracked; a 'close' fires exactly once per stream
// (registered via once() BEFORE any early destroy(), so an empty-frame destroy() is counted too).
// Additive only: no decode/encode behaviour changes.
let _decodersCreated = 0;
let _decodersClosed = 0;

function _trackZstdContext(z) {
  _decodersCreated += 1;
  z.once('close', () => { _decodersClosed += 1; });
  return z;
}

/** Live zstd contexts (compressors + decompressors) created minus closed, never negative. */
function liveDecoderCount() {
  return Math.max(0, _decodersCreated - _decodersClosed);
}

/** Cumulative create/close counters for this thread; created === closed once every stream settles. */
function decoderCounters() {
  return { created: _decodersCreated, closed: _decodersClosed };
}

function _compressParams() {
  const c = zlib.constants;
  return {
    [c.ZSTD_c_compressionLevel]: LEVEL,
    [c.ZSTD_c_windowLog]: WINDOW_LOG,
    [c.ZSTD_c_enableLongDistanceMatching]: 1,
    [c.ZSTD_c_checksumFlag]: 1,
    [c.ZSTD_c_contentSizeFlag]: 1,
  };
}

function decompressParams() {
  return { [zlib.constants.ZSTD_d_windowLogMax]: WINDOW_LOG };
}

function _codeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// Resolves once `stream.write(buf)` is accepted (waits for 'drain' under backpressure).
function _write(stream, buf) {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    stream.once('error', onError);
    const ok = stream.write(buf, (err) => {
      if (err) { stream.removeListener('error', onError); reject(err); }
    });
    if (ok) { stream.removeListener('error', onError); resolve(); return; }
    stream.once('drain', () => { stream.removeListener('error', onError); resolve(); });
  });
}

function _finished(stream, event) {
  return new Promise((resolve, reject) => {
    stream.once(event, resolve);
    stream.once('error', reject);
  });
}

/** Resolves once a destroyed stream has emitted 'close' (immediately when it already has). */
function _closedStream(stream) {
  if (!stream || stream.closed) return Promise.resolve();
  return new Promise((resolve) => stream.once('close', resolve));
}

function _hashAndCount(state, chunk) {
  state.sha.update(chunk);
  state.size += chunk.length;
}

// Splits `chunk` into lines for `onLine`, carrying a partial line across chunks. `state.lineStart`
// is the byte offset of the first byte of the current (unterminated) line. Copies only the carried
// tail; a whole line inside one chunk is passed as a zero-copy subarray.
function _emitLines(state, chunk, onLine) {
  let pos = 0;
  for (;;) {
    const nl = chunk.indexOf(NL, pos);
    if (nl < 0) break;
    const head = chunk.subarray(pos, nl);
    const line = state.carry ? Buffer.concat([state.carry, head]) : head;
    state.carry = null;
    onLine(line, state.lineStart);
    state.lineStart = state.chunkBase + nl + 1;
    pos = nl + 1;
  }
  if (pos < chunk.length) {
    const rest = Buffer.from(chunk.subarray(pos));
    state.carry = state.carry ? Buffer.concat([state.carry, rest]) : rest;
  }
  state.chunkBase += chunk.length;
}

/**
 * Streams `srcPath` into a multi-frame zstd archive at `tmpPath` (created `wx`; the caller renames).
 * @returns {Promise<{ sha256: string, size: number, archiveBytes: number, archiveSha256: string,
 *   frames: number[][] }>} frames are [uOff, uLen, cOff, cLen].
 * @throws {Error} code SOURCE_CHANGED when the bytes read differ from `expectSize`.
 */
async function compressToFrames(srcPath, tmpPath, expectSize, onLine, options = {}) {
  const frameInputBytes = Number(options.frameInputBytes) > 0 ? Number(options.frameInputBytes) : FRAME_INPUT_BYTES;
  const src = { sha: crypto.createHash('sha256'), size: 0 };
  const arc = { sha: crypto.createHash('sha256'), size: 0 };
  const lines = onLine ? { carry: null, lineStart: 0, chunkBase: 0 } : null;
  const frames = [];
  const out = fs.createWriteStream(tmpPath, { flags: 'wx', highWaterMark: 4 << 20 });
  const outOpen = _finished(out, 'open'); // awaited on the very next statement block, so no rejection goes unobserved
  // ONE compressor serves every frame: Node does not release a finished zstd context until GC (each
  // windowLog-27 context is ~140 MiB native), so a context per frame grew RSS by ~140 MiB per GiB.
  // flush(ZSTD_e_end) closes the current frame; the next write starts an independent one on the same context.
  let z = null;
  let frame = null; // { uOff, cOff, uLen, cLen, endsOnNewline }

  const beginFrame = (uOff) => {
    frame = { uOff, cOff: arc.size, uLen: 0, cLen: 0, endsOnNewline: false };
    if (z) return;
    z = _trackZstdContext(zlib.createZstdCompress({ chunkSize: 1 << 20, params: _compressParams() }));
    z.on('data', (piece) => {
      arc.sha.update(piece);
      arc.size += piece.length;
      if (frame) frame.cLen += piece.length;
      if (!out.write(piece)) {
        z.pause();
        out.once('drain', () => z.resume());
      }
    });
  };
  const endFrame = async () => {
    if (!frame) return;
    const finishing = frame;
    await new Promise((resolve, reject) => {
      z.flush(zlib.constants.ZSTD_e_end, (err) => (err ? reject(err) : resolve()));
    });
    frames.push([finishing.uOff, finishing.uLen, finishing.cOff, finishing.cLen]);
    frame = null;
  };
  let failure = null;
  let created = false;
  try {
    await outOpen;
    created = true;
    const rs = fs.createReadStream(srcPath, { highWaterMark: READ_CHUNK_BYTES });
    for await (const chunk of rs) {
      if (src.size + chunk.length > expectSize) {
        throw _codeError('SOURCE_CHANGED', `source grew past the expected ${expectSize} bytes: ${srcPath}`);
      }
      if (lines) _emitLines(lines, chunk, onLine);
      let pos = 0;
      while (pos < chunk.length) {
        // A frame that reached its target exactly on a line end is already cut.
        if (frame && frame.uLen >= frameInputBytes && frame.endsOnNewline) await endFrame();
        const room = frame ? frameInputBytes - frame.uLen : frameInputBytes;
        if (room > 0) {
          const take = Math.min(room, chunk.length - pos);
          const piece = chunk.subarray(pos, pos + take);
          if (!frame) beginFrame(src.size + pos);
          frame.uLen += piece.length;
          frame.endsOnNewline = piece[piece.length - 1] === NL;
          await _write(z, piece);
          pos += take;
          continue;
        }
        // Frame is at/over its target: cut after the next newline, else keep extending it.
        const nl = chunk.indexOf(NL, pos);
        if (nl < 0) {
          frame.uLen += chunk.length - pos;
          frame.endsOnNewline = false;
          await _write(z, chunk.subarray(pos));
          pos = chunk.length;
        } else {
          frame.uLen += nl + 1 - pos;
          await _write(z, chunk.subarray(pos, nl + 1));
          pos = nl + 1;
          await endFrame();
        }
      }
      _hashAndCount(src, chunk);
    }
    if (src.size !== expectSize) {
      throw _codeError('SOURCE_CHANGED', `source is ${src.size} bytes, expected ${expectSize}: ${srcPath}`);
    }
    if (lines && lines.carry) onLine(lines.carry, lines.lineStart);
    await endFrame();
    if (z) z.destroy(); // not end(): that would append an empty trailing frame
    const closed = _finished(out, 'close');
    out.end();
    await closed;
  } catch (err) {
    failure = err;
  }
  if (failure) {
    if (z) z.destroy();
    out.destroy();
    if (!out.closed) await new Promise((resolve) => out.once('close', resolve));
    // The tmp file is ours (opened 'wx'); a partial archive must not be left for the caller to rename.
    if (created) {
      await fs.promises.unlink(tmpPath).catch((err) => {
        if (!err || err.code !== 'ENOENT') throw err;
      });
    }
    throw failure;
  }
  return {
    sha256: src.sha.digest('hex'),
    size: src.size,
    archiveBytes: arc.size,
    archiveSha256: arc.sha.digest('hex'),
    frames,
  };
}

/** One frame decoded as a stream (windowLogMax 27). Errors surface as 'error' on the returned stream. */
// The decoder stream alone does not prove the archive INPUT is closed: `z.destroy()` (and the 'close'
// event on `z`) can settle while the upstream fs.ReadStream is still being torn down. This WeakMap
// records, per returned decoder, the completion of the existing `pipeline(rs, z, cb)` -- which owns
// BOTH the input reader and the decoder -- so a caller can await the actual end of the whole decode
// lifecycle. It is a receipt of closure only; consumer errors still surface on `z` as before.
const _decoderCompletion = new WeakMap(); // z (Readable) -> Promise<void>
const _RESOLVED = Promise.resolve();

function decodeFrame(archivePath, frame) {
  const cOff = Number(frame[2]);
  const cLen = Number(frame[3]);
  const z = _trackZstdContext(zlib.createZstdDecompress({ params: decompressParams() }));
  if (!(cLen > 0)) {
    z.destroy(_codeError('ARCHIVE_VERIFY_FAILED', 'empty compressed frame'));
    return z;
  }
  const rs = fs.createReadStream(archivePath, { start: cOff, end: cOff + cLen - 1, highWaterMark: 1 << 20 });
  // Register the completion receipt BEFORE starting the pipeline, so a synchronous callback (or an
  // immediately-destroyed input) can never race the registration.
  let resolveCompletion;
  _decoderCompletion.set(z, new Promise((resolve) => { resolveCompletion = resolve; }));
  // pipeline destroys `z` with the read error, so the caller sees it on `z`; this callback only
  // records that the input reader and the decoder have both finished (success or error).
  // The callback fires on end/finish, which can precede the decoder's own 'close' -- so the receipt
  // waits for both streams to close, or a "finished" decode still held a live zstd context.
  pipeline(rs, z, () => { Promise.all([_closedStream(rs), _closedStream(z)]).then(resolveCompletion); });
  return z;
}

/**
 * Resolves when the decoder's whole decode pipeline (archive input reader + decoder) has finished.
 * A decoder produced by a custom `decoderFactory` has no registered pipeline, so this resolves
 * immediately -- the caller's own lifecycle owns such streams.
 */
function waitForDecodedFrameClose(decoder) {
  return _decoderCompletion.get(decoder) || _RESOLVED;
}

function _verifyError(message) {
  return _codeError('ARCHIVE_VERIFY_FAILED', message);
}

// Feeds each frame's compressed bytes to ONE decompressor (Node frees a finished zstd context only at
// GC, ~130 MiB native each at windowLog 27, so a decoder per frame would grow RSS by a context per GiB).
// A stream write callback fires once the chunk is fully processed and its output delivered, so after a
// frame's last compressed byte the running output count must equal that frame's end offset exactly.
async function _verifyFrames(archivePath, list, sha) {
  const z = _trackZstdContext(zlib.createZstdDecompress({ params: decompressParams() }));
  let got = 0;
  let streamError = null;
  const waiters = new Set();
  z.on('data', (piece) => { got += piece.length; sha.update(piece); });
  z.on('error', (err) => {
    streamError = err;
    for (const reject of waiters) reject(err);
  });
  // Runs `start(cb)` and settles when cb fires or the stream errors; an error between calls is replayed.
  const settle = (start) => new Promise((resolve, reject) => {
    if (streamError) { reject(streamError); return; }
    waiters.add(reject);
    start((err) => {
      waiters.delete(reject);
      if (err) reject(err); else resolve();
    });
  });
  const fh = await fs.promises.open(archivePath, 'r');
  try {
    let want = 0;
    for (const frame of list) {
      const cEnd = Number(frame[2]) + Number(frame[3]);
      want += Number(frame[1]);
      for (let pos = Number(frame[2]); pos < cEnd;) {
        const buf = Buffer.alloc(Math.min(1 << 20, cEnd - pos));
        const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
        if (bytesRead <= 0) throw _verifyError(`archive ended at ${pos}, frame needs bytes up to ${cEnd}`);
        await settle((cb) => z.write(buf.subarray(0, bytesRead), cb));
        pos += bytesRead;
      }
      if (got !== want) throw _verifyError(`frame ending at compressed byte ${cEnd} left ${got} bytes decoded, expected ${want}`);
    }
    await settle((cb) => z.end(cb));
  } finally {
    z.destroy();
    await fh.close();
  }
  return got;
}

/**
 * Decodes every frame and checks per-frame byte counts, frame contiguity and the whole-file sha256.
 * @throws {Error} code ARCHIVE_VERIFY_FAILED on any mismatch, truncation or decode error.
 */
async function verifyArchive(archivePath, frames, expectSize, expectSha256) {
  try {
    const list = Array.isArray(frames) ? frames : [];
    const st = await fs.promises.stat(archivePath);
    const last = list[list.length - 1];
    if (last && st.size < Number(last[2]) + Number(last[3])) {
      throw _verifyError(`archive is ${st.size} bytes, shorter than its frame index`);
    }
    let offset = 0;
    let cursor = 0;
    for (const frame of list) {
      if (Number(frame[0]) !== offset) throw _verifyError(`frame starts at ${frame[0]}, expected ${offset}`);
      if (Number(frame[2]) !== cursor) throw _verifyError(`frame at uncompressed ${frame[0]} starts at compressed ${frame[2]}, expected ${cursor}`);
      offset += Number(frame[1]);
      cursor += Number(frame[3]);
    }
    if (offset !== expectSize) throw _verifyError(`frame index covers ${offset} bytes, expected ${expectSize}`);
    const sha = crypto.createHash('sha256');
    const total = await _verifyFrames(archivePath, list, sha);
    if (total !== expectSize) throw _verifyError(`archive holds ${total} bytes, expected ${expectSize}`);
    if (sha.digest('hex') !== expectSha256) throw _verifyError('archive sha256 does not match the source sha256');
  } catch (err) {
    if (err && err.code === 'ARCHIVE_VERIFY_FAILED') throw err;
    const wrapped = _verifyError(`archive failed to decode: ${(err && err.message) || err}`);
    wrapped.cause = err;
    throw wrapped;
  }
}

module.exports = {
  FRAME_INPUT_BYTES,
  WINDOW_LOG,
  LEVEL,
  compressToFrames,
  verifyArchive,
  decodeFrame,
  waitForDecodedFrameClose,
  decompressParams,
  liveDecoderCount,
  decoderCounters,
};
