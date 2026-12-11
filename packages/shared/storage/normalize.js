'use strict';

/*
 * One place that reconciles the value-representation differences between SQLite
 * (via better-sqlite3) and Postgres (via node-pg), so the SAME rule is applied
 * on three paths that must agree or parity silently breaks:
 *
 *   1. dev/backfill.js  — copying SQLite rows into Postgres
 *   2. pg-backend.js    — live shadow writes (bound query params)
 *   3. compare.js       — the parity comparator that diffs the two engines
 *
 * The one rule that bites today is NUL (U+0000): PostgreSQL text/json columns
 * CANNOT store it, SQLite can. If backfill strips it but the comparator does
 * not, every value that contained a NUL reads back as a false mismatch; if the
 * live write path does not strip it, Postgres rejects the write outright. The
 * policy is therefore: NUL is stripped everywhere, symmetrically, so the two
 * engines are compared on the value Postgres is actually able to hold.
 *
 * BigInt is coerced to string for the same reason: node-pg returns BIGINT as a
 * string and rejects a JS BigInt bound as a param.
 */

// Strip NUL bytes from a string (no-op for strings that don't contain one, so
// the common path allocates nothing).
function stripNul(s) {
  return typeof s === 'string' && s.includes('\0') ? s.replace(/\0/g, '') : s;
}

// Normalize a single value destined for a Postgres bind param (backfill + live
// write path). Scalars only touch strings/bigints; arrays (pg array params) are
// mapped element-wise. Objects are left alone: handlers that bind JSON already
// JSON.stringify them, and JSON.stringify escapes U+0000 as "\\u0000" (safe ASCII).
function normalizeWriteValue(v) {
  if (typeof v === 'string') return stripNul(v);
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(normalizeWriteValue);
  return v;
}

// Normalize a whole bind-param array (what node-pg's query(text, params) takes).
function normalizeParams(params) {
  return Array.isArray(params) ? params.map(normalizeWriteValue) : params;
}

// Canonical form for parity comparison: deep-strip NUL from any string so the
// SQLite side (NUL kept) and the Postgres side (NUL absent) compare equal on the
// value Postgres can actually store. Dates and BigInts are stringified because
// JSON/control reads and node-pg BIGINT decoding surface those as strings.
function canonicalizeForCompare(v) {
  if (typeof v === 'string') return stripNul(v);
  if (typeof v === 'bigint') return v.toString();
  if (v == null || typeof v !== 'object') return v;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.toISOString() : String(v);
  if (Buffer.isBuffer(v)) return v;
  if (Array.isArray(v)) return v.map(canonicalizeForCompare);
  const out = {};
  for (const k of Object.keys(v)) out[k] = canonicalizeForCompare(v[k]);
  return out;
}

module.exports = { stripNul, normalizeWriteValue, normalizeParams, canonicalizeForCompare };
