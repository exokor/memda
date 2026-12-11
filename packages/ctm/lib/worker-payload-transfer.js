'use strict';

const v8 = require('node:v8');

function encodeTransferPayload(payload) {
  const buffer = v8.serialize(payload);
  return {
    payloadBuffer: buffer.buffer,
    payloadByteOffset: buffer.byteOffset,
    payloadByteLength: buffer.byteLength,
    transferList: [buffer.buffer],
  };
}

function decodeTransferPayload(message) {
  if (!(message?.payloadBuffer instanceof ArrayBuffer)) return message?.payload || {};
  const offset = Math.max(0, Number(message.payloadByteOffset) || 0);
  const length = Math.max(0, Number(message.payloadByteLength) || 0);
  return v8.deserialize(Buffer.from(message.payloadBuffer, offset, length));
}

module.exports = { decodeTransferPayload, encodeTransferPayload };
