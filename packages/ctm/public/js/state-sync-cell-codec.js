(function universalCellCodec(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('node:crypto'), null);
  } else {
    root.StateSyncCellCodec = factory(null, root.crypto || null);
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function createCellCodec(nodeCrypto, webCrypto) {
  'use strict';

  const ROW_DIGEST_ALGORITHM = 'sha256-cell-v1';
  const FIELD_COUNT = 14;

  function boolCall(cell, name) {
    try { return cell && typeof cell[name] === 'function' && cell[name]() ? 1 : 0; } catch { return 0; }
  }

  function numberCall(cell, name, fallback) {
    try {
      if (!cell || typeof cell[name] !== 'function') return fallback;
      const value = Number(cell[name]());
      return Number.isFinite(value) ? Math.trunc(value) : fallback;
    } catch {
      return fallback;
    }
  }

  function stringCall(cell, name) {
    try { return cell && typeof cell[name] === 'function' ? String(cell[name]() || '') : ''; } catch { return ''; }
  }

  // Tuple order is the cell-v1 wire contract. Keep this array positional: the encoder
  // frames each tuple and its UTF-8 chars, so concatenation cannot make two rows collide.
  function canonicalCellFromXterm(cell) {
    const fgMode = numberCall(cell, 'getFgColorMode', 0);
    const bgMode = numberCall(cell, 'getBgColorMode', 0);
    return [
      stringCall(cell, 'getChars'),
      numberCall(cell, 'getWidth', 1),
      fgMode,
      fgMode === 0 ? -1 : numberCall(cell, 'getFgColor', -1),
      bgMode,
      bgMode === 0 ? -1 : numberCall(cell, 'getBgColor', -1),
      boolCall(cell, 'isBold'),
      boolCall(cell, 'isDim'),
      boolCall(cell, 'isItalic'),
      boolCall(cell, 'isUnderline'),
      boolCall(cell, 'isBlink'),
      boolCall(cell, 'isInverse'),
      boolCall(cell, 'isInvisible'),
      boolCall(cell, 'isStrikethrough'),
    ];
  }

  function utf8(value) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(value));
    return Uint8Array.from(Buffer.from(String(value), 'utf8'));
  }

  function writeU32(bytes, value) {
    const n = Number(value) >>> 0;
    bytes.push((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
  }

  function writeI32(bytes, value) {
    writeU32(bytes, Number(value) | 0);
  }

  function normalizeTuple(tuple) {
    if (!Array.isArray(tuple)) return canonicalCellFromXterm(null);
    return [
      String(tuple[0] || ''),
      Number.isFinite(Number(tuple[1])) ? Math.trunc(Number(tuple[1])) : 1,
      Number.isFinite(Number(tuple[2])) ? Math.trunc(Number(tuple[2])) : 0,
      Number.isFinite(Number(tuple[3])) ? Math.trunc(Number(tuple[3])) : -1,
      Number.isFinite(Number(tuple[4])) ? Math.trunc(Number(tuple[4])) : 0,
      Number.isFinite(Number(tuple[5])) ? Math.trunc(Number(tuple[5])) : -1,
      ...Array.from({ length: 8 }, (_, index) => tuple[index + 6] ? 1 : 0),
    ];
  }

  function encodeCanonicalRow(cells) {
    const row = Array.isArray(cells) ? cells : [];
    const bytes = [];
    for (const byte of utf8(ROW_DIGEST_ALGORITHM)) bytes.push(byte);
    bytes.push(0);
    writeU32(bytes, row.length);
    for (const input of row) {
      const tuple = normalizeTuple(input);
      writeU32(bytes, FIELD_COUNT);
      const chars = utf8(tuple[0]);
      writeU32(bytes, chars.length);
      for (const byte of chars) bytes.push(byte);
      for (let index = 1; index <= 5; index += 1) writeI32(bytes, tuple[index]);
      for (let index = 6; index < FIELD_COUNT; index += 1) bytes.push(tuple[index]);
    }
    return Uint8Array.from(bytes);
  }

  function hex(bytes) {
    return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  function digestCanonicalRow(cells) {
    const encoded = encodeCanonicalRow(cells);
    if (nodeCrypto) {
      return Promise.resolve(nodeCrypto.createHash('sha256').update(encoded).digest('hex'));
    }
    if (webCrypto && webCrypto.subtle) {
      return webCrypto.subtle.digest('SHA-256', encoded).then(hex);
    }
    return Promise.reject(new Error('SHA-256 is unavailable in this runtime'));
  }

  function digestCanonicalRows(rows) {
    return Promise.all((Array.isArray(rows) ? rows : []).map(digestCanonicalRow));
  }

  return Object.freeze({
    ROW_DIGEST_ALGORITHM,
    canonicalCellFromXterm,
    encodeCanonicalRow,
    digestCanonicalRow,
    digestCanonicalRows,
  });
}));
