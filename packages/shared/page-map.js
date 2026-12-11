'use strict';

// A page-level reader over a QUIESCENT SQLite main file.
//
// The incremental sync finds changed rows from changed PAGES: one sequential pass over the new source
// hashes every page and records its type and, for interior pages, its child pointers, so a page can
// be assigned to the b-tree that owns it and a candidate row set can be derived from the
// changed leaves. This module is that pass, and nothing else: it reads the file with plain `fs`,
// never through SQLite (the reader reads the main file only, and refuses a
// non-empty `-wal`), and it never writes to the file it reads.
//
// What it produces:
//   readHeader(file)        page size, usable bytes, page count, first freelist trunk.
//   scanPages(file)         per-page sha1, type byte, cell count, first 4 bytes, interior child lists.
//   pageOwners(scan, roots) page -> owning b-tree root (or -1 freelist, 0 unowned).
//   leafRowids(file, pages) rowids of every cell on the given table-leaf pages.
//   buildOverflowOwners(...)  overflow page -> { root, rowid }, as a sorted sidecar buffer.
//
// The pass runs on `worker_threads` (one Worker per contiguous page range) so a large file is read at
// disk speed; the per-page results are SharedArrayBuffers the workers fill in place. Everything the
// file format decides is documented at each read below with its section 1.x reference.
//
// This module MOVED here from
// packages/installer/lib/migrate/sync/page-map.js so the coordinator's box-replica pass and the
// installer migrate share ONE page reader (the installer path is now a thin re-export). `scanPages`
// keeps its exact signature and output; `groupHashes` below is the two-level hash helper both
// sides use.

const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { Worker } = require('node:worker_threads');

// `require.resolve` (not `path.join`) so a packer that follows STATIC requires
// (packages/installer/lib/package-closure.js) sees the worker as part of this module's closure and
// ships it beside this file when this module is vendored into the installer tarball. The worker file
// guards its `parentPort.postMessage` with `if (!isMainThread)`, so resolving it here loads nothing.
const WORKER_FILE = require.resolve('./page-map-worker.js');
const SQLITE_MAGIC = 'SQLite format 3\0';
const PAGE_HEADER_OFFSET_PAGE1 = 100;

/** A refusal the page reader raises by name (never a bare Error). `code` is machine-readable. */
class PageMapRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PageMapRefusal';
    this.code = code;
  }
}

/**
 * The database file header (file format section 1.3), as this reader needs it.
 *
 * pageSize is the big-endian u16 at offset 16, where the value 1 means 65536. usable is
 * pageSize - reserved (the u8 at offset 20); every page layout calculation below uses `usable`, not
 * pageSize. pageCount is the FILE SIZE divided by pageSize, never the header's own count at offset 28:
 * a quiescent file's real length is the truth, and the header field is only recorded as a cross-check.
 * The header's count is trusted only when the "version-valid-for" number (offset 92) equals the file
 * change counter (offset 24); `headerPageCountStale` is set whenever the header count disagrees with
 * the file size, or the two counters disagree (so the header count is not vouched for at all).
 */
function readHeader(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.allocUnsafe(100);
    const got = fs.readSync(fd, head, 0, 100, 0);
    if (got < 100 || head.toString('utf8', 0, 16) !== SQLITE_MAGIC) {
      throw new PageMapRefusal('not_sqlite', `${file}: not a SQLite database file`);
    }
    const rawPageSize = head.readUInt16BE(16);
    const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
    // A power of two in [512, 65536] is the only legal page size (file format section 1.3); anything else is
    // a corrupted header, not a page size to compute with.
    if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
      throw new PageMapRefusal('not_sqlite', `${file}: invalid page size ${pageSize}`);
    }
    const reserved = head[20];
    const usable = pageSize - reserved;
    if (usable < 480) throw new PageMapRefusal('not_sqlite', `${file}: reserved bytes leave no usable page`);

    const changeCounter = head.readUInt32BE(24);
    const headerPageCount = head.readUInt32BE(28);
    const validFor = head.readUInt32BE(92);
    const freelistTrunk = head.readUInt32BE(32);
    const pageCount = Math.floor(fs.fstatSync(fd).size / pageSize);
    const headerPageCountStale = headerPageCount !== pageCount || validFor !== changeCounter;

    return { pageSize, reserved, usable, pageCount, headerPageCount, headerPageCountStale, changeCounter, validFor, freelistTrunk };
  } finally {
    fs.closeSync(fd);
  }
}

/** The default worker count: one per core, capped so a huge file never opens a silly number of fds. */
function defaultThreads() {
  try {
    return Math.max(1, Math.min(12, os.availableParallelism()));
  } catch {
    /* expected: os.availableParallelism is always present on the supported Node versions */
    return Math.min(12, os.cpus().length || 1);
  }
}

/** Contiguous [start, end] page ranges (1-based, inclusive) covering 1..pageCount in `n` slices. */
function splitRanges(pageCount, n) {
  const count = Math.max(1, Math.min(n, pageCount));
  const base = Math.floor(pageCount / count);
  const remainder = pageCount % count;
  const ranges = [];
  let next = 1;
  for (let i = 0; i < count; i += 1) {
    const size = base + (i < remainder ? 1 : 0);
    ranges.push([next, next + size - 1]);
    next += size;
  }
  return ranges;
}

/** One Worker over one range; resolves with that range's interior page list, rejects on worker error. */
function runRange(job) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_FILE, { workerData: job });
    const interior = [];
    worker.on('message', (msg) => {
      if (msg && Array.isArray(msg.interior)) interior.push(...msg.interior);
    });
    worker.on('error', reject);
    worker.on('exit', (code) => {
      if (code === 0) resolve(interior);
      else reject(new PageMapRefusal('worker_failed', `${job.file}: page-map worker exited with code ${code}`));
    });
  });
}

/**
 * One sequential pass over a quiescent SQLite main file. Spawns `threads` Workers (default
 * min(12, os.availableParallelism())), each owning a contiguous page range and reading 8 MiB chunks
 * with fs.readSync. Per-page results land in SharedArrayBuffer-backed typed arrays (no per-page
 * postMessage); only each worker's interior-page list comes back by message.
 *
 * Returns:
 *   hashes  Buffer(pageCount*20)      sha1 of each page (page 1: bytes 100..end)
 *   types   Uint8Array(pageCount)     b-tree type byte (2/5/10/13), else 0
 *   ncell   Uint16Array(pageCount)    cell count on a b-tree page, else 0
 *   next4   Uint32Array(pageCount)    first four bytes big-endian (overflow next / freelist next)
 *   children Map<page, Uint32Array>   interior pages: cell child pointers + the right-most pointer
 *
 * With refuseWal (the default), a `${file}-wal` that exists with size > 0 is a refusal, named
 * `wal_not_empty`: the reader never silently ignores a WAL.
 */
async function scanPages(file, { threads, refuseWal = true } = {}) {
  if (refuseWal) {
    const wal = `${file}-wal`;
    let walSize = 0;
    try {
      walSize = fs.statSync(wal).size;
    } catch {
      /* expected: a quiescent database has no -wal beside it; a missing one is size 0 */
      walSize = 0;
    }
    if (walSize > 0) {
      throw new PageMapRefusal('wal_not_empty', `${file}: WAL is not empty (${walSize} bytes); checkpoint or snapshot it first`);
    }
  }

  const header = readHeader(file);
  const { pageSize, pageCount } = header;
  // Every per-page array is backed by a SharedArrayBuffer the workers write in place: a Buffer whose
  // storage is shared keeps the return type (`hashes` is a Buffer) while still sharing memory,
  // and the typed arrays are shared views. Nothing per page is ever posted back.
  const hashes = Buffer.from(new SharedArrayBuffer(pageCount * 20));
  const types = new Uint8Array(new SharedArrayBuffer(pageCount));
  const ncell = new Uint16Array(new SharedArrayBuffer(pageCount * 2));
  const next4 = new Uint32Array(new SharedArrayBuffer(pageCount * 4));

  const ranges = splitRanges(pageCount, threads === undefined ? defaultThreads() : threads);
  const jobs = ranges.map(([startPage, endPage]) => runRange({
    file, pageSize, pageCount, startPage, endPage, hashes, types, ncell, next4,
  }));
  const perRange = await Promise.all(jobs);

  const children = new Map();
  for (const range of perRange) {
    for (const [page, ptrs] of range) children.set(page, Uint32Array.from(ptrs));
  }

  return { file, pageSize, usable: header.usable, pageCount, freelistTrunk: header.freelistTrunk, hashes, types, ncell, next4, children };
}

/**
 * two-level hash, level 1: the group hash of every `groupPages`-page run of `pageHashes`.
 *
 * `pageHashes` is `scanPages(...).hashes` — a `Buffer(pageCount*20)` of per-page sha1 digests in page
 * order — or any array of 20-byte page-hash buffers in page order. Group `g` covers pages
 * `[g*groupPages, (g+1)*groupPages)` and its hash is sha1 over their CONCATENATED page hashes, so a
 * single changed page changes exactly one group. The last group is short when `pageCount` is not a
 * multiple of `groupPages`; an empty list has no groups.
 *
 * Returns an array of 40-char lowercase hex strings, one per group, index = group number (the
 * `group_hashes: [hex20…]` the coordinator compares in `begin`). Both the box (box-replica-source.js)
 * and the coordinator receiver call THIS function, so the two levels can never drift.
 */
function groupHashes(pageHashes, groupPages) {
  const pageHashBytes = 20;
  const perGroup = Math.max(1, Math.trunc(groupPages) || 1);
  // Accept either a packed Buffer(pageCount*20) (what scanPages returns) or an array of 20-byte
  // page-hash buffers in page order.
  const asArray = Array.isArray(pageHashes) ? pageHashes : null;
  const total = asArray
    ? asArray.length
    : Math.floor(((pageHashes && pageHashes.length) || 0) / pageHashBytes);
  const sliceOf = (from, to) => (asArray
    ? Buffer.concat(asArray.slice(from, to))
    : pageHashes.subarray(from * pageHashBytes, to * pageHashBytes));
  const groups = [];
  for (let start = 0; start < total; start += perGroup) {
    groups.push(crypto.hash('sha1', sliceOf(start, Math.min(start + perGroup, total)), 'hex'));
  }
  return groups;
}

/**
 * Page -> owning b-tree root, from `scan.children` alone (the map is built from
 * interior pages, so it costs no extra I/O).
 *
 * Walks down from every root in `roots` (sqlite_master, rootpage 1, is always added), setting
 * `owner[page] = rootpage` for the root, every interior page and every child page. Then walks the
 * freelist from the header's first trunk (offset 32): each trunk's u32 next at 0 and u32 leaf count
 * at 4, then the leaf page numbers, all set to -1. Everything else stays 0 (overflow pages, the
 * lock-byte page). A child pointer that is out of range, a page reached twice in one walk, or two
 * roots claiming the same page is a corrupt tree and refuses as `corrupt_tree`.
 *
 * @param {{file: string, pageSize: number, pageCount: number, freelistTrunk: number,
 *           children: Map<number, Uint32Array>}} scan the object scanPages returned
 * @param {Array<{name: string, rootpage: number}>} roots
 * @returns {Int32Array} length pageCount + 1 (index 0 unused)
 */
function pageOwners(scan, roots) {
  const { pageCount, children } = scan;
  const owner = new Int32Array(pageCount + 1);
  const claimed = (page) => owner[page] !== 0;

  const walk = (rootPage) => {
    const stack = [rootPage];
    while (stack.length) {
      const page = stack.pop();
      const kids = children.get(page);
      if (!kids) continue;
      for (const child of kids) {
        if (!Number.isInteger(child) || child < 1 || child > pageCount) {
          throw new PageMapRefusal('corrupt_tree', `page ${page} points at out-of-range child ${child}`);
        }
        if (claimed(child)) {
          throw new PageMapRefusal('corrupt_tree', `page ${child} is reached more than once (cycle or shared page)`);
        }
        owner[child] = rootPage;
        stack.push(child);
      }
    }
  };

  const seenRoots = new Set();
  for (const root of roots) {
    const rootPage = Number(root && root.rootpage);
    if (!Number.isInteger(rootPage) || rootPage < 1 || rootPage > pageCount) continue; // 0: a view or virtual table
    if (seenRoots.has(rootPage)) continue;
    seenRoots.add(rootPage);
    if (claimed(rootPage)) throw new PageMapRefusal('corrupt_tree', `root page ${rootPage} is already owned by another b-tree`);
    owner[rootPage] = rootPage;
    walk(rootPage);
  }
  if (!seenRoots.has(1)) {
    owner[1] = 1; // sqlite_master is always a root
    walk(1);
  }

  // Freelist: trunk pages and their leaves are marked -1.
  let trunk = scan.freelistTrunk;
  const visitedTrunks = new Set();
  while (trunk !== 0) {
    if (!Number.isInteger(trunk) || trunk < 1 || trunk > pageCount) {
      throw new PageMapRefusal('corrupt_tree', `freelist trunk ${trunk} is out of range`);
    }
    if (visitedTrunks.has(trunk)) throw new PageMapRefusal('corrupt_tree', `freelist trunk ${trunk} repeats`);
    visitedTrunks.add(trunk);
    const bytes = readPageBuffer(scan, trunk);
    const next = bytes.readUInt32BE(0);
    const count = bytes.readUInt32BE(4);
    owner[trunk] = -1;
    for (let i = 0; i < count; i += 1) {
      const leaf = bytes.readUInt32BE(8 + 4 * i);
      if (leaf < 1 || leaf > pageCount) throw new PageMapRefusal('corrupt_tree', `freelist leaf ${leaf} is out of range`);
      owner[leaf] = -1;
    }
    trunk = next;
  }

  return owner;
}

// The freelist walk needs a trunk page's bytes; it reads them from the file directly. `pageOwners`
// normally runs against an already-scanned file; keeping this read self-contained keeps the function
// signature (`pageOwners(scan, roots)`) and avoids a second full pass.
function readPageBuffer(scan, page) {
  const fd = fs.openSync(scan.file, 'r');
  try {
    const buf = Buffer.allocUnsafe(scan.pageSize);
    fs.readSync(fd, buf, 0, scan.pageSize, (page - 1) * scan.pageSize);
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * SQLite variable-length integer (file format section 2.1 record format): big-endian 7-bit groups, at most
 * nine bytes, where the ninth contributes all 8 bits. The value is read as a signed 64-bit integer,
 * which is what a rowid is.
 */
function readVarint(buf, offset) {
  let value = 0n;
  for (let i = 0; i < 8; i += 1) {
    const byte = buf[offset + i];
    value = (value << 7n) | BigInt(byte & 0x7f);
    if ((byte & 0x80) === 0) return { value: BigInt.asIntN(64, value), length: i + 1 };
  }
  value = (value << 8n) | BigInt(buf[offset + 8]);
  return { value: BigInt.asIntN(64, value), length: 9 };
}

/**
 * The rowids of every cell on the given table-leaf pages (type 13). A table-leaf cell is
 * `varint payload-size, varint rowid, payload` (file format sections 1.6, 2.1); only the two varints are
 * read here. Pages that are not table leaves are skipped. Returns Map<page, BigInt64Array>.
 *
 * @param {string} file
 * @param {Iterable<number>} pages
 * @param {{usable?: number}} [options] usable bytes per page (defaults to the header's)
 */
function leafRowids(file, pages, { usable } = {}) {
  const header = readHeader(file);
  const pageSize = header.pageSize;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(pageSize);
    const out = new Map();
    for (const rawPage of pages) {
      const page = Number(rawPage);
      if (!Number.isInteger(page) || page < 1) continue;
      const got = fs.readSync(fd, buf, 0, pageSize, (page - 1) * pageSize);
      if (got < pageSize) continue;
      const head = page === 1 ? PAGE_HEADER_OFFSET_PAGE1 : 0;
      if (buf[head] !== 13) continue; // not a table-leaf page
      const cells = buf.readUInt16BE(head + 3);
      const rowids = new BigInt64Array(cells);
      for (let i = 0; i < cells; i += 1) {
        const cellPtr = buf.readUInt16BE(head + 8 + 2 * i);
        const payload = readVarint(buf, cellPtr);
        const rowid = readVarint(buf, cellPtr + payload.length);
        rowids[i] = rowid.value;
      }
      out.set(page, rowids);
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Overflow page -> { root, rowid } for every overflow chain of every table-leaf cell.
 * Built pre-window for the OLD side (S_n); the local-payload split is file format
 * X = U - 35, M = floor((U - 12) * 32 / 255) - 23, K = M + ((P - M) % (U - 4)), local = K <= X ? K : M.
 * When the payload P exceeds X the first overflow page is the u32 right after the local payload; the
 * chain is followed through `scan.next4` until 0.
 *
 * Only table-leaf pages (type 13) whose owner is a b-tree root (owner > 0) are walked: an index
 * b-tree's leaf cells have a different layout, and overflow pages themselves are unowned (owner 0).
 *
 * Returns a Buffer of sorted 16-byte records (u32 page, u32 root, i64 rowid, big-endian); look one up
 * with overflowOwnerOf(buf, page).
 */
function buildOverflowOwners(file, scan, owners, { usable } = {}) {
  const pageSize = scan.pageSize;
  const U = usable === undefined ? scan.usable : usable;
  const X = U - 35;
  const M = Math.floor(((U - 12) * 32) / 255) - 23;
  const records = [];

  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(pageSize);
    for (let page = 1; page <= scan.pageCount; page += 1) {
      if (scan.types[page - 1] !== 13) continue;
      const root = owners[page];
      if (!(root > 0)) continue; // unowned, freelist, or a non-table root
      const got = fs.readSync(fd, buf, 0, pageSize, (page - 1) * pageSize);
      if (got < pageSize) continue;
      const head = page === 1 ? PAGE_HEADER_OFFSET_PAGE1 : 0;
      const cells = buf.readUInt16BE(head + 3);
      for (let i = 0; i < cells; i += 1) {
        const cellPtr = buf.readUInt16BE(head + 8 + 2 * i);
        const payload = readVarint(buf, cellPtr);
        const rowid = readVarint(buf, cellPtr + payload.length);
        const size = Number(payload.value);
        if (size <= X) continue; // fully local: no overflow
        const K = M + ((size - M) % (U - 4));
        const local = K <= X ? K : M;
        let overflow = buf.readUInt32BE(cellPtr + payload.length + rowid.length + local);
        const chain = new Set();
        while (overflow !== 0) {
          if (!Number.isInteger(overflow) || overflow < 1 || overflow > scan.pageCount) {
            throw new PageMapRefusal('corrupt_tree', `page ${page} overflow chain leaves the file at ${overflow}`);
          }
          if (chain.has(overflow)) throw new PageMapRefusal('corrupt_tree', `page ${page} overflow chain cycles at ${overflow}`);
          chain.add(overflow);
          records.push([overflow, root, rowid.value]);
          overflow = scan.next4[overflow - 1];
        }
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  records.sort((a, b) => a[0] - b[0]);
  const out = Buffer.allocUnsafe(records.length * 16);
  for (let i = 0; i < records.length; i += 1) {
    const [page, root, rowid] = records[i];
    out.writeUInt32BE(page, i * 16);
    out.writeUInt32BE(root, i * 16 + 4);
    out.writeBigInt64BE(rowid, i * 16 + 8);
  }
  return out;
}

/** Binary search a buildOverflowOwners buffer for `page`; returns { root, rowid } or null. */
function overflowOwnerOf(buf, page) {
  const count = Math.floor(buf.length / 16);
  let lo = 0;
  let hi = count - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const at = mid * 16;
    const found = buf.readUInt32BE(at);
    if (found === page) return { root: buf.readUInt32BE(at + 4), rowid: buf.readBigInt64BE(at + 8) };
    if (found < page) lo = mid + 1;
    else hi = mid - 1;
  }
  return null;
}

/** Persist an overflow-owner buffer to its sidecar path (`<snap>.ovf`). */
function writeOverflowOwners(file, buf) {
  fs.writeFileSync(file, buf);
}

/** Read an overflow-owner sidecar written by writeOverflowOwners. */
function readOverflowOwners(file) {
  return fs.readFileSync(file);
}

module.exports = {
  readHeader,
  scanPages,
  groupHashes,
  pageOwners,
  leafRowids,
  buildOverflowOwners,
  overflowOwnerOf,
  writeOverflowOwners,
  readOverflowOwners,
  PageMapRefusal,
};
