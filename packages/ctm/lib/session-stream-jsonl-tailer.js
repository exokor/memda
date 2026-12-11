'use strict';

// JsonlTailer — byte-framed incremental reader for JSONL transcript tails.
//
// Split out of lib/session-stream.js ("JSONL file I/O/byte framing belongs in its own
// reader; SessionStream keeps mapping/event presentation"). SessionStream re-exports this class,
// so the public API is unchanged: constructor({fsPromises, now, yieldTick, sliceEnabled,
// latencyProbe}), readIncremental, readIncrementalRecords, readAvailable, primeTailCursor,
// removeCursor, hasCursor, getTrackedPaths, getCursor, resetCursor. Async I/O only — never a
// synchronous filesystem call and never an env read: the caller resolves CTM_SESSION_STREAM_SLICE
// into `sliceEnabled`, and a caller that must keep CTM_INPUT_LATENCY_TELEMETRY gating the
// 'stream:jsonl-tail' span passes its own probe, `latencyProbe: (fn, options) =>
// runInputLatencySpan('stream:jsonl-tail', fn, options)`; `latencyProbe: null` disables the span.
//
// File attribution is fenced on BOTH sides of every read; a raced replace/truncate discards that
// chunk, and a PROVEN in-place shrink also retires the generation the read was planned from (fresh
// serial, `source_truncated`, re-based to zero) so the next ordinary read re-reads the shorter file as
// a new generation instead of joining the durable same-inode one.
//
// Record contract: each complete parseable line yields `{ record, provenance }` where the
// provenance is OUT-OF-BAND (a provider record is never mutated) and carries:
//   byteStart          inclusive file offset of the line
//   byteEnd            offset just after the LF
//   ino                inode the bytes were read from (the persistent fingerprint input)
//   sourceFilePath     the path this reader observed the bytes at
//   sourceSize         size observed for the generation the bytes belong to
//   identityVerified   true only when the opened descriptor and the current path stat agreed
//   readerId           this reader instance's fence id (allocated once, for the whole lifetime)
//   resetSerial        monotonic per-reader generation counter, never reused: allocated for every
//                      cursor lifetime (including one recreated after removeCursor) and for every
//                      detected inode replacement or in-place truncate
//   sourceResetReason  'source_replaced' | 'source_truncated' | null — the disposition of the
//                      generation the record belongs to, carried on EVERY record of it
// `sourceEpoch` is NOT produced here: it is allocated by the owner. The runtime treats
// (readerId, resetSerial) as the fence — allocate one owner generation per reader generation and
// refuse a record whose resetSerial is older than the one already applied.
// `getRecordProvenance(record)` serves the legacy `readIncremental`/`readAvailable` shapes without
// changing them: it returns the same provenance object for any object/array value, or null.

const crypto = require('crypto');
const fsp = require('fs/promises');
const _perfTracker = require('./perf-tracker');

const MAX_READ_BYTES = 1024 * 1024;          // 1MiB cap per incremental read
const INITIAL_TAIL_BYTES = 2 * 1024 * 1024;  // initial tail window
const DEFAULT_STREAM_SLICE_MS = 25;
const DEFAULT_MAX_CHUNKS = 256;
const BOUNDARY_SCAN_CHUNK_BYTES = 64 * 1024;
const LINE_FEED = 0x0a;
const LATENCY_SPAN = 'stream:jsonl-tail';

const yieldImmediate = () => new Promise((resolve) => setImmediate(resolve));

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/** Length of the longest complete UTF-8 prefix of `buf` (a split codepoint is never decoded). */
function utf8CompletePrefixLength(buf) {
  if (!buf.length) return 0;
  let leadIndex = buf.length - 1;
  const earliestLeadIndex = Math.max(0, buf.length - 4);
  while (leadIndex >= earliestLeadIndex && (buf[leadIndex] & 0xC0) === 0x80) leadIndex -= 1;
  if (leadIndex < earliestLeadIndex) return buf.length;
  const lead = buf[leadIndex];
  const expectedBytes = lead < 0x80 ? 1
    : (lead & 0xE0) === 0xC0 ? 2
      : (lead & 0xF0) === 0xE0 ? 3
        : (lead & 0xF8) === 0xF0 ? 4
          : 1;
  return buf.length - leadIndex < expectedBytes ? leadIndex : buf.length;
}

/**
 * Observation-local file identity. `dev` is only meaningful inside one observation (a reboot or
 * remount changes it), so the persistent fingerprint convention is the inode alone. A stat
 * without an inode is not an identity — it cannot prove or disprove a replacement.
 */
function fileIdentity(stat) {
  const ino = Number(stat?.ino) || 0;
  if (!ino) return null;
  const dev = stat?.dev == null ? null : Number(stat.dev);
  return { ino, dev: Number.isFinite(dev) ? dev : null };
}

function sameIdentity(a, b) {
  if (!a || !b || a.ino !== b.ino) return false;
  if (a.dev !== null && b.dev !== null) return a.dev === b.dev;
  return true;
}

/** Bytes of `buf` a read actually delivered, cut back to a complete UTF-8 prefix. */
function completePrefixLength(buf, result, readSize) {
  const reportedBytesRead = Number(result?.bytesRead);
  const consumed = Number.isFinite(reportedBytesRead)
    ? Math.min(readSize, Math.max(0, Math.floor(reportedBytesRead)))
    : readSize;
  return consumed > 0 ? utf8CompletePrefixLength(buf.subarray(0, consumed)) : consumed;
}

/**
 * Default freeze probe: attribute the decode to the always-on 'stream:jsonl-tail' span. A probe is
 * `(fn, options) => result` with a lazily-built `options.context`; CTM_INPUT_LATENCY_TELEMETRY gating
 * belongs to the caller's probe (see the module header), and `null` disables the probe.
 */
function defaultLatencyProbe(fn, options) {
  return _perfTracker.runSyncProbed(LATENCY_SPAN, fn, options);
}

class JsonlTailer {
  /**
   * @param {Object} [options]
   * @param {Object} [options.fsPromises] injected `fs/promises` (async interface only)
   * @param {Function} [options.now] clock used to budget a sliced drain
   * @param {Function} [options.yieldTick] yield primitive used between slices (never a sleep)
   * @param {boolean} [options.sliceEnabled] false = the legacy single-span drain lane
   * @param {Function|null} [options.latencyProbe] `probe(fn, options)`; null runs the decode unwrapped
   * @param {string} [options.readerId] fence id; allocated per instance when omitted
   */
  constructor({
    fsPromises = fsp,
    now = Date.now,
    yieldTick = yieldImmediate,
    sliceEnabled = true,
    latencyProbe = defaultLatencyProbe,
    readerId = null,
  } = {}) {
    this._cursors = new Map();                // filePath -> read position + live generation
    this._nextGenerationSerial = -1;          // monotonic across cursor removal/recreation
    this._provenanceByRecord = new WeakMap(); // parsed object/array value -> provenance
    this._fsp = fsPromises;
    this._now = now;
    this._yieldTick = yieldTick;
    this._sliceEnabled = sliceEnabled !== false;
    this._latencyProbe = typeof latencyProbe === 'function' ? latencyProbe : null;
    this._readerId = typeof readerId === 'string' && readerId ? readerId : `jsonl-tailer-${crypto.randomUUID()}`;
  }

  static MAX_READ_BYTES = MAX_READ_BYTES;
  static INITIAL_TAIL_BYTES = INITIAL_TAIL_BYTES;

  /** This reader instance's fence id (stable for the instance's lifetime). */
  get readerId() {
    return this._readerId;
  }

  _cursorFor(filePath) {
    let cursor = this._cursors.get(filePath);
    if (!cursor) {
      cursor = {
        offset: 0, partial: '', ino: 0, dev: null, sourceSize: 0,
        resetReason: null, resetSerial: this._allocateGenerationSerial(), identityVerified: false,
      };
      this._cursors.set(filePath, cursor);
    }
    return cursor;
  }

  /**
   * ONE monotonic allocator for every cursor lifetime and every detected replacement, so this
   * reader identity never reuses a serial: a cursor created by any path (`_cursorFor`,
   * `primeTailCursor`, `resetCursor` with no prior lifetime) and an observed replace/truncate both
   * advance it. `removeCursor` followed by recreation therefore cannot resurrect a retired
   * generation — the runtime's older-serial guard would refuse every record of it forever.
   * Serials are opaque and orderable within one reader; they need not be contiguous per file.
   */
  _allocateGenerationSerial() {
    this._nextGenerationSerial += 1;
    return this._nextGenerationSerial;
  }

  /**
   * Retire the live generation onto the one an observation just proved: zero offset with no carry, the
   * observed identity/size, a fresh serial from the same monotonic allocator and the proven reason.
   * Decision, serial and re-base happen together, so no offset, partial or inode of the retired
   * generation survives and no later chunk can be tagged with it. `stat` is the observation the NEW
   * generation is built from — never a stat taken before the bytes in hand were read.
   */
  _rebaseGeneration(cursor, stat, reason) {
    const identity = fileIdentity(stat);
    cursor.resetSerial = this._allocateGenerationSerial();
    cursor.resetReason = reason;
    cursor.offset = 0;
    cursor.partial = '';
    cursor.ino = identity ? identity.ino : 0;
    cursor.dev = identity ? identity.dev : null;
    cursor.sourceSize = Math.max(0, Number(stat?.size) || 0);
  }

  /**
   * Fold one file observation into the cursor's live generation. A DIFFERENT inode is a replaced/
   * rotated source; a SMALLER file than the position already consumed is an in-place truncate. Either
   * retires the generation onto this observation. A file that shrank relative only to a read still in
   * flight is proven at that read's own end fence instead (see `readIncrementalRecords`), which
   * re-bases through the same helper.
   */
  _observeSource(cursor, stat) {
    const identity = fileIdentity(stat);
    const ino = identity ? identity.ino : 0;
    const size = Math.max(0, Number(stat?.size) || 0);
    const replaced = Boolean(cursor.ino) && Boolean(ino) && cursor.ino !== ino;
    if (replaced || size < cursor.offset) {
      this._rebaseGeneration(cursor, stat, replaced ? 'source_replaced' : 'source_truncated');
      return;
    }
    cursor.ino = ino;
    cursor.dev = identity ? identity.dev : null;
    cursor.sourceSize = size;
  }

  /** The opened descriptor's own stat; a legacy injected test double has no `stat`. */
  async _descriptorStat(fh) {
    if (!fh || typeof fh.stat !== 'function') return null;
    try { return await fh.stat(); } catch { return null; } // expected: raced unlink after open
  }

  /**
   * The (dev, ino) fence: re-stat the OPENED descriptor and the canonical path and report whether the
   * descriptor is still the file that path resolves to. `comparable` is false for a legacy injected
   * double without `fh.stat` (usable, never verified). Only a PROVEN mismatch (both identities present
   * and different) or a vanished canonical path while the descriptor is known is a raced replacement.
   */
  async _fenceDescriptor(fh, filePath) {
    const descriptorStat = await this._descriptorStat(fh);
    const descriptorIdentity = fileIdentity(descriptorStat);
    let pathStat = null;
    let pathMissing = false;
    // expected: the canonical path vanished (rotation/unlink) — the open descriptor may still read
    try { pathStat = await this._fsp.stat(filePath); } catch { pathMissing = true; }
    const pathIdentity = fileIdentity(pathStat);
    const comparable = Boolean(descriptorIdentity && pathIdentity);
    const mismatched = comparable && !sameIdentity(descriptorIdentity, pathIdentity);
    return {
      descriptorStat, pathStat, comparable, mismatched,
      vanished: Boolean(descriptorIdentity) && pathMissing,
      verified: comparable && !mismatched,
    };
  }

  /**
   * Read the bytes since this file's last read and return one `{ record, provenance }` per complete
   * parseable line; blank/malformed/incomplete lines advance the cursor without producing a record, so
   * `byteStart` is a real file position and `byteEnd` is just after an LF. A discarded raced chunk
   * produces no records and never advances `offset`/`partial` for its bytes: the observation taken
   * before the read (ino/sourceSize) stays committed, and a PROVEN in-place shrink seen by the end
   * fence retires that generation on the spot — zero offset, a fresh serial and `source_truncated` — so
   * the next ordinary read re-reads the shorter file as a new generation.
   */
  async readIncrementalRecords(filePath) {
    const cursor = this._cursorFor(filePath);
    let fh;
    // expected: deleted or rotated before the read; the next read re-detects it
    try { fh = await this._fsp.open(filePath, 'r'); } catch { return []; }
    try {
      // PRE fence: the descriptor must already be the file the canonical path resolves to.
      const pre = await this._fenceDescriptor(fh, filePath);
      if (pre.mismatched || pre.vanished) return [];
      // The descriptor describes the very bytes this read returns; it wins over the path stat.
      const observedStat = pre.descriptorStat || pre.pathStat;
      if (!observedStat) return [];
      this._observeSource(cursor, observedStat);
      if (cursor.sourceSize <= cursor.offset) return [];

      const observedSize = cursor.sourceSize; // the size this read is planned against
      const readOffset = cursor.offset;
      const readSize = Math.min(cursor.sourceSize - readOffset, MAX_READ_BYTES);
      const buf = Buffer.alloc(readSize);
      const result = await fh.read(buf, 0, readSize, readOffset);
      const consumed = completePrefixLength(buf, result, readSize);

      // END fence: the bytes are in hand but no offset or partial has advanced for them yet. Re-stat
      // the SAME descriptor and the canonical path: a dev/ino change, a vanished canonical path, or
      // ANY size decrease against the size this read was planned against discards the raced chunk, so
      // retired-descriptor bytes are never published as current.
      const end = await this._fenceDescriptor(fh, filePath);
      if (end.mismatched || end.vanished) return [];
      const endStat = end.descriptorStat || end.pathStat;
      // Against the initial observation, never just the bytes delivered: a truncate can cut a read short.
      const sizeAfter = Number(endStat?.size);
      cursor.identityVerified = pre.verified && end.verified;
      if (Number.isFinite(sizeAfter) && sizeAfter < observedSize) {
        // A PROVEN in-place shrink under this read. The chunk in hand belongs to bytes the file no
        // longer has, so it is dropped AND the generation it was planned from is retired here:
        // re-based to zero with a fresh serial and `source_truncated`. Comparing against the size this
        // read was PLANNED from — never against `offset` — is what catches a shrink that still leaves
        // the file longer than the old offset, and an old offset of 0 can never detect one at all.
        // Keeping the stale size/offset would let the next read publish the shorter file's low offsets
        // as the SAME generation, which the owner (one epoch per reader generation) refuses as an
        // already-consumed position.
        this._rebaseGeneration(cursor, endStat, 'source_truncated');
        return [];
      }

      const source = {
        ino: cursor.ino, sourceFilePath: filePath,
        identityVerified: cursor.identityVerified, sourceSize: cursor.sourceSize,
      };
      const decode = () => this._decodeChunk(cursor, buf, consumed, source);
      return this._latencyProbe
        ? this._latencyProbe(decode, { context: () => ({ bytes: readSize }) })
        : decode();
    } catch {
      return []; // expected: raced unlink/truncate between stat and read — the next read re-detects
    } finally {
      try { await fh.close(); } catch { /* expected: the handle was invalidated by a raced unlink */ }
    }
  }

  /**
   * Decode one already-read chunk (`consumed` = its complete-UTF-8 prefix, cut at the 1MiB cap) into
   * entries. A codepoint split across the cap is retried with its remainder, never decoded as a
   * replacement character, so every byte offset stays exact.
   */
  _decodeChunk(cursor, buf, consumed, source) {
    // The carry was already counted into `offset` by the previous read; rewind to the byte where
    // that incomplete line began so byteStart is the line's real file offset.
    let lineStart = cursor.offset - Buffer.byteLength(cursor.partial, 'utf8');
    const raw = cursor.partial + buf.toString('utf8', 0, consumed);
    cursor.offset += consumed;

    const entries = [];
    let start = 0;
    for (;;) {
      const newline = raw.indexOf('\n', start);
      if (newline === -1) break;
      const line = raw.slice(start, newline);
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
      let record;
      let parsed = false;
      // expected: blank or malformed line — it advances the cursor without producing a record
      try { record = JSON.parse(line); parsed = true; } catch { parsed = false; }
      if (parsed) entries.push(this._toEntry(record, cursor, source, lineStart, lineBytes));
      lineStart += lineBytes;
      start = newline + 1;
    }
    cursor.partial = raw.slice(start);
    return entries;
  }

  _toEntry(record, cursor, source, byteStart, lineBytes) {
    const provenance = {
      byteStart,
      byteEnd: byteStart + lineBytes,
      ino: source.ino,
      sourceFilePath: source.sourceFilePath,
      identityVerified: source.identityVerified,
      sourceSize: source.sourceSize,
      readerId: this._readerId,
      resetSerial: cursor.resetSerial,
      sourceResetReason: cursor.resetReason,
    };
    if (record !== null && typeof record === 'object') this._provenanceByRecord.set(record, provenance);
    return { record, provenance };
  }

  /**
   * Legacy parsed-value shape, in file order. Unparseable lines are skipped; `null`, primitives and
   * arrays come back as parsed (historical behavior). Provenance stays available via getRecordProvenance().
   */
  async readIncremental(filePath) {
    const entries = await this.readIncrementalRecords(filePath);
    return entries.map((entry) => entry.record);
  }

  /**
   * Seed a tail cursor at the first COMPLETE line boundary at/after `tailBytes` before EOF. A raw
   * `size - tailBytes` offset usually lands mid-line; parsing from there would fabricate a record (or a
   * bogus byte offset) from a truncated line. An offset that is ALREADY a line boundary (the preceding
   * byte is an LF) is kept, so the first complete record is not dropped; with no LF in the window the
   * cursor waits at EOF rather than synthesizing a partial record. A file that shrank in place UNDER
   * the scan publishes no scanned offset: the cursor is seeded at zero for what the end fence observed,
   * already retired with `source_truncated` and a fresh serial.
   */
  async primeTailCursor(filePath, tailBytes = INITIAL_TAIL_BYTES) {
    if (this._cursors.has(filePath)) return;
    let fh;
    // expected: no file to prime yet — a read creates the cursor at 0 instead
    try { fh = await this._fsp.open(filePath, 'r'); } catch { return; }
    try {
      const pre = await this._fenceDescriptor(fh, filePath);
      if (pre.mismatched || pre.vanished) return;
      const stat = pre.descriptorStat || pre.pathStat;
      if (!stat) return; // expected: legacy injected double with neither fh.stat nor a usable path stat
      const identity = fileIdentity(stat);
      const size = Math.max(0, Number(stat?.size) || 0);
      const window = Math.max(0, Number(tailBytes) || 0);
      let offset = Math.max(0, size - window);
      // Stat and scan through the SAME handle, so a path replaced mid-scan cannot seed a cursor for
      // bytes that never existed in the file this reader opened.
      if (offset > 0) offset = await this._scanToLineBoundary(fh, offset, size);
      // END fence: the scanned handle must still be the canonical file. A dev/ino change or a vanished
      // canonical path seeds nothing — the next ordinary read re-detects it.
      const end = await this._fenceDescriptor(fh, filePath);
      if (end.mismatched || end.vanished) return;
      const endStat = end.descriptorStat || end.pathStat;
      const identityVerified = pre.verified && end.verified;
      // A PROVEN in-place shrink under the scan: the offset computed above names bytes the file no
      // longer has, so it is never published. Seed a ZERO-offset cursor for the identity/size the end
      // fence observed, already retired with `source_truncated` and a fresh serial, so the next
      // ordinary read re-reads the shorter file as a new generation. Seeding nothing would let that
      // read create a cursor with no reset disposition: the same inode then JOINS the durable
      // generation, whose cursor sits at an offset the new file never reaches, and the tab's genuine
      // replacement completion is refused as an already-consumed position.
      const sizeAfter = Number(endStat?.size);
      if (Number.isFinite(sizeAfter) && sizeAfter < size) {
        const endIdentity = fileIdentity(endStat);
        this._cursors.set(filePath, {
          offset: 0, partial: '', ino: endIdentity ? endIdentity.ino : 0,
          dev: endIdentity ? endIdentity.dev : null, sourceSize: Math.max(0, sizeAfter),
          resetReason: 'source_truncated', resetSerial: this._allocateGenerationSerial(), identityVerified,
        });
        return;
      }
      this._cursors.set(filePath, {
        offset, partial: '', ino: identity ? identity.ino : 0, dev: identity ? identity.dev : null,
        sourceSize: size, resetReason: null, resetSerial: this._allocateGenerationSerial(),
        identityVerified,
      });
    } finally {
      try { await fh.close(); } catch { /* expected: the handle was invalidated by a raced unlink */ }
    }
  }

  /**
   * The first line boundary at/after `startOffset`, bounded by `endOffset`. The byte at `startOffset -
   * 1` is read too, so an offset already after an LF is returned unchanged rather than skipping the
   * first complete record.
   */
  async _scanToLineBoundary(fh, startOffset, endOffset) {
    if (startOffset <= 0) return 0;
    const buf = Buffer.alloc(BOUNDARY_SCAN_CHUNK_BYTES);
    let position = startOffset - 1;
    while (position < endOffset) {
      const toRead = Math.min(buf.length, endOffset - position);
      const result = await fh.read(buf, 0, toRead, position);
      const bytesRead = Number(result?.bytesRead) || 0;
      if (bytesRead <= 0) break;
      const newline = buf.subarray(0, bytesRead).indexOf(LINE_FEED);
      if (newline >= 0) return Math.max(startOffset, position + newline + 1);
      position += bytesRead;
    }
    return endOffset;
  }

  /**
   * Read all currently available complete lines, preserving the 1MiB per-read cap. Set
   * collectEntries=false when onSlice consumes each batch and the caller does not need the legacy
   * aggregate. `onSlice(entries, records)` receives the parsed batch and the same batch with
   * out-of-band provenance; callers that only expect `entries` are unaffected.
   */
  async readAvailable(filePath, {
    maxChunks = DEFAULT_MAX_CHUNKS,
    sliceMs = DEFAULT_STREAM_SLICE_MS,
    onSlice,
    collectEntries = true,
  } = {}) {
    const all = [];
    // Rollback lane: the parent drain loop and its single accumulated return, callback-free.
    if (!this._sliceEnabled) {
      for (let i = 0; i < maxChunks; i++) {
        const before = this._cursors.get(filePath)?.offset || 0;
        const entries = await this.readIncremental(filePath);
        if (entries.length) all.push(...entries);
        let stat;
        try { stat = await this._fsp.stat(filePath); } catch { break; }
        const cursor = this._cursors.get(filePath);
        if (!cursor || Number(stat?.size) <= cursor.offset) break;
        if (cursor.offset <= before && entries.length === 0) break;
      }
      return all;
    }

    const budgetMs = positiveInteger(sliceMs, DEFAULT_STREAM_SLICE_MS);
    let sliceStartedAt = this._now();
    for (let i = 0; i < maxChunks; i++) {
      const before = this._cursors.get(filePath)?.offset || 0;
      const records = await this.readIncrementalRecords(filePath);
      const entries = records.map((entry) => entry.record);
      if (collectEntries && entries.length) all.push(...entries);
      if (typeof onSlice === 'function') await onSlice(entries, records);
      let stat;
      try { stat = await this._fsp.stat(filePath); } catch { break; }
      const cursor = this._cursors.get(filePath);
      if (!cursor || Number(stat?.size) <= cursor.offset) break;
      if (cursor.offset <= before && entries.length === 0) break;
      if (this._now() - sliceStartedAt >= budgetMs) {
        await this._yieldTick();
        sliceStartedAt = this._now();
      }
    }
    return all;
  }

  /** Remove cursor for a file path */
  removeCursor(filePath) {
    this._cursors.delete(filePath);
  }

  /** True if this file already has a tracked read cursor */
  hasCursor(filePath) {
    return this._cursors.has(filePath);
  }

  /** Get all tracked file paths */
  getTrackedPaths() {
    return [...this._cursors.keys()];
  }

  /** Get current read cursor for a file path (legacy shape) */
  getCursor(filePath) {
    const cursor = this._cursors.get(filePath);
    return cursor ? { offset: cursor.offset, partial: cursor.partial } : null;
  }

  /** Reset cursor to re-read from a given offset */
  resetCursor(filePath, offset = 0) {
    const prior = this._cursors.get(filePath);
    this._cursors.set(filePath, {
      offset, partial: '', ino: prior?.ino || 0, dev: prior?.dev ?? null,
      sourceSize: prior?.sourceSize || 0, resetReason: null,
      // A deliberate re-base of an EXISTING cursor keeps its generation (the lifetime did not end);
      // a cursor this call creates for a path with no prior lifetime gets a NEW serial.
      resetSerial: prior ? prior.resetSerial : this._allocateGenerationSerial(),
      identityVerified: prior?.identityVerified === true,
    });
  }

  /** The reset disposition of the file's LIVE generation, or null. */
  getSourceResetReason(filePath) {
    return this._cursors.get(filePath)?.resetReason || null;
  }

  /**
   * The reader-owned generation fence for a file: the runtime allocates ONE owner generation per
   * (readerId, resetSerial) and refuses a record whose resetSerial is older than the one applied.
   */
  getSourceFence(filePath) {
    const cursor = this._cursors.get(filePath);
    if (!cursor) return null;
    return {
      readerId: this._readerId,
      resetSerial: cursor.resetSerial,
      resetReason: cursor.resetReason,
      ino: cursor.ino,
      sourceSize: cursor.sourceSize,
      offset: cursor.offset,
      identityVerified: cursor.identityVerified === true,
    };
  }

  /** Out-of-band provenance for a value returned by readIncremental/readAvailable, or null. */
  getRecordProvenance(record) {
    if (record === null || typeof record !== 'object') return null;
    return this._provenanceByRecord.get(record) || null;
  }
}

module.exports = {
  JsonlTailer,
  utf8CompletePrefixLength,
  defaultLatencyProbe,
  MAX_READ_BYTES,
  INITIAL_TAIL_BYTES,
  DEFAULT_STREAM_SLICE_MS,
  DEFAULT_MAX_CHUNKS,
};
