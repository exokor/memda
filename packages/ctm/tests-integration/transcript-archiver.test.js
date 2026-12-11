'use strict';

// Session transcript storage and resume-from-database.
// Discovery from disk, archive, grace purge, scrub and boot recovery. Integration tier: real SQLite
// (:memory: manifest plus one migrated clone), real hard links, real zstd. Every path lives under os.tmpdir().

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { ensureSessionDurabilitySchema } = require('../lib/migrations/v33-session-durability');
const { renameImportSkippedStatus } = require('../lib/migrations/v34-import-skipped-status');
const manifest = require('../lib/transcript-manifest-store');
const archiver = require('../lib/transcript-archiver');
const { verifyArchive } = require('../lib/transcript-archive-codec');
const { statTranscript } = require('../lib/transcript-source');
const { runTranscriptGuard } = require('../lib/transcript-archive-client');
const { createProcessHostedWorker } = require('../lib/process-hosted-worker');
const giant = require('../lib/giant-session-lifecycle');
const guardJob = require('../lib/transcript-guard-job');
const { withClonedDb } = require('../tests/helpers/temp-db');

const Database = loadSqliteDriver({ source: 'transcript-archiver-test' });
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const opened = [];
let scratch;
let projectsRoot;
let dataDir;
let codexDir;
let memdaDir;
let trashRoot;

test.before(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-transcript-archiver-'));
});
test.after(() => {
  for (const db of opened) db.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});
test.beforeEach(() => {
  const root = fs.mkdtempSync(path.join(scratch, 'case-'));
  projectsRoot = path.join(root, 'projects');
  dataDir = path.join(root, 'data');
  codexDir = path.join(root, 'codex-sessions');
  memdaDir = path.join(root, 'memda-sessions');
  trashRoot = path.join(root, 'trash');
  for (const dir of [projectsRoot, dataDir, codexDir, memdaDir, trashRoot]) fs.mkdirSync(dir, { recursive: true });
});

function makeStore() {
  const db = new Database(':memory:');
  opened.push(db);
  ensureSessionDurabilitySchema(db);
  db.exec('CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT)');
  db.exec(`CREATE TABLE transcript_files (jsonl_path TEXT PRIMARY KEY, offset INTEGER, size INTEGER, partial_line TEXT, status TEXT,
    agent_session_id TEXT, provider TEXT, dev TEXT, ino TEXT, mtime_ms INTEGER)`);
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
      digestSizes: async (paths) => manifest.digestSizes(db, paths),
    },
  };
}

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const shaOf = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const rows = (db) => db.prepare('SELECT * FROM source_archive_manifest ORDER BY source_path').all();
const rowOf = (db, p) => db.prepare('SELECT * FROM source_archive_manifest WHERE source_path = ?').get(p);
const body = (tag, lines = 40) => Array.from({ length: lines }, (_, i) => JSON.stringify({ tag, i, pad: 'x'.repeat(60) })).join('\n') + '\n';

function writeAged(file, text, ageDays) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  const t = (NOW - ageDays * DAY) / 1000;
  fs.utimesSync(file, t, t);
}

function markImported(db, files) {
  for (const f of files) {
    const size = fs.statSync(f).size;
    db.prepare('INSERT OR REPLACE INTO transcript_files (jsonl_path, offset, size, partial_line, status) VALUES (?, ?, ?, \'\', \'ok\')').run(f, size, size);
  }
}

// A Claude unit on disk: live, .bak, subagents/x.jsonl and tool-results/y.txt, all `age` days old. No manifest row.
function writeClaude(n, { age = 9, bakAge = age, tag = `u${n}`, project = '-p' } = {}) {
  const dir = path.join(projectsRoot, project);
  const id = uuid(n);
  const files = {
    live: path.join(dir, `${id}.jsonl`),
    bak: path.join(dir, `${id}.jsonl.bak`),
    sub: path.join(dir, id, 'subagents', 'x.jsonl'),
    tool: path.join(dir, id, 'tool-results', 'y.txt'),
  };
  writeAged(files.live, body(`${tag}-live`), age);
  writeAged(files.bak, body(`${tag}-bak`), bakAge);
  writeAged(files.sub, body(`${tag}-sub`), age);
  writeAged(files.tool, `tool output ${tag}\n`.repeat(20), age);
  return { id, files };
}

// The same unit, imported and discovered from disk the way the archive cycle sees it (no row is written).
async function seedClaude(ctxStore, n, opts = {}) {
  const seeded = writeClaude(n, opts);
  markImported(ctxStore.db, [seeded.files.live, seeded.files.sub]);
  const { units } = await archiver.discoverClaudeUnits({ store: ctxStore.store, projectsRoot, dataDir });
  return { ...seeded, unit: units.find((u) => u.unitId === seeded.id) };
}

function seedCodex(ctxStore, age = 9) {
  const id = uuid(70);
  const file = path.join(codexDir, '2026', '09', '21', `rollout-2026-09-21T10-00-00-${id}.jsonl`);
  writeAged(file, body('codex', 200), age);
  markImported(ctxStore.db, [file]);
  return { id, files: { rollout: file }, unit: { unitId: id, provider: 'codex', ctmSessionId: '', members: [{ sourcePath: file, memberKind: 'main' }] } };
}

function seedMemda(ctxStore, age = 9) {
  const id = 'memda-session-1';
  const file = path.join(memdaDir, `${id}.jsonl`);
  writeAged(file, body('memda', 200), age);
  markImported(ctxStore.db, [file]);
  return { id, files: { session: file }, unit: { unitId: id, provider: 'memda', ctmSessionId: '', members: [{ sourcePath: file, memberKind: 'main' }] } };
}

const base = (ctxStore, extra = {}) => ({
  isPrimary: true, store: ctxStore.store, projectsRoot, dataDir, codexSessionsDir: codexDir, memdaSessionsDir: memdaDir,
  trashRoot, now: NOW, minBytes: 1, reserveBytes: 0, ...extra,
});

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

// Every file under the three provider roots, with its bytes and mtime: the snapshot. Nothing the
// archiver does may change this list.
function snapshotProviderRoots() {
  return [projectsRoot, codexDir, memdaDir]
    .flatMap((root) => walk(root))
    .map((p) => `${p}|${shaOf(p)}|${fs.statSync(p).mtimeMs}`)
    .sort();
}

// Invariant: every original is still exactly where the provider left it, byte-for-byte and
// mtime-for-mtime, and any `archived` row points at a verified copy of that same version under CTM's data dir.
async function assertOriginalsIntact(db, files, shas, mtimes, label) {
  for (const [name, p] of Object.entries(files)) {
    assert.ok(fs.existsSync(p), `${label}: ${name} is still where the provider left it`);
    assert.equal(shaOf(p), shas[name], `${label}: ${name} bytes unchanged`);
    assert.equal(fs.statSync(p).mtimeMs, mtimes[name], `${label}: ${name} mtime unchanged`);
    const row = rowOf(db, p);
    if (row) assert.ok(['planned', 'archived', 'hot', 'corrupt'].includes(row.state), `${label}: ${name} in state ${row.state}`);
    if (row && row.state === 'archived') {
      assert.ok(row.archive_path.startsWith(path.join(dataDir, 'transcript-archive')), `${label}: ${name} archive lives under the data dir`);
      await verifyArchive(row.archive_path, JSON.parse(row.frames_json), row.size_bytes, row.sha256);
      assert.equal(row.sha256, shas[name], `${label}: ${name} archived version is the one on disk`);
    }
  }
}

test('a member written 6 days ago keeps the unit plain; at 8 days it is archived in place', async () => {
  const env = makeStore();
  const young = await seedClaude(env, 1, { age: 9, bakAge: 6 });
  const first = await archiver.archiveUnit(young.unit, base(env));
  assert.equal(first.skipped, 'not_idle');
  assert.equal(first.archived, 0);
  assert.ok(Object.values(young.files).every((p) => fs.existsSync(p)), 'nothing moved');
  assert.equal(rows(env.db).length, 0, 'an idle check writes no row');

  const t = (NOW - 8 * DAY) / 1000;
  fs.utimesSync(young.files.bak, t, t);
  const before = Object.fromEntries(Object.entries(young.files).map(([k, p]) => [k, shaOf(p)]));
  const second = await archiver.archiveUnit(young.unit, base(env));
  assert.equal(second.skipped, '');
  assert.equal(second.archived, 4);
  for (const [name, p] of Object.entries(young.files)) {
    assert.equal(rowOf(env.db, p).state, 'archived', name);
    assert.equal(shaOf(p), before[name], `${name} is untouched`);
  }
});

test('a source that grows between compress and the re-stat is left alone, with its intent row removed', async () => {
  const env = makeStore();
  const u = await seedClaude(env, 2);
  const before = shaOf(u.files.live);
  let appended = false;
  const failpoint = (step, info) => {
    if (step === 2 && !appended && info.member.sourcePath === u.files.live) {
      appended = true;
      fs.appendFileSync(u.files.live, '{"late":true}\n');
    }
  };
  const res = await archiver.archiveUnit(u.unit, base(env, { failpoint }));
  assert.equal(res.skipped, 'source_changed');
  assert.equal(rowOf(env.db, u.files.live), undefined);
  assert.ok(fs.existsSync(u.files.live));
  assert.notEqual(shaOf(u.files.live), before, 'the appended original is untouched by the archiver');
  assert.deepEqual(walk(path.join(dataDir, 'transcript-archive')).filter((f) => f.includes('.tmp-')), [], 'the temp archive is gone');
  assert.deepEqual(walk(trashRoot), []);
});

for (const kind of ['claude', 'codex', 'memda']) {
  for (let n = 1; n <= 7; n += 1) {
    test(`${kind}: killed after step ${n}, recover + a second run never lose the transcript and never move it`, async () => {
      const env = makeStore();
      const seeded = kind === 'claude' ? await seedClaude(env, 3) : kind === 'codex' ? seedCodex(env) : seedMemda(env);
      const shas = Object.fromEntries(Object.entries(seeded.files).map(([k, p]) => [k, shaOf(p)]));
      const mtimes = Object.fromEntries(Object.entries(seeded.files).map(([k, p]) => [k, fs.statSync(p).mtimeMs]));
      let fired = false;
      const failpoint = (step) => {
        if (step === n && !fired) { fired = true; throw new Error('KILL'); }
      };
      await assert.rejects(archiver.archiveUnit(seeded.unit, base(env, { failpoint })), /KILL/);
      assert.ok(fired);
      await assertOriginalsIntact(env.db, seeded.files, shas, mtimes, `after kill ${n}`);

      await archiver.recoverAtBoot(base(env));
      await assertOriginalsIntact(env.db, seeded.files, shas, mtimes, `after recover ${n}`);
      assert.deepEqual(walk(dataDir).concat(walk(codexDir), walk(memdaDir)).filter((f) => f.includes('.tmp-')), [], 'no temp archive survives recovery');

      const second = await archiver.archiveUnit(seeded.unit, base(env));
      assert.deepEqual(second.errors, []);
      await assertOriginalsIntact(env.db, seeded.files, shas, mtimes, `after rerun ${n}`);
      for (const p of Object.values(seeded.files)) {
        const row = rowOf(env.db, p);
        assert.equal(row.state, 'archived', `${kind} step ${n}: ${p}`);
        assert.ok(fs.existsSync(row.archive_path), 'archive recorded and present');
        assert.equal(fs.existsSync(p), true, 'the original never left its place');
      }
    });
  }
}

test('three cycles never move, modify or delete an original, and never write anything under a provider root', async () => {
  const env = makeStore();
  const claude = await seedClaude(env, 30, { age: 9 });
  const codex = seedCodex(env, 9);
  const memda = seedMemda(env, 9);
  const files = { ...claude.files, ...codex.files, ...memda.files };
  const shas = Object.fromEntries(Object.entries(files).map(([k, p]) => [k, shaOf(p)]));
  const mtimes = Object.fromEntries(Object.entries(files).map(([k, p]) => [k, fs.statSync(p).mtimeMs]));
  const rootsBefore = snapshotProviderRoots();

  let now = NOW;
  for (let run = 1; run <= 3; run += 1) {
    now += 8 * DAY; // every run is well past IDLE_MS
    const res = await archiver.runArchiveCycle(base(env, { now, maxUnits: 20, scanLimit: 200, recover: true, scrub: run === 3 }));
    assert.deepEqual(res.errors, [], `run ${run}`);
    await assertOriginalsIntact(env.db, files, shas, mtimes, `run ${run}`);
    assert.deepEqual(snapshotProviderRoots(), rootsBefore, `run ${run}: not one file appeared, changed or vanished under a provider root`);
  }

  // The first run archived every member; the next two found nothing left to do and wrote nothing new.
  const res1 = await archiver.runArchiveCycle(base(env, { now: NOW + 8 * DAY, maxUnits: 20, scanLimit: 200 }));
  assert.equal(res1.archived, 0, 'an already-archived, unchanged unit is not archived again');
  for (const p of Object.values(files)) {
    const row = rowOf(env.db, p);
    assert.equal(row.state, 'archived', p);
    assert.ok(row.archive_path.startsWith(path.join(dataDir, 'transcript-archive')), `${p} archive is under CTM's data dir`);
    await verifyArchive(row.archive_path, JSON.parse(row.frames_json), row.size_bytes, row.sha256);
  }
  const objects = walk(path.join(dataDir, 'transcript-archive'));
  assert.ok(objects.some((f) => f.includes(path.join('codex'))), 'the Codex archive is under transcript-archive/codex');
  assert.ok(objects.some((f) => f.includes(path.join('memda'))), 'the Memda archive is under transcript-archive/memda');
  assert.deepEqual(walk(trashRoot), [], 'no original reached CTM trash');
});

test('a unit holding a legacy original_trashed row is skipped awaiting_recovery and never re-archived', async () => {
  const env = makeStore();
  const u = await seedClaude(env, 31, { age: 9 });
  // The legacy world, written directly: the archive exists, CTM moved this original to its trash,
  // and the row says so. No code path may write this state any more -- recovery is the only reader.
  const archived = await archiver.archiveUnit(u.unit, base(env));
  assert.equal(archived.archived, 4, 'fixture setup: the unit was archived once, additively');
  const trashDir = path.join(trashRoot, '20260101T000000Z-legacy', 'claude-projects', '-p');
  fs.mkdirSync(trashDir, { recursive: true });
  const movedPath = path.join(trashDir, path.basename(u.files.live));
  fs.renameSync(u.files.live, movedPath);
  env.db.prepare("UPDATE source_archive_manifest SET state = 'original_trashed', trash_path = ?, state_changed_at_ms = 1 WHERE source_path = ?")
    .run(movedPath, u.files.live);
  const objectsBefore = walk(path.join(dataDir, 'transcript-archive'));
  const untouched = Object.fromEntries(Object.entries(u.files).filter(([k]) => k !== 'live').map(([k, p]) => [k, shaOf(p)]));

  // The archive pass alone (no recovery) leaves the unit entirely alone.
  const alone = await archiver.archiveUnit(u.unit, base(env));
  assert.equal(alone.skipped, 'awaiting_recovery', 'archiveUnit skips a unit holding a legacy removed row');
  assert.equal(alone.archived, 0);
  assert.equal(rowOf(env.db, u.files.live).state, 'original_trashed', 'the legacy row is not rewritten by the archive pass');
  assert.deepEqual(walk(path.join(dataDir, 'transcript-archive')), objectsBefore, 'the archive pass wrote no object');

  const res = await archiver.runArchiveCycle(base(env, { maxUnits: 20, scanLimit: 200, recover: true }));
  assert.deepEqual(res.errors, []);
  // The cycle recovers legacy rows BEFORE discovery, so the trashed original is linked back into
  // place and its row is `hot`; the unit is then not archivable in this cycle and is never re-archived.
  assert.equal(res.restoredOriginals.restoredFiles, 1, 'the trashed original is put back');
  assert.equal(res.restoredOriginals.linkedFromTrash, 1);
  assert.equal(res.skipped.unit_not_archivable, 1, 'the restored unit is not archivable in this cycle');
  assert.equal(res.archived, 0, 'nothing is re-archived around a legacy removed row');
  assert.deepEqual(walk(path.join(dataDir, 'transcript-archive')), objectsBefore, 'no new archive object was written');
  for (const [name, sha] of Object.entries(untouched)) assert.equal(shaOf(u.files[name]), sha, `${name} is untouched`);
  assert.equal(rowOf(env.db, u.files.live).state, 'hot', 'the legacy row is now a restored file');
  assert.equal(fs.existsSync(u.files.live), true, 'the original is back at its source_path');
  assert.equal(fs.existsSync(movedPath), false, 'the trash name was linked back and dropped');
});

test('two byte-identical Claude files share one archive object and have two archived rows', async () => {
  const env = makeStore();
  const a = await seedClaude(env, 4, { tag: 'same' });
  const b = await seedClaude(env, 5, { tag: 'same' });
  fs.copyFileSync(a.files.live, b.files.live);
  const t = (NOW - 9 * DAY) / 1000;
  fs.utimesSync(b.files.live, t, t);
  markImported(env.db, [b.files.live]);
  await archiver.archiveUnit(a.unit, base(env));
  await archiver.archiveUnit(b.unit, base(env));
  const ra = rowOf(env.db, a.files.live);
  const rb = rowOf(env.db, b.files.live);
  assert.equal(ra.sha256, rb.sha256);
  assert.equal(ra.archive_path, rb.archive_path);
  assert.equal(ra.state, 'archived');
  assert.equal(rb.state, 'archived');
  const objects = walk(path.join(dataDir, 'transcript-archive', 'claude')).filter((f) => f.endsWith(`${ra.sha256}.zst`));
  assert.equal(objects.length, 1);
  assert.ok(ra.archive_path.includes(path.join('claude', ra.sha256.slice(0, 2), `${ra.sha256}.zst`)));
  assert.ok(fs.existsSync(a.files.live) && fs.existsSync(b.files.live), 'both originals stay in place');
});

test('a Claude unit whose .bak is 2 days old is not archived even though the live file is idle', async () => {
  const env = makeStore();
  const u = await seedClaude(env, 6, { age: 30, bakAge: 2 });
  const res = await archiver.archiveUnit(u.unit, base(env));
  assert.equal(res.skipped, 'not_idle');
  assert.ok(Object.values(u.files).every((p) => fs.existsSync(p)));
  assert.equal(rows(env.db).length, 0);
  assert.equal(walk(path.join(dataDir, 'transcript-archive')).length, 0);
});

test('a Codex rollout is archived under the data dir as <sha[0:2]>/<sha>.zst, and nothing is written beside the rollout', async () => {
  const env = makeStore();
  const c = seedCodex(env);
  const original = fs.readFileSync(c.files.rollout);
  const sha = shaOf(c.files.rollout);
  const res = await archiver.archiveUnit(c.unit, base(env));
  assert.equal(res.archived, 1);
  const row = rowOf(env.db, c.files.rollout);
  assert.equal(row.state, 'archived');
  assert.equal(row.archive_path, path.join(dataDir, 'transcript-archive', 'codex', sha.slice(0, 2), `${sha}.zst`));
  assert.equal(fs.existsSync(c.files.rollout), true, 'the rollout stays exactly where Codex looks for it');
  execFileSync('zstd', ['-t', row.archive_path], { stdio: 'pipe' });
  const decoded = execFileSync('zstd', ['-dc', row.archive_path], { maxBuffer: 64 * 1024 * 1024 });
  assert.ok(decoded.equals(original));
  assert.deepEqual(walk(codexDir).filter((f) => /\.zst/.test(f)), [], 'no .zst or temp file exists under the Codex root');
  const st = await statTranscript(c.files.rollout, { cacheDir: path.join(dataDir, 'cache') });
  assert.equal(st.exists, true);
  assert.equal(st.size, original.length);
  assert.equal(Math.round(fs.statSync(row.archive_path).mtimeMs / 1000), Math.round((NOW - 9 * DAY) / 1000), 'the archive copy keeps the rollout mtime');
});

test('Memda: one <id>.jsonl is archived under transcript-archive/memda, never beside itself', async () => {
  const env = makeStore();
  const w = seedMemda(env);
  const sha = shaOf(w.files.session);
  const res = await archiver.archiveUnit(w.unit, base(env));
  assert.equal(res.archived, 1);
  assert.equal(fs.existsSync(`${w.files.session}.zst`), false, 'nothing is written beside the original');
  const row = rowOf(env.db, w.files.session);
  assert.equal(row.provider, 'memda');
  assert.equal(row.archive_path, path.join(dataDir, 'transcript-archive', 'memda', sha.slice(0, 2), `${sha}.zst`));
  assert.ok(fs.existsSync(w.files.session));
});

test('non-primary: no archive, no trash, no purge (skipped.not_primary)', async () => {
  const env = makeStore();
  const c = seedCodex(env);
  const res = await archiver.archiveUnit(c.unit, base(env, { isPrimary: false }));
  assert.equal(res.skipped, 'not_primary');
  assert.ok(fs.existsSync(c.files.rollout));
  assert.equal(rows(env.db).length, 0);
  const cycle = await archiver.runArchiveCycle(base(env, { isPrimary: false }));
  assert.equal(cycle.skipped.not_primary, 1);
  assert.deepEqual(walk(trashRoot), []);
  assert.deepEqual(walk(dataDir), [], 'a non-primary instance writes nothing');
});

test('eligibility: live PTY, import behind, host shedding, low disk and small units are skipped with their reason', async () => {
  const env = makeStore();
  const c = seedCodex(env);
  env.db.prepare('INSERT INTO agent_sessions VALUES (?, ?)').run(c.id, 'ctm-live');
  c.unit.ctmSessionId = 'ctm-live';
  assert.equal((await archiver.archiveUnit(c.unit, base(env, { liveCtmSessionIds: ['ctm-live'] }))).skipped, 'live_session');
  assert.equal((await archiver.archiveUnit(c.unit, base(env, { hostShedding: true }))).skipped, 'host_shedding');
  assert.equal((await archiver.archiveUnit(c.unit, base(env, { reserveBytes: 1e18 }))).skipped, 'low_disk');
  assert.equal((await archiver.archiveUnit(c.unit, base(env, { minBytes: 1e9 }))).skipped, 'too_small');
  assert.equal((await archiver.archiveUnit(c.unit, base(env, { minBytes: undefined }))).skipped, 'too_small', 'the default 64 KiB floor leaves a 16 KiB file alone');
  assert.ok(archiver.MIN_ARCHIVE_BYTES === 64 * 1024 && archiver.IDLE_MS === 7 * DAY);
  const d = seedMemda(env);
  env.db.prepare('UPDATE transcript_files SET offset = 10 WHERE jsonl_path = ?').run(d.files.session);
  assert.equal((await archiver.archiveUnit(d.unit, base(env))).skipped, 'not_imported');
  env.db.prepare("UPDATE transcript_files SET offset = size, status = 'import_skipped' WHERE jsonl_path = ?").run(d.files.session);
  assert.equal((await archiver.archiveUnit(d.unit, base(env))).skipped, 'not_imported', 'a skipped giant file was never imported');
});

test('a unit with a file that appeared after the unit was discovered is not archived (unit_changed)', async () => {
  const env = makeStore();
  const u = await seedClaude(env, 10);
  writeAged(path.join(projectsRoot, '-p', u.id, 'subagents', 'late.jsonl'), body('late'), 9);
  assert.equal((await archiver.archiveUnit(u.unit, base(env))).skipped, 'unit_changed');
  assert.ok(Object.values(u.files).every((p) => fs.existsSync(p)));
});

test('an original that grows after its row reached archived is re-archived from the new bytes at the next idle cycle', async () => {
  const env = makeStore();
  const u = await seedClaude(env, 11);
  let killed = false;
  await assert.rejects(archiver.archiveUnit(u.unit, base(env, { failpoint: (s) => { if (s === 7 && !killed) { killed = true; throw new Error('KILL'); } } })), /KILL/);
  const oldArchive = rowOf(env.db, u.files.live);
  assert.equal(oldArchive.state, 'archived');
  fs.appendFileSync(u.files.live, '{"after":1}\n');
  const t = (NOW - 9 * DAY) / 1000;
  fs.utimesSync(u.files.live, t, t);
  const newSha = shaOf(u.files.live);
  markImported(env.db, [u.files.live]);
  const res = await archiver.runArchiveCycle(base(env, { maxUnits: 20, scanLimit: 100 }));
  assert.deepEqual(res.errors, []);
  const now = rowOf(env.db, u.files.live);
  assert.equal(now.state, 'archived');
  assert.equal(now.sha256, newSha, 'the row records the version now on disk');
  assert.notEqual(now.archive_path, oldArchive.archive_path);
  await verifyArchive(now.archive_path, JSON.parse(now.frames_json), now.size_bytes, newSha);
  assert.equal(fs.existsSync(u.files.live), true, 'the appended original is still in place');
  assert.equal(shaOf(u.files.live), newSha);
});

test('recoverAtBoot: temp archives go, planned rows are deleted, a missing archive removes or corrupts the row, originals are never touched', async () => {
  const env = makeStore();
  const claude = await seedClaude(env, 12);
  const codex = seedCodex(env);
  // tmpA: a temp in a provider subdir of the archive root (the recursive walk must reach it);
  // tmpB: a legacy CTM temp left beside a Codex rollout by the earlier layout (still cleaned up there).
  const tmpA = path.join(dataDir, 'transcript-archive', 'codex', '.incoming', 'x.jsonl.zst.tmp-1-2-3');
  const tmpB = `${codex.files.rollout}.zst.tmp-4-5-6`;
  fs.mkdirSync(path.dirname(tmpA), { recursive: true });
  fs.writeFileSync(tmpA, 'partial');
  fs.writeFileSync(tmpB, 'partial');
  const insert = env.db.prepare(`INSERT INTO source_archive_manifest (source_path, provider, member_kind, unit_id, state, archive_path, state_changed_at_ms)
    VALUES (?, ?, 'main', ?, ?, ?, 1)`);
  insert.run(claude.files.live, 'claude', claude.id, 'planned', '');
  insert.run(codex.files.rollout, 'codex', codex.id, 'planned', '');
  const memdaFile = path.join(memdaDir, 'gone.jsonl');
  insert.run(memdaFile, 'memda', 'gone', 'archived', path.join(memdaDir, 'gone.jsonl.zst'));
  const originalsBefore = [claude.files.live, codex.files.rollout].map(shaOf);
  const res = await archiver.recoverAtBoot(base(env));
  assert.equal(res.tmpRemoved, 2);
  assert.equal(fs.existsSync(tmpA) || fs.existsSync(tmpB), false);
  assert.equal(rowOf(env.db, claude.files.live), undefined);
  assert.equal(rowOf(env.db, codex.files.rollout), undefined);
  const lost = rowOf(env.db, memdaFile);
  assert.equal(lost.state, 'corrupt');
  assert.equal(lost.last_error, 'archive_missing');
  assert.deepEqual([claude.files.live, codex.files.rollout].map(shaOf), originalsBefore);

  insert.run(claude.files.live, 'claude', claude.id, 'archived', '/nonexistent/a.zst');
  await archiver.recoverAtBoot(base(env));
  assert.equal(rowOf(env.db, claude.files.live), undefined, 'the original is still plain, so the row is dropped and the file is rediscovered');
  assert.deepEqual([claude.files.live, codex.files.rollout].map(shaOf), originalsBefore);
});

test('scrub verifies least recently verified first within the byte budget; a bad archive becomes corrupt', async () => {
  const env = makeStore();
  const a = seedCodex(env);
  const b = seedMemda(env);
  await archiver.archiveUnit(a.unit, base(env));
  await archiver.archiveUnit(b.unit, base(env));
  env.db.prepare('UPDATE source_archive_manifest SET last_verified_at_ms = 5 WHERE source_path = ?').run(a.files.rollout);
  env.db.prepare('UPDATE source_archive_manifest SET last_verified_at_ms = 9 WHERE source_path = ?').run(b.files.session);
  const one = await archiver.scrub(base(env, { maxBytes: 1 }));
  assert.equal(one.verified, 1, 'the first archive is always checked, the budget stops the second');
  assert.equal(rowOf(env.db, a.files.rollout).last_verified_at_ms, NOW);
  assert.equal(rowOf(env.db, b.files.session).last_verified_at_ms, 9);
  const zst = rowOf(env.db, b.files.session).archive_path;
  const bytes = fs.readFileSync(zst);
  bytes[bytes.length - 3] ^= 0x55;
  fs.writeFileSync(zst, bytes);
  const all = await archiver.scrub(base(env));
  assert.equal(all.corrupt, 1);
  assert.equal(rowOf(env.db, b.files.session).state, 'corrupt');
  assert.equal(rowOf(env.db, a.files.rollout).state, 'archived');
  assert.ok(fs.existsSync(b.files.session), 'the original was never touched by the scrub');
});

test('runArchiveCycle: discovers Claude, Codex and Memda by bounded walks with a resumable cursor, archives oldest first', async () => {
  const env = makeStore();
  const claude = await seedClaude(env, 13, { age: 20 });
  const codex = seedCodex(env, 15);
  const memda = seedMemda(env, 12);
  const first = await archiver.runArchiveCycle(base(env, { maxUnits: 2, scanLimit: 1, recover: true }));
  assert.equal(first.nextClaudeAfter, '-p', 'the Claude walk stopped at its per-run file limit');
  assert.equal(first.errors.length, 0);
  assert.equal(first.archived, 4 + 1, 'the claude unit (4 members) and the codex rollout, oldest first');
  assert.ok(fs.existsSync(rowOf(env.db, codex.files.rollout).archive_path));
  assert.equal(rowOf(env.db, memda.files.session), undefined, 'maxUnits reached');
  assert.equal(first.nextCodexAfter, codex.files.rollout, 'the walk stopped at its per-run file limit');
  const second = await archiver.runArchiveCycle(base(env, { maxUnits: 5, scanLimit: 5, claudeAfter: first.nextClaudeAfter, codexAfter: first.nextCodexAfter, memdaAfter: first.nextMemdaAfter }));
  assert.equal(second.archived, 1);
  assert.equal(second.nextClaudeAfter, '', 'no project after -p');
  assert.ok(fs.existsSync(rowOf(env.db, memda.files.session).archive_path));
  assert.equal(second.nextCodexAfter, '');
  assert.equal(rowOf(env.db, claude.files.live).state, 'archived');
  for (const p of Object.values(claude.files)) assert.ok(fs.existsSync(p), 'every original stayed in place');
});

test('the archive worker runs a full cycle off-thread through the injected store', async () => {
  const env = makeStore();
  const codex = seedCodex(env);
  const out = await runTranscriptGuard('archive', {
    isPrimary: true, projectsRoot, dataDir, codexSessionsDir: codexDir, memdaSessionsDir: memdaDir, trashRoot,
    now: undefined, minBytes: 1, reserveBytes: 0, maxUnits: 5, scanLimit: 50, recover: true, scrub: true,
  }, { store: env.store });
  assert.equal(out.archived, 1);
  assert.equal(out.scrubbed, true);
  assert.deepEqual(out.errors, []);
  assert.equal(rowOf(env.db, codex.files.rollout).state, 'archived');
  assert.ok(fs.existsSync(codex.files.rollout));
});

test('manifest store: applyArchive deletes planned, archived, hot and legacy rows, never a trashed or cold row', () => {
  const env = makeStore();
  const row = (state, p) => ({
    source_path: p, provider: 'codex', member_kind: 'main', unit_id: 'u', ctm_session_id: '', state, size_bytes: 1, sha256: '',
    source_mtime_ms: 1, source_dev: '', source_ino: '', pin_path: '', archive_path: '', archive_bytes: 0, archive_sha256: '',
    frames_json: '[]', trash_path: '', last_verified_at_ms: 0, state_changed_at_ms: 1, last_error: '',
  });
  const states = ['original_trashed', 'cold', 'corrupt', 'planned', 'archived', 'hot', 'pinned', 'survivor', 'lost'];
  manifest.applyArchiveRows(env.db, { upserts: states.map((state) => row(state, `/${state}`)) });
  assert.equal(manifest.applyArchiveRows(env.db, { deletes: states.map((state) => `/${state}`) }).written, 6);
  assert.deepEqual(rows(env.db).map((r) => r.state), ['cold', 'corrupt', 'original_trashed']);
});

test('manifest store: importCursors takes the furthest proven position across the three importer tables', () => {
  const env = makeStore();
  env.db.exec(`
    CREATE TABLE conversation_source_members (source_id TEXT, member_id TEXT, locator TEXT, byte_cursor INTEGER, partial_line TEXT, observed_size INTEGER);
    CREATE TABLE conversation_ingest_cursor_v2 (source_id TEXT PRIMARY KEY, byte_offset INTEGER, source_size INTEGER);
    INSERT INTO conversation_source_members VALUES ('s1','m','/one.jsonl', 90, 'abc', 100);
    INSERT INTO conversation_source_members VALUES ('s2','m1','/two.jsonl', 10, '', 100);
    INSERT INTO conversation_source_members VALUES ('s2','m2','/three.jsonl', 10, '', 100);
    INSERT INTO conversation_ingest_cursor_v2 VALUES ('s1', 95, 100);
    INSERT INTO conversation_ingest_cursor_v2 VALUES ('s2', 100, 100);
    INSERT INTO transcript_files (jsonl_path, offset, size, partial_line, status) VALUES ('/four.jsonl', 50, 60, '', 'ok');
    INSERT INTO transcript_files (jsonl_path, offset, size, partial_line, status) VALUES ('/five.jsonl', 70, 70, '', 'import_skipped');
  `);
  const got = manifest.importCursors(env.db, ['/one.jsonl', '/two.jsonl', '/three.jsonl', '/four.jsonl', '/five.jsonl', '/six.jsonl']);
  assert.deepEqual(got['/one.jsonl'], { byteOffset: 95, sourceSize: 100 });
  assert.deepEqual(got['/two.jsonl'], { byteOffset: 10, sourceSize: 100 }, 'a multi-member source cursor says nothing about one member');
  assert.deepEqual(got['/four.jsonl'], { byteOffset: 50, sourceSize: 60 });
  assert.equal(got['/five.jsonl'], undefined);
  assert.equal(got['/six.jsonl'], undefined);
});

test('manifest store: every archive method stays far under the 250 ms owner-op budget on 2,000 rows', () => {
  const env = makeStore();
  const insert = env.db.prepare(`INSERT INTO source_archive_manifest (source_path, provider, member_kind, unit_id, state, source_mtime_ms,
    state_changed_at_ms, last_verified_at_ms) VALUES (?, 'claude', 'main', ?, ?, ?, ?, ?)`);
  env.db.transaction(() => {
    for (let i = 0; i < 2000; i += 1) insert.run(`/p/${i}.jsonl`, `u${i % 500}`, i % 2 ? 'hot' : 'archived', i, i, i);
  })();
  const paths = Array.from({ length: 400 }, (_, i) => `/p/${i}.jsonl`);
  const time = (fn) => { const t = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t) / 1e6; };
  const timings = {
    listByState: time(() => manifest.listByState(env.db, { states: ['hot', 'archived'], mtimeBeforeMs: 1e9, orderBy: 'mtime', limit: 2000 })),
    rowsForUnit: time(() => manifest.rowsForUnit(env.db, 'u7')),
    importCursors: time(() => manifest.importCursors(env.db, paths)),
    applyArchive: time(() => manifest.applyArchiveRows(env.db, { upserts: manifest.listByState(env.db, { states: ['hot'], limit: 400 }) })),
  };
  for (const [name, ms] of Object.entries(timings)) assert.ok(ms < 250, `${name} took ${ms} ms`);
});

test('countsByState returns one row per state', () => {
  const env = makeStore();
  const insert = env.db.prepare(`INSERT INTO source_archive_manifest (source_path, provider, member_kind, unit_id, state, source_mtime_ms,
    state_changed_at_ms, last_verified_at_ms) VALUES (?, 'claude', 'main', ?, ?, 1, 1, 1)`);
  ['hot', 'hot', 'cold', 'archived'].forEach((state, i) => insert.run(`/p/${i}.jsonl`, `u${i}`, state));
  const byState = Object.fromEntries(manifest.countsByState(env.db).map((r) => [r.state, r.n]));
  assert.deepEqual(byState, { hot: 2, cold: 1, archived: 1 });
});

test('migration v34 renames transcript_files.status archived -> import_skipped, idempotently', async () => {
  assert.equal(giant.IMPORT_SKIPPED_TRANSCRIPT_STATUS, 'import_skipped');
  assert.equal(giant.ARCHIVED_TRANSCRIPT_STATUS, undefined, 'the old constant is gone');
  const db = new Database(':memory:');
  opened.push(db);
  assert.deepEqual(renameImportSkippedStatus(db), { changed: 0 }, 'no table, no error');
  db.exec(`CREATE TABLE transcript_files (jsonl_path TEXT PRIMARY KEY, status TEXT);
    INSERT INTO transcript_files VALUES ('/a', 'archived'), ('/b', 'ok'), ('/c', 'archived');`);
  assert.deepEqual(renameImportSkippedStatus(db), { changed: 2 });
  assert.deepEqual(renameImportSkippedStatus(db), { changed: 0 });
  assert.deepEqual(db.prepare('SELECT jsonl_path, status FROM transcript_files ORDER BY jsonl_path').all(), [
    { jsonl_path: '/a', status: 'import_skipped' }, { jsonl_path: '/b', status: 'ok' }, { jsonl_path: '/c', status: 'import_skipped' }]);
  await withClonedDb(async () => {
    const dbm = require('../db');
    const handle = dbm.dbFor('transcript_files');
    handle.prepare("INSERT OR REPLACE INTO transcript_files (jsonl_path, agent_session_id, status) VALUES ('/x.jsonl', 'a', 'archived')").run();
    const { migrateToV34 } = require('../lib/migrations/v34-import-skipped-status');
    let version = 0;
    migrateToV34({ getDb: () => handle, setSchemaVersion: (v) => { version = v; }, log: { log() {} } });
    assert.equal(version, 34);
    assert.equal(handle.prepare("SELECT status FROM transcript_files WHERE jsonl_path = '/x.jsonl'").get().status, 'import_skipped');
  });
});

// ---- Claude units are discovered from disk at archive time; nothing is copied or recorded before ----

test('an idle Claude unit with no manifest row is discovered and archived end to end, in place', async () => {
  const env = makeStore();
  const u = writeClaude(21, { age: 9 });
  markImported(env.db, [u.files.live, u.files.sub]);
  const before = Object.fromEntries(Object.entries(u.files).map(([k, p]) => [k, fs.readFileSync(p)]));
  assert.equal(rows(env.db).length, 0, 'no row exists before the cycle');
  const res = await archiver.runArchiveCycle(base(env, { maxUnits: 5, scanLimit: 50, recover: true }));
  assert.deepEqual(res.errors, []);
  assert.equal(res.archived, 4);
  for (const [name, p] of Object.entries(u.files)) {
    const row = rowOf(env.db, p);
    assert.equal(row.state, 'archived', p);
    assert.ok(fs.readFileSync(p).equals(before[name]), `${name} is byte-identical and still in place`);
    await verifyArchive(row.archive_path, JSON.parse(row.frames_json), row.size_bytes, row.sha256);
  }
  // Restoring a unit whose original never left is a no-op that just re-establishes CTM's ownership of it.
  const restored = await archiver.restoreUnit(u.id, base(env));
  assert.deepEqual(restored.failed, []);
  assert.equal(restored.plain.length, 4);
  for (const [name, p] of Object.entries(u.files)) {
    assert.ok(fs.readFileSync(p).equals(before[name]), `${name} is byte-identical`);
    assert.equal(rowOf(env.db, p).state, 'hot');
  }
});

test('a Claude unit modified recently is skipped not_idle; the project cursor resumes across calls', async () => {
  const env = makeStore();
  const fresh = writeClaude(22, { age: 1, project: '-a' });
  markImported(env.db, [fresh.files.live, fresh.files.sub]);
  const skipped = await archiver.runArchiveCycle(base(env, { maxUnits: 5, scanLimit: 50 }));
  assert.equal(skipped.skipped.not_idle, 1);
  assert.equal(skipped.archived, 0);
  assert.equal(rows(env.db).length, 0);
  assert.ok(Object.values(fresh.files).every((p) => fs.existsSync(p)));

  const one = writeClaude(23, { age: 9, project: '-b' });
  const two = writeClaude(24, { age: 10, project: '-c' });
  for (const u of [one, two]) markImported(env.db, [u.files.live, u.files.sub]);
  const first = await archiver.runArchiveCycle(base(env, { maxUnits: 5, scanLimit: 1 }));
  assert.equal(first.nextClaudeAfter, '-a', 'one project per call at a limit of one file');
  assert.equal(first.archived, 0);
  const second = await archiver.runArchiveCycle(base(env, { maxUnits: 5, scanLimit: 1, claudeAfter: first.nextClaudeAfter }));
  assert.equal(second.nextClaudeAfter, '-b');
  assert.equal(second.archived, 4);
  assert.equal(rowOf(env.db, one.files.live).state, 'archived');
  assert.equal(rowOf(env.db, two.files.live), undefined, 'the third project is not reached yet');
  const third = await archiver.runArchiveCycle(base(env, { maxUnits: 5, scanLimit: 1, claudeAfter: second.nextClaudeAfter }));
  assert.equal(third.archived, 4);
  assert.equal(rowOf(env.db, two.files.live).state, 'archived');
  const done = await archiver.runArchiveCycle(base(env, { maxUnits: 5, scanLimit: 1, claudeAfter: third.nextClaudeAfter }));
  assert.equal(done.nextClaudeAfter, '');
});

test('candidates left over by maxUnits keep the Claude cursor', async () => {
  const env = makeStore();
  const one = writeClaude(25, { age: 12, project: '-a' });
  const two = writeClaude(26, { age: 10, project: '-b' });
  for (const u of [one, two]) markImported(env.db, [u.files.live, u.files.sub]);
  const first = await archiver.runArchiveCycle(base(env, { maxUnits: 1, scanLimit: 100, claudeAfter: '' }));
  assert.equal(first.archived, 4, 'the oldest unit only');
  assert.equal(rowOf(env.db, one.files.live).state, 'archived');
  assert.equal(rowOf(env.db, two.files.live), undefined);
  assert.equal(first.nextClaudeAfter, '', 'the cursor stayed where it was, so the second unit is found again');
  const second = await archiver.runArchiveCycle(base(env, { maxUnits: 1, scanLimit: 100 }));
  assert.equal(second.archived, 4);
  assert.equal(rowOf(env.db, two.files.live).state, 'archived');
});

test('deleting a Claude transcript from disk leaves no copy under the data dir and no manifest row', async () => {
  const env = makeStore();
  const u = writeClaude(27, { age: 1 });
  markImported(env.db, [u.files.live, u.files.sub]);
  const opts = base(env, { maxUnits: 5, scanLimit: 50, recover: true, scrub: true });
  await archiver.runArchiveCycle(opts);
  for (const p of Object.values(u.files)) fs.rmSync(p, { force: true });
  fs.rmSync(path.join(projectsRoot, '-p', u.id), { recursive: true, force: true });
  const after = await archiver.runArchiveCycle(opts);
  assert.deepEqual(after.errors, []);
  assert.deepEqual(rows(env.db), [], 'no manifest row was ever created');
  assert.deepEqual(walk(dataDir), [], 'nothing is kept under the data dir: no pin, no archive');
  assert.equal(fs.existsSync(path.join(dataDir, 'transcript-pins')), false);
  assert.deepEqual(walk(trashRoot), []);
});

test('a hot row past the grace is removed, and the unit is archived again on a later idle run', async () => {
  const env = makeStore();
  const u = writeClaude(28, { age: 9 });
  markImported(env.db, [u.files.live, u.files.sub]);
  await archiver.runArchiveCycle(base(env, { maxUnits: 5, scanLimit: 50 }));
  assert.equal(rowOf(env.db, u.files.live).state, 'archived');
  // The provider removed the files (its own retention); CTM's additive archive is the only copy left.
  for (const p of Object.values(u.files)) fs.rmSync(p, { force: true });
  const restored = await archiver.restoreUnit(u.id, base(env));
  assert.deepEqual(restored.failed, []);
  assert.equal(restored.restored.length, 4);
  markImported(env.db, [u.files.live, u.files.sub]);
  assert.equal(rowOf(env.db, u.files.live).state, 'hot');

  const inside = await archiver.runArchiveCycle(base(env, { now: NOW + archiver.RESTORED_GRACE_MS - 1000, maxUnits: 5, scanLimit: 50 }));
  assert.equal(rowOf(env.db, u.files.live).state, 'hot', 'inside the grace the row is left alone');
  assert.equal(inside.archived, 0);

  const past = await archiver.runArchiveCycle(base(env, { now: NOW + archiver.RESTORED_GRACE_MS + 1000, maxUnits: 5, scanLimit: 50 }));
  assert.equal(rows(env.db).length, 0, 'past the grace every hot row of the unit is removed');
  assert.equal(past.archived, 0, 'the restored file is not idle yet');
  assert.ok(Object.values(u.files).every((p) => fs.existsSync(p)));

  const later = await archiver.runArchiveCycle(base(env, { now: NOW + 8 * DAY, maxUnits: 5, scanLimit: 50 }));
  assert.equal(later.archived, 4);
  assert.equal(rowOf(env.db, u.files.live).state, 'archived');
});

test('legacy pinned, survivor and lost rows are deleted by a cycle and no file is touched', async () => {
  const env = makeStore();
  const u = writeClaude(29, { age: 1 });
  const pinDir = path.join(dataDir, 'transcript-pins', 'claude-projects', '-p');
  fs.mkdirSync(pinDir, { recursive: true });
  const insert = env.db.prepare(`INSERT INTO source_archive_manifest (source_path, provider, member_kind, unit_id, state, pin_path, state_changed_at_ms)
    VALUES (?, 'claude', 'main', ?, ?, ?, 1)`);
  const legacy = {};
  for (const [i, state] of ['pinned', 'survivor', 'lost'].entries()) {
    const source = path.join(projectsRoot, '-p', `${uuid(40 + i)}.jsonl`);
    const pin = path.join(pinDir, path.basename(source));
    fs.writeFileSync(pin, `pin ${state}\n`);
    insert.run(source, uuid(40 + i), state, pin);
    legacy[state] = { source, pin };
  }
  const before = Object.values(u.files).map(shaOf);
  const res = await archiver.runArchiveCycle(base(env, { maxUnits: 5, scanLimit: 50 }));
  assert.deepEqual(res.errors, []);
  assert.equal(rows(env.db).length, 0, 'the legacy rows are gone');
  for (const { source, pin } of Object.values(legacy)) {
    assert.equal(fs.existsSync(source), false, 'no file was created for a legacy row');
    assert.ok(fs.existsSync(pin), 'a pin file on disk is not touched');
  }
  assert.deepEqual(Object.values(u.files).map(shaOf), before);
});

test('scheduler job transcript-archive: heavy io job, hourly, 10 minute delay, primary only, recover once, scrub daily', async () => {
  const registered = [];
  guardJob.registerArchiveJob({ register: (job) => registered.push(job) }, {
    isPrimary: () => true,
    run: async (op, input) => { calls.push({ op, input }); return { archived: 2, nextClaudeAfter: 'p', nextCodexAfter: 'c', nextMemdaAfter: 'w', scrubbed: input.scrub, errors: [] }; },
  }, guardJob.createArchiveEnv({
    paths: () => ({ projectsRoot, codexSessionsDir: codexDir, memdaSessionsDir: memdaDir, trashRoot }),
    sessions: new Map([['a', { id: 'a', ptyProcess: {}, agentSessionId: 'agent-a' }], ['b', { id: 'b', ptyProcess: null }]]),
    loadPressure: { getStatus: () => ({ shedding: true }) },
  }), () => true);
  const calls = [];
  const [job] = registered;
  assert.deepEqual([job.name, job.heavy, job.pool, job.intervalMs, job.startDelayMs], ['transcript-archive', true, 'io', 3600000, 600000]);
  await job.run();
  await job.run();
  assert.deepEqual(calls.map((c) => [c.op, c.input.recover, c.input.scrub]), [['archive', true, true], ['archive', false, false]]);
  assert.deepEqual(calls[0].input.liveCtmSessionIds, ['a', 'agent-a']);
  assert.equal(calls[0].input.hostShedding, true);
  assert.equal(calls[1].input.claudeAfter, 'p');
  assert.equal(calls[1].input.codexAfter, 'c');
  assert.equal(calls[1].input.maxUnits, 20);
  const nonPrimary = [];
  guardJob.registerArchiveJob({ register: (j) => nonPrimary.push(j) }, { isPrimary: () => false, run: async () => assert.fail('must not run') }, {}, () => true);
  assert.deepEqual(await nonPrimary[0].run(), { skipped: { not_primary: 1 } });
});

test('every primary run logs one `ran` line with the restore counters, and a held-back run logs one `deferred` line per interval', async () => {
  const registered = [];
  const lines = [];
  const clock = { now: 1_000_000 };
  const ranLine = (waitedMs) => '[transcript-archive] ran archived=7 restoredUnits=2 restoredFiles=3 linked=1 '
    + `decodedBytes=99 deferredLowDisk=0 targetExists=1 restoreFailed=0 errors=0 waitedMs=${waitedMs}`;
  let allow = true;
  guardJob.registerArchiveJob({ register: (job) => registered.push(job) }, {
    isPrimary: () => true,
    run: async () => ({
      archived: 7,
      errors: [],
      restoredOriginals: {
        restoredUnits: 2, restoredFiles: 3, linkedFromTrash: 1, decodedBytes: 99, deferredLowDisk: 0,
        targetExists: ['/x'], failed: [],
      },
    }),
  }, {
    paths: () => ({ projectsRoot, codexSessionsDir: codexDir, memdaSessionsDir: memdaDir, trashRoot }),
    liveCtmSessionIds: () => [],
    hostShedding: () => true,
    now: () => clock.now,
    log: (line) => lines.push(line),
  }, () => allow, () => 'tier_b_refused');
  const [job] = registered;

  const result = await job.run();
  assert.deepEqual(result.restored, {
    units: 2, files: 3, linked: 1, decodedBytes: 99, deferredLowDisk: 0, targetExists: 1, failed: 0,
  });
  assert.deepEqual(lines, [ranLine(0)], 'a cycle that was never deferred waits 0ms');

  // Five checks inside one interval: one line, not five. A `true` check never logs at all.
  lines.length = 0;
  allow = true;
  assert.equal(job.shouldRun(), true);
  assert.deepEqual(lines, [], 'a true check logs nothing');
  allow = false;
  for (let i = 0; i < 5; i += 1) assert.equal(job.shouldRun(), false);
  assert.deepEqual(lines, ['[transcript-archive] deferred 0m checks=1 reasons=tier_b_refused:1']);

  // Past one interval the same deferral logs again, with how long it has now waited and what it saw.
  clock.now += 61 * 60 * 1000;
  assert.equal(job.shouldRun(), false);
  assert.equal(lines.length, 2);
  assert.equal(lines[1], '[transcript-archive] deferred 61m checks=6 reasons=tier_b_refused:6');

  // The run that ends the deferral reports the whole wait, and resets the counter.
  clock.now += 5 * 60 * 1000;
  allow = true;
  await job.run();
  assert.equal(lines[2], ranLine(66 * 60 * 1000));

  // A later deferral starts counting from zero again.
  lines.length = 0;
  allow = false;
  clock.now += 10 * 60 * 1000;
  assert.equal(job.shouldRun(), false);
  assert.equal(lines[0], '[transcript-archive] deferred 0m checks=1 reasons=tier_b_refused:1');
  clock.now += 2000;
  allow = true;
  await job.run();
  assert.equal(lines[1], ranLine(2000));

  // Without a 5th argument the reason is `guard`.
  const bare = [];
  guardJob.registerArchiveJob({ register: (j) => bare.push(j) }, { isPrimary: () => true, run: async () => ({}) }, {
    paths: () => ({ projectsRoot, codexSessionsDir: codexDir, memdaSessionsDir: memdaDir, trashRoot }),
    liveCtmSessionIds: () => [],
    hostShedding: () => true,
    now: () => 5_000_000,
    log: (line) => bare.push(line),
  }, () => false);
  assert.equal(bare[0].shouldRun(), false);
  assert.deepEqual(bare.slice(1), ['[transcript-archive] deferred 0m checks=1 reasons=guard:1']);
  // ...and a run with no `restoredOriginals` at all reports zeros rather than `undefined`.
  assert.deepEqual((await bare[0].run()).restored, {
    units: 0, files: 0, linked: 0, decodedBytes: 0, deferredLowDisk: 0, targetExists: 0, failed: 0,
  });
  assert.equal(bare[2], '[transcript-archive] ran archived=0 restoredUnits=0 restoredFiles=0 linked=0 decodedBytes=0 deferredLowDisk=0 targetExists=0 restoreFailed=0 errors=0 waitedMs=0');
});

// ---------------------------------------------------------------------------------------------------
// The same containment
// proof for the transcript-archive worker. A capped inner worker dies on the fatal alloc; the forked
// host dies with it; THIS process and the adapter's error/exit surface are unaffected.
// ---------------------------------------------------------------------------------------------------

test('the process boundary contains a fatal OOM in the transcript-archive worker', async () => {
  const workerPath = path.join(__dirname, '..', 'workers', 'transcript-archive-worker.js');
  const spawnHost = () => createProcessHostedWorker(workerPath, {
    resourceLimits: { maxOldGenerationSizeMb: 32 },
    workerData: { testOps: true },
    logger: { info() {}, log() {}, warn() {}, error() {} },
  });

  const first = spawnHost();
  try {
    await new Promise((resolve) => first.once('online', resolve));
    const errorEvent = new Promise((resolve) => first.once('error', resolve));
    const exitEvent = new Promise((resolve) => first.once('exit', resolve));
    first.postMessage({ type: '__fatalAllocForTest' });
    const error = await errorEvent;
    assert.equal(error.code, 'ERR_WORKER_OUT_OF_MEMORY', `expected the OOM code, got ${error.code} / ${error.message}`);
    const exitCode = await exitEvent;
    assert.notEqual(exitCode, 0, 'a fatal host death must not report a clean exit');
    // Reaching this line proves the TEST process survived the fatal alloc.
  } finally {
    await first.terminate().catch(() => { /* expected: the host already died with the fatal alloc */ });
  }

  // A fresh spawn must serve the next request — the boundary did not poison the route.
  const second = spawnHost();
  try {
    await new Promise((resolve) => second.once('online', resolve));
    const reply = new Promise((resolve) => {
      second.on('message', (m) => { if (m && m.requestId === 'wp7-fresh-probe') resolve(m); });
    });
    second.postMessage({ requestId: 'wp7-fresh-probe', op: '__nonexistent_for_probe', input: {} });
    const answer = await reply;
    assert.equal(answer.ok, false, 'a fresh host answers an unknown op with an error reply rather than hanging');
    assert.equal(answer.error.code, 'transcript_guard_op_invalid');
  } finally {
    await second.terminate().catch(() => { /* expected: already gone */ });
  }
});
