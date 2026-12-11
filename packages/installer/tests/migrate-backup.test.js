'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The backup verb and the restore that proves it, driven through the real migrator
// entry point
// (`runMigrate({ verb: 'backup' | 'restore' })`, i.e. the same path the CLI takes).
//
// Everything here is a SYNTHETIC install home in a temp dir: one SQLite database, a few plain files, a
// symlink and two names the migrator skips (logs/, *.pid). No real home, no copied owner data, no
// service, no port. What the tests pin: the manifest's digests describe what is on disk, the copy
// carries a symlink AS a symlink (with the source's own target text kept in the manifest, so a restore
// recreates what the source had), a restore reproduces the tree byte for byte and row for row after the
// original was damaged, a damaged backup is refused BEFORE anything is written, and the destination
// rules (inside the source, a non-empty restore target, a missing --to) are refusals, not accidents.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { MANIFEST_NAME, backupHome, restoreBackup, sha256File, vacuumInto, backupInto, snapshotSourceDatabase } = require('../lib/migrate/backup');
const { LEGACY } = require('../lib/brand');
const { tmpDir } = require('./helpers');

const ROWS = [
  { id: 1, name: 'alpha', note: 'kept verbatim' },
  { id: 2, name: 'beta', note: '' },
];
const NOTES = 'plain bytes, copied as they are\n';

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const rowsOf = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  const out = db.prepare('SELECT id, name, note FROM notes ORDER BY id').all().map((row) => ({ ...row }));
  db.close();
  return out;
};

// A synthetic legacy install: <base>/alice/.memda with one database, two plain files, a symlink and
// two names the walk skips (logs/, *.pid).
function syntheticHome(t) {
  const base = tmpDir(t, 'migrate-backup-');
  const home = path.join(base, 'alice');
  const root = path.join(home, LEGACY.homeDirName);
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'core.db'));
  db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, name TEXT, note TEXT)');
  const insert = db.prepare('INSERT INTO notes (id, name, note) VALUES (?, ?, ?)');
  for (const row of ROWS) insert.run(row.id, row.name, row.note);
  db.close();
  write(path.join(dataDir, 'notes.txt'), NOTES);
  write(path.join(root, 'live-data', 'state.json'), '{ "ok": true }\n');
  fs.symlinkSync('notes.txt', path.join(dataDir, 'alias.txt'));
  write(path.join(root, 'logs', 'ctm.log'), 'skip me\n');
  write(path.join(dataDir, 'memda.pid'), '2147483646\n');
  return {
    base, home, root, dataDir,
    backup: path.join(base, 'backup'),
    restored: path.join(base, 'restored'),
  };
}

const manifestOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_NAME), 'utf8'));
const entryFor = (dir, rel) => manifestOf(dir).entries.find((entry) => entry.path === rel);

test('backup: a consistent snapshot per database, a byte copy for the rest, and a sha256 manifest', async (t) => {
  const f = syntheticHome(t);
  const result = await runMigrate({ verb: 'backup', from: f.root, to: f.backup, log: () => {} });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.ok, true);
  assert.equal(result.backup.to, f.backup);
  assert.equal(result.backup.totals.dbs, 1);
  assert.equal(result.backup.totals.files, 2, JSON.stringify(result.backup.totals));
  assert.equal(result.backup.totals.symlinks, 1);
  assert.ok(result.backup.totals.excluded >= 2, 'logs/ and *.pid are skipped names');

  // The database snapshot is a real database with the source's rows, not a byte copy of a hot file.
  const backedUp = path.join(f.backup, LEGACY.homeDirName, 'data', 'core.db');
  assert.equal(sha256(backedUp) === sha256(path.join(f.dataDir, 'core.db')), false, 'a snapshot is not a byte copy');
  assert.deepEqual(rowsOf(backedUp), ROWS);

  // The manifest describes what is on disk: digest and size per file, and the symlink is recorded AND
  // recreated as a link (never followed, and never turned into the bytes it points at).
  const manifest = manifestOf(f.backup);
  assert.equal(manifest.schema, 1);
  assert.equal(manifest.source, f.root);
  assert.equal(manifest.tree, LEGACY.homeDirName);
  for (const entry of manifest.entries) {
    if (entry.kind === 'symlink' || entry.kind === 'dir') continue;
    const file = path.join(f.backup, LEGACY.homeDirName, entry.path);
    assert.equal(sha256(file), entry.sha256, entry.path);
    assert.equal(fs.statSync(file).size, entry.bytes, entry.path);
  }
  const alias = path.join(f.backup, LEGACY.homeDirName, 'data', 'alias.txt');
  assert.equal(fs.lstatSync(alias).isSymbolicLink(), true, 'the symlink is recreated as a link');
  assert.equal(fs.readlinkSync(alias), 'notes.txt', 'a relative target is kept byte for byte');
  assert.equal(entryFor(f.backup, 'data/alias.txt').kind, 'symlink');
  assert.equal(entryFor(f.backup, 'data/alias.txt').target, 'notes.txt');

  // Nothing outside the destination was created, and the source is untouched.
  assert.deepEqual(fs.readdirSync(f.base).sort(), ['alice', 'backup']);
  assert.deepEqual(rowsOf(path.join(f.dataDir, 'core.db')), ROWS);
});

test('backup: the skip list keeps a log tail and a pid file out of the backup', async (t) => {
  const f = syntheticHome(t);
  const result = await runMigrate({ verb: 'backup', from: f.root, to: f.backup, log: () => {} });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  const tree = path.join(f.backup, LEGACY.homeDirName);
  assert.equal(fs.existsSync(path.join(tree, 'logs')), false);
  assert.equal(fs.existsSync(path.join(tree, 'data', 'memda.pid')), false);
  assert.equal(manifestOf(f.backup).entries.some((entry) => entry.path === 'logs/ctm.log'), false);
});

test('backup: refusals — no --to, a --to inside the source home, a --from that is not a legacy home', async (t) => {
  const f = syntheticHome(t);

  const missing = await runMigrate({ verb: 'backup', from: f.root, log: () => {} });
  assert.equal(missing.exitCode, 2);
  assert.match(missing.refusals.join('\n'), /--to is required/);

  const inside = await runMigrate({ verb: 'backup', from: f.root, to: path.join(f.root, 'backup'), log: () => {} });
  assert.equal(inside.exitCode, 2);
  assert.match(inside.refusals.join('\n'), /inside the home being backed up/);
  assert.equal(fs.existsSync(path.join(f.root, 'backup')), false, 'nothing was written');

  const wrong = await runMigrate({ verb: 'backup', from: f.home, to: f.backup, log: () => {} });
  assert.equal(wrong.exitCode, 2);
  assert.match(wrong.refusals.join('\n'), new RegExp(`must be a "${LEGACY.homeDirName}" install home`));
  assert.equal(fs.existsSync(f.backup), false, 'nothing was written');
});

test('restore: damage the original, restore, and prove byte and row equality', async (t) => {
  const f = syntheticHome(t);
  const made = await runMigrate({ verb: 'backup', from: f.root, to: f.backup, log: () => {} });
  assert.equal(made.exitCode, 0, JSON.stringify(made.refusals));
  const manifest = manifestOf(f.backup);

  // Damage the original beyond use: a file gone, the database replaced by garbage, a text file edited.
  fs.rmSync(path.join(f.dataDir, 'notes.txt'));
  fs.writeFileSync(path.join(f.dataDir, 'core.db'), 'not a database any more\n');
  fs.writeFileSync(path.join(f.root, 'live-data', 'state.json'), '{ "ok": false, "damaged": true }\n');

  const result = await runMigrate({ verb: 'restore', from: f.backup, to: f.restored, log: () => {} });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.ok, true);
  assert.equal(result.restore.verified, manifest.entries.filter((entry) => entry.kind === 'file' || entry.kind === 'db').length);
  assert.equal(result.restore.mismatches, 0);

  // Byte equality with the manifest, and row equality for the database.
  for (const entry of manifest.entries) {
    if (entry.kind !== 'file' && entry.kind !== 'db') continue;
    assert.equal(sha256(path.join(f.restored, entry.path)), entry.sha256, entry.path);
  }
  assert.deepEqual(rowsOf(path.join(f.restored, 'data', 'core.db')), ROWS);
  assert.equal(fs.readFileSync(path.join(f.restored, 'data', 'notes.txt'), 'utf8'), NOTES);
  assert.equal(fs.readFileSync(path.join(f.restored, 'live-data', 'state.json'), 'utf8'), '{ "ok": true }\n');
  // The symlink comes back as a link, and the damaged original is left exactly as it was: a restore
  // writes into --to and nowhere else.
  assert.equal(fs.readlinkSync(path.join(f.restored, 'data', 'alias.txt')), 'notes.txt');
  assert.equal(fs.readFileSync(path.join(f.dataDir, 'core.db'), 'utf8'), 'not a database any more\n');
  assert.equal(fs.existsSync(path.join(f.dataDir, 'notes.txt')), false);
});

test('restore: a damaged backup is refused before a byte is written', async (t) => {
  const f = syntheticHome(t);
  assert.equal((await runMigrate({ verb: 'backup', from: f.root, to: f.backup, log: () => {} })).exitCode, 0);
  fs.appendFileSync(path.join(f.backup, LEGACY.homeDirName, 'data', 'notes.txt'), 'tampered\n');

  const result = await runMigrate({ verb: 'restore', from: f.backup, to: f.restored, log: () => {} });
  assert.equal(result.exitCode, 1);
  assert.equal(result.ok, false);
  assert.match(result.refusals.join('\n'), /digest does not match the manifest/);
  assert.equal(fs.existsSync(f.restored), false, 'nothing was written');

  // The same rule through the module API, and a restore target that is not empty is a refusal too.
  assert.equal(restoreBackup({ from: f.backup, to: f.restored }).exitCode, 1);
  fs.mkdirSync(f.restored, { recursive: true });
  fs.writeFileSync(path.join(f.restored, 'already-here'), 'x\n');
  const dirty = restoreBackup({ from: f.backup, to: f.restored });
  assert.equal(dirty.exitCode, 2);
  assert.match(dirty.refusals.join('\n'), /is not empty/);
});

test('restore: refusals — no manifest, no --to, and a --to inside the backup', async (t) => {
  const f = syntheticHome(t);
  assert.equal((await runMigrate({ verb: 'backup', from: f.root, to: f.backup, log: () => {} })).exitCode, 0);

  const noManifest = await runMigrate({ verb: 'restore', from: f.base, to: f.restored, log: () => {} });
  assert.equal(noManifest.exitCode, 2);
  assert.match(noManifest.refusals.join('\n'), new RegExp(`no ${MANIFEST_NAME}`));

  const noTo = await runMigrate({ verb: 'restore', from: f.backup, log: () => {} });
  assert.equal(noTo.exitCode, 2);
  assert.match(noTo.refusals.join('\n'), /--to is required/);

  // `--to` inside the backup would rewrite the backup it is reading: refused, and the backup is intact.
  const inside = await runMigrate({ verb: 'restore', from: f.backup, to: path.join(f.backup, 'restore'), log: () => {} });
  assert.equal(inside.exitCode, 2);
  assert.match(inside.refusals.join('\n'), /must not be inside the backup/);
  assert.equal(fs.existsSync(path.join(f.backup, 'restore')), false);
});

test('backupHome/restoreBackup are exported for callers that drive them directly', async (t) => {
  const f = syntheticHome(t);
  const made = backupHome({ home: f.root, to: f.backup });
  assert.equal(made.ok, true, JSON.stringify(made.refusals));
  assert.equal(made.tree, path.join(f.backup, LEGACY.homeDirName));
  const back = restoreBackup({ from: f.backup, to: f.restored });
  assert.equal(back.ok, true, JSON.stringify(back.refusals));
  assert.equal(back.restored, made.totals.files + made.totals.dbs);
  assert.equal(back.verified, back.restored);
});

test('backup: top-level skip names apply at the home and data level only; session-hosts records are never carried', (t) => {
  const f = syntheticHome(t);
  write(path.join(f.dataDir, 'session-hosts', 'host-a.json'), '{ "pid": 1 }\n');
  write(path.join(f.root, 'live-data', 'plugin-x', 'logs', 'keep.txt'), 'nested data the real run copies\n');
  write(path.join(f.root, 'live-data', 'plugin-x', 'run', 'state.json'), '{}\n');
  const made = backupHome({ home: f.root, to: f.backup });
  assert.equal(made.ok, true, JSON.stringify(made.refusals));
  const tree = made.tree;
  assert.equal(fs.existsSync(path.join(tree, 'data', 'session-hosts')), false, 'no host records in the copy');
  assert.equal(fs.existsSync(path.join(tree, 'logs')), false, 'the top-level logs dir is still skipped');
  assert.equal(fs.existsSync(path.join(tree, 'live-data', 'plugin-x', 'logs', 'keep.txt')), true, 'a nested logs dir is carried');
  assert.equal(fs.existsSync(path.join(tree, 'live-data', 'plugin-x', 'run', 'state.json')), true, 'a nested run dir is carried');
});

// Reading a source file over 2 GiB whole throws `RangeError: File size (...) is greater than 2 GiB`: the source
// check hashed every file with readFileSync. sha256File must stream, so a fs whose readFileSync throws
// still hashes, and a file that spans several chunks hashes to the same digest as the whole buffer.
test('sha256File streams in chunks and never calls readFileSync (a home holds files over 2 GiB)', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'spans-chunks.bin');
  const bytes = crypto.randomBytes((1 << 20) * 2 + 17);
  fs.writeFileSync(file, bytes);
  const noWholeReads = { ...fs, readFileSync: () => { throw new RangeError('readFileSync must not be used to hash'); } };
  assert.equal(sha256File(file, noWholeReads), crypto.createHash('sha256').update(bytes).digest('hex'));
  fs.writeFileSync(file, '');
  assert.equal(sha256File(file, noWholeReads), crypto.createHash('sha256').update('').digest('hex'), 'an empty file');
});

// A live home deletes files between the walk and the copy (a renamed temp file, a rotated log). That file
// is left out and counted skipped, never a crash; the rehearsal's before/after source check names it.
test('backupHome: a file that vanishes between the walk and its copy is skipped, not a crash', (t) => {
  const f = syntheticHome(t);
  const gone = path.join(f.dataDir, 'notes.txt');
  const vanishing = { ...fs, copyFileSync: (src, dst, mode) => {
    if (src === gone) { fs.rmSync(gone); const e = new Error(`ENOENT: no such file, copyfile '${src}'`); e.code = 'ENOENT'; throw e; }
    return fs.copyFileSync(src, dst, mode);
  } };
  const result = backupHome({ home: f.root, to: f.backup, fs: vanishing });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.totals.files, 1, JSON.stringify(result.totals));
  assert.equal(fs.existsSync(path.join(f.backup, LEGACY.homeDirName, 'data', 'notes.txt')), false);
  assert.throws(() => backupHome({ home: f.root, to: path.join(f.base, 'backup-2'), fs: { ...fs, copyFileSync: () => { const e = new Error('EIO'); e.code = 'EIO'; throw e; } } }), { code: 'EIO' }, 'any other copy failure still throws');
});

// The copy dropped *.log/*.tmp/*.lock/*.marker at EVERY depth, while the real
// file step carries them inside a carried dir, so a rehearsal never checked their carry. Below the top
// level the copy now leaves out only a SQLite -wal/-shm beside a real database (its snapshot holds the
// rows); top-level names and patterns are unchanged.
test('backup: nested logs/tmp/lock/marker files are carried; only a real database\'s nested -wal/-shm is left out', (t) => {
  const f = syntheticHome(t);
  const nested = path.join(f.root, 'live-data', 'plugin-x');
  write(path.join(nested, 'recovery.log'), 'a nested log the real run carries\n');
  write(path.join(nested, 'work.tmp'), 'tmp\n');
  write(path.join(nested, 'state.lock'), '1\n');
  write(path.join(nested, 'clean.marker'), 'm\n');
  write(path.join(nested, 'orphan.db-wal'), 'no database beside me\n');
  const db = new DatabaseSync(path.join(nested, 'journal.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t (x); INSERT INTO t VALUES (1);');
  t.after(() => db.close());
  assert.ok(fs.existsSync(path.join(nested, 'journal.sqlite-wal')), 'the nested database has a live WAL');
  write(path.join(f.dataDir, 'top.log'), 'a top-level data log stays skipped\n');
  const made = backupHome({ home: f.root, to: f.backup });
  assert.equal(made.ok, true, JSON.stringify(made.refusals));
  const copied = path.join(made.tree, 'live-data', 'plugin-x');
  for (const name of ['recovery.log', 'work.tmp', 'state.lock', 'clean.marker', 'orphan.db-wal', 'journal.sqlite']) {
    assert.equal(fs.existsSync(path.join(copied, name)), true, `${name} is carried`);
  }
  assert.equal(fs.existsSync(path.join(copied, 'journal.sqlite-wal')), false, 'the real database\'s WAL is folded into its snapshot');
  assert.equal(fs.existsSync(path.join(copied, 'journal.sqlite-shm')), false);
  assert.equal(fs.existsSync(path.join(made.tree, 'data', 'top.log')), false, 'top-level patterns are unchanged');
  const copy = new DatabaseSync(path.join(copied, 'journal.sqlite'), { readOnly: true });
  try { assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM t').get().n, 1, 'the WAL-only row is in the snapshot'); } finally { copy.close(); }
});

// A regular file is copied with COPYFILE_FICLONE, so on APFS the
// rehearsal copy is a copy-on-write clone instead of a second full tree. These run on Linux, where Node
// falls back to an ordinary copy: they pin the flag and prove the fallback is byte-for-byte unchanged and
// independent of the source. The APFS clone path itself is untested until a Mac rehearsal runs it.
test('backup: regular files are copied with COPYFILE_FICLONE; databases still go through VACUUM INTO', (t) => {
  const f = syntheticHome(t);
  const calls = [];
  const spy = { ...fs, copyFileSync: (src, dest, flags) => { calls.push({ src, flags }); return fs.copyFileSync(src, dest, flags); } };
  const made = backupHome({ home: f.root, to: f.backup, fs: spy });
  assert.equal(made.ok, true, JSON.stringify(made.refusals));
  assert.ok(calls.length >= 1 && calls.length === made.totals.files, `one copy per regular file (${calls.length} vs ${made.totals.files})`);
  for (const call of calls) assert.equal(call.flags, fs.constants.COPYFILE_FICLONE, `${call.src} is cloned where the file system can`);
  assert.ok(made.totals.dbs >= 1, 'the fixture holds a database');
  for (const call of calls) assert.notEqual(fs.readFileSync(call.src).subarray(0, 15).toString('latin1'), 'SQLite format 3', `${call.src}: a database is never byte-copied or cloned`);
});

test('backup: the fallback copy (no copy-on-write here) is byte-identical and independent of the source', (t) => {
  const f = syntheticHome(t);
  const made = backupHome({ home: f.root, to: f.backup });
  assert.equal(made.ok, true, JSON.stringify(made.refusals));
  const manifest = JSON.parse(fs.readFileSync(path.join(f.backup, MANIFEST_NAME), 'utf8'));
  const files = manifest.entries.filter((entry) => entry.kind === 'file');
  assert.ok(files.length >= 1);
  for (const entry of files) {
    const src = path.join(f.root, entry.path);
    const copy = path.join(made.tree, entry.path);
    assert.equal(sha256(copy), sha256(src), `${entry.path}: same bytes`);
    assert.equal(sha256(copy), entry.sha256, `${entry.path}: manifest digest`);
    assert.equal(fs.statSync(copy).mode & 0o777, fs.statSync(src).mode & 0o777, `${entry.path}: same mode`);
    assert.notEqual(fs.statSync(copy).ino, fs.statSync(src).ino, `${entry.path}: its own inode`);
  }
  const first = files[0];
  const before = sha256(path.join(made.tree, first.path));
  fs.appendFileSync(path.join(f.root, first.path), 'a later write to the live source\n');
  assert.equal(sha256(path.join(made.tree, first.path)), before, 'a write to the source never reaches the copy');
});

// A read-only VACUUM INTO of a WAL database that was closed cleanly can create an empty -wal and a -shm
// beside it in the SOURCE and leave both. snapshotSourceDatabase reads such a database with immutable=1;
// one whose -wal exists is read as before.
test('backup: a cleanly closed WAL database is snapshotted without creating a -wal or -shm in the source', (t) => {
  const f = syntheticHome(t);
  const journals = path.join(f.root, 'live-data', 'usage-journals');
  fs.mkdirSync(journals, { recursive: true });
  const closed = path.join(journals, 'usage-1-example.sqlite');
  const w = new DatabaseSync(closed);
  w.exec('PRAGMA journal_mode=WAL; CREATE TABLE t (x); INSERT INTO t VALUES (1), (2);');
  w.close();
  assert.deepEqual(fs.readdirSync(journals), ['usage-1-example.sqlite'], 'a clean close leaves no sidecar');
  const before = sha256(closed);
  const made = backupHome({ home: f.root, to: f.backup });
  assert.equal(made.ok, true, JSON.stringify(made.refusals));
  assert.deepEqual(fs.readdirSync(journals), ['usage-1-example.sqlite'], 'the copy created no -wal or -shm in the source');
  assert.equal(sha256(closed), before, 'the source database is byte-identical');
  const copy = new DatabaseSync(path.join(made.tree, 'live-data', 'usage-journals', 'usage-1-example.sqlite'), { readOnly: true });
  try { assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM t').get().n, 2, 'the snapshot holds every row'); } finally { copy.close(); }
});

test('snapshotSourceDatabase: a database that changes under the immutable read is retaken the ordinary way', (t) => {
  const { snapshotSourceDatabase } = require('../lib/migrate/backup');
  const base = tmpDir(t, 'snapshot-retake-');
  const file = path.join(base, 'a.sqlite');
  const w = new DatabaseSync(file);
  w.exec('PRAGMA journal_mode=WAL; CREATE TABLE t (x); INSERT INTO t VALUES (1);');
  w.close();
  assert.equal(snapshotSourceDatabase(file, path.join(base, 'one.db')), 'immutable');
  let stats = 0;
  const moving = { ...fs, statSync: (p, ...rest) => {
    const s = fs.statSync(p, ...rest);
    return p === file && ++stats > 1 ? { ...s, mtimeMs: s.mtimeMs + 1 } : s;
  } };
  assert.equal(snapshotSourceDatabase(file, path.join(base, 'two.db'), moving), 'read-only-retake', 'a changed main file falls back');
  const copy = new DatabaseSync(path.join(base, 'two.db'), { readOnly: true });
  try { assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM t').get().n, 1); } finally { copy.close(); }
  // A database whose -wal exists (a live writer) is never read immutably: committed rows may be only in the WAL.
  const live = new DatabaseSync(path.join(base, 'live.sqlite'));
  live.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t (x); INSERT INTO t VALUES (1);');
  t.after(() => live.close());
  assert.equal(snapshotSourceDatabase(path.join(base, 'live.sqlite'), path.join(base, 'three.db')), 'read-only');
  const third = new DatabaseSync(path.join(base, 'three.db'), { readOnly: true });
  try { assert.equal(third.prepare('SELECT COUNT(*) AS n FROM t').get().n, 1, 'the WAL-only row is in the snapshot'); } finally { third.close(); }

  // An immutable read that THROWS is abandoned the same way -- the partial `dest` goes and the
  // ordinary read-only read takes the snapshot. The seam makes the throw happen without a live writer
  // (a torn read can surface as SQLITE_CORRUPT, errcode 11). A fresh
  // cleanly closed WAL database is used: the retake above (a WAL database read the ordinary way) left
  // its own -wal beside `file`, so `file` is no longer sidecar-free and takes the plain path.
  const torn = path.join(base, 'torn.sqlite');
  const t2 = new DatabaseSync(torn);
  t2.exec('PRAGMA journal_mode=WAL; CREATE TABLE t (x); INSERT INTO t VALUES (7);');
  t2.close();
  assert.deepEqual(fs.readdirSync(base).filter((name) => name.startsWith('torn.sqlite')), ['torn.sqlite'], 'no sidecar yet');
  const tornDest = path.join(base, 'four.db');
  let immutableThrows = 0;
  const how = snapshotSourceDatabase(torn, tornDest, fs, {
    vacuumInto: (location, dest) => {
      if (String(location).includes('immutable=1')) {
        immutableThrows += 1;
        throw Object.assign(new Error('database disk image is malformed'), { errcode: 11 });
      }
      return vacuumInto(location, dest);
    },
  });
  assert.equal(how, 'read-only-retake', 'a thrown immutable read is retaken, not propagated');
  assert.equal(immutableThrows, 1, 'the immutable read was attempted once');
  const fourth = new DatabaseSync(tornDest, { readOnly: true });
  try { assert.equal(fourth.prepare('SELECT COUNT(*) AS n FROM t').get().n, 1, 'the retake equals the source'); } finally { fourth.close(); }
});

// A run that cannot read the source must fail with
// ONE bare refusal, `database disk image is malformed` -- no name, no phase. The immutable read is read
// with `immutable=1`, so a failure there is never evidence about the SOURCE: it is retaken read-only, and
// only a PLAIN read that still reports corruption fails the run -- named, and classified exit 1,
// never an exit-3 crash and never a skipped database.
test('snapshotSourceDatabase: corruption on a plain read-only read is a named refusal, never a skip', (t) => {
  const { snapshotSourceDatabase } = require('../lib/migrate/backup');
  const base = tmpDir(t, 'snapshot-corrupt-');
  const wal = path.join(base, 'wal.sqlite');
  const w = new DatabaseSync(wal);
  w.exec('PRAGMA journal_mode=WAL; CREATE TABLE t (x); INSERT INTO t VALUES (1);');
  w.close();
  assert.equal(fs.existsSync(`${wal}-wal`), false, 'a clean close leaves no sidecar');

  // (a) the immutable attempt throws AND the plain read reports corruption: the retake runs, and ITS
  // error is the one that propagates -- the plain-read message, the file's own name, the exit-1 code.
  const outA = path.join(base, 'out-a.db');
  let attempts = 0;
  assert.throws(
    () => snapshotSourceDatabase(wal, outA, fs, {
      vacuumInto: (location, dest) => {
        attempts += 1;
        void dest;
        throw Object.assign(new Error('database disk image is malformed'), { errcode: 11 });
      },
    }),
    (error) => {
      assert.equal(error.name, 'CorruptSourceDatabaseError');
      assert.match(error.message, /^source database reports corruption on a plain read-only read: /);
      assert.ok(error.message.includes(wal), `the refusal names the file: ${error.message}`);
      assert.equal(error.errcode, 11, 'classifies it as an exit-1 refusal, never a crash');
      assert.equal(error.file, wal);
      return true;
    },
  );
  assert.equal(fs.existsSync(outA), false, 'no partial snapshot is left behind');
  assert.equal(attempts, 2, 'the immutable attempt was retaken read-only before refusing');

  // (b) a really corrupt copy (a truncated temp file, no injection at all): the same named refusal.
  const broken = path.join(base, 'broken.sqlite');
  fs.copyFileSync(wal, broken);
  fs.truncateSync(broken, 40);
  assert.throws(
    () => snapshotSourceDatabase(broken, path.join(base, 'never.db')),
    /source database reports corruption on a plain read-only read: /,
  );
  assert.equal(fs.existsSync(path.join(base, 'never.db')), false, 'no partial snapshot is left behind');
});

// ---------------------------------------------------------------------------------------------------
// The page-delta
// sync compares PAGE p of its base snapshot with page p of the source, so the base must be page-identical.
// `VACUUM INTO` (vacuumInto) renumbers pages -- a page of its copy is not that page of the source -- so a
// sync base is taken with SQLite's ONLINE BACKUP API (backupInto), which copies page i to page i.
// ---------------------------------------------------------------------------------------------------

// SQLite's default page size, and page 1 is read from byte 100: its first 100 bytes are the file header
// (which carries change counters), and the comparison covers page 1 from byte 100 on for exactly that reason.
const PAGE = 4096;
const PAGE_1_FROM = 100;

// One sha256 per 4096-byte page window, page 1 starting at byte 100. Two files are compared window by
// window, so a renumbered page shows up as a difference and a same-page copy as a match.
function pageDigests(file) {
  const buf = fs.readFileSync(file);
  const out = [];
  for (let off = PAGE_1_FROM; off + PAGE <= buf.length; off += PAGE) {
    out.push(crypto.createHash('sha256').update(buf.subarray(off, off + PAGE)).digest('hex'));
  }
  return out;
}

function differingPages(a, b) {
  let diff = 0;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) if (a[i] !== b[i]) diff += 1;
  return diff;
}

test('a backup-API snapshot of a live WAL database is page-identical and adds no sidecar', (t) => {
  const dir = tmpDir(t, 'page-snapshot-');
  const srcDir = path.join(dir, 'source');
  const destDir = path.join(dir, 'base.next');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(destDir, { recursive: true });
  const src = path.join(srcDir, 'core.db');
  const dest = path.join(destDir, 'core.db');

  // A WAL database with 2,000 rows of a 3,000-byte blob each, and a writer LEFT OPEN with uncheckpointed
  // frames: the main file alone is not the whole database at snapshot time.
  const blob = 'x'.repeat(3000);
  const writer = new DatabaseSync(src);
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t (id INTEGER PRIMARY KEY, body BLOB)');
  writer.exec('BEGIN');
  {
    const insert = writer.prepare('INSERT INTO t (id, body) VALUES (?, ?)');
    for (let id = 1; id <= 2000; id += 1) insert.run(id, blob);
  }
  writer.exec('COMMIT');
  t.after(() => { try { writer.close(); } catch { /* already closed by the test body */ } });
  assert.ok(fs.existsSync(`${src}-wal`) && fs.statSync(`${src}-wal`).size > 0, 'the writer holds uncheckpointed WAL frames');

  const before = fs.readdirSync(srcDir).sort();
  const how = snapshotSourceDatabase(src, dest, fs, { method: 'backup' });
  assert.equal(how, 'read-only', 'a live WAL database is read through the ordinary read-only connection');
  // The snapshot itself created nothing beside the source (no -wal/-shm of its own).
  assert.deepEqual(fs.readdirSync(srcDir).sort(), before, 'the source directory listing is unchanged');

  // The writer's close is the last connection: it checkpoints the WAL into the main file and removes the
  // sidecars, so the main file now holds the whole database the snapshot was taken of.
  writer.close();
  assert.equal(fs.existsSync(`${src}-wal`), false, 'the close checkpointed and removed the -wal');

  const srcPages = pageDigests(src);
  assert.ok(srcPages.length > 1000, `a multi-page fixture: ${srcPages.length} pages`);
  assert.equal(differingPages(srcPages, pageDigests(dest)), 0, 'every page of the copy is page-identical to the source');

  // A later write touches only the pages it lands on: a handful, never a renumbered file.
  const later = new DatabaseSync(src);
  later.exec('BEGIN');
  {
    const insert = later.prepare('INSERT INTO t (id, body) VALUES (?, ?)');
    for (let id = 2001; id <= 2005; id += 1) insert.run(id, blob);
  }
  later.exec('COMMIT');
  later.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  later.close();
  const changed = differingPages(srcPages, pageDigests(src));
  assert.ok(changed > 0, `the five new rows changed at least one page: ${changed}`);
  assert.ok(changed < 20, `only the touched pages differ: ${changed}`);
});

// Failure path: a source that is not a database under `method: 'backup'` is still classified by
// isCorruptionError (the child's stderr matches NOT_A_DATABASE_RE -> errcode 11), so the plain read-only
// read refuses by name instead of crashing -- the same contract the VACUUM INTO path has.
test('backupInto: a child failure carries the child stderr and the corruption class', (t) => {
  const dir = tmpDir(t, 'page-snapshot-bad-');
  const junk = path.join(dir, 'junk.sqlite');
  fs.writeFileSync(junk, 'not a database any more\n'.repeat(20));

  assert.throws(() => backupInto(junk, path.join(dir, 'out.db')), (error) => {
    assert.match(error.message, /file is not a database/, `the child stderr is carried: ${error.message}`);
    assert.equal(error.errcode, 11, 'a corruption-regex match carries the corrupt class');
    return true;
  });

  assert.throws(
    () => snapshotSourceDatabase(junk, path.join(dir, 'never.db'), fs, { method: 'backup' }),
    (error) => {
      assert.equal(error.name, 'CorruptSourceDatabaseError');
      assert.match(error.message, /^source database reports corruption on a plain read-only read: /);
      assert.equal(error.errcode, 11, 'classifies it as an exit-1 refusal, never a crash');
      return true;
    },
  );
  assert.equal(fs.existsSync(path.join(dir, 'never.db')), false, 'no partial snapshot is left behind');
});
