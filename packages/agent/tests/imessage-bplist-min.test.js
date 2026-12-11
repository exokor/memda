'use strict';

/*
 * Unit tests for the minimal bplist00
 * reader. Uses the shared test-only bplist ENCODER
 * (tests/fixtures/bplist-encoder-for-test.js) so decoder round-trips don't
 * depend on a real chat.db sample.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { parseBplist, editedCurrentText } = require('../lib/imessage/bplist-min');
const { encodeAttributedBodyForTest, decodeAttributedBodyText } = require('../lib/imessage/typedstream-text');
const { encodeBplist } = require('./fixtures/bplist-encoder-for-test');

describe('bplist-min: parseBplist round-trip', () => {
  it('round-trips a dict of string/int/bool/null/data/array', () => {
    const data = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
    const value = {
      name: 'hello world',
      count: 42,
      flag: true,
      missing: null,
      blob: data,
      list: [1, 'two', false],
    };
    const encoded = encodeBplist(value);
    const decoded = parseBplist(encoded);
    assert.equal(decoded.name, 'hello world');
    assert.equal(decoded.count, 42);
    assert.equal(decoded.flag, true);
    assert.equal(decoded.missing, null);
    assert.ok(Buffer.isBuffer(decoded.blob));
    assert.ok(decoded.blob.equals(data));
    assert.deepStrictEqual(decoded.list, [1, 'two', false]);
  });

  it('round-trips a UTF-16 (non-ASCII) string', () => {
    const encoded = encodeBplist({ t: 'café — edited ✏️' });
    const decoded = parseBplist(encoded);
    assert.equal(decoded.t, 'café — edited ✏️');
  });

  it('round-trips a long array/string that needs the extended length marker (>=15)', () => {
    const longArray = Array.from({ length: 30 }, (_, i) => i);
    const longString = 'x'.repeat(300);
    const encoded = encodeBplist({ arr: longArray, str: longString });
    const decoded = parseBplist(encoded);
    assert.deepStrictEqual(decoded.arr, longArray);
    assert.equal(decoded.str, longString);
  });

  it('truncated buffer returns null, never throws', () => {
    const encoded = encodeBplist({ a: 1 });
    for (const cutAt of [0, 4, 8, encoded.length - 5, encoded.length - 1]) {
      assert.doesNotThrow(() => {
        const result = parseBplist(encoded.subarray(0, Math.max(cutAt, 0)));
        assert.equal(result, null);
      });
    }
  });

  it('non-bplist buffer returns null', () => {
    assert.equal(parseBplist(Buffer.from('not a plist at all, just text')), null);
  });

  it('null/undefined/empty input returns null', () => {
    assert.equal(parseBplist(null), null);
    assert.equal(parseBplist(undefined), null);
    assert.equal(parseBplist(Buffer.alloc(0)), null);
  });

  it('a real bplist00 header with an unsupported object type (date) is skipped gracefully', () => {
    // 0x33 = type nibble 0x3 (date, unsupported), info nibble 3 -- bplist-min.js
    // never inspects the info nibble for dates, so any payload bytes are fine.
    const dateRaw = Buffer.from([0x33, 0, 0, 0, 0, 0, 0, 0, 0]);
    const encoded = encodeBplist({ when: { __raw: dateRaw }, keep: 'still readable' });
    const decoded = parseBplist(encoded);
    assert.equal(decoded.when, null, 'unsupported date object must decode to null, not throw');
    assert.equal(decoded.keep, 'still readable', 'sibling keys must still parse');
  });
});

describe('bplist-min: editedCurrentText', () => {
  it("extracts the last ec['0'] entry's typedstream text", () => {
    const typedstream = encodeAttributedBodyForTest('edited text');
    const summaryInfo = encodeBplist({
      ec: {
        0: [
          { d: 1, t: Buffer.from([0]) },
          { d: 2, t: typedstream },
        ],
      },
    });
    const text = editedCurrentText(summaryInfo, decodeAttributedBodyText);
    assert.equal(text, 'edited text');
  });

  it('returns null when there is no ec dict', () => {
    const summaryInfo = encodeBplist({ other: 'stuff' });
    assert.equal(editedCurrentText(summaryInfo, decodeAttributedBodyText), null);
  });

  it('returns null (never throws) for a null/malformed buffer', () => {
    assert.equal(editedCurrentText(null, decodeAttributedBodyText), null);
    assert.equal(editedCurrentText(Buffer.from([1, 2, 3]), decodeAttributedBodyText), null);
  });

  it('returns null when the decoder throws', () => {
    const summaryInfo = encodeBplist({ ec: { 0: [{ t: Buffer.from([1, 2, 3]) }] } });
    const throwingDecode = () => { throw new Error('boom'); };
    assert.equal(editedCurrentText(summaryInfo, throwingDecode), null);
  });
});
