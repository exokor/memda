'use strict';

/*
 * Bounded worker writes.
 *
 * packages/shared/sqlite-write-lock.js takes the cross-process write lock for the WHOLE of a
 * `db.transaction(...)` call (see installSqliteWriteLock's `db.transaction` wrapper).
 * So "one transaction per batch" is a lock hold proportional to the batch: a worker
 * that archives every duplicate group, or re-indexes 50,000 memories, in one
 * transaction owns the primary brain lock for as long as that takes — long enough to
 * starve other writers while the resource governor sheds `db-heavy-capacity`
 * requests.
 *
 * The fix at the CALL SITE is to commit per batch: N/chunkSize transactions, each a
 * separate acquire/release, so every other writer gets the lock between chunks.
 * (The wrapper-level per-hold budget is the backstop for the sites this helper does
 * not cover — it aborts and records an incident rather than starving the daemon.)
 *
 * Deliberately NOT a "yield to the event loop" helper: better-sqlite3 is synchronous
 * and a transaction cannot span an await. Releasing the cross-process lock between
 * chunks is the whole point; the event loop is a separate concern that
 * lib/cooperative-slice.js already owns for callers that are async.
 */

const DEFAULT_CHUNK_SIZE = 200;

/**
 * Apply `applyItem` to every item, committing one transaction per `chunkSize` items.
 *
 * @param {object} db          better-sqlite3 handle (or anything with .transaction(fn))
 * @param {Iterable} items     the rows to write
 * @param {(item:any, index:number)=>void} applyItem  runs INSIDE the chunk transaction
 * @param {{chunkSize?:number, onChunk?:(info:{chunk:number,size:number,processed:number})=>void}} opts
 * @returns {{processed:number, chunks:number}}
 */
function runChunkedWriteTransaction(db, items, applyItem, opts = {}) {
  if (!db || typeof db.transaction !== 'function') {
    throw new TypeError('runChunkedWriteTransaction requires a db handle with .transaction()');
  }
  if (typeof applyItem !== 'function') {
    throw new TypeError('runChunkedWriteTransaction requires an applyItem function');
  }
  const chunkSize = opts.chunkSize === undefined ? DEFAULT_CHUNK_SIZE : Number(opts.chunkSize);
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new RangeError(`runChunkedWriteTransaction: chunkSize must be a positive integer (got ${opts.chunkSize})`);
  }
  const list = Array.isArray(items) ? items : Array.from(items || []);
  let processed = 0;
  let chunks = 0;
  for (let start = 0; start < list.length; start += chunkSize) {
    const slice = list.slice(start, start + chunkSize);
    const commit = db.transaction(() => {
      for (let i = 0; i < slice.length; i += 1) applyItem(slice[i], start + i);
    });
    commit();
    processed += slice.length;
    chunks += 1;
    if (typeof opts.onChunk === 'function') {
      opts.onChunk({ chunk: chunks, size: slice.length, processed });
    }
  }
  return { processed, chunks };
}

module.exports = { runChunkedWriteTransaction, DEFAULT_CHUNK_SIZE };
