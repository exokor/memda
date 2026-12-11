'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The "Per-machine rehearsal receipt" gate row: the end-to-end proof, on the synthetic real-shaped
// fixture, of
//
//   (a) `--rehearse` -> a receipt that is 0 everywhere and says `go: true`, with the migrated brain's
//       `memories` row count equal to the source's;
//   (b) forward then reverse: a SANDBOXED `--apply` into a fixture home whose target already exists and
//       is not empty (`--set-aside-existing-target`), then `--rollback` -- the source home is
//       byte-identical, the pre-existing target is back byte-identical, the migrated copy is gone and
//       the journal records the rollback;
//   (c) one name no manifest classes makes the receipt's `go` false, with the count non-zero;
//   (d) `--check-receipt` accepts the fresh receipt and refuses one whose migrator hash was altered.
//
// Safety: everything is built under `fs.mkdtempSync(os.tmpdir())` by the fixture (which asserts its
// root is under `os.tmpdir()` before its first write), every run gets `homedir` pointed at the fixture
// HOME, and no service command is executed (`--sandbox` records them). No real home, service or port is
// touched: the `homedir` a real run would read a unit/plist from is a fixture directory here.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runMigrate } = require('../lib/migrate');
const { buildRealShapedHome, UNCLASSIFIED_NAME } = require('./fixtures/synthetic-home');
const { checkReceipt, migratorSourceHash, RECEIPT_NAME } = require('../lib/migrate/receipt');
const { MIGRATE_DIR_NAME } = require('../lib/migrate/journal');
const { CURRENT, LEGACY } = require('../lib/brand');
const { tmpDir } = require('./helpers');

const COLUMNS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lib', 'migrate', 'column-classes.json'), 'utf8'));
const PACKAGE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));

const posix = (rel) => rel.split(path.sep).join('/');

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// (rel path, size, sha256) for every entry under `root`: a directory as `rel/`, a symlink as
// `rel -> target`, a file with its size and digest. The one comparison this file makes about "nothing
// changed". `skip` drops one top-level subtree (the migrate/ dir a verb must write into).
function listing(root, { skip = null } = {}) {
  const out = [];
  const walk = (dir, rel) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const relPath = rel ? `${rel}/${name}` : name;
      if (skip && (relPath === skip || relPath.startsWith(`${skip}/`))) continue;
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        out.push(`${relPath}/`);
        walk(full, relPath);
      } else if (stat.isSymbolicLink()) {
        out.push(`${relPath} -> ${fs.readlinkSync(full)}`);
      } else {
        out.push(`${relPath} ${stat.size} ${sha256(full)}`);
      }
    }
  };
  walk(root, '');
  return out;
}

function fixture(t, opts = {}) {
  const base = tmpDir(t, 'rehearsal-e2e-');
  const f = buildRealShapedHome({ base, ...opts });
  assert.equal(path.dirname(f.base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  return f;
}

const rehearse = (f, scratch, extra = {}) => runMigrate({
  verb: 'rehearse', from: f.srcRoot, scratch, homedir: f.fromHome, platform: 'linux', log: () => {}, ...extra,
});

// ---- (a) the clean rehearsal, and its receipt -----------------------------------------------------

test('--rehearse on the real-shaped fixture goes, with a receipt that is 0 everywhere', async (t) => {
  const f = fixture(t);
  const scratch = path.join(f.base, 'scratch');
  const result = await rehearse(f, scratch, { keep: true });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(result.refusals, []);

  const receipt = result.rehearse.receipt;
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(scratch, RECEIPT_NAME), 'utf8')), receipt, 'the receipt on disk is the one the run returned');
  assert.equal(receipt.schema, 1);
  assert.equal(receipt.go, true, JSON.stringify(receipt.failed));
  assert.deepEqual(receipt.failed, []);
  assert.deepEqual(Object.entries(receipt.counts).filter(([, value]) => value !== 0), [], JSON.stringify(receipt.counts));
  assert.equal(receipt.sourceUnchanged, true);
  assert.equal(receipt.apply.ok, true);
  assert.equal(receipt.apply.exitCode, 0);
  assert.equal(receipt.verify.ok, true);
  assert.equal(receipt.verify.mismatches, 0);
  assert.equal(receipt.verify.dbs, 1);

  // The brain path is RELATIVE to the source root, the resolution names itself, and the
  // `memories` row count equals the source's.
  assert.equal(receipt.source.root, '.');
  // Relative to the install home `--from` names (`<home>/.memda`), not to its parent.
  assert.equal(receipt.source.brain.path, posix(path.join('data', LEGACY.brainDbFile)));
  assert.equal(receipt.source.brain.resolvedFrom, 'default');
  assert.deepEqual(receipt.source.brain.carried, []);
  assert.equal(receipt.brain.file, CURRENT.brainDbFile);
  assert.equal(receipt.brain.tables.memories.source, f.brainTables.classified.memories);
  assert.equal(receipt.brain.tables.memories.target, f.brainTables.classified.memories);
  // Every classed table the source has is reported; the migrator's own `storage_brand` bookkeeping row
  // is the single documented difference on `brain_metadata` (the engine writes it, verify.js tolerates it).
  const differing = Object.entries(receipt.brain.tables).filter(([, counts]) => counts.source !== counts.target);
  assert.deepEqual(differing.map(([table, counts]) => [table, counts.source, counts.target]), [['brain_metadata', 1, 2]]);

  // The manifest the receipt is tied to: this code's hash, the installer version, and each database's
  // two version markers, exactly as the committed manifest declares them.
  assert.equal(receipt.migrator.sha256, migratorSourceHash());
  assert.equal(receipt.migrator.package, PACKAGE.name);
  assert.equal(receipt.migrator.version, PACKAGE.version);
  assert.deepEqual(Object.keys(receipt.manifest.generatedFrom).sort(), Object.keys(COLUMNS.generatedFrom).sort());
  for (const db of Object.keys(COLUMNS.generatedFrom)) {
    assert.deepEqual(receipt.manifest.generatedFrom[db], {
      userVersion: COLUMNS.generatedFrom[db].userVersion,
      schemaVersion: COLUMNS.generatedFrom[db].schemaVersion,
    }, db);
  }

  // `archive` is the manifest's own count, not a second one.
  const targetRoot = path.join(scratch, 'home', CURRENT.homeDirName);
  const manifest = JSON.parse(fs.readFileSync(path.join(targetRoot, 'migrate', 'files-manifest.json'), 'utf8'));
  const archived = manifest.entries.filter((entry) => entry.action === 'archive');
  assert.equal(receipt.archive.files, archived.length);
  assert.equal(receipt.archive.bytes, archived.reduce((n, entry) => n + entry.bytes, 0));
  assert.ok(receipt.archive.files > 0, 'the fixture has archived bytes');

  // Names, never values; and no absolute path of this machine reaches the receipt.
  assert.deepEqual(receipt.envAdopted, []);
  assert.deepEqual(receipt.envSkipped, []);
  const text = JSON.stringify(receipt);
  for (const p of [f.base, f.srcRoot, f.fromHome, f.dataDir, scratch]) {
    assert.equal(text.includes(p), false, `the receipt must not carry the absolute path ${p}`);
  }
});

// ---- (b) forward then reverse ---------------------------------------------------------------------

test('forward then reverse: sandboxed --apply with --set-aside-existing-target, then --rollback', async (t) => {
  const f = fixture(t);

  // The pre-existing, non-empty target: a stranger's directory (no migrate/ dir), which the run must
  // move aside rather than delete, merge into or copy over.
  fs.mkdirSync(path.join(f.targetRoot, 'data'), { recursive: true });
  fs.writeFileSync(path.join(f.targetRoot, 'pre-existing.txt'), 'pre-existing content\n');
  fs.writeFileSync(path.join(f.targetRoot, 'data', 'old.db'), 'not really a database\n');
  const targetBefore = listing(f.targetRoot);
  const sourceBefore = listing(f.srcRoot);
  const preExistingFiles = targetBefore.filter((line) => !line.endsWith('/')).length;

  // Without the flag the run refuses, names the flag, and moves nothing.
  const refused = await runMigrate({ verb: 'apply', sandbox: true, from: f.srcRoot, home: f.toHome, homedir: f.fromHome, platform: 'linux', log: () => {} });
  assert.equal(refused.exitCode, 2);
  assert.match(refused.refusals.join('\n'), /--set-aside-existing-target/);
  assert.deepEqual(listing(f.targetRoot), targetBefore, 'the refusal moved nothing');

  // Forward: the sandboxed apply renames the pre-existing target aside and migrates into a fresh one.
  const applied = await runMigrate({ verb: 'apply', sandbox: true, from: f.srcRoot, home: f.toHome, homedir: f.fromHome, platform: 'linux', setAsideExistingTarget: true, log: () => {} });
  assert.equal(applied.exitCode, 0, JSON.stringify(applied.refusals));
  assert.equal(applied.ok, true, JSON.stringify(applied.refusals));
  assert.equal(applied.setAside.action, 'set-aside');
  const aside = applied.setAside.to;
  assert.equal(fs.existsSync(aside), true, 'the pre-existing target was renamed aside');
  assert.deepEqual(listing(aside), targetBefore, 'the pre-existing target moved as it was');
  assert.equal(fs.existsSync(path.join(f.targetRoot, 'migrated-from.json')), true, 'the migrated copy is under the target');
  assert.deepEqual(listing(f.srcRoot), sourceBefore, 'the source home is untouched by the apply');

  // Reverse: --rollback removes the copy, proves the set-aside tree against its manifest and renames it back.
  const rolled = await runMigrate({ verb: 'rollback', sandbox: true, home: f.toHome, homedir: f.fromHome, platform: 'linux', log: () => {} });
  assert.equal(rolled.exitCode, 0, JSON.stringify(rolled.refusals));
  assert.equal(rolled.ok, true, JSON.stringify(rolled.refusals));
  assert.equal(rolled.rollback.setAside.to, aside);
  assert.equal(rolled.rollback.setAside.files, preExistingFiles);

  // The pre-existing target is back, byte for byte. The rollback's own journal (and the lock beside it)
  // is written into the restored tree afterwards, so `migrate/` is the only thing the listing excludes.
  assert.deepEqual(listing(f.targetRoot, { skip: MIGRATE_DIR_NAME }), targetBefore, 'the pre-existing target is back byte-identical');
  assert.equal(fs.existsSync(aside), false, 'the set-aside directory is gone (it was renamed back)');
  assert.equal(fs.existsSync(path.join(f.targetRoot, 'migrated-from.json')), false, 'the migrated copy is gone');
  const journal = JSON.parse(fs.readFileSync(path.join(f.targetRoot, MIGRATE_DIR_NAME, 'journal.json'), 'utf8'));
  assert.equal(journal.state, 'rolled-back');
  assert.equal(journal.rollback.restoredTo, aside);
  assert.equal(journal.rollback.files, preExistingFiles);
  assert.deepEqual(listing(f.srcRoot), sourceBefore, 'the source home is untouched by the rollback too');
});

// ---- (c) one unclassified name makes `go` false ---------------------------------------------------

test('one unclassified name makes the receipt say go:false, naming it', async (t) => {
  const f = fixture(t, { extraUnclassified: true });
  const scratch = path.join(f.base, 'scratch');
  const result = await rehearse(f, scratch);

  assert.equal(result.exitCode, 1);
  assert.equal(result.ok, false);
  assert.ok(result.refusals.join('\n').includes(`unclassified data entry ${UNCLASSIFIED_NAME}`), result.refusals.join('\n'));

  const receipt = result.rehearse.receipt;
  assert.equal(receipt.go, false);
  assert.ok(receipt.failed.includes('filesUnclassified'), JSON.stringify(receipt.failed));
  assert.equal(receipt.counts.filesUnclassified, 1);
  assert.ok(receipt.counts.refusals > 0);
  assert.equal(receipt.sourceUnchanged, true, 'a census refusal still never writes into the source');
  // What failed is still on disk, receipt included.
  assert.equal(fs.existsSync(path.join(scratch, RECEIPT_NAME)), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(scratch, RECEIPT_NAME), 'utf8')), receipt);
});

// ---- (d) --check-receipt -------------------------------------------------------------------------

test('--check-receipt: the fresh receipt is valid; an altered migrator hash is refused with the reason', async (t) => {
  const f = fixture(t);
  const scratch = path.join(f.base, 'scratch');
  const result = await rehearse(f, scratch, { keep: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  const file = path.join(scratch, RECEIPT_NAME);

  const fresh = checkReceipt({ file });
  assert.equal(fresh.ok, true, fresh.reason);
  assert.equal(fresh.receipt.go, true);

  const stale = path.join(f.base, 'stale-receipt.json');
  const altered = 'f'.repeat(64);
  fs.writeFileSync(stale, `${JSON.stringify({ ...result.rehearse.receipt, migrator: { ...result.rehearse.receipt.migrator, sha256: altered } }, null, 2)}\n`);
  const refused = checkReceipt({ file: stale });
  assert.equal(refused.ok, false);
  assert.equal(refused.stale, true);
  assert.match(refused.reason, /stale receipt/);
  assert.ok(refused.reason.includes(altered) && refused.reason.includes(migratorSourceHash()), refused.reason);

  // A missing file and a file that is not a receipt are refused, never thrown.
  assert.equal(checkReceipt({ file: path.join(f.base, 'no-such-receipt.json') }).ok, false);
  const notOurs = path.join(f.base, 'not-ours.json');
  fs.writeFileSync(notOurs, '{"schema":99}\n');
  assert.equal(checkReceipt({ file: notOurs }).ok, false);
  assert.equal(checkReceipt({}).ok, false);
});
