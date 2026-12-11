'use strict';

const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');
const { canonicalizeForCompare } = require('./normalize');

/*
 * Equality classes for shadow parity. A result's class
 * is fixed per op in OP_META so deterministic ops are held to byte equality
 * while rank/vector ops are compared with tolerance — otherwise legitimate
 * tie-break differences would scream "mismatch" forever.
 *
 * For row-returning ops, set/rank comparisons key off a stable identity
 * (OP_META idKey, e.g. 'id') instead of whole-row bytes: SQLite and Postgres
 * return the SAME rows but with engine-specific extras (a SQLite bm25 `rank`,
 * differently-formatted timestamps), so only the identity is comparable.
 */

function keyOf(el, idKey) {
  if (idKey != null && el && typeof el === 'object') return el[idKey];
  return el;
}

// Comparison token for an element. With an idKey we coerce the identity to a
// string so cross-engine type quirks (node-pg returns BIGINT as a string,
// SQLite as a number) don't read as a divergence. Without an idKey we compare
// the element by value.
function token(el, idKey) {
  return idKey != null ? String(keyOf(el, idKey)) : JSON.stringify(keyOf(el, idKey));
}

function valueType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function previewString(value, limit = 128) {
  const s = String(value);
  return s.length > limit ? `${s.slice(0, limit)}...` : s;
}

function summarizeValue(value, { includeValues = false } = {}) {
  const type = valueType(value);
  if (type === 'string') {
    const out = {
      type,
      bytes: Buffer.byteLength(value, 'utf8'),
      sha1: crypto.createHash('sha1').update(value).digest('hex').slice(0, 16),
    };
    if (includeValues) out.preview = previewString(value);
    return out;
  }
  if (type === 'array') return { type, length: value.length };
  if (type === 'object') return { type, keyCount: Object.keys(value || {}).length };
  if (type === 'undefined') return { type };
  if (type === 'bigint') return includeValues ? { type, value: String(value) } : { type };
  if (includeValues && (type === 'number' || type === 'boolean')) return { type, value };
  return { type };
}

function diffPath(base, part) {
  if (part == null || part === '') return base || '$';
  if (typeof part === 'number') return `${base || '$'}[${part}]`;
  return `${base || '$'}.${String(part).replace(/\./g, '\\.')}`;
}

function collectDiffs(a, b, opts = {}, path = '$', out = []) {
  if (out.length >= (opts.maxDiffs || 8)) return out;
  if (isDeepStrictEqual(a, b)) return out;
  const ta = valueType(a);
  const tb = valueType(b);
  if (ta !== tb) {
    out.push({ path, primary: summarizeValue(a, opts), secondary: summarizeValue(b, opts), reason: 'type' });
    return out;
  }
  if (ta === 'array') {
    if (a.length !== b.length) out.push({ path, primary: { type: 'array', length: a.length }, secondary: { type: 'array', length: b.length }, reason: 'length' });
    const lim = Math.min(a.length, b.length, opts.maxArrayScan || 32);
    for (let i = 0; i < lim && out.length < (opts.maxDiffs || 8); i += 1) {
      collectDiffs(a[i], b[i], opts, diffPath(path, i), out);
    }
    return out;
  }
  if (ta === 'object') {
    const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
    for (const key of [...keys].sort()) {
      if (out.length >= (opts.maxDiffs || 8)) break;
      const hasA = Object.prototype.hasOwnProperty.call(a || {}, key);
      const hasB = Object.prototype.hasOwnProperty.call(b || {}, key);
      if (!hasA || !hasB) {
        out.push({
          path: diffPath(path, key),
          primary: hasA ? summarizeValue(a[key], opts) : { type: 'missing' },
          secondary: hasB ? summarizeValue(b[key], opts) : { type: 'missing' },
          reason: 'presence',
        });
        continue;
      }
      collectDiffs(a[key], b[key], opts, diffPath(path, key), out);
    }
    return out;
  }
  out.push({ path, primary: summarizeValue(a, opts), secondary: summarizeValue(b, opts), reason: 'value' });
  return out;
}

function diffSummary(a, b, opts = {}) {
  return collectDiffs(a, b, {
    includeValues: opts.detailMode === 'values' || opts.includeValues === true,
    maxDiffs: opts.maxDiffs || 8,
    maxArrayScan: opts.maxArrayScan || 32,
  });
}

function compareExact(a, b, opts = {}) {
  if (isDeepStrictEqual(a, b)) return { ok: true };
  return { ok: false, reason: 'values differ', diff: diffSummary(a, b, opts) };
}

// Same multiset of rows, order ignored (DB-default ordering differs).
function compareSet(a, b, opts = {}) {
  const { idKey } = opts;
  if (!Array.isArray(a) || !Array.isArray(b)) return compareExact(a, b, opts);
  if (a.length !== b.length) return { ok: false, reason: `len ${a.length} != ${b.length}`, diff: diffSummary(a, b, opts) };
  const sa = a.map((x) => token(x, idKey)).sort();
  const sb = b.map((x) => token(x, idKey)).sort();
  if (isDeepStrictEqual(sa, sb)) return { ok: true };
  return { ok: false, reason: 'set tokens differ', diff: diffSummary(sa, sb, opts) };
}

function topKOverlap(a, b, k, idKey) {
  const top = (arr) => (Array.isArray(arr) ? arr.slice(0, k).map((x) => token(x, idKey)) : []);
  const ta = top(a);
  const tb = new Set(top(b));
  const inter = ta.filter((x) => tb.has(x)).length;
  return inter / Math.max(ta.length, 1);
}

// Top-K identity overlap >= threshold (FTS ts_rank vs bm25, vector tie-breaks).
function compareRank(a, b, opts = {}) {
  const { k = 10, threshold = 0.9, idKey } = opts;
  if (!Array.isArray(a) || !Array.isArray(b)) return compareExact(a, b, opts);
  if (a.length === 0 && b.length === 0) return { ok: true, overlap: 1 }; // both empty = match
  const overlap = topKOverlap(a, b, k, idKey);
  return {
    ok: overlap >= threshold,
    overlap,
    reason: overlap >= threshold ? undefined : `top${k} identity overlap ${overlap.toFixed(2)} < ${threshold}`,
    diff: overlap >= threshold ? undefined : diffSummary(a.slice(0, k), b.slice(0, k), opts),
  };
}

function compare(equality, a, b, opts = {}) {
  // Canonicalize both sides first so an engine-only representation difference
  // (a NUL byte SQLite keeps but Postgres cannot store) is never counted as a
  // parity mismatch — the two are compared on the value Postgres can hold.
  const ca = canonicalizeForCompare(a);
  const cb = canonicalizeForCompare(b);
  switch (equality) {
    case 'set': return compareSet(ca, cb, opts);
    case 'rank':
    case 'vector': return compareRank(ca, cb, opts);
    case 'exact':
    default: return compareExact(ca, cb, opts);
  }
}

module.exports = { compare, compareExact, compareSet, compareRank, topKOverlap, diffSummary };
