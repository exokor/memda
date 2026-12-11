'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, after } = require('node:test');
const { createScrollbackBlockStore, ArchiveBlockTooLargeError } = require('../lib/scrollback-block-store');
const { createScrollbackArchive } = require('../lib/scrollback-archive-store');
const { createArchiveBacklogBudget } = require('../lib/bounded-archive-budget');

const dirs = [];
after(() => { for (const dir of dirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_error) { /* expected: fixture cleanup */ } } });
function fixture() { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-archive-block-')); dirs.push(dir); return dir; }

test('bounded block store publishes independently addressed blocks and reads a range', async () => {
  const store = createScrollbackBlockStore({ dir: fixture(), maxBlockRows: 2, maxBlockBytes: 200 });
  await store.append(Array.from({ length: 5 }, (_, r) => ({ r, t: 1, c: 80, a: `row-${r}` })));
  await store.flush();
  const manifest = await store.loadManifest();
  assert.deepStrictEqual(manifest.blocks.map((block) => [block.firstRow, block.lastRow]), [[0, 1], [2, 3], [4, 4]]);
  const page = await store.read({ fromRow: 1, count: 3 });
  assert.deepStrictEqual(page.rows.map((row) => row.r), [1, 2, 3]);
});

test('bounded block store rejects one row larger than the block before writing', async () => {
  const store = createScrollbackBlockStore({ dir: fixture(), maxBlockBytes: 20 });
  await assert.rejects(store.append([{ r: 1, a: 'x'.repeat(100) }]), (error) => error instanceof ArchiveBlockTooLargeError);
  assert.deepStrictEqual((await store.loadManifest()).blocks, []);
});

test('legacy migration checkpoints without deleting source files', async () => {
  const dir = fixture();
  const legacy = path.join(dir, 'legacy.jsonl');
  const checkpoint = path.join(dir, 'migration.json');
  fs.writeFileSync(legacy, Array.from({ length: 4 }, (_, r) => `${JSON.stringify({ r, a: `legacy-${r}` })}\n`).join(''));
  const store = createScrollbackBlockStore({ dir: path.join(dir, 'blocks'), maxBlockRows: 2 });
  const result = await store.migrateLegacy({ plainPath: legacy, checkpointPath: checkpoint });
  assert.strictEqual(result.complete, true);
  assert.strictEqual(fs.existsSync(legacy), true);
  assert.deepStrictEqual((await store.read({ fromRow: 0, count: 4 })).rows.map((row) => row.r), [0, 1, 2, 3]);
});

test('readers observe blocks published by another store instance', async () => {
  const dir = fixture();
  const reader = createScrollbackBlockStore({ dir, maxBlockRows: 1 });
  assert.deepStrictEqual((await reader.loadManifest()).blocks, []);
  const writer = createScrollbackBlockStore({ dir, maxBlockRows: 1 });
  await writer.append([{ r: 7, t: 1, c: 80, a: 'seven' }]);
  await writer.flush();
  assert.deepStrictEqual((await reader.read({ fromRow: 7, count: 1 })).rows.map((row) => row.r), [7]);
});

test('concurrent store instances publish disjoint blocks without losing either manifest entry', async () => {
  const dir = fixture();
  const left = createScrollbackBlockStore({ dir, maxBlockRows: 1 });
  const right = createScrollbackBlockStore({ dir, maxBlockRows: 1 });
  await Promise.all([
    left.append([{ r: 1, t: 1, c: 80, a: 'left' }]),
    right.append([{ r: 2, t: 1, c: 80, a: 'right' }]),
  ]);
  await Promise.all([left.flush(), right.flush()]);
  const result = await createScrollbackBlockStore({ dir }).read({ fromRow: 1, count: 2 });
  assert.deepStrictEqual(result.rows.map((row) => row.r), [1, 2]);
});

test('completed migration reopens by source generation without scanning legacy bytes again', async () => {
  const dir = fixture();
  const legacy = path.join(dir, 'legacy.jsonl');
  fs.writeFileSync(legacy, Array.from({ length: 20 }, (_, r) => `${JSON.stringify({ r, a: `legacy-${r}` })}\n`).join(''));
  const blocks = path.join(dir, 'blocks');
  await createScrollbackBlockStore({ dir: blocks, maxBlockRows: 2 }).migrateLegacy({ plainPath: legacy });
  const guardedFs = Object.create(fs);
  guardedFs.createReadStream = (file, options) => {
    if (path.resolve(String(file)) === path.resolve(legacy)) throw new Error('completed migration rescanned legacy source');
    return fs.createReadStream(file, options);
  };
  const reopened = createScrollbackBlockStore({ dir: blocks, maxBlockRows: 2, fs: guardedFs });
  const migrated = await reopened.migrateLegacy({ plainPath: legacy });
  assert.deepStrictEqual(migrated, { rowsMigrated: 20, complete: true, cached: true });
  assert.deepStrictEqual((await reopened.read({ fromRow: 18, count: 2 })).rows.map((row) => row.r), [18, 19]);
});

test('block reads report holes within published bounds', async () => {
  const store = createScrollbackBlockStore({ dir: fixture(), maxBlockRows: 2 });
  await store.append([{ r: 1, a: 'one' }, { r: 3, a: 'three' }]);
  await store.flush();
  const result = await store.read({ fromRow: 1, count: 3 });
  assert.strictEqual(result.complete, false);
  assert.deepStrictEqual(result.gaps, [{ from: 2, to: 2 }]);
});

test('archive range reads use migrated indexed blocks after the cold conversion', async () => {
  const dir = fixture();
  const sessionDir = path.join(dir, 'session');
  fs.mkdirSync(sessionDir);
  const shard = path.join(sessionDir, '20260909T10.rows.jsonl');
  fs.writeFileSync(shard, Array.from({ length: 100 }, (_, r) => `${JSON.stringify({ r, t: 1, c: 80, a: `row-${r}` })}\n`).join(''));
  fs.writeFileSync(path.join(sessionDir, 'index.json'), JSON.stringify({
    shards: { '20260909T10': { firstRow: 0, lastRow: 99, bytes: fs.statSync(shard).size, sealed: false } },
  }));
  const initial = createScrollbackArchive({ dir, flushMs: 0, blockRows: 10, blockBytes: 1024 });
  assert.deepStrictEqual((await initial.read('session', { fromRow: 90, count: 2 })).rows.map((row) => row.r), [90, 91]);
  // A cold shard is served from its legacy source; the block conversion runs after the read.
  await initial._pendingBlockMigration('session', '20260909T10');

  let legacyOpens = 0;
  let blockBytesRead = 0;
  const guardedFs = Object.create(fs);
  guardedFs.createReadStream = (file, options) => {
    if (String(file).endsWith('.rows.jsonl') && !String(file).includes('blocks-v1')) legacyOpens += 1;
    return fs.createReadStream(file, options);
  };
  Object.defineProperty(guardedFs, 'promises', {
    configurable: true,
    value: { ...fs.promises, readFile: async (file, ...args) => {
      const value = await fs.promises.readFile(file, ...args);
      if (String(file).includes('blocks-v1') && String(file).endsWith('.rows.jsonl')) blockBytesRead += value.length;
      return value;
    } },
  });
  const warm = createScrollbackArchive({ dir, fs: guardedFs, flushMs: 0, blockRows: 10, blockBytes: 1024 });
  const result = await warm.read('session', { fromRow: 90, count: 2 });
  assert.deepStrictEqual(result.rows.map((row) => row.r), [90, 91]);
  assert.strictEqual(legacyOpens, 0, 'warm indexed seek must not rescan its legacy hour');
  assert.ok(blockBytesRead <= 1024, `warm seek read ${blockBytesRead} block bytes`);
});

test('a missing bucket index is rebuilt from bounded block metadata without touching source rows', async () => {
  const dir = fixture();
  const store = createScrollbackBlockStore({ dir, maxBlockRows: 2 });
  await store.append([{ r: 0, a: 'zero' }, { r: 1, a: 'one' }]);
  await store.flush();
  fs.unlinkSync(path.join(dir, 'indexes', 'p000000000000.json'));
  const reopened = createScrollbackBlockStore({ dir, maxBlockRows: 2 });
  assert.deepStrictEqual((await reopened.read({ fromRow: 0, count: 2 })).rows.map((row) => row.r), [0, 1]);
});

test('concurrent archive flushes serialize and account queued plus active bytes until durable', async () => {
  const dir = fixture();
  const backlog = createArchiveBacklogBudget({ maxBytes: 4096 });
  const releases = [];
  const starts = [];
  const guardedFs = Object.create(fs);
  Object.defineProperty(guardedFs, 'promises', {
    configurable: true,
    value: { ...fs.promises, appendFile: async (...args) => {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      releases.push(release);
      starts.splice(0).forEach((resolve) => resolve());
      await gate;
      return fs.promises.appendFile(...args);
    } },
  });
  const waitForStart = () => releases.length > 0
    ? Promise.resolve()
    : new Promise((resolve) => starts.push(resolve));
  const store = createScrollbackArchive({ dir, fs: guardedFs, writerBacklog: backlog, flushMs: 0, now: () => 1 });
  store.append('session', [{ r: 0, t: 1, c: 80, a: 'zero' }]);
  const first = store.flush('session');
  await waitForStart();
  store.append('session', [{ r: 1, t: 1, c: 80, a: 'one' }]);
  const second = store.flush('session');
  const queued = store.report();
  assert.strictEqual(queued.pendingBytes, 0);
  assert.ok(queued.inFlightBytes > 0);
  assert.strictEqual(queued.writerBacklog.reservedBytes, queued.inFlightBytes);
  releases[0]();
  while (releases.length < 2) await new Promise((resolve) => starts.push(resolve));
  releases[1]();
  await Promise.all([first, second]);
  assert.strictEqual(store.report().writerBacklog.reservedBytes, 0);
  assert.deepStrictEqual((await store.read('session', { fromRow: 0, count: 2 })).rows.map((row) => row.r), [0, 1]);
});

test('growing plain shards migrate only appended bytes and keep the block-store cache bounded', async () => {
  const dir = fixture();
  const store = createScrollbackArchive({
    dir, flushMs: 0, now: () => 1, blockRows: 50, blockBytes: 4096, maxBlockStores: 4,
  });
  for (let r = 0; r < 25; r += 1) {
    store.append('session', [{ r, t: 1, c: 80, a: `row-${r}` }]);
    // eslint-disable-next-line no-await-in-loop -- exercise restartable incremental publication in order
    await store.flush('session');
    // eslint-disable-next-line no-await-in-loop -- every read observes the new source revision
    await store.read('session', { fromRow: r, count: 1 });
  }
  const sessionDir = path.join(dir, 'session');
  const base = Object.keys(JSON.parse(fs.readFileSync(path.join(sessionDir, 'index.json'), 'utf8')).shards)[0];
  const manifest = JSON.parse(fs.readFileSync(path.join(sessionDir, 'blocks-v1', base, 'manifest.json'), 'utf8'));
  assert.ok(manifest.blockCount <= 25, `increment shard produced ${manifest.blockCount} blocks`);
  assert.ok(store.report().blockReader.cachedStores <= 4);
  assert.deepStrictEqual((await store.read('session', { fromRow: 0, count: 25 })).rows.map((row) => row.r),
    Array.from({ length: 25 }, (_, r) => r));
});

test('retention removes disposable derived blocks with their tombstoned legacy shard', async () => {
  const dir = fixture();
  let clock = 1000;
  const store = createScrollbackArchive({ dir, flushMs: 0, shardMs: 1000, maxAgeMs: 500, now: () => clock });
  store.append('session', [{ r: 0, t: clock, c: 80, a: 'old' }]);
  await store.flush('session');
  const sessionDir = path.join(dir, 'session');
  const oldBase = Object.keys(JSON.parse(fs.readFileSync(path.join(sessionDir, 'index.json'), 'utf8')).shards).sort()[0];
  await store.read('session', { fromRow: 0, count: 1 });
  await store._pendingBlockMigration('session', oldBase);
  const derived = path.join(sessionDir, 'blocks-v1', oldBase);
  assert.strictEqual(fs.existsSync(derived), true);
  clock = 3000;
  store.append('session', [{ r: 1, t: clock, c: 80, a: 'new' }]);
  await store.flush('session');
  clock = 5000;
  await store.sweep();
  assert.strictEqual(fs.existsSync(derived), false);
});

test('migration pins its source byte ceiling and ingests a concurrent append on the next pass', async () => {
  const dir = fixture();
  const legacy = path.join(dir, 'legacy.jsonl');
  fs.writeFileSync(legacy, `${JSON.stringify({ r: 0, a: 'zero' })}\n${JSON.stringify({ r: 1, a: 'one' })}\n`);
  const guardedFs = Object.create(fs);
  let appended = false;
  guardedFs.createReadStream = (file, options) => {
    const stream = fs.createReadStream(file, options);
    if (path.resolve(String(file)) === path.resolve(legacy) && !appended) {
      stream.once('data', () => {
        appended = true;
        fs.appendFileSync(legacy, `${JSON.stringify({ r: 2, a: 'two' })}\n`);
      });
    }
    return stream;
  };
  const store = createScrollbackBlockStore({ dir: path.join(dir, 'blocks'), fs: guardedFs, maxBlockRows: 2 });
  await store.migrateLegacy({ plainPath: legacy });
  assert.deepStrictEqual((await store.read({ fromRow: 0, count: 3 })).rows.map((row) => row.r), [0, 1]);
  await store.migrateLegacy({ plainPath: legacy });
  assert.deepStrictEqual((await store.read({ fromRow: 0, count: 3 })).rows.map((row) => row.r), [0, 1, 2]);
});

test('same-size plain rewrite starts a new epoch and cannot serve removed stale rows', async () => {
  const dir = fixture();
  const legacy = path.join(dir, 'legacy.jsonl');
  const initial = `${JSON.stringify({ r: 0, a: 'zero' })}\n${JSON.stringify({ r: 1, a: 'one' })}\n`;
  fs.writeFileSync(legacy, initial);
  const store = createScrollbackBlockStore({ dir: path.join(dir, 'blocks'), maxBlockRows: 2 });
  await store.migrateLegacy({ plainPath: legacy });
  const empty = `${JSON.stringify({ r: 0, a: '' })}\n`;
  fs.writeFileSync(legacy, `${JSON.stringify({ r: 0, a: 'x'.repeat(initial.length - empty.length) })}\n`);
  assert.strictEqual(fs.statSync(legacy).size, Buffer.byteLength(initial));
  await store.migrateLegacy({ plainPath: legacy });
  const result = await store.read({ fromRow: 0, count: 2 });
  assert.deepStrictEqual(result.rows.map((row) => row.r), [0]);
  assert.deepStrictEqual(result.gaps, []);
  assert.strictEqual((await store.loadManifest()).lastRow, 0);
});

test('prefix guard rejects a short positional read instead of hashing uninitialized bytes', async () => {
  const dir = fixture();
  const legacy = path.join(dir, 'legacy.jsonl');
  fs.writeFileSync(legacy, `${JSON.stringify({ r: 0, a: 'zero' })}\n`);
  const blocks = path.join(dir, 'blocks');
  await createScrollbackBlockStore({ dir: blocks }).migrateLegacy({ plainPath: legacy });
  fs.appendFileSync(legacy, `${JSON.stringify({ r: 1, a: 'one' })}\n`);
  const guardedFs = Object.create(fs);
  Object.defineProperty(guardedFs, 'promises', { configurable: true, value: {
    ...fs.promises,
    open: async (file, flags, mode) => {
      const handle = await fs.promises.open(file, flags, mode);
      if (path.resolve(String(file)) !== path.resolve(legacy) || flags !== 'r') return handle;
      return { stat: () => handle.stat(), read: async () => ({ bytesRead: 0 }), close: () => handle.close() };
    },
  } });
  const reopened = createScrollbackBlockStore({ dir: blocks, fs: guardedFs });
  await assert.rejects(reopened.migrateLegacy({ plainPath: legacy }),
    (error) => error?.code === 'CTM_ARCHIVE_SOURCE_GUARD_SHORT_READ');
});

test('block read pins an opened descriptor before a path replacement', async () => {
  const dir = fixture();
  const writer = createScrollbackBlockStore({ dir });
  await writer.append([{ r: 0, t: 1, c: 80, a: 'original' }]);
  await writer.flush();
  const target = path.join(dir, 'block-00000000.rows.jsonl');
  const replacement = path.join(dir, 'replacement');
  fs.writeFileSync(replacement, 'x'.repeat(2 * 1024 * 1024));
  let opened = false;
  const guardedFs = Object.create(fs);
  Object.defineProperty(guardedFs, 'promises', { configurable: true, value: {
    ...fs.promises,
    open: async (file, flags, mode) => {
      const handle = await fs.promises.open(file, flags, mode);
      if (path.resolve(String(file)) === path.resolve(target) && flags === 'r') {
        opened = true;
        await fs.promises.rename(replacement, target);
      }
      return handle;
    },
  } });
  const result = await createScrollbackBlockStore({ dir, fs: guardedFs }).read({ fromRow: 0, count: 1 });
  assert.strictEqual(opened, true, 'reader must open the block rather than use path-based readFile');
  assert.deepStrictEqual(result.rows.map((row) => row.a), ['original']);
});

test('block read rejects a short descriptor read before parsing or checksum claims', async () => {
  const dir = fixture();
  const writer = createScrollbackBlockStore({ dir });
  await writer.append([{ r: 0, t: 1, c: 80, a: 'original' }]);
  await writer.flush();
  const target = path.join(dir, 'block-00000000.rows.jsonl');
  const guardedFs = Object.create(fs);
  Object.defineProperty(guardedFs, 'promises', { configurable: true, value: {
    ...fs.promises,
    open: async (file, flags, mode) => {
      const handle = await fs.promises.open(file, flags, mode);
      if (path.resolve(String(file)) !== path.resolve(target) || flags !== 'r') return handle;
      let reads = 0;
      return {
        stat: () => handle.stat(),
        read: async (buffer, offset, length, position) => {
          reads += 1;
          if (reads > 1) return { bytesRead: 0, buffer };
          return handle.read(buffer, offset, Math.min(1, length), position);
        },
        close: () => handle.close(),
      };
    },
  } });
  await assert.rejects(createScrollbackBlockStore({ dir, fs: guardedFs }).read({ fromRow: 0, count: 1 }),
    (error) => error?.code === 'CTM_ARCHIVE_BLOCK_INTEGRITY');
});

test('repeated rewrite epochs compact bucket indexes and derived block files', async () => {
  const dir = fixture();
  const legacy = path.join(dir, 'legacy.jsonl');
  const blocks = path.join(dir, 'blocks');
  const store = createScrollbackBlockStore({ dir: blocks, maxBlockRows: 2 });
  for (let revision = 0; revision < 12; revision += 1) {
    fs.writeFileSync(legacy, `${JSON.stringify({ r: 0, a: String(revision).padStart(2, '0') })}\n`);
    // eslint-disable-next-line no-await-in-loop -- exercise repeated complete rewrite epochs
    await store.migrateLegacy({ plainPath: legacy });
  }
  const index = JSON.parse(fs.readFileSync(path.join(blocks, 'indexes', 'p000000000000.json'), 'utf8'));
  assert.strictEqual(index.blocks.length, 1);
  assert.strictEqual(fs.readdirSync(blocks).filter((name) => name.endsWith('.rows.jsonl')).length, 1);
  assert.strictEqual(fs.readdirSync(blocks).filter((name) => name.endsWith('.meta.json')).length, 1);
});

test('cached migration self-heals interrupted superseded epoch cleanup', async () => {
  const dir = fixture();
  const legacy = path.join(dir, 'legacy.jsonl');
  const blocks = path.join(dir, 'blocks');
  fs.writeFileSync(legacy, `${JSON.stringify({ r: 0, a: 'aa' })}\n`);
  await createScrollbackBlockStore({ dir: blocks }).migrateLegacy({ plainPath: legacy });
  fs.writeFileSync(legacy, `${JSON.stringify({ r: 0, a: 'bb' })}\n`);
  let failed = false;
  const failingFs = Object.create(fs);
  Object.defineProperty(failingFs, 'promises', { configurable: true, value: {
    ...fs.promises,
    unlink: async (file) => {
      if (!failed && String(file).endsWith('.rows.jsonl')) {
        failed = true;
        const error = new Error('simulated cleanup crash');
        error.code = 'EIO';
        throw error;
      }
      return fs.promises.unlink(file);
    },
  } });
  await assert.rejects(createScrollbackBlockStore({ dir: blocks, fs: failingFs }).migrateLegacy({ plainPath: legacy }), /cleanup crash/);
  const reopened = createScrollbackBlockStore({ dir: blocks });
  const result = await reopened.migrateLegacy({ plainPath: legacy });
  assert.strictEqual(result.cached, true);
  assert.strictEqual(fs.readdirSync(blocks).filter((name) => name.endsWith('.rows.jsonl')).length, 1);
  assert.deepStrictEqual((await reopened.read({ fromRow: 0, count: 1 })).rows.map((row) => row.a), ['bb']);
});

test('stale cached cleanup rechecks active epoch after acquiring the writer lock', async () => {
  const dir = fixture();
  const legacy = path.join(dir, 'legacy.jsonl');
  const blocks = path.join(dir, 'blocks');
  fs.writeFileSync(legacy, `${JSON.stringify({ r: 0, a: 'old' })}\n`);
  await createScrollbackBlockStore({ dir: blocks }).migrateLegacy({ plainPath: legacy });
  const manifestPath = path.join(blocks, 'manifest.json');
  const indexPath = path.join(blocks, 'indexes', 'p000000000000.json');
  const oldRoot = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const oldEntry = index.blocks[0];
  const newerEntry = { ...oldEntry, sequence: 1, migration: { ...oldEntry.migration, epoch: 'newer-epoch' } };
  fs.copyFileSync(path.join(blocks, 'block-00000000.rows.jsonl'), path.join(blocks, 'block-00000001.rows.jsonl'));
  fs.writeFileSync(path.join(blocks, 'block-00000001.meta.json'), JSON.stringify({
    version: 2, bucket: 0, entry: newerEntry,
  }));
  fs.writeFileSync(indexPath, JSON.stringify({ ...index, blocks: [oldEntry, newerEntry] }));
  fs.writeFileSync(manifestPath, JSON.stringify({ ...oldRoot, cleanupPending: true }));

  let switched = false;
  const racingFs = Object.create(fs);
  Object.defineProperty(racingFs, 'promises', { configurable: true, value: {
    ...fs.promises,
    open: async (file, flags, mode) => {
      if (!switched && String(file).endsWith('.writer.lock') && flags === 'wx') {
        switched = true;
        await fs.promises.writeFile(manifestPath, JSON.stringify({
          ...oldRoot, activeEpoch: 'newer-epoch', cleanupPending: true,
        }));
      }
      return fs.promises.open(file, flags, mode);
    },
  } });
  const result = await createScrollbackBlockStore({ dir: blocks, fs: racingFs }).migrateLegacy({ plainPath: legacy });
  assert.strictEqual(result.cached, true);
  assert.strictEqual(fs.existsSync(path.join(blocks, 'block-00000001.rows.jsonl')), true,
    'stale cleanup must not delete the newer active epoch');
  assert.strictEqual(JSON.parse(fs.readFileSync(indexPath, 'utf8')).blocks.length, 2,
    'new active publication owns cleanup of its predecessor');
});
