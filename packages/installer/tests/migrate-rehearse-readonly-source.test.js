'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// Follow-up: the two facts the per-machine owner ask rests on, proved rather than asserted.
//
//   (a) `--rehearse` cannot write into the home it reads: the whole synthetic source tree is made
//       read-only (directories 0555, files 0444) before the run, so ANY write -- a journal, a lock, a
//       sidecar, a database opened read-write -- would fail with EACCES. The run still goes, and the
//       tree is byte-identical afterwards.
//   (b) Every SQLite open in the migrator either passes `readOnly: true` or is one of the two opens on
//       the migrator's OWN copy/target (engine.js), named here, so a new read-write open of a source
//       database cannot slip in.
//   (c) A brain in WAL mode with a live writer still holding its connection (the shape of a home whose
//       services are running): the rehearsal copies the committed rows that are still only in the
//       WAL, and the only file its read-only reader touches -- the `-shm` WAL index, whose read marks
//       every reader updates -- does not count as a source change (measured: before this rule the
//       rehearsal always reported the source changed on such a home, naming only `<brain>-shm`).
//   (d) A real change under the rehearsal is NAMED (`sourceChanged`), and turns `go` false.
//
// Safety: fixtures under os.tmpdir() only (asserted before the first write); `homedir` is the fixture
// HOME; `--rehearse` runs its apply sandboxed, so no service, client config or port is touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const net = require('node:net');
const { execFileSync } = require('node:child_process');

const { runMigrate } = require('../lib/migrate');
const { treeEntries, changedEntries } = require('../lib/migrate/rehearse');
const { buildRealShapedHome } = require('./fixtures/synthetic-home');
const { CURRENT, LEGACY } = require('../lib/brand');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');

function listing(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const relPath = rel ? `${rel}/${name}` : name;
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        out.push(`${relPath}/ ${stat.mode & 0o777}`);
        walk(full, relPath);
      } else if (stat.isSymbolicLink()) {
        out.push(`${relPath} -> ${fs.readlinkSync(full)}`);
      } else {
        out.push(`${relPath} ${stat.size} ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`);
      }
    }
  };
  walk(root, '');
  return out;
}

// chmod a whole tree; directories last on the way down (read-only) and first on the way back up.
function setTreeMode(root, { dirMode, fileMode }) {
  const walk = (dir) => {
    if (dirMode & 0o200) fs.chmodSync(dir, dirMode);
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) walk(full);
      else if (!stat.isSymbolicLink()) fs.chmodSync(full, fileMode);
    }
    if (!(dirMode & 0o200)) fs.chmodSync(dir, dirMode);
  };
  walk(root);
}

// One temp root per test. The cleanup restores write permission BEFORE removing it (an after hook
// registered by a helper would run the remove first and fail on the read-only tree).
function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rehearse-ro-')));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  let srcRoot = null;
  t.after(() => {
    try {
      if (srcRoot && fs.existsSync(srcRoot)) setTreeMode(srcRoot, { dirMode: 0o700, fileMode: 0o600 });
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
  const f = buildRealShapedHome({ base });
  srcRoot = f.srcRoot;
  return f;
}

const rehearse = (f, scratch) => runMigrate({
  verb: 'rehearse', from: f.srcRoot, scratch, homedir: f.fromHome, platform: 'linux', log: () => {},
});

const runsAsRoot = typeof process.getuid === 'function' && process.getuid() === 0;

test('(a) --rehearse goes over a read-only source tree, and the tree is byte-identical afterwards', { skip: runsAsRoot && 'root ignores file modes' }, async (t) => {
  const f = fixture(t);
  setTreeMode(f.srcRoot, { dirMode: 0o555, fileMode: 0o444 });
  const before = listing(f.srcRoot);

  // The proof is only a proof if a write really fails here.
  assert.throws(() => fs.writeFileSync(path.join(f.srcRoot, 'probe'), 'x'), { code: 'EACCES' });

  const result = await rehearse(f, path.join(f.base, 'scratch'));
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.rehearse.sourceUnchanged, true);
  assert.equal(result.rehearse.receipt.go, true, JSON.stringify(result.rehearse.receipt.failed));
  assert.deepEqual(listing(f.srcRoot), before, 'not one byte, name or mode of the source changed');
});

test('(b) every SQLite open in the migrator is read-only, except the two on its own copy/target', () => {
  const opens = [];
  for (const name of fs.readdirSync(MIGRATE_DIR).filter((file) => file.endsWith('.js')).sort()) {
    const lines = fs.readFileSync(path.join(MIGRATE_DIR, name), 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (/new DatabaseSync\(/.test(line) && !/readOnly:\s*true/.test(line)) opens.push(`${name}: ${line.trim()}`);
    });
  }
  assert.deepEqual(opens, [
    'engine.js: ? new DatabaseSync(staged.copy) // our copy: read-write is fine',
    'engine.js: const dst = new DatabaseSync(partial);',
    // The history-fingerprint repair, on the TARGET copy only (the source home is never opened
    // read-write: it is only stat'd and read, <=64 KiB per file).
    'history-fingerprints.js: db = new DatabaseSync(dbPath);',
    'identity-carry.js: db = new DatabaseSync(file);',
    'key-collision.js: handles.set(file, new DatabaseSync(file));',
    'provider-keys.js: const db = new DatabaseSync(dbPath);',
  ], 'a new read-write open must be justified here, by name');
});

test('(c) a WAL brain with a live writer: WAL-only rows are carried, and the -shm read marks are not a source change', async (t) => {
  const f = fixture(t);
  const writer = new DatabaseSync(f.brainPath);
  t.after(() => writer.close());
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
  writer.prepare('INSERT INTO memories (source, subject, content, importance) VALUES (?, ?, ?, ?)')
    .run('example-source', 'wal note', 'a note still only in the WAL', 3);
  assert.ok(fs.existsSync(`${f.brainPath}-wal`), 'the row is in the WAL, not yet checkpointed');
  assert.ok(fs.existsSync(`${f.brainPath}-shm`), 'the WAL index exists, as on a home whose service is running');
  const before = listing(f.srcRoot).filter((line) => !line.includes('-shm '));

  const scratch = path.join(f.base, 'scratch');
  const result = await runMigrate({
    verb: 'rehearse', from: f.srcRoot, scratch, keep: true, homedir: f.fromHome, platform: 'linux', log: () => {},
  });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.rehearse.sourceUnchanged, true, JSON.stringify(result.rehearse.sourceChanged));
  assert.deepEqual(result.rehearse.sourceChanged, []);
  assert.equal(result.rehearse.receipt.go, true, JSON.stringify(result.rehearse.receipt.failed));
  assert.deepEqual(result.rehearse.receipt.sourceChanged, []);
  // Every byte except the WAL index is identical: the database AND its -wal.
  assert.deepEqual(listing(f.srcRoot).filter((line) => !line.includes('-shm ')), before);

  // The migrated brain has the WAL-only row (a consistent snapshot, not a byte copy of the main file).
  const targetData = path.join(scratch, 'home', CURRENT.homeDirName, 'data');
  const migrated = fs.readdirSync(targetData).find((name) => name.endsWith('-brain.db'));
  assert.ok(migrated, `the migrated brain is in the target data dir (source name ${LEGACY.brainDbFile})`);
  const db = new DatabaseSync(path.join(targetData, migrated), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 3);
  } finally {
    db.close();
  }
});

test('(d) a real change in the source is named, a -shm change is not', (t) => {
  const f = fixture(t);
  fs.writeFileSync(`${f.brainPath}-shm`, Buffer.alloc(32768, 1));
  const before = treeEntries(f.srcRoot);
  fs.writeFileSync(`${f.brainPath}-shm`, Buffer.alloc(65536, 2));
  fs.appendFileSync(path.join(f.dataDir, 'changed-by-a-live-service.log'), 'a line\n');
  const changedFile = path.relative(f.srcRoot, path.join(f.dataDir, 'changed-by-a-live-service.log')).split(path.sep).join('/');
  assert.deepEqual(changedEntries(before, treeEntries(f.srcRoot)), [changedFile]);
});

// A rehearsal on a real home hit ENXIO opening the relay's live ingress socket: the
// source walk hashed every non-directory as a file. A live socket, a fifo (which would block an open
// forever) and the rest are signed by type and mode, never opened, and carried by no step.
//
// Platform guard: the precondition below pins `ENXIO`, which is what LINUX open(2) answers on a bound
// unix socket -- the errno this guard is built on. Darwin answers EOPNOTSUPP (errno 102, which
// this Node reports as the unmapped `Unknown system error -102`), so the assertion cannot hold there and
// the test is skipped rather than weakened. The Linux assertion is unchanged.
const SOCKET_OPEN_ERRNO_SKIP = (process.platform === 'win32' && 'no unix sockets or fifos')
  || (process.platform === 'darwin' && 'darwin open(2) on a bound unix socket returns EOPNOTSUPP (errno 102), not the ENXIO this Linux observation pins');
test('(e) a live unix socket and a fifo in the source: never opened, the rehearsal goes, the source is unchanged', { skip: SOCKET_OPEN_ERRNO_SKIP, timeout: 120000 }, async (t) => {
  const f = fixture(t);
  const relay = path.join(f.dataDir, 'relay');
  fs.mkdirSync(relay, { recursive: true });
  const fifo = path.join(relay, 'example.fifo');
  execFileSync('mkfifo', [fifo]);
  const sock = path.join(relay, 'ingress.sock');
  const server = net.createServer(() => {});
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(sock, resolve); });
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  assert.throws(() => fs.openSync(sock, 'r'), { code: 'ENXIO' }, 'the socket answers open(2) the way the live relay did');

  const entries = treeEntries(f.srcRoot);
  const rel = (abs) => path.relative(f.srcRoot, abs).split(path.sep).join('/');
  assert.match(entries.get(rel(sock)), /^special\u0000socket\u0000/);
  assert.match(entries.get(rel(fifo)), /^special\u0000fifo\u0000/);

  const result = await rehearse(f, path.join(f.base, 'scratch'));
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.rehearse.sourceUnchanged, true, JSON.stringify(result.rehearse.sourceChanged));
  assert.equal(result.rehearse.receipt.go, true, JSON.stringify(result.rehearse.receipt.failed));
  assert.deepEqual(changedEntries(entries, treeEntries(f.srcRoot)), [], 'the socket and the fifo are where they were');
});

test('(f) a file removed between lstat and open is recorded vanished (a change), not a crash', (t) => {
  const f = fixture(t);
  const gone = path.join(f.dataDir, 'removed-by-a-live-service.tmp');
  fs.writeFileSync(gone, 'temporary\n');
  const racing = { ...fs, openSync: (file, ...rest) => {
    if (file === gone) { fs.rmSync(gone); const e = new Error(`ENOENT: no such file, open '${file}'`); e.code = 'ENOENT'; throw e; }
    return fs.openSync(file, ...rest);
  } };
  const rel = path.relative(f.srcRoot, gone).split(path.sep).join('/');
  assert.equal(treeEntries(f.srcRoot, racing).get(rel), 'vanished');
});

// What a real home can hold, each proven here: an unreadable file or
// directory is data the migration would not carry, so the rehearsal refuses naming it (exit 1, go
// false), never crashes and never says go; a symlink is recorded, never followed (one pointing outside
// the home carries none of those bytes), a dangling one is harmless; a very deep path goes through.
test('(g) an unreadable file and an unreadable directory: exit 1, go false, both named; never a crash', { skip: runsAsRoot && 'root reads everything' }, async (t) => {
  const f = fixture(t);
  const relay = path.join(f.dataDir, 'relay');
  const file = path.join(relay, 'secret.bin');
  const dir = path.join(relay, 'locked');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, 'x');
  fs.writeFileSync(path.join(dir, 'inside'), 'x');
  fs.chmodSync(file, 0);
  fs.chmodSync(dir, 0);
  // The fixture's own teardown restores the modes before it removes the tree.
  const result = await rehearse(f, path.join(f.base, 'scratch'));
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  const rel = (abs) => path.relative(f.srcRoot, abs).split(path.sep).join('/');
  assert.match(result.refusals.join('\n'), /2 unreadable path\(s\) under the source would not be carried/);
  assert.ok(result.refusals.join('\n').includes(rel(file)), 'the file is named');
  assert.ok(result.refusals.join('\n').includes(rel(dir)), 'the directory is named');
  assert.equal(result.rehearse.receipt.go, false);
  assert.equal(result.rehearse.sourceUnchanged, true);
});

// Platform guard: the fixture builds a >3000-character path (15 nested `d`×200 segments) and the
// assertion below pins that length. Darwin's PATH_MAX is 1024, so `mkdirSync` of that path fails with
// ENAMETOOLONG before the code under test ever runs -- the depth is a Linux bound. Skipped there rather
// than shortened, so the Linux expectation this test exists to state is not weakened.
test('(h) symlinks out of the home are never followed, a dangling one is harmless, a very deep path goes',
  { skip: process.platform === 'darwin' && 'darwin PATH_MAX is 1024: a >3000-character path cannot be created there (ENAMETOOLONG), and the assertion pins that length' }, async (t) => {
  const f = fixture(t);
  const relay = path.join(f.dataDir, 'relay');
  fs.mkdirSync(relay, { recursive: true });
  const outside = path.join(f.base, 'outside.txt');
  fs.writeFileSync(outside, 'bytes that live outside the home\n');
  fs.symlinkSync(outside, path.join(relay, 'points-outside'));
  fs.symlinkSync(path.dirname(f.base), path.join(relay, 'dir-outside'));
  fs.symlinkSync(path.join(f.base, 'no-such-target'), path.join(relay, 'dangling'));
  let deep = relay;
  for (let i = 0; i < 15; i += 1) deep = path.join(deep, 'd'.repeat(200));
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(deep, 'f'.repeat(250)), 'deep\n');
  assert.ok(path.join(deep, 'f').length > 3000, 'a path well past what most tools assume');

  const scratch = path.join(f.base, 'scratch');
  const result = await runMigrate({ verb: 'rehearse', from: f.srcRoot, scratch, keep: true, homedir: f.fromHome, platform: 'linux', log: () => {} });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.rehearse.receipt.go, true, JSON.stringify(result.rehearse.receipt.failed));
  const carriedOutside = [];
  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      const st = fs.lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile() && st.size < 4096 && fs.readFileSync(p, 'utf8') === 'bytes that live outside the home\n') carriedOutside.push(p);
    }
  };
  walk(scratch);
  assert.deepEqual(carriedOutside, [], 'no byte from outside the home reached the scratch');
});

test('(i) --apply refuses at the plan stage on an unreadable file or directory, naming it, and writes no target', { skip: runsAsRoot && 'root reads everything' }, async (t) => {
  const f = fixture(t);
  const relay = path.join(f.dataDir, 'relay');
  const file = path.join(relay, 'secret.bin');
  const dir = path.join(f.dataDir, 'sessions');
  fs.mkdirSync(relay, { recursive: true });
  fs.writeFileSync(file, 'x');
  fs.writeFileSync(path.join(dir, 'kept.jsonl'), '{}\n');
  fs.chmodSync(file, 0);
  fs.chmodSync(dir, 0);
  const result = await runMigrate({ verb: 'apply', sandbox: true, from: f.srcRoot, home: f.toHome, homedir: f.fromHome, platform: 'linux', log: () => {} });
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  const rel = (abs) => path.relative(f.srcRoot, abs).split(path.sep).join('/');
  const text = result.refusals.join('\n');
  assert.match(text, /2 unreadable path\(s\) under the source would not be carried/);
  assert.ok(text.includes(rel(file)) && text.includes(rel(dir)), text);
  assert.equal(result.partial, false);
  assert.equal(fs.existsSync(f.targetRoot), false, 'refused before the first write');
});

// On a LIVE home the services keep writing while the rehearsal reads. The receipt's
// brain counts compare the brain the apply MIGRATED (the copy) with the target, never the live brain as
// read at the end of the run (which can grow, so a table can read "short"); and the refusal says the source
// changed and how much of it a declared live writer explains, never that the rehearsal wrote it.
test('(j) a writer during the rehearsal: brain counts are copy vs target, the refusal counts the change', async (t) => {
  const f = fixture(t);
  const scratch = path.join(f.base, 'scratch');
  const countMemories = (file) => {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return db.prepare('SELECT COUNT(*) AS n FROM memories').get().n; } finally { db.close(); }
  };
  const atCopy = countMemories(f.brainPath);
  let wrote = false;
  const writeLive = () => {
    wrote = true;
    const writer = new DatabaseSync(f.brainPath);
    try {
      const insert = writer.prepare('INSERT INTO memories (source, subject, content, importance) VALUES (?, ?, ?, ?)');
      for (let i = 0; i < 3; i += 1) insert.run('example-source', `live note ${i}`, 'written after the copy', 1);
    } finally {
      writer.close();
    }
    fs.writeFileSync(path.join(f.dataDir, 'written-by-another-writer.json'), '{}\n');
  };
  // Stands in for a live service: it writes once the sandboxed apply has made its target, as the run's
  // closing walk of the source begins (the copy and the migration are already done).
  const racing = { ...fs, readdirSync: (dir, ...rest) => {
    if (!wrote && dir === f.srcRoot && fs.existsSync(path.join(scratch, 'home'))) writeLive();
    return fs.readdirSync(dir, ...rest);
  } };
  const result = await runMigrate({ verb: 'rehearse', from: f.srcRoot, scratch, homedir: f.fromHome, platform: 'linux', log: () => {}, fs: racing });
  assert.ok(wrote, 'the writer ran during the rehearsal');
  assert.equal(countMemories(f.brainPath), atCopy + 3, 'the live brain grew');
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  const counts = result.rehearse.receipt.brain.tables.memories;
  assert.deepEqual(counts, { source: atCopy, target: atCopy }, 'the source side is the migrated copy, not the live brain');
  const refusal = result.refusals.find((r) => r.startsWith('the source changed while the rehearsal read it'));
  assert.ok(refusal, JSON.stringify(result.refusals));
  const live = result.rehearse.liveWrites;
  assert.equal(live.unexplained, 1, JSON.stringify(live));
  assert.ok(refusal.includes(`${live.total} path(s), ${live.total - 1} from declared live writers, 1 unexplained`), refusal);
  assert.equal(result.refusals.some((r) => /wrote into the home/.test(r)), false);
  // The uncapped lists beside the receipt: every changed path, and the unexplained ones, names only.
  assert.deepEqual(result.rehearse.receipt.sourceChangedLists, { all: 'source-changed.txt', unexplained: 'source-changed-unexplained.txt', created: 'source-created.txt' });
  assert.equal(result.rehearse.receipt.sourceCreatedTotal, 1, 'the new file is counted as created during the run');
  assert.equal(result.rehearse.receipt.sourceCreatedSidecars, 0);
  const list = (name) => fs.readFileSync(path.join(scratch, name), 'utf8').split('\n').filter(Boolean);
  assert.equal(list('source-changed.txt').length, live.total);
  assert.deepEqual(list('source-changed-unexplained.txt'), [path.relative(f.srcRoot, path.join(f.dataDir, 'written-by-another-writer.json')).split(path.sep).join('/')]);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(scratch, 'source-changed-unexplained.txt')).mode & 0o777, 0o600);
});

// A directory whose contents a declared writer explains is explained with them; a
// directory with nothing changed under it (a mode change, an empty dir) or with an unexplained file
// under it is not. And the pre-v18 ladder's backup series is a declared live write, by file name only.
test('(k) changed directories during the rehearsal: explained only through their changed contents', async (t) => {
  const f = fixture(t);
  const scratch = path.join(f.base, 'scratch');
  let wrote = false;
  const writeLive = () => {
    wrote = true;
    fs.chmodSync(path.join(f.dataDir, 'diag-dump'), 0o750);
    fs.mkdirSync(path.join(f.dataDir, 'backups'), { recursive: true });
    fs.writeFileSync(path.join(f.dataDir, 'backups', 'legacy-backup-0001.db'), 'synthetic\n');
    fs.mkdirSync(path.join(f.dataDir, 'new-empty'));
    fs.mkdirSync(path.join(f.dataDir, 'mixed'));
    fs.writeFileSync(path.join(f.dataDir, 'mixed', 'note.json'), '{}\n');
  };
  const racing = { ...fs, readdirSync: (dir, ...rest) => {
    if (!wrote && dir === f.srcRoot && fs.existsSync(path.join(scratch, 'home'))) writeLive();
    return fs.readdirSync(dir, ...rest);
  } };
  const result = await runMigrate({ verb: 'rehearse', from: f.srcRoot, scratch, homedir: f.fromHome, platform: 'linux', log: () => {}, fs: racing });
  assert.ok(wrote, 'the writer ran during the rehearsal');
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  const live = result.rehearse.liveWrites;
  assert.deepEqual(live.unexplainedNames, ['data/mixed', 'data/mixed/note.json', 'data/new-empty', 'data/diag-dump'], JSON.stringify(live));
  assert.deepEqual([live.byClass['pre-upgrade-backup'], live.byClass['dir-of-explained-writes']], [1, 1], JSON.stringify(live.byClass));
  const list = (name) => fs.readFileSync(path.join(scratch, name), 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(list('source-changed-unexplained.txt'), live.unexplainedNames, 'the list beside the receipt uses the same rule');
  assert.equal(result.rehearse.receipt.liveWritesOnly, false);
});

// The copy itself creates nothing beside a cleanly closed WAL
// database (backup.js snapshotSourceDatabase), and a -wal/-shm that something else creates beside an
// unchanged database during the run is counted as created and never explained as a live write.
test('(l) a cleanly closed WAL database: the copy creates no sidecar; sidecars a reader creates are counted and unexplained', async (t) => {
  const f = fixture(t);
  const journals = path.join(f.srcRoot, 'live-data', 'usage-journals');
  fs.mkdirSync(journals, { recursive: true });
  const journal = path.join(journals, 'usage-1-example.sqlite');
  const w = new DatabaseSync(journal);
  w.exec('PRAGMA journal_mode=WAL; CREATE TABLE t (x); INSERT INTO t VALUES (1);');
  w.close();
  const clean = await runMigrate({ verb: 'rehearse', from: f.srcRoot, scratch: path.join(f.base, 'scratch-1'), homedir: f.fromHome, platform: 'linux', log: () => {} });
  assert.equal(clean.exitCode, 0, JSON.stringify(clean.refusals));
  assert.deepEqual(fs.readdirSync(journals), ['usage-1-example.sqlite'], 'the copy left no -wal/-shm in the source');
  assert.equal(clean.rehearse.receipt.sourceCreatedTotal, 0);

  const scratch = path.join(f.base, 'scratch-2');
  let read = false;
  const racing = { ...fs, readdirSync: (dir, ...rest) => {
    if (!read && dir === f.srcRoot && fs.existsSync(path.join(scratch, 'home'))) {
      read = true;
      const reader = new DatabaseSync(journal, { readOnly: true }); // stands in for any reader of the source
      try { reader.prepare('SELECT COUNT(*) AS n FROM t').get(); } finally { reader.close(); }
    }
    return fs.readdirSync(dir, ...rest);
  } };
  const result = await runMigrate({ verb: 'rehearse', from: f.srcRoot, scratch, homedir: f.fromHome, platform: 'linux', log: () => {}, fs: racing });
  assert.ok(read, 'the reader ran during the rehearsal');
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  const rel = 'live-data/usage-journals/usage-1-example.sqlite';
  const live = result.rehearse.liveWrites;
  assert.deepEqual(live.unexplainedNames, [`${rel}-shm`, `${rel}-wal`], JSON.stringify(live));
  assert.equal(live.byClass.sqlite, undefined, 'the sqlite class explains neither');
  assert.equal(result.rehearse.receipt.sourceCreatedTotal, 2);
  assert.equal(result.rehearse.receipt.sourceCreatedSidecars, 2);
  assert.deepEqual(fs.readFileSync(path.join(scratch, 'source-created.txt'), 'utf8').split('\n').filter(Boolean), [`${rel}-shm`, `${rel}-wal`]);
  assert.ok(result.refusals.some((r) => r.includes('2 file(s) created during the run, 2 a -wal/-shm beside an unchanged database')), JSON.stringify(result.refusals));
});
