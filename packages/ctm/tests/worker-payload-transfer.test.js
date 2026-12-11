'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  decodeTransferPayload,
  encodeTransferPayload,
} = require('../lib/worker-payload-transfer');

test('large worker payloads round-trip without JSON shape loss', () => {
  const payload = {
    messages: [{ role: 'user', content: 'x'.repeat(256 * 1024), optional: undefined }],
    bytes: Buffer.from([0, 1, 2, 255]),
  };
  const encoded = encodeTransferPayload(payload);
  const decoded = decodeTransferPayload(encoded);
  assert.deepEqual(decoded, payload);
  assert.equal(encoded.transferList.length, 1);
  assert.equal(encoded.payloadByteLength, encoded.payloadBuffer.byteLength);
});

test('decoder preserves legacy object payloads', () => {
  assert.deepEqual(decodeTransferPayload({ payload: { a: 1 } }), { a: 1 });
});
