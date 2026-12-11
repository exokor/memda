'use strict';

// The primary-only
// recovery pass `restoreRemovedOriginals` puts every original the earlier archiver moved away back to its
// source_path -- trash entries by link-back (zero extra bytes), `cold` units by decoding CTM's verified
// archive -- newest-first and only while the free space left stays above RESTORE_FLOOR_BYTES.
//
// Integration tier: real SQLite (one in-memory database holds the manifest), real hard links, real zstd. The
// legacy world is SEEDED directly (a trash dir + manifest.json, a content-addressed archive built by the real
// codec, manifest rows written through the store) because the archiver no longer produces it. Every path
// lives under os.tmpdir(); nothing here reads or writes a real provider directory.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { ensureSessionDurabilitySchema } = require('../lib/migrations/v33-session-durability');
const { ensureTranscriptTables } = require('../lib/transcript-store');
const manifest = require('../lib/transcript-manifest-store');
const archiver = require('../lib/transcript-archiver');
const { compressToFrames } = require('../lib/transcript-archive-codec');

const Database = loadSqliteDriver({ source: 'transcript-recovery-test' });
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const opened = [];
let scratch;
let projectsRoot;
let dataDir;
let codexDir;
let memdaDir;
let trashRoot;
let seq = 0;

test.before(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-transcript-recovery-'));
});
test.after(() => {
  for (const db of opened) db.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});
test.beforeEach(() => {
  const root = fs.mkdtempSync(path.join(scratch, `case-${(seq += 1)}-`));
  projectsRoot = path.join(root, 'projects');
  dataDir = path.join(root, 'data');
  codexDir = path.join(root, 'codex-home', 'sessions');
  memdaDir = path.join(root, 'memda', 'sessions');
  trashRoot = path.join(root, 'trash');
  for (const dir of [projectsRoot, dataDir, codexDir, memdaDir, trashRoot]) fs.mkdirSync(dir, { recursive: true });
});

function makeStore() {
  const db = new Database(':memory:');
  opened.push(db);
  ensureSessionDurabilitySchema(db);
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  return {
    db,
    store: {
      readRows: async (paths) => manifest.readRows(db, paths),
      ctmSessionIds: async (ids) => manifest.ctmSessionIds(db, ids),
      listByState: async (query) => manifest.listByState(db, query),
      rowsForUnit: async (unitId) => manifest.rowsForUnit(db, unitId),
      importCursors: async (paths) => manifest.importCursors(db, paths),
      applyArchive: async (change) => manifest.applyArchiveRows(db, change),
      restampIdentity: async (entries) => manifest.restampIdentity(db, entries),
      replaceDigest: async (sourcePath, rows) => manifest.replaceDigest(db, sourcePath, rows),
    },
  };
}

const uuid = (n) => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`;
const shaOf = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const rowOf = (db, p) => db.prepare('SELECT * FROM source_archive_manifest WHERE source_path = ?').get(p);
const rowsOfUnit = (db, unitId) => db.prepare('SELECT * FROM source_archive_manifest WHERE unit_id = ? ORDER BY source_path').all(unitId);
const sizeOf = (p) => fs.statSync(p).size;

function writeAt(p, body) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
}

const claudeBody = (tag, turns = 4) => Array.from({ length: turns }, (_, i) => JSON.stringify({
  type: 'user', uuid: `${tag}-${i}`, timestamp: '2026-09-01T10:00:00.000Z',
  message: { role: 'user', content: [{ type: 'text', text: `${tag} turn ${i} ${'x'.repeat(200)}` }] },
})).join('\n') + '\n';

// CTM's additive archive copy, built by the real codec, content-addressed under the data dir (the shape the
// archiver itself writes). Returns { path, bytes, archiveSha256, frames, sha256, size }.
async function makeArchive(provider, body) {
  const src = path.join(scratch, `src-${(seq += 1)}`);
  fs.writeFileSync(src, body);
  const tmp = path.join(scratch, `arc-${seq}.zst`);
  const res = await compressToFrames(src, tmp, Buffer.byteLength(body));
  const final = path.join(dataDir, 'transcript-archive', provider, res.sha256.slice(0, 2), `${res.sha256}.zst`);
  fs.mkdirSync(path.dirname(final), { recursive: true });
  fs.renameSync(tmp, final);
  fs.rmSync(src);
  return { path: final, bytes: res.archiveBytes, archiveSha256: res.archiveSha256, frames: res.frames, sha256: res.sha256, size: res.size };
}

// The legacy world's own `<source>.zst` sibling (removed after the original is verified back).
async function makeSiblingArchive(sourcePath, body) {
  const src = path.join(scratch, `src-${(seq += 1)}`);
  fs.writeFileSync(src, body);
  const tmp = path.join(scratch, `sib-${seq}.zst`);
  const res = await compressToFrames(src, tmp, Buffer.byteLength(body));
  const sibling = `${sourcePath}.zst`;
  fs.mkdirSync(path.dirname(sibling), { recursive: true });
  fs.renameSync(tmp, sibling);
  fs.rmSync(src);
  return { path: sibling, bytes: res.archiveBytes, archiveSha256: res.archiveSha256, frames: res.frames, sha256: res.sha256, size: res.size };
}

function rowFor({
  sourcePath, provider, memberKind = 'main', unitId, state, size, sha, mtimeMs, archive = null,
  archivePath, archiveSha256, archiveBytes, frames, trashPath = '', stateChangedAt = NOW, lastError = '',
}) {
  return {
    source_path: sourcePath,
    provider,
    member_kind: memberKind,
    unit_id: unitId,
    ctm_session_id: '',
    state,
    size_bytes: size,
    sha256: sha,
    source_mtime_ms: mtimeMs,
    source_dev: '1',
    source_ino: '1',
    pin_path: '',
    archive_path: archivePath !== undefined ? archivePath : (archive ? archive.path : ''),
    archive_bytes: archiveBytes !== undefined ? archiveBytes : (archive ? archive.bytes : 0),
    archive_sha256: archiveSha256 !== undefined ? archiveSha256 : (archive ? archive.archiveSha256 : ''),
    frames_json: frames !== undefined ? frames : (archive ? JSON.stringify(archive.frames) : '[]'),
    trash_path: trashPath,
    last_verified_at_ms: 0,
    state_changed_at_ms: stateChangedAt,
    last_error: lastError,
  };
}

const rootFor = (provider) => (provider === 'claude' ? projectsRoot : provider === 'codex' ? codexDir : memdaDir);

// One legacy unit, one manifest row per file. `phase: 'trash'` = the original was moved into the trash
// (row `original_trashed`, trash_path set); `phase: 'cold'` = the grace purge unlinked the trash copy
// (row `cold`, no trash copy left). Both keep CTM's own archive under the data dir.
async function seedUnit(ctxStore, { provider, unitId, files, phase, mtimeMs, tag = unitId }) {
  const dir = path.join(trashRoot, `2026-01-01T00-00-00-000Z-${tag}`);
  const entries = [];
  const rows = [];
  const paths = {};
  for (const file of files) {
    const sourcePath = path.join(rootFor(provider), file.rel);
    const body = Buffer.from(file.body);
    const archive = await makeArchive(provider, body);
    let trashPath = '';
    if (phase === 'trash') {
      trashPath = path.join(dir, 'root', file.rel);
      writeAt(trashPath, body);
      entries.push({ originalPath: sourcePath, trashPath, bytes: body.length });
    }
    rows.push(rowFor({
      sourcePath, provider, memberKind: file.memberKind || 'main', unitId,
      state: phase === 'trash' ? 'original_trashed' : 'cold',
      size: body.length, sha: archive.sha256, mtimeMs, archive, trashPath,
    }));
    paths[file.key || file.rel] = { sourcePath, sha: archive.sha256, size: body.length, archivePath: archive.path, trashPath, how: phase };
  }
  if (phase === 'trash') writeTrashManifest(dir, entries);
  manifest.applyArchiveRows(ctxStore.db, { upserts: rows, deletes: [] });
  return { unitId, provider, dir, entries, paths, mtimeMs };
}

function writeTrashManifest(dir, entries) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(
    { trashedAt: new Date(NOW).toISOString(), reason: 'archived', ctmSessionId: '', entries }, null, 2,
  ));
}

// Every trash manifest under trashRoot, flattened (the "trash manifests pruned" check).
function trashManifestEntries() {
  const out = [];
  for (const name of fs.existsSync(trashRoot) ? fs.readdirSync(trashRoot) : []) {
    const file = path.join(trashRoot, name, 'manifest.json');
    if (!fs.existsSync(file)) continue;
    for (const entry of JSON.parse(fs.readFileSync(file, 'utf8')).entries || []) out.push({ dir: name, ...entry });
  }
  return out;
}

const recoveryOpts = (ctxStore, extra = {}) => ({
  isPrimary: true, store: ctxStore.store, dataDir, trashRoot, projectsRoot,
  // The healthy fixture owns its own capacity: the real fs.promises methods, with statfs pinned to healthyStatfs, so
  // no case's verdict depends on the ambient filesystem. Declared before ...extra: a case that wants a real or
  // hostile disk passes its own `fs` and wins.
  fs: Object.assign({}, fs.promises, { statfs: healthyStatfs }), ...extra,
});

// An fs whose every call is recorded, for the "non-primary touches nothing" contract.
function spyFsp() {
  const calls = [];
  const base = fs.promises;
  const spied = new Proxy({}, {
    get: (_target, name) => {
      const value = base[name];
      if (typeof value !== 'function') return value;
      return (...args) => { calls.push(String(name)); return value(...args); };
    },
  });
  return { fsp: spied, calls };
}

const healthyStatfs = async () => ({ bavail: BigInt(1) << BigInt(40), bsize: BigInt(1) });

test('3 trash units + 3 cold units come back in one call, byte-identical at their recorded mtime, rows hot, trash manifests pruned', async () => {
  const ctxStore = makeStore();
  const claudeTrash = await seedUnit(ctxStore, {
    provider: 'claude', unitId: uuid(1), phase: 'trash', tag: 'claude-trash', mtimeMs: NOW - 30 * DAY,
    files: [
      { key: 'live', rel: `${uuid(1)}.jsonl`, body: claudeBody('ct-1') },
      { key: 'sub', rel: `${uuid(1)}/subagents/x.jsonl`, memberKind: 'subagent', body: claudeBody('ct-sub', 2) },
    ],
  });
  const codexTrash = await seedUnit(ctxStore, {
    provider: 'codex', unitId: uuid(2), phase: 'trash', tag: 'codex-trash', mtimeMs: NOW - 20 * DAY,
    files: [{ key: 'rollout', rel: `2026/09/01/rollout-2026-09-01T10-00-00-${uuid(2)}.jsonl`, body: `${'codex trash line\n'.repeat(40)}` }],
  });
  const memdaTrash = await seedUnit(ctxStore, {
    provider: 'memda', unitId: uuid(3), phase: 'trash', tag: 'memda-trash', mtimeMs: NOW - 10 * DAY,
    files: [{ key: 'log', rel: `${uuid(3)}.jsonl`, body: `${'memda trash line\n'.repeat(40)}` }],
  });
  const claudeCold = await seedUnit(ctxStore, {
    provider: 'claude', unitId: uuid(4), phase: 'cold', tag: 'claude-cold', mtimeMs: NOW - 40 * DAY,
    files: [
      { key: 'live', rel: `${uuid(4)}.jsonl`, body: claudeBody('cc-1') },
      { key: 'sub', rel: `${uuid(4)}/subagents/y.jsonl`, memberKind: 'subagent', body: claudeBody('cc-sub', 2) },
    ],
  });
  const codexCold = await seedUnit(ctxStore, {
    provider: 'codex', unitId: uuid(5), phase: 'cold', tag: 'codex-cold', mtimeMs: NOW - 50 * DAY,
    files: [{ key: 'rollout', rel: `2026/09/02/rollout-2026-09-02T10-00-00-${uuid(5)}.jsonl`, body: `${'codex cold line\n'.repeat(60)}` }],
  });
  const memdaCold = await seedUnit(ctxStore, {
    provider: 'memda', unitId: uuid(6), phase: 'cold', tag: 'memda-cold', mtimeMs: NOW - 60 * DAY,
    files: [{ key: 'log', rel: `${uuid(6)}.jsonl`, body: `${'memda cold line\n'.repeat(60)}` }],
  });
  const units = [claudeTrash, codexTrash, memdaTrash, claudeCold, codexCold, memdaCold];
  const recorded = new Map();
  for (const unit of units) {
    for (const [key, entry] of Object.entries(unit.paths)) {
      recorded.set(entry.sourcePath, { mtimeMs: Number(rowOf(ctxStore.db, entry.sourcePath).source_mtime_ms), sha: entry.sha, size: entry.size });
      assert.equal(fs.existsSync(entry.sourcePath), false, `${entry.sourcePath} starts absent`);
      assert.ok(recorded.get(entry.sourcePath).mtimeMs < NOW - DAY, 'the fixture recorded the provider-side mtime');
    }
  }
  const coldBytes = [claudeCold, codexCold, memdaCold].flatMap((u) => Object.values(u.paths)).reduce((n, e) => n + e.size, 0);
  const trashEntriesBefore = trashManifestEntries().length;
  assert.equal(trashEntriesBefore, 4, 'fixture setup: four files sit in the trash');

  const result = await archiver.restoreRemovedOriginals(recoveryOpts(ctxStore));

  assert.equal(result.skipped, '');
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.targetExists, []);
  assert.equal(result.restoredUnits, 6);
  assert.equal(result.restoredFiles, 8);
  assert.equal(result.linkedFromTrash, 4, 'the four trashed members are linked back (zero bytes decoded)');
  assert.equal(result.decodedBytes, coldBytes, 'the four cold members are decoded');
  for (const unit of units) {
    for (const entry of Object.values(unit.paths)) {
      const st = fs.statSync(entry.sourcePath);
      const before = recorded.get(entry.sourcePath);
      assert.equal(shaOf(entry.sourcePath), before.sha, `${entry.sourcePath} sha256 = the row's sha256`);
      assert.ok(Math.abs(st.mtimeMs - before.mtimeMs) <= 1, `${entry.sourcePath} mtimeMs = source_mtime_ms (${st.mtimeMs} vs ${before.mtimeMs})`);
      const row = rowOf(ctxStore.db, entry.sourcePath);
      assert.equal(row.state, 'hot', `${entry.sourcePath} row is hot`);
      assert.equal(row.sha256, before.sha);
    }
  }
  for (const entry of trashManifestEntries()) {
    const restored = units.flatMap((u) => Object.values(u.paths)).some((e) => e.sourcePath === entry.originalPath);
    assert.equal(restored, false, `the trash manifest no longer lists ${entry.originalPath}`);
  }
  assert.equal(fs.readdirSync(codexTrash.dir).join(','), 'manifest.json', 'the emptied trash dir keeps only its manifest');
});

test('an occupied source_path holding other bytes is reported and left alone with both of its copies', async () => {
  const ctxStore = makeStore();
  const unit = await seedUnit(ctxStore, {
    provider: 'claude', unitId: uuid(10), phase: 'trash', tag: 'occupied', mtimeMs: NOW - 30 * DAY,
    files: [
      { key: 'live', rel: `${uuid(10)}.jsonl`, body: claudeBody('occ') },
      { key: 'bak', rel: `${uuid(10)}.jsonl.bak`, memberKind: 'bak', body: claudeBody('occ-bak', 2) },
    ],
  });
  const occupied = unit.paths.live.sourcePath;
  writeAt(occupied, 'a newer, different transcript\n');
  const occupiedBefore = fs.readFileSync(occupied);
  const trashBefore = fs.readFileSync(unit.paths.live.trashPath);
  const archiveBefore = fs.readFileSync(unit.paths.live.archivePath);
  const rowBefore = rowOf(ctxStore.db, occupied);

  const result = await archiver.restoreRemovedOriginals(recoveryOpts(ctxStore));

  assert.deepEqual(result.targetExists, [occupied]);
  assert.deepEqual(result.failed, []);
  assert.equal(result.restoredUnits, 1);
  assert.equal(result.restoredFiles, 1);
  assert.deepEqual(fs.readFileSync(occupied), occupiedBefore, 'the occupied file is byte-identical');
  assert.deepEqual(fs.readFileSync(unit.paths.live.trashPath), trashBefore, 'the trash copy is untouched');
  assert.deepEqual(fs.readFileSync(unit.paths.live.archivePath), archiveBefore, 'the archive is untouched');
  const rowAfter = rowOf(ctxStore.db, occupied);
  assert.equal(rowAfter.state, rowBefore.state);
  assert.equal(rowAfter.trash_path, rowBefore.trash_path);
  assert.equal(rowAfter.archive_path, rowBefore.archive_path);
  assert.equal(rowOf(ctxStore.db, unit.paths.bak.sourcePath).state, 'hot', 'the other member still comes back');
});

test('free space below floor + need defers every cold unit while the trash units still come back', async () => {
  const ctxStore = makeStore();
  const trashUnits = [];
  for (let i = 0; i < 3; i += 1) {
    trashUnits.push(await seedUnit(ctxStore, {
      provider: 'codex', unitId: uuid(20 + i), phase: 'trash', tag: `t20-${i}`, mtimeMs: NOW - (10 + i) * DAY,
      files: [{ key: 'rollout', rel: `2026/09/0${i + 1}/rollout-2026-09-0${i + 1}T10-00-00-${uuid(20 + i)}.jsonl`, body: `${'trash line\n'.repeat(50 + i)}` }],
    }));
  }
  const coldUnits = [];
  for (let i = 0; i < 3; i += 1) {
    coldUnits.push(await seedUnit(ctxStore, {
      provider: 'codex', unitId: uuid(30 + i), phase: 'cold', tag: `c30-${i}`, mtimeMs: NOW - (5 + i) * DAY,
      files: [{ key: 'rollout', rel: `2026/08/0${i + 1}/rollout-2026-08-0${i + 1}T10-00-00-${uuid(30 + i)}.jsonl`, body: `${'cold line\n'.repeat(70 + i)}` }],
    }));
  }
  // Cold units are processed newest-first: the first probe is the newest cold unit's own need.
  const first = coldUnits[0];
  const need = Object.values(first.paths).reduce((n, e) => n + e.size, 0);
  let probes = 0;
  const fsp = Object.assign({}, fs.promises, {
    statfs: async () => {
      probes += 1;
      return probes === 1
        ? { bavail: BigInt(archiver.RESTORE_FLOOR_BYTES + need - 1), bsize: BigInt(1) }
        : { bavail: BigInt(1), bsize: BigInt(0) };
    },
  });

  const result = await archiver.restoreRemovedOriginals(recoveryOpts(ctxStore, { fs: fsp }));

  assert.equal(result.deferredLowDisk, 1);
  assert.equal(probes, 1, 'the phase stops at the first unit the floor refuses');
  assert.equal(result.restoredUnits, 3);
  assert.equal(result.restoredFiles, 3);
  assert.deepEqual(result.failed, []);
  for (const unit of trashUnits) {
    for (const entry of Object.values(unit.paths)) assert.equal(rowOf(ctxStore.db, entry.sourcePath).state, 'hot');
  }
  for (const unit of coldUnits) {
    for (const entry of Object.values(unit.paths)) {
      assert.equal(rowOf(ctxStore.db, entry.sourcePath).state, 'cold');
      assert.equal(fs.existsSync(entry.sourcePath), false);
    }
  }
});

test('maxDecodeBytes stops the cold phase mid-list and a second call continues without restoring anything twice', async () => {
  const ctxStore = makeStore();
  const coldUnits = [];
  for (let i = 0; i < 3; i += 1) {
    coldUnits.push(await seedUnit(ctxStore, {
      provider: 'memda', unitId: uuid(40 + i), phase: 'cold', tag: `c40-${i}`, mtimeMs: NOW - (i + 1) * DAY,
      files: [{ key: 'log', rel: `${uuid(40 + i)}.jsonl`, body: `${`memda line ${i}\n`.repeat(80)}` }],
    }));
  }
  const sizes = coldUnits.map((u) => Object.values(u.paths)[0].size);
  assert.equal(new Set(sizes).size, 1, 'fixture: equal sizes make the budget arithmetic exact');
  const one = sizes[0];

  const first = await archiver.restoreRemovedOriginals(recoveryOpts(ctxStore, { maxDecodeBytes: one + 10 }));
  assert.equal(first.restoredUnits, 1, 'exactly one cold unit fits the budget');
  assert.equal(first.restoredFiles, 1);
  assert.equal(first.decodedBytes, one);
  assert.equal(first.deferredLowDisk, 0);
  assert.deepEqual(first.failed, []);
  for (const unit of coldUnits.slice(1)) {
    for (const entry of Object.values(unit.paths)) {
      assert.equal(rowOf(ctxStore.db, entry.sourcePath).state, 'cold');
      assert.equal(fs.existsSync(entry.sourcePath), false);
    }
  }

  const second = await archiver.restoreRemovedOriginals(recoveryOpts(ctxStore, { maxDecodeBytes: one + 10 }));
  assert.equal(second.restoredUnits, 1, 'the next call continues where the budget stopped');
  assert.equal(second.decodedBytes, one);
  const third = await archiver.restoreRemovedOriginals(recoveryOpts(ctxStore, { maxDecodeBytes: one + 10 }));
  assert.equal(third.restoredUnits, 1);
  const fourth = await archiver.restoreRemovedOriginals(recoveryOpts(ctxStore, { maxDecodeBytes: one + 10 }));
  assert.equal(fourth.restoredUnits, 0, 'nothing is restored twice');
  assert.equal(fourth.restoredFiles, 0);
  assert.equal(fourth.decodedBytes, 0);
  for (const unit of coldUnits) {
    for (const entry of Object.values(unit.paths)) {
      assert.equal(shaOf(entry.sourcePath), entry.sha);
      assert.equal(rowOf(ctxStore.db, entry.sourcePath).state, 'hot');
    }
  }
});

test('a `cold` unit larger than the whole decode budget runs alone instead of stalling the phase', async () => {
  const ctxStore = makeStore();
  const coldUnits = [];
  for (let i = 0; i < 3; i += 1) {
    coldUnits.push(await seedUnit(ctxStore, {
      provider: 'memda', unitId: uuid(80 + i), phase: 'cold', tag: `c80-${i}`, mtimeMs: NOW - (i + 1) * DAY,
      // unit 0 is the newest source (phase B order is mtime_desc) and far larger than the whole budget.
      files: [{ key: 'log', rel: `${uuid(80 + i)}.jsonl`, body: claudeBody(`a6a-${i}`, i === 0 ? 400 : 4) }],
    }));
  }
  const sizes = coldUnits.map((u) => Object.values(u.paths)[0].size);
  assert.ok(sizes[0] > sizes[1] * 10, 'fixture: the newest unit is far larger than the others');
  assert.equal(sizes[1], sizes[2], 'fixture: the two smaller units have the same size');
  const small = sizes[1];
  const budget = small + 1; // one small unit fits; the oversized unit alone exceeds the whole budget
  assert.ok(sizes[0] > budget, 'fixture: the oversized unit alone exceeds the budget');
  assert.ok(small * 2 > budget, 'fixture: two small units do not both fit');

  const first = await archiver.restoreRemovedOriginals(recoveryOpts(ctxStore, { maxDecodeBytes: budget }));
  assert.deepEqual(first.failed, []);
  assert.equal(first.restoredUnits, 1, 'the oversized unit runs alone instead of stalling the phase');
  assert.equal(first.restoredFiles, 1);
  assert.equal(first.decodedBytes, sizes[0], 'and it decoded exactly its own bytes');
  for (const unit of coldUnits.slice(1)) {
    for (const entry of Object.values(unit.paths)) {
      assert.equal(rowOf(ctxStore.db, entry.sourcePath).state, 'cold', 'the units behind it wait for the next call');
      assert.equal(fs.existsSync(entry.sourcePath), false);
    }
  }

  const second = await archiver.restoreRemovedOriginals(recoveryOpts(ctxStore, { maxDecodeBytes: budget }));
  assert.equal(second.restoredUnits, 1, 'the next call continues where the budget stopped');
  assert.equal(second.decodedBytes, small);
  for (const entry of Object.values(coldUnits[2].paths)) {
    assert.equal(rowOf(ctxStore.db, entry.sourcePath).state, 'cold');
    assert.equal(fs.existsSync(entry.sourcePath), false);
  }

  const third = await archiver.restoreRemovedOriginals(recoveryOpts(ctxStore, { maxDecodeBytes: budget }));
  assert.equal(third.restoredUnits, 1);
  assert.equal(third.decodedBytes, small);

  const fourth = await archiver.restoreRemovedOriginals(recoveryOpts(ctxStore, { maxDecodeBytes: budget }));
  assert.equal(fourth.restoredUnits, 0, 'nothing is restored twice');
  assert.equal(fourth.restoredFiles, 0);
  assert.equal(fourth.decodedBytes, 0);
  for (const unit of coldUnits) {
    for (const entry of Object.values(unit.paths)) {
      assert.equal(shaOf(entry.sourcePath), entry.sha, `${entry.sourcePath} is byte-identical`);
      assert.equal(rowOf(ctxStore.db, entry.sourcePath).state, 'hot');
    }
  }
});

test('the sibling .zst is unlinked when its bytes match archive_sha256 and kept otherwise', async () => {
  const ctxStore = makeStore();

  // Case A: CTM's own sibling copy is the row's archive -- verified, then removed.
  const idA = uuid(50);
  const rollA = path.join(codexDir, '2026', '07', '01', `rollout-2026-07-01T10-00-00-${idA}.jsonl`);
  const bodyA = `${'sibling A line\n'.repeat(90)}`;
  const sibA = await makeSiblingArchive(rollA, bodyA);
  manifest.applyArchiveRows(ctxStore.db, {
    upserts: [rowFor({
      sourcePath: rollA, provider: 'codex', unitId: idA, state: 'cold', size: Buffer.byteLength(bodyA),
      sha: sibA.sha256, mtimeMs: NOW - 30 * DAY, archive: sibA,
    })],
    deletes: [],
  });

  // Case B: the same shape, but the recorded archive_sha256 is not this file's -- CTM cannot prove it is
  // its own copy, so the sibling stays.
  const idB = uuid(51);
  const rollB = path.join(codexDir, '2026', '07', '02', `rollout-2026-07-02T10-00-00-${idB}.jsonl`);
  const bodyB = `${'sibling B line\n'.repeat(90)}`;
  const sibB = await makeSiblingArchive(rollB, bodyB);
  const wrongSha = crypto.createHash('sha256').update('not these bytes').digest('hex');
  const sibBBytes = fs.readFileSync(`${rollB}.zst`);
  manifest.applyArchiveRows(ctxStore.db, {
    upserts: [rowFor({
      sourcePath: rollB, provider: 'codex', unitId: idB, state: 'cold', size: Buffer.byteLength(bodyB),
      sha: sibB.sha256, mtimeMs: NOW - 29 * DAY, archive: sibB, archiveSha256: wrongSha,
    })],
    deletes: [],
  });

  const result = await archiver.restoreRemovedOriginals(recoveryOpts(ctxStore));

  assert.deepEqual(result.failed, []);
  assert.equal(result.restoredUnits, 2);
  assert.equal(shaOf(rollA), sibA.sha256, 'case A: the original is byte-identical to the row sha256');
  assert.equal(fs.existsSync(`${rollA}.zst`), false, 'case A: the verified sibling is unlinked');
  const rowA = rowOf(ctxStore.db, rollA);
  assert.equal(rowA.state, 'hot');
  assert.equal(rowA.archive_path, '');
  assert.equal(rowA.archive_bytes, 0);
  assert.equal(rowA.archive_sha256, '');
  assert.equal(rowA.frames_json, '[]');

  assert.equal(shaOf(rollB), sibB.sha256, 'case B: the original is restored just the same');
  assert.equal(fs.existsSync(`${rollB}.zst`), true, 'case B: a sibling CTM cannot prove it wrote is kept');
  assert.deepEqual(fs.readFileSync(`${rollB}.zst`), sibBBytes, 'case B: and it is byte-identical');
  const rowB = rowOf(ctxStore.db, rollB);
  assert.equal(rowB.state, 'hot');
  assert.equal(rowB.archive_path, `${rollB}.zst`, 'case B: the row still points at the sibling');
  assert.equal(rowB.archive_sha256, wrongSha);
  assert.notEqual(rowB.frames_json, '[]');
});

test('a non-primary instance returns not_primary and makes no filesystem call at all', async () => {
  const ctxStore = makeStore();
  const unit = await seedUnit(ctxStore, {
    provider: 'claude', unitId: uuid(60), phase: 'trash', tag: 'nonprimary', mtimeMs: NOW - 30 * DAY,
    files: [{ key: 'live', rel: `${uuid(60)}.jsonl`, body: claudeBody('np') }],
  });
  const trashPath = path.join(unit.dir, 'root', `${uuid(60)}.jsonl`);
  const spy = spyFsp();

  const result = await archiver.restoreRemovedOriginals({ ...recoveryOpts(ctxStore, { isPrimary: false, fs: spy.fsp }) });

  assert.equal(result.skipped, 'not_primary');
  assert.deepEqual(spy.calls, [], 'not one filesystem call');
  assert.equal(result.restoredUnits, 0);
  assert.equal(result.restoredFiles, 0);
  assert.equal(result.linkedFromTrash, 0);
  assert.equal(result.decodedBytes, 0);
  assert.equal(result.deferredLowDisk, 0);
  assert.deepEqual(result.targetExists, []);
  assert.deepEqual(result.failed, []);
  assert.equal(fs.existsSync(unit.paths.live.sourcePath), false);
  assert.equal(fs.existsSync(trashPath), true, 'the trash copy is untouched');
  assert.equal(rowOf(ctxStore.db, unit.paths.live.sourcePath).state, 'original_trashed');
});

test('abused world (occupied targets, corrupt archives, mismatched trash copies, a disk that drops) -- counters exact, hostiles untouched', async () => {
  const ctxStore = makeStore();
  const intact = [];
  const occupied = [];
  const corrupt = [];
  const mismatched = [];
  const rows = [];
  // 50 units, newest source first: 10 occupied targets, 5 corrupt archives, 35 intact.
  for (let i = 0; i < 50; i += 1) {
    const id = uuid(100 + i);
    const sourcePath = path.join(codexDir, '2026', '06', String((i % 28) + 1).padStart(2, '0'), `rollout-2026-06-${String((i % 28) + 1).padStart(2, '0')}T10-00-00-${id}.jsonl`);
    const body = Buffer.from(`${'meta line ' + i + '\n'.repeat(1)}`.padEnd(300 + i * 7, 'q'));
    const archive = await makeArchive('codex', body);
    const mtimeMs = NOW - i * DAY;
    const row = rowFor({
      sourcePath, provider: 'codex', unitId: id, state: 'cold', size: body.length, sha: archive.sha256, mtimeMs, archive,
    });
    if (i < 10) {
      writeAt(sourcePath, `different bytes for unit ${i}\n`);
      occupied.push({ sourcePath, bytes: fs.readFileSync(sourcePath), archivePath: archive.path, archiveBytes: fs.readFileSync(archive.path), row });
    } else if (i < 15) {
      const bytes = fs.readFileSync(archive.path);
      bytes[Math.floor(bytes.length / 2)] ^= 0xff;
      fs.writeFileSync(archive.path, bytes);
      corrupt.push({ sourcePath, archivePath: archive.path, archiveBytes: fs.readFileSync(archive.path), row });
    } else {
      intact.push({ sourcePath, sha: archive.sha256, archivePath: archive.path });
    }
    rows.push(row);
  }
  // ...and 5 units whose trash copy no longer matches the row (a foreign edit under the trash dir).
  for (let i = 0; i < 5; i += 1) {
    const id = uuid(400 + i);
    const sourcePath = path.join(codexDir, '2026', '05', `rollout-2026-05-0${i + 1}T10-00-00-${id}.jsonl`);
    const dir = path.join(trashRoot, `2026-01-01T00-00-00-000Z-mm${i}`);
    const trashPath = path.join(dir, 'root', `${id}.jsonl`);
    writeAt(trashPath, 'a much longer foreign body than the manifest recorded\n'.repeat(20));
    writeTrashManifest(dir, [{ originalPath: sourcePath, trashPath, bytes: 12 }]);
    const row = rowFor({
      sourcePath, provider: 'codex', unitId: id, state: 'original_trashed', size: 12,
      sha: crypto.createHash('sha256').update('twelve bytes').digest('hex'), mtimeMs: NOW - (50 + i) * DAY,
      archivePath: '', frames: '[]', trashPath,
    });
    mismatched.push({ sourcePath, trashPath, bytes: fs.readFileSync(trashPath), row });
    rows.push(row);
  }
  manifest.applyArchiveRows(ctxStore.db, { upserts: rows, deletes: [] });

  let probes = 0;
  const fsp = Object.assign({}, fs.promises, {
    statfs: async () => {
      probes += 1;
      return probes <= 25 ? { bavail: BigInt(1) << BigInt(40), bsize: BigInt(1) } : { bavail: BigInt(0), bsize: BigInt(1) };
    },
  });

  const first = await archiver.restoreRemovedOriginals(recoveryOpts(ctxStore, { fs: fsp }));
  // Phase A: the five mismatched trash copies fail. Phase B (newest source mtime first): ten occupied
  // targets, five corrupt archives, then intact units 15..24 -- probe 26 is unit 25, where the disk drops.
  assert.equal(first.restoredUnits, 10, 'the ten intact units before the drop come back');
  assert.equal(first.restoredFiles, 10);
  assert.equal(first.linkedFromTrash, 0);
  assert.equal(first.targetExists.length, 10, 'the occupied targets are reported, never restored');
  assert.equal(first.failed.length, 10, 'five corrupt archives and five mismatched trash copies');
  assert.equal(first.deferredLowDisk, 1, 'the disk drop stops the phase once');
  assert.equal(probes, 26, 'and it stops at the twenty-sixth probe');

  const second = await archiver.restoreRemovedOriginals(recoveryOpts(ctxStore, { fs: Object.assign({}, fs.promises, { statfs: healthyStatfs }) }));
  assert.equal(second.restoredUnits, 25, 'the next call finishes the intact units');
  assert.equal(second.failed.length, 10, 'the hostile units fail again, exactly the same way');
  assert.equal(second.targetExists.length, 10);
  assert.equal(second.deferredLowDisk, 0);

  for (const unit of intact) {
    assert.equal(fs.existsSync(unit.sourcePath), true);
    assert.equal(shaOf(unit.sourcePath), unit.sha, `${unit.sourcePath} restored exactly once`);
    assert.equal(rowOf(ctxStore.db, unit.sourcePath).state, 'hot');
  }
  for (const unit of occupied) {
    assert.deepEqual(fs.readFileSync(unit.sourcePath), unit.bytes, 'the occupied file is byte-identical');
    assert.deepEqual(fs.readFileSync(unit.archivePath), unit.archiveBytes, 'its archive is byte-identical');
    assert.equal(rowOf(ctxStore.db, unit.sourcePath).state, 'cold', 'its row is untouched');
  }
  for (const unit of corrupt) {
    assert.equal(fs.existsSync(unit.sourcePath), false, 'a corrupt archive restores nothing');
    assert.deepEqual(fs.readFileSync(unit.archivePath), unit.archiveBytes, 'and its archive is byte-identical');
    assert.equal(rowOf(ctxStore.db, unit.sourcePath).state, 'cold');
  }
  for (const unit of mismatched) {
    assert.equal(fs.existsSync(unit.sourcePath), false);
    assert.deepEqual(fs.readFileSync(unit.trashPath), unit.bytes, 'the mismatched trash copy is byte-identical');
    assert.equal(rowOf(ctxStore.db, unit.sourcePath).state, 'original_trashed');
    assert.equal(rowOf(ctxStore.db, unit.sourcePath).trash_path, unit.row.trash_path);
  }
  for (const unit of [...occupied, ...corrupt]) {
    assert.equal(rowOf(ctxStore.db, unit.sourcePath).archive_path, unit.row.archive_path, 'no failed unit lost its archive reference');
  }
  const strays = [];
  for (const dir of [projectsRoot, codexDir, memdaDir, dataDir]) {
    for (const name of fs.readdirSync(dir, { recursive: true })) if (String(name).includes('restore-tmp')) strays.push(String(name));
  }
  assert.deepEqual(strays, [], 'no failed decode leaves a temp file behind');
});

test('the archive cycle carries restoredOriginals and does not re-archive what it just restored', async () => {
  const ctxStore = makeStore();
  const unit = await seedUnit(ctxStore, {
    provider: 'claude', unitId: uuid(70), phase: 'trash', tag: 'cycle', mtimeMs: NOW - 30 * DAY,
    files: [
      { key: 'live', rel: `${uuid(70)}.jsonl`, body: claudeBody('cyc') },
      { key: 'bak', rel: `${uuid(70)}.jsonl.bak`, memberKind: 'bak', body: claudeBody('cyc-bak', 2) },
    ],
  });

  const result = await archiver.runArchiveCycle({
    isPrimary: true, store: ctxStore.store, projectsRoot, dataDir, codexSessionsDir: codexDir, memdaSessionsDir: memdaDir,
    trashRoot, minBytes: 0, reserveBytes: 0, now: () => NOW, maxUnits: 5, scanLimit: 100, recover: false,
  });

  assert.ok(result.restoredOriginals, 'the cycle result carries restoredOriginals');
  assert.equal(result.restoredOriginals.restoredUnits, 1);
  assert.equal(result.restoredOriginals.restoredFiles, 2);
  assert.equal(result.restoredOriginals.linkedFromTrash, 2);
  assert.equal(result.restoredOriginals.deferredLowDisk, 0);
  assert.equal(result.archived, 0, 'a restored original is not re-archived in the same cycle');
  for (const entry of Object.values(unit.paths)) {
    assert.equal(shaOf(entry.sourcePath), entry.sha);
    assert.equal(rowOf(ctxStore.db, entry.sourcePath).state, 'hot');
  }
  assert.equal(typeof archiver.restoreRemovedOriginals, 'function');
  assert.equal(archiver.RESTORE_FLOOR_BYTES, 10 * 1024 * 1024 * 1024);
  assert.equal(archiver.RESTORE_MAX_DECODE_BYTES, 4 * 1024 * 1024 * 1024);
  assert.equal(archiver.RESTORE_MAX_UNITS, 200);
});

// The failed run's own free-space reading was not recorded -- this case claims nothing about it;
// a controlled low-space diagnostic reproduced exactly those three failures under the ambient statfs.
// the healthy cases above call `recoveryOpts(ctxStore)` and so inherit whatever capacity the HOST happens to
// report -- a real `statfs` against a real filesystem. On a host with more than RESTORE_FLOOR_BYTES free they
// pass; on a host (or in a container/VFS mount) below the floor the same rows are deferred as low disk and the
// cases fail for a reason that has nothing to do with the behavior they assert. A healthy fixture must supply
// the capacity its own contract depends on. This case pins that by making the AMBIENT capacity 1 byte: the
// default-fixture call must still restore the unit, which is only true when the shared healthy fixture injects
// its own capacity. It does NOT say production should ignore disk space -- the real low-disk
// contract, and the floor itself is untouched.
test('healthy recovery fixture is independent of ambient filesystem capacity', async (t) => {
  const ctxStore = makeStore();
  const unit = await seedUnit(ctxStore, {
    provider: 'memda', unitId: uuid(90), phase: 'cold', tag: 'ambient-capacity', mtimeMs: NOW - 55 * DAY,
    files: [{ key: 'log', rel: `${uuid(90)}.jsonl`, body: `${'memda ambient line\n'.repeat(75)}` }],
  });
  const entry = unit.paths.log;
  assert.equal(fs.existsSync(entry.sourcePath), false, 'the fixture starts cold: the original is absent');
  assert.ok(Number(rowOf(ctxStore.db, entry.sourcePath).source_mtime_ms) < NOW - DAY, 'the fixture recorded the provider-side mtime');

  // Ambient capacity is only overridden AFTER the fixture bytes are on disk, and is restored by t.after even
  // when an assertion below throws -- the real fs.promises.statfs is never left intercepted.
  const ambientStatfs = fs.promises.statfs;
  t.after(() => { fs.promises.statfs = ambientStatfs; });
  let ambientCalls = 0;
  fs.promises.statfs = async () => {
    ambientCalls += 1;
    return { bavail: BigInt(1), bsize: BigInt(1) };
  };

  const result = await archiver.restoreRemovedOriginals(recoveryOpts(ctxStore));

  assert.equal(result.restoredUnits, 1, 'the healthy fixture restores its unit whatever the ambient capacity is');
  assert.equal(result.restoredFiles, 1);
  assert.equal(result.decodedBytes, entry.size, 'the real archive is decoded, once');
  assert.equal(result.deferredLowDisk, 0, 'a healthy fixture is never deferred for low disk');
  assert.equal(result.skipped, '');
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.targetExists, []);
  assert.equal(shaOf(entry.sourcePath), entry.sha, 'the restored original is byte-identical to the row sha256');
  assert.equal(rowOf(ctxStore.db, entry.sourcePath).state, 'hot', 'and its row is hot');
  assert.equal(ambientCalls, 0, 'the shared healthy fixture supplies its own capacity, so the ambient statfs is never consulted');
});
