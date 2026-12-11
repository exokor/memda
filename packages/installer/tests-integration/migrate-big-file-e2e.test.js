'use strict';

// Files over 2 GiB, end to end (a >2 GiB file is read whole only when a transform class names it, where
// Node's readFileSync throws above its 2 GiB cap). Every byte the migration carries is streamed, so a
// 2.1 GiB backup in the
// source and a 2.1 GiB file in a pre-existing target go through --rehearse, a sandboxed --apply with its
// verify-files step, the set-aside and the --rollback that renames the target back. The one kind read
// whole (a transform-class file) is capped at plan time: over the cap is a refusal naming it, before a
// byte is written.
//
// SYNTHETIC only: a real-shaped fixture under os.tmpdir() plus sparse files. No real home, no service,
// no port. The big files are sparse in the fixture, but each copy writes real bytes, so the file needs
// roughly 8 GiB of free temp space and skips (saying so) when there is less.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('../tests/helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runMigrate } = require('../lib/migrate');
const { MAX_TRANSFORM_BYTES } = require('../lib/migrate/files');
const { MIGRATE_DIR_NAME } = require('../lib/migrate/journal');
// The shared fixture and helper live in the unit-tier `tests/` directory (they are not test files
// themselves), so from this file's own directory the path is one level up, then back into `tests/`.
const { buildRealShapedHome } = require('../tests/fixtures/synthetic-home');
const { tmpDir } = require('../tests/helpers');

const BIG = Math.floor(2.1 * 2 ** 30); // over 2 GiB, the readFileSync limit
const NEED_FREE = 12 * 2 ** 30;

function freeTmpBytes() {
  try {
    const s = fs.statfsSync(os.tmpdir());
    return s.bavail * s.bsize;
  } catch {
    return 0; // expected: a platform without statfs reports no free space, so the file skips
  }
}
const skipReason = freeTmpBytes() < NEED_FREE && `needs ${NEED_FREE} bytes free under os.tmpdir()`;

// A sparse file of `size` bytes whose last bytes are `tail`, so a copy that truncates differs.
function sparse(file, size, tail = 'tail') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'w');
  try {
    fs.ftruncateSync(fd, size);
    fs.writeSync(fd, tail, size - Buffer.byteLength(tail));
  } finally {
    fs.closeSync(fd);
  }
  return file;
}

// sha256 in 1 MiB chunks: the test must not hit the limit it is testing.
function sha256(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(1 << 20);
  try {
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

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
      } else if (stat.isSymbolicLink()) out.push(`${relPath} -> ${fs.readlinkSync(full)}`);
      else out.push(`${relPath} ${stat.size} ${sha256(full)}`);
    }
  };
  walk(root, '');
  return out;
}

// Every regular file under `root` of exactly `size` bytes.
function filesOfSize(root, size) {
  const found = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile() && stat.size === size) found.push(full);
    }
  };
  walk(root);
  return found;
}

function fixture(t) {
  const f = buildRealShapedHome({ base: tmpDir(t, 'big-file-e2e-') });
  assert.equal(path.dirname(f.base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  return f;
}

const BACKUP_NAME = 'core-synthetic-0001-daily.db.gz';

test('--rehearse over a source with a 2.1 GiB backup: go, source unchanged, the archive carried whole', { skip: skipReason, timeout: 600000 }, async (t) => {
  const f = fixture(t);
  const big = sparse(path.join(f.dataDir, 'backups', BACKUP_NAME), BIG);
  const digest = sha256(big);
  const scratch = path.join(f.base, 'scratch');

  const result = await runMigrate({ verb: 'rehearse', from: f.srcRoot, scratch, keep: true, homedir: f.fromHome, platform: 'linux', log: () => {} });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.rehearse.sourceUnchanged, true, JSON.stringify(result.rehearse.sourceChanged));
  assert.equal(result.rehearse.receipt.go, true, JSON.stringify(result.rehearse.receipt.failed));
  const carried = filesOfSize(path.join(scratch, 'home'), BIG);
  assert.equal(carried.length, 1, 'the migrated target holds the archived backup once');
  assert.equal(sha256(carried[0]), digest, 'byte for byte');
});

test('sandboxed --apply (verify-files included) with a 2.1 GiB file in the source and in the set-aside target, then --rollback', { skip: skipReason, timeout: 600000 }, async (t) => {
  const f = fixture(t);
  const big = sparse(path.join(f.dataDir, 'backups', BACKUP_NAME), BIG);
  const digest = sha256(big);
  sparse(path.join(f.targetRoot, 'data', 'old-big.bin'), BIG, 'pre-existing tail');
  fs.writeFileSync(path.join(f.targetRoot, 'pre-existing.txt'), 'pre-existing content\n');
  const targetBefore = listing(f.targetRoot);

  const applied = await runMigrate({ verb: 'apply', sandbox: true, from: f.srcRoot, home: f.toHome, homedir: f.fromHome, platform: 'linux', setAsideExistingTarget: true, log: () => {} });
  assert.equal(applied.exitCode, 0, JSON.stringify(applied.refusals));
  assert.equal(applied.ok, true, JSON.stringify(applied.refusals));
  assert.ok(applied.filesVerify, 'the verify-files step ran');
  assert.deepEqual(applied.filesVerify.mismatches || [], [], 'verify-files re-hashed every carried file, the big one included');
  assert.equal(applied.setAside.action, 'set-aside');
  assert.deepEqual(listing(applied.setAside.to), targetBefore, 'the pre-existing target, big file included, moved aside as it was');
  const carried = filesOfSize(f.targetRoot, BIG);
  assert.equal(carried.length, 1, 'the archived backup is in the new target once');
  assert.equal(sha256(carried[0]), digest);

  const rolled = await runMigrate({ verb: 'rollback', sandbox: true, home: f.toHome, homedir: f.fromHome, platform: 'linux', log: () => {} });
  assert.equal(rolled.exitCode, 0, JSON.stringify(rolled.refusals));
  assert.equal(rolled.rollback.setAside.to, applied.setAside.to);
  assert.deepEqual(listing(f.targetRoot, { skip: MIGRATE_DIR_NAME }), targetBefore, 'the pre-existing target is back byte-identical, the big file proven against its manifest');
});

test('a transform-class file over the cap is a plan-stage refusal naming it, and nothing is written', { timeout: 120000 }, async (t) => {
  const f = fixture(t);
  sparse(path.join(f.dataDir, 'recent-sessions-cache.json'), MAX_TRANSFORM_BYTES + 1, '}');
  const result = await runMigrate({ verb: 'apply', sandbox: true, from: f.srcRoot, home: f.toHome, homedir: f.fromHome, platform: 'linux', log: () => {} });
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  assert.match(result.refusals.join('\n'), /recent-sessions-cache\.json is \d+ bytes, over the \d+-byte cap/);
  assert.equal(fs.existsSync(f.targetRoot), false, 'the refusal wrote no target');
});
