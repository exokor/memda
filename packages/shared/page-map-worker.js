'use strict';

// The per-range
// half of the sequential page pass. `scanPages` (page-map.js) spawns one of these per contiguous page
// range. It opens the file READ-ONLY, reads its own range in 8 MiB chunks with `fs.readSync`, and
// writes every per-page result IN PLACE into the SharedArrayBuffer-backed typed arrays the parent
// handed over in `workerData` -- so a page is never the subject of its own postMessage.
//
// The ONE thing it posts back is a single message per worker carrying that worker's interior pages
// (type 2/5): their cell child pointers and the right-most pointer. Interior pages are about 1% of a
// real file, so this stays small, and it keeps the shared hashes/types/
// ncell/next4 arrays free of a fixed per-page child stride (a page may hold up to 65535 cells).
//
// Every value here is big-endian, straight off the page (SQLite file format section 1.3 header, section 1.6 b-tree
// pages); this file never interprets a SQL value.

const fs = require('node:fs');
const crypto = require('node:crypto');
const { isMainThread, parentPort, workerData } = require('node:worker_threads');

const CHUNK_BYTES = 8 * 1024 * 1024;

// A page's b-tree header sits at byte 100 on page 1 (the first 100 bytes are the database file
// header) and byte 0 on every other page.
const headerOffset = (page) => (page === 1 ? 100 : 0);

// Page types this reader recognises (file format section 1.6): 2 interior index, 5 interior table,
// 10 leaf index, 13 leaf table. Any other byte at the header offset is recorded as 0 = "not a b-tree
// page" (an overflow page, a freelist page, the lock-byte page, or free space).
const isBtreePage = (byte) => byte === 2 || byte === 5 || byte === 10 || byte === 13;
const isInteriorPage = (byte) => byte === 2 || byte === 5;

// Scan one page range and return its interior pages. The work runs only when this file is loaded
// as a worker thread: a plain require (the packed-tarball load check in pack-release.test.js) gets
// the function and no side effect, instead of a crash on a null workerData.
function scanRange({ file, pageSize, startPage, endPage, hashes, types, ncell, next4 }) {
  const fd = fs.openSync(file, 'r');
  try {
    const pagesPerChunk = Math.max(1, Math.floor(CHUNK_BYTES / pageSize));
    const chunkBytes = pagesPerChunk * pageSize;
    const chunk = Buffer.allocUnsafe(chunkBytes);

    const firstByte = (startPage - 1) * pageSize;
    const lastByte = endPage * pageSize;
    const interior = [];

    let pos = firstByte;
    while (pos < lastByte) {
      const want = Math.min(chunkBytes, lastByte - pos);
      const got = fs.readSync(fd, chunk, 0, want, pos);
      if (got <= 0) break; // short/rotated file: stop rather than spin (the parent records the count)
      const pagesHere = Math.floor(got / pageSize);
      for (let i = 0; i < pagesHere; i += 1) {
        const page = Math.floor(pos / pageSize) + i + 1;
        const base = i * pageSize;
        const head = base + headerOffset(page);

        // Page 1 hashes from byte 100 on: the file header carries change counters that move on every
        // write commit, and page 1 is compared without them.
        const hashStart = page === 1 ? base + 100 : base;
        const hashLen = page === 1 ? pageSize - 100 : pageSize;
        hashes.set(crypto.hash('sha1', chunk.subarray(hashStart, hashStart + hashLen), 'buffer'), (page - 1) * 20);

        const rawType = chunk[head];
        const type = isBtreePage(rawType) ? rawType : 0;
        types[page - 1] = type;
        // First four bytes of the page: the overflow-chain next pointer, or a freelist trunk's next
        // trunk. Recorded for every page (page 1's bytes 0..3 are the file magic and are never read as
        // a pointer -- page 1 is neither an overflow page nor a freelist trunk).
        next4[page - 1] = chunk.readUInt32BE(base);

        if (type === 0) continue;
        const cells = chunk.readUInt16BE(head + 3);
        ncell[page - 1] = cells;

        if (isInteriorPage(type)) {
          // Cell pointer array starts at header+12 on an interior page (header+8 holds the 4-byte
          // right-most child pointer); each u16 points at a cell whose first 4 bytes are a child page.
          const ptrs = new Uint32Array(cells + 1);
          for (let c = 0; c < cells; c += 1) {
            const cellPtr = chunk.readUInt16BE(head + 12 + 2 * c);
            ptrs[c] = chunk.readUInt32BE(base + cellPtr);
          }
          ptrs[cells] = chunk.readUInt32BE(head + 8);
          interior.push([page, Array.from(ptrs)]);
        }
      }
      pos += got;
    }

    return interior;
  } finally {
    fs.closeSync(fd);
  }
}

if (!isMainThread) parentPort.postMessage({ interior: scanRange(workerData) });

module.exports = { scanRange };
