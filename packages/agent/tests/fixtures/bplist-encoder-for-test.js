'use strict';

/*
 * test-only bplist00 ENCODER, the
 * mirror of lib/imessage/bplist-min.js's decoder. Not shipped code: this
 * exists purely so tests/imessage-bplist-min.test.js and
 * tests-integration/imessage-adapter-reconcile.test.js can build a real
 * bplist00 buffer (e.g. message_summary_info's `ec` edit-history shape)
 * without a live chat.db sample.
 *
 * Supports the same object kinds bplist-min.js decodes (dict, array, string,
 * int, data, bool, null), plus a `{__raw: Buffer}` escape hatch for injecting
 * an object whose type nibble the decoder does not support -- a plain JS
 * value can't express that on its own.
 */

const HEADER = Buffer.from('bplist00');

function write64BE(buf, value, pos) {
  let v = value;
  for (let i = 7; i >= 0; i--) {
    buf[pos + i] = v & 0xff;
    v = Math.floor(v / 256);
  }
}

function bigEndianBytes(value, size) {
  const buf = Buffer.alloc(size);
  let v = value;
  for (let i = size - 1; i >= 0; i--) {
    buf[i] = v & 0xff;
    v = Math.floor(v / 256);
  }
  return buf;
}

function inlineIntBytes(n) {
  if (n < 0x100) return Buffer.concat([Buffer.from([0x10]), bigEndianBytes(n, 1)]);
  if (n < 0x10000) return Buffer.concat([Buffer.from([0x11]), bigEndianBytes(n, 2)]);
  return Buffer.concat([Buffer.from([0x12]), bigEndianBytes(n, 4)]);
}

function lengthMarker(typeNibble, length) {
  if (length < 0x0f) return Buffer.from([(typeNibble << 4) | length]);
  return Buffer.concat([Buffer.from([(typeNibble << 4) | 0x0f]), inlineIntBytes(length)]);
}

function encodeBplist(root) {
  const objList = [];

  function flatten(value) {
    if (value && typeof value === 'object' && Buffer.isBuffer(value.__raw)) {
      return objList.push({ kind: 'raw', value: value.__raw }) - 1;
    }
    if (Buffer.isBuffer(value)) return objList.push({ kind: 'data', value }) - 1;
    if (typeof value === 'string') return objList.push({ kind: 'string', value }) - 1;
    if (typeof value === 'boolean') return objList.push({ kind: 'bool', value }) - 1;
    if (typeof value === 'number') return objList.push({ kind: 'int', value }) - 1;
    if (value === null || value === undefined) return objList.push({ kind: 'null' }) - 1;
    if (Array.isArray(value)) {
      const idx = objList.push(null) - 1;
      const refs = value.map(flatten);
      objList[idx] = { kind: 'array', refs };
      return idx;
    }
    const idx = objList.push(null) - 1;
    const keys = Object.keys(value);
    const keyRefs = keys.map((k) => flatten(k));
    const valRefs = keys.map((k) => flatten(value[k]));
    objList[idx] = { kind: 'dict', keyRefs, valRefs };
    return idx;
  }

  const topIndex = flatten(root);
  const numObjects = objList.length;
  const objectRefSize = numObjects <= 0xff ? 1 : 2;

  function encodeRef(i) {
    return bigEndianBytes(i, objectRefSize);
  }

  function encodeNode(node) {
    switch (node.kind) {
      case 'raw':
        return node.value;
      case 'null':
        return Buffer.from([0x00]);
      case 'bool':
        return Buffer.from([node.value ? 0x09 : 0x08]);
      case 'int': {
        const v = node.value;
        if (v >= 0 && v < 0x100) return Buffer.concat([Buffer.from([0x10]), bigEndianBytes(v, 1)]);
        if (v >= 0 && v < 0x10000) return Buffer.concat([Buffer.from([0x11]), bigEndianBytes(v, 2)]);
        return Buffer.concat([Buffer.from([0x12]), bigEndianBytes(v, 4)]);
      }
      case 'string': {
        // eslint-disable-next-line no-control-regex
        const isAscii = /^[\x00-\x7f]*$/.test(node.value);
        if (isAscii) {
          const bytes = Buffer.from(node.value, 'ascii');
          return Buffer.concat([lengthMarker(0x5, bytes.length), bytes]);
        }
        const be = Buffer.from(node.value, 'utf16le').swap16();
        return Buffer.concat([lengthMarker(0x6, node.value.length), be]);
      }
      case 'data':
        return Buffer.concat([lengthMarker(0x4, node.value.length), node.value]);
      case 'array': {
        const refs = Buffer.concat(node.refs.map(encodeRef));
        return Buffer.concat([lengthMarker(0xa, node.refs.length), refs]);
      }
      case 'dict': {
        const keyRefs = Buffer.concat(node.keyRefs.map(encodeRef));
        const valRefs = Buffer.concat(node.valRefs.map(encodeRef));
        return Buffer.concat([lengthMarker(0xd, node.keyRefs.length), keyRefs, valRefs]);
      }
      default:
        throw new Error(`unsupported test-encoder kind: ${node.kind}`);
    }
  }

  const bodies = objList.map(encodeNode);
  const offsets = [];
  let offset = HEADER.length;
  for (const body of bodies) {
    offsets.push(offset);
    offset += body.length;
  }
  const offsetTableOffset = offset;
  const offsetIntSize = offsetTableOffset <= 0xff ? 1 : 2;

  return Buffer.concat([
    HEADER,
    ...bodies,
    ...offsets.map((off) => bigEndianBytes(off, offsetIntSize)),
    (() => {
      const trailer = Buffer.alloc(32);
      trailer[6] = offsetIntSize;
      trailer[7] = objectRefSize;
      write64BE(trailer, numObjects, 8);
      write64BE(trailer, topIndex, 16);
      write64BE(trailer, offsetTableOffset, 24);
      return trailer;
    })(),
  ]);
}

/**
 * Builds a message_summary_info-shaped bplist00 buffer whose ec['0'] last
 * entry's `t` field decodes (via decodeAttributedBodyText) to `text`.
 * @param {string} text
 * @param {Buffer} typedstreamBlob  e.g. encodeAttributedBodyForTest(text)
 */
function encodeSummaryInfoForTest(typedstreamBlob) {
  return encodeBplist({ ec: { 0: [{ d: 1, t: typedstreamBlob }] } });
}

module.exports = { encodeBplist, encodeSummaryInfoForTest };
