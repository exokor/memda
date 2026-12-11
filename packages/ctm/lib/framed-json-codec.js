'use strict';

// Extracted from lib/read-pool-client.js, which
// lib/bulk-read-service-client.js required back into (a 2-file cycle) purely to reach this
// framed-JSON stream decoder. This is the shared leaf both sides now depend on downward —
// the dependency-lint forbids either of them re-creating the cross-require.
const MAX_MAIN_JSON_PARSE_BYTES = 64 * 1024;

function _nextImmediate() {
  return new Promise((resolve) => setImmediate(resolve));
}

// R4-12: `wrapRebuild(fn, frameBytes)` optionally wraps each frame's record-consume pass (the
// inter-frame OBJECT REBUILD — attach/finishString/Buffer.concat) in a named probed span, so the
// rebuild is attributed to that span instead of running unattributed between the per-frame
// parseFrame (readPool:receive:<op>) spans.
async function _decodeFramedJson(buffer, parseFrame, wrapRebuild) {
  let root;
  let hasRoot = false;
  const stack = [];
  let pendingString = null;
  let sawHeader = false;

  const completeParents = () => {
    while (stack.length > 0 && stack[stack.length - 1].remaining === 0) stack.pop();
  };
  const attach = (value, container = null) => {
    if (!hasRoot) {
      root = value;
      hasRoot = true;
    } else {
      const parent = stack[stack.length - 1];
      if (!parent) throw new Error('framed JSON has multiple roots');
      if (parent.type === 'array') {
        parent.value.push(value);
      } else {
        if (parent.key == null) throw new Error('framed JSON object value has no key');
        Object.defineProperty(parent.value, parent.key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        parent.key = null;
      }
      parent.remaining -= 1;
      completeParents();
    }
    if (container && container.remaining > 0) stack.push(container);
  };
  const finishString = () => {
    const stringBytes = Buffer.concat(pendingString.parts);
    if (pendingString.encoding === 'utf16le' && stringBytes.byteLength % 2 !== 0) {
      throw new Error('malformed UTF-16 framed JSON string');
    }
    const value = stringBytes.toString(pendingString.encoding || 'utf8');
    const kind = pendingString.kind;
    pendingString = null;
    if (kind === 'key') {
      const parent = stack[stack.length - 1];
      if (!parent || parent.type !== 'object' || parent.key != null) throw new Error('invalid framed JSON key');
      parent.key = value;
    } else {
      attach(value);
    }
  };
  const consume = (record) => {
    if (!Array.isArray(record) || record.length === 0) throw new Error('invalid framed JSON record');
    const [tag, value] = record;
    if (tag === 'h') {
      if (sawHeader || value !== 1) throw new Error('unsupported framed JSON protocol');
      sawHeader = true;
      return;
    }
    if (!sawHeader) throw new Error('framed JSON header is missing');
    if (tag === 'v') { attach(value); return; }
    if (tag === 'z') { attach(-0); return; }
    if (tag === 'x') {
      const parent = stack[stack.length - 1];
      if (!parent || parent.type !== 'array') throw new Error('framed JSON hole outside an array');
      parent.value.length += 1;
      parent.remaining -= 1;
      completeParents();
      return;
    }
    if (tag === 'u') { attach(undefined); return; }
    if (tag === 'n') {
      attach(value === 'nan' ? Number.NaN : (value === 'inf' ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY));
      return;
    }
    if (tag === 'g') { attach(BigInt(value)); return; }
    if (tag === 'd') { attach(new Date(value)); return; }
    if (tag === 'a') {
      const array = [];
      attach(array, { type: 'array', value: array, remaining: Math.max(0, Number(value) || 0) });
      return;
    }
    if (tag === 'o') {
      const object = {};
      attach(object, { type: 'object', value: object, remaining: Math.max(0, Number(value) || 0), key: null });
      return;
    }
    if (tag === 'k') {
      const parent = stack[stack.length - 1];
      if (!parent || parent.type !== 'object' || parent.key != null) throw new Error('invalid framed JSON key');
      parent.key = String(value);
      return;
    }
    if (tag === 'S' || tag === 'K') {
      if (pendingString) throw new Error('nested framed JSON string');
      pendingString = { kind: tag === 'K' ? 'key' : 'value', encoding: 'utf8', remaining: Number(value) || 0, parts: [] };
      if (pendingString.remaining <= 0) finishString();
      return;
    }
    if (tag === 'S16' || tag === 'K16') {
      if (pendingString) throw new Error('nested framed JSON string');
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error('invalid framed UTF-16 string part count');
      pendingString = { kind: tag === 'K16' ? 'key' : 'value', encoding: 'utf16le', remaining: value, parts: [] };
      return;
    }
    if (tag === 'b') {
      if (!pendingString) throw new Error('orphan framed JSON string part');
      pendingString.parts.push(Buffer.from(String(value || ''), 'base64'));
      pendingString.remaining -= 1;
      if (pendingString.remaining === 0) finishString();
      return;
    }
    throw new Error(`unknown framed JSON record: ${tag}`);
  };

  let offset = 0;
  while (offset < buffer.byteLength) {
    let end = buffer.indexOf(0x0a, offset);
    if (end < 0) end = buffer.byteLength;
    const frameBytes = end - offset;
    if (frameBytes > MAX_MAIN_JSON_PARSE_BYTES) {
      throw new Error(`read-pool JSON frame exceeds ${MAX_MAIN_JSON_PARSE_BYTES} bytes`);
    }
    if (frameBytes > 0) {
      const records = parseFrame(buffer.toString('utf8', offset, end), frameBytes);
      if (!Array.isArray(records)) throw new Error('invalid framed JSON frame');
      const consumeAll = () => { for (const record of records) consume(record); };
      if (typeof wrapRebuild === 'function') wrapRebuild(consumeAll, frameBytes);
      else consumeAll();
      await _nextImmediate();
    }
    offset = end + 1;
  }
  if (!sawHeader || !hasRoot || pendingString || stack.length > 0) {
    throw new Error('incomplete framed JSON response');
  }
  return root;
}

module.exports = { decodeFramedJson: _decodeFramedJson, MAX_MAIN_JSON_PARSE_BYTES };
