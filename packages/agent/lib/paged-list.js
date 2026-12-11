'use strict';

// Paged-list primitive. Pure: no DB,
// no brain. A list endpoint reads `page_size` + `page_token`, asks its store
// for pageSize + 1 rows after `afterKey` in key order, and hands them to
// fitPageToBudget, which measures the real response and halves the page until
// it fits -- never dropping a field, never dropping a row without a
// continuation token.

const crypto = require('node:crypto');

const PAGE_SIZE_MAX = 500;
const PAGE_BYTE_BUDGET = 512 * 1024;

function pageError(code, message, status = 400) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function filterHash(filter) {
  const entries = Object.entries(filter || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex').slice(0, 16);
}

function encodePageToken(afterKey, filter) {
  return Buffer.from(JSON.stringify({ v: 1, after: String(afterKey), f: filterHash(filter) })).toString('base64url');
}

function decodePageToken(token, filter) {
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8'));
  } catch (e) {
    // HANDLE: an undecodable token is the caller's malformed input -> 400
    throw pageError('invalid_page_token', 'page_token is malformed');
  }
  if (!parsed || parsed.v !== 1 || typeof parsed.after !== 'string' || typeof parsed.f !== 'string') {
    throw pageError('invalid_page_token', 'page_token is malformed');
  }
  if (parsed.f !== filterHash(filter)) {
    throw pageError('invalid_page_token', 'page_token was issued for a different filter');
  }
  return parsed.after;
}

// Precondition: the caller has checked that page_size is present.
function parsePageRequest(searchParams, { filter = {}, maxPageSize = PAGE_SIZE_MAX } = {}) {
  const raw = searchParams.get('page_size');
  if (raw === null || !/^[+-]?\d+$/.test(raw.trim()) || Number.parseInt(raw, 10) < 1) {
    throw pageError('invalid_page_size', 'page_size must be an integer from 1 to ' + maxPageSize);
  }
  const pageSize = Math.min(Number.parseInt(raw, 10), maxPageSize);
  const token = searchParams.get('page_token');
  return { pageSize, afterKey: token ? decodePageToken(token, filter) : '' };
}

// rows: up to pageSize + 1 rows in key order (the extra row only signals
// "more"). buildPayload(keptRows, nextPageToken) builds the response object.
function fitPageToBudget(rows, buildPayload, { pageSize, keyOf, filter, maxBytes = PAGE_BYTE_BUDGET } = {}) {
  let n = Math.min(rows.length, pageSize);
  for (;;) {
    const kept = rows.slice(0, n);
    const nextToken = rows.length > n ? encodePageToken(keyOf(kept[n - 1]), filter) : '';
    const payload = buildPayload(kept, nextToken);
    if (Buffer.byteLength(JSON.stringify(payload)) <= maxBytes) return payload;
    if (n <= 1) {
      const err = new Error(`a single list row exceeds the ${maxBytes}-byte page budget`);
      err.code = 'MEMDA_HTTP_RESPONSE_TOO_LARGE';
      throw err;
    }
    n = Math.floor(n / 2);
  }
}

module.exports = { PAGE_BYTE_BUDGET, parsePageRequest, encodePageToken, decodePageToken, fitPageToBudget };
