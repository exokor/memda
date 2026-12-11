'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { test, before, after } = require('node:test');

const { execFileSync } = require('child_process');
const { createScrollbackArchive } = require('../lib/scrollback-archive-store');
const { quarantineSession } = require('../lib/scrollback-archive-quarantine');

const ESC = '\x1b';

let tmpRoot;

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-scrollback-archive-test-'));
});

after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_e) { /* best-effort cleanup */ }
});

function newDir(name) {
  const d = path.join(tmpRoot, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

// Build a row whose serialized-line length averages ~108 bytes (a synthetic
// row shape chosen to stand in for terminal output). Content is
// deliberately VARIED -- mixed ANSI color codes, file paths, log-ish words,
// box-drawing/unicode characters -- rather than one repeated token, so the
// compression-ratio assertion is load-bearing: realistic terminal output
// measures ~3.6x, not double digits. Deterministic (no Math.random) so the
// test is reproducible.
const WORDS = [
  'Compiling', 'src/index.ts', 'warning:', 'unused', 'variable', 'ok', 'PASS', 'FAIL', '42', 'files', 'changed',
  '/Users/example/ws/project/lib/scrollback-archive-store.js', 'npm', 'install', 'error', 'TS2345', 'node_modules',
  'building...', 'done', '1.24s', 'git', 'commit', '-m', 'feat:', 'fix', 'refactor', '████',
  '▓▓▓', '░░░', '→', '✔', '✗', '⚠', 'Synthëtic', '日本語',
  'résumé', 'ναι',
];
function _pseudoRandom(seed) { const x = Math.sin(seed) * 10000; return x - Math.floor(x); }
function makeRow(r, t, c) {
  const colors = [31, 32, 33, 34, 35, 36, 90, 37];
  const color = colors[r % colors.length];
  const nWords = 3 + (r % 5);
  let text = '';
  for (let i = 0; i < nWords; i++) {
    const idx = Math.floor(_pseudoRandom(r * 97 + i * 13 + 1) * WORDS.length);
    text += `${WORDS[idx]} `;
  }
  const a = `${ESC}[${color}m${text.trim()}${ESC}[0m`;
  return { r, t, c, a };
}

test('100,000 rows land within 20% of 100,000x108 bytes; sealed shards compress >=3x (realistic content)', async () => {
  const dir = newDir('sizes-compression');
  let clock = Date.UTC(2026, 7, 12, 10, 0, 0);
  // This test appends 100,000 rows in ONE synchronous call, which is a test-speed
  // convenience, not real capture traffic (production appends arrive in small per-flush
  // batches). The default CTM_ARCHIVE_PENDING_MAX_ROWS cap (20000) exists to bound a stalled
  // writer's in-memory backlog (tests/scrollback-archive-backpressure.test.js), not to limit
  // one legitimate burst -- raise pendingMaxRows here so this byte/compression measurement
  // stays independent of that unrelated backpressure behavior.
  const store = createScrollbackArchive({
    dir, now: () => clock, flushMs: 0, shardMs: 3_600_000, pendingMaxRows: 200_000,
  });

  const N = 100_000;
  const rows = [];
  for (let i = 0; i < N; i++) rows.push(makeRow(i, clock, 120));
  store.append('sess-a', rows);
  await store.flush('sess-a');

  // Force the shard to seal (no longer "current") by moving the clock ahead
  // an hour and flushing a no-op row so seal logic runs.
  clock += 3_600_000 + 1;
  store.append('sess-a', [makeRow(N, clock, 120)]);
  await store.flush('sess-a');

  const b = await store.bounds('sess-a');
  assert.strictEqual(b.firstRow, 0);
  assert.strictEqual(b.lastRow, N); // includes the sealing row

  const expected = N * 108;
  const sdir = path.join(dir, 'sess-a');
  const idx = JSON.parse(fs.readFileSync(path.join(sdir, 'index.json'), 'utf8'));
  const sealedBases = Object.keys(idx.shards).filter((k) => idx.shards[k].sealed);
  assert.strictEqual(sealedBases.length, 1, 'exactly one sealed shard for the first 100k rows');
  const sealedBase = sealedBases[0];
  const gz = path.join(sdir, `${sealedBase}.rows.jsonl.gz`);
  const plainBytesBeforeGzip = zlib.gunzipSync(fs.readFileSync(gz)).length;
  const gzBytes = fs.statSync(gz).size;

  const deviation = Math.abs(plainBytesBeforeGzip - expected) / expected;
  console.log(`expected=${expected} actualPlain=${plainBytesBeforeGzip} deviation=${(deviation * 100).toFixed(1)}%`);
  assert.ok(deviation <= 0.20, `plain bytes ${plainBytesBeforeGzip} deviates >20% from ${expected}`);

  const ratio = plainBytesBeforeGzip / gzBytes;
  console.log(`compression ratio=${ratio.toFixed(2)}x (plain=${plainBytesBeforeGzip} gz=${gzBytes})`);
  assert.ok(ratio >= 3, `compression ratio ${ratio} < 3x`);
});

test('read({fromRow,count}) returns exact absolute range, oldest-first, across shard boundaries', async () => {
  const dir = newDir('range-read');
  let clock = Date.UTC(2026, 7, 12, 0, 0, 0);
  // Small shardMs so 3 shards are produced quickly.
  const store = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs: 1000 });

  // 30 rows, one shard per 10 rows (clock advances 100ms/row -> 1000ms/shard).
  for (let i = 0; i < 30; i++) {
    store.append('sess-b', [makeRow(i, clock, 120)]);
    clock += 100;
    await store.flush('sess-b');
  }

  const result = await store.read('sess-b', { fromRow: 5, count: 20 }); // spans shard 0/1/2
  assert.strictEqual(result.complete, true);
  assert.deepStrictEqual(result.gaps, []);
  assert.strictEqual(result.firstRow, 5);
  assert.strictEqual(result.lastRow, 24);
  assert.strictEqual(result.rows.length, 20);
  const rNumbers = result.rows.map((r) => r.r);
  assert.deepStrictEqual(rNumbers, Array.from({ length: 20 }, (_, i) => i + 5));
  // oldest-first
  for (let i = 1; i < result.rows.length; i++) assert.ok(result.rows[i].r > result.rows[i - 1].r);
});

test('archive preserves optional wrap provenance without inventing it for legacy rows', async () => {
  const dir = newDir('wrap-provenance');
  const store = createScrollbackArchive({ dir, flushMs: 0 });
  const timestamp = Date.now();
  store.append('wrap-provenance', [
    { r: 0, t: timestamp, c: 10, a: '\x1b[44m    \x1b[0m', w: false },
    { r: 1, t: timestamp, c: 10, a: 'wide', w: true },
    { r: 2, t: timestamp, c: 10, a: 'legacy' },
  ]);
  await store.flush('wrap-provenance');
  const result = await store.read('wrap-provenance', { fromRow: 0, count: 3 });
  assert.deepStrictEqual(result.rows.map(({ r, w }) => ({ r, ...(typeof w === 'boolean' ? { w } : {}) })), [
    { r: 0, w: false }, { r: 1, w: true }, { r: 2 },
  ]);
});

test('deleting a middle shard makes a spanning read report complete:false with the exact gap', async () => {
  const dir = newDir('middle-shard-delete');
  let clock = Date.UTC(2026, 7, 12, 1, 0, 0);
  const store = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs: 1000 });

  for (let i = 0; i < 30; i++) {
    store.append('sess-c', [makeRow(i, clock, 120)]);
    clock += 100;
    await store.flush('sess-c');
  }

  const sdir = path.join(dir, 'sess-c');
  const idxBefore = JSON.parse(fs.readFileSync(path.join(sdir, 'index.json'), 'utf8'));
  const bases = Object.keys(idxBefore.shards).sort();
  assert.ok(bases.length >= 3, 'expected multiple shards');
  const middleBase = bases[1];
  const middleEntry = idxBefore.shards[middleBase];

  // Delete the middle shard's file(s) directly on disk -- index.json is left
  // untouched, simulating an out-of-band loss.
  for (const suffix of ['.rows.jsonl', '.rows.jsonl.gz']) {
    try { fs.unlinkSync(path.join(sdir, `${middleBase}${suffix}`)); } catch (_e) { /* one of the two won't exist */ }
  }

  const result = await store.read('sess-c', { fromRow: 0, count: 30 });
  assert.strictEqual(result.complete, false);
  assert.strictEqual(result.gaps.length, 1);
  assert.deepStrictEqual(result.gaps[0], { from: middleEntry.firstRow, to: middleEntry.lastRow });
  // Rows outside the missing shard are still returned -- not silently dropped.
  const gotRows = result.rows.map((r) => r.r);
  for (let r = 0; r < 30; r++) {
    const inGap = r >= middleEntry.firstRow && r <= middleEntry.lastRow;
    assert.strictEqual(gotRows.includes(r), !inGap, `row ${r} presence mismatch (inGap=${inGap})`);
  }
});

// Helpers ---------------------------------------------------------------
// Rewrite one shard file WITHOUT the rows whose absolute index `drop(r)` returns
// true, leaving index.json untouched. This is the out-of-band row loss that
// a whole-shard deletion cannot simulate: the shard file still exists and
// still parses, it just no longer carries every row the index claims for it.
// Handles both the open (.rows.jsonl) and sealed (.rows.jsonl.gz) forms so a hole
// can be punched anywhere, including in shards the store has already sealed.
function punchRowHole(sdir, base, drop) {
  const plain = path.join(sdir, `${base}.rows.jsonl`);
  const gz = path.join(sdir, `${base}.rows.jsonl.gz`);
  const sealed = !fs.existsSync(plain);
  const raw = sealed
    ? zlib.gunzipSync(fs.readFileSync(gz)).toString('utf8')
    : fs.readFileSync(plain, 'utf8');
  const kept = raw.split('\n')
    .filter((line) => line && !drop(JSON.parse(line).r));
  const out = `${kept.join('\n')}\n`;
  if (sealed) fs.writeFileSync(gz, zlib.gzipSync(Buffer.from(out, 'utf8')));
  else fs.writeFileSync(plain, out);
}

// n rows spread across several 1s shards, all flushed -- same shape as the range read.
// The store's `now` MUST advance with the rows (not be pinned to the start), or
// the current-bucket never moves and the store seals a shard it is still writing
// to; see the append-after-seal note in the report accompanying this change.
// Returns the created store.
function seedShardedStore(dir, startClock, n = 30) {
  let clock = startClock;
  const store = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs: 1000 });
  return (async () => {
    for (let i = 0; i < n; i++) {
      store.append('sess', [makeRow(i, clock, 120)]);
      clock += 100;
      // eslint-disable-next-line no-await-in-loop -- one flush per row so the clock advance actually rolls shards
      await store.flush('sess');
    }
    return store;
  })();
}

test('rows deleted from the MIDDLE of a single readable shard are reported as an exact gap', async () => {
  const dir = newDir('mid-shard-hole');
  const clock = Date.UTC(2026, 7, 12, 11, 0, 0);
  // One big shard so the hole is unambiguously INSIDE a single readable file --
  // no missing-shard signal is available to fall back on.
  const store = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs: 3_600_000 });

  const rows = [];
  for (let i = 0; i < 300; i++) rows.push(makeRow(i, clock, 120));
  store.append('sess-i2a', rows);
  await store.flush('sess-i2a');

  const sdir = path.join(dir, 'sess-i2a');
  const base = Object.keys(JSON.parse(fs.readFileSync(path.join(sdir, 'index.json'), 'utf8')).shards)[0];
  punchRowHole(sdir, base, (r) => r >= 100 && r <= 199); // a 100-row hole

  const result = await store.read('sess-i2a', { fromRow: 0, count: 300 });
  console.log('mid-shard hole:', JSON.stringify({ complete: result.complete, gaps: result.gaps, rows: result.rows.length }));
  assert.strictEqual(result.complete, false, 'a 100-row hole inside one shard must NOT read back as complete');
  assert.deepStrictEqual(result.gaps, [{ from: 100, to: 199 }]);
  assert.strictEqual(result.rows.length, 200);
});

test('a hole spanning a shard boundary is reported as one exact gap', async () => {
  const dir = newDir('boundary-span-hole');
  const store = await seedShardedStore(dir, Date.UTC(2026, 7, 12, 12, 0, 0));

  const sdir = path.join(dir, 'sess');
  const idx = JSON.parse(fs.readFileSync(path.join(sdir, 'index.json'), 'utf8'));
  const bases = Object.keys(idx.shards).sort();
  assert.ok(bases.length >= 3, 'expected multiple shards');
  // Straddle the boundary between shard[0] and shard[1]: last 3 rows of one,
  // first 3 of the next. BOTH files remain present and parseable.
  const boundary = idx.shards[bases[1]].firstRow;
  const from = boundary - 3;
  const to = boundary + 2;
  punchRowHole(sdir, bases[0], (r) => r >= from && r <= to);
  punchRowHole(sdir, bases[1], (r) => r >= from && r <= to);

  const result = await store.read('sess', { fromRow: 0, count: 30 });
  console.log('shard-boundary hole:', JSON.stringify({ complete: result.complete, gaps: result.gaps }));
  assert.strictEqual(result.complete, false);
  assert.deepStrictEqual(result.gaps, [{ from, to }], 'the straddling hole must merge into ONE gap, not two');
});

test('a hole at the START of the requested range is reported (leading edge)', async () => {
  const dir = newDir('leading-edge-hole');
  const clock = Date.UTC(2026, 7, 12, 13, 0, 0);
  const store = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs: 3_600_000 });

  const rows = [];
  for (let i = 0; i < 30; i++) rows.push(makeRow(i, clock, 120));
  store.append('sess-i2c', rows);
  await store.flush('sess-i2c');

  const sdir = path.join(dir, 'sess-i2c');
  const base = Object.keys(JSON.parse(fs.readFileSync(path.join(sdir, 'index.json'), 'utf8')).shards)[0];
  punchRowHole(sdir, base, (r) => r >= 5 && r <= 9);

  // Request STARTS inside the hole -- the first row actually found is 10, and the
  // missing 5..9 must not be silently skipped over just because nothing before
  // them was requested.
  const result = await store.read('sess-i2c', { fromRow: 5, count: 20 });
  console.log('leading-edge hole:', JSON.stringify({ complete: result.complete, gaps: result.gaps, firstRow: result.firstRow }));
  assert.strictEqual(result.complete, false);
  assert.deepStrictEqual(result.gaps, [{ from: 5, to: 9 }]);
  assert.strictEqual(result.firstRow, 10);
});

test('no false positives -- contiguous reads still report complete:true, and a read past the end is not a gap', async () => {
  const dir = newDir('clean-contiguous');
  const store = await seedShardedStore(dir, Date.UTC(2026, 7, 12, 14, 0, 0));

  // Fully contiguous, single shard's worth.
  const inner = await store.read('sess', { fromRow: 5, count: 20 });
  assert.strictEqual(inner.complete, true, `unexpected gaps: ${JSON.stringify(inner.gaps)}`);
  assert.deepStrictEqual(inner.gaps, []);
  assert.strictEqual(inner.rows.length, 20);

  // Whole range, spanning every shard boundary.
  const all = await store.read('sess', { fromRow: 0, count: 30 });
  assert.strictEqual(all.complete, true, `unexpected gaps: ${JSON.stringify(all.gaps)}`);
  assert.deepStrictEqual(all.gaps, []);

  // Asking for MORE rows than exist is a reader running ahead, not damage: rows
  // past lastRow have not been written yet and must never be reported as a hole.
  const overrun = await store.read('sess', { fromRow: 20, count: 500 });
  assert.strictEqual(overrun.complete, true, `read past the end wrongly reported gaps: ${JSON.stringify(overrun.gaps)}`);
  assert.deepStrictEqual(overrun.gaps, []);
  assert.strictEqual(overrun.lastRow, 29);
});

// ── A row arriving for an already-SEALED bucket must not destroy that shard ───────
//
// Rows carry `t` from capture time and flushes run every `flushMs`, so a row captured at
// 10:59:59.9 and flushed at 11:00:00.1 belongs to a bucket the intervening background
// tick has already sealed. That is a once-per-hour-per-session race under ordinary
// operation, not an exotic interleaving. The late append used to create a fresh plain
// `.jsonl` beside the existing `.gz`; the reader preferred plain, so every sealed row in
// that shard went invisible, and the NEXT seal gzipped the tiny plain file over the gz
// and destroyed them for good.

test('a row appended to an already-sealed bucket keeps every previously sealed row', async () => {
  const dir = newDir('late-append');
  let clock = Date.UTC(2026, 7, 12, 15, 0, 0);
  const store = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs: 1000 });

  // Bucket A: rows 0..9, then seal it by moving the clock into bucket B and flushing.
  for (let i = 0; i < 10; i++) store.append('sess-i3a', [makeRow(i, clock, 120)]);
  await store.flush('sess-i3a');
  clock += 1500; // now in a later bucket -- bucket A is due to seal
  store.append('sess-i3a', [makeRow(99, clock, 120)]);
  await store.flush('sess-i3a');

  const sdir = path.join(dir, 'sess-i3a');
  const baseA = Object.keys(JSON.parse(fs.readFileSync(path.join(sdir, 'index.json'), 'utf8')).shards).sort()[0];
  assert.ok(fs.existsSync(path.join(sdir, `${baseA}.rows.jsonl.gz`)), 'bucket A should be sealed');

  // THE RACE: a row captured just before the boundary is flushed just after it, so its
  // `t` still belongs to the sealed bucket A.
  store.append('sess-i3a', [makeRow(10, Date.UTC(2026, 7, 12, 15, 0, 0) + 900, 120)]);
  await store.flush('sess-i3a');

  const afterLate = await store.read('sess-i3a', { fromRow: 0, count: 11 });
  const gotLate = afterLate.rows.map((r) => r.r);
  console.log(`after late append: files=${JSON.stringify(fs.readdirSync(sdir).sort())} rows=${JSON.stringify(gotLate)}`);
  assert.deepStrictEqual(gotLate, Array.from({ length: 11 }, (_, i) => i),
    'rows 0..9 must survive a late append into their sealed bucket');
  assert.strictEqual(afterLate.complete, true, `unexpected gaps: ${JSON.stringify(afterLate.gaps)}`);

  // ...and they must still survive the RE-SEAL that the late append schedules, which is
  // where the rows were previously destroyed rather than merely hidden.
  clock += 5000;
  store.append('sess-i3a', [makeRow(100, clock, 120)]);
  await store.flush('sess-i3a');

  const afterReseal = await store.read('sess-i3a', { fromRow: 0, count: 11 });
  console.log(`after re-seal: files=${JSON.stringify(fs.readdirSync(sdir).sort())} rows=${JSON.stringify(afterReseal.rows.map((r) => r.r))}`);
  assert.deepStrictEqual(afterReseal.rows.map((r) => r.r), Array.from({ length: 11 }, (_, i) => i),
    'rows 0..9 must survive the re-seal triggered by the late append');
  assert.strictEqual(afterReseal.complete, true, `unexpected gaps after re-seal: ${JSON.stringify(afterReseal.gaps)}`);
  // The merged shard is genuinely sealed again (one gz, no leftover plain shadow).
  assert.ok(fs.existsSync(path.join(sdir, `${baseA}.rows.jsonl.gz`)));
  assert.strictEqual(fs.existsSync(path.join(sdir, `${baseA}.rows.jsonl`)), false);
  // Content, not just indices: the re-gzipped shard still carries bucket A's payload.
  const merged = zlib.gunzipSync(fs.readFileSync(path.join(sdir, `${baseA}.rows.jsonl.gz`))).toString('utf8');
  const mergedIdx = merged.split('\n').filter(Boolean).map((l) => JSON.parse(l).r).sort((a, b) => a - b);
  assert.deepStrictEqual(mergedIdx, Array.from({ length: 11 }, (_, i) => i));
});

test('a pre-existing plain+gz pair for one base reads back as the UNION (self-healing)', async () => {
  const dir = newDir('plain-gz-union');
  const clock = Date.UTC(2026, 7, 12, 16, 0, 0);
  const store = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs: 3_600_000 });

  // Produce a normal sealed-looking shard, then hand-build the damaged on-disk shape an
  // ALREADY-BROKEN archive has: one base with both a .gz (rows 0..9) and a plain .jsonl
  // (row 10). No migration step runs -- the next read must recover the rows by itself.
  store.append('sess-i3b', [makeRow(0, clock, 120)]);
  await store.flush('sess-i3b');
  const sdir = path.join(dir, 'sess-i3b');
  const base = Object.keys(JSON.parse(fs.readFileSync(path.join(sdir, 'index.json'), 'utf8')).shards)[0];

  const sealedRows = Array.from({ length: 10 }, (_, i) => makeRow(i, clock, 120));
  const toLine = (r) => JSON.stringify({ r: r.r, t: r.t, c: r.c, a: r.a });
  fs.writeFileSync(
    path.join(sdir, `${base}.rows.jsonl.gz`),
    zlib.gzipSync(Buffer.from(`${sealedRows.map(toLine).join('\n')}\n`, 'utf8')),
  );
  fs.writeFileSync(path.join(sdir, `${base}.rows.jsonl`), `${toLine(makeRow(10, clock, 120))}\n`);
  fs.unlinkSync(path.join(sdir, 'index.json')); // force a rebuild from the damaged files

  const store2 = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs: 3_600_000 });
  const result = await store2.read('sess-i3b', { fromRow: 0, count: 11 });
  console.log(`union read: rows=${JSON.stringify(result.rows.map((r) => r.r))} complete=${result.complete}`);
  assert.deepStrictEqual(result.rows.map((r) => r.r), Array.from({ length: 11 }, (_, i) => i),
    'the sealed half must not be shadowed by the plain half -- both are returned');
  assert.strictEqual(result.complete, true, `unexpected gaps: ${JSON.stringify(result.gaps)}`);

  const b = await store2.bounds('sess-i3b');
  assert.strictEqual(b.firstRow, 0);
  assert.strictEqual(b.lastRow, 10, 'the rebuilt index must span BOTH parts of the base');
});

test('a row written at c:120 reads back c:120 after later rows were written at c:200', async () => {
  const dir = newDir('col-width-roundtrip');
  let clock = Date.UTC(2026, 7, 12, 2, 0, 0);
  const store = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs: 3_600_000 });

  store.append('sess-d', [makeRow(0, clock, 120)]);
  await store.flush('sess-d');
  clock += 1000;
  store.append('sess-d', [makeRow(1, clock, 200)]);
  await store.flush('sess-d');

  const result = await store.read('sess-d', { fromRow: 0, count: 2 });
  assert.strictEqual(result.rows[0].c, 120);
  assert.strictEqual(result.rows[1].c, 200);
});

test('exceeding maxBytesPerSession drops oldest shards first, keeps newest hour; age sweep reports bytesReclaimed', async () => {
  const dir = newDir('byte-cap-sweep');
  let clock = Date.UTC(2026, 7, 12, 3, 0, 0);
  // Tiny byte cap so a handful of shards trips it.
  const store = createScrollbackArchive({
    dir, now: () => clock, flushMs: 0, shardMs: 1000, maxBytesPerSession: 600, maxAgeMs: 100_000_000,
  });

  for (let i = 0; i < 50; i++) {
    store.append('sess-e', [makeRow(i, clock, 120)]);
    clock += 100;
    await store.flush('sess-e');
  }

  const sdir = path.join(dir, 'sess-e');
  const idxAfterByteCap = JSON.parse(fs.readFileSync(path.join(sdir, 'index.json'), 'utf8'));
  const totalBytes = Object.values(idxAfterByteCap.shards).reduce((s, e) => s + e.bytes, 0);
  assert.ok(totalBytes <= 600 * 2, `byte cap not enforced: total=${totalBytes}`); // current shard can push slightly over
  const remainingBases = Object.keys(idxAfterByteCap.shards).sort();
  const currentBase = remainingBases[remainingBases.length - 1];
  // Newest (last-written) shard must survive the cap, whether still open
  // (plain) or already sealed by the time of the last flush (gz).
  const survived = fs.existsSync(path.join(sdir, `${currentBase}.rows.jsonl`))
    || fs.existsSync(path.join(sdir, `${currentBase}.rows.jsonl.gz`));
  assert.ok(survived, `newest shard ${currentBase} did not survive retention`);

  // Now test maxAgeMs eviction via sweep() with an aggressive age cap.
  const store2 = createScrollbackArchive({ dir, now: () => clock + 10_000, flushMs: 0, shardMs: 1000, maxAgeMs: 500 });
  const swept = await store2.sweep();
  console.log('sweep result:', swept);
  assert.ok(swept.bytesReclaimed > 0, 'expected sweep to reclaim bytes for aged-out shards');
  assert.ok(swept.sessionsSwept >= 1);
});

test('a shard truncated mid-line reads back every complete record intact, partial line skipped, no throw', async () => {
  const dir = newDir('torn-write');
  let clock = Date.UTC(2026, 7, 12, 4, 0, 0);
  const store = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs: 3_600_000 });

  const rows = [];
  for (let i = 0; i < 10; i++) rows.push(makeRow(i, clock, 120));
  store.append('sess-f', rows);
  await store.flush('sess-f');

  const sdir = path.join(dir, 'sess-f');
  const files = fs.readdirSync(sdir).filter((f) => f.endsWith('.rows.jsonl'));
  assert.strictEqual(files.length, 1);
  const shardPath = path.join(sdir, files[0]);
  const full = fs.readFileSync(shardPath, 'utf8');
  // Truncate mid-way through the final line to simulate a torn write.
  const truncated = full.slice(0, full.length - 5);
  fs.writeFileSync(shardPath, truncated);

  const result = await store.read('sess-f', { fromRow: 0, count: 10 });
  const gotRows = result.rows.map((r) => r.r);
  // Every row except the torn final one must be present and intact.
  for (let i = 0; i < 9; i++) assert.ok(gotRows.includes(i), `row ${i} missing after torn write`);
});

test('writing 10,000 rows batches I/O and append makes no synchronous filesystem calls', async () => {
  const dir = newDir('batched-io');
  let clock = Date.UTC(2026, 7, 12, 5, 0, 0);

  let writeCalls = 0;
  let appending = false;
  let syncCallsDuringAppend = 0;
  const countingFs = Object.create(fs);
  // Guard the blocking APIs directly: a synchronous fs call during append throws.
  for (const name of Object.keys(fs).filter((key) => key.endsWith('Sync') && typeof fs[key] === 'function')) {
    const orig = fs[name].bind(fs);
    countingFs[name] = (...args) => {
      if (appending) { syncCallsDuringAppend += 1; throw new Error('sync I/O during append'); }
      if (name === 'writeFileSync' || name === 'renameSync') writeCalls += 1;
      return orig(...args);
    };
  }
  // Async write-shaped calls used for shard content (appendFile) and seals
  // (writeFile/unlink) -- these are what the store actually calls now.
  // `fs.promises` is an inherited accessor with no setter, so plain
  // assignment through the Object.create(fs) prototype chain throws; define
  // it as an own data property instead.
  Object.defineProperty(countingFs, 'promises', {
    configurable: true,
    value: {
      ...fs.promises,
      appendFile: async (...args) => { writeCalls += 1; return fs.promises.appendFile(...args); },
      writeFile: async (...args) => { writeCalls += 1; return fs.promises.writeFile(...args); },
      rename: async (...args) => { writeCalls += 1; return fs.promises.rename(...args); },
    },
  });

  const store = createScrollbackArchive({ dir, fs: countingFs, now: () => clock, flushMs: 0, shardMs: 3_600_000 });

  const rows = [];
  for (let i = 0; i < 10_000; i++) rows.push(makeRow(i, clock, 120));

  // The former "<50ms CPU" bound on append() was a time verdict (a bound beside a state assertion
  // is deleted). The properties are counted: no synchronous fs call
  // during append, and fewer than 100 write calls for 10,000 rows after the flush.
  appending = true;
  try { store.append('sess-g', rows); } finally { appending = false; }
  assert.equal(syncCallsDuringAppend, 0, 'append must not attempt synchronous filesystem I/O');

  await store.flush('sess-g');
  console.log(`fs write calls for 10,000 rows = ${writeCalls}`);
  assert.ok(writeCalls < 100, `expected <100 write calls, got ${writeCalls}`);
});

test('CTM_SCROLLBACK_ARCHIVE=0 disables the store', async () => {
  const dir = newDir('disabled-store');
  const store = createScrollbackArchive({ dir, enabled: false, now: () => Date.now(), flushMs: 0 });

  store.append('sess-h', [makeRow(0, Date.now(), 120)]);
  await store.flush('sess-h');
  const result = await store.read('sess-h', { fromRow: 0, count: 10 });
  assert.deepStrictEqual(result, { rows: [], firstRow: null, lastRow: null, complete: true, gaps: [] });
  assert.deepStrictEqual(await store.bounds('sess-h'), { firstRow: null, lastRow: null, bytes: 0 });
  // Nothing should have been written to disk at all.
  assert.strictEqual(fs.existsSync(path.join(dir, 'sess-h')), false);

  // Confirm the source guard is literally `!== '0'`.
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'scrollback-archive-store.js'), 'utf8');
  assert.ok(/!==\s*'0'/.test(src), 'expected a literal `!== \'0\'` guard in source');
});

test('index rebuild -- deleting index.json still yields correct read()/bounds()', async () => {
  const dir = newDir('index-rebuild');
  let clock = Date.UTC(2026, 7, 12, 6, 0, 0);
  const store = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs: 3_600_000 });

  const rows = [];
  for (let i = 0; i < 25; i++) rows.push(makeRow(i, clock, 120));
  store.append('sess-i', rows);
  await store.flush('sess-i');

  const sdir = path.join(dir, 'sess-i');
  fs.unlinkSync(path.join(sdir, 'index.json'));
  assert.strictEqual(fs.existsSync(path.join(sdir, 'index.json')), false);

  // Fresh store instance, simulating a process restart with a lost index.
  const store2 = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs: 3_600_000 });
  const b = await store2.bounds('sess-i');
  assert.strictEqual(b.firstRow, 0);
  assert.strictEqual(b.lastRow, 24);

  const result = await store2.read('sess-i', { fromRow: 0, count: 25 });
  assert.strictEqual(result.complete, true);
  assert.strictEqual(result.rows.length, 25);
  assert.strictEqual(fs.existsSync(path.join(sdir, 'index.json')), true, 'index.json should be rebuilt on disk');
});

test('archive dir is 0700 and shard files are 0600', async () => {
  const dir = newDir('file-modes');
  let clock = Date.UTC(2026, 7, 12, 7, 0, 0);
  const store = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs: 3_600_000 });

  store.append('sess-j', [makeRow(0, clock, 120)]);
  await store.flush('sess-j');

  const sdir = path.join(dir, 'sess-j');
  const dirMode = fs.statSync(sdir).mode & 0o777;
  assert.strictEqual(dirMode, 0o700, `dir mode ${dirMode.toString(8)} != 700`);

  const shardFile = fs.readdirSync(sdir).find((f) => f.endsWith('.rows.jsonl'));
  const fileMode = fs.statSync(path.join(sdir, shardFile)).mode & 0o777;
  assert.strictEqual(fileMode, 0o600, `file mode ${fileMode.toString(8)} != 600`);

  const idxMode = fs.statSync(path.join(sdir, 'index.json')).mode & 0o777;
  assert.strictEqual(idxMode, 0o600, `index.json mode ${idxMode.toString(8)} != 600`);
});

test('drop() removes the whole session directory', async () => {
  const dir = newDir('drop-test');
  let clock = Date.UTC(2026, 7, 12, 8, 0, 0);
  const store = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs: 3_600_000 });

  store.append('sess-k', [makeRow(0, clock, 120)]);
  await store.flush('sess-k');
  const sdir = path.join(dir, 'sess-k');
  assert.strictEqual(fs.existsSync(sdir), true);

  await store.drop('sess-k');
  assert.strictEqual(fs.existsSync(sdir), false);
});

function _countSealed(dir, ids) {
  let sealed = 0;
  for (const id of ids) {
    const idx = JSON.parse(fs.readFileSync(path.join(dir, id, 'index.json'), 'utf8'));
    for (const base of Object.keys(idx.shards)) if (idx.shards[base].sealed) sealed += 1;
  }
  return sealed;
}

test('background timer throttles sealing to one shard per tick across multiple sessions', async () => {
  const dir = newDir('seal-throttle');
  let clock = Date.UTC(2026, 7, 12, 9, 0, 0);
  const ids = ['t1', 't2', 't3'];
  // The invariant is per TICK DECISION POINT, not per wall-clock window: under gate load a
  // short sleep outlasts the 40ms interval, so two ticks run between two samples and polling
  // a real timer measured a delta of 2 with no throttling bug. Injecting the scheduler
  // (`setInterval`, the same seam as `now`) lets this test await exactly one tick's async
  // completion before sampling, which is deterministic on any host.
  const ticks = [];
  const store = createScrollbackArchive({
    dir, now: () => clock, flushMs: 40, shardMs: 200,
    setInterval: (fn) => { ticks.push(fn); return { unref() {} }; },
  });
  for (const id of ids) store.append(id, [makeRow(0, clock, 120)]);
  await store.flush();
  assert.strictEqual(ticks.length, 1, 'append() arms exactly one background interval');
  const tick = ticks[0];
  clock += 250; // every session's bucket is now due at once
  assert.strictEqual(_countSealed(dir, ids), 0);
  for (let n = 1; n <= ids.length; n += 1) {
    // eslint-disable-next-line no-await-in-loop -- one tick decision point at a time, by construction
    await tick();
    assert.strictEqual(_countSealed(dir, ids), n, `tick ${n} seals exactly one shard (round-robin across ${ids.length} sessions)`);
  }
  await tick();
  assert.strictEqual(_countSealed(dir, ids), ids.length, 'a tick with nothing due seals nothing');
});

test('background timer skips a tick while the previous tick is still in flight', async () => {
  const dir = newDir('seal-throttle-inflight');
  let clock = Date.UTC(2026, 7, 12, 10, 0, 0);
  const ids = ['t1', 't2'];
  const ticks = [];
  const store = createScrollbackArchive({
    dir, now: () => clock, flushMs: 40, shardMs: 200,
    setInterval: (fn) => { ticks.push(fn); return { unref() {} }; },
  });
  for (const id of ids) store.append(id, [makeRow(0, clock, 120)]);
  await store.flush();
  const tick = ticks[0];
  clock += 250;
  const p1 = tick();
  const p2 = tick();
  assert.strictEqual(p2, null, 'a tick that re-enters while the previous tick is in flight is skipped');
  await p1;
  assert.strictEqual(_countSealed(dir, ids), 1, 'exactly one shard sealed across the overlapped tick calls');
});

// integration coverage for lib/scrollback-archive-quarantine.js against the real
// store (real sealed shards, real index.json), plus the CLI wrapper's refusals.
test('quarantineSession classifies real sealed shards (compose/blank/clean); --apply moves rows atomically, updates index.quarantined[], and read() surfaces a reasoned gap', async () => {
  const dir = newDir('quarantine-cli');
  const CUTOFF = 1790245925000; // the same quarantine cutoff bin/scrollback-archive-quarantine.js hard-codes
  const shardMs = 3_600_000;
  const t0 = CUTOFF - shardMs * 10;
  let clock = t0;
  const store = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs });

  const COMPOSE_ROW_SGR = '\x1b[1m\x1b[32mhello\x1b[0m';
  function composeRow(r, t) { return { r, t, c: 80, a: COMPOSE_ROW_SGR }; }
  function blankRow(r, t) { return { r, t, c: 80, a: '' }; }
  function cleanRow(r, t) {
    const colors = [31, 33, 35, 90, 36, 34, 92, 95]; // deliberately outside COMPOSE_SGR
    return { r, t, c: 80, a: `\x1b[${colors[r % colors.length]}mreal output line ${r}\x1b[0m` };
  }

  async function writeSealedShard(sessionId, rowFactory, count) {
    clock = t0;
    const rows = [];
    for (let i = 0; i < count; i++) rows.push(rowFactory(i, clock));
    store.append(sessionId, rows);
    await store.flush(sessionId);
    clock = t0 + shardMs + 1; // opens the next bucket, which seals the first on flush
    store.append(sessionId, [rowFactory(count, clock)]);
    await store.flush(sessionId);
  }

  await writeSealedShard('sess-compose', composeRow, 60);
  await writeSealedShard('sess-blank', blankRow, 55);
  await writeSealedShard('sess-clean', cleanRow, 200);

  const sdir = (id) => path.join(dir, id);
  const readIndex = (id) => JSON.parse(fs.readFileSync(path.join(sdir(id), 'index.json'), 'utf8'));
  const sealedBaseOf = (id) => {
    const idx = readIndex(id);
    const bases = Object.keys(idx.shards).filter((b) => idx.shards[b].sealed);
    assert.strictEqual(bases.length, 1, `expected exactly one sealed shard for ${id}`);
    return bases[0];
  };
  const readShardRows = (p) => zlib.gunzipSync(fs.readFileSync(p)).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

  const composeBase = sealedBaseOf('sess-compose');
  const blankBase = sealedBaseOf('sess-blank');
  sealedBaseOf('sess-clean');

  // -- dry-run: report matches, nothing touched on disk --
  const dryCompose = await quarantineSession(sdir('sess-compose'), { composeCutoffMs: CUTOFF });
  assert.deepStrictEqual(dryCompose.runs, [{ shard: composeBase, from: 0, to: 59, reason: 'compose', rows: 60 }]);
  assert.strictEqual(dryCompose.rowsTotal, 60);
  assert.strictEqual(dryCompose.rowsQuarantined, 60);

  const dryBlank = await quarantineSession(sdir('sess-blank'), { composeCutoffMs: CUTOFF });
  assert.deepStrictEqual(dryBlank.runs, [{ shard: blankBase, from: 0, to: 54, reason: 'blank-burst', rows: 55 }]);

  const dryClean = await quarantineSession(sdir('sess-clean'), { composeCutoffMs: CUTOFF });
  assert.deepStrictEqual(dryClean.runs, []);
  assert.strictEqual(dryClean.rowsQuarantined, 0);

  const composeShardPath = path.join(sdir('sess-compose'), `${composeBase}.rows.jsonl.gz`);
  const beforeCount = readShardRows(composeShardPath).length;
  assert.strictEqual(beforeCount, 60);
  assert.ok(!fs.existsSync(path.join(sdir('sess-compose'), `${composeBase}.quarantined.jsonl.gz`)), 'dry-run must not write a quarantined file');

  // -- apply on sess-compose: the whole 60-row shard is the compose run --
  const applyReport = await quarantineSession(sdir('sess-compose'), { apply: true, composeCutoffMs: CUTOFF });
  assert.strictEqual(applyReport.rowsQuarantined, 60);
  assert.ok(!fs.existsSync(composeShardPath), 'a fully-quarantined shard is removed rather than left as an empty gz');

  const idxAfter = readIndex('sess-compose');
  assert.strictEqual(idxAfter.shards[composeBase], undefined);
  assert.strictEqual(idxAfter.quarantined.length, 1);
  assert.deepStrictEqual(
    { from: idxAfter.quarantined[0].from, to: idxAfter.quarantined[0].to, reason: idxAfter.quarantined[0].reason, shard: idxAfter.quarantined[0].shard },
    { from: 0, to: 59, reason: 'compose', shard: composeBase },
  );

  const qFiles = fs.readdirSync(sdir('sess-compose')).filter((f) => f.includes('.quarantined.'));
  assert.strictEqual(qFiles.length, 1, 'exactly one quarantined file for a fresh (first) apply');
  const quarantinedRows = readShardRows(path.join(sdir('sess-compose'), qFiles[0]));
  assert.strictEqual(quarantinedRows.length, beforeCount, 'quarantined + kept row counts must equal the pre-apply total');

  // -- read() surfaces the moved range as a reasoned gap, not a bare 'missing' one --
  const result = await store.read('sess-compose', { fromRow: 0, count: 60 });
  assert.strictEqual(result.complete, false);
  assert.deepStrictEqual(result.gaps, [{ from: 0, to: 59, reason: 'compose' }]);

  // -- clean shard was never touched by a real apply either --
  await quarantineSession(sdir('sess-clean'), { apply: true, composeCutoffMs: CUTOFF });
  const cleanIdx = readIndex('sess-clean');
  assert.strictEqual(cleanIdx.quarantined, undefined);
});

// Review finding: quarantineSession's --apply rewrites a sealed
// shard's gz by tmp+rename, giving it a new inode/size -- lib/scrollback-block-store.js
// (via scrollback-archive-block-reader.js) derives seekable blocks under
// `<sdir>/blocks-v1/<base>/`, keyed on the gz's OLD dev/ino/size/mtime (sourceIdentity,
// :372). Prove the quarantined rows do not leak back out of a stale block cache --
// neither through the SAME store instance that built the blocks, nor a FRESH one that
// never touched them before the apply (the real-world case: the CLI runs as a separate
// process from the primary CTM server holding the live store).
test('--apply invalidates derived blocks-v1 blocks (real store, same instance AND a fresh instance)', async () => {
  const dir = newDir('blocks-v1');
  const CUTOFF = 1790245925000;
  const shardMs = 3_600_000;
  const t0 = CUTOFF - shardMs * 10;
  let clock = t0;
  const store = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs });
  const composeSgr = '\x1b[1m\x1b[32mhello\x1b[0m';

  const rows = [];
  for (let i = 0; i < 60; i++) rows.push({ r: i, t: clock, c: 80, a: composeSgr });
  store.append('sess-blocks', rows);
  await store.flush('sess-blocks');
  clock = t0 + shardMs + 1;
  store.append('sess-blocks', [{ r: 60, t: clock, c: 80, a: composeSgr }]);
  await store.flush('sess-blocks');

  const sdirPath = path.join(dir, 'sess-blocks');
  const idxBefore = JSON.parse(fs.readFileSync(path.join(sdirPath, 'index.json'), 'utf8'));
  const base = Object.keys(idxBefore.shards).find((b) => idxBefore.shards[b].sealed);

  // (2) A deep read through the real store BUILDS the derived blocks for this shard.
  assert.ok(!fs.existsSync(path.join(sdirPath, 'blocks-v1', base)), 'blocks-v1 must not exist before the first read');
  const before = await store.read('sess-blocks', { fromRow: 0, count: 60 });
  assert.strictEqual(before.rows.length, 60);
  await store._pendingBlockMigration('sess-blocks', base);
  assert.ok(fs.existsSync(path.join(sdirPath, 'blocks-v1', base)), 'the deep read must have derived blocks-v1 for this shard');

  // (3) quarantine --apply rewrites the shard.
  const applyReport = await quarantineSession(sdirPath, { apply: true, composeCutoffMs: CUTOFF });
  assert.strictEqual(applyReport.rowsQuarantined, 60);

  // (4a) SAME store instance -- its cached block-store must detect the rewritten
  // shard's changed identity and re-derive, not serve the stale (pre-quarantine) blocks.
  const afterSameInstance = await store.read('sess-blocks', { fromRow: 0, count: 60 });
  assert.strictEqual(afterSameInstance.rows.length, 0, 'the same store instance must not still serve quarantined rows from a stale block cache');
  assert.deepStrictEqual(afterSameInstance.gaps, [{ from: 0, to: 59, reason: 'compose' }]);

  // (4b) FRESH store instance (no in-memory block-store cache at all) -- the ONLY thing
  // that could make it serve stale rows is leftover data under blocks-v1 itself.
  const freshStore = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs });
  const afterFreshInstance = await freshStore.read('sess-blocks', { fromRow: 0, count: 60 });
  assert.strictEqual(afterFreshInstance.rows.length, 0, 'a fresh store instance must not serve quarantined rows from leftover blocks-v1 data');
  assert.deepStrictEqual(afterFreshInstance.gaps, [{ from: 0, to: 59, reason: 'compose' }]);
});

test('retention (store.sweep()) skips a session dir while its .quarantine.lock is held, and reclaims once released', async () => {
  const dir = newDir('retention-lock');
  let clock = Date.UTC(2026, 8, 1);
  const store = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs: 1000, maxBytesPerSession: 100 });
  const sdirPath = path.join(dir, 'sess-locked');
  const readIndex = () => JSON.parse(fs.readFileSync(path.join(sdirPath, 'index.json'), 'utf8'));
  const sealedOf = (idx) => Object.keys(idx.shards).filter((b) => idx.shards[b].sealed);

  // Lock BEFORE the first write: each seal's own automatic retention pass (not just
  // the explicit sweep() below) is skipped too, so all 4 sealed shards accumulate
  // well past the 100-byte cap instead of being pruned as they go.
  fs.mkdirSync(sdirPath, { recursive: true });
  fs.writeFileSync(path.join(sdirPath, '.quarantine.lock'), 'test-lock');
  for (let bucket = 0; bucket < 4; bucket += 1) {
    store.append('sess-locked', [makeRow(bucket, clock, 120)]);
    // eslint-disable-next-line no-await-in-loop -- sequential shard construction, same pattern as the range read above
    await store.flush('sess-locked');
    clock += 1100;
  }
  await store.flush('sess-locked');
  const before = sealedOf(readIndex());
  assert.ok(before.length >= 2, `need >=2 over-budget sealed shards to exercise retention (got ${before.length})`);

  await store.sweep();
  assert.deepStrictEqual(sealedOf(readIndex()).sort(), before.sort(), 'locked session dir must still be untouched by an explicit sweep()');

  fs.unlinkSync(path.join(sdirPath, '.quarantine.lock'));
  await store.sweep();
  assert.ok(sealedOf(readIndex()).length < before.length, 'retention reclaims once the lock is released');
});

test('quarantineSession(apply) refuses when .quarantine.lock is already held by another process', async () => {
  const dir = newDir('lock-refuse');
  let clock = Date.UTC(2026, 8, 2);
  const store = createScrollbackArchive({ dir, now: () => clock, flushMs: 0, shardMs: 1000 });
  store.append('sess-x', [makeRow(0, clock, 120)]);
  await store.flush('sess-x');
  clock += 1100;
  store.append('sess-x', [makeRow(1, clock, 120)]);
  await store.flush('sess-x');

  const sdirPath = path.join(dir, 'sess-x');
  fs.writeFileSync(path.join(sdirPath, '.quarantine.lock'), 'other-pid');
  await assert.rejects(() => quarantineSession(sdirPath, { apply: true }), /lock/);
  fs.unlinkSync(path.join(sdirPath, '.quarantine.lock'));
});

test('CLI: refuses without --data-dir (exit 2)', () => {
  assert.throws(
    () => execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'scrollback-archive-quarantine.js')], { stdio: 'pipe' }),
    (err) => err.status === 2,
  );
});

test('CLI: refuses the primary data dir ($HOME/.memda/data) without --i-mean-primary, proceeds with it', () => {
  const fakeHome = newDir('fake-home');
  const primaryDataDir = path.join(fakeHome, '.memda', 'data');
  fs.mkdirSync(primaryDataDir, { recursive: true });
  const cliPath = path.join(__dirname, '..', 'bin', 'scrollback-archive-quarantine.js');
  const env = { ...process.env, HOME: fakeHome };

  assert.throws(
    () => execFileSync(process.execPath, [cliPath, '--data-dir', primaryDataDir], { stdio: 'pipe', env }),
    (err) => err.status === 2,
  );

  const out = execFileSync(process.execPath, [cliPath, '--data-dir', primaryDataDir, '--i-mean-primary'], { env }).toString('utf8');
  assert.match(out, /totals: sessions=0/);
});
