'use strict';

/*
 * Minimal typedstream text decoder.
 *
 * message.attributedBody in chat.db is an NSKeyedArchiver-free "streamtyped"
 * (old-style Obj-C typedstream) blob. We do not implement a general typedstream
 * parser: we only need the UTF-8 payload of the NSString/NSMutableString object
 * embedded in it, and its byte layout around that object is stable enough to
 * anchor on directly. This was verified on real data, with zero misses.
 *
 * Layout (bytes), after the "NSString" or "NSMutableString" class-name literal:
 *   <ref-byte> 0x84 0x01 0x2b <length> <utf8 bytes...>
 * <ref-byte> is a typedstream backward-reference index (0x94, 0x95, ...) that
 * varies by how many objects were archived before this one -- never anchor on
 * its exact value, only on the fixed 0x84 0x01 0x2b marker that follows it.
 */

const NSSTRING_MARKER = Buffer.from('NSString');
const LENGTH_PREFIX = Buffer.from([0x84, 0x01, 0x2b]);
const MAX_PREFIX_GAP = 24;
const STRIP_RE = /[￼�]/g;

/**
 * @param {Buffer|Uint8Array|null|undefined} blob   message.attributedBody
 * @returns {string|null}  decoded text with U+FFFC/U+FFFD stripped and trimmed; null when no marker
 */
function decodeAttributedBodyText(blob) {
  if (!blob || blob.length === 0) return null;
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);

  const c = buf.indexOf(NSSTRING_MARKER);
  if (c < 0) return null;

  const q = buf.indexOf(LENGTH_PREFIX, c + 8);
  if (q < 0 || q - c > MAX_PREFIX_GAP) return null;

  let p = q + 3;
  const b = buf[p];
  let len;
  if (b < 0x80) {
    len = b;
    p += 1;
  } else if (b === 0x81) {
    len = buf.readUInt16LE(p + 1);
    p += 3;
  } else if (b === 0x82) {
    len = buf.readUInt32LE(p + 1);
    p += 5;
  } else {
    return null;
  }

  if (p + len > buf.length) return null;

  return buf.subarray(p, p + len).toString('utf8').replace(STRIP_RE, '').trim();
}

/** Encode a length prefix matching the observed streamtyped layout. */
function encodeLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  if (len <= 0xffff) {
    const out = Buffer.alloc(3);
    out[0] = 0x81;
    out.writeUInt16LE(len, 1);
    return out;
  }
  const out = Buffer.alloc(5);
  out[0] = 0x82;
  out.writeUInt32LE(len, 1);
  return out;
}

/**
 * Build a minimal blob in the observed streamtyped layout, for tests only.
 * @param {string} text
 * @param {{mutable?:boolean, refByte?:number}} [opts]
 * @returns {Buffer}
 */
function encodeAttributedBodyForTest(text, { mutable = false, refByte = 0x94 } = {}) {
  const utf8 = Buffer.from(String(text), 'utf8');
  const lenBytes = encodeLength(utf8.length);
  const className = mutable ? Buffer.from('NSMutableString') : Buffer.from('NSString');
  const classPrefix = mutable
    ? Buffer.concat([Buffer.from([0x0f]), className, Buffer.from([0x01]), Buffer.from([0x84, 0x84, 0x08]), Buffer.from('NSString')])
    : Buffer.concat([Buffer.from([0x08]), className]);

  return Buffer.concat([
    Buffer.from([0x04, 0x0b]),
    Buffer.from('streamtyped'),
    Buffer.from([0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84, 0x12]),
    Buffer.from('NSAttributedString'),
    Buffer.from([0x00, 0x84, 0x84, 0x08]),
    Buffer.from('NSObject'),
    Buffer.from([0x00, 0x85, 0x92, 0x84, 0x84]),
    classPrefix,
    Buffer.from([0x01, refByte]),
    LENGTH_PREFIX,
    lenBytes,
    utf8,
    Buffer.from([0x86, 0x84, 0x02, 0x69, 0x49, 0x01, 0x01, 0x92]),
  ]);
}

module.exports = { decodeAttributedBodyText, encodeAttributedBodyForTest };
