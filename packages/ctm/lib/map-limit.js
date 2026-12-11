'use strict';

// Small bounded-concurrency mapper (no new dependency):
// runs `fn` over `items` with at most `limit` in flight at once, preserving input order
// in the returned array. Used in place of a per-file `fs.*Sync` loop so an admin scan's
// I/O overlaps instead of blocking the event loop one file at a time.
async function mapLimit(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  const results = new Array(list.length);
  let next = 0;
  async function worker() {
    while (next < list.length) {
      const idx = next++;
      results[idx] = await fn(list[idx], idx);
    }
  }
  const workerCount = Math.max(1, Math.min(limit, list.length) || 1);
  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

module.exports = { mapLimit };
