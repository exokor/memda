'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The legacy install's dev-tooling state and cache directories are REPORTED and left exactly
// as they are. Nothing under them is carried, written, renamed or chmod'ed, nothing is created under
// this build's own state dir either, and the plan's `leftInPlace` list carries each directory's entry
// count, its apparent bytes and its ruling — `leave-in-place` for the state dir, `review-default` for the
// two rebuildable caches.
//
// Every fixture is SYNTHETIC and built under fs.mkdtempSync(os.tmpdir()): no real data home, state dir
// or cache dir (~/.memda, ~/.memda, ~/.local/state/ctm-*, ~/.cache/ctm-*) is opened, listed or
// written, and no env var is set at module top level.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const {
  planLeftInPlace, devToolingDirs, DEFAULT_MAX_ENTRIES, STATE_RULING, STATE_REASON, CACHE_RULING, CACHE_REASON,
} = require('../lib/migrate/left-in-place');
const { CURRENT, LEGACY } = require('../lib/brand');

const FIXTURE_TABLE = 'brain_local_seq';

const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

const mkTmp = (t, prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // SAFETY (assertion-level): a fixture root is always under os.tmpdir().
  assert.ok(dir.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${dir}`);
  return dir;
};

function writeBrain(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE "${FIXTURE_TABLE}" (id TEXT, next_seq INTEGER)`);
  db.prepare(`INSERT INTO "${FIXTURE_TABLE}" (id, next_seq) VALUES (?, ?)`).run('brain', 7);
  db.close();
}

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// The listing: (relative path, size, mtime_ns, sha256) for every entry under `root`, sorted
// depth-first, symlinks listed as links and never followed.
function listTree(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const relPath = rel ? `${rel}/${name}` : name;
      const stat = fs.lstatSync(full, { bigint: true });
      if (stat.isDirectory()) {
        out.push({ path: relPath, kind: 'dir', mtimeNs: String(stat.mtimeNs) });
        walk(full, relPath);
      } else if (stat.isSymbolicLink()) {
        out.push({ path: relPath, kind: 'link', target: fs.readlinkSync(full), mtimeNs: String(stat.mtimeNs) });
      } else {
        out.push({ path: relPath, kind: 'file', size: String(stat.size), mtimeNs: String(stat.mtimeNs), sha256: sha256(full) });
      }
    }
  };
  walk(root, '');
  return out;
}

// A synthetic machine home:
//   <base>/alice                    the machine HOME a run's `homedir` names
//   <base>/alice/.memda             the legacy home (--from)
//   <base>/alice/.memda/data        the legacy data dir (brain)
//   <base>/bob                      the new HOME (--home)
function fixture(t) {
  const base = mkTmp(t, 'migrate-left-');
  const machineHome = path.join(base, 'alice');
  const toHome = path.join(base, 'bob');
  const sourceRoot = path.join(machineHome, LEGACY.homeDirName);
  fs.mkdirSync(toHome, { recursive: true });
  writeBrain(path.join(sourceRoot, 'data', LEGACY.brainDbFile));
  return { base, machineHome, toHome, sourceRoot };
}

// The three directories the plan names, under a fixture home: a "gate run" ledger, a cache file and a
// flake ledger, each with a nested directory so `bytes` has to recurse.
function seedDevTooling(home) {
  const [state, cache, testResults] = devToolingDirs({ home });
  write(path.join(state.dir, 'gate-runs', 'run-1.json'), '{"status":"pass"}\n');
  write(path.join(state.dir, 'durable-jobs', 'job-1.json'), '{"job":"1"}\n');
  write(path.join(state.dir, 'deflake-campaigns', 'run-1', 'receipt.txt'), 'receipt\n');
  write(path.join(cache.dir, 'fsevents-probe', 'probe.json'), '{}\n');
  write(path.join(testResults.dir, 'flake-events.jsonl'), '{"t":"flake"}\n');
  write(path.join(testResults.dir, 'browser-retry-units', 'u1.json'), '{}\n');
  return { state, cache, testResults };
}

// The recursive apparent size (lstat) of a directory, the same metric the walker reports.
function apparentBytes(dir) {
  let bytes = 0;
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const stat = fs.lstatSync(full);
    bytes += stat.size;
    if (stat.isDirectory()) bytes += apparentBytes(full);
  }
  return bytes;
}

// -------------------------------------------------------------------------------------------------
// The plan lists the state dir and the two cache dirs with their entry count, bytes and ruling.
// -------------------------------------------------------------------------------------------------

test('the plan lists the fixture state dir and both cache dirs, with counts, bytes and ruling', async (t) => {
  const f = fixture(t);
  const seeded = seedDevTooling(f.machineHome);
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, homedir: f.machineHome, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));

  assert.equal(result.leftInPlace.length, 3, JSON.stringify(result.leftInPlace));
  const byPath = new Map(result.leftInPlace.map((item) => [item.path, item]));
  const state = byPath.get(`~/.local/state/ctm-${LEGACY.stateDirId}`);
  const cache = byPath.get(`~/.cache/ctm-${LEGACY.stateDirId}`);
  const testResults = byPath.get(`~/.cache/ctm-${LEGACY.stateDirId}-test-results`);
  assert.ok(state && cache && testResults, JSON.stringify(result.leftInPlace));

  assert.equal(state.ruling, STATE_RULING);
  assert.equal(state.reason, STATE_REASON);
  for (const item of [cache, testResults]) {
    assert.equal(item.ruling, CACHE_RULING);
    assert.equal(item.reason, CACHE_REASON);
  }
  // entries = TOP-LEVEL entry count; bytes = recursive apparent size.
  assert.equal(state.entries, fs.readdirSync(seeded.state.dir).length);
  assert.equal(state.entries, 3);
  assert.equal(state.bytes, apparentBytes(seeded.state.dir));
  assert.equal(cache.entries, 1);
  assert.equal(cache.bytes, apparentBytes(seeded.cache.dir));
  assert.equal(testResults.entries, 2);
  assert.equal(testResults.bytes, apparentBytes(seeded.testResults.dir));
  for (const item of result.leftInPlace) assert.equal(item.bytesComplete, true);

  // ... and the human summary names them without listing a single file name.
  const summary = formatMigrate(result);
  assert.match(summary, /left in place: ~\/\.local\/state\/ctm-/);
  assert.equal(summary.includes('run-1.json'), false);
});

test('a (relative path, size, mtime_ns, sha256) listing of every entry is identical before and after a full run', async (t) => {
  const f = fixture(t);
  const seeded = seedDevTooling(f.machineHome);
  const roots = [path.join(f.machineHome, '.local'), path.join(f.machineHome, '.cache')];
  const before = roots.map((root) => listTree(root));
  const fingerprints = roots.flatMap((root) => listTree(root));
  assert.ok(fingerprints.length >= 9, 'the fixture must have entries to compare');

  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, homedir: f.machineHome, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.leftInPlace.length, 3);
  // These directories count 0 toward unclassified and are not in any file manifest:
  // nothing under them is classified, carried or planned, so nothing of them can be refused.
  assert.equal(result.census.unclassified, 0);
  assert.equal(result.files.unclassified, 0);

  const after = roots.map((root) => listTree(root));
  assert.deepEqual(after, before, 'the migrator wrote, renamed, chmod-ed or created something under a left-in-place dir');
  assert.equal(seeded.state.dir.startsWith(f.machineHome), true);
});

test('nothing appears under this build\'s own state or cache dirs', async (t) => {
  const f = fixture(t);
  // No dev-tooling dirs at all: the run must not create them — least of all this build's own.
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, homedir: f.machineHome, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.deepEqual(result.leftInPlace, [], 'a home with none of these dirs reports none');

  for (const id of [CURRENT.stateDirId, LEGACY.stateDirId]) {
    assert.equal(fs.existsSync(path.join(f.machineHome, '.local', 'state', `ctm-${id}`)), false, `ctm-${id} state dir was created`);
    assert.equal(fs.existsSync(path.join(f.machineHome, '.cache', `ctm-${id}`)), false, `ctm-${id} cache dir was created`);
    assert.equal(fs.existsSync(path.join(f.machineHome, '.cache', `ctm-${id}-test-results`)), false, `ctm-${id} test-results dir was created`);
  }
  assert.equal(fs.existsSync(path.join(f.machineHome, '.local')), false);
  assert.equal(fs.existsSync(path.join(f.machineHome, '.cache')), false);
});

// -------------------------------------------------------------------------------------------------
// The walker's own contract.
// -------------------------------------------------------------------------------------------------

test('the walk is capped: past the limit the run reports bytesComplete: false instead of walking on', (t) => {
  const f = fixture(t);
  seedDevTooling(f.machineHome);
  const full = planLeftInPlace({ home: f.machineHome });
  assert.equal(full.every((item) => item.bytesComplete === true), true);

  // One shared budget across the whole plan: the first directory spends it (devToolingDirs order),
  // and every directory after it is reported as an incomplete walk too.
  const capped = planLeftInPlace({ home: f.machineHome, maxEntries: 2 });
  assert.equal(capped.length, 3, 'a capped walk still reports every directory it found');
  assert.equal(capped[0].bytesComplete, false);
  assert.ok(capped[0].bytes > 0);
  assert.ok(capped[0].bytes < full[0].bytes, 'the walk stops as soon as the budget is spent');
  assert.equal(capped.slice(1).every((item) => item.bytesComplete === false), true);
  assert.equal(capped[0].entries, full[0].entries, 'entries is still the top-level count');
  assert.ok(DEFAULT_MAX_ENTRIES >= 1_000_000, 'the production cap is the review\'s 2,000,000');

  // A zero budget reports the dirs with no bytes walked at all.
  const none = planLeftInPlace({ home: f.machineHome, maxEntries: 0 });
  assert.equal(none.every((item) => item.bytes === 0 && item.bytesComplete === false), true);
});

test('a missing directory is simply absent from the list', (t) => {
  const f = fixture(t);
  // Only the state dir exists: the two cache dirs are absent.
  const [state] = devToolingDirs({ home: f.machineHome });
  write(path.join(state.dir, 'gate-runs', 'run-1.json'), '{}\n');
  const items = planLeftInPlace({ home: f.machineHome });
  assert.deepEqual(items.map((item) => item.path), [state.display]);
  assert.equal(items[0].ruling, STATE_RULING);
});

test('planLeftInPlace walks nothing without a home, and names the dirs from brand.js', (t) => {
  assert.deepEqual(planLeftInPlace({}), []);
  assert.deepEqual(planLeftInPlace({ home: null }), []);
  const dirs = devToolingDirs({ home: '/fixture-home' });
  assert.deepEqual(dirs.map((item) => item.display), [
    `~/.local/state/ctm-${LEGACY.stateDirId}`,
    `~/.cache/ctm-${LEGACY.stateDirId}`,
    `~/.cache/ctm-${LEGACY.stateDirId}-test-results`,
  ]);
  // Nothing is a literal that would stop renaming in the export: the id is brand.js's own field, and
  // this build's own id derives from the legacy one.
  assert.equal(typeof LEGACY.stateDirId, 'string');
  assert.equal(typeof CURRENT.stateDirId, 'string');
  assert.equal(dirs.every((item) => item.display.includes(LEGACY.stateDirId)), true);
});

test('the walk never follows a symlink out of the tree', (t) => {
  const f = fixture(t);
  const [state] = devToolingDirs({ home: f.machineHome });
  const outside = path.join(f.base, 'outside');
  write(path.join(outside, 'big.bin'), 'x'.repeat(4096));
  write(path.join(state.dir, 'small.txt'), 'abc\n');
  fs.symlinkSync(outside, path.join(state.dir, 'escape'), 'dir');

  const items = planLeftInPlace({ home: f.machineHome });
  assert.equal(items.length, 1);
  const linkSize = fs.lstatSync(path.join(state.dir, 'escape')).size;
  assert.equal(items[0].bytes, fs.lstatSync(path.join(state.dir, 'small.txt')).size + linkSize);
  assert.ok(items[0].bytes < 4096, 'the thousands of bytes behind the link were not walked');
  assert.equal(items[0].entries, 2);
});

test('a run whose home is not the source\'s home walks nothing', async (t) => {
  const f = fixture(t);
  seedDevTooling(f.machineHome);
  const elsewhere = path.join(f.base, 'elsewhere');
  fs.mkdirSync(elsewhere, { recursive: true });
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, homedir: elsewhere, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.deepEqual(result.leftInPlace, []);
});
