'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// Backups and replica snapshots are an ARCHIVE class.
//
//   - the archived bytes are in the manifest and outside every path the new install's restore code
//          reads. The restore path here is the installer's own: `backup.js` (its restore half) and
//          `verify.js` are grepped for the archive directory's name, and the manifest keys of the
//          archived files are shown to live under `legacy-archive/`, never under the data dir the new
//          install reads back.
//   - every file under `live-data/sync-join`, `live-data/backups` and `data/backups` appears in
//          files-manifest.json with action `archive` and a sha256 equal to the SOURCE file's.
//   - file-classes.json maps those three paths to `archive`, a reason row exists for each, and NO
//          option of the migrate CLI maps them to `skip`.
//
// Safety: fixtures under os.tmpdir() only (asserted before the first write); a data-only run, so no
// service, integration or exec is ever reached.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runMigrate } = require('../lib/migrate');
const { FLAGS, parseArgs } = require('../lib/args');
const { ARCHIVE_DIR_NAME } = require('../lib/migrate/files');
const { CURRENT, LEGACY } = require('../lib/brand');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const FILE_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8'));
const REASONS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.reasons.json'), 'utf8'));
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

// The three archive sets, spelled the way the plan spells them, and the top-level name
// each one is reached as in the plan.
const ARCHIVE_SETS = [
  { id: 'data/backups', nested: false, files: ['data/backups/task-manager.db.old', 'data/backups/nested/older.db'] },
  { id: 'live-data/backups', nested: true, files: ['live-data/backups/memda-brain.2026-01-01.db'] },
  { id: 'live-data/sync-join', nested: true, files: ['live-data/sync-join/peer-a.db', 'live-data/sync-join/inner/peer-b.db'] },
];

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-archive-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');

  const sourceHome = path.join(base, 'alice');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  for (const set of ARCHIVE_SETS) {
    for (const rel of set.files) write(path.join(sourceRoot, rel), `SQLite format 3\u0000${rel}\n`);
  }
  // A plain carried file, so the manifest also proves the class boundary (this one is NOT archived).
  write(path.join(dataDir, 'scrollback', 's1.txt'), 'scroll\n');
  write(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  const machineHome = path.join(base, 'bob');
  fs.mkdirSync(machineHome, { recursive: true });
  return { base, sourceHome, sourceRoot, dataDir, machineHome, targetRoot: path.join(machineHome, CURRENT.homeDirName) };
}

test('the manifest classifies the three sets as archive, with a reason for each', () => {
  assert.equal(FILE_CLASSES.data.backups, 'archive', 'data/backups is the data area\'s own top-level name');
  assert.equal(FILE_CLASSES.nested['live-data/backups'], 'archive');
  assert.equal(FILE_CLASSES.nested['live-data/sync-join'], 'archive');
  // The nested ARCHIVE sets are exactly these two; the top-level tables stay top-level. (The nested map
  // also carries non-archive entries, e.g. the sessions/*.jsonl transcript-meta transform.)
  const archived = Object.keys(FILE_CLASSES.nested).filter((key) => FILE_CLASSES.nested[key] === 'archive').sort();
  assert.deepEqual(archived, ['live-data/backups', 'live-data/sync-join']);
  // One reason row per entry, and its action word is `archive`.
  assert.match(REASONS.data.backups.why, /^archive/);
  assert.match(REASONS.nested['live-data/backups'].why, /^archive/);
  assert.match(REASONS.nested['live-data/sync-join'].why, /^archive/);
  assert.match(REASONS.nested['live-data/sync-join'].why, /included deliberately/, 'the reason says why the entry is kept');
});

test('no option of the migrate CLI maps an archive path to skip', () => {
  // The classification is data (file-classes.json), never a flag: there is no switch that drops a
  // class, and the ones the CLI has cannot name a path at all.
  const suspicious = /skip|drop|exclude|omit|ignore|archive/i;
  for (const [name, spec] of Object.entries(FLAGS)) {
    assert.equal(suspicious.test(name) || suspicious.test(spec.key), false, `${name} must not look like a class switch`);
    assert.equal(spec.value, spec.multi === true ? true : spec.value, `${name} is a plain flag or takes a value`);
  }
  // And the parser round-trips every migrate flag without inventing a classification key.
  const parsed = parseArgs([
    'migrate', '--from', '/tmp/.memda', '--home', '/tmp/home', '--set-aside-existing-target',
    '--brain-source', '/tmp/.memda/data/memda-brain.db', '--path-alias', '/a=/b', '--host-map', 'a.invalid=b.invalid',
    '--legacy-source', '/tmp/src', '--sandbox', '--json', '--to', '/tmp/backup', '--scratch', '/tmp/scratch', '--keep',
  ]);
  assert.equal(parsed.command, 'migrate');
  assert.equal(parsed.flags.setAsideExistingTarget, true);
  for (const key of Object.keys(parsed.flags)) {
    assert.equal(/skip|drop|exclude|omit|ignore/i.test(key), false, `${key} is not a class switch`);
  }
});

test('every archived file is copied unchanged into legacy-archive/ and listed with its source sha256', async (t) => {
  const f = fixture(t);
  const result = await runMigrate({ from: f.sourceRoot, home: f.machineHome, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('; '));

  const manifest = JSON.parse(fs.readFileSync(path.join(f.targetRoot, 'migrate', 'files-manifest.json'), 'utf8'));
  for (const set of ARCHIVE_SETS) {
    for (const rel of set.files) {
      const key = `${ARCHIVE_DIR_NAME}/${rel}`;
      const entry = manifest.entries.find((item) => item.rel === key);
      assert.ok(entry, `${key} is in the manifest: ${manifest.entries.map((e) => e.rel).join(', ')}`);
      assert.equal(entry.action, 'archive', `${rel} is archived`);
      assert.equal(entry.sha256, sha(path.join(f.sourceRoot, rel)), 'the manifest carries the SOURCE bytes hash');
      assert.equal(entry.bytes, fs.statSync(path.join(f.sourceRoot, rel)).size);
      // The bytes really are there, unchanged (this is a copy, not a conversion).
      assert.deepEqual(fs.readFileSync(path.join(f.targetRoot, key)), fs.readFileSync(path.join(f.sourceRoot, rel)));
    }
  }
  // Nothing of the three sets landed where the new install reads its data from.
  for (const set of ARCHIVE_SETS) {
    for (const rel of set.files) {
      const parts = rel.split('/');
      const inData = path.join(f.targetRoot, 'data', ...(parts[0] === 'data' ? parts.slice(1) : parts));
      assert.equal(fs.existsSync(inData), false, `${rel} must not be under the target data dir`);
    }
  }
  assert.equal(fs.existsSync(path.join(f.targetRoot, 'data', 'backups')), false, 'data/backups is not a target data dir');
  assert.equal(fs.existsSync(path.join(f.targetRoot, 'live-data', 'sync-join')), false, 'sync-join is not hauled into the target home');
  // A plain carried file is still a copy, not an archive: the class is a class, not the whole run.
  assert.equal(manifest.entries.find((entry) => entry.rel === 'data/scrollback/s1.txt').action, 'copy');
  assert.equal(fs.existsSync(path.join(f.targetRoot, 'data', 'scrollback', 's1.txt')), true);
  assert.equal(result.files.applied.archived, 3, 'three archive ENTRIES (the top-level sets), one of them a directory');
});

// Comments may explain the class (this suite's own subject); CODE may not read it. Both are stripped
// so the grep below is about behaviour.
// A module split by tools/split-file.js keeps its entry at <name> and its body under the <stem>/ dir
// beside it; its code is the entry plus every .js file under that dir.
const sourcesOf = (file) => {
  const stemDir = file.replace(/\.js$/, '');
  if (!fs.existsSync(stemDir) || !fs.statSync(stemDir).isDirectory()) return [file];
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return entry.name.endsWith('.js') ? [full] : [];
    });
  return [file, ...walk(stemDir)];
};
const codeOf = (name) => sourcesOf(path.join(MIGRATE_DIR, name)).map((file) => fs.readFileSync(file, 'utf8')).join('\n')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1');

// The archive directory may be NAMED in code only by the file step that WRITES it, and by the path
// maps that mirror the file step's brand-directory rename and so must leave the archive subtree's
// names alone (files/parts/02-is-inside.js `childName`; maps.js `brandDirStage`, and verify-pairs.js
// which carries its own copy for the verifier). `files.js` is read through its whole split source --
// the entry plus files/** -- by `codeOf` above, so a file-size split of the file step does not change
// the set. The list is an ALLOW-list, closed on purpose: any module not named here -- above all one
// on the restore/backup path -- fails the assertion below. A listed path map that no longer names the
// archive (its own rule moved elsewhere) is not a violation, so only the file step is required.
const ARCHIVE_NAMING_MODULES = [
  'files.js', // the file step: writes the archive
  'maps.js', // the migrator's path map: keeps the archive subtree's names
  'verify-pairs.js', // the verifier's own copy of that map rule
];
// The installer's own restore/backup path -- the modules that exist to keep clear of the archive.
const RESTORE_OR_BACKUP_MODULES = ['backup.js', 'verify.js', 'integrations.js', 'rehearse.js'];

test('nothing in the installer\'s restore or backup path names legacy-archive/', () => {
  // The file step is the module that DEFINES the archive dir name (its split sources included), so
  // the allowed entry above is derived from the code, not asserted by hand.
  assert.ok(codeOf('files.js').includes(`const ARCHIVE_DIR_NAME = '${ARCHIVE_DIR_NAME}'`),
    'files.js is the file step that defines the archive dir');
  const naming = fs.readdirSync(MIGRATE_DIR).filter((name) => name.endsWith('.js'))
    .filter((name) => codeOf(name).includes(ARCHIVE_DIR_NAME));
  assert.ok(naming.includes('files.js'), `the file step names ${ARCHIVE_DIR_NAME}/`);
  assert.deepEqual(naming.filter((name) => !ARCHIVE_NAMING_MODULES.includes(name)), [],
    `only the file step and the path maps that mirror it may name ${ARCHIVE_DIR_NAME}/`);
  for (const name of RESTORE_OR_BACKUP_MODULES) {
    assert.equal(codeOf(name).includes(ARCHIVE_DIR_NAME), false, `${name} must not read the archive`);
  }
  // The archive name is not a brand spelling either: the export must not rename it.
  assert.equal(LEGACY.spellings.some((spelling) => ARCHIVE_DIR_NAME.includes(spelling)), false);
});
