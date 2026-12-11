'use strict';

const { performance } = require('node:perf_hooks');

function serializedBytes(value) {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8'); }
  catch { return Number.POSITIVE_INFINITY; }
}

function encodeIpcResult(result, options = {}) {
  const startedAt = performance.now();
  const encodedResult = JSON.stringify(result === undefined ? null : result);
  const resultBytes = Buffer.byteLength(encodedResult, 'utf8');
  const metrics = {
    ...(options.metrics || {}),
    resultBytes,
    encodeMs: performance.now() - startedAt,
    sentAtMs: Date.now(),
  };
  const maxBytes = Math.max(1, Number(options.maxBytes) || Number.MAX_SAFE_INTEGER);
  return {
    encodedResult,
    metrics,
    overLimit: resultBytes > maxBytes,
  };
}

function decodeIpcResult(message = {}, options = {}) {
  const maxBytes = Math.max(1, Number(options.maxBytes) || Number.MAX_SAFE_INTEGER);
  if (typeof message.encodedResult !== 'string') {
    const resultBytes = Number(message.metrics?.resultBytes) || serializedBytes(message.result);
    if (resultBytes > maxBytes) {
      const error = new Error(`IPC result exceeds ${maxBytes} bytes`);
      error.code = 'MEMDA_IPC_RESULT_TOO_LARGE';
      error.resultBytes = resultBytes;
      error.maxResultBytes = maxBytes;
      throw error;
    }
    return {
      result: message.result,
      metrics: {
        ...(message.metrics || {}),
        resultBytes,
        transferMs: Math.max(0, Date.now() - (Number(message.metrics?.sentAtMs) || Date.now())),
        decodeMs: 0,
        legacyWire: true,
      },
    };
  }
  const resultBytes = Buffer.byteLength(message.encodedResult, 'utf8');
  if (resultBytes > maxBytes) {
    const error = new Error(`IPC result exceeds ${maxBytes} bytes`);
    error.code = 'MEMDA_IPC_RESULT_TOO_LARGE';
    error.resultBytes = resultBytes;
    error.maxResultBytes = maxBytes;
    throw error;
  }
  const decodeStartedAt = performance.now();
  const result = JSON.parse(message.encodedResult);
  const decodeMs = performance.now() - decodeStartedAt;
  return {
    result,
    metrics: {
      ...(message.metrics || {}),
      resultBytes,
      transferMs: Math.max(0, Date.now() - (Number(message.metrics?.sentAtMs) || Date.now())),
      decodeMs,
      legacyWire: false,
    },
  };
}

module.exports = { decodeIpcResult, encodeIpcResult, serializedBytes };
