'use strict';

// Compare the page reader `packages/installer/lib/migrate/sync/page-map.js` against SQLite's OWN view of the same file.
//
// Everything here is a SYNTHETIC database in a temp dir: made-up rows, a seeded PRNG, no real
// identifiers, no real home. `dbstat` (a SQLite virtual table, present in this build) is the oracle:
// Compares our owner map to dbstat page by page, compares our parsed rowids to
// `SELECT rowid`, compares our overflow map to dbstat's overflow pages AND to a brute-force
// chain walk from each cell, pins the WAL refusal, pins the hash rules (only the touched
// leaf changes; page 1's header bytes are excluded). dbstat never runs in production -- it is the
// test's independent cross-check.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { tmpDir } = require('./helpers');
const {
  readHeader,
  scanPages,
  pageOwners,
  leafRowids,
  buildOverflowOwners,
  overflowOwnerOf,
  writeOverflowOwners,
  readOverflowOwners,
  PageMapRefusal,
} = require('../lib/migrate/sync/page-map');

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;

// A deterministic PRNG (mulberry32): the workload is random in shape but byte-identical per seed.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const int = (rand, lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));

// ---------------------------------------------------------------------------------------------
// workload
// ---------------------------------------------------------------------------------------------

// journal_mode=DELETE so the file is quiescent the moment the connection closes (no -wal to
// checkpoint): a rowid table with small rows, a rowid table with multi-page BLOB values (overflow
// chains), a table with a TEXT PRIMARY KEY (implicit rowid), a WITHOUT ROWID table and an index.
// The operations exercise inserts, updates, deletes, a whole-table DELETE (pages freed without being
// rewritten) and a reinsert that reuses the freelist.
function buildWorkload(file, seed, { pageSize = 4096 } = {}) {
  const rand = mulberry32(seed);
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec(`PRAGMA page_size = ${pageSize}`);
    // One transaction: a per-statement commit would fsync on a loaded host and dominate the test.
    // The file is still quiescent (journal_mode=DELETE) the moment the connection closes.
    db.exec('BEGIN');
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, v BLOB)');
    db.exec('CREATE TABLE tp (k TEXT PRIMARY KEY, v TEXT)');
    db.exec('CREATE TABLE wr (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID');
    db.exec('CREATE INDEX t_v ON t (v)');

    const insT = db.prepare('INSERT INTO t (id, v) VALUES (?, ?)');
    const tRows = int(rand, 90, 160);
    for (let i = 0; i < tRows; i += 1) insT.run(i, 'v'.repeat(int(rand, 40, 440)));

    const insBig = db.prepare('INSERT INTO big (id, v) VALUES (?, ?)');
    for (let i = 0; i < 6; i += 1) insBig.run(i, Buffer.alloc(int(rand, 5000, 12000), 65 + i));

    const insTp = db.prepare('INSERT INTO tp (k, v) VALUES (?, ?)');
    for (let i = 0; i < 30; i += 1) insTp.run(`k${i}`, 'p'.repeat(int(rand, 20, 220)));

    const insWr = db.prepare('INSERT INTO wr (k, v) VALUES (?, ?)');
    for (let i = 0; i < 40; i += 1) insWr.run(`w${i}`, 'r'.repeat(int(rand, 10, 300)));

    const updT = db.prepare('UPDATE t SET v = ? WHERE id = ?');
    for (let i = 0; i < 12; i += 1) updT.run('u'.repeat(int(rand, 30, 500)), int(rand, 0, tRows - 1));
    // A same-table BLOB update that changes length (fresh overflow chain) and one that does not.
    db.prepare('UPDATE big SET v = ? WHERE id = ?').run(Buffer.alloc(9000, 0x5a), 0);
    db.prepare('UPDATE big SET v = ? WHERE id = ?').run(Buffer.alloc(7000, 0x6b), 1);

    const delT = db.prepare('DELETE FROM t WHERE id = ?');
    for (let i = 0; i < 20; i += 1) delT.run(int(rand, 0, tRows - 1));
    // Whole-table DELETE: SQLite frees the pages without rewriting them (the classification rule's case).
    db.exec('DELETE FROM t');
    for (let i = 0; i < 25; i += 1) insT.run(1000 + i, 'z'.repeat(int(rand, 60, 360)));

    db.exec('DELETE FROM tp');
    for (let i = 0; i < 10; i += 1) insTp.run(`n${i}`, 'q'.repeat(int(rand, 30, 180)));
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------
// SQLite-side oracles
// ---------------------------------------------------------------------------------------------

const readOnly = (file) => new DatabaseSync(file, { readOnly: true });

// dbstat names the schema b-tree `sqlite_schema`; map every name it can report to a root page.
function rootByName(db) {
  const map = new Map([['sqlite_schema', 1], ['sqlite_master', 1]]);
  for (const row of db.prepare('SELECT name, rootpage FROM sqlite_master WHERE rootpage > 0').all()) map.set(row.name, row.rootpage);
  return map;
}

function roots(db) {
  return db.prepare('SELECT name, type, rootpage FROM sqlite_master WHERE rootpage > 0').all()
    .map((row) => ({ name: row.name, type: row.type, rootpage: row.rootpage }));
}

// name -> rootpage for the ROWID tables only (a WITHOUT ROWID table's b-tree is an index b-tree).
function rowidTables(db) {
  const withoutRowid = new Set();
  for (const row of db.prepare('PRAGMA table_list').all()) if (row.wr) withoutRowid.add(row.name);
  const map = new Map();
  for (const row of db.prepare("SELECT name, rootpage FROM sqlite_master WHERE type = 'table' AND rootpage > 0").all()) {
    if (!withoutRowid.has(row.name)) map.set(row.name, row.rootpage);
  }
  return map;
}

const stats = (db) => db.prepare('SELECT name, pageno, pagetype FROM dbstat').all().map((row) => ({ ...row }));

// The page numbers of `root`'s table leaves, from OUR map (owner + type 13).
function ourLeaves(scan, owners, root) {
  const out = [];
  for (let page = 1; page <= scan.pageCount; page += 1) if (owners[page] === root && scan.types[page - 1] === 13) out.push(page);
  return out;
}

const compareBig = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const compareNum = (a, b) => a - b;

// ---------------------------------------------------------------------------------------------
// Over 10 seeds
// ---------------------------------------------------------------------------------------------

test('pageOwners agrees with dbstat page by page (10 seeds)', async (t) => {
  const dir = tmpDir(t, 'page-map-owners-');
  for (let seed = 1; seed <= 10; seed += 1) {
    const file = path.join(dir, `w${seed}.db`);
    buildWorkload(file, seed);
    const scan = await scanPages(file);
    const db = readOnly(file);
    try {
      const owners = pageOwners(scan, roots(db));
      const names = rootByName(db);
      const rows = stats(db);
      assert.ok(rows.length > 0, `seed ${seed}: dbstat returned no pages`);

      for (const row of rows) {
        if (row.pagetype === 'overflow') {
          assert.equal(owners[row.pageno], 0, `seed ${seed}: overflow page ${row.pageno} must be unowned`);
        } else {
          assert.equal(owners[row.pageno], names.get(row.name), `seed ${seed}: page ${row.pageno} (${row.name})`);
        }
      }

      // Every freelist page is -1, and there are exactly `PRAGMA freelist_count` of them.
      const freelist = db.prepare('PRAGMA freelist_count').get().freelist_count;
      let minusOne = 0;
      for (let page = 1; page <= scan.pageCount; page += 1) if (owners[page] === -1) minusOne += 1;
      assert.equal(minusOne, freelist, `seed ${seed}: number of -1 pages`);
      assert.ok(freelist > 0, `seed ${seed}: the workload should have freed pages (got ${freelist})`);
    } finally {
      db.close();
    }
  }
});

test('leafRowids equals SELECT rowid per table (10 seeds)', async (t) => {
  const dir = tmpDir(t, 'page-map-rowids-');
  for (let seed = 1; seed <= 10; seed += 1) {
    const file = path.join(dir, `w${seed}.db`);
    buildWorkload(file, seed);
    const scan = await scanPages(file);
    const db = readOnly(file);
    try {
      const owners = pageOwners(scan, roots(db));
      for (const [table, root] of rowidTables(db)) {
        const leaves = ourLeaves(scan, owners, root);
        // The same leaf set dbstat reports for the table (the two views must coincide).
        const dbstatLeaves = db.prepare("SELECT pageno FROM dbstat WHERE name = ? AND pagetype = 'leaf'").all(table).map((r) => r.pageno).sort(compareNum);
        assert.deepEqual([...leaves].sort(compareNum), dbstatLeaves, `seed ${seed}: leaf pages of ${table}`);

        const parsed = leafRowids(file, leaves, { usable: scan.usable });
        const got = [];
        for (const rowids of parsed.values()) for (const value of rowids) got.push(value);
        got.sort(compareBig);
        const want = db.prepare(`SELECT rowid AS rid FROM ${q(table)}`).all().map((row) => BigInt(row.rid)).sort(compareBig);
        assert.deepEqual(got, want, `seed ${seed}: rowids of ${table}`);
      }
    } finally {
      db.close();
    }
  }
});

// A brute-force walk of every cell's overflow chain, from the file bytes alone (dbstat supplies the
// leaf page set, so this does not lean on our owner map for where to look).
function bruteForceOverflow(file, pageSize, usable, leafPagesByRoot) {
  const buf = fs.readFileSync(file);
  const X = usable - 35;
  const M = Math.floor(((usable - 12) * 32) / 255) - 23;
  const out = new Map();
  for (const pages of leafPagesByRoot.values()) {
    for (const page of pages) {
      const base = (page - 1) * pageSize;
      const head = page === 1 ? 100 : 0;
      if (buf[base + head] !== 13) continue;
      const cells = buf.readUInt16BE(base + head + 3);
      for (let i = 0; i < cells; i += 1) {
        const cell = base + buf.readUInt16BE(base + head + 8 + 2 * i);
        const payload = cellVarint(buf, cell);
        const rowid = cellVarint(buf, cell + payload.length);
        const size = Number(payload.value);
        if (size <= X) continue;
        const K = M + ((size - M) % (usable - 4));
        const local = K <= X ? K : M;
        let overflow = buf.readUInt32BE(cell + payload.length + rowid.length + local);
        while (overflow !== 0) {
          out.set(overflow, rowid.value);
          overflow = buf.readUInt32BE((overflow - 1) * pageSize);
        }
      }
    }
  }
  return out;
}

function cellVarint(buf, offset) {
  let value = 0n;
  for (let i = 0; i < 8; i += 1) {
    const byte = buf[offset + i];
    value = (value << 7n) | BigInt(byte & 0x7f);
    if ((byte & 0x80) === 0) return { value: BigInt.asIntN(64, value), length: i + 1 };
  }
  value = (value << 8n) | BigInt(buf[offset + 8]);
  return { value: BigInt.asIntN(64, value), length: 9 };
}

test('buildOverflowOwners equals dbstat overflow pages and a brute-force chain walk (10 seeds)', async (t) => {
  const dir = tmpDir(t, 'page-map-overflow-');
  for (let seed = 1; seed <= 10; seed += 1) {
    const file = path.join(dir, `w${seed}.db`);
    buildWorkload(file, seed);
    const scan = await scanPages(file);
    const db = readOnly(file);
    try {
      const owners = pageOwners(scan, roots(db));
      const tables = rowidTables(db);
      const rootToName = new Map([...tables].map(([name, root]) => [root, name]));
      const buf = buildOverflowOwners(file, scan, owners, { usable: scan.usable });
      assert.equal(buf.length % 16, 0);

      const ours = new Map();
      for (let i = 0; i < buf.length / 16; i += 1) {
        ours.set(buf.readUInt32BE(i * 16), { root: buf.readUInt32BE(i * 16 + 4), rowid: buf.readBigInt64BE(i * 16 + 8) });
      }
      for (const info of ours.values()) assert.ok(rootToName.has(info.root), `seed ${seed}: root ${info.root} is not a rowid table`);

      // dbstat's overflow pages of rowid tables (the WITHOUT ROWID table's overflow pages are not ours).
      const expected = [...new Set(stats(db).filter((r) => r.pagetype === 'overflow' && tables.has(r.name)).map((r) => r.pageno))].sort(compareNum);
      assert.deepEqual([...ours.keys()].sort(compareNum), expected, `seed ${seed}: overflow page set`);
      assert.ok(expected.length > 0, `seed ${seed}: workload should have overflow pages`);

      // The owning rowid of every page equals a brute-force walk from the cell.
      const leafPagesByRoot = new Map();
      for (const [name, root] of tables) {
        leafPagesByRoot.set(root, db.prepare("SELECT pageno FROM dbstat WHERE name = ? AND pagetype = 'leaf'").all(name).map((r) => r.pageno));
      }
      const brute = bruteForceOverflow(file, scan.pageSize, scan.usable, leafPagesByRoot);
      assert.equal(brute.size, ours.size, `seed ${seed}: brute-force chain count`);
      for (const [page, info] of ours) assert.equal(brute.get(page), info.rowid, `seed ${seed}: page ${page} owning rowid`);

      // And the page really carries that row's bytes: the payload (after the 4-byte next pointer)
      // is a slice of the row value.
      const pageBuf = Buffer.allocUnsafe(scan.pageSize);
      const fd = fs.openSync(file, 'r');
      try {
        for (const [page, info] of ours) {
          fs.readSync(fd, pageBuf, 0, scan.pageSize, (page - 1) * scan.pageSize);
          let end = scan.usable;
          while (end > 4 && pageBuf[end - 1] === 0) end -= 1;
          const payload = pageBuf.subarray(4, end);
          const value = Buffer.from(db.prepare(`SELECT v FROM ${q(rootToName.get(info.root))} WHERE rowid = ?`).get(Number(info.rowid)).v);
          assert.ok(value.includes(payload), `seed ${seed}: page ${page} content is not part of rowid ${info.rowid}`);
        }
      } finally {
        fs.closeSync(fd);
      }

      // The binary-search lookup and the sidecar round-trip agree with the record order.
      for (const [page, info] of ours) {
        const found = overflowOwnerOf(buf, page);
        assert.deepEqual(found, { root: info.root, rowid: info.rowid }, `seed ${seed}: overflowOwnerOf(${page})`);
      }
      assert.equal(overflowOwnerOf(buf, 0), null);
    } finally {
      db.close();
    }
  }

  const side = path.join(dir, 'roundtrip.ovf');
  writeOverflowOwners(side, Buffer.alloc(32, 7));
  assert.deepEqual(readOverflowOwners(side), Buffer.alloc(32, 7));
});

// ---------------------------------------------------------------------------------------------
// The WAL refusal
// ---------------------------------------------------------------------------------------------

test('scanPages refuses a non-empty -wal with wal_not_empty', async (t) => {
  const dir = tmpDir(t, 'page-map-wal-');
  const file = path.join(dir, 'q.db');
  buildWorkload(file, 7);

  // No -wal beside a quiescent file: the pass runs.
  await scanPages(file);

  // A zero-length -wal is not "pending frames": still fine.
  fs.writeFileSync(`${file}-wal`, Buffer.alloc(0));
  await scanPages(file);

  // A -wal with bytes is a refusal, by name.
  fs.writeFileSync(`${file}-wal`, Buffer.alloc(64, 0x11));
  await assert.rejects(
    () => scanPages(file),
    (error) => error instanceof PageMapRefusal && error.code === 'wal_not_empty' && /WAL is not empty/.test(error.message),
  );
  // refuseWal:false reads the main file anyway (the caller opted out deliberately).
  const scan = await scanPages(file, { refuseWal: false });
  assert.ok(scan.pageCount > 1);
  fs.rmSync(`${file}-wal`);
});

// ---------------------------------------------------------------------------------------------
// The hash rules
// ---------------------------------------------------------------------------------------------

test('only the touched leaf changes hash; page 1 header bytes are excluded', async (t) => {
  const dir = tmpDir(t, 'page-map-hash-');
  const file = path.join(dir, 'h.db');
  {
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec('BEGIN');
    db.exec('CREATE TABLE only (id INTEGER PRIMARY KEY, v TEXT)');
    const ins = db.prepare('INSERT INTO only (id, v) VALUES (?, ?)');
    for (let i = 0; i < 12; i += 1) ins.run(i, `row-${i}`);
    db.exec('COMMIT');
    db.close();
  }

  const before = await scanPages(file, { threads: 1 });
  const reader = readOnly(file);
  let holder = 0;
  try {
    const owners = pageOwners(before, roots(reader));
    const root = reader.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'only'").get().rootpage;
    const parsed = leafRowids(file, ourLeaves(before, owners, root), { usable: before.usable });
    for (const [page, rowids] of parsed) if ([...rowids].some((r) => r === 3n)) holder = page;
  } finally {
    reader.close();
  }
  assert.ok(holder > 1, 'rowid 3 should live on a table-leaf page');

  {
    const writer = new DatabaseSync(file);
    writer.exec("UPDATE only SET v = 'a-different-value-for-row-3' WHERE id = 3");
    writer.close();
  }
  const after = await scanPages(file, { threads: 1 });

  const changed = [];
  for (let page = 1; page <= before.pageCount; page += 1) {
    if (Buffer.compare(before.hashes.subarray((page - 1) * 20, page * 20), after.hashes.subarray((page - 1) * 20, page * 20)) !== 0) changed.push(page);
  }
  assert.deepEqual(changed, [holder], 'only the page holding the changed row may change hash');
  assert.deepEqual(before.hashes.subarray(0, 20), after.hashes.subarray(0, 20), 'page 1 hash covers no header byte');

  // Editing page 1's header (the change counter at offset 24, the version-valid-for at 92) is
  // invisible to hash[1].
  const fd = fs.openSync(file, 'r+');
  try {
    const one = Buffer.alloc(4);
    fs.readSync(fd, one, 0, 4, 24);
    fs.writeSync(fd, Buffer.from([one[0] ^ 0xff, one[1], one[2], one[3]]), 0, 4, 24);
    fs.writeSync(fd, Buffer.from([0x7f, 0x7f, 0x7f, 0x7f]), 0, 4, 92);
  } finally {
    fs.closeSync(fd);
  }
  const tampered = await scanPages(file, { threads: 1 });
  assert.deepEqual(before.hashes.subarray(0, 20), tampered.hashes.subarray(0, 20), 'a header-only edit does not change hash[1]');
});

// ---------------------------------------------------------------------------------------------
// Unlisted shapes (probes beyond the acceptance criteria)
// ---------------------------------------------------------------------------------------------

test('shape: an empty database is one page and sqlite_master owns it', async (t) => {
  const dir = tmpDir(t, 'page-map-empty-');
  const file = path.join(dir, 'empty.db');
  {
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = DELETE');
    // A header-only write: page 1 comes into being and nothing else does.
    db.exec('PRAGMA user_version = 7');
    db.close();
  }
  const header = readHeader(file);
  assert.equal(header.pageCount, 1);
  assert.equal(header.freelistTrunk, 0);
  assert.equal(header.headerPageCountStale, false);

  const scan = await scanPages(file);
  assert.equal(scan.pageCount, 1);
  assert.equal(scan.hashes.length, 20);
  assert.equal(scan.types[0], 13);
  assert.equal(scan.children.size, 0);

  const db = readOnly(file);
  try {
    const owners = pageOwners(scan, roots(db));
    assert.equal(owners[1], 1);
    for (const row of stats(db)) if (row.pagetype !== 'overflow') assert.equal(owners[row.pageno], 1);
  } finally {
    db.close();
  }
});

test('shape: page size 512 with an overflow chain', async (t) => {
  const dir = tmpDir(t, 'page-map-p512-');
  const file = path.join(dir, 'p512.db');
  buildWorkload(file, 3, { pageSize: 512 });
  const header = readHeader(file);
  assert.equal(header.pageSize, 512);
  assert.equal(header.usable, 512);

  const scan = await scanPages(file);
  const db = readOnly(file);
  try {
    const owners = pageOwners(scan, roots(db));
    const names = rootByName(db);
    for (const row of stats(db)) {
      const expected = row.pagetype === 'overflow' ? 0 : names.get(row.name);
      assert.equal(owners[row.pageno], expected, `page ${row.pageno} (${row.name})`);
    }
    for (const [table, root] of rowidTables(db)) {
      const parsed = leafRowids(file, ourLeaves(scan, owners, root), { usable: scan.usable });
      const got = [];
      for (const rowids of parsed.values()) for (const value of rowids) got.push(value);
      got.sort(compareBig);
      const want = db.prepare(`SELECT rowid AS rid FROM ${q(table)}`).all().map((row) => BigInt(row.rid)).sort(compareBig);
      assert.deepEqual(got, want, `rowids of ${table}`);
    }
  } finally {
    db.close();
  }
});

test('shape: each hash is exactly the sha1 of its page bytes (page 1 from byte 100)', async (t) => {
  const dir = tmpDir(t, 'page-map-sha-');
  const file = path.join(dir, 'h.db');
  buildWorkload(file, 11);
  const scan = await scanPages(file);
  const bytes = fs.readFileSync(file);
  for (let page = 1; page <= scan.pageCount; page += 1) {
    const start = (page - 1) * scan.pageSize + (page === 1 ? 100 : 0);
    const want = crypto.createHash('sha1').update(bytes.subarray(start, page * scan.pageSize)).digest();
    assert.deepEqual(scan.hashes.subarray((page - 1) * 20, page * 20), want, `page ${page}`);
  }
});

test('shape: worker count does not change the result', async (t) => {
  const dir = tmpDir(t, 'page-map-threads-');
  const file = path.join(dir, 'thr.db');
  buildWorkload(file, 5);
  const one = await scanPages(file, { threads: 1 });
  const many = await scanPages(file, { threads: 4 });
  assert.equal(one.pageCount, many.pageCount);
  assert.deepEqual(one.hashes, many.hashes);
  assert.deepEqual([...one.types], [...many.types]);
  assert.deepEqual([...one.ncell], [...many.ncell]);
  assert.deepEqual([...one.next4], [...many.next4]);
  assert.equal(one.children.size, many.children.size);
  for (const [page, kids] of one.children) assert.deepEqual([...kids], [...many.children.get(page)], `children of page ${page}`);
});

test('shape: pageOwners refuses a corrupt tree (out-of-range child, cycle)', () => {
  const base = { file: 'unused', pageSize: 4096, usable: 4096, pageCount: 4, freelistTrunk: 0 };
  // A child pointer past the last page is corruption, not a page to own.
  const outOfRange = { ...base, children: new Map([[1, Uint32Array.from([2, 99])]]) };
  assert.throws(() => pageOwners(outOfRange, []), (error) => error instanceof PageMapRefusal && error.code === 'corrupt_tree');
  // A page reached back through its own subtree is a cycle.
  const cycle = { ...base, children: new Map([[1, Uint32Array.from([2])], [2, Uint32Array.from([1])]]) };
  assert.throws(() => pageOwners(cycle, []), (error) => error instanceof PageMapRefusal && error.code === 'corrupt_tree');
  // A root whose page is out of range is skipped, not fatal.
  assert.equal(pageOwners({ ...base, children: new Map() }, [{ name: 'v', rootpage: 0 }, { name: 'x', rootpage: 99 }])[1], 1);
  // overflowOwnerOf finds nothing in an empty sidecar.
  assert.equal(overflowOwnerOf(Buffer.alloc(0), 1), null);
});

test('shape: a non-SQLite file is refused, not parsed as pages', async (t) => {
  const dir = tmpDir(t, 'page-map-nosql-');
  const file = path.join(dir, 'not.db');
  fs.writeFileSync(file, Buffer.alloc(4096, 0x41));
  assert.throws(() => readHeader(file), (error) => error instanceof PageMapRefusal && error.code === 'not_sqlite');
  await assert.rejects(() => scanPages(file), (error) => error instanceof PageMapRefusal && error.code === 'not_sqlite');
});

test('shape: a header page count that disagrees with the file size is flagged stale', async (t) => {
  const dir = tmpDir(t, 'page-map-stale-');
  const file = path.join(dir, 'stale.db');
  buildWorkload(file, 9);
  assert.equal(readHeader(file).headerPageCountStale, false);

  // Append one whole page: the file grows, the header's own count does not follow.
  const header = readHeader(file);
  fs.appendFileSync(file, Buffer.alloc(header.pageSize, 0x5c));
  const grown = readHeader(file);
  assert.equal(grown.pageCount, header.pageCount + 1);
  assert.equal(grown.headerPageCountStale, true);
  assert.equal(grown.headerPageCount, header.headerPageCount);
});
