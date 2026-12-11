'use strict';

// An unmigrated legacy shard must be served inside the interactive
// read (gz rows, then plain rows) instead of paying for a full legacy scan and
// block publication on the request's own budget. The conversion is deferred to
// fire-and-forget work the request never awaits.
//
// The spy below wraps the store factory's `migrateLegacy` BEFORE
// lib/scrollback-archive-block-reader.js is required, because that module
// destructures the factory once at load time. node:test runs each test file in
// its own process, so the patch cannot leak into another file.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { test, after } = require('node:test');

const storeModule = require('../lib/scrollback-block-store');
const { createArchiveByteBudget } = require('../lib/bounded-archive-budget');

const migrateCalls = [];
const migrateEvents = [];
const realCreateStore = storeModule.createScrollbackBlockStore;
storeModule.createScrollbackBlockStore = (options) => {
  const store = realCreateStore(options);
  const name = path.basename(String(options.dir));
  const realMigrateLegacy = store.migrateLegacy;
  store.migrateLegacy = (migrationOptions) => {
    migrateCalls.push(migrationOptions);
    return realMigrateLegacy(migrationOptions);
  };
  // The deferred job calls the store's own `migrateLegacy`, so wrapping the
  // property above never sees it; the deferred start/end order is observed here.
  const realScheduleMigration = store.scheduleMigration;
  store.scheduleMigration = (migrationOptions) => {
    migrateEvents.push(`start:${name}`);
    return Promise.resolve(realScheduleMigration(migrationOptions)).then(
      (value) => { migrateEvents.push(`end:${name}`); return value; },
      (error) => { migrateEvents.push(`end:${name}`); throw error; },
    );
  };
  return store;
};

const { createArchiveBlockReader } = require('../lib/scrollback-archive-block-reader');

const dirs = [];
after(() => { for (const dir of dirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_error) { /* expected: fixture cleanup */ } } });
function fixture() { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-archive-cold-')); dirs.push(dir); return dir; }

function shardLines(from, to, tag = 'row') {
  const lines = [];
  for (let r = from; r <= to; r += 1) lines.push(`${JSON.stringify({ r, t: 1, c: 80, a: `${tag}-${r}` })}\n`);
  return lines.join('');
}

function statOrNull(filePath) {
  try { return fs.statSync(filePath); } catch (_error) { return null; }
}

function makeReader(fsModule = fs, budget) {
  return createArchiveBlockReader({
    fs: fsModule,
    budget,
    blockBytes: 1024 * 1024,
    blockRows: 64,
    shardPaths: (sdir, base) => ({
      plain: path.join(sdir, `${base}.rows.jsonl`),
      gz: path.join(sdir, `${base}.rows.jsonl.gz`),
    }),
    statOrNull,
  });
}

function blocksDir(sdir, base) { return path.join(sdir, 'blocks-v1', base); }

test('a cold legacy shard is served without migrating in the read, and the next read comes from blocks', async () => {
  const dir = fixture();
  const sdir = path.join(dir, 'session');
  const base = '20260909T10';
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, `${base}.rows.jsonl.gz`), zlib.gzipSync(Buffer.from(shardLines(0, 199))));
  fs.writeFileSync(path.join(sdir, `${base}.rows.jsonl`), shardLines(200, 249, 'plain'));
  const reader = makeReader();

  const first = await reader.read(sdir, base, { fromRow: 0, count: 50 });
  assert.strictEqual(first.readAny, true);
  assert.deepStrictEqual(first.errors, []);
  assert.deepStrictEqual(first.rows.map((row) => row.r), Array.from({ length: 50 }, (_, index) => index));
  assert.strictEqual(first.rows[0].a, 'row-0');
  assert.strictEqual(migrateCalls.length, 0, 'the cold read must not run migrateLegacy inside the request');
  assert.ok(!fs.existsSync(blocksDir(sdir, base)) || fs.readdirSync(blocksDir(sdir, base)).length === 0,
    'no blocks may exist while the cold read is being served');

  const middle = await reader.read(sdir, base, { fromRow: 100, count: 50 });
  assert.deepStrictEqual(middle.rows.map((row) => row.r), Array.from({ length: 50 }, (_, index) => 100 + index));
  assert.strictEqual(middle.rows[0].a, 'row-100');
  assert.strictEqual(migrateCalls.length, 0, 'a middle window is still served from the legacy source');

  const plain = await reader.read(sdir, base, { fromRow: 200, count: 50 });
  assert.deepStrictEqual(plain.rows.map((row) => row.r), Array.from({ length: 50 }, (_, index) => 200 + index));
  assert.strictEqual(plain.rows[0].a, 'plain-200', 'plain rows follow gz rows, the order migrateLegacy appends them');

  const pending = reader._pendingMigration(sdir, base);
  assert.ok(pending, 'the cold read schedules exactly one deferred migration');
  await pending;
  assert.ok(fs.readdirSync(blocksDir(sdir, base)).some((name) => /^block-\d+\.rows\.jsonl$/.test(name)),
    'the deferred conversion published blocks');
  assert.strictEqual(migrateCalls.length, 0, 'none of the three reads ran migrateLegacy in the request');

  // A fresh reader/store (new instance, same directory) must be served from those
  // blocks: the guarded fs makes any legacy re-scan fail loudly instead of silently
  // paying the cost this change removed.
  const guardedFs = Object.create(fs);
  guardedFs.createReadStream = (file) => { throw new Error(`legacy source rescanned after migration: ${file}`); };
  const blockReader = makeReader(guardedFs);
  for (const [fromRow, count] of [[0, 50], [100, 50], [200, 50]]) {
    const served = await blockReader.read(sdir, base, { fromRow, count });
    assert.deepStrictEqual(served.rows.map((row) => row.r), Array.from({ length: count }, (_, index) => fromRow + index));
  }
  const warm = await blockReader.read(sdir, base, { fromRow: 0, count: 50 });
  assert.deepStrictEqual(warm.rows, first.rows, 'a block-served read returns identical rows to the cold legacy read');
});

test('an append after migration is visible to the very next read (incremental path stays in-request)', async () => {
  const dir = fixture();
  const sdir = path.join(dir, 'session');
  const base = '20260909T11';
  fs.mkdirSync(sdir, { recursive: true });
  const shard = path.join(sdir, `${base}.rows.jsonl`);
  fs.writeFileSync(shard, shardLines(0, 9));
  const reader = makeReader();
  const callsBefore = migrateCalls.length;

  const cold = await reader.read(sdir, base, { fromRow: 0, count: 10 });
  assert.deepStrictEqual(cold.rows.map((row) => row.r), Array.from({ length: 10 }, (_, index) => index));
  assert.strictEqual(migrateCalls.length, callsBefore, 'the cold read defers the conversion');
  await reader._pendingMigration(sdir, base);

  fs.appendFileSync(shard, shardLines(10, 11));
  const appended = await reader.read(sdir, base, { fromRow: 10, count: 2 });
  assert.deepStrictEqual(appended.rows.map((row) => row.r), [10, 11]);
  assert.strictEqual(appended.rows[0].a, 'row-10');
  // Exactly one migrateLegacy call, and it is the in-request one: the shard is
  // already converted (so the read is not cold) and the appended tail is only
  // reachable through the incremental migration that read() runs itself.
  assert.strictEqual(migrateCalls.length, callsBefore + 1,
    'the appended tail is migrated inside the read that must see it');
});

test('deferred conversions run one at a time across shards', async () => {
  const dir = fixture();
  const sdir = path.join(dir, 'session');
  fs.mkdirSync(sdir, { recursive: true });
  const bases = ['20260909T30', '20260909T31'];
  for (const base of bases) fs.writeFileSync(path.join(sdir, `${base}.rows.jsonl`), shardLines(0, 49));
  const reader = makeReader();
  const before = migrateEvents.length;

  await reader.read(sdir, bases[0], { fromRow: 0, count: 10 });
  const pendingA = reader._pendingMigration(sdir, bases[0]);
  assert.ok(pendingA, 'the first cold read queued a conversion');
  await reader.read(sdir, bases[1], { fromRow: 0, count: 10 });
  const pendingB = reader._pendingMigration(sdir, bases[1]);
  assert.ok(pendingB, 'the second cold shard queued a conversion');

  await pendingA;
  await pendingB;
  assert.deepStrictEqual(migrateEvents.slice(before), [
    `start:${bases[0]}`, `end:${bases[0]}`, `start:${bases[1]}`, `end:${bases[1]}`,
  ], 'the second conversion only starts once the first has finished');
  assert.strictEqual(reader._pendingMigration(sdir, bases[0]), null, 'a finished shard has nothing pending');
  assert.strictEqual(fs.existsSync(blocksDir(sdir, bases[0])), true);
  assert.strictEqual(fs.existsSync(blocksDir(sdir, bases[1])), true);
});

test('a shard that is already queued or converting is never enqueued twice', async () => {
  const dir = fixture();
  const sdir = path.join(dir, 'session');
  const base = '20260909T40';
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, `${base}.rows.jsonl`), shardLines(0, 49));
  // Hold the store's writer lock so the conversion cannot settle while the second
  // read decides: that is exactly the window the per-shard dedup owns. Reads never
  // touch this lock, so the second read still sees the shard as cold.
  const lock = path.join(blocksDir(sdir, base), '.writer.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, createdAtMs: Date.now() }));
  const reader = makeReader();
  const before = migrateEvents.length;

  await reader.read(sdir, base, { fromRow: 0, count: 10 });
  const pending = reader._pendingMigration(sdir, base);
  assert.ok(pending, 'the cold read queued a conversion');
  await reader.read(sdir, base, { fromRow: 10, count: 10 });
  assert.strictEqual(reader._pendingMigration(sdir, base), pending, 'the second cold read reuses the queued job');

  fs.unlinkSync(lock);
  await pending;
  assert.deepStrictEqual(migrateEvents.slice(before), [`start:${base}`, `end:${base}`],
    'exactly one conversion ran for this shard');
  assert.strictEqual(reader._pendingMigration(sdir, base), null);
});

test('cold reads are not starved by the conversions they schedule', async () => {
  // The real archive working budget is 16 MiB / 2 jobs, and one legacy scan
  // reserves ~4 MiB. A conversion fired off behind a read must therefore not
  // charge that budget, or the third unconverted shard read in a burst fails
  // with CTM_ARCHIVE_BUDGET_EXHAUSTED -- the exact starvation this change removes.
  const dir = fixture();
  const sdir = path.join(dir, 'session');
  fs.mkdirSync(sdir, { recursive: true });
  const bases = ['20260909T20', '20260909T21', '20260909T22'];
  for (const [index, base] of bases.entries()) {
    fs.writeFileSync(path.join(sdir, `${base}.rows.jsonl`), shardLines(0, 99, `b${index}`));
  }
  const reader = makeReader(fs, createArchiveByteBudget());
  for (const base of bases) {
    // eslint-disable-next-line no-await-in-loop -- the burst is the point: each read starts a conversion
    const result = await reader.read(sdir, base, { fromRow: 0, count: 10 });
    assert.strictEqual(result.rows.length, 10);
  }
  for (const base of bases) {
    // eslint-disable-next-line no-await-in-loop -- deterministic cleanup of the scheduled conversions
    await reader._pendingMigration(sdir, base);
    assert.ok(fs.existsSync(blocksDir(sdir, base)), `the conversion for ${base} still completed`);
  }
});

test('a cold read of a gz-only shard honours the byte budget and cancellation', async () => {
  const dir = fixture();
  const sdir = path.join(dir, 'session');
  const base = '20260909T12';
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, `${base}.rows.jsonl.gz`), zlib.gzipSync(Buffer.from(shardLines(0, 99))));
  const reader = makeReader();

  const limited = await reader.read(sdir, base, { fromRow: 90, count: 10, maxBytes: 4096 });
  assert.deepStrictEqual(limited.rows.map((row) => row.r), Array.from({ length: 10 }, (_, index) => 90 + index));

  await assert.rejects(reader.read(sdir, base, { fromRow: 0, count: 100, maxBytes: 64 }),
    (error) => error?.code === 'CTM_ARCHIVE_READ_BUDGET_EXCEEDED');
  await assert.rejects(reader.read(sdir, base, { fromRow: 0, count: 100, shouldCancel: () => true }),
    (error) => error?.code === 'ABORT_ERR');
  // Let the deferred conversion finish before the fixture is removed, so the test
  // process does not tear the directory out from under it.
  await reader._pendingMigration(sdir, base);
});
