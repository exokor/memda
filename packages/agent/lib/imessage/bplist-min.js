'use strict';

/*
 * A minimal, dependency-free
 * bplist00 (Apple binary property list) reader. We only need enough of the
 * format to pull message.message_summary_info's `ec` (edit-history) dict back
 * out: dict, array, string (ASCII/UTF-16BE), int, real, data, bool, null.
 * Dates and UIDs never appear in that shape, so they are skipped (return null)
 * rather than implemented. Every entry point here is defensive: a truncated or
 * malformed buffer returns null, it never throws -- callers run this against
 * a live column pulled from macOS's own chat.db on every reconcile tick, and a
 * parse miss must degrade to "no edited text found", not take the ingest loop
 * down.
 *
 * Format (see https://en.wikipedia.org/wiki/Property_list#Binary and CFBinaryPList.c):
 *   header: 8 bytes "bplist00"
 *   object table: one entry per object, referenced by index
 *   offset table: one entry per object, `offsetIntSize`-byte big-endian
 *   trailer (32 bytes): 6 unused, sortVersion, offsetIntSize, objectRefSize,
 *     numObjects (8), topObject (8), offsetTableOffset (8) -- all big-endian.
 */

const HEADER = Buffer.from('bplist00');
const TRAILER_LEN = 32;
// A sane upper bound on numObjects before we start trusting the trailer's
// object count enough to allocate an offsets array for it. Written as `1e6`
// (matching lib/model-facts.js:64, lib/event-loop-monitor.js's NS_PER_MS,
// etc.) rather than a bare `1000000`/`1_000_000` literal, which
// the model-facts lint bans repo-wide -- this has nothing to do with model
// context windows, it's just the same magnitude by coincidence.
const MAX_BPLIST_OBJECTS = 1e6;

function readUIntBE(buf, offset, size) {
  let value = 0;
  for (let i = 0; i < size; i++) {
    const byte = buf[offset + i];
    if (byte === undefined) return NaN;
    value = value * 256 + byte;
  }
  return value;
}

// Signed for the 8-byte case (per-object ints wider than 4 bytes are signed);
// unsigned otherwise -- we never need values outside Number safe-integer range
// for this use (part indices, small counters, small byte lengths).
function readIntBE(buf, offset, size) {
  if (size === 8) {
    let value = 0n;
    for (let i = 0; i < 8; i++) {
      const byte = buf[offset + i];
      if (byte === undefined) return NaN;
      value = (value << 8n) | BigInt(byte);
    }
    if (value >= 0x8000000000000000n) value -= 0x10000000000000000n;
    return Number(value);
  }
  return readUIntBE(buf, offset, size);
}

/**
 * Parses a bplist00 buffer into plain JS values (dict -> object with
 * String(key) keys, array/set -> array, data -> Buffer, string -> string,
 * int/real -> number, bool -> boolean, null/date/UID/malformed -> null).
 * @param {Buffer|Uint8Array|null|undefined} buffer
 * @returns {*} the top object, or null on any parse failure.
 */
function parseBplist(buffer) {
  try {
    if (!buffer || buffer.length < HEADER.length + TRAILER_LEN) return null;
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    if (!buf.subarray(0, HEADER.length).equals(HEADER)) return null;

    const trailer = buf.subarray(buf.length - TRAILER_LEN);
    const offsetIntSize = trailer.readUInt8(6);
    const objectRefSize = trailer.readUInt8(7);
    const numObjects = readUIntBE(trailer, 8, 8);
    const topObject = readUIntBE(trailer, 16, 8);
    const offsetTableOffset = readUIntBE(trailer, 24, 8);
    if (!Number.isFinite(numObjects) || numObjects <= 0 || numObjects > MAX_BPLIST_OBJECTS) return null;
    if (!Number.isFinite(topObject) || !Number.isFinite(offsetTableOffset)) return null;
    if (offsetIntSize < 1 || offsetIntSize > 8 || objectRefSize < 1 || objectRefSize > 8) return null;

    const offsets = [];
    for (let i = 0; i < numObjects; i++) {
      offsets.push(readUIntBE(buf, offsetTableOffset + i * offsetIntSize, offsetIntSize));
    }

    const cache = new Map();

    function readLength(offset, info) {
      if (info !== 0x0f) return { length: info, headerLen: 1 };
      const lenMarker = buf[offset + 1];
      if (lenMarker === undefined) return { length: NaN, headerLen: 2 };
      const lenType = lenMarker >> 4;
      const lenInfo = lenMarker & 0x0f;
      if (lenType !== 0x1) return { length: NaN, headerLen: 2 };
      const lenSize = 1 << lenInfo;
      return { length: readUIntBE(buf, offset + 2, lenSize), headerLen: 2 + lenSize };
    }

    function readRef(offset) {
      return readUIntBE(buf, offset, objectRefSize);
    }

    function readObjectAt(index) {
      if (!Number.isFinite(index) || index < 0 || index >= offsets.length) return null;
      if (cache.has(index)) return cache.get(index);
      cache.set(index, null); // cycle guard: a self-referential ref resolves to null, not a stack overflow
      const value = parseObject(offsets[index]);
      cache.set(index, value);
      return value;
    }

    function parseObject(offset) {
      const marker = buf[offset];
      if (marker === undefined) return null;
      const type = marker >> 4;
      const info = marker & 0x0f;
      switch (type) {
        case 0x0: // null / bool / fill
          if (info === 0x08) return false;
          if (info === 0x09) return true;
          return null;
        case 0x1: { // int
          const len = 1 << info;
          const value = readIntBE(buf, offset + 1, len);
          return Number.isFinite(value) ? value : null;
        }
        case 0x2: { // real
          const len = 1 << info;
          if (len === 4) return offset + 5 <= buf.length ? buf.readFloatBE(offset + 1) : null;
          if (len === 8) return offset + 9 <= buf.length ? buf.readDoubleBE(offset + 1) : null;
          return null;
        }
        case 0x3: // date -- unsupported, per header comment
          return null;
        case 0x4: { // data
          const { length, headerLen } = readLength(offset, info);
          if (!Number.isFinite(length) || offset + headerLen + length > buf.length) return null;
          return Buffer.from(buf.subarray(offset + headerLen, offset + headerLen + length));
        }
        case 0x5: { // ASCII string
          const { length, headerLen } = readLength(offset, info);
          if (!Number.isFinite(length) || offset + headerLen + length > buf.length) return null;
          return buf.subarray(offset + headerLen, offset + headerLen + length).toString('ascii');
        }
        case 0x6: { // UTF-16BE string
          const { length, headerLen } = readLength(offset, info);
          const byteLen = length * 2;
          if (!Number.isFinite(byteLen) || offset + headerLen + byteLen > buf.length) return null;
          // swap16() mutates in place -- copy first so the source buffer (which may be
          // a live SQLite column value) is never touched.
          const be = Buffer.from(buf.subarray(offset + headerLen, offset + headerLen + byteLen));
          return be.swap16().toString('utf16le');
        }
        case 0x8: // UID -- unsupported, per header comment
          return null;
        case 0xa: // array
        case 0xc: { // set -- treated the same as array
          const { length, headerLen } = readLength(offset, info);
          if (!Number.isFinite(length)) return null;
          const arr = [];
          for (let i = 0; i < length; i++) {
            arr.push(readObjectAt(readRef(offset + headerLen + i * objectRefSize)));
          }
          return arr;
        }
        case 0xd: { // dict
          const { length, headerLen } = readLength(offset, info);
          if (!Number.isFinite(length)) return null;
          const keysStart = offset + headerLen;
          const valsStart = keysStart + length * objectRefSize;
          const dict = {};
          for (let i = 0; i < length; i++) {
            const key = readObjectAt(readRef(keysStart + i * objectRefSize));
            const value = readObjectAt(readRef(valsStart + i * objectRefSize));
            if (key !== null && key !== undefined) dict[String(key)] = value;
          }
          return dict;
        }
        default:
          return null;
      }
    }

    return readObjectAt(topObject);
  } catch {
    // HANDLE: any parse error (truncated buffer, malformed offset table, bad
    // object marker) degrades to "no structured value found", never a throw --
    // this runs against a live macOS column on every reconcile tick.
    return null;
  }
}

/**
 * message.message_summary_info's `ec` dict (edit history) is keyed by part
 * index (stringified) -> array of edit events, each `{ ..., t: <typedstream
 * Buffer> }`; the last entry for part 0 is the message's current text.
 * @param {Buffer|Uint8Array|null|undefined} summaryInfoBuffer
 * @param {(blob: Buffer) => string|null} decode  e.g. decodeAttributedBodyText
 * @returns {string|null}
 */
function editedCurrentText(summaryInfoBuffer, decode) {
  if (!summaryInfoBuffer || typeof decode !== 'function') return null;
  const root = parseBplist(summaryInfoBuffer);
  if (!root || typeof root !== 'object') return null;
  const ec = root.ec;
  if (!ec || typeof ec !== 'object') return null;
  const part = ec['0'];
  if (!Array.isArray(part) || part.length === 0) return null;
  const last = part[part.length - 1];
  if (!last || typeof last !== 'object') return null;
  const t = last.t;
  if (!t || !Buffer.isBuffer(t)) return null;
  try {
    return decode(t);
  } catch {
    // HANDLE: a decoder failure on the extracted typedstream blob means no
    // edited text was recoverable, not a reconcile-tick failure.
    return null;
  }
}

module.exports = { parseBplist, editedCurrentText };
