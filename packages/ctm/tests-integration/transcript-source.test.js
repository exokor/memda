'use strict';

// The one transcript resolver: plain / archived /
// trashed / missing states, logical sizes, range reads across frames, the bounded frame cache, and the
// Codex `.jsonl.zst` sibling (which replaced lib/codex-zst.js).

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const Database = require('better-sqlite3');

const codec = require('../lib/transcript-archive-codec');
const source = require('../lib/transcript-source');
const { SESSION_DURABILITY_DDL } = require('../lib/migrations/v33-session-durability');
// A cache hit re-stamps the frame's mtime at most once per interval, so the
// injected clocks below must clear that interval wherever a read is expected to touch its frame.
const { TOUCH_MIN_INTERVAL_MS } = require('../lib/transcript-frame-cache');

const MIB = 1 << 20;
let tmp;
let db;
let cacheDir;

before(async () => {
  tmp = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'transcript-source-')));
  cacheDir = path.join(tmp, 'cache');
  db = new Database(':memory:');
  db.exec(SESSION_DURABILITY_DDL);
});
after(async () => {
  db.close();
  await fs.promises.rm(tmp, { recursive: true, force: true });
});

function bytes(n, seed) {
  const b = Buffer.alloc(n);
  let a = seed >>> 0;
  for (let i = 0; i < n; i++) {
    a = (Math.imul(a, 1664525) + 1013904223) >>> 0;
    b[i] = (a >>> 24) % 26 + 97;
  }
  return b;
}

// Lines of `lineBytes` (including the newline) so a 1 MiB frame target cuts at exactly 1 MiB multiples.
function linedSource(totalBytes, lineBytes, seed) {
  const body = bytes(totalBytes, seed);
  for (let i = lineBytes - 1; i < totalBytes; i += lineBytes) body[i] = 0x0a;
  return body;
}

function insertRow(row) {
  const full = {
    provider: 'claude', member_kind: 'main', unit_id: 'unit-1', ctm_session_id: '', state: 'archived', size_bytes: 0, sha256: '',
    source_mtime_ms: 1234, source_dev: '', source_ino: '', pin_path: '', archive_path: '', archive_bytes: 0, archive_sha256: '',
    frames_json: '[]', trash_path: '', last_verified_at_ms: 0, state_changed_at_ms: 1, last_error: '', ...row,
  };
  const cols = Object.keys(full);
  db.prepare(`INSERT INTO source_archive_manifest (${cols.join(',')}) VALUES (${cols.map((c) => `@${c}`).join(',')})`).run(full);
}

async function archive(name, content) {
  const src = path.join(tmp, `${name}.src`);
  const arc = path.join(tmp, `${name}.zst`);
  await fs.promises.writeFile(src, content);
  const res = await codec.compressToFrames(src, arc, content.length, undefined, { frameInputBytes: MIB });
  await fs.promises.rm(src);
  return { arc, res };
}

test('plain file: state plain, logical stat, range and stream reads', async () => {
  const p = path.join(tmp, 'plain.jsonl');
  const content = bytes(5000, 1);
  await fs.promises.writeFile(p, content);
  const r = await source.resolveTranscriptSource(p);
  assert.equal(r.state, 'plain');
  assert.equal(r.plainPath, p);
  assert.equal(r.size, 5000);
  assert.deepEqual(await source.statTranscript(p), { exists: true, state: 'plain', size: 5000, mtimeMs: r.mtimeMs, birthtimeMs: r.birthtimeMs, dev: r.dev, ino: r.ino });
  assert.ok((await source.readTranscriptRange(p, 10, 20)).equals(content.subarray(10, 20)));
  const chunks = [];
  for await (const c of source.createTranscriptReadStream(p, { start: 100, end: 199 })) chunks.push(c);
  assert.ok(Buffer.concat(chunks).equals(content.subarray(100, 200)));
});

test('missing path: state missing, stat exists:false, reads throw ENOENT', async () => {
  const p = path.join(tmp, 'nope.jsonl');
  const r = await source.resolveTranscriptSource(p, { db });
  assert.equal(r.state, 'missing');
  assert.equal((await source.statTranscript(p, { db })).exists, false);
  await assert.rejects(source.readTranscriptRange(p, 0, 1, { db }), { code: 'ENOENT' });
  await assert.rejects(async () => { for await (const c of source.createTranscriptReadStream(p, { db })) void c; }, { code: 'ENOENT' });
});

test('archived via manifest: logical size, ranges inside / across / at the end of frames, streams, sync twins', async () => {
  const content = linedSource(3 * MIB + 1000, 512 * 1024, 3);
  const { arc, res } = await archive('three', content);
  assert.equal(res.frames.length, 4); // 1 MiB x3 + the 1000-byte tail
  const logical = path.join(tmp, 'projects', 'three.jsonl'); // the original is gone
  insertRow({
    source_path: logical, state: 'original_trashed', size_bytes: content.length, sha256: res.sha256, archive_path: arc,
    archive_bytes: res.archiveBytes, archive_sha256: res.archiveSha256, frames_json: JSON.stringify(res.frames),
  });
  const opts = { db, cacheDir };

  const r = await source.resolveTranscriptSource(logical, opts);
  assert.equal(r.state, 'archived');
  assert.equal(r.size, content.length, 'logical size, never the archive size');
  assert.equal(r.sha256, res.sha256);
  assert.deepEqual(r.archive.frames, res.frames);
  const st = await source.statTranscript(logical, opts);
  assert.equal(st.exists, true);
  assert.equal(st.state, 'archived');
  assert.equal(st.size, content.length);
  assert.notEqual(st.size, res.archiveBytes);

  const cases = [
    [100, 4000], // inside frame 0
    [MIB - 50, MIB + 50], // across the 0|1 boundary
    [MIB - 10, 3 * MIB + 10], // across three frames
    [content.length - 500, content.length], // the end of the file
    [content.length - 5, content.length + 500], // past the end is clamped
  ];
  for (const [a, b] of cases) {
    const want = content.subarray(a, Math.min(b, content.length));
    assert.ok((await source.readTranscriptRange(logical, a, b, opts)).equals(want), `async range ${a}..${b}`);
    assert.ok(source.readTranscriptRangeSync(logical, a, b, opts).equals(want), `sync range ${a}..${b}`);
  }
  for (const [a, endIncl] of [[0, 99], [MIB - 20, MIB + 19], [2 * MIB + 5, content.length - 1]]) {
    const chunks = [];
    for await (const c of source.createTranscriptReadStream(logical, { ...opts, start: a, end: endIncl })) chunks.push(c);
    assert.ok(Buffer.concat(chunks).equals(content.subarray(a, endIncl + 1)), `stream ${a}..${endIncl}`);
  }
  const whole = [];
  for await (const c of source.createTranscriptReadStream(logical, { ...opts, highWaterMark: 64 * 1024 })) whole.push(c);
  assert.ok(Buffer.concat(whole).equals(content), 'whole-file stream');

  assert.equal(source.statTranscriptSync(logical, opts).size, content.length);
  assert.ok(source.readTranscriptBufferSync(logical, opts).equals(content), 'the sync twin assembles a multi-frame archive');
  await assert.rejects(source.readTranscriptRange(logical, 0, 64 * MIB + 1, opts), { code: 'RANGE_TOO_LARGE' });
  assert.equal((await source.readTranscriptRange(logical, 5, 5, opts)).length, 0);

  // A plain file appearing again wins over the manifest (restore in progress / re-materialized).
  await fs.promises.mkdir(path.dirname(logical), { recursive: true });
  await fs.promises.writeFile(logical, 'plain wins');
  assert.equal((await source.resolveTranscriptSource(logical, opts)).state, 'plain');
  await fs.promises.rm(logical);
});

test('trashed resolves to the trash copy; unknown and legacy states (planned, pinned, survivor, lost) stay missing', async () => {
  const pin = path.join(tmp, 'pin.bin');
  const trash = path.join(tmp, 'trash.bin');
  await fs.promises.writeFile(pin, 'pinned-bytes');
  await fs.promises.writeFile(trash, 'trashed-bytes!');
  insertRow({ source_path: path.join(tmp, 'sv.jsonl'), state: 'survivor', pin_path: pin, size_bytes: 12 }); // written by an earlier version: not served any more
  insertRow({ source_path: path.join(tmp, 'tr.jsonl'), state: 'original_trashed', trash_path: trash, size_bytes: 14 });
  insertRow({ source_path: path.join(tmp, 'pl.jsonl'), state: 'planned' });
  for (const state of ['survivor', 'pinned', 'lost']) {
    insertRow({ source_path: path.join(tmp, `legacy-${state}.jsonl`), state, pin_path: pin, size_bytes: 12 });
    assert.equal((await source.resolveTranscriptSource(path.join(tmp, `legacy-${state}.jsonl`), { db })).state, 'missing', state);
  }
  assert.equal((await source.resolveTranscriptSource(path.join(tmp, 'sv.jsonl'), { db })).state, 'missing');
  const tr = await source.resolveTranscriptSource(path.join(tmp, 'tr.jsonl'), { db });
  assert.equal(tr.state, 'trashed');
  assert.equal(tr.plainPath, trash);
  assert.equal((await source.resolveTranscriptSource(path.join(tmp, 'pl.jsonl'), { db })).state, 'missing');
});

test('listTranscriptMembers returns every manifest member of a unit', async () => {
  insertRow({ source_path: path.join(tmp, 'm1.jsonl'), unit_id: 'unit-members', member_kind: 'main', state: 'hot', size_bytes: 10 });
  insertRow({ source_path: path.join(tmp, 'm1.jsonl.bak'), unit_id: 'unit-members', member_kind: 'bak', state: 'archived', size_bytes: 20 });
  const members = await source.listTranscriptMembers('unit-members', { db });
  assert.deepEqual(members.map((m) => [path.basename(m.sourcePath), m.memberKind, m.state, m.size]), [
    ['m1.jsonl', 'main', 'hot', 10],
    ['m1.jsonl.bak', 'bak', 'archived', 20],
  ]);
  assert.deepEqual(await source.listTranscriptMembers('nobody', { db }), []);
  assert.deepEqual(await source.listTranscriptMembers('unit-members', {}), []);
});

test('Codex .zst sibling: listed under its .jsonl name with the ORIGINAL size (content-size header), readable', async () => {
  const content = Buffer.from('{"a":1}\n{"b":22}\n{"c":333}\n');
  const dir = path.join(tmp, 'codex');
  await fs.promises.mkdir(dir, { recursive: true });
  const logical = path.join(dir, 'rollout-x.jsonl');
  await fs.promises.writeFile(`${logical}.zst`, zlib.zstdCompressSync(content));
  const opts = { cacheDir };
  for (const asked of [logical, `${logical}.zst`]) {
    const st = await source.statTranscript(asked, opts);
    assert.deepEqual([st.exists, st.state, st.size], [true, 'archived', content.length], asked);
  }
  assert.ok((await source.readTranscriptRange(logical, 8, 16, opts)).equals(content.subarray(8, 16)));
  assert.ok(source.readTranscriptBufferSync(logical, opts).equals(content));
  assert.equal(source.statTranscriptSync(logical, opts).size, content.length);
  // A live .jsonl next to the .zst wins (Codex re-materialized it on resume).
  await fs.promises.writeFile(logical, 'live');
  assert.equal((await source.statTranscript(logical, opts)).state, 'plain');
  await fs.promises.rm(logical);
});

test('Codex .zst sibling without a content-size header is decoded once to learn its length', async () => {
  const content = Buffer.from('x'.repeat(100000) + '\n');
  const logical = path.join(tmp, 'codex', 'rollout-nosize.jsonl');
  const compressed = await new Promise((resolve, reject) => {
    const chunks = [];
    const z = zlib.createZstdCompress();
    z.on('data', (c) => chunks.push(c));
    z.on('end', () => resolve(Buffer.concat(chunks)));
    z.on('error', reject);
    z.end(content); // streaming compressor: no pledged size, so no Frame_Content_Size
  });
  assert.equal(source.zstdContentSize(compressed), null, 'fixture really lacks a content size');
  await fs.promises.writeFile(`${logical}.zst`, compressed);
  const opts = { cacheDir };
  assert.equal((await source.statTranscript(logical, opts)).size, content.length);
  assert.ok((await source.readTranscriptRange(logical, 99990, content.length, opts)).equals(content.subarray(99990)));
});

test('zstdContentSize parses the frame header', () => {
  assert.equal(source.zstdContentSize(zlib.zstdCompressSync(Buffer.alloc(300))), 300);
  assert.equal(source.zstdContentSize(zlib.zstdCompressSync(Buffer.alloc(70000))), 70000);
  assert.equal(source.zstdContentSize(Buffer.from('not zstd at all')), null);
});

test('frame cache is bounded: the least recently touched frame file is evicted (touch-on-hit LRU)', async () => {
  const content = linedSource(4 * MIB, 512 * 1024, 11);
  const { arc, res } = await archive('lru', content);
  assert.equal(res.frames.length, 4);
  const logical = path.join(tmp, 'lru.jsonl');
  insertRow({
    source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc,
    frames_json: JSON.stringify(res.frames),
  });
  let clock = Date.now() - 100000;
  // Each read must advance the injected clock by more than the touch interval, or the hit's mtime
  // refresh is throttled away and the LRU order this test pins is never established.
  const opts = { db, cacheDir: path.join(tmp, 'lru-cache'), cacheMaxBytes: 3 * MIB, now: () => (clock += 2 * TOUCH_MIN_INTERVAL_MS) };
  const frameFile = (i) => path.join(opts.cacheDir, require('node:crypto').createHash('sha256').update(arc).digest('hex'), `${i}.bin`);
  const exists = (i) => fs.existsSync(frameFile(i));
  for (const i of [0, 1, 2]) await source.readTranscriptRange(logical, i * MIB, i * MIB + 10, opts);
  assert.deepEqual([0, 1, 2].map(exists), [true, true, true], 'three 1 MiB frames fit under the 3 MiB cap');
  await source.readTranscriptRange(logical, 5, 15, opts); // hit on frame 0 refreshes its mtime
  await source.readTranscriptRange(logical, 3 * MIB, 3 * MIB + 10, opts); // frame 3 forces an eviction
  assert.deepEqual([0, 1, 2, 3].map(exists), [true, false, true, true], 'frame 1 was the least recently touched');
});

test('statTranscript reports the ORIGINAL size of an archived Codex rollout and of a manifest-archived Claude file', async () => {
  const codex = Buffer.from('{"x":1}\n'.repeat(500));
  const rollout = path.join(tmp, 'codex-size', 'rollout-size.jsonl');
  await fs.promises.mkdir(path.dirname(rollout), { recursive: true });
  await fs.promises.writeFile(`${rollout}.zst`, zlib.zstdCompressSync(codex));
  const zstBytes = fs.statSync(`${rollout}.zst`).size;
  const st = await source.statTranscript(rollout, { cacheDir });
  assert.equal(st.size, codex.length);
  assert.notEqual(st.size, zstBytes);

  const claude = linedSource(2 * MIB, 256 * 1024, 41);
  const { arc, res } = await archive('claude-size', claude);
  const logical = path.join(tmp, 'claude-size', 'abc.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: claude.length, sha256: res.sha256, archive_path: arc, archive_bytes: res.archiveBytes, frames_json: JSON.stringify(res.frames) });
  const cs = await source.statTranscript(logical, { db, cacheDir });
  assert.equal(cs.size, claude.length);
  assert.notEqual(cs.size, res.archiveBytes);
});

test('statTranscriptOrThrow(+Sync): fs.Stats-shaped for a present file, ENOENT for a missing one', async () => {
  const p = path.join(tmp, 'orthrow.jsonl');
  await fs.promises.writeFile(p, 'hello');
  const st = await source.statTranscriptOrThrow(p);
  assert.equal(st.size, 5);
  assert.equal(st.isFile(), true);
  assert.ok(st.mtime instanceof Date);
  assert.equal(source.statTranscriptOrThrowSync(p).size, 5);
  await assert.rejects(source.statTranscriptOrThrow(path.join(tmp, 'absent.jsonl')), { code: 'ENOENT' });
  assert.throws(() => source.statTranscriptOrThrowSync(path.join(tmp, 'absent.jsonl')), { code: 'ENOENT' });
});

test('default manifest source: callers without a db handle still see archives; a db without the table falls back to it', async () => {
  const content = linedSource(MIB + 100, 1024, 5);
  const { arc, res } = await archive('default-src', content);
  const logical = path.join(tmp, 'projects', 'default-src.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });
  try {
    assert.equal((await source.statTranscript(logical, { cacheDir })).exists, false, 'no default registered: a plain-file view');
    source.setDefaultManifestSource({ db: () => db });
    assert.equal((await source.statTranscript(logical, { cacheDir })).size, content.length);
    assert.equal(source.statTranscriptSync(logical, { cacheDir }).state, 'archived');
    const bare = new Database(':memory:'); // has no manifest table: must not hide the default
    try {
      assert.equal((await source.statTranscript(logical, { db: bare, cacheDir })).exists, true);
    } finally { bare.close(); }
    source.setDefaultManifestSource({ db: () => { throw new Error('db not open'); } });
    assert.equal((await source.statTranscript(logical, { cacheDir })).exists, false, 'a handle that throws is a plain-file view, not a crash');
  } finally {
    source.setDefaultManifestSource({});
  }
});

test('listTranscriptMembersInDir lists archived and trashed files of one directory only', () => {
  const dir = path.join(tmp, 'dirlist', 'sub');
  insertRow({ source_path: path.join(dir, 'a.jsonl'), state: 'archived', size_bytes: 1 });
  insertRow({ source_path: path.join(dir, 'b.jsonl'), state: 'original_trashed', size_bytes: 2 });
  insertRow({ source_path: path.join(dir, 'f.jsonl'), state: 'survivor', size_bytes: 6 });
  insertRow({ source_path: path.join(dir, 'c.jsonl'), state: 'planned', size_bytes: 3 });
  insertRow({ source_path: path.join(dir, 'deeper', 'd.jsonl'), state: 'archived', size_bytes: 4 });
  insertRow({ source_path: path.join(tmp, 'dirlist', 'subx', 'e.jsonl'), state: 'archived', size_bytes: 5 });
  const names = source.listTranscriptMembersInDir(dir, { db }).map((m) => m.name).sort();
  assert.deepEqual(names, ['a.jsonl', 'b.jsonl']);
  assert.deepEqual(source.listTranscriptMembersInDir(dir, {}), []);
});

test('identity fence: inode for a plain file, sha256:size for an archive with a recorded hash', async () => {
  const p = path.join(tmp, 'fence.jsonl');
  await fs.promises.writeFile(p, 'fence-bytes');
  const plain = await source.identityFenceFor(p);
  assert.equal(plain.kind, 'inode');
  assert.match(plain.value, /^\d+:\d+$/);
  assert.equal(await source.identityFenceFor(path.join(tmp, 'fence-none.jsonl')), null);

  const content = linedSource(MIB + 10, 1024, 6);
  const { arc, res } = await archive('fence-arc', content);
  const logical = path.join(tmp, 'projects', 'fence-arc.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });
  const fence = await source.identityFenceFor(logical, { db, cacheDir });
  assert.deepEqual(fence, { kind: 'content', value: `${res.sha256}:${content.length}` });
  // The stat view carries the same fence in dev/ino, so every stored (dev, ino) pair keeps working.
  const view = await source.statTranscript(logical, { db, cacheDir });
  assert.deepEqual([view.dev, view.ino], ['content', fence.value]);

  const sibling = path.join(tmp, 'codex', 'rollout-fence.jsonl');
  await fs.promises.mkdir(path.dirname(sibling), { recursive: true });
  await fs.promises.writeFile(`${sibling}.zst`, zlib.zstdCompressSync(Buffer.from('{"a":1}\n')));
  assert.equal((await source.identityFenceFor(sibling, { cacheDir })).kind, 'inode', 'a .zst sibling has no recorded hash: its own inode is stable');
});

test('requirePlainForWrite: plain and missing pass, archived / trashed are refused with restore_first', async () => {
  const p = path.join(tmp, 'rw.jsonl');
  await fs.promises.writeFile(p, 'x');
  assert.equal((await source.requirePlainForWrite(p, { db })).state, 'plain');
  assert.equal((await source.requirePlainForWrite(path.join(tmp, 'rw-none.jsonl'), { db })).state, 'missing');
  const trash = path.join(tmp, 'rw-trash.bin');
  await fs.promises.writeFile(trash, 'trashed');
  insertRow({ source_path: path.join(tmp, 'rw-tr.jsonl'), state: 'original_trashed', trash_path: trash, size_bytes: 7 });
  await assert.rejects(source.requirePlainForWrite(path.join(tmp, 'rw-tr.jsonl'), { db }), { code: 'restore_first' });
  const content = linedSource(MIB, 1024, 7);
  const { arc, res } = await archive('rw-arc', content);
  insertRow({ source_path: path.join(tmp, 'rw-arc.jsonl'), state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });
  await assert.rejects(source.requirePlainForWrite(path.join(tmp, 'rw-arc.jsonl'), { db, cacheDir }), { code: 'restore_first' });
});

test('head / tail / whole / span / chunk / positional readers agree across a multi-frame archive and a plain copy', async () => {
  const content = linedSource(3 * MIB + 777, 4096, 8);
  const { arc, res } = await archive('readers', content);
  const logical = path.join(tmp, 'projects', 'readers.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });
  const opts = { db, cacheDir };
  assert.ok((await source.readTranscriptHead(logical, 100, opts)).equals(content.subarray(0, 100)));
  const tail = await source.readTranscriptTail(logical, 300, opts);
  assert.equal(tail.size, content.length);
  assert.equal(tail.start, content.length - 300);
  assert.ok(tail.buffer.equals(content.subarray(content.length - 300)));
  assert.ok((await source.readTranscriptBuffer(logical, opts)).equals(content));
  assert.equal((await source.readTranscriptText(logical, opts)).length, content.toString('utf8').length);
  await assert.rejects(source.readTranscriptBuffer(logical, { ...opts, maxBytes: 1000 }), { code: 'RANGE_TOO_LARGE' });
  assert.ok(source.readTranscriptBufferSync(logical, opts).equals(content));
  assert.ok(source.readTranscriptSpanSync(logical, MIB - 5, 2 * MIB + 5, opts).equals(content.subarray(MIB - 5, 2 * MIB + 5)));
  const pieces = [...source.readTranscriptChunksSync(logical, 700 * 1024, opts)];
  assert.ok(Buffer.concat(pieces).equals(content));
  assert.ok(pieces.every((c, i) => i === pieces.length - 1 || c.length === 700 * 1024));
  assert.ok(Buffer.concat([...source.readTranscriptChunksSync(logical, 1 << 20, { ...opts, from: 2 * MIB })]).equals(content.subarray(2 * MIB)));
  const reader = source.openTranscriptReaderSync(logical, opts);
  assert.equal(reader.size, content.length);
  const buf = Buffer.alloc(64);
  assert.equal(reader.readSync(buf, 0, 64, MIB - 32), 64);
  assert.ok(buf.equals(content.subarray(MIB - 32, MIB + 32)));
  assert.equal(reader.readSync(buf, 0, 64, content.length - 10), 10, 'a short read at the end');
  assert.throws(() => source.openTranscriptReaderSync(path.join(tmp, 'readers-none.jsonl'), opts), { code: 'ENOENT' });
  assert.throws(() => [...source.readTranscriptChunksSync(path.join(tmp, 'readers-none.jsonl'), 10, opts)], { code: 'ENOENT' });
});

test('frame cache: eight readers of one cold 2 MiB sibling share one population', async () => {
  const { Readable } = require('node:stream');
  const content = bytes(2 * MIB, 61);
  const logical = path.join(tmp, 'same-frame.jsonl');
  await fs.promises.writeFile(`${logical}.zst`, zlib.zstdCompressSync(content));
  const root = path.join(tmp, 'same-frame-cache');
  const src = await source.resolveTranscriptSource(logical, { cacheDir: root, learnSiblingLength: false });
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let created = 0;
  const decoderFactory = () => {
    created += 1;
    entered();
    return Readable.from((async function* () { await gate; yield content; })(), { objectMode: false });
  };
  const relativeRoot = path.relative(process.cwd(), root);
  const reads = Array.from({ length: 8 }, (_, i) => source.readTranscriptRange(logical, 0, 16, {
    source: src, cacheDir: i % 2 === 0 ? root : relativeRoot, decoderFactory,
  }));
  try {
    await started;
    release();
    const results = await Promise.all(reads);
    results.forEach((got) => assert.ok(got.equals(content.subarray(0, 16))));
    assert.equal(created, 1, 'one cold frame has one shared population, including queued readers');
  } finally {
    release();
    await Promise.allSettled(reads);
  }
});

test('decoder pool: eight concurrent reads over eight cold frames never hold more than two decoders', async () => {
  const content = linedSource(8 * MIB, 64 * 1024, 9);
  const { arc, res } = await archive('pool', content);
  assert.equal(res.frames.length, 8);
  const logical = path.join(tmp, 'projects', 'pool.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });
  let alive = 0;
  let maxAlive = 0;
  let created = 0;
  const decoderFactory = (archivePath, frame) => {
    const z = codec.decodeFrame(archivePath, frame);
    created += 1;
    alive += 1;
    maxAlive = Math.max(maxAlive, alive);
    z.once('close', () => { alive -= 1; }); // counted UNTIL the real 'close' event, never on destroy()
    return z;
  };
  const opts = { db, cacheDir: path.join(tmp, 'pool-cache'), decoderFactory };
  const reads = await Promise.all(Array.from({ length: 8 }, (_, i) => source.readTranscriptRange(logical, i * MIB + 100, i * MIB + 200, opts)));
  reads.forEach((got, i) => assert.ok(got.equals(content.subarray(i * MIB + 100, i * MIB + 200)), `frame ${i}`));
  assert.equal(created, 8, 'every cold frame was decoded');
  assert.ok(maxAlive <= 2, `at most two decoders alive at once, saw ${maxAlive}`);
  assert.ok(maxAlive >= 1);
  assert.equal(alive, 0, 'every decoder was destroyed');
});

// ---------------------------------------------------------------------------------------------
// readTranscriptPrefix -- a bounded async prefix that
// never creates a frame cache .bin or temp file. Existing readTranscriptHead delegates
// readTranscriptRange, whose cold-cache path fully decompresses AND writes a frame before returning
// a few bytes; a prefix caller must not pay that or trigger exact-length discovery.

// ANY cache artifact counts -- a published `<i>.bin` or an in-flight `<i>.bin.tmp-*` temp file.
// A prefix read must create neither.
function anyCacheFiles(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(root);
  return out;
}

test('RED-FIRST: readTranscriptHead over a cold archive creates full frame cache files; readTranscriptPrefix creates none', async () => {
  const content = linedSource(2 * MIB + 321, 4096, 21);
  const { arc, res } = await archive('prefix-nocache', content);
  assert.ok(res.frames.length >= 2, 'fixture spans several frames');
  const logical = path.join(tmp, 'projects', 'prefix-nocache.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });

  const headCache = path.join(tmp, 'prefix-head-cache');
  await source.readTranscriptHead(logical, 64, { db, cacheDir: headCache });
  assert.ok(anyCacheFiles(headCache).length > 0, 'the old head path fully populates the frame cache');

  const prefixCache = path.join(tmp, 'prefix-new-cache');
  const got = await source.readTranscriptPrefix(logical, 64, { db, cacheDir: prefixCache });
  assert.ok(got.equals(content.subarray(0, 64)), 'prefix bytes are exact');
  assert.deepEqual(anyCacheFiles(prefixCache), [], 'readTranscriptPrefix writes no cache/temp files');
});

test('readTranscriptPrefix: zero maxBytes returns empty without IO; missing is ENOENT; invalid bounds are RANGE_*', async () => {
  const missing = path.join(tmp, 'prefix-missing.jsonl');
  assert.equal((await source.readTranscriptPrefix(missing, 0, { db })).length, 0, 'maxBytes 0 short-circuits before IO');
  await assert.rejects(source.readTranscriptPrefix(missing, 16, { db }), { code: 'ENOENT' });
  const p = path.join(tmp, 'prefix-bounds.jsonl');
  await fs.promises.writeFile(p, 'hello world');
  await assert.rejects(source.readTranscriptPrefix(p, -1), { code: 'RANGE_INVALID' });
  await assert.rejects(source.readTranscriptPrefix(p, 1.5), { code: 'RANGE_INVALID' });
  await assert.rejects(source.readTranscriptPrefix(p, 64 * MIB + 1), { code: 'RANGE_TOO_LARGE' });
  assert.equal((await source.readTranscriptPrefix(p, 5)).toString('utf8'), 'hello');
});

test('readTranscriptPrefix: plain / manifest multi-frame / known-size sibling / headerless sibling agree with the logical bytes', async () => {
  const content = linedSource(2 * MIB + 999, 4096, 22);
  const want = content.subarray(0, 2 * MIB + 999);
  // plain
  const plain = path.join(tmp, 'prefix-plain.jsonl');
  await fs.promises.writeFile(plain, content);
  assert.ok((await source.readTranscriptPrefix(plain, MIB + 7)).equals(content.subarray(0, MIB + 7)), 'plain bounded read');
  assert.ok((await source.readTranscriptPrefix(plain, 10 * MIB)).equals(content), 'plain clamps to the file size');

  // manifest multi-frame
  const { arc, res } = await archive('prefix-multi', content);
  const logical = path.join(tmp, 'projects', 'prefix-multi.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });
  assert.ok((await source.readTranscriptPrefix(logical, MIB + 7, { db, cacheDir: path.join(tmp, 'pm-cache') })).equals(content.subarray(0, MIB + 7)), 'multi-frame prefix');

  // known-size sibling
  const dir = path.join(tmp, 'prefix-codex');
  await fs.promises.mkdir(dir, { recursive: true });
  const sib = path.join(dir, 'rollout-known.jsonl');
  await fs.promises.writeFile(`${sib}.zst`, zlib.zstdCompressSync(content));
  assert.ok((await source.readTranscriptPrefix(sib, MIB + 7, { cacheDir: path.join(tmp, 'ps-cache') })).equals(content.subarray(0, MIB + 7)), 'known-size sibling prefix');

  // headerless sibling: no content-size field; prefix must still work without exact-size discovery
  const hdir = path.join(tmp, 'prefix-codex-nosize');
  await fs.promises.mkdir(hdir, { recursive: true });
  const hsib = path.join(hdir, 'rollout-nosize.jsonl');
  const compressed = await new Promise((resolve, reject) => {
    const chunks = [];
    const z = zlib.createZstdCompress();
    z.on('data', (c) => chunks.push(c));
    z.on('end', () => resolve(Buffer.concat(chunks)));
    z.on('error', reject);
    z.end(content);
  });
  assert.equal(source.zstdContentSize(compressed), null, 'fixture really lacks a content size');
  await fs.promises.writeFile(`${hsib}.zst`, compressed);
  const hcache = path.join(tmp, 'phs-cache');
  assert.ok((await source.readTranscriptPrefix(hsib, MIB + 7, { cacheDir: hcache })).equals(content.subarray(0, MIB + 7)), 'headerless sibling prefix');
  assert.deepEqual(anyCacheFiles(hcache), [], 'the headerless prefix never materializes a frame cache file');
});

test('readTranscriptPrefix: a fully consumed manifest frame with a wrong indexed length fails with ARCHIVE_VERIFY_FAILED before the next frame', async () => {
  const content = linedSource(2 * MIB, 4096, 23);
  const { arc, res } = await archive('prefix-badlen', content);
  assert.ok(res.frames.length >= 2);
  const bogus = res.frames.map((f, i) => (i === 0 ? [f[0], f[1] + 5, f[2], f[3]] : f));
  const logical = path.join(tmp, 'projects', 'prefix-badlen.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(bogus) });
  // Request spans past frame 0 so frame 0 must be fully exhausted and verified first.
  await assert.rejects(source.readTranscriptPrefix(logical, 2 * MIB, { db, cacheDir: path.join(tmp, 'pbl-cache') }), { code: 'ARCHIVE_VERIFY_FAILED' });
});

test('readTranscriptPrefix: a fully-consumed frame must END at exactly its indexed length before the next frame starts', async () => {
  const { Readable } = require('node:stream');
  // Two REAL zstd frames ('a' and 'b'); the index is [[0,1,0,N],[1,1,N,M]] so frame 0 must decode to
  // exactly 1 byte before frame 1 may start. A prefix of 2 requires the caller to advance past frame 0.
  const arcFile = path.join(tmp, 'prefix-exact.zst');
  const c0 = zlib.zstdCompressSync(Buffer.from('a'));
  const c1 = zlib.zstdCompressSync(Buffer.from('b'));
  await fs.promises.writeFile(arcFile, Buffer.concat([c0, c1]));
  const frames = [[0, 1, 0, c0.length], [1, 1, c0.length, c1.length]];
  const logical = path.join(tmp, 'projects', 'prefix-exact.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: 2, sha256: '', archive_path: arcFile, frames_json: JSON.stringify(frames) });

  // (a) an EXCESS chunk past the indexed length fails BEFORE the second decoder starts.
  const startedA = [];
  await assert.rejects(
    source.readTranscriptPrefix(logical, 2, {
      db, cacheDir: path.join(tmp, 'pe-cache-a'),
      decoderFactory: (a, f) => { startedA.push(f[0]); return Readable.from(f[0] === 0 ? ['a', 'EXCESS'] : ['b']); },
    }),
    { code: 'ARCHIVE_VERIFY_FAILED' },
  );
  assert.deepEqual(startedA, [0], 'the second decoder never starts after frame 0 overruns');

  // (b) an ERROR after the exact-length chunk also fails BEFORE the second decoder starts.
  const startedB = [];
  await assert.rejects(
    source.readTranscriptPrefix(logical, 2, {
      db, cacheDir: path.join(tmp, 'pe-cache-b'),
      decoderFactory: (a, f) => {
        startedB.push(f[0]);
        if (f[0] !== 0) return Readable.from(['b']);
        const stream = new Readable({ read() {} });
        stream.push(Buffer.from('a')); // exactly the indexed length
        setImmediate(() => stream.destroy(Object.assign(new Error('boom'), { code: 'CODEC_BOOM' })));
        return stream;
      },
    }),
    { code: 'CODEC_BOOM' },
  );
  assert.deepEqual(startedB, [0], 'the second decoder never starts after frame 0 errors');

  // (c) a CORRECT exact-length end for both frames produces the 2-byte prefix.
  const ok = await source.readTranscriptPrefix(logical, 2, {
    db, cacheDir: path.join(tmp, 'pe-cache-c'),
    decoderFactory: (a, f) => Readable.from([f[0] === 0 ? 'a' : 'b']),
  });
  assert.equal(ok.toString('utf8'), 'ab');
});

test('readTranscriptPrefix: bounded retained output, and admission is released only after CLOSE, not destroy()', async () => {
  const { Readable } = require('node:stream');
  const content = linedSource(4 * MIB, 4096, 25);
  const { arc, res } = await archive('prefix-bounded', content);
  const logical = path.join(tmp, 'projects', 'prefix-bounded.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });

  const made = [];
  const factory = (archivePath, frame) => {
    const uLen = Number(frame[1]);
    const pieces = [];
    for (let off = 0; off < uLen; off += 1024) pieces.push(content.subarray(Number(frame[0]) + off, Number(frame[0]) + Math.min(off + 1024, uLen)));
    const stream = Readable.from(pieces, { objectMode: false });
    const rec = { closed: 0 };
    stream.once('close', () => { rec.closed += 1; });
    made.push(rec);
    return stream;
  };
  const got = await source.readTranscriptPrefix(logical, 100, { db, cacheDir: path.join(tmp, 'pb-cache'), decoderFactory: factory });
  assert.ok(got.equals(content.subarray(0, 100)), 'exactly the requested prefix');
  assert.equal(got.length, 100, 'retained output is bounded to maxBytes');
  assert.ok(made.length >= 1 && made.every((m) => m.closed >= 1), 'every decoder CLOSED before the prefix resolved');

  // A decoder whose close is genuinely ASYNC: the prefix must not resolve before that close fires.
  let closes = 0;
  class DelayedClose extends Readable {
    constructor() { super({ objectMode: false }); this._chunks = [content.subarray(0, 4096)]; }
    _read() { while (this._chunks.length) { if (!this.push(this._chunks.shift())) return; } }
    _destroy(err, cb) { setImmediate(() => { closes += 1; cb(err); }); }
  }
  const got2 = await source.readTranscriptPrefix(logical, 100, { db, cacheDir: path.join(tmp, 'pb-cache2'), decoderFactory: () => new DelayedClose() });
  assert.equal(got2.length, 100);
  assert.equal(closes, 1, 'the deferred close completed before the prefix resolved');
});

test('readTranscriptPrefix: queued abort releases its waiter; active abort closes the held decoder and later requests progress', async () => {
  const { Readable } = require('node:stream');
  const content = linedSource(4 * MIB, 64 * 1024, 26);
  const { arc, res } = await archive('prefix-admit', content);
  assert.equal(res.frames.length, 4);
  const logical = path.join(tmp, 'projects', 'prefix-admit.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });
  // Pre-resolved source (no db / fs resolution inside the request) so admission is reached deterministically.
  const src = await source.resolveTranscriptSource(logical, { db, cacheDir: path.join(tmp, 'pa-cache'), learnSiblingLength: false });

  let live = 0;
  let maxLive = 0;
  let entered = 0;
  const entryWaiters = [];
  const held = [];
  const noteEntered = () => { entered += 1; for (const w of entryWaiters.splice(0)) w(); };
  const waitEntered = async (n) => { while (entered < n) await new Promise((r) => entryWaiters.push(r)); };
  // Held open: emits nothing until the test decides. Released only on 'close' (never on destroy()).
  const factory = () => { const s = new Readable({ read() {} }); live += 1; maxLive = Math.max(maxLive, live); s.once('close', () => { live -= 1; }); noteEntered(); held.push(s); return s; };

  const opts = { db, cacheDir: path.join(tmp, 'pa-cache'), decoderFactory: factory, source: src };
  const r1 = source.readTranscriptPrefix(logical, 50, opts);
  const r2 = source.readTranscriptPrefix(logical, 50, opts);
  await waitEntered(2); // two decoders admitted and held open

  const ctrl = new AbortController();
  const r3 = source.readTranscriptPrefix(logical, 50, { ...opts, signal: ctrl.signal });
  ctrl.abort(); // aborts the QUEUED third waiter before it is admitted
  await assert.rejects(r3, { name: 'AbortError' });

  held[0].push(content.subarray(0, 64));
  held[1].push(content.subarray(0, 64));
  const [p1, p2] = await Promise.all([r1, r2]);
  assert.equal(p1.length, 50);
  assert.equal(p2.length, 50);
  assert.equal(entered, 2, 'the queued (aborted) waiter never created a decoder');
  assert.ok(maxLive <= 2, `never more than two live decoders, saw ${maxLive}`);
  assert.equal(live, 0, 'all decoders closed');

  // Phase 2: abort an ACTIVE held decoder -> AbortError, its decoder closes, and a later request progresses.
  const ctrl2 = new AbortController();
  const active = source.readTranscriptPrefix(logical, 50, { ...opts, signal: ctrl2.signal });
  await waitEntered(3);
  ctrl2.abort();
  await assert.rejects(active, { name: 'AbortError' });
  assert.equal(live, 0, 'the aborted active decoder closed');
  const progress = await source.readTranscriptPrefix(logical, 50, { ...opts, decoderFactory: (a, f) => Readable.from([content.subarray(0, 64)]) });
  assert.equal(progress.length, 50, 'a subsequent request still progresses');
});

test('readTranscriptPrefix (plain): an abort DURING the awaited read is honored, and the handle still closes', async () => {
  const p = path.join(tmp, 'prefix-plain-abort.jsonl');
  await fs.promises.writeFile(p, bytes(4096, 31));
  const ctrl = new AbortController();
  let releaseRead;
  const gate = new Promise((r) => { releaseRead = r; });
  let noteRead;
  const readEntered = new Promise((r) => { noteRead = r; });
  const realOpen = fs.promises.open;
  let closed = false;
  fs.promises.open = async (...args) => {
    const fh = await realOpen(...args);
    const realRead = fh.read.bind(fh);
    const realClose = fh.close.bind(fh);
    fh.read = async (...ra) => { noteRead(); await gate; return realRead(...ra); };
    fh.close = async (...ca) => { closed = true; return realClose(...ca); };
    return fh;
  };
  try {
    const promise = source.readTranscriptPrefix(p, 1024, { signal: ctrl.signal });
    await readEntered; // a plain read is in flight and pending
    ctrl.abort();      // abort DURING that awaited read
    releaseRead();     // let it complete
    await assert.rejects(promise, { name: 'AbortError' });
    assert.equal(closed, true, 'the file handle closed in finally');
  } finally {
    fs.promises.open = realOpen;
  }
});

test('readTranscriptPrefix: mixed concurrent prefix and cache readers share the same two-slot admission', async () => {
  const content = linedSource(8 * MIB, 64 * 1024, 27);
  const { arc, res } = await archive('prefix-mixed', content);
  assert.equal(res.frames.length, 8);
  const logical = path.join(tmp, 'projects', 'prefix-mixed.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });

  let alive = 0;
  let maxAlive = 0;
  let created = 0;
  const decoderFactory = (archivePath, frame) => {
    const z = codec.decodeFrame(archivePath, frame);
    created += 1;
    alive += 1;
    maxAlive = Math.max(maxAlive, alive);
    // Count liveness ONLY on the real 'close' event -- never on destroy() invocation.
    z.once('close', () => { alive -= 1; });
    return z;
  };
  const opts = { db, cacheDir: path.join(tmp, 'pmi-cache'), decoderFactory };
  const jobs = [];
  for (let i = 0; i < 4; i++) jobs.push(source.readTranscriptPrefix(logical, 200, { ...opts, source: undefined }));
  for (let i = 4; i < 8; i++) jobs.push(source.readTranscriptRange(logical, i * MIB + 100, i * MIB + 200, opts));
  const done = await Promise.all(jobs);
  const prefixParts = done.slice(0, 4);
  const cacheParts = done.slice(4);
  prefixParts.forEach((got) => assert.ok(got.equals(content.subarray(0, 200)), 'prefix bytes'));
  cacheParts.forEach((got, i) => assert.ok(got.equals(content.subarray((i + 4) * MIB + 100, (i + 4) * MIB + 200)), `frame ${i + 4}`));
  assert.equal(created, 8, 'four prefix + four cache decoders ran');
  assert.ok(maxAlive <= 2, `at most two decoders alive at once, saw ${maxAlive}`);
  assert.equal(alive, 0, 'every decoder was destroyed');
});

// ---------------------------------------------------------------------------------------------
// Corrections. Synthetic archived source so a request reaches the frame loop directly.

function syntheticArchive(frames, size, archivePath) {
  return { state: 'archived', plainPath: null, archive: { path: archivePath, frames, cacheKey: 'k' }, size, mtimeMs: 0, birthtimeMs: 0, dev: 0, ino: 0, sha256: null };
}

test('readTranscriptPrefix: an UNKNOWN-length (headerless) sibling may legitimately finish SHORT or EMPTY', async () => {
  // (a) short: the decoder ends after 5 bytes for a 10-byte request -> a valid 5-byte prefix, no error.
  const short = await source.readTranscriptPrefix('logical', 10, {
    source: syntheticArchive([[0, -1, 0, 1]], -1, path.join(tmp, 'x.zst')),
    decoderFactory: () => require('node:stream').Readable.from(['short']),
    cacheDir: path.join(tmp, 'unk-short-cache'),
  });
  assert.equal(short.toString('utf8'), 'short', 'an unknown-length frame returns its real (short) bytes');

  // (b) empty: the decoder ends immediately -> a valid empty prefix.
  const empty = await source.readTranscriptPrefix('logical', 10, {
    source: syntheticArchive([[0, -1, 0, 1]], -1, path.join(tmp, 'x.zst')),
    decoderFactory: () => require('node:stream').Readable.from([]),
    cacheDir: path.join(tmp, 'unk-empty-cache'),
  });
  assert.equal(empty.length, 0, 'an empty headerless sibling yields an empty prefix, not an error');

  // (c) real on-disk headerless siblings: short and empty, read through the real codec.
  // A STREAMING compressor writes no Frame_Content_Size, which is exactly a headerless sibling.
  const dir = path.join(tmp, 'unknown-codex');
  await fs.promises.mkdir(dir, { recursive: true });
  const streamCompress = (content) => new Promise((resolve, reject) => {
    const chunks = [];
    const z = zlib.createZstdCompress();
    z.on('data', (c) => chunks.push(c));
    z.on('end', () => resolve(Buffer.concat(chunks)));
    z.on('error', reject);
    z.end(content);
  });
  const shortLogical = path.join(dir, 'rollout-short.jsonl');
  const shortContent = Buffer.from('{"a":1}\n');
  const shortZst = await streamCompress(shortContent);
  assert.equal(source.zstdContentSize(shortZst), null, 'fixture is headerless');
  await fs.promises.writeFile(`${shortLogical}.zst`, shortZst);
  assert.ok((await source.readTranscriptPrefix(shortLogical, 1024, { cacheDir: path.join(tmp, 'unk-short2') })).equals(shortContent), 'real short headerless sibling');

  const emptyLogical = path.join(dir, 'rollout-empty.jsonl');
  const emptyZst = await streamCompress(Buffer.alloc(0));
  assert.equal(source.zstdContentSize(emptyZst), null, 'fixture is headerless');
  await fs.promises.writeFile(`${emptyLogical}.zst`, emptyZst);
  assert.equal((await source.readTranscriptPrefix(emptyLogical, 1024, { cacheDir: path.join(tmp, 'unk-empty2') })).length, 0, 'real empty headerless sibling');
});

test('readTranscriptPrefix: upstream is stopped SYNCHRONOUSLY at prefix completion (no drain), and a late error is not fatal', async () => {
  const { Readable } = require('node:stream');
  // A producer with 100 small chunks and a deliberately small highWaterMark: it must NOT be drained
  // once the 2-byte prefix is satisfied. If the owner only stopped it after an await, the pending
  // pulls would run the producer out.
  const chunks = Array.from({ length: 100 }, (_, i) => Buffer.from(`${String.fromCharCode(97 + (i % 26))}${i % 10}`));
  let pushes = 0;
  let paused = false;
  class Pushy extends Readable {
    constructor() { super({ objectMode: false, highWaterMark: 1 }); this._i = 0; }
    _read() {
      if (this._i >= chunks.length) { this.push(null); return; }
      pushes += 1;
      this.push(chunks[this._i++]);
    }
    pause() { paused = true; return super.pause(); }
  }
  const part = await source.readTranscriptPrefix('logical', 2, {
    source: syntheticArchive([[0, 200, 0, 10]], 200, path.join(tmp, 'p.zst')),
    decoderFactory: () => new Pushy(),
    cacheDir: path.join(tmp, 'sync-stop-cache'),
  });
  assert.ok(part.equals(chunks[0]), 'the prefix stops at exactly the requested bytes');
  assert.ok(paused, 'upstream was paused synchronously at completion');
  assert.ok(pushes < chunks.length, `producer was NOT run to exhaustion (pushes=${pushes}/${chunks.length})`);

  // A late error after a successful unknown-length prefix must not surface (nor go unhandled).
  const dec = new Readable({ read() {} });
  dec.push(Buffer.from('ab'));
  const late = source.readTranscriptPrefix('logical', 2, {
    source: syntheticArchive([[0, -1, 0, 1]], -1, path.join(tmp, 'q.zst')),
    decoderFactory: () => dec,
    cacheDir: path.join(tmp, 'late-error-cache'),
  });
  dec.push(null); // let the owner reach the budget and stop synchronously
  await new Promise((r) => setImmediate(r));
  dec.destroy(Object.assign(new Error('late tail'), { code: 'ARCHIVE_VERIFY_FAILED' }));
  assert.equal((await late).toString('utf8'), 'ab', 'a late error does not turn a completed prefix into a failure');
});

test('readTranscriptPrefix: an error while the consumer is pending rejects with that error, and waits for the real close', async () => {
  const { Readable } = require('node:stream');
  // frameLen 100 / sourceSize 100 / budget 50: one emitted byte cannot satisfy the prefix. The decoder
  // emits NO data initially; the error arrives while the consumer is pending, with a withheld _destroy.
  let destroyCb = null;
  let resolved = false;
  class ErrorThenHold extends Readable {
    constructor() { super({ objectMode: false }); this._sent = false; }
    _read() { if (!this._sent) { this._sent = true; this.push(Buffer.from('z')); } }
    _destroy(err, cb) { destroyCb = cb; } // withheld: 'close' cannot fire until cb() is released
  }
  const dec = new ErrorThenHold();
  dec.once('close', () => { resolved = true; });
  const p = source.readTranscriptPrefix('logical', 50, {
    source: syntheticArchive([[0, 100, 0, 10]], 100, path.join(tmp, 'e.zst')),
    decoderFactory: () => dec,
    cacheDir: path.join(tmp, 'err-hold-cache'),
  });
  await new Promise((r) => setImmediate(r)); // 'z' flowed; consumer is still pending (1 < 50)
  dec.emit('error', Object.assign(new Error('decode exploded'), { code: 'CODEC_EXPLODED' }));
  let settled = false;
  const observed = p.then(() => { settled = true; return { ok: true }; }, (e) => { settled = true; return { ok: false, code: e.code }; });
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false, 'the request stays unsettled until the real close');
  assert.equal(typeof destroyCb, 'function', 'the decoder is awaiting its withheld destroy callback');
  destroyCb();
  const outcome = await observed;
  assert.equal(outcome.code, 'CODEC_EXPLODED', 'the original decode error propagates');
  assert.equal(resolved, true, 'the real close fired');
});

test('readTranscriptPrefix: a decoder that CLOSES before the prefix completes rejects (does not hang)', async () => {
  const { Readable } = require('node:stream');
  // Emits 3 bytes then ends immediately for a 100-byte request with a KNOWN frameLen of 100: the end
  // is a length mismatch (ARCHIVE_VERIFY_FAILED), and a bare close-before-end is likewise a rejection.
  await assert.rejects(
    source.readTranscriptPrefix('logical', 100, {
      source: syntheticArchive([[0, 100, 0, 10]], 100, path.join(tmp, 'cl.zst')),
      decoderFactory: () => Readable.from([Buffer.from('abc')]),
      cacheDir: path.join(tmp, 'closed-early-cache'),
    }),
    { code: 'ARCHIVE_VERIFY_FAILED' },
  );
  // A decoder that is ALREADY closed when handed over must settle from that terminal state, not wait
  // for a close that has already happened.
  const already = new Readable({ read() {} });
  already.destroy();
  await new Promise((r) => already.once('close', r));
  assert.equal(already.closed, true, 'the fixture decoder is genuinely closed');
  await assert.rejects(
    source.readTranscriptPrefix('logical', 100, {
      source: syntheticArchive([[0, 100, 0, 10]], 100, path.join(tmp, 'cl2.zst')),
      decoderFactory: () => already,
      cacheDir: path.join(tmp, 'closed-already-cache'),
    }),
  );

  // (a) ERRORED-not-yet-CLOSED: the factory hands over a stream whose error is already recorded and
  // whose _destroy callback is WITHHELD, so its 'close' cannot fire. The request must stay pending
  // until the real close, then reject with the ORIGINAL error.
  {
    let releaseClose = null;
    let released = false;
    class ErroredHold extends Readable {
      constructor() { super({ objectMode: false }); this._sent = true; }
      _read() { /* nothing: the error is delivered out of band */ }
      _destroy(err, cb) {
        // Idempotent: released from both the try (normal path) and the finally (cleanup).
        releaseClose = () => { if (released) return; released = true; cb(err); };
      }
    }
    const dec = new ErroredHold();
    // A harmless observer so the delivered 'error' event is never an unhandled test-side rejection.
    const seen = [];
    dec.on('error', (e) => seen.push(e));
    let request;
    try {
      request = source.readTranscriptPrefix('logical', 100, {
        source: syntheticArchive([[0, 100, 0, 10]], 100, path.join(tmp, 'cl3.zst')),
        // Destroy WITH the error inside the factory; the withheld _destroy callback keeps 'close' pending.
        decoderFactory: () => { dec.destroy(Object.assign(new Error('E_FIXTURE'), { code: 'E_FIXTURE' })); return dec; },
        cacheDir: path.join(tmp, 'errored-hold-cache'),
      });
      let settled = false;
      request.then(() => { settled = true; }, () => { settled = true; });
      // A full macrotask phase barrier: a wrong (premature) release would otherwise settle within a
      // few promise hops and be observable before this assertion.
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(settled, false, 'the request stays pending until the real close');
      assert.equal(typeof releaseClose, 'function', 'the decoder is holding its _destroy callback');
      releaseClose();
      await assert.rejects(request, { code: 'E_FIXTURE' });
    } finally {
      if (releaseClose) releaseClose();
      if (request) await request.catch(() => {});
      dec.removeAllListeners('error');
    }
  }

  // (b) PRE-CLOSED ERROR in a microtask: the factory destroys the stream with an error inside
  // `Promise.resolve().then(...)`, and the _destroy callback runs synchronously, so `decoder.closed`
  // is true while Node's terminal error/close notification is still pending. The request must reject
  // with the ORIGINAL error and must not surface an uncaught 'error' event.
  await Promise.resolve().then(async () => {
    const dec = new Readable({ read() {}, destroy(err, cb) { cb(err); } });
    dec.destroy(Object.assign(new Error('E_FIXTURE'), { code: 'E_FIXTURE' }));
    assert.equal(dec.closed, true, 'the fixture decoder reports closed synchronously');
    await assert.rejects(
      source.readTranscriptPrefix('logical', 100, {
        source: syntheticArchive([[0, 100, 0, 10]], 100, path.join(tmp, 'cl4.zst')),
        decoderFactory: () => dec,
        cacheDir: path.join(tmp, 'preclosed-error-cache'),
      }),
      { code: 'E_FIXTURE' },
    );
    // Deliberately NO permanent error observer here: a real unhandled 'error' would surface.
  });
});

test('readTranscriptPrefix: the queued third decoder starts only after an admitted decoder CLOSES', async () => {
  const { Readable } = require('node:stream');
  const content = linedSource(4 * MIB, 64 * 1024, 41);
  const { arc, res } = await archive('prefix-closebarrier', content);
  const logical = path.join(tmp, 'projects', 'prefix-closebarrier.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });
  const src = await source.resolveTranscriptSource(logical, { db, cacheDir: path.join(tmp, 'cb-cache'), learnSiblingLength: false });

  // Exactly three preallocated state records: `entered` resolves when the factory runs for that
  // decoder, `destroyEntered` when the owner calls its _destroy, `release` releases the withheld
  // callback (idempotent), `stream` holds the decoder. No polling, no sleeps, no time assertions.
  let next = 0;
  let cleanup = false;
  const states = Array.from({ length: 3 }, () => {
    let resolveEntered;
    let resolveDestroyEntered;
    const st = {
      entered: new Promise((r) => { resolveEntered = r; }),
      destroyEntered: new Promise((r) => { resolveDestroyEntered = r; }),
      released: false,
      release: null,
      stream: null,
    };
    st._resolveEntered = resolveEntered;
    st._resolveDestroyEntered = resolveDestroyEntered;
    return st;
  });
  const factory = () => {
    const st = states[next++];
    class Held extends Readable {
      constructor() { super({ objectMode: false }); this._chunks = [content.subarray(0, 64)]; this._pushed = false; }
      _read() { if (!this._pushed) { this._pushed = true; this.push(this._chunks.shift()); } }
      _destroy(err, cb) {
        // Idempotent: the callback is released exactly once, no matter how many call sites try.
        st.release = () => { if (st.released) return; st.released = true; cb(err); };
        st._resolveDestroyEntered();
        if (cleanup) st.release();        // auto-release once the test is tearing down
      }
    }
    st.stream = new Held();
    st._resolveEntered();
    return st.stream;
  };
  const opts = { db, cacheDir: path.join(tmp, 'cb-cache'), decoderFactory: factory, source: src };
  const controller = new AbortController();
  const reqOpts = { ...opts, signal: controller.signal };
  let r1; let r2; let r3;
  try {
    r1 = source.readTranscriptPrefix(logical, 50, reqOpts);
    r2 = source.readTranscriptPrefix(logical, 50, reqOpts);
    await Promise.all([states[0].destroyEntered, states[1].destroyEntered]); // both admitted owners reached _destroy

    r3 = source.readTranscriptPrefix(logical, 50, reqOpts);
    assert.equal(next, 2, 'the queued third decoder must not start while both slots are held');

    // Release ONE close barrier: exactly one slot frees, so the third decoder starts and reaches _destroy.
    states[0].release();
    await Promise.all([states[2].entered, states[2].destroyEntered]);

    // Release the remaining two barriers; all three requests complete.
    states[1].release();
    states[2].release();
    const [p1, p2, p3] = await Promise.all([r1, r2, r3]);
    assert.equal(p1.length, 50);
    assert.equal(p2.length, 50);
    assert.equal(p3.length, 50);
  } finally {
    cleanup = true;
    controller.abort();
    for (const st of states) {
      if (st.stream) st.stream.destroy();
      if (st.release) st.release(); // idempotent: Node's _destroy callback is safe to call once
    }
    await Promise.allSettled([r1, r2, r3].filter(Boolean));
  }
});

test('readTranscriptPrefix: a fully-consumed frame with a corrupt tail fails before the prefix completes; an unread tail does not', async () => {
  const { Readable } = require('node:stream');
  // (a) corruption BEFORE completion: prefix spans past frame 0, so frame 0 must fully decode; an error
  //     in frame 0 fails the whole read and frame 1's decoder never starts.
  const startedA = [];
  await assert.rejects(
    source.readTranscriptPrefix('logical', 2, {
      source: syntheticArchive([[0, 1, 0, 1], [1, 1, 1, 1]], 2, path.join(tmp, 'c.zst')),
      decoderFactory: (a, f) => {
        startedA.push(f[0]);
        if (f[0] === 0) { const s = new Readable({ read() {} }); s.push(Buffer.from('a')); setImmediate(() => s.destroy(Object.assign(new Error('corrupt'), { code: 'ARCHIVE_VERIFY_FAILED' }))); return s; }
        return Readable.from(['b']);
      },
      cacheDir: path.join(tmp, 'corrupt-before-cache'),
    }),
    { code: 'ARCHIVE_VERIFY_FAILED' },
  );
  assert.deepEqual(startedA, [0], 'frame 1 never starts after frame 0 corrupts before completion');

  // (b) unread corrupt TAIL: the prefix stops inside frame 0, so its later error is never observed.
  const part = await source.readTranscriptPrefix('logical', 2, {
    source: syntheticArchive([[0, 100, 0, 10]], 100, path.join(tmp, 'd.zst')),
    decoderFactory: () => {
      const s = new Readable({ read() {} });
      s.push(Buffer.from('ab'));
      setImmediate(() => s.destroy(Object.assign(new Error('unread tail corrupt'), { code: 'ARCHIVE_VERIFY_FAILED' })));
      return s;
    },
    cacheDir: path.join(tmp, 'corrupt-after-cache'),
  });
  assert.equal(part.toString('utf8'), 'ab', 'a prefix stopped inside a frame ignores its unread corrupt tail');
});

// ---------------------------------------------------------------------------------------------
// Corrections: real-codec closure receipt and abort-during-resolution.

test('readTranscriptPrefix: a real codec decoder is not released until the archive INPUT reader closes', async () => {
  const content = linedSource(2 * MIB, 4 * 1024, 51);
  const { arc, res } = await archive('prefix-input-close', content);
  const logical = path.join(tmp, 'projects', 'prefix-input-close.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });

  const ownedArc = path.resolve(arc);
  const realCreateReadStream = fs.createReadStream;
  // Patch ONLY the FIRST TWO fixture input streams (the two admitted decoders). The third request's
  // input is a real, unheld reader so it can complete once a slot frees.
  const heldInputs = []; // { release, entered } for each patched input stream, in start order
  let cleanup = false;
  fs.createReadStream = function (p, ...rest) {
    const rs = realCreateReadStream.call(fs, p, ...rest);
    // Patch ONLY this fixture's own archive input, never unrelated reads in the process.
    if (path.resolve(String(p)) === ownedArc && heldInputs.length < 2) {
      const realDestroy = rs._destroy.bind(rs);
      let released = false;
      const rec = { release: null, entered: null };
      rec.entered = new Promise((resolve) => {
        rec._entered = resolve;
      });
      rs._destroy = (err, cb) => {
        // Idempotent closure: the REAL destroy runs only when release() is called, so the input's file
        // handle stays open (and the codec pipeline cannot settle) until then. During teardown the
        // cleanup flag auto-releases, so a failed assertion can never hang the file.
        rec.release = () => { if (released) return; released = true; realDestroy(err, cb); };
        rec._entered();
        if (cleanup) rec.release();
      };
      heldInputs.push(rec);
    }
    return rs;
  };

  // Wrap the real codec so we can observe the decoder's own close explicitly.
  let decoderClosed;
  const decoderClosedPromise = new Promise((resolve) => { decoderClosed = resolve; });
  const factory = (a, f) => {
    const z = codec.decodeFrame(a, f);
    z.once('close', () => decoderClosed());
    return z;
  };

  const cacheDir = path.join(tmp, 'pic-cache');
  const src = await source.resolveTranscriptSource(logical, { db, cacheDir, learnSiblingLength: false });
  const controller = new AbortController();
  const requests = [];
  try {
    const r1 = source.readTranscriptPrefix(logical, 64, { db, cacheDir, source: src, decoderFactory: factory, signal: controller.signal });
    const r2 = source.readTranscriptPrefix(logical, 64, { db, cacheDir, source: src, decoderFactory: factory, signal: controller.signal });
    requests.push(r1, r2);

    // Both admitted decoders have reached their input's _destroy: their file handles are held open.
    await Promise.all([heldInputs[0].entered, heldInputs[1].entered]);
    // The decoder stream itself closes (only the INPUT reader is still held).
    await decoderClosedPromise;

    let r1Settled = false;
    let r2Settled = false;
    r1.then(() => { r1Settled = true; }, () => { r1Settled = true; });
    r2.then(() => { r2Settled = true; }, () => { r2Settled = true; });

    // A THIRD request must not even start its factory while both slots are held by the unresolved ones.
    let thirdStarted = false;
    const r3 = source.readTranscriptPrefix(logical, 64, {
      db, cacheDir, source: src, signal: controller.signal,
      decoderFactory: (a, f) => { thirdStarted = true; return factory(a, f); },
    });
    requests.push(r3);
    // One full macrotask phase barrier: lets the third request's (missing-wait) promise chain propagate
    // before we assert it did not start a decoder -- no elapsed-time budget, no sleeps.
    await new Promise((r) => setImmediate(r));
    assert.equal(r1Settled, false, 'the prefix request stays pending until the input reader closes');
    assert.equal(r2Settled, false, 'the prefix request stays pending until the input reader closes');
    assert.equal(thirdStarted, false, 'a third decoder does not start while both slots are held');

    // Release both held inputs: the first two requests may now complete and free their slots.
    heldInputs[0].release();
    heldInputs[1].release();
    const [p1, p2] = await Promise.all([r1, r2]);
    assert.ok(p1.equals(content.subarray(0, 64)), 'the prefix bytes are exact');
    assert.ok(p2.equals(content.subarray(0, 64)), 'the prefix bytes are exact');
    // The third request proceeds once a slot frees.
    const p3 = await r3;
    assert.equal(p3.length, 64);
  } finally {
    cleanup = true;
    fs.createReadStream = realCreateReadStream;
    controller.abort();
    for (const rec of heldInputs) if (rec.release) rec.release();
    await Promise.allSettled(requests);
  }
});

test('readTranscriptPrefix: an abort during positive-budget plain source resolution surfaces as AbortError', async () => {
  // A plain file whose resolution (fs.promises.stat) is held open; abort lands while resolution is
  // pending, and the release must yield AbortError -- not a successful read.
  const p = path.join(tmp, 'prefix-abort-resolve.jsonl');
  await fs.promises.writeFile(p, Buffer.alloc(0));

  const realStat = fs.promises.stat;
  let releaseStat;
  const statGate = new Promise((r) => { releaseStat = r; });
  let statEntered;
  const statEnteredPromise = new Promise((r) => { statEntered = r; });
  const owned = path.resolve(p);
  fs.promises.stat = async function (target, ...rest) {
    const st = await realStat.call(fs.promises, target, ...rest);
    if (path.resolve(String(target)) === owned) { statEntered(); await statGate; }
    return st;
  };

  const controller = new AbortController();
  let request;
  try {
    request = source.readTranscriptPrefix(p, 1024, { signal: controller.signal });
    await statEnteredPromise;        // resolution is in flight and held
    controller.abort();              // abort DURING resolution
    releaseStat();                   // let resolution complete
    await assert.rejects(request, { name: 'AbortError' });
  } finally {
    controller.abort();
    releaseStat();
    fs.promises.stat = realStat;
    await Promise.allSettled([request].filter(Boolean));
  }
});

test('readTranscriptPrefix: an abort during missing-source resolution surfaces as AbortError, not ENOENT', async () => {
  const missing = path.join(tmp, 'prefix-abort-missing.jsonl');
  const realStat = fs.promises.stat;
  let releaseStat;
  const statGate = new Promise((r) => { releaseStat = r; });
  let statEntered;
  const statEnteredPromise = new Promise((r) => { statEntered = r; });
  const owned = path.resolve(missing);
  fs.promises.stat = async function (target, ...rest) {
    let st;
    try { st = await realStat.call(fs.promises, target, ...rest); }
    catch (err) {
      if (path.resolve(String(target)) === owned) { statEntered(); await statGate; }
      throw err;
    }
    if (path.resolve(String(target)) === owned) { statEntered(); await statGate; }
    return st;
  };

  const controller = new AbortController();
  let request;
  try {
    request = source.readTranscriptPrefix(missing, 1024, { signal: controller.signal });
    await statEnteredPromise;        // the ENOENT-y stat is held open
    controller.abort();              // abort DURING resolution
    releaseStat();
    await assert.rejects(request, { name: 'AbortError' });
  } finally {
    controller.abort();
    releaseStat();
    fs.promises.stat = realStat;
    await Promise.allSettled([request].filter(Boolean));
  }
});

// Full-cache ownership. These factory tests exercise real files and handles while the resolver
// tests below exercise the shared production admission and all three async consumers.
function isolatedFrameCache(root) {
  const { createDecodedFrameCache } = require('../lib/transcript-frame-cache');
  return createDecodedFrameCache({
    withDecoder: (fn) => fn(), cacheRoot: (opts) => opts.cacheDir || root,
    cacheMax: (opts) => opts.cacheMaxBytes || 1024,
    now: (opts) => opts.now ? opts.now() : 123456, frameFile: (r, key, index) => path.join(r, key, `${index}.bin`),
    pruneCache: async () => {}, codeError: (code, message) => Object.assign(new Error(message), { code }),
  });
}

function cacheArchive(key, length) {
  return { path: path.join(tmp, `${key}.zst`), cacheKey: key, frames: [[0, length, 0, 1]] };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

test('frame leases: cancelling one waiter preserves another; final close is idempotent and removes listeners', async () => {
  const { Readable } = require('node:stream');
  const { getEventListeners } = require('node:events');
  const root = path.join(tmp, 'lease-one-abort');
  const cache = isolatedFrameCache(root);
  const arc = cacheArchive('one-abort', 4);
  const entered = deferred();
  const decoder = new Readable({ read() {} });
  let creates = 0;
  const decoderFactory = () => { creates += 1; entered.resolve(); return decoder; };
  const a = new AbortController();
  const b = new AbortController();
  const first = cache.acquireDecodedFrame(arc, 0, { decoderFactory, signal: a.signal });
  const firstOutcome = first.then(() => null, (err) => err);
  const second = cache.acquireDecodedFrame(arc, 0, { decoderFactory, signal: b.signal });
  let lease;
  try {
    await entered.promise;
    a.abort();
    assert.equal((await firstOutcome).name, 'AbortError');
    assert.equal(decoder.destroyed, false, 'the other reservation still owns the population');
    decoder.push(Buffer.from('data'));
    decoder.push(null);
    lease = await second;
    assert.equal(creates, 1);
    assert.equal(getEventListeners(a.signal, 'abort').length, 0);
    assert.equal(getEventListeners(b.signal, 'abort').length, 0);
    const peer = await cache.acquireDecodedFrame(arc, 0);
    assert.equal(peer.handle, lease.handle, 'ready leases share one read-only handle');
    await peer.close();
    await peer.close();
    assert.equal((await lease.handle.stat()).size, 4, 'closing one lease preserves the other');
    const handle = lease.handle;
    const closing = lease.close();
    assert.equal(lease.close(), closing);
    await closing;
    assert.equal(handle.fd, -1, 'last close closes the inode');
  } finally {
    a.abort(); b.abort(); decoder.destroy();
    await Promise.allSettled([first, second]);
    if (lease) await lease.close();
  }
});

test('frame leases: all active waiters abort only after decoder closure; a later acquisition progresses', async () => {
  const { Readable } = require('node:stream');
  const root = path.join(tmp, 'lease-all-abort');
  const cache = isolatedFrameCache(root);
  const arc = cacheArchive('all-abort', 4);
  const entered = deferred();
  const destroying = deferred();
  let releaseClose;
  let cleanup = false;
  const decoder = new Readable({
    read() {},
    destroy(err, cb) {
      let released = false;
      releaseClose = () => { if (!released) { released = true; cb(err); } };
      destroying.resolve();
      if (cleanup) releaseClose();
    },
  });
  const decoderFactory = () => { entered.resolve(); return decoder; };
  const controllers = [new AbortController(), new AbortController()];
  const requests = controllers.map((c) => cache.acquireDecodedFrame(arc, 0, { decoderFactory, signal: c.signal }));
  const outcomes = requests.map((p) => p.then(() => null, (err) => err));
  let lastSettled = false;
  outcomes[1].then(() => { lastSettled = true; });
  try {
    await entered.promise;
    controllers.forEach((c) => c.abort());
    await destroying.promise;
    assert.equal(lastSettled, false, 'zero-reference cleanup waits for the real close');
    releaseClose();
    assert.deepEqual((await Promise.all(outcomes)).map((err) => err.name), ['AbortError', 'AbortError']);
    assert.deepEqual(anyCacheFiles(root), [], 'aborted fill leaves neither temp nor publication');
    const lease = await cache.acquireDecodedFrame(arc, 0, { decoderFactory: () => Readable.from(['data']) });
    try { assert.equal(lease.size, 4); }
    finally { await lease.close(); }
  } finally {
    cleanup = true;
    controllers.forEach((c) => c.abort());
    decoder.destroy();
    if (releaseClose) releaseClose();
    await Promise.allSettled(requests);
  }
});

test('frame leases: unknown length is capped before writing an excess chunk and every waiter enforces its own cap', async () => {
  const { Readable } = require('node:stream');
  const root = path.join(tmp, 'lease-unknown-cap');
  const cache = isolatedFrameCache(root);
  const arc = cacheArchive('unknown-cap', -1);
  const decoderFactory = () => Readable.from([Buffer.alloc(8, 1), Buffer.alloc(8, 2), Buffer.alloc(8, 3)]);
  const realWriter = fs.createWriteStream;
  let writer;
  fs.createWriteStream = function (target, opts) {
    const stream = realWriter.call(fs, target, opts);
    if (String(target).startsWith(`${root}${path.sep}`)) writer = stream;
    return stream;
  };
  try {
    // Initial attempt cap is fixed: a larger waiter does not resize or retry it.
    const small = cache.acquireDecodedFrame(arc, 0, { cacheMaxBytes: 16, decoderFactory });
    const large = cache.acquireDecodedFrame(arc, 0, { cacheMaxBytes: 64, decoderFactory });
    await Promise.all([assert.rejects(small, { code: 'CACHE_TOO_SMALL' }), assert.rejects(large, { code: 'CACHE_TOO_SMALL' })]);
    assert.ok(writer.bytesWritten <= 16, 'the excess decoded chunk never enters the writer');
    assert.deepEqual(anyCacheFiles(root), []);
  } finally {
    fs.createWriteStream = realWriter;
  }
  const good = cache.acquireDecodedFrame(arc, 0, { cacheMaxBytes: 24, decoderFactory });
  const tooSmall = cache.acquireDecodedFrame(arc, 0, { cacheMaxBytes: 16, decoderFactory });
  const rejected = assert.rejects(tooSmall, { code: 'CACHE_TOO_SMALL' });
  const lease = await good;
  try {
    await rejected;
    assert.equal(lease.size, 24);
    await assert.rejects(cache.acquireDecodedFrame(arc, 0, { cacheMaxBytes: 16 }), { code: 'CACHE_TOO_SMALL' });
  } finally { await lease.close(); }
  await assert.rejects(cache.acquireDecodedFrame(cacheArchive('known-cap', 100), 0, {
    cacheMaxBytes: 16, decoderFactory: () => { assert.fail('known over-cap frames must not decode'); },
  }), { code: 'CACHE_TOO_SMALL' });
});

test('frame leases: failed length verification clears the entry, invalid hits close, and cache roots are independent', async () => {
  const { Readable } = require('node:stream');
  const root = path.join(tmp, 'lease-verify');
  const cache = isolatedFrameCache(root);
  const arc = cacheArchive('verify', 4);
  await assert.rejects(cache.acquireDecodedFrame(arc, 0, { decoderFactory: () => Readable.from(['bad']) }), { code: 'ARCHIVE_VERIFY_FAILED' });
  assert.deepEqual(anyCacheFiles(root), []);
  const file = path.join(root, arc.cacheKey, '0.bin');
  await fs.promises.writeFile(file, 'wrong length');
  const lease = await cache.acquireDecodedFrame(arc, 0, { decoderFactory: () => Readable.from(['good']) });
  try { assert.equal(lease.size, 4); }
  finally { await lease.close(); }
  const hit = await cache.acquireDecodedFrame(arc, 0, { decoderFactory: () => { assert.fail('a validated hit must not decode'); } });
  try { assert.equal((await hit.handle.stat()).size, 4); }
  finally { await hit.close(); }
  const otherRoot = path.join(tmp, 'lease-verify-other-root');
  const a = await cache.acquireDecodedFrame(arc, 0);
  const b = await cache.acquireDecodedFrame(arc, 0, { cacheDir: otherRoot, decoderFactory: () => Readable.from(['peer']) });
  try {
    assert.notEqual(a.handle, b.handle);
    const buf = Buffer.alloc(4);
    await b.handle.read(buf, 0, 4, 0);
    assert.equal(buf.toString(), 'peer');
  } finally { await Promise.all([a.close(), b.close()]); }
});

test('frame cache: two archived streams share an inode and one early stop cannot close its peer', async () => {
  const content = bytes(2 * MIB, 62);
  const logical = path.join(tmp, 'two-streams.jsonl');
  await fs.promises.writeFile(`${logical}.zst`, zlib.zstdCompressSync(content));
  const opts = { cacheDir: path.join(tmp, 'two-streams-cache'), highWaterMark: 1024 };
  const first = source.createTranscriptReadStream(logical, opts);
  const second = source.createTranscriptReadStream(logical, opts);
  const a = first[Symbol.asyncIterator]();
  const b = second[Symbol.asyncIterator]();
  try {
    const [one, two] = await Promise.all([a.next(), b.next()]);
    assert.ok(one.value.equals(content.subarray(0, one.value.length)));
    const parts = [two.value];
    await a.return();
    for (;;) {
      const next = await b.next();
      if (next.done) break;
      parts.push(next.value);
    }
    assert.ok(Buffer.concat(parts).equals(content), 'peer finishes after the first stream stops early');
  } finally {
    await Promise.allSettled([a.return(), b.return()]);
  }
});

test('frame cache: a held stream survives actual prune in another module isolate', async () => {
  const { Worker } = require('node:worker_threads');
  const firstContent = bytes(2 * MIB, 63);
  const secondContent = bytes(2 * MIB, 64);
  const firstLogical = path.join(tmp, 'prune-held-a.jsonl');
  const secondLogical = path.join(tmp, 'prune-held-b.jsonl');
  await fs.promises.writeFile(`${firstLogical}.zst`, zlib.zstdCompressSync(firstContent));
  await fs.promises.writeFile(`${secondLogical}.zst`, zlib.zstdCompressSync(secondContent));
  const root = path.join(tmp, 'prune-held-cache');
  const opts = { cacheDir: root, cacheMaxBytes: 3 * MIB };
  const src = await source.resolveTranscriptSource(firstLogical, opts);
  const firstPath = path.join(root, src.archive.cacheKey, '0.bin');
  const stream = source.createTranscriptReadStream(firstLogical, { ...opts, highWaterMark: 4096 });
  const iterator = stream[Symbol.asyncIterator]();
  let exited;
  try {
    const first = await iterator.next();
    const parts = [first.value]; // hold the reader after its first chunk while worker B prunes
    assert.equal(fs.existsSync(firstPath), true);
    const worker = new Worker(require.resolve('../tests/helpers/transcript-cache-worker'), { workerData: { logical: secondLogical, opts } });
    const done = new Promise((resolve, reject) => {
      worker.once('message', (message) => {
        if (message.error) reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
        else resolve(message);
      });
      worker.once('error', reject);
    });
    exited = new Promise((resolve, reject) => {
      worker.once('exit', (code) => { if (code === 0) resolve(); else reject(new Error(`cache worker exit ${code}`)); });
      worker.once('error', reject);
    });
    const [completion] = await Promise.all([done, exited]);
    assert.deepEqual(completion.bytes, [...secondContent.subarray(0, 16)], 'B completed its real fill and prune');
    assert.equal(fs.existsSync(firstPath), false, 'actual prune removed A publication pathname');
    for (;;) {
      const next = await iterator.next();
      if (next.done) break;
      parts.push(next.value);
    }
    assert.ok(Buffer.concat(parts).equals(firstContent), 'A retained the unlinked inode until its final read');
  } finally {
    await iterator.return();
    if (exited) await exited;
  }
});

test('frame cache: queued cancellation shares prefix admission and does not leak either decoder slot', async () => {
  const { Readable } = require('node:stream');
  const root = path.join(tmp, 'mixed-admission-cache');
  const src = syntheticArchive([[0, 4, 0, 1]], 4, path.join(tmp, 'mixed-admission.zst'));
  const states = Array.from({ length: 2 }, () => ({ destroying: deferred(), release: null }));
  let next = 0;
  let cleanup = false;
  const prefixFactory = () => {
    const state = states[next++];
    return new Readable({
      read() { this.push(Buffer.from('data')); },
      destroy(err, cb) {
        let released = false;
        state.release = () => { if (!released) { released = true; cb(err); } };
        state.destroying.resolve();
        if (cleanup) state.release();
      },
    });
  };
  const requests = [];
  const controllers = [new AbortController(), new AbortController()];
  try {
    requests.push(source.readTranscriptPrefix('logical', 1, { source: src, decoderFactory: prefixFactory }));
    requests.push(source.readTranscriptPrefix('logical', 1, { source: src, decoderFactory: prefixFactory }));
    await Promise.all(states.map((s) => s.destroying.promise));
    let cancelledStarted = false;
    const cancelled = source.readTranscriptRange('logical', 0, 4, {
      source: src, cacheDir: root, signal: controllers[0].signal,
      decoderFactory: () => { cancelledStarted = true; return Readable.from(['data']); },
    });
    requests.push(cancelled);
    const cancelledOutcome = assert.rejects(cancelled, { name: 'AbortError' });
    controllers[0].abort();
    await cancelledOutcome;
    assert.equal(cancelledStarted, false, 'both prefix owners still hold the two decoder slots');
    assert.deepEqual(anyCacheFiles(root), []);

    const entered = deferred();
    const full = source.readTranscriptRange('logical', 0, 4, {
      source: src, cacheDir: root, signal: controllers[1].signal,
      decoderFactory: () => { entered.resolve(); return Readable.from(['data']); },
    });
    requests.push(full);
    states[0].release();
    await entered.promise;
    assert.equal((await full).toString(), 'data', 'one released slot admits the full-frame decoder');
    states[1].release();
    await Promise.all(requests.slice(0, 2));
    const again = await source.readTranscriptRange('logical', 0, 4, {
      source: src, cacheDir: path.join(tmp, 'mixed-admission-next'), decoderFactory: () => Readable.from(['data']),
    });
    assert.equal(again.toString(), 'data');
  } finally {
    cleanup = true;
    controllers.forEach((c) => c.abort());
    states.forEach((s) => { if (s.release) s.release(); });
    await Promise.allSettled(requests);
  }
});

test('frame cache: headerless sibling over-cap failures publish no learned size and a later larger cap works', async () => {
  const content = Buffer.from('headerless\n'.repeat(100));
  const logical = path.join(tmp, 'cache-headerless-cap.jsonl');
  const compressed = await new Promise((resolve, reject) => {
    const chunks = [];
    const z = zlib.createZstdCompress();
    z.on('data', (chunk) => chunks.push(chunk));
    z.on('error', reject);
    z.on('end', () => resolve(Buffer.concat(chunks)));
    z.end(content);
  });
  assert.equal(source.zstdContentSize(compressed), null);
  await fs.promises.writeFile(`${logical}.zst`, compressed);
  const root = path.join(tmp, 'headerless-cap-cache');
  await assert.rejects(source.statTranscript(logical, { cacheDir: root, cacheMaxBytes: 32 }), { code: 'CACHE_TOO_SMALL' });
  assert.deepEqual(anyCacheFiles(root), []);
  assert.equal((await source.resolveTranscriptSource(logical, { cacheDir: root, learnSiblingLength: false })).size, -1);
  const opts = { cacheDir: root, cacheMaxBytes: content.length };
  assert.equal((await source.statTranscript(logical, opts)).size, content.length);
  assert.ok((await source.readTranscriptBuffer(logical, opts)).equals(content));
  assert.ok((await source.readTranscriptHead(logical, 8, opts)).equals(content.subarray(0, 8)));
  assert.ok((await source.readTranscriptTail(logical, 8, opts)).buffer.equals(content.subarray(-8)));
});

test('frame cache: full decode preserves checksum errors and cleans its failed population', async () => {
  const content = Buffer.from('checksum\n'.repeat(1000));
  const compressed = zlib.zstdCompressSync(content, { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } });
  compressed[compressed.length - 1] ^= 1;
  const logical = path.join(tmp, 'cache-corrupt-tail.jsonl');
  await fs.promises.writeFile(`${logical}.zst`, compressed);
  const root = path.join(tmp, 'corrupt-tail-cache');
  await assert.rejects(source.readTranscriptRange(logical, 0, 8, { cacheDir: root }), (err) => {
    assert.match(err.message, /checksum|corrupt/i);
    return true;
  });
  assert.deepEqual(anyCacheFiles(root), []);
});

test('frame cache: destroy during a held fill finalizes its lease after fill settlement', async () => {
  const { Readable } = require('node:stream');
  const logical = path.join(tmp, 'destroy-during-fill.jsonl');
  await fs.promises.writeFile(`${logical}.zst`, zlib.zstdCompressSync(Buffer.from('data')));
  const root = path.join(tmp, 'destroy-during-fill-cache');
  const entered = deferred();
  const decoder = new Readable({ read() {} });
  const realOpen = fs.promises.open;
  let handle;
  fs.promises.open = async function (target, ...rest) {
    const fh = await realOpen.call(fs.promises, target, ...rest);
    if (String(target).startsWith(`${root}${path.sep}`) && String(target).includes('.tmp-')) handle = fh;
    return fh;
  };
  const stream = source.createTranscriptReadStream(logical, {
    cacheDir: root, decoderFactory: () => { entered.resolve(); return decoder; },
  });
  const closed = new Promise((resolve, reject) => { stream.once('close', resolve); stream.once('error', reject); });
  try {
    stream.resume();
    await entered.promise;
    stream.destroy();
    assert.equal(decoder.destroyed, false, 'destroy alone waits for an already pending acquisition');
    decoder.push(Buffer.from('data'));
    decoder.push(null);
    await closed;
    assert.ok(handle, 'the completed fill opened its inode');
    assert.equal(handle.fd, -1, 'generator finalization releases its final lease after pending fill');
  } finally {
    fs.promises.open = realOpen;
    decoder.push(null);
    stream.destroy();
    await closed;
  }
});

test('frame cache: explicit stream abort cancels its held acquisition and leaves no temp or handle', async () => {
  const { Readable } = require('node:stream');
  const { getEventListeners } = require('node:events');
  const logical = path.join(tmp, 'abort-stream-fill.jsonl');
  await fs.promises.writeFile(`${logical}.zst`, zlib.zstdCompressSync(Buffer.from('data')));
  const root = path.join(tmp, 'abort-stream-fill-cache');
  const entered = deferred();
  const decoder = new Readable({ read() {} });
  const controller = new AbortController();
  const stream = source.createTranscriptReadStream(logical, {
    cacheDir: root, signal: controller.signal,
    decoderFactory: () => { entered.resolve(); return decoder; },
  });
  const closed = new Promise((resolve) => stream.once('close', resolve));
  const error = new Promise((resolve) => stream.once('error', resolve));
  try {
    stream.resume();
    await entered.promise;
    controller.abort();
    assert.equal((await error).name, 'AbortError');
    await closed;
    assert.equal(decoder.closed, true);
    assert.deepEqual(anyCacheFiles(root), []);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  } finally {
    controller.abort(); decoder.destroy(); stream.destroy();
    await closed;
  }
});

test('frame leases: abort at publication releases exactly once; abort after acquisition leaves lease ownership intact', async () => {
  const { Readable } = require('node:stream');
  const root = path.join(tmp, 'lease-publication-abort');
  const cache = isolatedFrameCache(root);
  const arc = cacheArchive('publication-abort', 4);
  const touched = deferred();
  const releaseTouch = deferred();
  const realOpen = fs.promises.open;
  const realRename = fs.promises.rename;
  let handle;
  fs.promises.open = async function (target, ...rest) {
    const fh = await realOpen.call(fs.promises, target, ...rest);
    if (String(target).startsWith(`${root}${path.sep}`) && String(target).includes('.tmp-')) handle = fh;
    return fh;
  };
  // The fill-path touch is throttled away for a just-written frame, so the point that still
  // runs after the temp is opened and before the request settles is the atomic publication rename.
  fs.promises.rename = async function (from, to) {
    if (String(from).startsWith(`${root}${path.sep}`) && String(from).includes('.tmp-')) {
      touched.resolve();
      await releaseTouch.promise;
    }
    return realRename.call(fs.promises, from, to);
  };
  const controller = new AbortController();
  const request = cache.acquireDecodedFrame(arc, 0, { signal: controller.signal, decoderFactory: () => Readable.from(['data']) });
  const rejection = assert.rejects(request, { name: 'AbortError' });
  try {
    await touched.promise; // the finished temp is already opened; its publication rename is in flight
    controller.abort();
    releaseTouch.resolve();
    await rejection;
    assert.equal(handle.fd, -1);
    assert.ok(anyCacheFiles(root).every((file) => file.endsWith('.bin')), 'cleanup never unlinks a final publication name');
  } finally {
    controller.abort(); releaseTouch.resolve(); fs.promises.open = realOpen; fs.promises.rename = realRename;
    await Promise.allSettled([request]);
  }
  const next = new AbortController();
  const lease = await cache.acquireDecodedFrame(arc, 0, { signal: next.signal });
  try {
    next.abort();
    assert.equal((await lease.handle.stat()).size, 4, 'after acquisition the consumer owns its lease until close');
  } finally { await lease.close(); }
  const already = new AbortController();
  already.abort();
  await assert.rejects(cache.acquireDecodedFrame(arc, 0, {
    signal: already.signal, decoderFactory: () => { assert.fail('already-aborted callers reserve nothing'); },
  }), { name: 'AbortError' });
});

test('frame cache: full fills retain shared admission until the real codec input readers close', async () => {
  const { Readable } = require('node:stream');
  const content = bytes(2 * MIB, 65);
  const logicals = [path.join(tmp, 'full-input-a.jsonl'), path.join(tmp, 'full-input-b.jsonl')];
  await Promise.all(logicals.map((logical) => fs.promises.writeFile(`${logical}.zst`, zlib.zstdCompressSync(content))));
  const inputs = new Map(logicals.map((logical) => [path.resolve(`${logical}.zst`), { entered: deferred(), release: null }]));
  const realCreate = fs.createReadStream;
  let cleanup = false;
  fs.createReadStream = function (target, ...args) {
    const stream = realCreate.call(fs, target, ...args);
    const state = inputs.get(path.resolve(String(target)));
    if (state) {
      const realDestroy = stream._destroy.bind(stream);
      stream._destroy = (err, cb) => {
        let released = false;
        state.release = () => { if (!released) { released = true; realDestroy(err, cb); } };
        state.entered.resolve();
        if (cleanup) state.release();
      };
    }
    return stream;
  };
  const controller = new AbortController();
  const requests = logicals.map((logical) => source.readTranscriptRange(logical, 0, 16, {
    cacheDir: path.join(tmp, 'full-input-cache'), signal: controller.signal,
  }));
  let firstSettled = false;
  requests[0].then(() => { firstSettled = true; }, () => { firstSettled = true; });
  try {
    await Promise.all([...inputs.values()].map((state) => state.entered.promise));
    assert.equal(firstSettled, false, 'full fill cannot publish before codec input closure');
    const started = deferred();
    let thirdStarted = false;
    const third = source.readTranscriptPrefix('logical', 1, {
      source: syntheticArchive([[0, 4, 0, 1]], 4, path.join(tmp, 'full-input-third.zst')),
      signal: controller.signal,
      decoderFactory: () => { thirdStarted = true; started.resolve(); return Readable.from(['data']); },
    });
    requests.push(third);
    assert.equal(thirdStarted, false, 'both full fills retain admission while their codec inputs are held');
    [...inputs.values()][0].release();
    await started.promise;
    [...inputs.values()][1].release();
    const [a, b, prefix] = await Promise.all(requests);
    assert.ok(a.equals(content.subarray(0, 16)));
    assert.ok(b.equals(content.subarray(0, 16)));
    assert.equal(prefix.toString(), 'd');
  } finally {
    cleanup = true; fs.createReadStream = realCreate; controller.abort();
    for (const state of inputs.values()) if (state.release) state.release();
    await Promise.allSettled(requests);
  }
});

test('frame cache: relative cache roots normalize both shared identity and prune keep pathname', async () => {
  const content = Buffer.from('abcdefghijklmnop');
  const logicals = [path.join(tmp, 'relative-prune-a.jsonl'), path.join(tmp, 'relative-prune-b.jsonl')];
  await Promise.all(logicals.map((logical) => fs.promises.writeFile(`${logical}.zst`, zlib.zstdCompressSync(content))));
  const root = path.join(tmp, 'relative-prune-cache');
  const first = await source.resolveTranscriptSource(logicals[0], { cacheDir: root });
  const second = await source.resolveTranscriptSource(logicals[1], { cacheDir: root });
  const firstPath = path.join(root, first.archive.cacheKey, '0.bin');
  const secondPath = path.join(root, second.archive.cacheKey, '0.bin');
  await source.readTranscriptRange(logicals[0], 0, 4, { cacheDir: root, cacheMaxBytes: 16 });
  // B is deliberately older than A: preserving B must follow normalized keep identity, not age.
  await source.readTranscriptRange(logicals[1], 0, 4, {
    cacheDir: path.relative(process.cwd(), root), cacheMaxBytes: 16, now: () => 1,
  });
  assert.equal(fs.existsSync(firstPath), false);
  assert.equal(fs.existsSync(secondPath), true, 'relative roots preserve the current publication while pruning');
});

test('frame cache: a new ready-entry lease refreshes handle mtime and protects the recently acquired frame from prune', async () => {
  const { Readable } = require('node:stream');
  const directRoot = path.join(tmp, 'ready-touch-direct');
  const cache = isolatedFrameCache(directRoot);
  const arc = cacheArchive('ready-touch', 4);
  const framePath = path.join(directRoot, arc.cacheKey, '0.bin');
  const at = Date.now();
  const first = await cache.acquireDecodedFrame(arc, 0, { decoderFactory: () => Readable.from(['data']) });
  let peer;
  try {
    // A just-published frame is younger than TOUCH_MIN_INTERVAL_MS, so its fill-path touch is
    // throttled away; stage the inode's mtime a full interval back to make the peer's touch due.
    // Both instants are integer milliseconds and compared EXACTLY (not as a time budget): the
    // filesystem stores what utimesSync was given, and APFS reads an integer-ms instant back as
    // ...x.999, so the read-back is rounded before comparing.
    const staged = at - 2 * TOUCH_MIN_INTERVAL_MS;
    fs.utimesSync(framePath, new Date(staged), new Date(staged));
    assert.equal(
      Math.round((await first.handle.stat()).mtimeMs), staged,
      'the staged mtime is the state the peer compares against',
    );
    peer = await cache.acquireDecodedFrame(arc, 0, { now: () => at });
    assert.equal(peer.handle, first.handle);
    assert.equal(
      Math.round((await first.handle.stat()).mtimeMs), at,
      'a peer acquisition refreshes the held inode using its own clock',
    );
  } finally {
    if (peer) await peer.close();
    await first.close();
  }

  const content = Buffer.from('abcdefghijklmnop');
  const logicals = ['a', 'b', 'c'].map((name) => path.join(tmp, `ready-touch-${name}.jsonl`));
  await Promise.all(logicals.map((logical) => fs.promises.writeFile(`${logical}.zst`, zlib.zstdCompressSync(content))));
  const root = path.join(tmp, 'ready-touch-prune');
  const opts = { cacheDir: root, cacheMaxBytes: 32 };
  const sources = await Promise.all(logicals.map((logical) => source.resolveTranscriptSource(logical, opts)));
  const files = sources.map((src) => path.join(root, src.archive.cacheKey, '0.bin'));
  // Clocks a full interval apart: every read below is due a touch, so the hit on A refreshes the frame
  // its held lease owns (what keeps A) and idle B stays the oldest.
  const base = Date.now();
  const stream = source.createTranscriptReadStream(logicals[0], { ...opts, highWaterMark: 1, now: () => base + 2 * TOUCH_MIN_INTERVAL_MS });
  const iterator = stream[Symbol.asyncIterator]();
  try {
    const beginning = await iterator.next();
    const chunks = [beginning.value]; // keep A's ready entry and handle alive
    await source.readTranscriptRange(logicals[1], 0, 4, { ...opts, now: () => base + 4 * TOUCH_MIN_INTERVAL_MS });
    await source.readTranscriptRange(logicals[0], 0, 4, { ...opts, now: () => base + 6 * TOUCH_MIN_INTERVAL_MS });
    await source.readTranscriptRange(logicals[2], 0, 4, { ...opts, now: () => base + 8 * TOUCH_MIN_INTERVAL_MS });
    assert.deepEqual(files.map((file) => fs.existsSync(file)), [true, false, true], 'older idle B is evicted after a new lease refreshes ready A');
    for (;;) {
      const next = await iterator.next();
      if (next.done) break;
      chunks.push(next.value);
    }
    assert.ok(Buffer.concat(chunks).equals(content));
  } finally { await iterator.return(); }
});

test('frame leases: abort during a ready-handle touch waits for the touch before closing the final handle', async () => {
  const { Readable } = require('node:stream');
  const root = path.join(tmp, 'ready-touch-abort');
  const cache = isolatedFrameCache(root);
  const arc = cacheArchive('ready-touch-abort', 4);
  const first = await cache.acquireDecodedFrame(arc, 0, { decoderFactory: () => Readable.from(['data']) });
  const handle = first.handle;
  // The ready-hit touch is throttled, so stage the inode a full interval behind the peer's clock: its
  // acquisition is then due a touch and the utimes hook below fires.
  const at = Date.now();
  const framePath = path.join(root, arc.cacheKey, '0.bin');
  fs.utimesSync(framePath, new Date(at - 2 * TOUCH_MIN_INTERVAL_MS), new Date(at - 2 * TOUCH_MIN_INTERVAL_MS));
  const entered = deferred();
  const released = deferred();
  const realTouch = handle.utimes.bind(handle);
  handle.utimes = async (...args) => { entered.resolve(); await released.promise; return realTouch(...args); };
  const controller = new AbortController();
  const peer = cache.acquireDecodedFrame(arc, 0, { signal: controller.signal, now: () => at });
  const outcome = peer.then(() => null, (err) => err);
  let settled = false;
  outcome.then(() => { settled = true; });
  try {
    await entered.promise;
    await first.close();
    controller.abort(); // only the touching acquisition still owns the inode
    assert.equal(settled, false);
    assert.ok(handle.fd >= 0, 'final cleanup retains the handle until its pending touch settles');
    released.resolve();
    assert.equal((await outcome).name, 'AbortError');
    assert.equal(handle.fd, -1);
  } finally {
    released.resolve(); controller.abort();
    await first.close();
    await Promise.allSettled([peer]);
    handle.utimes = realTouch;
  }
});

// ---------------------------------------------------------------------------------------------
// Bounded source-resolution guard. `createTranscriptFileOps(options)` is the same four-method
// descriptor interface as the legacy `fileOps`, but its closures apply the caller's decode budget to
// resolution, open and read: a frame is never decompressed, and an unknown-size `.zst` sibling is never
// read PAST its bounded frame-header probe, unless the caller's budget admits it. The legacy exports
// keep today's behaviour.
//
// These tests are the RED side of the guard: `createTranscriptFileOps` does not exist yet.
//
// Fixture options are the required bounded shape: 4 MiB per frame, 4 MiB decoded in total, 4 MiB of
// compressed bytes in total, and no unknown-size frames.

const BOUNDED_FIXTURE = { maxDecodeFrameBytes: 4 * MIB, maxDecodedBytesTotal: 4 * MIB, maxCompressedBytesTotal: 4 * MIB, allowUnknownFrameSize: false };

function boundedOpts(extra = {}) {
  return { ...BOUNDED_FIXTURE, db, cacheDir, ...extra };
}

// `archive()` with an explicit frame cut, so a single frame can be made larger than the fixture budget.
async function archiveFramed(name, content, frameInputBytes) {
  const src = path.join(tmp, `${name}.src`);
  const arc = path.join(tmp, `${name}.zst`);
  await fs.promises.writeFile(src, content);
  const res = await codec.compressToFrames(src, arc, content.length, undefined, { frameInputBytes });
  await fs.promises.rm(src);
  return { arc, res };
}

/** A `.zst` stream with no Frame_Content_Size (the shape Codex writes when it does not pledge a size). */
async function zstdHeaderless(content) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const z = zlib.createZstdCompress();
    z.on('data', (c) => chunks.push(c));
    z.on('end', () => resolve(Buffer.concat(chunks)));
    z.on('error', reject);
    z.end(content);
  });
}

function statViaOps(ops, logical) {
  const fd = ops.openSync(logical);
  try { return ops.fstatSync(fd); } finally { ops.closeSync(fd); }
}

// The ops interface is fs-shaped: readSync(fd, buffer, offset, length, position). That is FIVE
// arguments, unlike the four-argument positional reader that openTranscriptReaderSync returns.
function readViaOps(ops, logical, position, length) {
  const fd = ops.openSync(logical);
  try {
    const buf = Buffer.alloc(length);
    const n = ops.readSync(fd, buf, 0, length, position);
    return buf.subarray(0, n);
  } finally { ops.closeSync(fd); }
}

function cachedFrameFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    for (const name of fs.readdirSync(path.join(dir, d.name))) if (name.endsWith('.bin')) out.push(path.join(dir, d.name, name));
  }
  return out;
}

function spyDecodeSync(t) {
  const calls = [];
  const real = zlib.zstdDecompressSync;
  t.mock.method(zlib, 'zstdDecompressSync', (...args) => { calls.push(args[1] || {}); return real(...args); });
  return calls;
}

test('bounded fileOps factory: four-method interface, and the legacy default exports are unchanged', async () => {
  const content = linedSource(MIB + 500, 4096, 13);
  const { arc, res } = await archiveFramed('bounded-legacy', content, MIB);
  const logical = path.join(tmp, 'projects', 'bounded-legacy.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });
  const opts = { db, cacheDir: path.join(tmp, 'bounded-legacy-cache') };

  assert.deepEqual(Object.keys(source.fileOps).sort(), ['closeSync', 'fstatSync', 'openSync', 'readSync'], 'the legacy default fileOps keeps its four methods');

  // The default exports keep today's behaviour: no options means no budget.
  const plain = path.join(tmp, 'bounded-legacy-plain.jsonl');
  await fs.promises.writeFile(plain, 'legacy-plain');
  assert.ok(source.readTranscriptRangeSync(plain, 0, 6, opts).equals(Buffer.from('legacy')));
  assert.ok(source.readTranscriptRangeSync(logical, MIB - 5, MIB + 5, opts).equals(content.subarray(MIB - 5, MIB + 5)));
  assert.ok(source.readTranscriptBufferSync(logical, opts).equals(content));

  // A headerless `.zst` sibling still decodes once to learn its length when the caller supplies no options.
  const sibling = path.join(tmp, 'bounded-legacy-codex', 'rollout.jsonl');
  await fs.promises.mkdir(path.dirname(sibling), { recursive: true });
  const siblingContent = Buffer.from('z'.repeat(50000) + '\n');
  await fs.promises.writeFile(`${sibling}.zst`, await zstdHeaderless(siblingContent));
  assert.equal(source.statTranscriptSync(sibling, opts).size, siblingContent.length);

  // The factory exists, carries the same four methods, and with no options stays unlimited.
  assert.equal(typeof source.createTranscriptFileOps, 'function', 'createTranscriptFileOps must be exported');
  const ops = source.createTranscriptFileOps({ ...opts });
  assert.deepEqual(Object.keys(ops).sort(), ['closeSync', 'fstatSync', 'openSync', 'readSync']);
  assert.equal(statViaOps(ops, logical).size, content.length);
  assert.ok(readViaOps(ops, logical, MIB - 5, 10).equals(content.subarray(MIB - 5, MIB + 5)));
});

test('fixture ABI pin: the same helper drives the default source.fileOps, which is fs-shaped (fd first)', async () => {
  // The helper above must fit BOTH the factory and the default: readSync(fd, buffer, offset, length, position).
  // This pins that ABI against the legacy export too, so a helper that drops the fd cannot silently pass.
  const content = linedSource(3 * MIB + 1000, 512 * 1024, 31);
  const { arc, res } = await archiveFramed('abi-pin', content, MIB);
  assert.ok(res.frames.length >= 2, 'a multi-frame archive, so one read spans a frame boundary');
  const logical = path.join(tmp, 'projects', 'abi-pin.jsonl');
  await fs.promises.mkdir(path.dirname(logical), { recursive: true });
  // source.fileOps takes no opts/db, so the manifest row below is invisible to it: it must resolve the
  // real .zst sibling instead. The bounded factory still prefers its explicit db manifest.
  await fs.promises.writeFile(`${logical}.zst`, zlib.zstdCompressSync(content));
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });

  const opts = { db, cacheDir: path.join(tmp, 'abi-pin-cache') };
  const logicalPlain = path.join(tmp, 'abi-pin-plain.jsonl');
  const plainContent = Buffer.from('abi-pin-plain-bytes');
  await fs.promises.writeFile(logicalPlain, plainContent);

  // Stat first, mirroring the helper's open/fstat/close order on the legacy export.
  const stFd = source.fileOps.openSync(logical, 'r');
  const view = source.fileOps.fstatSync(stFd);
  source.fileOps.closeSync(stFd);
  assert.equal(view.size, content.length, 'fileOps.fstatSync reports the LOGICAL size');
  assert.equal(view.isFile(), true);

  // The five-argument read is the contract; a four-argument call would read the buffer as the fd.
  const fd = source.fileOps.openSync(logical, 'r');
  try {
    const buf = Buffer.alloc(64);
    assert.equal(source.fileOps.readSync(fd, buf, 0, 64, MIB - 32), 64);
    assert.ok(buf.equals(content.subarray(MIB - 32, MIB + 32)), 'bytes come from the requested position, not offset 0');
  } finally { source.fileOps.closeSync(fd); }

  // A plain file goes through a REAL descriptor with the same five-argument shape.
  const plainFd = source.fileOps.openSync(logicalPlain, 'r');
  try {
    assert.ok(plainFd >= 0, 'a plain file gets a real descriptor');
    const buf = Buffer.alloc(7);
    assert.equal(source.fileOps.readSync(plainFd, buf, 0, 7, 11), 7);
    assert.ok(buf.equals(plainContent.subarray(11, 18)), 'the real descriptor read the requested window');
  } finally { source.fileOps.closeSync(plainFd); }

  // And the factory answers the identical shape, so one helper covers both.
  const ops = source.createTranscriptFileOps({ ...opts });
  assert.equal(statViaOps(ops, logical).size, content.length);
  assert.ok(readViaOps(ops, logical, MIB - 32, 64).equals(content.subarray(MIB - 32, MIB + 32)));
});

test('bounded fileOps: a small manifest archive page reads correctly and never decompresses past the per-frame budget', async (t) => {
  const content = linedSource(3 * MIB + 1000, 512 * 1024, 3);
  const { arc, res } = await archiveFramed('bounded-small', content, MIB);
  assert.equal(res.frames.length, 4);
  const logical = path.join(tmp, 'projects', 'bounded-small.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });

  const calls = spyDecodeSync(t);
  try {
    const ops = source.createTranscriptFileOps(boundedOpts({ cacheDir: path.join(tmp, 'bounded-small-cache') }));
    assert.equal(statViaOps(ops, logical).size, content.length);
    assert.ok(readViaOps(ops, logical, 100, 4000).equals(content.subarray(100, 4100)));
    assert.ok(readViaOps(ops, logical, MIB - 50, 100).equals(content.subarray(MIB - 50, MIB + 50)));
    assert.ok(readViaOps(ops, logical, content.length - 500, 500).equals(content.subarray(content.length - 500)));
    assert.ok(calls.length > 0, 'the in-budget frames were really decoded');
    for (const seen of calls) {
      assert.ok(Number.isSafeInteger(seen.maxOutputLength) && seen.maxOutputLength > 0, 'a real maxOutputLength was passed');
      assert.ok(seen.maxOutputLength <= 4 * MIB, `maxOutputLength ${seen.maxOutputLength} must not exceed the bounded option`);
    }
  } finally {
    t.mock.restoreAll();
  }
});

test('bounded fileOps: an unknown-size .zst sibling is refused before decode, even after a legacy resolve memoized its length', async (t) => {
  const dir = path.join(tmp, 'bounded-unknown');
  await fs.promises.mkdir(dir, { recursive: true });
  const logical = path.join(dir, 'rollout-nosize.jsonl');
  const content = Buffer.from('y'.repeat(200000) + '\n');
  const compressed = await zstdHeaderless(content);
  assert.equal(source.zstdContentSize(compressed), null, 'the fixture really lacks a content size');
  await fs.promises.writeFile(`${logical}.zst`, compressed);

  const cache = path.join(tmp, 'bounded-unknown-cache');
  // A legacy (unbounded) resolve first: it decodes once to learn the length and memoizes the frames.
  assert.equal(source.statTranscriptSync(logical, { cacheDir: cache }).size, content.length);

  const calls = spyDecodeSync(t);
  const rawReads = []; // { length, position } of every fs.readSync the bounded probe performs
  const realReadSync = fs.readSync;
  t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => { rawReads.push({ length, position }); return realReadSync(fd, buffer, offset, length, position); });
  try {
    const ops = source.createTranscriptFileOps(boundedOpts({ cacheDir: cache }));
    assert.throws(() => statViaOps(ops, logical), { code: 'ARCHIVE_BUDGET_EXCEEDED' }, 'an unknown frame size is refused under allowUnknownFrameSize:false');
    assert.equal(calls.length, 0, 'the refusal happens on the frame header, before any decompression');
    // The header probe is required metadata I/O: `_readHeaderSync` reads at most 18 bytes at position 0 to
    // learn the frame-content-size field. Anything bigger, or anywhere else, is a compressed-frame body read.
    const bodyReads = rawReads.filter((r) => Number(r.position) !== 0 || Number(r.length) > 18);
    assert.deepEqual(bodyReads, [], `no compressed-frame body read is allowed before admission (saw ${JSON.stringify(rawReads)})`);
  } finally {
    t.mock.restoreAll();
  }
});

test('bounded fileOps: a known frame larger than maxDecodeFrameBytes is refused with zero decode and zero cached bytes', async (t) => {
  const content = linedSource(5 * MIB, 64 * 1024, 17);
  const { arc, res } = await archiveFramed('bounded-bigframe', content, 8 * MIB);
  assert.equal(res.frames.length, 1, 'one frame, larger than the 4 MiB fixture budget');
  assert.ok(Number(res.frames[0][1]) > 4 * MIB);
  const logical = path.join(tmp, 'projects', 'bounded-bigframe.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });

  const cache = path.join(tmp, 'bounded-bigframe-cache');
  const calls = spyDecodeSync(t);
  const rawReads = [];
  const realReadSync = fs.readSync;
  t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => { rawReads.push({ length, position }); return realReadSync(fd, buffer, offset, length, position); });
  try {
    const ops = source.createTranscriptFileOps(boundedOpts({ cacheDir: cache }));
    assert.throws(() => readViaOps(ops, logical, 0, 64), { code: 'ARCHIVE_BUDGET_EXCEEDED' }, 'a frame over the budget is refused');
    assert.equal(calls.length, 0, 'no decompression happened');
    // The manifest row already states the frame length, so no metadata probe is even needed here, let
    // alone a compressed-frame body read.
    assert.deepEqual(rawReads, [], 'a known-length frame is refused without touching the archive at all');
    assert.deepEqual(cachedFrameFiles(cache), [], 'no decoded frame was materialized');
  } finally {
    t.mock.restoreAll();
  }
});

test('bounded fileOps: repeated reads of the same frame are charged once, not per read', async () => {
  const content = linedSource(3 * MIB + 1000, 512 * 1024, 19);
  const { arc, res } = await archiveFramed('bounded-repeat', content, MIB);
  assert.equal(res.frames.length, 4);
  const logical = path.join(tmp, 'projects', 'bounded-repeat.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });

  // The whole file is 4 frames x ~1 MiB: it fits the 4 MiB budget exactly, but only if a repeated read of
  // frame 0 is not counted again for each read.
  const ops = source.createTranscriptFileOps(boundedOpts({ cacheDir: path.join(tmp, 'bounded-repeat-cache') }));
  const fd = ops.openSync(logical);
  try {
    for (let i = 0; i < 5; i++) {
      const buf = Buffer.alloc(64);
      assert.equal(ops.readSync(fd, buf, 0, 64, 10), 64);
      assert.ok(buf.equals(content.subarray(10, 74)), `read ${i} of frame 0`);
    }
    for (let i = 1; i < res.frames.length; i++) {
      const start = i * MIB;
      const buf = Buffer.alloc(64);
      assert.equal(ops.readSync(fd, buf, 0, 64, Math.min(start, content.length - 64)), 64);
      assert.ok(buf.equals(content.subarray(Math.min(start, content.length - 64), Math.min(start, content.length - 64) + 64)), `frame ${i}`);
    }
  } finally {
    ops.closeSync(fd);
  }
});

test('bounded fileOps: the aggregate decoded budget binds across many frames and is checked before the frame that would exceed it', async (t) => {
  const content = linedSource(6 * MIB, 64 * 1024, 23);
  const { arc, res } = await archiveFramed('bounded-aggregate', content, MIB);
  assert.equal(res.frames.length, 6);
  const logical = path.join(tmp, 'projects', 'bounded-aggregate.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });

  const calls = spyDecodeSync(t);
  try {
    const ops = source.createTranscriptFileOps(boundedOpts({ cacheDir: path.join(tmp, 'bounded-aggregate-cache') }));
    const fd = ops.openSync(logical);
    try {
      for (let i = 0; i < 4; i++) {
        const buf = Buffer.alloc(32);
        assert.equal(ops.readSync(fd, buf, 0, 32, i * MIB), 32, `frame ${i} is inside the 4 MiB aggregate budget`);
      }
      const after = calls.length;
      const buf = Buffer.alloc(32);
      assert.throws(() => ops.readSync(fd, buf, 0, 32, 4 * MIB), { code: 'ARCHIVE_BUDGET_EXCEEDED' }, 'frame 4 would push the union of touched frames past 4 MiB');
      assert.equal(calls.length, after, 'the refused frame was never decompressed');
    } finally {
      ops.closeSync(fd);
    }
  } finally {
    t.mock.restoreAll();
  }
});

test('bounded fileOps: malformed frame metadata is rejected before decode', async (t) => {
  const content = linedSource(MIB, 64 * 1024, 29);
  const { arc, res } = await archiveFramed('bounded-malformed', content, MIB);
  const bad = [
    ['unsafe-length', [[0, Number.MAX_SAFE_INTEGER + 100, 0, Number(res.frames[0][3])]]],
    ['negative-offset', [[0, content.length, -5, Number(res.frames[0][3])]]],
    ['out-of-range-offset', [[0, content.length, 2 ** 40, Number(res.frames[0][3])]]],
  ];
  const calls = spyDecodeSync(t);
  try {
    for (const [name, frames] of bad) {
      const logical = path.join(tmp, 'projects', `bounded-bad-${name}.jsonl`);
      insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(frames) });
      const ops = source.createTranscriptFileOps(boundedOpts({ cacheDir: path.join(tmp, `bounded-bad-${name}-cache`) }));
      assert.throws(() => readViaOps(ops, logical, 0, 32), (err) => /^ARCHIVE_(INDEX_INVALID|BUDGET_EXCEEDED)/.test(String(err && err.code)), `${name} is rejected with a typed archive error`);
    }
    assert.equal(calls.length, 0, 'no malformed frame was decompressed');
  } finally {
    t.mock.restoreAll();
  }
});

// ---------------------------------------------------------------------------------------------
// Spec-review regressions. Descriptor ownership, virtual reads at the end of a file,
// a warm cache reached through an unknown-size header, strict option/metadata validation, and an
// independent compressed-total budget. The bounded factory's contract is per-instance; the legacy
// exports keep today's behaviour.

const SOURCE_MODULE_PATH = require.resolve('../lib/transcript-source');
// The sibling memo / frame cache / decoder queue moved into lib/transcript-archive-cache.js (this
// file's hand split), so a FRESH copy evicts BOTH module entries.
const FRESH_PATHS = [SOURCE_MODULE_PATH, require.resolve('../lib/transcript-archive-cache')];

/**
 * Load a FRESH copy of the module (its own \`_siblingMemo\` / fd registry / cache state), then restore
 * the original cache entries. The on-disk frame cache under \`cacheDir\` is shared by both instances.
 */
function withFreshSource(fn) {
  const cached = FRESH_PATHS.map((p) => require.cache[p]);
  FRESH_PATHS.forEach((p) => delete require.cache[p]);
  try { return fn(require('../lib/transcript-source')); }
  finally { FRESH_PATHS.forEach((p, i) => { if (cached[i]) require.cache[p] = cached[i]; else delete require.cache[p]; }); }
}

function spyFsCalls(t) {
  const calls = [];
  for (const name of ['openSync', 'statSync', 'readSync', 'readFileSync']) {
    const real = fs[name];
    t.mock.method(fs, name, (...args) => { calls.push(name); return real(...args); });
  }
  return calls;
}

test('bounded fileOps: descriptors are owned per instance; another instance and the legacy fileOps cannot use them', async () => {
  const content = linedSource(MIB + 1000, 1024, 37);
  const { arc, res } = await archiveFramed('fd-owner', content, MIB);
  const logical = path.join(tmp, 'projects', 'fd-owner.jsonl');
  await fs.promises.mkdir(path.dirname(logical), { recursive: true });
  // source.fileOps has no opts/db, so it cannot see the in-memory manifest row: it resolves the real
  // .zst sibling. The bounded factories keep using their explicit db manifest.
  await fs.promises.writeFile(`${logical}.zst`, zlib.zstdCompressSync(content));
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });
  const cacheDir = path.join(tmp, 'fd-owner-cache');

  const factoryA = source.createTranscriptFileOps(boundedOpts({ cacheDir }));
  const factoryB = source.createTranscriptFileOps(boundedOpts({ cacheDir }));

  const fdA = factoryA.openSync(logical);
  assert.ok(fdA < 0, 'an archive gets a virtual descriptor');

  // A descriptor opened by another instance is not readable, stat-able or closable here.
  assert.throws(() => factoryB.fstatSync(fdA), { code: 'EBADF' }, 'fstatSync across instances');
  const probe = Buffer.alloc(16);
  assert.throws(() => factoryB.readSync(fdA, probe, 0, 16, 0), { code: 'EBADF' }, 'readSync across instances');
  assert.throws(() => factoryB.closeSync(fdA), { code: 'EBADF' }, 'closeSync across instances');

  // The legacy default fileOps is a different owner too: its descriptor is invisible to the factory.
  const legacyFd = source.fileOps.openSync(logical, 'r');
  assert.ok(legacyFd < 0, 'fileOps serves an archive through a virtual descriptor');
  assert.throws(() => factoryB.fstatSync(legacyFd), { code: 'EBADF' }, 'a fileOps descriptor is not the factory\'s');
  assert.throws(() => factoryB.readSync(legacyFd, probe, 0, 16, 0), { code: 'EBADF' });
  assert.throws(() => factoryB.closeSync(legacyFd), { code: 'EBADF' });
  // ...and the refused closes did not damage the real owner.
  assert.equal(source.fileOps.fstatSync(legacyFd).size, content.length, 'fileOps can still stat its own descriptor');
  source.fileOps.closeSync(legacyFd);

  // The owner keeps working after every foreign attempt.
  assert.equal(factoryA.fstatSync(fdA).size, content.length);
  assert.equal(factoryA.readSync(fdA, probe, 0, 16, 0), 16);
  assert.ok(probe.equals(content.subarray(0, 16)), 'the owner reads its own bytes');

  // A real descriptor (plain file) is likewise usable by its owner.
  const plain = path.join(tmp, 'fd-owner-plain.jsonl');
  await fs.promises.writeFile(plain, 'fd-owner-plain-bytes');
  const realFd = factoryA.openSync(plain);
  assert.ok(realFd >= 0, 'a plain file gets a real descriptor');
  try {
    const pbuf = Buffer.alloc(7);
    assert.equal(factoryA.readSync(realFd, pbuf, 0, 7, 0), 7);
    assert.equal(pbuf.toString('utf8'), 'fd-owne');
  } finally { factoryA.closeSync(realFd); }

  // A closed descriptor is refused even for the owner that opened it.
  factoryA.closeSync(fdA);
  assert.throws(() => factoryA.readSync(fdA, probe, 0, 16, 0), { code: 'EBADF' }, 'read after close');
  assert.throws(() => factoryA.fstatSync(fdA), { code: 'EBADF' }, 'stat after close');
});

test('bounded fileOps: virtual reads at, past and across the end of the logical file', async () => {
  const content = linedSource(2 * MIB + 500, 4096, 41);
  const { arc, res } = await archiveFramed('eof', content, MIB);
  assert.ok(res.frames.length >= 2);
  const logical = path.join(tmp, 'projects', 'eof.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });

  const ops = source.createTranscriptFileOps(boundedOpts({ cacheDir: path.join(tmp, 'eof-cache') }));
  const fd = ops.openSync(logical);
  try {
    // exactly at EOF, and zero-length anywhere: no bytes, no error
    assert.equal(ops.readSync(fd, Buffer.alloc(8), 0, 0, content.length), 0, 'zero length at EOF');
    assert.equal(ops.readSync(fd, Buffer.alloc(8), 0, 8, content.length), 0, 'a read starting exactly at EOF');

    // past EOF: also no bytes, never an index error
    assert.equal(ops.readSync(fd, Buffer.alloc(8), 0, 8, content.length + 5000), 0, 'a read starting past EOF');

    // a window that starts inside the file and runs past the end returns the short tail it can
    const short = Buffer.alloc(1000);
    assert.equal(ops.readSync(fd, short, 0, 1000, content.length - 30), 30, 'a read crossing the end is short');
    assert.ok(short.subarray(0, 30).equals(content.subarray(content.length - 30)), 'the tail bytes are the file\'s last 30');

    // zero length in the middle is still zero
    assert.equal(ops.readSync(fd, Buffer.alloc(8), 0, 0, 100), 0, 'zero length mid-file');

    // the whole file still reads through the same descriptor
    const all = Buffer.alloc(content.length);
    assert.equal(ops.readSync(fd, all, 0, content.length, 0), content.length);
    assert.ok(all.equals(content), 'the full logical file');
  } finally { ops.closeSync(fd); }
});

test('bounded fileOps: a warm cache behind an unknown-size header cannot skip the decoded charge', async (t) => {
  // A headerless .zst sibling whose decoded size (5 MiB) is larger than the 4 MiB fixture budget.
  const dir = path.join(tmp, 'bounded-warm');
  await fs.promises.mkdir(dir, { recursive: true });
  const logical = path.join(dir, 'rollout-warm-nosize.jsonl');
  const content = Buffer.from('w'.repeat(5 * MIB) + '\n');
  const compressed = await zstdHeaderless(content);
  assert.equal(source.zstdContentSize(compressed), null, 'the fixture really lacks a content size');
  await fs.promises.writeFile(`${logical}.zst`, compressed);

  const cacheDir = path.join(tmp, 'bounded-warm-cache');
  // Legacy (unbounded) warm: decodes once to learn the length and materializes the frame in the cache.
  assert.equal(source.statTranscriptSync(logical, { cacheDir }).size, content.length);
  const warmed = cachedFrameFiles(cacheDir);
  assert.equal(warmed.length, 1, 'the warm decode left exactly one cached frame file');

  // A FRESH module instance has an empty sibling memo, so it must inspect the header again and hit the
  // warm cache rather than the memo. The decoded bytes (5 MiB) still have to be charged.
  const calls = spyDecodeSync(t);
  try {
    withFreshSource((fresh) => {
      const ops = fresh.createTranscriptFileOps({
        ...boundedOpts({ cacheDir }),
        maxDecodedBytesTotal: 4 * MIB,
        allowUnknownFrameSize: true,
      });
      assert.equal(fresh.zstdContentSize(compressed), null, 'sanity: the fresh copy sees the same header');
      assert.throws(() => statViaOps(ops, logical), { code: 'ARCHIVE_BUDGET_EXCEEDED' }, 'a 5 MiB cache hit must not slip under a 4 MiB decoded budget');
      assert.equal(calls.length, 0, 'the refusal happened before any decode');
    });
    assert.deepEqual(cachedFrameFiles(cacheDir), warmed, 'the warm cache was left intact by the refusal');
  } finally {
    t.mock.restoreAll();
  }
});

test('bounded fileOps: invalid option values are rejected before any filesystem I/O', async (t) => {
  const missing = path.join(tmp, 'does-not-exist-options.jsonl');
  const calls = spyFsCalls(t);
  try {
    for (const name of ['maxDecodeFrameBytes', 'maxDecodedBytesTotal', 'maxCompressedBytesTotal']) {
      for (const [label, value] of [
        ['null', null], ['zero', 0], ['negative', -1], ['fraction', 1.5],
        ['unsafe integer', Number.MAX_SAFE_INTEGER + 2], ['string', '1024'],
      ]) {
        assert.throws(() => source.createTranscriptFileOps({ ...boundedOpts({ cacheDir: path.join(tmp, 'opt-cache') }), [name]: value }),
          { code: 'INVALID_OPTION' }, `${name}=${label} is invalid`);
      }
    }
    for (const [label, value] of [['string', 'yes'], ['number', 1], ['null', null]]) {
      assert.throws(() => source.createTranscriptFileOps({ ...boundedOpts({ cacheDir: path.join(tmp, 'opt-cache') }), allowUnknownFrameSize: value }),
        { code: 'INVALID_OPTION' }, `allowUnknownFrameSize=${label} is invalid`);
    }
    // The same validation guards the sync entry points that accept raw option names.
    for (const [label, value] of [['null', null], ['zero', 0], ['string', '1024']]) {
      assert.throws(() => source.statTranscriptSync(missing, { maxDecodeFrameBytes: value }),
        { code: 'INVALID_OPTION' }, `statTranscriptSync maxDecodeFrameBytes=${label}`);
    }
    assert.equal(calls.length, 0, 'no filesystem call happened: validation precedes resolution');
  } finally {
    t.mock.restoreAll();
  }

  // A genuinely omitted option is still the legacy path, not an error: it reads a plain file normally.
  const legacyPlain = path.join(tmp, 'options-legacy-plain.jsonl');
  await fs.promises.writeFile(legacyPlain, 'legacy-ok');
  const loose = source.createTranscriptFileOps({ cacheDir: path.join(tmp, 'opt-cache') });
  const looseFd = loose.openSync(legacyPlain);
  try {
    const looseBuf = Buffer.alloc(6);
    assert.equal(loose.readSync(looseFd, looseBuf, 0, 6, 0), 6);
    assert.equal(looseBuf.toString('utf8'), 'legacy');
  } finally { loose.closeSync(looseFd); }
});

test('bounded fileOps: frame metadata is a strict number tuple, with in-range end sums and no holes or overlaps', async (t) => {
  const content = linedSource(MIB, 64 * 1024, 43);
  const { arc, res } = await archiveFramed('strict-meta', content, MIB);
  const cLen = Number(res.frames[0][3]);
  const bad = [
    ['string length', [[0, String(content.length), 0, cLen]]],
    ['string offset', [[0, content.length, '0', cLen]]],
    ['booleans', [[true, content.length, 0, cLen]]],
    ['null offset', [[null, content.length, 0, cLen]]],
    ['end sum overflows', [[Number.MAX_SAFE_INTEGER - 5, 100, 0, cLen]]],
  ];
  const calls = spyDecodeSync(t);
  try {
    for (const [name, frames] of bad) {
      const logical = path.join(tmp, 'projects', `strict-${name.replace(/\s+/g, '-')}.jsonl`);
      insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(frames) });
      const ops = source.createTranscriptFileOps(boundedOpts({ cacheDir: path.join(tmp, `strict-${name.replace(/\s+/g, '-')}-cache`) }));
      assert.throws(() => readViaOps(ops, logical, 0, 32), (err) => /^ARCHIVE_(INDEX_INVALID|BUDGET_EXCEEDED)/.test(String(err && err.code)), `${name} is rejected`);
    }

    // A gap between frames is refused, and so is an overlap: both would silently corrupt a read.
    const half = Math.floor(content.length / 2);
    for (const [name, frames] of [
      ['hole', [[0, half, 0, cLen], [content.length - 10, 10, cLen, cLen]]],
      ['overlap', [[0, content.length, 0, cLen], [half, content.length - half, cLen, cLen]]],
    ]) {
      const logical = path.join(tmp, 'projects', `strict-${name}.jsonl`);
      insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(frames) });
      const ops = source.createTranscriptFileOps(boundedOpts({ cacheDir: path.join(tmp, `strict-${name}-cache`) }));
      assert.throws(() => readViaOps(ops, logical, 0, content.length), { code: 'ARCHIVE_INDEX_INVALID' }, `${name} is refused`);
    }
    assert.equal(calls.length, 0, 'no malformed metadata reached a decode');
  } finally {
    t.mock.restoreAll();
  }
});

test('bounded fileOps: the compressed-byte budget alone refuses a known frame before any decode', async (t) => {
  const content = linedSource(2 * MIB, 64 * 1024, 47);
  const { arc, res } = await archiveFramed('comp-budget', content, MIB);
  const cLen = Number(res.frames[0][3]);
  assert.ok(cLen > 0);
  const logical = path.join(tmp, 'projects', 'comp-budget.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });

  const calls = spyDecodeSync(t);
  const cacheDir = path.join(tmp, 'comp-budget-cache');
  try {
    // Decoded budget is generous; only the compressed total is tight.
    const ops = source.createTranscriptFileOps(boundedOpts({ cacheDir, maxCompressedBytesTotal: cLen - 1 }));
    assert.throws(() => readViaOps(ops, logical, 0, 64), { code: 'ARCHIVE_BUDGET_EXCEEDED' }, 'a frame whose compressed span does not fit is refused');
    assert.equal(calls.length, 0, 'no decode happened');
    assert.deepEqual(cachedFrameFiles(cacheDir), [], 'nothing was materialized');

    // And the same frame is admitted once the compressed budget is large enough.
    const ok = source.createTranscriptFileOps(boundedOpts({ cacheDir: path.join(tmp, 'comp-budget-ok-cache'), maxCompressedBytesTotal: cLen }));
    assert.ok(readViaOps(ok, logical, 0, 64).equals(content.subarray(0, 64)), 'the frame reads when its compressed span fits');
  } finally {
    t.mock.restoreAll();
  }
});

/*
 * A narrow, authorized extension of this file. The scanner can only tell "this frame is
 * inadmissible" from "this request's cumulative budget ran out" if the SOURCE says which one it was --
 * guessing from how many bytes were read first is not evidence about the frame. Every budget refusal keeps
 * its existing code, message and limits, and now also carries bounded typed detail:
 * `archiveBudgetKind` (frame_decoded | frame_unknown | decoded_total | compressed_total) and
 * `retryableWithFreshLedger` (would a FRESH fixed ledger admit this frame?).
 */
function budgetRefusal(run) {
  try { run(); } catch (error) { return error; }
  throw new Error('expected a budget refusal');
}

test('typed budget detail: a per-frame refusal is frame_decoded/terminal and decodes nothing', async (t) => {
  const calls = spyDecodeSync(t);
  try {
    // One frame slightly over the 4 MiB per-frame cap, cut so the frame itself is the problem.
    const content = linedSource(4 * MIB + 64 * 1024, 4096, 71);
    const { arc, res } = await archiveFramed('typed-perframe', content, 4 * MIB + 64 * 1024);
    assert.equal(res.frames.length, 1, 'fixture: ONE frame holds the whole content');
    const logical = path.join(tmp, 'projects', 'typed-perframe.jsonl');
    insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });
    const ops = source.createTranscriptFileOps(boundedOpts({ cacheDir: path.join(tmp, 'typed-perframe-cache') }));
    const error = budgetRefusal(() => readViaOps(ops, logical, 0, 64));
    assert.equal(error.code, 'ARCHIVE_BUDGET_EXCEEDED', 'the code is unchanged');
    assert.match(error.message, /exceeds the 4194304-byte per-frame budget/, 'the message is unchanged');
    assert.equal(error.archiveBudgetKind, 'frame_decoded');
    assert.equal(error.retryableWithFreshLedger, false, 'a frame over the fixed per-frame cap never fits');
    assert.equal(calls.length, 0, 'the refusal happens BEFORE any decode');
  } finally {
    t.mock.restoreAll();
  }
});

test('typed budget detail: a cumulative refusal is decoded_total/retryable, and a FRESH ledger admits it', async (t) => {
  const calls = spyDecodeSync(t);
  try {
    // Two individually admissible frames (3 MiB each) whose UNION exceeds the 4 MiB decoded total.
    const content = linedSource(6 * MIB, 512 * 1024, 72);
    const { arc, res } = await archiveFramed('typed-union', content, 3 * MIB);
    assert.equal(res.frames.length, 2, 'fixture: two admissible frames');
    const logical = path.join(tmp, 'projects', 'typed-union.jsonl');
    insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });
    // (a) one request reads frame 0, then frame 1 -> the CUMULATIVE total refuses frame 1.
    const ops = source.createTranscriptFileOps(boundedOpts({ cacheDir: path.join(tmp, 'typed-union-cache') }));
    const first = readViaOps(ops, logical, 0, 64);
    assert.ok(first.equals(content.subarray(0, 64)), 'the first admissible frame reads');
    const error = budgetRefusal(() => readViaOps(ops, logical, 3 * MIB, 64));
    assert.equal(error.code, 'ARCHIVE_BUDGET_EXCEEDED', 'the code is unchanged');
    assert.match(error.message, /exceeds the 4194304-byte budget/, 'the message is unchanged');
    assert.equal(error.archiveBudgetKind, 'decoded_total');
    assert.equal(error.retryableWithFreshLedger, true, 'a fresh fixed ledger admits this frame on its own');
    // (b) the very same frame, under a FRESH request ledger, is admitted -- which is what makes the
    // previous verdict resumable rather than terminal.
    const fresh = source.createTranscriptFileOps(boundedOpts({ cacheDir: path.join(tmp, 'typed-union-fresh-cache') }));
    const second = readViaOps(fresh, logical, 3 * MIB, 64);
    assert.ok(second.equals(content.subarray(3 * MIB, 3 * MIB + 64)), 'the frame is admitted by a fresh ledger');
  } finally {
    t.mock.restoreAll();
  }
});

/*
 * Mandatory qualification: SCANNER-level archive progression, not just raw fileOps admission.
 *
 * A trusted manifest content fence lets the scanner derive its anchors from `sha256:size` without decoding
 * anything, and reuse a validated header receipt -- which is exactly what makes a 3 MiB + 3 MiB archive
 * progressable at all: tick 1 admits the frame holding the header and then hits the union cap on the body
 * frame, tick 2 starts from a FRESH ledger, reuses the header receipt and admits the body.
 */
test('scanner over a real content-fenced archive: header-only progress, then a fresh-ledger body completes', async (t) => {
  const scan = require('../lib/coding-session-model-scan');
  const owner = { ctmSessionId: 'ctm-arch', agentType: 'codex', providerSessionId: 'thr-arch', processGeneration: 0 };
  const line = (value) => `${JSON.stringify(value)}\n`;
  // Frame 0 (~3 MiB) holds the rollout header; frame 1 (~3 MiB) holds the turn context and its completion.
  const header = line({ type: 'session_meta', payload: { id: owner.providerSessionId } });
  // Frame 0 must be > 3 MiB so the header lands in it and the CONTEXT lands in frame 1; frame 1 must be
  // big enough that the UNION of the two admissible frames exceeds the 4 MiB decoded total (3 MiB + 1.5 MiB).
  const headFill = `${line({ type: 'event_msg', payload: { type: 'agent_message', message: 'h'.repeat(4096) } })}`.repeat(800);
  const tailFill = `${line({ type: 'event_msg', payload: { type: 'agent_message', message: 't'.repeat(4096) } })}`.repeat(370);
  const context = line({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z', payload: { turn_id: 't-arch', model: 'gpt-5-codex', effort: 'high' } });
  const terminal = line({ type: 'event_msg', timestamp: '2026-01-01T00:00:09.000Z', payload: { type: 'task_complete', turn_id: 't-arch' } });
  const content = Buffer.from(header + headFill + tailFill + context + terminal);
  const { arc, res } = await archiveFramed('scanner-union', content, 3 * MIB);
  assert.equal(res.frames.length, 2, 'fixture: exactly two admissible frames');
  const logical = path.join(tmp, 'projects', 'scanner-union.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256: res.sha256, archive_path: arc,
    archive_bytes: res.archiveBytes, archive_sha256: res.archiveSha256, frames_json: JSON.stringify(res.frames) });
  const cold = path.join(tmp, 'scanner-union-cold');
  const options = { db, cacheDir: cold };
  const calls = spyDecodeSync(t);
  try {
    const first = scan.scanNativeModelEvidence({ owner, agentType: 'codex', file: logical, resumeId: owner.providerSessionId,
      wantTurnContext: true, transcriptSourceOptions: options });
    assert.ok(first.checkpoint, 'tick 1 publishes a checkpoint (header-only progress is safe progress)');
    assert.equal(first.checkpoint.source.header && first.checkpoint.source.header.checked, true, 'the header receipt is validated and kept');
    assert.equal(first.checkpoint.source.dev, 'content', 'a manifest content fence, never a forged inode');
    assert.equal(first.checkpoint.coverage.workRemaining, true, 'the body frame is still owed');
    assert.equal(first.observations.some((fact) => fact.kind === 'completed-turn'), false, 'the body was not read in tick 1');

    const second = scan.scanNativeModelEvidence({ owner, agentType: 'codex', file: logical, resumeId: owner.providerSessionId,
      wantTurnContext: true, transcriptSourceOptions: { db, cacheDir: cold }, checkpoint: first.checkpoint });
    assert.ok(second.checkpoint, 'tick 2 publishes as well');
    assert.equal(second.checkpoint.source.header && second.checkpoint.source.header.checked, true, 'the header receipt is REUSED, not re-decoded');
    assert.ok(second.observations.some((fact) => fact.kind === 'completed-turn'), 'the fresh-ledger body admits the completion');
    assert.ok(calls.length >= 1, `the real decoder ran for the admitted frame(s) (${calls.length})`);
    assert.ok(Buffer.byteLength(JSON.stringify(second.checkpoint), 'utf8') <= 16 * 1024, 'the checkpoint stays bounded');
    // WARM CACHE: an unchanged follow-up probe may still pay ADMISSION, but the frame that is already
    // materialized in the cache directory must not be decompressed again.
    const warmBefore = calls.length;
    const third = scan.scanNativeModelEvidence({ owner, agentType: 'codex', file: logical, resumeId: owner.providerSessionId,
      wantTurnContext: true, transcriptSourceOptions: { db, cacheDir: cold }, checkpoint: second.checkpoint });
    assert.ok(third.checkpoint, 'the warm probe publishes a checkpoint');
    assert.equal(calls.length, warmBefore, 'a warm cache decodes nothing new for the same frame');
  } finally {
    t.mock.restoreAll();
  }
});

test('scanner over a real archive: ONE physically oversized body frame is a terminal refusal, reused without decode', async (t) => {
  const scan = require('../lib/coding-session-model-scan');
  const crypto = require('node:crypto');
  const owner = { ctmSessionId: 'ctm-arch2', agentType: 'codex', providerSessionId: 'thr-arch2', processGeneration: 0 };
  const line = (value) => `${JSON.stringify(value)}\n`;
  /*
   * The previous fixture cut the archive at 4 KiB boundaries (1150 frames), which proves
   * nothing about an OVERSIZED frame. The two frames here are built by hand, so the body really is ONE
   * physically oversized frame and the manifest tuples/hash/lengths are exact.
   */
  const header = line({ type: 'session_meta', payload: { id: owner.providerSessionId } });
  const giant = `${line({ type: 'event_msg', payload: { type: 'agent_message', message: 'g'.repeat(4096) } })}`.repeat(1150);
  const content = Buffer.concat([Buffer.from(header), Buffer.from(giant)]);
  assert.ok(content.length > 4 * MIB, `fixture: the body frame is over the per-frame cap (${content.length})`);
  const frame0 = zlib.zstdCompressSync(Buffer.from(header));
  const frame1 = zlib.zstdCompressSync(Buffer.from(giant));
  const arc = path.join(tmp, 'scanner-giant-hard.zst');
  await fs.promises.writeFile(arc, Buffer.concat([frame0, frame1]));
  const frames = [[0, Buffer.byteLength(header), 0, frame0.length],
    [Buffer.byteLength(header), Buffer.byteLength(giant), frame0.length, frame1.length]];
  assert.equal(frames.length, 2, 'fixture: exactly TWO physical frames');
  const sha256 = crypto.createHash('sha256').update(content).digest('hex');
  const logical = path.join(tmp, 'projects', 'scanner-giant-hard.jsonl');
  insertRow({ source_path: logical, state: 'archived', size_bytes: content.length, sha256, archive_path: arc,
    archive_bytes: frame0.length + frame1.length, archive_sha256: crypto.createHash('sha256').update(fs.readFileSync(arc)).digest('hex'),
    frames_json: JSON.stringify(frames) });
  const calls = spyDecodeSync(t);
  try {
    const options = { db, cacheDir: path.join(tmp, 'scanner-giant-hard-cache') };
    const first = scan.scanNativeModelEvidence({ owner, agentType: 'codex', file: logical, resumeId: owner.providerSessionId, transcriptSourceOptions: options });
    const refused = first.checkpoint === null
      || first.checkpoint.coverage.blockedReason === 'archive_frame_refused'
      || first.checkpoint.coverage.workRemaining === false;
    assert.ok(refused, 'an oversized frame cannot masquerade as runnable progress');
    const afterFirst = calls.length;
    const second = scan.scanNativeModelEvidence({ owner, agentType: 'codex', file: logical, resumeId: owner.providerSessionId,
      transcriptSourceOptions: options, ...(first.checkpoint ? { checkpoint: first.checkpoint } : {}) });
    assert.equal(second.checkpoint === null, first.checkpoint === null, 'the refusal is stable across probes');
    assert.equal(calls.length, afterFirst, 'the refused frame is not decoded again');
  } finally {
    t.mock.restoreAll();
  }
});

test('scanner over a real archive: the unknown-size SIBLING is refused consistently and never decoded', async (t) => {
  const scan = require('../lib/coding-session-model-scan');
  const crypto = require('node:crypto');
  const owner = { ctmSessionId: 'ctm-arch3', agentType: 'codex', providerSessionId: 'thr-arch3', processGeneration: 0 };
  const dir = path.join(tmp, 'scanner-unknown');
  await fs.promises.mkdir(dir, { recursive: true });
  const logical = path.join(dir, 'rollout-nosize.jsonl');
  const content = Buffer.from(`${JSON.stringify({ type: 'session_meta', payload: { id: owner.providerSessionId } })}\n`);
  const compressed = await new Promise((resolve, reject) => {
    const chunks = [];
    const z = zlib.createZstdCompress();
    z.on('data', (c) => chunks.push(c));
    z.on('end', () => resolve(Buffer.concat(chunks)));
    z.on('error', reject);
    z.end(content);
  });
  assert.equal(source.zstdContentSize(compressed), null, 'fixture: the sibling has no content size');
  await fs.promises.writeFile(`${logical}.zst`, compressed);
  assert.ok(crypto.createHash('sha256').update(content).digest('hex').length === 64);
  const calls = spyDecodeSync(t);
  try {
    const options = { db, cacheDir: path.join(dir, 'cache') };
    const first = scan.scanNativeModelEvidence({ owner, agentType: 'codex', file: logical, resumeId: owner.providerSessionId, transcriptSourceOptions: options });
    const second = scan.scanNativeModelEvidence({ owner, agentType: 'codex', file: logical, resumeId: owner.providerSessionId,
      transcriptSourceOptions: options, ...(first.checkpoint ? { checkpoint: first.checkpoint } : {}) });
    assert.equal(second.checkpoint === null, first.checkpoint === null, 'the unknown-size refusal is stable across probes');
    assert.equal(calls.length, 0, 'an unknown-size refusal never decodes anything');
  } finally {
    t.mock.restoreAll();
  }
});

test('typed budget detail: a headerless (unknown-size) sibling is frame_unknown and never retryable', async (t) => {
  const calls = spyDecodeSync(t);
  try {
    const dir = path.join(tmp, 'typed-unknown');
    await fs.promises.mkdir(dir, { recursive: true });
    const logical = path.join(dir, 'rollout-nosize.jsonl');
    // A stream-compressed frame carries NO content-size field (the same recipe this file already uses for
    // its headerless sibling), and the fixture budget forbids unknown frame sizes.
    const compressed = await new Promise((resolve, reject) => {
      const chunks = [];
      const z = zlib.createZstdCompress();
      z.on('data', (c) => chunks.push(c));
      z.on('end', () => resolve(Buffer.concat(chunks)));
      z.on('error', reject);
      z.end(Buffer.from('{"a":1}\n'));
    });
    assert.equal(source.zstdContentSize(compressed), null, 'fixture really lacks a content size');
    await fs.promises.writeFile(`${logical}.zst`, compressed);
    const ops = source.createTranscriptFileOps(boundedOpts({ cacheDir: path.join(dir, 'cache') }));
    const error = budgetRefusal(() => readViaOps(ops, logical, 0, 4));
    assert.equal(error.code, 'ARCHIVE_BUDGET_EXCEEDED', 'the code is unchanged');
    assert.match(error.message, /allowUnknownFrameSize is false/, 'the message is unchanged');
    assert.equal(error.archiveBudgetKind, 'frame_unknown');
    assert.equal(error.retryableWithFreshLedger, false, 'an unknown-length denial is never "fresh ledger would admit"');
    assert.equal(calls.length, 0, 'the refusal happens before any decode');
  } finally {
    t.mock.restoreAll();
  }
});
