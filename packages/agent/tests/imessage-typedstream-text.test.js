'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { decodeAttributedBodyText, encodeAttributedBodyForTest } = require('../lib/imessage/typedstream-text');

describe('decodeAttributedBodyText', () => {
  it('decodes a 1-byte length body', () => {
    const blob = encodeAttributedBodyForTest('hello world');
    assert.strictEqual(decodeAttributedBodyText(blob), 'hello world');
  });

  it('decodes a 0x81 2-byte length body (296 bytes)', () => {
    const text = 'x'.repeat(296);
    const blob = encodeAttributedBodyForTest(text);
    assert.strictEqual(decodeAttributedBodyText(blob), text);
  });

  it('decodes a 0x82 4-byte length body (70,000 bytes)', () => {
    const text = 'y'.repeat(70000);
    const blob = encodeAttributedBodyForTest(text);
    assert.strictEqual(decodeAttributedBodyText(blob), text);
  });

  it('decodes an NSMutableString stream with a non-default refByte', () => {
    const blob = encodeAttributedBodyForTest('mutable text', { mutable: true, refByte: 0x95 });
    assert.strictEqual(decodeAttributedBodyText(blob), 'mutable text');
  });

  it('strips a body containing only U+FFFC (object-replacement char) to empty string', () => {
    const blob = encodeAttributedBodyForTest('￼');
    assert.strictEqual(decodeAttributedBodyText(blob), '');
  });

  it('returns null for a blob without the NSString marker', () => {
    const blob = Buffer.from('this buffer has no typedstream markers at all');
    assert.strictEqual(decodeAttributedBodyText(blob), null);
  });

  it('returns null for an empty blob', () => {
    assert.strictEqual(decodeAttributedBodyText(Buffer.alloc(0)), null);
  });

  it('returns null for a null blob', () => {
    assert.strictEqual(decodeAttributedBodyText(null), null);
  });

  it('returns null for an undefined blob', () => {
    assert.strictEqual(decodeAttributedBodyText(undefined), null);
  });

  it('accepts a Uint8Array (node:sqlite / better-sqlite3 shape) as well as a Buffer', () => {
    const blob = encodeAttributedBodyForTest('uint8 shape');
    const u8 = new Uint8Array(blob);
    assert.strictEqual(decodeAttributedBodyText(u8), 'uint8 shape');
  });

  it('fuzz: 1,000 random buffers never throw', () => {
    for (let i = 0; i < 1000; i += 1) {
      const len = Math.floor(Math.random() * 200);
      const buf = Buffer.alloc(len);
      for (let j = 0; j < len; j += 1) buf[j] = Math.floor(Math.random() * 256);
      assert.doesNotThrow(() => decodeAttributedBodyText(buf));
    }
  });

  it('fuzz: 1,000 random truncations of a valid blob never throw', () => {
    const blob = encodeAttributedBodyForTest('a valid streamtyped blob for truncation fuzzing');
    for (let i = 0; i < 1000; i += 1) {
      const cut = Math.floor(Math.random() * (blob.length + 1));
      const truncated = blob.subarray(0, cut);
      assert.doesNotThrow(() => decodeAttributedBodyText(truncated));
    }
  });
});
