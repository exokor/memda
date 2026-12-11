'use strict';

// Pure key builder for read-pool singleflight. No requires back into the client.
// The key is the stable JSON text itself (callers cap the payload at 64 KiB first), so there are no hash collisions.

function _stable(value) {
  return JSON.stringify(value, (key, v) => {
    if (key === 'telemetryReason') return undefined;
    if (v instanceof Map || v instanceof Set) throw new TypeError('unkeyable collection');
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const sorted = {};
      for (const k of Object.keys(v).sort()) sorted[k] = v[k];
      return sorted;
    }
    return v;
  });
}

// Returns '' when the request must not be singleflighted (Map/Set, circular or BigInt payloads).
function singleflightKey(requestClass, signature, payload, { priority = '', coalesceKey = '' } = {}) {
  let text;
  try {
    text = _stable(payload === undefined ? {} : payload);
  } catch (error) {
    if (error instanceof TypeError) return ''; // expected: an unkeyable payload is simply not singleflighted
    throw error;
  }
  return typeof text === 'string' ? `${requestClass}|${signature}|${priority}|${coalesceKey}|${text}` : '';
}

module.exports = { singleflightKey };
