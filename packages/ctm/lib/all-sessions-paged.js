'use strict';

// The main-thread
// assembler for the keyset-paged session catalog. It drives runReadPoolOp('getAllSessionsData',
// {..., afterRowid, pageRows, pageBytes}) once per page until the worker reports hasMore === false,
// so a worker's reply never has to carry the whole catalog and overflow the read pool. One overall deadline spans every
// page: each page gets the remaining time, and running out throws the pool's own expiry error
// (CTM_READ_POOL_REQUEST_EXPIRED), which every caller's existing onFail path already handles.

const { _expiredError, _abortError } = require('./read-pool-errors');

// 4x the old single-reply cap. An assembled catalog over this is a typed refusal rather than
// an unbounded main-thread allocation.
const ALL_SESSIONS_TOTAL_MAX_BYTES = 256 * 1024 * 1024;
const ALL_SESSIONS_OP = 'getAllSessionsData';

// runReadPoolOp(op, payload, options) -> Promise<{ rows, providerChildMappings, nextAfterRowid, hasMore, pageBytes }>
// Returns { rows, providerChildMappings, pages, totalBytes }.
async function readAllSessionsPaged(runReadPoolOp, payload = {}, options = {}) {
  const { timeoutMs, signal, ...restOptions } = options || {};
  const deadline = Number(timeoutMs) > 0 ? Date.now() + Number(timeoutMs) : 0;
  const rows = [];
  let providerChildMappings = [];
  let pages = 0;
  let totalBytes = 0;
  let afterRowid = 0;
  for (;;) {
    if (signal?.aborted) throw _abortError(signal);
    if (deadline > 0 && Date.now() >= deadline) throw _expiredError(ALL_SESSIONS_OP);
    const pageOptions = { ...restOptions, signal };
    if (deadline > 0) pageOptions.timeoutMs = Math.max(1, deadline - Date.now());
    else if (timeoutMs != null) pageOptions.timeoutMs = timeoutMs;
    const page = await runReadPoolOp(ALL_SESSIONS_OP, {
      ...payload,
      afterRowid,
      pageRows: payload.pageRows,
      pageBytes: payload.pageBytes,
    }, pageOptions);
    pages += 1;
    const pageRows = Array.isArray(page?.rows) ? page.rows : [];
    if (pages === 1) {
      providerChildMappings = Array.isArray(page?.providerChildMappings) ? page.providerChildMappings : [];
    }
    for (const row of pageRows) rows.push(row);
    totalBytes += Number(page?.pageBytes) || 0;
    if (totalBytes > ALL_SESSIONS_TOTAL_MAX_BYTES) {
      throw Object.assign(new Error('session catalog exceeds total byte bound'), {
        code: 'CTM_ALL_SESSIONS_TOO_LARGE',
        totalBytes,
        limitBytes: ALL_SESSIONS_TOTAL_MAX_BYTES,
      });
    }
    if (page?.hasMore !== true) break;
    const next = Number(page?.nextAfterRowid);
    if (!Number.isFinite(next) || next <= afterRowid) {
      // A page that claims hasMore but does not move the cursor would loop forever.
      throw Object.assign(new Error('session catalog page did not advance'), {
        code: 'CTM_ALL_SESSIONS_NO_PROGRESS',
        afterRowid,
        nextAfterRowid: page?.nextAfterRowid,
      });
    }
    afterRowid = next;
  }
  console.log(`[all-sessions] pages=${pages} rows=${rows.length} bytes=${totalBytes} reason=${payload.telemetryReason || ''}`);
  return { rows, providerChildMappings, pages, totalBytes };
}

module.exports = { ALL_SESSIONS_TOTAL_MAX_BYTES, readAllSessionsPaged };
