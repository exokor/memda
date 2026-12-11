'use strict';

// Scale fix: the files manifest must scale to millions of entries.
//
// The old writer re-serialized the WHOLE manifest every BATCH_SIZE (128) records, so the bytes written
// grew quadratically (a multi-million-entry manifest is over a GB and the step died on buffer.constants
// .MAX_STRING_LENGTH / heap). These tests pin the new behaviour:
//
//   * LINEARITY: recording N entries writes within a small constant factor of the final file size --
//     the writer APPENDS only each batch's new entries and never re-serializes the earlier ones.
//   * ROUND TRIP: a written manifest reads back through the streaming reader and verifyFiles passes.
//   * TORN TAIL: a torn last line after a crash is dropped, exactly as a resumed run treats a partial
//     manifest.
//   * LAST-WINS: a re-recorded `rel` reads back as the last record.
//
// Safety: fixtures under os.tmpdir() only (asserted before the first write). A counting fs PROXY
// (`Object.create(nodeFs)`) measures the bytes the writer hands to fs; no real home is touched.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createManifestWriter, readManifest, writeManifestFile, MANIFEST_NAME } = require('../lib/migrate/files-manifest');

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-stream-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  return { base, targetRoot: path.join(base, 'target') };
}

// An fs proxy that counts every byte the writer hands to writeSync (the manifest's own bytes), while
// forwarding to the real fs. `readSync`/`openSync` are untouched.
function countingFs() {
  const counter = { bytes: 0, writes: 0 };
  const proxy = Object.create(fs);
  proxy.writeSync = (fd, data, ...rest) => {
    counter.bytes += typeof data === 'string' ? Buffer.byteLength(data) : data.length;
    counter.writes += 1;
    return fs.writeSync(fd, data, ...rest);
  };
  return { proxy, counter };
}

// Count FULL manifest rewrites through the fs seam: `writeManifestFile` writes a temp file and renames it
// onto the manifest (compaction), while the append path never renames. So one rename onto the manifest is
// one whole-file rewrite. Returns the counter object it fills.
function countingRewrites(proxy, manifestFile) {
  const rewrites = { count: 0 };
  proxy.renameSync = (from, to) => {
    if (to === manifestFile) rewrites.count += 1;
    return fs.renameSync(from, to);
  };
  return rewrites;
}

const sha = (n) => crypto.createHash('sha256').update(String(n)).digest('hex');
const entryFor = (i) => ({ rel: `data/program-lanes/lane-${i}/file-${i}.txt`, action: 'copy', bytes: i, sha256: sha(i), mode: 0o644 });

test('the writer is linear: N entries write within a small constant factor of the final size', async (t) => {
  const f = fixture(t);
  const N = 100000;
  const { proxy, counter } = countingFs();
  const manifestFile = path.join(f.targetRoot, 'migrate', MANIFEST_NAME);

  const writer = createManifestWriter({ targetRoot: f.targetRoot, fs: proxy, batchSize: 128 });
  for (let i = 0; i < N; i += 1) writer.record(entryFor(i));
  writer.flush({ force: true });

  const finalSize = fs.statSync(manifestFile).size;
  // The old writer rewrote everything every 128 records: ~N/(2*BATCH) whole-file writes, i.e. ~N/256
  // times the final size (~390x at 100k entries, ~780x at 200k). The append-only writer stays ~1x.
  const ratio = counter.bytes / finalSize;
  assert.ok(ratio < 3, `wrote ${counter.bytes} byte(s) for a ${finalSize}-byte manifest (${ratio.toFixed(2)}x): not linear`);
  assert.ok(counter.bytes >= finalSize, 'it must write at least the manifest once');

  // The same entries read back through the streaming reader, and the file is still ONE valid JSON object.
  const read = readManifest(f.targetRoot);
  assert.equal(read.entries.length, N);
  assert.deepEqual(read.entries[0], entryFor(0));
  assert.deepEqual(read.entries[N - 1], entryFor(N - 1));
  assert.equal(JSON.parse(fs.readFileSync(manifestFile, 'utf8')).entries.length, N, 'still a single JSON object');
});

test('a manifest written by the writer reads back, and verifyFiles passes', async (t) => {
  const f = fixture(t);
  const writer = createManifestWriter({ targetRoot: f.targetRoot });
  writer.record({ rel: 'a.txt', action: 'copy', bytes: 2, sha256: sha('ab'), mode: 0o644 });
  writer.flush({ force: true });
  // Write matching target files and check the round trip through verifyFiles.
  const { verifyFiles } = require('../lib/migrate/files-manifest');
  fs.mkdirSync(f.targetRoot, { recursive: true });
  fs.writeFileSync(path.join(f.targetRoot, 'a.txt'), 'ab');
  const manifest = readManifest(f.targetRoot);
  assert.equal(manifest.entries.length, 1);
  const outcome = verifyFiles({ targetRoot: f.targetRoot, manifest });
  assert.equal(outcome.ok, true, outcome.mismatches.join('; '));
  assert.equal(outcome.checked, 1);

  fs.writeFileSync(path.join(f.targetRoot, 'a.txt'), 'zz'); // truncate/differ
  const bad = verifyFiles({ targetRoot: f.targetRoot, manifest: readManifest(f.targetRoot) });
  assert.equal(bad.ok, false);
  assert.match(bad.mismatches[0], /sha256 does not match/);
});

test('a torn last line after a crash is dropped, not refused', async (t) => {
  const f = fixture(t);
  const file = path.join(f.targetRoot, 'migrate', MANIFEST_NAME);
  const writer = createManifestWriter({ targetRoot: f.targetRoot });
  writer.record({ rel: 'one.txt', action: 'copy', bytes: 1, sha256: sha(1), mode: 0o644 });
  writer.record({ rel: 'two.txt', action: 'copy', bytes: 2, sha256: sha(2), mode: 0o644 });
  writer.record({ rel: 'three.txt', action: 'copy', bytes: 3, sha256: sha(3), mode: 0o644 });
  writer.flush({ force: true });

  // Simulate a kill mid-append: cut the constant tail and half of the LAST entry line, so what is left
  // is a partial line with no trailing newline (plus the closing `]}` gone).
  const text = fs.readFileSync(file, 'utf8');
  const cut = text.lastIndexOf('\n]}');
  fs.writeFileSync(file, text.slice(0, cut - 5));

  const manifest = readManifest(f.targetRoot);
  assert.ok(manifest, 'a torn manifest still reads');
  assert.deepEqual(manifest.entries.map((entry) => entry.rel), ['one.txt', 'two.txt'], 'the torn tail entry is dropped');
});

test('a re-recorded rel replaces in place: one entry per rel, last record wins', async (t) => {
  const f = fixture(t);
  const manifestFile = path.join(f.targetRoot, 'migrate', MANIFEST_NAME);
  const writer = createManifestWriter({ targetRoot: f.targetRoot });
  writer.record({ rel: 'dup.txt', action: 'copy', bytes: 1, sha256: sha('first'), mode: 0o644 });
  writer.record({ rel: 'other.txt', action: 'copy', bytes: 9, sha256: sha(9), mode: 0o644 });
  writer.flush({ force: true });
  const before = readManifest(f.targetRoot);
  // A resume seeds from disk, then re-records one entry (the pinned-defaults / identity-carry path).
  const reseeded = createManifestWriter({ targetRoot: f.targetRoot });
  reseeded.record({ ...before.entries[0], bytes: 5, sha256: sha('last') });
  reseeded.flush({ force: true });

  const manifest = readManifest(f.targetRoot);
  const dups = manifest.entries.filter((entry) => entry.rel === 'dup.txt');
  assert.equal(dups.length, 1, 'exactly one entry per rel');
  assert.equal(dups[0].sha256, sha('last'), 'the last record wins');
  assert.equal(manifest.entries.length, 2);
  // The RAW JSON array a JSON.parse reader sees carries no duplicate either (a re-record compacted).
  const raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8')).entries;
  assert.equal(raw.filter((entry) => entry.rel === 'dup.txt').length, 1, 'no stale duplicate on disk');
});

test('the reader applies last-wins to a duplicate rel already on disk', async (t) => {
  const f = fixture(t);
  const file = path.join(f.targetRoot, 'migrate', MANIFEST_NAME);
  writeManifestFile(file, { schema: 1, at: null, entries: [entryFor(1)] });
  // Append a second line for the SAME rel by hand: a manifest a reader may meet from an interrupted
  // older writer. The reader must keep the LAST record for the rel, exactly once.
  const tail = fs.readFileSync(file, 'utf8');
  const dup = JSON.stringify({ ...entryFor(1), bytes: 42, sha256: sha('dup-last') });
  const body = tail.slice(0, -'\n]}\n'.length);
  fs.writeFileSync(file, `${body},\n${dup}\n]}\n`);
  const manifest = readManifest(f.targetRoot);
  assert.equal(manifest.entries.length, 1);
  assert.equal(manifest.entries[0].sha256, sha('dup-last'), 'the reader keeps the last record for the rel');
});

test('writeManifestFile writes the same line-oriented layout the reader streams', async (t) => {
  const f = fixture(t);
  const file = path.join(f.targetRoot, 'migrate', MANIFEST_NAME);
  writeManifestFile(file, { schema: 1, at: '2026-01-01T00:00:00.000Z', entries: [entryFor(1), entryFor(2)] });
  const manifest = readManifest(f.targetRoot);
  assert.equal(manifest.at, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(manifest.entries, [entryFor(1), entryFor(2)]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries.length, 2, 'a whole, valid JSON object');
});

// ── the quadratic-rewrite fix (defect 1) ─────────────────────────────────────────────────────────────
//
// A re-run re-records entries the manifest already holds: the sync pass replays every carried entry, the
// pinned defaults re-stamp `.env`. With `replaces` set, the OLD writer flushed at every BATCH_SIZE and each
// flush rewrote the WHOLE manifest, so a large stage was rewritten every batch -- over 100 GB
// written. Two rules fix it: an identical re-record changes nothing, and a real
// replacement defers its compaction to the forced/final flush. Both are measured through the fs seam.

test('(defect 1): re-recording N already-present IDENTICAL entries rewrites nothing', async (t) => {
  const f = fixture(t);
  const manifestFile = path.join(f.targetRoot, 'migrate', MANIFEST_NAME);
  const N = 5000;
  const seed = createManifestWriter({ targetRoot: f.targetRoot });
  for (let i = 0; i < N; i += 1) seed.record(entryFor(i));
  seed.flush({ force: true });
  const onDisk = fs.readFileSync(manifestFile, 'utf8');

  // A resume re-walks every entry, byte for byte identical (the sync replay on an unchanged stage).
  const { proxy, counter } = countingFs();
  const rewrites = countingRewrites(proxy, manifestFile);
  const resumed = createManifestWriter({ targetRoot: f.targetRoot, fs: proxy });
  for (let i = 0; i < N; i += 1) {
    const returned = resumed.record(entryFor(i));
    assert.deepEqual(returned, entryFor(i), 'the identical re-record returns the stored entry');
  }
  resumed.flush({ force: true });

  assert.equal(rewrites.count, 0, `an identical re-record must not compact the manifest (got ${rewrites.count})`);
  assert.equal(counter.bytes, 0, `and must write no byte at all (wrote ${counter.bytes})`);
  assert.equal(fs.readFileSync(manifestFile, 'utf8'), onDisk, 'the manifest on disk is unchanged');
});

test('(defect 1): N real replacements compact the manifest exactly once, not once per batch', async (t) => {
  const f = fixture(t);
  const manifestFile = path.join(f.targetRoot, 'migrate', MANIFEST_NAME);
  const N = 5000;
  const seed = createManifestWriter({ targetRoot: f.targetRoot });
  for (let i = 0; i < N; i += 1) seed.record(entryFor(i));
  seed.flush({ force: true });

  // Every entry is re-recorded with CHANGED bytes/digest: N/BATCH_SIZE (about 40 at N=5000) whole-file
  // rewrites before the fix, exactly one (the forced flush) after it.
  const { proxy, counter } = countingFs();
  const rewrites = countingRewrites(proxy, manifestFile);
  const writer = createManifestWriter({ targetRoot: f.targetRoot, fs: proxy });
  for (let i = 0; i < N; i += 1) writer.record({ ...entryFor(i), bytes: i + 1, sha256: sha(`v2-${i}`) });
  writer.flush({ force: true });

  assert.equal(rewrites.count, 1, `expected exactly one compaction, got ${rewrites.count}`);
  assert.ok(counter.bytes < fs.statSync(manifestFile).size * 2, `wrote ${counter.bytes} byte(s): not a single whole-file pass`);

  // The real replacement survived, once per rel, and the earlier entries were not lost.
  const disk = readManifest(f.targetRoot);
  assert.equal(disk.entries.length, N, 'every entry is still there, exactly once');
  const last = disk.entries.find((entry) => entry.rel === entryFor(N - 1).rel);
  assert.equal(last.sha256, sha(`v2-${N - 1}`), 'the changed re-record is the one on disk');
  const first = disk.entries.find((entry) => entry.rel === entryFor(0).rel);
  assert.equal(first.sha256, sha('v2-0'), 'and so is the first');
  // The RAW JSON array a JSON.parse reader sees carries no stale duplicate either.
  const raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8')).entries;
  assert.equal(raw.length, N, 'no stale duplicate lines after the deferred compaction');
});

test('(defect 1): a changed re-record after a long run of identical ones is written, not dropped', async (t) => {
  const f = fixture(t);
  const manifestFile = path.join(f.targetRoot, 'migrate', MANIFEST_NAME);
  const N = 1000;
  const seed = createManifestWriter({ targetRoot: f.targetRoot });
  for (let i = 0; i < N; i += 1) seed.record(entryFor(i));
  seed.flush({ force: true });

  const { proxy } = countingFs();
  const rewrites = countingRewrites(proxy, manifestFile);
  const writer = createManifestWriter({ targetRoot: f.targetRoot, fs: proxy });
  // Every entry identical except ONE in the middle: the identical ones queue nothing, the single
  // replacement forces exactly one compaction that must carry it.
  for (let i = 0; i < N; i += 1) {
    const entry = i === 500 ? { ...entryFor(i), bytes: 999999, sha256: sha('only-change') } : entryFor(i);
    writer.record(entry);
  }
  writer.flush({ force: true });

  assert.equal(rewrites.count, 1, `one replacement -> one compaction (got ${rewrites.count})`);
  const disk = readManifest(f.targetRoot);
  assert.equal(disk.entries.length, N);
  assert.equal(disk.entries.find((entry) => entry.rel === entryFor(500).rel).sha256, sha('only-change'));
});

// A snapshot entry's `tables` is the one nested value a manifest record carries: `sameEntry` compares it by
// value, so an identical re-record of a snapshot is still "no change" (and a table count that moved is a
// real replacement).
test('(defect 1): a snapshot entry is compared by value, `tables` included', async (t) => {
  const f = fixture(t);
  const manifestFile = path.join(f.targetRoot, 'migrate', MANIFEST_NAME);
  const snapshot = (tables) => ({ rel: 'data/nested/app.db', action: 'snapshot', bytes: 12, sha256: sha('snap'), mode: 0o644, snapshot: true, tables });
  const seed = createManifestWriter({ targetRoot: f.targetRoot });
  seed.record(snapshot({ threads: 3, runs: 1 }));
  seed.flush({ force: true });

  const { proxy } = countingFs();
  const rewrites = countingRewrites(proxy, manifestFile);
  const writer = createManifestWriter({ targetRoot: f.targetRoot, fs: proxy });
  writer.record(snapshot({ threads: 3, runs: 1 })); // identical, a fresh object with an equal `tables`
  writer.flush({ force: true });
  assert.equal(rewrites.count, 0, 'an identical snapshot re-record rewrites nothing');

  // A moved table count is a real replacement (the snapshot is stale).
  const changed = createManifestWriter({ targetRoot: f.targetRoot, fs: proxy });
  changed.record(snapshot({ threads: 4, runs: 1 }));
  changed.flush({ force: true });
  assert.equal(rewrites.count, 1, 'a changed table count is a replacement');
  assert.deepEqual(readManifest(f.targetRoot).entries[0].tables, { threads: 4, runs: 1 });
});
