'use strict';

// The two-level hash helper
// (`groupHashes`) the box-side pass and the coordinator receiver both call, and the page reader it sits
// beside, unit tier.
//
// `groupHashes(pageHashes, groupPages)` is the level the coordinator compares FIRST (sqlite3_rsync
// protocol-2 shape): group `g` hashes the `groupPages` page hashes of pages `[g*groupPages, …)`, so one
// changed page changes exactly one group and only that group's pages are ever requested. The unit tests
// here pin its arithmetic against an INDEPENDENT sha1, its group-boundary behaviour, and its acceptance
// of both accepted `pageHashes` shapes; the last case drives a real `node:sqlite` file through
// `scanPages` so the two functions are proven to compose.
//
// Nothing here touches a live home, a network or a port.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { scanPages, groupHashes } = require('../page-map');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'page-map-groups-'));
}

/** An independent group-hash computation (crypto.createHash directly, no module under test). */
function expectedGroupHashes(pageHashes, groupPages) {
  const total = Math.floor(pageHashes.length / 20);
  const out = [];
  for (let start = 0; start < total; start += groupPages) {
    const h = crypto.createHash('sha1');
    for (let p = start; p < Math.min(start + groupPages, total); p += 1) h.update(pageHashes.subarray(p * 20, p * 20 + 20));
    out.push(h.digest('hex'));
  }
  return out;
}

/** A deterministic Buffer of `count` 20-byte page hashes. */
function fakePageHashes(count, seed = 0) {
  const buf = Buffer.allocUnsafe(count * 20);
  for (let p = 0; p < count; p += 1) crypto.hash('sha1', Buffer.from(`page-${seed}-${p}`), 'buffer').copy(buf, p * 20);
  return buf;
}

test('groupHashes: one hex-40 group hash per run of GROUP pages, equal to an independent sha1', () => {
  const hashes = fakePageHashes(600);
  const groups = groupHashes(hashes, 256);
  assert.equal(groups.length, 3, 'ceil(600/256) = 3 groups');
  for (const g of groups) assert.match(g, /^[0-9a-f]{40}$/);
  assert.deepEqual(groups, expectedGroupHashes(hashes, 256));
});

test('groupHashes: a single changed page changes exactly ONE group', () => {
  const before = fakePageHashes(600);
  const after = Buffer.from(before);
  // Flip one page's hash (page 300 lives in group 1: pages 257..512).
  crypto.hash('sha1', Buffer.from('changed'), 'buffer').copy(after, 299 * 20);
  const g0 = groupHashes(before, 256);
  const g1 = groupHashes(after, 256);
  assert.equal(g0.length, g1.length);
  const differing = g0.map((h, i) => (h === g1[i] ? null : i)).filter((i) => i !== null);
  assert.deepEqual(differing, [1], 'only group 1 changed');
});

test('groupHashes: the last group hashes only the remaining pages (not padded)', () => {
  const hashes = fakePageHashes(300);
  assert.equal(groupHashes(hashes, 256).length, 2);
  assert.equal(groupHashes(hashes, 256)[1], expectedGroupHashes(hashes, 256)[1]);
  // A length that is an exact multiple has no empty trailing group.
  assert.equal(groupHashes(fakePageHashes(512), 256).length, 2);
  assert.equal(groupHashes(fakePageHashes(513), 256).length, 3);
});

test('groupHashes: accepts an array of 20-byte page-hash buffers as well as one Buffer', () => {
  const buf = fakePageHashes(300);
  const asArray = Array.from({ length: 300 }, (_, i) => buf.subarray(i * 20, i * 20 + 20));
  assert.deepEqual(groupHashes(asArray, 256), groupHashes(buf, 256));
});

test('groupHashes: an empty (or sub-page) list has no groups', () => {
  assert.deepEqual(groupHashes(Buffer.alloc(0), 256), []);
  assert.deepEqual(groupHashes(Buffer.alloc(10), 256), [], 'fewer than one full page hash is not a page');
});

test('groupHashes composes with scanPages over a real node:sqlite file', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'core.db');
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    const ins = db.prepare('INSERT INTO t (id, v) VALUES (?, ?)');
    for (let i = 0; i < 400; i += 1) ins.run(i, `row-${i}-${'x'.repeat(40)}`);
  } finally {
    db.close();
  }
  const scan = await scanPages(file, { threads: 2 });
  assert.equal(scan.hashes.length, scan.pageCount * 20);
  const groups = groupHashes(scan.hashes, 256);
  assert.equal(groups.length, Math.ceil(scan.pageCount / 256));
  assert.deepEqual(groups, expectedGroupHashes(scan.hashes, 256));
});
